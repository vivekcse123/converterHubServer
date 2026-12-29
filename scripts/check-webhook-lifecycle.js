#!/usr/bin/env node
"use strict";

/**
 * Exercises the Razorpay webhook endpoint end to end against a real database,
 * with genuinely HMAC-signed payloads — no network, no Razorpay account.
 *
 *   MONGODB_URI="mongodb://localhost:27017/converterhub_seedtest" \
 *     node scripts/check-webhook-lifecycle.js
 *
 * What this DOES prove: our signature verification, our event handling, our
 * state transitions, our idempotency, and the entitlement outcome after each
 * one. These are the parts that are ours to get right.
 *
 * What it CANNOT prove: that Razorpay sends these shapes, that a real checkout
 * quotes the right amount, or that live deliveries arrive at all. Those need
 * test-mode credentials and a real checkout.
 *
 * Refuses to run against a non-local database — it writes and deletes users.
 */

const crypto   = require("crypto");
const express  = require("express");
const mongoose = require("mongoose");

// Declared BEFORE anything reads config: this harness is test mode by
// definition, and the secret is generated per-run so no real secret is
// involved and nothing can be logged by accident.
process.env.RAZORPAY_MODE = "test";
process.env.RAZORPAY_TEST_KEY_ID = process.env.RAZORPAY_TEST_KEY_ID || "rzp_test_harness000000";
process.env.RAZORPAY_TEST_KEY_SECRET = process.env.RAZORPAY_TEST_KEY_SECRET || "harness-key-secret";
const WEBHOOK_SECRET = crypto.randomBytes(24).toString("hex");
process.env.RAZORPAY_TEST_WEBHOOK_SECRET = WEBHOOK_SECRET;

const { razorpayWebhook } = require("../src/controllers/webhook.controller");
const { resolveIsPro, getUserPlanType } = require("../src/utils/entitlement");

const DAY = 86_400_000;
let pass = 0, fail = 0;
const t = (name, ok, detail = "") => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `\n        ${detail}`}`);
};

const uri = process.env.MONGODB_URI || "mongodb://localhost:27017/converterhub_seedtest";
if (!/(localhost|127\.0\.0\.1)/.test(uri)) {
  console.error(`\nRefusing to run against a non-local database:\n    ${uri.replace(/\/\/[^@]*@/, "//***@")}\n` +
    "This harness creates and deletes users. Point MONGODB_URI at a local mongod.\n");
  process.exit(1);
}

/** Mirrors app.js: stash the exact bytes before express.json parses them. */
function buildApp() {
  const app = express();
  app.use(express.json({
    verify: (req, _res, buf) => { req.rawBody = buf; },
  }));
  app.post("/api/webhooks/razorpay", razorpayWebhook);
  return app;
}

function sign(bodyString, secret = WEBHOOK_SECRET) {
  return crypto.createHmac("sha256", secret).update(Buffer.from(bodyString)).digest("hex");
}

/** POST a payload to the live express app over a real socket. */
function post(server, payload, { signature, omitSignature } = {}) {
  const bodyString = JSON.stringify(payload);
  const headers = { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(bodyString) };
  if (!omitSignature) headers["x-razorpay-signature"] = signature ?? sign(bodyString);
  return new Promise((resolve, reject) => {
    const req = require("http").request(
      { host: "127.0.0.1", port: server.address().port, path: "/api/webhooks/razorpay", method: "POST", headers },
      (res) => {
        let data = ""; res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode, body: data }));
      },
    );
    req.on("error", reject);
    req.write(bodyString);
    req.end();
  });
}

const subEvent = (event, { userId, plan = "monthly", currentEnd, paymentId, amount }) => {
  const sub = { entity: { id: "sub_harness_1", notes: { userId: String(userId), plan }, current_end: currentEnd, paid_count: 2 } };
  const payload = { subscription: sub };
  if (paymentId) payload.payment = { entity: { id: paymentId, amount } };
  return { event, payload };
};

(async () => {
  await mongoose.connect(uri);
  const User    = require("../src/models/User");
  const Payment = require("../src/models/Payment");

  const EMAIL = "webhook-harness@seed.test";
  await User.deleteMany({ email: EMAIL });
  await Payment.deleteMany({ razorpayPaymentId: /^pay_harness/ });

  let user = await User.create({
    name: "[TEST] webhook harness", email: EMAIL, password: "SeedTest@1234", role: "user",
    subscription: { plan: "free", status: "free" },
  });

  const app = buildApp();
  const server = await new Promise((res) => { const s = app.listen(0, "127.0.0.1", () => res(s)); });
  const reload = async () => User.findById(user._id).lean();

  console.log(`\ntarget : ${uri}`);
  console.log(`secret : generated per-run, ${WEBHOOK_SECRET.length} hex chars (never printed)\n`);

  // ── signature verification ───────────────────────────────────────────────
  console.log("── signature verification ──");
  const activated = subEvent("subscription.activated", {
    userId: user._id, plan: "monthly", currentEnd: Math.floor((Date.now() + 30 * DAY) / 1000),
  });

  let r = await post(server, activated, { omitSignature: true });
  t("missing signature rejected (400)", r.status === 400, `got ${r.status}`);

  r = await post(server, activated, { signature: "deadbeef".repeat(8) });
  t("wrong signature rejected (400)", r.status === 400, `got ${r.status}`);

  r = await post(server, activated, { signature: sign(JSON.stringify(activated), "a-different-secret") });
  t("signature from another secret rejected (400)", r.status === 400, `got ${r.status}`);

  let unchanged = await reload();
  t("rejected deliveries changed nothing", unchanged.subscription.status === "free", unchanged.subscription.status);

  // A tampered body must fail even with a signature valid for the ORIGINAL body.
  const original = JSON.stringify(activated);
  const tampered = JSON.parse(original);
  tampered.payload.subscription.entity.notes.plan = "yearly";
  r = await post(server, tampered, { signature: sign(original) });
  t("tampered body rejected despite a valid signature for the original", r.status === 400, `got ${r.status}`);

  // ── activation ───────────────────────────────────────────────────────────
  console.log("\n── activation ──");
  r = await post(server, activated);
  t("valid signature accepted (200)", r.status === 200, `got ${r.status}`);
  let u = await reload();
  t("activation sets status active + monthly", u.subscription.status === "active" && u.subscription.plan === "monthly",
    `${u.subscription.status}/${u.subscription.plan}`);
  t("activation sets a future period end", new Date(u.subscription.currentPeriodEnd) > new Date(), String(u.subscription.currentPeriodEnd));
  t("entitlement: active subscriber is Pro", resolveIsPro(u) === true);
  t("entitlement: gets the pro quota tier", getUserPlanType(u) === "monthly", getUserPlanType(u));

  // ── renewal ──────────────────────────────────────────────────────────────
  console.log("\n── renewal (subscription.charged) ──");
  const firstEnd = new Date(u.subscription.currentPeriodEnd).getTime();
  const renewEnd = Math.floor((Date.now() + 60 * DAY) / 1000);
  // Grandfathering: this subscriber is on the OLD ₹99 price. The recorded
  // amount must be what was charged, not today's ₹49 list price.
  const charged = subEvent("subscription.charged", {
    userId: user._id, plan: "monthly", currentEnd: renewEnd, paymentId: "pay_harness_renew_1", amount: 9900,
  });
  r = await post(server, charged);
  t("renewal accepted (200)", r.status === 200, `got ${r.status}`);
  u = await reload();
  t("renewal extends the period end", new Date(u.subscription.currentPeriodEnd).getTime() > firstEnd,
    `${firstEnd} -> ${new Date(u.subscription.currentPeriodEnd).getTime()}`);
  let payRows = await Payment.find({ razorpayPaymentId: "pay_harness_renew_1" }).lean();
  t("renewal records exactly one payment", payRows.length === 1, `${payRows.length} rows`);
  t("grandfathered ₹99 recorded at charged amount, not ₹49 list",
    payRows[0] && payRows[0].amount === 9900, payRows[0] ? String(payRows[0].amount) : "no row");

  // ── idempotency ──────────────────────────────────────────────────────────
  console.log("\n── idempotency (Razorpay retries deliveries) ──");
  r = await post(server, charged);
  t("duplicate delivery accepted (200, not an error)", r.status === 200, `got ${r.status}`);
  payRows = await Payment.find({ razorpayPaymentId: "pay_harness_renew_1" }).lean();
  t("duplicate delivery does NOT double-record the payment", payRows.length === 1, `${payRows.length} rows`);

  // ── failed renewal ───────────────────────────────────────────────────────
  console.log("\n── failed renewal (payment.failed) ──");
  r = await post(server, subEvent("payment.failed", { userId: user._id, plan: "monthly", currentEnd: renewEnd }));
  t("payment.failed accepted (200)", r.status === 200, `got ${r.status}`);
  u = await reload();
  t("status becomes past_due", u.subscription.status === "past_due", u.subscription.status);
  t("entitlement: still Pro while the paid period runs", resolveIsPro(u) === true,
    "a card retry must not revoke a period already paid for");

  // ── cancellation ─────────────────────────────────────────────────────────
  console.log("\n── cancellation ──");
  r = await post(server, subEvent("subscription.cancelled", { userId: user._id, plan: "monthly", currentEnd: renewEnd }));
  t("subscription.cancelled accepted (200)", r.status === 200, `got ${r.status}`);
  u = await reload();
  t("status becomes cancelled", u.subscription.status === "cancelled", u.subscription.status);
  t("entitlement: access continues to period end", resolveIsPro(u) === true,
    "cancelSubscription() promises access until the period ends");

  // Same row, but with the period now in the past.
  await User.findByIdAndUpdate(user._id, { "subscription.currentPeriodEnd": new Date(Date.now() - 10 * DAY) });
  u = await reload();
  t("entitlement: cancelled AND elapsed is not Pro", resolveIsPro(u) === false);
  t("entitlement: falls back to the free quota", getUserPlanType(u) === "free", getUserPlanType(u));

  // ── completion ───────────────────────────────────────────────────────────
  console.log("\n── completion (subscription.completed) ──");
  r = await post(server, subEvent("subscription.completed", { userId: user._id, plan: "monthly", currentEnd: renewEnd }));
  t("subscription.completed accepted (200)", r.status === 200, `got ${r.status}`);
  u = await reload();
  t("status becomes expired", u.subscription.status === "expired", u.subscription.status);
  t("entitlement: expired is not Pro", resolveIsPro(u) === false);

  // ── unconfigured secret fails closed ─────────────────────────────────────
  console.log("\n── fails closed when the secret is absent ──");
  const saved = process.env.RAZORPAY_TEST_WEBHOOK_SECRET;
  delete process.env.RAZORPAY_TEST_WEBHOOK_SECRET;
  r = await post(server, activated);
  t("no configured secret → 500, never silently accepted", r.status === 500, `got ${r.status}`);
  process.env.RAZORPAY_TEST_WEBHOOK_SECRET = saved;

  // ── cleanup ──────────────────────────────────────────────────────────────
  await User.deleteMany({ email: EMAIL });
  await Payment.deleteMany({ razorpayPaymentId: /^pay_harness/ });
  server.close();
  await mongoose.disconnect();

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((err) => { console.error(`\n${err.stack}\n`); process.exit(1); });
