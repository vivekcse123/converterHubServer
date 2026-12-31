"use strict";

const mongoose = require("mongoose");
const Coupon = require("../models/Coupon");
const CouponRedemption = require("../models/CouponRedemption");
const couponService = require("../services/coupon.service");
const { PLANS, PURCHASABLE_PLANS, planPaise } = require("../config/plans");
const { success, error } = require("../utils/response");
const logger = require("../utils/logger");

/**
 * Coupon management (admin) and coupon pricing (customer).
 *
 * The customer-facing half of this file deliberately exposes exactly one
 * operation - price this code against this plan - and returns only the figures
 * needed to render a checkout summary. It never lists codes, never reports
 * why an inactive code is inactive, and never returns a coupon's limits or
 * redemption counts, because all of that helps someone guess at unreleased
 * campaigns.
 */

// ─── Customer ──────────────────────────────────────────────────────────────

/**
 * POST /api/coupons/validate  { code, plan }
 *
 * Read-only pricing. Reserves nothing and moves no counter, so a customer can
 * apply and remove a coupon as often as they like. The reservation is taken
 * later, when an order is created.
 */
const validateForCustomer = async (req, res, next) => {
  try {
    const { code, plan } = req.body || {};
    if (!plan || !PURCHASABLE_PLANS.includes(plan)) {
      return error(res, "Choose a plan before applying a coupon.", 400);
    }

    const result = await couponService.validateCoupon({ code, plan, user: req.user });

    if (!result.ok) {
      // 200, not 4xx: a wrong coupon code is an expected answer to a normal
      // question, not a client error. The frontend branches on `valid`.
      return success(res, { valid: false, reason: result.reason, message: result.message }, result.message);
    }

    const { coupon, quote } = result;
    return success(res, {
      valid: true,
      code: coupon.code,
      description: coupon.description || null,
      campaign: coupon.campaign || null,
      discountType: coupon.discountType,
      discountValue: coupon.discountValue,
      // Every figure the checkout summary renders, computed here.
      originalPaise: quote.originalPaise,
      discountPaise: quote.discountPaise,
      finalPaise: quote.finalPaise,
    }, "Coupon applied.");
  } catch (err) { next(err); }
};

// ─── Admin: CRUD ───────────────────────────────────────────────────────────

const EDITABLE_FIELDS = [
  "description", "campaign", "discountType", "discountValue", "maxDiscountPaise",
  "minPurchasePaise", "applicablePlans", "startsAt", "expiresAt",
  "maxRedemptions", "perUserLimit", "newUsersOnly", "isActive", "razorpayOfferId",
];

function pickEditable(body) {
  const out = {};
  for (const key of EDITABLE_FIELDS) if (body[key] !== undefined) out[key] = body[key];
  return out;
}

/** GET /api/admin/coupons?status=&campaign=&q=&page=&limit= */
const listCoupons = async (req, res, next) => {
  try {
    const page  = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const filter = {};

    if (req.query.status === "active")   filter.isActive = true;
    if (req.query.status === "inactive") filter.isActive = false;
    if (req.query.campaign) filter.campaign = req.query.campaign;
    if (req.query.q) {
      // Escaped: a code filter is user input and must not be able to inject a
      // pattern that scans the whole collection.
      const safe = String(req.query.q).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      filter.code = new RegExp(safe, "i");
    }

    const [items, total] = await Promise.all([
      Coupon.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean({ virtuals: true }),
      Coupon.countDocuments(filter),
    ]);

    success(res, { coupons: items, total, page, limit });
  } catch (err) { next(err); }
};

/** GET /api/admin/coupons/:id */
const getCoupon = async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return error(res, "Coupon not found.", 404);
    const coupon = await Coupon.findById(req.params.id).lean({ virtuals: true });
    if (!coupon) return error(res, "Coupon not found.", 404);

    const recent = await CouponRedemption.find({ couponId: coupon._id, status: "redeemed" })
      .sort({ redeemedAt: -1 }).limit(20)
      .populate("userId", "name email").lean();

    success(res, { coupon, recentRedemptions: recent });
  } catch (err) { next(err); }
};

/** POST /api/admin/coupons */
const createCoupon = async (req, res, next) => {
  try {
    const code = couponService.normaliseCode(req.body?.code);
    if (!code) return error(res, "A coupon code is required.", 400);

    const payload = { ...pickEditable(req.body || {}), code, createdBy: req.user._id };
    const coupon = await Coupon.create(payload);

    logger.info(`Coupon ${coupon.code} created by admin ${req.user._id}`);
    success(res, { coupon: coupon.toJSON() }, "Coupon created.", 201);
  } catch (err) {
    if (err?.code === 11000) return error(res, "A coupon with that code already exists.", 409);
    if (err?.name === "ValidationError" || err instanceof Error && err.message.includes("percentage")) {
      return error(res, err.message, 400);
    }
    next(err);
  }
};

/**
 * PATCH /api/admin/coupons/:id
 *
 * The code itself is immutable once created. Renaming a live code would
 * silently invalidate links and posters already in circulation, and would
 * detach the coupon from redemptions recorded against the old code. Switch the
 * old one off and create a new one instead.
 */
const updateCoupon = async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return error(res, "Coupon not found.", 404);
    const coupon = await Coupon.findById(req.params.id);
    if (!coupon) return error(res, "Coupon not found.", 404);

    if (req.body?.code && couponService.normaliseCode(req.body.code) !== coupon.code) {
      return error(res, "A coupon code cannot be changed after it is created. Deactivate this one and create a new code.", 400);
    }

    Object.assign(coupon, pickEditable(req.body || {}));
    await coupon.save();

    logger.info(`Coupon ${coupon.code} updated by admin ${req.user._id}`);
    success(res, { coupon: coupon.toJSON() }, "Coupon updated.");
  } catch (err) {
    if (err?.name === "ValidationError" || (err instanceof Error && /percentage|expiry/i.test(err.message))) {
      return error(res, err.message, 400);
    }
    next(err);
  }
};

/** PATCH /api/admin/coupons/:id/active  { isActive } */
const setActive = async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return error(res, "Coupon not found.", 404);
    const coupon = await Coupon.findByIdAndUpdate(
      req.params.id, { $set: { isActive: !!req.body?.isActive } }, { new: true },
    );
    if (!coupon) return error(res, "Coupon not found.", 404);
    success(res, { coupon: coupon.toJSON() }, coupon.isActive ? "Coupon activated." : "Coupon deactivated.");
  } catch (err) { next(err); }
};

/**
 * DELETE /api/admin/coupons/:id
 *
 * Refused once the coupon has been redeemed: those redemptions are part of the
 * revenue record, and deleting the coupon would orphan them and silently
 * change historical reports. Deactivation is the correct action for a finished
 * campaign, so the error says so.
 */
const deleteCoupon = async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return error(res, "Coupon not found.", 404);
    const coupon = await Coupon.findById(req.params.id);
    if (!coupon) return error(res, "Coupon not found.", 404);

    if (coupon.redeemedCount > 0) {
      return error(
        res,
        `${coupon.code} has been redeemed ${coupon.redeemedCount} time(s) and is part of the revenue record. Deactivate it instead of deleting it.`,
        409,
      );
    }

    await CouponRedemption.deleteMany({ couponId: coupon._id, status: { $ne: "redeemed" } });
    await coupon.deleteOne();

    logger.info(`Coupon ${coupon.code} deleted by admin ${req.user._id}`);
    success(res, {}, "Coupon deleted.");
  } catch (err) { next(err); }
};

// ─── Admin: analytics ──────────────────────────────────────────────────────

/**
 * GET /api/admin/coupons/analytics
 *
 * Counts and sums come from the redemption rows rather than from the
 * denormalised counters on the coupon, so the report stays correct even if a
 * counter update was lost. Only `redeemed` rows are included: a hold is not a
 * redemption and must never appear as revenue.
 */
const getAnalytics = async (req, res, next) => {
  try {
    const since = req.query.since ? new Date(req.query.since) : null;
    const match = { status: "redeemed" };
    if (since && !Number.isNaN(since.getTime())) match.redeemedAt = { $gte: since };

    const [totals] = await CouponRedemption.aggregate([
      { $match: match },
      { $group: {
        _id: null,
        redemptions: { $sum: 1 },
        discountPaise: { $sum: "$discountPaise" },
        // Revenue actually collected on discounted orders - what the customer
        // paid, not what the plan lists at.
        revenuePaise: { $sum: "$finalPaise" },
        grossPaise: { $sum: "$originalPaise" },
      } },
    ]);

    const byCampaign = await CouponRedemption.aggregate([
      { $match: match },
      { $group: {
        _id: { code: "$code" },
        redemptions: { $sum: 1 },
        discountPaise: { $sum: "$discountPaise" },
        revenuePaise: { $sum: "$finalPaise" },
        uniqueUsers: { $addToSet: "$userId" },
      } },
      { $project: {
        _id: 0, code: "$_id.code", redemptions: 1, discountPaise: 1, revenuePaise: 1,
        uniqueUsers: { $size: "$uniqueUsers" },
      } },
      { $sort: { revenuePaise: -1 } },
      { $limit: 100 },
    ]);

    // Campaign label lives on the coupon, not the redemption, so attach it.
    const codes = byCampaign.map((r) => r.code);
    const coupons = await Coupon.find({ code: { $in: codes } }).select("code campaign isActive").lean();
    const meta = new Map(coupons.map((c) => [c.code, c]));
    for (const row of byCampaign) {
      row.campaign = meta.get(row.code)?.campaign || null;
      row.isActive = meta.get(row.code)?.isActive ?? null;
    }

    const activeCount = await Coupon.countDocuments({ isActive: true });

    success(res, {
      totals: {
        redemptions:   totals?.redemptions   || 0,
        discountPaise: totals?.discountPaise || 0,
        revenuePaise:  totals?.revenuePaise  || 0,
        grossPaise:    totals?.grossPaise    || 0,
      },
      byCoupon: byCampaign,
      activeCoupons: activeCount,
      // So the admin UI can show which plans a discount can actually apply to
      // without duplicating the rule from the service.
      planCatalogue: PURCHASABLE_PLANS.map((p) => ({
        plan: p, label: PLANS[p].label, paise: planPaise(p), recurring: !!PLANS[p].recurring,
      })),
    });
  } catch (err) { next(err); }
};

module.exports = {
  validateForCustomer,
  listCoupons,
  getCoupon,
  createCoupon,
  updateCoupon,
  setActive,
  deleteCoupon,
  getAnalytics,
};
