// routes/companyRequestRoutes.js
import express from "express";
import auth from "../middleware/auth.js";
import { authRole } from "../middleware/roles.js";
import {
  loadRecruiter,
  requireCompleteProfile,
} from "../middleware/companyGuards.js";
import { uploadAttachments, handleMulterError } from "../config/multer.js";
import {
  getMyRequests,
  getMyRequestDetail,
  submitJoinRequest,
  saveCompanyDraft,
  deleteCompanyDraft,
  submitDeclareAnemRequest,
  replyToRequest,
  cancelMyRequest,
} from "../controllers/companyRequestController.js";

const router = express.Router();

router.use(auth, authRole(["recruteur"]), loadRecruiter);

/* Lecture */
router.get("/me", getMyRequests);

/* Chemin A — rejoindre */
router.post("/join", requireCompleteProfile, submitJoinRequest);

/* Chemin B — brouillon d'entreprise */
router.post("/draft", requireCompleteProfile, saveCompanyDraft);
router.delete("/draft", deleteCompanyDraft);

/* Chemin B2 — déclarer un identifiant ANEM */
router.post("/declare-anem", requireCompleteProfile, submitDeclareAnemRequest);

/* Fil d'échange & annulation (routes paramétrées en dernier) */
router.get("/:id", getMyRequestDetail);
router.post(
  "/:id/reply",
  uploadAttachments.array("documents", 5),
  handleMulterError,
  replyToRequest,
);
router.delete("/:id", cancelMyRequest);

export default router;
