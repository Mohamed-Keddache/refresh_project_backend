// controllers/candidateAnemController.js
import CandidateAnemRegistration from "../models/CandidateAnemRegistration.js";
import Candidate from "../models/Candidate.js";
import Company from "../models/Company.js";
import User from "../models/User.js";
import Admin from "../models/Admin.js";
import Notification from "../models/Notification.js";
import { logAdminAction } from "../models/AdminLog.js";
import { saveFiles } from "../services/fileService.js";
import {
  resolveCandidateEligibility,
  computeAge,
  getMinAgeReachedAt,
  getCandidateAgeSettings,
} from "../utils/candidateEligibility.js";
import {
  applyRechercheActifChange,
  setEmployment,
  lockUnderageCandidate,
} from "../services/employmentEffects.js";
import {
  emitCandidateAnemUpdate,
  emitCandidateAnemAdminUpdate,
} from "../services/anemSocketEvents.js";

/* ==========================================================
   LIBELLÉS DES CHAMPS (messages d'erreur lisibles)
   ========================================================== */
export const FIELD_LABELS = {
  "step1.civilite": "Civilité",
  "step1.nom": "Nom",
  "step1.prenom": "Prénom",
  "step1.dateNaissance": "Date de naissance",
  "step1.numeroActeNaissance": "N° acte de naissance",
  "step1.paysNaissance": "Pays de naissance",
  "step1.wilayaNaissance": "Wilaya de naissance",
  "step1.communeNaissance": "Commune de naissance",
  "step1.situationFamiliale": "Situation familiale",
  "step1.situationServiceNational": "Service national",
  "step1.nombreEnfantsCharge": "Enfants à charge",
  "step2.mobile": "Mobile",
  "step2.fax": "Fax",
  "step2.wilayaResidence": "Wilaya de résidence",
  "step2.communeResidence": "Commune de résidence",
  "step2.quartierResidence": "Quartier",
  "step2.adresse": "Adresse",
  "step3.typePieceIdentite": "Type de pièce d'identité",
  "step3.numeroPieceIdentite": "N° de pièce d'identité",
  "step3.datePieceIdentite": "Date de délivrance",
  "step3.delivreePar": "Délivrée par",
  "step3.numeroSecuriteSociale": "N° sécurité sociale",
  "step3.nombrePersonnesCharge": "Personnes à charge",
  "step3.niveauInstruction": "Niveau d'instruction",
  "step3.niveauQualification": "Niveau de qualification",
  "step4.email": "Email de contact",
  "step4.consentementRgpd": "Consentement",
  idCardFront: "Pièce d'identité (recto)",
  idCardBack: "Pièce d'identité (verso)",
  declaredAnemId: "Identifiant ANEM déclaré",
};

const labelOf = (path) => FIELD_LABELS[path] || path;

/* ==========================================================
   HELPERS
   ========================================================== */

const syncCandidateAnemStatus = async (candidateId, registration) => {
  const updateData = {
    "anem.status": registration.status,
    "anem.lastStatusUpdate": new Date(),
    "anem.registrationId": registration._id,
  };

  if (registration.status === "registered" && registration.verifiedAnemId) {
    updateData["anem.anemId"] = registration.verifiedAnemId;
    updateData["anem.registeredAt"] = registration.verifiedAt || new Date();
    if (registration.bulletinUrl) {
      updateData["anem.bulletinUrl"] = registration.bulletinUrl;
    }
  }

  await Candidate.findByIdAndUpdate(candidateId, updateData);
};

/** Notifie candidat (socket) + admins (socket) après tout changement */
const broadcast = (demande, extra = {}) => {
  try {
    emitCandidateAnemUpdate(demande.userId, {
      registrationId: demande._id,
      status: demande.status,
      ...extra,
    });
    emitCandidateAnemAdminUpdate({
      registrationId: demande._id,
      candidateId: demande.candidateId,
      status: demande.status,
      ...extra,
    });
  } catch (e) {
    console.error("ANEM socket broadcast failed:", e.message);
  }
};

const notifyAdminsNewCandidateDemande = async (candidateName, type) => {
  const admins = await Admin.find({
    status: "active",
    $or: [{ label: "super_admin" }, { "permissions.validateRecruiters": true }],
  }).populate("userId", "_id");

  const messages = {
    self_declared: `Nouvel ID ANEM candidat à vérifier de ${candidateName}`,
    site_registration: `Nouvelle demande d'inscription ANEM candidat de ${candidateName}`,
    correction: `Correction soumise par ${candidateName} (ANEM candidat)`,
    senior_permission: `Nouvelle demande d'autorisation (+50 ans) de ${candidateName}`,
  };

  await Promise.all(
    admins.map((admin) =>
      Notification.create({
        userId: admin.userId._id,
        message: messages[type] || messages.site_registration,
        type: "info",
        meta: { category: "anem" },
      }),
    ),
  );

  emitCandidateAnemAdminUpdate({ event: "new_demande", type, candidateName });
};

const saveOneFile = async (file, folder) => {
  if (!file) return null;
  const saved = await saveFiles([file], folder);
  return saved[0] || null;
};

const loadResolvedCandidate = async (userId) => {
  const candidate = await Candidate.findOne({ userId });
  if (!candidate) return { candidate: null, resolved: null };
  const resolved = await resolveCandidateEligibility(candidate);
  if (resolved.mutated) await candidate.save();
  return { candidate, resolved };
};

/** Convertit une ValidationError Mongoose en message lisible FR */
const formatMongooseValidationError = (err, stepKey = null) => {
  if (err?.name !== "ValidationError") return null;
  const fields = [];
  for (const [path, detail] of Object.entries(err.errors || {})) {
    const full = stepKey && !path.includes(".") ? `${stepKey}.${path}` : path;
    fields.push({
      field: full,
      label: labelOf(full),
      kind: detail.kind,
    });
  }
  return {
    msg:
      fields.length === 1
        ? `Le champ « ${fields[0].label} » est invalide ou incomplet.`
        : `Certains champs sont invalides ou incomplets : ${fields
            .map((f) => f.label)
            .join(", ")}.`,
    fields,
    code: "VALIDATION_ERROR",
  };
};

/** Fusionne un objet d'étape en supprimant proprement les valeurs vides
 *  (évite l'erreur enum `` is not a valid enum value) */
const mergeStepData = (current, incoming) => {
  const base =
    current && typeof current.toObject === "function"
      ? current.toObject()
      : { ...(current || {}) };

  for (const [k, v] of Object.entries(incoming || {})) {
    if (v === "" || v === null || v === undefined) {
      delete base[k];
    } else {
      base[k] = v;
    }
  }
  delete base._id;
  return base;
};

/* ==========================================================
   CANDIDAT — STATUT
   ========================================================== */

export const getCandidateAnemStatus = async (req, res) => {
  try {
    const { candidate, resolved } = await loadResolvedCandidate(req.user.id);
    if (!candidate) {
      return res.status(404).json({ msg: "Profil candidat introuvable" });
    }

    const { minAge, seniorThreshold, blockedAge } = resolved.settings;
    const ageStatus = candidate.ageStatus;

    if (ageStatus === "blocked") {
      return res.json({
        mode: "blocked",
        ageStatus,
        age: resolved.age ? Math.floor(resolved.age) : null,
        settings: { minAge, seniorThreshold, blockedAge },
        eligibility: resolved.eligibility,
        rechercheActif: candidate.rechercheActif,
        isWorking: candidate.isWorking,
        statusMessage:
          "Vous ne pouvez plus postuler à des offres d'emploi sur la plateforme.",
      });
    }

    if (ageStatus === "underage_locked") {
      const reachedAt = getMinAgeReachedAt(candidate.dateOfBirth, minAge);
      const daysRemaining = reachedAt
        ? Math.max(0, Math.ceil((reachedAt.getTime() - Date.now()) / 86400000))
        : null;
      return res.json({
        mode: "underage_locked",
        ageStatus,
        age: resolved.age ? Math.floor(resolved.age) : null,
        settings: { minAge, seniorThreshold, blockedAge },
        eligibility: resolved.eligibility,
        rechercheActif: candidate.rechercheActif,
        isWorking: candidate.isWorking,
        minAgeReachedAt: reachedAt,
        daysRemaining,
        statusMessage: `Vous devez avoir au moins ${minAge} ans pour postuler.${
          daysRemaining !== null ? ` Encore ${daysRemaining} jour(s).` : ""
        }`,
      });
    }

    if (ageStatus === "senior") {
      const sp = candidate.seniorPermission || {};
      const viewMap = {
        not_requested: "senior_intro",
        pending: "senior_pending",
        granted: "senior_granted",
        rejected: "senior_rejected",
        correction_requested: "senior_correction",
      };
      const messageMap = {
        not_requested:
          "En raison de votre âge, une autorisation spéciale est nécessaire pour postuler.",
        pending: "Votre demande d'autorisation est en cours de vérification.",
        granted: "Vous êtes autorisé(e) à postuler aux offres d'emploi.",
        rejected: "Votre demande d'autorisation a été refusée.",
        correction_requested:
          "Des corrections sont demandées sur votre demande d'autorisation.",
      };

      return res.json({
        mode: "senior",
        ageStatus,
        age: resolved.age ? Math.floor(resolved.age) : null,
        settings: { minAge, seniorThreshold, blockedAge },
        eligibility: resolved.eligibility,
        rechercheActif: candidate.rechercheActif,
        isWorking: candidate.isWorking,
        employment: candidate.employment || null,
        sidebarView: viewMap[sp.status] || "senior_intro",
        actionRequired: [
          "not_requested",
          "rejected",
          "correction_requested",
        ].includes(sp.status),
        statusMessage: messageMap[sp.status] || messageMap.not_requested,
        seniorPermission: {
          status: sp.status || "not_requested",
          idCardFront: sp.idCardFront || null,
          idCardBack: sp.idCardBack || null,
          submittedAt: sp.submittedAt || null,
          grantedAt: sp.grantedAt || null,
          rejectionReason: sp.rejectionReason || null,
          correctionRequestedFields: sp.correctionRequestedFields || [],
          correctionMessage: sp.correctionMessage || null,
          autoGranted: !!sp.autoGranted,
        },
        anem: {
          status: candidate.anem?.status || "not_started",
          anemId: candidate.anem?.anemId || null,
          bulletinUrl: candidate.anem?.bulletinUrl || null,
          archivedBySeniority: !!candidate.anem?.archivedBySeniority,
        },
      });
    }

    /* --------- MODE ANEM CLASSIQUE --------- */
    let registration = null;
    let latestPublicNote = null;
    let publicNotes = [];

    if (candidate.anem?.registrationId) {
      registration = await CandidateAnemRegistration.findById(
        candidate.anem.registrationId,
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
        latestPublicNote = publicNotes[0] || null;
      }
    }

    const viewMap = {
      not_started: "intro",
      draft: "continue_form",
      pending: "pending",
      pending_verification: "pending_verification",
      pending_correction: "correction_required",
      in_progress: "in_progress",
      registered: "registered",
      failed: "failed",
      rejected: "rejected",
    };
    const messageMap = {
      not_started: "Vous n'êtes pas encore inscrit à l'ANEM",
      draft: "Inscription en cours — continuez votre formulaire",
      pending: "Votre demande est en attente de traitement",
      pending_verification: "Votre ID ANEM est en cours de vérification",
      pending_correction: "Des corrections sont demandées sur votre demande",
      in_progress:
        "Votre inscription est en cours de traitement par notre équipe",
      registered: `Vous êtes inscrit à l'ANEM (ID : ${candidate.anem?.anemId})`,
      failed: "Votre inscription a échoué — vous pouvez réessayer",
      rejected:
        "Votre ID ANEM a été rejeté — vous pouvez soumettre un nouvel ID",
    };

    const st = candidate.anem?.status || "not_started";

    res.json({
      mode: "anem",
      ageStatus,
      age: resolved.age ? Math.floor(resolved.age) : null,
      settings: { minAge, seniorThreshold, blockedAge },
      eligibility: resolved.eligibility,
      rechercheActif: candidate.rechercheActif,
      isWorking: candidate.isWorking,
      employment: candidate.employment || null,

      status: st,
      anemId: candidate.anem?.anemId,
      bulletinUrl: candidate.anem?.bulletinUrl || null,
      registeredAt: candidate.anem?.registeredAt,
      hasSeenAnemInfo: candidate.anem?.hasSeenAnemInfo,
      declinedAnem: candidate.anem?.declinedAnem,

      sidebarView: viewMap[st] || "intro",
      actionRequired: [
        "draft",
        "failed",
        "rejected",
        "pending_correction",
      ].includes(st),
      statusMessage: messageMap[st] || "",
      latestPublicNote,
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
            declaredAnemId: registration.declaredAnemId,
            verifiedAnemId: registration.verifiedAnemId,
            idCardFront: registration.idCardFront,
            idCardBack: registration.idCardBack,
            bulletinUrl: registration.bulletinUrl,
            createdAt: registration.createdAt,
            updatedAt: registration.updatedAt,
            correctionRequest: registration.correctionRequest?.requestedAt
              ? {
                  fields: registration.correctionRequest.fields || [],
                  fieldLabels: (
                    registration.correctionRequest.fields || []
                  ).map(labelOf),
                  message: registration.correctionRequest.message,
                  requestedAt: registration.correctionRequest.requestedAt,
                }
              : null,
            lastRejectedId:
              registration.anemIdHistory?.find((h) => h.status === "rejected")
                ?.anemId || null,
          }
        : null,
    });
  } catch (err) {
    console.error("getCandidateAnemStatus error:", err);
    res.status(500).json({ msg: err.message });
  }
};

export const markAnemInfoSeen = async (req, res) => {
  try {
    const candidate = await Candidate.findOneAndUpdate(
      { userId: req.user.id },
      { "anem.hasSeenAnemInfo": true },
      { new: true },
    );
    if (!candidate)
      return res.status(404).json({ msg: "Profil candidat introuvable" });
    res.json({ msg: "Information ANEM marquée comme vue" });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const declineCandidateAnem = async (req, res) => {
  try {
    const candidate = await Candidate.findOneAndUpdate(
      { userId: req.user.id },
      {
        "anem.hasSeenAnemInfo": true,
        "anem.declinedAnem": true,
        "anem.declinedAt": new Date(),
      },
      { new: true },
    );
    if (!candidate)
      return res.status(404).json({ msg: "Profil candidat introuvable" });
    res.json({
      msg: "Vous avez choisi de ne pas vous inscrire à l'ANEM pour le moment",
      declinedAnem: true,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const resetCandidateAnemDecline = async (req, res) => {
  try {
    const candidate = await Candidate.findOneAndUpdate(
      { userId: req.user.id },
      { "anem.declinedAnem": false, "anem.declinedAt": null },
      { new: true },
    );
    if (!candidate)
      return res.status(404).json({ msg: "Profil candidat introuvable" });
    res.json({
      msg: "Vous pouvez maintenant vous inscrire à l'ANEM",
      declinedAnem: false,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* ==========================================================
   CANDIDAT — ID DÉCLARÉ  (FIX #2 : plus de photos CIN requises)
   ========================================================== */

export const submitCandidateAnemId = async (req, res) => {
  try {
    const { anemId } = req.body;

    if (!anemId || anemId.trim().length < 3) {
      return res
        .status(400)
        .json({ msg: "Veuillez saisir un identifiant ANEM valide." });
    }

    const { candidate } = await loadResolvedCandidate(req.user.id);
    const user = await User.findById(req.user.id);

    if (!candidate)
      return res.status(404).json({ msg: "Profil candidat introuvable" });

    if (!user.emailVerified) {
      return res.status(403).json({
        msg: "Veuillez vérifier votre email avant de soumettre un ID ANEM",
        code: "EMAIL_NOT_VERIFIED",
      });
    }
    if (candidate.ageStatus === "underage_locked") {
      return res
        .status(403)
        .json({ msg: "Âge légal non atteint.", code: "UNDERAGE_LOCKED" });
    }
    if (candidate.ageStatus === "blocked") {
      return res
        .status(403)
        .json({ msg: "Action non disponible.", code: "AGE_BLOCKED" });
    }
    if (candidate.ageStatus === "senior") {
      return res.status(400).json({
        msg: "En raison de votre âge, utilisez la demande d'autorisation spéciale.",
        code: "SENIOR_FLOW_REQUIRED",
      });
    }
    if (candidate.anem?.status === "registered") {
      return res.status(400).json({
        msg: "Vous êtes déjà enregistré ANEM",
        anemId: candidate.anem.anemId,
      });
    }

    let registration = await CandidateAnemRegistration.findOne({
      candidateId: candidate._id,
    });

    // Les pièces d'identité restent OPTIONNELLES ici (issue #2)
    const frontFile = req.files?.idCardFront?.[0];
    const backFile = req.files?.idCardBack?.[0];
    const frontUrl = frontFile
      ? await saveOneFile(frontFile, "documents")
      : null;
    const backUrl = backFile ? await saveOneFile(backFile, "documents") : null;

    const trimmedId = anemId.trim().toUpperCase();

    if (!registration) {
      registration = new CandidateAnemRegistration({
        candidateId: candidate._id,
        userId: req.user.id,
        registrationType: "self_declared",
        declaredAnemId: trimmedId,
        declaredAt: new Date(),
        status: "pending_verification",
        idCardFront: frontUrl || undefined,
        idCardBack: backUrl || undefined,
        anemIdHistory: [
          { anemId: trimmedId, submittedAt: new Date(), status: "pending" },
        ],
      });
      registration.addAuditEntry(
        "created",
        req.user.id,
        { newValue: { registrationType: "self_declared", anemId: trimmedId } },
        req,
      );
    } else {
      const previousId = registration.declaredAnemId;
      const lastHistory =
        registration.anemIdHistory[registration.anemIdHistory.length - 1];
      if (
        !lastHistory ||
        lastHistory.anemId !== trimmedId ||
        lastHistory.status === "rejected"
      ) {
        registration.anemIdHistory.push({
          anemId: trimmedId,
          submittedAt: new Date(),
          status: "pending",
        });
      }

      registration.registrationType = "self_declared";
      registration.declaredAnemId = trimmedId;
      registration.declaredAt = new Date();
      registration.status = "pending_verification";
      registration.rejectionReason = undefined;
      if (frontUrl) registration.idCardFront = frontUrl;
      if (backUrl) registration.idCardBack = backUrl;
      registration.correctionRequest = undefined;

      registration.addAuditEntry(
        "anem_id_updated",
        req.user.id,
        { previousValue: previousId, newValue: trimmedId },
        req,
      );
    }

    await registration.save();
    await syncCandidateAnemStatus(candidate._id, registration);
    await Candidate.findByIdAndUpdate(candidate._id, {
      "anem.hasSeenAnemInfo": true,
    });
    await notifyAdminsNewCandidateDemande(user.nom, "self_declared");
    broadcast(registration);

    res.status(201).json({
      msg: "ID ANEM soumis pour vérification. Vous serez notifié du résultat.",
      status: "pending_verification",
      registrationId: registration._id,
    });
  } catch (err) {
    const friendly = formatMongooseValidationError(err);
    if (friendly) return res.status(400).json(friendly);
    console.error("submitCandidateAnemId error:", err);
    res.status(500).json({ msg: err.message });
  }
};

/* ==========================================================
   CANDIDAT — FORMULAIRE COMPLET
   ========================================================== */

export const startCandidateRegistration = async (req, res) => {
  try {
    const { candidate } = await loadResolvedCandidate(req.user.id);
    const user = await User.findById(req.user.id);

    if (!candidate)
      return res.status(404).json({ msg: "Profil candidat introuvable" });

    if (!user.emailVerified) {
      return res.status(403).json({
        msg: "Veuillez vérifier votre email avant de vous inscrire à l'ANEM",
        code: "EMAIL_NOT_VERIFIED",
      });
    }
    if (candidate.ageStatus === "underage_locked") {
      return res
        .status(403)
        .json({ msg: "Âge légal non atteint.", code: "UNDERAGE_LOCKED" });
    }
    if (candidate.ageStatus === "blocked") {
      return res
        .status(403)
        .json({ msg: "Action non disponible.", code: "AGE_BLOCKED" });
    }
    if (candidate.ageStatus === "senior") {
      return res.status(400).json({
        msg: "En raison de votre âge, utilisez la demande d'autorisation spéciale.",
        code: "SENIOR_FLOW_REQUIRED",
      });
    }
    if (candidate.anem?.status === "registered") {
      return res.status(400).json({
        msg: "Vous êtes déjà enregistré ANEM",
        anemId: candidate.anem.anemId,
      });
    }

    let registration = await CandidateAnemRegistration.findOne({
      candidateId: candidate._id,
    });

    const nameParts = user.nom ? user.nom.split(" ") : [];
    const prefillStep1 = {
      civilite:
        candidate.gender === "homme"
          ? "monsieur"
          : candidate.gender === "femme"
            ? "madame"
            : undefined,
      nom: nameParts.slice(1).join(" ") || undefined,
      prenom: nameParts[0] || undefined,
      dateNaissance: candidate.dateOfBirth || undefined,
    };
    const prefillStep2 = {
      mobile: candidate.telephone || undefined,
      wilayaResidence: candidate.residence?.wilaya || undefined,
      communeResidence: candidate.residence?.commune || undefined,
      adresse: candidate.residence?.address || undefined,
    };
    const prefillStep4 = { email: user.email };

    if (registration) {
      if (["failed", "rejected"].includes(registration.status)) {
        registration.registrationType = "site_registration";
        registration.status = "draft";
        registration.currentStep = 1;
        registration.formCompleted = false;
        registration.failureReason = undefined;
        registration.rejectionReason = undefined;
        registration.correctionRequest = undefined;
        registration.addAuditEntry(
          "created",
          req.user.id,
          { newValue: { action: "restart_after_failure" } },
          req,
        );
        await registration.save();
      } else if (registration.registrationType === "self_declared") {
        registration.registrationType = "site_registration";
        registration.status = "draft";
        registration.currentStep = 1;
        registration.formCompleted = false;
        if (!registration.step1?.nom)
          registration.step1 = mergeStepData(registration.step1, prefillStep1);
        if (!registration.step2?.mobile)
          registration.step2 = mergeStepData(registration.step2, prefillStep2);
        if (!registration.step4?.email)
          registration.step4 = mergeStepData(registration.step4, prefillStep4);
        registration.addAuditEntry(
          "created",
          req.user.id,
          { newValue: { action: "convert_to_site_registration" } },
          req,
        );
        await registration.save();
      }
    } else {
      registration = new CandidateAnemRegistration({
        candidateId: candidate._id,
        userId: req.user.id,
        registrationType: "site_registration",
        status: "draft",
        currentStep: 1,
        step1: mergeStepData({}, prefillStep1),
        step2: mergeStepData({}, prefillStep2),
        step4: prefillStep4,
      });
      registration.addAuditEntry(
        "created",
        req.user.id,
        { newValue: { registrationType: "site_registration" } },
        req,
      );
      await registration.save();
    }

    await syncCandidateAnemStatus(candidate._id, registration);
    await Candidate.findByIdAndUpdate(candidate._id, {
      "anem.hasSeenAnemInfo": true,
    });
    broadcast(registration);

    res.json({
      msg: "Inscription démarrée",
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
        idCardFront: registration.idCardFront || null,
        idCardBack: registration.idCardBack || null,
      },
    });
  } catch (err) {
    const friendly = formatMongooseValidationError(err);
    if (friendly) return res.status(400).json(friendly);
    res.status(500).json({ msg: err.message });
  }
};

export const uploadCandidateIdCards = async (req, res) => {
  try {
    const candidate = await Candidate.findOne({ userId: req.user.id });
    if (!candidate)
      return res.status(404).json({ msg: "Profil candidat introuvable" });

    const registration = await CandidateAnemRegistration.findOne({
      candidateId: candidate._id,
      status: { $in: ["draft", "pending_correction"] },
    });
    if (!registration) {
      return res.status(404).json({
        msg: "Aucune inscription modifiable en cours.",
        code: "NO_EDITABLE_REGISTRATION",
      });
    }

    const frontFile = req.files?.idCardFront?.[0];
    const backFile = req.files?.idCardBack?.[0];
    if (!frontFile && !backFile) {
      return res.status(400).json({ msg: "Aucun fichier fourni." });
    }

    if (frontFile) {
      registration.idCardFront = await saveOneFile(frontFile, "documents");
    }
    if (backFile) {
      registration.idCardBack = await saveOneFile(backFile, "documents");
    }

    registration.addAuditEntry(
      "step_saved",
      req.user.id,
      { newValue: { idCards: true } },
      req,
    );
    await registration.save();

    res.json({
      msg: "Pièce d'identité enregistrée",
      idCardFront: registration.idCardFront,
      idCardBack: registration.idCardBack,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* FIX #5 — nettoyage des chaînes vides + erreurs lisibles */
export const saveCandidateRegistrationStep = async (req, res) => {
  try {
    const { step, data } = req.body;
    if (!step || step < 1 || step > 4) {
      return res.status(400).json({ msg: "Étape invalide (1-4)" });
    }

    const candidate = await Candidate.findOne({ userId: req.user.id });
    if (!candidate)
      return res.status(404).json({ msg: "Profil candidat introuvable" });

    const registration = await CandidateAnemRegistration.findOne({
      candidateId: candidate._id,
      registrationType: "site_registration",
      status: { $in: ["draft", "pending_correction"] },
    });

    if (!registration) {
      return res.status(404).json({
        msg: "Aucune inscription modifiable en cours. Veuillez recommencer.",
        code: "NO_DRAFT_REGISTRATION",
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
      registration[stepKey] = mergeStepData(registration[stepKey], filtered);
    } else {
      registration[stepKey] = mergeStepData(registration[stepKey], data);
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
      const friendly = formatMongooseValidationError(saveErr, stepKey);
      if (friendly) return res.status(400).json(friendly);
      throw saveErr;
    }

    res.json({
      msg: `Étape ${step} enregistrée`,
      currentStep: registration.currentStep,
      savedData: registration[stepKey],
    });
  } catch (err) {
    const friendly = formatMongooseValidationError(err);
    if (friendly) return res.status(400).json(friendly);
    res.status(500).json({ msg: err.message });
  }
};

const validateRegistrationForm = (registration) => {
  const missing = [];

  const req1 = ["nom", "prenom", "dateNaissance", "wilayaNaissance"];
  req1.forEach((f) => {
    const v = registration.step1?.[f];
    if (v === undefined || v === null || v.toString().trim() === "")
      missing.push(`step1.${f}`);
  });

  const req2 = ["mobile", "wilayaResidence", "communeResidence"];
  req2.forEach((f) => {
    const v = registration.step2?.[f];
    if (v === undefined || v === null || v.toString().trim() === "")
      missing.push(`step2.${f}`);
  });

  const req3 = ["typePieceIdentite", "numeroPieceIdentite"];
  req3.forEach((f) => {
    const v = registration.step3?.[f];
    if (v === undefined || v === null || v.toString().trim() === "")
      missing.push(`step3.${f}`);
  });

  if (!registration.step4?.email || registration.step4.email.trim() === "")
    missing.push("step4.email");
  if (!registration.step4?.consentementRgpd)
    missing.push("step4.consentementRgpd");

  if (!registration.idCardFront) missing.push("idCardFront");
  if (!registration.idCardBack) missing.push("idCardBack");

  return missing;
};

export const submitCandidateRegistration = async (req, res) => {
  try {
    const candidate = await Candidate.findOne({ userId: req.user.id });
    const user = await User.findById(req.user.id);
    if (!candidate)
      return res.status(404).json({ msg: "Profil candidat introuvable" });

    const registration = await CandidateAnemRegistration.findOne({
      candidateId: candidate._id,
      registrationType: "site_registration",
      status: "draft",
    });

    if (!registration) {
      return res.status(404).json({
        msg: "Aucune inscription en cours trouvée",
        code: "NO_DRAFT_REGISTRATION",
      });
    }

    const missing = validateRegistrationForm(registration);
    if (missing.length > 0) {
      return res.status(400).json({
        msg: `Il manque ${missing.length} information(s) obligatoire(s) : ${missing
          .map(labelOf)
          .join(", ")}.`,
        code: "MISSING_FIELDS",
        missing,
        missingLabels: missing.map(labelOf),
      });
    }

    registration.formCompleted = true;
    registration.formCompletedAt = new Date();
    registration.formSubmittedAt = new Date();
    registration.status = "pending";
    registration.currentStep = 4;
    registration.addAuditEntry(
      "form_submitted",
      req.user.id,
      { newValue: { status: "pending" } },
      req,
    );

    try {
      await registration.save();
    } catch (saveErr) {
      const friendly = formatMongooseValidationError(saveErr);
      if (friendly) return res.status(400).json(friendly);
      throw saveErr;
    }

    await syncCandidateAnemStatus(candidate._id, registration);
    await notifyAdminsNewCandidateDemande(user.nom, "site_registration");
    broadcast(registration);

    res.json({
      msg: "Votre demande d'inscription ANEM a été soumise avec succès. Vous serez notifié du résultat.",
      status: "pending",
      registrationId: registration._id,
      submittedAt: registration.formSubmittedAt,
    });
  } catch (err) {
    const friendly = formatMongooseValidationError(err);
    if (friendly) return res.status(400).json(friendly);
    res.status(500).json({ msg: err.message });
  }
};

export const resubmitAfterCorrection = async (req, res) => {
  try {
    const candidate = await Candidate.findOne({ userId: req.user.id });
    const user = await User.findById(req.user.id);
    if (!candidate)
      return res.status(404).json({ msg: "Profil candidat introuvable" });

    const registration = await CandidateAnemRegistration.findOne({
      candidateId: candidate._id,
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
      if (field === "idCardFront" && !registration.idCardFront)
        missing.push(field);
      else if (field === "idCardBack" && !registration.idCardBack)
        missing.push(field);
      else if (field === "declaredAnemId" && !registration.declaredAnemId)
        missing.push(field);
      else if (field.includes(".")) {
        const [stepKey, prop] = field.split(".");
        const val = registration[stepKey]?.[prop];
        if (val === undefined || val === null || val.toString().trim() === "") {
          missing.push(field);
        }
      }
    }
    if (missing.length > 0) {
      return res.status(400).json({
        msg: `Champs encore incomplets : ${missing.map(labelOf).join(", ")}.`,
        missing,
        missingLabels: missing.map(labelOf),
      });
    }

    registration.status =
      registration.registrationType === "self_declared"
        ? "pending_verification"
        : "pending";
    registration.correctionRequest.resolvedAt = new Date();
    registration.formSubmittedAt = new Date();
    registration.addAuditEntry(
      "status_changed",
      req.user.id,
      { previousValue: "pending_correction", newValue: registration.status },
      req,
    );
    await registration.save();
    await syncCandidateAnemStatus(candidate._id, registration);
    await notifyAdminsNewCandidateDemande(user.nom, "correction");
    broadcast(registration, { corrected: true });

    res.json({
      msg: "Correction soumise avec succès.",
      status: registration.status,
    });
  } catch (err) {
    const friendly = formatMongooseValidationError(err);
    if (friendly) return res.status(400).json(friendly);
    res.status(500).json({ msg: err.message });
  }
};

/* FIX #9 — le candidat peut consulter son formulaire à tout moment */
export const getCandidateRegistrationForm = async (req, res) => {
  try {
    const candidate = await Candidate.findOne({ userId: req.user.id });
    if (!candidate)
      return res.status(404).json({ msg: "Profil candidat introuvable" });

    const registration = await CandidateAnemRegistration.findOne({
      candidateId: candidate._id,
    })
      .select("-auditLog")
      .populate("adminNotes.createdBy", "nom");

    if (!registration) {
      return res
        .status(404)
        .json({ msg: "Aucune inscription trouvée", code: "NO_REGISTRATION" });
    }

    const user = await User.findById(req.user.id);
    const nameParts = user.nom ? user.nom.split(" ") : [];
    const defaults1 = {
      civilite:
        candidate.gender === "homme"
          ? "monsieur"
          : candidate.gender === "femme"
            ? "madame"
            : undefined,
      nom: nameParts.slice(1).join(" ") || undefined,
      prenom: nameParts[0] || undefined,
      dateNaissance: candidate.dateOfBirth || undefined,
    };
    const defaults2 = {
      mobile: candidate.telephone || undefined,
      wilayaResidence: candidate.residence?.wilaya || undefined,
      communeResidence: candidate.residence?.commune || undefined,
      adresse: candidate.residence?.address || undefined,
    };

    const mergeDefaults = (saved = {}, defaults = {}) => {
      const out =
        saved && typeof saved.toObject === "function"
          ? saved.toObject()
          : { ...saved };
      for (const [k, v] of Object.entries(defaults)) {
        if (
          (out[k] === undefined || out[k] === null || out[k] === "") &&
          v !== undefined
        ) {
          out[k] = v;
        }
      }
      return out;
    };

    res.json({
      registration: {
        _id: registration._id,
        registrationType: registration.registrationType,
        status: registration.status,
        currentStep: registration.currentStep,
        formCompleted: registration.formCompleted,
        formSubmittedAt: registration.formSubmittedAt,

        step1: mergeDefaults(registration.step1 || {}, defaults1),
        step2: mergeDefaults(registration.step2 || {}, defaults2),
        step3: registration.step3 || {},
        step4: {
          email: registration.step4?.email || user.email,
          consentementRgpd: registration.step4?.consentementRgpd || false,
          consentementAt: registration.step4?.consentementAt,
        },

        idCardFront: registration.idCardFront || null,
        idCardBack: registration.idCardBack || null,
        bulletinUrl: registration.bulletinUrl || null,

        declaredAnemId: registration.declaredAnemId,
        verifiedAnemId: registration.verifiedAnemId,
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

        publicNotes: registration.adminNotes
          ?.filter((n) => n.isPublic)
          .map((n) => ({
            content: n.content,
            createdAt: n.createdAt,
            adminName: n.createdBy?.nom,
          }))
          .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)),

        anemIdHistory: registration.anemIdHistory?.map((h) => ({
          anemId: h.anemId,
          submittedAt: h.submittedAt,
          status: h.status,
          rejectionReason: h.rejectionReason,
        })),
      },
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* ==========================================================
   CANDIDAT — SENIOR (+50)
   ========================================================== */

export const submitSeniorPermission = async (req, res) => {
  try {
    const { candidate } = await loadResolvedCandidate(req.user.id);
    const user = await User.findById(req.user.id);
    if (!candidate)
      return res.status(404).json({ msg: "Profil candidat introuvable" });

    if (candidate.ageStatus !== "senior") {
      return res.status(400).json({
        msg: "Cette procédure n'est pas applicable à votre profil.",
        code: "NOT_SENIOR",
      });
    }
    if (!user.emailVerified) {
      return res.status(403).json({
        msg: "Veuillez vérifier votre email.",
        code: "EMAIL_NOT_VERIFIED",
      });
    }
    if (candidate.seniorPermission?.status === "granted") {
      return res
        .status(400)
        .json({ msg: "Vous êtes déjà autorisé(e) à postuler." });
    }
    if (candidate.seniorPermission?.status === "pending") {
      return res
        .status(400)
        .json({ msg: "Une demande est déjà en cours de traitement." });
    }

    const frontFile = req.files?.idCardFront?.[0];
    const backFile = req.files?.idCardBack?.[0];
    if (!frontFile || !backFile) {
      return res.status(400).json({
        msg: "Les deux faces de votre pièce d'identité sont requises (recto et verso).",
        code: "ID_CARDS_REQUIRED",
      });
    }

    candidate.seniorPermission.idCardFront = await saveOneFile(
      frontFile,
      "documents",
    );
    candidate.seniorPermission.idCardBack = await saveOneFile(
      backFile,
      "documents",
    );
    candidate.seniorPermission.status = "pending";
    candidate.seniorPermission.submittedAt = new Date();
    candidate.seniorPermission.rejectionReason = undefined;
    candidate.seniorPermission.correctionRequestedFields = [];
    candidate.seniorPermission.correctionMessage = undefined;
    candidate.seniorPermission.autoGranted = false;
    await candidate.save();

    await notifyAdminsNewCandidateDemande(user.nom, "senior_permission");
    emitCandidateAnemUpdate(candidate.userId, { seniorStatus: "pending" });

    res.status(201).json({
      msg: "Votre demande d'autorisation a été soumise. Vous serez notifié du résultat.",
      status: "pending",
    });
  } catch (err) {
    console.error("submitSeniorPermission error:", err);
    res.status(500).json({ msg: err.message });
  }
};

export const resubmitSeniorPermission = async (req, res) => {
  try {
    const candidate = await Candidate.findOne({ userId: req.user.id });
    const user = await User.findById(req.user.id);
    if (!candidate)
      return res.status(404).json({ msg: "Profil candidat introuvable" });

    if (candidate.seniorPermission?.status !== "correction_requested") {
      return res.status(400).json({
        msg: "Aucune correction en attente.",
        code: "NO_CORRECTION_PENDING",
      });
    }

    const requested =
      candidate.seniorPermission.correctionRequestedFields || [];
    const frontFile = req.files?.idCardFront?.[0];
    const backFile = req.files?.idCardBack?.[0];

    if (requested.includes("idCardFront") && !frontFile) {
      return res
        .status(400)
        .json({ msg: "Le recto de la pièce d'identité est requis." });
    }
    if (requested.includes("idCardBack") && !backFile) {
      return res
        .status(400)
        .json({ msg: "Le verso de la pièce d'identité est requis." });
    }

    if (frontFile)
      candidate.seniorPermission.idCardFront = await saveOneFile(
        frontFile,
        "documents",
      );
    if (backFile)
      candidate.seniorPermission.idCardBack = await saveOneFile(
        backFile,
        "documents",
      );

    candidate.seniorPermission.status = "pending";
    candidate.seniorPermission.submittedAt = new Date();
    candidate.seniorPermission.correctionRequestedFields = [];
    candidate.seniorPermission.correctionMessage = undefined;
    await candidate.save();

    await notifyAdminsNewCandidateDemande(user.nom, "correction");
    emitCandidateAnemUpdate(candidate.userId, { seniorStatus: "pending" });

    res.json({ msg: "Correction soumise avec succès.", status: "pending" });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* ==========================================================
   ADMIN — LISTES
   ========================================================== */

export const getCandidateAnemDemandes = async (req, res) => {
  try {
    const {
      status,
      registrationType,
      wilaya,
      search,
      assignedTo,
      unassigned,
      dateFrom,
      dateTo,
      sortBy = "createdAt",
      sortOrder = "desc",
      page = 1,
      limit = 20,
    } = req.query;

    let query = { status: { $ne: "draft" } };

    if (status) {
      if (status === "new") query.status = "pending";
      else if (status === "active")
        query.status = {
          $in: ["pending", "pending_verification", "in_progress"],
        };
      else if (status === "closed")
        query.status = { $in: ["failed", "rejected"] };
      else query.status = status;
    }

    if (registrationType) query.registrationType = registrationType;
    if (wilaya)
      query["step2.wilayaResidence"] = { $regex: new RegExp(wilaya, "i") };
    if (assignedTo) query.assignedTo = assignedTo;
    if (unassigned === "true") query.assignedTo = { $exists: false };

    if (dateFrom || dateTo) {
      query.createdAt = {};
      if (dateFrom) query.createdAt.$gte = new Date(dateFrom);
      if (dateTo) {
        const end = new Date(dateTo);
        end.setHours(23, 59, 59, 999);
        query.createdAt.$lte = end;
      }
    }

    if (search) {
      const rx = { $regex: search.trim(), $options: "i" };
      const users = await User.find({
        $or: [{ nom: rx }, { email: rx }],
      }).select("_id");
      query.$or = [
        { userId: { $in: users.map((u) => u._id) } },
        { "step1.nom": rx },
        { "step1.prenom": rx },
        { "step4.email": rx },
        { declaredAnemId: rx },
        { verifiedAnemId: rx },
      ];
    }

    const skip = (page - 1) * limit;
    const sort = { [sortBy]: sortOrder === "desc" ? -1 : 1 };

    const [demandes, total] = await Promise.all([
      CandidateAnemRegistration.find(query)
        .sort(sort)
        .skip(skip)
        .limit(parseInt(limit))
        .populate("userId", "nom email")
        .populate(
          "candidateId",
          "telephone residence profilePicture ageStatus dateOfBirth rechercheActif isWorking",
        )
        .populate({
          path: "assignedTo",
          select: "userId label",
          populate: { path: "userId", select: "nom" },
        })
        .lean(),
      CandidateAnemRegistration.countDocuments(query),
    ]);

    const enriched = demandes.map((d) => ({
      _id: d._id,
      registrationType: d.registrationType,
      status: d.status,
      currentStep: d.currentStep,
      formCompleted: d.formCompleted,
      formSubmittedAt: d.formSubmittedAt,
      declaredAnemId: d.declaredAnemId,
      verifiedAnemId: d.verifiedAnemId,
      idCardFront: d.idCardFront,
      idCardBack: d.idCardBack,
      bulletinUrl: d.bulletinUrl,
      correctionPending:
        !!d.correctionRequest?.requestedAt && !d.correctionRequest?.resolvedAt,
      correctionResubmitted:
        !!d.correctionRequest?.requestedAt && !!d.correctionRequest?.resolvedAt,
      candidate: {
        _id: d.candidateId?._id,
        nom: d.userId?.nom,
        email: d.userId?.email,
        telephone: d.candidateId?.telephone,
        profilePicture: d.candidateId?.profilePicture,
        ageStatus: d.candidateId?.ageStatus,
        dateOfBirth: d.candidateId?.dateOfBirth,
        age: d.candidateId?.dateOfBirth
          ? Math.floor(computeAge(d.candidateId.dateOfBirth))
          : null,
        rechercheActif: d.candidateId?.rechercheActif,
        isWorking: d.candidateId?.isWorking,
      },
      wilaya: d.step2?.wilayaResidence,
      nomComplet: `${d.step1?.prenom || ""} ${d.step1?.nom || ""}`.trim(),
      assignedTo: d.assignedTo
        ? {
            _id: d.assignedTo._id,
            name: d.assignedTo.userId?.nom || null,
            label: d.assignedTo.label,
          }
        : null,
      failureReason: d.failureReason,
      rejectionReason: d.rejectionReason,
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
    }));

    res.json({
      data: enriched,
      meta: {
        total,
        page: parseInt(page),
        limit: parseInt(limit),
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const getCandidateCorrectionQueue = async (req, res) => {
  try {
    const { page = 1, limit = 20 } = req.query;
    const skip = (page - 1) * limit;

    const query = {
      "correctionRequest.requestedAt": { $exists: true },
      "correctionRequest.resolvedAt": { $exists: true },
      status: { $in: ["pending", "pending_verification"] },
    };

    const [items, total] = await Promise.all([
      CandidateAnemRegistration.find(query)
        .sort({ "correctionRequest.resolvedAt": -1 })
        .skip(skip)
        .limit(parseInt(limit))
        .populate("userId", "nom email")
        .populate("candidateId", "telephone profilePicture ageStatus")
        .lean(),
      CandidateAnemRegistration.countDocuments(query),
    ]);

    res.json({
      data: items.map((d) => ({
        _id: d._id,
        registrationType: d.registrationType,
        status: d.status,
        candidate: {
          _id: d.candidateId?._id,
          nom: d.userId?.nom,
          email: d.userId?.email,
          profilePicture: d.candidateId?.profilePicture,
        },
        correctedFields: (d.correctionRequest?.fields || []).map(labelOf),
        correctionMessage: d.correctionRequest?.message,
        requestedAt: d.correctionRequest?.requestedAt,
        resolvedAt: d.correctionRequest?.resolvedAt,
        idCardFront: d.idCardFront,
        idCardBack: d.idCardBack,
      })),
      meta: {
        total,
        page: parseInt(page),
        limit: parseInt(limit),
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const getCandidateDemandeDetails = async (req, res) => {
  try {
    const { demandeId } = req.params;

    const demande = await CandidateAnemRegistration.findById(demandeId)
      .populate("userId", "nom email createdAt")
      .populate(
        "candidateId",
        "telephone residence profilePicture gender dateOfBirth ageStatus dateOfBirthLocked rechercheActif isWorking employment bio anem seniorPermission",
      )
      .populate("assignedTo", "userId label")
      .populate("verifiedBy", "nom")
      .populate("assignedBy", "nom")
      .populate("adminNotes.createdBy", "nom")
      .populate("auditLog.performedBy", "nom")
      .populate("anemIdHistory.reviewedBy", "nom")
      .populate("pdfDownloads.downloadedBy", "nom")
      .populate("correctionRequest.requestedBy", "nom");

    if (!demande) return res.status(404).json({ msg: "Demande introuvable" });

    let assignedAdminName = null;
    if (demande.assignedTo?.userId) {
      const adminUser = await User.findById(demande.assignedTo.userId).select(
        "nom",
      );
      assignedAdminName = adminUser?.nom;
    }

    await logAdminAction(
      req.user.id,
      "candidate_anem_demande_viewed",
      { type: "candidate_anem_registration", id: demande._id },
      {},
      req,
    );

    const obj = demande.toObject();
    if (obj.candidateId?.dateOfBirth) {
      obj.candidateAge = Math.floor(computeAge(obj.candidateId.dateOfBirth));
    }
    obj.fieldLabels = FIELD_LABELS;

    res.json({ ...obj, assignedAdminName });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const getCandidatePendingAnemIds = async (req, res) => {
  try {
    const {
      page = 1,
      limit = 20,
      sortBy = "declaredAt",
      sortOrder = "desc",
      search,
    } = req.query;
    const skip = (page - 1) * limit;
    const sort = { [sortBy]: sortOrder === "desc" ? -1 : 1 };

    const filter = {
      registrationType: "self_declared",
      status: "pending_verification",
    };

    if (search) {
      const rx = { $regex: search.trim(), $options: "i" };
      const users = await User.find({
        $or: [{ nom: rx }, { email: rx }],
      }).select("_id");
      filter.$or = [
        { userId: { $in: users.map((u) => u._id) } },
        { declaredAnemId: rx },
      ];
    }

    const [demandes, total] = await Promise.all([
      CandidateAnemRegistration.find(filter)
        .sort(sort)
        .skip(skip)
        .limit(parseInt(limit))
        .populate("userId", "nom email")
        .populate(
          "candidateId",
          "telephone profilePicture dateOfBirth ageStatus rechercheActif isWorking",
        )
        .lean(),
      CandidateAnemRegistration.countDocuments(filter),
    ]);

    res.json({
      data: demandes.map((d) => ({
        _id: d._id,
        registrationType: d.registrationType,
        status: d.status,
        declaredAnemId: d.declaredAnemId,
        declaredAt: d.declaredAt,
        idCardFront: d.idCardFront,
        idCardBack: d.idCardBack,
        candidate: {
          _id: d.candidateId?._id,
          nom: d.userId?.nom,
          email: d.userId?.email,
          telephone: d.candidateId?.telephone,
          profilePicture: d.candidateId?.profilePicture,
          ageStatus: d.candidateId?.ageStatus,
          rechercheActif: d.candidateId?.rechercheActif,
          isWorking: d.candidateId?.isWorking,
          age: d.candidateId?.dateOfBirth
            ? Math.floor(computeAge(d.candidateId.dateOfBirth))
            : null,
        },
        previousSubmissions: d.anemIdHistory
          ?.filter((h) => h.status === "rejected")
          .map((h) => ({
            anemId: h.anemId,
            submittedAt: h.submittedAt,
            rejectionReason: h.rejectionReason,
          })),
        createdAt: d.createdAt,
      })),
      meta: {
        total,
        page: parseInt(page),
        limit: parseInt(limit),
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const assignCandidateDemande = async (req, res) => {
  try {
    const { demandeId } = req.params;
    const { adminId } = req.body;

    const demande = await CandidateAnemRegistration.findById(demandeId);
    if (!demande) return res.status(404).json({ msg: "Demande introuvable" });

    let targetAdminId = adminId;
    if (!adminId) {
      const selfAdmin = await Admin.findOne({ userId: req.user.id });
      if (!selfAdmin) return res.status(400).json({ msg: "Admin ID requis" });
      targetAdminId = selfAdmin._id;
    }

    const targetAdmin = await Admin.findById(targetAdminId).populate(
      "userId",
      "nom",
    );
    if (!targetAdmin)
      return res.status(404).json({ msg: "Admin cible introuvable" });

    const previous = demande.assignedTo;
    demande.assignedTo = targetAdminId;
    demande.assignedAt = new Date();
    demande.assignedBy = req.user.id;
    demande.addAuditEntry(
      "assigned",
      req.user.id,
      { previousValue: previous, newValue: targetAdminId },
      req,
    );
    await demande.save();

    await logAdminAction(
      req.user.id,
      "candidate_anem_demande_assigned",
      { type: "candidate_anem_registration", id: demande._id },
      { assignedTo: targetAdminId, adminName: targetAdmin.userId.nom },
      req,
    );
    broadcast(demande);

    res.json({
      msg: `Demande assignée à ${targetAdmin.userId.nom}`,
      assignedTo: {
        _id: targetAdmin._id,
        name: targetAdmin.userId.nom,
        label: targetAdmin.label,
      },
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const markCandidateDemandeInProgress = async (req, res) => {
  try {
    const { demandeId } = req.params;
    const demande = await CandidateAnemRegistration.findById(demandeId);
    if (!demande) return res.status(404).json({ msg: "Demande introuvable" });

    if (!["pending", "pending_verification"].includes(demande.status)) {
      return res.status(400).json({
        msg: "Seules les demandes en attente peuvent être marquées en cours",
        currentStatus: demande.status,
      });
    }

    const previousStatus = demande.status;
    demande.status = "in_progress";

    if (!demande.assignedTo) {
      const selfAdmin = await Admin.findOne({ userId: req.user.id });
      if (selfAdmin) {
        demande.assignedTo = selfAdmin._id;
        demande.assignedAt = new Date();
        demande.assignedBy = req.user.id;
      }
    }

    demande.addAuditEntry(
      "status_changed",
      req.user.id,
      { previousValue: previousStatus, newValue: "in_progress" },
      req,
    );
    await demande.save();
    await syncCandidateAnemStatus(demande.candidateId, demande);

    await Notification.create({
      userId: demande.userId,
      message:
        "Votre demande d'inscription ANEM est en cours de traitement par notre équipe.",
      type: "info",
      meta: { category: "anem" },
    });

    await logAdminAction(
      req.user.id,
      "candidate_anem_demande_in_progress",
      { type: "candidate_anem_registration", id: demande._id },
      { previousStatus },
      req,
    );
    broadcast(demande);

    res.json({
      msg: "Demande marquée en cours de traitement",
      status: "in_progress",
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const getCandidateAnemPdfData = async (req, res) => {
  try {
    const { demandeId } = req.params;
    const demande = await CandidateAnemRegistration.findById(demandeId);
    if (!demande) return res.status(404).json({ msg: "Demande introuvable" });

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
      "candidate_anem_pdf_downloaded",
      { type: "candidate_anem_registration", id: demande._id },
      {},
      req,
    );

    res.json(pdfData);
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* ==========================================================
   ADMIN — VALIDATION
   ========================================================== */

const activateRegistration = async ({
  demande,
  anemId,
  bulletinUrl,
  rechercheActif,
  isWorking,
  companyId,
  adminUserId,
  publicMessage,
  req,
}) => {
  const previousStatus = demande.status;

  demande.status = "registered";
  demande.verifiedAnemId = anemId;
  demande.verifiedAt = new Date();
  demande.verifiedBy = adminUserId;
  if (bulletinUrl) demande.bulletinUrl = bulletinUrl;

  const lastHistory = demande.anemIdHistory[demande.anemIdHistory.length - 1];
  if (lastHistory && lastHistory.status === "pending") {
    lastHistory.status = "approved";
    lastHistory.reviewedBy = adminUserId;
    lastHistory.reviewedAt = new Date();
    if (publicMessage) lastHistory.adminComment = publicMessage;
  }

  // FIX #4 — le message de l'admin est toujours publié et visible côté candidat
  demande.adminNotes.push({
    content:
      (publicMessage && publicMessage.trim()) ||
      `Inscription ANEM validée. Votre identifiant ANEM : ${anemId}`,
    createdBy: adminUserId,
    isPublic: true,
  });

  demande.addAuditEntry(
    "status_changed",
    adminUserId,
    { previousValue: previousStatus, newValue: "registered", anemId },
    req,
  );
  await demande.save();

  const candidate = await Candidate.findById(demande.candidateId);
  if (!candidate) return { candidate: null };

  candidate.anem.status = "registered";
  candidate.anem.anemId = anemId;
  candidate.anem.registeredAt = new Date();
  candidate.anem.registrationId = demande._id;
  candidate.anem.lastStatusUpdate = new Date();
  if (bulletinUrl) candidate.anem.bulletinUrl = bulletinUrl;

  if (demande.step1?.dateNaissance) {
    candidate.anem.officialDateOfBirth = demande.step1.dateNaissance;
    candidate.dateOfBirth = demande.step1.dateNaissance;
  } else if (candidate.dateOfBirth) {
    candidate.anem.officialDateOfBirth = candidate.dateOfBirth;
  }
  if (demande.step1?.nom) {
    candidate.anem.officialNom =
      `${demande.step1.prenom || ""} ${demande.step1.nom}`.trim();
  }
  candidate.dateOfBirthLocked = true;

  if (isWorking === true) {
    let companyName;
    if (companyId) {
      const company = await Company.findById(companyId).select("name");
      companyName = company?.name;
    }
    setEmployment(candidate, {
      companyId: companyId || undefined,
      companyNameSnapshot: companyName,
    });
  }

  const targetRecherche =
    rechercheActif === undefined ? true : !!rechercheActif;
  await applyRechercheActifChange(candidate, {
    newValue: targetRecherche,
    reason: "Mise à jour ANEM",
    performedBy: adminUserId,
    notifyCandidate: false,
  });

  await candidate.save();

  await Notification.create({
    userId: demande.userId,
    message: `Félicitations ! Votre inscription ANEM est validée (ID : ${anemId}).${
      publicMessage ? ` Message de l'administration : ${publicMessage}` : ""
    }${
      targetRecherche
        ? " Vous pouvez désormais postuler aux offres."
        : " Votre statut de recherche est actuellement inactif."
    }`,
    type: "validation",
    meta: { category: "anem" },
  });

  broadcast(demande, { registered: true, anemId });

  return { candidate };
};

export const approveCandidateAnemId = async (req, res) => {
  try {
    const { demandeId } = req.params;
    const { comment, rechercheActif, isWorking, companyId } = req.body;

    const demande = await CandidateAnemRegistration.findById(demandeId);
    if (!demande) return res.status(404).json({ msg: "Demande introuvable" });

    if (demande.status !== "pending_verification") {
      return res.status(400).json({
        msg: "Seuls les IDs en attente de vérification peuvent être approuvés",
        currentStatus: demande.status,
      });
    }

    const bulletinUrl = req.file
      ? await saveOneFile(req.file, "documents")
      : undefined;

    await activateRegistration({
      demande,
      anemId: demande.declaredAnemId,
      bulletinUrl,
      rechercheActif:
        rechercheActif === undefined
          ? undefined
          : rechercheActif === "false"
            ? false
            : !!rechercheActif,
      isWorking: isWorking === "true" || isWorking === true,
      companyId: companyId || undefined,
      adminUserId: req.user.id,
      publicMessage: comment,
      req,
    });

    await logAdminAction(
      req.user.id,
      "candidate_anem_id_approved",
      { type: "candidate_anem_registration", id: demande._id },
      { anemId: demande.verifiedAnemId },
      req,
    );

    res.json({
      msg: "ID ANEM approuvé avec succès",
      status: "registered",
      anemId: demande.verifiedAnemId,
    });
  } catch (err) {
    console.error("approveCandidateAnemId error:", err);
    res.status(500).json({ msg: err.message });
  }
};

export const markCandidateRegistered = async (req, res) => {
  try {
    const { demandeId } = req.params;
    const { anemId, message, rechercheActif, isWorking, companyId } = req.body;

    if (!anemId || anemId.trim().length < 3) {
      return res.status(400).json({ msg: "ID ANEM valide requis" });
    }

    const demande = await CandidateAnemRegistration.findById(demandeId);
    if (!demande) return res.status(404).json({ msg: "Demande introuvable" });

    if (!["pending", "in_progress"].includes(demande.status)) {
      return res.status(400).json({
        msg: "Seules les demandes en attente ou en cours peuvent être marquées comme enregistrées",
        currentStatus: demande.status,
      });
    }

    let bulletinUrl;
    if (req.file) {
      bulletinUrl = await saveOneFile(req.file, "documents");
    } else if (
      demande.registrationType === "site_registration" &&
      !demande.bulletinUrl
    ) {
      return res.status(400).json({
        msg: "Le bulletin ANEM est obligatoire pour valider une inscription faite via le site.",
        code: "BULLETIN_REQUIRED",
      });
    }

    await activateRegistration({
      demande,
      anemId: anemId.trim().toUpperCase(),
      bulletinUrl,
      rechercheActif:
        rechercheActif === undefined
          ? undefined
          : rechercheActif === "false"
            ? false
            : !!rechercheActif,
      isWorking: isWorking === "true" || isWorking === true,
      companyId: companyId || undefined,
      adminUserId: req.user.id,
      publicMessage: message,
      req,
    });

    await logAdminAction(
      req.user.id,
      "candidate_anem_registration_success",
      { type: "candidate_anem_registration", id: demande._id },
      { anemId: demande.verifiedAnemId },
      req,
    );

    res.json({
      msg: "Inscription ANEM enregistrée avec succès",
      status: "registered",
      anemId: demande.verifiedAnemId,
    });
  } catch (err) {
    console.error("markCandidateRegistered error:", err);
    res.status(500).json({ msg: err.message });
  }
};

export const rejectCandidateAnemId = async (req, res) => {
  try {
    const { demandeId } = req.params;
    const { reason, publicMessage, correctAge, correctedDateOfBirth } =
      req.body;

    if (!reason || reason.trim().length === 0) {
      return res.status(400).json({ msg: "Raison de rejet requise" });
    }

    const demande = await CandidateAnemRegistration.findById(demandeId);
    if (!demande) return res.status(404).json({ msg: "Demande introuvable" });

    if (
      !["pending_verification", "pending", "in_progress"].includes(
        demande.status,
      )
    ) {
      return res.status(400).json({
        msg: "Cette demande ne peut pas être rejetée dans son état actuel",
        currentStatus: demande.status,
      });
    }

    const previousStatus = demande.status;
    demande.status = "rejected";
    demande.rejectionReason = reason;

    const lastHistory = demande.anemIdHistory[demande.anemIdHistory.length - 1];
    if (lastHistory && lastHistory.status === "pending") {
      lastHistory.status = "rejected";
      lastHistory.reviewedBy = req.user.id;
      lastHistory.reviewedAt = new Date();
      lastHistory.rejectionReason = reason;
    }

    demande.adminNotes.push({
      content: publicMessage || `Demande ANEM rejetée : ${reason}`,
      createdBy: req.user.id,
      isPublic: true,
    });
    demande.addAuditEntry(
      "status_changed",
      req.user.id,
      { previousValue: previousStatus, newValue: "rejected" },
      req,
    );

    const candidate = await Candidate.findById(demande.candidateId);

    let ageOutcome = null;
    const shouldCorrect = correctAge === true || correctAge === "true";

    if (shouldCorrect && correctedDateOfBirth && candidate) {
      const dob = new Date(correctedDateOfBirth);
      if (isNaN(dob.getTime()) || dob > new Date()) {
        return res
          .status(400)
          .json({ msg: "Date de naissance corrigée invalide." });
      }

      demande.ageCorrection = {
        applied: true,
        correctedDateOfBirth: dob,
        correctedBy: req.user.id,
        correctedAt: new Date(),
      };

      candidate.dateOfBirth = dob;
      candidate.anem.officialDateOfBirth = dob;
      candidate.dateOfBirthLocked = true;

      const { minAge, seniorThreshold, blockedAge } =
        await getCandidateAgeSettings();
      const age = computeAge(dob);

      if (age < minAge) {
        await lockUnderageCandidate(candidate, {
          performedBy: req.user.id,
          minAgeReachedAt: getMinAgeReachedAt(dob, minAge),
        });
        candidate.anem.status = "rejected";
        ageOutcome = "underage_locked";
      } else if (age >= blockedAge) {
        candidate.ageStatus = "blocked";
        ageOutcome = "blocked";
      } else if (age >= seniorThreshold) {
        candidate.ageStatus = "senior";
        candidate.anem.status = "not_started";
        if (!candidate.seniorPermission) candidate.seniorPermission = {};
        if (candidate.seniorPermission.status !== "granted") {
          candidate.seniorPermission.status = "not_requested";
        }
        ageOutcome = "senior";
        await Notification.create({
          userId: demande.userId,
          message:
            "Votre date de naissance a été corrigée. En raison de votre âge, une autorisation spéciale remplace désormais l'inscription ANEM.",
          type: "info",
          meta: { category: "anem" },
        });
      } else {
        candidate.ageStatus = "ok";
        candidate.anem.status = "rejected";
        ageOutcome = "ok";
      }

      await candidate.save();

      await logAdminAction(
        req.user.id,
        "candidate_age_corrected",
        { type: "candidate", id: candidate._id },
        { correctedDateOfBirth: dob, outcome: ageOutcome },
        req,
      );
    }

    await demande.save();

    if (!shouldCorrect || ageOutcome === "ok") {
      await syncCandidateAnemStatus(demande.candidateId, demande);
    }

    if (ageOutcome !== "underage_locked") {
      await Notification.create({
        userId: demande.userId,
        message: `Votre demande ANEM n'a pas pu être validée. Raison : ${reason}.${
          ageOutcome === "senior"
            ? ""
            : " Vous pouvez soumettre une nouvelle demande."
        }`,
        type: "alerte",
        meta: { category: "anem" },
      });
    }

    await logAdminAction(
      req.user.id,
      "candidate_anem_id_rejected",
      { type: "candidate_anem_registration", id: demande._id },
      { reason, rejectedId: demande.declaredAnemId, ageOutcome },
      req,
    );
    broadcast(demande, { rejected: true });

    res.json({ msg: "Demande ANEM rejetée", status: "rejected", ageOutcome });
  } catch (err) {
    console.error("rejectCandidateAnemId error:", err);
    res.status(500).json({ msg: err.message });
  }
};

export const markCandidateAnemFailed = async (req, res) => {
  try {
    const { demandeId } = req.params;
    const { reason, publicMessage } = req.body;

    if (!reason || reason.trim().length === 0) {
      return res.status(400).json({ msg: "Raison de l'échec requise" });
    }

    const demande = await CandidateAnemRegistration.findById(demandeId);
    if (!demande) return res.status(404).json({ msg: "Demande introuvable" });

    if (!["pending", "in_progress"].includes(demande.status)) {
      return res.status(400).json({
        msg: "Seules les demandes en attente ou en cours peuvent être marquées comme échouées",
        currentStatus: demande.status,
      });
    }

    const previousStatus = demande.status;
    demande.status = "failed";
    demande.failureReason = reason;
    demande.adminNotes.push({
      content: publicMessage || `Inscription échouée : ${reason}`,
      createdBy: req.user.id,
      isPublic: true,
    });
    demande.addAuditEntry(
      "status_changed",
      req.user.id,
      { previousValue: previousStatus, newValue: "failed" },
      req,
    );
    await demande.save();
    await syncCandidateAnemStatus(demande.candidateId, demande);

    await Notification.create({
      userId: demande.userId,
      message: `Nous n'avons pas pu finaliser votre inscription ANEM. Raison : ${reason}. Vous pouvez réessayer.`,
      type: "alerte",
      meta: { category: "anem" },
    });

    await logAdminAction(
      req.user.id,
      "candidate_anem_registration_failed",
      { type: "candidate_anem_registration", id: demande._id },
      { reason },
      req,
    );
    broadcast(demande, { failed: true });

    res.json({ msg: "Inscription marquée comme échouée", status: "failed" });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* FIX #8 — demande de correction ciblée */
export const requestCandidateAnemCorrection = async (req, res) => {
  try {
    const { demandeId } = req.params;
    const { fields, message } = req.body;

    if (!Array.isArray(fields) || fields.length === 0) {
      return res
        .status(400)
        .json({ msg: "Sélectionnez au moins un champ à corriger." });
    }

    // Le message est facultatif
    const cleanMessage = (message || "").trim();

    const invalid = fields.filter((f) => !FIELD_LABELS[f]);
    if (invalid.length > 0) {
      return res
        .status(400)
        .json({ msg: `Champ(s) inconnu(s) : ${invalid.join(", ")}` });
    }

    const demande = await CandidateAnemRegistration.findById(demandeId);
    if (!demande) return res.status(404).json({ msg: "Demande introuvable" });

    // Les identifiants ANEM déclarés se traitent uniquement par
    // approbation ou rejet — aucune correction possible.
    if (demande.registrationType === "self_declared") {
      return res.status(400).json({
        msg: "Cette demande est un identifiant ANEM déclaré : approuvez-le ou rejetez-le, la correction n'est pas applicable.",
        code: "CORRECTION_NOT_ALLOWED",
      });
    }

    if (
      !["pending", "pending_verification", "in_progress"].includes(
        demande.status,
      )
    ) {
      return res.status(400).json({
        msg: "Impossible de demander une correction dans l'état actuel.",
        currentStatus: demande.status,
      });
    }

    const previousStatus = demande.status;
    demande.status = "pending_correction";
    demande.correctionRequest = {
      fields,
      message: cleanMessage || undefined,
      requestedBy: req.user.id,
      requestedAt: new Date(),
      resolvedAt: undefined,
    };
    demande.adminNotes.push({
      content: `Correction demandée (${fields.map(labelOf).join(", ")})${
        cleanMessage ? ` : ${cleanMessage}` : ""
      }`,
      createdBy: req.user.id,
      isPublic: true,
    });
    demande.addAuditEntry(
      "status_changed",
      req.user.id,
      { previousValue: previousStatus, newValue: "pending_correction", fields },
      req,
    );
    await demande.save();
    await syncCandidateAnemStatus(demande.candidateId, demande);

    await Notification.create({
      userId: demande.userId,
      message: `Des corrections sont demandées sur votre demande ANEM : ${fields
        .map(labelOf)
        .join(", ")}.`,
      type: "alerte",
      meta: { category: "anem" },
    });

    await logAdminAction(
      req.user.id,
      "candidate_anem_correction_requested",
      { type: "candidate_anem_registration", id: demande._id },
      { fields, message: cleanMessage },
      req,
    );
    broadcast(demande, { correctionRequested: true });

    res.json({
      msg: "Demande de correction envoyée.",
      status: "pending_correction",
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const addCandidateAnemAdminNote = async (req, res) => {
  try {
    const { demandeId } = req.params;
    const { note, isPublic = false } = req.body;

    if (!note || note.trim().length === 0) {
      return res.status(400).json({ msg: "Note requise" });
    }

    const demande = await CandidateAnemRegistration.findById(demandeId);
    if (!demande) return res.status(404).json({ msg: "Demande introuvable" });

    demande.adminNotes.push({
      content: note.trim(),
      createdBy: req.user.id,
      isPublic,
    });
    demande.addAuditEntry(
      "note_added",
      req.user.id,
      { newValue: { note, isPublic } },
      req,
    );
    await demande.save();

    if (isPublic) {
      await Notification.create({
        userId: demande.userId,
        message: `Mise à jour concernant votre demande ANEM : ${note.substring(0, 100)}${
          note.length > 100 ? "..." : ""
        }`,
        type: "info",
        meta: { category: "anem" },
      });
    }

    await logAdminAction(
      req.user.id,
      "candidate_anem_note_added",
      { type: "candidate_anem_registration", id: demande._id },
      { isPublic },
      req,
    );
    broadcast(demande, { noteAdded: true });

    const user = await User.findById(req.user.id).select("nom");
    res.json({
      msg: "Note ajoutée",
      note: {
        content: note.trim(),
        createdAt: new Date(),
        createdBy: { nom: user.nom },
        isPublic,
      },
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* NOUVEAU — suppression d'une demande archivée (nettoyage d'historique) */
export const deleteCandidateDemande = async (req, res) => {
  try {
    const { demandeId } = req.params;
    const demande = await CandidateAnemRegistration.findById(demandeId);
    if (!demande) return res.status(404).json({ msg: "Demande introuvable" });

    if (!["failed", "rejected"].includes(demande.status)) {
      return res.status(400).json({
        msg: "Seules les demandes échouées ou rejetées peuvent être supprimées de l'historique.",
        currentStatus: demande.status,
      });
    }

    const candidateId = demande.candidateId;
    const userId = demande.userId;

    await CandidateAnemRegistration.deleteOne({ _id: demande._id });

    // On remet le candidat à zéro pour qu'il puisse recommencer proprement
    await Candidate.findByIdAndUpdate(candidateId, {
      $set: {
        "anem.status": "not_started",
        "anem.lastStatusUpdate": new Date(),
      },
      $unset: { "anem.registrationId": 1 },
    });

    await logAdminAction(
      req.user.id,
      "candidate_anem_note_added",
      { type: "candidate_anem_registration", id: demandeId },
      { action: "history_deleted" },
      req,
    );

    emitCandidateAnemUpdate(userId, { deleted: true });
    emitCandidateAnemAdminUpdate({ deleted: true, registrationId: demandeId });

    res.json({ msg: "Demande supprimée de l'historique." });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* ==========================================================
   ADMIN — SENIOR
   ========================================================== */

export const getSeniorPermissionRequests = async (req, res) => {
  try {
    const { status = "pending", page = 1, limit = 20, search } = req.query;
    const skip = (page - 1) * limit;

    const query = { ageStatus: "senior" };
    if (status !== "all") query["seniorPermission.status"] = status;

    if (search) {
      const rx = { $regex: search.trim(), $options: "i" };
      const users = await User.find({
        $or: [{ nom: rx }, { email: rx }],
      }).select("_id");
      query.userId = { $in: users.map((u) => u._id) };
    }

    const [items, total, counts] = await Promise.all([
      Candidate.find(query)
        .sort({ "seniorPermission.submittedAt": -1 })
        .skip(skip)
        .limit(parseInt(limit))
        .populate("userId", "nom email")
        .select(
          "userId telephone profilePicture dateOfBirth ageStatus rechercheActif isWorking employment seniorPermission anem",
        )
        .lean(),
      Candidate.countDocuments(query),
      Candidate.aggregate([
        { $match: { ageStatus: "senior" } },
        { $group: { _id: "$seniorPermission.status", count: { $sum: 1 } } },
      ]),
    ]);

    const countsMap = {};
    counts.forEach((c) => (countsMap[c._id || "not_requested"] = c.count));

    res.json({
      data: items.map((c) => ({
        candidateId: c._id,
        nom: c.userId?.nom,
        email: c.userId?.email,
        telephone: c.telephone,
        profilePicture: c.profilePicture,
        age: c.dateOfBirth ? Math.floor(computeAge(c.dateOfBirth)) : null,
        dateOfBirth: c.dateOfBirth,
        rechercheActif: c.rechercheActif,
        isWorking: c.isWorking,
        employment: c.employment || null,
        seniorPermission: c.seniorPermission || { status: "not_requested" },
        historicalAnem: {
          anemId: c.anem?.anemId || null,
          bulletinUrl: c.anem?.bulletinUrl || null,
          archivedBySeniority: !!c.anem?.archivedBySeniority,
        },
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

export const grantSeniorPermission = async (req, res) => {
  try {
    const { candidateId } = req.params;
    const { rechercheActif, isWorking, companyId, message } = req.body;

    const candidate = await Candidate.findById(candidateId);
    if (!candidate)
      return res.status(404).json({ msg: "Candidat introuvable" });
    if (candidate.ageStatus !== "senior") {
      return res
        .status(400)
        .json({ msg: "Ce candidat n'est pas concerné par cette procédure." });
    }

    candidate.seniorPermission.status = "granted";
    candidate.seniorPermission.grantedAt = new Date();
    candidate.seniorPermission.grantedBy = req.user.id;
    candidate.seniorPermission.rejectionReason = undefined;
    candidate.seniorPermission.correctionRequestedFields = [];
    candidate.seniorPermission.correctionMessage = undefined;
    candidate.seniorPermission.autoGranted = false;

    if (isWorking === true || isWorking === "true") {
      let companyName;
      if (companyId) {
        const company = await Company.findById(companyId).select("name");
        companyName = company?.name;
      }
      setEmployment(candidate, {
        companyId: companyId || undefined,
        companyNameSnapshot: companyName,
      });
    }

    const targetRecherche =
      rechercheActif === undefined ? true : !!rechercheActif;
    await applyRechercheActifChange(candidate, {
      newValue: targetRecherche,
      reason: "Autorisation spéciale accordée",
      performedBy: req.user.id,
      notifyCandidate: false,
    });

    await candidate.save();

    await Notification.create({
      userId: candidate.userId,
      message:
        message ||
        `Votre autorisation de postuler a été accordée.${
          targetRecherche ? " Vous pouvez désormais postuler aux offres." : ""
        }`,
      type: "validation",
      meta: { category: "anem" },
    });

    await logAdminAction(
      req.user.id,
      "senior_permission_granted",
      { type: "candidate", id: candidate._id },
      { rechercheActif: targetRecherche, isWorking: candidate.isWorking },
      req,
    );

    emitCandidateAnemUpdate(candidate.userId, { seniorStatus: "granted" });
    emitCandidateAnemAdminUpdate({ seniorStatus: "granted" });

    res.json({ msg: "Autorisation accordée", status: "granted" });
  } catch (err) {
    console.error("grantSeniorPermission error:", err);
    res.status(500).json({ msg: err.message });
  }
};

export const rejectSeniorPermission = async (req, res) => {
  try {
    const { candidateId } = req.params;
    const { reason } = req.body;

    if (!reason || reason.trim().length === 0) {
      return res.status(400).json({ msg: "Raison de refus requise" });
    }

    const candidate = await Candidate.findById(candidateId);
    if (!candidate)
      return res.status(404).json({ msg: "Candidat introuvable" });

    candidate.seniorPermission.status = "rejected";
    candidate.seniorPermission.rejectionReason = reason.trim();
    candidate.seniorPermission.correctionRequestedFields = [];
    candidate.seniorPermission.correctionMessage = undefined;
    await candidate.save();

    await Notification.create({
      userId: candidate.userId,
      message: `Votre demande d'autorisation a été refusée. Raison : ${reason.trim()}`,
      type: "alerte",
      meta: { category: "anem" },
    });

    await logAdminAction(
      req.user.id,
      "senior_permission_rejected",
      { type: "candidate", id: candidate._id },
      { reason },
      req,
    );

    emitCandidateAnemUpdate(candidate.userId, { seniorStatus: "rejected" });
    emitCandidateAnemAdminUpdate({ seniorStatus: "rejected" });

    res.json({ msg: "Demande refusée", status: "rejected" });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const requestSeniorPermissionCorrection = async (req, res) => {
  try {
    const { candidateId } = req.params;
    const { fields, message } = req.body;

    if (!Array.isArray(fields) || fields.length === 0) {
      return res
        .status(400)
        .json({ msg: "Sélectionnez au moins un document à corriger." });
    }
    if (!message || message.trim().length === 0) {
      return res.status(400).json({ msg: "Un message explicatif est requis." });
    }

    const candidate = await Candidate.findById(candidateId);
    if (!candidate)
      return res.status(404).json({ msg: "Candidat introuvable" });

    if (!candidate.seniorPermission) candidate.seniorPermission = {};
    candidate.seniorPermission.status = "correction_requested";
    candidate.seniorPermission.correctionRequestedFields = fields;
    candidate.seniorPermission.correctionMessage = message.trim();
    candidate.seniorPermission.correctionRequestedAt = new Date();
    await candidate.save();

    await Notification.create({
      userId: candidate.userId,
      message: `Des corrections sont demandées sur votre demande d'autorisation : ${message
        .trim()
        .substring(0, 120)}`,
      type: "alerte",
      meta: { category: "anem" },
    });

    await logAdminAction(
      req.user.id,
      "senior_permission_correction_requested",
      { type: "candidate", id: candidate._id },
      { fields, message },
      req,
    );

    emitCandidateAnemUpdate(candidate.userId, {
      seniorStatus: "correction_requested",
    });
    emitCandidateAnemAdminUpdate({ seniorStatus: "correction_requested" });

    res.json({
      msg: "Demande de correction envoyée.",
      status: "correction_requested",
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* ==========================================================
   ADMIN — STATISTIQUES / COMPTEURS
   ========================================================== */

export const getCandidateAnemStats = async (req, res) => {
  try {
    const now = new Date();
    const thirtyDaysAgo = new Date(now - 30 * 24 * 60 * 60 * 1000);
    const sevenDaysAgo = new Date(now - 7 * 24 * 60 * 60 * 1000);

    const [
      statusCounts,
      typeStatusCounts,
      newThisWeek,
      newThisMonth,
      pendingOld,
      processingTimes,
      seniorCounts,
      correctionsResubmitted,
    ] = await Promise.all([
      CandidateAnemRegistration.aggregate([
        { $match: { status: { $ne: "draft" } } },
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ]),
      CandidateAnemRegistration.aggregate([
        { $match: { status: { $ne: "draft" } } },
        {
          $group: {
            _id: { type: "$registrationType", status: "$status" },
            count: { $sum: 1 },
          },
        },
      ]),
      CandidateAnemRegistration.countDocuments({
        status: { $ne: "draft" },
        createdAt: { $gte: sevenDaysAgo },
      }),
      CandidateAnemRegistration.countDocuments({
        status: { $ne: "draft" },
        createdAt: { $gte: thirtyDaysAgo },
      }),
      CandidateAnemRegistration.countDocuments({
        status: { $in: ["pending", "pending_verification"] },
        createdAt: { $lt: sevenDaysAgo },
      }),
      CandidateAnemRegistration.aggregate([
        {
          $match: {
            status: "registered",
            verifiedAt: { $exists: true },
            formSubmittedAt: { $exists: true },
          },
        },
        {
          $project: {
            processingDays: {
              $divide: [
                { $subtract: ["$verifiedAt", "$formSubmittedAt"] },
                1000 * 60 * 60 * 24,
              ],
            },
          },
        },
        {
          $group: {
            _id: null,
            avgDays: { $avg: "$processingDays" },
            count: { $sum: 1 },
          },
        },
      ]),
      Candidate.aggregate([
        { $match: { ageStatus: "senior" } },
        { $group: { _id: "$seniorPermission.status", count: { $sum: 1 } } },
      ]),
      CandidateAnemRegistration.countDocuments({
        "correctionRequest.requestedAt": { $exists: true },
        "correctionRequest.resolvedAt": { $exists: true },
        status: { $in: ["pending", "pending_verification"] },
      }),
    ]);

    const countsMap = {};
    statusCounts.forEach((s) => (countsMap[s._id] = s.count));

    const byTypeStatus = {};
    typeStatusCounts.forEach((t) => {
      byTypeStatus[`${t._id.type}:${t._id.status}`] = t.count;
    });

    const seniorMap = {};
    seniorCounts.forEach(
      (s) => (seniorMap[s._id || "not_requested"] = s.count),
    );

    const totalDemandes = Object.values(countsMap).reduce((a, b) => a + b, 0);
    const registered = countsMap["registered"] || 0;
    const successRate =
      totalDemandes > 0 ? Math.round((registered / totalDemandes) * 100) : 0;

    // Compteurs prêts à l'emploi pour les onglets du front
    const tabs = {
      nouvelles: countsMap["pending"] || 0,
      verificationId: countsMap["pending_verification"] || 0,
      corrections: countsMap["pending_correction"] || 0,
      correctionsSenior: seniorMap["correction_requested"] || 0,
      correctionsRecues: correctionsResubmitted,
      traitement: countsMap["in_progress"] || 0,
      seniors: seniorMap["pending"] || 0,
      terminees: registered,
      echecs: (countsMap["failed"] || 0) + (countsMap["rejected"] || 0),
    };
    tabs.correctionsSent = tabs.corrections + tabs.correctionsSenior;
    // Tâches réellement à traiter par un admin.
    // On n'ajoute PAS correctionsRecues : ces dossiers repassent déjà
    // en "pending" / "pending_verification" et seraient comptés deux fois.
    tabs.actionable =
      tabs.nouvelles + tabs.verificationId + tabs.traitement + tabs.seniors;

    res.json({
      overview: {
        total: totalDemandes,
        pending: tabs.nouvelles + tabs.verificationId,
        pendingCorrection: tabs.corrections,
        inProgress: tabs.traitement,
        registered,
        failed: countsMap["failed"] || 0,
        rejected: countsMap["rejected"] || 0,
      },
      tabs,
      trends: { newThisWeek, newThisMonth, pendingOlderThan7Days: pendingOld },
      byTypeStatus,
      performance: {
        successRate: `${successRate}%`,
        avgProcessingDays: processingTimes[0]?.avgDays?.toFixed(1) || "N/A",
        totalCompleted: processingTimes[0]?.count || 0,
      },
      senior: {
        pending: seniorMap["pending"] || 0,
        granted: seniorMap["granted"] || 0,
        rejected: seniorMap["rejected"] || 0,
        correctionRequested: seniorMap["correction_requested"] || 0,
        notRequested: seniorMap["not_requested"] || 0,
      },
      statusCounts: countsMap,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const getCandidateAnemNewCount = async (req, res) => {
  try {
    const [
      pending,
      pendingVerification,
      inProgress,
      unassigned,
      correctionsReceived,
      correctionsSentReg,
      correctionsSentSenior,
      seniorPending,
    ] = await Promise.all([
      CandidateAnemRegistration.countDocuments({ status: "pending" }),
      CandidateAnemRegistration.countDocuments({
        status: "pending_verification",
      }),
      CandidateAnemRegistration.countDocuments({ status: "in_progress" }),
      CandidateAnemRegistration.countDocuments({
        status: { $in: ["pending", "pending_verification"] },
        assignedTo: { $exists: false },
      }),
      CandidateAnemRegistration.countDocuments({
        "correctionRequest.resolvedAt": { $exists: true },
        status: { $in: ["pending", "pending_verification"] },
      }),
      CandidateAnemRegistration.countDocuments({
        status: "pending_correction",
      }),
      Candidate.countDocuments({
        ageStatus: "senior",
        "seniorPermission.status": "correction_requested",
      }),
      Candidate.countDocuments({
        ageStatus: "senior",
        "seniorPermission.status": "pending",
      }),
    ]);

    const actionable =
      pending + pendingVerification + inProgress + seniorPending;

    res.json({
      actionable,
      total: actionable,
      pending,
      pendingVerification,
      inProgress,
      unassigned,
      correctionsReceived,
      correctionsSent: correctionsSentReg + correctionsSentSenior,
      seniorPending,
      hasNew: actionable > 0,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};
