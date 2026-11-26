import StatusRequest from "../models/StatusRequest.js";
import Candidate from "../models/Candidate.js";
import Recruiter from "../models/Recruiter.js";
import Company from "../models/Company.js";
import Application from "../models/Application.js";
import Offer from "../models/Offer.js";
import User from "../models/User.js";
import Admin from "../models/Admin.js";
import Notification from "../models/Notification.js";
import Conversation from "../models/Conversation.js";
import { logAdminAction } from "../models/AdminLog.js";
import { resolveCandidateEligibility } from "../utils/candidateEligibility.js";
import {
  applyRechercheActifChange,
  setEmployment,
  clearEmployment,
  syncOfferApplicationCount,
} from "../services/employmentEffects.js";
import {
  emitStatusRequestNew,
  emitStatusRequestAdminUpdate,
  emitStatusRequestUpdate,
  emitEmploymentUpdate,
  emitStatusRequestToUsers,
} from "../services/statusSocketEvents.js";
import {
  emitApplicationUpdate,
  emitNewMessage,
  emitConversationClosed,
} from "../services/socketEvents.js";

/* ============================================================
   HELPERS
   ============================================================ */

const TYPE_LABELS = {
  candidate_recherche_actif: "Changement de statut de recherche",
  hire: "Validation d'embauche",
  fire: "Fin de contrat",
  resignation: "Démission / arrêt de travail",
  anem_manual: "Mise à jour ANEM",
};

const notifyAdmins = async (message) => {
  const admins = await Admin.find({
    status: "active",
    $or: [{ label: "super_admin" }, { "permissions.validateRecruiters": true }],
  }).populate("userId", "_id");

  await Promise.all(
    admins.map((a) =>
      Notification.create({
        userId: a.userId._id,
        message,
        type: "info",
        meta: { category: "status_request" },
      }),
    ),
  );
};

const notifyCompanyRecruiters = async (
  companyId,
  message,
  exceptRecruiterId,
) => {
  if (!companyId) return [];
  const query = { companyId };

  if (exceptRecruiterId) query._id = { $ne: exceptRecruiterId };
  const recruiters = await Recruiter.find(query).select("userId");
  await Promise.all(
    recruiters.map((r) =>
      Notification.create({
        userId: r.userId,
        message,
        type: "info",
        meta: { category: "status_request" },
      }),
    ),
  );
  return recruiters.map((r) => r.userId);
};

export const getActiveStatusRequest = async (candidateId) =>
  StatusRequest.findOne({
    candidateId,
    status: { $in: ["pending", "awaiting_recruiter"] },
  });

const pushConversationSystemMessage = async (
  applicationId,
  {
    senderId,
    content,
    messageType = "employment_update",
    toCandidate = true,
    close = false,
  },
) => {
  const conversation = await Conversation.findOne({ applicationId });
  if (!conversation) return;

  conversation.messages.push({
    senderId,
    senderType: "system",
    content,
    messageType,
  });
  if (toCandidate) conversation.unreadByCandidate += 1;
  else conversation.unreadByRecruiter += 1;
  conversation.lastMessageAt = new Date();

  if (close && !conversation.isClosed) {
    conversation.isClosed = true;
    conversation.closedReason = "application_closed";
  }

  await conversation.save();

  const lastMsg = conversation.messages[conversation.messages.length - 1];
  emitNewMessage(conversation._id.toString(), lastMsg);
  if (close) {
    emitConversationClosed(conversation._id.toString(), {
      isClosed: true,
      closedBy: "system",
      reason: "employment_change",
    });
  }
};

const serializeRequest = (r) => ({
  _id: r._id,
  type: r.type,
  typeLabel: TYPE_LABELS[r.type] || r.type,
  origin: r.origin,
  status: r.status,
  requestedChange: r.requestedChange,
  reason: r.reason,
  adminNote: r.adminNote,
  rejectionReason: r.rejectionReason,
  attachments: r.attachments,
  resolvedAt: r.resolvedAt,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
  candidate: r.candidateId
    ? {
        _id: r.candidateId._id || r.candidateId,
        nom: r.candidateId?.userId?.nom,
        email: r.candidateId?.userId?.email,
        profilePicture: r.candidateId?.profilePicture,
        telephone: r.candidateId?.telephone,
        anemId: r.candidateId?.anem?.anemId || null,
        bulletinUrl: r.candidateId?.anem?.bulletinUrl || null,
        rechercheActif: r.candidateId?.rechercheActif,
        isWorking: r.candidateId?.isWorking,
        ageStatus: r.candidateId?.ageStatus,
      }
    : null,
  company: r.companyId
    ? {
        _id: r.companyId._id || r.companyId,
        name: r.companyId?.name,
        logo: r.companyId?.logo,
      }
    : null,
  recruiter: r.recruiterId
    ? {
        _id: r.recruiterId._id || r.recruiterId,
        nom: r.recruiterId?.userId?.nom,
        email: r.recruiterId?.userId?.email,
        position: r.recruiterId?.position,
      }
    : null,
  offer: r.offerId
    ? { _id: r.offerId._id || r.offerId, titre: r.offerId?.titre }
    : null,
  applicationId: r.applicationId?._id || r.applicationId || null,
});

const POPULATE = [
  {
    path: "candidateId",
    select:
      "userId profilePicture telephone rechercheActif isWorking ageStatus anem employment",
    populate: { path: "userId", select: "nom email" },
  },
  { path: "companyId", select: "name logo" },
  {
    path: "recruiterId",
    select: "userId position",
    populate: { path: "userId", select: "nom email" },
  },
  { path: "offerId", select: "titre" },
];

/* ============================================================
   CANDIDATE
   ============================================================ */

export const getMyStatusOverview = async (req, res) => {
  try {
    const candidate = await Candidate.findOne({ userId: req.user.id })
      .populate("employment.companyId", "name logo")
      .populate("employment.hiredByRecruiterId", "userId position");

    if (!candidate)
      return res.status(404).json({ msg: "Profil candidat introuvable" });

    const resolved = await resolveCandidateEligibility(candidate);
    if (resolved.mutated) await candidate.save();

    const activeRequest = await StatusRequest.findOne({
      candidateId: candidate._id,
      status: { $in: ["pending", "awaiting_recruiter"] },
    }).lean();

    const history = await StatusRequest.find({
      candidateId: candidate._id,
      status: { $in: ["approved", "rejected", "cancelled"] },
    })
      .sort({ updatedAt: -1 })
      .limit(10)
      .lean();

    res.json({
      rechercheActif: candidate.rechercheActif,
      isWorking: candidate.isWorking,
      autoriserProposition: candidate.autoriserProposition,
      ageStatus: candidate.ageStatus,
      eligibility: resolved.eligibility,
      employment: candidate.isWorking
        ? {
            companyId:
              candidate.employment?.companyId?._id ||
              candidate.employment?.companyId,
            companyName:
              candidate.employment?.companyId?.name ||
              candidate.employment?.companyNameSnapshot,
            companyLogo: candidate.employment?.companyId?.logo || null,
            recruiterName:
              candidate.employment?.hiredByRecruiterNameSnapshot || null,
            hiredAt: candidate.employment?.hiredAt || null,
          }
        : null,
      canRequestResignation:
        candidate.isWorking &&
        !activeRequest &&
        candidate.ageStatus !== "blocked",
      activeRequest: activeRequest
        ? {
            _id: activeRequest._id,
            type: activeRequest.type,
            typeLabel: TYPE_LABELS[activeRequest.type] || activeRequest.type,
            status: activeRequest.status,
            requestedChange: activeRequest.requestedChange,
            reason: activeRequest.reason,
            createdAt: activeRequest.createdAt,
            cancellable:
              activeRequest.origin === "candidate" &&
              ["pending", "awaiting_recruiter"].includes(
                activeRequest.status,
              ) &&
              activeRequest.type !== "hire",
          }
        : null,
      history: history.map((h) => ({
        _id: h._id,
        type: h.type,
        typeLabel: TYPE_LABELS[h.type] || h.type,
        status: h.status,
        requestedChange: h.requestedChange,
        reason: h.reason,
        rejectionReason: h.rejectionReason,
        resolvedAt: h.resolvedAt,
        createdAt: h.createdAt,
      })),
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const requestRechercheActifChange = async (req, res) => {
  try {
    const { rechercheActif, reason } = req.body;

    if (typeof rechercheActif !== "boolean") {
      return res
        .status(400)
        .json({ msg: "Valeur 'rechercheActif' requise (booléen)." });
    }

    const candidate = await Candidate.findOne({ userId: req.user.id });
    if (!candidate)
      return res.status(404).json({ msg: "Profil candidat introuvable" });

    if (candidate.ageStatus === "underage_locked") {
      return res
        .status(403)
        .json({ msg: "Action non disponible.", code: "UNDERAGE_LOCKED" });
    }
    if (candidate.ageStatus === "blocked") {
      return res
        .status(403)
        .json({ msg: "Action non disponible.", code: "AGE_BLOCKED" });
    }
    if (candidate.rechercheActif === rechercheActif) {
      return res.status(400).json({
        msg: `Votre statut est déjà ${rechercheActif ? "actif" : "inactif"}.`,
      });
    }

    const existing = await getActiveStatusRequest(candidate._id);
    if (existing) {
      return res.status(409).json({
        msg: "Une demande de changement de statut est déjà en cours.",
        code: "ACTIVE_REQUEST_EXISTS",
        requestId: existing._id,
        requestType: existing.type,
      });
    }

    const request = new StatusRequest({
      type: "candidate_recherche_actif",
      origin: "candidate",
      candidateId: candidate._id,
      userId: req.user.id,
      requestedChange: { rechercheActif },
      reason: reason?.trim() || undefined,
      status: "pending",
    });
    request.addAuditEntry("created", req.user.id, { rechercheActif });
    await request.save();
    await Notification.create({
      userId: req.user.id,
      message: `Votre demande pour ${
        rechercheActif ? "activer" : "désactiver"
      } votre recherche d'emploi a été transmise à l'administration.`,
      type: "info",
      meta: { category: "status_request" },
    });

    const user = await User.findById(req.user.id).select("nom");
    await notifyAdmins(
      `${user?.nom || "Un candidat"} demande à ${
        rechercheActif ? "activer" : "désactiver"
      } son statut de recherche d'emploi.`,
    );
    emitStatusRequestNew({
      _id: request._id,
      type: request.type,
      status: request.status,
      candidateName: user?.nom,
    });

    res.status(201).json({
      msg: "Votre demande a été transmise à l'administration.",
      request: {
        _id: request._id,
        type: request.type,
        status: request.status,
        requestedChange: request.requestedChange,
        createdAt: request.createdAt,
      },
    });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({
        msg: "Une demande de changement de statut est déjà en cours.",
        code: "ACTIVE_REQUEST_EXISTS",
      });
    }
    res.status(500).json({ msg: err.message });
  }
};

/** Candidate asks to stop working (démission / arrêt de travail). */
export const requestResignation = async (req, res) => {
  try {
    const { reason } = req.body;

    const candidate = await Candidate.findOne({ userId: req.user.id });
    if (!candidate)
      return res.status(404).json({ msg: "Profil candidat introuvable" });

    if (!candidate.isWorking) {
      return res.status(400).json({
        msg: "Vous n'êtes pas actuellement employé(e).",
        code: "NOT_WORKING",
      });
    }

    const existing = await getActiveStatusRequest(candidate._id);
    if (existing) {
      return res.status(409).json({
        msg: "Une demande est déjà en cours de traitement.",
        code: "ACTIVE_REQUEST_EXISTS",
        requestType: existing.type,
      });
    }

    const companyId = candidate.employment?.companyId;
    const recruiterId = candidate.employment?.hiredByRecruiterId;

    const request = new StatusRequest({
      type: "resignation",
      origin: "candidate",
      candidateId: candidate._id,
      userId: req.user.id,
      recruiterId: recruiterId || undefined,
      companyId: companyId || undefined,
      requestedChange: { isWorking: false, rechercheActif: true },
      reason: reason?.trim() || undefined,
      status: "awaiting_recruiter",
    });
    request.addAuditEntry("created", req.user.id, {
      stage: "awaiting_recruiter",
    });
    await request.save();
    await Notification.create({
      userId: req.user.id,
      message:
        "Votre demande d'arrêt de travail a été envoyée à votre employeur. Vous serez notifié(e) de sa réponse.",
      type: "info",
      meta: { category: "status_request" },
    });

    const user = await User.findById(req.user.id).select("nom");
    const recruiterUserIds = await notifyCompanyRecruiters(
      companyId,
      `${user?.nom || "Un employé"} demande un arrêt de travail / une démission. Votre réponse est requise.`,
    );
    emitStatusRequestToUsers(recruiterUserIds, {
      _id: request._id,
      type: "resignation",
      status: "awaiting_recruiter",
      candidateName: user?.nom,
    });

    res.status(201).json({
      msg: "Votre demande a été envoyée à votre employeur. Une fois acceptée, elle sera traitée par l'administration.",
      request: {
        _id: request._id,
        type: request.type,
        status: request.status,
        createdAt: request.createdAt,
      },
    });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({
        msg: "Une demande est déjà en cours.",
        code: "ACTIVE_REQUEST_EXISTS",
      });
    }
    res.status(500).json({ msg: err.message });
  }
};

export const cancelMyStatusRequest = async (req, res) => {
  try {
    const { id } = req.params;
    const candidate = await Candidate.findOne({ userId: req.user.id });
    if (!candidate)
      return res.status(404).json({ msg: "Profil candidat introuvable" });

    const request = await StatusRequest.findOne({
      _id: id,
      candidateId: candidate._id,
      origin: "candidate",
      type: { $ne: "hire" },
      status: { $in: ["pending", "awaiting_recruiter"] },
    });

    if (!request) {
      return res
        .status(404)
        .json({ msg: "Demande introuvable, non annulable ou déjà traitée." });
    }

    request.status = "cancelled";
    request.resolvedAt = new Date();
    request.addAuditEntry("cancelled_by_candidate", req.user.id, {});
    await request.save();

    emitStatusRequestAdminUpdate({ _id: request._id, status: "cancelled" });

    res.json({ msg: "Demande annulée." });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* ============================================================
   RECRUITER
   ============================================================ */

const getValidatedRecruiter = async (userId) => {
  const recruiter = await Recruiter.findOne({ userId });
  if (!recruiter) throw { status: 404, msg: "Profil recruteur introuvable" };
  if (!recruiter.companyId) {
    throw {
      status: 403,
      msg: "Vous devez être rattaché à une entreprise pour effectuer cette action.",
      code: "NO_COMPANY",
    };
  }
  if (!recruiter.hasCompleteProfile()) {
    throw {
      status: 428,
      msg: "Complétez votre profil professionnel (poste, téléphone, wilaya) avant de continuer.",
      code: "PROFILE_INCOMPLETE",
      missingFields: recruiter.missingProfileFields(),
    };
  }
  return recruiter;
};

/** Recruiter fires an employee of his company → admin request. */
export const requestFire = async (req, res) => {
  try {
    const recruiter = await getValidatedRecruiter(req.user.id);
    const { candidateId, reason } = req.body;

    if (!reason || reason.trim().length === 0) {
      return res.status(400).json({ msg: "Un motif est requis." });
    }

    const candidate = await Candidate.findById(candidateId).populate(
      "userId",
      "nom",
    );
    if (!candidate)
      return res.status(404).json({ msg: "Candidat introuvable" });

    if (
      !candidate.isWorking ||
      candidate.employment?.companyId?.toString() !==
        recruiter.companyId.toString()
    ) {
      return res.status(403).json({
        msg: "Ce candidat n'est pas un employé de votre entreprise.",
        code: "NOT_YOUR_EMPLOYEE",
      });
    }

    // Conflict resolution: an awaiting_recruiter resignation is superseded by the fire.
    const existing = await getActiveStatusRequest(candidate._id);
    if (existing) {
      if (
        existing.type === "resignation" &&
        existing.status === "awaiting_recruiter" &&
        existing.companyId?.toString() === recruiter.companyId.toString()
      ) {
        existing.status = "cancelled";
        existing.resolvedAt = new Date();
        existing.addAuditEntry("superseded_by_fire", req.user.id, {});
        await existing.save();
        await Notification.create({
          userId: candidate.userId._id,
          message:
            "Votre demande d'arrêt de travail a été remplacée par une procédure de fin de contrat initiée par votre employeur.",
          type: "info",
          meta: { category: "status_request" },
        });
      } else {
        return res.status(409).json({
          msg: "Une demande de changement de statut est déjà en cours pour ce candidat.",
          code: "ACTIVE_REQUEST_EXISTS",
          requestType: existing.type,
        });
      }
    }

    const request = new StatusRequest({
      type: "fire",
      origin: "recruiter",
      candidateId: candidate._id,
      userId: candidate.userId._id,
      recruiterId: recruiter._id,
      companyId: recruiter.companyId,
      requestedChange: { isWorking: false, rechercheActif: true },
      reason: reason.trim(),
      status: "pending",
    });
    request.addAuditEntry("created", req.user.id, {});
    await request.save();

    const me = await User.findById(req.user.id).select("nom");
    const company = await Company.findById(recruiter.companyId).select("name");

    await notifyAdmins(
      `${me?.nom || "Un recruteur"} (${company?.name || "entreprise"}) demande la fin de contrat de ${candidate.userId.nom}.`,
    );
    await Notification.create({
      userId: candidate.userId._id,
      message:
        "Votre employeur a lancé une procédure de fin de contrat. L'administration va traiter la demande.",
      type: "alerte",
      meta: { category: "status_request" },
    });
    emitStatusRequestNew({
      _id: request._id,
      type: "fire",
      status: "pending",
      candidateName: candidate.userId.nom,
    });

    res.status(201).json({
      msg: "Demande de fin de contrat transmise à l'administration.",
      request: { _id: request._id, status: request.status },
    });
  } catch (err) {
    if (err.status)
      return res.status(err.status).json({ msg: err.msg, code: err.code });
    if (err.code === 11000) {
      return res.status(409).json({
        msg: "Une demande est déjà en cours pour ce candidat.",
        code: "ACTIVE_REQUEST_EXISTS",
      });
    }
    res.status(500).json({ msg: err.message });
  }
};

export const getRecruiterStatusRequests = async (req, res) => {
  try {
    const recruiter = await getValidatedRecruiter(req.user.id);

    const [awaiting, submitted, history] = await Promise.all([
      StatusRequest.find({
        companyId: recruiter.companyId,
        type: "resignation",
        status: "awaiting_recruiter",
      })
        .sort({ createdAt: -1 })
        .populate(POPULATE)
        .lean(),
      StatusRequest.find({
        companyId: recruiter.companyId,
        type: { $in: ["hire", "fire"] },
        status: "pending",
      })
        .sort({ createdAt: -1 })
        .populate(POPULATE)
        .lean(),
      StatusRequest.find({
        companyId: recruiter.companyId,
        status: { $in: ["approved", "rejected", "cancelled"] },
      })
        .sort({ updatedAt: -1 })
        .limit(30)
        .populate(POPULATE)
        .lean(),
    ]);

    res.json({
      awaitingMyResponse: awaiting.map(serializeRequest),
      pending: submitted.map(serializeRequest),
      history: history.map(serializeRequest),
      counts: { awaiting: awaiting.length, pending: submitted.length },
    });
  } catch (err) {
    if (err.status)
      return res.status(err.status).json({ msg: err.msg, code: err.code });
    res.status(500).json({ msg: err.message });
  }
};

export const respondToResignation = async (req, res) => {
  try {
    const recruiter = await getValidatedRecruiter(req.user.id);
    const { id } = req.params;
    const { accept, reason } = req.body;

    const request = await StatusRequest.findOne({
      _id: id,
      type: "resignation",
      status: "awaiting_recruiter",
      companyId: recruiter.companyId,
    });

    if (!request) {
      return res
        .status(404)
        .json({ msg: "Demande introuvable ou déjà traitée." });
    }

    const candidate = await Candidate.findById(request.candidateId).populate(
      "userId",
      "nom",
    );

    if (accept === true || accept === "true") {
      request.status = "pending";
      request.addAuditEntry("accepted_by_recruiter", req.user.id, {});
      await request.save();

      await notifyAdmins(
        `Un arrêt de travail accepté par l'employeur attend votre validation (${candidate?.userId?.nom || "candidat"}).`,
      );
      await Notification.create({
        userId: request.userId,
        message:
          "Votre employeur a accepté votre demande. Elle est maintenant en cours de traitement par l'administration.",
        type: "validation",
        meta: { category: "status_request" },
      });
      emitStatusRequestNew({
        _id: request._id,
        type: "resignation",
        status: "pending",
        candidateName: candidate?.userId?.nom,
      });
      emitStatusRequestUpdate(request.userId.toString(), {
        _id: request._id,
        status: "pending",
      });

      return res.json({
        msg: "Demande acceptée et transmise à l'administration.",
      });
    }

    request.status = "rejected";
    request.rejectionReason = reason?.trim() || "Refusée par l'employeur.";
    request.resolvedAt = new Date();
    request.addAuditEntry("declined_by_recruiter", req.user.id, { reason });
    await request.save();

    await Notification.create({
      userId: request.userId,
      message: `Votre demande d'arrêt de travail a été refusée par votre employeur. ${request.rejectionReason}`,
      type: "alerte",
      meta: { category: "status_request" },
    });
    emitStatusRequestUpdate(request.userId.toString(), {
      _id: request._id,
      status: "rejected",
    });

    res.json({ msg: "Demande refusée. Le candidat a été notifié." });
  } catch (err) {
    if (err.status)
      return res.status(err.status).json({ msg: err.msg, code: err.code });
    res.status(500).json({ msg: err.message });
  }
};

/* ============================================================
   ADMIN — LISTING
   ============================================================ */

export const getAdminStatusRequests = async (req, res) => {
  try {
    const {
      tab = "candidate",
      status,
      type,
      search,
      page = 1,
      limit = 20,
    } = req.query;

    const query = {};

    if (type) {
      query.type = type;
    } else if (tab === "candidate") {
      query.type = { $in: ["candidate_recherche_actif", "resignation"] };
    } else if (tab === "recruiter") {
      query.type = { $in: ["hire", "fire"] };
    } else if (tab === "manual") {
      query.type = "anem_manual";
    }

    if (status && status !== "all") {
      query.status = status;
    } else if (!status && tab !== "manual") {
      query.status =
        tab === "candidate"
          ? { $in: ["pending", "awaiting_recruiter"] }
          : "pending";
    }

    if (search) {
      const rx = { $regex: search.trim(), $options: "i" };
      const users = await User.find({
        $or: [{ nom: rx }, { email: rx }],
      }).select("_id");
      const candidatesByAnem = await Candidate.find({
        "anem.anemId": rx,
      }).select("_id");
      query.$or = [
        { userId: { $in: users.map((u) => u._id) } },
        { candidateId: { $in: candidatesByAnem.map((c) => c._id) } },
      ];
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);

    const [items, total, counts] = await Promise.all([
      StatusRequest.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parseInt(limit))
        .populate(POPULATE)
        .lean(),
      StatusRequest.countDocuments(query),
      StatusRequest.aggregate([
        {
          $group: {
            _id: { type: "$type", status: "$status" },
            count: { $sum: 1 },
          },
        },
      ]),
    ]);

    const countMap = {};
    counts.forEach((c) => {
      countMap[`${c._id.type}:${c._id.status}`] = c.count;
    });

    res.json({
      data: items.map(serializeRequest),
      meta: {
        total,
        page: parseInt(page),
        limit: parseInt(limit),
        totalPages: Math.ceil(total / parseInt(limit)),
      },
      counts: countMap,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const getAdminStatusRequestCounts = async (req, res) => {
  try {
    const [candidateTab, recruiterTab, awaitingRecruiter] = await Promise.all([
      StatusRequest.countDocuments({
        type: { $in: ["candidate_recherche_actif", "resignation"] },
        status: "pending",
      }),
      StatusRequest.countDocuments({
        type: { $in: ["hire", "fire"] },
        status: "pending",
      }),
      StatusRequest.countDocuments({ status: "awaiting_recruiter" }),
    ]);

    res.json({
      candidate: candidateTab,
      recruiter: recruiterTab,
      awaitingRecruiter,
      total: candidateTab + recruiterTab,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const getAdminStatusRequestDetails = async (req, res) => {
  try {
    const request = await StatusRequest.findById(req.params.id)
      .populate(POPULATE)
      .populate("adminId", "nom")
      .populate("auditLog.performedBy", "nom");

    if (!request) return res.status(404).json({ msg: "Demande introuvable" });

    const payload = serializeRequest(request);

    let application = null;
    if (request.applicationId) {
      application = await Application.findById(request.applicationId)
        .select(
          "candidateStatus recruiterStatus cvUrl datePostulation offerSnapshot",
        )
        .lean();
    }

    res.json({
      ...payload,
      application,
      adminName: request.adminId?.nom || null,
      auditLog: request.auditLog,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* ============================================================
   ADMIN — APPROVE / REJECT
   ============================================================ */

const approveRechercheActif = async (request, candidate, adminId) => {
  const target = !!request.requestedChange?.rechercheActif;
  await applyRechercheActifChange(candidate, {
    newValue: target,
    reason: "Demande approuvée par l'administration",
    performedBy: adminId,
    notifyCandidate: true,
  });
  await candidate.save();
  return {
    message: `Statut de recherche mis à jour : ${target ? "actif" : "inactif"}.`,
  };
};

const approveHire = async (request, candidate, adminId, req) => {
  const application = await Application.findById(
    request.applicationId,
  ).populate("offerId", "titre companyId recruteurId hiresNeeded");
  if (!application) {
    throw { status: 400, msg: "La candidature liée est introuvable." };
  }
  if (candidate.isWorking) {
    throw {
      status: 400,
      msg: "Ce candidat est déjà enregistré comme employé. Régularisez sa situation d'abord.",
    };
  }

  const [company, recruiter] = await Promise.all([
    Company.findById(request.companyId).select("name"),
    Recruiter.findById(request.recruiterId).populate("userId", "nom"),
  ]);

  // 1) Application → embauche
  application.recruiterStatus = "embauche";
  application.candidateStatus = "embauchee";
  application.dateDecision = new Date();
  if (!application.hireAcceptedAt) application.hireAcceptedAt = new Date();
  application.statusHistory.push({
    candidateStatus: "embauchee",
    recruiterStatus: "embauche",
    changedBy: adminId,
    changedAt: new Date(),
    note: "Embauche validée par l'administration",
  });
  await application.save();

  // 2) Employment
  await setEmployment(candidate, {
    companyId: request.companyId,
    companyNameSnapshot: company?.name,
    hiredByRecruiterId: request.recruiterId,
    hiredByRecruiterNameSnapshot: recruiter?.userId?.nom,
  });

  // 3) rechercheActif OFF + side-effect engine (withdraw others)
  const effects = await applyRechercheActifChange(candidate, {
    newValue: false,
    reason: "Embauche validée par l'administration",
    exceptApplicationId: application._id,
    performedBy: adminId,
    notifyCandidate: false,
  });
  await candidate.save();

  await syncOfferApplicationCount(
    application.offerId?._id || application.offerId,
  );

  await pushConversationSystemMessage(application._id, {
    senderId: adminId,
    content: `🎉 L'embauche a été validée par l'administration. Bienvenue chez ${company?.name || "l'entreprise"} !`,
    messageType: "employment_update",
    toCandidate: true,
  });

  await Notification.create({
    userId: candidate.userId,
    message: `Félicitations ! Votre embauche chez ${company?.name || "l'entreprise"} est officiellement validée.${
      effects.withdrawnCount > 0
        ? ` ${effects.withdrawnCount} autre(s) candidature(s) ont été retirée(s).`
        : ""
    }`,
    type: "validation",
    meta: { category: "employment", applicationId: application._id },
  });

  if (recruiter?.userId?._id) {
    await Notification.create({
      userId: recruiter.userId._id,
      message: `L'embauche pour "${application.offerId?.titre || "votre offre"}" a été validée par l'administration.`,
      type: "validation",
      meta: { category: "employment", applicationId: application._id },
    });
    emitApplicationUpdate(recruiter.userId._id.toString(), {
      _id: application._id,
      recruiterStatus: "embauche",
      offerTitle: application.offerId?.titre,
    });
    emitStatusRequestUpdate(recruiter.userId._id.toString(), {
      _id: request._id,
      status: "approved",
    });
  }

  emitApplicationUpdate(candidate.userId.toString(), {
    _id: application._id,
    candidateStatus: "embauchee",
    offerTitle: application.offerId?.titre,
  });

  // Quota info for the recruiter
  let quotaInfo = null;
  const offerId = application.offerId?._id || application.offerId;
  const offerDoc = await Offer.findById(offerId).select("hiresNeeded titre");
  if (offerDoc?.hiresNeeded) {
    const hiredCount = await Application.countDocuments({
      offerId,
      recruiterStatus: "embauche",
    });
    if (hiredCount >= offerDoc.hiresNeeded) {
      quotaInfo = {
        quotaReached: true,
        hiredCount,
        hiresNeeded: offerDoc.hiresNeeded,
      };
    }
  }

  return {
    message: "Embauche validée.",
    withdrawnCount: effects.withdrawnCount,
    quotaInfo,
  };
};

const approveTermination = async (request, candidate, adminId) => {
  const wasResignation = request.type === "resignation";
  const companyName =
    candidate.employment?.companyNameSnapshot ||
    (await Company.findById(candidate.employment?.companyId).select("name"))
      ?.name;
  const companyId = candidate.employment?.companyId;

  clearEmployment(candidate);

  await applyRechercheActifChange(candidate, {
    newValue: true,
    reason: wasResignation
      ? "Arrêt de travail validé"
      : "Fin de contrat validée",
    performedBy: adminId,
    notifyCandidate: false,
  });
  await candidate.save();

  await Notification.create({
    userId: candidate.userId,
    message: wasResignation
      ? `Votre arrêt de travail chez ${companyName || "votre employeur"} est validé. Votre statut de recherche d'emploi a été réactivé.`
      : `Nous sommes désolés, votre contrat chez ${companyName || "votre employeur"} a pris fin. Votre statut de recherche d'emploi a été réactivé.`,
    type: wasResignation ? "validation" : "alerte",
    meta: { category: "employment" },
  });

  await notifyCompanyRecruiters(
    companyId,
    wasResignation
      ? `Un arrêt de travail a été validé par l'administration. L'employé ne fait plus partie de l'entreprise.`
      : `Une fin de contrat a été validée par l'administration.`,
  );

  return {
    message: wasResignation
      ? "Arrêt de travail validé."
      : "Fin de contrat validée.",
  };
};

export const approveStatusRequest = async (req, res) => {
  try {
    const { id } = req.params;
    const { adminNote } = req.body;

    const request = await StatusRequest.findOne({
      _id: id,
      status: "pending",
    });

    if (!request) {
      return res
        .status(404)
        .json({ msg: "Demande introuvable ou déjà traitée." });
    }

    const candidate = await Candidate.findById(request.candidateId);
    if (!candidate) {
      return res.status(404).json({ msg: "Candidat introuvable." });
    }

    let result;
    switch (request.type) {
      case "candidate_recherche_actif":
        result = await approveRechercheActif(request, candidate, req.user.id);
        break;
      case "hire":
        result = await approveHire(request, candidate, req.user.id, req);
        break;
      case "fire":
      case "resignation":
        result = await approveTermination(request, candidate, req.user.id);
        break;
      default:
        return res
          .status(400)
          .json({ msg: "Ce type de demande ne peut pas être approuvé ici." });
    }

    request.status = "approved";
    request.adminId = req.user.id;
    request.adminNote = adminNote?.trim() || undefined;
    request.resolvedAt = new Date();
    request.addAuditEntry("approved_by_admin", req.user.id, { adminNote });
    await request.save();

    const actionMap = {
      candidate_recherche_actif: "status_request_approved",
      hire: "hire_request_approved",
      fire: "fire_request_approved",
      resignation: "resignation_approved",
    };
    await logAdminAction(
      req.user.id,
      actionMap[request.type] || "status_request_approved",
      { type: "status_request", id: request._id },
      { candidateId: candidate._id, requestType: request.type },
      req,
    );

    emitStatusRequestAdminUpdate({ _id: request._id, status: "approved" });
    emitStatusRequestUpdate(candidate.userId.toString(), {
      _id: request._id,
      status: "approved",
    });
    emitEmploymentUpdate(candidate.userId.toString(), {
      rechercheActif: candidate.rechercheActif,
      isWorking: candidate.isWorking,
    });

    res.json({ msg: result.message, ...result });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ msg: err.msg });
    res.status(500).json({ msg: err.message });
  }
};

export const rejectStatusRequest = async (req, res) => {
  try {
    const { id } = req.params;
    const { rejectionReason } = req.body;

    const request = await StatusRequest.findOne({ _id: id, status: "pending" });
    if (!request) {
      return res
        .status(404)
        .json({ msg: "Demande introuvable ou déjà traitée." });
    }

    const candidate = await Candidate.findById(request.candidateId);
    const reason = rejectionReason?.trim();

    // Hire rejection → application returns to rejected
    if (request.type === "hire" && request.applicationId) {
      const application = await Application.findById(
        request.applicationId,
      ).populate("offerId", "titre recruteurId");
      if (application) {
        application.recruiterStatus = "refusee";
        application.candidateStatus = "non_retenue";
        application.dateDecision = new Date();
        application.rejectionMessage =
          reason || "L'embauche n'a pas été validée par l'administration.";
        application.statusHistory.push({
          candidateStatus: "non_retenue",
          recruiterStatus: "refusee",
          changedBy: req.user.id,
          changedAt: new Date(),
          note: "Embauche refusée par l'administration",
        });
        await application.save();
        await syncOfferApplicationCount(
          application.offerId?._id || application.offerId,
        );

        await pushConversationSystemMessage(application._id, {
          senderId: req.user.id,
          content: `L'embauche n'a pas pu être validée par l'administration.${reason ? ` Motif : ${reason}` : ""}`,
          messageType: "employment_update",
          toCandidate: true,
          close: true,
        });

        if (candidate?.userId) {
          await Notification.create({
            userId: candidate.userId,
            message: `Votre embauche pour "${application.offerId?.titre || "l'offre"}" n'a pas été validée par l'administration.${reason ? ` Motif : ${reason}` : ""}`,
            type: "alerte",
            meta: { category: "application", applicationId: application._id },
          });
          emitApplicationUpdate(candidate.userId.toString(), {
            _id: application._id,
            candidateStatus: "non_retenue",
          });
        }

        const recruiter = await Recruiter.findById(
          request.recruiterId || application.offerId?.recruteurId,
        ).select("userId");
        if (recruiter?.userId) {
          await Notification.create({
            userId: recruiter.userId,
            message: `L'embauche pour "${application.offerId?.titre || "votre offre"}" a été refusée par l'administration.${reason ? ` Motif : ${reason}` : ""}`,
            type: "alerte",
            meta: { category: "application", applicationId: application._id },
          });
          emitStatusRequestUpdate(recruiter.userId.toString(), {
            _id: request._id,
            status: "rejected",
          });
        }
      }
    } else if (candidate?.userId) {
      const labels = {
        candidate_recherche_actif:
          "Votre demande de changement de statut de recherche a été refusée.",
        fire: "La procédure de fin de contrat vous concernant a été refusée par l'administration.",
        resignation:
          "Votre demande d'arrêt de travail a été refusée par l'administration.",
      };
      await Notification.create({
        userId: candidate.userId,
        message: `${labels[request.type] || "Votre demande a été refusée."}${reason ? ` Motif : ${reason}` : ""}`,
        type: "alerte",
        meta: { category: "status_request" },
      });

      if (request.type === "fire" && request.recruiterId) {
        const recruiter = await Recruiter.findById(request.recruiterId).select(
          "userId",
        );
        if (recruiter?.userId) {
          await Notification.create({
            userId: recruiter.userId,
            message: `Votre demande de fin de contrat a été refusée par l'administration.${reason ? ` Motif : ${reason}` : ""}`,
            type: "alerte",
            meta: { category: "status_request" },
          });
          emitStatusRequestUpdate(recruiter.userId.toString(), {
            _id: request._id,
            status: "rejected",
          });
        }
      }
    }

    request.status = "rejected";
    request.adminId = req.user.id;
    request.rejectionReason = reason || undefined;
    request.resolvedAt = new Date();
    request.addAuditEntry("rejected_by_admin", req.user.id, { reason });
    await request.save();

    const actionMap = {
      candidate_recherche_actif: "status_request_rejected",
      hire: "hire_request_rejected",
      fire: "fire_request_rejected",
      resignation: "resignation_rejected",
    };
    await logAdminAction(
      req.user.id,
      actionMap[request.type] || "status_request_rejected",
      { type: "status_request", id: request._id },
      { reason, requestType: request.type },
      req,
    );

    emitStatusRequestAdminUpdate({ _id: request._id, status: "rejected" });
    if (candidate?.userId) {
      emitStatusRequestUpdate(candidate.userId.toString(), {
        _id: request._id,
        status: "rejected",
      });
    }

    res.json({ msg: "Demande refusée." });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* ============================================================
   ADMIN — MANUAL ANEM UPDATE (Tab 3)
   ============================================================ */

export const searchCandidatesForStatus = async (req, res) => {
  try {
    const { q, limit = 15 } = req.query;
    if (!q || q.trim().length < 2) return res.json({ data: [] });

    const rx = { $regex: q.trim(), $options: "i" };
    const users = await User.find({
      role: "candidat",
      $or: [{ nom: rx }, { email: rx }],
    }).select("_id");

    const candidates = await Candidate.find({
      $or: [
        { userId: { $in: users.map((u) => u._id) } },
        { "anem.anemId": rx },
      ],
    })
      .limit(Math.min(parseInt(limit) || 15, 40))
      .populate("userId", "nom email")
      .populate("employment.companyId", "name logo")
      .select(
        "userId profilePicture telephone rechercheActif isWorking ageStatus anem employment seniorPermission",
      )
      .lean();

    res.json({
      data: candidates.map((c) => ({
        candidateId: c._id,
        nom: c.userId?.nom,
        email: c.userId?.email,
        profilePicture: c.profilePicture,
        telephone: c.telephone,
        anemId: c.anem?.anemId || null,
        anemStatus: c.anem?.status || "not_started",
        ageStatus: c.ageStatus,
        rechercheActif: c.rechercheActif,
        isWorking: c.isWorking,
        seniorPermissionStatus: c.seniorPermission?.status || "not_requested",
        employment: c.isWorking
          ? {
              companyId:
                c.employment?.companyId?._id || c.employment?.companyId,
              companyName:
                c.employment?.companyId?.name ||
                c.employment?.companyNameSnapshot,
              recruiterName: c.employment?.hiredByRecruiterNameSnapshot,
              hiredAt: c.employment?.hiredAt,
            }
          : null,
      })),
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const getAdminCandidateStatusPanel = async (req, res) => {
  try {
    const { candidateId } = req.params;
    const candidate = await Candidate.findById(candidateId)
      .populate("userId", "nom email")
      .populate("employment.companyId", "name logo");

    if (!candidate)
      return res.status(404).json({ msg: "Candidat introuvable" });

    const resolved = await resolveCandidateEligibility(candidate);
    if (resolved.mutated) await candidate.save();

    const active = await getActiveStatusRequest(candidate._id);
    const history = await StatusRequest.find({ candidateId: candidate._id })
      .sort({ createdAt: -1 })
      .limit(15)
      .populate("adminId", "nom")
      .lean();

    res.json({
      candidateId: candidate._id,
      nom: candidate.userId?.nom,
      email: candidate.userId?.email,
      profilePicture: candidate.profilePicture,
      telephone: candidate.telephone,
      ageStatus: candidate.ageStatus,
      age: resolved.age ? Math.floor(resolved.age) : null,
      rechercheActif: candidate.rechercheActif,
      isWorking: candidate.isWorking,
      autoriserProposition: candidate.autoriserProposition,
      anem: {
        status: candidate.anem?.status || "not_started",
        anemId: candidate.anem?.anemId || null,
        bulletinUrl: candidate.anem?.bulletinUrl || null,
      },
      seniorPermission: {
        status: candidate.seniorPermission?.status || "not_requested",
      },
      eligibility: resolved.eligibility,
      employment: candidate.isWorking
        ? {
            companyId:
              candidate.employment?.companyId?._id ||
              candidate.employment?.companyId,
            companyName:
              candidate.employment?.companyId?.name ||
              candidate.employment?.companyNameSnapshot,
            recruiterName: candidate.employment?.hiredByRecruiterNameSnapshot,
            hiredAt: candidate.employment?.hiredAt,
          }
        : null,
      activeRequest: active
        ? { _id: active._id, type: active.type, status: active.status }
        : null,
      history: history.map((h) => ({
        _id: h._id,
        type: h.type,
        typeLabel: TYPE_LABELS[h.type] || h.type,
        status: h.status,
        reason: h.reason,
        rejectionReason: h.rejectionReason,
        adminName: h.adminId?.nom,
        createdAt: h.createdAt,
        resolvedAt: h.resolvedAt,
      })),
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const manualStatusUpdate = async (req, res) => {
  try {
    const {
      candidateId,
      rechercheActif,
      isWorking,
      companyId,
      companyName,
      hiredByRecruiterId,
      reason,
    } = req.body;

    const candidate = await Candidate.findById(candidateId);
    if (!candidate)
      return res.status(404).json({ msg: "Candidat introuvable" });

    if (typeof rechercheActif !== "boolean" && typeof isWorking !== "boolean") {
      return res.status(400).json({
        msg: "Indiquez au moins un changement (rechercheActif ou isWorking).",
      });
    }

    const active = await getActiveStatusRequest(candidate._id);
    if (active) {
      return res.status(409).json({
        msg: "Une demande est en cours de traitement pour ce candidat. Résolvez-la d'abord.",
        code: "ACTIVE_REQUEST_EXISTS",
        requestId: active._id,
        requestType: active.type,
      });
    }

    const previous = {
      rechercheActif: candidate.rechercheActif,
      isWorking: candidate.isWorking,
    };

    // Employment
    if (typeof isWorking === "boolean" && isWorking !== candidate.isWorking) {
      if (isWorking) {
        let resolvedName = companyName;
        if (companyId && !resolvedName) {
          const company = await Company.findById(companyId).select("name");
          resolvedName = company?.name;
        }
        let recruiterName;
        if (hiredByRecruiterId) {
          const rec = await Recruiter.findById(hiredByRecruiterId).populate(
            "userId",
            "nom",
          );
          recruiterName = rec?.userId?.nom;
        }
        await setEmployment(candidate, {
          companyId: companyId || undefined,
          companyNameSnapshot: resolvedName,
          hiredByRecruiterId: hiredByRecruiterId || undefined,
          hiredByRecruiterNameSnapshot: recruiterName,
        });
      } else {
        clearEmployment(candidate);
      }
    }

    // Recherche actif (side-effect engine)
    let effects = { withdrawnCount: 0 };
    if (
      typeof rechercheActif === "boolean" &&
      rechercheActif !== candidate.rechercheActif
    ) {
      effects = await applyRechercheActifChange(candidate, {
        newValue: rechercheActif,
        reason: reason || "Mise à jour ANEM (administration)",
        performedBy: req.user.id,
        notifyCandidate: true,
      });
    }

    await candidate.save();

    const request = new StatusRequest({
      type: "anem_manual",
      origin: "admin",
      candidateId: candidate._id,
      userId: candidate.userId,
      companyId: companyId || undefined,
      recruiterId: hiredByRecruiterId || undefined,
      requestedChange: {
        rechercheActif:
          typeof rechercheActif === "boolean" ? rechercheActif : undefined,
        isWorking: typeof isWorking === "boolean" ? isWorking : undefined,
        companyId: companyId || undefined,
        hiredByRecruiterId: hiredByRecruiterId || undefined,
      },
      reason:
        reason?.trim() || "Mise à jour manuelle suite à communication ANEM",
      status: "approved",
      adminId: req.user.id,
      resolvedAt: new Date(),
    });
    request.addAuditEntry("manual_update_by_admin", req.user.id, { previous });
    await request.save();

    await logAdminAction(
      req.user.id,
      "anem_manual_status_update",
      { type: "status_request", id: request._id },
      { candidateId: candidate._id, previous, rechercheActif, isWorking },
      req,
    );

    await Notification.create({
      userId: candidate.userId,
      message: `Votre situation a été mise à jour par l'administration (recherche d'emploi : ${
        candidate.rechercheActif ? "active" : "inactive"
      }, en poste : ${candidate.isWorking ? "oui" : "non"}).`,
      type: "info",
      meta: { category: "employment" },
    });

    emitEmploymentUpdate(candidate.userId.toString(), {
      rechercheActif: candidate.rechercheActif,
      isWorking: candidate.isWorking,
    });
    emitStatusRequestAdminUpdate({ _id: request._id, status: "approved" });

    res.json({
      msg: "Statut mis à jour avec succès.",
      rechercheActif: candidate.rechercheActif,
      isWorking: candidate.isWorking,
      withdrawnCount: effects.withdrawnCount || 0,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export default {
  getMyStatusOverview,
  requestRechercheActifChange,
  requestResignation,
  cancelMyStatusRequest,
  getActiveStatusRequest,
  requestFire,
  getRecruiterStatusRequests,
  respondToResignation,
  getAdminStatusRequests,
  getAdminStatusRequestCounts,
  getAdminStatusRequestDetails,
  approveStatusRequest,
  rejectStatusRequest,
  searchCandidatesForStatus,
  getAdminCandidateStatusPanel,
  manualStatusUpdate,
};
