"use strict";

const mongoose          = require("mongoose");
const ConversionHistory = require("../models/ConversionHistory");
const ResumeDownloadLog = require("../models/ResumeDownloadLog");
const PortfolioMessage  = require("../models/PortfolioMessage");
const Portfolio         = require("../models/Portfolio");
const JobApplication    = require("../models/JobApplication");
const Payment           = require("../models/Payment");
const { success }       = require("../utils/response");
const { resolveIsPro, resolveCapabilities, getUserPlanType, getPlanTier } = require("../utils/entitlement");
const { SUBSCRIPTION_PLANS } = require("../config/constants");

/**
 * Everything the user dashboard needs, in one request.
 *
 * Why one endpoint rather than the six the UI logically wants: the overview
 * cards, the analytics charts and the activity feed are all derived from the
 * same two or three collections. Six endpoints would re-scan them six times
 * on a single page load. These run concurrently against indexed fields and
 * return only aggregates.
 *
 * NOTHING HERE IS SYNTHESISED. Every figure is a count, a sum or a group over
 * documents the user actually owns. A collection with no rows yields 0 or an
 * empty array, and the UI renders an empty state for it. There is deliberately
 * no "credits" figure: this product has no credit system, so reporting one
 * would be inventing a number.
 *
 * Saved resumes are absent for the same reason — resumes live in the browser's
 * localStorage and have no server-side collection, so the dashboard reads them
 * from the device. `usage.totalConversions` on the User document is a running
 * counter maintained by the converter path; it can drift from the history
 * collection (history rows are prunable), so the figures below are counted
 * from ConversionHistory directly and are authoritative for what the user can
 * actually still see.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

const getDashboardStats = async (req, res, next) => {
  try {
    const userId = new mongoose.Types.ObjectId(req.user._id);
    const now    = new Date();
    const since30 = new Date(now.getTime() - 30 * DAY_MS);
    const since12mo = new Date(now.getFullYear(), now.getMonth() - 11, 1);

    const [
      conversionTotals,
      storageAgg,
      dailySeries,
      monthlySeries,
      topTools,
      resumeDownloads,
      resumeTopTemplates,
      portfolio,
      unreadMessages,
      totalMessages,
      jobApplications,
      payments,
    ] = await Promise.all([
      // Conversions by status — one pass, drives both the overview cards and
      // the success/failure split.
      ConversionHistory.aggregate([
        { $match: { user: userId } },
        { $group: { _id: "$status", n: { $sum: 1 } } },
      ]),

      // Bytes in and out. $ifNull because older rows predate these fields.
      ConversionHistory.aggregate([
        { $match: { user: userId } },
        {
          $group: {
            _id: null,
            inputBytes:  { $sum: { $ifNull: ["$inputSizeBytes", 0] } },
            outputBytes: { $sum: { $ifNull: ["$outputSizeBytes", 0] } },
            avgMs:       { $avg: "$processingTimeMs" },
          },
        },
      ]),

      // Last 30 days, one bucket per day. Gaps are filled in below rather than
      // in Mongo so a day with no activity is a real zero, not a missing point.
      ConversionHistory.aggregate([
        { $match: { user: userId, createdAt: { $gte: since30 } } },
        {
          $group: {
            _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } },
            n: { $sum: 1 },
          },
        },
        { $sort: { _id: 1 } },
      ]),

      ConversionHistory.aggregate([
        { $match: { user: userId, createdAt: { $gte: since12mo } } },
        {
          $group: {
            _id: { $dateToString: { format: "%Y-%m", date: "$createdAt" } },
            n: { $sum: 1 },
          },
        },
        { $sort: { _id: 1 } },
      ]),

      ConversionHistory.aggregate([
        { $match: { user: userId } },
        { $group: { _id: "$tool", n: { $sum: 1 } } },
        { $sort: { n: -1 } },
        { $limit: 8 },
      ]),

      ResumeDownloadLog.aggregate([
        { $match: { userId } },
        {
          $group: {
            _id: null,
            total:   { $sum: { $cond: [{ $eq: ["$action", "download"] }, 1, 0] } },
            blocked: { $sum: { $cond: [{ $eq: ["$action", "blocked"] }, 1, 0] } },
            premium: { $sum: { $cond: ["$isPremiumTemplate", 1, 0] } },
          },
        },
      ]),

      ResumeDownloadLog.aggregate([
        { $match: { userId, action: "download" } },
        { $group: { _id: { id: "$templateId", name: "$templateName" }, n: { $sum: 1 } } },
        { $sort: { n: -1 } },
        { $limit: 5 },
      ]),

      // `published` is deliberately NOT selected. It is a Mixed field holding
      // the entire published site snapshot — the largest thing on the
      // document — and the dashboard only needs to know whether one exists.
      // `status` is the real publish flag; `published` is its payload.
      Portfolio.findOne({ userId, deletedAt: null })
        .select("username status isPublic isHidden views updatedAt")
        .lean(),

      PortfolioMessage.countDocuments({ userId, deletedAt: null, readAt: null }),
      PortfolioMessage.countDocuments({ userId, deletedAt: null }),

      JobApplication.aggregate([
        { $match: { userId } },
        { $group: { _id: "$status", n: { $sum: 1 } } },
      ]).catch(() => []),

      Payment.aggregate([
        { $match: { userId } },
        {
          $group: {
            _id: "$status",
            n: { $sum: 1 },
            paise: { $sum: { $ifNull: ["$amount", 0] } },
          },
        },
      ]),
    ]);

    // ── shape the aggregates ────────────────────────────────────────────────
    const byStatus = Object.fromEntries(conversionTotals.map((r) => [r._id, r.n]));
    const totalConversions = conversionTotals.reduce((sum, r) => sum + r.n, 0);
    const bytes = storageAgg[0] ?? { inputBytes: 0, outputBytes: 0, avgMs: null };

    // Fill every day in the window so the chart has a continuous x-axis.
    const dailyMap = Object.fromEntries(dailySeries.map((d) => [d._id, d.n]));
    const daily = [];
    for (let i = 29; i >= 0; i--) {
      const d   = new Date(now.getTime() - i * DAY_MS);
      const key = d.toISOString().slice(0, 10);
      daily.push({ date: key, count: dailyMap[key] ?? 0 });
    }

    const monthlyMap = Object.fromEntries(monthlySeries.map((m) => [m._id, m.n]));
    const monthly = [];
    for (let i = 11; i >= 0; i--) {
      const d   = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
      monthly.push({ month: key, count: monthlyMap[key] ?? 0 });
    }

    const rd  = resumeDownloads[0] ?? { total: 0, blocked: 0, premium: 0 };
    // getPlanTier, NOT getUserPlanType. getUserPlanType returns the PLAN key
    // ("monthly", "portfolio_yearly", ...) while SUBSCRIPTION_PLANS is keyed by
    // TIER ("free" | "pro" | "team" | "enterprise"). Indexing the table with a
    // plan key yields undefined for every paying customer, which would have
    // reported the free quota to a Pro account.
    const limits = SUBSCRIPTION_PLANS[getPlanTier(req.user)] ?? SUBSCRIPTION_PLANS.free;
    const pay = Object.fromEntries(payments.map((p) => [p._id, { count: p.n, paise: p.paise }]));

    success(res, {
      conversions: {
        total:      totalConversions,
        completed:  byStatus.completed ?? 0,
        failed:     byStatus.failed ?? 0,
        processing: (byStatus.pending ?? 0) + (byStatus.processing ?? 0),
        cancelled:  byStatus.cancelled ?? 0,
        inputBytes:  bytes.inputBytes,
        outputBytes: bytes.outputBytes,
        avgProcessingMs: bytes.avgMs === null ? null : Math.round(bytes.avgMs),
      },
      resumes: {
        downloads:        rd.total,
        blockedDownloads: rd.blocked,
        premiumDownloads: rd.premium,
        topTemplates: resumeTopTemplates.map((t) => ({
          templateId: t._id.id,
          name:       t._id.name || t._id.id,
          count:      t.n,
        })),
      },
      portfolio: portfolio
        ? {
            exists:    true,
            username:  portfolio.username,
            published: portfolio.status === "published",
            // An admin can force-unpublish; the owner's own toggle is
            // `isPublic`. The site is only actually reachable when all three
            // agree, so report the resolved truth rather than one flag.
            isPublic:  portfolio.isPublic !== false,
            isHidden:  !!portfolio.isHidden,
            liveNow:   portfolio.status === "published"
                       && portfolio.isPublic !== false
                       && !portfolio.isHidden,
            views:     portfolio.views ?? 0,
            updatedAt: portfolio.updatedAt,
          }
        : { exists: false },
      messages: { unread: unreadMessages, total: totalMessages },
      jobs: {
        total:    jobApplications.reduce((s, j) => s + j.n, 0),
        byStatus: Object.fromEntries(jobApplications.map((j) => [j._id, j.n])),
      },
      billing: {
        plan:     req.user.subscription?.plan ?? "free",
        status:   req.user.subscription?.status ?? "inactive",
        isPro:    resolveIsPro(req.user),
        periodEnd: req.user.subscription?.currentPeriodEnd ?? null,
        payments: {
          captured:   pay.captured?.count ?? 0,
          totalPaise: pay.captured?.paise ?? 0,
        },
      },

      /**
       * What this account may actually do, resolved from its plan.
       *
       * Sent as the capability list rather than a single `isPro` boolean so
       * the UI can tell the three states apart. A Portfolio Only customer is
       * NOT Pro, but does hold portfolio.premiumTemplates — shown "locked"
       * everything would be wrong, and shown "Pro" would be worse.
       *
       * Only the quotas the server genuinely enforces are reported.
       * conversionsPerDay and maxFileSizeMb are deliberately absent: both
       * exist in the SUBSCRIPTION_PLANS table but nothing reads them
       * (User.canConvert is never called), so presenting either as a limit
       * would invent a restriction the product does not impose.
       */
      entitlement: {
        capabilities: resolveCapabilities(req.user),
        tier:         getUserPlanType(req.user),
        quotas: {
          aiRequestsPerDay: limits.aiRequestsPerDay,
          atsScansPerDay:   limits.atsScansPerDay,
          freeAiRequestsPerDay: SUBSCRIPTION_PLANS.free.aiRequestsPerDay,
          freeAtsScansPerDay:   SUBSCRIPTION_PLANS.free.atsScansPerDay,
        },
        usedToday: {
          aiRequests: req.user.usage?.aiRequestsToday ?? 0,
          atsScans:   req.user.usage?.atsScansToday ?? 0,
        },
      },
      analytics: {
        daily,
        monthly,
        topTools: topTools.map((t) => ({ tool: t._id, count: t.n })),
        statusBreakdown: byStatus,
      },
      generatedAt: now.toISOString(),
    });
  } catch (err) {
    next(err);
  }
};

module.exports = { getDashboardStats };
