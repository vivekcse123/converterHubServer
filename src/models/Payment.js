"use strict";
const mongoose = require("mongoose");

const paymentSchema = new mongoose.Schema(
  {
    userId:   { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    amount:   { type: Number, required: true },           // paise
    currency: { type: String, default: "INR" },
    plan:     { type: String, enum: ["monthly", "yearly", "lifetime", "portfolio_yearly"], required: true },
    // "created" and "cancelled" added alongside Portfolio Only so an order that
    // never completes leaves a trace. Previously a Payment row existed only on
    // success, so a failed or abandoned checkout was invisible to the admin
    // panel and indistinguishable from a customer who never tried.
    status:   { type: String, enum: ["created", "captured", "failed", "cancelled", "refunded"], default: "captured" },
    razorpayPaymentId:      String,
    razorpayOrderId:        String,
    razorpaySubscriptionId: String,
    invoiceNumber:          { type: String, unique: true, sparse: true },

    /**
     * Coupon applied to this payment, if any. Denormalised on purpose: an
     * invoice must keep showing what the customer was actually charged and
     * why, even if the coupon is later edited, deactivated or deleted. Storing
     * only a reference would let a campaign edit rewrite historical invoices.
     *
     * `amount` above remains the amount actually charged, so every existing
     * revenue query keeps working untouched. `originalPaise` is what the plan
     * would have cost without the coupon.
     */
    coupon: {
      code:          { type: String, default: null, uppercase: true, trim: true },
      campaign:      { type: String, default: null },
      discountType:  { type: String, default: null },
      discountValue: { type: Number, default: null },
      discountPaise: { type: Number, default: null },
      originalPaise: { type: Number, default: null },
    },
    billingCycle:           Number,   // which renewal number this is

    // Populated when an admin issues a refund via the admin panel.
    refund: {
      amount:           Number,   // paise
      reason:           String,
      refundedAt:       Date,
      refundedBy:       { type: mongoose.Schema.Types.ObjectId, ref: "User" },
      razorpayRefundId: String,
    },
  },
  { timestamps: true }
);

paymentSchema.index({ userId: 1, createdAt: -1 });
// Enforces payment idempotency in the DATABASE rather than only in the
// read-then-write checks in subscription/webhook controllers. Those race:
// two concurrent Razorpay webhook retries can both pass `findOne` before
// either inserts, producing duplicate revenue rows and double activation.
// Sparse, because rows created before capture have no payment id yet.
paymentSchema.index({ razorpayPaymentId: 1 }, { unique: true, sparse: true });
paymentSchema.index({ razorpayOrderId: 1 }, { sparse: true });
paymentSchema.index({ status: 1, createdAt: -1 });   // admin revenue reports / failed-payment dashboards
paymentSchema.index({ plan: 1, createdAt: -1 });      // plan-breakdown analytics
// Coupon revenue reports filter on a code; sparse because most payments have
// no coupon at all.
paymentSchema.index({ "coupon.code": 1, createdAt: -1 }, { sparse: true });

// Auto-generate invoice number before save
paymentSchema.pre("save", function (next) {
  if (!this.invoiceNumber) {
    const ts   = Date.now().toString(36).toUpperCase();
    const rand = Math.random().toString(36).substring(2, 5).toUpperCase();
    this.invoiceNumber = `INV-${ts}-${rand}`;
  }
  next();
});

module.exports = mongoose.model("Payment", paymentSchema);
