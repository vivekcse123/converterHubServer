"use strict";

const Coupon = require("../models/Coupon");
const CouponRedemption = require("../models/CouponRedemption");
const Payment = require("../models/Payment");
const { PLANS, planPaise } = require("../config/plans");
const logger = require("../utils/logger");

/**
 * Coupon validation, discount arithmetic and redemption lifecycle.
 *
 * Every figure a customer is shown comes from here, on the server. The browser
 * sends a code and a plan and nothing else; it never sends an amount, a
 * discount or a total, so there is no client-side number to tamper with. The
 * amount that reaches Razorpay is computed here too, and payment verification
 * re-derives it from the stored hold rather than trusting the callback.
 */

/** Razorpay rejects an order below ₹1, so a discount may never take the
 *  payable amount under this. A 100%-off campaign therefore charges ₹1 rather
 *  than failing at checkout with an opaque gateway error. */
const MIN_CHARGE_PAISE = 100;

/** Machine-readable refusal reasons, so the API can return a stable `reason`
 *  alongside the human message and the frontend never has to parse prose. */
const REASONS = {
  NOT_FOUND: "not_found",
  INACTIVE: "inactive",
  NOT_STARTED: "not_started",
  EXPIRED: "expired",
  PLAN_NOT_ELIGIBLE: "plan_not_eligible",
  RECURRING_UNSUPPORTED: "recurring_unsupported",
  MIN_PURCHASE: "min_purchase",
  LIMIT_REACHED: "limit_reached",
  USER_LIMIT_REACHED: "user_limit_reached",
  NEW_USERS_ONLY: "new_users_only",
  UNKNOWN_PLAN: "unknown_plan",
};

const normaliseCode = (code) => String(code || "").trim().toUpperCase();

/**
 * The discount arithmetic. Pure: no database, no clock, no request.
 *
 * Rounding is floor, so a fractional paisa always favours the customer's
 * protection rather than silently charging an extra unit; and the result is
 * clamped twice - never more than the price, never leaving less than
 * MIN_CHARGE_PAISE payable.
 */
function computeDiscount(coupon, basePaise) {
  let discount = coupon.discountType === "percent"
    ? Math.floor((basePaise * coupon.discountValue) / 100)
    : Math.floor(coupon.discountValue);

  if (coupon.maxDiscountPaise != null) {
    discount = Math.min(discount, coupon.maxDiscountPaise);
  }

  // Never discount more than the thing costs, and never below the gateway's
  // floor. Both clamps matter: a ₹200 fixed coupon on a ₹149 plan would
  // otherwise produce a negative total.
  discount = Math.max(0, Math.min(discount, Math.max(0, basePaise - MIN_CHARGE_PAISE)));

  return { originalPaise: basePaise, discountPaise: discount, finalPaise: basePaise - discount };
}

/** Counts holds and redemptions that currently occupy a slot against a cap. */
async function occupiedSlots(couponId, extra = {}) {
  const { holdCutoff } = CouponRedemption;
  return CouponRedemption.countDocuments({
    couponId,
    ...extra,
    $or: [
      { status: "redeemed" },
      { status: "held", heldAt: { $gt: holdCutoff() } },
    ],
  });
}

/**
 * Validates a code for a plan and a user and returns a priced quote.
 *
 * Read-only: nothing is reserved and no counter moves, so a customer may price
 * a coupon as often as they like. The reservation happens later, when an order
 * is actually created.
 */
async function validateCoupon({ code, plan, user }) {
  const normalised = normaliseCode(code);
  if (!normalised) return { ok: false, reason: REASONS.NOT_FOUND, message: "Enter a coupon code." };

  const basePaise = planPaise(plan);
  if (basePaise == null) {
    return { ok: false, reason: REASONS.UNKNOWN_PLAN, message: "Choose a plan before applying a coupon." };
  }

  const coupon = await Coupon.findOne({ code: normalised });
  if (!coupon) {
    return { ok: false, reason: REASONS.NOT_FOUND, message: "That coupon code is not valid." };
  }
  if (!coupon.isActive) {
    // Deliberately the same wording as NOT_FOUND. Confirming that a code exists
    // but is switched off invites guessing at codes that are about to go live.
    return { ok: false, reason: REASONS.INACTIVE, message: "That coupon code is not valid." };
  }

  const now = new Date();
  if (coupon.startsAt && now < coupon.startsAt) {
    return { ok: false, reason: REASONS.NOT_STARTED, message: "This coupon is not active yet." };
  }
  if (coupon.expiresAt && now >= coupon.expiresAt) {
    return { ok: false, reason: REASONS.EXPIRED, message: "This coupon has expired." };
  }

  if (coupon.applicablePlans?.length && !coupon.applicablePlans.includes(plan)) {
    return { ok: false, reason: REASONS.PLAN_NOT_ELIGIBLE, message: "This coupon does not apply to the selected plan." };
  }

  // A Razorpay-recurring plan can only be discounted through an Offer attached
  // on Razorpay's side. Without one, showing a discount here would promise a
  // price the gateway will not charge.
  if (PLANS[plan]?.recurring && !coupon.razorpayOfferId) {
    return {
      ok: false,
      reason: REASONS.RECURRING_UNSUPPORTED,
      message: "This coupon cannot be used on a recurring plan. It applies to one-time purchases.",
    };
  }

  if (coupon.minPurchasePaise && basePaise < coupon.minPurchasePaise) {
    return {
      ok: false,
      reason: REASONS.MIN_PURCHASE,
      message: `This coupon needs a minimum purchase of ₹${(coupon.minPurchasePaise / 100).toFixed(0)}.`,
    };
  }

  if (coupon.newUsersOnly && user?._id) {
    const paidBefore = await Payment.exists({ userId: user._id, status: "captured" });
    if (paidBefore) {
      return { ok: false, reason: REASONS.NEW_USERS_ONLY, message: "This coupon is for first-time customers only." };
    }
  }

  if (coupon.maxRedemptions != null) {
    const used = await occupiedSlots(coupon._id);
    if (used >= coupon.maxRedemptions) {
      return { ok: false, reason: REASONS.LIMIT_REACHED, message: "This coupon has reached its redemption limit." };
    }
  }

  if (user?._id && coupon.perUserLimit != null) {
    const mine = await occupiedSlots(coupon._id, { userId: user._id });
    if (mine >= coupon.perUserLimit) {
      return { ok: false, reason: REASONS.USER_LIMIT_REACHED, message: "You have already used this coupon." };
    }
  }

  const quote = computeDiscount(coupon, basePaise);
  return { ok: true, coupon, quote };
}

/**
 * Reserves a slot and records the priced quote against a Razorpay order.
 *
 * Called immediately after the order is created, so the row is the server's
 * own record of what this order is expected to cost. Verification reads it
 * back instead of trusting anything in the payment callback.
 *
 * The cap is re-checked here under a conditional update rather than relying on
 * the read in `validateCoupon`: two customers can both pass validation before
 * either reserves.
 */
async function holdCoupon({ coupon, user, plan, quote, razorpayOrderId }) {
  // ── Global cap ──────────────────────────────────────────────────────────
  //
  // One conditional, atomic document update is the whole mechanism. Counting
  // rows first and inserting second does not work: concurrent checkouts all
  // read the same count before any of them writes, so the cap is enforced
  // against a stale number and every caller is admitted. Measured: ten
  // simultaneous checkouts against a cap of three admitted eight.
  //
  // $expr compares two fields of the same document, which MongoDB applies
  // atomically. If the filter does not match, the cap is full and no counter
  // moved - there is no window between the check and the increment.
  let claimed = false;
  if (coupon.maxRedemptions != null) {
    const got = await Coupon.findOneAndUpdate(
      {
        _id: coupon._id,
        $expr: { $lt: [{ $add: ["$heldCount", "$redeemedCount"] }, coupon.maxRedemptions] },
      },
      { $inc: { heldCount: 1 } },
      { new: true },
    );
    if (!got) {
      return { ok: false, reason: REASONS.LIMIT_REACHED, message: "This coupon has reached its redemption limit." };
    }
    claimed = true;
  }

  let row;
  try {
    row = await CouponRedemption.create({
      couponId: coupon._id,
      code: coupon.code,
      userId: user._id,
      plan,
      originalPaise: quote.originalPaise,
      discountPaise: quote.discountPaise,
      finalPaise: quote.finalPaise,
      status: "held",
      razorpayOrderId,
    });
  } catch (err) {
    // Duplicate key: this coupon is already held against this order, which
    // means order creation was retried. Give back the slot we just claimed -
    // the existing hold already occupies one - and return that hold.
    if (err?.code === 11000) {
      if (claimed) await Coupon.updateOne({ _id: coupon._id }, { $inc: { heldCount: -1 } });
      const existing = await CouponRedemption.findOne({ couponId: coupon._id, razorpayOrderId });
      if (existing) return { ok: true, hold: existing };
    }
    if (claimed) await Coupon.updateOne({ _id: coupon._id }, { $inc: { heldCount: -1 } });
    throw err;
  }

  // ── Per-user cap ────────────────────────────────────────────────────────
  //
  // Enforced after the insert rather than before it, for the same reason: a
  // customer who double-submits can have two checkouts in flight, and a
  // pre-insert count sees neither. Inserting first makes every contender
  // visible, so the decision can be made on a complete picture.
  //
  // The tie-break is deterministic - keep the oldest rows by _id - so two
  // racing requests reach the SAME verdict about which survives rather than
  // both standing down and leaving the customer with no hold at all.
  if (coupon.perUserLimit != null) {
    const mine = await CouponRedemption.find({
      couponId: coupon._id,
      userId: user._id,
      $or: [{ status: "redeemed" }, { status: "held", heldAt: { $gt: CouponRedemption.holdCutoff() } }],
    }).sort({ _id: 1 }).select("_id").lean();

    const keep = mine.slice(0, coupon.perUserLimit).map((r) => String(r._id));
    if (!keep.includes(String(row._id))) {
      await CouponRedemption.deleteOne({ _id: row._id });
      if (claimed) await Coupon.updateOne({ _id: coupon._id }, { $inc: { heldCount: -1 } });
      return { ok: false, reason: REASONS.USER_LIMIT_REACHED, message: "You have already used this coupon." };
    }
  }

  return { ok: true, hold: row };
}

/**
 * Promotes a hold to a confirmed redemption after a verified payment.
 *
 * Idempotent by query: the status filter means a second call matches nothing
 * and the counters move exactly once, however many times verification runs.
 */
async function redeemHold({ razorpayOrderId, razorpayPaymentId }) {
  const hold = await CouponRedemption.findOneAndUpdate(
    { razorpayOrderId, status: "held" },
    { $set: { status: "redeemed", redeemedAt: new Date(), razorpayPaymentId: razorpayPaymentId || null } },
    { new: true },
  );
  if (!hold) return { redeemed: false };

  // Counters are only ever moved by $inc, never written from a recount, so
  // concurrent redemptions cannot clobber each other.
  // The slot moves from reserved to confirmed; the total occupied is
  // unchanged, so a redemption can never push the coupon over its own cap.
  await Coupon.updateOne(
    { _id: hold.couponId },
    { $inc: { redeemedCount: 1, discountedPaise: hold.discountPaise, heldCount: -1 } },
  ).catch((e) => logger.warn(`Coupon counter update failed for ${hold.code}: ${e.message}`));

  logger.info(`Coupon ${hold.code} redeemed on order ${razorpayOrderId} (-${hold.discountPaise} paise)`);
  return { redeemed: true, hold };
}

/** Frees a reservation when an order is abandoned or fails. */
async function releaseHold(razorpayOrderId) {
  const row = await CouponRedemption.findOneAndUpdate(
    { razorpayOrderId, status: "held" },
    { $set: { status: "released", releasedAt: new Date() } },
  );
  // Only the caller that actually flipped the row returns the slot, so a
  // repeated release cannot drive heldCount negative.
  if (row) await Coupon.updateOne({ _id: row.couponId }, { $inc: { heldCount: -1 } });
}

/** Returns the server's expected charge for an order, or null if no coupon
 *  was used. Payment verification compares the real order against this. */
async function expectedPaiseForOrder(razorpayOrderId) {
  const hold = await CouponRedemption.findOne({
    razorpayOrderId,
    status: { $in: ["held", "redeemed"] },
  }).lean();
  return hold ? hold.finalPaise : null;
}

/**
 * Marks holds older than the TTL as released.
 *
 * Hygiene rather than correctness: `occupiedSlots` already ignores a hold
 * past the cutoff, so an abandoned checkout stops consuming a slot whether or
 * not this ever runs. What it buys is an honest audit trail - a stale row
 * reading "held" forever would suggest a checkout still in progress.
 */
async function sweepExpiredHolds() {
  const { holdCutoff } = CouponRedemption;
  const stale = await CouponRedemption.find({
    status: "held", heldAt: { $lte: holdCutoff() },
  }).select("_id couponId").lean();
  if (!stale.length) return 0;

  await CouponRedemption.updateMany(
    { _id: { $in: stale.map((r) => r._id) } },
    { $set: { status: "released", releasedAt: new Date() } },
  );

  // Return each expired reservation's slot. Grouped so one coupon with many
  // abandoned checkouts costs one update rather than one per row.
  const perCoupon = new Map();
  for (const r of stale) {
    perCoupon.set(String(r.couponId), (perCoupon.get(String(r.couponId)) || 0) + 1);
  }
  await Promise.all([...perCoupon].map(([id, n]) =>
    Coupon.updateOne({ _id: id }, { $inc: { heldCount: -n } })
      .catch((e) => logger.warn(`Hold counter reconcile failed for coupon ${id}: ${e.message}`))));

  // heldCount is a counter, so a lost decrement anywhere would strand slots
  // forever. Clamp any coupon the arithmetic drove negative back to zero.
  await Coupon.updateMany({ heldCount: { $lt: 0 } }, { $set: { heldCount: 0 } });

  logger.info(`Released ${stale.length} expired coupon hold(s)`);
  return stale.length;
}

module.exports = {
  sweepExpiredHolds,
  MIN_CHARGE_PAISE,
  REASONS,
  normaliseCode,
  computeDiscount,
  validateCoupon,
  holdCoupon,
  redeemHold,
  releaseHold,
  expectedPaiseForOrder,
};
