// models/StatusRequest.js
import mongoose from "mongoose";

const statusRequestSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      enum: [
        "candidate_recherche_actif",
        "hire",
        "fire",
        "resignation",
        "anem_manual",
      ],
      required: true,
    },
    origin: {
      type: String,
      enum: ["candidate", "recruiter", "admin"],
      required: true,
    },

    candidateId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Candidate",
      required: true,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    recruiterId: { type: mongoose.Schema.Types.ObjectId, ref: "Recruiter" },
    companyId: { type: mongoose.Schema.Types.ObjectId, ref: "Company" },
    applicationId: { type: mongoose.Schema.Types.ObjectId, ref: "Application" },
    offerId: { type: mongoose.Schema.Types.ObjectId, ref: "Offer" },

    requestedChange: {
      rechercheActif: { type: Boolean },
      isWorking: { type: Boolean },
      companyId: { type: mongoose.Schema.Types.ObjectId, ref: "Company" },
      hiredByRecruiterId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Recruiter",
      },
    },

    reason: { type: String, maxLength: 1000 },
    attachments: [{ type: String }],

    status: {
      type: String,
      enum: [
        "pending",
        "awaiting_recruiter",
        "approved",
        "rejected",
        "cancelled",
      ],
      default: "pending",
    },

    adminId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    adminNote: { type: String, maxLength: 1000 },
    rejectionReason: { type: String, maxLength: 1000 },
    resolvedAt: { type: Date },

    auditLog: [
      {
        action: { type: String, required: true },
        performedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        performedAt: { type: Date, default: Date.now },
        details: { type: mongoose.Schema.Types.Mixed },
      },
    ],
  },
  { timestamps: true },
);

statusRequestSchema.index({ candidateId: 1, status: 1 });
statusRequestSchema.index({ status: 1, createdAt: -1 });
statusRequestSchema.index({ type: 1, status: 1, createdAt: -1 });
statusRequestSchema.index({ companyId: 1, status: 1 });
statusRequestSchema.index({ recruiterId: 1, status: 1 });
statusRequestSchema.index({ applicationId: 1 });
statusRequestSchema.index({ offerId: 1, type: 1, status: 1 });

// One non-terminal request per candidate (this is what makes the 11000
// catches in statusRequestController return a clean 409 instead of a race).
statusRequestSchema.index(
  { candidateId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      status: { $in: ["pending", "awaiting_recruiter"] },
    },
    name: "one_active_status_request_per_candidate",
  },
);

statusRequestSchema.methods.addAuditEntry = function (
  action,
  performedBy,
  details = {},
) {
  this.auditLog.push({
    action,
    performedBy: performedBy || null,
    performedAt: new Date(),
    details,
  });
};

const StatusRequest = mongoose.model("StatusRequest", statusRequestSchema);

// $in inside partialFilterExpression needs MongoDB >= 6. If your cluster is
// older the index build fails; don't let it crash the process.
StatusRequest.on("index", (err) => {
  if (err) {
    console.warn(
      "⚠️ StatusRequest index build failed (app-level guards still apply):",
      err.message,
    );
  }
});

export default StatusRequest;
