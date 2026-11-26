import Application from "../models/Application.js";
import Interview from "../models/Interview.js";
import Conversation from "../models/Conversation.js";
import Candidate from "../models/Candidate.js";
import Notification from "../models/Notification.js";
import Offer from "../models/Offer.js";
import User from "../models/User.js";
import { calculateProfileCompletion } from "../utils/profileCompletion.js";
import {
  getFullEligibility,
  REASON_MESSAGES,
} from "../utils/candidateEligibility.js";
import StatusRequest from "../models/StatusRequest.js";

// ══════════════════════════════════════════════════════════════
// FEATURE 2.4: Ajout du paramètre `search` pour filtrer les candidatures
// ══════════════════════════════════════════════════════════════
export const getMyApplications = async (req, res) => {
  try {
    const candidate = await Candidate.findOne({ userId: req.user.id });
    if (!candidate) {
      return res.status(404).json({ msg: "Profil introuvable" });
    }

    const { status, search, page = 1, limit = 20 } = req.query;
    const skip = (page - 1) * limit;

    let query = { candidateId: candidate._id };

    if (status && status !== "all") {
      query.candidateStatus = status;
    }

    // FEATURE 2.4: Recherche dans les candidatures par titre d'offre ou nom d'entreprise
    if (search && search.trim().length > 0) {
      const searchRegex = { $regex: search.trim(), $options: "i" };
      query.$or = [
        { "offerSnapshot.titre": searchRegex },
        { "offerSnapshot.entrepriseNom": searchRegex },
      ];
    }

    const [applications, total] = await Promise.all([
      Application.find(query)
        .sort({ datePostulation: -1 })
        .skip(skip)
        .limit(parseInt(limit))
        .populate({
          path: "offerId",
          select: "titre actif companyId type wilaya",
          populate: { path: "companyId", select: "name logo" },
        })
        .lean(),
      Application.countDocuments(query),
    ]);

    const appIds = applications.map((app) => app._id);

    const [conversations, upcomingInterviews, interviewCounts] =
      await Promise.all([
        Conversation.find({ applicationId: { $in: appIds } })
          .select("applicationId unreadByCandidate lastMessageAt status")
          .lean(),
        Interview.find({
          applicationId: { $in: appIds },
          status: {
            $in: ["proposed", "confirmed", "rescheduled_by_recruiter"],
          },
          scheduledAt: { $gte: new Date() },
        })
          .sort({ scheduledAt: 1 })
          .lean(),
        Interview.aggregate([
          { $match: { applicationId: { $in: appIds } } },
          { $group: { _id: "$applicationId", count: { $sum: 1 } } },
        ]),
      ]);

    const convMap = new Map(
      conversations.map((c) => [c.applicationId.toString(), c]),
    );

    const interviewMap = new Map();
    for (const interview of upcomingInterviews) {
      const appIdStr = interview.applicationId.toString();
      if (!interviewMap.has(appIdStr)) {
        interviewMap.set(appIdStr, interview);
      }
    }

    const countMap = new Map(
      interviewCounts.map((ic) => [ic._id.toString(), ic.count]),
    );

    const enriched = applications.map((app) => {
      const appIdStr = app._id.toString();
      const conversation = convMap.get(appIdStr);
      const upcomingInterview = interviewMap.get(appIdStr);
      const interviewCount = countMap.get(appIdStr) || 0;

      return {
        _id: app._id,
        status: app.candidateStatus,
        source: app.source,
        datePostulation: app.datePostulation,
        offer: app.offerId
          ? {
              _id: app.offerId._id,
              titre: app.offerId.titre,
              entreprise: app.offerId.companyId?.name,
              logo: app.offerId.companyId?.logo,
              type: app.offerId.type,
              wilaya: app.offerId.wilaya,
              actif: app.offerId.actif,
            }
          : {
              titre: app.offerSnapshot?.titre,
              entreprise: app.offerSnapshot?.entrepriseNom,
              actif: false,
              deleted: true,
            },
        hasConversation: !!conversation,
        conversationId: conversation?._id || null,
        unreadMessages: conversation?.unreadByCandidate || 0,
        upcomingInterview: upcomingInterview
          ? {
              _id: upcomingInterview._id,
              scheduledAt: upcomingInterview.scheduledAt,
              type: upcomingInterview.type,
              status: upcomingInterview.status,
              needsResponse: upcomingInterview.status === "proposed",
            }
          : null,
        totalInterviews: interviewCount,
      };
    });

    res.json({
      data: enriched,
      meta: {
        total,
        page: parseInt(page),
        limit: parseInt(limit),
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const getApplicationDetail = async (req, res) => {
  try {
    const candidate = await Candidate.findOne({ userId: req.user.id });
    const { applicationId } = req.params;

    const application = await Application.findOne({
      _id: applicationId,
      candidateId: candidate._id,
    })
      .populate({
        path: "offerId",
        select:
          "titre description type wilaya companyId requirements salaryMin salaryMax",
        populate: {
          path: "companyId",
          select: "name logo website location size description",
        },
      })
      .lean();

    if (!application) {
      return res.status(404).json({ msg: "Candidature introuvable" });
    }

    const [conversation, interviews] = await Promise.all([
      Conversation.findOne({ applicationId })
        .select("_id messages unreadByCandidate status lastMessageAt")
        .lean(),
      Interview.find({ applicationId }).sort({ scheduledAt: -1 }).lean(),
    ]);

    res.json({
      application: {
        _id: application._id,
        status: application.candidateStatus,
        recruiterStatus: application.recruiterStatus,
        source: application.source,
        cvUrl: application.cvUrl,
        coverLetter: application.coverLetter,
        datePostulation: application.datePostulation,
        dateDecision: application.dateDecision,
        rejectionMessage: application.rejectionMessage || null,
      },

      offer: application.offerId || application.offerSnapshot,

      conversation: conversation
        ? {
            exists: true,
            _id: conversation._id,
            unreadCount: conversation.unreadByCandidate,
            messageCount: conversation.messages?.length || 0,
            status: conversation.status,
            lastMessageAt: conversation.lastMessageAt,
          }
        : { exists: false },

      interviews: interviews.map((i) => ({
        _id: i._id,
        type: i.type,
        scheduledAt: i.scheduledAt,
        duration: i.duration,
        location: i.location,
        meetingLink: i.meetingLink,
        status: i.status,
        proposedAlternative: i.proposedAlternative,
        preparationNotes: i.preparationNotes,
        canAccept:
          i.status === "proposed" || i.status === "rescheduled_by_recruiter",
        canCounter:
          i.status === "proposed" || i.status === "rescheduled_by_recruiter",
      })),

      statusHistory: application.statusHistory?.map((h) => ({
        status: h.candidateStatus,
        date: h.changedAt,
        note: h.note,
      })),
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

// ══════════════════════════════════════════════════════════════
// BUG 3 FIX: Ajout des événements Socket.IO lors du retrait
// ══════════════════════════════════════════════════════════════
export const withdrawApplication = async (req, res) => {
  try {
    const candidate = await Candidate.findOne({ userId: req.user.id });
    const { applicationId } = req.params;
    const { reason } = req.body;

    const application = await Application.findOne({
      _id: applicationId,
      candidateId: candidate._id,
    });

    if (!application)
      return res.status(404).json({ msg: "Candidature introuvable" });

    const terminalStatuses = [
      "retiree",
      "cancelled",
      "non_retenue",
      "embauchee",
    ];

    if (application.candidateStatus === "pending_admin_hire") {
      return res.status(400).json({
        msg: "Votre embauche est en cours de validation par l'administration. Vous ne pouvez pas retirer cette candidature.",
        code: "HIRE_PENDING_ADMIN",
      });
    }

    if (terminalStatuses.includes(application.candidateStatus)) {
      if (application.candidateStatus === "embauchee") {
        return res.status(400).json({
          msg: "Vous êtes embauché(e) sur cette offre. Utilisez la fonctionnalité dédiée si vous souhaitez quitter.",
          code: "ALREADY_HIRED",
        });
      }
      return res
        .status(400)
        .json({ msg: "Action impossible pour le statut actuel." });
    }

    if (application.candidateStatus === "retenue") {
      return res.status(400).json({
        msg: "Vous avez une offre d'embauche en attente. Veuillez la décliner avant de retirer votre candidature.",
        code: "HAS_PENDING_HIRE_OFFER",
        applicationId: application._id,
      });
    }

    application.candidateStatus = "retiree";
    application.recruiterStatus = "retiree_par_candidat";
    application.withdrawnAt = new Date();
    application.withdrawReason = reason;

    application.statusHistory.push({
      candidateStatus: "retiree",
      recruiterStatus: "retiree_par_candidat",
      changedBy: req.user.id,
      note: "Retrait volontaire par le candidat",
    });

    await application.save();

    await Interview.updateMany(
      {
        applicationId,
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
        cancellationReason: "Candidature retirée",
        cancelledBy: "candidate",
        cancelledAt: new Date(),
      },
    );

    const conversation = await Conversation.findOne({ applicationId });
    if (conversation && !conversation.isClosed) {
      conversation.messages.push({
        senderId: req.user.id,
        senderType: "system",
        content: "Le candidat a retiré sa candidature.",
        messageType: "system",
      });
      conversation.isClosed = true;
      conversation.closedReason = "application_closed";
      conversation.unreadByRecruiter += 1;
      conversation.lastMessageAt = new Date();
      await conversation.save();

      // ── BUG 3 FIX: Émettre les événements Socket.IO ──
      try {
        const { emitConversationClosed, emitNewMessage } =
          await import("../services/socketEvents.js");
        const lastMsg = conversation.messages[conversation.messages.length - 1];
        emitNewMessage(conversation._id.toString(), lastMsg);
        emitConversationClosed(conversation._id.toString(), {
          isClosed: true,
          closedBy: "candidate",
          reason: "application_withdrawn",
        });
      } catch (socketErr) {
        console.error("Socket emit failed (non-blocking):", socketErr.message);
      }
    }

    // Resync compteur actif (source unique de vérité)
    const { syncNombreCandidatures } =
      await import("./recruitmentFlowController.js");
    await syncNombreCandidatures(application.offerId);

    const offer = await Offer.findById(application.offerId).populate(
      "recruteurId",
    );

    if (offer?.recruteurId?.userId) {
      await Notification.create({
        userId: offer.recruteurId.userId,
        message: `Le candidat a retiré sa candidature pour "${offer.titre}"`,
        type: "info",
      });
    }

    res.json({
      msg: "Candidature retirée. Attention : vous ne pourrez plus postuler à cette offre.",
      isDefinitive: true,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const cancelApplication = async (req, res) => {
  const mongoose = (await import("mongoose")).default;
  const session = await mongoose.startSession();

  try {
    const candidate = await Candidate.findOne({ userId: req.user.id });
    const { applicationId } = req.params;

    await session.withTransaction(async () => {
      const application = await Application.findOneAndUpdate(
        {
          _id: applicationId,
          candidateId: candidate._id,
          candidateStatus: "envoyee",
          seenByRecruiter: false,
          recruiterStatus: "nouvelle",
        },
        {
          $set: {
            candidateStatus: "cancelled",
            recruiterStatus: "annulee_par_candidat",
          },
          $push: {
            statusHistory: {
              candidateStatus: "cancelled",
              recruiterStatus: "annulee_par_candidat",
              changedBy: req.user.id,
              changedAt: new Date(),
              note: "Annulation par le candidat (avant lecture)",
            },
          },
        },
        { new: true, session },
      );

      if (!application) {
        const existing = await Application.findOne({
          _id: applicationId,
          candidateId: candidate._id,
        }).session(session);

        if (!existing) {
          throw { status: 404, msg: "Candidature introuvable" };
        }

        if (existing.seenByRecruiter) {
          throw {
            status: 403,
            msg: "Trop tard pour annuler. Le recruteur a déjà consulté votre candidature. Utilisez l'option 'Retirer' si disponible.",
          };
        }

        throw {
          status: 400,
          msg: "Impossible d'annuler cette candidature dans son état actuel.",
        };
      }

      const { syncNombreCandidatures } =
        await import("./recruitmentFlowController.js");
      await syncNombreCandidatures(application.offerId, session);
    });

    res.json({ msg: "Candidature annulée." });
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ msg: err.msg });
    }
    res.status(500).json({ msg: err.message });
  } finally {
    await session.endSession();
  }
};

export const checkApplicationStatus = async (req, res) => {
  try {
    const candidate = await Candidate.findOne({ userId: req.user.id });
    if (!candidate) return res.status(404).json({ msg: "Profil introuvable" });

    const { offerId } = req.params;
    const user = await User.findById(req.user.id);
    const completion = calculateProfileCompletion(candidate, user);
    const eligibility = await getFullEligibility(candidate, user, completion);

    const eligibilityPayload = {
      canApply: eligibility.canApply,
      reasonCode: eligibility.reasonCode,
      message: eligibility.reasonCode
        ? REASON_MESSAGES[eligibility.reasonCode]
        : null,
      missing: eligibility.missing || [],
      ageStatus: candidate.ageStatus,
      rechercheActif: candidate.rechercheActif,
      isWorking: candidate.isWorking,
      anemStatus: candidate.anem?.status || "not_started",
      seniorPermissionStatus:
        candidate.seniorPermission?.status || "not_requested",
    };

    if (eligibility.reasonCode === "RECHERCHE_ACTIF_OFF") {
      const active = await StatusRequest.findOne({
        candidateId: candidate._id,
        status: { $in: ["pending", "awaiting_recruiter"] },
      }).select("_id type status");
      eligibilityPayload.activeStatusRequest = active || null;
    }

    const application = await Application.findOne({
      offerId,
      candidateId: candidate._id,
    }).lean();

    if (!application) {
      return res.json({
        hasApplied: false,
        status: null,
        canCancel: false,
        canWithdraw: false,
        canApply: eligibility.canApply,
        isClosedForever: false,
        closureMessage: null,
        action: eligibility.canApply ? "apply" : "not_eligible",
        eligibility: eligibilityPayload,
      });
    }

    const { candidateStatus, seenByRecruiter, recruiterStatus } = application;

    let canCancel = false;
    let canWithdraw = false;
    let canApply = false;
    let isClosedForever = false;
    let closureMessage = null;
    let action = "none";

    switch (candidateStatus) {
      case "envoyee":
        if (!seenByRecruiter && recruiterStatus === "nouvelle") {
          canCancel = true;
          action = "cancel";
        } else {
          canWithdraw = true;
          action = "withdraw";
        }
        break;

      case "en_cours":
      case "entretien":
        canWithdraw = true;
        action = "withdraw";
        break;

      case "retenue":
        action = "hire_offer";
        break;

      case "pending_admin_hire":
        action = "pending_admin_hire";
        break;

      case "embauchee":
        isClosedForever = true;
        action = "hired";
        break;

      case "cancelled":
        // Annulée avant lecture : le candidat peut repostuler normalement
        canApply = eligibility.canApply;
        action = eligibility.canApply ? "apply" : "not_eligible";
        break;

      case "retiree":
        isClosedForever = true;
        action = "closed_withdrawn";
        closureMessage =
          "Vous avez retiré cette candidature après consultation par le recruteur. Vous ne pouvez plus postuler à cette offre.";
        break;

      case "non_retenue":
        isClosedForever = true;
        action = "closed_rejected";
        closureMessage =
          "Votre candidature n'a pas été retenue. Vous ne pouvez plus postuler à cette offre.";
        break;

      default:
        action = "none";
    }

    res.json({
      hasApplied: candidateStatus !== "cancelled",
      applicationId: application._id,
      status: candidateStatus,
      recruiterStatus,
      seenByRecruiter,
      datePostulation: application.datePostulation,
      canCancel,
      canWithdraw,
      canApply,
      isClosedForever,
      closureMessage,
      action,
      eligibility: eligibilityPayload,
    });
  } catch (err) {
    console.error("checkApplicationStatus error:", err);
    res.status(500).json({ msg: err.message });
  }
};

// ─────────────────────────────────────────────────────────────
// Sidebar badge counts (conversations w/ unread, interviews needing
// response, applications needing attention). Cheap aggregate queries.
// ─────────────────────────────────────────────────────────────
export const getCandidateBadgeCounts = async (req, res) => {
  try {
    const candidate = await Candidate.findOne({ userId: req.user.id }).select(
      "_id",
    );
    if (!candidate) {
      return res.json({ conversations: 0, interviews: 0, applications: 0 });
    }

    const [convAgg, interviewsNeedingResponse, hireOffers] = await Promise.all([
      Conversation.aggregate([
        {
          $match: {
            candidateId: candidate._id,
            status: "active",
            unreadByCandidate: { $gt: 0 },
          },
        },
        { $count: "count" },
      ]),
      Interview.countDocuments({
        candidateId: candidate._id,
        status: { $in: ["proposed", "rescheduled_by_recruiter"] },
      }),
      // Applications where the candidate has a pending action (hire offer received)
      Application.countDocuments({
        candidateId: candidate._id,
        candidateStatus: "retenue",
      }),
    ]);

    res.json({
      conversations: convAgg[0]?.count || 0,
      interviews: interviewsNeedingResponse,
      applications: hireOffers,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};
