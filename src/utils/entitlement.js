"use strict";

/**
 * Single source of truth for "is this user entitled to Pro right now?".
 *
 * Before this existed there were three separate implementations — in
 * requiresPro.middleware.js, resume.controller.js and subscription.controller.js
 * — and all three decided purely on `subscription.status === "active"`. None of
 * them looked at `currentPeriodEnd`.
 *
 * That matters because nothing in the app ages a subscription out on its own.
 * `status` is only ever moved off "active" by a Razorpay webhook
 * (webhook.controller.js). If a webhook is never delivered — endpoint down
 * during a deploy, retries exhausted, secret rotated, signature mismatch — the
 * row stays `active` with a `currentPeriodEnd` in the past and the user keeps
 * full Pro access indefinitely. The daily cron in subscriptionReminder.js only
 * sends email; it never expires anything.
 *
 * The rule here is deliberately conservative: it grants Pro in every case the
 * old checks did, and withholds it only when expiry is *provable*. Specifically
 * it will not revoke when the plan is lifetime, when no period end is recorded,
 * or while the renewal grace window is still open.
 */

/**
 * How long past `currentPeriodEnd` a subscription still counts as active.
 *
 * Razorpay charges at the end of a cycle and we extend the period from the
 * resulting `subscription.charged` webhook, so there is always a short window
 * where a paying customer's stored period end is in the past through no fault
 * of their own. Revoking instantly would lock out good customers on every
 * renewal. Three days comfortably covers Razorpay's retry schedule.
 */
const RENEWAL_GRACE_MS = 3 * 24 * 60 * 60 * 1000;

const PAID_PLANS = ["monthly", "yearly", "lifetime"];
const ADMIN_ROLES = ["admin", "superadmin"];

const isAdmin = (user) => ADMIN_ROLES.includes(user?.role);

/**
 * True when the subscription's paid period has demonstrably elapsed.
 *
 * Returns false (i.e. "not expired, keep access") whenever we cannot prove
 * otherwise — lifetime plans, and rows with no `currentPeriodEnd` recorded.
 */
function isSubscriptionExpired(sub, now = Date.now()) {
  if (!sub) return false;
  if (sub.plan === "lifetime") return false;        // never expires by design
  if (!sub.currentPeriodEnd) return false;          // nothing to measure against

  const end = new Date(sub.currentPeriodEnd).getTime();
  if (Number.isNaN(end)) return false;              // unparseable — fail open

  return now > end + RENEWAL_GRACE_MS;
}

/**
 * Statuses that still represent a period the customer has PAID FOR.
 *
 * Deliberately wider than just "active". Requiring status === "active" alone
 * revoked access the customer was still owed in two cases:
 *
 *   cancelled  Razorpay can emit `subscription.cancelled` at the moment the
 *              cancellation is REQUESTED, not only when the cycle ends. Our
 *              own cancelSubscription() passes cancel_at_cycle_end:true and
 *              keeps the row "active", but the webhook then overwrites the
 *              status. Treating "cancelled" as instant revocation therefore
 *              took away the remainder of a month the user had bought.
 *   past_due   a failed RENEWAL charge. The period already paid for has not
 *              ended, so cutting access off mid-period punishes a customer
 *              for a card retry that Razorpay is still attempting.
 *
 * In both cases the date check below is what actually ends access, so this
 * cannot keep anyone on Pro past their paid period. "expired" and "free" are
 * excluded outright: those mean the period is over or never began.
 */
const PAID_PERIOD_STATUSES = ["active", "past_due", "cancelled"];

/**
 * True when the user currently holds a paid, unexpired subscription.
 * Does not consider admin role — see `resolveIsPro` for that.
 */
function hasActivePaidPlan(user, now = Date.now()) {
  const sub = user?.subscription;
  if (!PAID_PERIOD_STATUSES.includes(sub?.status)) return false;
  if (!PAID_PLANS.includes(sub?.plan)) return false;
  return !isSubscriptionExpired(sub, now);
}

/** The entitlement check every Pro gate should use. */
function resolveIsPro(user, now = Date.now()) {
  return isAdmin(user) || hasActivePaidPlan(user, now);
}

/**
 * Plan label used for per-plan usage limits (see config/constants.js).
 * Returns "free" for an expired subscription so limits fall back correctly
 * instead of silently keeping the Pro quota.
 */
function getUserPlanType(user, now = Date.now()) {
  if (isAdmin(user)) return "admin";
  if (!hasActivePaidPlan(user, now)) return "free";
  return user.subscription.plan || "monthly";
}

/**
 * Maps a user onto a SUBSCRIPTION_PLANS key in config/constants.js, for the
 * per-day AI and ATS quotas.
 *
 * The two call sites this replaced (ai.controller checkAiLimit and
 * atsChecker.controller checkAtsScanLimit) read `subscription.plan` raw and
 * never looked at `status` at all — not even for "active". Because no webhook
 * ever resets `plan`, a cancelled or expired customer kept the Pro quota of
 * 50 AI requests and 20 ATS scans a day indefinitely. Going through
 * getUserPlanType means a lapsed subscription falls back to the free tier.
 */
function getPlanTier(user, now = Date.now()) {
  const planType = getUserPlanType(user, now);
  if (planType === "admin") return "enterprise";   // unlimited (-1)
  if (PAID_PLANS.includes(planType)) return "pro";
  return "free";
}

module.exports = {
  RENEWAL_GRACE_MS,
  getPlanTier,
  PAID_PERIOD_STATUSES,
  isSubscriptionExpired,
  hasActivePaidPlan,
  resolveIsPro,
  getUserPlanType,
};
