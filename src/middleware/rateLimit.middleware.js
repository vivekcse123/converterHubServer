"use strict";

const rateLimit = require("express-rate-limit");
const { RedisRateLimitStore } = require("../utils/redisRateLimitStore");

/**
 * Every limiter below is per-IP. The default express-rate-limit store counts
 * **per process**, which means:
 *   - with more than one instance, the effective ceiling is `max x instances`;
 *   - counters reset on every deploy or restart;
 *   - callers behind one shared NAT/proxy IP share a single counter.
 *
 * `RedisRateLimitStore` moves the window into the Redis this project already
 * runs for BullMQ so all instances share one counter. Redis remains optional —
 * exactly as it is for the queue — and the store falls back to the in-process
 * memory store when Redis is not reachable, so behaviour without Redis is
 * unchanged from before.
 *
 * The limit values themselves are untouched; only where the counter lives.
 */
const withStore = (prefix, options) => Object.assign({}, options, {
  store: new RedisRateLimitStore({ prefix: prefix }),
});

const windowMs =
  parseInt(process.env.RATE_LIMIT_WINDOW_MS, 10) || 15 * 60 * 1000; // 15 min
const max = parseInt(process.env.RATE_LIMIT_MAX, 10) || 500;

/** General API rate limiter */
const globalRateLimiter = rateLimit(withStore("global:", {
  windowMs,
  max,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many requests from this IP, please try again later.",
  },
}));

/** Stricter limiter for auth routes — no bypass; applies to all callers */
const authRateLimiter = rateLimit(withStore("auth:", {
  windowMs: 15 * 60 * 1000,
  max: 50,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many login attempts. Please wait 15 minutes.",
  },
}));

/** Per-conversion limiter (heavier operations) */
const conversionRateLimiter = rateLimit(withStore("conv:", {
  windowMs: 60 * 1000, // 1 minute
  // Configurable like every other limiter here; default is unchanged.
  max: parseInt(process.env.CONVERSION_RATE_LIMIT_MAX, 10) || 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message:
      "Conversion rate limit reached. Please wait before converting again.",
  },
}));

/** Strict limiter for password-reset requests — prevents email flooding & token enumeration */
const passwordResetLimiter = rateLimit(withStore("pwreset:", {
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many password reset requests. Please try again in an hour.",
  },
}));

/** Token-refresh limiter — prevents brute-force against the refresh endpoint */
const refreshRateLimiter = rateLimit(withStore("refresh:", {
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many token refresh requests. Please try again later.",
  },
}));

/**
 * Guest-session creation limiter — a session token is cheap to mint but should
 * not be farmable, so cap how many a single IP can request.
 */
const guestSessionLimiter = rateLimit(withStore("guest:", {
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many guest sessions requested. Please try again later.",
  },
}));

/**
 * Output-download limiter. Files are UUID-named and every request must carry a
 * valid token, so this exists to blunt brute-force token guessing and to stop a
 * single IP from saturating disk IO — not to restrict legitimate downloads,
 * which are a handful per conversion.
 */
const downloadRateLimiter = rateLimit(withStore("dl:", {
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many download requests. Please wait a moment and try again.",
  },
}));

/**
 * Portfolio contact-form limiter.
 *
 * This endpoint turns an anonymous POST into an email in a customer's inbox, so
 * it is the most abusable public surface in the app. Ten an hour per IP is
 * generous for a genuine enquirer (who sends one) while making it useless as a
 * mail cannon. The controller additionally enforces a honeypot field and a
 * minimum fill time.
 */
const portfolioContactLimiter = rateLimit(withStore("pfcontact:", {
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many messages sent from this device. Please try again later.",
  },
}));

/**
 * Coupon validation. Each call is effectively one guess at a code, so without
 * a limit this endpoint lets someone enumerate codes - including campaigns
 * that have been created but not yet announced. Keyed per authenticated user
 * rather than per IP, because the route sits behind `protect` and a shared
 * office or mobile network would otherwise share one budget.
 *
 * 30 in 15 minutes is far more than a real customer needs (they typically try
 * one code, perhaps mistyped once) and far less than a useful search rate.
 */
const couponValidateLimiter = rateLimit(withStore("coupon:", {
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.user?._id ? `u:${req.user._id}` : `ip:${req.ip}`),
  message: {
    success: false,
    message: "Too many coupon attempts. Please wait a few minutes and try again.",
  },
}));

module.exports = {
  couponValidateLimiter,
  globalRateLimiter,
  authRateLimiter,
  conversionRateLimiter,
  passwordResetLimiter,
  refreshRateLimiter,
  guestSessionLimiter,
  downloadRateLimiter,
  portfolioContactLimiter,
};
