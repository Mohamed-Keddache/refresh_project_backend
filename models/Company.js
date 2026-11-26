// models/Company.js
import mongoose from "mongoose";

export const COMPANY_ANEM_STATUSES = [
  "not_started",
  "draft",
  "pending",
  "pending_verification",
  "pending_correction",
  "in_progress",
  "registered",
  "failed",
  "rejected",
];

export const COMPANY_STATUSES = [
  "draft", // créée par un recruteur, privée, invisible partout
  "pending", // demande soumise à l'admin, toujours invisible
  "active", // validée + (si ANEM registered) publique et rejoignable
  "rejected", // refusée, reste privée au créateur
  "suspended", // décision admin : plus de nouvelles offres
];

const companySchema = new mongoose.Schema(
  {
    /* ---------- Identité ---------- */
    name: { type: String, required: true, trim: true },
    nameNormalized: { type: String, index: true },
    logo: { type: String },
    website: { type: String },
    description: { type: String },
    industry: { type: String },
    location: { type: String },
    wilaya: { type: String },
    size: { type: String },

    /* ---------- Cycle de vie ---------- */
    status: {
      type: String,
      enum: COMPANY_STATUSES,
      default: "draft",
      index: true,
    },

    createdByRecruiterId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Recruiter",
    },
    createdByUserId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },

    activatedAt: { type: Date },
    activatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    rejectionReason: { type: String },
    rejectedAt: { type: Date },

    suspension: {
      reason: { type: String },
      suspendedAt: { type: Date },
      suspendedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    },

    /* ---------- Conformité ANEM (portée par l'entreprise) ---------- */
    anem: {
      status: {
        type: String,
        enum: COMPANY_ANEM_STATUSES,
        default: "not_started",
      },
      // Méthode A : inscription via formulaire 4 étapes
      registrationId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "AnemRegistration",
      },
      // Méthode B : identifiant déclaré par le recruteur
      declaredAnemId: { type: String },
      declaredAt: { type: Date },
      // Identifiant final vérifié / validé
      anemId: { type: String },
      registeredAt: { type: Date },
      bulletinUrl: { type: String },
      failureReason: { type: String },
      lastStatusUpdate: { type: Date },
    },

    /* ---------- Données légales miroir (issues du formulaire ANEM) ---------- */
    legal: {
      raisonSociale: { type: String },
      denominationCommerciale: { type: String },
      nif: { type: String },
      numeroRc: { type: String },
      numeroCnas: { type: String },
      typeAffiliation: { type: String, enum: ["CNAS", "CASNOS"] },
      statutJuridique: { type: String },
      secteurActivite: { type: String },
    },

    /* ---------- Journal des modifications de profil ---------- */
    lastModifiedBy: {
      recruiterId: { type: mongoose.Schema.Types.ObjectId, ref: "Recruiter" },
      userId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
      nom: { type: String },
      at: { type: Date },
    },
    modificationHistory: [
      {
        recruiterId: { type: mongoose.Schema.Types.ObjectId, ref: "Recruiter" },
        userId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        nom: { type: String },
        fields: [{ type: String }],
        at: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true },
);

/* ============================================================
   INDEXES
   ============================================================ */
companySchema.index({ name: "text", industry: "text" });
companySchema.index({ status: 1, "anem.status": 1 });
companySchema.index({ createdByRecruiterId: 1 });

// Un identifiant ANEM ne peut appartenir qu'à une seule entreprise.
companySchema.index(
  { "anem.anemId": 1 },
  { unique: true, sparse: true, name: "unique_company_anem_id" },
);

// Deux entreprises publiques ne peuvent porter le même nom.
// Les brouillons et les refus échappent volontairement à cette contrainte.
companySchema.index(
  { nameNormalized: 1 },
  {
    unique: true,
    partialFilterExpression: { status: { $in: ["active", "suspended"] } },
    name: "unique_public_company_name",
  },
);

/* ============================================================
   HOOKS
   ============================================================ */
companySchema.pre("save", function (next) {
  if (this.isModified("name") && this.name) {
    this.nameNormalized = this.name.trim().toLowerCase().replace(/\s+/g, " ");
  }
  if (this.isModified("anem")) {
    this.anem.lastStatusUpdate = new Date();
  }
  next();
});

/* ============================================================
   MÉTHODES
   ============================================================ */
companySchema.methods.isAnemRegistered = function () {
  return this.anem?.status === "registered" && !!this.anem?.anemId;
};

/** Visible et rejoignable par les autres recruteurs. */
companySchema.methods.isJoinable = function () {
  return this.status === "active" && this.isAnemRegistered();
};

/** Autorise la création de nouvelles offres. */
companySchema.methods.canPostOffers = function () {
  return this.status === "active" && this.isAnemRegistered();
};

/** Le brouillon appartient-il à ce recruteur ? */
companySchema.methods.isDraftOwnedBy = function (recruiterId) {
  if (!recruiterId) return false;
  return (
    ["draft", "pending", "rejected"].includes(this.status) &&
    this.createdByRecruiterId?.toString() === recruiterId.toString()
  );
};

const MAX_HISTORY = 50;
companySchema.methods.recordModification = function ({
  recruiterId,
  userId,
  nom,
  fields,
}) {
  const entry = { recruiterId, userId, nom, fields, at: new Date() };
  this.lastModifiedBy = { recruiterId, userId, nom, at: entry.at };
  this.modificationHistory.push(entry);
  if (this.modificationHistory.length > MAX_HISTORY) {
    this.modificationHistory = this.modificationHistory.slice(-MAX_HISTORY);
  }
};

/** Recopie les données légales du formulaire ANEM sur la fiche entreprise. */
companySchema.methods.mirrorLegalFromRegistration = function (registration) {
  if (!registration) return;
  const s1 = registration.step1 || {};
  const s2 = registration.step2 || {};
  this.legal = {
    raisonSociale: s1.raisonSociale,
    denominationCommerciale: s1.denominationCommerciale,
    nif: s1.nif,
    numeroRc: s1.numeroRc,
    numeroCnas: s1.numeroCnas,
    typeAffiliation: s1.typeAffiliation,
    statutJuridique: s2.statutJuridique,
    secteurActivite: s2.secteurActivite,
  };
  if (s2.wilaya && !this.wilaya) this.wilaya = s2.wilaya;
};

/* ============================================================
   STATICS
   ============================================================ */
/** Requête de base pour la recherche « rejoindre une entreprise ». */
companySchema.statics.joinableFilter = function () {
  return { status: "active", "anem.status": "registered" };
};

/** Détection de doublons avant création / déclaration. */
companySchema.statics.findDuplicates = async function ({
  name,
  nif,
  numeroRc,
  anemId,
  excludeId,
}) {
  const or = [];
  if (name) {
    or.push({
      nameNormalized: name.trim().toLowerCase().replace(/\s+/g, " "),
    });
  }
  if (nif) or.push({ "legal.nif": nif });
  if (numeroRc) or.push({ "legal.numeroRc": numeroRc });
  if (anemId) or.push({ "anem.anemId": anemId.trim().toUpperCase() });
  if (or.length === 0) return [];

  const query = { $or: or, status: { $ne: "rejected" } };
  if (excludeId) query._id = { $ne: excludeId };

  return this.find(query).select("name status anem.status anem.anemId legal");
};

const Company = mongoose.model("Company", companySchema);

Company.on("index", (err) => {
  if (err) {
    console.warn(
      "⚠️ Company index build failed (les gardes applicatives restent actives) :",
      err.message,
    );
  }
});

export default Company;
