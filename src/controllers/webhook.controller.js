"use strict";
const crypto  = require("crypto");
const User    = require("../models/User");
const Payment = require("../models/Payment");
const logger  = require("../utils/logger");
const { getWebhookSecret, getMode } = require("../config/razorpay");

// Current list prices in paise, mirroring PLANS in subscription.controller.js.
// Used ONLY as a last-resort fallback when a webhook payload carries no amount
// — see the note at the renewal Payment.create below for why the payload wins.
const PLANS = {
  monthly:  4900,
  yearly:  59900,
};

// POST /api/webhooks/razorpay  (raw body required — configured in app.js)
const razorpayWebhook = async (req, res) => {
  try {
    // Verify webhook signature — always required; reject if secret not configured
    // Resolved for the declared mode, so a test-mode webhook is verified with
    // the test secret rather than the live one.
    const secret    = getWebhookSecret();
    const signature = req.headers["x-razorpay-signature"];

    if (!secret) {
      logger.error(`Razorpay webhook secret is not set for mode=${getMode()} — rejecting all webhook calls`);
      return res.status(500).json({ ok: false });
    }

    if (!signature) {
      logger.warn("Razorpay webhook received with no signature header");
      return res.status(400).json({ ok: false });
    }

    // Verify against the exact bytes Razorpay sent (captured by app.js's
    // json-parser `verify` hook for this route) — NOT `JSON.stringify(req.body)`,
    // which re-serializes the already-parsed object and can differ from the
    // original payload (key order, whitespace, number formatting), causing
    // genuine webhooks to fail signature checks. Fail closed if it's missing.
    if (!req.rawBody) {
      logger.error("Razorpay webhook: raw body unavailable — rejecting (cannot verify signature)");
      return res.status(400).json({ ok: false });
    }

    const expected = crypto
      .createHmac("sha256", secret)
      .update(req.rawBody)
      .digest("hex");

    if (expected !== signature) {
      logger.warn("Razorpay webhook signature mismatch — possible spoofed request");
      return res.status(400).json({ ok: false });
    }

    const event   = req.body.event;
    const payload = req.body.payload;

    logger.info(`Razorpay webhook: ${event}`);

    switch (event) {
      case "subscription.activated": {
        const sub    = payload.subscription.entity;
        const plan   = sub.notes?.plan ?? "monthly";
        const userId = sub.notes?.userId;
        if (!userId) break;

        const now = new Date();
        const end = plan === "monthly"
          ? new Date(now.setMonth(now.getMonth() + 1))
          : new Date(now.setFullYear(now.getFullYear() + 1));

        await User.findByIdAndUpdate(userId, {
          "subscription.plan":                   plan,
          "subscription.status":                 "active",
          "subscription.razorpaySubscriptionId": sub.id,
          "subscription.currentPeriodStart":     new Date(),
          "subscription.currentPeriodEnd":       new Date(sub.current_end * 1000 || end),
          "subscription.cancelAtPeriodEnd":      false,
        });
        break;
      }

      case "subscription.charged": {
        const payment = payload.payment?.entity;
        const sub     = payload.subscription?.entity;
        if (!payment || !sub) break;

        const userId = sub.notes?.userId;
        const plan   = sub.notes?.plan ?? "monthly";
        if (!userId) break;

        const end = plan === "monthly"
          ? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
          : new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);

        await User.findByIdAndUpdate(userId, {
          "subscription.status":           "active",
          "subscription.currentPeriodEnd": new Date(sub.current_end * 1000 || end),
        });

        // Record renewal payment
        const exists = await Payment.findOne({ razorpayPaymentId: payment.id });
        if (!exists) {
          await Payment.create({
            userId,
            // Record what Razorpay ACTUALLY charged, not today's list price.
            // This used to read `PLANS[plan] ?? payment.amount`, which stamped
            // the current list price onto every renewal row. After a reprice
            // that is wrong twice over: a subscriber grandfathered on the old
            // ₹99 monthly plan renews at ₹99, but the row would have claimed
            // ₹49 — understating real revenue and misreporting that customer's
            // agreed billing terms. The payload amount is authoritative.
            amount:                 payment.amount ?? PLANS[plan],
            plan,
            status:                 "captured",
            razorpayPaymentId:      payment.id,
            razorpaySubscriptionId: sub.id,
            billingCycle:           sub.paid_count,
          });
        }
        break;
      }

      case "subscription.cancelled":
      case "subscription.completed": {
        const sub    = payload.subscription.entity;
        const userId = sub.notes?.userId;
        if (!userId) break;

        await User.findByIdAndUpdate(userId, {
          "subscription.status":      event === "subscription.cancelled" ? "cancelled" : "expired",
          "subscription.cancelledAt": new Date(),
        });
        break;
      }

      case "subscription.pending":
      case "payment.failed": {
        const sub    = payload.subscription?.entity;
        const userId = sub?.notes?.userId;
        if (userId) {
          await User.findByIdAndUpdate(userId, {
            "subscription.status": "past_due",
          });
        }
        break;
      }
    }

    res.status(200).json({ ok: true });
  } catch (err) {
    logger.error(`Webhook error: ${err.message}`);
    res.status(500).json({ ok: false });
  }
};

module.exports = { razorpayWebhook };
