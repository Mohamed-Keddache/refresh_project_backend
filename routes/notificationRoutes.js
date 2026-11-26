import express from "express";
import auth from "../middleware/auth.js";
import {
  getMyNotifications,
  getUnreadCount,
  markAsRead,
  markAllAsRead,
  markCategoryAsRead,
  deleteNotification,
} from "../controllers/notificationController.js";

const router = express.Router();

router.use(auth);

router.get("/", getMyNotifications);
router.get("/unread-count", getUnreadCount);

router.put("/read-all", markAllAsRead);
router.put("/read-category", markCategoryAsRead);

router.put("/:id/read", markAsRead);

router.delete("/:id", deleteNotification);

export default router;
