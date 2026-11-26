// controllers/adminCompanyController.js
import Company from "../models/Company.js";
import Recruiter from "../models/Recruiter.js";
import Offer from "../models/Offer.js";
import AnemOffer from "../models/AnemOffer.js";
import AnemRegistration from "../models/AnemRegistration.js";
import CompanyRequest from "../models/CompanyRequest.js";
import Candidate from "../models/Candidate.js";
import { logAdminAction } from "../models/AdminLog.js";
import {
  suspendCompany,
  unsuspendCompany,
  deleteCompanyByAdmin,
} from "../services/companyLifecycle.js";

/* ============================================================
   LISTE — surveillance en lecture seule
   ============================================================ */

/** GET /api/admin/companies */
export const getCompanies = async (req, res) => {
  try {
    const {
      status,
      anemStatus,
      wilaya,
      search,
      recruiterCount,
      page = 1,
      limit = 20,
      sortBy = "createdAt",
      sortOrder = "desc",
    } = req.query;

    const match = {};
    if (status && status !== "all") match.status = status;
    if (anemStatus && anemStatus !== "all") match["anem.status"] = anemStatus;
    if (wilaya) match.wilaya = { $regex: new RegExp(wilaya, "i") };
    if (search) {
      const rx = { $regex: search.trim(), $options: "i" };
      match.$or = [
        { name: rx },
        { industry: rx },
        { "anem.anemId": rx },
        { "legal.nif": rx },
        { "legal.numeroRc": rx },
      ];
    }

    const pipeline = [
      { $match: match },
      {
        $lookup: {
          from: "recruiters",
          localField: "_id",
          foreignField: "companyId",
          as: "recruiters",
        },
      },
      {
        $lookup: {
          from: "offers",
          let: { cid: "$_id" },
          pipeline: [
            {
              $match: {
                $expr: { $eq: ["$companyId", "$$cid"] },
                isRecruiterDeleted: { $ne: true },
              },
            },
            { $count: "count" },
          ],
          as: "offerAgg",
        },
      },
      {
        $lookup: {
          from: "candidates",
          let: { cid: "$_id" },
          pipeline: [
            {
              $match: {
                $expr: { $eq: ["$employment.companyId", "$$cid"] },
                isWorking: true,
              },
            },
            { $count: "count" },
          ],
          as: "employeeAgg",
        },
      },
      {
        $addFields: {
          recruitersCount: { $size: "$recruiters" },
          offersCount: {
            $ifNull: [{ $arrayElemAt: ["$offerAgg.count", 0] }, 0],
          },
          employeesCount: {
            $ifNull: [{ $arrayElemAt: ["$employeeAgg.count", 0] }, 0],
          },
        },
      },
    ];

    if (recruiterCount === "0") {
      pipeline.push({ $match: { recruitersCount: 0 } });
    } else if (recruiterCount === "1+") {
      pipeline.push({ $match: { recruitersCount: { $gte: 1 } } });
    }

    pipeline.push({
      $project: {
        recruiters: 0,
        offerAgg: 0,
        employeeAgg: 0,
        modificationHistory: 0,
      },
    });

    const countPipeline = [...pipeline, { $count: "total" }];
    pipeline.push(
      { $sort: { [sortBy]: sortOrder === "desc" ? -1 : 1 } },
      { $skip: (page - 1) * limit },
      { $limit: parseInt(limit) },
    );

    const [data, countRes] = await Promise.all([
      Company.aggregate(pipeline),
      Company.aggregate(countPipeline),
    ]);

    const total = countRes[0]?.total || 0;

    res.json({
      data,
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

/** GET /api/admin/companies/stats */
export const getCompanyStats = async (req, res) => {
  try {
    const [byStatus, byAnem, orphans, total] = await Promise.all([
      Company.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]),
      Company.aggregate([
        { $group: { _id: "$anem.status", count: { $sum: 1 } } },
      ]),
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
      Company.countDocuments(),
    ]);

    const statusMap = {};
    byStatus.forEach((s) => (statusMap[s._id] = s.count));
    const anemMap = {};
    byAnem.forEach((s) => (anemMap[s._id] = s.count));

    res.json({
      total,
      byStatus: statusMap,
      byAnemStatus: anemMap,
      withoutRecruiter: orphans[0]?.count || 0,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/** GET /api/admin/companies/:id */
export const getCompanyDetails = async (req, res) => {
  try {
    const { id } = req.params;
    const company = await Company.findById(id)
      .populate("createdByUserId", "nom email")
      .populate("activatedBy", "nom")
      .populate("suspension.suspendedBy", "nom");

    if (!company)
      return res.status(404).json({ msg: "Entreprise introuvable." });

    const [recruiters, offers, employees, requests, registration] =
      await Promise.all([
        Recruiter.find({ companyId: id })
          .populate("userId", "nom email accountStatus")
          .select("position telephone wilaya joinedCompanyAt joinedVia"),
        Offer.find({ companyId: id })
          .populate({
            path: "recruteurId",
            select: "userId position",
            populate: { path: "userId", select: "nom" },
          })
          .select(
            "titre type wilaya actif isDead validationStatus nombreCandidatures datePublication createdAt isRecruiterDeleted",
          )
          .sort({ createdAt: -1 })
          .lean(),
        Candidate.find({ isWorking: true, "employment.companyId": id })
          .populate("userId", "nom email")
          .select("userId telephone profilePicture employment anem")
          .lean(),
        CompanyRequest.find({ companyId: id })
          .populate("userId", "nom email")
          .populate("adminId", "nom")
          .select(
            "type status message declaredAnemId decisionReason createdAt resolvedAt",
          )
          .sort({ createdAt: -1 })
          .lean(),
        AnemRegistration.findOne({ companyId: id })
          .select("-auditLog")
          .populate("verifiedBy", "nom")
          .lean(),
      ]);

    /* Pipeline de chaque offre */
    const anemOffers = await AnemOffer.find({
      offerId: { $in: offers.map((o) => o._id) },
    })
      .select("offerId status cooldownEndsAt publishedAt")
      .lean();
    const pipelineMap = new Map(
      anemOffers.map((a) => [a.offerId.toString(), a]),
    );

    /* Regroupement des offres par recruteur */
    const grouped = {};
    offers.forEach((o) => {
      const key = o.recruteurId?._id?.toString() || "orphan";
      if (!grouped[key]) {
        grouped[key] = {
          recruiterId: o.recruteurId?._id || null,
          recruiterName: o.recruteurId?.userId?.nom || "Recruteur retiré",
          offers: [],
        };
      }
      const p = pipelineMap.get(o._id.toString());
      grouped[key].offers.push({
        ...o,
        pipelineStatus: p?.status || null,
        cooldownEndsAt: p?.cooldownEndsAt || null,
        publishedAt: p?.publishedAt || null,
      });
    });

    res.json({
      company: {
        ...company.toObject(),
        canPostOffers: company.canPostOffers(),
        isJoinable: company.isJoinable(),
        isAnemRegistered: company.isAnemRegistered(),
      },
      recruiters: recruiters.map((r) => ({
        _id: r._id,
        nom: r.userId?.nom,
        email: r.userId?.email,
        accountStatus: r.userId?.accountStatus,
        position: r.position,
        telephone: r.telephone,
        wilaya: r.wilaya,
        joinedAt: r.joinedCompanyAt,
        joinedVia: r.joinedVia,
      })),
      offersByRecruiter: Object.values(grouped),
      employees: employees.map((c) => ({
        candidateId: c._id,
        nom: c.userId?.nom,
        email: c.userId?.email,
        telephone: c.telephone,
        profilePicture: c.profilePicture,
        anemId: c.anem?.anemId || null,
        bulletinUrl: c.anem?.bulletinUrl || null,
        hiredAt: c.employment?.hiredAt,
        hiredByRecruiterName: c.employment?.hiredByRecruiterNameSnapshot,
      })),
      requestHistory: requests,
      anemRegistration: registration,
      modificationHistory: (company.modificationHistory || [])
        .slice()
        .reverse(),
      counts: {
        recruiters: recruiters.length,
        offers: offers.length,
        employees: employees.length,
      },
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* ============================================================
   LES DEUX SEULES ACTIONS ADMIN
   ============================================================ */

/** POST /api/admin/companies/:id/suspend */
export const suspend = async (req, res) => {
  try {
    const { reason } = req.body;
    if (!reason || !reason.trim()) {
      return res.status(400).json({ msg: "Un motif est requis." });
    }

    const company = await Company.findById(req.params.id);
    if (!company)
      return res.status(404).json({ msg: "Entreprise introuvable." });
    if (company.status === "suspended") {
      return res.status(400).json({ msg: "Entreprise déjà suspendue." });
    }
    if (company.status !== "active") {
      return res.status(400).json({
        msg: "Seule une entreprise active peut être suspendue.",
        currentStatus: company.status,
      });
    }

    await suspendCompany(company, {
      reason: reason.trim(),
      adminUserId: req.user.id,
    });

    await logAdminAction(
      req.user.id,
      "company_suspended",
      { type: "company", id: company._id },
      { reason },
      req,
    );

    res.json({ msg: "Entreprise suspendue ⛔", status: company.status });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/** POST /api/admin/companies/:id/unsuspend */
export const unsuspend = async (req, res) => {
  try {
    const company = await Company.findById(req.params.id);
    if (!company)
      return res.status(404).json({ msg: "Entreprise introuvable." });
    if (company.status !== "suspended") {
      return res
        .status(400)
        .json({ msg: "Cette entreprise n'est pas suspendue." });
    }

    await unsuspendCompany(company, { adminUserId: req.user.id });

    await logAdminAction(
      req.user.id,
      "company_unsuspended",
      { type: "company", id: company._id },
      {},
      req,
    );

    res.json({ msg: "Suspension levée ✅", status: company.status });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/** DELETE /api/admin/companies/:id */
export const remove = async (req, res) => {
  try {
    const company = await Company.findById(req.params.id);
    if (!company)
      return res.status(404).json({ msg: "Entreprise introuvable." });

    const companyName = company.name;
    const companyId = company._id;

    const result = await deleteCompanyByAdmin(company, {
      adminUserId: req.user.id,
    });

    await logAdminAction(
      req.user.id,
      "company_deleted_by_admin",
      { type: "company", id: companyId },
      { companyName, ...result },
      req,
    );

    res.json({
      msg: `« ${companyName} » a été supprimée. ${result.detachedRecruiters} recruteur(s) détaché(s).`,
      ...result,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

export default {
  getCompanies,
  getCompanyStats,
  getCompanyDetails,
  suspend,
  unsuspend,
  remove,
};
