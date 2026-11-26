import mongoose from "mongoose";

const anemOfferSchema = new mongoose.Schema(
  {
    offerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Offer",
      required: true,
      unique: true,
    },
    recruiterId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Recruiter",
      required: true,
    },
    anemRegistrationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AnemRegistration",
    },
    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
    },

    anemId: { type: String, required: true },

    status: {
      type: String,
      enum: [
        "pending_review", // awaiting admin content review
        "content_approved", // content validated, ready for PDF + physical deposit
        "changes_requested", // admin asked the recruiter to correct the offer
        "content_rejected", // admin refused the content -> dead
        "depositing", // admin is physically depositing at ANEM
        "in_cooldown", // ANEM accepted, legal delay running
        "published", // live
        "failed", // ANEM refused the deposit
        "deleted_by_recruiter",
      ],
      default: "pending_review",
    },

    // ---- Content review ----
    contentReviewedAt: { type: Date },
    contentReviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    contentRejectionReason: { type: String },

    changesRequestedMessage: { type: String },
    changesRequestedAt: { type: Date },
    changesRequestedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    correctionCount: { type: Number, default: 0 },

    // ---- PDF ----
    pdfDownloaded: { type: Boolean, default: false },
    pdfDownloads: [
      {
        downloadedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        downloadedAt: { type: Date, default: Date.now },
        ip: { type: String },
      },
    ],

    // ---- Deposit ----
    depositedAt: { type: Date },
    depositedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },

    // ---- Cooldown ----
    cooldownStartedAt: { type: Date },
    cooldownEndsAt: { type: Date },
    cooldownDays: { type: Number, default: 21 },
    cooldownMs: { type: Number },

    // ---- Failure ----
    failedAt: { type: Date },
    failedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    failureReason: { type: String },
    // When true the recruiter may correct + resubmit; otherwise the offer is dead.
    canCorrectAfterFailure: { type: Boolean, default: false },

    // ---- Recruiter action ----
    recruiterActionAt: { type: Date },
    recruiterAction: {
      type: String,
      enum: ["corrected_resubmitted", "deleted"],
    },

    deletedByRecruiterAt: { type: Date },
    publishedAt: { type: Date },

    adminNotes: [
      {
        content: { type: String, required: true },
        createdBy: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "User",
          required: true,
        },
        createdAt: { type: Date, default: Date.now },
        isPublic: { type: Boolean, default: false },
      },
    ],

    auditLog: [
      {
        action: {
          type: String,
          enum: [
            "created",
            "pdf_downloaded",
            "content_approved",
            "changes_requested",
            "content_rejected",
            "marked_depositing",
            "deposit_success",
            "deposit_failed",
            "recruiter_corrected",
            "recruiter_deleted",
            "auto_published",
            "admin_hard_deleted",
            "note_added",
          ],
          required: true,
        },
        performedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        performedAt: { type: Date, default: Date.now },
        details: { type: mongoose.Schema.Types.Mixed },
        ip: { type: String },
      },
    ],
  },
  { timestamps: true },
);

anemOfferSchema.index({ recruiterId: 1 });
anemOfferSchema.index({ status: 1 });
anemOfferSchema.index({ status: 1, createdAt: -1 });
anemOfferSchema.index({ status: 1, failedAt: 1 });
anemOfferSchema.index({ status: 1, cooldownEndsAt: 1 });
anemOfferSchema.index({ anemId: 1 });
anemOfferSchema.index({ pdfDownloaded: 1, status: 1 });
anemOfferSchema.index({ companyId: 1 });

anemOfferSchema.methods.addAuditEntry = function (
  action,
  performedBy,
  details = {},
  req = null,
) {
  this.auditLog.push({
    action,
    performedBy,
    performedAt: new Date(),
    details,
    ip: req?.ip || req?.connection?.remoteAddress,
  });
};

anemOfferSchema.methods.isCooldownExpired = function () {
  if (this.status !== "in_cooldown" || !this.cooldownEndsAt) return false;
  return new Date() >= this.cooldownEndsAt;
};

anemOfferSchema.methods.getCooldownRemaining = function () {
  if (this.status !== "in_cooldown" || !this.cooldownEndsAt) return null;
  const remaining = this.cooldownEndsAt.getTime() - Date.now();
  if (remaining <= 0) return 0;
  return Math.ceil(remaining / (1000 * 60 * 60 * 24));
};

anemOfferSchema.methods.getDaysSinceFailure = function () {
  if (this.status !== "failed" || !this.failedAt) return null;
  return Math.floor(
    (Date.now() - this.failedAt.getTime()) / (1000 * 60 * 60 * 24),
  );
};

// Recruiter may edit the offer content in these states only.
anemOfferSchema.methods.isRecruiterEditable = function () {
  if (this.status === "changes_requested") return true;
  if (this.status === "failed" && this.canCorrectAfterFailure) return true;
  return false;
};

anemOfferSchema.methods.isRecruiterDeletable = function () {
  return [
    "pending_review",
    "content_approved",
    "changes_requested",
    "content_rejected",
    "failed",
  ].includes(this.status);
};

anemOfferSchema.methods.generatePdfData = async function () {
  await this.populate([
    {
      path: "offerId",
      select:
        "titre description requirements domaine type salaryMin salaryMax experienceLevel skills wilaya hiresNeeded",
    },
    { path: "recruiterId", select: "position telephone userId anem" },
    { path: "companyId", select: "name website location industry size" },
  ]);

  let user = null;
  if (this.recruiterId?.userId) {
    const User = mongoose.model("User");
    user = await User.findById(this.recruiterId.userId).select("nom email");
  }

  return {
    documentTitle: "Offre d'emploi - Dépôt ANEM",
    generatedAt: new Date().toISOString(),
    anemOfferId: this._id.toString(),
    anemId: this.anemId,

    offre: {
      titre: this.offerId?.titre,
      description: this.offerId?.description,
      requirements: this.offerId?.requirements,
      domaine: this.offerId?.domaine,
      type: this.offerId?.type,
      salaryMin: this.offerId?.salaryMin,
      salaryMax: this.offerId?.salaryMax,
      experienceLevel: this.offerId?.experienceLevel,
      skills: this.offerId?.skills,
      wilaya: this.offerId?.wilaya,
      hiresNeeded: this.offerId?.hiresNeeded,
    },

    entreprise: {
      name: this.companyId?.name,
      website: this.companyId?.website,
      location: this.companyId?.location,
      industry: this.companyId?.industry,
      size: this.companyId?.size,
    },

    recruteur: {
      nom: user?.nom,
      email: user?.email,
      telephone: this.recruiterId?.telephone,
      position: this.recruiterId?.position,
      anemId: this.anemId,
    },

    metadata: { createdAt: this.createdAt, status: this.status },
  };
};

anemOfferSchema.statics.getExpiredCooldowns = async function () {
  return this.find({
    status: "in_cooldown",
    cooldownEndsAt: { $lte: new Date() },
  });
};

anemOfferSchema.statics.getStaleFailures = async function (daysThreshold = 90) {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - daysThreshold);
  return this.find({
    status: { $in: ["failed", "content_rejected"] },
    $or: [
      { failedAt: { $lte: cutoff } },
      { contentReviewedAt: { $lte: cutoff } },
    ],
  });
};

export default mongoose.model("AnemOffer", anemOfferSchema);
