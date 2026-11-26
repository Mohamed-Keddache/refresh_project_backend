// services/companyLifecycle.js
import Company from "../models/Company.js";
import Recruiter from "../models/Recruiter.js";
import Offer from "../models/Offer.js";
import AnemOffer from "../models/AnemOffer.js";
import Application from "../models/Application.js";
import Interview from "../models/Interview.js";
import Conversation from "../models/Conversation.js";
import StatusRequest from "../models/StatusRequest.js";
import Candidate from "../models/Candidate.js";
import Notification from "../models/Notification.js";
import User from "../models/User.js";

import {
  emitApplicationUpdate,
  emitConversationClosed,
  emitNewMessage,
  emitInterviewUpdate,
} from "./socketEvents.js";
import {
  getCompanyMemberUserIds,
  emitCompanyAnemUpdate,
  emitCompanyActivated,
  emitCompanyMembershipChanged,
  emitCompanySuspended,
  emitCompanyDeleted,
  emitRecruiterDetached,
} from "./companySocketEvents.js";

/* ============================================================
   CONSTANTES
   ============================================================ */
export const ACTIVE_CANDIDATE_STATUSES = [
  "envoyee",
  "en_cours",
  "entretien",
  "retenue",
  "pending_admin_hire",
];

const ACTIVE_INTERVIEW_STATUSES = [
  "proposed",
  "confirmed",
  "rescheduled_by_candidate",
  "rescheduled_by_recruiter",
  "pending_feedback",
];

const CANCELABLE_ANEM_OFFER_STATUSES = [
  "pending_review",
  "content_approved",
  "changes_requested",
  "depositing",
  "in_cooldown",
  "failed",
];

/* ============================================================
   OUTILS INTERNES
   ============================================================ */

const syncOfferCount = async (offerId) => {
  if (!offerId) return;
  const activeCount = await Application.countDocuments({
    offerId,
    candidateStatus: { $in: ACTIVE_CANDIDATE_STATUSES },
    deletedByRecruiter: { $ne: true },
  });
  await Offer.findByIdAndUpdate(offerId, { nombreCandidatures: activeCount });
};

/**
 * Arrête totalement une offre : pipeline ANEM, candidatures, entretiens,
 * conversations et demandes de statut associées.
 */
export const stopOffer = async (
  offer,
  { reason = "Offre retirée", performedBy = null, candidateMessage } = {},
) => {
  if (!offer) return;

  /* ----- 1. l'offre elle-même ----- */
  offer.actif = false;
  offer.isRecruiterDeleted = true;
  offer.recruiterDeletedAt = new Date();
  await offer.save();

  /* ----- 2. pipeline ANEM ----- */
  const anemOffer = await AnemOffer.findOne({ offerId: offer._id });
  if (anemOffer && CANCELABLE_ANEM_OFFER_STATUSES.includes(anemOffer.status)) {
    anemOffer.status = "deleted_by_recruiter";
    anemOffer.deletedByRecruiterAt = new Date();
    anemOffer.addAuditEntry("recruiter_deleted", performedBy, { reason });
    await anemOffer.save();
  }

  /* ----- 3. demandes de statut liées à cette offre ----- */
  await StatusRequest.updateMany(
    {
      offerId: offer._id,
      status: { $in: ["pending", "awaiting_recruiter"] },
    },
    {
      $set: {
        status: "cancelled",
        resolvedAt: new Date(),
        rejectionReason: reason,
      },
    },
  );

  /* ----- 4. candidatures actives ----- */
  const applications = await Application.find({
    offerId: offer._id,
    candidateStatus: { $in: ACTIVE_CANDIDATE_STATUSES },
  }).populate({ path: "candidateId", select: "userId" });

  const msg =
    candidateMessage ||
    `L'offre "${offer.titre}" a été retirée. Votre candidature est clôturée.`;

  for (const app of applications) {
    app.candidateStatus = "cancelled";
    app.recruiterStatus = "refusee";
    app.dateDecision = new Date();
    app.rejectionMessage = msg;
    app.statusHistory.push({
      candidateStatus: "cancelled",
      recruiterStatus: "refusee",
      changedBy: performedBy,
      changedAt: new Date(),
      note: reason,
    });
    await app.save();

    /* entretiens */
    const interviews = await Interview.find({
      applicationId: app._id,
      status: { $in: ACTIVE_INTERVIEW_STATUSES },
    });
    if (interviews.length) {
      await Interview.updateMany(
        {
          applicationId: app._id,
          status: { $in: ACTIVE_INTERVIEW_STATUSES },
        },
        {
          status: "cancelled_by_recruiter",
          cancellationReason: reason,
          cancelledBy: "recruiter",
          cancelledAt: new Date(),
        },
      );
      if (app.candidateId?.userId) {
        interviews.forEach((iv) =>
          emitInterviewUpdate(app.candidateId.userId.toString(), {
            _id: iv._id,
            status: "cancelled_by_recruiter",
          }),
        );
      }
    }

    /* conversation */
    const conv = await Conversation.findOne({ applicationId: app._id });
    if (conv && !conv.isClosed) {
      conv.messages.push({
        senderId: performedBy || app.candidateId?.userId,
        senderType: "system",
        content: msg,
        messageType: "closure",
      });
      conv.isClosed = true;
      conv.closedReason = "offer_closed";
      conv.unreadByCandidate = (conv.unreadByCandidate || 0) + 1;
      conv.lastMessageAt = new Date();
      await conv.save();

      const last = conv.messages[conv.messages.length - 1];
      emitNewMessage(conv._id.toString(), last);
      emitConversationClosed(conv._id.toString(), {
        isClosed: true,
        closedBy: "system",
        reason: "offer_closed",
      });
    }

    /* notification + socket candidat */
    if (app.candidateId?.userId) {
      await Notification.create({
        userId: app.candidateId.userId,
        message: msg,
        type: "info",
        meta: { category: "application", applicationId: app._id },
      });
      emitApplicationUpdate(app.candidateId.userId.toString(), {
        _id: app._id,
        candidateStatus: "cancelled",
        offerTitle: offer.titre,
      });
    }
  }

  await syncOfferCount(offer._id);
};

/**
 * Arrête toute l'activité d'un recruteur : ses offres et ses demandes
 * de statut (embauche / fin de contrat) encore ouvertes.
 * N'affecte PAS les employés déjà embauchés.
 */
export const stopRecruiterActivity = async (
  recruiter,
  { reason = "Le recruteur a quitté l'entreprise", performedBy = null } = {},
) => {
  const offers = await Offer.find({
    recruteurId: recruiter._id,
    isRecruiterDeleted: { $ne: true },
  });

  for (const offer of offers) {
    await stopOffer(offer, {
      reason,
      performedBy,
      candidateMessage: `L'offre "${offer.titre}" n'est plus gérée : votre candidature est clôturée.`,
    });
  }

  /* Demandes d'embauche / fin de contrat portées par ce recruteur */
  const pendingRequests = await StatusRequest.find({
    recruiterId: recruiter._id,
    status: { $in: ["pending", "awaiting_recruiter"] },
  }).populate({ path: "candidateId", select: "userId" });

  for (const sr of pendingRequests) {
    sr.status = "cancelled";
    sr.resolvedAt = new Date();
    sr.rejectionReason = reason;
    sr.addAuditEntry("cancelled_recruiter_left", performedBy, {});
    await sr.save();

    if (sr.candidateId?.userId) {
      await Notification.create({
        userId: sr.candidateId.userId,
        message:
          "Une demande de changement de statut vous concernant a été annulée : le recruteur n'est plus rattaché à l'entreprise.",
        type: "info",
        meta: { category: "status_request" },
      });
    }
  }

  return {
    stoppedOffers: offers.length,
    cancelledRequests: pendingRequests.length,
  };
};

/* ============================================================
   DÉTACHEMENT D'UN RECRUTEUR
   ============================================================ */

/**
 * Détache un recruteur de son entreprise et arrête tout ce qui lui appartient.
 * Le profil professionnel est conservé : pas de retour à l'onboarding.
 */
export const detachRecruiter = async (
  recruiter,
  {
    reason = "left_by_recruiter",
    performedBy = null,
    notifyTeam = true,
    notifyRecruiter = false,
    recruiterMessage = null,
  } = {},
) => {
  if (!recruiter.companyId) {
    return { detached: false };
  }

  const companyId = recruiter.companyId;
  const company = await Company.findById(companyId).select("name");
  const companyName = company?.name;

  const humanReason =
    reason === "company_deleted_by_admin"
      ? "L'entreprise a été supprimée par l'administration"
      : reason === "account_deleted"
        ? "Le recruteur a supprimé son compte"
        : reason === "removed_by_admin"
          ? "Détachement décidé par l'administration"
          : "Le recruteur a quitté l'entreprise";

  const stats = await stopRecruiterActivity(recruiter, {
    reason: humanReason,
    performedBy,
  });

  /* On garde le nom du recruteur en instantané sur ses embauches */
  const user = await User.findById(recruiter.userId).select("nom");
  if (user?.nom) {
    await Candidate.updateMany(
      { "employment.hiredByRecruiterId": recruiter._id },
      { $set: { "employment.hiredByRecruiterNameSnapshot": user.nom } },
    );
  }

  /* Membres restants (avant détachement pour les notifier) */
  const memberIdsBefore = await getCompanyMemberUserIds(companyId);

  recruiter.detachFromCompany(reason, companyName);
  await recruiter.save();

  /* Notifications équipe */
  if (notifyTeam) {
    const remaining = memberIdsBefore.filter(
      (id) => id !== recruiter.userId.toString(),
    );
    await Promise.all(
      remaining.map((uid) =>
        Notification.create({
          userId: uid,
          message: `${user?.nom || "Un recruteur"} n'est plus rattaché à ${companyName || "l'entreprise"}.`,
          type: "info",
          meta: { category: "company", companyId },
        }),
      ),
    );
    await emitCompanyMembershipChanged(companyId, {
      event: "member_left",
      recruiterId: recruiter._id,
      nom: user?.nom,
    });
  }

  if (notifyRecruiter) {
    await Notification.create({
      userId: recruiter.userId,
      message:
        recruiterMessage ||
        `Vous n'êtes plus rattaché à ${companyName || "votre entreprise"}.`,
      type: "alerte",
      meta: { category: "company", companyId },
    });
  }

  emitRecruiterDetached(recruiter.userId, {
    companyId,
    companyName,
    reason,
    ...stats,
  });

  const remainingCount = await Recruiter.countDocuments({ companyId });

  return { detached: true, companyName, remainingCount, ...stats };
};

/* ============================================================
   ACTIVATION D'UNE ENTREPRISE (approbation d'une demande)
   ============================================================ */

/**
 * Rend l'entreprise active et rattache le recruteur.
 * `anemAlreadyRegistered` = chemin "déclaration d'identifiant".
 */
export const activateCompanyAndAttach = async (
  company,
  recruiter,
  {
    adminUserId = null,
    via = "created",
    anemRegistered = false,
    anemId = null,
  } = {},
) => {
  company.status = "active";
  company.activatedAt = new Date();
  company.activatedBy = adminUserId;
  company.rejectionReason = undefined;
  company.rejectedAt = undefined;

  if (anemRegistered && anemId) {
    company.anem.status = "registered";
    company.anem.anemId = anemId.trim().toUpperCase();
    company.anem.registeredAt = new Date();
    company.anem.failureReason = undefined;
  }
  await company.save();

  recruiter.attachToCompany(company._id, via);
  await recruiter.save();

  emitCompanyActivated(recruiter.userId, {
    companyId: company._id,
    companyName: company.name,
    status: company.status,
    anemStatus: company.anem?.status,
    anemId: company.anem?.anemId || null,
    canPostOffers: company.canPostOffers(),
    isJoinable: company.isJoinable(),
  });

  await emitCompanyMembershipChanged(
    company._id,
    { event: "member_joined", recruiterId: recruiter._id },
    [recruiter.userId],
  );

  return company;
};

/**
 * Marque l'entreprise comme inscrite à l'ANEM et débloque ses membres.
 */
export const markCompanyAnemRegistered = async (
  company,
  {
    anemId,
    bulletinUrl,
    registration = null,
    adminUserId = null,
    message,
  } = {},
) => {
  company.anem.status = "registered";
  company.anem.anemId = anemId.trim().toUpperCase();
  company.anem.registeredAt = new Date();
  company.anem.failureReason = undefined;
  if (bulletinUrl) company.anem.bulletinUrl = bulletinUrl;
  if (registration) {
    company.anem.registrationId = registration._id;
    company.mirrorLegalFromRegistration(registration);
  }
  if (company.status !== "active" && company.status !== "suspended") {
    company.status = "active";
    company.activatedAt = company.activatedAt || new Date();
    company.activatedBy = company.activatedBy || adminUserId;
  }
  await company.save();

  const memberIds = await getCompanyMemberUserIds(company._id);
  const creatorId = company.createdByUserId?.toString();
  const targets = new Set([...memberIds, creatorId].filter(Boolean));

  await Promise.all(
    [...targets].map((uid) =>
      Notification.create({
        userId: uid,
        message:
          message ||
          `${company.name} est désormais enregistrée auprès de l'ANEM (ID : ${company.anem.anemId}). Vous pouvez publier des offres.`,
        type: "validation",
        meta: { category: "company", companyId: company._id },
      }),
    ),
  );

  await emitCompanyAnemUpdate(
    company._id,
    {
      anemStatus: "registered",
      anemId: company.anem.anemId,
      bulletinUrl: company.anem.bulletinUrl || null,
      companyStatus: company.status,
      canPostOffers: company.canPostOffers(),
      isJoinable: company.isJoinable(),
    },
    [creatorId],
  );

  return company;
};

/* ============================================================
   SUSPENSION / RÉACTIVATION
   ============================================================ */

export const suspendCompany = async (company, { reason, adminUserId }) => {
  company.status = "suspended";
  company.suspension = {
    reason,
    suspendedAt: new Date(),
    suspendedBy: adminUserId,
  };
  await company.save();

  const memberIds = await getCompanyMemberUserIds(company._id);
  await Promise.all(
    memberIds.map((uid) =>
      Notification.create({
        userId: uid,
        message: `${company.name} a été suspendue par l'administration. La création de nouvelles offres est désactivée. Motif : ${reason}`,
        type: "alerte",
        meta: { category: "company", companyId: company._id },
      }),
    ),
  );
  emitCompanySuspended(memberIds, {
    companyId: company._id,
    reason,
    canPostOffers: false,
  });

  return company;
};

export const unsuspendCompany = async (company, { adminUserId }) => {
  company.status = "active";
  company.suspension = undefined;
  company.activatedBy = company.activatedBy || adminUserId;
  await company.save();

  const memberIds = await getCompanyMemberUserIds(company._id);
  await Promise.all(
    memberIds.map((uid) =>
      Notification.create({
        userId: uid,
        message: `La suspension de ${company.name} a été levée.`,
        type: "validation",
        meta: { category: "company", companyId: company._id },
      }),
    ),
  );
  await emitCompanyAnemUpdate(company._id, {
    companyStatus: "active",
    canPostOffers: company.canPostOffers(),
  });

  return company;
};

/* ============================================================
   SUPPRESSION PAR L'ADMIN
   ============================================================ */

/**
 * Même effet que si tous les recruteurs avaient quitté simultanément.
 * L'entreprise est ensuite supprimée.
 */
export const deleteCompanyByAdmin = async (company, { adminUserId }) => {
  const memberIds = await getCompanyMemberUserIds(company._id);
  const recruiters = await Recruiter.find({ companyId: company._id });

  for (const rec of recruiters) {
    await detachRecruiter(rec, {
      reason: "company_deleted_by_admin",
      performedBy: adminUserId,
      notifyTeam: false,
      notifyRecruiter: true,
      recruiterMessage: `L'entreprise ${company.name} a été supprimée par l'administration. Vous pouvez rejoindre ou créer une autre entreprise.`,
    });
  }

  /* Les employés perdent leur rattachement d'entreprise (snapshot conservé) */
  await Candidate.updateMany(
    { "employment.companyId": company._id },
    { $unset: { "employment.companyId": 1 } },
  );

  /* Demandes d'entreprise encore ouvertes sur cette entreprise */
  const CompanyRequest = (await import("../models/CompanyRequest.js")).default;
  await CompanyRequest.updateMany(
    {
      companyId: company._id,
      status: { $in: ["pending", "info_requested"] },
    },
    {
      $set: {
        status: "cancelled",
        resolvedAt: new Date(),
        decisionReason: "Entreprise supprimée par l'administration",
      },
    },
  );

  /* Dossier ANEM */
  const AnemRegistration = (await import("../models/AnemRegistration.js"))
    .default;
  await AnemRegistration.deleteMany({ companyId: company._id });

  const companyName = company.name;
  const companyId = company._id;
  await Company.deleteOne({ _id: company._id });

  emitCompanyDeleted(memberIds, { companyId, companyName });

  return { deleted: true, detachedRecruiters: recruiters.length };
};

export default {
  ACTIVE_CANDIDATE_STATUSES,
  stopOffer,
  stopRecruiterActivity,
  detachRecruiter,
  activateCompanyAndAttach,
  markCompanyAnemRegistered,
  suspendCompany,
  unsuspendCompany,
  deleteCompanyByAdmin,
};
