// middleware/companyGuards.js
import Recruiter from "../models/Recruiter.js";
import Company from "../models/Company.js";

/**
 * Charge le profil recruteur (sans son entreprise) et l'attache à req.recruiter.
 */
export const loadRecruiter = async (req, res, next) => {
  try {
    const recruiter = await Recruiter.findOne({ userId: req.user.id });
    if (!recruiter) {
      return res.status(404).json({
        msg: "Profil recruteur introuvable.",
        code: "RECRUITER_NOT_FOUND",
      });
    }
    req.recruiter = recruiter;
    next();
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/**
 * Le profil professionnel doit être complet.
 * Revérifié à chaque action sensible : le recruteur peut l'avoir vidé.
 */
export const requireCompleteProfile = (req, res, next) => {
  if (!req.recruiter) {
    return res.status(500).json({ msg: "loadRecruiter manquant." });
  }
  if (!req.recruiter.hasCompleteProfile()) {
    return res.status(428).json({
      msg: "Complétez votre profil professionnel (poste, téléphone, wilaya) avant de continuer.",
      code: "PROFILE_INCOMPLETE",
      missingFields: req.recruiter.missingProfileFields(),
    });
  }
  next();
};

/**
 * Le recruteur doit être membre d'une entreprise. Charge req.company.
 */
export const requireCompanyMembership = async (req, res, next) => {
  try {
    if (!req.recruiter?.companyId) {
      return res.status(403).json({
        msg: "Vous devez être rattaché à une entreprise pour accéder à cette section.",
        code: "NO_COMPANY",
      });
    }
    const company = await Company.findById(req.recruiter.companyId);
    if (!company) {
      return res.status(404).json({
        msg: "Entreprise introuvable.",
        code: "COMPANY_NOT_FOUND",
      });
    }
    req.company = company;
    next();
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/**
 * L'entreprise doit être active ET enregistrée à l'ANEM (publication d'offres).
 */
export const requireCompanyAnem = async (req, res, next) => {
  try {
    if (!req.company) {
      return res
        .status(500)
        .json({ msg: "requireCompanyMembership manquant." });
    }
    const company = req.company;

    if (company.status === "suspended") {
      return res.status(403).json({
        msg: `${company.name} est suspendue. La création de nouvelles offres est désactivée.`,
        code: "COMPANY_SUSPENDED",
        reason: company.suspension?.reason,
      });
    }
    if (company.status !== "active") {
      return res.status(403).json({
        msg: "Votre entreprise n'est pas encore active.",
        code: "COMPANY_NOT_ACTIVE",
        companyStatus: company.status,
      });
    }
    if (!company.isAnemRegistered()) {
      return res.status(403).json({
        msg: "Votre entreprise doit être enregistrée auprès de l'ANEM pour publier des offres.",
        code: "COMPANY_ANEM_REQUIRED",
        anemStatus: company.anem?.status || "not_started",
      });
    }
    next();
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export default {
  loadRecruiter,
  requireCompleteProfile,
  requireCompanyMembership,
  requireCompanyAnem,
};
