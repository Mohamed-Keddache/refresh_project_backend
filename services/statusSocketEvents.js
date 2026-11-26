import { getIO } from "../config/socket.js";

const safeGetIO = () => {
  try {
    return getIO();
  } catch {
    return null;
  }
};

/** New status request created → notify all admins. */
export const emitStatusRequestNew = (payload) => {
  const io = safeGetIO();
  if (!io) return;
  io.to("admins").emit("status_request:new", payload);
};

/** Any change on a status request → notify admins (list refresh). */
export const emitStatusRequestAdminUpdate = (payload) => {
  const io = safeGetIO();
  if (!io) return;
  io.to("admins").emit("status_request:updated", payload);
};

/** Notify a specific user (candidate or recruiter). */
export const emitStatusRequestUpdate = (userId, payload) => {
  const io = safeGetIO();
  if (!io || !userId) return;
  io.to(`user:${userId}`).emit("status_request:updated", payload);
};

/** Employment / rechercheActif changed for a candidate. */
export const emitEmploymentUpdate = (userId, payload) => {
  const io = safeGetIO();
  if (!io || !userId) return;
  io.to(`user:${userId}`).emit("employment:updated", payload);
};

/** Broadcast a resignation awaiting response to a list of recruiter user ids. */
export const emitStatusRequestToUsers = (userIds = [], payload) => {
  const io = safeGetIO();
  if (!io) return;
  userIds.filter(Boolean).forEach((id) => {
    io.to(`user:${id.toString()}`).emit("status_request:new", payload);
  });
};

export default {
  emitStatusRequestNew,
  emitStatusRequestAdminUpdate,
  emitStatusRequestUpdate,
  emitEmploymentUpdate,
  emitStatusRequestToUsers,
};
