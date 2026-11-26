import { getIO } from "../config/socket.js";

const safeGetIO = () => {
  try {
    return getIO();
  } catch {
    return null;
  }
};

/* ─────────── Générique ─────────── */

export const emitToUser = (userId, event, payload = {}) => {
  const io = safeGetIO();
  if (!io || !userId) return;
  io.to(`user:${userId.toString()}`).emit(event, payload);
};

/* ─────────── Notifications ─────────── */

export const emitNotification = (userId, notification) => {
  const io = safeGetIO();
  if (!io) return;
  io.to(`user:${userId}`).emit("notification:new", {
    _id: notification._id,
    message: notification.message,
    type: notification.type,
    date: notification.date || new Date(),
    lu: false,
  });
};

export const emitNotificationCount = async (userId) => {
  const io = safeGetIO();
  if (!io) return;
  const Notification = (await import("../models/Notification.js")).default;
  const count = await Notification.countDocuments({ userId, lu: false });
  io.to(`user:${userId}`).emit("notification:count", { count });
};

/* ─────────── Messagerie ─────────── */

export const emitNewMessage = (conversationId, message, meta = {}) => {
  const io = safeGetIO();
  if (!io) return;
  io.to(`conversation:${conversationId}`).emit("message:new", {
    conversationId,
    message,
    ...meta,
  });
};

export const emitConversationUpdate = (userId, conversationSummary) => {
  const io = safeGetIO();
  if (!io) return;
  io.to(`user:${userId}`).emit("conversation:updated", conversationSummary);
};

export const emitUnreadCount = (userId, counts) => {
  const io = safeGetIO();
  if (!io) return;
  io.to(`user:${userId}`).emit("unread:updated", counts);
};

export const emitConversationClosed = (conversationId, data) => {
  const io = safeGetIO();
  if (!io) return;
  io.to(`conversation:${conversationId}`).emit("conversation:closed", {
    conversationId,
    ...data,
  });
};

export const emitConversationReopened = (conversationId, data = {}) => {
  const io = safeGetIO();
  if (!io) return;
  io.to(`conversation:${conversationId}`).emit("conversation:reopened", {
    conversationId,
    ...data,
  });
};

/**
 * Les deux fonctions ci-dessous existent parce qu'un utilisateur n'est dans la
 * room `conversation:<id>` que s'il a le chat ouvert. Pour qu'il voie une
 * fermeture/réouverture depuis la liste, il faut aussi viser sa room perso.
 */
export const emitConversationClosedToUser = (userId, data = {}) => {
  emitToUser(userId, "conversation:closed", data);
};

export const emitConversationReopenedToUser = (userId, data = {}) => {
  emitToUser(userId, "conversation:reopened", data);
};

/* ─────────── Entretiens ─────────── */

export const emitInterviewUpdate = (userId, interview) => {
  const io = safeGetIO();
  if (!io) return;
  io.to(`user:${userId}`).emit("interview:updated", interview);
};

export const emitInterviewNew = (userId, interview) => {
  const io = safeGetIO();
  if (!io) return;
  io.to(`user:${userId}`).emit("interview:new", interview);
};

export const emitInterviewCardUpdate = (conversationId, interview) => {
  const io = safeGetIO();
  if (!io) return;
  io.to(`conversation:${conversationId}`).emit("interview:card_update", {
    conversationId,
    interview,
  });
};

/* ─────────── Candidatures ─────────── */

export const emitApplicationUpdate = (userId, application) => {
  const io = safeGetIO();
  if (!io) return;
  io.to(`user:${userId}`).emit("application:updated", application);
};

export const emitApplicationNew = (recruiterId, application) => {
  const io = safeGetIO();
  if (!io) return;
  io.to(`user:${recruiterId}`).emit("application:new", application);
};

/* ─────────── Admin ─────────── */

export const emitAdminEvent = (eventName, data) => {
  const io = safeGetIO();
  if (!io) return;
  io.to("admins").emit(eventName, data);
};

export default {
  emitToUser,
  emitNotification,
  emitNotificationCount,
  emitNewMessage,
  emitConversationUpdate,
  emitUnreadCount,
  emitConversationClosed,
  emitConversationReopened,
  emitConversationClosedToUser,
  emitConversationReopenedToUser,
  emitInterviewUpdate,
  emitInterviewNew,
  emitInterviewCardUpdate,
  emitApplicationUpdate,
  emitApplicationNew,
  emitAdminEvent,
};
