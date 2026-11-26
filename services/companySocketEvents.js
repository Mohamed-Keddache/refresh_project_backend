// services/companySocketEvents.js
import { getIO } from "../config/socket.js";
import Recruiter from "../models/Recruiter.js";

const safeGetIO = () => {
  try {
    return getIO();
  } catch {
    return null;
  }
};

/* ============================================================
   HELPERS
   ============================================================ */

/** Tous les userId des recruteurs actuellement rattachés à l'entreprise. */
export const getCompanyMemberUserIds = async (companyId) => {
  if (!companyId) return [];
  const members = await Recruiter.find({ companyId }).select("userId").lean();
  return members.map((m) => m.userId?.toString()).filter(Boolean);
};

export const emitToUser = (userId, event, payload = {}) => {
  const io = safeGetIO();
  if (!io || !userId) return;
  io.to(`user:${userId.toString()}`).emit(event, payload);
};

export const emitToUsers = (userIds = [], event, payload = {}) => {
  const io = safeGetIO();
  if (!io) return;
  userIds.filter(Boolean).forEach((id) => {
    io.to(`user:${id.toString()}`).emit(event, payload);
  });
};

export const emitToAdmins = (event, payload = {}) => {
  const io = safeGetIO();
  if (!io) return;
  io.to("admins").emit(event, payload);
};

/* ============================================================
   DEMANDES ENTREPRISE (join / create / declare_anem)
   ============================================================ */

/** Vers le recruteur demandeur. */
export const emitCompanyRequestUpdate = (userId, payload) =>
  emitToUser(userId, "company_request:updated", payload);

/** Nouvelle demande → file admin. */
export const emitCompanyRequestNew = (payload) => {
  emitToAdmins("company_request:new", payload);
  emitAdminBadgeRefresh();
};

/** Mise à jour côté admin (réponse recruteur, annulation, décision). */
export const emitCompanyRequestAdminUpdate = (payload) => {
  emitToAdmins("company_request:admin_updated", payload);
  emitAdminBadgeRefresh();
};

/** Nouveau message dans le fil (les deux côtés). */
export const emitCompanyRequestThread = (userId, payload) => {
  emitToUser(userId, "company_request:thread", payload);
  emitToAdmins("company_request:thread", payload);
};

/* ============================================================
   ENTREPRISE
   ============================================================ */

/** Profil modifié → tous les membres. */
export const emitCompanyUpdated = async (companyId, payload = {}) => {
  const ids = await getCompanyMemberUserIds(companyId);
  emitToUsers(ids, "company:updated", { companyId, ...payload });
};

/**
 * Entreprise activée (demande approuvée).
 * À ce moment précis, seul le créateur / demandeur est concerné.
 */
export const emitCompanyActivated = (userId, payload) =>
  emitToUser(userId, "company:activated", payload);

/**
 * Changement d'état ANEM de l'entreprise.
 * `extraUserIds` permet de cibler le créateur même s'il vient d'être rattaché.
 */
export const emitCompanyAnemUpdate = async (
  companyId,
  payload = {},
  extraUserIds = [],
) => {
  const ids = new Set([
    ...(await getCompanyMemberUserIds(companyId)),
    ...extraUserIds.filter(Boolean).map((i) => i.toString()),
  ]);
  emitToUsers([...ids], "company_anem:updated", { companyId, ...payload });
  emitToAdmins("company_anem:admin_updated", { companyId, ...payload });
};

/** Arrivée / départ d'un membre → tous les membres restants. */
export const emitCompanyMembershipChanged = async (
  companyId,
  payload = {},
  extraUserIds = [],
) => {
  const ids = new Set([
    ...(await getCompanyMemberUserIds(companyId)),
    ...extraUserIds.filter(Boolean).map((i) => i.toString()),
  ]);
  emitToUsers([...ids], "company:membership_changed", {
    companyId,
    ...payload,
  });
};

export const emitCompanySuspended = (userIds, payload) =>
  emitToUsers(userIds, "company:suspended", payload);

export const emitCompanyDeleted = (userIds, payload) =>
  emitToUsers(userIds, "company:deleted", payload);

/** Le recruteur a quitté / a été détaché : son UI doit repasser en "sans entreprise". */
export const emitRecruiterDetached = (userId, payload = {}) =>
  emitToUser(userId, "company:detached", payload);

/* ============================================================
   BADGES ADMIN
   ============================================================ */
export const emitAdminBadgeRefresh = () =>
  emitToAdmins("admin:badges_refresh", { at: Date.now() });

export default {
  getCompanyMemberUserIds,
  emitToUser,
  emitToUsers,
  emitToAdmins,
  emitCompanyRequestUpdate,
  emitCompanyRequestNew,
  emitCompanyRequestAdminUpdate,
  emitCompanyRequestThread,
  emitCompanyUpdated,
  emitCompanyActivated,
  emitCompanyAnemUpdate,
  emitCompanyMembershipChanged,
  emitCompanySuspended,
  emitCompanyDeleted,
  emitRecruiterDetached,
  emitAdminBadgeRefresh,
};
