"use strict";
const mongoose = require("mongoose");

/**
 * One row per attempt to use a coupon, from checkout through to payment.
 *
 * ── Why a "held" state exists ──────────────────────────────────────────────
 *
 * The brief asks for two things that pull against each other: a coupon must
 * not be marked redeemed before a successful payment, and redemption limits
 * must hold under concurrency. Counting only confirmed redemptions satisfies
 * the first and breaks the second - a 100-redemption cap would let an
 * unlimited number of customers through checkout simultaneously, every one of
 * them having been promised and charged a discount we then cannot honour. By
 * then the money has moved, so there is no good way to refuse.
 *
 * The resolution is to separate the two. A `held` row is a reservation taken
 * when the Razorpay order is created: it occupies a slot against the cap but
 * is NOT a redemption. It is excluded from `redeemedCount`, from the revenue
 * report, and from everything an admin sees as a redemption. Only a verified
 * payment promotes it to `redeemed`.
 *
 * Holds expire. An abandoned checkout must not consume a slot forever, so a
 * held row older than HOLD_TTL_MINUTES is treated as expired by the validator
 * and swept by the cron. The TTL is comfortably longer than a Razorpay
 * checkout session, so a customer who is slow to type a card number keeps the
 * hold they were promised.
 *
 * ── Why the unique index matters ───────────────────────────────────────────
 *
 * `{ couponId, razorpayOrderId }` unique is what makes redemption idempotent
 * in the database rather than only in controller logic. Verification can be
 * called twice - a retry, a double submit, a refreshed tab, a webhook landing
 * at the same moment - and the read-then-write checks in a controller race.
 * The index means the second writer fails on insert instead of double-counting
 * a redemption or double-charging a cap.
 */

const HOLD_TTL_MINUTES = 30;

const couponRedemptionSchema = new mongoose.Schema(
  {
    couponId: { type: mongoose.Schema.Types.ObjectId, ref: "Coupon", required: true, index: true },

    /** Denormalised so the analytics report and an admin's audit trail survive
     *  the coupon being renamed or deleted. */
    code:     { type: String, required: true, uppercase: true, trim: true },

    userId:   { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    plan:     { type: String, required: true },

    /** The money, all in paise, as computed by the server at order creation.
     *  `finalPaise` is what the customer is actually charged, and payment
     *  verification compares the real Razorpay order against it. */
    originalPaise: { type: Number, required: true },
    discountPaise: { type: Number, required: true },
    finalPaise:    { type: Number, required: true },

    status: { type: String, enum: ["held", "redeemed", "released"], default: "held", index: true },

    razorpayOrderId:   { type: String, required: true },
    razorpayPaymentId: { type: String, default: null },

    heldAt:     { type: Date, default: Date.now },
    redeemedAt: { type: Date, default: null },
    releasedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

// Idempotency: see the note above. One row per coupon per order, always.
couponRedemptionSchema.index({ couponId: 1, razorpayOrderId: 1 }, { unique: true });

// Per-user limit checks, and the "your redemptions" view.
couponRedemptionSchema.index({ couponId: 1, userId: 1, status: 1 });

// The hold sweeper scans by state and age.
couponRedemptionSchema.index({ status: 1, heldAt: 1 });

/** Cutoff before which a `held` row no longer occupies a slot. */
function holdCutoff(now = new Date()) {
  return new Date(now.getTime() - HOLD_TTL_MINUTES * 60_000);
}

module.exports = mongoose.model("CouponRedemption", couponRedemptionSchema);
module.exports.HOLD_TTL_MINUTES = HOLD_TTL_MINUTES;
module.exports.holdCutoff = holdCutoff;
