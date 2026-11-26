// routes/recruiterRoutes.js
import express from "express";
import auth from "../middleware/auth.js";
import { optionalAuth } from "../middleware/optionalAuth.js";
import { authRole } from "../middleware/roles.js";
import { requireEmailVerification } from "../middleware/requireEmailVerification.js";
import { uploadAttachments } from "../config/multer.js";
import {
  loadRecruiter,
  requireCompleteProfile,
  requireCompanyMembership,
  requireCompanyAnem,
} from "../middleware/companyGuards.js";

import {
  getRecruiterById,
  completeRecruiterProfile,
  getRecruiterProfileEndpoint,
  updateRecruiterProfile,
  getRecruiterDashboard,
  getRecruiterBadgeCounts,
  getMyCompany,
  searchJoinableCompanies,
  updateCompanyDetails,
  getCompanyTeam,
  getCompanyEmployees,
  getCompanyOffers,
  leaveCompany,
  createOffer,
  getMyOffers,
  getMyOffersWithStats,
  getRecruiterOfferDetails,
  updateOffer,
  deactivateOffer,
  getOfferStats,
  getCandidateFullProfile,
} from "../controllers/recruiterController.js";

import {
  getOfferApplications,
  markAsSeen,
  updateRecruiterStatus,
  toggleStarred,
  updateNotes,
  getAllApplicationsAdvanced,
  markAllOfferApplicationsAsSeen,
} from "../controllers/recruiterApplicationController.js";

import {
  getRecruiterInterviews,
  getRecruiterInterviewsGrouped,
  getRecruiterInterviewById,
} from "../controllers/interviewController.js";

import {
  getRecruiterConversations,
  openConversation,
  sendMessageAsRecruiter,
  getRecruiterConversationMessages,
  toggleChatStatus,
} from "../controllers/conversationController.js";

const router = express.Router();

/* Public */
router.get("/public/:id", optionalAuth, getRecruiterById);

router.use(auth, authRole(["recruteur"]));

/* Compte & onboarding */
router.get("/badge-counts", getRecruiterBadgeCounts);
router.post("/onboarding/profile", completeRecruiterProfile);
router.get("/profile", getRecruiterProfileEndpoint);
router.put("/profile", updateRecruiterProfile);
router.get("/dashboard", getRecruiterDashboard);

/* Entreprise */
router.get("/companies/search", loadRecruiter, searchJoinableCompanies);
router.get("/company", loadRecruiter, getMyCompany);
router.put(
  "/company",
  loadRecruiter,
  requireCompleteProfile,
  requireCompanyMembership,
  updateCompanyDetails,
);
router.get(
  "/company/team",
  loadRecruiter,
  requireCompanyMembership,
  getCompanyTeam,
);
router.get(
  "/company/employees",
  loadRecruiter,
  requireCompanyMembership,
  getCompanyEmployees,
);
router.get(
  "/company/offers",
  loadRecruiter,
  requireCompanyMembership,
  getCompanyOffers,
);
router.post(
  "/company/leave",
  loadRecruiter,
  requireCompanyMembership,
  leaveCompany,
);

/* Candidats */
router.get("/candidates/:candidateId", getCandidateFullProfile);

/* Offres */
router.post(
  "/offers",
  requireEmailVerification,
  loadRecruiter,
  requireCompleteProfile,
  requireCompanyMembership,
  requireCompanyAnem,
  createOffer,
);
router.get("/my-offers", getMyOffers);
router.get("/my-offers-stats", getMyOffersWithStats);
router.get("/offers/:id", getRecruiterOfferDetails);
router.put("/offers/:id", updateOffer);
router.put("/offers/:id/deactivate", deactivateOffer);
router.get("/offers/:offerId/stats", getOfferStats);

/* Candidatures */
router.get("/applications/advanced", getAllApplicationsAdvanced);
router.get("/offers/:offerId/applications", getOfferApplications);
router.put("/offers/:offerId/mark-all-seen", markAllOfferApplicationsAsSeen);
router.put("/applications/:applicationId/seen", markAsSeen);
router.put("/applications/:applicationId/status", updateRecruiterStatus);
router.put("/applications/:applicationId/star", toggleStarred);
router.put("/applications/:applicationId/notes", updateNotes);

/* Entretiens */
router.get("/interviews/grouped", getRecruiterInterviewsGrouped);
router.get("/interviews", getRecruiterInterviews);
router.get("/interviews/:interviewId", getRecruiterInterviewById);

/* Conversations */
router.get("/conversations", getRecruiterConversations);
router.get("/conversations/:conversationId", getRecruiterConversationMessages);
router.post("/applications/:applicationId/conversation", openConversation);
router.post(
  "/conversations/:conversationId/messages",
  uploadAttachments.array("attachments", 3),
  sendMessageAsRecruiter,
);
router.put("/conversations/:conversationId/status", toggleChatStatus);

export default router;
