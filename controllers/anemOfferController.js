import AnemOffer from "../models/AnemOffer.js";
import Offer from "../models/Offer.js";
import Recruiter from "../models/Recruiter.js";
import User from "../models/User.js";
import Company from "../models/Company.js";
import Notification from "../models/Notification.js";
import { logAdminAction } from "../models/AdminLog.js";
import SystemSettings from "../models/SystemSettings.js";
import {
  emitAnemOfferUpdate,
  emitAnemOfferAdminUpdate,
} from "../services/anemSocketEvents.js";

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const buildAnemOfferPayload = (anemOffer, offer = null) => ({
  _id: anemOffer._id,
  offerId: anemOffer.offerId,
  anemId: anemOffer.anemId,
  status: anemOffer.status,
  pdfDownloaded: anemOffer.pdfDownloaded,
  contentReviewedAt: anemOffer.contentReviewedAt,
  changesRequestedMessage: anemOffer.changesRequestedMessage,
  contentRejectionReason: anemOffer.contentRejectionReason,
  cooldownStartedAt: anemOffer.cooldownStartedAt,
  cooldownEndsAt: anemOffer.cooldownEndsAt,
  cooldownDays: anemOffer.cooldownDays,
  cooldownMs: anemOffer.cooldownMs,
  failureReason: anemOffer.failureReason,
  canCorrectAfterFailure: anemOffer.canCorrectAfterFailure,
  failedAt: anemOffer.failedAt,
  publishedAt: anemOffer.publishedAt,
  recruiterAction: anemOffer.recruiterAction,
  offerTitle: offer?.titre,
  offerActif: offer?.actif,
  offerValidationStatus: offer?.validationStatus,
  offerIsDead: offer?.isDead,
  updatedAt: new Date(),
});

const resolveDefaultCooldown = async () => {
  const defaultMs = await SystemSettings.getSetting(
    "anem_offer_cooldown_ms",
    null,
  );
  if (defaultMs !== null && defaultMs !== undefined) {
    const ms = Number(defaultMs);
    return { ms, days: Math.max(0, Math.round(ms / (24 * 60 * 60 * 1000))) };
  }
  const defaultDays = await SystemSettings.getSetting(
    "anem_offer_cooldown_days",
    21,
  );
  return {
    ms: Number(defaultDays) * 24 * 60 * 60 * 1000,
    days: Number(defaultDays),
  };
};

/**
 * Single source of truth: derive Offer.validationStatus / actif / isDead
 * from the AnemOffer pipeline status.
 */
const syncOfferFromAnem = async (anemOffer, { message } = {}) => {
  const offer = await Offer.findById(anemOffer.offerId);
  if (!offer) return null;

  switch (anemOffer.status) {
    case "pending_review":
    case "content_approved":
    case "depositing":
    case "in_cooldown":
      offer.validationStatus = "pending_review";
      offer.actif = false;
      offer.isDead = false;
      offer.changesRequestedMessage = undefined;
      break;

    case "changes_requested":
      offer.validationStatus = "changes_requested";
      offer.actif = false;
      offer.isDead = false;
      offer.changesRequestedMessage =
        message || anemOffer.changesRequestedMessage;
      break;

    case "content_rejected":
      offer.validationStatus = "rejected";
      offer.actif = false;
      offer.isDead = true;
      offer.deadReason = anemOffer.contentRejectionReason || "Contenu refusé";
      offer.rejectionReason = anemOffer.contentRejectionReason;
      break;

    case "failed":
      offer.actif = false;
      if (anemOffer.canCorrectAfterFailure) {
        offer.validationStatus = "changes_requested";
        offer.isDead = false;
        offer.changesRequestedMessage =
          message || anemOffer.changesRequestedMessage;
      } else {
        offer.validationStatus = "rejected";
        offer.isDead = true;
        offer.deadReason = anemOffer.failureReason || "Refusé par l'ANEM";
        offer.rejectionReason = anemOffer.failureReason;
      }
      break;

    case "published":
      offer.validationStatus = "approved";
      offer.actif = true;
      offer.isDead = false;
      offer.changesRequestedMessage = undefined;
      if (!offer.datePublication) offer.datePublication = new Date();
      break;

    case "deleted_by_recruiter":
      offer.actif = false;
      offer.isDeletedByRecruiter = true;
      offer.deletedByRecruiterAt = new Date();
      break;
  }

  offer.validationHistory.push({
    status: offer.validationStatus,
    message: message || `Pipeline ANEM: ${anemOffer.status}`,
    date: new Date(),
  });

  await offer.save();
  return offer;
};

const broadcast = async (anemOffer, offer) => {
  const payload = buildAnemOfferPayload(anemOffer, offer);
  const recruiter = await Recruiter.findById(anemOffer.recruiterId).select(
    "userId",
  );
  if (recruiter?.userId) {
    emitAnemOfferUpdate(recruiter.userId.toString(), payload);
  }
  emitAnemOfferAdminUpdate(payload);
  return recruiter;
};

/* ================================================================== */
/* RECRUITER SIDE                                                      */
/* ================================================================== */

export const checkAnemEligibility = async (req, res) => {
  try {
    const recruiter = await Recruiter.findOne({ userId: req.user.id });
    if (!recruiter) {
      return res.status(404).json({ msg: "Profil recruteur introuvable" });
    }

    const company = recruiter.companyId
      ? await Company.findById(recruiter.companyId)
      : null;

    res.json({
      hasCompany: !!company,
      companyId: company?._id || null,
      companyName: company?.name || null,
      companyStatus: company?.status || null,
      anemStatus: company?.anem?.status || "not_started",
      anemId: company?.anem?.anemId || null,
      isAnemRegistered: !!company?.isAnemRegistered(),
      canPublishOffers: !!company?.canPostOffers(),
      profileComplete: recruiter.hasCompleteProfile(),
      missingProfileFields: recruiter.missingProfileFields(),
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const getRecruiterAnemOffers = async (req, res) => {
  try {
    const recruiter = await Recruiter.findOne({ userId: req.user.id });
    if (!recruiter) {
      return res.status(404).json({ msg: "Profil recruteur introuvable" });
    }

    const anemOffers = await AnemOffer.find({
      recruiterId: recruiter._id,
      status: { $ne: "deleted_by_recruiter" },
    })
      .populate(
        "offerId",
        "titre actif validationStatus isDead datePublication wilaya type",
      )
      .sort({ createdAt: -1 })
      .lean();

    res.json(
      anemOffers.map((ao) => ({
        _id: ao._id,
        offerId: ao.offerId?._id,
        offerTitle: ao.offerId?.titre,
        offerActif: ao.offerId?.actif,
        offerValidationStatus: ao.offerId?.validationStatus,
        offerIsDead: ao.offerId?.isDead,
        anemId: ao.anemId,
        status: ao.status,
        pdfDownloaded: ao.pdfDownloaded,
        changesRequestedMessage: ao.changesRequestedMessage,
        contentRejectionReason: ao.contentRejectionReason,
        cooldownStartedAt: ao.cooldownStartedAt,
        cooldownEndsAt: ao.cooldownEndsAt,
        cooldownDays: ao.cooldownDays,
        cooldownMs: ao.cooldownMs,
        failureReason: ao.failureReason,
        canCorrectAfterFailure: ao.canCorrectAfterFailure,
        failedAt: ao.failedAt,
        publishedAt: ao.publishedAt,
        createdAt: ao.createdAt,
      })),
    );
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const getOfferAnemStatus = async (req, res) => {
  try {
    const { offerId } = req.params;
    const recruiter = await Recruiter.findOne({ userId: req.user.id });
    if (!recruiter) {
      return res.status(404).json({ msg: "Profil recruteur introuvable" });
    }

    const offer = await Offer.findOne({
      _id: offerId,
      recruteurId: recruiter._id,
    });
    if (!offer) return res.status(404).json({ msg: "Offre introuvable" });

    const anemOffer = await AnemOffer.findOne({ offerId });
    if (!anemOffer) return res.json({ hasAnem: false });

    res.json({
      hasAnem: true,
      anemOffer: {
        _id: anemOffer._id,
        status: anemOffer.status,
        anemId: anemOffer.anemId,
        pdfDownloaded: anemOffer.pdfDownloaded,
        changesRequestedMessage: anemOffer.changesRequestedMessage,
        contentRejectionReason: anemOffer.contentRejectionReason,
        cooldownStartedAt: anemOffer.cooldownStartedAt,
        cooldownEndsAt: anemOffer.cooldownEndsAt,
        cooldownDays: anemOffer.cooldownDays,
        cooldownMs: anemOffer.cooldownMs,
        cooldownRemaining: anemOffer.getCooldownRemaining(),
        failureReason: anemOffer.failureReason,
        canCorrectAfterFailure: anemOffer.canCorrectAfterFailure,
        failedAt: anemOffer.failedAt,
        publishedAt: anemOffer.publishedAt,
        isEditable: anemOffer.isRecruiterEditable(),
        isDeletable: anemOffer.isRecruiterDeletable(),
        createdAt: anemOffer.createdAt,
      },
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/**
 * Recruiter corrects an offer after "changes_requested" or a correctable
 * deposit failure, then resubmits it to admin review.
 */
export const recruiterCorrectAndResubmit = async (req, res) => {
  try {
    const { offerId } = req.params;
    const recruiter = await Recruiter.findOne({ userId: req.user.id });
    if (!recruiter) {
      return res.status(404).json({ msg: "Profil recruteur introuvable" });
    }

    const anemOffer = await AnemOffer.findOne({
      offerId,
      recruiterId: recruiter._id,
    });
    if (!anemOffer) {
      return res.status(404).json({ msg: "Offre introuvable" });
    }

    if (!anemOffer.isRecruiterEditable()) {
      return res.status(400).json({
        msg: "Cette offre ne peut pas être corrigée dans son état actuel.",
        currentStatus: anemOffer.status,
      });
    }

    anemOffer.status = "pending_review";
    anemOffer.correctionCount += 1;
    anemOffer.recruiterAction = "corrected_resubmitted";
    anemOffer.recruiterActionAt = new Date();
    anemOffer.changesRequestedMessage = undefined;
    anemOffer.failureReason = undefined;
    anemOffer.canCorrectAfterFailure = false;
    anemOffer.contentRejectionReason = undefined;
    anemOffer.pdfDownloaded = false;
    anemOffer.addAuditEntry("recruiter_corrected", req.user.id, {}, req);
    await anemOffer.save();

    const offer = await syncOfferFromAnem(anemOffer, {
      message: "Offre corrigée et resoumise par le recruteur",
    });

    const admins = await User.find({ role: "admin" }).select("_id");
    await Promise.all(
      admins.map((a) =>
        Notification.create({
          userId: a._id,
          message: `Offre corrigée et resoumise : "${offer?.titre}"`,
          type: "info",
          meta: { category: "offer" },
        }),
      ),
    );

    await broadcast(anemOffer, offer);

    res.json({
      msg: "Offre resoumise à l'administration ✅",
      status: anemOffer.status,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const recruiterDeleteAnemOffer = async (req, res) => {
  try {
    const { offerId } = req.params;
    const recruiter = await Recruiter.findOne({ userId: req.user.id });
    if (!recruiter) {
      return res.status(404).json({ msg: "Profil recruteur introuvable" });
    }

    const anemOffer = await AnemOffer.findOne({
      offerId,
      recruiterId: recruiter._id,
    });
    if (!anemOffer) {
      return res.status(404).json({ msg: "Offre introuvable" });
    }

    if (!anemOffer.isRecruiterDeletable()) {
      return res.status(400).json({
        msg: "Impossible de supprimer cette offre dans son état actuel",
        currentStatus: anemOffer.status,
      });
    }

    anemOffer.status = "deleted_by_recruiter";
    anemOffer.deletedByRecruiterAt = new Date();
    anemOffer.recruiterAction = "deleted";
    anemOffer.recruiterActionAt = new Date();
    anemOffer.addAuditEntry("recruiter_deleted", req.user.id, {}, req);
    await anemOffer.save();

    const offer = await syncOfferFromAnem(anemOffer, {
      message: "Offre supprimée par le recruteur",
    });

    await broadcast(anemOffer, offer);

    res.json({ msg: "Offre supprimée avec succès" });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* ================================================================== */
/* ADMIN SIDE                                                          */
/* ================================================================== */

export const getAdminAnemOffers = async (req, res) => {
  try {
    const {
      status,
      anemId,
      search,
      pdfDownloaded,
      failedSinceDays,
      dateFrom,
      dateTo,
      sortBy = "createdAt",
      sortOrder = "desc",
      page = 1,
      limit = 20,
    } = req.query;

    let query = {};

    if (status) {
      if (status === "all") {
        // no filter
      } else if (status === "content_review") {
        query.status = "pending_review";
      } else if (status === "active_pipeline") {
        query.status = {
          $in: [
            "pending_review",
            "content_approved",
            "depositing",
            "in_cooldown",
          ],
        };
      } else if (status === "needs_recruiter") {
        query.status = {
          $in: ["changes_requested", "failed", "content_rejected"],
        };
      } else {
        query.status = status;
      }
    } else {
      query.status = { $ne: "deleted_by_recruiter" };
    }

    if (anemId) query.anemId = { $regex: anemId, $options: "i" };
    if (pdfDownloaded === "true") query.pdfDownloaded = true;
    else if (pdfDownloaded === "false") query.pdfDownloaded = false;

    if (failedSinceDays && status === "failed") {
      const cutoff = new Date();
      cutoff.setDate(cutoff.getDate() - parseInt(failedSinceDays));
      query.failedAt = { $lte: cutoff };
    }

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
      const rx = { $regex: search, $options: "i" };
      const [offers, companies, users] = await Promise.all([
        Offer.find({ titre: rx }).select("_id"),
        Company.find({ name: rx }).select("_id"),
        User.find({ nom: rx }).select("_id"),
      ]);
      const recruiters = await Recruiter.find({
        userId: { $in: users.map((u) => u._id) },
      }).select("_id");

      query.$or = [
        { offerId: { $in: offers.map((o) => o._id) } },
        { companyId: { $in: companies.map((c) => c._id) } },
        { recruiterId: { $in: recruiters.map((r) => r._id) } },
        { anemId: rx },
      ];
    }

    const skip = (page - 1) * limit;
    const sort = { [sortBy]: sortOrder === "desc" ? -1 : 1 };

    const [anemOffers, total, statusCounts] = await Promise.all([
      AnemOffer.find(query)
        .sort(sort)
        .skip(skip)
        .limit(parseInt(limit))
        .populate(
          "offerId",
          "titre type wilaya salaryMin salaryMax hiresNeeded isDead",
        )
        .populate("companyId", "name logo")
        .populate({
          path: "recruiterId",
          select: "userId position telephone anem",
          populate: { path: "userId", select: "nom email" },
        })
        .populate("depositedBy", "nom")
        .populate("failedBy", "nom")
        .populate("contentReviewedBy", "nom")
        .lean(),
      AnemOffer.countDocuments(query),
      AnemOffer.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]),
    ]);

    const enriched = anemOffers.map((ao) => ({
      _id: ao._id,
      offerId: ao.offerId?._id,
      offerTitle: ao.offerId?.titre,
      offerType: ao.offerId?.type,
      offerWilaya: ao.offerId?.wilaya,
      offerIsDead: ao.offerId?.isDead,
      hiresNeeded: ao.offerId?.hiresNeeded,
      anemId: ao.anemId,
      status: ao.status,
      pdfDownloaded: ao.pdfDownloaded,
      pdfDownloadCount: ao.pdfDownloads?.length || 0,
      company: {
        _id: ao.companyId?._id,
        name: ao.companyId?.name,
        logo: ao.companyId?.logo,
      },
      recruiter: {
        _id: ao.recruiterId?._id,
        nom: ao.recruiterId?.userId?.nom,
        email: ao.recruiterId?.userId?.email,
      },
      contentReviewedAt: ao.contentReviewedAt,
      contentReviewedBy: ao.contentReviewedBy?.nom,
      changesRequestedMessage: ao.changesRequestedMessage,
      contentRejectionReason: ao.contentRejectionReason,
      correctionCount: ao.correctionCount,
      depositedAt: ao.depositedAt,
      depositedBy: ao.depositedBy?.nom,
      cooldownStartedAt: ao.cooldownStartedAt,
      cooldownEndsAt: ao.cooldownEndsAt,
      cooldownDays: ao.cooldownDays,
      cooldownMs: ao.cooldownMs,
      cooldownRemaining:
        ao.status === "in_cooldown" && ao.cooldownEndsAt
          ? Math.max(
              0,
              Math.ceil(
                (new Date(ao.cooldownEndsAt).getTime() - Date.now()) /
                  (1000 * 60 * 60 * 24),
              ),
            )
          : null,
      failedAt: ao.failedAt,
      failedBy: ao.failedBy?.nom,
      failureReason: ao.failureReason,
      canCorrectAfterFailure: ao.canCorrectAfterFailure,
      daysSinceFailure:
        ao.status === "failed" && ao.failedAt
          ? Math.floor(
              (Date.now() - new Date(ao.failedAt).getTime()) /
                (1000 * 60 * 60 * 24),
            )
          : null,
      recruiterAction: ao.recruiterAction,
      recruiterActionAt: ao.recruiterActionAt,
      publishedAt: ao.publishedAt,
      createdAt: ao.createdAt,
    }));

    const countsMap = {};
    statusCounts.forEach((s) => (countsMap[s._id] = s.count));

    res.json({
      data: enriched,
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

export const getAnemOfferDetails = async (req, res) => {
  try {
    const { anemOfferId } = req.params;

    const anemOffer = await AnemOffer.findById(anemOfferId)
      .populate({
        path: "offerId",
        populate: { path: "companyId", select: "name logo website location" },
      })
      .populate({
        path: "recruiterId",
        select: "userId position telephone anem status",
        populate: { path: "userId", select: "nom email" },
      })
      .populate("companyId", "name logo website location industry size")
      .populate("depositedBy", "nom")
      .populate("failedBy", "nom")
      .populate("contentReviewedBy", "nom")
      .populate("changesRequestedBy", "nom")
      .populate("adminNotes.createdBy", "nom")
      .populate("auditLog.performedBy", "nom")
      .populate("pdfDownloads.downloadedBy", "nom");

    if (!anemOffer) {
      return res.status(404).json({ msg: "Offre ANEM introuvable" });
    }

    res.json(anemOffer);
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* ---------------- STEP 1 : CONTENT REVIEW ---------------- */

export const approveOfferContent = async (req, res) => {
  try {
    const { anemOfferId } = req.params;
    const { comment } = req.body;

    const anemOffer = await AnemOffer.findById(anemOfferId);
    if (!anemOffer) {
      return res.status(404).json({ msg: "Offre ANEM introuvable" });
    }

    if (anemOffer.status !== "pending_review") {
      return res.status(400).json({
        msg: "Seules les offres en attente de revue peuvent être approuvées",
        currentStatus: anemOffer.status,
      });
    }

    anemOffer.status = "content_approved";
    anemOffer.contentReviewedAt = new Date();
    anemOffer.contentReviewedBy = req.user.id;
    anemOffer.changesRequestedMessage = undefined;
    anemOffer.contentRejectionReason = undefined;
    if (comment) {
      anemOffer.adminNotes.push({
        content: comment,
        createdBy: req.user.id,
        isPublic: true,
      });
    }
    anemOffer.addAuditEntry("content_approved", req.user.id, {}, req);
    await anemOffer.save();

    const offer = await syncOfferFromAnem(anemOffer, {
      message: "Contenu de l'offre approuvé par l'administration",
    });

    const recruiter = await broadcast(anemOffer, offer);
    if (recruiter?.userId) {
      await Notification.create({
        userId: recruiter.userId,
        message: `Le contenu de votre offre "${offer?.titre}" a été approuvé. Elle va être déposée à l'ANEM.`,
        type: "validation",
        meta: { category: "offer" },
      });
    }

    await logAdminAction(
      req.user.id,
      "offer_content_approved",
      { type: "anem_offer", id: anemOffer._id },
      { offerId: anemOffer.offerId },
      req,
    );

    res.json({
      msg: "Contenu approuvé. Vous pouvez maintenant télécharger le PDF.",
      status: anemOffer.status,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const requestOfferChanges = async (req, res) => {
  try {
    const { anemOfferId } = req.params;
    const { message } = req.body;

    if (!message || message.trim().length === 0) {
      return res
        .status(400)
        .json({ msg: "Un message expliquant les modifications est requis." });
    }

    const anemOffer = await AnemOffer.findById(anemOfferId);
    if (!anemOffer) {
      return res.status(404).json({ msg: "Offre ANEM introuvable" });
    }

    if (!["pending_review", "content_approved"].includes(anemOffer.status)) {
      return res.status(400).json({
        msg: "Impossible de demander des modifications dans l'état actuel",
        currentStatus: anemOffer.status,
      });
    }

    anemOffer.status = "changes_requested";
    anemOffer.changesRequestedMessage = message.trim();
    anemOffer.changesRequestedAt = new Date();
    anemOffer.changesRequestedBy = req.user.id;
    anemOffer.contentReviewedAt = new Date();
    anemOffer.contentReviewedBy = req.user.id;
    anemOffer.pdfDownloaded = false;
    anemOffer.adminNotes.push({
      content: `Modifications demandées : ${message.trim()}`,
      createdBy: req.user.id,
      isPublic: true,
    });
    anemOffer.addAuditEntry("changes_requested", req.user.id, { message }, req);
    await anemOffer.save();

    const offer = await syncOfferFromAnem(anemOffer, {
      message: message.trim(),
    });

    const recruiter = await broadcast(anemOffer, offer);
    if (recruiter?.userId) {
      await Notification.create({
        userId: recruiter.userId,
        message: `Des modifications sont demandées sur votre offre "${offer?.titre}" : ${message.trim().substring(0, 120)}`,
        type: "alerte",
        meta: { category: "offer" },
      });
    }

    await logAdminAction(
      req.user.id,
      "anem_offer_changes_requested",
      { type: "anem_offer", id: anemOffer._id },
      { message },
      req,
    );

    res.json({
      msg: "Modifications demandées au recruteur.",
      status: anemOffer.status,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const rejectOfferContent = async (req, res) => {
  try {
    const { anemOfferId } = req.params;
    const { reason } = req.body;

    if (!reason || reason.trim().length === 0) {
      return res.status(400).json({ msg: "Une raison de refus est requise." });
    }

    const anemOffer = await AnemOffer.findById(anemOfferId);
    if (!anemOffer) {
      return res.status(404).json({ msg: "Offre ANEM introuvable" });
    }

    if (!["pending_review", "content_approved"].includes(anemOffer.status)) {
      return res.status(400).json({
        msg: "Impossible de refuser l'offre dans l'état actuel",
        currentStatus: anemOffer.status,
      });
    }

    anemOffer.status = "content_rejected";
    anemOffer.contentRejectionReason = reason.trim();
    anemOffer.contentReviewedAt = new Date();
    anemOffer.contentReviewedBy = req.user.id;
    anemOffer.adminNotes.push({
      content: `Offre refusée : ${reason.trim()}`,
      createdBy: req.user.id,
      isPublic: true,
    });
    anemOffer.addAuditEntry("content_rejected", req.user.id, { reason }, req);
    await anemOffer.save();

    const offer = await syncOfferFromAnem(anemOffer, {
      message: reason.trim(),
    });

    const recruiter = await broadcast(anemOffer, offer);
    if (recruiter?.userId) {
      await Notification.create({
        userId: recruiter.userId,
        message: `Votre offre "${offer?.titre}" a été refusée. Raison : ${reason.trim()}. Vous pouvez uniquement la supprimer.`,
        type: "alerte",
        meta: { category: "offer" },
      });
    }

    await logAdminAction(
      req.user.id,
      "offer_content_rejected",
      { type: "anem_offer", id: anemOffer._id },
      { reason },
      req,
    );

    res.json({ msg: "Offre refusée.", status: anemOffer.status });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* ---------------- STEP 2 : PDF + DEPOSIT ---------------- */

export const getAnemOfferPdfData = async (req, res) => {
  try {
    const { anemOfferId } = req.params;
    const anemOffer = await AnemOffer.findById(anemOfferId);
    if (!anemOffer) {
      return res.status(404).json({ msg: "Offre ANEM introuvable" });
    }

    if (!["content_approved", "depositing"].includes(anemOffer.status)) {
      return res.status(400).json({
        msg: "Le contenu de l'offre doit d'abord être approuvé.",
        currentStatus: anemOffer.status,
      });
    }

    anemOffer.pdfDownloaded = true;
    anemOffer.pdfDownloads.push({
      downloadedBy: req.user.id,
      downloadedAt: new Date(),
      ip: req.ip || req.connection?.remoteAddress,
    });
    anemOffer.addAuditEntry("pdf_downloaded", req.user.id, {}, req);
    await anemOffer.save();

    const pdfData = await anemOffer.generatePdfData();

    await logAdminAction(
      req.user.id,
      "anem_offer_pdf_downloaded",
      { type: "anem_offer", id: anemOffer._id },
      { offerId: anemOffer.offerId },
      req,
    );

    emitAnemOfferAdminUpdate(buildAnemOfferPayload(anemOffer));
    res.json(pdfData);
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const bulkGetAnemOfferPdfData = async (req, res) => {
  try {
    const { anemOfferIds } = req.body;
    if (!Array.isArray(anemOfferIds) || anemOfferIds.length === 0) {
      return res.status(400).json({ msg: "IDs des offres ANEM requis" });
    }
    if (anemOfferIds.length > 50) {
      return res.status(400).json({ msg: "Maximum 50 offres à la fois" });
    }

    const results = [];
    for (const id of anemOfferIds) {
      try {
        const anemOffer = await AnemOffer.findById(id);
        if (!anemOffer) {
          results.push({ id, success: false, error: "Introuvable" });
          continue;
        }
        if (!["content_approved", "depositing"].includes(anemOffer.status)) {
          results.push({ id, success: false, error: "Contenu non approuvé" });
          continue;
        }
        anemOffer.pdfDownloaded = true;
        anemOffer.pdfDownloads.push({
          downloadedBy: req.user.id,
          downloadedAt: new Date(),
          ip: req.ip,
        });
        anemOffer.addAuditEntry(
          "pdf_downloaded",
          req.user.id,
          { bulk: true },
          req,
        );
        await anemOffer.save();
        results.push({
          id,
          success: true,
          data: await anemOffer.generatePdfData(),
        });
        emitAnemOfferAdminUpdate(buildAnemOfferPayload(anemOffer));
      } catch (e) {
        results.push({ id, success: false, error: e.message });
      }
    }

    await logAdminAction(
      req.user.id,
      "anem_offer_bulk_pdf_downloaded",
      { type: "anem_offer" },
      {
        count: anemOfferIds.length,
        successCount: results.filter((r) => r.success).length,
      },
      req,
    );

    res.json({
      msg: `${results.filter((r) => r.success).length}/${anemOfferIds.length} PDF générés`,
      results,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const markAsDepositing = async (req, res) => {
  try {
    const { anemOfferIds } = req.body;
    if (!Array.isArray(anemOfferIds) || anemOfferIds.length === 0) {
      return res.status(400).json({ msg: "IDs des offres ANEM requis" });
    }

    const results = { success: [], failed: [] };

    for (const id of anemOfferIds) {
      try {
        const anemOffer = await AnemOffer.findById(id);
        if (!anemOffer) {
          results.failed.push({ id, reason: "Introuvable" });
          continue;
        }
        if (anemOffer.status !== "content_approved") {
          results.failed.push({
            id,
            reason: `Le contenu doit être approuvé (statut: ${anemOffer.status})`,
          });
          continue;
        }

        anemOffer.status = "depositing";
        anemOffer.depositedAt = new Date();
        anemOffer.depositedBy = req.user.id;
        anemOffer.addAuditEntry("marked_depositing", req.user.id, {}, req);
        await anemOffer.save();

        const offer = await syncOfferFromAnem(anemOffer, {
          message: "Dépôt ANEM en cours",
        });
        const recruiter = await broadcast(anemOffer, offer);
        if (recruiter?.userId) {
          await Notification.create({
            userId: recruiter.userId,
            message: `Votre offre "${offer?.titre}" est en cours de dépôt à l'ANEM.`,
            type: "info",
            meta: { category: "offer" },
          });
        }

        results.success.push(id);
      } catch (e) {
        results.failed.push({ id, reason: e.message });
      }
    }

    await logAdminAction(
      req.user.id,
      anemOfferIds.length > 1
        ? "anem_offer_bulk_marked_depositing"
        : "anem_offer_marked_depositing",
      { type: "anem_offer" },
      { count: anemOfferIds.length, successCount: results.success.length },
      req,
    );

    res.json({
      msg: `${results.success.length} offre(s) marquée(s) en cours de dépôt`,
      results,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const markDownloadedAsDepositing = async (req, res) => {
  try {
    const downloaded = await AnemOffer.find({
      status: "content_approved",
      pdfDownloaded: true,
    }).select("_id");

    if (downloaded.length === 0) {
      return res.json({ msg: "Aucune offre téléchargée en attente", count: 0 });
    }

    req.body = { anemOfferIds: downloaded.map((o) => o._id) };
    return markAsDepositing(req, res);
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const markDepositSuccess = async (req, res) => {
  try {
    const { anemOfferId } = req.params;
    const { cooldownDays, cooldownMs, comment } = req.body;

    const anemOffer = await AnemOffer.findById(anemOfferId);
    if (!anemOffer) {
      return res.status(404).json({ msg: "Offre ANEM introuvable" });
    }
    if (anemOffer.status !== "depositing") {
      return res.status(400).json({
        msg: "Seules les offres en cours de dépôt peuvent recevoir ce statut",
        currentStatus: anemOffer.status,
      });
    }

    let durationMs;
    if (cooldownMs !== undefined && cooldownMs !== null) {
      durationMs = Number(cooldownMs);
    } else if (cooldownDays !== undefined && cooldownDays !== null) {
      durationMs = Number(cooldownDays) * 24 * 60 * 60 * 1000;
    } else {
      durationMs = (await resolveDefaultCooldown()).ms;
    }
    if (isNaN(durationMs) || durationMs < 0) {
      durationMs = 21 * 24 * 60 * 60 * 1000;
    }

    const now = new Date();
    const cooldownEnd = new Date(now.getTime() + durationMs);
    const days = Math.max(0, Math.round(durationMs / (24 * 60 * 60 * 1000)));

    anemOffer.status = "in_cooldown";
    anemOffer.cooldownStartedAt = now;
    anemOffer.cooldownEndsAt = cooldownEnd;
    anemOffer.cooldownDays = days;
    anemOffer.cooldownMs = durationMs;
    anemOffer.failureReason = undefined;
    anemOffer.canCorrectAfterFailure = false;
    if (comment) {
      anemOffer.adminNotes.push({
        content: comment,
        createdBy: req.user.id,
        isPublic: true,
      });
    }
    anemOffer.addAuditEntry(
      "deposit_success",
      req.user.id,
      { cooldownMs: durationMs, cooldownDays: days },
      req,
    );
    await anemOffer.save();

    await syncOfferFromAnem(anemOffer, { message: "Dépôt ANEM accepté" });

    let publishedImmediately = false;
    if (durationMs <= 0 || cooldownEnd <= new Date()) {
      try {
        await publishSingleAnemOffer(anemOffer);
        publishedImmediately = true;
      } catch (e) {
        console.error("Immediate publish error:", e);
      }
    }

    const freshOffer = await Offer.findById(anemOffer.offerId);
    const recruiter = await broadcast(anemOffer, freshOffer);

    if (recruiter?.userId && !publishedImmediately) {
      const humanDelay =
        durationMs < 60 * 1000
          ? `${Math.round(durationMs / 1000)} seconde(s)`
          : durationMs < 60 * 60 * 1000
            ? `${Math.round(durationMs / 60000)} minute(s)`
            : durationMs < 24 * 60 * 60 * 1000
              ? `${Math.round(durationMs / 3600000)} heure(s)`
              : `${days} jour(s)`;

      await Notification.create({
        userId: recruiter.userId,
        message: `Votre offre "${freshOffer?.titre}" a été déposée à l'ANEM avec succès. Publication automatique dans ${humanDelay}.`,
        type: "validation",
        meta: { category: "offer" },
      });
    }

    await logAdminAction(
      req.user.id,
      "anem_offer_deposit_success",
      { type: "anem_offer", id: anemOffer._id },
      {
        cooldownMs: durationMs,
        cooldownDays: days,
        cooldownEndsAt: cooldownEnd,
      },
      req,
    );

    res.json({
      msg: publishedImmediately
        ? "Dépôt réussi. L'offre a été publiée immédiatement."
        : "Dépôt réussi. L'offre sera publiée automatiquement.",
      cooldownEndsAt: cooldownEnd,
      cooldownStartedAt: now,
      cooldownDays: days,
      cooldownMs: durationMs,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/**
 * Deposit refused by ANEM.
 * - with `changesMessage` -> recruiter can correct & resubmit
 * - without -> offer is dead, recruiter can only delete
 */
export const markDepositFailed = async (req, res) => {
  try {
    const { anemOfferId } = req.params;
    const { reason, changesMessage, comment } = req.body;

    const anemOffer = await AnemOffer.findById(anemOfferId);
    if (!anemOffer) {
      return res.status(404).json({ msg: "Offre ANEM introuvable" });
    }
    if (anemOffer.status !== "depositing") {
      return res.status(400).json({
        msg: "Seules les offres en cours de dépôt peuvent recevoir ce statut",
        currentStatus: anemOffer.status,
      });
    }

    const allowCorrection = !!(changesMessage && changesMessage.trim());

    anemOffer.status = "failed";
    anemOffer.failedAt = new Date();
    anemOffer.failedBy = req.user.id;
    anemOffer.failureReason = (reason || "Refusé par l'ANEM").trim();
    anemOffer.canCorrectAfterFailure = allowCorrection;
    anemOffer.changesRequestedMessage = allowCorrection
      ? changesMessage.trim()
      : undefined;
    if (allowCorrection) {
      anemOffer.changesRequestedAt = new Date();
      anemOffer.changesRequestedBy = req.user.id;
    }
    anemOffer.adminNotes.push({
      content:
        comment ||
        `Dépôt ANEM refusé : ${anemOffer.failureReason}` +
          (allowCorrection ? ` — À corriger : ${changesMessage.trim()}` : ""),
      createdBy: req.user.id,
      isPublic: true,
    });
    anemOffer.addAuditEntry(
      "deposit_failed",
      req.user.id,
      { reason, allowCorrection },
      req,
    );
    await anemOffer.save();

    const offer = await syncOfferFromAnem(anemOffer, {
      message: anemOffer.failureReason,
    });

    const recruiter = await broadcast(anemOffer, offer);
    if (recruiter?.userId) {
      await Notification.create({
        userId: recruiter.userId,
        message: allowCorrection
          ? `Votre offre "${offer?.titre}" a été refusée par l'ANEM. Vous pouvez la corriger et la resoumettre : ${changesMessage.trim().substring(0, 120)}`
          : `Votre offre "${offer?.titre}" a été refusée par l'ANEM. Raison : ${anemOffer.failureReason}. Vous pouvez uniquement la supprimer.`,
        type: "alerte",
        meta: { category: "offer" },
      });
    }

    await logAdminAction(
      req.user.id,
      allowCorrection
        ? "anem_offer_changes_requested"
        : "anem_offer_deposit_failed",
      { type: "anem_offer", id: anemOffer._id },
      { reason, allowCorrection },
      req,
    );

    res.json({
      msg: allowCorrection
        ? "Échec enregistré. Le recruteur peut corriger et resoumettre."
        : "Échec enregistré. L'offre est définitivement refusée.",
      canCorrectAfterFailure: allowCorrection,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* ---------------- Notes / deletion / stats ---------------- */

export const addAnemOfferNote = async (req, res) => {
  try {
    const { anemOfferId } = req.params;
    const { note, isPublic = false } = req.body;

    if (!note || note.trim().length === 0) {
      return res.status(400).json({ msg: "Note requise" });
    }

    const anemOffer = await AnemOffer.findById(anemOfferId);
    if (!anemOffer) {
      return res.status(404).json({ msg: "Offre ANEM introuvable" });
    }

    anemOffer.adminNotes.push({
      content: note.trim(),
      createdBy: req.user.id,
      isPublic,
    });
    anemOffer.addAuditEntry("note_added", req.user.id, { isPublic }, req);
    await anemOffer.save();

    if (isPublic) {
      const recruiter = await Recruiter.findById(anemOffer.recruiterId).select(
        "userId",
      );
      if (recruiter?.userId) {
        await Notification.create({
          userId: recruiter.userId,
          message: `Mise à jour sur votre offre : ${note.substring(0, 100)}${note.length > 100 ? "..." : ""}`,
          type: "info",
          meta: { category: "offer" },
        });
      }
    }

    await logAdminAction(
      req.user.id,
      "anem_offer_note_added",
      { type: "anem_offer", id: anemOffer._id },
      { isPublic },
      req,
    );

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

export const getDeletedAnemOffers = async (req, res) => {
  try {
    const { page = 1, limit = 20 } = req.query;
    const skip = (page - 1) * limit;

    const [offers, total] = await Promise.all([
      AnemOffer.find({ status: "deleted_by_recruiter" })
        .sort({ deletedByRecruiterAt: -1 })
        .skip(skip)
        .limit(parseInt(limit))
        .populate("offerId", "titre type wilaya")
        .populate("companyId", "name logo")
        .populate({
          path: "recruiterId",
          select: "userId",
          populate: { path: "userId", select: "nom" },
        })
        .lean(),
      AnemOffer.countDocuments({ status: "deleted_by_recruiter" }),
    ]);

    res.json({
      data: offers.map((ao) => ({
        _id: ao._id,
        offerId: ao.offerId?._id,
        offerTitle: ao.offerId?.titre,
        anemId: ao.anemId,
        company: ao.companyId?.name,
        recruiter: ao.recruiterId?.userId?.nom,
        deletedAt: ao.deletedByRecruiterAt,
        createdAt: ao.createdAt,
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

export const hardDeleteAnemOffers = async (req, res) => {
  try {
    const { anemOfferIds } = req.body;
    if (!Array.isArray(anemOfferIds) || anemOfferIds.length === 0) {
      return res.status(400).json({ msg: "IDs requis" });
    }

    const results = { success: [], failed: [] };

    for (const id of anemOfferIds) {
      try {
        const anemOffer = await AnemOffer.findById(id);
        if (!anemOffer) {
          results.failed.push({ id, reason: "Introuvable" });
          continue;
        }
        await Offer.findByIdAndDelete(anemOffer.offerId);
        await AnemOffer.findByIdAndDelete(id);
        results.success.push(id);
      } catch (e) {
        results.failed.push({ id, reason: e.message });
      }
    }

    await logAdminAction(
      req.user.id,
      anemOfferIds.length > 1
        ? "anem_offer_bulk_hard_deleted"
        : "anem_offer_hard_deleted",
      { type: "anem_offer" },
      { count: anemOfferIds.length, successCount: results.success.length },
      req,
    );

    res.json({
      msg: `${results.success.length} offre(s) supprimée(s) définitivement`,
      results,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const getAnemOfferStats = async (req, res) => {
  try {
    const [
      statusCounts,
      cooldownExpiringSoon,
      staleFailures7,
      staleFailures30,
    ] = await Promise.all([
      AnemOffer.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]),
      AnemOffer.countDocuments({
        status: "in_cooldown",
        cooldownEndsAt: {
          $lte: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000),
          $gte: new Date(),
        },
      }),
      (() => {
        const d = new Date();
        d.setDate(d.getDate() - 7);
        return AnemOffer.countDocuments({
          status: "failed",
          failedAt: { $lte: d },
        });
      })(),
      (() => {
        const d = new Date();
        d.setDate(d.getDate() - 30);
        return AnemOffer.countDocuments({
          status: "failed",
          failedAt: { $lte: d },
        });
      })(),
    ]);

    const countsMap = {};
    statusCounts.forEach((s) => (countsMap[s._id] = s.count));

    const autoCleanupEnabled = await SystemSettings.getSetting(
      "anem_offer_auto_cleanup_enabled",
      false,
    );
    const autoCleanupDays = await SystemSettings.getSetting(
      "anem_offer_auto_cleanup_days",
      90,
    );
    const defaultCooldown = await resolveDefaultCooldown();

    res.json({
      overview: {
        pendingReview: countsMap["pending_review"] || 0,
        contentApproved: countsMap["content_approved"] || 0,
        changesRequested: countsMap["changes_requested"] || 0,
        contentRejected: countsMap["content_rejected"] || 0,
        depositing: countsMap["depositing"] || 0,
        inCooldown: countsMap["in_cooldown"] || 0,
        published: countsMap["published"] || 0,
        failed: countsMap["failed"] || 0,
        deletedByRecruiter: countsMap["deleted_by_recruiter"] || 0,
      },
      alerts: { cooldownExpiringSoon, staleFailures7, staleFailures30 },
      settings: {
        autoCleanupEnabled,
        autoCleanupDays,
        defaultCooldownMs: defaultCooldown.ms,
        defaultCooldownDays: defaultCooldown.days,
      },
      statusCounts: countsMap,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const toggleAutoCleanup = async (req, res) => {
  try {
    const { enabled, days } = req.body;

    if (enabled !== undefined) {
      await SystemSettings.setSetting(
        "anem_offer_auto_cleanup_enabled",
        enabled,
        "Suppression automatique des offres ANEM en échec après X jours",
        req.user.id,
      );
    }
    if (days !== undefined) {
      if (days < 30 || days > 365) {
        return res
          .status(400)
          .json({ msg: "Le délai doit être entre 30 et 365 jours" });
      }
      await SystemSettings.setSetting(
        "anem_offer_auto_cleanup_days",
        days,
        "Nombre de jours avant suppression automatique",
        req.user.id,
      );
    }

    res.json({
      msg: "Paramètres de nettoyage automatique mis à jour",
      enabled:
        enabled ??
        (await SystemSettings.getSetting(
          "anem_offer_auto_cleanup_enabled",
          false,
        )),
      days:
        days ??
        (await SystemSettings.getSetting("anem_offer_auto_cleanup_days", 90)),
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* ================================================================== */
/* SCHEDULED JOBS                                                      */
/* ================================================================== */

export const publishSingleAnemOffer = async (anemOffer, byUser = null) => {
  anemOffer.status = "published";
  anemOffer.publishedAt = new Date();
  anemOffer.addAuditEntry("auto_published", byUser, {
    cooldownDays: anemOffer.cooldownDays,
    cooldownMs: anemOffer.cooldownMs,
  });
  await anemOffer.save();

  const offer = await syncOfferFromAnem(anemOffer, {
    message: "Publication automatique après délai ANEM",
  });
  if (!offer) return false;

  const recruiter = await Recruiter.findById(anemOffer.recruiterId).select(
    "userId",
  );
  if (recruiter?.userId) {
    await Notification.create({
      userId: recruiter.userId,
      message: `Votre offre "${offer.titre}" est maintenant publiée ! 🎉`,
      type: "validation",
      meta: { category: "offer" },
    });
    emitAnemOfferUpdate(
      recruiter.userId.toString(),
      buildAnemOfferPayload(anemOffer, offer),
    );
  }
  emitAnemOfferAdminUpdate(buildAnemOfferPayload(anemOffer, offer));
  return true;
};

export const processExpiredCooldowns = async () => {
  try {
    const expired = await AnemOffer.getExpiredCooldowns();
    let published = 0;
    for (const anemOffer of expired) {
      try {
        if (await publishSingleAnemOffer(anemOffer)) published++;
      } catch (e) {
        console.error(`Auto-publish error ${anemOffer._id}:`, e);
      }
    }
    return published;
  } catch (err) {
    console.error("processExpiredCooldowns error:", err);
    return 0;
  }
};

export const processAutoCleanup = async () => {
  try {
    const enabled = await SystemSettings.getSetting(
      "anem_offer_auto_cleanup_enabled",
      false,
    );
    if (!enabled) return 0;

    const days = await SystemSettings.getSetting(
      "anem_offer_auto_cleanup_days",
      90,
    );
    const stale = await AnemOffer.getStaleFailures(days);
    let deleted = 0;

    for (const anemOffer of stale) {
      try {
        await Offer.findByIdAndDelete(anemOffer.offerId);
        await AnemOffer.findByIdAndDelete(anemOffer._id);
        deleted++;
      } catch (e) {
        console.error(`Auto-delete error ${anemOffer._id}:`, e);
      }
    }

    if (deleted > 0) {
      console.log(`🧹 ANEM auto-cleanup: ${deleted} offre(s) supprimée(s)`);
    }
    return deleted;
  } catch (err) {
    console.error("processAutoCleanup error:", err);
    return 0;
  }
};

/* Called by recruiterController.createOffer */
export const createAnemOfferV2 = async (
  offerId,
  recruiterId,
  companyId,
  anemId,
  anemRegistrationId,
) => {
  const anemOffer = new AnemOffer({
    offerId,
    recruiterId,
    companyId,
    anemId,
    anemRegistrationId,
    status: "pending_review",
  });
  anemOffer.addAuditEntry("created", null, { anemId });
  await anemOffer.save();
  emitAnemOfferAdminUpdate(buildAnemOfferPayload(anemOffer));
  return anemOffer;
};

/* Exported for admin offer wrappers */
export { syncOfferFromAnem };
/**
 * Publie immédiatement une offre, en ignorant le délai légal restant.
 * Accessible pour `in_cooldown` (raccourci du cooldown) et `depositing`
 * (dépôt validé + publication immédiate, cooldown = 0).
 */
export const forcePublishAnemOffer = async (req, res) => {
  try {
    const { anemOfferId } = req.params;
    const anemOffer = await AnemOffer.findById(anemOfferId);
    if (!anemOffer) {
      return res.status(404).json({ msg: "Offre ANEM introuvable" });
    }

    if (!["in_cooldown", "depositing"].includes(anemOffer.status)) {
      return res.status(400).json({
        msg: "Seules les offres en cooldown ou en cours de dépôt peuvent être publiées immédiatement.",
        currentStatus: anemOffer.status,
      });
    }

    const now = new Date();
    if (anemOffer.status === "depositing") {
      anemOffer.cooldownStartedAt = now;
    }
    anemOffer.cooldownEndsAt = now;
    anemOffer.cooldownDays = 0;
    anemOffer.cooldownMs = 0;
    anemOffer.failureReason = undefined;
    anemOffer.canCorrectAfterFailure = false;
    anemOffer.adminNotes.push({
      content: "Publication forcée : le délai légal restant a été ignoré.",
      createdBy: req.user.id,
      isPublic: false,
    });
    await anemOffer.save();

    await publishSingleAnemOffer(anemOffer, req.user.id);

    try {
      await logAdminAction(
        req.user.id,
        "anem_offer_deposit_success",
        { type: "anem_offer", id: anemOffer._id },
        { forcedPublish: true },
        req,
      );
    } catch (_) {}

    res.json({
      msg: "Offre publiée immédiatement ⚡",
      status: "published",
      publishedAt: anemOffer.publishedAt,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};
