// controllers/adminCompanyRequestController.js
import CompanyRequest from "../models/CompanyRequest.js";
import Company from "../models/Company.js";
import Recruiter from "../models/Recruiter.js";
import AnemRegistration from "../models/AnemRegistration.js";
import User from "../models/User.js";
import Notification from "../models/Notification.js";
import { logAdminAction } from "../models/AdminLog.js";
import { saveFiles } from "../services/fileService.js";
import {
  activateCompanyAndAttach,
  markCompanyAnemRegistered,
} from "../services/companyLifecycle.js";
import {
  emitCompanyRequestUpdate,
  emitCompanyRequestAdminUpdate,
  emitCompanyRequestThread,
  emitCompanyMembershipChanged,
  emitAdminBadgeRefresh,
  getCompanyMemberUserIds,
} from "../services/companySocketEvents.js";

const TYPE_LABELS = {
  join: "Demande d'adhésion",
  create: "Demande de création d'entreprise",
  declare_anem: "Déclaration d'identifiant ANEM",
};

const LOG_ACTIONS = {
  join: {
    approved: "company_join_request_approved",
    rejected: "company_join_request_rejected",
    info: "company_join_request_info_requested",
  },
  create: {
    approved: "company_create_request_approved",
    rejected: "company_create_request_rejected",
    info: "company_create_request_info_requested",
  },
  declare_anem: {
    approved: "company_anem_declaration_approved",
    rejected: "company_anem_declaration_rejected",
    info: "company_anem_declaration_info_requested",
  },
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
  duplicateFlags: r.duplicateFlags || [],
  decisionReason: r.decisionReason,
  resolvedAt: r.resolvedAt,
  createdAt: r.createdAt,
  timeline: typeof r.buildTimeline === "function" ? r.buildTimeline() : [],
});

/* ============================================================
   LECTURE
   ============================================================ */

/** GET /api/admin/company-requests/counts */
export const getCounts = async (req, res) => {
  try {
    const [join, create, declare, awaitingAdmin] = await Promise.all([
      CompanyRequest.countDocuments({
        type: "join",
        status: { $in: ["pending", "info_requested"] },
      }),
      CompanyRequest.countDocuments({
        type: "create",
        status: { $in: ["pending", "info_requested"] },
      }),
      CompanyRequest.countDocuments({
        type: "declare_anem",
        status: { $in: ["pending", "info_requested"] },
      }),
      CompanyRequest.countDocuments({
        status: "pending",
        lastRecruiterReplyAt: { $exists: true },
      }),
    ]);

    res.json({
      join,
      create,
      declare_anem: declare,
      awaitingAdmin,
      total: join + create + declare,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/** GET /api/admin/company-requests?type=&status=&search= */
export const getRequests = async (req, res) => {
  try {
    const {
      type,
      status,
      search,
      page = 1,
      limit = 20,
      sortBy = "createdAt",
      sortOrder = "desc",
    } = req.query;

    const query = {};
    if (type && type !== "all") query.type = type;

    if (status === "active" || !status) {
      query.status = { $in: ["pending", "info_requested"] };
    } else if (status === "awaiting_admin") {
      query.status = "pending";
      query.lastRecruiterReplyAt = { $exists: true };
    } else if (status !== "all") {
      query.status = status;
    }

    if (search) {
      const rx = { $regex: search.trim(), $options: "i" };
      const [users, companies] = await Promise.all([
        User.find({ $or: [{ nom: rx }, { email: rx }] }).select("_id"),
        Company.find({ name: rx }).select("_id"),
      ]);
      query.$or = [
        { userId: { $in: users.map((u) => u._id) } },
        { companyId: { $in: companies.map((c) => c._id) } },
        { companyNameSnapshot: rx },
        { declaredAnemId: rx },
      ];
    }

    const skip = (page - 1) * limit;
    const sort = { [sortBy]: sortOrder === "desc" ? -1 : 1 };

    const [items, total] = await Promise.all([
      CompanyRequest.find(query)
        .sort(sort)
        .skip(skip)
        .limit(parseInt(limit))
        .populate("companyId", "name logo status anem")
        .populate("userId", "nom email")
        .populate("recruiterId", "position telephone wilaya")
        .lean(),
      CompanyRequest.countDocuments(query),
    ]);

    res.json({
      data: items.map((r) => ({
        _id: r._id,
        type: r.type,
        typeLabel: TYPE_LABELS[r.type],
        status: r.status,
        hasPendingAdminRequest: r.hasPendingAdminRequest,
        needsAdminAction: r.status === "pending" && !!r.lastRecruiterReplyAt,
        recruiter: {
          _id: r.recruiterId?._id,
          nom: r.userId?.nom,
          email: r.userId?.email,
          position: r.recruiterId?.position,
          telephone: r.recruiterId?.telephone,
          wilaya: r.recruiterId?.wilaya,
        },
        company: {
          _id: r.companyId?._id,
          name: r.companyId?.name || r.companyNameSnapshot,
          logo: r.companyId?.logo,
          status: r.companyId?.status,
          anemStatus: r.companyId?.anem?.status,
        },
        declaredAnemId: r.declaredAnemId,
        message: r.message,
        duplicateCount: r.duplicateFlags?.length || 0,
        threadCount: r.thread?.length || 0,
        createdAt: r.createdAt,
        resolvedAt: r.resolvedAt,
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

/** GET /api/admin/company-requests/:id */
export const getRequestDetails = async (req, res) => {
  try {
    const request = await CompanyRequest.findById(req.params.id)
      .populate("companyId")
      .populate("userId", "nom email createdAt emailVerified")
      .populate("recruiterId", "position telephone wilaya companyHistory")
      .populate("adminId", "nom");

    if (!request) return res.status(404).json({ msg: "Demande introuvable." });

    let registration = null;
    if (request.anemRegistrationId) {
      registration = await AnemRegistration.findById(request.anemRegistrationId)
        .select("-auditLog")
        .lean();
    }

    /* Membres actuels de l'entreprise ciblée (utile pour une adhésion). */
    const members = await Recruiter.find({ companyId: request.companyId?._id })
      .populate("userId", "nom email")
      .select("position joinedCompanyAt");

    res.json({
      request: publicRequest(request),
      recruiter: {
        _id: request.recruiterId?._id,
        nom: request.userId?.nom,
        email: request.userId?.email,
        emailVerified: request.userId?.emailVerified,
        position: request.recruiterId?.position,
        telephone: request.recruiterId?.telephone,
        wilaya: request.recruiterId?.wilaya,
        memberSince: request.userId?.createdAt,
        companyHistory: request.recruiterId?.companyHistory || [],
      },
      company: request.companyId || null,
      currentMembers: members.map((m) => ({
        _id: m._id,
        nom: m.userId?.nom,
        email: m.userId?.email,
        position: m.position,
        joinedAt: m.joinedCompanyAt,
      })),
      anemRegistration: registration,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* ============================================================
   ÉCHANGE : DEMANDER UNE INFORMATION / UN DOCUMENT
   ============================================================ */

/** POST /api/admin/company-requests/:id/request-info (multipart : content + documents[]) */
export const requestInfo = async (req, res) => {
  try {
    const request = await CompanyRequest.findById(req.params.id);
    if (!request) return res.status(404).json({ msg: "Demande introuvable." });
    if (!request.isActive()) {
      return res.status(400).json({ msg: "Cette demande est clôturée." });
    }

    const { content } = req.body;
    const attachments = await saveFiles(req.files, "documents");

    if ((!content || !content.trim()) && attachments.length === 0) {
      return res
        .status(400)
        .json({ msg: "Écrivez une demande ou joignez un document." });
    }

    const admin = await User.findById(req.user.id).select("nom");
    request.requestInfo({
      content: content?.trim() || "(document joint)",
      attachments,
      adminUserId: req.user.id,
      adminName: admin?.nom,
    });
    request.addAudit("info_requested", req.user.id, {}, req);
    await request.save();

    await Notification.create({
      userId: request.userId,
      message: `Action requise : l'administration vous demande une information concernant votre ${TYPE_LABELS[request.type].toLowerCase()}.`,
      type: "alerte",
      meta: {
        category: "company_request",
        companyId: request.companyId,
        companyRequestId: request._id,
      },
    });

    const payload = publicRequest(request);
    emitCompanyRequestUpdate(request.userId, payload);
    emitCompanyRequestThread(request.userId, payload);
    emitCompanyRequestAdminUpdate(payload);

    await logAdminAction(
      req.user.id,
      LOG_ACTIONS[request.type].info,
      { type: "company_request", id: request._id },
      { companyId: request.companyId },
      req,
    );

    res.json({ msg: "Demande d'information envoyée.", request: payload });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* ============================================================
   APPROUVER
   ============================================================ */

/** POST /api/admin/company-requests/:id/approve */
export const approveRequest = async (req, res) => {
  try {
    const { note } = req.body;
    const request = await CompanyRequest.findById(req.params.id);
    if (!request) return res.status(404).json({ msg: "Demande introuvable." });
    if (!request.isActive()) {
      return res.status(400).json({ msg: "Cette demande est déjà clôturée." });
    }

    const recruiter = await Recruiter.findById(request.recruiterId);
    if (!recruiter) {
      return res.status(404).json({ msg: "Recruteur introuvable." });
    }
    if (!recruiter.hasCompleteProfile()) {
      return res.status(428).json({
        msg: "Le profil professionnel du recruteur est incomplet.",
        code: "PROFILE_INCOMPLETE",
        missingFields: recruiter.missingProfileFields(),
      });
    }
    if (recruiter.companyId) {
      return res.status(409).json({
        msg: "Ce recruteur est déjà rattaché à une entreprise.",
        code: "ALREADY_MEMBER",
      });
    }

    const company = await Company.findById(request.companyId);
    if (!company) {
      return res.status(404).json({ msg: "Entreprise introuvable." });
    }
    /* Unicité du nom public : contrôlée au moment de rendre l'entreprise visible. */
    if (["create", "declare_anem"].includes(request.type)) {
      const clash = await Company.findOne({
        nameNormalized: company.name.trim().toLowerCase().replace(/\s+/g, " "),
        status: { $in: ["active", "suspended"] },
        _id: { $ne: company._id },
      }).select("name");
      if (clash) {
        return res.status(409).json({
          msg: `Une entreprise publique porte déjà le nom « ${clash.name} ». Demandez au recruteur de corriger le nom, ou orientez-le vers une demande d'adhésion.`,
          code: "DUPLICATE_COMPANY_NAME",
        });
      }
    }

    let extraMessage = "";

    /* ---------- CHEMIN A : adhésion ---------- */
    if (request.type === "join") {
      if (!company.isJoinable()) {
        return res.status(409).json({
          msg: "Cette entreprise n'est plus rejoignable (inactive ou non enregistrée à l'ANEM).",
          code: "COMPANY_NOT_JOINABLE",
        });
      }
      recruiter.attachToCompany(company._id, "joined");
      await recruiter.save();
      // Nettoyage : supprimer un éventuel brouillon d'entreprise du recruteur
      const orphanDrafts = await Company.find({
        createdByRecruiterId: recruiter._id,
        status: { $in: ["draft", "rejected"] },
        _id: { $ne: company._id },
      }).select("_id");
      if (orphanDrafts.length > 0) {
        const ids = orphanDrafts.map((d) => d._id);
        await AnemRegistration.deleteMany({ companyId: { $in: ids } });
        await Company.deleteMany({ _id: { $in: ids } });
      }

      extraMessage = " Vous pouvez dès maintenant publier des offres.";

      await emitCompanyMembershipChanged(
        company._id,
        { event: "member_joined", recruiterId: recruiter._id },
        [recruiter.userId],
      );
    }

    /* ---------- CHEMIN B1 : création + inscription ANEM ---------- */
    if (request.type === "create") {
      await activateCompanyAndAttach(company, recruiter, {
        adminUserId: req.user.id,
        via: "created",
      });

      const registration = await AnemRegistration.findById(
        request.anemRegistrationId,
      );
      if (registration) {
        registration.status = "pending";
        registration.formSubmittedAt =
          registration.formSubmittedAt || new Date();
        registration.addAuditEntry(
          "status_changed",
          req.user.id,
          { newValue: "pending", action: "queued_after_approval" },
          req,
        );
        await registration.save();

        company.anem.status = "pending";
        company.anem.registrationId = registration._id;
        await company.save();
      }
      extraMessage =
        " Votre dossier d'inscription ANEM entre en file de traitement. Vous pourrez publier des offres dès son enregistrement.";
    }

    /* ---------- CHEMIN B2 : déclaration d'identifiant ---------- */
    if (request.type === "declare_anem") {
      const clean = (request.declaredAnemId || "").trim().toUpperCase();
      if (!clean) {
        return res
          .status(400)
          .json({ msg: "Aucun identifiant ANEM déclaré sur cette demande." });
      }

      const conflict = await Company.findOne({
        "anem.anemId": clean,
        _id: { $ne: company._id },
      }).select("name");
      if (conflict) {
        return res.status(409).json({
          msg: `Cet identifiant ANEM est déjà attribué à « ${conflict.name} ».`,
          code: "ANEM_ID_ALREADY_USED",
        });
      }

      await activateCompanyAndAttach(company, recruiter, {
        adminUserId: req.user.id,
        via: "declared",
        anemRegistered: true,
        anemId: clean,
      });
      await markCompanyAnemRegistered(company, {
        anemId: clean,
        adminUserId: req.user.id,
      });
      extraMessage = " Vous pouvez dès maintenant publier des offres.";
    }

    request.status = "approved";
    request.adminId = req.user.id;
    request.decisionReason = note?.trim() || undefined;
    request.resolvedAt = new Date();
    request.hasPendingAdminRequest = false;
    request.addAudit("approved", req.user.id, { type: request.type }, req);
    await request.save();

    await Notification.create({
      userId: request.userId,
      message: `Votre ${TYPE_LABELS[request.type].toLowerCase()} pour « ${company.name} » a été approuvée.${extraMessage}`,
      type: "validation",
      meta: {
        category: "company_request",
        companyId: company._id,
        companyRequestId: request._id,
      },
    });

    const payload = publicRequest(request);
    emitCompanyRequestUpdate(request.userId, payload);
    emitCompanyRequestAdminUpdate(payload);
    emitAdminBadgeRefresh();

    await logAdminAction(
      req.user.id,
      LOG_ACTIONS[request.type].approved,
      { type: "company_request", id: request._id },
      { companyId: company._id, recruiterId: recruiter._id },
      req,
    );

    res.json({ msg: "Demande approuvée ✅", request: payload });
  } catch (err) {
    console.error("approveRequest error:", err);
    res.status(500).json({ msg: err.message });
  }
};

/* ============================================================
   REFUSER
   ============================================================ */

/** POST /api/admin/company-requests/:id/reject */
export const rejectRequest = async (req, res) => {
  try {
    const { reason } = req.body;
    if (!reason || !reason.trim()) {
      return res.status(400).json({ msg: "Un motif de refus est requis." });
    }

    const request = await CompanyRequest.findById(req.params.id);
    if (!request) return res.status(404).json({ msg: "Demande introuvable." });
    if (!request.isActive()) {
      return res.status(400).json({ msg: "Cette demande est déjà clôturée." });
    }

    request.status = "rejected";
    request.adminId = req.user.id;
    request.decisionReason = reason.trim();
    request.resolvedAt = new Date();
    request.hasPendingAdminRequest = false;
    request.addAudit("rejected", req.user.id, { reason }, req);
    await request.save();

    /* Les chemins create / declare laissent le brouillon en « refusé ». */
    if (["create", "declare_anem"].includes(request.type)) {
      const company = await Company.findById(request.companyId);
      if (company && ["pending", "draft"].includes(company.status)) {
        company.status = "rejected";
        company.rejectionReason = reason.trim();
        company.rejectedAt = new Date();
        if (request.type === "declare_anem") {
          company.anem.status = "not_started";
          company.anem.declaredAnemId = undefined;
          company.anem.declaredAt = undefined;
        }
        await company.save();
      }
    }

    await Notification.create({
      userId: request.userId,
      message: `Votre ${TYPE_LABELS[request.type].toLowerCase()} a été refusée. Motif : ${reason.trim()}`,
      type: "alerte",
      meta: {
        category: "company_request",
        companyId: request.companyId,
        companyRequestId: request._id,
      },
    });

    const payload = publicRequest(request);
    emitCompanyRequestUpdate(request.userId, payload);
    emitCompanyRequestAdminUpdate(payload);
    emitAdminBadgeRefresh();

    await logAdminAction(
      req.user.id,
      LOG_ACTIONS[request.type].rejected,
      { type: "company_request", id: request._id },
      { reason, companyId: request.companyId },
      req,
    );

    res.json({ msg: "Demande refusée.", request: payload });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export default {
  getCounts,
  getRequests,
  getRequestDetails,
  requestInfo,
  approveRequest,
  rejectRequest,
};
