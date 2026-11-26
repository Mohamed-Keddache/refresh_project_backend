// controllers/adminController.js
import User from "../models/User.js";
import Recruiter from "../models/Recruiter.js";
import Candidate from "../models/Candidate.js";
import Offer from "../models/Offer.js";
import Admin from "../models/Admin.js";
import Notification from "../models/Notification.js";
import Application from "../models/Application.js";
import Company from "../models/Company.js";
import CompanyRequest from "../models/CompanyRequest.js";
import bcrypt from "bcryptjs";
import SupportTicket from "../models/SupportTicket.js";
import AdminLog, { logAdminAction } from "../models/AdminLog.js";
import AnemRegistration from "../models/AnemRegistration.js";
import CandidateAnemRegistration from "../models/CandidateAnemRegistration.js";
import AnemOffer from "../models/AnemOffer.js";
import StatusRequest from "../models/StatusRequest.js";

import {
  getFullEligibility,
  REASON_MESSAGES,
} from "../utils/candidateEligibility.js";
import { calculateProfileCompletion } from "../utils/profileCompletion.js";

/* ============================================================
   ADMINISTRATEURS
   ============================================================ */

export const getAllAdmins = async (req, res) => {
  try {
    const admins = await Admin.find()
      .populate("userId", "nom email createdAt")
      .populate("createdBy", "nom")
      .sort({ createdAt: -1 });
    res.json(admins);
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const createAdmin = async (req, res) => {
  try {
    const { nom, email, motDePasse, label, permissions, forceVerify } =
      req.body;

    if (!nom?.trim() || !email?.trim() || !motDePasse) {
      return res
        .status(400)
        .json({ msg: "Nom, email et mot de passe requis." });
    }
    if (motDePasse.length < 8) {
      return res
        .status(400)
        .json({ msg: "Le mot de passe doit contenir au moins 8 caractères." });
    }

    const normalizedEmail = email.toLowerCase().trim();
    const exist = await User.findOne({ email: normalizedEmail });
    if (exist) return res.status(400).json({ msg: "Email déjà utilisé" });

    const validLabels = [
      "super_admin",
      "support",
      "technical",
      "operational",
      "recruitment",
      "moderation",
      "product",
    ];
    const finalLabel = label && validLabels.includes(label) ? label : "support";

    const hash = await bcrypt.hash(motDePasse, 12);

    const user = await User.create({
      nom: nom.trim(),
      email: normalizedEmail,
      motDePasse: hash,
      role: "admin",
      hasPassword: true,
      tokenVersion: 0,
      emailVerified: forceVerify !== undefined ? !!forceVerify : true,
      accountStatus: "active",
    });

    const admin = await Admin.create({
      userId: user._id,
      label: finalLabel,
      status: "active",
      createdBy: req.user.id,
      ...(permissions && typeof permissions === "object"
        ? { permissions }
        : {}),
    });

    await logAdminAction(
      req.user.id,
      "admin_created",
      { type: "admin", id: user._id },
      { nom: user.nom, email: user.email, label: finalLabel },
      req,
    );

    res.status(201).json({
      msg: "Nouvel administrateur créé ✅",
      admin: {
        _id: admin._id,
        userId: user._id,
        nom: user.nom,
        email: user.email,
        label: admin.label,
      },
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const suspendAdmin = async (req, res) => {
  try {
    const { id } = req.params;
    const { reason, until } = req.body;

    if (id === req.user.id.toString()) {
      return res
        .status(400)
        .json({ msg: "Vous ne pouvez pas vous suspendre vous-même." });
    }

    const targetAdmin = await Admin.findOne({ userId: id });
    if (!targetAdmin) return res.status(404).json({ msg: "Admin introuvable" });
    if (targetAdmin.label === "super_admin") {
      return res
        .status(403)
        .json({ msg: "Impossible de suspendre un super admin" });
    }

    targetAdmin.status = "suspended";
    targetAdmin.suspensionReason = reason;
    targetAdmin.suspendedUntil = until ? new Date(until) : null;
    await targetAdmin.save();

    await logAdminAction(
      req.user.id,
      "admin_suspended",
      { type: "admin", id: targetAdmin._id },
      { reason, until },
      req,
    );

    res.json({ msg: "Administrateur suspendu ⛔" });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const updateAdminPermissions = async (req, res) => {
  try {
    const { id } = req.params;
    const { permissions } = req.body;

    const targetAdmin = await Admin.findOne({ userId: id });
    if (!targetAdmin) return res.status(404).json({ msg: "Admin introuvable" });
    if (targetAdmin.label === "super_admin") {
      return res.status(403).json({
        msg: "Impossible de modifier les permissions d'un super admin",
      });
    }

    targetAdmin.permissions = { ...targetAdmin.permissions, ...permissions };
    await targetAdmin.save();

    await logAdminAction(
      req.user.id,
      "admin_permissions_updated",
      { type: "admin", id: targetAdmin._id },
      { newPermissions: permissions },
      req,
    );

    res.json({ msg: "Permissions mises à jour ✅", admin: targetAdmin });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const updateAdminLabel = async (req, res) => {
  try {
    const { id } = req.params;
    const { label } = req.body;

    const validLabels = [
      "super_admin",
      "support",
      "technical",
      "operational",
      "recruitment",
      "moderation",
      "product",
    ];
    if (!validLabels.includes(label)) {
      return res.status(400).json({ msg: "Label invalide" });
    }

    const targetAdmin = await Admin.findOne({ userId: id });
    if (!targetAdmin) return res.status(404).json({ msg: "Admin introuvable" });

    const oldLabel = targetAdmin.label;
    targetAdmin.label = label;
    await targetAdmin.save();

    await logAdminAction(
      req.user.id,
      "admin_label_changed",
      { type: "admin", id: targetAdmin._id },
      { oldLabel, newLabel: label },
      req,
    );

    res.json({ msg: "Label mis à jour ✅", admin: targetAdmin });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const deleteAdmin = async (req, res) => {
  try {
    const { id } = req.params;

    if (id === req.user.id.toString()) {
      return res
        .status(400)
        .json({ msg: "Vous ne pouvez pas vous supprimer vous-même." });
    }

    const adminUser = await User.findById(id);
    if (!adminUser || adminUser.role !== "admin") {
      return res.status(404).json({ msg: "Admin introuvable" });
    }

    const admin = await Admin.findOne({ userId: id });

    if (admin?.label === "super_admin") {
      const superAdminCount = await Admin.countDocuments({
        label: "super_admin",
        status: "active",
      });
      if (superAdminCount <= 1) {
        return res
          .status(400)
          .json({ msg: "Impossible de supprimer le dernier super admin." });
      }
    }

    if (admin) {
      await SupportTicket.updateMany(
        { assignedTo: admin._id },
        { $unset: { assignedTo: 1 } },
      );
      await AnemRegistration.updateMany(
        { assignedTo: admin._id },
        { $unset: { assignedTo: 1, assignedAt: 1, assignedBy: 1 } },
      );
      await CandidateAnemRegistration.updateMany(
        { assignedTo: admin._id },
        { $unset: { assignedTo: 1, assignedAt: 1, assignedBy: 1 } },
      );
    }

    await logAdminAction(
      req.user.id,
      "admin_deleted",
      { type: "admin", id: admin?._id || id },
      { deletedAdminName: adminUser.nom, deletedAdminEmail: adminUser.email },
      req,
    );

    await Notification.deleteMany({ userId: id });
    await Admin.findOneAndDelete({ userId: id });
    await User.findByIdAndDelete(id);

    res.json({ msg: "Administrateur supprimé et données nettoyées 🗑️" });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* ============================================================
   UTILISATEURS
   ============================================================ */

export const getAllUsers = async (req, res) => {
  try {
    const {
      role,
      status,
      search,
      wilaya,
      proposable,
      emailVerified,
      anemStatus,
      rechercheActif,
      isWorking,
      anemId,
      hasCompany,
      page = 1,
      limit = 20,
    } = req.query;

    let query = {};
    if (role) query.role = role;
    if (status) query.accountStatus = status;
    if (emailVerified) query.emailVerified = emailVerified === "true";

    if (search) {
      query.$or = [
        { nom: { $regex: search, $options: "i" } },
        { email: { $regex: search, $options: "i" } },
      ];
    }

    const needsCandidateJoin =
      wilaya ||
      proposable === "true" ||
      anemStatus ||
      rechercheActif ||
      isWorking ||
      anemId;

    if (needsCandidateJoin) {
      const candidateFilter = {};
      if (wilaya) {
        candidateFilter["residence.wilaya"] = {
          $regex: new RegExp(`^${wilaya}$`, "i"),
        };
      }
      if (proposable === "true") candidateFilter.autoriserProposition = true;
      if (anemStatus) candidateFilter["anem.status"] = anemStatus;
      if (rechercheActif === "true" || rechercheActif === "false") {
        candidateFilter.rechercheActif = rechercheActif === "true";
      }
      if (isWorking === "true" || isWorking === "false") {
        candidateFilter.isWorking = isWorking === "true";
      }
      if (anemId) {
        candidateFilter["anem.anemId"] = { $regex: anemId, $options: "i" };
      }

      const matchingCandidates = await Candidate.find(candidateFilter)
        .select("userId")
        .lean();
      const matchingUserIds = matchingCandidates.map((c) => c.userId);

      if (query.$or) {
        query.$and = [{ $or: query.$or }, { _id: { $in: matchingUserIds } }];
        delete query.$or;
      } else {
        query._id = { $in: matchingUserIds };
      }
    }

    /* Filtre recruteurs avec / sans entreprise */
    if (hasCompany === "true" || hasCompany === "false") {
      const recFilter =
        hasCompany === "true"
          ? { companyId: { $ne: null } }
          : { companyId: null };
      const recs = await Recruiter.find(recFilter).select("userId").lean();
      const ids = recs.map((r) => r.userId);
      if (query.$and) query.$and.push({ _id: { $in: ids } });
      else if (query._id)
        query.$and = [{ _id: query._id }, { _id: { $in: ids } }];
      else query._id = { $in: ids };
      if (query.$and) delete query._id;
    }

    const skip = (page - 1) * limit;

    const [users, total] = await Promise.all([
      User.find(query)
        .select("-motDePasse")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parseInt(limit))
        .lean(),
      User.countDocuments(query),
    ]);

    const userIds = users.map((u) => u._id);

    const [candidates, recruiters] = await Promise.all([
      Candidate.find({ userId: { $in: userIds } })
        .select(
          "userId telephone residence autoriserProposition desiredPosition rechercheActif isWorking ageStatus anem.status anem.anemId employment.companyNameSnapshot",
        )
        .lean(),
      Recruiter.find({ userId: { $in: userIds } })
        .populate("companyId", "name status anem.status")
        .select("userId companyId position telephone wilaya")
        .lean(),
    ]);

    const candidateMap = new Map(
      candidates.map((c) => [c.userId.toString(), c]),
    );
    const recruiterMap = new Map(
      recruiters.map((r) => [r.userId.toString(), r]),
    );

    const recruiterIds = recruiters.map((r) => r._id);
    const offerCounts = await Offer.aggregate([
      { $match: { recruteurId: { $in: recruiterIds } } },
      { $group: { _id: "$recruteurId", count: { $sum: 1 } } },
    ]);
    const offerCountMap = new Map(
      offerCounts.map((o) => [o._id.toString(), o.count]),
    );

    const enriched = users.map((u) => {
      const userId = u._id.toString();
      let details = {};

      if (u.role === "candidat") {
        const cand = candidateMap.get(userId);
        if (cand) {
          details = {
            telephone: cand.telephone,
            wilaya: cand.residence?.wilaya || null,
            autoriserProposition: cand.autoriserProposition,
            poste: cand.desiredPosition,
            rechercheActif: cand.rechercheActif,
            isWorking: cand.isWorking,
            ageStatus: cand.ageStatus,
            anemStatus: cand.anem?.status || "not_started",
            anemId: cand.anem?.anemId || null,
            companyName: cand.employment?.companyNameSnapshot || null,
          };
        }
      }

      if (u.role === "recruteur") {
        const rec = recruiterMap.get(userId);
        if (rec) {
          details = {
            entreprise: rec.companyId?.name || null,
            entrepriseStatus: rec.companyId?.status || null,
            entrepriseAnem: rec.companyId?.anem?.status || null,
            position: rec.position,
            telephone: rec.telephone,
            wilaya: rec.wilaya,
            hasCompany: !!rec.companyId,
            offres: offerCountMap.get(rec._id.toString()) || 0,
          };
        }
      }

      return { ...u, details };
    });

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

export const banUser = async (req, res) => {
  try {
    const { id } = req.params;
    const { raison } = req.body;

    const user = await User.findById(id);
    if (!user) return res.status(404).json({ msg: "Utilisateur introuvable" });
    if (user.role === "admin")
      return res.status(403).json({ msg: "Impossible de bannir un admin." });

    user.accountStatus = "banned";
    user.suspensionReason = raison || "Non respect des conditions.";
    await user.save();

    await Notification.create({
      userId: user._id,
      message: `Votre compte a été désactivé. Raison : ${
        raison || "Non respect des conditions."
      }`,
      type: "alerte",
    });

    await logAdminAction(
      req.user.id,
      "user_banned",
      { type: "user", id: user._id },
      { reason: raison },
      req,
    );

    res.json({ msg: `Utilisateur ${user.nom} a été banni ⛔` });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const unBanUser = async (req, res) => {
  try {
    const { id } = req.params;

    const user = await User.findById(id);
    if (!user) return res.status(404).json({ msg: "Utilisateur introuvable" });
    if (user.role === "admin") {
      return res.status(400).json({ msg: "Action inutile sur un admin." });
    }
    if (user.accountStatus === "active") {
      return res.status(400).json({ msg: "Cet utilisateur n'est pas banni." });
    }

    user.accountStatus = "active";
    user.suspensionReason = undefined;
    user.suspendedUntil = undefined;
    await user.save();

    await Notification.create({
      userId: user._id,
      message:
        "Bonne nouvelle ! Votre compte a été réactivé par l'administration.",
      type: "info",
    });

    await logAdminAction(
      req.user.id,
      "user_unbanned",
      { type: "user", id: user._id },
      {},
      req,
    );

    res.json({ msg: `L'utilisateur ${user.nom} a été débanni ✅` });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const sendMessageToUser = async (req, res) => {
  try {
    const { id } = req.params;
    const { message } = req.body;

    await Notification.create({
      userId: id,
      message: `Message de l'administration : ${message}`,
      type: "info",
    });

    await logAdminAction(
      req.user.id,
      "user_message_sent",
      { type: "user", id },
      { message },
      req,
    );

    res.json({ msg: "Notification envoyée ✅" });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const getCandidateDetailsAdmin = async (req, res) => {
  try {
    const candidate = await Candidate.findById(req.params.id).populate(
      "userId",
    );
    if (!candidate)
      return res.status(404).json({ msg: "Candidat introuvable" });
    res.json(candidate);
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* ============================================================
   OFFRES (le pipeline ANEM reste le seul lieu de validation)
   ============================================================ */

export const getOfferDetailsAdmin = async (req, res) => {
  try {
    const offer = await Offer.findById(req.params.id)
      .populate("companyId", "name logo status website location anem")
      .populate({
        path: "recruteurId",
        select: "userId position telephone",
        populate: { path: "userId", select: "nom email" },
      });

    if (!offer) return res.status(404).json({ msg: "Offre introuvable." });
    res.json(offer);
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const updateOfferByAdmin = async (req, res) => {
  try {
    const { id } = req.params;

    const existing = await Offer.findById(id);
    if (!existing) return res.status(404).json({ msg: "Offre introuvable" });
    if (existing.isDead) {
      return res.status(400).json({
        msg: "Cette offre est définitivement refusée et ne peut plus être modifiée.",
        code: "OFFER_DEAD",
      });
    }

    const allowedFields = [
      "titre",
      "description",
      "requirements",
      "domaine",
      "type",
      "salaryMin",
      "salaryMax",
      "experienceLevel",
      "skills",
      "wilaya",
      "visibility",
      "hiresNeeded",
    ];
    const updates = Object.fromEntries(
      Object.entries(req.body).filter(([k]) => allowedFields.includes(k)),
    );

    const offer = await Offer.findByIdAndUpdate(
      id,
      { $set: updates },
      { new: true },
    );

    await logAdminAction(
      req.user.id,
      "offer_updated_by_admin",
      { type: "offer", id: offer._id },
      { updates },
      req,
    );

    res.json({ msg: "Offre modifiée par l'admin ✅", offer });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const toggleOfferVisibility = async (req, res) => {
  try {
    const { id } = req.params;
    const { actif } = req.body;

    const offer = await Offer.findById(id);
    if (!offer) return res.status(404).json({ msg: "Offre introuvable" });

    if (actif && (offer.isDead || offer.validationStatus !== "approved")) {
      return res.status(400).json({
        msg: "Seules les offres approuvées peuvent être activées.",
      });
    }

    offer.actif = !!actif;
    await offer.save();

    await logAdminAction(
      req.user.id,
      actif ? "offer_activated_admin" : "offer_deactivated_admin",
      { type: "offer", id: offer._id },
      {},
      req,
    );

    res.json({
      msg: `Offre ${actif ? "activée" : "désactivée"} avec succès`,
      offer,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const deleteOfferAdmin = async (req, res) => {
  try {
    const { id } = req.params;
    const { motif } = req.body;

    const offer = await Offer.findById(id).populate("recruteurId");
    if (!offer) return res.status(404).json({ msg: "Offre introuvable" });

    const pendingHire = await StatusRequest.findOne({
      offerId: offer._id,
      type: "hire",
      status: "pending",
    }).select("_id");
    if (pendingHire) {
      return res.status(409).json({
        msg: "Une embauche liée à cette offre est en attente de validation. Traitez-la avant de supprimer l'offre.",
        code: "PENDING_HIRE_EXISTS",
        statusRequestId: pendingHire._id,
      });
    }

    if (offer.recruteurId?.userId) {
      await Notification.create({
        userId: offer.recruteurId.userId,
        message: `Votre offre "${offer.titre}" a été supprimée. Motif : ${
          motif || "Non conforme"
        }`,
        type: "alerte",
      });
    }

    await AnemOffer.deleteOne({ offerId: offer._id });
    await Offer.findByIdAndDelete(id);

    await logAdminAction(
      req.user.id,
      "offer_deleted",
      { type: "offer", id },
      { motif },
      req,
    );

    res.json({ msg: "Offre supprimée et recruteur notifié 🗑️" });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* ============================================================
   MATCHING MANUEL
   ============================================================ */

export const getManualSelectionOffers = async (req, res) => {
  try {
    const {
      minProposals,
      maxProposals,
      startDate,
      endDate,
      sortBy = "datePublication",
    } = req.query;

    const pipeline = [
      {
        $match: {
          actif: true,
          candidateSearchMode: "manual",
          validationStatus: "approved",
          isRecruiterDeleted: { $ne: true },
        },
      },
    ];

    if (startDate || endDate) {
      const dateFilter = {};
      if (startDate) dateFilter.$gte = new Date(startDate);
      if (endDate) dateFilter.$lte = new Date(endDate);
      pipeline[0].$match.datePublication = dateFilter;
    }

    pipeline.push({
      $lookup: {
        from: "applications",
        let: { offerId: "$_id" },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  { $eq: ["$offerId", "$$offerId"] },
                  { $eq: ["$source", "admin_proposal"] },
                ],
              },
            },
          },
          { $count: "count" },
        ],
        as: "adminProposals",
      },
    });

    pipeline.push({
      $addFields: {
        proposalCount: {
          $ifNull: [{ $arrayElemAt: ["$adminProposals.count", 0] }, 0],
        },
      },
    });

    if (minProposals !== undefined || maxProposals !== undefined) {
      const countMatch = {};
      if (minProposals !== undefined) countMatch.$gte = parseInt(minProposals);
      if (maxProposals !== undefined) countMatch.$lte = parseInt(maxProposals);
      pipeline.push({ $match: { proposalCount: countMatch } });
    }

    pipeline.push(
      {
        $lookup: {
          from: "recruiters",
          localField: "recruteurId",
          foreignField: "_id",
          as: "recruteur",
        },
      },
      { $unwind: { path: "$recruteur", preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: "companies",
          localField: "companyId",
          foreignField: "_id",
          as: "company",
        },
      },
      { $unwind: { path: "$company", preserveNullAndEmptyArrays: true } },
      {
        $sort:
          sortBy === "lastModified"
            ? { updatedAt: -1 }
            : { datePublication: -1 },
      },
    );

    const offers = await Offer.aggregate(pipeline);
    res.json(offers);
  } catch (err) {
    console.error("Erreur Manual Matching:", err);
    res.status(500).json({ msg: err.message });
  }
};

export const proposeCandidateToOffer = async (req, res) => {
  try {
    const { candidatId, offreId } = req.body;

    const offer = await Offer.findById(offreId).populate("recruteurId");
    if (!offer) return res.status(404).json({ msg: "Offre introuvable" });

    let candidate = await Candidate.findById(candidatId).populate("userId");
    if (!candidate) {
      candidate = await Candidate.findOne({ userId: candidatId }).populate(
        "userId",
      );
    }
    if (!candidate)
      return res.status(404).json({ msg: "Candidat introuvable" });

    if (!candidate.userId?.emailVerified) {
      return res.status(400).json({ msg: "Email candidat non vérifié." });
    }

    const propCompletion = calculateProfileCompletion(
      candidate,
      candidate.userId,
    );
    const propEligibility = await getFullEligibility(
      candidate,
      candidate.userId,
      propCompletion,
    );

    if (!propEligibility.canApply) {
      return res.status(403).json({
        msg: `Ce candidat n'est pas éligible : ${
          REASON_MESSAGES[propEligibility.reasonCode] || "condition non remplie"
        }`,
        code: propEligibility.reasonCode,
      });
    }
    if (!candidate.autoriserProposition) {
      return res
        .status(403)
        .json({ msg: "Ce candidat refuse les propositions." });
    }
    if (!candidate.cvs || candidate.cvs.length === 0) {
      return res.status(400).json({
        msg: "Impossible de proposer ce candidat : il n'a pas de CV.",
      });
    }

    const existingApp = await Application.findOne({
      offerId: offreId,
      candidateId: candidate._id,
    });
    if (existingApp) {
      return res.status(400).json({ msg: "Candidat déjà positionné." });
    }

    const lastCv = candidate.cvs[candidate.cvs.length - 1].url;

    await Application.create({
      offerId: offreId,
      candidateId: candidate._id,
      cvUrl: lastCv,
      candidateStatus: "envoyee",
      recruiterStatus: "nouvelle",
      source: "admin_proposal",
      proposedBy: req.user.id,
      proposedAt: new Date(),
      coverLetter:
        "Recommandation Admin : ce profil correspond aux critères de l'offre.",
      offerSnapshot: {
        titre: offer.titre,
        companyId: offer.companyId,
        type: offer.type,
      },
    });

    const { syncNombreCandidatures } =
      await import("./recruitmentFlowController.js");
    await Offer.findByIdAndUpdate(offer._id, {
      $inc: { candidaturesRecues: 1 },
    });
    await syncNombreCandidatures(offer._id);

    if (offer.recruteurId?.userId) {
      await Notification.create({
        userId: offer.recruteurId.userId,
        message: `Un administrateur vous a proposé un candidat (${candidate.userId.nom}) pour votre offre "${offer.titre}".`,
        type: "validation",
        meta: { category: "application" },
      });
    }
    await Notification.create({
      userId: candidate.userId._id,
      message: `Votre profil a été recommandé par un administrateur pour l'offre "${offer.titre}".`,
      type: "info",
      meta: { category: "application" },
    });

    await logAdminAction(
      req.user.id,
      "candidate_proposed",
      { type: "application" },
      { offerId: offreId, candidateId: candidate._id },
      req,
    );

    const currentProposals = await Application.countDocuments({
      offerId: offreId,
      source: "admin_proposal",
    });

    let msg = "Candidat proposé avec succès ✅";
    if (offer.hiresNeeded && currentProposals >= offer.hiresNeeded) {
      msg += ` (quota atteint : ${currentProposals}/${offer.hiresNeeded})`;
    }

    res.json({ msg, currentProposals, hiresNeeded: offer.hiresNeeded });
  } catch (err) {
    console.error(err);
    res.status(500).json({ msg: err.message });
  }
};

/* ============================================================
   STATISTIQUES & LOGS
   ============================================================ */

export const getGlobalStats = async (req, res) => {
  try {
    const now = new Date();
    const fifteenMinutesAgo = new Date(now - 15 * 60 * 1000);
    const thirtyDaysAgo = new Date(now - 30 * 24 * 60 * 60 * 1000);

    const [
      onlineUsers,
      totalUsers,
      newUsersThisMonth,
      usersByRole,
      totalOffres,
      offresActives,
      pendingOffers,
      anemOffersToProcess,
      newOffersThisMonth,
      applicationStats,
      companyRequestsPending,
      companyAnemPending,
      totalCompanies,
      activeCompanies,
      companiesWithoutRecruiter,
      openTickets,
      pendingCandidateAnem,
      recentAdminActions,
      pendingStatusRequests,
      pendingSeniorPermissions, // ← AJOUTER
    ] = await Promise.all([
      User.countDocuments({ derniereConnexion: { $gt: fifteenMinutesAgo } }),
      User.countDocuments(),
      User.countDocuments({ createdAt: { $gte: thirtyDaysAgo } }),
      User.aggregate([{ $group: { _id: "$role", count: { $sum: 1 } } }]),
      Offer.countDocuments(),
      Offer.countDocuments({
        actif: true,
        validationStatus: "approved",
        isRecruiterDeleted: { $ne: true },
        isDeletedByRecruiter: { $ne: true },
      }),
      AnemOffer.countDocuments({ status: "pending_review" }),

      AnemOffer.countDocuments({
        status: { $in: ["pending_review", "content_approved"] },
      }),
      Offer.countDocuments({ createdAt: { $gte: thirtyDaysAgo } }),
      Application.aggregate([
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ]),
      CompanyRequest.countDocuments({
        status: { $in: ["pending", "info_requested"] },
      }),

      AnemRegistration.countDocuments({
        status: { $in: ["pending", "in_progress"] }, // ← modifié
      }),
      Company.countDocuments(),
      Company.countDocuments({ status: "active", "anem.status": "registered" }),
      Company.aggregate([
        {
          $lookup: {
            from: "recruiters",
            localField: "_id",
            foreignField: "companyId",
            as: "r",
          },
        },
        { $match: { $expr: { $eq: [{ $size: "$r" }, 0] } } },
        { $count: "count" },
      ]),
      SupportTicket.countDocuments({
        status: { $in: ["open", "in_progress"] },
      }),
      CandidateAnemRegistration.countDocuments({
        status: { $in: ["pending", "pending_verification", "in_progress"] }, // ← modifié
      }),

      AdminLog.find()
        .populate("adminId", "nom")
        .sort({ createdAt: -1 })
        .limit(10),
      StatusRequest.countDocuments({
        status: "pending",
      }),
      Candidate.countDocuments({
        ageStatus: "senior",
        "seniorPermission.status": "pending",
      }),
    ]);

    const roleMap = {};
    usersByRole.forEach((r) => (roleMap[r._id] = r.count));

    const statsCandidatures = {};
    applicationStats.forEach((s) => (statsCandidatures[s._id] = s.count));

    const anemCandidatesTotal = pendingCandidateAnem + pendingSeniorPermissions;

    const pendingTasks = {
      companyRequests: companyRequestsPending,
      companyAnem: companyAnemPending,
      offers: anemOffersToProcess,
      tickets: openTickets,
      anemCandidates: anemCandidatesTotal,
      statusRequests: pendingStatusRequests,
      total:
        companyRequestsPending +
        companyAnemPending +
        anemOffersToProcess +
        openTickets +
        anemCandidatesTotal +
        pendingStatusRequests,
    };

    res.json({
      users: {
        online: onlineUsers,
        total: totalUsers,
        newThisMonth: newUsersThisMonth,
        byRole: roleMap,
      },
      offres: {
        total: totalOffres,
        actives: offresActives,
        pending: pendingOffers,
        newThisMonth: newOffersThisMonth,
      },
      companies: {
        total: totalCompanies,
        active: activeCompanies,
        withoutRecruiter: companiesWithoutRecruiter[0]?.count || 0,
      },
      candidatures: statsCandidatures,
      pendingTasks,
      recentAdminActions,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const getTrends = async (req, res) => {
  try {
    const { period = "30" } = req.query;
    const days = parseInt(period);
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - days);

    const [rawUsers, rawOffers, rawApplications] = await Promise.all([
      User.aggregate([
        { $match: { createdAt: { $gte: startDate } } },
        {
          $group: {
            _id: {
              date: {
                $dateToString: { format: "%Y-%m-%d", date: "$createdAt" },
              },
            },
            count: { $sum: 1 },
          },
        },
      ]),
      Offer.aggregate([
        { $match: { createdAt: { $gte: startDate } } },
        {
          $group: {
            _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } },
            count: { $sum: 1 },
          },
        },
      ]),
      Application.aggregate([
        { $match: { datePostulation: { $gte: startDate } } },
        {
          $group: {
            _id: {
              $dateToString: { format: "%Y-%m-%d", date: "$datePostulation" },
            },
            count: { $sum: 1 },
          },
        },
      ]),
    ]);

    const statsMap = new Map();
    for (let i = 0; i < days; i++) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const dateStr = d.toISOString().split("T")[0];
      statsMap.set(dateStr, {
        date: dateStr,
        users: 0,
        offers: 0,
        applications: 0,
      });
    }

    rawUsers.forEach((u) => {
      if (statsMap.has(u._id.date)) statsMap.get(u._id.date).users += u.count;
    });
    rawOffers.forEach((o) => {
      if (statsMap.has(o._id)) statsMap.get(o._id).offers += o.count;
    });
    rawApplications.forEach((a) => {
      if (statsMap.has(a._id)) statsMap.get(a._id).applications += a.count;
    });

    const chartData = Array.from(statsMap.values()).sort(
      (a, b) => new Date(a.date) - new Date(b.date),
    );

    res.json({ data: chartData, period: days });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export const getAdminLogs = async (req, res) => {
  try {
    const {
      page = 1,
      limit = 50,
      adminId,
      action,
      startDate,
      endDate,
    } = req.query;

    let query = {};
    if (adminId) query.adminId = adminId;
    if (action) query.action = action;
    if (startDate || endDate) {
      query.createdAt = {};
      if (startDate) query.createdAt.$gte = new Date(startDate);
      if (endDate) query.createdAt.$lte = new Date(endDate);
    }

    const logs = await AdminLog.find(query)
      .populate("adminId", "nom email")
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(parseInt(limit));

    const total = await AdminLog.countDocuments(query);

    res.json({
      data: logs,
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
