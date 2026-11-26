import express from "express";
import auth from "../middleware/auth.js";
import { authRole } from "../middleware/roles.js";
import Admin from "../models/Admin.js";
import {
  uploadIdCards,
  uploadBulletin,
  handleMulterError,
} from "../config/multer.js";

import {
  // Candidate
  getCandidateAnemStatus,
  markAnemInfoSeen,
  declineCandidateAnem,
  resetCandidateAnemDecline,
  submitCandidateAnemId,
  startCandidateRegistration,
  uploadCandidateIdCards,
  saveCandidateRegistrationStep,
  submitCandidateRegistration,
  resubmitAfterCorrection,
  getCandidateRegistrationForm,
  submitSeniorPermission,
  resubmitSeniorPermission,

  // Admin
  getCandidateAnemDemandes,
  getCandidateCorrectionQueue,
  getCandidateDemandeDetails,
  getCandidatePendingAnemIds,
  assignCandidateDemande,
  markCandidateDemandeInProgress,
  getCandidateAnemPdfData,
  approveCandidateAnemId,
  rejectCandidateAnemId,
  markCandidateRegistered,
  markCandidateAnemFailed,
  requestCandidateAnemCorrection,
  addCandidateAnemAdminNote,
  deleteCandidateDemande,
  getSeniorPermissionRequests,
  grantSeniorPermission,
  rejectSeniorPermission,
  requestSeniorPermissionCorrection,
  getCandidateAnemStats,
  getCandidateAnemNewCount,
} from "../controllers/candidateAnemController.js";

const router = express.Router();

/* ================= CANDIDATE ================= */

router.get("/status", auth, authRole(["candidat"]), getCandidateAnemStatus);
router.post("/info-seen", auth, authRole(["candidat"]), markAnemInfoSeen);
router.post("/decline", auth, authRole(["candidat"]), declineCandidateAnem);
router.post(
  "/reset-decline",
  auth,
  authRole(["candidat"]),
  resetCandidateAnemDecline,
);

// Self-declared ANEM ID (multipart: anemId + idCardFront + idCardBack)
router.post(
  "/submit-id",
  auth,
  authRole(["candidat"]),
  uploadIdCards,
  handleMulterError,
  submitCandidateAnemId,
);

// Site registration form
router.post(
  "/start-registration",
  auth,
  authRole(["candidat"]),
  startCandidateRegistration,
);
router.post(
  "/id-cards",
  auth,
  authRole(["candidat"]),
  uploadIdCards,
  handleMulterError,
  uploadCandidateIdCards,
);
router.post(
  "/save-step",
  auth,
  authRole(["candidat"]),
  saveCandidateRegistrationStep,
);
router.post(
  "/submit-registration",
  auth,
  authRole(["candidat"]),
  submitCandidateRegistration,
);
router.post(
  "/resubmit-correction",
  auth,
  authRole(["candidat"]),
  resubmitAfterCorrection,
);
router.get(
  "/registration-form",
  auth,
  authRole(["candidat"]),
  getCandidateRegistrationForm,
);

// Senior (50+) permission-to-apply
router.post(
  "/senior/submit",
  auth,
  authRole(["candidat"]),
  uploadIdCards,
  handleMulterError,
  submitSeniorPermission,
);
router.post(
  "/senior/resubmit",
  auth,
  authRole(["candidat"]),
  uploadIdCards,
  handleMulterError,
  resubmitSeniorPermission,
);

/* ================= ADMIN ================= */

const requireCandidateAnemPermission = async (req, res, next) => {
  try {
    const admin = await Admin.findOne({ userId: req.user.id });
    if (!admin) return res.status(403).json({ msg: "Admin introuvable" });
    if (admin.status !== "active")
      return res.status(403).json({ msg: "Compte admin suspendu" });

    const hasPermission =
      admin.label === "super_admin" ||
      admin.permissions.validateRecruiters ||
      admin.permissions.validateCompanies;

    if (!hasPermission) {
      return res.status(403).json({
        msg: "Permission requise pour gérer les demandes ANEM candidats",
        code: "PERMISSION_DENIED",
      });
    }

    req.admin = admin;
    next();
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

const adminGuard = [auth, authRole(["admin"]), requireCandidateAnemPermission];

router.get("/admin/stats", ...adminGuard, getCandidateAnemStats);
router.get("/admin/demandes/count", ...adminGuard, getCandidateAnemNewCount);
router.get("/admin/demandes", ...adminGuard, getCandidateAnemDemandes);
router.get("/admin/corrections", ...adminGuard, getCandidateCorrectionQueue);
router.get("/admin/pending-ids", ...adminGuard, getCandidatePendingAnemIds);

// Senior permission queue
router.get(
  "/admin/senior-permissions",
  ...adminGuard,
  getSeniorPermissionRequests,
);
router.post(
  "/admin/senior-permissions/:candidateId/grant",
  ...adminGuard,
  grantSeniorPermission,
);
router.post(
  "/admin/senior-permissions/:candidateId/reject",
  ...adminGuard,
  rejectSeniorPermission,
);
router.post(
  "/admin/senior-permissions/:candidateId/request-correction",
  ...adminGuard,
  requestSeniorPermissionCorrection,
);

// Per-demande (keep AFTER the static admin routes above)
router.get(
  "/admin/demandes/:demandeId",
  ...adminGuard,
  getCandidateDemandeDetails,
);
router.post(
  "/admin/demandes/:demandeId/assign",
  ...adminGuard,
  assignCandidateDemande,
);
router.post(
  "/admin/demandes/:demandeId/in-progress",
  ...adminGuard,
  markCandidateDemandeInProgress,
);
router.get(
  "/admin/demandes/:demandeId/pdf-data",
  ...adminGuard,
  getCandidateAnemPdfData,
);

router.post(
  "/admin/demandes/:demandeId/approve-id",
  ...adminGuard,
  uploadBulletin,
  handleMulterError,
  approveCandidateAnemId,
);
router.post(
  "/admin/demandes/:demandeId/reject-id",
  ...adminGuard,
  rejectCandidateAnemId,
);
router.post(
  "/admin/demandes/:demandeId/register",
  ...adminGuard,
  uploadBulletin,
  handleMulterError,
  markCandidateRegistered,
);
router.post(
  "/admin/demandes/:demandeId/fail",
  ...adminGuard,
  markCandidateAnemFailed,
);
router.post(
  "/admin/demandes/:demandeId/request-correction",
  ...adminGuard,
  requestCandidateAnemCorrection,
);
router.post(
  "/admin/demandes/:demandeId/note",
  ...adminGuard,
  addCandidateAnemAdminNote,
);
router.delete(
  "/admin/demandes/:demandeId",
  ...adminGuard,
  deleteCandidateDemande,
);

export default router;
