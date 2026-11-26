// services/anemSocketEvents.js
import { getIO } from "../config/socket.js";

const safeGetIO = () => {
  try {
    return getIO();
  } catch {
    return null;
  }
};

/* ---------- Offres ANEM (recruteur) ---------- */
export const emitAnemOfferUpdate = (recruiterUserId, payload) => {
  const io = safeGetIO();
  if (!io || !recruiterUserId) return;
  io.to(`user:${recruiterUserId}`).emit("anem_offer:updated", payload);
};

export const emitAnemOfferAdminUpdate = (payload) => {
  const io = safeGetIO();
  if (!io) return;
  io.to("admins").emit("anem_offer:admin_updated", payload);
};

/* ---------- Inscription ANEM (recruteur) ---------- */
export const emitAnemRegistrationUpdate = (userId, payload) => {
  const io = safeGetIO();
  if (!io || !userId) return;
  io.to(`user:${userId}`).emit("anem_registration:updated", payload);
};

/* ---------- Inscription ANEM (candidat) — NOUVEAU ---------- */
export const emitCandidateAnemUpdate = (userId, payload) => {
  const io = safeGetIO();
  if (!io || !userId) return;
  io.to(`user:${String(userId)}`).emit("candidate_anem:updated", payload || {});
};

export const emitCandidateAnemAdminUpdate = (payload) => {
  const io = safeGetIO();
  if (!io) return;
  io.to("admins").emit("candidate_anem:admin_updated", payload || {});
};

export default {
  emitAnemOfferUpdate,
  emitAnemOfferAdminUpdate,
  emitAnemRegistrationUpdate,
  emitCandidateAnemUpdate,
  emitCandidateAnemAdminUpdate,
};
