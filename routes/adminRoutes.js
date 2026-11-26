// routes/adminRoutes.js
import express from "express";
import auth from "../middleware/auth.js";
import { authRole } from "../middleware/roles.js";
import Admin from "../models/Admin.js";
import { uploadAttachments, handleMulterError } from "../config/multer.js";

import {
  getAllUsers,
  banUser,
  unBanUser,
  sendMessageToUser,
  getCandidateDetailsAdmin,
  createAdmin,
  deleteAdmin,
  getAllAdmins,
  suspendAdmin,
  updateAdminPermissions,
  updateAdminLabel,
  deleteOfferAdmin,
  getManualSelectionOffers,
  proposeCandidateToOffer,
  toggleOfferVisibility,
  getGlobalStats,
  getTrends,
  getAdminLogs,
  getOfferDetailsAdmin,
  updateOfferByAdmin,
} from "../controllers/adminController.js";

import {
  getCounts as getCompanyRequestCounts,
  getRequests as getCompanyRequests,
  getRequestDetails as getCompanyRequestDetails,
  requestInfo as requestCompanyRequestInfo,
  approveRequest as approveCompanyRequest,
  rejectRequest as rejectCompanyRequest,
} from "../controllers/adminCompanyRequestController.js";

import {
  getCompanies,
  getCompanyStats,
  getCompanyDetails,
  suspend as suspendCompanyEndpoint,
  unsuspend as unsuspendCompanyEndpoint,
  remove as deleteCompanyEndpoint,
} from "../controllers/adminCompanyController.js";

import {
  getSkills,
  createSkill,
  updateSkill,
  deleteSkill,
  getTrendingClusters,
  getDuplicateClusters,
  getOrphanClusters,
  getFlaggedClusters,
  getClusterDetail,
  promoteCluster,
  dismissCluster,
  flagCluster,
  unflagCluster,
  getSkillFeedback,
  reviewSkillFeedback,
  getSkillSystemStats,
  getSkillSettings,
  updateSkillSettings,
} from "../controllers/skillController.js";

import {
  createAnnouncement,
  getAllAnnouncements,
  updateAnnouncement,
  deleteAnnouncement,
} from "../controllers/announcementController.js";

import {
  getTicketsByLabel,
  getTicketById,
  respondToTicket,
  reassignTicket,
  closeTicket,
} from "../controllers/adminSupportController.js";

import {
  toggleEmailVerificationMode,
  getEmailVerificationMode,
  toggleSkillProposal,
  getAllSettings,
  getSettingsByCategory,
  updateSettingsBulk,
  toggleStorageMode,
  setAnemCooldown,
  getAnemCooldown,
  getCandidateAgeSettingsAdmin,
  setCandidateAgeSettings,
} from "../controllers/adminSettingsController.js";

const router = express.Router();

router.use(auth, authRole(["admin"]));

const requirePermission = (permission) => async (req, res, next) => {
  try {
    const admin = await Admin.findOne({ userId: req.user.id });
    if (!admin) return res.status(403).json({ msg: "Admin introuvable" });
    if (admin.status !== "active")
      return res.status(403).json({ msg: "Compte admin suspendu" });

    if (!admin.hasPermission(permission)) {
      return res.status(403).json({
        msg: `Permission "${permission}" requise`,
        code: "PERMISSION_DENIED",
      });
    }
    req.admin = admin;
    next();
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* ============================================================
   STATISTIQUES
   ============================================================ */
router.get("/stats/global", requirePermission("viewStats"), getGlobalStats);
router.get("/stats/trends", requirePermission("viewStats"), getTrends);

/* ============================================================
   DEMANDES D'ENTREPRISE (adhésion / création / déclaration ANEM)
   ============================================================ */
router.get(
  "/company-requests/counts",
  requirePermission("validateCompanies"),
  getCompanyRequestCounts,
);
router.get(
  "/company-requests",
  requirePermission("validateCompanies"),
  getCompanyRequests,
);
router.get(
  "/company-requests/:id",
  requirePermission("validateCompanies"),
  getCompanyRequestDetails,
);
router.post(
  "/company-requests/:id/request-info",
  requirePermission("validateCompanies"),
  uploadAttachments.array("documents", 5),
  handleMulterError,
  requestCompanyRequestInfo,
);
router.post(
  "/company-requests/:id/approve",
  requirePermission("validateCompanies"),
  approveCompanyRequest,
);
router.post(
  "/company-requests/:id/reject",
  requirePermission("validateCompanies"),
  rejectCompanyRequest,
);

/* ============================================================
   ENTREPRISES — surveillance
   ============================================================ */
router.get("/companies/stats", requirePermission("viewStats"), getCompanyStats);
router.get("/companies", requirePermission("viewStats"), getCompanies);
router.get("/companies/:id", requirePermission("viewStats"), getCompanyDetails);
router.post(
  "/companies/:id/suspend",
  requirePermission("validateCompanies"),
  suspendCompanyEndpoint,
);
router.post(
  "/companies/:id/unsuspend",
  requirePermission("validateCompanies"),
  unsuspendCompanyEndpoint,
);
router.delete(
  "/companies/:id",
  requirePermission("validateCompanies"),
  deleteCompanyEndpoint,
);

/* ============================================================
   UTILISATEURS
   ============================================================ */
router.get("/users", getAllUsers);
router.put("/users/ban/:id", requirePermission("banUsers"), banUser);
router.put("/users/unban/:id", requirePermission("banUsers"), unBanUser);
router.post(
  "/users/message/:id",
  requirePermission("sendNotifications"),
  sendMessageToUser,
);

/* ============================================================
   ADMINISTRATEURS
   ============================================================ */
router.get("/admins", requirePermission("viewStats"), getAllAdmins);
router.post("/admins", requirePermission("createAdmin"), createAdmin);
router.put(
  "/admins/:id/suspend",
  requirePermission("deleteAdmin"),
  suspendAdmin,
);
router.put(
  "/admins/:id/permissions",
  requirePermission("editAdminPermissions"),
  updateAdminPermissions,
);
router.put(
  "/admins/:id/label",
  requirePermission("assignAdminLabels"),
  updateAdminLabel,
);
router.delete("/admins/:id", requirePermission("deleteAdmin"), deleteAdmin);

/* ============================================================
   OFFRES (validation = pipeline ANEM uniquement)
   ============================================================ */
router.get(
  "/offres/manuelles",
  requirePermission("proposeCandidates"),
  getManualSelectionOffers,
);
router.post(
  "/offres/proposer",
  requirePermission("proposeCandidates"),
  proposeCandidateToOffer,
);
router.get(
  "/offres/:id/details",
  requirePermission("validateOffers"),
  getOfferDetailsAdmin,
);
router.put(
  "/offres/:id/update",
  requirePermission("validateOffers"),
  updateOfferByAdmin,
);
router.put(
  "/offres/:id/visibility",
  requirePermission("validateOffers"),
  toggleOfferVisibility,
);
router.delete(
  "/offres/:id",
  requirePermission("validateOffers"),
  deleteOfferAdmin,
);

/* ============================================================
   CANDIDATS
   ============================================================ */
router.get(
  "/candidates/:id",
  requirePermission("viewStats"),
  getCandidateDetailsAdmin,
);

/* ============================================================
   ANNONCES
   ============================================================ */
router.get(
  "/announcements",
  requirePermission("manageAnnouncements"),
  getAllAnnouncements,
);
router.post(
  "/announcements",
  requirePermission("manageAnnouncements"),
  createAnnouncement,
);
router.put(
  "/announcements/:id",
  requirePermission("manageAnnouncements"),
  updateAnnouncement,
);
router.delete(
  "/announcements/:id",
  requirePermission("manageAnnouncements"),
  deleteAnnouncement,
);

/* ============================================================
   SUPPORT
   ============================================================ */
router.get(
  "/tickets",
  requirePermission("handleSupportTickets"),
  getTicketsByLabel,
);
router.get(
  "/tickets/:ticketId",
  requirePermission("handleSupportTickets"),
  getTicketById,
);
router.post(
  "/tickets/:ticketId/respond",
  requirePermission("handleSupportTickets"),
  uploadAttachments.array("attachments", 3),
  respondToTicket,
);
router.put(
  "/tickets/:ticketId/reassign",
  requirePermission("handleSupportTickets"),
  reassignTicket,
);
router.put(
  "/tickets/:ticketId/close",
  requirePermission("handleSupportTickets"),
  closeTicket,
);

/* ============================================================
   LOGS
   ============================================================ */
router.get("/logs", requirePermission("viewLogs"), getAdminLogs);

/* ============================================================
   PARAMÈTRES
   ============================================================ */
router.get("/settings", getAllSettings);
router.get("/settings/category/:category", getSettingsByCategory);
router.get("/settings/email-verification-mode", getEmailVerificationMode);
router.post("/settings/email-verification-mode", toggleEmailVerificationMode);
router.post("/settings/skill-proposal", toggleSkillProposal);
router.put(
  "/settings/bulk",
  requirePermission("editAdminPermissions"),
  updateSettingsBulk,
);
router.post(
  "/settings/storage-mode",
  requirePermission("editAdminPermissions"),
  toggleStorageMode,
);
router.get("/settings/anem-cooldown", getAnemCooldown);
router.post(
  "/settings/anem-cooldown",
  requirePermission("editAdminPermissions"),
  setAnemCooldown,
);
router.get("/settings/candidate-age", getCandidateAgeSettingsAdmin);
router.post(
  "/settings/candidate-age",
  requirePermission("editAdminPermissions"),
  setCandidateAgeSettings,
);

/* ============================================================
   COMPÉTENCES
   ============================================================ */
router.get(
  "/skills/stats",
  requirePermission("viewStats"),
  getSkillSystemStats,
);
router.get(
  "/skills/settings",
  requirePermission("viewStats"),
  getSkillSettings,
);
router.put(
  "/skills/settings",
  requirePermission("editAdminPermissions"),
  updateSkillSettings,
);
router.get(
  "/skills/clusters/trending",
  requirePermission("validateOffers"),
  getTrendingClusters,
);
router.get(
  "/skills/clusters/duplicates",
  requirePermission("validateOffers"),
  getDuplicateClusters,
);
router.get(
  "/skills/clusters/orphans",
  requirePermission("validateOffers"),
  getOrphanClusters,
);
router.get(
  "/skills/clusters/flagged",
  requirePermission("validateOffers"),
  getFlaggedClusters,
);
router.get(
  "/skills/clusters/:clusterId",
  requirePermission("validateOffers"),
  getClusterDetail,
);
router.post(
  "/skills/clusters/:clusterId/promote",
  requirePermission("validateOffers"),
  promoteCluster,
);
router.post(
  "/skills/clusters/:clusterId/dismiss",
  requirePermission("validateOffers"),
  dismissCluster,
);
router.post(
  "/skills/clusters/:clusterId/flag",
  requirePermission("validateOffers"),
  flagCluster,
);
router.post(
  "/skills/clusters/:clusterId/unflag",
  requirePermission("validateOffers"),
  unflagCluster,
);
router.get(
  "/skills/feedback",
  requirePermission("validateOffers"),
  getSkillFeedback,
);
router.post(
  "/skills/feedback/:feedbackId/review",
  requirePermission("validateOffers"),
  reviewSkillFeedback,
);
router.get("/skills", requirePermission("viewStats"), getSkills);
router.post("/skills", requirePermission("validateOffers"), createSkill);
router.put("/skills/:id", requirePermission("validateOffers"), updateSkill);
router.delete("/skills/:id", requirePermission("validateOffers"), deleteSkill);

export default router;
