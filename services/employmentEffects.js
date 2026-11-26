import Application from "../models/Application.js";
import Interview from "../models/Interview.js";
import Conversation from "../models/Conversation.js";
import Offer from "../models/Offer.js";
import Recruiter from "../models/Recruiter.js";
import Notification from "../models/Notification.js";
import {
  emitApplicationUpdate,
  emitConversationClosed,
  emitNewMessage,
  emitInterviewUpdate,
} from "./socketEvents.js";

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

/**
 * Recomputes Offer.nombreCandidatures from actual active applications.
 */
export const syncOfferApplicationCount = async (offerId) => {
  if (!offerId) return 0;
  const activeCount = await Application.countDocuments({
    offerId,
    candidateStatus: { $in: ACTIVE_CANDIDATE_STATUSES },
    deletedByRecruiter: { $ne: true },
  });
  await Offer.findByIdAndUpdate(offerId, { nombreCandidatures: activeCount });
  return activeCount;
};

/**
 * Withdraws every active application of a candidate (optionally sparing one),
 * cancels their interviews, closes their conversations, notifies both sides,
 * and re-syncs offer counters.
 *
 * @returns { withdrawnCount, affectedOfferIds }
 */
export const withdrawActiveApplications = async (
  candidate,
  {
    exceptApplicationId = null,
    reason = "Changement de statut d'emploi",
    performedBy = null,
    systemMessage = "Le candidat n'est plus en recherche d'emploi. Cette candidature a été retirée automatiquement.",
    candidateStatus = "retiree",
    recruiterStatus = "retiree_par_candidat",
  } = {},
) => {
  const query = {
    candidateId: candidate._id,
    candidateStatus: { $in: ACTIVE_CANDIDATE_STATUSES },
  };
  if (exceptApplicationId) {
    query._id = { $ne: exceptApplicationId };
  }

  const applications = await Application.find(query).populate({
    path: "offerId",
    select: "titre recruteurId",
  });

  const affectedOfferIds = new Set();
  const recruiterNotifications = [];
  let withdrawnCount = 0;

  for (const app of applications) {
    app.candidateStatus = candidateStatus;
    app.recruiterStatus = recruiterStatus;
    app.withdrawnAt = new Date();
    app.withdrawReason = reason;
    app.statusHistory.push({
      candidateStatus,
      recruiterStatus,
      changedBy: performedBy,
      changedAt: new Date(),
      note: reason,
    });
    await app.save();
    withdrawnCount++;

    if (app.offerId?._id) affectedOfferIds.add(app.offerId._id.toString());

    // --- Cancel interviews ---
    const interviews = await Interview.find({
      applicationId: app._id,
      status: { $in: ACTIVE_INTERVIEW_STATUSES },
    });
    if (interviews.length > 0) {
      await Interview.updateMany(
        { applicationId: app._id, status: { $in: ACTIVE_INTERVIEW_STATUSES } },
        {
          status: "cancelled_by_candidate",
          cancellationReason: reason,
          cancelledBy: "candidate",
          cancelledAt: new Date(),
        },
      );
      for (const iv of interviews) {
        emitInterviewUpdate(candidate.userId.toString(), {
          _id: iv._id,
          status: "cancelled_by_candidate",
        });
      }
    }

    // --- Close conversation ---
    const conversation = await Conversation.findOne({ applicationId: app._id });
    if (conversation && !conversation.isClosed) {
      conversation.messages.push({
        senderId: performedBy || candidate.userId,
        senderType: "system",
        content: systemMessage,
        messageType: "employment_update",
      });
      conversation.isClosed = true;
      conversation.closedReason = "application_closed";
      conversation.unreadByRecruiter =
        (conversation.unreadByRecruiter || 0) + 1;
      conversation.lastMessageAt = new Date();
      await conversation.save();

      const lastMsg = conversation.messages[conversation.messages.length - 1];
      emitNewMessage(conversation._id.toString(), lastMsg);
      emitConversationClosed(conversation._id.toString(), {
        isClosed: true,
        closedBy: "system",
        reason: "employment_change",
      });
    }

    // --- Prepare recruiter notification ---
    if (app.offerId?.recruteurId) {
      recruiterNotifications.push({
        recruiterId: app.offerId.recruteurId,
        offerTitle: app.offerId.titre,
        applicationId: app._id,
      });
    }

    emitApplicationUpdate(candidate.userId.toString(), {
      _id: app._id,
      candidateStatus,
      offerTitle: app.offerId?.titre,
    });
  }

  // --- Re-sync offer counters ---
  for (const offerId of affectedOfferIds) {
    await syncOfferApplicationCount(offerId);
  }

  // --- Notify recruiters ---
  for (const target of recruiterNotifications) {
    try {
      const recruiter = await Recruiter.findById(target.recruiterId).select(
        "userId",
      );
      if (recruiter?.userId) {
        await Notification.create({
          userId: recruiter.userId,
          message: `Une candidature pour "${target.offerTitle}" a été retirée automatiquement (changement de statut du candidat).`,
          type: "info",
          meta: {
            category: "employment",
            applicationId: target.applicationId,
          },
        });
      }
    } catch (err) {
      console.error("Recruiter notification failed:", err.message);
    }
  }

  return { withdrawnCount, affectedOfferIds: [...affectedOfferIds] };
};

/**
 * THE side-effect engine. Call this on EVERY path that changes rechercheActif.
 * Does NOT save the candidate — the caller must `await candidate.save()`.
 */
export const applyRechercheActifChange = async (
  candidate,
  {
    newValue,
    reason = "Changement de statut",
    exceptApplicationId = null,
    performedBy = null,
    notifyCandidate = true,
    candidateMessage = null,
  } = {},
) => {
  const previous = candidate.rechercheActif;
  candidate.rechercheActif = !!newValue;

  let effects = { withdrawnCount: 0, affectedOfferIds: [] };

  if (previous === true && newValue === false) {
    // Job seeking turned OFF → cascade
    candidate.autoriserProposition = false;

    effects = await withdrawActiveApplications(candidate, {
      exceptApplicationId,
      reason,
      performedBy,
    });
  }

  if (notifyCandidate && previous !== !!newValue) {
    await Notification.create({
      userId: candidate.userId,
      message:
        candidateMessage ||
        (newValue
          ? "Votre statut de recherche d'emploi a été activé. Vous pouvez désormais postuler."
          : `Votre statut de recherche d'emploi a été désactivé.${
              effects.withdrawnCount > 0
                ? ` ${effects.withdrawnCount} candidature(s) active(s) ont été retirée(s).`
                : ""
            }`),
      type: newValue ? "validation" : "info",
      meta: { category: "employment" },
    });
  }

  return effects;
};

/**
 * Sets employment (one company max). Does NOT save.
 */
export const setEmployment = async (
  candidate,
  {
    companyId,
    companyNameSnapshot,
    hiredByRecruiterId,
    hiredByRecruiterNameSnapshot,
  },
) => {
  candidate.isWorking = true;
  candidate.employment = {
    companyId: companyId || undefined,
    companyNameSnapshot: companyNameSnapshot || undefined,
    hiredByRecruiterId: hiredByRecruiterId || undefined,
    hiredByRecruiterNameSnapshot: hiredByRecruiterNameSnapshot || undefined,
    hiredAt: new Date(),
  };
};

/**
 * Clears employment. Does NOT save.
 */
export const clearEmployment = (candidate) => {
  candidate.isWorking = false;
  candidate.employment = {
    companyId: undefined,
    companyNameSnapshot: undefined,
    hiredByRecruiterId: undefined,
    hiredByRecruiterNameSnapshot: undefined,
    hiredAt: undefined,
  };
};

/**
 * Locks an underage candidate discovered during ANEM review.
 * Does NOT save the candidate.
 */
export const lockUnderageCandidate = async (
  candidate,
  { performedBy = null, minAgeReachedAt = null } = {},
) => {
  candidate.ageStatus = "underage_locked";
  candidate.dateOfBirthLocked = true;

  const effects = await withdrawActiveApplications(candidate, {
    reason: "Âge légal non atteint",
    performedBy,
    systemMessage:
      "Cette candidature a été retirée : le candidat n'a pas l'âge légal requis.",
  });

  candidate.rechercheActif = false;
  candidate.autoriserProposition = false;

  await Notification.create({
    userId: candidate.userId,
    message: `Votre date de naissance a été corrigée par l'administration. Vous n'avez pas encore l'âge légal requis pour postuler${
      minAgeReachedAt
        ? ` (éligible à partir du ${new Date(minAgeReachedAt).toLocaleDateString("fr-FR")})`
        : ""
    }.`,
    type: "alerte",
    meta: { category: "anem" },
  });

  return effects;
};

export default {
  ACTIVE_CANDIDATE_STATUSES,
  syncOfferApplicationCount,
  withdrawActiveApplications,
  applyRechercheActifChange,
  setEmployment,
  clearEmployment,
  lockUnderageCandidate,
};
