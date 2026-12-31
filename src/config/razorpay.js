"use strict";
const Razorpay = require("razorpay");

/**
 * Razorpay credentials, split into two isolated namespaces.
 *
 * Previously there was one flat set of vars (RAZORPAY_KEY_ID / _KEY_SECRET /
 * _PLAN_MONTHLY / _PLAN_YEARLY) and the only way to switch between test and
 * live was to overwrite them in place. That makes two mistakes easy and both
 * are expensive: running a plan-creation script against live keys while you
 * believe you are in test, and leaving test plan ids in the vars that live
 * checkout reads.
 *
 * So: mode is DECLARED, never inferred, and the credentials for each mode live
 * under their own prefix and are never read in the other mode.
 *
 *   RAZORPAY_MODE=test            RAZORPAY_MODE=live
 *   RAZORPAY_TEST_KEY_ID          RAZORPAY_KEY_ID
 *   RAZORPAY_TEST_KEY_SECRET      RAZORPAY_KEY_SECRET
 *   RAZORPAY_TEST_WEBHOOK_SECRET  RAZORPAY_WEBHOOK_SECRET
 *   RAZORPAY_TEST_PLAN_MONTHLY    RAZORPAY_PLAN_MONTHLY
 *   RAZORPAY_TEST_PLAN_YEARLY     RAZORPAY_PLAN_YEARLY
 *
 * The live names are deliberately left as they were, so the plan ids that
 * existing subscribers are already billed against are never touched by any
 * test-mode work.
 */

const MODES = ["test", "live"];

/**
 * Marks an error as "payments are misconfigured on the server", as opposed to
 * "this customer did something wrong".
 *
 * Every throw in this module is an operator fault: a missing key, a mode
 * typo, credentials crossed between modes. None of it is the customer's doing
 * and none of it is safe to show them — the messages name internal env vars.
 * The error handler keys off this code to answer with a 503 and a sentence a
 * customer can act on, while the real reason goes to the logs.
 */
const PAYMENT_CONFIG_ERROR = "PAYMENT_CONFIG";

function configError(message) {
  const err = new Error(message);
  err.code = PAYMENT_CONFIG_ERROR;
  // 503, not 500: the service is unavailable until an operator fixes it, and
  // the request would succeed unchanged once they do.
  err.statusCode = 503;
  return err;
}

/** Key-id prefix Razorpay issues for each mode. */
const KEY_PREFIX = { test: "rzp_test_", live: "rzp_live_" };

/** Env var names per mode — nothing outside this map reads a credential. */
const VARS = {
  test: {
    keyId:         "RAZORPAY_TEST_KEY_ID",
    keySecret:     "RAZORPAY_TEST_KEY_SECRET",
    webhookSecret: "RAZORPAY_TEST_WEBHOOK_SECRET",
    planMonthly:   "RAZORPAY_TEST_PLAN_MONTHLY",
    planYearly:    "RAZORPAY_TEST_PLAN_YEARLY",
  },
  live: {
    keyId:         "RAZORPAY_KEY_ID",
    keySecret:     "RAZORPAY_KEY_SECRET",
    webhookSecret: "RAZORPAY_WEBHOOK_SECRET",
    planMonthly:   "RAZORPAY_PLAN_MONTHLY",
    planYearly:    "RAZORPAY_PLAN_YEARLY",
  },
};

/**
 * Current mode. Defaults to "test" — the safe direction. An unrecognised value
 * is a hard error rather than a silent fallback, because "typo means live" is
 * exactly the failure this module exists to prevent.
 */
function getMode() {
  const raw = (process.env.RAZORPAY_MODE || "test").trim().toLowerCase();
  if (!MODES.includes(raw)) {
    throw configError(`RAZORPAY_MODE must be one of ${MODES.join(" | ")} — got "${raw}".`);
  }
  return raw;
}

function isLive() { return getMode() === "live"; }

/** Never log a key. This is the only representation allowed anywhere. */
function redact(keyId) {
  if (!keyId) return "(unset)";
  return `${keyId.slice(0, 8)}…${keyId.slice(-4)}`;
}

/**
 * Reads the credentials for the declared mode and refuses to return a set that
 * does not belong to it. A live key under RAZORPAY_MODE=test — or a test key in
 * live — throws instead of quietly transacting against the wrong account.
 */
function getCredentials() {
  const mode = getMode();
  const names = VARS[mode];
  const keyId     = process.env[names.keyId];
  const keySecret = process.env[names.keySecret];

  if (!keyId || !keySecret) {
    throw configError(
      `${names.keyId} and ${names.keySecret} must be set for RAZORPAY_MODE=${mode}.`,
    );
  }

  const expected = KEY_PREFIX[mode];
  if (!keyId.startsWith(expected)) {
    const looksLike = Object.entries(KEY_PREFIX).find(([, p]) => keyId.startsWith(p));
    throw configError(
      `${names.keyId} does not look like a ${mode}-mode key: expected it to start with "${expected}"` +
      (looksLike ? `, but it starts with "${looksLike[1]}" (a ${looksLike[0]} key)` : "") +
      `. Refusing to run — credentials must not be mixed across modes.`,
    );
  }

  return { mode, keyId, keySecret, names };
}

let _instance = null;
let _instanceMode = null;

function getRazorpay() {
  const { mode, keyId, keySecret } = getCredentials();
  // Re-instantiate if the mode changed under us (scripts/tests switch modes).
  if (_instance && _instanceMode === mode) return _instance;
  _instance = new Razorpay({ key_id: keyId, key_secret: keySecret });
  _instanceMode = mode;
  return _instance;
}

/** The webhook signing secret for the current mode, or null when unconfigured. */
function getWebhookSecret() {
  return process.env[VARS[getMode()].webhookSecret] || null;
}

/** Plan ids for the current mode. Null when the plans have not been created. */
function getPlanIds() {
  const names = VARS[getMode()];
  return {
    monthly: process.env[names.planMonthly] || null,
    yearly:  process.env[names.planYearly]  || null,
  };
}

/** Public key id for the browser checkout — safe to send to the client. */
function getPublicKeyId() {
  return process.env[VARS[getMode()].keyId] || null;
}

/** One-line, secret-free description of how payments are configured. */
function describeConfig() {
  const mode = getMode();
  const names = VARS[mode];
  const plans = getPlanIds();
  return {
    mode,
    keyId:          redact(process.env[names.keyId]),
    keySecretSet:   !!process.env[names.keySecret],
    webhookSecretSet: !!getWebhookSecret(),
    planMonthly:    plans.monthly || "(not created)",
    planYearly:     plans.yearly  || "(not created)",
    varNames:       names,
  };
}

module.exports = {
  MODES, KEY_PREFIX, VARS,
  PAYMENT_CONFIG_ERROR, configError,
  getMode, isLive, redact,
  getCredentials, getRazorpay,
  getWebhookSecret, getPlanIds, getPublicKeyId,
  describeConfig,
};
