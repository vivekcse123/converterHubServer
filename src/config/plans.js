"use strict";

/**
 * The plan catalogue: prices AND what each plan is allowed to do.
 *
 * Before this file, "what does this plan cost" lived in
 * subscription.controller.js, was mirrored by hand in webhook.controller.js
 * and again in the frontend's plan-features.ts, and "what can this plan do"
 * did not exist as a concept at all — entitlement was a single boolean,
 * `resolveIsPro`. One boolean is enough while every paid plan buys the same
 * thing. It stops being enough the moment a plan buys only *part* of the
 * product, which is what Portfolio Only does.
 *
 * So capability is now the unit of entitlement, and `isPro` is derived from it
 * rather than the other way round. A gate asks "may this user do X", not "is
 * this user Pro" — otherwise adding any partial plan silently grants it the
 * whole product, because every existing gate tests the one boolean.
 */

// ─── Capabilities ──────────────────────────────────────────────────────────
//
// Every entry here corresponds to a gate that EXISTS in the codebase. Adding a
// capability with no enforcement behind it would let the pricing page advertise
// something the server does not actually withhold.

const CAP = {
  /** The 3 premium portfolio templates (executive, devstudio, freelance).
   *  Enforced in portfolio.controller.js saveDraft. */
  PORTFOLIO_PREMIUM_TEMPLATES: "portfolio.premiumTemplates",

  /** The 22 premium resume templates, and watermark-free export of them.
   *  Enforced in resume.controller.js and resume-pdf.service.js. */
  RESUME_PREMIUM_TEMPLATES: "resume.premiumTemplates",

  /** AI cover letter. Enforced by requiresPro on ai.routes.js. */
  COVER_LETTER: "coverLetter",

  /** Job tracker writes. Enforced by requiresPro on career.routes.js. */
  JOB_TRACKER: "jobTracker",

  /** Pro-tier daily AI + ATS quotas (50/day and 20/day vs 3/day and 2/day).
   *  Enforced via getPlanTier in ai.controller.js / atsChecker.controller.js. */
  PRO_QUOTAS: "proQuotas",
};

/** Everything the Complete package includes. */
const COMPLETE_CAPABILITIES = [
  CAP.PORTFOLIO_PREMIUM_TEMPLATES,
  CAP.RESUME_PREMIUM_TEMPLATES,
  CAP.COVER_LETTER,
  CAP.JOB_TRACKER,
  CAP.PRO_QUOTAS,
];

// ─── Plans ─────────────────────────────────────────────────────────────────
//
// `paise` is authoritative: the server charges and verifies against this, never
// against an amount sent by the browser.
//
// `fullPro` separates "a paid plan" from "the Complete package". It is what
// keeps Portfolio Only out of `resolveIsPro`, and therefore out of every
// requiresPro-guarded route, without any of those routes needing to know that
// Portfolio Only exists.

const PLANS = {
  monthly: {
    paise: 4900,
    label: "Pro Monthly",
    durationMonths: 1,
    fullPro: true,
    recurring: true,
    capabilities: COMPLETE_CAPABILITIES,
  },
  yearly: {
    // Repriced ₹599 → ₹299 on 2026-12-31.
    //
    // WARNING: this figure does NOT decide what a yearly subscriber is
    // charged. Monthly and Yearly bill through `subscriptions.create({
    // plan_id })`, and the amount lives on the immutable Razorpay plan, not
    // here. Changing this value alone repriced the DISPLAY and the server-side
    // validation while Razorpay kept charging the old plan's amount. The plan
    // id in RAZORPAY_PLAN_YEARLY must be recreated and repointed for this to
    // take effect — see scripts/check-plan-price-drift.js, which fails when
    // this value and the live plan disagree.
    paise: 29900,
    label: "Pro Yearly",
    durationMonths: 12,
    fullPro: true,
    recurring: true,
    capabilities: COMPLETE_CAPABILITIES,
  },
  lifetime: {
    paise: 149900,
    label: "Pro Lifetime",
    durationMonths: null, // never expires
    fullPro: true,
    recurring: false,
    retired: true, // withdrawn from sale 2026-12-27; entitlement still honoured
    capabilities: COMPLETE_CAPABILITIES,
  },

  /**
   * Portfolio Only — ₹149 a year (was ₹299 until 2026-12-31), added 2026-12-30.
   *
   * Scope was decided deliberately and is narrower than the brief first
   * implied. Building, customising, publishing and managing a portfolio, the
   * public URL, SEO, the contact form and the visitor counter are all FREE —
   * `requiresPro` was removed from portfolio.routes.js earlier this week and
   * that is not being reversed. The one portfolio capability the server
   * actually withholds from a free account is the three premium templates, so
   * that is the one thing this plan may be sold on. Advertising the free
   * features as part of it would be charging for nothing.
   *
   * Billed as a ONE-TIME 12-month order, not a Razorpay recurring
   * subscription: a recurring plan requires a plan id created through
   * Razorpay's API, and this project's only credentials are live ones. There
   * is therefore no auto-renewal, and nothing in the UI claims one — it
   * expires after 12 months and the customer buys again.
   */
  portfolio_yearly: {
    // Repriced ₹299 → ₹149 on 2026-12-31. Unlike Monthly/Yearly this one IS
    // authoritative: Portfolio Only is a one-time order created with an
    // explicit `amount`, so the charge comes from this value and the change
    // takes effect immediately with no Razorpay-side work.
    paise: 14900,
    label: "Portfolio Only (Yearly)",
    durationMonths: 12,
    fullPro: false,
    recurring: false,
    capabilities: [CAP.PORTFOLIO_PREMIUM_TEMPLATES],
  },
};

/** Plan keys that grant the whole Complete package. */
const FULL_PRO_PLANS = Object.keys(PLANS).filter((k) => PLANS[k].fullPro);

/** Every paid plan key, Complete and partial alike. */
const PAID_PLAN_KEYS = Object.keys(PLANS);

/** Plans a customer can buy right now. */
const PURCHASABLE_PLANS = Object.keys(PLANS).filter((k) => !PLANS[k].retired);

/** Price in paise, or null for an unknown plan. Never trust a client amount. */
function planPaise(plan) {
  return PLANS[plan] ? PLANS[plan].paise : null;
}

/** Capabilities a plan grants, as a plain array. */
function planCapabilities(plan) {
  return PLANS[plan]?.capabilities ?? [];
}

/** Adds a plan's duration to `from`, or null for a never-expiring plan. */
function periodEndFor(plan, from = new Date()) {
  const months = PLANS[plan]?.durationMonths;
  if (!months) return null;
  const end = new Date(from.getTime());
  end.setMonth(end.getMonth() + months);
  return end;
}

module.exports = {
  CAP,
  PLANS,
  FULL_PRO_PLANS,
  PAID_PLAN_KEYS,
  PURCHASABLE_PLANS,
  COMPLETE_CAPABILITIES,
  planPaise,
  planCapabilities,
  periodEndFor,
};
