// routes/anemRoutes.js
import express from "express";
import auth from "../middleware/auth.js";
import { authRole } from "../middleware/roles.js";
import Admin from "../models/Admin.js";
import { uploadBulletin, handleMulterError } from "../config/multer.js";
import {
  loadRecruiter,
  requireCompleteProfile,
} from "../middleware/companyGuards.js";

/* ---- ANEM entreprise (recruteur + admin) ---- */
import {
  getCompanyAnemStatus,
  startCompanyRegistration,
  saveCompanyRegistrationStep,
  submitCompanyRegistration,
  resubmitCompanyCorrection,
  getCompanyRegistrationForm,
  getCompanyAnemDemandes,
  getCompanyAnemCount,
  getCompanyAnemDetails,
  assignCompanyAnemDemande,
  markCompanyAnemInProgress,
  getCompanyAnemPdfData,
  markCompanyRegistered,
  markCompanyAnemFailed,
  requestCompanyAnemCorrection,
  addCompanyAnemNote,
  getCompanyAnemStats,
  getAdminsForAssignment,
} from "../controllers/companyAnemController.js";

/* ---- Pipeline des offres ANEM ---- */
import {
  checkAnemEligibility,
  getRecruiterAnemOffers,
  getOfferAnemStatus,
  recruiterCorrectAndResubmit,
  recruiterDeleteAnemOffer,
  getAdminAnemOffers,
  getAnemOfferDetails,
  approveOfferContent,
  requestOfferChanges,
  rejectOfferContent,
  getAnemOfferPdfData,
  bulkGetAnemOfferPdfData,
  markAsDepositing,
  markDownloadedAsDepositing,
  markDepositSuccess,
  markDepositFailed,
  forcePublishAnemOffer,
  addAnemOfferNote,
  getDeletedAnemOffers,
  hardDeleteAnemOffers,
  getAnemOfferStats,
  toggleAutoCleanup,
} from "../controllers/anemOfferController.js";

const router = express.Router();

/* ============================================================
   RECRUTEUR — ANEM DE L'ENTREPRISE
   ============================================================ */
const rec = [auth, authRole(["recruteur"]), loadRecruiter];

router.get("/company/status", ...rec, getCompanyAnemStatus);
router.post(
  "/company/start-registration",
  ...rec,
  requireCompleteProfile,
  startCompanyRegistration,
);
router.post("/company/save-step", ...rec, saveCompanyRegistrationStep);
router.post(
  "/company/submit-registration",
  ...rec,
  requireCompleteProfile,
  submitCompanyRegistration,
);
router.post("/company/resubmit-correction", ...rec, resubmitCompanyCorrection);
router.get("/company/registration-form", ...rec, getCompanyRegistrationForm);

/* ============================================================
   RECRUTEUR — PIPELINE DE SES OFFRES
   ============================================================ */
router.get(
  "/offer-eligibility",
  auth,
  authRole(["recruteur"]),
  checkAnemEligibility,
);
router.get("/offers", auth, authRole(["recruteur"]), getRecruiterAnemOffers);
router.get(
  "/offers/:offerId/status",
  auth,
  authRole(["recruteur"]),
  getOfferAnemStatus,
);
router.post(
  "/offers/:offerId/resubmit",
  auth,
  authRole(["recruteur"]),
  recruiterCorrectAndResubmit,
);
router.post(
  "/offers/:offerId/delete",
  auth,
  authRole(["recruteur"]),
  recruiterDeleteAnemOffer,
);

/* ============================================================
   ADMIN
   ============================================================ */
const requireAnemPermission = async (req, res, next) => {
  try {
    const admin = await Admin.findOne({ userId: req.user.id });
    if (!admin) return res.status(403).json({ msg: "Admin introuvable" });
    if (admin.status !== "active")
      return res.status(403).json({ msg: "Compte admin suspendu" });

    const ok =
      admin.label === "super_admin" ||
      admin.permissions?.validateCompanies ||
      admin.permissions?.validateRecruiters;

    if (!ok) {
      return res.status(403).json({
        msg: "Permission requise pour gérer les dossiers ANEM",
        code: "PERMISSION_DENIED",
      });
    }
    req.admin = admin;
    next();
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

const adm = [auth, authRole(["admin"]), requireAnemPermission];

/* --- Inscriptions ANEM des entreprises --- */
router.get("/admin/company-registrations/stats", ...adm, getCompanyAnemStats);
router.get("/admin/company-registrations/count", ...adm, getCompanyAnemCount);
router.get("/admin/admins-for-assignment", ...adm, getAdminsForAssignment);
router.get("/admin/company-registrations", ...adm, getCompanyAnemDemandes);
router.get("/admin/company-registrations/:id", ...adm, getCompanyAnemDetails);
router.post(
  "/admin/company-registrations/:id/assign",
  ...adm,
  assignCompanyAnemDemande,
);
router.post(
  "/admin/company-registrations/:id/in-progress",
  ...adm,
  markCompanyAnemInProgress,
);
router.get(
  "/admin/company-registrations/:id/pdf-data",
  ...adm,
  getCompanyAnemPdfData,
);
router.post(
  "/admin/company-registrations/:id/register",
  ...adm,
  uploadBulletin,
  handleMulterError,
  markCompanyRegistered,
);
router.post(
  "/admin/company-registrations/:id/fail",
  ...adm,
  markCompanyAnemFailed,
);
router.post(
  "/admin/company-registrations/:id/request-correction",
  ...adm,
  requestCompanyAnemCorrection,
);
router.post(
  "/admin/company-registrations/:id/note",
  ...adm,
  addCompanyAnemNote,
);

/* --- Pipeline des offres --- */
router.get("/admin/offers/stats", ...adm, getAnemOfferStats);
router.get("/admin/offers", ...adm, getAdminAnemOffers);
router.get("/admin/offers/deleted", ...adm, getDeletedAnemOffers);
router.post("/admin/offers/bulk-pdf-data", ...adm, bulkGetAnemOfferPdfData);
router.post("/admin/offers/mark-depositing", ...adm, markAsDepositing);
router.post(
  "/admin/offers/mark-downloaded-depositing",
  ...adm,
  markDownloadedAsDepositing,
);
router.post("/admin/offers/hard-delete", ...adm, hardDeleteAnemOffers);
router.post("/admin/offers/auto-cleanup", ...adm, toggleAutoCleanup);
router.get("/admin/offers/:anemOfferId/details", ...adm, getAnemOfferDetails);
router.get("/admin/offers/:anemOfferId/pdf-data", ...adm, getAnemOfferPdfData);
router.post(
  "/admin/offers/:anemOfferId/approve-content",
  ...adm,
  approveOfferContent,
);
router.post(
  "/admin/offers/:anemOfferId/request-changes",
  ...adm,
  requestOfferChanges,
);
router.post(
  "/admin/offers/:anemOfferId/reject-content",
  ...adm,
  rejectOfferContent,
);
router.post(
  "/admin/offers/:anemOfferId/deposit-success",
  ...adm,
  markDepositSuccess,
);
router.post(
  "/admin/offers/:anemOfferId/deposit-failed",
  ...adm,
  markDepositFailed,
);
router.post(
  "/admin/offers/:anemOfferId/force-publish",
  ...adm,
  forcePublishAnemOffer,
);

router.post("/admin/offers/:anemOfferId/note", ...adm, addAnemOfferNote);

export default router;
