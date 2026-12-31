"use strict";
const crypto  = require("crypto");
const User    = require("../models/User");
const Payment = require("../models/Payment");
const {
  getRazorpay, getPlanIds, getPublicKeyId, getCredentials, getMode, VARS,
} = require("../config/razorpay");
const { success, error } = require("../utils/response");
const logger = require("../utils/logger");
const {
  resolveIsPro, isSubscriptionExpired, hasActiveSubscription, resolveCapabilities,
} = require("../utils/entitlement");
const { PLANS: PLAN_CATALOG, periodEndFor } = require("../config/plans");
const couponService = require("../services/coupon.service");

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
// Re-exported from config/plans.js, which is now the single source of truth
// for both price and capability. It used to be declared inline here and
// mirrored by hand in webhook.controller.js and the frontend — three copies of
// the same numbers, which is how a reprice goes half-applied.
const PLANS = PLAN_CATALOG;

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

  // Capabilities, not just the isPro boolean. A Portfolio Only customer is
  // NOT Pro but does hold portfolio.premiumTemplates, and a client that reads
  // only `isPro` would hide the templates they just paid for. Clients should
  // gate on this array; `isPro` stays for the Complete-package surfaces.
  const capabilities   = resolveCapabilities(req.user);
  const isPortfolioOnly = hasActiveSubscription(req.user) && sub.plan === "portfolio_yearly";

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
    // Portfolio Only is for sale to anyone who does not already hold a plan
    // that includes it — i.e. not to Complete subscribers, and not to someone
    // already inside a paid Portfolio Only period.
    canPurchasePortfolio: !isPro && !isPortfolioOnly,
    isPortfolioOnly,
    capabilities,
    // One-time 12-month order, not a recurring mandate. Surfaced explicitly so
    // no client renders "renews automatically" for this plan.
    autoRenews:          isPro && !isLifetimeActive && !!sub.razorpaySubscriptionId,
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

// ─── Portfolio Only (₹149 / 12 months) ─────────────────────────────────────
//
// Sold as a ONE-TIME order rather than a Razorpay recurring subscription.
// A recurring plan needs a plan id minted through Razorpay's API, and this
// project holds only live credentials, so creating one is not something that
// can be done safely from here. The consequence is deliberate and must stay
// reflected in the UI: there is NO auto-renewal. The plan simply lapses after
// 12 months and the customer buys again. Nothing may claim otherwise.

const PORTFOLIO_PLAN = "portfolio_yearly";

// POST /api/subscriptions/portfolio/create-order
const createPortfolioOrder = async (req, res, next) => {
  try {
    const existing = req.user.subscription ?? {};

    // Already holds the Complete package: it includes the premium portfolio
    // templates, so selling this on top would charge for nothing.
    if (resolveIsPro(req.user)) {
      return error(
        res,
        "Your current plan already includes every portfolio template. No separate purchase is needed.",
        400,
      );
    }

    // Already on Portfolio Only and still inside the paid period.
    if (hasActiveSubscription(req.user) && existing.plan === PORTFOLIO_PLAN) {
      return error(res, "You already have an active Portfolio Only plan.", 400);
    }

    // ── Coupon ────────────────────────────────────────────────────────────
    //
    // The browser sends a CODE and nothing else. Every figure below - the
    // discount, the payable amount, the amount handed to Razorpay - is
    // computed here from the plan catalogue, so there is no client-supplied
    // number anywhere in the charge path.
    //
    // An invalid code fails the purchase rather than quietly falling back to
    // full price: someone who typed NEWYEAR30 and was charged the full
    // explanation has been overcharged from their point of view.
    let couponQuote = null;
    let couponDoc = null;
    if (req.body?.couponCode) {
      const result = await couponService.validateCoupon({
        code: req.body.couponCode,
        plan: PORTFOLIO_PLAN,
        user: req.user,
      });
      if (!result.ok) return error(res, result.message, 400);
      couponDoc = result.coupon;
      couponQuote = result.quote;
    }

    const chargePaise = couponQuote ? couponQuote.finalPaise : PLANS[PORTFOLIO_PLAN].paise;

    const order = await getRazorpay().orders.create({
      amount:   chargePaise,
      currency: "INR",
      receipt:  `pf_${req.user._id}_${Date.now()}`,
      // These notes are the ONLY trustworthy record of what was bought: the
      // HMAC covers `order_id|payment_id` and says nothing about plan, amount
      // or buyer, so verification re-fetches the order and reads them back.
      //
      // The coupon code is recorded here as an audit trail only. Verification
      // does NOT price from it - it reads the hold row written below, which is
      // this server's own record of what it decided to charge.
      notes: {
        plan: PORTFOLIO_PLAN,
        userId: req.user._id.toString(),
        ...(couponDoc ? { couponCode: couponDoc.code } : {}),
      },
    });

    // Reserve the coupon against this order. A hold occupies a slot under the
    // redemption cap but is NOT a redemption: it is excluded from
    // redeemedCount and from every report until the payment is verified,
    // which is what keeps "never mark redeemed before payment" true while
    // still making the cap safe under concurrent checkouts.
    if (couponDoc) {
      const held = await couponService.holdCoupon({
        coupon: couponDoc, user: req.user, plan: PORTFOLIO_PLAN,
        quote: couponQuote, razorpayOrderId: order.id,
      });
      if (!held.ok) return error(res, held.message, 409);
    }

    // Audit row for an order that has not been paid yet. Without it an
    // abandoned or failed checkout leaves no trace at all, so the admin panel
    // cannot tell a customer who tried and failed from one who never tried.
    // Never counted as revenue — getRevenue filters on status "captured".
    await Payment.create({
      userId:          req.user._id,
      // The amount actually being charged, so revenue queries never have to
      // know a coupon was involved.
      amount:          chargePaise,
      plan:            PORTFOLIO_PLAN,
      status:          "created",
      razorpayOrderId: order.id,
      billingCycle:    1,
      ...(couponDoc ? {
        coupon: {
          code:          couponDoc.code,
          campaign:      couponDoc.campaign || null,
          discountType:  couponDoc.discountType,
          discountValue: couponDoc.discountValue,
          discountPaise: couponQuote.discountPaise,
          originalPaise: couponQuote.originalPaise,
        },
      } : {}),
    }).catch((e) => logger.warn(`Could not record created-order row: ${e.message}`));

    logger.info(`Portfolio order created: ${order.id} for user ${req.user._id}`);

    success(res, {
      orderId:  order.id,
      amount:   order.amount,
      currency: order.currency,
      keyId:    getPublicKeyId(),
      plan:     PORTFOLIO_PLAN,
      // Echoed back so the checkout summary shows the same figures the server
      // charged, rather than recomputing them in the browser.
      coupon: couponDoc ? {
        code:          couponDoc.code,
        discountPaise: couponQuote.discountPaise,
        originalPaise: couponQuote.originalPaise,
        finalPaise:    couponQuote.finalPaise,
      } : null,
    });
  } catch (err) {
    next(err);
  }
};

// POST /api/subscriptions/portfolio/verify
const verifyPortfolioPayment = async (req, res, next) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return error(res, "Missing required payment fields.", 400);
    }

    const expected = crypto
      .createHmac("sha256", getCredentials().keySecret)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest("hex");

    // timingSafeEqual needs equal lengths; a wrong-length signature is simply
    // invalid, so compare lengths first rather than letting it throw.
    const sigOk =
      expected.length === razorpay_signature.length &&
      crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(razorpay_signature));

    if (!sigOk) {
      logger.warn(`Portfolio payment signature mismatch for order ${razorpay_order_id}`);
      return error(res, "Payment verification failed — invalid signature.", 400);
    }

    // The signature proves Razorpay saw this order/payment pair; it proves
    // NOTHING about what was bought, for how much, or by whom. Three other
    // endpoints sign the identical `order_id|payment_id` string with the same
    // secret (template purchase at ₹29, lifetime, and this one), so without
    // re-fetching, a genuine ₹29 template payment could be replayed here to
    // obtain a ₹149 plan. Everything below is that re-fetch.
    const order = await getRazorpay().orders.fetch(razorpay_order_id);

    if (order.notes?.plan !== PORTFOLIO_PLAN) {
      logger.warn(`Portfolio verify rejected: order ${razorpay_order_id} plan="${order.notes?.plan}"`);
      return error(res, "This payment is not for the Portfolio Only plan.", 400);
    }
    if (order.notes?.userId && order.notes.userId !== req.user._id.toString()) {
      logger.warn(`Portfolio verify rejected: order ${razorpay_order_id} belongs to ${order.notes.userId}, caller ${req.user._id}`);
      return error(res, "This payment does not belong to your account.", 403);
    }
    // The amount check has to account for a coupon, or every discounted
    // payment is rejected as tampered. It does NOT read the discount from the
    // order, the request or the coupon code in notes - all three are outside
    // this server's control at verification time. It reads the hold row
    // written when the order was created, which is this server's own record
    // of the figure it decided to charge. A customer who edits the code in
    // notes, or replays another order, still fails here.
    //
    // No hold means no coupon was used, so the full plan price applies and the
    // original check stands unchanged - which is what keeps every pre-coupon
    // order verifying exactly as before.
    const expectedPaise =
      (await couponService.expectedPaiseForOrder(razorpay_order_id)) ?? PLANS[PORTFOLIO_PLAN].paise;

    if (Number(order.amount) !== expectedPaise) {
      logger.warn(`Portfolio verify rejected: order ${razorpay_order_id} amount ${order.amount} != ${expectedPaise}`);
      return error(res, "Payment amount does not match the Portfolio Only price.", 400);
    }
    if (order.currency && order.currency !== "INR") {
      logger.warn(`Portfolio verify rejected: order ${razorpay_order_id} currency ${order.currency}`);
      return error(res, "Payment currency does not match.", 400);
    }
    // Only an actually-paid order activates anything. Razorpay reports "paid"
    // once the payment is captured; "created" / "attempted" mean the customer
    // reached checkout but the money did not land.
    if (order.status && order.status !== "paid") {
      logger.warn(`Portfolio verify rejected: order ${razorpay_order_id} status=${order.status}`);
      return error(res, "This payment has not completed yet.", 400);
    }

    // Idempotency. A client can call verify twice (retry, double submit,
    // refreshed tab) and the webhook may arrive concurrently. Activation must
    // happen at most once.
    const already = await Payment.findOne({
      razorpayPaymentId: razorpay_payment_id,
      status:            "captured",
    });
    if (already) {
      return success(res, { plan: PORTFOLIO_PLAN, status: "active" }, "Portfolio Only plan already active.");
    }

    // Re-read entitlement at activation time, not from the request snapshot:
    // if a Complete plan landed between create-order and verify, overwriting
    // it with the narrower plan would strip capabilities the customer paid
    // more for. Record the payment, but leave the better subscription alone.
    const fresh = await User.findById(req.user._id).lean();
    const keepsBetterPlan = resolveIsPro(fresh);

    if (!keepsBetterPlan) {
      const start = new Date();
      await User.findByIdAndUpdate(req.user._id, {
        "subscription.plan":                   PORTFOLIO_PLAN,
        "subscription.status":                 "active",
        "subscription.currentPeriodStart":     start,
        "subscription.currentPeriodEnd":       periodEndFor(PORTFOLIO_PLAN, start),
        "subscription.cancelAtPeriodEnd":      false,
        // One-time order: there is no Razorpay subscription behind this.
        "subscription.razorpaySubscriptionId": null,
      });
    } else {
      logger.warn(`Portfolio payment ${razorpay_payment_id} recorded but NOT applied — user ${req.user._id} already holds a Complete plan`);
    }

    // Promote the "created" audit row rather than inserting a second one, so
    // one checkout is one row. The unique index on razorpayPaymentId is the
    // backstop if two callers reach this line at once.
    try {
      const promoted = await Payment.findOneAndUpdate(
        { razorpayOrderId: razorpay_order_id, status: "created" },
        {
          status:            "captured",
          razorpayPaymentId: razorpay_payment_id,
          amount:            Number(order.amount),
        },
        { new: true },
      );
      if (!promoted) {
        await Payment.create({
          userId:            req.user._id,
          amount:            Number(order.amount),
          plan:              PORTFOLIO_PLAN,
          status:            "captured",
          razorpayPaymentId: razorpay_payment_id,
          razorpayOrderId:   razorpay_order_id,
          billingCycle:      1,
        });
      }
    } catch (e) {
      // A duplicate-key error here means a concurrent caller won the race and
      // the payment is already recorded — which is the desired end state.
      if (e.code !== 11000) throw e;
      logger.info(`Portfolio payment ${razorpay_payment_id} already recorded by a concurrent request`);
    }

    // Confirm the coupon only now - after the signature checked out, the
    // order was re-fetched and confirmed paid, and the plan was applied. This
    // is the single place a redemption is ever counted, which is what makes
    // "do not mark a coupon redeemed before successful payment" true rather
    // than merely intended.
    //
    // Idempotent: redeemHold matches on status "held", so a replayed
    // verification promotes nothing and the counters move exactly once. A
    // failure here must not fail a payment that has already succeeded and
    // been applied, so it is logged rather than thrown - the customer has
    // their plan, and an uncounted redemption is an accounting discrepancy,
    // not a broken purchase.
    try {
      const { redeemed, hold } = await couponService.redeemHold({
        razorpayOrderId:   razorpay_order_id,
        razorpayPaymentId: razorpay_payment_id,
      });
      if (redeemed && hold) {
        // Mirror the coupon onto the captured payment row, so the invoice and
        // purchase history show the discount even though the row may have
        // been created by the fallback insert above.
        await Payment.updateOne(
          { razorpayPaymentId: razorpay_payment_id },
          { $set: {
            "coupon.code":          hold.code,
            "coupon.discountPaise": hold.discountPaise,
            "coupon.originalPaise": hold.originalPaise,
          } },
        ).catch(() => {});
      }
    } catch (e) {
      logger.error(`Coupon redemption failed for paid order ${razorpay_order_id}: ${e.message}`);
    }

    logger.info(
      keepsBetterPlan
        ? `Portfolio Only payment ${razorpay_payment_id} recorded for user ${req.user._id}; existing Complete plan kept`
        : `Portfolio Only activated for user ${req.user._id} via payment ${razorpay_payment_id}`,
    );
    success(
      res,
      { plan: PORTFOLIO_PLAN, status: "active", appliedToAccount: !keepsBetterPlan },
      keepsBetterPlan
        ? "Payment received. Your existing plan already includes these templates, so it has been left in place."
        : "Portfolio Only plan activated! All five portfolio templates are now unlocked.",
    );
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
  createPortfolioOrder,
  verifyPortfolioPayment,
};
