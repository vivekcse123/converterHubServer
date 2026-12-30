"use strict";
const crypto  = require("crypto");
const User    = require("../models/User");
const Payment = require("../models/Payment");
const {
  getRazorpay, getPlanIds, getPublicKeyId, getCredentials, getMode, VARS,
} = require("../config/razorpay");
const { success, error } = require("../utils/response");
const logger = require("../utils/logger");
const { resolveIsPro, isSubscriptionExpired } = require("../utils/entitlement");

// Authoritative server-side prices, in paise. The frontend mirrors these in
// resume-builder/data/plan-features.ts and webhook.controller.js mirrors the
// two subscription rows; all three must move together.
//
// `lifetime` is WITHDRAWN FROM SALE (2026-12-27) but deliberately kept here:
//   * verifyLifetimePayment still compares an order's amount against it, so a
//     customer who was mid-checkout when the plan was withdrawn is still
//     honoured rather than charged for nothing;
//   * Payment rows and the admin UI read historical lifetime amounts.
// Removing the key would throw on `PLANS.lifetime.paise`. Withdrawing a plan
// from SALE and removing it from ENTITLEMENT are different changes — see
// utils/entitlement.js, which must keep treating lifetime as never-expiring.
const PLANS = {
  monthly:  { paise: 4900,   label: "Pro Monthly"  },
  yearly:   { paise: 59900,  label: "Pro Yearly"   },
  lifetime: { paise: 149900, label: "Pro Lifetime", retired: true },
};

// POST /api/subscriptions/create  { plan: 'monthly' | 'yearly' }
const createSubscription = async (req, res, next) => {
  try {
    const { plan } = req.body;
    if (!["monthly", "yearly"].includes(plan)) {
      return error(res, "Invalid plan. Choose monthly or yearly.", 400);
    }

    const existing = req.user.subscription ?? {};
    const isLifetimeActive = existing.status === "active" && existing.plan === "lifetime";
    const isYearlyActive   = existing.status === "active" && existing.plan === "yearly";
    const isMonthlyActive  = existing.status === "active" && existing.plan === "monthly";

    // Hierarchy enforcement
    if (isLifetimeActive) {
      return error(res, "You already have a Lifetime plan. No upgrade needed.", 400);
    }
    if (isYearlyActive) {
      return error(res, "You already have an active Yearly plan — it is the highest plan available.", 400);
    }
    if (isMonthlyActive && plan === "monthly") {
      return error(res, "You already have an active Monthly plan.", 400);
    }

    const isUpgrade = isMonthlyActive && plan === "yearly";

    // Plan ids come from config/razorpay.js, which resolves them for the
    // DECLARED mode (RAZORPAY_MODE). Reading process.env.RAZORPAY_PLAN_* here
    // directly would always return the live ids, so a test-mode run would hand
    // a test client a live plan id — mixing exactly what that module exists to
    // keep apart.
    const planIds = getPlanIds();
    const planId  = plan === "monthly" ? planIds.monthly : planIds.yearly;

    if (!planId) {
      // Name the resolved mode and the exact var that is missing. The old text
      // said "run setup-razorpay-plans script", which is actively dangerous
      // advice: the usual cause of this branch is a DEPLOY WITH RAZORPAY_MODE
      // UNSET, which defaults to "test" (config/razorpay.js) and so reads the
      // RAZORPAY_TEST_PLAN_* namespace while perfectly good live plan ids sit
      // unread under RAZORPAY_PLAN_*. Running the script against live
      // credentials to "fix" that creates a second set of real billable plans.
      const mode    = getMode();
      const varName = VARS[mode][plan === "monthly" ? "planMonthly" : "planYearly"];
      logger.error(
        `Subscription checkout blocked: no ${plan} plan id for RAZORPAY_MODE=${mode} ` +
        `(${varName} is unset). If this is production, check that RAZORPAY_MODE=live ` +
        "is set — it defaults to test, which reads a different namespace.",
      );
      return error(
        res,
        "Payments are not configured correctly on the server. " +
        "Our team has been notified — please try again shortly.",
        503,
      );
    }

    const rzp = getRazorpay();

    // Cancel existing subscription when upgrading monthly → yearly or replacing
    const existingRzpId = existing.razorpaySubscriptionId;
    if (existingRzpId && existing.status === "active") {
      try {
        await rzp.subscriptions.cancel(existingRzpId, { cancel_at_cycle_end: false });
        if (isUpgrade) {
          logger.info(`Cancelled monthly sub ${existingRzpId} for yearly upgrade (user ${req.user._id})`);
        }
      } catch (e) {
        logger.warn(`Could not cancel existing subscription ${existingRzpId}: ${e.message}`);
      }
    }

    const subscription = await rzp.subscriptions.create({
      plan_id:        planId,
      total_count:    plan === "monthly" ? 120 : 10, // 10 years or 10 year renewals
      quantity:       1,
      customer_notify: 1,
      notes: {
        userId: req.user._id.toString(),
        plan,
      },
    });

    logger.info(`Subscription created: ${subscription.id} for user ${req.user._id} plan=${plan}`);

    success(res, {
      subscriptionId: subscription.id,
      keyId: getPublicKeyId(),
      plan,
      amount: PLANS[plan].paise,
    });
  } catch (err) {
    next(err);
  }
};

// POST /api/subscriptions/verify
const verifySubscription = async (req, res, next) => {
  try {
    const { razorpay_subscription_id, razorpay_payment_id, razorpay_signature, plan } = req.body;

    if (!razorpay_subscription_id || !razorpay_payment_id || !razorpay_signature || !plan) {
      return error(res, "Missing required fields.", 400);
    }

    // Verify HMAC signature
    const expected = crypto
      .createHmac("sha256", getCredentials().keySecret)
      .update(`${razorpay_payment_id}|${razorpay_subscription_id}`)
      .digest("hex");

    if (expected !== razorpay_signature) {
      logger.warn(`Subscription signature mismatch for ${razorpay_subscription_id}`);
      return error(res, "Payment verification failed — invalid signature.", 400);
    }

    // Fetch subscription details from Razorpay for accurate dates
    const rzp = getRazorpay();
    const rzpSub = await rzp.subscriptions.fetch(razorpay_subscription_id);

    // The subscription must belong to the caller. Without this, a valid
    // signature for someone else's subscription id could be replayed to
    // activate Pro on the attacker's own account.
    const ownerId = rzpSub.notes?.userId;
    if (ownerId && ownerId !== req.user._id.toString()) {
      logger.warn(`Subscription ${razorpay_subscription_id} owner mismatch: notes=${ownerId} caller=${req.user._id}`);
      return error(res, "This subscription does not belong to your account.", 403);
    }

    // Trust the plan recorded on the Razorpay subscription (set server-side in
    // createSubscription), NOT the client's `plan` field. The HMAC only covers
    // `payment_id|subscription_id`, so `plan` was unsigned and attacker-chosen:
    // a genuine ₹49 monthly subscriber could replay their own valid signature
    // with plan:"lifetime" and receive permanent Pro — which the expiry rules
    // deliberately never revoke — while being billed ₹49.
    const effectivePlan = rzpSub.notes?.plan ?? plan;
    if (!["monthly", "yearly"].includes(effectivePlan)) {
      logger.warn(`Subscription verify rejected: plan="${effectivePlan}" sub=${razorpay_subscription_id}`);
      return error(res, "Invalid plan for this subscription.", 400);
    }

    const now   = new Date();
    const start = new Date(rzpSub.current_start * 1000 || now);
    // setMonth/setFullYear mutate `now`; `start` is already materialised above
    // so this is safe, but keep the fallback computation last for that reason.
    const end   = effectivePlan === "monthly"
      ? new Date(now.setMonth(now.getMonth() + 1))
      : new Date(now.setFullYear(now.getFullYear() + 1));

    // Update user subscription
    await User.findByIdAndUpdate(req.user._id, {
      "subscription.plan":                   effectivePlan,
      "subscription.status":                 "active",
      "subscription.razorpaySubscriptionId": razorpay_subscription_id,
      "subscription.currentPeriodStart":     start,
      "subscription.currentPeriodEnd":       new Date(rzpSub.current_end * 1000 || end),
      "subscription.cancelAtPeriodEnd":      false,
    });

    // Record payment, once. The client can call verify more than once (retry,
    // double submit, a refreshed tab) and razorpayPaymentId carries no unique
    // index, so an unguarded create produced duplicate revenue rows. The
    // subscription.charged webhook already guarded this way; verify did not.
    const already = await Payment.findOne({ razorpayPaymentId: razorpay_payment_id });
    if (!already) {
      await Payment.create({
        userId:                 req.user._id,
        amount:                 PLANS[effectivePlan].paise,
        plan:                   effectivePlan,
        status:                 "captured",
        razorpayPaymentId:      razorpay_payment_id,
        razorpaySubscriptionId: razorpay_subscription_id,
        billingCycle:           rzpSub.paid_count || 1,
      });
    }

    logger.info(`Subscription verified: ${razorpay_subscription_id} user=${req.user._id}`);
    success(res, { plan, status: "active" }, "Subscription activated! Welcome to Pro 🎉");
  } catch (err) {
    next(err);
  }
};

// POST /api/subscriptions/cancel
const cancelSubscription = async (req, res, next) => {
  try {
    const sub = req.user.subscription;
    if (!sub?.razorpaySubscriptionId || sub.status !== "active") {
      return error(res, "No active subscription found.", 400);
    }

    const rzp = getRazorpay();
    await rzp.subscriptions.cancel(sub.razorpaySubscriptionId, { cancel_at_cycle_end: true });

    await User.findByIdAndUpdate(req.user._id, {
      "subscription.cancelAtPeriodEnd": true,
    });

    success(res, {}, "Subscription will be cancelled at end of current billing period.");
  } catch (err) {
    next(err);
  }
};

// GET /api/subscriptions/status
const getStatus = (req, res) => {
  const sub = req.user.subscription ?? {};

  // Entitlement comes from the shared, time-aware helper. The three local
  // checks this replaced tested `status === "active"` only, so an elapsed
  // subscription still reported isPro: true while daysRemaining showed 0 —
  // the client then hid the repurchase CTA from a user who had in fact lapsed.
  const isPro            = resolveIsPro(req.user);
  const expired          = isSubscriptionExpired(sub);
  const isLifetimeActive = isPro && sub.plan === "lifetime";
  const isYearlyActive   = isPro && sub.plan === "yearly";

  let daysRemaining = 0;
  if (isLifetimeActive) {
    daysRemaining = -1; // sentinel: never expires
  } else if (sub.currentPeriodEnd) {
    daysRemaining = Math.max(0, Math.ceil((new Date(sub.currentPeriodEnd) - Date.now()) / 86_400_000));
  }

  success(res, {
    isPro,
    isPremium:          isPro,
    plan:               sub.plan ?? "free",
    // Report the effective state, not the stale stored one, so the UI cannot
    // show "active" for a subscription the server no longer honours.
    status:             expired ? "expired" : (sub.status ?? "free"),
    startedAt:          sub.currentPeriodStart ?? null,
    currentPeriodEnd:   sub.currentPeriodEnd ?? null,
    cancelAtPeriodEnd:  sub.cancelAtPeriodEnd ?? false,
    daysRemaining,
    resumeCount:        sub.resumeCount ?? 0,
    totalDownloads:     sub.totalDownloads ?? 0,
    canPurchaseMonthly:  !isPro,
    canPurchaseYearly:   !isYearlyActive && !isLifetimeActive,
    // Withdrawn from sale 2026-12-27. Reported as a hard false for every
    // caller, including existing holders, so no client can render a Lifetime
    // purchase CTA. Entitlement is unaffected: isLifetimeActive above still
    // grants Pro and still reports daysRemaining: -1.
    canPurchaseLifetime: false,
    // Surfaced so the client can distinguish "never subscribed" from "lapsed".
    isExpired:           expired,
  });
};

// GET /api/subscriptions/payments
const getPaymentHistory = async (req, res, next) => {
  try {
    const payments = await Payment.find({ userId: req.user._id })
      .sort({ createdAt: -1 })
      .limit(24)
      .lean();

    success(res, { payments });
  } catch (err) {
    next(err);
  }
};

// POST /api/subscriptions/track-download  (increment download counter)
const trackDownload = async (req, res) => {
  await User.findByIdAndUpdate(req.user._id, {
    $inc: { "subscription.totalDownloads": 1 },
  });
  success(res, {});
};

// POST /api/subscriptions/sync-resumes  { count: number }
const syncResumeCount = async (req, res) => {
  const count = Math.max(0, parseInt(req.body.count) || 0);
  await User.findByIdAndUpdate(req.user._id, { "subscription.resumeCount": count });
  success(res, {});
};

// POST /api/subscriptions/create-lifetime-order
//
// WITHDRAWN 2026-12-27. The Lifetime plan is no longer sold, so this endpoint
// mints no new orders. It is kept (rather than deleted with its route) so a
// stale client bundle still holding a "Buy Lifetime" button gets a clear 410
// instead of a 404 that would read as an outage. verifyLifetimePayment is
// deliberately still live — see the note there.
const createLifetimeOrder = async (req, res) => {
  logger.info(`Lifetime order refused (plan withdrawn) for user ${req.user._id}`);
  return error(
    res,
    "The Lifetime plan is no longer available. Choose the Monthly or Yearly plan instead.",
    410,
  );
};

// POST /api/subscriptions/verify-lifetime
//
// Still live after the plan's withdrawal, on purpose. createLifetimeOrder no
// longer issues orders, but anyone who opened checkout just before the change
// shipped may still complete a payment against an order Razorpay already
// holds. Refusing here would take their money and grant nothing. The order
// is re-fetched and its notes + amount checked below, so this cannot be used
// to manufacture a lifetime plan without a genuine lifetime order.
const verifyLifetimePayment = async (req, res, next) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return error(res, "Missing required fields.", 400);
    }

    const expected = crypto
      .createHmac("sha256", getCredentials().keySecret)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest("hex");

    if (expected !== razorpay_signature) {
      logger.warn(`Lifetime payment signature mismatch for order ${razorpay_order_id}`);
      return error(res, "Payment verification failed — invalid signature.", 400);
    }

    // The signature covers only `order_id|payment_id` and says nothing about
    // WHAT was bought. /api/payments/verify (the ₹29 template purchase) signs
    // the identical string with the identical secret, so without the checks
    // below a genuine ₹29 template payment could be replayed against this
    // endpoint to obtain a ₹1,499 lifetime plan — one that, by design, never
    // expires. Re-fetch the order and confirm it is the one we issued.
    const rzpForOrder = getRazorpay();
    const order = await rzpForOrder.orders.fetch(razorpay_order_id);

    if (order.notes?.plan !== "lifetime") {
      logger.warn(`Lifetime verify rejected: order ${razorpay_order_id} is not a lifetime order (plan=${order.notes?.plan})`);
      return error(res, "This payment is not for a Lifetime plan.", 400);
    }
    if (order.notes?.userId && order.notes.userId !== req.user._id.toString()) {
      logger.warn(`Lifetime verify rejected: order ${razorpay_order_id} belongs to ${order.notes.userId}, caller ${req.user._id}`);
      return error(res, "This payment does not belong to your account.", 403);
    }
    if (Number(order.amount) !== PLANS.lifetime.paise) {
      logger.warn(`Lifetime verify rejected: order ${razorpay_order_id} amount ${order.amount} != ${PLANS.lifetime.paise}`);
      return error(res, "Payment amount does not match the Lifetime plan price.", 400);
    }

    // Cancel any active Razorpay subscription (upgrading from monthly/yearly)
    const existingSub = req.user.subscription ?? {};
    if (existingSub.razorpaySubscriptionId && existingSub.status === "active") {
      const rzp = getRazorpay();
      try {
        await rzp.subscriptions.cancel(existingSub.razorpaySubscriptionId, { cancel_at_cycle_end: false });
      } catch (e) {
        logger.warn(`Could not cancel existing subscription ${existingSub.razorpaySubscriptionId}: ${e.message}`);
      }
    }

    await User.findByIdAndUpdate(req.user._id, {
      "subscription.plan":                   "lifetime",
      "subscription.status":                 "active",
      "subscription.currentPeriodStart":     new Date(),
      "subscription.currentPeriodEnd":       null,
      "subscription.cancelAtPeriodEnd":      false,
      "subscription.razorpaySubscriptionId": null,
    });

    const dupe = await Payment.findOne({ razorpayPaymentId: razorpay_payment_id });
    if (dupe) {
      return success(res, {}, "Lifetime access already active.");
    }

    await Payment.create({
      userId:            req.user._id,
      amount:            PLANS.lifetime.paise,
      plan:              "lifetime",
      status:            "captured",
      razorpayPaymentId: razorpay_payment_id,
      razorpayOrderId:   razorpay_order_id,
      billingCycle:      1,
    });

    logger.info(`Lifetime plan activated for user ${req.user._id} via payment ${razorpay_payment_id}`);
    success(res, { plan: "lifetime", status: "active" }, "Lifetime access activated! Welcome to Pro forever 🎉");
  } catch (err) {
    next(err);
  }
};

module.exports = {
  PLANS,
  createSubscription,
  verifySubscription,
  cancelSubscription,
  getStatus,
  getPaymentHistory,
  trackDownload,
  syncResumeCount,
  createLifetimeOrder,
  verifyLifetimePayment,
};
