// models/Recruiter.js
import mongoose from "mongoose";

const recruiterSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      unique: true,
    },

    /* ---------- Profil professionnel (onboarding, étape unique) ---------- */
    position: { type: String },
    telephone: { type: String },
    wilaya: { type: String },
    profileCompletedAt: { type: Date },

    /* ---------- Rattachement entreprise ---------- */
    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      default: null,
    },
    joinedCompanyAt: { type: Date },
    /** Comment ce recruteur a rejoint l'entreprise courante. */
    joinedVia: {
      type: String,
      enum: ["created", "joined", "declared"],
    },

    /* ---------- Historique des rattachements ---------- */
    companyHistory: [
      {
        companyId: { type: mongoose.Schema.Types.ObjectId, ref: "Company" },
        companyNameSnapshot: { type: String },
        joinedAt: { type: Date },
        leftAt: { type: Date },
        reason: {
          type: String,
          enum: [
            "left_by_recruiter",
            "account_deleted",
            "company_deleted_by_admin",
            "removed_by_admin",
          ],
        },
      },
    ],

    favoriteCandidates: [
      {
        candidateId: { type: mongoose.Schema.Types.ObjectId, ref: "Candidate" },
        savedAt: { type: Date, default: Date.now },
        notes: String,
      },
    ],
  },
  { timestamps: true },
);

recruiterSchema.index({ companyId: 1 });
recruiterSchema.index({ userId: 1 });

/* ============================================================
   MÉTHODES
   ============================================================ */

/** Le profil professionnel est-il complet ? Revérifié à chaque demande. */
recruiterSchema.methods.hasCompleteProfile = function () {
  return !!(
    this.position?.trim() &&
    this.telephone?.trim() &&
    this.wilaya?.trim()
  );
};

/** Champs manquants, pour afficher le formulaire de complétion. */
recruiterSchema.methods.missingProfileFields = function () {
  const missing = [];
  if (!this.position?.trim()) missing.push("position");
  if (!this.telephone?.trim()) missing.push("telephone");
  if (!this.wilaya?.trim()) missing.push("wilaya");
  return missing;
};

/** Membre actif d'une entreprise. */
recruiterSchema.methods.isMember = function () {
  return !!this.companyId;
};

/** Clôture le rattachement courant et l'archive. */
recruiterSchema.methods.detachFromCompany = function (
  reason = "left_by_recruiter",
  companyNameSnapshot = undefined,
) {
  if (this.companyId) {
    this.companyHistory.push({
      companyId: this.companyId,
      companyNameSnapshot,
      joinedAt: this.joinedCompanyAt,
      leftAt: new Date(),
      reason,
    });
  }
  this.companyId = null;
  this.joinedCompanyAt = undefined;
  this.joinedVia = undefined;
};

/** Rattache le recruteur à une entreprise. */
recruiterSchema.methods.attachToCompany = function (companyId, via = "joined") {
  this.companyId = companyId;
  this.joinedCompanyAt = new Date();
  this.joinedVia = via;
};

export default mongoose.model("Recruiter", recruiterSchema);
