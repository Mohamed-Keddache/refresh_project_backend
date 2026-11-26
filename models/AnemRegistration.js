// models/AnemRegistration.js
import mongoose from "mongoose";

const anemRegistrationSchema = new mongoose.Schema(
  {
    /** L'entreprise est désormais le porteur de l'inscription. */
    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      required: true,
    },
    /** Recruteur qui a rempli et soumis le dossier. */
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
    /** Demande de création rattachée (validation de légitimité). */
    companyRequestId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CompanyRequest",
    },

    registrationType: {
      type: String,
      enum: ["self_declared", "site_registration"],
      required: true,
    },

    /* ---------- Méthode B : identifiant déclaré ---------- */
    declaredAnemId: { type: String },
    declaredAt: { type: Date },

    /* ---------- Étape 1 : informations générales ---------- */
    step1: {
      typeAffiliation: { type: String, enum: ["CNAS", "CASNOS"] },
      numeroCnas: { type: String },
      rib: { type: String },
      raisonSociale: { type: String },
      denominationCommerciale: { type: String },
      numeroRc: { type: String },
      entrepriseEtrangere: { type: Boolean, default: false },
      responsable: { type: String },
      fonction: { type: String },
      nif: { type: String },
    },

    /* ---------- Étape 2 : informations employeur ---------- */
    step2: {
      secteurActivite: { type: String },
      brancheActivite: { type: String },
      secteurJuridique: { type: String },
      statutJuridique: { type: String },
      adresse: { type: String },
      telephone: { type: String },
      fax: { type: String },
      mobile: { type: String },
      paysOrigine: { type: String, default: "Algérie" },
      wilaya: { type: String },
      commune: { type: String },
      codePostal: { type: String },
    },

    /* ---------- Étape 3 : statistiques emploi ---------- */
    step3: {
      effectifDeclare: { type: Number },
      dontInseresCta: { type: Number },
      nombreInseresDaip: { type: Number },
      autresIndications: { type: String },
    },

    /* ---------- Étape 4 : compte en ligne ---------- */
    step4: {
      email: { type: String },
      consentementRgpd: { type: Boolean, default: false },
      consentementAt: { type: Date },
    },

    currentStep: { type: Number, default: 1, min: 1, max: 4 },

    formCompleted: { type: Boolean, default: false },
    formCompletedAt: { type: Date },
    formSubmittedAt: { type: Date },

    status: {
      type: String,
      enum: [
        "draft",
        "pending",
        "pending_verification",
        "pending_correction",
        "in_progress",
        "registered",
        "failed",
        "rejected",
      ],
      default: "draft",
    },

    verifiedAnemId: { type: String },
    verifiedAt: { type: Date },
    verifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    bulletinUrl: { type: String },

    failureReason: { type: String },
    rejectionReason: { type: String },

    correctionRequest: {
      fields: [{ type: String }],
      message: { type: String },
      requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
      requestedAt: { type: Date },
      resolvedAt: { type: Date },
    },

    assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: "Admin" },
    assignedAt: { type: Date },
    assignedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },

    pdfDownloads: [
      {
        downloadedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        downloadedAt: { type: Date, default: Date.now },
        ip: { type: String },
      },
    ],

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
            "step_saved",
            "form_submitted",
            "pdf_downloaded",
            "assigned",
            "status_changed",
            "note_added",
            "anem_id_submitted",
            "anem_id_updated",
            "correction_requested",
            "correction_resolved",
          ],
          required: true,
        },
        previousValue: { type: mongoose.Schema.Types.Mixed },
        newValue: { type: mongoose.Schema.Types.Mixed },
        performedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        performedAt: { type: Date, default: Date.now },
        ip: { type: String },
        userAgent: { type: String },
      },
    ],

    anemIdHistory: [
      {
        anemId: { type: String, required: true },
        submittedAt: { type: Date, default: Date.now },
        status: {
          type: String,
          enum: ["pending", "approved", "rejected"],
          default: "pending",
        },
        reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        reviewedAt: { type: Date },
        rejectionReason: { type: String },
        adminComment: { type: String },
      },
    ],
  },
  { timestamps: true },
);

/* ============================================================
   INDEXES  — l'unicité porte sur l'entreprise, plus le recruteur
   ============================================================ */
anemRegistrationSchema.index({ companyId: 1 }, { unique: true });
anemRegistrationSchema.index({ recruiterId: 1 });
anemRegistrationSchema.index({ userId: 1 });
anemRegistrationSchema.index({ status: 1, createdAt: -1 });
anemRegistrationSchema.index({ assignedTo: 1, status: 1 });
anemRegistrationSchema.index({ "step2.wilaya": 1 });
anemRegistrationSchema.index({ registrationType: 1, status: 1 });
anemRegistrationSchema.index({ companyRequestId: 1 });

/* ============================================================
   MÉTHODES
   ============================================================ */
anemRegistrationSchema.methods.isRegistered = function () {
  return this.status === "registered" && !!this.verifiedAnemId;
};

anemRegistrationSchema.methods.addAuditEntry = function (
  action,
  performedBy,
  details = {},
  req = null,
) {
  this.auditLog.push({
    action,
    previousValue: details.previousValue,
    newValue: details.newValue,
    performedBy,
    performedAt: new Date(),
    ip: req?.ip || req?.connection?.remoteAddress,
    userAgent: req?.get?.("User-Agent") || req?.headers?.["user-agent"],
  });
};

anemRegistrationSchema.methods.getPublicNotes = function () {
  return this.adminNotes
    .filter((n) => n.isPublic)
    .sort((a, b) => b.createdAt - a.createdAt);
};

anemRegistrationSchema.methods.getLatestPublicNote = function () {
  const notes = this.getPublicNotes();
  return notes.length > 0 ? notes[0] : null;
};

/** Validation du formulaire complet (retourne la liste des champs manquants). */
anemRegistrationSchema.methods.validateForm = function () {
  const missing = [];

  const req1 = [
    "numeroCnas",
    "raisonSociale",
    "denominationCommerciale",
    "nif",
  ];
  req1.forEach((f) => {
    const v = this.step1?.[f];
    if (v === undefined || v === null || v.toString().trim() === "")
      missing.push(`step1.${f}`);
  });

  const req2 = [
    "secteurActivite",
    "brancheActivite",
    "secteurJuridique",
    "statutJuridique",
    "adresse",
    "wilaya",
    "commune",
  ];
  req2.forEach((f) => {
    const v = this.step2?.[f];
    if (v === undefined || v === null || v.toString().trim() === "")
      missing.push(`step2.${f}`);
  });

  ["effectifDeclare", "dontInseresCta", "nombreInseresDaip"].forEach((f) => {
    const v = this.step3?.[f];
    if (v === undefined || v === null) missing.push(`step3.${f}`);
  });

  if (!this.step4?.email || this.step4.email.trim() === "")
    missing.push("step4.email");
  if (!this.step4?.consentementRgpd) missing.push("step4.consentementRgpd");

  return missing;
};

anemRegistrationSchema.virtual("effectiveAnemId").get(function () {
  return this.verifiedAnemId || null;
});

/** Données à imprimer / exporter pour le dépôt physique. */
anemRegistrationSchema.methods.generatePdfData = async function () {
  await this.populate([
    { path: "companyId", select: "name website location industry size" },
    { path: "recruiterId", select: "position telephone wilaya" },
    { path: "userId", select: "nom email" },
  ]);

  return {
    documentTitle: "Demande d'inscription ANEM — Entreprise",
    generatedAt: new Date().toISOString(),
    registrationId: this._id.toString(),
    submittedAt: this.formSubmittedAt || this.formCompletedAt,

    entreprise: {
      name: this.companyId?.name,
      website: this.companyId?.website,
      location: this.companyId?.location,
      industry: this.companyId?.industry,
      size: this.companyId?.size,
    },

    contactRecruteur: {
      nom: this.userId?.nom,
      email: this.userId?.email,
      telephone: this.recruiterId?.telephone,
      position: this.recruiterId?.position,
      wilaya: this.recruiterId?.wilaya,
    },

    informationsGenerales: {
      typeAffiliation: this.step1?.typeAffiliation,
      numeroCnas: this.step1?.numeroCnas,
      rib: this.step1?.rib,
      raisonSociale: this.step1?.raisonSociale,
      denominationCommerciale: this.step1?.denominationCommerciale,
      numeroRc: this.step1?.numeroRc,
      entrepriseEtrangere: this.step1?.entrepriseEtrangere ? "Oui" : "Non",
      responsable: this.step1?.responsable,
      fonction: this.step1?.fonction,
      nif: this.step1?.nif,
    },

    informationsEmployeur: {
      secteurActivite: this.step2?.secteurActivite,
      brancheActivite: this.step2?.brancheActivite,
      secteurJuridique: this.step2?.secteurJuridique,
      statutJuridique: this.step2?.statutJuridique,
      adresse: this.step2?.adresse,
      telephone: this.step2?.telephone,
      fax: this.step2?.fax,
      mobile: this.step2?.mobile,
      paysOrigine: this.step2?.paysOrigine,
      wilaya: this.step2?.wilaya,
      commune: this.step2?.commune,
      codePostal: this.step2?.codePostal,
    },

    informationsCnas: {
      effectifDeclare: this.step3?.effectifDeclare,
      dontInseresCta: this.step3?.dontInseresCta,
      nombreInseresDaip: this.step3?.nombreInseresDaip,
      autresIndications: this.step3?.autresIndications,
    },

    compteEnLigne: {
      email: this.step4?.email,
      consentementRgpd: this.step4?.consentementRgpd
        ? "Accepté"
        : "Non accepté",
      consentementAt: this.step4?.consentementAt,
    },

    legalReference:
      "Loi 18-07 relative à la protection des données personnelles",
  };
};

export default mongoose.model("AnemRegistration", anemRegistrationSchema);
