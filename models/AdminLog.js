import mongoose from "mongoose";

const adminLogSchema = new mongoose.Schema(
  {
    adminId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    action: {
      type: String,
      enum: [
        "admin_created",
        "admin_deleted",
        "admin_suspended",
        "admin_reactivated",
        "admin_permissions_updated",
        "admin_label_changed",

        "company_suspended",

        "company_admin_assigned",
        "company_admin_removed",

        "offer_deleted",
        "offer_updated_by_admin",
        "offer_activated_admin",
        "offer_deactivated_admin",

        "user_banned",
        "user_unbanned",
        "user_message_sent",
        "candidate_proposed",

        "announcement_created",
        "announcement_updated",
        "announcement_deleted",

        "ticket_responded",
        "ticket_closed",
        "ticket_reassigned",

        "anem_demande_viewed",
        "anem_demande_assigned",
        "anem_demande_in_progress",
        "anem_pdf_downloaded",
        "anem_id_approved",
        "anem_id_rejected",
        "anem_registration_success",
        "anem_registration_failed",
        "anem_bulk_status_update",
        "anem_note_added",

        // Skills
        "skill_created",
        "skill_updated",
        "skill_deleted",
        "skill_cluster_promoted",
        "skill_cluster_dismissed",
        "skill_feedback_reviewed",
        "skill_settings_updated",

        // Candidate ANEM
        "candidate_anem_demande_viewed",
        "candidate_anem_demande_assigned",
        "candidate_anem_demande_in_progress",
        "candidate_anem_pdf_downloaded",
        "candidate_anem_id_approved",
        "candidate_anem_id_rejected",
        "candidate_anem_registration_success",
        "candidate_anem_registration_failed",
        "candidate_anem_note_added",

        // ── V2 ANEM Offer Actions ──
        "anem_offer_pdf_downloaded",
        "anem_offer_bulk_pdf_downloaded",
        "anem_offer_marked_depositing",
        "anem_offer_bulk_marked_depositing",
        "anem_offer_deposit_success",
        "anem_offer_deposit_failed",
        "anem_offer_auto_published",
        "anem_offer_hard_deleted",
        "anem_offer_bulk_hard_deleted",
        "anem_offer_note_added",
        "anem_offer_changes_requested",
        "anem_offer_content_approved",
        "anem_offer_content_rejected",
        "anem_offer_corrected_by_recruiter",

        "anem_offer_auto_cleanup",

        "status_request_approved",
        "status_request_rejected",
        "status_request_cancelled",

        "anem_manual_status_update",

        "senior_permission_granted",
        "senior_permission_rejected",
        "senior_permission_correction_requested",

        "candidate_anem_correction_requested",

        "offer_content_approved",
        "offer_content_rejected",
        "offer_marked_dead",

        "application_deleted_by_recruiter",

        "candidate_age_corrected",
        "candidate_underage_locked",

        "hire_request_approved",
        "hire_request_rejected",
        "fire_request_approved",
        "fire_request_rejected",
        "resignation_approved",
        "resignation_rejected",

        // --- Demandes entreprise ---
        "company_join_request_approved",
        "company_join_request_rejected",
        "company_join_request_info_requested",
        "company_create_request_approved",
        "company_create_request_rejected",
        "company_create_request_info_requested",
        "company_anem_declaration_approved",
        "company_anem_declaration_rejected",
        "company_anem_declaration_info_requested",

        // --- Cycle de vie entreprise ---
        "company_activated",
        "company_unsuspended",
        "company_deleted_by_admin",
        "company_recruiter_detached",

        // --- ANEM entreprise ---
        "company_anem_assigned",
        "company_anem_in_progress",
        "company_anem_pdf_downloaded",
        "company_anem_registered",
        "company_anem_failed",
        "company_anem_correction_requested",
        "company_anem_note_added",
      ],
      required: true,
      index: true,
    },
    targetType: {
      type: String,
      enum: [
        "user",
        "recruiter",
        "company",
        "offer",
        "application",
        "announcement",
        "ticket",
        "admin",
        "anem_registration",
        "candidate_anem_registration",
        "skill",
        "skill_cluster",
        "skill_feedback",
        "system_settings",
        "anem_offer",
        "status_request",
        "candidate",
        "company_request",
      ],
    },
    targetId: { type: mongoose.Schema.Types.ObjectId },
    details: { type: mongoose.Schema.Types.Mixed },
    ip: { type: String },
    userAgent: { type: String },
  },
  { timestamps: true },
);

adminLogSchema.index({ createdAt: -1 });
adminLogSchema.index({ action: 1, createdAt: -1 });
adminLogSchema.index({ targetType: 1, targetId: 1 });

const AdminLog = mongoose.model("AdminLog", adminLogSchema);

export const logAdminAction = async (
  adminId,
  action,
  target = {},
  details = {},
  req = null,
) => {
  try {
    await AdminLog.create({
      adminId,
      action,
      targetType: target.type,
      targetId: target.id,
      details,
      ip: req?.ip || req?.connection?.remoteAddress,
      userAgent: req?.get?.("User-Agent") || req?.headers?.["user-agent"],
    });
  } catch (err) {
    console.error("Erreur lors du logging admin:", err);
  }
};

export default AdminLog;
