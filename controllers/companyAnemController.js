// controllers/companyAnemController.js
import AnemRegistration from "../models/AnemRegistration.js";
import Company from "../models/Company.js";
import CompanyRequest from "../models/CompanyRequest.js";
import Recruiter from "../models/Recruiter.js";
import User from "../models/User.js";
import Admin from "../models/Admin.js";
import Notification from "../models/Notification.js";
import { logAdminAction } from "../models/AdminLog.js";
import { saveFiles } from "../services/fileService.js";
import { markCompanyAnemRegistered } from "../services/companyLifecycle.js";
import {
  emitCompanyAnemUpdate,
  emitCompanyRequestNew,
  emitCompanyRequestUpdate,
  emitAdminBadgeRefresh,
  getCompanyMemberUserIds,
} from "../services/companySocketEvents.js";

/* ============================================================
   LIBELLÉS
   ============================================================ */
export const ANEM_FIELD_LABELS = {
  "step1.typeAffiliation": "Type d'affiliation",
  "step1.numeroCnas": "Numéro CNAS / CASNOS",
  "step1.rib": "RIB",
  "step1.raisonSociale": "Raison sociale",
  "step1.denominationCommerciale": "Dénomination commerciale",
  "step1.numeroRc": "Numéro du registre de commerce",
  "step1.nif": "NIF",
  "step1.responsable": "Nom du responsable",
  "step1.fonction": "Fonction",
  "step1.entrepriseEtrangere": "Entreprise étrangère",
  "step2.secteurActivite": "Secteur d'activité",
  "step2.brancheActivite": "Branche d'activité",
  "step2.secteurJuridique": "Secteur juridique",
  "step2.statutJuridique": "Statut juridique",
  "step2.adresse": "Adresse",
  "step2.wilaya": "Wilaya",
  "step2.commune": "Commune",
  "step2.codePostal": "Code postal",
  "step2.telephone": "Téléphone",
  "step2.mobile": "Mobile",
  "step2.fax": "Fax",
  "step2.paysOrigine": "Pays d'origine",
  "step3.effectifDeclare": "Effectif déclaré",
  "step3.dontInseresCta": "Dont insérés CTA",
  "step3.nombreInseresDaip": "Nombre d'insérés DAIP",
  "step3.autresIndications": "Autres indications",
  "step4.email": "Email de contact",
  "step4.consentementRgpd": "Consentement",
};
const labelOf = (f) => ANEM_FIELD_LABELS[f] || f;

const STATUS_MESSAGES = {
  not_started: "Votre entreprise n'est pas encore inscrite à l'ANEM.",
  draft: "Inscription en cours — continuez le formulaire.",
  pending: "Votre demande est en attente de traitement.",
  pending_verification:
    "L'identifiant ANEM déclaré est en cours de vérification.",
  pending_correction: "Des corrections sont demandées sur votre dossier.",
  in_progress: "Votre inscription est en cours de traitement par notre équipe.",
  registered: "Votre entreprise est enregistrée auprès de l'ANEM.",
  failed: "L'inscription a échoué — vous pouvez réessayer.",
  rejected: "Votre dossier a été rejeté.",
};

const mergeStep = (current, incoming) => {
  const base =
    current && typeof current.toObject === "function"
      ? current.toObject()
      : { ...(current || {}) };
  for (const [k, v] of Object.entries(incoming || {})) {
    if (v === "" || v === null || v === undefined) delete base[k];
    else base[k] = v;
  }
  delete base._id;
  return base;
};

const formatValidationError = (err, stepKey = null) => {
  if (err?.name !== "ValidationError") return null;
  const fields = [];
  for (const [path] of Object.entries(err.errors || {})) {
    const full = stepKey && !path.includes(".") ? `${stepKey}.${path}` : path;
    fields.push({ field: full, label: labelOf(full) });
  }
  return {
    msg: `Champs invalides ou incomplets : ${fields.map((f) => f.label).join(", ")}.`,
    fields,
    code: "VALIDATION_ERROR",
  };
};

const syncCompanyAnemStatus = async (company, registration) => {
  company.anem.status = registration.status;
  company.anem.registrationId = registration._id;
  company.anem.lastStatusUpdate = new Date();
  if (registration.status === "registered" && registration.verifiedAnemId) {
    company.anem.anemId = registration.verifiedAnemId;
    company.anem.registeredAt = registration.verifiedAt || new Date();
    if (registration.bulletinUrl)
      company.anem.bulletinUrl = registration.bulletinUrl;
  }
  await company.save();
};

const notifyAdminsAnem = async (message, companyId) => {
  const admins = await Admin.find({
    status: "active",
    $or: [{ label: "super_admin" }, { "permissions.validateCompanies": true }],
  }).populate("userId", "_id");
  await Promise.all(
    admins.map((a) =>
      Notification.create({
        userId: a.userId._id,
        message,
        type: "info",
        meta: { category: "anem", companyId },
      }),
    ),
  );
  emitAdminBadgeRefresh();
};

/* ============================================================
   ================  RECRUTEUR  ===============================
   ============================================================ */

/**
 * GET /api/anem/company/status
 * État ANEM de l'entreprise du recruteur (ou de son brouillon).
 */
export const getCompanyAnemStatus = async (req, res) => {
  try {
    const recruiter = req.recruiter;

    let company = null;
    if (recruiter.companyId) {
      company = await Company.findById(recruiter.companyId);
    } else {
      company = await Company.findOne({
        createdByRecruiterId: recruiter._id,
        status: { $in: ["draft", "pending", "rejected"] },
      });
    }

    if (!company) {
      return res.json({
        hasCompany: false,
        anemStatus: "not_started",
        statusMessage: STATUS_MESSAGES.not_started,
        registration: null,
      });
    }

    let registration = null;
    let publicNotes = [];
    if (company.anem?.registrationId) {
      registration = await AnemRegistration.findById(
        company.anem.registrationId,
      )
        .select("-auditLog")
        .populate("adminNotes.createdBy", "nom")
        .lean();
      if (registration) {
        publicNotes = (registration.adminNotes || [])
          .filter((n) => n.isPublic)
          .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
          .map((n) => ({
            content: n.content,
            createdAt: n.createdAt,
            adminName: n.createdBy?.nom,
          }));
      }
    }

    const st = company.anem?.status || "not_started";

    res.json({
      hasCompany: true,
      company: {
        _id: company._id,
        name: company.name,
        status: company.status,
        isDraft: ["draft", "rejected"].includes(company.status),
      },
      anemStatus: st,
      anemId: company.anem?.anemId || null,
      declaredAnemId: company.anem?.declaredAnemId || null,
      bulletinUrl: company.anem?.bulletinUrl || null,
      registeredAt: company.anem?.registeredAt || null,
      failureReason: company.anem?.failureReason || null,
      statusMessage: STATUS_MESSAGES[st] || "",
      actionRequired: [
        "draft",
        "failed",
        "rejected",
        "pending_correction",
      ].includes(st),
      canPostOffers: company.canPostOffers(),
      isJoinable: company.isJoinable(),
      latestPublicNote: publicNotes[0] || null,
      publicNotes,
      registration: registration
        ? {
            _id: registration._id,
            registrationType: registration.registrationType,
            status: registration.status,
            currentStep: registration.currentStep,
            formCompleted: registration.formCompleted,
            formSubmittedAt: registration.formSubmittedAt,
            failureReason: registration.failureReason,
            rejectionReason: registration.rejectionReason,
            verifiedAnemId: registration.verifiedAnemId,
            bulletinUrl: registration.bulletinUrl,
            correctionRequest: registration.correctionRequest?.requestedAt
              ? {
                  fields: registration.correctionRequest.fields || [],
                  fieldLabels: (
                    registration.correctionRequest.fields || []
                  ).map(labelOf),
                  message: registration.correctionRequest.message,
                  requestedAt: registration.correctionRequest.requestedAt,
                  resolvedAt: registration.correctionRequest.resolvedAt,
                }
              : null,
            createdAt: registration.createdAt,
            updatedAt: registration.updatedAt,
          }
        : null,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/** Le formulaire est-il éditable par le recruteur ? */
const isFormEditable = (company, registration) => {
  if (["draft", "rejected"].includes(company.status)) return true;
  if (registration?.status === "pending_correction") return true;
  return false;
};

/**
 * POST /api/anem/company/start-registration
 * Démarre (ou reprend) le formulaire ANEM pour le brouillon d'entreprise.
 */
export const startCompanyRegistration = async (req, res) => {
  try {
    const recruiter = req.recruiter;
    const user = await User.findById(req.user.id);

    if (recruiter.companyId) {
      const existing = await Company.findById(recruiter.companyId);
      if (existing?.isAnemRegistered()) {
        return res.status(400).json({
          msg: "Votre entreprise est déjà enregistrée à l'ANEM.",
          anemId: existing.anem.anemId,
        });
      }
    }

    const company = await Company.findOne({
      createdByRecruiterId: recruiter._id,
      status: { $in: ["draft", "rejected"] },
    });
    if (!company) {
      return res.status(400).json({
        msg: "Créez d'abord le profil de votre entreprise.",
        code: "NO_DRAFT_COMPANY",
      });
    }

    const active = await CompanyRequest.findActiveForRecruiter(recruiter._id);
    if (active) {
      return res.status(409).json({
        msg: "Une demande est déjà en cours d'examen.",
        code: "ACTIVE_REQUEST_EXISTS",
      });
    }

    let registration = await AnemRegistration.findOne({
      companyId: company._id,
    });

    if (!registration) {
      registration = new AnemRegistration({
        companyId: company._id,
        recruiterId: recruiter._id,
        userId: req.user.id,
        registrationType: "site_registration",
        status: "draft",
        currentStep: 1,
        step1: {
          raisonSociale: company.name,
          denominationCommerciale: company.name,
        },
        step2: {
          wilaya: company.wilaya || undefined,
          adresse: company.location || undefined,
          telephone: recruiter.telephone || undefined,
        },
        step4: { email: user.email },
      });
      registration.addAuditEntry("created", req.user.id, {}, req);
    } else {
      registration.status = "draft";
      registration.recruiterId = recruiter._id;
      registration.userId = req.user.id;
      registration.formCompleted = false;
      registration.failureReason = undefined;
      registration.rejectionReason = undefined;
      registration.addAuditEntry(
        "created",
        req.user.id,
        { action: "restart" },
        req,
      );
    }
    await registration.save();

    company.anem.status = "draft";
    company.anem.registrationId = registration._id;
    if (company.status === "rejected") {
      company.status = "draft";
      company.rejectionReason = undefined;
    }
    await company.save();

    res.json({
      msg: "Formulaire ANEM démarré.",
      registration: {
        _id: registration._id,
        currentStep: registration.currentStep,
        formCompleted: registration.formCompleted,
        step1: registration.step1 || {},
        step2: registration.step2 || {},
        step3: registration.step3 || {},
        step4: {
          email: registration.step4?.email || user.email,
          consentementRgpd: registration.step4?.consentementRgpd || false,
        },
      },
    });
  } catch (err) {
    const friendly = formatValidationError(err);
    if (friendly) return res.status(400).json(friendly);
    res.status(500).json({ msg: err.message });
  }
};

/** POST /api/anem/company/save-step  { step, data } */
export const saveCompanyRegistrationStep = async (req, res) => {
  try {
    const { step, data } = req.body;
    if (!step || step < 1 || step > 4) {
      return res.status(400).json({ msg: "Étape invalide (1-4)." });
    }

    const recruiter = req.recruiter;
    const companyId =
      recruiter.companyId ||
      (
        await Company.findOne({
          createdByRecruiterId: recruiter._id,
          status: { $in: ["draft", "rejected"] },
        }).select("_id")
      )?._id;

    if (!companyId)
      return res.status(404).json({ msg: "Entreprise introuvable." });

    const company = await Company.findById(companyId);
    const registration = await AnemRegistration.findOne({ companyId });
    if (!registration) {
      return res.status(404).json({
        msg: "Aucun formulaire en cours.",
        code: "NO_REGISTRATION",
      });
    }
    if (!isFormEditable(company, registration)) {
      return res.status(400).json({
        msg: "Le formulaire est verrouillé : une demande est en cours d'examen.",
        code: "FORM_LOCKED",
      });
    }

    const stepKey = `step${step}`;

    if (registration.status === "pending_correction") {
      const allowed = (registration.correctionRequest?.fields || []).filter(
        (f) => f.startsWith(`${stepKey}.`),
      );
      const allowedKeys = allowed.map((f) => f.split(".")[1]);
      const filtered = {};
      for (const [k, v] of Object.entries(data || {})) {
        if (allowedKeys.includes(k)) filtered[k] = v;
      }
      if (Object.keys(filtered).length === 0) {
        return res.status(400).json({
          msg: "Aucun champ modifiable pour cette étape.",
          allowedFields: allowed.map(labelOf),
        });
      }
      registration[stepKey] = mergeStep(registration[stepKey], filtered);
    } else {
      registration[stepKey] = mergeStep(registration[stepKey], data);
      if (step >= registration.currentStep) registration.currentStep = step;
    }

    if (
      step === 4 &&
      data?.consentementRgpd &&
      !registration.step4?.consentementAt
    ) {
      registration.step4.consentementAt = new Date();
    }

    registration.addAuditEntry(
      "step_saved",
      req.user.id,
      { newValue: { step } },
      req,
    );

    try {
      await registration.save();
    } catch (saveErr) {
      const friendly = formatValidationError(saveErr, stepKey);
      if (friendly) return res.status(400).json(friendly);
      throw saveErr;
    }

    res.json({
      msg: `Étape ${step} enregistrée.`,
      currentStep: registration.currentStep,
      savedData: registration[stepKey],
    });
  } catch (err) {
    const friendly = formatValidationError(err);
    if (friendly) return res.status(400).json(friendly);
    res.status(500).json({ msg: err.message });
  }
};

/**
 * POST /api/anem/company/submit-registration  { message? }
 * Verrouille le brouillon et crée la demande de création côté admin.
 */
export const submitCompanyRegistration = async (req, res) => {
  try {
    const recruiter = req.recruiter;
    const { message } = req.body;

    const company = await Company.findOne({
      createdByRecruiterId: recruiter._id,
      status: { $in: ["draft", "rejected"] },
    });
    if (!company) {
      return res.status(400).json({
        msg: "Aucun brouillon d'entreprise à soumettre.",
        code: "NO_DRAFT_COMPANY",
      });
    }

    const active = await CompanyRequest.findActiveForRecruiter(recruiter._id);
    if (active) {
      return res.status(409).json({
        msg: "Vous avez déjà une demande en cours.",
        code: "ACTIVE_REQUEST_EXISTS",
      });
    }

    const registration = await AnemRegistration.findOne({
      companyId: company._id,
    });
    if (!registration) {
      return res.status(400).json({
        msg: "Remplissez d'abord le formulaire ANEM.",
        code: "NO_REGISTRATION",
      });
    }

    const missing = registration.validateForm();
    if (missing.length > 0) {
      return res.status(400).json({
        msg: `Il manque ${missing.length} information(s) obligatoire(s) : ${missing.map(labelOf).join(", ")}.`,
        code: "MISSING_FIELDS",
        missing,
        missingLabels: missing.map(labelOf),
      });
    }

    /* Doublons bloquants légers : NIF / RC déjà utilisés par une entreprise publique */
    const duplicates = await Company.findDuplicates({
      name: company.name,
      nif: registration.step1?.nif,
      numeroRc: registration.step1?.numeroRc,
      excludeId: company._id,
    });

    registration.formCompleted = true;
    registration.formCompletedAt = new Date();
    registration.formSubmittedAt = new Date();
    registration.currentStep = 4;
    registration.status = "draft"; // entre dans la file ANEM à l'approbation admin
    registration.addAuditEntry("form_submitted", req.user.id, {}, req);
    await registration.save();

    company.mirrorLegalFromRegistration(registration);
    company.status = "pending";
    company.anem.status = "pending";
    company.anem.registrationId = registration._id;
    await company.save();

    const request = new CompanyRequest({
      type: "create",
      recruiterId: recruiter._id,
      userId: req.user.id,
      companyId: company._id,
      companyNameSnapshot: company.name,
      anemRegistrationId: registration._id,
      message: message?.trim() || undefined,
      status: "pending",
      duplicateFlags: duplicates.map((d) => ({
        field: "name",
        value: d.name,
        companyId: d._id,
        companyName: d.name,
      })),
    });
    request.addAudit("created", req.user.id, { type: "create" }, req);
    await request.save();

    registration.companyRequestId = request._id;
    await registration.save();

    const user = await User.findById(req.user.id).select("nom");
    await notifyAdminsAnem(
      `Nouvelle demande de création d'entreprise : ${company.name} — ${user?.nom}`,
      company._id,
    );
    emitCompanyRequestNew({
      _id: request._id,
      type: "create",
      companyName: company.name,
      recruiterName: user?.nom,
    });

    res.json({
      msg: "Votre demande a été soumise. L'administration va l'examiner.",
      requestId: request._id,
      companyStatus: company.status,
    });
  } catch (err) {
    const friendly = formatValidationError(err);
    if (friendly) return res.status(400).json(friendly);
    res.status(500).json({ msg: err.message });
  }
};

/** POST /api/anem/company/resubmit-correction */
export const resubmitCompanyCorrection = async (req, res) => {
  try {
    const recruiter = req.recruiter;
    const companyId = recruiter.companyId;
    if (!companyId)
      return res.status(404).json({ msg: "Entreprise introuvable." });

    const company = await Company.findById(companyId);
    const registration = await AnemRegistration.findOne({
      companyId,
      status: "pending_correction",
    });
    if (!registration) {
      return res.status(404).json({
        msg: "Aucune correction en attente.",
        code: "NO_CORRECTION_PENDING",
      });
    }

    const missing = [];
    for (const field of registration.correctionRequest?.fields || []) {
      const [stepKey, prop] = field.split(".");
      const val = registration[stepKey]?.[prop];
      if (val === undefined || val === null || val.toString().trim() === "") {
        missing.push(field);
      }
    }
    if (missing.length > 0) {
      return res.status(400).json({
        msg: `Champs encore incomplets : ${missing.map(labelOf).join(", ")}.`,
        missing,
        missingLabels: missing.map(labelOf),
      });
    }

    registration.status = "pending";
    registration.correctionRequest.resolvedAt = new Date();
    registration.formSubmittedAt = new Date();
    registration.addAuditEntry("correction_resolved", req.user.id, {}, req);
    await registration.save();

    await syncCompanyAnemStatus(company, registration);

    const user = await User.findById(req.user.id).select("nom");
    await notifyAdminsAnem(
      `Correction ANEM soumise par ${user?.nom} pour ${company.name}.`,
      company._id,
    );
    await emitCompanyAnemUpdate(company._id, { anemStatus: "pending" });

    res.json({ msg: "Correction soumise.", status: "pending" });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/** GET /api/anem/company/registration-form */
export const getCompanyRegistrationForm = async (req, res) => {
  try {
    const recruiter = req.recruiter;
    const companyId =
      recruiter.companyId ||
      (
        await Company.findOne({
          createdByRecruiterId: recruiter._id,
        }).select("_id")
      )?._id;

    if (!companyId)
      return res.status(404).json({ msg: "Entreprise introuvable." });

    const company =
      await Company.findById(companyId).select("name status anem");
    const registration = await AnemRegistration.findOne({ companyId })
      .select("-auditLog")
      .populate("adminNotes.createdBy", "nom");

    if (!registration) {
      return res
        .status(404)
        .json({ msg: "Aucun formulaire trouvé.", code: "NO_REGISTRATION" });
    }

    const user = await User.findById(req.user.id).select("email");

    res.json({
      editable: isFormEditable(company, registration),
      registration: {
        _id: registration._id,
        registrationType: registration.registrationType,
        status: registration.status,
        currentStep: registration.currentStep,
        formCompleted: registration.formCompleted,
        formSubmittedAt: registration.formSubmittedAt,
        step1: registration.step1 || {},
        step2: registration.step2 || {},
        step3: registration.step3 || {},
        step4: {
          email: registration.step4?.email || user.email,
          consentementRgpd: registration.step4?.consentementRgpd || false,
          consentementAt: registration.step4?.consentementAt,
        },
        verifiedAnemId: registration.verifiedAnemId,
        bulletinUrl: registration.bulletinUrl,
        failureReason: registration.failureReason,
        rejectionReason: registration.rejectionReason,
        correctionRequest: registration.correctionRequest?.requestedAt
          ? {
              fields: registration.correctionRequest.fields || [],
              fieldLabels: (registration.correctionRequest.fields || []).map(
                labelOf,
              ),
              message: registration.correctionRequest.message,
              requestedAt: registration.correctionRequest.requestedAt,
              resolvedAt: registration.correctionRequest.resolvedAt,
            }
          : null,
        publicNotes: (registration.adminNotes || [])
          .filter((n) => n.isPublic)
          .map((n) => ({
            content: n.content,
            createdAt: n.createdAt,
            adminName: n.createdBy?.nom,
          }))
          .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)),
      },
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* ============================================================
   ==================  ADMIN  =================================
   ============================================================ */

/** GET /api/anem/admin/company-registrations */
export const getCompanyAnemDemandes = async (req, res) => {
  try {
    const {
      status,
      wilaya,
      search,
      assignedTo,
      unassigned,
      sortBy = "createdAt",
      sortOrder = "desc",
      page = 1,
      limit = 20,
    } = req.query;

    /* Seuls les dossiers dont la demande de création a été approuvée
       (donc registration.status !== "draft") entrent dans la file. */
    let query = { status: { $ne: "draft" } };

    if (status) {
      if (status === "new") query.status = "pending";
      else if (status === "active")
        query.status = { $in: ["pending", "in_progress"] };
      else if (status === "closed")
        query.status = { $in: ["failed", "rejected"] };
      else query.status = status;
    }
    if (wilaya) query["step2.wilaya"] = { $regex: new RegExp(wilaya, "i") };
    if (assignedTo) query.assignedTo = assignedTo;
    if (unassigned === "true") query.assignedTo = { $exists: false };

    if (search) {
      const rx = { $regex: search.trim(), $options: "i" };
      const [users, companies] = await Promise.all([
        User.find({ $or: [{ nom: rx }, { email: rx }] }).select("_id"),
        Company.find({ name: rx }).select("_id"),
      ]);
      query.$or = [
        { userId: { $in: users.map((u) => u._id) } },
        { companyId: { $in: companies.map((c) => c._id) } },
        { "step1.raisonSociale": rx },
        { "step1.nif": rx },
        { "step1.numeroCnas": rx },
        { verifiedAnemId: rx },
      ];
    }

    const skip = (page - 1) * limit;
    const sort = { [sortBy]: sortOrder === "desc" ? -1 : 1 };

    const [items, total, counts] = await Promise.all([
      AnemRegistration.find(query)
        .sort(sort)
        .skip(skip)
        .limit(parseInt(limit))
        .populate("companyId", "name logo status anem")
        .populate("userId", "nom email")
        .populate("recruiterId", "position telephone")
        .populate({
          path: "assignedTo",
          select: "userId label",
          populate: { path: "userId", select: "nom" },
        })
        .lean(),
      AnemRegistration.countDocuments(query),
      AnemRegistration.aggregate([
        { $match: { status: { $ne: "draft" } } },
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ]),
    ]);

    const countsMap = {};
    counts.forEach((c) => (countsMap[c._id] = c.count));

    res.json({
      data: items.map((d) => ({
        _id: d._id,
        status: d.status,
        registrationType: d.registrationType,
        formSubmittedAt: d.formSubmittedAt,
        verifiedAnemId: d.verifiedAnemId,
        bulletinUrl: d.bulletinUrl,
        company: {
          _id: d.companyId?._id,
          name: d.companyId?.name,
          logo: d.companyId?.logo,
          status: d.companyId?.status,
          anemStatus: d.companyId?.anem?.status,
        },
        recruiter: {
          _id: d.recruiterId?._id,
          nom: d.userId?.nom,
          email: d.userId?.email,
          telephone: d.recruiterId?.telephone,
        },
        wilaya: d.step2?.wilaya,
        raisonSociale: d.step1?.raisonSociale,
        nif: d.step1?.nif,
        assignedTo: d.assignedTo
          ? { _id: d.assignedTo._id, name: d.assignedTo.userId?.nom }
          : null,
        correctionPending:
          !!d.correctionRequest?.requestedAt &&
          !d.correctionRequest?.resolvedAt,
        pdfDownloadCount: d.pdfDownloads?.length || 0,
        failureReason: d.failureReason,
        createdAt: d.createdAt,
        updatedAt: d.updatedAt,
      })),
      meta: {
        total,
        page: parseInt(page),
        limit: parseInt(limit),
        totalPages: Math.ceil(total / limit),
      },
      statusCounts: countsMap,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/** GET /api/anem/admin/company-registrations/count */
export const getCompanyAnemCount = async (req, res) => {
  try {
    const [pending, inProgress, unassigned, corrections] = await Promise.all([
      AnemRegistration.countDocuments({ status: "pending" }),
      AnemRegistration.countDocuments({ status: "in_progress" }),
      AnemRegistration.countDocuments({
        status: "pending",
        assignedTo: { $exists: false },
      }),
      AnemRegistration.countDocuments({ status: "pending_correction" }),
    ]);
    const actionable = pending + inProgress;
    res.json({
      actionable,
      total: actionable,
      pending,
      inProgress,
      unassigned,
      corrections,
      hasNew: actionable > 0,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/** GET /api/anem/admin/company-registrations/:id */
export const getCompanyAnemDetails = async (req, res) => {
  try {
    const demande = await AnemRegistration.findById(req.params.id)
      .populate("companyId")
      .populate("userId", "nom email createdAt")
      .populate("recruiterId", "position telephone wilaya")
      .populate("companyRequestId")
      .populate("assignedTo", "userId label")
      .populate("verifiedBy", "nom")
      .populate("adminNotes.createdBy", "nom")
      .populate("auditLog.performedBy", "nom")
      .populate("pdfDownloads.downloadedBy", "nom");

    if (!demande) return res.status(404).json({ msg: "Dossier introuvable." });

    await logAdminAction(
      req.user.id,
      "company_anem_note_added",
      { type: "anem_registration", id: demande._id },
      { action: "viewed" },
      req,
    );

    res.json({ ...demande.toObject(), fieldLabels: ANEM_FIELD_LABELS });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/** POST /api/anem/admin/company-registrations/:id/assign */
export const assignCompanyAnemDemande = async (req, res) => {
  try {
    const demande = await AnemRegistration.findById(req.params.id);
    if (!demande) return res.status(404).json({ msg: "Dossier introuvable." });

    let targetId = req.body.adminId;
    if (!targetId) {
      const self = await Admin.findOne({ userId: req.user.id });
      if (!self) return res.status(400).json({ msg: "Admin ID requis." });
      targetId = self._id;
    }
    const target = await Admin.findById(targetId).populate("userId", "nom");
    if (!target) return res.status(404).json({ msg: "Admin introuvable." });

    demande.assignedTo = targetId;
    demande.assignedAt = new Date();
    demande.assignedBy = req.user.id;
    demande.addAuditEntry("assigned", req.user.id, {}, req);
    await demande.save();

    await logAdminAction(
      req.user.id,
      "company_anem_assigned",
      { type: "anem_registration", id: demande._id },
      { assignedTo: targetId },
      req,
    );

    res.json({
      msg: `Dossier assigné à ${target.userId.nom}.`,
      assignedTo: { _id: target._id, name: target.userId.nom },
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/** POST /api/anem/admin/company-registrations/:id/in-progress */
export const markCompanyAnemInProgress = async (req, res) => {
  try {
    const demande = await AnemRegistration.findById(req.params.id);
    if (!demande) return res.status(404).json({ msg: "Dossier introuvable." });
    if (demande.status !== "pending") {
      return res.status(400).json({
        msg: "Seuls les dossiers en attente peuvent passer en traitement.",
        currentStatus: demande.status,
      });
    }

    demande.status = "in_progress";
    if (!demande.assignedTo) {
      const self = await Admin.findOne({ userId: req.user.id });
      if (self) {
        demande.assignedTo = self._id;
        demande.assignedAt = new Date();
        demande.assignedBy = req.user.id;
      }
    }
    demande.addAuditEntry(
      "status_changed",
      req.user.id,
      { previousValue: "pending", newValue: "in_progress" },
      req,
    );
    await demande.save();

    const company = await Company.findById(demande.companyId);
    if (company) await syncCompanyAnemStatus(company, demande);

    await Notification.create({
      userId: demande.userId,
      message:
        "L'inscription ANEM de votre entreprise est en cours de traitement par notre équipe.",
      type: "info",
      meta: { category: "anem", companyId: demande.companyId },
    });

    await emitCompanyAnemUpdate(demande.companyId, {
      anemStatus: "in_progress",
    });
    await logAdminAction(
      req.user.id,
      "company_anem_in_progress",
      { type: "anem_registration", id: demande._id },
      {},
      req,
    );

    res.json({ msg: "Dossier en cours de traitement.", status: "in_progress" });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/** GET /api/anem/admin/company-registrations/:id/pdf-data */
export const getCompanyAnemPdfData = async (req, res) => {
  try {
    const demande = await AnemRegistration.findById(req.params.id);
    if (!demande) return res.status(404).json({ msg: "Dossier introuvable." });

    demande.pdfDownloads.push({
      downloadedBy: req.user.id,
      downloadedAt: new Date(),
      ip: req.ip || req.connection?.remoteAddress,
    });
    demande.addAuditEntry("pdf_downloaded", req.user.id, {}, req);
    await demande.save();

    const pdfData = await demande.generatePdfData();

    await logAdminAction(
      req.user.id,
      "company_anem_pdf_downloaded",
      { type: "anem_registration", id: demande._id },
      {},
      req,
    );

    res.json(pdfData);
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/** POST /api/anem/admin/company-registrations/:id/register  (multipart: bulletin) */
export const markCompanyRegistered = async (req, res) => {
  try {
    const { anemId, message } = req.body;
    if (!anemId || anemId.trim().length < 3) {
      return res.status(400).json({ msg: "Identifiant ANEM valide requis." });
    }

    const demande = await AnemRegistration.findById(req.params.id);
    if (!demande) return res.status(404).json({ msg: "Dossier introuvable." });
    if (!["pending", "in_progress"].includes(demande.status)) {
      return res.status(400).json({
        msg: "Seuls les dossiers en attente ou en cours peuvent être validés.",
        currentStatus: demande.status,
      });
    }

    const clean = anemId.trim().toUpperCase();

    /* Unicité globale */
    const conflict = await Company.findOne({
      "anem.anemId": clean,
      _id: { $ne: demande.companyId },
    }).select("name");
    if (conflict) {
      return res.status(409).json({
        msg: `Cet identifiant ANEM est déjà attribué à « ${conflict.name} ».`,
        code: "ANEM_ID_ALREADY_USED",
      });
    }

    let bulletinUrl;
    if (req.file) {
      const saved = await saveFiles([req.file], "documents");
      bulletinUrl = saved[0];
    } else if (!demande.bulletinUrl) {
      return res.status(400).json({
        msg: "Le bulletin ANEM est obligatoire pour valider une inscription.",
        code: "BULLETIN_REQUIRED",
      });
    }

    demande.status = "registered";
    demande.verifiedAnemId = clean;
    demande.verifiedAt = new Date();
    demande.verifiedBy = req.user.id;
    if (bulletinUrl) demande.bulletinUrl = bulletinUrl;
    demande.adminNotes.push({
      content:
        message?.trim() || `Inscription ANEM validée. Identifiant : ${clean}`,
      createdBy: req.user.id,
      isPublic: true,
    });
    demande.addAuditEntry(
      "status_changed",
      req.user.id,
      { newValue: "registered", anemId: clean },
      req,
    );
    await demande.save();

    const company = await Company.findById(demande.companyId);
    if (company) {
      await markCompanyAnemRegistered(company, {
        anemId: clean,
        bulletinUrl: demande.bulletinUrl,
        registration: demande,
        adminUserId: req.user.id,
        message: message?.trim(),
      });
    }

    await logAdminAction(
      req.user.id,
      "company_anem_registered",
      { type: "anem_registration", id: demande._id },
      { anemId: clean, companyId: demande.companyId },
      req,
    );

    res.json({
      msg: "Entreprise enregistrée auprès de l'ANEM.",
      status: "registered",
      anemId: clean,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/** POST /api/anem/admin/company-registrations/:id/fail */
export const markCompanyAnemFailed = async (req, res) => {
  try {
    const { reason, publicMessage } = req.body;
    if (!reason || !reason.trim()) {
      return res.status(400).json({ msg: "Motif de l'échec requis." });
    }

    const demande = await AnemRegistration.findById(req.params.id);
    if (!demande) return res.status(404).json({ msg: "Dossier introuvable." });
    if (!["pending", "in_progress"].includes(demande.status)) {
      return res.status(400).json({
        msg: "Statut incompatible.",
        currentStatus: demande.status,
      });
    }

    demande.status = "failed";
    demande.failureReason = reason.trim();
    demande.adminNotes.push({
      content:
        publicMessage?.trim() || `Inscription échouée : ${reason.trim()}`,
      createdBy: req.user.id,
      isPublic: true,
    });
    demande.addAuditEntry(
      "status_changed",
      req.user.id,
      { newValue: "failed" },
      req,
    );
    await demande.save();

    const company = await Company.findById(demande.companyId);
    if (company) {
      company.anem.status = "failed";
      company.anem.failureReason = reason.trim();
      company.anem.lastStatusUpdate = new Date();
      await company.save();
    }

    const memberIds = await getCompanyMemberUserIds(demande.companyId);
    await Promise.all(
      [...new Set([...memberIds, demande.userId.toString()])].map((uid) =>
        Notification.create({
          userId: uid,
          message: `L'inscription ANEM de ${company?.name || "votre entreprise"} a échoué. Motif : ${reason.trim()}. Vous pouvez réessayer.`,
          type: "alerte",
          meta: { category: "anem", companyId: demande.companyId },
        }),
      ),
    );

    await emitCompanyAnemUpdate(
      demande.companyId,
      { anemStatus: "failed", failureReason: reason.trim() },
      [demande.userId],
    );
    await logAdminAction(
      req.user.id,
      "company_anem_failed",
      { type: "anem_registration", id: demande._id },
      { reason },
      req,
    );

    res.json({ msg: "Inscription marquée comme échouée.", status: "failed" });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/** POST /api/anem/admin/company-registrations/:id/request-correction */
export const requestCompanyAnemCorrection = async (req, res) => {
  try {
    const { fields, message } = req.body;
    if (!Array.isArray(fields) || fields.length === 0) {
      return res
        .status(400)
        .json({ msg: "Sélectionnez au moins un champ à corriger." });
    }
    const invalid = fields.filter((f) => !ANEM_FIELD_LABELS[f]);
    if (invalid.length > 0) {
      return res
        .status(400)
        .json({ msg: `Champ(s) inconnu(s) : ${invalid.join(", ")}` });
    }

    const demande = await AnemRegistration.findById(req.params.id);
    if (!demande) return res.status(404).json({ msg: "Dossier introuvable." });
    if (!["pending", "in_progress"].includes(demande.status)) {
      return res.status(400).json({
        msg: "Statut incompatible.",
        currentStatus: demande.status,
      });
    }

    demande.status = "pending_correction";
    demande.correctionRequest = {
      fields,
      message: message?.trim() || undefined,
      requestedBy: req.user.id,
      requestedAt: new Date(),
      resolvedAt: undefined,
    };
    demande.adminNotes.push({
      content: `Correction demandée (${fields.map(labelOf).join(", ")})${message ? ` : ${message.trim()}` : ""}`,
      createdBy: req.user.id,
      isPublic: true,
    });
    demande.addAuditEntry("correction_requested", req.user.id, { fields }, req);
    await demande.save();

    const company = await Company.findById(demande.companyId);
    if (company) await syncCompanyAnemStatus(company, demande);

    await Notification.create({
      userId: demande.userId,
      message: `Des corrections sont demandées sur le dossier ANEM de votre entreprise : ${fields.map(labelOf).join(", ")}.`,
      type: "alerte",
      meta: { category: "anem", companyId: demande.companyId },
    });

    await emitCompanyAnemUpdate(
      demande.companyId,
      {
        anemStatus: "pending_correction",
        correctionFields: fields.map(labelOf),
      },
      [demande.userId],
    );
    await logAdminAction(
      req.user.id,
      "company_anem_correction_requested",
      { type: "anem_registration", id: demande._id },
      { fields },
      req,
    );

    res.json({
      msg: "Demande de correction envoyée.",
      status: "pending_correction",
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/** POST /api/anem/admin/company-registrations/:id/note */
export const addCompanyAnemNote = async (req, res) => {
  try {
    const { note, isPublic = false } = req.body;
    if (!note || !note.trim()) {
      return res.status(400).json({ msg: "Note requise." });
    }

    const demande = await AnemRegistration.findById(req.params.id);
    if (!demande) return res.status(404).json({ msg: "Dossier introuvable." });

    demande.adminNotes.push({
      content: note.trim(),
      createdBy: req.user.id,
      isPublic,
    });
    demande.addAuditEntry("note_added", req.user.id, { isPublic }, req);
    await demande.save();

    if (isPublic) {
      await Notification.create({
        userId: demande.userId,
        message: `Mise à jour sur le dossier ANEM de votre entreprise : ${note.trim().substring(0, 120)}`,
        type: "info",
        meta: { category: "anem", companyId: demande.companyId },
      });
      await emitCompanyAnemUpdate(demande.companyId, { noteAdded: true }, [
        demande.userId,
      ]);
    }

    await logAdminAction(
      req.user.id,
      "company_anem_note_added",
      { type: "anem_registration", id: demande._id },
      { isPublic },
      req,
    );

    const user = await User.findById(req.user.id).select("nom");
    res.json({
      msg: "Note ajoutée.",
      note: {
        content: note.trim(),
        createdAt: new Date(),
        createdBy: { nom: user?.nom },
        isPublic,
      },
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/** GET /api/anem/admin/company-registrations/stats */
export const getCompanyAnemStats = async (req, res) => {
  try {
    const now = new Date();
    const week = new Date(now - 7 * 86400000);
    const month = new Date(now - 30 * 86400000);

    const [statusCounts, newWeek, newMonth, stale, times, companyCounts] =
      await Promise.all([
        AnemRegistration.aggregate([
          { $match: { status: { $ne: "draft" } } },
          { $group: { _id: "$status", count: { $sum: 1 } } },
        ]),
        AnemRegistration.countDocuments({
          status: { $ne: "draft" },
          createdAt: { $gte: week },
        }),
        AnemRegistration.countDocuments({
          status: { $ne: "draft" },
          createdAt: { $gte: month },
        }),
        AnemRegistration.countDocuments({
          status: "pending",
          createdAt: { $lt: week },
        }),
        AnemRegistration.aggregate([
          {
            $match: {
              status: "registered",
              verifiedAt: { $exists: true },
              formSubmittedAt: { $exists: true },
            },
          },
          {
            $project: {
              days: {
                $divide: [
                  { $subtract: ["$verifiedAt", "$formSubmittedAt"] },
                  86400000,
                ],
              },
            },
          },
          {
            $group: {
              _id: null,
              avgDays: { $avg: "$days" },
              count: { $sum: 1 },
            },
          },
        ]),
        Company.aggregate([
          { $group: { _id: "$anem.status", count: { $sum: 1 } } },
        ]),
      ]);

    const map = {};
    statusCounts.forEach((s) => (map[s._id] = s.count));
    const companyMap = {};
    companyCounts.forEach((s) => (companyMap[s._id] = s.count));

    const total = Object.values(map).reduce((a, b) => a + b, 0);
    const registered = map["registered"] || 0;

    res.json({
      overview: {
        total,
        pending: map["pending"] || 0,
        inProgress: map["in_progress"] || 0,
        pendingCorrection: map["pending_correction"] || 0,
        registered,
        failed: map["failed"] || 0,
        rejected: map["rejected"] || 0,
      },
      trends: {
        newThisWeek: newWeek,
        newThisMonth: newMonth,
        staleOver7Days: stale,
      },
      performance: {
        successRate:
          total > 0 ? `${Math.round((registered / total) * 100)}%` : "0%",
        avgProcessingDays: times[0]?.avgDays?.toFixed(1) || "N/A",
        totalCompleted: times[0]?.count || 0,
      },
      companiesByAnemStatus: companyMap,
      statusCounts: map,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/** GET /api/anem/admin/admins-for-assignment */
export const getAdminsForAssignment = async (req, res) => {
  try {
    const admins = await Admin.find({
      status: "active",
      $or: [
        { label: "super_admin" },
        { "permissions.validateCompanies": true },
        { "permissions.validateRecruiters": true },
      ],
    })
      .populate("userId", "nom email")
      .select("userId label");

    res.json(
      admins.map((a) => ({
        _id: a._id,
        name: a.userId?.nom,
        email: a.userId?.email,
        label: a.label,
      })),
    );
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export default {
  getCompanyAnemStatus,
  startCompanyRegistration,
  saveCompanyRegistrationStep,
  submitCompanyRegistration,
  resubmitCompanyCorrection,
  getCompanyRegistrationForm,
  getCompanyAnemDemandes,
  getCompanyAnemCount,
  getCompanyAnemDetails,
  assignCompanyAnemDemande,
  markCompanyAnemInProgress,
  getCompanyAnemPdfData,
  markCompanyRegistered,
  markCompanyAnemFailed,
  requestCompanyAnemCorrection,
  addCompanyAnemNote,
  getCompanyAnemStats,
  getAdminsForAssignment,
};
