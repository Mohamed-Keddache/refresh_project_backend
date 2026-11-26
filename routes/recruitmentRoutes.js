// routes/recruitmentRoutes.js
import express from "express";
import auth from "../middleware/auth.js";
import { authRole } from "../middleware/roles.js";
import { requireEmailVerification } from "../middleware/requireEmailVerification.js";

import {
  // Phase 1 — first contact
  getPredefinedMessages,
  initiateContact,
  // Phase 2 — interview proposal
  proposeInterview,
  // Phase 3 — candidate responses
  acceptInterview,
  proposeAlternativeDate,
  declineInterview,
  cancelInterviewByCandidate,
  // Phase 4 — recruiter reschedule / cancel
  cancelInterviewByRecruiter,
  rescheduleByRecruiter,
  acceptAlternativeDate,
  markInterviewCompleted,
  // Phase 5 — feedback
  submitInterviewFeedback,
  // Phase 6 — hire
  proposeHire,
  cancelHireOffer,
  removeHire,
  acceptHire,
  declineHire,
  // Phase 7 — cleanup
  getOtherActiveApplications,
  withdrawAllOtherApplications,
  // Phase 8/9 — closure & hires list
  closeOffer,
  getMyHires,
  // History maintenance
  deleteOrphanedConversation,
  deleteApplicationFromHistory,
} from "../controllers/recruitmentFlowController.js";

const router = express.Router();

router.use(auth);

const recruiterOnly = authRole(["recruteur"]);
const candidateOnly = authRole(["candidat"]);

/* ================= RECRUITER ================= */

router.get("/predefined-messages", recruiterOnly, getPredefinedMessages);
router.post(
  "/contact/:applicationId",
  recruiterOnly,
  requireEmailVerification,
  initiateContact,
);

router.post("/interviews/:applicationId", recruiterOnly, proposeInterview);
router.put(
  "/interviews/:interviewId/cancel-by-recruiter",
  recruiterOnly,
  cancelInterviewByRecruiter,
);
router.put(
  "/interviews/:interviewId/reschedule",
  recruiterOnly,
  rescheduleByRecruiter,
);
router.put(
  "/interviews/:interviewId/accept-alternative",
  recruiterOnly,
  acceptAlternativeDate,
);
router.put(
  "/interviews/:interviewId/mark-completed",
  recruiterOnly,
  markInterviewCompleted,
);
router.post(
  "/interviews/:interviewId/feedback",
  recruiterOnly,
  submitInterviewFeedback,
);

router.post("/hire/:applicationId", recruiterOnly, proposeHire);
router.put("/hire/:applicationId/cancel", recruiterOnly, cancelHireOffer);
router.put("/hire/:applicationId/remove", recruiterOnly, removeHire);

router.post("/offers/:offerId/close", recruiterOnly, closeOffer);
router.get("/my-hires", recruiterOnly, getMyHires);

router.delete(
  "/conversations/:conversationId/orphaned",
  recruiterOnly,
  deleteOrphanedConversation,
);
router.delete(
  "/applications/:applicationId/history",
  recruiterOnly,
  deleteApplicationFromHistory,
);

/* ================= CANDIDATE ================= */

router.put("/interviews/:interviewId/accept", candidateOnly, acceptInterview);
router.put("/interviews/:interviewId/decline", candidateOnly, declineInterview);
router.put(
  "/interviews/:interviewId/propose-alternative",
  candidateOnly,
  proposeAlternativeDate,
);
router.put(
  "/interviews/:interviewId/cancel-by-candidate",
  candidateOnly,
  cancelInterviewByCandidate,
);

router.put("/hire/:applicationId/accept", candidateOnly, acceptHire);
router.put("/hire/:applicationId/decline", candidateOnly, declineHire);

router.get("/my-other-applications", candidateOnly, getOtherActiveApplications);
router.post(
  "/withdraw-all-others",
  candidateOnly,
  withdrawAllOtherApplications,
);

export default router;
