import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import User from "../models/User.js";
import Candidate from "../models/Candidate.js";
import Company from "../models/Company.js";
import Recruiter from "../models/Recruiter.js";
import VerificationToken from "../models/VerificationToken.js";
import SystemSettings from "../models/SystemSettings.js";
import Application from "../models/Application.js";
import Interview from "../models/Interview.js";
import Offer from "../models/Offer.js";
import {
  sendVerificationEmail,
  sendWelcomeEmail,
  sendPasswordChangedNotification,
} from "../services/emailService.js";

import { generateToken } from "../utils/generateToken.js";
import StatusRequest from "../models/StatusRequest.js";
import {
  getCandidateAgeSettings,
  computeAge,
  getMinAgeReachedAt,
  resolveCandidateEligibility,
} from "../utils/candidateEligibility.js";

// ─── HELPER: contexte requête pour notifications ───
const getRequestContext = (req) => ({
  ipAddress: req.ip || req.connection?.remoteAddress || null,
  userAgent: req.get?.("User-Agent") || req.headers?.["user-agent"] || null,
});

// ─── HELPER: envoi notification email (silencieux) ───
const notifyPasswordChange = async (user, action, req, logoutAll) => {
  if (process.env.NODE_ENV !== "production") {
    console.log(
      `📧 [DEV] Skip password ${action} notification email for ${user.email}`,
    );
    return;
  }
  try {
    const { ipAddress, userAgent } = getRequestContext(req);
    await sendPasswordChangedNotification(user.email, {
      userName: user.nom,
      action,
      ipAddress,
      userAgent,
      logoutAll,
    });
  } catch (err) {
    console.error(
      "Password change notification failed (non-blocking):",
      err.message,
    );
  }
};

export const register = async (req, res) => {
  try {
    const { nom, email, motDePasse, role } = req.body;

    const exist = await User.findOne({ email: email.toLowerCase() });
    if (exist) {
      return res.status(400).json({ msg: "Email déjà utilisé" });
    }

    /* ------------------------------------------------------------
       HARD AGE GATE — an underage person cannot create an account.
       ------------------------------------------------------------ */
    let candidateDob = null;
    let candidateGender = null;

    if (role === "candidat") {
      const { dateOfBirth, gender } = req.body;
      const { minAge } = await getCandidateAgeSettings();

      if (!dateOfBirth) {
        return res.status(400).json({
          msg: "La date de naissance est requise.",
          code: "DOB_REQUIRED",
        });
      }

      const dob = new Date(dateOfBirth);
      if (isNaN(dob.getTime()) || dob > new Date()) {
        return res.status(400).json({ msg: "Date de naissance invalide." });
      }

      const age = computeAge(dob);
      if (age === null || age > 120) {
        return res.status(400).json({ msg: "Date de naissance invalide." });
      }

      if (age < minAge) {
        const eligibleAt = getMinAgeReachedAt(dob, minAge);
        return res.status(403).json({
          msg: `Vous devez avoir au moins ${minAge} ans pour créer un compte sur cette plateforme. Revenez lorsque vous aurez ${minAge} ans.`,
          code: "UNDERAGE_SIGNUP_BLOCKED",
          minAge,
          eligibleAt,
        });
      }

      candidateDob = dob;
      if (gender && ["homme", "femme"].includes(gender)) {
        candidateGender = gender;
      }
    }

    const hash = await bcrypt.hash(motDePasse, 12);

    const user = await User.create({
      nom,
      email: email.toLowerCase(),
      motDePasse: hash,
      hasPassword: true,
      tokenVersion: 0,
      role,
      emailVerified: false,
      accountStatus: "active",
    });

    try {
      if (role === "recruteur") {
        await Recruiter.create({ userId: user._id });
      } else if (role === "candidat") {
        const candidate = new Candidate({
          userId: user._id,
          dateOfBirth: candidateDob,
          rechercheActif: false,
          isWorking: false,
        });
        if (candidateGender) candidate.gender = candidateGender;

        // Resolve the age bracket immediately (may set ageStatus = "senior")
        await resolveCandidateEligibility(candidate);
        await candidate.save();
      }

      const verificationMode = await SystemSettings.getSetting(
        "email_verification_mode",
        "development",
      );

      if (verificationMode === "smtp") {
        try {
          const { code } = await VerificationToken.createVerificationToken(
            user._id,
            "email_verification",
            15,
          );
          await sendVerificationEmail(user.email, code, user.nom);
        } catch (emailError) {
          console.error("❌ Failed to send verification email:", emailError);
        }
      }

      const token = generateToken(user);

      return res.status(201).json({
        msg: "Inscription réussie. Vérifiez votre email.",
        token,
        user: {
          id: user._id,
          email: user.email,
          role: user.role,
          emailVerified: false,
        },
        needsEmailVerification: true,
      });
    } catch (err) {
      await User.findByIdAndDelete(user._id);
      throw err;
    }
  } catch (err) {
    console.error("Registration error:", err);
    return res.status(500).json({ msg: err.message });
  }
};

export const login = async (req, res) => {
  try {
    const { email, motDePasse } = req.body;
    const GENERIC_ERROR = "Email ou mot de passe incorrect";

    const user = await User.findOne({ email: email.toLowerCase() });

    if (!user) {
      await bcrypt.hash("dummy_password_timing_protection", 12);
      return res
        .status(401)
        .json({ msg: GENERIC_ERROR, code: "INVALID_CREDENTIALS" });
    }

    // Si compte OAuth-only, refuser le login par mot de passe
    if (!user.hasPassword) {
      return res.status(401).json({
        msg: "Ce compte utilise une connexion externe (Google/Facebook). Connectez-vous via cette méthode ou définissez un mot de passe depuis les paramètres.",
        code: "OAUTH_ONLY_ACCOUNT",
      });
    }

    const ok = await bcrypt.compare(motDePasse, user.motDePasse);
    if (!ok) {
      return res
        .status(401)
        .json({ msg: GENERIC_ERROR, code: "INVALID_CREDENTIALS" });
    }

    if (!user.canLogin()) {
      if (user.accountStatus === "banned") {
        return res.status(403).json({
          msg: "Votre compte a été banni. Veuillez contacter l'administrateur.",
          code: "ACCOUNT_BANNED",
        });
      }

      if (user.accountStatus === "suspended") {
        return res.status(403).json({
          msg: `Votre compte est suspendu${
            user.suspendedUntil
              ? ` jusqu'au ${user.suspendedUntil.toLocaleDateString("fr-FR")}`
              : ""
          }.`,
          code: "ACCOUNT_SUSPENDED",
          reason: user.suspensionReason,
        });
      }
    }

    let recruiterInfo = null;

    if (user.role === "recruteur") {
      if (!user.emailVerified) {
        const token = generateToken(user);

        return res.status(403).json({
          msg: "Veuillez confirmer votre email avant de vous connecter.",
          code: "EMAIL_NOT_VERIFIED",
          needEmailVerification: true,
          token,
        });
      }

      const recruiter = await Recruiter.findOne({
        userId: user._id,
      }).select("position telephone wilaya companyId");

      recruiterInfo = {
        profileComplete: !!recruiter?.hasCompleteProfile?.(),
        hasCompany: !!recruiter?.companyId,
      };
    }

    const token = generateToken(user);

    user.derniereConnexion = new Date();
    await user.save();

    res.json({
      msg: "Connexion réussie ✅",
      token,
      user: {
        id: user._id,
        nom: user.nom,
        email: user.email,
        role: user.role,
        emailVerified: user.emailVerified,
      },
      needsEmailVerification: !user.emailVerified,
      recruiterInfo,
      needsOnboarding: recruiterInfo ? !recruiterInfo.profileComplete : false,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const resendConfirmationCode = async (req, res) => {
  try {
    const userId = req.user.id;
    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ msg: "Utilisateur introuvable" });
    if (user.emailVerified)
      return res.status(400).json({ msg: "Email déjà vérifié" });

    const verificationMode = await SystemSettings.getSetting(
      "email_verification_mode",
      "development",
    );

    if (verificationMode === "smtp") {
      try {
        const { code, expiresAt } =
          await VerificationToken.createVerificationToken(
            user._id,
            "email_verification",
            15,
          );
        await sendVerificationEmail(user.email, code, user.nom);
        res.json({ msg: "Code de confirmation envoyé 📨", expiresAt });
      } catch (emailError) {
        res.status(500).json({
          msg: "Erreur lors de l'envoi de l'email. Veuillez réessayer.",
        });
      }
    } else {
      res.json({
        msg: "Code de confirmation envoyé (Mode développement: utilisez 123456) 📨",
      });
    }
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const verifyEmail = async (req, res) => {
  try {
    const { code } = req.body;
    const userId = req.user.id;
    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ msg: "Utilisateur introuvable" });
    if (user.emailVerified)
      return res.status(400).json({ msg: "Email déjà vérifié" });

    const verificationMode = await SystemSettings.getSetting(
      "email_verification_mode",
      "development",
    );

    let isValid = false;

    if (verificationMode === "development") {
      isValid = code === "123456";
      if (!isValid) {
        return res.status(400).json({
          msg: "Code incorrect. Utilisez 123456 en mode développement.",
        });
      }
    } else {
      const result = await VerificationToken.verifyCode(
        userId,
        code,
        "email_verification",
      );
      if (!result.valid) {
        return res.status(400).json({
          msg: result.error,
          attemptsRemaining: result.attemptsRemaining,
        });
      }
      isValid = true;
    }

    if (isValid) {
      user.emailVerified = true;
      await user.save();

      try {
        await sendWelcomeEmail(user.email, user.nom);
      } catch (emailErr) {
        console.error("Failed to send welcome email:", emailErr);
      }

      const newToken = generateToken(user);
      return res.json({
        msg: "E-mail confirmé avec succès ! 🎉",
        token: newToken,
        user: {
          id: user._id,
          nom: user.nom,
          email: user.email,
          role: user.role,
          emailVerified: true,
        },
      });
    }
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const changeEmail = async (req, res) => {
  try {
    const { newEmail } = req.body;
    const userId = req.user.id;
    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ msg: "Utilisateur introuvable" });

    if (user.emailVerified) {
      return res.status(400).json({
        msg: "Impossible de changer l'email car il est déjà vérifié.",
      });
    }

    const normalizedEmail = newEmail.toLowerCase();
    const exist = await User.findOne({
      email: normalizedEmail,
      _id: { $ne: userId },
    });
    if (exist)
      return res.status(400).json({ msg: "Cet email est déjà utilisé." });

    user.email = normalizedEmail;
    await user.save();

    await VerificationToken.deleteMany({ userId, type: "email_verification" });

    res.json({
      msg: `Email mis à jour vers ${normalizedEmail}. Veuillez confirmer ce nouvel email.`,
      email: normalizedEmail,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* ════════════════════════════════════════════════════════
   SET PASSWORD — première création (compte OAuth sans mot de passe)
   ════════════════════════════════════════════════════════ */
export const setPassword = async (req, res) => {
  try {
    const userId = req.user.id;
    const { newPassword, confirmNewPassword } = req.body;

    if (!newPassword) {
      return res
        .status(400)
        .json({ msg: "Le nouveau mot de passe est requis." });
    }

    if (newPassword.length < 8) {
      return res.status(400).json({
        msg: "Le mot de passe doit contenir au moins 8 caractères.",
      });
    }
    if (
      !/[a-z]/.test(newPassword) ||
      !/[A-Z]/.test(newPassword) ||
      !/\d/.test(newPassword)
    ) {
      return res.status(400).json({
        msg: "Le mot de passe doit contenir une minuscule, une majuscule et un chiffre.",
      });
    }
    if (confirmNewPassword && newPassword !== confirmNewPassword) {
      return res
        .status(400)
        .json({ msg: "Les mots de passe ne correspondent pas." });
    }

    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ msg: "Utilisateur introuvable." });

    if (user.hasPassword) {
      return res.status(400).json({
        msg: "Un mot de passe est déjà défini sur votre compte. Utilisez la fonction « Changer le mot de passe ».",
        code: "PASSWORD_ALREADY_SET",
      });
    }

    user.motDePasse = await bcrypt.hash(newPassword, 12);
    user.hasPassword = true;
    // La création d'un premier mot de passe n'invalide PAS les autres sessions :
    // l'utilisateur n'avait aucun mot de passe à compromettre auparavant.
    await user.save();

    const newToken = generateToken(user);

    // Notification de sécurité (non-bloquante)
    notifyPasswordChange(user, "set", req, false);

    res.json({
      msg: "Mot de passe défini avec succès ✅. Vous pouvez désormais vous connecter avec votre email et ce mot de passe.",
      token: newToken,
    });
  } catch (err) {
    console.error("Set password error:", err);
    res.status(500).json({ msg: err.message });
  }
};

export const changePassword = async (req, res) => {
  try {
    const { currentPassword, newPassword, confirmNewPassword } = req.body || {};

    if (!currentPassword || !newPassword || !confirmNewPassword) {
      return res.status(400).json({ msg: "Tous les champs sont requis." });
    }
    if (newPassword !== confirmNewPassword) {
      return res
        .status(400)
        .json({ msg: "Les mots de passe ne correspondent pas." });
    }
    if (newPassword.length < 8) {
      return res
        .status(400)
        .json({ msg: "Le mot de passe doit contenir au moins 8 caractères." });
    }
    if (
      !/[a-z]/.test(newPassword) ||
      !/[A-Z]/.test(newPassword) ||
      !/\d/.test(newPassword)
    ) {
      return res.status(400).json({
        msg: "Le mot de passe doit contenir une minuscule, une majuscule et un chiffre.",
      });
    }

    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ msg: "Utilisateur introuvable." });
    }

    // Garde-fou : un compte sans mot de passe doit passer par /set-password.
    if (!user.hasPassword) {
      return res.status(400).json({
        msg: "Aucun mot de passe n'est défini. Utilisez « Créer un mot de passe ».",
        code: "NO_PASSWORD_SET",
      });
    }

    const isMatch = await bcrypt.compare(currentPassword, user.motDePasse);
    if (!isMatch) {
      return res.status(400).json({ msg: "Mot de passe actuel incorrect." });
    }

    const isSame = await bcrypt.compare(newPassword, user.motDePasse);
    if (isSame) {
      return res.status(400).json({
        msg: "Le nouveau mot de passe doit être différent de l'ancien.",
      });
    }

    user.motDePasse = await bcrypt.hash(newPassword, 12);
    user.hasPassword = true;
    // Invalidation systématique des autres sessions par sécurité.
    user.tokenVersion = (user.tokenVersion || 0) + 1;
    await user.save();

    // Nouveau token pour conserver UNIQUEMENT la session courante.
    const newToken = generateToken(user);

    notifyPasswordChange(user, "change", req, true);

    return res.json({
      msg: "Mot de passe modifié avec succès. Toutes vos autres sessions ont été déconnectées.",
      token: newToken,
    });
  } catch (err) {
    console.error("changePassword error:", err);
    res
      .status(500)
      .json({ msg: "Erreur lors de la modification du mot de passe." });
  }
};

// ═══════════════════════════════════════════════════════════════════════
// 🆕 GET /api/auth/password-status
// Retourne si l'utilisateur a un mot de passe défini.
// Utilisé par le frontend pour afficher "Changer" ou "Appliquer".
// ═══════════════════════════════════════════════════════════════════════
export const getPasswordStatus = async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select(
      "hasPassword oauthProviders",
    );
    if (!user) {
      return res.status(404).json({ msg: "Utilisateur introuvable." });
    }
    res.json({
      hasPassword: !!user.hasPassword,
      hasOAuth: (user.oauthProviders || []).length > 0,
      providers: (user.oauthProviders || []).map((p) => p.provider),
    });
  } catch (err) {
    console.error("getPasswordStatus error:", err);
    res.status(500).json({ msg: "Erreur serveur." });
  }
};
// ═══════════════════════════════════════════════════════════════════════
// 🆕 POST /api/auth/logout-all-devices
// Invalide TOUTES les sessions de l'utilisateur (y compris la courante).
// Renvoie aussi un nouveau token si keepCurrentSession=true (rare,
// mais utile pour quelques workflows). Par défaut, l'utilisateur est
// totalement déconnecté
//
// Body (optionnel):
//   { keepCurrentSession?: boolean }
// ═══════════════════════════════════════════════════════════════════════
export const logoutAllDevices = async (req, res) => {
  try {
    const { keepCurrentSession = false } = req.body || {};
    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ msg: "Utilisateur introuvable." });
    }

    user.tokenVersion = (user.tokenVersion || 0) + 1;
    await user.save();

    let token = null;
    if (keepCurrentSession) {
      token = generateToken(user);
    }

    res.json({
      msg: keepCurrentSession
        ? "Toutes les autres sessions ont été déconnectées."
        : "Toutes vos sessions ont été déconnectées.",
      token,
    });
  } catch (err) {
    console.error("logoutAllDevices error:", err);
    res.status(500).json({ msg: "Erreur serveur." });
  }
};

export const deleteMyAccount = async (req, res) => {
  try {
    const userId = req.user.id;
    const { password, confirmation } = req.body;

    if (confirmation !== "SUPPRIMER MON COMPTE") {
      return res.status(400).json({
        msg: "Veuillez confirmer en écrivant « SUPPRIMER MON COMPTE ».",
      });
    }

    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ msg: "Utilisateur introuvable." });

    // Vérification du mot de passe uniquement si le compte en possède un.
    if (user.hasPassword) {
      if (!password) {
        return res
          .status(400)
          .json({ msg: "Mot de passe requis pour confirmer." });
      }
      const isMatch = await bcrypt.compare(password, user.motDePasse);
      if (!isMatch)
        return res.status(401).json({ msg: "Mot de passe incorrect." });
    }
    // --- Employment / pending-request guards ---
    if (user.role === "candidat") {
      const candidateGuard = await Candidate.findOne({ userId }).select(
        "_id isWorking",
      );
      if (candidateGuard?.isWorking) {
        return res.status(400).json({
          msg: "Vous êtes actuellement employé(e). Veuillez régulariser votre situation avant de supprimer votre compte.",
          code: "IS_WORKING",
        });
      }
      if (candidateGuard) {
        const activeRequest = await StatusRequest.findOne({
          candidateId: candidateGuard._id,
          status: { $in: ["pending", "awaiting_recruiter"] },
        }).select("_id type");
        if (activeRequest) {
          return res.status(400).json({
            msg: "Une demande de changement de statut est en cours. Annulez-la ou attendez son traitement avant de supprimer votre compte.",
            code: "ACTIVE_STATUS_REQUEST",
          });
        }
      }
    }
    /* Le départ d'un recruteur arrête tout ce qui lui appartient. */
    if (user.role === "recruteur") {
      const recruiter = await Recruiter.findOne({ userId });

      if (recruiter) {
        // 1) Clôturer toute demande d'entreprise encore ouverte
        const CompanyRequestModel = (
          await import("../models/CompanyRequest.js")
        ).default;
        await CompanyRequestModel.updateMany(
          {
            recruiterId: recruiter._id,
            status: { $in: ["pending", "info_requested"] },
          },
          {
            $set: {
              status: "cancelled",
              resolvedAt: new Date(),
              hasPendingAdminRequest: false,
              decisionReason: "Compte recruteur supprimé",
            },
          },
        );

        // 2) Supprimer un brouillon d'entreprise jamais activé + son dossier ANEM
        const CompanyModel = (await import("../models/Company.js")).default;
        const AnemRegistrationModel = (
          await import("../models/AnemRegistration.js")
        ).default;
        const drafts = await CompanyModel.find({
          createdByRecruiterId: recruiter._id,
          status: { $in: ["draft", "pending", "rejected"] },
        }).select("_id");
        if (drafts.length > 0) {
          const draftIds = drafts.map((d) => d._id);
          await AnemRegistrationModel.deleteMany({
            companyId: { $in: draftIds },
          });
          await CompanyModel.deleteMany({ _id: { $in: draftIds } });
        }

        // 3) Détacher de l'entreprise active (arrête offres, candidatures, entretiens…)
        if (recruiter.companyId) {
          const { detachRecruiter } =
            await import("../services/companyLifecycle.js");
          await detachRecruiter(recruiter, {
            reason: "account_deleted",
            performedBy: userId,
            notifyTeam: true,
            notifyRecruiter: false,
          });
        }

        // 4) Rafraîchir les badges admin
        try {
          const { emitAdminBadgeRefresh } =
            await import("../services/companySocketEvents.js");
          emitAdminBadgeRefresh();
        } catch (_) {}
      }
    }

    if (user.role === "admin") {
      return res.status(403).json({
        msg: "Un administrateur ne peut pas supprimer son propre compte via cette route.",
      });
    }

    const mongoose = (await import("mongoose")).default;
    const session = await mongoose.startSession();

    try {
      await session.withTransaction(async () => {
        /* ══════════ CANDIDAT ══════════ */
        if (user.role === "candidat") {
          const candidate = await Candidate.findOne({ userId }).session(
            session,
          );

          if (candidate) {
            // 1. Retrait des candidatures actives
            const activeApps = await Application.find({
              candidateId: candidate._id,
              candidateStatus: {
                $in: ["envoyee", "en_cours", "entretien", "retenue"],
              },
            }).session(session);

            for (const app of activeApps) {
              app.candidateStatus = "retiree";
              app.recruiterStatus = "retiree_par_candidat";
              app.withdrawnAt = new Date();
              app.withdrawReason = "Compte supprimé par l'utilisateur";
              await app.save({ session });

              await Offer.findOneAndUpdate(
                { _id: app.offerId, nombreCandidatures: { $gt: 0 } },
                { $inc: { nombreCandidatures: -1 } },
                { session },
              );
            }

            // 2. Annulation des entretiens actifs + marquage "candidat supprimé"
            await Interview.updateMany(
              {
                candidateId: candidate._id,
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
                cancellationReason: "Compte supprimé",
                cancelledBy: "candidate",
                cancelledAt: new Date(),
              },
              { session },
            );

            // Snapshot du nom + flag de suppression sur TOUS les entretiens
            // (actifs ou passés) pour éviter tout affichage "undefined".
            await Interview.updateMany(
              { candidateId: candidate._id },
              {
                candidateNameSnapshot: user.nom,
                candidateDeleted: true,
                candidateDeletedAt: new Date(),
              },
              { session },
            );

            // 3. Fermeture des conversations + snapshot
            const Conversation = (await import("../models/Conversation.js"))
              .default;

            await Conversation.updateMany(
              { candidateId: candidate._id },
              {
                $set: {
                  candidateNameSnapshot: user.nom,
                  candidateDeleted: true,
                  candidateDeletedAt: new Date(),
                },
              },
              { session },
            );

            await Conversation.updateMany(
              { candidateId: candidate._id, isClosed: { $ne: true } },
              {
                $set: {
                  isClosed: true,
                  closedReason: "candidate_deleted",
                },
                $push: {
                  messages: {
                    senderId: userId,
                    senderType: "system",
                    content: "Le candidat a supprimé son compte.",
                    messageType: "system",
                    createdAt: new Date(),
                  },
                },
                $inc: { unreadByRecruiter: 1 },
              },
              { session },
            );

            // 4. Fermeture des tickets support ouverts
            const SupportTicket = (await import("../models/SupportTicket.js"))
              .default;
            await SupportTicket.updateMany(
              { userId, status: { $nin: ["closed", "resolved"] } },
              { $set: { status: "closed", closedAt: new Date() } },
              { session },
            );

            // 5. Nettoyage Cloudinary (non-bloquant)
            try {
              const {
                deleteMultipleFromCloudinary,
                deleteFromCloudinary,
                getPublicIdFromUrl,
              } = await import("../config/cloudinary.js");

              const cvUrls = candidate.cvs.map((cv) => cv.url).filter(Boolean);
              if (cvUrls.length > 0) await deleteMultipleFromCloudinary(cvUrls);
              if (candidate.profilePicture) {
                const pubId = getPublicIdFromUrl(candidate.profilePicture);
                if (pubId) await deleteFromCloudinary(pubId, "image");
              }
            } catch (cloudErr) {
              console.error(
                "Cloudinary cleanup error (non-blocking):",
                cloudErr,
              );
            }

            await Candidate.deleteOne({ _id: candidate._id }).session(session);
            await StatusRequest.deleteMany({
              candidateId: candidate._id,
            }).session(session);
          }

          const CandidateAnemRegistration = (
            await import("../models/CandidateAnemRegistration.js")
          ).default;
          // Detach admin assignment references before deleting to keep
          // admin queues clean (defensive, though we delete the doc next)
          await CandidateAnemRegistration.updateMany(
            { userId, assignedTo: { $exists: true } },
            { $unset: { assignedTo: 1, assignedAt: 1, assignedBy: 1 } },
          ).session(session);
          await CandidateAnemRegistration.deleteMany({ userId }).session(
            session,
          );
        } else if (user.role === "recruteur") {
          /* Le détachement a déjà arrêté offres, candidatures, entretiens
             et conversations. On ne supprime PAS AnemRegistration : elle
             appartient désormais à l'entreprise. */
          await Recruiter.deleteOne({ userId }).session(session);
        }

        /* ══════════ COMMUN ══════════ */
        const Notification = (await import("../models/Notification.js"))
          .default;
        await Notification.deleteMany({ userId }).session(session);

        await VerificationToken.deleteMany({ userId }).session(session);

        await User.deleteOne({ _id: userId }).session(session);
      });

      res.json({ msg: "Votre compte a été supprimé avec succès. Au revoir." });
    } finally {
      await session.endSession();
    }
  } catch (err) {
    if (err.message && err.message.includes("candidatures actives")) {
      return res.status(400).json({ msg: err.message });
    }
    console.error("deleteMyAccount error:", err);
    res.status(500).json({ msg: err.message });
  }
};

export const getCompanies = async (req, res) => {
  try {
    const companies = await Company.find({ status: "active" })
      .select("_id name")
      .sort({ name: 1 })
      .lean();
    res.json(companies);
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};
/**
 * Public: age requirements, so the signup form can warn/block before submit.
 */
export const getAgeRequirements = async (req, res) => {
  try {
    const settings = await getCandidateAgeSettings();
    res.json(settings);
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};
