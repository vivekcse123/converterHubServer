"use strict";
const mongoose = require("mongoose");
const { PAID_PLAN_KEYS } = require("../config/plans");

/**
 * A promotional discount, created and edited from the admin panel.
 *
 * The point of this collection is that a campaign needs no deploy: codes,
 * percentages, windows and limits are data, so nothing here hardcodes
 * NEWYEAR30 or any other code. The seed script writes example campaigns, and
 * deleting them leaves the system working.
 *
 * ── Where a discount can actually be applied ───────────────────────────────
 *
 * Not every plan can be discounted by changing a number, and pretending
 * otherwise is how a customer gets shown one price and charged another.
 *
 *   - ONE-TIME ORDERS (portfolio_yearly, lifetime) are created with an
 *     explicit `amount` that this server computes. A discount here is real:
 *     we charge the discounted figure and verify against it.
 *
 *   - RECURRING PLANS (monthly, yearly) bill through
 *     `subscriptions.create({ plan_id })`. The amount lives on the Razorpay
 *     plan and is immutable; nothing this server sends can change it. The
 *     only supported way to discount one is a Razorpay Offer, created on
 *     Razorpay's side and referenced by id.
 *
 * So a coupon that targets a recurring plan must carry `razorpayOfferId`. The
 * validator refuses to apply one that does not, rather than displaying a
 * discount the payment gateway will not honour. `appliesToRecurring` below
 * reports whether a coupon is usable on those plans at all.
 */

const DISCOUNT_TYPES = ["percent", "fixed"];

const couponSchema = new mongoose.Schema(
  {
    /** Stored uppercase and trimmed; matching is always done on the normalised
     *  form so "newyear30", " NewYear30 " and "NEWYEAR30" are one coupon. */
    code: {
      type: String, required: true, unique: true, trim: true, uppercase: true,
      minlength: 3, maxlength: 32,
      match: [/^[A-Z0-9_-]+$/, "Codes may use letters, digits, hyphen and underscore only."],
    },

    description: { type: String, trim: true, maxlength: 200 },

    /** Campaign grouping for the analytics report, e.g. "Diwali 2026". */
    campaign: { type: String, trim: true, maxlength: 60, index: true },

    discountType:  { type: String, enum: DISCOUNT_TYPES, required: true },

    /** Percent: 1-100. Fixed: paise, consistent with every other money field
     *  in this codebase (config/plans.js, Payment.amount). Storing rupees here
     *  would make this the one place that differs. */
    discountValue: { type: Number, required: true, min: 1 },

    /** Caps the rupee value of a percentage discount, e.g. "30% off, up to
     *  ₹100". Paise. Null means uncapped. */
    maxDiscountPaise: { type: Number, default: null, min: 0 },

    /** Order subtotal required before the coupon may be used. Paise. */
    minPurchasePaise: { type: Number, default: 0, min: 0 },

    /** Plans this coupon may be used on. Empty means every purchasable plan. */
    applicablePlans: [{ type: String, enum: PAID_PLAN_KEYS }],

    startsAt:  { type: Date, default: null },
    expiresAt: { type: Date, default: null },

    /** Total redemptions allowed across all customers. Null means unlimited. */
    maxRedemptions: { type: Number, default: null, min: 1 },

    /** Redemptions allowed per customer. Defaults to one, which is what a
     *  promotional code almost always means. */
    perUserLimit: { type: Number, default: 1, min: 1 },

    /** Restricts the coupon to accounts with no completed payment yet. */
    newUsersOnly: { type: Boolean, default: false },

    /** Confirmed redemptions. Maintained by an atomic $inc at redemption time,
     *  never recomputed from a scan, so it cannot drift under concurrency. */
    redeemedCount: { type: Number, default: 0, min: 0 },

    /**
     * Reservations currently outstanding (checkouts in progress).
     *
     * This exists so the redemption cap can be enforced in ONE atomic document
     * update. Counting reservation rows and then inserting one is a
     * read-then-write race: concurrent checkouts all read the same count
     * before any of them inserts, and every one of them is admitted. A test
     * with ten simultaneous checkouts against a cap of three let eight
     * through that way.
     *
     * MongoDB guarantees atomicity per document, so a conditional $inc on
     * this field is the serialisation point. `heldCount + redeemedCount` is
     * what occupies the cap; the sweeper decrements this when a hold expires.
     */
    heldCount: { type: Number, default: 0, min: 0 },

    /** Total discount actually given away, paise. For the revenue report. */
    discountedPaise: { type: Number, default: 0, min: 0 },

    isActive: { type: Boolean, default: true, index: true },

    /** Razorpay Offer id, required to discount a recurring plan. See the note
     *  at the top of this file. */
    razorpayOfferId: { type: String, default: null, trim: true },

    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true },
);

// `code` is already unique via the field definition. These cover the admin
// list (filter by state, newest first) and the campaign performance report.
couponSchema.index({ isActive: 1, createdAt: -1 });
couponSchema.index({ campaign: 1, createdAt: -1 });

/** Percentage coupons are a ratio, so a value above 100 is always a mistake. */
couponSchema.pre("validate", function (next) {
  if (this.discountType === "percent" && this.discountValue > 100) {
    return next(new Error("A percentage discount cannot exceed 100."));
  }
  if (this.startsAt && this.expiresAt && this.expiresAt <= this.startsAt) {
    return next(new Error("The expiry date must be after the start date."));
  }
  next();
});

/**
 * Whether this coupon can be used on Razorpay-recurring plans.
 * False unless an Offer id is attached, for the reason documented above.
 */
couponSchema.virtual("appliesToRecurring").get(function () {
  return Boolean(this.razorpayOfferId);
});

couponSchema.set("toJSON", { virtuals: true });
couponSchema.set("toObject", { virtuals: true });

module.exports = mongoose.model("Coupon", couponSchema);
module.exports.DISCOUNT_TYPES = DISCOUNT_TYPES;
