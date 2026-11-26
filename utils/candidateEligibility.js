import SystemSettings from "../models/SystemSettings.js";

const getAgeSettings = async () => {
  const [minAge, seniorThreshold, blockedAge] = await Promise.all([
    SystemSettings.getSetting("candidate_min_age", 19),
    SystemSettings.getSetting("candidate_senior_threshold_age", 50),
    SystemSettings.getSetting("candidate_blocked_age", 100),
  ]);
  return {
    minAge: Number(minAge) || 19,
    seniorThreshold: Number(seniorThreshold) || 50,
    blockedAge: Number(blockedAge) || 100,
  };
};

export const getCandidateAgeSettings = getAgeSettings;

const MS_PER_YEAR = 365.25 * 24 * 60 * 60 * 1000;

export const computeAge = (dateOfBirth) => {
  if (!dateOfBirth) return null;
  const dob = new Date(dateOfBirth);
  if (isNaN(dob.getTime())) return null;
  return (Date.now() - dob.getTime()) / MS_PER_YEAR;
};

export const getMinAgeReachedAt = (dateOfBirth, minAge) => {
  if (!dateOfBirth) return null;
  const dob = new Date(dateOfBirth);
  if (isNaN(dob.getTime())) return null;
  const d = new Date(dob);
  d.setFullYear(d.getFullYear() + minAge);
  return d;
};

const ANEM_IN_FLIGHT = [
  "draft",
  "pending",
  "pending_verification",
  "pending_correction",
  "in_progress",
];

/**
 * Resolves the candidate's age bracket and performs the one-time
 * "became senior" migration. Idempotent — safe to call on every read.
 *
 * Returns { mutated, age, ageStatus, isSenior, settings, minAgeReachedAt, eligibility }
 * The caller MUST `await candidate.save()` when `mutated === true`.
 */
export const resolveCandidateEligibility = async (candidate) => {
  const settings = await getAgeSettings();
  const { minAge, seniorThreshold, blockedAge } = settings;
  let mutated = false;

  const age = computeAge(candidate.dateOfBirth);

  if (age === null) {
    return {
      mutated: false,
      age: null,
      ageStatus: candidate.ageStatus || "ok",
      isSenior: false,
      settings,
      minAgeReachedAt: null,
      eligibility: { canApply: false, reasonCode: "PROFILE_INCOMPLETE" },
    };
  }

  // --- Determine the target bracket purely from age ---
  let target;
  if (age >= blockedAge) target = "blocked";
  else if (age >= seniorThreshold) target = "senior";
  else if (age < minAge) target = "underage_locked";
  else target = "ok";

  const previous = candidate.ageStatus || "ok";

  if (previous !== target) {
    // --- One-time migration when ENTERING the senior bracket ---
    if (target === "senior") {
      if (!candidate.seniorPermission) candidate.seniorPermission = {};

      const wasAnemRegistered = candidate.anem?.status === "registered";

      if (wasAnemRegistered) {
        // Age already verified by ANEM → auto-grant, archive registration as historical
        candidate.seniorPermission.status = "granted";
        candidate.seniorPermission.grantedAt = new Date();
        candidate.seniorPermission.autoGranted = true;
        candidate.anem.archivedBySeniority = true;
      } else if (candidate.seniorPermission.status !== "granted") {
        // Cancel any in-flight ANEM registration; candidate must submit ID
        if (ANEM_IN_FLIGHT.includes(candidate.anem?.status)) {
          candidate.anem.status = "not_started";
          candidate.anem.lastStatusUpdate = new Date();
        }
        if (!candidate.seniorPermission.status) {
          candidate.seniorPermission.status = "not_requested";
        }
      }
    }

    candidate.ageStatus = target;
    mutated = true;
  }

  const isSenior = candidate.ageStatus === "senior";
  const eligibility = computeApplyEligibility(candidate, settings);

  return {
    mutated,
    age,
    ageStatus: candidate.ageStatus,
    isSenior,
    settings,
    minAgeReachedAt:
      candidate.ageStatus === "underage_locked"
        ? getMinAgeReachedAt(candidate.dateOfBirth, minAge)
        : null,
    eligibility,
  };
};

/**
 * Pure decision function. Assumes `candidate.ageStatus` is already resolved.
 * Does NOT check email verification or profile completion (see getFullEligibility).
 */
export const computeApplyEligibility = (candidate, settings) => {
  if (candidate.ageStatus === "underage_locked") {
    return { canApply: false, reasonCode: "UNDERAGE_LOCKED" };
  }
  if (candidate.ageStatus === "blocked") {
    return { canApply: false, reasonCode: "AGE_BLOCKED" };
  }

  const isSenior = candidate.ageStatus === "senior";

  if (isSenior) {
    const s = candidate.seniorPermission?.status;
    if (s !== "granted") {
      return {
        canApply: false,
        reasonCode:
          s === "pending" || s === "correction_requested"
            ? "SENIOR_PERMISSION_PENDING"
            : "SENIOR_PERMISSION_REQUIRED",
      };
    }
  } else {
    const a = candidate.anem?.status;
    if (a !== "registered") {
      return {
        canApply: false,
        reasonCode: ANEM_IN_FLIGHT.includes(a)
          ? "ANEM_PENDING"
          : "ANEM_REQUIRED",
      };
    }
  }

  if (!candidate.rechercheActif) {
    return { canApply: false, reasonCode: "RECHERCHE_ACTIF_OFF" };
  }

  return { canApply: true, reasonCode: null };
};

/**
 * Full gate used by applyToOffer / checkApplicationStatus / admin proposals.
 * Persists the candidate if the age resolution mutated it.
 */
export const getFullEligibility = async (
  candidate,
  user,
  profileCompletion,
) => {
  const resolved = await resolveCandidateEligibility(candidate);
  if (resolved.mutated) await candidate.save();

  if (user && !user.emailVerified) {
    return { canApply: false, reasonCode: "EMAIL_NOT_VERIFIED", resolved };
  }
  if (profileCompletion && !profileCompletion.canApply) {
    return {
      canApply: false,
      reasonCode: "PROFILE_INCOMPLETE",
      missing: profileCompletion.missingForApplication,
      resolved,
    };
  }

  return { ...resolved.eligibility, resolved };
};

export const REASON_MESSAGES = {
  EMAIL_NOT_VERIFIED:
    "Veuillez confirmer votre adresse email avant de postuler.",
  PROFILE_INCOMPLETE: "Votre profil est incomplet.",
  UNDERAGE_LOCKED:
    "Vous n'avez pas encore l'âge légal requis pour postuler à une offre d'emploi.",
  AGE_BLOCKED: "Vous ne pouvez plus postuler à des offres d'emploi.",
  ANEM_REQUIRED:
    "Vous devez être inscrit auprès de l'ANEM pour pouvoir postuler.",
  ANEM_PENDING:
    "Votre inscription ANEM est en cours de traitement. Vous pourrez postuler dès validation.",
  SENIOR_PERMISSION_REQUIRED:
    "Une autorisation spéciale est requise pour postuler.",
  SENIOR_PERMISSION_PENDING:
    "Votre demande d'autorisation est en cours de traitement.",
  RECHERCHE_ACTIF_OFF:
    "Votre statut de recherche d'emploi est actuellement désactivé.",
};

export default {
  computeAge,
  getMinAgeReachedAt,
  getCandidateAgeSettings,
  resolveCandidateEligibility,
  computeApplyEligibility,
  getFullEligibility,
  REASON_MESSAGES,
};
