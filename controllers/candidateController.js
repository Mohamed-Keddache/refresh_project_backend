import Candidate from "../models/Candidate.js";
import Offer from "../models/Offer.js";
import User from "../models/User.js";
import Application from "../models/Application.js";
import Company from "../models/Company.js";
import Skill from "../models/Skills.js";
import ProposedSkill from "../models/ProposedSkill.js";
import SystemSettings from "../models/SystemSettings.js";
import Notification from "../models/Notification.js";
import CandidateAnemRegistration from "../models/CandidateAnemRegistration.js";
import Interview from "../models/Interview.js";
import {
  uploadCV as cloudinaryUploadCV,
  uploadProfileImage,
  deleteFromCloudinary,
  getPublicIdFromUrl,
  deleteMultipleFromCloudinary,
} from "../config/cloudinary.js";
import { calculateProfileCompletion } from "../utils/profileCompletion.js";
import {
  resolveCandidateEligibility,
  getFullEligibility,
  computeAge,
  getMinAgeReachedAt,
  REASON_MESSAGES,
} from "../utils/candidateEligibility.js";
import StatusRequest from "../models/StatusRequest.js";

import {
  addSkillToCandidate as addSkill,
  updateCandidateSkill as updateSkill,
  deleteCandidateSkill as deleteSkill,
  getSkillDetails,
  submitSkillFeedback,
} from "./skillController.js";
const escapeRegex = (str = "") => str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const getProfile = async (req, res) => {
  try {
    const candidate = await Candidate.findOne({ userId: req.user.id })
      .populate("userId", "nom email emailVerified")
      .populate("skills.officialSkillId", "name category")
      .populate("employment.companyId", "name logo");

    if (!candidate) {
      return res.status(404).json({ msg: "Profil introuvable." });
    }

    const user = await User.findById(req.user.id);
    const completion = calculateProfileCompletion(candidate, user);

    const resolved = await resolveCandidateEligibility(candidate);
    if (resolved.mutated) await candidate.save();

    const eligibility = await getFullEligibility(candidate, user, completion);

    res.json({
      profil: candidate,
      completion,
      emailVerified: user.emailVerified,

      age: resolved.age ? Math.floor(resolved.age) : null,
      ageStatus: candidate.ageStatus,
      ageSettings: resolved.settings,
      dateOfBirthLocked: !!candidate.dateOfBirthLocked,

      rechercheActif: candidate.rechercheActif,
      isWorking: candidate.isWorking,
      employment: candidate.isWorking
        ? {
            companyName:
              candidate.employment?.companyId?.name ||
              candidate.employment?.companyNameSnapshot,
            companyLogo: candidate.employment?.companyId?.logo || null,
            recruiterName:
              candidate.employment?.hiredByRecruiterNameSnapshot || null,
            hiredAt: candidate.employment?.hiredAt || null,
          }
        : null,

      eligibility: {
        canApply: eligibility.canApply,
        reasonCode: eligibility.reasonCode,
        message: eligibility.reasonCode
          ? REASON_MESSAGES[eligibility.reasonCode]
          : null,
        missing: eligibility.missing || [],
      },

      anem: {
        status: candidate.anem?.status || "not_started",
        anemId: candidate.anem?.anemId || null,
        bulletinUrl: candidate.anem?.bulletinUrl || null,
        isRegistered: candidate.anem?.status === "registered",
        archivedBySeniority: !!candidate.anem?.archivedBySeniority,
      },

      seniorPermission: {
        status: candidate.seniorPermission?.status || "not_requested",
        grantedAt: candidate.seniorPermission?.grantedAt || null,
        autoGranted: !!candidate.seniorPermission?.autoGranted,
      },
    });
  } catch (err) {
    console.error("getProfile error:", err);
    res.status(500).json({ msg: err.message });
  }
};

export const updateProfile = async (req, res) => {
  try {
    const userId = req.user.id;
    const {
      telephone,
      residence,
      searchPreferences,
      desiredPosition,
      desiredJobTypes,
      dateOfBirth,
      bio,
      gender,
      autoriserProposition,
      links,
    } = req.body;

    let candidate = await Candidate.findOne({ userId });
    if (!candidate) {
      candidate = new Candidate({ userId });
    }

    if (telephone !== undefined) candidate.telephone = telephone;
    if (residence !== undefined) candidate.residence = residence;
    if (searchPreferences !== undefined)
      candidate.searchPreferences = searchPreferences;
    if (desiredPosition !== undefined)
      candidate.desiredPosition = desiredPosition;
    if (desiredJobTypes !== undefined)
      candidate.desiredJobTypes = desiredJobTypes;
    if (bio !== undefined) candidate.bio = bio;
    if (gender !== undefined) candidate.gender = gender;
    if (links !== undefined) candidate.links = links;

    // --- Date of birth: locked once it matches the official ANEM value ---
    if (dateOfBirth !== undefined) {
      const officialDob = candidate.anem?.officialDateOfBirth;
      const isLocked =
        candidate.dateOfBirthLocked === true ||
        (officialDob &&
          candidate.dateOfBirth &&
          new Date(officialDob).getTime() ===
            new Date(candidate.dateOfBirth).getTime());

      if (isLocked) {
        return res.status(403).json({
          msg: "Votre date de naissance a été validée officiellement et ne peut plus être modifiée.",
          code: "DOB_LOCKED",
        });
      }

      const dob = new Date(dateOfBirth);
      if (isNaN(dob.getTime()) || dob > new Date()) {
        return res.status(400).json({ msg: "Date de naissance invalide." });
      }
      candidate.dateOfBirth = dob;
    }

    // --- autoriserProposition gated by rechercheActif ---
    if (autoriserProposition !== undefined) {
      if (autoriserProposition === true && !candidate.rechercheActif) {
        return res.status(403).json({
          msg: "Activez d'abord votre statut de recherche d'emploi pour autoriser les propositions.",
          code: "RECHERCHE_ACTIF_OFF",
        });
      }
      candidate.autoriserProposition = !!autoriserProposition;
    }

    const resolved = await resolveCandidateEligibility(candidate);
    await candidate.save();

    const user = await User.findById(userId);
    const completion = calculateProfileCompletion(candidate, user);

    res.json({
      msg: "Profil mis à jour ✅",
      candidate,
      completion,
      ageStatus: candidate.ageStatus,
      dateOfBirthLocked: !!candidate.dateOfBirthLocked,
      eligibility: resolved.eligibility,
    });
  } catch (err) {
    console.error("updateProfile error:", err);
    res.status(500).json({ msg: err.message });
  }
};

// ══════════════════════════════════════════════════════════════
// BUG 5 FIX: Suppression de la logique mot de passe de updateAccount.
// Le changement de mot de passe se fait via POST /api/auth/change-password.
// updateAccount gère uniquement nom et email.
// ══════════════════════════════════════════════════════════════
export const updateAccount = async (req, res) => {
  try {
    const userId = req.user.id;
    const { nom, email } = req.body;

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ msg: "Utilisateur introuvable." });
    }

    if (nom) user.nom = nom;

    if (email && email !== user.email) {
      const emailExists = await User.findOne({ email, _id: { $ne: userId } });
      if (emailExists) {
        return res.status(400).json({ msg: "Cet email est déjà utilisé." });
      }
      user.email = email;
    }

    await user.save();
    res.json({ msg: "Compte mis à jour ✅" });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const uploadProfilePicture = async (req, res) => {
  try {
    const userId = req.user.id;
    const candidate = await Candidate.findOne({ userId });

    if (!candidate) {
      return res.status(404).json({ msg: "Profil introuvable." });
    }

    if (!req.file) {
      return res.status(400).json({ msg: "Aucune image fournie." });
    }

    if (candidate.profilePicture) {
      const publicId = getPublicIdFromUrl(candidate.profilePicture);
      if (publicId) {
        await deleteFromCloudinary(publicId, "image");
      }
    }

    const result = await uploadProfileImage(req.file.buffer, userId);

    candidate.profilePicture = result.secure_url;
    await candidate.save();

    res.json({
      msg: "Photo de profil mise à jour 📸",
      profilePicture: candidate.profilePicture,
    });
  } catch (err) {
    console.error("Profile picture upload error:", err);
    res.status(500).json({ msg: "Erreur lors du téléchargement de l'image" });
  }
};

// ══════════════════════════════════════════════════════════════
// FEATURE 2.2: Supprimer la photo de profil
// ══════════════════════════════════════════════════════════════
export const deleteProfilePicture = async (req, res) => {
  try {
    const userId = req.user.id;
    const candidate = await Candidate.findOne({ userId });

    if (!candidate) {
      return res.status(404).json({ msg: "Profil introuvable." });
    }

    if (!candidate.profilePicture) {
      return res
        .status(400)
        .json({ msg: "Aucune photo de profil à supprimer." });
    }

    const publicId = getPublicIdFromUrl(candidate.profilePicture);
    if (publicId) {
      await deleteFromCloudinary(publicId, "image");
    }

    candidate.profilePicture = null;
    await candidate.save();

    res.json({ msg: "Photo de profil supprimée 🗑️" });
  } catch (err) {
    console.error("Profile picture deletion error:", err);
    res.status(500).json({ msg: "Erreur lors de la suppression de l'image" });
  }
};

export const uploadCandidateCV = async (req, res) => {
  try {
    const userId = req.user.id;
    const candidate = await Candidate.findOne({ userId });

    if (!candidate) {
      return res.status(404).json({ msg: "Profil introuvable." });
    }

    const maxCVs = await SystemSettings.getSetting("max_cv_per_candidate", 3);
    if (candidate.cvs.length >= maxCVs) {
      return res.status(400).json({
        msg: `Vous ne pouvez pas ajouter plus de ${maxCVs} CV.`,
      });
    }

    if (!req.file) {
      return res.status(400).json({ msg: "Aucun fichier fourni." });
    }

    const result = await cloudinaryUploadCV(
      req.file.buffer,
      req.file.originalname,
      userId,
    );

    const fileSize = req.file.size;
    let score = 100;
    if (fileSize < 20 * 1024) score = 50;
    else if (fileSize > 5 * 1024 * 1024) score = 70;

    candidate.cvs.push({
      url: result.secure_url,
      dateDepot: new Date(),
      score,
    });

    await candidate.save();

    res.json({
      msg: "CV ajouté avec succès ✅",
      cv: {
        _id: candidate.cvs[candidate.cvs.length - 1]._id,
        url: result.secure_url,
        score,
      },
    });
  } catch (err) {
    console.error("CV upload error:", err);
    res.status(500).json({ msg: "Erreur lors du téléchargement du CV" });
  }
};

export const deleteCV = async (req, res) => {
  try {
    const userId = req.user.id;
    const { cvId } = req.params;

    const candidate = await Candidate.findOne({ userId });
    if (!candidate) {
      return res.status(404).json({ msg: "Profil introuvable." });
    }

    const cv = candidate.cvs.id(cvId);
    if (!cv) {
      return res.status(404).json({ msg: "CV introuvable." });
    }

    let publicId = getPublicIdFromUrl(cv.url);
    if (publicId) {
      // FIX: Cloudinary requires the file extension for 'raw' files (like PDFs)
      if (cv.url.includes("/raw/")) {
        const urlWithoutQuery = cv.url.split("?")[0];
        const extension = urlWithoutQuery.split(".").pop();
        publicId = `${publicId}.${extension}`;
      }
      await deleteFromCloudinary(publicId, "raw");
    }

    // FIX: Using a string with pull() on a DocumentArray fails silently.
    // We must pass an object with the _id.
    candidate.cvs.pull({ _id: cvId });
    await candidate.save();

    res.json({
      msg: "CV supprimé avec succès 🗑️",
      cvs: candidate.cvs,
    });
  } catch (err) {
    console.error("CV deletion error:", err);
    res.status(500).json({ msg: err.message });
  }
};

export const addExperience = async (req, res) => {
  try {
    const userId = req.user.id;
    const { jobTitle, company, startDate, endDate, description } = req.body;

    const candidate = await Candidate.findOne({ userId });
    if (!candidate) {
      return res.status(404).json({ msg: "Profil introuvable." });
    }

    candidate.experiences.push({
      jobTitle,
      company,
      startDate,
      endDate: endDate || null,
      description,
    });

    await candidate.save();

    res.json({ msg: "Expérience ajoutée", experiences: candidate.experiences });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const updateExperience = async (req, res) => {
  try {
    const userId = req.user.id;
    const { experienceId } = req.params;
    const { jobTitle, company, startDate, endDate, description } = req.body;

    const candidate = await Candidate.findOne({ userId });
    if (!candidate) {
      return res.status(404).json({ msg: "Profil introuvable." });
    }

    const experience = candidate.experiences.id(experienceId);
    if (!experience) {
      return res.status(404).json({ msg: "Expérience introuvable." });
    }

    if (jobTitle) experience.jobTitle = jobTitle;
    if (company) experience.company = company;
    if (startDate) experience.startDate = startDate;
    if (endDate !== undefined) experience.endDate = endDate;
    if (description !== undefined) experience.description = description;

    await candidate.save();

    res.json({
      msg: "Expérience mise à jour",
      experiences: candidate.experiences,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const deleteExperience = async (req, res) => {
  try {
    const userId = req.user.id;
    const { experienceId } = req.params;

    const candidate = await Candidate.findOne({ userId });
    if (!candidate) {
      return res.status(404).json({ msg: "Profil introuvable." });
    }

    candidate.experiences.pull(experienceId);
    await candidate.save();

    res.json({
      msg: "Expérience supprimée",
      experiences: candidate.experiences,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const addEducation = async (req, res) => {
  try {
    const userId = req.user.id;
    const { institut, degree, fieldOfStudy, startDate, endDate, description } =
      req.body;

    const candidate = await Candidate.findOne({ userId });
    if (!candidate) {
      return res.status(404).json({ msg: "Profil introuvable." });
    }

    candidate.education.push({
      institut,
      degree,
      fieldOfStudy,
      startDate,
      endDate: endDate || null,
      description,
    });

    await candidate.save();

    res.json({
      msg: "Formation ajoutée avec succès 🎓",
      education: candidate.education,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const updateEducation = async (req, res) => {
  try {
    const userId = req.user.id;
    const { educationId } = req.params;
    const { institut, degree, fieldOfStudy, startDate, endDate, description } =
      req.body;

    const candidate = await Candidate.findOne({ userId });
    if (!candidate) {
      return res.status(404).json({ msg: "Profil introuvable." });
    }

    const edu = candidate.education.id(educationId);
    if (!edu) {
      return res.status(404).json({ msg: "Formation introuvable." });
    }

    if (institut) edu.institut = institut;
    if (degree) edu.degree = degree;
    if (fieldOfStudy !== undefined) edu.fieldOfStudy = fieldOfStudy;
    if (startDate) edu.startDate = startDate;
    if (endDate !== undefined) edu.endDate = endDate;
    if (description !== undefined) edu.description = description;

    await candidate.save();

    res.json({
      msg: "Formation mise à jour ✅",
      education: candidate.education,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const deleteEducation = async (req, res) => {
  try {
    const userId = req.user.id;
    const { educationId } = req.params;

    const candidate = await Candidate.findOne({ userId });
    if (!candidate) {
      return res.status(404).json({ msg: "Profil introuvable." });
    }

    candidate.education.pull(educationId);
    await candidate.save();

    res.json({ msg: "Formation supprimée 🗑️", education: candidate.education });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const getFavorites = async (req, res) => {
  try {
    const userId = req.user.id;

    const candidate = await Candidate.findOne({ userId }).populate({
      path: "favoris.offerId",
      select:
        "titre companyId type wilaya salaryMin salaryMax datePublication actif validationStatus",
      populate: {
        path: "companyId",
        select: "name logo location",
      },
    });

    if (!candidate) {
      return res.status(404).json({ msg: "Profil introuvable." });
    }

    const validFavorites = candidate.favoris
      .filter((f) => f.offerId !== null)
      .map((f) => ({
        _id: f._id,
        savedAt: f.savedAt,
        offer: {
          _id: f.offerId._id,
          titre: f.offerId.titre,
          type: f.offerId.type,
          wilaya: f.offerId.wilaya,
          salaryMin: f.offerId.salaryMin,
          salaryMax: f.offerId.salaryMax,
          datePublication: f.offerId.datePublication,
          isActive:
            f.offerId.actif && f.offerId.validationStatus === "approved",
          company: {
            name: f.offerId.companyId?.name,
            logo: f.offerId.companyId?.logo,
            location: f.offerId.companyId?.location,
          },
        },
      }));

    res.json(validFavorites);
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const addToFavorites = async (req, res) => {
  try {
    const { offerId } = req.params;
    const userId = req.user.id;

    const offerExists = await Offer.exists(
      Offer.publicFilter({ _id: offerId }),
    );
    if (!offerExists) {
      return res.status(404).json({ msg: "Offre introuvable ou inactive." });
    }

    const candidateCheck = await Candidate.findOne({
      userId,
      "favoris.offerId": offerId,
    });

    if (candidateCheck) {
      return res
        .status(400)
        .json({ msg: "Cette offre est déjà dans vos favoris." });
    }

    const updatedCandidate = await Candidate.findOneAndUpdate(
      { userId },
      {
        $push: {
          favoris: {
            offerId: offerId,
            savedAt: new Date(),
          },
        },
      },
      { new: true },
    );

    if (!updatedCandidate) {
      return res.status(404).json({ msg: "Profil candidat introuvable." });
    }

    res.json({
      msg: "Offre ajoutée aux favoris ❤️",
      favorisCount: updatedCandidate.favoris.length,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const removeFromFavorites = async (req, res) => {
  try {
    const { offerId } = req.params;
    const userId = req.user.id;

    const updatedCandidate = await Candidate.findOneAndUpdate(
      { userId },
      {
        $pull: {
          favoris: { offerId: offerId },
        },
      },
      { new: true },
    );

    if (!updatedCandidate) {
      return res.status(404).json({ msg: "Profil candidat introuvable." });
    }

    res.json({
      msg: "Offre retirée des favoris 💔",
      favorisCount: updatedCandidate.favoris.length,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

// ══════════════════════════════════════════════════════════════
// FEATURE 3.1: Vérification des favoris en batch
// POST /api/candidates/favorites/check
// Body: { offerIds: ["id1", "id2", ...] }
// ══════════════════════════════════════════════════════════════
export const checkFavoritesInBatch = async (req, res) => {
  try {
    const userId = req.user.id;
    const { offerIds } = req.body;

    if (!offerIds || !Array.isArray(offerIds) || offerIds.length === 0) {
      return res.json({ favorites: {} });
    }

    // Limiter à 50 IDs max par requête
    const limitedIds = offerIds.slice(0, 50);

    const candidate = await Candidate.findOne({ userId })
      .select("favoris")
      .lean();

    if (!candidate) {
      return res.json({ favorites: {} });
    }

    const favSet = new Set(candidate.favoris.map((f) => f.offerId.toString()));

    const favorites = {};
    for (const id of limitedIds) {
      favorites[id] = favSet.has(id);
    }

    res.json({ favorites });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

// ══════════════════════════════════════════════════════════════
// BUG 1 FIX: Mise à jour du snapshot lors de la repostulation
// ══════════════════════════════════════════════════════════════
export const applyToOffer = async (req, res) => {
  const mongoose = (await import("mongoose")).default;
  const session = await mongoose.startSession();

  try {
    const userId = req.user.id;
    const { offreId, cvUrl, coverLetter } = req.body;

    const candidate = await Candidate.findOne({ userId });
    const user = await User.findById(userId);

    if (!candidate) {
      return res.status(404).json({ msg: "Profil introuvable." });
    }

    const completion = calculateProfileCompletion(candidate, user);
    const eligibility = await getFullEligibility(candidate, user, completion);

    if (!eligibility.canApply) {
      const statusByReason = {
        EMAIL_NOT_VERIFIED: 403,
        PROFILE_INCOMPLETE: 400,
        UNDERAGE_LOCKED: 403,
        AGE_BLOCKED: 403,
        ANEM_REQUIRED: 403,
        ANEM_PENDING: 403,
        SENIOR_PERMISSION_REQUIRED: 403,
        SENIOR_PERMISSION_PENDING: 403,
        RECHERCHE_ACTIF_OFF: 403,
      };
      return res.status(statusByReason[eligibility.reasonCode] || 403).json({
        msg:
          REASON_MESSAGES[eligibility.reasonCode] ||
          "Vous ne pouvez pas postuler.",
        code: eligibility.reasonCode,
        missing: eligibility.missing || undefined,
      });
    }

    const cvExists = candidate.cvs.some((cv) => cv.url === cvUrl);
    if (!cvExists) {
      return res.status(400).json({ msg: "CV invalide." });
    }

    const offer = await Offer.findById(offreId);
    if (
      !offer ||
      !offer.actif ||
      offer.validationStatus !== "approved" ||
      offer.isDeletedByRecruiter ||
      offer.isRecruiterDeleted
    ) {
      return res
        .status(400)
        .json({ msg: "Cette offre n'est plus disponible." });
    }
    if (offer.visibility?.acceptsDirectApplications === false) {
      return res.status(403).json({
        msg: "Cette offre n'accepte pas les candidatures directes.",
        code: "DIRECT_APPLICATIONS_DISABLED",
      });
    }

    const { syncNombreCandidatures } =
      await import("./recruitmentFlowController.js");

    let result;

    await session.withTransaction(async () => {
      const company = await Company.findById(offer.companyId).session(session);
      const snapshot = {
        titre: offer.titre,
        entrepriseNom: company?.name || "Entreprise",
        companyId: offer.companyId,
        location: offer.wilaya,
        wilaya: offer.wilaya,
        salaryMin: offer.salaryMin,
        salaryMax: offer.salaryMax,
        type: offer.type,
        domaine: offer.domaine,
      };

      const existingApp = await Application.findOne({
        offerId: offreId,
        candidateId: candidate._id,
      }).session(session);

      if (existingApp) {
        const s = existingApp.candidateStatus;

        if (s === "non_retenue") {
          throw {
            status: 409,
            msg: "Votre candidature a déjà été étudiée et n'a pas été retenue. Vous ne pouvez plus postuler à cette offre.",
            code: "APPLICATION_REJECTED",
          };
        }
        if (s === "retiree") {
          throw {
            status: 409,
            msg: "Vous avez retiré votre candidature alors que le recruteur l'avait déjà consultée. Cette offre est définitivement clôturée pour vous.",
            code: "APPLICATION_WITHDRAWN",
          };
        }
        if (s === "embauchee") {
          throw {
            status: 409,
            msg: "Vous avez déjà été embauché(e) sur cette offre.",
            code: "ALREADY_HIRED",
          };
        }
        if (s !== "cancelled") {
          throw {
            status: 400,
            msg: "Vous avez déjà une candidature en cours pour cette offre.",
            code: "APPLICATION_ACTIVE",
          };
        }

        // Seul cas de réouverture : annulation avant lecture par le recruteur
        existingApp.candidateStatus = "envoyee";
        existingApp.recruiterStatus = "nouvelle";
        existingApp.cvUrl = cvUrl;
        existingApp.coverLetter = coverLetter || "";
        existingApp.seenByRecruiter = false;
        existingApp.seenAt = null;
        existingApp.datePostulation = new Date();
        existingApp.dateDecision = undefined;
        existingApp.withdrawReason = undefined;
        existingApp.withdrawnAt = undefined;
        existingApp.rejectionMessage = undefined;
        existingApp.isStarred = false;
        // si le recruteur avait purgé la candidature annulée de son historique
        existingApp.deletedByRecruiter = false;
        existingApp.deletedByRecruiterAt = undefined;
        existingApp.offerSnapshot = snapshot;
        existingApp.statusHistory.push({
          candidateStatus: "envoyee",
          recruiterStatus: "nouvelle",
          changedBy: userId,
          changedAt: new Date(),
          note: "Nouvelle candidature après annulation avant lecture",
        });

        await existingApp.save({ session });

        await Offer.findByIdAndUpdate(
          offreId,
          { $inc: { candidaturesRecues: 1 } },
          { session },
        );
        await syncNombreCandidatures(offreId, session);

        result = {
          msg: "Candidature envoyée avec succès ✅",
          applicationId: existingApp._id,
          reactivated: true,
        };
        return;
      }

      const newApplication = new Application({
        offerId: offreId,
        candidateId: candidate._id,
        cvUrl,
        coverLetter: coverLetter || "",
        candidateStatus: "envoyee",
        recruiterStatus: "nouvelle",
        source: "direct",
        offerSnapshot: snapshot,
      });

      await newApplication.save({ session });

      await Offer.findByIdAndUpdate(
        offreId,
        { $inc: { candidaturesRecues: 1 } },
        { session },
      );
      await syncNombreCandidatures(offreId, session);

      result = {
        msg: "Candidature envoyée avec succès ✅",
        applicationId: newApplication._id,
      };
    });

    // Real-time: prévenir le recruteur propriétaire de l'offre
    try {
      const Recruiter = (await import("../models/Recruiter.js")).default;
      const owner = await Recruiter.findById(offer.recruteurId).select(
        "userId",
      );
      if (owner?.userId) {
        await Notification.create({
          userId: owner.userId,
          message: `Nouvelle candidature reçue pour "${offer.titre}".`,
          type: "info",
          meta: {
            category: "application",
            applicationId: result.applicationId,
          },
        });
        const { emitApplicationNew } =
          await import("../services/socketEvents.js");
        emitApplicationNew(owner.userId.toString(), {
          _id: result.applicationId,
          offerId: offer._id,
          offerTitle: offer.titre,
        });
      }
    } catch (notifyErr) {
      console.error("Recruiter notification failed:", notifyErr.message);
    }

    res.json(result);
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ msg: err.msg, code: err.code });
    }
    if (err.code === 11000) {
      return res.status(409).json({
        msg: "Vous avez déjà une candidature pour cette offre.",
        code: "DUPLICATE_APPLICATION",
      });
    }
    res.status(500).json({ msg: err.message });
  } finally {
    await session.endSession();
  }
};

export const getCandidateStats = async (req, res) => {
  try {
    const candidate = await Candidate.findOne({ userId: req.user.id }).populate(
      "employment.companyId",
      "name logo",
    );
    if (!candidate) {
      return res.status(404).json({ msg: "Candidat introuvable" });
    }

    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

    const [
      totalApplications,
      applicationsByStatus,
      recentApplications,
      weeklyApplications,
      viewedApplications,
      upcomingInterviews,
      pendingInterviewResponses,
      activeStatusRequest,
    ] = await Promise.all([
      Application.countDocuments({ candidateId: candidate._id }),
      Application.aggregate([
        { $match: { candidateId: candidate._id } },
        { $group: { _id: "$candidateStatus", count: { $sum: 1 } } },
      ]),
      Application.countDocuments({
        candidateId: candidate._id,
        datePostulation: { $gte: thirtyDaysAgo },
      }),
      Application.countDocuments({
        candidateId: candidate._id,
        datePostulation: { $gte: sevenDaysAgo },
      }),
      Application.countDocuments({
        candidateId: candidate._id,
        seenByRecruiter: true,
      }),
      Interview.countDocuments({
        candidateId: candidate._id,
        status: "confirmed",
        scheduledAt: { $gte: new Date() },
      }),
      Interview.countDocuments({
        candidateId: candidate._id,
        status: "proposed",
        scheduledAt: { $gte: new Date() },
      }),
      StatusRequest.findOne({
        candidateId: candidate._id,
        status: { $in: ["pending", "awaiting_recruiter"] },
      }).lean(),
    ]);

    const statusMap = {};
    applicationsByStatus.forEach((item) => (statusMap[item._id] = item.count));

    const responded =
      (statusMap["retenue"] || 0) +
      (statusMap["non_retenue"] || 0) +
      (statusMap["en_cours"] || 0) +
      (statusMap["pending_admin_hire"] || 0) +
      (statusMap["embauchee"] || 0);

    const responseRate =
      totalApplications > 0
        ? Math.round((responded / totalApplications) * 100)
        : 0;
    const viewRate =
      totalApplications > 0
        ? Math.round((viewedApplications / totalApplications) * 100)
        : 0;

    const user = await User.findById(req.user.id);
    const profileCompletion = calculateProfileCompletion(candidate, user);

    const resolved = await resolveCandidateEligibility(candidate);
    if (resolved.mutated) await candidate.save();
    const eligibility = await getFullEligibility(
      candidate,
      user,
      profileCompletion,
    );

    /* ---------------- SUGGESTIONS ---------------- */
    const suggestions = [];

    if (!user.emailVerified) {
      suggestions.push({
        type: "critical",
        priority: 0,
        message: "Confirmez votre email pour pouvoir postuler",
        action: "verify_email",
        icon: "mail",
      });
    }

    if (pendingInterviewResponses > 0) {
      suggestions.push({
        type: "urgent",
        priority: 0,
        message: `${pendingInterviewResponses} proposition(s) d'entretien en attente de réponse`,
        action: "view_interviews",
        icon: "calendar",
      });
    }

    if ((statusMap["retenue"] || 0) > 0) {
      suggestions.push({
        type: "urgent",
        priority: 0,
        message: `${statusMap["retenue"]} proposition(s) d'embauche à traiter`,
        action: "view_applications",
        icon: "zap",
      });
    }

    // Eligibility-driven suggestions
    switch (eligibility.reasonCode) {
      case "UNDERAGE_LOCKED": {
        const reachedAt = getMinAgeReachedAt(
          candidate.dateOfBirth,
          resolved.settings.minAge,
        );
        const days = reachedAt
          ? Math.max(
              0,
              Math.ceil((reachedAt.getTime() - Date.now()) / 86400000),
            )
          : null;
        suggestions.push({
          type: "critical",
          priority: 1,
          message: `Vous n'avez pas encore l'âge légal pour postuler${
            days !== null ? ` (encore ${days} jour(s))` : ""
          }`,
          action: "view_anem",
          icon: "user",
        });
        break;
      }
      case "AGE_BLOCKED":
        suggestions.push({
          type: "critical",
          priority: 1,
          message: "Vous ne pouvez plus postuler à des offres d'emploi",
          action: "view_anem",
          icon: "user",
        });
        break;
      case "ANEM_REQUIRED":
        suggestions.push({
          type: "critical",
          priority: 1,
          message: "Inscrivez-vous à l'ANEM pour pouvoir postuler",
          action: "view_anem",
          icon: "file",
        });
        break;
      case "ANEM_PENDING":
        suggestions.push({
          type: "important",
          priority: 2,
          message: "Votre inscription ANEM est en cours de traitement",
          action: "view_anem",
          icon: "file",
        });
        break;
      case "SENIOR_PERMISSION_REQUIRED":
        suggestions.push({
          type: "critical",
          priority: 1,
          message: "Demandez votre autorisation spéciale pour postuler",
          action: "view_anem",
          icon: "file",
        });
        break;
      case "SENIOR_PERMISSION_PENDING":
        suggestions.push({
          type: "important",
          priority: 2,
          message: "Votre demande d'autorisation est en cours de traitement",
          action: "view_anem",
          icon: "file",
        });
        break;
      case "RECHERCHE_ACTIF_OFF":
        suggestions.push({
          type: "critical",
          priority: 1,
          message: activeStatusRequest
            ? "Votre demande de réactivation est en cours de traitement"
            : "Activez votre statut de recherche d'emploi pour postuler",
          action: "change_status",
          icon: "zap",
        });
        break;
      default:
        break;
    }

    // Profile-completion suggestions
    if (!candidate.telephone) {
      suggestions.push({
        type: "important",
        priority: 3,
        message: "Ajoutez votre numéro de téléphone",
        action: "field_telephone",
        icon: "user",
      });
    }
    if (!candidate.residence?.wilaya) {
      suggestions.push({
        type: "important",
        priority: 3,
        message: "Indiquez votre wilaya de résidence",
        action: "field_wilaya",
        icon: "user",
      });
    }
    if (candidate.cvs.length === 0) {
      suggestions.push({
        type: "important",
        priority: 3,
        message: "Ajoutez au moins un CV",
        action: "upload_cv",
        icon: "file",
      });
    }
    if (candidate.skills.length === 0) {
      suggestions.push({
        type: "important",
        priority: 3,
        message: "Ajoutez au moins une compétence",
        action: "add_skills",
        icon: "star",
      });
    }

    if (candidate.telephone && candidate.residence?.wilaya) {
      if (!candidate.profilePicture) {
        suggestions.push({
          type: "suggestion",
          priority: 5,
          message: "Ajoutez une photo de profil",
          action: "field_photo",
          icon: "user",
        });
      }
      if (!candidate.bio) {
        suggestions.push({
          type: "suggestion",
          priority: 5,
          message: "Rédigez un résumé professionnel",
          action: "field_bio",
          icon: "user",
        });
      }
      if (!candidate.desiredPosition) {
        suggestions.push({
          type: "suggestion",
          priority: 5,
          message: "Précisez le poste recherché",
          action: "field_position",
          icon: "star",
        });
      }
      if (candidate.experiences.length === 0) {
        suggestions.push({
          type: "suggestion",
          priority: 6,
          message: "Ajoutez une expérience professionnelle",
          action: "add_experience",
          icon: "star",
        });
      }
      if (candidate.education.length === 0) {
        suggestions.push({
          type: "suggestion",
          priority: 6,
          message: "Ajoutez votre formation",
          action: "add_education",
          icon: "star",
        });
      }
      if (candidate.skills.length > 0 && candidate.skills.length < 3) {
        suggestions.push({
          type: "suggestion",
          priority: 6,
          message: "Ajoutez plus de compétences (min. 3 recommandé)",
          action: "add_skills",
          icon: "star",
        });
      }
    }

    suggestions.sort((a, b) => a.priority - b.priority);

    res.json({
      applications: {
        total: totalApplications,
        thisMonth: recentApplications,
        thisWeek: weeklyApplications,
        byStatus: statusMap,
      },
      interviews: {
        upcoming: upcomingInterviews,
        pendingResponse: pendingInterviewResponses,
      },
      favorites: candidate.favoris.length,
      rates: { response: responseRate, view: viewRate },

      age: resolved.age ? Math.floor(resolved.age) : null,
      ageStatus: candidate.ageStatus,
      ageSettings: resolved.settings,

      rechercheActif: candidate.rechercheActif,
      isWorking: candidate.isWorking,
      employment: candidate.isWorking
        ? {
            companyName:
              candidate.employment?.companyId?.name ||
              candidate.employment?.companyNameSnapshot,
            companyLogo: candidate.employment?.companyId?.logo || null,
            recruiterName:
              candidate.employment?.hiredByRecruiterNameSnapshot || null,
            hiredAt: candidate.employment?.hiredAt || null,
          }
        : null,

      activeStatusRequest: activeStatusRequest
        ? {
            _id: activeStatusRequest._id,
            type: activeStatusRequest.type,
            status: activeStatusRequest.status,
            createdAt: activeStatusRequest.createdAt,
          }
        : null,

      eligibility: {
        canApply: eligibility.canApply,
        reasonCode: eligibility.reasonCode,
        message: eligibility.reasonCode
          ? REASON_MESSAGES[eligibility.reasonCode]
          : null,
      },

      anem: {
        status: candidate.anem?.status || "not_started",
        anemId: candidate.anem?.anemId || null,
        isRegistered: candidate.anem?.status === "registered",
        statusMessage: null,
      },
      seniorPermission: {
        status: candidate.seniorPermission?.status || "not_requested",
      },

      completion: profileCompletion,
      suggestions,
      cvCount: candidate.cvs.length,
      skillCount: candidate.skills.length,
    });
  } catch (err) {
    console.error("getCandidateStats error:", err);
    res.status(500).json({ msg: err.message });
  }
};

export const getActivityTimeline = async (req, res) => {
  try {
    const candidate = await Candidate.findOne({ userId: req.user.id });
    if (!candidate) {
      return res.status(404).json({ msg: "Candidat introuvable" });
    }

    const { limit = 20 } = req.query;

    const recentApplications = await Application.find({
      candidateId: candidate._id,
    })
      .sort({ updatedAt: -1 })
      .limit(parseInt(limit))
      .populate({
        path: "offerId",
        select: "titre",
        populate: { path: "companyId", select: "name logo" },
      })
      .lean();

    const recentInterviews = await Interview.find({
      candidateId: candidate._id,
    })
      .sort({ updatedAt: -1 })
      .limit(10)
      .populate("offerId", "titre")
      .lean();

    const activities = [
      ...recentApplications.map((app) => ({
        type: "application",
        date: app.updatedAt,
        title:
          app.offerId?.titre || app.offerSnapshot?.titre || "Offre supprimée",
        company:
          app.offerId?.companyId?.name || app.offerSnapshot?.entrepriseNom,
        companyLogo: app.offerId?.companyId?.logo,
        status: app.candidateStatus,
        applicationId: app._id,
        icon: getApplicationIcon(app.candidateStatus),
      })),
      ...recentInterviews.map((interview) => ({
        type: "interview",
        date: interview.updatedAt,
        title: interview.offerId?.titre || "Offre supprimée",
        status: interview.status,
        scheduledAt: interview.scheduledAt,
        interviewType: interview.type,
        interviewId: interview._id,
        icon: getInterviewIcon(interview.status),
      })),
    ];

    activities.sort((a, b) => new Date(b.date) - new Date(a.date));

    res.json(activities.slice(0, parseInt(limit)));
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

function getApplicationIcon(status) {
  const icons = {
    envoyee: "send",
    en_cours: "clock",
    retenue: "check-circle",
    non_retenue: "x-circle",
    retiree: "arrow-left",
    cancelled: "x",
  };
  return icons[status] || "file";
}

function getInterviewIcon(status) {
  const icons = {
    proposed: "calendar-plus",
    confirmed: "calendar-check",
    completed: "check",
    cancelled_by_candidate: "x",
    cancelled_by_recruiter: "x",
  };
  return icons[status] || "calendar";
}

// ══════════════════════════════════════════════════════════════
// BUG 2 FIX: On utilise TOUTES les compétences du candidat pour
// les recommandations personnelles (y compris les masquées).
// Les compétences masquées ne sont pas visibles par les recruteurs,
// mais servent au matching personnel du candidat.
// ══════════════════════════════════════════════════════════════
export const getRecommendedOffers = async (req, res) => {
  try {
    const candidate = await Candidate.findOne({ userId: req.user.id });

    if (!candidate) {
      return res.status(404).json({ msg: "Profil candidat introuvable" });
    }
    const resolvedRec = await resolveCandidateEligibility(candidate);
    if (resolvedRec.mutated) await candidate.save();
    if (["underage_locked", "blocked"].includes(candidate.ageStatus)) {
      return res.json([]);
    }

    const appliedOfferIds = await Application.find({
      candidateId: candidate._id,
    }).distinct("offerId");

    const baseQuery = Offer.publicFilter({ _id: { $nin: appliedOfferIds } });

    const candidateSkills = [];

    for (const skill of candidate.skills || []) {
      // BUG 2 FIX: Ne plus filtrer par isVisibleToRecruiters
      // Les recommandations sont POUR le candidat, on utilise toutes ses compétences

      if (skill.normalizedText) {
        candidateSkills.push(skill.normalizedText);
      }

      if (skill.officialSkillName) {
        candidateSkills.push(skill.officialSkillName.toLowerCase());
      }

      if (skill.domain) {
        candidateSkills.push(skill.domain.toLowerCase());
      }
    }

    const candidateWilaya = candidate.residence?.wilaya;
    const desiredPosition = candidate.desiredPosition?.toLowerCase();
    const desiredJobTypes = candidate.desiredJobTypes || [];

    if (candidateSkills.length === 0 && !candidateWilaya && !desiredPosition) {
      const popularOffers = await Offer.find(baseQuery)
        .populate("companyId", "name logo location")
        .sort({ nombreCandidatures: -1 })
        .limit(10)
        .lean();

      return res.json(
        popularOffers.map((o) => ({
          ...o,
          matchScore: 0,
          matchReasons: ["Offres populaires"],
        })),
      );
    }

    const queryConditions = [];

    if (candidateSkills.length > 0) {
      queryConditions.push({
        skills: {
          $in: candidateSkills.map((s) => new RegExp(escapeRegex(s), "i")),
        },
      });
    }

    if (candidateWilaya) {
      queryConditions.push({ wilaya: candidateWilaya });
    }

    if (desiredPosition) {
      queryConditions.push({
        titre: { $regex: escapeRegex(desiredPosition), $options: "i" },
      });
    }

    if (desiredJobTypes.length > 0) {
      queryConditions.push({ type: { $in: desiredJobTypes } });
    }

    let offerQuery = { ...baseQuery };
    if (queryConditions.length > 0) {
      offerQuery.$or = queryConditions;
    }

    const offers = await Offer.find(offerQuery)
      .populate("companyId", "name logo location industry")
      .sort({ datePublication: -1 })
      .limit(50)
      .lean();

    const scoredOffers = offers.map((offer) => {
      let score = 0;
      const matchReasons = [];

      const offerSkills = (offer.skills || []).map((s) =>
        s.trim().toLowerCase(),
      );
      const matchingSkills = offerSkills.filter((skill) =>
        candidateSkills.some((cs) => skill.includes(cs) || cs.includes(skill)),
      );
      if (matchingSkills.length > 0) {
        const skillScore = Math.min(
          (matchingSkills.length / Math.max(offerSkills.length, 1)) * 40,
          40,
        );
        score += skillScore;
        matchReasons.push(
          `${matchingSkills.length} compétence(s) correspondante(s)`,
        );
      }

      if (candidateWilaya && offer.wilaya === candidateWilaya) {
        score += 25;
        matchReasons.push("Même wilaya");
      }

      if (desiredJobTypes.length > 0 && desiredJobTypes.includes(offer.type)) {
        score += 20;
        matchReasons.push("Type de contrat souhaité");
      }

      if (
        desiredPosition &&
        offer.titre.toLowerCase().includes(desiredPosition)
      ) {
        score += 15;
        matchReasons.push("Correspond au poste recherché");
      }

      const isNew =
        new Date() - new Date(offer.datePublication) < 7 * 24 * 60 * 60 * 1000;
      if (isNew) {
        score += 5;
        matchReasons.push("Offre récente");
      }

      return {
        ...offer,
        matchScore: Math.round(score),
        matchReasons,
        matchingSkills,
        isNew,
      };
    });

    scoredOffers.sort((a, b) => {
      if (b.matchScore !== a.matchScore) {
        return b.matchScore - a.matchScore;
      }
      return (
        new Date(b.datePublication).getTime() -
        new Date(a.datePublication).getTime()
      );
    });

    res.json(scoredOffers.slice(0, 10));
  } catch (err) {
    console.error("Recommendation error:", err);
    res.status(500).json({ msg: err.message });
  }
};

export {
  addSkill,
  updateSkill,
  deleteSkill,
  getSkillDetails,
  submitSkillFeedback,
};
export const getFinalizationStatus = async (req, res) => {
  try {
    const candidate = await Candidate.findOne({ userId: req.user.id }).select(
      "dateOfBirth gender",
    );
    if (!candidate) {
      return res.json({ isFinalized: false, needsFinalization: true });
    }
    const isFinalized = !!(candidate.dateOfBirth && candidate.gender);
    res.json({
      isFinalized,
      needsFinalization: !isFinalized,
      dateOfBirth: candidate.dateOfBirth,
      gender: candidate.gender,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const finalizeAccount = async (req, res) => {
  try {
    const { dateOfBirth, gender } = req.body;

    if (!dateOfBirth) {
      return res.status(400).json({ msg: "La date de naissance est requise." });
    }
    if (!["homme", "femme"].includes(gender)) {
      return res
        .status(400)
        .json({ msg: "Le genre est requis (homme ou femme)." });
    }

    // Basic age sanity check (must be a valid past date, at least 15 years old)
    const dob = new Date(dateOfBirth);
    if (isNaN(dob.getTime()) || dob > new Date()) {
      return res.status(400).json({ msg: "Date de naissance invalide." });
    }
    const { getCandidateAgeSettings } =
      await import("../utils/candidateEligibility.js");
    const { minAge } = await getCandidateAgeSettings();
    const age = (Date.now() - dob.getTime()) / (365.25 * 24 * 60 * 60 * 1000);

    if (age < minAge) {
      return res.status(403).json({
        msg: `Vous devez avoir au moins ${minAge} ans pour utiliser la plateforme.`,
        code: "UNDERAGE",
        minAge,
      });
    }
    if (age > 120) {
      return res.status(400).json({ msg: "Date de naissance invalide." });
    }

    let candidate = await Candidate.findOne({ userId: req.user.id });
    if (!candidate) {
      candidate = new Candidate({ userId: req.user.id });
    }

    if (candidate.dateOfBirthLocked) {
      return res.status(403).json({
        msg: "Votre date de naissance a déjà été validée et ne peut plus être modifiée.",
        code: "DOB_LOCKED",
      });
    }

    candidate.dateOfBirth = dob;
    candidate.gender = gender;
    await resolveCandidateEligibility(candidate);
    await candidate.save();

    res.json({ msg: "Compte finalisé avec succès ✅", isFinalized: true });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};
