import express from "express";
import auth from "../middleware/auth.js";
import { authRole } from "../middleware/roles.js";
import Admin from "../models/Admin.js";
import {
  // candidate
  getMyStatusOverview,
  requestRechercheActifChange,
  requestResignation,
  cancelMyStatusRequest,
  // recruiter
  requestFire,
  getRecruiterStatusRequests,
  respondToResignation,
  // admin
  getAdminStatusRequests,
  getAdminStatusRequestCounts,
  getAdminStatusRequestDetails,
  approveStatusRequest,
  rejectStatusRequest,
  searchCandidatesForStatus,
  getAdminCandidateStatusPanel,
  manualStatusUpdate,
} from "../controllers/statusRequestController.js";

const router = express.Router();

/* ============================================================
   ADMIN PERMISSION GUARD
   ============================================================ */
const requireStatusPermission = async (req, res, next) => {
  try {
    const admin = await Admin.findOne({ userId: req.user.id });
    if (!admin) return res.status(403).json({ msg: "Admin introuvable" });
    if (admin.status !== "active")
      return res.status(403).json({ msg: "Compte admin suspendu" });

    const ok =
      admin.label === "super_admin" ||
      admin.permissions?.validateRecruiters ||
      admin.permissions?.validateCompanies;

    if (!ok) {
      return res.status(403).json({
        msg: "Permission requise pour gérer les demandes de statut",
        code: "PERMISSION_DENIED",
      });
    }
    req.admin = admin;
    next();
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

const adminGuard = [auth, authRole(["admin"]), requireStatusPermission];

/* ============================================================
   CANDIDATE
   ============================================================ */
router.get("/me", auth, authRole(["candidat"]), getMyStatusOverview);
router.post(
  "/recherche-actif",
  auth,
  authRole(["candidat"]),
  requestRechercheActifChange,
);
router.post("/resignation", auth, authRole(["candidat"]), requestResignation);

/* ============================================================
   RECRUITER
   ============================================================ */
router.get(
  "/recruiter/list",
  auth,
  authRole(["recruteur"]),
  getRecruiterStatusRequests,
);
router.post("/recruiter/fire", auth, authRole(["recruteur"]), requestFire);
router.post(
  "/recruiter/:id/respond-resignation",
  auth,
  authRole(["recruteur"]),
  respondToResignation,
);

/* ============================================================
   ADMIN  (static paths BEFORE /admin/:id)
   ============================================================ */
router.get("/admin/counts", ...adminGuard, getAdminStatusRequestCounts);
router.get("/admin/list", ...adminGuard, getAdminStatusRequests);
router.get(
  "/admin/search-candidates",
  ...adminGuard,
  searchCandidatesForStatus,
);
router.get(
  "/admin/candidate/:candidateId",
  ...adminGuard,
  getAdminCandidateStatusPanel,
);
router.post("/admin/manual-update", ...adminGuard, manualStatusUpdate);
router.get("/admin/:id", ...adminGuard, getAdminStatusRequestDetails);
router.post("/admin/:id/approve", ...adminGuard, approveStatusRequest);
router.post("/admin/:id/reject", ...adminGuard, rejectStatusRequest);

/* ============================================================
   CANDIDATE CANCEL (kept last: DELETE /:id)
   ============================================================ */
router.delete("/:id", auth, authRole(["candidat"]), cancelMyStatusRequest);

export default router;
