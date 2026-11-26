import SystemSettings from "../models/SystemSettings.js";
import { verifySmtpConnection } from "../services/emailService.js";

/**
 * Toggle email verification mode between SMTP and development
 * POST /api/admin/settings/email-verification-mode
 */
export const toggleEmailVerificationMode = async (req, res) => {
  try {
    const { mode } = req.body;

    if (!["smtp", "development"].includes(mode)) {
      return res.status(400).json({
        msg: "Mode invalide. Utilisez 'smtp' ou 'development'.",
      });
    }

    // If switching to SMTP, verify connection first
    if (mode === "smtp") {
      const isConnected = await verifySmtpConnection();
      if (!isConnected) {
        return res.status(400).json({
          msg: "Impossible d'activer le mode SMTP : connexion SMTP échouée. Vérifiez les variables d'environnement SMTP.",
        });
      }
    }

    await SystemSettings.setSetting(
      "email_verification_mode",
      mode,
      "Mode de vérification email",
      req.user.id,
    );

    res.json({
      msg: `Mode de vérification email changé en : ${mode}`,
      mode,
      description:
        mode === "smtp"
          ? "Les emails de vérification seront envoyés via SMTP"
          : "Mode développement actif : le code 123456 sera accepté pour tous les utilisateurs",
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/**
 * Get current email verification mode
 * GET /api/admin/settings/email-verification-mode
 */
export const getEmailVerificationMode = async (req, res) => {
  try {
    const mode = await SystemSettings.getSetting(
      "email_verification_mode",
      "development",
    );

    res.json({
      mode,
      description:
        mode === "smtp"
          ? "Les emails de vérification sont envoyés via SMTP"
          : "Mode développement : le code 123456 est accepté",
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/**
 * Toggle skill proposal feature
 * POST /api/admin/settings/skill-proposal
 */
export const toggleSkillProposal = async (req, res) => {
  try {
    const { enabled } = req.body;

    if (typeof enabled !== "boolean") {
      return res
        .status(400)
        .json({ msg: "Valeur 'enabled' requise (boolean)" });
    }

    await SystemSettings.setSetting(
      "skill_proposal_enabled",
      enabled,
      "Permet aux candidats de proposer de nouvelles compétences",
      req.user.id,
    );

    res.json({
      msg: enabled
        ? "Proposition de compétences activée"
        : "Proposition de compétences désactivée",
      enabled,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/**
 * Get all system settings (for admin dashboard)
 * GET /api/admin/settings
 */
export const getAllSettings = async (req, res) => {
  try {
    const settings = await SystemSettings.find({})
      .select("-__v")
      .populate("updatedBy", "nom email");

    res.json(settings);
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/**
 * GET /api/admin/settings/by-category/:category
 */
export const getSettingsByCategory = async (req, res) => {
  try {
    const { category } = req.params;
    const validCategories = [
      "general",
      "email",
      "skills",
      "candidates",
      "recruiters",
      "security",
    ];

    if (!validCategories.includes(category)) {
      return res.status(400).json({ msg: "Catégorie invalide." });
    }

    const settings = await SystemSettings.getSettingsByCategory(category);
    res.json(settings);
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/**
 * PUT /api/admin/settings/bulk
 * Update multiple settings at once
 */
export const updateSettingsBulk = async (req, res) => {
  try {
    const { settings } = req.body;

    if (!settings || typeof settings !== "object") {
      return res.status(400).json({ msg: "Settings object requis." });
    }

    const results = [];
    for (const [key, value] of Object.entries(settings)) {
      const updated = await SystemSettings.setSetting(
        key,
        value,
        null,
        req.user.id,
      );
      results.push({ key, value: updated.value });
    }

    res.json({
      msg: "Paramètres mis à jour",
      updated: results,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const toggleStorageMode = async (req, res) => {
  try {
    const { mode } = req.body;

    if (!["local_storage", "cloudinary"].includes(mode)) {
      return res.status(400).json({
        msg: "Mode invalide. Utilisez 'local_storage' ou 'cloudinary'.",
      });
    }

    await SystemSettings.setSetting(
      "storage_mode",
      mode,
      "Mode de stockage des fichiers",
      req.user.id,
    );

    res.json({
      msg: `Mode de stockage changé avec succès en : ${mode}`,
      mode,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};
export const setAnemCooldown = async (req, res) => {
  try {
    const { value, unit } = req.body;
    // unit: "seconds" | "minutes" | "hours" | "days"
    if (value === undefined || value === null || isNaN(Number(value))) {
      return res.status(400).json({ msg: "Valeur invalide." });
    }
    const n = Number(value);
    let ms;
    switch (unit) {
      case "seconds":
        ms = n * 1000;
        break;
      case "minutes":
        ms = n * 60 * 1000;
        break;
      case "hours":
        ms = n * 60 * 60 * 1000;
        break;
      case "days":
      default:
        ms = n * 24 * 60 * 60 * 1000;
        break;
    }

    if (ms < 0)
      return res.status(400).json({ msg: "Durée négative interdite." });

    await SystemSettings.setSetting(
      "anem_offer_cooldown_ms",
      ms,
      "Durée de cooldown ANEM en millisecondes",
      req.user.id,
    );
    await SystemSettings.setSetting(
      "anem_offer_cooldown_days",
      Math.max(0, Math.round(ms / (24 * 60 * 60 * 1000))),
      "Nombre de jours de cooldown ANEM (dérivé)",
      req.user.id,
    );

    res.json({
      msg: "Délai de cooldown ANEM mis à jour.",
      cooldownMs: ms,
      unit,
      value: n,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const getAnemCooldown = async (req, res) => {
  try {
    const ms = await SystemSettings.getSetting(
      "anem_offer_cooldown_ms",
      21 * 24 * 60 * 60 * 1000,
    );
    res.json({ cooldownMs: ms });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};
/* ============================================================
   CANDIDATE AGE SETTINGS
   ============================================================ */

export const getCandidateAgeSettingsAdmin = async (req, res) => {
  try {
    const [minAge, seniorThreshold, blockedAge] = await Promise.all([
      SystemSettings.getSetting("candidate_min_age", 19),
      SystemSettings.getSetting("candidate_senior_threshold_age", 50),
      SystemSettings.getSetting("candidate_blocked_age", 100),
    ]);
    res.json({
      minAge: Number(minAge),
      seniorThreshold: Number(seniorThreshold),
      blockedAge: Number(blockedAge),
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const setCandidateAgeSettings = async (req, res) => {
  try {
    const { minAge, seniorThreshold, blockedAge } = req.body;

    const min = Number(minAge);
    const senior = Number(seniorThreshold);
    const blocked = Number(blockedAge);

    if ([min, senior, blocked].some((n) => isNaN(n) || n <= 0)) {
      return res
        .status(400)
        .json({ msg: "Toutes les valeurs doivent être des nombres positifs." });
    }
    if (!(min < senior && senior < blocked)) {
      return res.status(400).json({
        msg: "Les valeurs doivent respecter : âge minimum < seuil senior < âge bloqué.",
      });
    }
    if (min < 15 || blocked > 130) {
      return res
        .status(400)
        .json({ msg: "Valeurs hors des limites raisonnables." });
    }

    await Promise.all([
      SystemSettings.setSetting(
        "candidate_min_age",
        min,
        "Âge minimum requis pour créer un compte candidat",
        req.user.id,
      ),
      SystemSettings.setSetting(
        "candidate_senior_threshold_age",
        senior,
        "Âge à partir duquel la permission spéciale remplace l'inscription ANEM",
        req.user.id,
      ),
      SystemSettings.setSetting(
        "candidate_blocked_age",
        blocked,
        "Âge à partir duquel le candidat ne peut plus postuler",
        req.user.id,
      ),
    ]);

    res.json({
      msg: "Paramètres d'âge mis à jour.",
      minAge: min,
      seniorThreshold: senior,
      blockedAge: blocked,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};
