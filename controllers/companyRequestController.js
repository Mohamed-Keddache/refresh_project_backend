// controllers/companyRequestController.js
import Company from "../models/Company.js";
import CompanyRequest from "../models/CompanyRequest.js";
import AnemRegistration from "../models/AnemRegistration.js";
import Recruiter from "../models/Recruiter.js";
import User from "../models/User.js";
import Notification from "../models/Notification.js";
import { saveFiles } from "../services/fileService.js";
import {
  emitCompanyRequestNew,
  emitCompanyRequestAdminUpdate,
  emitCompanyRequestUpdate,
  emitCompanyRequestThread,
  getCompanyMemberUserIds,
} from "../services/companySocketEvents.js";

/* ============================================================
   HELPERS
   ============================================================ */

const TYPE_LABELS = {
  join: "Demande d'adhésion",
  create: "Demande de création d'entreprise",
  declare_anem: "Déclaration d'identifiant ANEM",
};

const publicRequest = (r) => ({
  _id: r._id,
  type: r.type,
  typeLabel: TYPE_LABELS[r.type],
  status: r.status,
  companyId: r.companyId?._id || r.companyId,
  companyName: r.companyId?.name || r.companyNameSnapshot,
  companyLogo: r.companyId?.logo,
  declaredAnemId: r.declaredAnemId,
  anemRegistrationId: r.anemRegistrationId,
  message: r.message,
  thread: (r.thread || []).map((t) => ({
    _id: t._id,
    from: t.from,
    authorName: t.authorNameSnapshot,
    content: t.content,
    attachments: t.attachments || [],
    createdAt: t.createdAt,
  })),
  hasPendingAdminRequest: r.hasPendingAdminRequest,
  lastAdminRequestAt: r.lastAdminRequestAt,
  lastRecruiterReplyAt: r.lastRecruiterReplyAt,
  decisionReason: r.decisionReason,
  resolvedAt: r.resolvedAt,
  createdAt: r.createdAt,
  timeline: typeof r.buildTimeline === "function" ? r.buildTimeline() : [],
});

const notifyAdmins = async (message, meta = {}) => {
  const admins = await User.find({ role: "admin" }).select("_id");
  await Promise.all(
    admins.map((a) =>
      Notification.create({
        userId: a._id,
        message,
        type: "info",
        meta: { category: "company_request", ...meta },
      }),
    ),
  );
};

/** Vérifie qu'aucune autre entreprise n'utilise déjà cet identifiant ANEM. */
const anemIdAlreadyUsed = async (anemId, excludeCompanyId = null) => {
  const clean = anemId.trim().toUpperCase();

  const companyQuery = { "anem.anemId": clean };
  if (excludeCompanyId) companyQuery._id = { $ne: excludeCompanyId };
  const company = await Company.findOne(companyQuery).select("name status");
  if (company) return { company };

  const reg = await AnemRegistration.findOne({
    verifiedAnemId: clean,
    ...(excludeCompanyId ? { companyId: { $ne: excludeCompanyId } } : {}),
  }).populate("companyId", "name status");
  if (reg) return { company: reg.companyId };

  const pendingDeclaration = await CompanyRequest.findOne({
    type: "declare_anem",
    declaredAnemId: clean,
    status: { $in: ["pending", "info_requested"] },
    ...(excludeCompanyId ? { companyId: { $ne: excludeCompanyId } } : {}),
  }).select("companyNameSnapshot");
  if (pendingDeclaration) {
    return {
      pending: true,
      companyName: pendingDeclaration.companyNameSnapshot,
    };
  }

  return null;
};

/* ============================================================
   LECTURE
   ============================================================ */

/** GET /api/company-requests/me */
export const getMyRequests = async (req, res) => {
  try {
    const recruiter = req.recruiter;

    const [active, history] = await Promise.all([
      CompanyRequest.findOne({
        recruiterId: recruiter._id,
        status: { $in: ["pending", "info_requested"] },
      }).populate("companyId", "name logo status anem.status"),
      CompanyRequest.find({
        recruiterId: recruiter._id,
        status: { $in: ["approved", "rejected", "cancelled"] },
      })
        .sort({ resolvedAt: -1, createdAt: -1 })
        .limit(20)
        .populate("companyId", "name logo status"),
    ]);

    res.json({
      activeRequest: active ? publicRequest(active) : null,
      history: history.map(publicRequest),
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/** GET /api/company-requests/:id */
export const getMyRequestDetail = async (req, res) => {
  try {
    const request = await CompanyRequest.findOne({
      _id: req.params.id,
      recruiterId: req.recruiter._id,
    }).populate(
      "companyId",
      "name logo status anem industry location size website description",
    );

    if (!request) return res.status(404).json({ msg: "Demande introuvable." });

    let registration = null;
    if (request.anemRegistrationId) {
      registration = await AnemRegistration.findById(request.anemRegistrationId)
        .select("-auditLog -adminNotes")
        .lean();
    }

    res.json({ request: publicRequest(request), registration });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* ============================================================
   CHEMIN A — REJOINDRE UNE ENTREPRISE
   ============================================================ */

/** POST /api/company-requests/join  { companyId, message? } */
export const submitJoinRequest = async (req, res) => {
  try {
    const recruiter = req.recruiter;
    const { companyId, message } = req.body;

    if (recruiter.companyId) {
      return res.status(400).json({
        msg: "Vous êtes déjà rattaché à une entreprise.",
        code: "ALREADY_MEMBER",
      });
    }

    const existing = await CompanyRequest.findActiveForRecruiter(recruiter._id);
    if (existing) {
      return res.status(409).json({
        msg: "Vous avez déjà une demande en cours. Annulez-la avant d'en soumettre une autre.",
        code: "ACTIVE_REQUEST_EXISTS",
        requestId: existing._id,
      });
    }

    const company = await Company.findOne({
      _id: companyId,
      ...Company.joinableFilter(),
    });
    if (!company) {
      return res.status(404).json({
        msg: "Cette entreprise n'est pas disponible. Seules les entreprises actives et enregistrées à l'ANEM peuvent être rejointes.",
        code: "COMPANY_NOT_JOINABLE",
      });
    }

    const request = new CompanyRequest({
      type: "join",
      recruiterId: recruiter._id,
      userId: req.user.id,
      companyId: company._id,
      companyNameSnapshot: company.name,
      message: message?.trim() || undefined,
      status: "pending",
    });
    request.addAudit("created", req.user.id, { type: "join" }, req);
    await request.save();

    /* Notification informative aux membres actuels */
    const user = await User.findById(req.user.id).select("nom");
    const memberIds = await getCompanyMemberUserIds(company._id);
    await Promise.all(
      memberIds.map((uid) =>
        Notification.create({
          userId: uid,
          message: `${user?.nom || "Un recruteur"} demande à rejoindre ${company.name}.`,
          type: "info",
          meta: {
            category: "company_request",
            companyId: company._id,
            companyRequestId: request._id,
          },
        }),
      ),
    );

    await notifyAdmins(
      `Nouvelle demande d'adhésion : ${user?.nom} → ${company.name}`,
      { companyId: company._id, companyRequestId: request._id },
    );
    emitCompanyRequestNew({
      _id: request._id,
      type: "join",
      companyName: company.name,
      recruiterName: user?.nom,
    });

    res.status(201).json({
      msg: "Votre demande a été transmise à l'administration.",
      request: publicRequest(request),
    });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({
        msg: "Vous avez déjà une demande en cours.",
        code: "ACTIVE_REQUEST_EXISTS",
      });
    }
    res.status(500).json({ msg: err.message });
  }
};

/* ============================================================
   CHEMIN B — BROUILLON D'ENTREPRISE
   ============================================================ */

const DRAFT_FIELDS = [
  "name",
  "logo",
  "website",
  "industry",
  "location",
  "wilaya",
  "size",
  "description",
];

/** POST /api/company-requests/draft  (crée ou met à jour le brouillon) */
export const saveCompanyDraft = async (req, res) => {
  try {
    const recruiter = req.recruiter;

    if (recruiter.companyId) {
      return res.status(400).json({
        msg: "Vous êtes déjà rattaché à une entreprise.",
        code: "ALREADY_MEMBER",
      });
    }

    let draft = await Company.findOne({
      createdByRecruiterId: recruiter._id,
      status: { $in: ["draft", "rejected"] },
    });

    const payload = {};
    for (const f of DRAFT_FIELDS) {
      if (req.body[f] !== undefined) payload[f] = req.body[f];
    }

    if (!draft && (!payload.name || !payload.name.trim())) {
      return res
        .status(400)
        .json({ msg: "Le nom de l'entreprise est obligatoire." });
    }

    if (draft) {
      const active = await CompanyRequest.findActiveForRecruiter(recruiter._id);
      if (active) {
        return res.status(409).json({
          msg: "Une demande est en cours d'examen : le brouillon est verrouillé.",
          code: "DRAFT_LOCKED",
        });
      }
      Object.assign(draft, payload);
      if (draft.status === "rejected") {
        draft.status = "draft";
        draft.rejectionReason = undefined;
        draft.rejectedAt = undefined;
      }
      await draft.save();
    } else {
      draft = await Company.create({
        ...payload,
        name: payload.name.trim(),
        status: "draft",
        createdByRecruiterId: recruiter._id,
        createdByUserId: req.user.id,
      });
    }

    /* Doublons évidents — informatif, non bloquant */
    const duplicates = await Company.findDuplicates({
      name: draft.name,
      excludeId: draft._id,
    });

    res.json({
      msg: "Brouillon enregistré.",
      company: draft,
      duplicateWarnings: duplicates.map((d) => ({
        _id: d._id,
        name: d.name,
        status: d.status,
        anemStatus: d.anem?.status,
        joinable: d.status === "active" && d.anem?.status === "registered",
      })),
    });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({
        msg: "Une entreprise publique porte déjà ce nom. Demandez plutôt à la rejoindre.",
        code: "DUPLICATE_COMPANY_NAME",
      });
    }
    res.status(500).json({ msg: err.message });
  }
};

/** DELETE /api/company-requests/draft */
export const deleteCompanyDraft = async (req, res) => {
  try {
    const recruiter = req.recruiter;

    const active = await CompanyRequest.findActiveForRecruiter(recruiter._id);
    if (active) {
      return res.status(409).json({
        msg: "Annulez d'abord votre demande en cours.",
        code: "ACTIVE_REQUEST_EXISTS",
      });
    }

    const draft = await Company.findOne({
      createdByRecruiterId: recruiter._id,
      status: { $in: ["draft", "rejected"] },
    });
    if (!draft) return res.status(404).json({ msg: "Aucun brouillon." });

    await AnemRegistration.deleteMany({ companyId: draft._id });
    await Company.deleteOne({ _id: draft._id });

    res.json({ msg: "Brouillon supprimé." });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* ============================================================
   CHEMIN B2 — DÉCLARER UN IDENTIFIANT ANEM EXISTANT
   ============================================================ */

/** POST /api/company-requests/declare-anem  { anemId, message? } */
export const submitDeclareAnemRequest = async (req, res) => {
  try {
    const recruiter = req.recruiter;
    const { anemId, message } = req.body;

    if (recruiter.companyId) {
      return res.status(400).json({
        msg: "Vous êtes déjà rattaché à une entreprise.",
        code: "ALREADY_MEMBER",
      });
    }
    if (!anemId || anemId.trim().length < 3) {
      return res
        .status(400)
        .json({ msg: "Veuillez saisir un identifiant ANEM valide." });
    }

    const existing = await CompanyRequest.findActiveForRecruiter(recruiter._id);
    if (existing) {
      return res.status(409).json({
        msg: "Vous avez déjà une demande en cours.",
        code: "ACTIVE_REQUEST_EXISTS",
        requestId: existing._id,
      });
    }

    const draft = await Company.findOne({
      createdByRecruiterId: recruiter._id,
      status: { $in: ["draft", "rejected"] },
    });
    if (!draft) {
      return res.status(400).json({
        msg: "Créez d'abord le profil de votre entreprise.",
        code: "NO_DRAFT_COMPANY",
      });
    }

    const used = await anemIdAlreadyUsed(anemId, draft._id);
    if (used) {
      return res.status(409).json({
        msg: used.pending
          ? `Cet identifiant ANEM fait déjà l'objet d'une demande pour « ${used.companyName} ».`
          : `Cet identifiant ANEM est déjà utilisé par « ${used.company?.name} » sur la plateforme. Demandez plutôt à rejoindre cette entreprise.`,
        code: "ANEM_ID_ALREADY_USED",
        existingCompanyId: used.company?._id,
      });
    }

    draft.anem.declaredAnemId = anemId.trim().toUpperCase();
    draft.anem.declaredAt = new Date();
    draft.anem.status = "pending_verification";
    draft.status = "pending";
    await draft.save();

    const request = new CompanyRequest({
      type: "declare_anem",
      recruiterId: recruiter._id,
      userId: req.user.id,
      companyId: draft._id,
      companyNameSnapshot: draft.name,
      declaredAnemId: draft.anem.declaredAnemId,
      message: message?.trim() || undefined,
      status: "pending",
    });
    request.addAudit(
      "created",
      req.user.id,
      { type: "declare_anem", anemId: draft.anem.declaredAnemId },
      req,
    );
    await request.save();

    const user = await User.findById(req.user.id).select("nom");
    await notifyAdmins(
      `Déclaration d'identifiant ANEM à vérifier : ${draft.name} (${draft.anem.declaredAnemId}) — ${user?.nom}`,
      { companyId: draft._id, companyRequestId: request._id },
    );
    emitCompanyRequestNew({
      _id: request._id,
      type: "declare_anem",
      companyName: draft.name,
      declaredAnemId: draft.anem.declaredAnemId,
      recruiterName: user?.nom,
    });

    res.status(201).json({
      msg: "Votre déclaration a été transmise à l'administration.",
      request: publicRequest(request),
    });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({
        msg: "Conflit : identifiant ANEM déjà utilisé ou demande déjà en cours.",
        code: "CONFLICT",
      });
    }
    res.status(500).json({ msg: err.message });
  }
};

/* ============================================================
   FIL D'ÉCHANGE & ANNULATION
   ============================================================ */

/** POST /api/company-requests/:id/reply  (multipart : content + documents[]) */
export const replyToRequest = async (req, res) => {
  try {
    const request = await CompanyRequest.findOne({
      _id: req.params.id,
      recruiterId: req.recruiter._id,
    });
    if (!request) return res.status(404).json({ msg: "Demande introuvable." });
    if (!request.isActive()) {
      return res.status(400).json({ msg: "Cette demande est clôturée." });
    }

    const { content } = req.body;
    const attachments = await saveFiles(req.files, "documents");

    if ((!content || !content.trim()) && attachments.length === 0) {
      return res
        .status(400)
        .json({ msg: "Écrivez un message ou joignez un document." });
    }

    const user = await User.findById(req.user.id).select("nom");
    request.addRecruiterReply({
      content: content?.trim() || "(document joint)",
      attachments,
      userId: req.user.id,
      userName: user?.nom,
    });
    request.addAudit("recruiter_replied", req.user.id, {}, req);
    await request.save();

    await notifyAdmins(
      `Réponse de ${user?.nom} sur une ${TYPE_LABELS[request.type].toLowerCase()} (${request.companyNameSnapshot}).`,
      { companyId: request.companyId, companyRequestId: request._id },
    );

    const payload = publicRequest(request);
    emitCompanyRequestAdminUpdate(payload);
    emitCompanyRequestThread(req.user.id, payload);

    res.json({ msg: "Réponse envoyée.", request: payload });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/** DELETE /api/company-requests/:id  (annulation par le recruteur) */
export const cancelMyRequest = async (req, res) => {
  try {
    const request = await CompanyRequest.findOne({
      _id: req.params.id,
      recruiterId: req.recruiter._id,
    });
    if (!request) return res.status(404).json({ msg: "Demande introuvable." });
    if (!request.isActive()) {
      return res.status(400).json({ msg: "Cette demande est déjà clôturée." });
    }

    request.status = "cancelled";
    request.resolvedAt = new Date();
    request.hasPendingAdminRequest = false;
    request.addAudit("cancelled", req.user.id, {}, req);
    await request.save();

    /* Le brouillon repasse en édition pour les chemins create / declare */
    if (["create", "declare_anem"].includes(request.type)) {
      const company = await Company.findById(request.companyId);
      if (company && company.status === "pending") {
        company.status = "draft";
        if (request.type === "declare_anem") {
          company.anem.status = "not_started";
          company.anem.declaredAnemId = undefined;
          company.anem.declaredAt = undefined;
        } else {
          company.anem.status = "draft";
        }
        await company.save();
      }
    }

    const payload = publicRequest(request);
    emitCompanyRequestAdminUpdate(payload);
    emitCompanyRequestUpdate(req.user.id, payload);

    res.json({ msg: "Demande annulée.", request: payload });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export default {
  getMyRequests,
  getMyRequestDetail,
  submitJoinRequest,
  saveCompanyDraft,
  deleteCompanyDraft,
  submitDeclareAnemRequest,
  replyToRequest,
  cancelMyRequest,
};
