// controllers/recruiterController.js
import Offer from "../models/Offer.js";
import Recruiter from "../models/Recruiter.js";
import User from "../models/User.js";
import Candidate from "../models/Candidate.js";
import Company from "../models/Company.js";
import CompanyRequest from "../models/CompanyRequest.js";
import AnemRegistration from "../models/AnemRegistration.js";
import AnemOffer from "../models/AnemOffer.js";
import Application from "../models/Application.js";
import Notification from "../models/Notification.js";
import { createAnemOfferV2 } from "./anemOfferController.js";
import { detachRecruiter } from "../services/companyLifecycle.js";
import {
  emitCompanyUpdated,
  getCompanyMemberUserIds,
} from "../services/companySocketEvents.js";

/* ============================================================
   HELPERS
   ============================================================ */

const loadRecruiterOrThrow = async (userId) => {
  const recruiter = await Recruiter.findOne({ userId });
  if (!recruiter) {
    const err = new Error("Profil recruteur introuvable");
    err.status = 404;
    throw err;
  }
  return recruiter;
};

/** État global du recruteur, utilisé par le dashboard et la sidebar. */
const buildRecruiterState = async (recruiter) => {
  const profileComplete = recruiter.hasCompleteProfile();
  const company = recruiter.companyId
    ? await Company.findById(recruiter.companyId)
    : null;

  const activeRequest = await CompanyRequest.findActiveForRecruiter(
    recruiter._id,
  );

  const draft = recruiter.companyId
    ? null
    : await Company.findOne({
        createdByRecruiterId: recruiter._id,
        status: { $in: ["draft", "pending", "rejected"] },
      }).select("-modificationHistory");

  return {
    profileComplete,
    missingProfileFields: recruiter.missingProfileFields(),
    isMember: !!company,
    company,
    draftCompany: draft,
    activeRequest,
    canPostOffers: !!company?.canPostOffers(),
  };
};

/* ============================================================
   ONBOARDING — ÉTAPE UNIQUE : PROFIL PROFESSIONNEL
   ============================================================ */

/** POST /api/recruiters/onboarding/profile */
export const completeRecruiterProfile = async (req, res) => {
  try {
    const recruiter = await loadRecruiterOrThrow(req.user.id);
    const { position, telephone, wilaya } = req.body;

    if (!position?.trim() || !telephone?.trim() || !wilaya?.trim()) {
      return res.status(400).json({
        msg: "Votre poste, votre téléphone et votre wilaya sont requis.",
        code: "PROFILE_INCOMPLETE",
      });
    }

    recruiter.position = position.trim();
    recruiter.telephone = telephone.trim();
    recruiter.wilaya = wilaya.trim();
    recruiter.profileCompletedAt = recruiter.profileCompletedAt || new Date();
    await recruiter.save();

    res.json({
      msg: "Profil professionnel enregistré ✅",
      profileComplete: true,
      nextStep: recruiter.companyId ? "dashboard" : "company",
    });
  } catch (err) {
    res.status(err.status || 500).json({ msg: err.message });
  }
};

/** GET /api/recruiters/profile */
export const getRecruiterProfileEndpoint = async (req, res) => {
  try {
    const recruiter = await Recruiter.findOne({ userId: req.user.id })
      .populate("userId", "nom email emailVerified")
      .populate("companyId");

    if (!recruiter) {
      return res.status(404).json({ msg: "Profil recruteur introuvable" });
    }

    const state = await buildRecruiterState(recruiter);
    const alerts = [];

    if (!recruiter.userId?.emailVerified) {
      alerts.push({
        type: "critical",
        message: "Votre adresse email n'est pas confirmée.",
        action: "verify_email",
      });
    }
    if (!state.profileComplete) {
      alerts.push({
        type: "action_required",
        message:
          "Complétez votre profil professionnel (poste, téléphone, wilaya).",
        action: "profile",
      });
    }
    if (!state.isMember && !state.activeRequest) {
      alerts.push({
        type: "action_required",
        message:
          "Rattachez-vous à une entreprise pour pouvoir publier des offres.",
        action: "company",
      });
    }
    if (state.activeRequest?.hasPendingAdminRequest) {
      alerts.push({
        type: "action_required",
        message:
          "L'administration vous demande une information ou un document.",
        action: "company_request",
      });
    }
    if (state.isMember && !state.canPostOffers) {
      alerts.push({
        type: "warning",
        message:
          state.company?.status === "suspended"
            ? `${state.company.name} est suspendue : la création de nouvelles offres est désactivée.`
            : "Votre entreprise doit être enregistrée auprès de l'ANEM pour publier des offres.",
        action: "company",
      });
    }

    res.json({
      recruiter,
      alerts,
      profileComplete: state.profileComplete,
      missingProfileFields: state.missingProfileFields,
      needsOnboarding: !state.profileComplete,
      isMember: state.isMember,
      canPostOffers: state.canPostOffers,
      activeRequestId: state.activeRequest?._id || null,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/** PUT /api/recruiters/profile */
export const updateRecruiterProfile = async (req, res) => {
  try {
    const { nom, telephone, position, wilaya } = req.body;

    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ msg: "Utilisateur introuvable" });
    if (nom !== undefined && nom.trim()) user.nom = nom.trim();
    await user.save();

    const recruiter = await loadRecruiterOrThrow(req.user.id);
    if (telephone !== undefined) recruiter.telephone = telephone;
    if (position !== undefined) recruiter.position = position;
    if (wilaya !== undefined) recruiter.wilaya = wilaya;
    await recruiter.save();

    res.json({
      msg: "Profil mis à jour ✅",
      user: { nom: user.nom, email: user.email },
      recruiter: {
        telephone: recruiter.telephone,
        position: recruiter.position,
        wilaya: recruiter.wilaya,
      },
      profileComplete: recruiter.hasCompleteProfile(),
      missingProfileFields: recruiter.missingProfileFields(),
    });
  } catch (err) {
    res.status(err.status || 500).json({ msg: err.message });
  }
};

/* ============================================================
   DASHBOARD
   ============================================================ */

/** GET /api/recruiters/dashboard */
export const getRecruiterDashboard = async (req, res) => {
  try {
    const recruiter = await loadRecruiterOrThrow(req.user.id);
    const state = await buildRecruiterState(recruiter);

    const baseAlerts = [];
    if (!state.profileComplete) {
      baseAlerts.push({
        type: "action_required",
        message: "Complétez votre profil professionnel pour continuer.",
        action: "profile",
      });
    }

    /* --- Aucun rattachement : état vide --- */
    if (!state.isMember) {
      if (state.activeRequest) {
        baseAlerts.push({
          type: state.activeRequest.hasPendingAdminRequest
            ? "action_required"
            : "info",
          message: state.activeRequest.hasPendingAdminRequest
            ? "L'administration attend une réponse de votre part sur votre demande."
            : "Votre demande est en cours d'examen par l'administration.",
          action: "company",
        });
      } else {
        baseAlerts.push({
          type: "action_required",
          message:
            "Pour publier des offres, vous devez être rattaché à une entreprise.",
          action: "company",
        });
      }

      return res.json({
        needsOnboarding: !state.profileComplete,
        needsCompany: true,
        company: null,
        draftCompany: state.draftCompany,
        activeRequest: state.activeRequest
          ? {
              _id: state.activeRequest._id,
              type: state.activeRequest.type,
              status: state.activeRequest.status,
              hasPendingAdminRequest:
                state.activeRequest.hasPendingAdminRequest,
              companyName: state.activeRequest.companyNameSnapshot,
              createdAt: state.activeRequest.createdAt,
            }
          : null,
        overview: {
          activeOffers: 0,
          pendingOffers: 0,
          actionRequiredOffers: 0,
          deadOffers: 0,
          totalApplications: 0,
          newApplicationsThisWeek: 0,
          employeeCount: 0,
        },
        applicationsByStatus: {},
        topOffers: [],
        recentApplications: [],
        anem: {
          status: "not_started",
          anemId: null,
          isRegistered: false,
          canPublish: false,
          pipeline: {},
        },
        alerts: baseAlerts,
      });
    }

    /* --- Membre d'une entreprise --- */
    const company = state.company;
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const myOfferIds = await Offer.find({
      recruteurId: recruiter._id,
    }).distinct("_id");

    const [
      activeOffers,
      pendingOffers,
      actionRequiredOffers,
      deadOffers,
      totalApplications,
      newApplicationsThisWeek,
      applicationsByStatus,
      topOffers,
      recentApplications,
      pipelineCounts,
      employeeCount,
      companyOfferCount,
    ] = await Promise.all([
      Offer.countDocuments({
        recruteurId: recruiter._id,
        actif: true,
        validationStatus: "approved",
        isRecruiterDeleted: { $ne: true },
        isDeletedByRecruiter: { $ne: true },
      }),
      Offer.countDocuments({
        recruteurId: recruiter._id,
        validationStatus: "pending_review",
        isRecruiterDeleted: { $ne: true },
        isDeletedByRecruiter: { $ne: true },
      }),
      Offer.countDocuments({
        recruteurId: recruiter._id,
        validationStatus: "changes_requested",
        isRecruiterDeleted: { $ne: true },
        isDeletedByRecruiter: { $ne: true },
      }),
      Offer.countDocuments({
        recruteurId: recruiter._id,
        isDead: true,
        isRecruiterDeleted: { $ne: true },
        isDeletedByRecruiter: { $ne: true },
      }),
      Application.countDocuments({ offerId: { $in: myOfferIds } }),
      Application.countDocuments({
        offerId: { $in: myOfferIds },
        datePostulation: { $gte: sevenDaysAgo },
      }),
      Application.aggregate([
        { $match: { offerId: { $in: myOfferIds } } },
        { $group: { _id: "$recruiterStatus", count: { $sum: 1 } } },
      ]),
      Offer.find({
        recruteurId: recruiter._id,
        actif: true,
        isRecruiterDeleted: { $ne: true },
      })
        .sort({ nombreCandidatures: -1 })
        .limit(5)
        .select("titre nombreCandidatures datePublication actif type"),
      Application.find({ offerId: { $in: myOfferIds } })
        .populate({
          path: "candidateId",
          select: "profilePicture",
          populate: { path: "userId", select: "nom" },
        })
        .populate("offerId", "titre")
        .sort({ datePostulation: -1 })
        .limit(10),
      AnemOffer.aggregate([
        { $match: { recruiterId: recruiter._id } },
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ]),
      Candidate.countDocuments({
        isWorking: true,
        "employment.companyId": company._id,
      }),
      Offer.countDocuments({
        companyId: company._id,
        isRecruiterDeleted: { $ne: true },
      }),
    ]);

    const statusMap = {};
    applicationsByStatus.forEach((s) => (statusMap[s._id] = s.count));
    const pipelineMap = {};
    pipelineCounts.forEach((s) => (pipelineMap[s._id] = s.count));

    const alerts = [...baseAlerts];
    if (company.status === "suspended") {
      alerts.push({
        type: "error",
        message: `${company.name} est suspendue par l'administration. Motif : ${
          company.suspension?.reason || "non précisé"
        }`,
      });
    }
    if (!company.isAnemRegistered()) {
      alerts.push({
        type: "action_required",
        message:
          "Votre entreprise doit être enregistrée auprès de l'ANEM pour publier des offres.",
        action: "company",
      });
    }
    if (pendingOffers > 0) {
      alerts.push({
        type: "info",
        message: `${pendingOffers} offre(s) en cours de traitement.`,
      });
    }
    if (actionRequiredOffers > 0) {
      alerts.push({
        type: "action_required",
        message: `${actionRequiredOffers} offre(s) nécessitent une correction.`,
      });
    }
    if (deadOffers > 0) {
      alerts.push({
        type: "error",
        message: `${deadOffers} offre(s) définitivement refusée(s) — à supprimer.`,
      });
    }

    res.json({
      needsOnboarding: false,
      needsCompany: false,
      overview: {
        activeOffers,
        pendingOffers,
        actionRequiredOffers,
        deadOffers,
        totalApplications,
        newApplicationsThisWeek,
        employeeCount,
        companyOfferCount,
      },
      applicationsByStatus: statusMap,
      topOffers,
      recentApplications,
      company: {
        _id: company._id,
        name: company.name,
        logo: company.logo,
        status: company.status,
        isSuspended: company.status === "suspended",
      },
      anem: {
        status: company.anem?.status || "not_started",
        anemId: company.anem?.anemId || null,
        isRegistered: company.isAnemRegistered(),
        canPublish: company.canPostOffers(),
        pipeline: pipelineMap,
      },
      alerts,
    });
  } catch (err) {
    res.status(err.status || 500).json({ msg: err.message });
  }
};

/** GET /api/recruiters/badge-counts */
export const getRecruiterBadgeCounts = async (req, res) => {
  try {
    const recruiter = await Recruiter.findOne({ userId: req.user.id }).select(
      "_id companyId",
    );
    if (!recruiter) {
      return res.json({
        conversations: 0,
        interviews: 0,
        applications: 0,
        requests: 0,
        companyRequest: 0,
        offers: 0,
      });
    }

    // Demande d'entreprise en attente d'une réponse de MA part
    const companyReq = await CompanyRequest.countDocuments({
      recruiterId: recruiter._id,
      status: "info_requested",
    });

    // Correction ANEM demandée sur l'entreprise (membre OU brouillon créé par moi)
    const anemCompanyId =
      recruiter.companyId ||
      (
        await Company.findOne({
          createdByRecruiterId: recruiter._id,
        }).select("_id")
      )?._id;

    const anemCorrection = anemCompanyId
      ? await AnemRegistration.countDocuments({
          companyId: anemCompanyId,
          status: "pending_correction",
        })
      : 0;

    if (!recruiter.companyId) {
      return res.json({
        conversations: 0,
        interviews: 0,
        applications: 0,
        requests: 0,
        companyRequest: companyReq + anemCorrection,
        offers: 0,
      });
    }

    const Conversation = (await import("../models/Conversation.js")).default;
    const Interview = (await import("../models/Interview.js")).default;
    const StatusRequest = (await import("../models/StatusRequest.js")).default;

    const myOfferIds = await Offer.find({
      recruteurId: recruiter._id,
    }).distinct("_id");

    const [convAgg, interviews, newApps, awaiting, offersToFix] =
      await Promise.all([
        Conversation.aggregate([
          {
            $match: {
              recruiterId: recruiter._id,
              status: "active",
              unreadByRecruiter: { $gt: 0 },
            },
          },
          { $count: "count" },
        ]),
        Interview.countDocuments({
          recruiterId: recruiter._id,
          status: { $in: ["rescheduled_by_candidate", "pending_feedback"] },
        }),
        Application.countDocuments({
          offerId: { $in: myOfferIds },
          seenByRecruiter: false,
          deletedByRecruiter: { $ne: true },
          recruiterStatus: {
            $nin: ["annulee_par_candidat", "retiree_par_candidat", "refusee"],
          },
        }),
        StatusRequest.countDocuments({
          companyId: recruiter.companyId,
          type: "resignation",
          status: "awaiting_recruiter",
        }),
        Offer.countDocuments({
          recruteurId: recruiter._id,
          isRecruiterDeleted: { $ne: true },
          isDeletedByRecruiter: { $ne: true },
          $or: [{ validationStatus: "changes_requested" }, { isDead: true }],
        }),
      ]);

    res.json({
      conversations: convAgg[0]?.count || 0,
      interviews,
      applications: newApps,
      requests: awaiting,
      companyRequest: companyReq + anemCorrection,
      offers: offersToFix,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* ============================================================
   MON ENTREPRISE
   ============================================================ */

/** GET /api/recruiters/company — page pivot du recruteur. */
export const getMyCompany = async (req, res) => {
  try {
    const recruiter = req.recruiter;
    const state = await buildRecruiterState(recruiter);

    if (!state.isMember) {
      return res.json({
        isMember: false,
        profileComplete: state.profileComplete,
        missingProfileFields: state.missingProfileFields,
        draftCompany: state.draftCompany,
        activeRequest: state.activeRequest
          ? {
              _id: state.activeRequest._id,
              type: state.activeRequest.type,
              status: state.activeRequest.status,
              companyName: state.activeRequest.companyNameSnapshot,
              hasPendingAdminRequest:
                state.activeRequest.hasPendingAdminRequest,
              createdAt: state.activeRequest.createdAt,
            }
          : null,
      });
    }

    const company = state.company;
    const [teamCount, employeeCount, offerCount, registration] =
      await Promise.all([
        Recruiter.countDocuments({ companyId: company._id }),
        Candidate.countDocuments({
          isWorking: true,
          "employment.companyId": company._id,
        }),
        Offer.countDocuments({
          companyId: company._id,
          isRecruiterDeleted: { $ne: true },
        }),
        company.anem?.registrationId
          ? AnemRegistration.findById(company.anem.registrationId)
              .select("status correctionRequest failureReason verifiedAnemId")
              .lean()
          : null,
      ]);

    res.json({
      isMember: true,
      profileComplete: state.profileComplete,
      company,
      counts: { team: teamCount, employees: employeeCount, offers: offerCount },
      anem: {
        status: company.anem?.status || "not_started",
        anemId: company.anem?.anemId || null,
        bulletinUrl: company.anem?.bulletinUrl || null,
        registeredAt: company.anem?.registeredAt || null,
        failureReason: company.anem?.failureReason || null,
        isRegistered: company.isAnemRegistered(),
        registration,
      },
      canPostOffers: company.canPostOffers(),
      isJoinable: company.isJoinable(),
      joinedAt: recruiter.joinedCompanyAt,
      joinedVia: recruiter.joinedVia,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/** GET /api/recruiters/companies/search?q= — uniquement les entreprises rejoignables. */
export const searchJoinableCompanies = async (req, res) => {
  try {
    if (req.recruiter?.companyId) {
      return res.status(400).json({
        msg: "Vous êtes déjà rattaché à une entreprise.",
        code: "ALREADY_MEMBER",
      });
    }

    const { q = "", limit = 20 } = req.query;
    const query = Company.joinableFilter();

    if (q.trim().length > 0) {
      const escaped = q.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      query.name = { $regex: escaped, $options: "i" };
    }

    const companies = await Company.aggregate([
      { $match: query },
      { $sort: { name: 1 } },
      { $limit: Math.min(parseInt(limit) || 20, 50) },
      {
        $lookup: {
          from: "recruiters",
          localField: "_id",
          foreignField: "companyId",
          as: "recruiters",
        },
      },
      {
        $project: {
          name: 1,
          logo: 1,
          industry: 1,
          location: 1,
          wilaya: 1,
          status: 1,
          "anem.status": 1,
          recruitersCount: { $size: "$recruiters" },
        },
      },
    ]);

    res.json(companies);
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/** PUT /api/recruiters/company — tous les membres peuvent modifier. */
export const updateCompanyDetails = async (req, res) => {
  try {
    const recruiter = req.recruiter;
    const company = req.company;

    const editable = [
      "name",
      "logo",
      "website",
      "description",
      "industry",
      "location",
      "wilaya",
      "size",
    ];

    const changed = [];
    for (const field of editable) {
      if (req.body[field] !== undefined && req.body[field] !== company[field]) {
        company[field] = req.body[field];
        changed.push(field);
      }
    }

    if (changed.length === 0) {
      return res.json({ msg: "Aucune modification.", company });
    }

    const user = await User.findById(req.user.id).select("nom");
    company.recordModification({
      recruiterId: recruiter._id,
      userId: req.user.id,
      nom: user?.nom,
      fields: changed,
    });

    try {
      await company.save();
    } catch (e) {
      if (e.code === 11000) {
        return res.status(409).json({
          msg: "Une autre entreprise publique porte déjà ce nom.",
          code: "DUPLICATE_COMPANY_NAME",
        });
      }
      throw e;
    }

    const memberIds = await getCompanyMemberUserIds(company._id);
    await Promise.all(
      memberIds
        .filter((id) => id !== req.user.id.toString())
        .map((uid) =>
          Notification.create({
            userId: uid,
            message: `${user?.nom || "Un recruteur"} a modifié la fiche entreprise (${changed.join(", ")}).`,
            type: "info",
            meta: { category: "company", companyId: company._id },
          }),
        ),
    );

    await emitCompanyUpdated(company._id, {
      modifiedFields: changed,
      by: user?.nom,
    });

    res.json({
      msg: "Informations de l'entreprise mises à jour ✅",
      company,
      modifiedFields: changed,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/** GET /api/recruiters/company/team */
export const getCompanyTeam = async (req, res) => {
  try {
    const team = await Recruiter.find({ companyId: req.company._id })
      .populate("userId", "nom email")
      .select("position telephone wilaya joinedCompanyAt joinedVia createdAt");

    res.json(
      team.map((r) => ({
        _id: r._id,
        nom: r.userId?.nom,
        email: r.userId?.email,
        position: r.position,
        telephone: r.telephone,
        wilaya: r.wilaya,
        joinedAt: r.joinedCompanyAt,
        joinedVia: r.joinedVia,
        isMe: r._id.toString() === req.recruiter._id.toString(),
      })),
    );
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/** GET /api/recruiters/company/employees */
export const getCompanyEmployees = async (req, res) => {
  try {
    const recruiter = req.recruiter;
    const { byRecruiter, search, page = 1, limit = 20 } = req.query;

    const query = {
      isWorking: true,
      "employment.companyId": req.company._id,
    };

    if (byRecruiter) {
      query["employment.hiredByRecruiterId"] =
        byRecruiter === "me" ? recruiter._id : byRecruiter;
    }

    if (search) {
      const rx = { $regex: search, $options: "i" };
      const users = await User.find({
        $or: [{ nom: rx }, { email: rx }],
      }).select("_id");
      query.userId = { $in: users.map((u) => u._id) };
    }

    const skip = (page - 1) * limit;

    const [employees, total] = await Promise.all([
      Candidate.find(query)
        .sort({ "employment.hiredAt": -1 })
        .skip(skip)
        .limit(parseInt(limit))
        .populate("userId", "nom email")
        .select(
          "userId telephone profilePicture desiredPosition residence employment anem.anemId anem.bulletinUrl",
        )
        .lean(),
      Candidate.countDocuments(query),
    ]);

    res.json({
      data: employees.map((c) => ({
        candidateId: c._id,
        nom: c.userId?.nom,
        email: c.userId?.email,
        telephone: c.telephone,
        profilePicture: c.profilePicture,
        desiredPosition: c.desiredPosition,
        wilaya: c.residence?.wilaya,
        anemId: c.anem?.anemId || null,
        bulletinUrl: c.anem?.bulletinUrl || null,
        hiredAt: c.employment?.hiredAt,
        hiredByRecruiterName: c.employment?.hiredByRecruiterNameSnapshot,
        hiredByMe:
          c.employment?.hiredByRecruiterId?.toString() ===
          recruiter._id.toString(),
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

/** GET /api/recruiters/company/offers — toutes les offres de l'entreprise, en lecture. */
export const getCompanyOffers = async (req, res) => {
  try {
    const recruiter = req.recruiter;
    const offers = await Offer.find({
      companyId: req.company._id,
      isRecruiterDeleted: { $ne: true },
      isDeletedByRecruiter: { $ne: true },
    })
      .populate({
        path: "recruteurId",
        select: "userId position",
        populate: { path: "userId", select: "nom" },
      })
      .sort({ createdAt: -1 })
      .lean();

    const anemOffers = await AnemOffer.find({
      offerId: { $in: offers.map((o) => o._id) },
    })
      .select("offerId status cooldownEndsAt publishedAt")
      .lean();
    const map = new Map(anemOffers.map((a) => [a.offerId.toString(), a]));

    res.json(
      offers.map((o) => {
        const p = map.get(o._id.toString());
        const isMine =
          o.recruteurId?._id?.toString() === recruiter._id.toString();
        return {
          _id: o._id,
          titre: o.titre,
          type: o.type,
          wilaya: o.wilaya,
          actif: o.actif,
          isDead: o.isDead,
          validationStatus: o.validationStatus,
          nombreCandidatures: o.nombreCandidatures,
          datePublication: o.datePublication,
          createdAt: o.createdAt,
          pipelineStatus: p?.status || null,
          cooldownEndsAt: p?.cooldownEndsAt || null,
          publishedAt: p?.publishedAt || null,
          owner: {
            recruiterId: o.recruteurId?._id,
            nom: o.recruteurId?.userId?.nom,
            position: o.recruteurId?.position,
          },
          isMine,
          canManage: isMine,
        };
      }),
    );
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/** POST /api/recruiters/company/leave */
export const leaveCompany = async (req, res) => {
  try {
    const recruiter = req.recruiter;
    const result = await detachRecruiter(recruiter, {
      reason: "left_by_recruiter",
      performedBy: req.user.id,
      notifyTeam: true,
      notifyRecruiter: false,
    });

    res.json({
      msg: `Vous avez quitté ${result.companyName || "l'entreprise"}. Vos offres et candidatures en cours ont été clôturées.`,
      ...result,
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/* ============================================================
   OFFRES
   ============================================================ */

/** POST /api/recruiters/offers */
export const createOffer = async (req, res) => {
  try {
    const recruiter = req.recruiter;
    const company = req.company; // garanti actif + ANEM par les middlewares

    const {
      titre,
      description,
      requirements,
      domaine,
      type,
      salaryMin,
      salaryMax,
      experienceLevel,
      skills,
      wilaya,
      visibility,
      candidateSearchMode,
      hiresNeeded,
    } = req.body;

    if (!titre || !description || !requirements) {
      return res.status(400).json({
        msg: "Titre, description et prérequis sont obligatoires.",
      });
    }
    if (candidateSearchMode === "manual" && !hiresNeeded) {
      return res.status(400).json({
        msg: "Le nombre de recrutements est obligatoire pour la sélection manuelle.",
      });
    }

    const newOffer = new Offer({
      recruteurId: recruiter._id,
      companyId: company._id,
      titre,
      description,
      requirements,
      domaine,
      type: type || "full-time",
      salaryMin,
      salaryMax,
      experienceLevel,
      skills: skills || [],
      wilaya: wilaya || company.wilaya,
      hiresNeeded,
      visibility: visibility || {
        isPublic: true,
        acceptsDirectApplications: true,
      },
      candidateSearchMode: candidateSearchMode || "disabled",
      validationStatus: "pending_review",
      actif: false,
      isDead: false,
      datePublication: null,
    });

    const savedOffer = await newOffer.save();

    let anemData = null;
    try {
      anemData = await createAnemOfferV2(
        savedOffer._id,
        recruiter._id,
        company._id,
        company.anem.anemId,
        company.anem.registrationId,
      );
    } catch (anemErr) {
      console.error("createAnemOfferV2 error:", anemErr);
      await Offer.findByIdAndDelete(savedOffer._id);
      return res
        .status(500)
        .json({ msg: "Erreur lors de la création de l'offre." });
    }

    const admins = await User.find({ role: "admin" }).select("_id");
    await Promise.all(
      admins.map((a) =>
        Notification.create({
          userId: a._id,
          message: `Nouvelle offre à examiner : "${savedOffer.titre}" (${company.name})`,
          type: "info",
          meta: { category: "offer" },
        }),
      ),
    );

    res.status(201).json({
      msg: "Offre créée et en attente de validation ✅",
      offer: savedOffer,
      pipeline: { anemOfferId: anemData._id, status: anemData.status },
    });
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/** GET /api/recruiters/my-offers */
export const getMyOffers = async (req, res) => {
  try {
    const recruiter = await loadRecruiterOrThrow(req.user.id);
    const offers = await Offer.find({
      recruteurId: recruiter._id,
      isDeletedByRecruiter: { $ne: true },
      isRecruiterDeleted: { $ne: true },
    }).sort({ createdAt: -1 });
    res.json(offers);
  } catch (err) {
    res.status(err.status || 500).json({ msg: err.message });
  }
};

/** GET /api/recruiters/my-offers-stats */
export const getMyOffersWithStats = async (req, res) => {
  try {
    const recruiter = await loadRecruiterOrThrow(req.user.id);

    const offers = await Offer.aggregate([
      {
        $match: {
          recruteurId: recruiter._id,
          isDeletedByRecruiter: { $ne: true },
          isRecruiterDeleted: { $ne: true },
        },
      },
      {
        $lookup: {
          from: "applications",
          localField: "_id",
          foreignField: "offerId",
          as: "applications",
        },
      },
      {
        $lookup: {
          from: "anemoffers",
          localField: "_id",
          foreignField: "offerId",
          as: "anemData",
        },
      },
      {
        $addFields: {
          totalApplications: { $size: "$applications" },
          newApplications: {
            $size: {
              $filter: {
                input: "$applications",
                cond: { $eq: ["$$this.seenByRecruiter", false] },
              },
            },
          },
          inDiscussion: {
            $size: {
              $filter: {
                input: "$applications",
                cond: { $eq: ["$$this.recruiterStatus", "en_discussion"] },
              },
            },
          },
          starredCount: {
            $size: {
              $filter: {
                input: "$applications",
                cond: { $eq: ["$$this.isStarred", true] },
              },
            },
          },
          pipeline: {
            $cond: {
              if: { $gt: [{ $size: "$anemData" }, 0] },
              then: {
                status: { $arrayElemAt: ["$anemData.status", 0] },
                anemId: { $arrayElemAt: ["$anemData.anemId", 0] },
                cooldownStartedAt: {
                  $arrayElemAt: ["$anemData.cooldownStartedAt", 0],
                },
                cooldownEndsAt: {
                  $arrayElemAt: ["$anemData.cooldownEndsAt", 0],
                },
                cooldownDays: { $arrayElemAt: ["$anemData.cooldownDays", 0] },
                cooldownMs: { $arrayElemAt: ["$anemData.cooldownMs", 0] },
                changesRequestedMessage: {
                  $arrayElemAt: ["$anemData.changesRequestedMessage", 0],
                },
                contentRejectionReason: {
                  $arrayElemAt: ["$anemData.contentRejectionReason", 0],
                },
                failureReason: { $arrayElemAt: ["$anemData.failureReason", 0] },
                canCorrectAfterFailure: {
                  $arrayElemAt: ["$anemData.canCorrectAfterFailure", 0],
                },
              },
              else: null,
            },
          },
        },
      },
      { $project: { applications: 0, anemData: 0 } },
      { $sort: { createdAt: -1 } },
    ]);

    res.json(offers);
  } catch (err) {
    res.status(err.status || 500).json({ msg: err.message });
  }
};

/** GET /api/recruiters/offers/:id */
export const getRecruiterOfferDetails = async (req, res) => {
  try {
    const recruiter = await loadRecruiterOrThrow(req.user.id);
    const offer = await Offer.findById(req.params.id);
    if (!offer) return res.status(404).json({ msg: "Offre introuvable" });

    const isMine = offer.recruteurId.toString() === recruiter._id.toString();
    const sameCompany =
      recruiter.companyId &&
      offer.companyId?.toString() === recruiter.companyId.toString();

    if (!isMine && !sameCompany) {
      return res.status(403).json({ msg: "Action non autorisée." });
    }

    const anemOffer = await AnemOffer.findOne({ offerId: offer._id });
    let pipeline = null;
    if (anemOffer) {
      pipeline = {
        _id: anemOffer._id,
        status: anemOffer.status,
        anemId: anemOffer.anemId,
        changesRequestedMessage: anemOffer.changesRequestedMessage,
        contentRejectionReason: anemOffer.contentRejectionReason,
        failureReason: anemOffer.failureReason,
        canCorrectAfterFailure: anemOffer.canCorrectAfterFailure,
        cooldownStartedAt: anemOffer.cooldownStartedAt,
        cooldownEndsAt: anemOffer.cooldownEndsAt,
        cooldownDays: anemOffer.cooldownDays,
        cooldownMs: anemOffer.cooldownMs,
        cooldownRemaining: anemOffer.getCooldownRemaining(),
        failedAt: anemOffer.failedAt,
        publishedAt: anemOffer.publishedAt,
        correctionCount: anemOffer.correctionCount,
        isEditable: isMine && anemOffer.isRecruiterEditable(),
        isDeletable: isMine && anemOffer.isRecruiterDeletable(),
        createdAt: anemOffer.createdAt,
      };
    }

    res.json({ ...offer.toObject(), pipeline, isMine, canManage: isMine });
  } catch (err) {
    res.status(err.status || 500).json({ msg: err.message });
  }
};

const CONTENT_FIELDS = [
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
  "hiresNeeded",
];
const CONFIG_FIELDS = ["visibility", "candidateSearchMode"];

/** PUT /api/recruiters/offers/:id */
export const updateOffer = async (req, res) => {
  try {
    const recruiter = await loadRecruiterOrThrow(req.user.id);
    const offer = await Offer.findById(req.params.id);

    if (!offer) return res.status(404).json({ msg: "Offre introuvable" });
    if (offer.recruteurId.toString() !== recruiter._id.toString()) {
      return res.status(403).json({
        msg: "Seul le recruteur propriétaire de l'offre peut la modifier.",
      });
    }
    if (offer.isDead) {
      return res.status(400).json({
        msg: "Cette offre est définitivement refusée. Vous pouvez uniquement la supprimer.",
        code: "OFFER_DEAD",
      });
    }

    const anemOffer = await AnemOffer.findOne({ offerId: offer._id });
    const contentEditable = anemOffer ? anemOffer.isRecruiterEditable() : false;
    const isPublished = anemOffer?.status === "published";

    if (!contentEditable && !isPublished) {
      return res.status(400).json({
        msg: "Cette offre est en cours de traitement. Aucune modification possible pour le moment.",
        code: "PIPELINE_LOCKED",
        currentStatus: anemOffer?.status,
      });
    }

    const allowed = contentEditable
      ? [...CONTENT_FIELDS, ...CONFIG_FIELDS]
      : CONFIG_FIELDS;

    const updates = {};
    for (const [k, v] of Object.entries(req.body || {})) {
      if (allowed.includes(k)) updates[k] = v;
    }

    if (
      updates.candidateSearchMode === "manual" &&
      !updates.hiresNeeded &&
      !offer.hiresNeeded
    ) {
      return res.status(400).json({
        msg: "Le nombre de recrutements est obligatoire pour la sélection manuelle.",
      });
    }

    const updatedOffer = await Offer.findByIdAndUpdate(
      req.params.id,
      { $set: updates },
      { new: true },
    );

    res.json({
      msg: "Offre mise à jour ✅",
      offer: updatedOffer,
      canResubmit: contentEditable,
    });
  } catch (err) {
    res.status(err.status || 500).json({ msg: err.message });
  }
};

/** PUT /api/recruiters/offers/:id/deactivate */
export const deactivateOffer = async (req, res) => {
  try {
    const recruiter = await loadRecruiterOrThrow(req.user.id);
    const offer = await Offer.findById(req.params.id);

    if (!offer) return res.status(404).json({ msg: "Offre introuvable" });
    if (offer.recruteurId.toString() !== recruiter._id.toString()) {
      return res.status(403).json({ msg: "Action non autorisée" });
    }

    offer.actif = false;
    await offer.save();
    res.json({ msg: "Offre désactivée ⛔", offer });
  } catch (err) {
    res.status(err.status || 500).json({ msg: err.message });
  }
};

/** GET /api/recruiters/offers/:offerId/stats */
export const getOfferStats = async (req, res) => {
  try {
    const recruiter = await loadRecruiterOrThrow(req.user.id);
    const { offerId } = req.params;

    const offer = await Offer.findOne({
      _id: offerId,
      recruteurId: recruiter._id,
    });
    if (!offer) return res.status(404).json({ msg: "Offre introuvable" });

    const [applicationsByStatus, applicationsByDay] = await Promise.all([
      Application.aggregate([
        { $match: { offerId: offer._id } },
        { $group: { _id: "$recruiterStatus", count: { $sum: 1 } } },
      ]),
      Application.aggregate([
        { $match: { offerId: offer._id } },
        {
          $group: {
            _id: {
              $dateToString: { format: "%Y-%m-%d", date: "$datePostulation" },
            },
            count: { $sum: 1 },
          },
        },
        { $sort: { _id: 1 } },
        { $limit: 30 },
      ]),
    ]);

    const statusMap = {};
    applicationsByStatus.forEach((s) => (statusMap[s._id] = s.count));

    const anemOffer = await AnemOffer.findOne({ offerId: offer._id }).lean();

    res.json({
      offer: {
        _id: offer._id,
        titre: offer.titre,
        actif: offer.actif,
        validationStatus: offer.validationStatus,
        isDead: offer.isDead,
        datePublication: offer.datePublication,
        nombreCandidatures: offer.nombreCandidatures,
      },
      pipeline: anemOffer
        ? {
            status: anemOffer.status,
            anemId: anemOffer.anemId,
            cooldownEndsAt: anemOffer.cooldownEndsAt,
            publishedAt: anemOffer.publishedAt,
          }
        : null,
      applicationsByStatus: statusMap,
      applicationsByDay,
      conversionRate:
        offer.candidaturesRecues > 0
          ? Math.round(
              ((statusMap["embauche"] || 0) / offer.candidaturesRecues) * 100,
            )
          : 0,
    });
  } catch (err) {
    res.status(err.status || 500).json({ msg: err.message });
  }
};

/* ============================================================
   DIVERS
   ============================================================ */

/** GET /api/recruiters/public/:id */
export const getRecruiterById = async (req, res) => {
  try {
    const recruiter = await Recruiter.findById(req.params.id)
      .populate("userId", "nom email role accountStatus createdAt")
      .populate(
        "companyId",
        "name logo website location description status anem",
      );

    if (!recruiter) {
      return res.status(404).json({ msg: "Recruteur introuvable" });
    }

    const isAdmin = req.user && req.user.role === "admin";

    if (!isAdmin && !recruiter.companyId) {
      return res.status(404).json({ msg: "Ce profil n'est pas accessible." });
    }

    const responseData = {
      _id: recruiter._id,
      nom: recruiter.userId?.nom,
      position: recruiter.position,
      entreprise: recruiter.companyId
        ? {
            _id: recruiter.companyId._id,
            nom: recruiter.companyId.name,
            logo: recruiter.companyId.logo,
            location: recruiter.companyId.location,
            website: recruiter.companyId.website,
            description: recruiter.companyId.description,
          }
        : null,
      dateCreation: recruiter.createdAt,
    };

    if (isAdmin) {
      responseData.adminDetails = {
        email: recruiter.userId?.email,
        telephone: recruiter.telephone,
        wilaya: recruiter.wilaya,
        userStatus: recruiter.userId?.accountStatus,
        userId: recruiter.userId?._id,
        joinedCompanyAt: recruiter.joinedCompanyAt,
        joinedVia: recruiter.joinedVia,
        companyHistory: recruiter.companyHistory,
        companyAnem: recruiter.companyId?.anem || null,
      };
    }

    res.json(responseData);
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
};

/** GET /api/recruiters/candidates/:candidateId */
export const getCandidateFullProfile = async (req, res) => {
  try {
    const { candidateId } = req.params;
    const recruiter = await loadRecruiterOrThrow(req.user.id);

    const candidate = await Candidate.findById(candidateId)
      .populate("userId", "nom email")
      .select("-favoris");

    if (!candidate) {
      return res.status(404).json({ msg: "Candidat introuvable" });
    }

    /* Le bulletin ANEM n'est visible que si le candidat a postulé à MES offres. */
    const myOfferIds = await Offer.find({
      recruteurId: recruiter._id,
    }).distinct("_id");
    const hasApplication = await Application.exists({
      candidateId: candidate._id,
      offerId: { $in: myOfferIds },
      deletedByRecruiter: { $ne: true },
    });

    const payload = candidate.toObject();
    if (!hasApplication && payload.anem) payload.anem.bulletinUrl = null;
    payload.bulletinUrl = hasApplication
      ? candidate.anem?.bulletinUrl || null
      : null;

    res.json(payload);
  } catch (err) {
    res.status(err.status || 500).json({ msg: err.message });
  }
};
