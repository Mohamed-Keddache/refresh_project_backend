import mongoose from "mongoose";

const offerSchema = new mongoose.Schema(
  {
    recruteurId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Recruiter",
      required: true,
    },
    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      required: true,
    },

    titre: { type: String, required: true },
    description: { type: String, required: true },
    requirements: { type: String, required: true },

    domaine: { type: String },
    type: {
      type: String,
      enum: [
        "full-time",
        "part-time",
        "remote",
        "internship",
        "freelance",
        "CDI",
        "CDD",
      ],
      default: "full-time",
    },
    salaryMin: { type: Number },
    salaryMax: { type: Number },
    experienceLevel: { type: String, enum: ["junior", "mid", "senior"] },
    skills: [{ type: String, index: true }],
    wilaya: { type: String },

    hiresNeeded: { type: Number },

    // Pipeline ANEM / validation
    validationStatus: {
      type: String,
      enum: ["pending_review", "approved", "rejected", "changes_requested"],
      default: "pending_review",
    },
    validationHistory: [
      {
        status: String,
        message: String,
        adminId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        date: { type: Date, default: Date.now },
      },
    ],
    rejectionReason: String,
    changesRequestedMessage: { type: String },

    isDead: { type: Boolean, default: false },
    deadReason: { type: String },

    visibility: {
      isPublic: { type: Boolean, default: true },
      acceptsDirectApplications: { type: Boolean, default: true },
    },

    candidateSearchMode: {
      type: String,
      enum: ["disabled", "manual", "automatic"],
      default: "disabled",
    },

    actif: { type: Boolean, default: false },
    datePublication: { type: Date },

    // Candidatures actuellement actives (recalculé)
    nombreCandidatures: { type: Number, default: 0 },
    // Cumul historique de candidatures reçues
    candidaturesRecues: { type: Number, default: 0 },

    // Supprimée volontairement par son recruteur
    isDeletedByRecruiter: { type: Boolean, default: false },
    deletedByRecruiterAt: { type: Date },

    // Orpheline : son recruteur a quitté l'entreprise / supprimé son compte
    isRecruiterDeleted: { type: Boolean, default: false },
    recruiterDeletedAt: { type: Date },
  },
  { timestamps: true },
);

offerSchema.methods.isVisible = function () {
  return (
    this.validationStatus === "approved" &&
    this.actif &&
    !this.isDeletedByRecruiter &&
    !this.isRecruiterDeleted
  );
};

// Source de vérité unique pour toutes les requêtes publiques
offerSchema.statics.publicFilter = function (extra = {}) {
  return {
    actif: true,
    validationStatus: "approved",
    isDeletedByRecruiter: { $ne: true },
    isRecruiterDeleted: { $ne: true },
    ...extra,
  };
};

offerSchema.index({ titre: "text", description: "text", skills: "text" });
offerSchema.index({ recruteurId: 1, actif: 1, validationStatus: 1 });
offerSchema.index({ companyId: 1 });
offerSchema.index({ validationStatus: 1, datePublication: -1 });
offerSchema.index({ candidateSearchMode: 1, actif: 1, validationStatus: 1 });
offerSchema.index({ isDeletedByRecruiter: 1 });
offerSchema.index({ isRecruiterDeleted: 1 });
offerSchema.index({ isDead: 1 });

export default mongoose.model("Offer", offerSchema);
