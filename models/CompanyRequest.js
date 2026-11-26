// models/CompanyRequest.js
import mongoose from "mongoose";

export const COMPANY_REQUEST_TYPES = ["join", "create", "declare_anem"];

export const COMPANY_REQUEST_STATUSES = [
  "pending", // en attente d'une action admin
  "info_requested", // l'admin a posé une question / demandé un document
  "approved",
  "rejected",
  "cancelled", // annulée par le recruteur
];

/** États dans lesquels une demande occupe le « slot » unique du recruteur. */
export const ACTIVE_REQUEST_STATUSES = ["pending", "info_requested"];

const threadEntrySchema = new mongoose.Schema(
  {
    from: { type: String, enum: ["admin", "recruiter"], required: true },
    authorId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    authorNameSnapshot: { type: String },
    content: { type: String, required: true, maxLength: 5000 },
    attachments: [{ type: String }],
    createdAt: { type: Date, default: Date.now },
  },
  { _id: true },
);

const companyRequestSchema = new mongoose.Schema(
  {
    type: { type: String, enum: COMPANY_REQUEST_TYPES, required: true },

    recruiterId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Recruiter",
      required: true,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    /**
     * join         -> entreprise cible (active + ANEM enregistré)
     * create       -> brouillon créé par le recruteur
     * declare_anem -> brouillon créé par le recruteur
     */
    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      required: true,
    },
    companyNameSnapshot: { type: String },

    /** Formulaire ANEM associé (type = create uniquement). */
    anemRegistrationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AnemRegistration",
    },

    /** Identifiant ANEM déclaré (type = declare_anem uniquement). */
    declaredAnemId: { type: String },

    /** Message facultatif du recruteur à la soumission. */
    message: { type: String, maxLength: 2000 },

    status: {
      type: String,
      enum: COMPANY_REQUEST_STATUSES,
      default: "pending",
    },

    /** Fil d'échange admin <-> recruteur, sans limite de tours. */
    thread: [threadEntrySchema],

    /** True dès que l'admin a demandé quelque chose au moins une fois. */
    hasPendingAdminRequest: { type: Boolean, default: false },
    lastAdminRequestAt: { type: Date },
    lastRecruiterReplyAt: { type: Date },

    /** Alertes de doublon calculées à la soumission. */
    duplicateFlags: [
      {
        field: { type: String }, // name | nif | numeroRc | anemId
        value: { type: String },
        companyId: { type: mongoose.Schema.Types.ObjectId, ref: "Company" },
        companyName: { type: String },
      },
    ],

    /* ---------- Décision ---------- */
    adminId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    decisionReason: { type: String, maxLength: 2000 },
    resolvedAt: { type: Date },

    auditLog: [
      {
        action: {
          type: String,
          enum: [
            "created",
            "info_requested",
            "recruiter_replied",
            "approved",
            "rejected",
            "cancelled",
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

/* ============================================================
   INDEXES
   ============================================================ */
companyRequestSchema.index({ status: 1, createdAt: -1 });
companyRequestSchema.index({ type: 1, status: 1, createdAt: -1 });
companyRequestSchema.index({ companyId: 1 });
companyRequestSchema.index({ userId: 1 });

/** Un recruteur ne peut avoir qu'une seule demande active à la fois. */
companyRequestSchema.index(
  { recruiterId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      status: { $in: ACTIVE_REQUEST_STATUSES },
    },
    name: "one_active_company_request_per_recruiter",
  },
);

/* ============================================================
   MÉTHODES
   ============================================================ */
companyRequestSchema.methods.isActive = function () {
  return ACTIVE_REQUEST_STATUSES.includes(this.status);
};

companyRequestSchema.methods.addAudit = function (
  action,
  performedBy,
  details = {},
  req = null,
) {
  this.auditLog.push({
    action,
    performedBy: performedBy || null,
    performedAt: new Date(),
    details,
    ip: req?.ip || req?.connection?.remoteAddress,
  });
};

/** L'admin demande une information ou un document. */
companyRequestSchema.methods.requestInfo = function ({
  content,
  attachments = [],
  adminUserId,
  adminName,
}) {
  this.thread.push({
    from: "admin",
    authorId: adminUserId,
    authorNameSnapshot: adminName,
    content,
    attachments,
  });
  this.status = "info_requested";
  this.hasPendingAdminRequest = true;
  this.lastAdminRequestAt = new Date();
};

/** Le recruteur répond : la demande retourne en file admin. */
companyRequestSchema.methods.addRecruiterReply = function ({
  content,
  attachments = [],
  userId,
  userName,
}) {
  this.thread.push({
    from: "recruiter",
    authorId: userId,
    authorNameSnapshot: userName,
    content,
    attachments,
  });
  this.status = "pending";
  this.hasPendingAdminRequest = false;
  this.lastRecruiterReplyAt = new Date();
};

/** Timeline simplifiée pour l'affichage recruteur. */
companyRequestSchema.methods.buildTimeline = function () {
  const steps = [
    { key: "submitted", label: "Demande soumise", date: this.createdAt },
  ];
  if (this.lastAdminRequestAt) {
    steps.push({
      key: "info_requested",
      label: "Informations demandées",
      date: this.lastAdminRequestAt,
    });
  }
  if (this.lastRecruiterReplyAt) {
    steps.push({
      key: "replied",
      label: "Votre réponse envoyée",
      date: this.lastRecruiterReplyAt,
    });
  }
  if (this.resolvedAt) {
    steps.push({
      key: this.status,
      label:
        this.status === "approved"
          ? "Demande approuvée"
          : this.status === "rejected"
            ? "Demande refusée"
            : "Demande annulée",
      date: this.resolvedAt,
    });
  } else {
    steps.push({ key: "in_review", label: "En cours d'examen", date: null });
  }
  return steps;
};

/* ============================================================
   STATICS
   ============================================================ */
companyRequestSchema.statics.findActiveForRecruiter = function (recruiterId) {
  return this.findOne({
    recruiterId,
    status: { $in: ACTIVE_REQUEST_STATUSES },
  });
};

const CompanyRequest = mongoose.model("CompanyRequest", companyRequestSchema);

CompanyRequest.on("index", (err) => {
  if (err) {
    console.warn(
      "⚠️ CompanyRequest index build failed (les gardes applicatives restent actives) :",
      err.message,
    );
  }
});

export default CompanyRequest;
