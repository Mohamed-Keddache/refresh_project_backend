import Application from "../models/Application.js";
import Interview from "../models/Interview.js";
import Conversation from "../models/Conversation.js";
import Offer from "../models/Offer.js";
import Candidate from "../models/Candidate.js";
import Recruiter from "../models/Recruiter.js";
import User from "../models/User.js";
import Notification from "../models/Notification.js";
import AnemOffer from "../models/AnemOffer.js";
import StatusRequest from "../models/StatusRequest.js";

import {
  mapRecruiterToCandidate,
  PREDEFINED_MESSAGES,
  INTERVIEW_INIT_MESSAGE,
} from "../utils/statusMapping.js";
import {
  emitInterviewNew,
  emitInterviewUpdate,
  emitInterviewCardUpdate,
  emitApplicationUpdate,
  emitNewMessage,
  emitConversationClosed,
  emitConversationClosedToUser,
  emitConversationUpdate,
  emitUnreadCount,
} from "../services/socketEvents.js";

/* ═══════════════════ HELPERS ═══════════════════ */

const getRecruiterProfile = async (userId) => {
  const recruiter = await Recruiter.findOne({ userId }).populate("companyId");
  if (!recruiter) throw new Error("Profil recruteur non trouvé");
  return recruiter;
};

const findOrFailApplication = async (applicationId, recruiterId) => {
  const application =
    await Application.findById(applicationId).populate("offerId");
  if (!application) throw { status: 404, msg: "Candidature introuvable" };
  if (application.offerId.recruteurId.toString() !== recruiterId.toString()) {
    throw { status: 403, msg: "Non autorisé" };
  }
  return application;
};

const pushStatusHistory = (
  application,
  recruiterStatus,
  candidateStatus,
  changedBy,
  note,
) => {
  application.statusHistory.push({
    candidateStatus,
    recruiterStatus,
    changedBy,
    changedAt: new Date(),
    note,
  });
};

// Statuts considérés comme ACTIFS pour nombreCandidatures
const ACTIVE_CANDIDATE_STATUSES = [
  "envoyee",
  "en_cours",
  "entretien",
  "retenue",
  "pending_admin_hire",
];

/**
 * Recalcule nombreCandidatures = candidatures ACTIVES.
 * Source unique de vérité. À appeler après toute transition de statut.
 * Accepte une session optionnelle pour usage transactionnel.
 */
export const syncNombreCandidatures = async (offerId, session = null) => {
  const query = Application.countDocuments({
    offerId,
    candidateStatus: { $in: ACTIVE_CANDIDATE_STATUSES },
    deletedByRecruiter: { $ne: true },
  });

  if (session) query.session(session);
  const activeCount = await query;

  const update = Offer.findByIdAndUpdate(offerId, {
    nombreCandidatures: activeCount,
  });
  if (session) update.session(session);
  await update;

  return activeCount;
};

/**
 * Prévient le destinataire d'un message système dans sa room personnelle.
 * Indispensable : sans ça, un utilisateur qui n'a pas la conversation ouverte
 * ne reçoit RIEN (les messages ne sont émis que dans `conversation:<id>`).
 */
const notifyConversationRecipient = async (
  conversation,
  lastMsg,
  toCandidate,
) => {
  try {
    let userId = null;
    let unread = 0;

    if (toCandidate) {
      const cand = await Candidate.findById(conversation.candidateId).select(
        "userId",
      );
      userId = cand?.userId;
      unread = conversation.unreadByCandidate || 0;
    } else {
      const rec = await Recruiter.findById(conversation.recruiterId).select(
        "userId",
      );
      userId = rec?.userId;
      unread = conversation.unreadByRecruiter || 0;
    }
    if (!userId) return;

    emitConversationUpdate(userId.toString(), {
      _id: conversation._id,
      applicationId: conversation.applicationId,
      lastMessage: lastMsg,
      unreadCount: unread,
      lastMessageAt: conversation.lastMessageAt,
    });
    emitUnreadCount(userId.toString(), {
      conversationId: conversation._id,
      conversations: unread,
    });
  } catch (e) {
    console.error("notifyConversationRecipient failed:", e.message);
  }
};

const pushSystemMessage = async (
  conversation,
  {
    senderId,
    content,
    messageType = "system",
    metadata = {},
    toCandidate = true,
  },
) => {
  if (!conversation) return null;
  conversation.messages.push({
    senderId,
    senderType: "system",
    content,
    messageType,
    metadata,
  });
  if (toCandidate) conversation.unreadByCandidate += 1;
  else conversation.unreadByRecruiter += 1;
  conversation.lastMessageAt = new Date();
  await conversation.save();

  const lastMsg = conversation.messages[conversation.messages.length - 1];
  emitNewMessage(conversation._id.toString(), lastMsg);
  await notifyConversationRecipient(conversation, lastMsg, toCandidate);
  return lastMsg;
};

/* ═══════════════════ PHASE 1 : CONTACT ═══════════════════ */

export const initiateContact = async (req, res) => {
  try {
    const recruiter = await getRecruiterProfile(req.user.id);
    const { applicationId } = req.params;
    const { templateId, customMessage } = req.body;

    const application = await findOrFailApplication(
      applicationId,
      recruiter._id,
    );

    const existingConversation = await Conversation.findOne({ applicationId });
    if (existingConversation) {
      return res.json({
        msg: "Une conversation existe déjà",
        conversationId: existingConversation._id,
        alreadyExists: true,
      });
    }

    const candidate = await Candidate.findById(
      application.candidateId,
    ).populate("userId", "nom");
    if (!candidate)
      return res.status(404).json({ msg: "Candidat introuvable" });

    // Determine message content: custom takes precedence
    let messageContent;
    let createdWith = "predefined_message";
    let usedTemplateId = null;

    if (customMessage && customMessage.trim().length > 0) {
      messageContent = customMessage.trim().slice(0, 5000);
      createdWith = "custom_message";
    } else {
      const template = PREDEFINED_MESSAGES[templateId];
      if (!template) {
        return res.status(400).json({
          msg: "Template de message invalide",
          availableTemplates: Object.keys(PREDEFINED_MESSAGES),
        });
      }
      messageContent = template.template(
        candidate.userId.nom,
        application.offerId.titre,
      );
      usedTemplateId = templateId;
    }

    const conversation = await Conversation.create({
      applicationId,
      offerId: application.offerId._id,
      candidateId: application.candidateId,
      recruiterId: recruiter._id,
      openedBy: req.user.id,
      createdWith,
      messages: [
        {
          senderId: req.user.id,
          senderType: "recruiter",
          content: messageContent,
          messageType: createdWith === "custom_message" ? "text" : "predefined",
          metadata: usedTemplateId
            ? { predefinedTemplateId: usedTemplateId }
            : {},
        },
      ],
      unreadByCandidate: 1,
      lastMessageAt: new Date(),
    });

    if (
      ![
        "en_discussion",
        "entretien_planifie",
        "entretien_termine",
        "retenue",
        "embauche",
        "refusee",
      ].includes(application.recruiterStatus)
    ) {
      application.recruiterStatus = "en_discussion";
      application.candidateStatus = mapRecruiterToCandidate("en_discussion");
      pushStatusHistory(
        application,
        "en_discussion",
        application.candidateStatus,
        req.user.id,
        "Premier contact initié",
      );
      if (!application.seenByRecruiter) {
        application.seenByRecruiter = true;
        application.seenAt = new Date();
      }
      await application.save();
    }

    const firstMsg = conversation.messages[conversation.messages.length - 1];
    emitNewMessage(conversation._id.toString(), firstMsg, { applicationId });
    emitConversationUpdate(candidate.userId._id.toString(), {
      _id: conversation._id,
      applicationId,
      lastMessage: firstMsg,
      unreadCount: 1,
      lastMessageAt: conversation.lastMessageAt,
    });
    emitUnreadCount(candidate.userId._id.toString(), { conversations: 1 });

    await Notification.create({
      userId: candidate.userId._id,
      message: `Un recruteur essaye de vous contacter pour "${application.offerId.titre}"`,
      type: "info",
      meta: {
        category: "message",
        conversationId: conversation._id,
        applicationId: application._id,
      },
    });

    res.status(201).json({
      msg: `Message bien envoyé à ${candidate.userId.nom}`,
      conversationId: conversation._id,
      conversation,
    });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ msg: err.msg });
    res.status(500).json({ msg: err.message });
  }
};

export const getPredefinedMessages = async (req, res) => {
  const templates = Object.entries(PREDEFINED_MESSAGES).map(([id, t]) => ({
    id,
    preview: t.template("[Nom]", "[Titre du poste]"),
  }));
  res.json(templates);
};

/* ═══════════════════ PHASE 2 : PROPOSITION D'ENTRETIEN ═══════════════════ */
/**
 * Crée TOUJOURS un entretien (pas de blocage). Permet plusieurs entretiens
 * actifs en parallèle (ex : plusieurs candidats). Le numéro est calculé
 * globalement sur la candidature. Anti-double-clic géré côté frontend.
 */
export const proposeInterview = async (req, res) => {
  try {
    const recruiter = await getRecruiterProfile(req.user.id);
    const { applicationId } = req.params;
    const {
      type,
      meetingLink,
      phoneNumber,
      location,
      duration,
      schedulingMode,
      scheduledAt,
      proposedSlots,
      preparationNotes,
    } = req.body;

    const application = await findOrFailApplication(
      applicationId,
      recruiter._id,
    );

    const allowedStatuses = [
      "consultee",
      "preselection",
      "en_discussion",
      "entretien_planifie",
      "entretien_termine",
      "pending_feedback",
      "shortlisted",
    ];
    if (!allowedStatuses.includes(application.recruiterStatus)) {
      return res.status(400).json({
        msg: "Cette candidature ne peut pas recevoir d'entretien dans son état actuel",
        currentStatus: application.recruiterStatus,
      });
    }

    if (type === "video" && !meetingLink) {
      return res
        .status(400)
        .json({ msg: "Le lien de réunion est requis pour un entretien vidéo" });
    }
    if (type === "phone" && !phoneNumber) {
      return res.status(400).json({ msg: "Le numéro de téléphone est requis" });
    }
    if (type === "in_person" && !location) {
      return res
        .status(400)
        .json({ msg: "L'adresse est requise pour un entretien présentiel" });
    }

    if (schedulingMode === "fixed_date" && !scheduledAt) {
      return res
        .status(400)
        .json({ msg: "La date et l'heure sont requises pour une date fixe" });
    }
    if (schedulingMode === "propose_slots") {
      if (
        !proposedSlots ||
        proposedSlots.length === 0 ||
        proposedSlots.length > 3
      ) {
        return res.status(400).json({ msg: "Proposez entre 1 et 3 créneaux" });
      }
    }

    // Numéro d'entretien = nombre total d'entretiens déjà créés + 1
    const totalInterviews = await Interview.countDocuments({ applicationId });
    const interviewNumber = totalInterviews + 1;

    // Conversation : créée si absente
    let conversation = await Conversation.findOne({ applicationId });
    const candidate = await Candidate.findById(
      application.candidateId,
    ).populate("userId", "nom");

    if (!conversation) {
      const initMessage = INTERVIEW_INIT_MESSAGE.template(candidate.userId.nom);
      conversation = await Conversation.create({
        applicationId,
        offerId: application.offerId._id,
        candidateId: application.candidateId,
        recruiterId: recruiter._id,
        openedBy: req.user.id,
        createdWith: "predefined_message",
        messages: [
          {
            senderId: req.user.id,
            senderType: "system",
            content: initMessage,
            messageType: "predefined",
          },
        ],
        unreadByCandidate: 1,
        lastMessageAt: new Date(),
      });
    }

    const interview = await Interview.create({
      applicationId,
      offerId: application.offerId._id,
      candidateId: application.candidateId,
      recruiterId: recruiter._id,
      conversationId: conversation._id,
      interviewNumber,
      type,
      duration: duration || 30,
      location,
      meetingLink,
      phoneNumber,
      schedulingMode: schedulingMode || "fixed_date",
      scheduledAt:
        schedulingMode === "fixed_date" ? new Date(scheduledAt) : null,
      proposedSlots:
        schedulingMode === "propose_slots"
          ? proposedSlots.map((s) => ({
              date: new Date(s.date),
              chosen: false,
            }))
          : [],
      preparationNotes,
      status: "proposed",
    });

    const interviewCardMessage = {
      senderId: req.user.id,
      senderType: "system",
      content: `📅 Entretien #${interviewNumber} proposé`,
      messageType: "interview_card",
      metadata: { interviewId: interview._id, interviewNumber },
    };
    conversation.messages.push(interviewCardMessage);
    conversation.unreadByCandidate += 1;
    conversation.lastMessageAt = new Date();
    conversation.activeInterviewIds.push(interview._id);
    await conversation.save();

    const lastMsg = conversation.messages[conversation.messages.length - 1];
    interview.interviewMessageId = lastMsg._id;
    await interview.save();

    // La candidature passe à "entretien planifié" (sans régresser un statut avancé)
    if (
      [
        "consultee",
        "preselection",
        "en_discussion",
        "shortlisted",
        "entretien_termine",
        "pending_feedback",
      ].includes(application.recruiterStatus)
    ) {
      application.recruiterStatus = "entretien_planifie";
      application.candidateStatus = "entretien";
      pushStatusHistory(
        application,
        "entretien_planifie",
        "entretien",
        req.user.id,
        `Entretien #${interviewNumber} proposé`,
      );
      await application.save();
    }

    // Real-time — emit a fully populated interview card so both parties
    // render the card instantly without an extra fetch.
    const freshInterview = await Interview.findById(interview._id).lean();

    emitInterviewNew(candidate.userId._id.toString(), {
      _id: interview._id,
      interviewNumber,
      type,
      scheduledAt: interview.scheduledAt,
      duration: interview.duration,
      status: "proposed",
      offerTitle: application.offerId.titre,
    });

    // Ship the message to the room, then immediately patch the card with full data
    emitNewMessage(conversation._id.toString(), lastMsg);
    emitInterviewCardUpdate(conversation._id.toString(), freshInterview);

    await notifyConversationRecipient(conversation, lastMsg, true);

    await Notification.create({
      userId: candidate.userId._id,
      message: `Un entretien #${interviewNumber} vous est proposé pour "${application.offerId.titre}"`,
      type: "validation",
      meta: {
        category: "interview",
        interviewId: interview._id,
        conversationId: conversation._id,
        applicationId: application._id,
        interviewScheduled: !!interview.scheduledAt,
      },
    });

    res.status(201).json({
      msg: `Entretien #${interviewNumber} proposé`,
      interview,
      interviewNumber,
      conversationId: conversation._id,
    });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ msg: err.msg });
    res.status(500).json({ msg: err.message });
  }
};

/* ═══════════════════ PHASE 3 : RÉPONSES CANDIDAT ═══════════════════ */

// Recharge l'interview populée puis émet le patch de carte aux deux participants
const emitCardRefresh = async (interviewId, conversationId) => {
  const fresh = await Interview.findById(interviewId).lean();
  if (fresh && conversationId) {
    emitInterviewCardUpdate(conversationId.toString(), fresh);
  }
  return fresh;
};

export const acceptInterview = async (req, res) => {
  try {
    const candidate = await Candidate.findOne({ userId: req.user.id });
    if (!candidate) {
      return res.status(404).json({ msg: "Profil candidat introuvable" });
    }

    const { interviewId } = req.params;
    const { chosenSlotIndex } = req.body;

    const interview = await Interview.findOne({
      _id: interviewId,
      candidateId: candidate._id,
      status: { $in: ["proposed", "rescheduled_by_recruiter"] },
    });

    if (!interview) {
      return res
        .status(404)
        .json({ msg: "Entretien introuvable ou déjà traité" });
    }

    if (interview.schedulingMode === "propose_slots") {
      if (
        chosenSlotIndex === undefined ||
        chosenSlotIndex < 0 ||
        chosenSlotIndex >= interview.proposedSlots.length
      ) {
        return res
          .status(400)
          .json({ msg: "Veuillez choisir un créneau parmi ceux proposés" });
      }
      interview.proposedSlots[chosenSlotIndex].chosen = true;
      interview.chosenSlot = interview.proposedSlots[chosenSlotIndex].date;
      interview.scheduledAt = interview.proposedSlots[chosenSlotIndex].date;
    }

    interview.status = "confirmed";
    await interview.save();

    const recruiter = await Recruiter.findById(interview.recruiterId).select(
      "userId",
    );

    const conversation = await Conversation.findById(interview.conversationId);
    if (conversation) {
      await pushSystemMessage(conversation, {
        senderId: req.user.id,
        content: `✅ Entretien #${interview.interviewNumber} confirmé`,
        messageType: "interview_response",
        metadata: { interviewId: interview._id },
        toCandidate: false,
      });
    }

    if (recruiter?.userId) {
      await Notification.create({
        userId: recruiter.userId,
        message: `Le candidat a confirmé l'entretien #${interview.interviewNumber}`,
        type: "validation",
        meta: {
          category: "interview",
          interviewId: interview._id,
          conversationId: interview.conversationId,
          applicationId: interview.applicationId,
          interviewScheduled: !!interview.scheduledAt,
        },
      });

      emitInterviewUpdate(recruiter.userId.toString(), {
        _id: interview._id,
        interviewNumber: interview.interviewNumber,
        status: "confirmed",
        scheduledAt: interview.scheduledAt,
      });
    }

    await emitCardRefresh(interview._id, interview.conversationId);

    res.json({ msg: "Entretien confirmé", interview });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const proposeAlternativeDate = async (req, res) => {
  try {
    const candidate = await Candidate.findOne({ userId: req.user.id });
    if (!candidate) {
      return res.status(404).json({ msg: "Profil candidat introuvable" });
    }

    const { interviewId } = req.params;
    const { newDate, message } = req.body;

    if (!newDate) {
      return res.status(400).json({ msg: "La nouvelle date est requise" });
    }
    if (!message || message.trim().length === 0) {
      return res.status(400).json({
        msg: "Une explication est requise quand vous proposez une alternative",
      });
    }

    const interview = await Interview.findOne({
      _id: interviewId,
      candidateId: candidate._id,
      status: { $in: ["proposed", "rescheduled_by_recruiter"] },
    });

    if (!interview) {
      return res
        .status(404)
        .json({ msg: "Entretien introuvable ou déjà traité" });
    }

    interview.status = "rescheduled_by_candidate";
    interview.proposedAlternative = {
      date: new Date(newDate),
      proposedBy: "candidate",
      message: message.trim(),
      proposedAt: new Date(),
    };
    await interview.save();

    const recruiter = await Recruiter.findById(interview.recruiterId).select(
      "userId",
    );

    const conversation = await Conversation.findById(interview.conversationId);
    if (conversation) {
      conversation.messages.push({
        senderId: req.user.id,
        senderType: "candidate",
        content: message.trim(),
        messageType: "negotiate",
        metadata: { interviewId: interview._id, negotiateTag: true },
      });
      conversation.unreadByRecruiter += 1;
      conversation.lastMessageAt = new Date();
      await conversation.save();
      const lastMsg = conversation.messages[conversation.messages.length - 1];
      emitNewMessage(conversation._id.toString(), lastMsg);
    }

    if (recruiter?.userId) {
      await Notification.create({
        userId: recruiter.userId,
        message: `Le candidat propose une nouvelle date pour l'entretien #${interview.interviewNumber}`,
        type: "validation",
        meta: {
          category: "interview",
          interviewId: interview._id,
          conversationId: interview.conversationId,
          applicationId: interview.applicationId,
          interviewScheduled: !!interview.scheduledAt,
        },
      });

      emitInterviewUpdate(recruiter.userId.toString(), {
        _id: interview._id,
        status: "rescheduled_by_candidate",
        proposedAlternative: interview.proposedAlternative,
      });
    }

    await emitCardRefresh(interview._id, interview.conversationId);

    res.json({ msg: "Proposition envoyée", interview });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const declineInterview = async (req, res) => {
  try {
    const candidate = await Candidate.findOne({ userId: req.user.id });
    if (!candidate) {
      return res.status(404).json({ msg: "Profil candidat introuvable" });
    }

    const { interviewId } = req.params;
    const { reason } = req.body;

    const interview = await Interview.findOne({
      _id: interviewId,
      candidateId: candidate._id,
      status: { $in: ["proposed", "rescheduled_by_recruiter"] },
    });

    if (!interview) {
      return res
        .status(404)
        .json({ msg: "Entretien introuvable ou déjà traité" });
    }

    interview.status = "cancelled_by_candidate";
    interview.declineReason = reason;
    interview.cancelledBy = "candidate";
    interview.cancelledAt = new Date();
    await interview.save();

    const recruiter = await Recruiter.findById(interview.recruiterId).select(
      "userId",
    );

    const conversation = await Conversation.findById(interview.conversationId);
    if (conversation) {
      conversation.activeInterviewIds = conversation.activeInterviewIds.filter(
        (id) => id.toString() !== interview._id.toString(),
      );
      await pushSystemMessage(conversation, {
        senderId: req.user.id,
        content: `❌ Le candidat a décliné l'entretien #${interview.interviewNumber}${reason ? ` — Raison: ${reason}` : ""}`,
        messageType: "interview_response",
        metadata: { interviewId: interview._id },
        toCandidate: false,
      });
    }

    if (recruiter?.userId) {
      await Notification.create({
        userId: recruiter.userId,
        message: `Le candidat a décliné l'entretien #${interview.interviewNumber}`,
        type: "info",
        meta: {
          category: "interview",
          interviewId: interview._id,
          conversationId: interview.conversationId,
          applicationId: interview.applicationId,
          interviewScheduled: !!interview.scheduledAt,
        },
      });

      emitInterviewUpdate(recruiter.userId.toString(), {
        _id: interview._id,
        status: "cancelled_by_candidate",
      });
    }

    await emitCardRefresh(interview._id, interview.conversationId);

    res.json({ msg: "Entretien décliné", interview });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* ═══════════════════ PHASE 4 : GESTION RECRUTEUR ═══════════════════ */

export const cancelInterviewByRecruiter = async (req, res) => {
  try {
    const recruiter = await getRecruiterProfile(req.user.id);
    const { interviewId } = req.params;
    const { reason } = req.body;

    if (!reason || reason.trim().length === 0) {
      return res
        .status(400)
        .json({ msg: "La raison d'annulation est obligatoire" });
    }

    const interview = await Interview.findOne({
      _id: interviewId,
      recruiterId: recruiter._id,
      status: {
        $in: [
          "proposed",
          "confirmed",
          "rescheduled_by_candidate",
          "rescheduled_by_recruiter",
        ],
      },
    });

    if (!interview) {
      return res
        .status(404)
        .json({ msg: "Entretien introuvable ou déjà terminé" });
    }

    interview.status = "cancelled_by_recruiter";
    interview.cancellationReason = reason.trim();
    interview.cancelledBy = "recruiter";
    interview.cancelledAt = new Date();
    await interview.save();

    const conversation = await Conversation.findById(interview.conversationId);
    if (conversation) {
      conversation.activeInterviewIds = conversation.activeInterviewIds.filter(
        (id) => id.toString() !== interview._id.toString(),
      );
      await pushSystemMessage(conversation, {
        senderId: req.user.id,
        content: `⚠️ L'entretien #${interview.interviewNumber} a été annulé par le recruteur. Raison: ${reason.trim()}`,
        messageType: "system",
        metadata: { interviewId: interview._id },
        toCandidate: true,
      });
    }

    const candidate = await Candidate.findById(interview.candidateId);
    await Notification.create({
      userId: candidate.userId,
      message: `L'entretien prévu a été annulé par le recruteur`,
      type: "info",
      meta: {
        category: "interview",
        interviewId: interview._id,
        conversationId: interview.conversationId,
        applicationId: interview.applicationId,
        interviewScheduled: !!interview.scheduledAt,
      },
    });

    emitInterviewUpdate(candidate.userId.toString(), {
      _id: interview._id,
      status: "cancelled_by_recruiter",
    });
    await emitCardRefresh(interview._id, interview.conversationId);

    res.json({ msg: "Entretien annulé", interview });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const cancelInterviewByCandidate = async (req, res) => {
  try {
    const candidate = await Candidate.findOne({ userId: req.user.id });
    if (!candidate) {
      return res.status(404).json({ msg: "Profil candidat introuvable" });
    }

    const { interviewId } = req.params;
    const { reason } = req.body;

    if (!reason || reason.trim().length === 0) {
      return res
        .status(400)
        .json({ msg: "La raison d'annulation est obligatoire" });
    }

    const interview = await Interview.findOne({
      _id: interviewId,
      candidateId: candidate._id,
      status: { $in: ["proposed", "confirmed", "rescheduled_by_recruiter"] },
    });

    if (!interview) {
      return res
        .status(404)
        .json({ msg: "Entretien introuvable ou déjà terminé" });
    }

    interview.status = "cancelled_by_candidate";
    interview.cancellationReason = reason.trim();
    interview.cancelledBy = "candidate";
    interview.cancelledAt = new Date();
    await interview.save();

    const recruiter = await Recruiter.findById(interview.recruiterId).select(
      "userId",
    );

    const conversation = await Conversation.findById(interview.conversationId);
    if (conversation) {
      conversation.activeInterviewIds = conversation.activeInterviewIds.filter(
        (id) => id.toString() !== interview._id.toString(),
      );
      await pushSystemMessage(conversation, {
        senderId: req.user.id,
        content: `⚠️ L'entretien #${interview.interviewNumber} a été annulé par le candidat. Raison: ${reason.trim()}`,
        messageType: "system",
        metadata: { interviewId: interview._id },
        toCandidate: false,
      });
    }

    if (recruiter?.userId) {
      await Notification.create({
        userId: recruiter.userId,
        message: `Le candidat a annulé l'entretien #${interview.interviewNumber}`,
        type: "info",
        meta: {
          category: "interview",
          interviewId: interview._id,
          conversationId: interview.conversationId,
          applicationId: interview.applicationId,
          interviewScheduled: !!interview.scheduledAt,
        },
      });

      emitInterviewUpdate(recruiter.userId.toString(), {
        _id: interview._id,
        status: "cancelled_by_candidate",
      });
    }

    await emitCardRefresh(interview._id, interview.conversationId);

    res.json({ msg: "Entretien annulé", interview });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const rescheduleByRecruiter = async (req, res) => {
  try {
    const recruiter = await getRecruiterProfile(req.user.id);
    const { interviewId } = req.params;
    const { newDate, message } = req.body;

    if (!newDate) {
      return res.status(400).json({ msg: "La nouvelle date est requise" });
    }

    const interview = await Interview.findOne({
      _id: interviewId,
      recruiterId: recruiter._id,
      status: { $in: ["confirmed", "rescheduled_by_candidate"] },
    });

    if (!interview) {
      return res.status(404).json({ msg: "Entretien introuvable" });
    }

    interview.scheduledAt = new Date(newDate);
    interview.status = "rescheduled_by_recruiter";
    interview.proposedAlternative = {
      date: new Date(newDate),
      proposedBy: "recruiter",
      message,
      proposedAt: new Date(),
    };
    await interview.save();

    const conversation = await Conversation.findById(interview.conversationId);
    if (conversation) {
      await pushSystemMessage(conversation, {
        senderId: req.user.id,
        content: `🔄 L'entretien #${interview.interviewNumber} a été reprogrammé par le recruteur`,
        messageType: "interview_card",
        metadata: {
          interviewId: interview._id,
          interviewNumber: interview.interviewNumber,
        },
        toCandidate: true,
      });
    }

    const candidate = await Candidate.findById(interview.candidateId);
    await Notification.create({
      userId: candidate.userId,
      message: `L'entretien #${interview.interviewNumber} a été reprogrammé, veuillez confirmer la nouvelle date`,
      type: "validation",
      meta: {
        category: "interview",
        interviewId: interview._id,
        conversationId: interview.conversationId,
        applicationId: interview.applicationId,
        interviewScheduled: !!interview.scheduledAt,
      },
    });

    emitInterviewUpdate(candidate.userId.toString(), {
      _id: interview._id,
      status: "rescheduled_by_recruiter",
      scheduledAt: interview.scheduledAt,
    });
    await emitCardRefresh(interview._id, interview.conversationId);

    res.json({ msg: "Entretien reprogrammé", interview });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const acceptAlternativeDate = async (req, res) => {
  try {
    const recruiter = await getRecruiterProfile(req.user.id);
    const { interviewId } = req.params;

    const interview = await Interview.findOne({
      _id: interviewId,
      recruiterId: recruiter._id,
      status: "rescheduled_by_candidate",
    });

    if (!interview || !interview.proposedAlternative?.date) {
      return res
        .status(404)
        .json({ msg: "Entretien introuvable ou pas de proposition" });
    }

    interview.scheduledAt = interview.proposedAlternative.date;
    interview.status = "confirmed";
    interview.proposedAlternative = undefined;
    await interview.save();

    const conversation = await Conversation.findById(interview.conversationId);
    if (conversation) {
      await pushSystemMessage(conversation, {
        senderId: req.user.id,
        content: `✅ La nouvelle date pour l'entretien #${interview.interviewNumber} a été confirmée`,
        messageType: "interview_response",
        metadata: { interviewId: interview._id },
        toCandidate: true,
      });
    }

    const candidate = await Candidate.findById(interview.candidateId);
    await Notification.create({
      userId: candidate.userId,
      message: `Votre nouvelle date d'entretien #${interview.interviewNumber} a été confirmée`,
      type: "validation",
      meta: {
        category: "interview",
        interviewId: interview._id,
        conversationId: interview.conversationId,
        applicationId: interview.applicationId,
        interviewScheduled: true,
      },
    });

    emitInterviewUpdate(candidate.userId.toString(), {
      _id: interview._id,
      status: "confirmed",
      scheduledAt: interview.scheduledAt,
    });
    await emitCardRefresh(interview._id, interview.conversationId);

    res.json({ msg: "Nouvelle date acceptée", interview });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const markInterviewCompleted = async (req, res) => {
  try {
    const recruiter = await getRecruiterProfile(req.user.id);
    const { interviewId } = req.params;

    const interview = await Interview.findOne({
      _id: interviewId,
      recruiterId: recruiter._id,
      status: "confirmed",
    });

    if (!interview) {
      return res
        .status(404)
        .json({ msg: "Entretien introuvable ou non confirmé" });
    }

    interview.status = "pending_feedback";
    await interview.save();

    // Garde : ne pas régresser un statut déjà avancé
    const application = await Application.findById(interview.applicationId);
    if (
      application &&
      ["entretien_planifie", "entretien_termine"].includes(
        application.recruiterStatus,
      )
    ) {
      application.recruiterStatus = "pending_feedback";
      application.candidateStatus = mapRecruiterToCandidate("pending_feedback");
      pushStatusHistory(
        application,
        "pending_feedback",
        application.candidateStatus,
        req.user.id,
        `Entretien #${interview.interviewNumber} marqué comme terminé`,
      );
      await application.save();
    }

    await emitCardRefresh(interview._id, interview.conversationId);

    res.json({
      msg: "Entretien marqué comme terminé, veuillez donner votre feedback",
      interview,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* ═══════════════════ PHASE 5 : FEEDBACK ═══════════════════ */

export const submitInterviewFeedback = async (req, res) => {
  try {
    const recruiter = await getRecruiterProfile(req.user.id);
    const { interviewId } = req.params;
    const {
      interviewHappened,
      noShowReason,
      noShowDetails,
      rating,
      privateNotes,
      decision,
      rejectionMessage,
    } = req.body;

    const interview = await Interview.findOne({
      _id: interviewId,
      recruiterId: recruiter._id,
      status: { $in: ["pending_feedback", "confirmed"] },
    });

    if (!interview) {
      return res
        .status(404)
        .json({ msg: "Entretien introuvable ou feedback non requis" });
    }

    if (interviewHappened === undefined) {
      return res.status(400).json({ msg: "Indiquez si l'entretien a eu lieu" });
    }

    if (!interviewHappened) {
      if (!noShowReason) {
        return res.status(400).json({
          msg: "La raison est requise si l'entretien n'a pas eu lieu",
        });
      }
      interview.feedback = {
        interviewHappened: false,
        noShowReason,
        noShowDetails,
        completedAt: new Date(),
      };
      interview.status =
        noShowReason === "candidate_absent" ? "no_show_candidate" : "completed";
      await interview.save();
      await emitCardRefresh(interview._id, interview.conversationId);

      return res.json({
        msg: "Feedback enregistré (entretien non tenu)",
        interview,
        canReschedule: true,
      });
    }

    if (!rating) return res.status(400).json({ msg: "La note est requise" });
    if (!decision)
      return res.status(400).json({ msg: "La décision est requise" });

    interview.feedback = {
      interviewHappened: true,
      rating,
      privateNotes,
      decision,
      completedAt: new Date(),
    };
    interview.status = "completed";
    await interview.save();

    const application = await Application.findById(
      interview.applicationId,
    ).populate("offerId");
    const candidate = await Candidate.findById(interview.candidateId);
    const conversation = await Conversation.findById(interview.conversationId);

    switch (decision) {
      case "next_round": {
        application.recruiterStatus = "entretien_termine";
        application.candidateStatus =
          mapRecruiterToCandidate("entretien_termine");
        pushStatusHistory(
          application,
          "entretien_termine",
          application.candidateStatus,
          req.user.id,
          `Entretien #${interview.interviewNumber} terminé - Round suivant prévu`,
        );
        await application.save();
        await emitCardRefresh(interview._id, interview.conversationId);
        res.json({
          msg: "Feedback enregistré. Vous pouvez proposer un nouvel entretien.",
          interview,
          nextAction: "propose_interview",
          nextInterviewNumber: interview.interviewNumber + 1,
        });
        break;
      }
      case "shortlist": {
        application.recruiterStatus = "shortlisted";
        application.candidateStatus = mapRecruiterToCandidate("shortlisted");
        pushStatusHistory(
          application,
          "shortlisted",
          application.candidateStatus,
          req.user.id,
          "Ajouté à la shortlist",
        );
        await application.save();
        await emitCardRefresh(interview._id, interview.conversationId);
        res.json({ msg: "Candidat ajouté à la shortlist", interview });
        break;
      }
      case "reject": {
        application.recruiterStatus = "refusee";
        application.candidateStatus = "non_retenue";
        application.dateDecision = new Date();
        if (rejectionMessage) application.rejectionMessage = rejectionMessage;
        pushStatusHistory(
          application,
          "refusee",
          "non_retenue",
          req.user.id,
          "Rejeté après entretien",
        );
        await application.save();
        await syncNombreCandidatures(application.offerId._id);

        if (conversation) {
          conversation.messages.push({
            senderId: req.user.id,
            senderType: "system",
            content: `Votre candidature pour "${application.offerId.titre}" n'a pas été retenue.${rejectionMessage ? ` Message : ${rejectionMessage}` : ""}`,
            messageType: "rejection",
          });
          conversation.isClosed = true;
          conversation.closedReason = "application_rejected";
          conversation.unreadByCandidate += 1;
          conversation.lastMessageAt = new Date();
          await conversation.save();
          const lastMsg =
            conversation.messages[conversation.messages.length - 1];
          emitNewMessage(conversation._id.toString(), lastMsg);
          emitConversationClosed(conversation._id.toString(), {
            isClosed: true,
            closedBy: "recruiter",
            reason: "application_rejected",
          });
          emitConversationClosedToUser(candidate.userId, {
            conversationId: conversation._id.toString(),
            isClosed: true,
            closedBy: "recruiter",
            reason: "application_rejected",
          });
        }

        await Notification.create({
          userId: candidate.userId,
          message: `Votre candidature pour "${application.offerId.titre}" n'a pas été retenue.${rejectionMessage ? ` Raison: ${rejectionMessage}` : ""}`,
          type: "info",
          meta: {
            category: "application",
            applicationId: application._id,
            conversationId: interview.conversationId,
          },
        });

        emitApplicationUpdate(candidate.userId.toString(), {
          _id: application._id,
          candidateStatus: "non_retenue",
          offerTitle: application.offerId.titre,
        });
        await emitCardRefresh(interview._id, interview.conversationId);
        res.json({ msg: "Candidat rejeté", interview });
        break;
      }
      case "hire": {
        // Mêmes garde-fous que proposeHire : on n'envoie jamais une
        // proposition qui sera rejetée à l'acceptation.
        if (candidate.isWorking) {
          application.recruiterStatus = "shortlisted";
          application.candidateStatus = mapRecruiterToCandidate("shortlisted");
          pushStatusHistory(
            application,
            "shortlisted",
            application.candidateStatus,
            req.user.id,
            "Décision « embaucher » impossible : candidat déjà employé — mis en shortlist",
          );
          await application.save();
          await emitCardRefresh(interview._id, interview.conversationId);
          return res.status(409).json({
            msg: "Ce candidat est actuellement employé. Il doit régulariser sa situation avant de recevoir une proposition d'embauche. Il a été placé en shortlist.",
            code: "CANDIDATE_WORKING",
            interview,
          });
        }

        const blockingRequest = await StatusRequest.findOne({
          candidateId: candidate._id,
          status: { $in: ["pending", "awaiting_recruiter"] },
        });
        if (blockingRequest) {
          application.recruiterStatus = "shortlisted";
          application.candidateStatus = mapRecruiterToCandidate("shortlisted");
          pushStatusHistory(
            application,
            "shortlisted",
            application.candidateStatus,
            req.user.id,
            "Décision « embaucher » différée : demande de statut en cours",
          );
          await application.save();
          await emitCardRefresh(interview._id, interview.conversationId);
          return res.status(409).json({
            msg: "Une demande de changement de statut est en cours pour ce candidat. Réessayez après sa résolution. Il a été placé en shortlist.",
            code: "ACTIVE_REQUEST_EXISTS",
            interview,
          });
        }
        application.recruiterStatus = "retenue";
        application.candidateStatus = "retenue";
        application.hireOfferedAt = new Date();
        pushStatusHistory(
          application,
          "retenue",
          "retenue",
          req.user.id,
          "Proposition d'embauche envoyée",
        );
        await application.save();

        if (conversation) {
          await pushSystemMessage(conversation, {
            senderId: req.user.id,
            content: `🎉 Félicitations ! Le recruteur souhaite vous embaucher pour le poste "${application.offerId.titre}".`,
            messageType: "hire_offer",
            metadata: {
              interviewId: interview._id,
              applicationId: application._id,
            },
            toCandidate: true,
          });
        }

        await Notification.create({
          userId: candidate.userId,
          message: `Félicitations ! Vous avez une proposition d'embauche pour "${application.offerId.titre}" !`,
          type: "validation",
          meta: {
            category: "application",
            applicationId: application._id,
            conversationId: interview.conversationId,
          },
        });

        emitApplicationUpdate(candidate.userId.toString(), {
          _id: application._id,
          candidateStatus: "retenue",
          offerTitle: application.offerId.titre,
        });
        await emitCardRefresh(interview._id, interview.conversationId);
        res.json({
          msg: "Proposition d'embauche envoyée au candidat",
          interview,
          nextAction: "awaiting_candidate_response",
        });
        break;
      }
    }
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* ═══════════════════ PHASE 6 : EMBAUCHE ═══════════════════ */

export const proposeHire = async (req, res) => {
  try {
    const recruiter = await getRecruiterProfile(req.user.id);
    const { applicationId } = req.params;

    const application = await findOrFailApplication(
      applicationId,
      recruiter._id,
    );
    const candidate = await Candidate.findById(
      application.candidateId,
    ).populate("userId", "nom");
    if (candidate.isWorking) {
      return res.status(400).json({
        msg: "Ce candidat est actuellement employé. Il doit régulariser sa situation avant de pouvoir être embauché.",
        code: "CANDIDATE_WORKING",
      });
    }

    const activeStatusRequest = await StatusRequest.findOne({
      candidateId: candidate._id,
      status: { $in: ["pending", "awaiting_recruiter"] },
    });
    if (activeStatusRequest) {
      return res.status(409).json({
        msg: "Une demande de changement de statut est en cours pour ce candidat. Réessayez après sa résolution.",
        code: "ACTIVE_REQUEST_EXISTS",
      });
    }

    const allowedStatuses = [
      "shortlisted",
      "entretien_termine",
      "pending_feedback",
      "en_discussion",
      "preselection",
      "offer_declined",
    ];
    if (!allowedStatuses.includes(application.recruiterStatus)) {
      return res.status(400).json({
        msg: "Cette candidature ne peut pas recevoir de proposition d'embauche dans son état actuel",
        currentStatus: application.recruiterStatus,
      });
    }

    application.recruiterStatus = "retenue";
    application.candidateStatus = "retenue";
    application.hireOfferedAt = new Date();
    pushStatusHistory(
      application,
      "retenue",
      "retenue",
      req.user.id,
      "Proposition d'embauche envoyée",
    );
    await application.save();

    let conversation = await Conversation.findOne({ applicationId });
    if (conversation) {
      await pushSystemMessage(conversation, {
        senderId: req.user.id,
        content: `🎉 Félicitations ! Le recruteur souhaite vous embaucher pour le poste "${application.offerId.titre}".`,
        messageType: "hire_offer",
        metadata: { applicationId: application._id },
        toCandidate: true,
      });
    }

    await Notification.create({
      userId: candidate.userId._id,
      message: `Félicitations ! Vous avez une proposition d'embauche pour "${application.offerId.titre}" !`,
      type: "validation",
      meta: {
        category: "application",
        applicationId: application._id,
      },
    });

    emitApplicationUpdate(candidate.userId._id.toString(), {
      _id: application._id,
      candidateStatus: "retenue",
      offerTitle: application.offerId.titre,
    });

    res.json({ msg: "Proposition d'embauche envoyée", application });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ msg: err.msg });
    res.status(500).json({ msg: err.message });
  }
};

export const cancelHireOffer = async (req, res) => {
  try {
    const recruiter = await getRecruiterProfile(req.user.id);
    const { applicationId } = req.params;
    const { reason } = req.body;

    const application = await findOrFailApplication(
      applicationId,
      recruiter._id,
    );

    if (application.recruiterStatus === "pending_admin_hire") {
      return res.status(400).json({
        msg: "Le candidat a déjà accepté et l'embauche est en cours de validation par l'administration. Vous ne pouvez plus l'annuler.",
        code: "HIRE_PENDING_ADMIN",
      });
    }
    if (application.recruiterStatus !== "retenue") {
      return res
        .status(400)
        .json({ msg: "Pas de proposition d'embauche active" });
    }

    application.recruiterStatus = "shortlisted";
    application.candidateStatus = "en_cours";
    application.hireCancelledAt = new Date();
    application.hireCancelReason = reason;
    pushStatusHistory(
      application,
      "shortlisted",
      "en_cours",
      req.user.id,
      `Proposition d'embauche annulée: ${reason || "sans raison"}`,
    );
    await application.save();

    const conversation = await Conversation.findOne({ applicationId });
    if (conversation) {
      await pushSystemMessage(conversation, {
        senderId: req.user.id,
        content: `La proposition d'embauche a été annulée par le recruteur.`,
        messageType: "hire_cancelled",
        toCandidate: true,
      });
    }

    const candidate = await Candidate.findById(application.candidateId);
    await Notification.create({
      userId: candidate.userId,
      message: "La proposition d'embauche a été annulée par le recruteur.",
      type: "info",
      meta: {
        category: "application",
        applicationId: application._id,
      },
    });
    emitApplicationUpdate(candidate.userId.toString(), {
      _id: application._id,
      candidateStatus: "en_cours",
    });

    res.json({ msg: "Proposition d'embauche annulée", application });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ msg: err.msg });
    res.status(500).json({ msg: err.message });
  }
};

export const acceptHire = async (req, res) => {
  try {
    const candidate = await Candidate.findOne({ userId: req.user.id });
    if (!candidate)
      return res.status(404).json({ msg: "Profil candidat introuvable" });

    const { applicationId } = req.params;

    const application = await Application.findOne({
      _id: applicationId,
      candidateId: candidate._id,
    }).populate("offerId");

    if (!application) {
      return res.status(404).json({ msg: "Candidature introuvable" });
    }

    // Déjà accepté : on renvoie l'état réel au lieu d'une erreur (évite la boucle UI)
    if (application.candidateStatus === "pending_admin_hire") {
      return res.json({
        msg: "Votre acceptation est déjà enregistrée. L'administration doit valider l'embauche auprès de l'ANEM.",
        application,
        pendingAdmin: true,
        alreadyAccepted: true,
      });
    }
    if (application.candidateStatus === "embauchee") {
      return res.json({
        msg: "Cette embauche est déjà confirmée.",
        application,
        alreadyHired: true,
      });
    }
    if (
      application.candidateStatus !== "retenue" ||
      application.recruiterStatus !== "retenue"
    ) {
      return res.status(400).json({
        msg: "Cette proposition d'embauche n'est plus active.",
        code: "HIRE_OFFER_INACTIVE",
        currentStatus: application.candidateStatus,
      });
    }

    if (candidate.isWorking) {
      return res.status(400).json({
        msg: `Vous êtes actuellement enregistré(e) comme employé(e)${
          candidate.employment?.companyNameSnapshot
            ? ` chez ${candidate.employment.companyNameSnapshot}`
            : ""
        }. Demandez d'abord un arrêt de travail depuis « Paramètres → Mon statut professionnel » avant d'accepter une nouvelle embauche.`,
        code: "ALREADY_WORKING",
      });
    }

    // Conflit avec une autre demande de changement de statut
    const existingRequest = await StatusRequest.findOne({
      candidateId: candidate._id,
      status: { $in: ["pending", "awaiting_recruiter"] },
    });

    if (existingRequest) {
      // Même embauche déjà soumise : on resynchronise et on sort proprement.
      if (
        existingRequest.type === "hire" &&
        existingRequest.applicationId?.toString() === application._id.toString()
      ) {
        application.candidateStatus = "pending_admin_hire";
        application.recruiterStatus = "pending_admin_hire";
        if (!application.hireAcceptedAt)
          application.hireAcceptedAt = new Date();
        await application.save();
        return res.json({
          msg: "Votre acceptation est déjà enregistrée. L'administration doit valider l'embauche.",
          application,
          statusRequestId: existingRequest._id,
          pendingAdmin: true,
          alreadyAccepted: true,
        });
      }

      // Une simple demande de statut de recherche est remplacée par l'embauche.
      if (existingRequest.type === "candidate_recherche_actif") {
        existingRequest.status = "cancelled";
        existingRequest.resolvedAt = new Date();
        existingRequest.rejectionReason =
          "Remplacée par une acceptation de proposition d'embauche.";
        existingRequest.addAuditEntry("superseded_by_hire", req.user.id, {
          applicationId: application._id,
        });
        await existingRequest.save();
        try {
          const { emitStatusRequestAdminUpdate } =
            await import("../services/statusSocketEvents.js");
          emitStatusRequestAdminUpdate({
            _id: existingRequest._id,
            status: "cancelled",
          });
        } catch (_) {}
      } else {
        return res.status(409).json({
          msg: `Une demande « ${existingRequest.type} » est en cours de traitement. Attendez sa résolution avant d'accepter cette embauche.`,
          code: "ACTIVE_REQUEST_EXISTS",
          requestType: existingRequest.type,
        });
      }
    }

    const offer = application.offerId;

    application.candidateStatus = "pending_admin_hire";
    application.recruiterStatus = "pending_admin_hire";
    application.hireAcceptedAt = new Date();
    pushStatusHistory(
      application,
      "pending_admin_hire",
      "pending_admin_hire",
      req.user.id,
      "Embauche acceptée — en attente de validation administrative",
    );
    await application.save();

    let statusRequest;
    try {
      statusRequest = new StatusRequest({
        type: "hire",
        origin: "candidate",
        candidateId: candidate._id,
        userId: req.user.id,
        recruiterId: offer.recruteurId,
        companyId: offer.companyId,
        applicationId: application._id,
        offerId: offer._id,
        requestedChange: {
          isWorking: true,
          rechercheActif: false,
          companyId: offer.companyId,
          hiredByRecruiterId: offer.recruteurId,
        },
        reason: "Le candidat a accepté la proposition d'embauche.",
        status: "pending",
      });
      statusRequest.addAuditEntry("created", req.user.id, {
        applicationId: application._id,
      });
      await statusRequest.save();
    } catch (e) {
      // rollback pour ne pas laisser la candidature dans un état incohérent
      application.candidateStatus = "retenue";
      application.recruiterStatus = "retenue";
      application.hireAcceptedAt = undefined;
      await application.save();
      return res.status(409).json({
        msg: "Une demande de changement de statut est déjà en cours. Réessayez dans un instant.",
        code: "ACTIVE_REQUEST_EXISTS",
      });
    }

    const conversation = await Conversation.findOne({ applicationId });
    if (conversation) {
      await pushSystemMessage(conversation, {
        senderId: req.user.id,
        content:
          "✅ Le candidat a accepté la proposition d'embauche. La validation administrative (ANEM) est en cours.",
        messageType: "hire_pending_admin",
        metadata: { applicationId: application._id },
        toCandidate: false,
      });
    }

    const recruiter = await Recruiter.findById(offer.recruteurId);
    if (recruiter?.userId) {
      await Notification.create({
        userId: recruiter.userId,
        message: `Le candidat a accepté votre proposition pour "${offer.titre}". En attente de validation par l'administration (ANEM).`,
        type: "validation",
        meta: {
          category: "employment",
          applicationId: application._id,
          conversationId: conversation?._id,
        },
      });
      emitApplicationUpdate(recruiter.userId.toString(), {
        _id: application._id,
        recruiterStatus: "pending_admin_hire",
        offerTitle: offer.titre,
      });
    }

    const admins = await User.find({ role: "admin" }).select("_id");
    await Promise.all(
      admins.map((a) =>
        Notification.create({
          userId: a._id,
          message: `Nouvelle demande d'embauche à valider pour "${offer.titre}".`,
          type: "info",
          meta: { category: "status_request" },
        }),
      ),
    );

    try {
      const { emitStatusRequestNew } =
        await import("../services/statusSocketEvents.js");
      emitStatusRequestNew({
        _id: statusRequest._id,
        type: "hire",
        status: "pending",
        offerTitle: offer.titre,
      });
    } catch (_) {}

    // Le candidat doit voir sa carte basculer immédiatement
    emitApplicationUpdate(candidate.userId.toString(), {
      _id: application._id,
      candidateStatus: "pending_admin_hire",
      offerTitle: offer.titre,
    });

    res.json({
      msg: "Votre acceptation a été enregistrée. L'administration doit maintenant valider l'embauche auprès de l'ANEM.",
      application,
      statusRequestId: statusRequest._id,
      pendingAdmin: true,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const declineHire = async (req, res) => {
  try {
    const candidate = await Candidate.findOne({ userId: req.user.id });
    const { applicationId } = req.params;
    const { reason } = req.body;

    const application = await Application.findOne({
      _id: applicationId,
      candidateId: candidate._id,
      recruiterStatus: "retenue",
      candidateStatus: "retenue",
    }).populate("offerId");

    if (!application) {
      return res
        .status(404)
        .json({ msg: "Proposition d'embauche introuvable" });
    }

    application.recruiterStatus = "offer_declined";
    application.candidateStatus = "en_cours";
    application.hireDeclinedAt = new Date();
    application.hireDeclineReason = reason;
    pushStatusHistory(
      application,
      "offer_declined",
      "en_cours",
      req.user.id,
      `Embauche déclinée: ${reason || ""}`,
    );
    await application.save();

    const conversation = await Conversation.findOne({ applicationId });
    if (conversation) {
      await pushSystemMessage(conversation, {
        senderId: req.user.id,
        content: `Le candidat a décliné la proposition d'embauche.${reason ? ` Raison: ${reason}` : ""}`,
        messageType: "hire_response",
        toCandidate: false,
      });
    }

    const offer = application.offerId;
    const recruiter = await Recruiter.findById(offer.recruteurId);
    await Notification.create({
      userId: recruiter.userId,
      message: `Le candidat a décliné l'embauche pour "${offer.titre}"`,
      type: "info",
      meta: {
        category: "application",
        applicationId: application._id,
      },
    });
    emitApplicationUpdate(recruiter.userId.toString(), {
      _id: application._id,
      recruiterStatus: "offer_declined",
    });

    res.json({ msg: "Proposition d'embauche déclinée", application });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* ═══════════════════ PHASE 7 : NETTOYAGE CANDIDAT ═══════════════════ */

export const getOtherActiveApplications = async (req, res) => {
  try {
    const candidate = await Candidate.findOne({ userId: req.user.id });

    const hiredApplication = await Application.findOne({
      candidateId: candidate._id,
      candidateStatus: "embauchee",
    });

    if (!hiredApplication) {
      return res.json({ hasHiredApplication: false, otherApplications: [] });
    }

    const otherActiveApplications = await Application.find({
      candidateId: candidate._id,
      _id: { $ne: hiredApplication._id },
      candidateStatus: { $in: ["envoyee", "en_cours", "entretien", "retenue"] },
    })
      .populate({
        path: "offerId",
        select: "titre companyId",
        populate: { path: "companyId", select: "name logo" },
      })
      .lean();

    res.json({
      hasHiredApplication: true,
      hiredApplicationId: hiredApplication._id,
      otherApplications: otherActiveApplications.map((app) => ({
        _id: app._id,
        status: app.candidateStatus,
        offerTitle: app.offerId?.titre || app.offerSnapshot?.titre,
        companyName:
          app.offerId?.companyId?.name || app.offerSnapshot?.entrepriseNom,
      })),
      count: otherActiveApplications.length,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const withdrawAllOtherApplications = async (req, res) => {
  const mongoose = (await import("mongoose")).default;
  const session = await mongoose.startSession();

  try {
    const candidate = await Candidate.findOne({ userId: req.user.id });

    const hiredApplication = await Application.findOne({
      candidateId: candidate._id,
      candidateStatus: "embauchee",
    });

    if (!hiredApplication) {
      return res
        .status(400)
        .json({ msg: "Aucune candidature embauchée trouvée" });
    }

    let withdrawnCount = 0;
    const affectedOfferIds = new Set();
    // Collecte DANS la transaction pour notifier APRÈS sans fenêtre temporelle
    const notifyTargets = [];

    await session.withTransaction(async () => {
      const otherApplications = await Application.find({
        candidateId: candidate._id,
        _id: { $ne: hiredApplication._id },
        candidateStatus: {
          $in: ["envoyee", "en_cours", "entretien", "retenue"],
        },
      })
        .populate("offerId")
        .session(session);

      for (const app of otherApplications) {
        app.candidateStatus = "retiree";
        app.recruiterStatus = "retiree_par_candidat";
        app.withdrawnAt = new Date();
        app.withdrawReason = "Embauché(e) ailleurs";
        app.statusHistory.push({
          candidateStatus: "retiree",
          recruiterStatus: "retiree_par_candidat",
          changedBy: req.user.id,
          changedAt: new Date(),
          note: "Retrait automatique - embauché ailleurs",
        });
        await app.save({ session });

        affectedOfferIds.add(app.offerId._id.toString());

        await Interview.updateMany(
          {
            applicationId: app._id,
            status: {
              $in: [
                "proposed",
                "confirmed",
                "rescheduled_by_candidate",
                "rescheduled_by_recruiter",
              ],
            },
          },
          {
            status: "cancelled_by_candidate",
            cancellationReason: "Le candidat a été embauché ailleurs",
            cancelledBy: "candidate",
            cancelledAt: new Date(),
          },
          { session },
        );

        // Fermer la conversation liée + message système
        const conv = await Conversation.findOne({
          applicationId: app._id,
        }).session(session);
        if (conv && !conv.isClosed) {
          conv.messages.push({
            senderId: req.user.id,
            senderType: "system",
            content: "Le candidat a retiré sa candidature (embauché ailleurs).",
            messageType: "system",
          });
          conv.isClosed = true;
          conv.closedReason = "application_closed";
          conv.unreadByRecruiter += 1;
          conv.lastMessageAt = new Date();
          await conv.save({ session });
        }

        if (app.offerId?.recruteurId) {
          notifyTargets.push({
            recruiterId: app.offerId.recruteurId,
            offerTitle: app.offerId.titre,
            conversationId: conv?._id,
          });
        }

        withdrawnCount++;
      }

      for (const oid of affectedOfferIds) {
        await syncNombreCandidatures(oid, session);
      }
    });

    // Notifications + socket APRÈS la transaction, sur cibles collectées
    for (const t of notifyTargets) {
      const recruiter = await Recruiter.findById(t.recruiterId);
      if (recruiter) {
        await Notification.create({
          userId: recruiter.userId,
          message: `Le candidat a retiré sa candidature pour "${t.offerTitle}" (embauché ailleurs)`,
          type: "info",
          meta: { category: "application" },
        });
        if (t.conversationId) {
          emitConversationClosed(t.conversationId.toString(), {
            isClosed: true,
            closedBy: "candidate",
            reason: "application_withdrawn",
          });
        }
      }
    }

    res.json({
      msg: `${withdrawnCount} candidature(s) retirée(s)`,
      withdrawnCount,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  } finally {
    await session.endSession();
  }
};

/* ═══════════════════ PHASE 8 : CLÔTURE D'OFFRE ═══════════════════ */

export const closeOffer = async (req, res) => {
  const mongoose = (await import("mongoose")).default;
  const session = await mongoose.startSession();

  try {
    const recruiter = await getRecruiterProfile(req.user.id);
    const { offerId } = req.params;
    const { autoReject } = req.body;

    const offer = await Offer.findOne({
      _id: offerId,
      recruteurId: recruiter._id,
    });

    if (!offer) {
      return res.status(404).json({ msg: "Offre introuvable" });
    }

    let rejectedCount = 0;
    const notifyTargets = [];

    await session.withTransaction(async () => {
      offer.actif = false;
      await offer.save({ session });

      const anemOffer = await AnemOffer.findOne({ offerId: offer._id }).session(
        session,
      );
      if (anemOffer) {
        const cancelableStatuses = [
          "pending_review",
          "content_approved",
          "changes_requested",
          "depositing",
          "in_cooldown",
          "failed",
        ];
        if (cancelableStatuses.includes(anemOffer.status)) {
          anemOffer.status = "deleted_by_recruiter";
          anemOffer.deletedByRecruiterAt = new Date();
          anemOffer.addAuditEntry("recruiter_deleted", req.user.id, {
            reason: "offer_closed",
          });
          await anemOffer.save({ session });
        }
      }
      // Cancel any pending hire request tied to this offer
      await StatusRequest.updateMany(
        { offerId: offer._id, type: "hire", status: "pending" },
        {
          $set: {
            status: "cancelled",
            resolvedAt: new Date(),
            rejectionReason: "Offre clôturée par le recruteur",
          },
        },
        { session },
      );

      if (autoReject) {
        const activeApplications = await Application.find({
          offerId: offer._id,
          recruiterStatus: {
            $nin: [
              "embauche",
              "refusee",
              "retiree_par_candidat",
              "annulee_par_candidat",
              "offer_declined",
            ],
          },
        })
          .populate("candidateId")
          .session(session);

        for (const app of activeApplications) {
          app.recruiterStatus = "refusee";
          app.candidateStatus = "non_retenue";
          app.dateDecision = new Date();
          app.rejectionMessage = "Le poste a été pourvu.";
          app.statusHistory.push({
            candidateStatus: "non_retenue",
            recruiterStatus: "refusee",
            changedBy: req.user.id,
            changedAt: new Date(),
            note: "Poste pourvu - offre clôturée",
          });
          await app.save({ session });

          await Interview.updateMany(
            {
              applicationId: app._id,
              status: {
                $in: [
                  "proposed",
                  "confirmed",
                  "rescheduled_by_candidate",
                  "rescheduled_by_recruiter",
                ],
              },
            },
            {
              status: "cancelled_by_recruiter",
              cancellationReason: "Offre clôturée - poste pourvu",
              cancelledBy: "recruiter",
              cancelledAt: new Date(),
            },
            { session },
          );

          const conversation = await Conversation.findOne({
            applicationId: app._id,
          }).session(session);
          if (conversation) {
            conversation.messages.push({
              senderId: req.user.id,
              senderType: "system",
              content:
                "Ce poste a été pourvu. Votre candidature n'a pas été retenue.",
              messageType: "closure",
            });
            conversation.isClosed = true;
            conversation.closedReason = "offer_closed";
            conversation.unreadByCandidate += 1;
            conversation.lastMessageAt = new Date();
            await conversation.save({ session });
          }

          // Collecte pour notif après transaction
          if (app.candidateId?.userId) {
            notifyTargets.push({
              userId: app.candidateId.userId,
              offerTitle: offer.titre,
              conversationId: conversation?._id,
              candidateUserId: app.candidateId.userId,
              applicationId: app._id,
            });
          }
        }

        rejectedCount = activeApplications.length;
      }

      await syncNombreCandidatures(offer._id, session);
    });

    // Notifications + socket APRÈS transaction
    if (autoReject) {
      for (const t of notifyTargets) {
        await Notification.create({
          userId: t.userId,
          message: `Le poste "${t.offerTitle}" a été pourvu. Votre candidature n'a pas été retenue.`,
          type: "info",
          meta: {
            category: "application",
            applicationId: t.applicationId,
          },
        });
        if (t.conversationId) {
          emitConversationClosed(t.conversationId.toString(), {
            isClosed: true,
            closedBy: "recruiter",
            reason: "offer_closed",
          });
        }
        emitApplicationUpdate(t.candidateUserId.toString(), {
          _id: t.applicationId,
          candidateStatus: "non_retenue",
          offerTitle: t.offerTitle,
        });
      }

      return res.json({
        msg: "Offre clôturée et candidats restants notifiés",
        rejectedCount,
      });
    }

    res.json({ msg: "Offre désactivée", offer });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  } finally {
    await session.endSession();
  }
};

/* ═══════════════════ PHASE 9 : EMBAUCHES ═══════════════════ */

export const getMyHires = async (req, res) => {
  try {
    const recruiter = await getRecruiterProfile(req.user.id);
    const { offerId } = req.query;

    const myOfferIds = offerId
      ? [offerId]
      : await Offer.find({ recruteurId: recruiter._id }).distinct("_id");

    const hiredApplications = await Application.find({
      offerId: { $in: myOfferIds },
      recruiterStatus: "embauche",
      deletedByRecruiter: { $ne: true },
    })

      .populate({
        path: "candidateId",
        select: "profilePicture userId telephone",
        populate: { path: "userId", select: "nom email" },
      })
      .populate("offerId", "titre")
      .sort({ hireAcceptedAt: -1 })
      .lean();

    const enriched = hiredApplications.map((app) => ({
      _id: app._id,
      hireAcceptedAt: app.hireAcceptedAt,
      offer: { _id: app.offerId?._id, titre: app.offerId?.titre },
      candidate: {
        _id: app.candidateId?._id,
        nom: app.candidateId?.userId?.nom,
        email: app.candidateId?.userId?.email,
        profilePicture: app.candidateId?.profilePicture,
        telephone: app.candidateId?.telephone,
      },
    }));

    res.json(enriched);
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/** Fire an employee → creates an admin StatusRequest (nothing changes immediately). */
export const removeHire = async (req, res) => {
  try {
    const recruiter = await getRecruiterProfile(req.user.id);
    const { applicationId } = req.params;
    const { reason } = req.body;

    if (!reason || reason.trim().length === 0) {
      return res.status(400).json({ msg: "Un motif est obligatoire." });
    }

    const application = await findOrFailApplication(
      applicationId,
      recruiter._id,
    );

    if (application.recruiterStatus !== "embauche") {
      return res.status(400).json({ msg: "Ce candidat n'est pas embauché." });
    }

    const candidate = await Candidate.findById(
      application.candidateId,
    ).populate("userId", "nom");
    if (!candidate) {
      return res.status(404).json({ msg: "Candidat introuvable." });
    }

    if (!candidate.isWorking) {
      return res.status(400).json({
        msg: "Ce candidat n'est plus enregistré comme employé.",
        code: "NOT_WORKING",
      });
    }

    const existing = await StatusRequest.findOne({
      candidateId: candidate._id,
      status: { $in: ["pending", "awaiting_recruiter"] },
    });

    if (existing) {
      if (
        existing.type === "resignation" &&
        existing.status === "awaiting_recruiter"
      ) {
        existing.status = "cancelled";
        existing.resolvedAt = new Date();
        existing.addAuditEntry("superseded_by_fire", req.user.id, {});
        await existing.save();
      } else {
        return res.status(409).json({
          msg: "Une demande de changement de statut est déjà en cours pour ce candidat.",
          code: "ACTIVE_REQUEST_EXISTS",
          requestType: existing.type,
        });
      }
    }

    const statusRequest = new StatusRequest({
      type: "fire",
      origin: "recruiter",
      candidateId: candidate._id,
      userId: candidate.userId._id,
      recruiterId: recruiter._id,
      companyId: recruiter.companyId?._id || recruiter.companyId,
      applicationId: application._id,
      offerId: application.offerId?._id || application.offerId,
      requestedChange: { isWorking: false, rechercheActif: true },
      reason: reason.trim(),
      status: "pending",
    });
    statusRequest.addAuditEntry("created", req.user.id, {});
    await statusRequest.save();

    await Notification.create({
      userId: candidate.userId._id,
      message:
        "Votre employeur a lancé une procédure de fin de contrat. L'administration va traiter la demande.",
      type: "alerte",
      meta: { category: "status_request" },
    });

    const admins = await User.find({ role: "admin" }).select("_id");
    await Promise.all(
      admins.map((a) =>
        Notification.create({
          userId: a._id,
          message: `Demande de fin de contrat à traiter (${candidate.userId.nom}).`,
          type: "info",
          meta: { category: "status_request" },
        }),
      ),
    );

    try {
      const { emitStatusRequestNew } =
        await import("../services/statusSocketEvents.js");
      emitStatusRequestNew({
        _id: statusRequest._id,
        type: "fire",
        status: "pending",
        candidateName: candidate.userId.nom,
      });
    } catch (_) {}

    res.json({
      msg: "Demande de fin de contrat transmise à l'administration. Rien ne change tant qu'elle n'est pas validée.",
      statusRequestId: statusRequest._id,
    });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ msg: err.msg });
    res.status(500).json({ msg: err.message });
  }
};

/* ═══════════════════ TÂCHES PLANIFIÉES ═══════════════════ */

export const triggerPendingFeedback = async () => {
  const interviews = await Interview.find({ status: "confirmed" });
  let updatedCount = 0;

  for (const interview of interviews) {
    if (interview.isFeedbackDue()) {
      interview.status = "pending_feedback";
      await interview.save();

      const application = await Application.findById(interview.applicationId);
      if (application && application.recruiterStatus === "entretien_planifie") {
        application.recruiterStatus = "pending_feedback";
        application.candidateStatus =
          mapRecruiterToCandidate("pending_feedback");
        application.statusHistory.push({
          candidateStatus: application.candidateStatus,
          recruiterStatus: "pending_feedback",
          changedBy: null,
          note: `Feedback requis pour l'entretien #${interview.interviewNumber}`,
        });
        await application.save();
      }

      const recruiter = await Recruiter.findById(interview.recruiterId);
      if (recruiter) {
        await Notification.create({
          userId: recruiter.userId,
          message: `Action requise : donnez votre feedback sur l'entretien #${interview.interviewNumber}`,
          type: "alerte",
          meta: {
            category: "interview",
            interviewId: interview._id,
            applicationId: interview.applicationId,
          },
        });
      }
      updatedCount++;
    }
  }
  return updatedCount;
};

export const sendInterviewReminders = async () => {
  const now = new Date();
  const in24h = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const isDevelopment = process.env.NODE_ENV !== "production";

  if (isDevelopment) {
    console.log("📧 [DEV MODE] Pas d'envoi de rappels d'entretien");
    return 0;
  }

  const interviews = await Interview.find({
    status: "confirmed",
    scheduledAt: { $gte: now, $lte: in24h },
    reminderSentToCandidate: false,
  })
    .populate("candidateId")
    .populate("recruiterId");

  let sentCount = 0;
  for (const interview of interviews) {
    if (interview.candidateId?.userId) {
      await Notification.create({
        userId: interview.candidateId.userId,
        message: `Rappel : vous avez un entretien demain`,
        type: "info",
        meta: {
          category: "interview",
          interviewId: interview._id,
        },
      });
    }
    if (interview.recruiterId?.userId) {
      await Notification.create({
        userId: interview.recruiterId.userId,
        message: `Rappel : vous avez un entretien demain`,
        type: "info",
        meta: {
          category: "interview",
          interviewId: interview._id,
        },
      });
    }
    interview.reminderSentToCandidate = true;
    interview.reminderSentToRecruiter = true;
    interview.reminderSentAt = new Date();
    await interview.save();
    sentCount++;
  }
  return sentCount;
};

export const deleteOrphanedConversation = async (req, res) => {
  try {
    const recruiter = await getRecruiterProfile(req.user.id);
    const { conversationId } = req.params;

    const conversation = await Conversation.findOne({
      _id: conversationId,
      recruiterId: recruiter._id,
    });

    if (!conversation) {
      return res.status(404).json({ msg: "Conversation introuvable" });
    }

    if (!conversation.candidateDeleted) {
      return res.status(400).json({
        msg: "Seules les conversations liées à un candidat supprimé peuvent être supprimées.",
      });
    }

    await Interview.deleteMany({ conversationId: conversation._id });
    await Conversation.deleteOne({ _id: conversation._id });

    res.json({ msg: "Conversation supprimée de votre historique." });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ msg: err.msg });
    res.status(500).json({ msg: err.message });
  }
};
/* ============================================================
   RECRUITER — DELETE APPLICATION FROM HISTORY (hard cascade)
   ============================================================ */

export const deleteApplicationFromHistory = async (req, res) => {
  try {
    const recruiter = await getRecruiterProfile(req.user.id);
    const { applicationId } = req.params;

    const application = await findOrFailApplication(
      applicationId,
      recruiter._id,
    );

    const deletableStatuses = [
      "refusee",
      "retiree_par_candidat",
      "annulee_par_candidat",
      "offer_declined",
      "embauche",
    ];

    if (!deletableStatuses.includes(application.recruiterStatus)) {
      return res.status(400).json({
        msg: "Seules les candidatures clôturées peuvent être supprimées de l'historique.",
        code: "APPLICATION_ACTIVE",
        currentStatus: application.recruiterStatus,
      });
    }

    if (application.recruiterStatus === "embauche") {
      const candidateDoc = await Candidate.findById(
        application.candidateId,
      ).select("isWorking employment");
      const companyId = recruiter.companyId?._id || recruiter.companyId;
      if (
        candidateDoc?.isWorking &&
        candidateDoc.employment?.companyId?.toString() === companyId?.toString()
      ) {
        return res.status(400).json({
          msg: "Ce candidat est toujours employé par votre entreprise. Terminez d'abord son contrat.",
          code: "STILL_EMPLOYED",
        });
      }
    }

    const activeRequest = await StatusRequest.findOne({
      applicationId: application._id,
      status: { $in: ["pending", "awaiting_recruiter"] },
    });
    if (activeRequest) {
      return res.status(409).json({
        msg: "Une demande liée à cette candidature est en cours de traitement.",
        code: "ACTIVE_REQUEST_EXISTS",
      });
    }

    // Cascade: interviews + conversation
    const conversation = await Conversation.findOne({
      applicationId: application._id,
    });

    await Interview.deleteMany({ applicationId: application._id });
    if (conversation) {
      await Conversation.deleteOne({ _id: conversation._id });
    }

    application.deletedByRecruiter = true;
    application.deletedByRecruiterAt = new Date();
    application.statusHistory.push({
      candidateStatus: application.candidateStatus,
      recruiterStatus: application.recruiterStatus,
      changedBy: req.user.id,
      changedAt: new Date(),
      note: "Candidature supprimée de l'historique par le recruteur",
    });
    await application.save();

    await syncNombreCandidatures(
      application.offerId?._id || application.offerId,
    );

    const candidate = await Candidate.findById(application.candidateId).select(
      "userId",
    );
    if (candidate?.userId) {
      await Notification.create({
        userId: candidate.userId,
        message: `Le recruteur a supprimé la candidature pour "${application.offerId?.titre || "une offre"}" de son historique. La conversation et les entretiens associés ont été supprimés.`,
        type: "info",
        meta: { category: "application", applicationId: application._id },
      });
    }

    try {
      const { logAdminAction } = await import("../models/AdminLog.js");
      // recruiter action, not admin — skipped intentionally
    } catch (_) {}

    res.json({
      msg: "Candidature supprimée de votre historique. Conversation et entretiens supprimés.",
    });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ msg: err.msg });
    res.status(500).json({ msg: err.message });
  }
};
/* ═══════════════════════════════════════════════
   Message automatique de fin d'entretien
   ═══════════════════════════════════════════════ */

export const postFinishedInterviewMessages = async () => {
  const now = new Date();

  const interviews = await Interview.find({
    status: { $in: ["confirmed", "pending_feedback"] },
    finishedMessageSentAt: { $exists: false },
  }).limit(200);

  let sent = 0;

  for (const interview of interviews) {
    const end = interview.getEndTime();
    if (!end || end > now) continue;

    const [recruiter, candidate] = await Promise.all([
      Recruiter.findById(interview.recruiterId).select("userId"),
      Candidate.findById(interview.candidateId).select("userId"),
    ]);
    const senderId = recruiter?.userId || candidate?.userId;

    const conversation = interview.conversationId
      ? await Conversation.findById(interview.conversationId)
      : null;

    if (conversation && senderId) {
      conversation.messages.push({
        senderId,
        senderType: "system",
        content: `⏱️ L'entretien #${interview.interviewNumber} est fini.`,
        messageType: "system",
        metadata: {
          interviewId: interview._id,
          interviewNumber: interview.interviewNumber,
        },
      });
      conversation.unreadByCandidate += 1;
      conversation.unreadByRecruiter += 1;
      conversation.lastMessageAt = new Date();
      await conversation.save();

      const lastMsg = conversation.messages[conversation.messages.length - 1];
      emitNewMessage(conversation._id.toString(), lastMsg);
      await notifyConversationRecipient(conversation, lastMsg, true);
      await notifyConversationRecipient(conversation, lastMsg, false);
    }

    if (candidate?.userId) {
      await Notification.create({
        userId: candidate.userId,
        message: `L'entretien #${interview.interviewNumber} est fini.`,
        type: "info",
        meta: {
          category: "interview",
          interviewId: interview._id,
          conversationId: interview.conversationId,
          applicationId: interview.applicationId,
          interviewScheduled: !!interview.scheduledAt,
        },
      });
    }
    if (recruiter?.userId) {
      await Notification.create({
        userId: recruiter.userId,
        message: `L'entretien #${interview.interviewNumber} est fini. Pensez à renseigner votre feedback.`,
        type: "info",
        meta: {
          category: "interview",
          interviewId: interview._id,
          conversationId: interview.conversationId,
          applicationId: interview.applicationId,
        },
      });
    }

    interview.finishedMessageSentAt = new Date();
    await interview.save();
    sent++;
  }

  return sent;
};
