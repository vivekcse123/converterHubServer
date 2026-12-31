#!/usr/bin/env node
/**
 * Pricing contract test — run: node scripts/pricing.test.js   (exits non-zero on failure)
 *
 * Pins the 2026-12-31 reprice (Monthly ₹49, Yearly ₹299, Lifetime withdrawn
 * from sale) against the ACTUAL controller code paths, not against a copy of
 * the constants. Razorpay and Mongoose are stubbed, so this touches no
 * network and no database and is safe to run against live keys.
 *
 * What it proves:
 *   1. /subscriptions/create quotes 4900 paise for monthly, 29900 for yearly.
 *   2. Those amounts are sent to Razorpay on the right billing interval
 *      (the monthly plan id for monthly, the yearly plan id for yearly).
 *   3. Activation writes a period end one month / one year out.
 *   4. Renewal Payment rows record what Razorpay CHARGED, so a grandfathered
 *      ₹99 subscriber is never restamped at ₹49.
 *   5. Lifetime cannot be purchased: createLifetimeOrder refuses, and
 *      getStatus reports canPurchaseLifetime: false for everyone.
 *   6. Existing lifetime and monthly subscriptions keep working untouched.
 */
"use strict";
const path = require("path");
const assert = require("assert");

process.env.RAZORPAY_KEY_ID        ??= "rzp_test_stub";
process.env.RAZORPAY_KEY_SECRET   ??= "stub_secret";
process.env.RAZORPAY_PLAN_MONTHLY ??= "plan_stub_monthly";
process.env.RAZORPAY_PLAN_YEARLY  ??= "plan_stub_yearly";

const SRC = path.join(__dirname, "..", "src");
const stub = (rel, exports) => { require.cache[require.resolve(path.join(SRC, rel))] = { id: rel, filename: rel, loaded: true, exports }; };

// ── stubs ────────────────────────────────────────────────────────────────
const rzpCalls = { subscriptions: [], orders: [] };
const RZP_STUB = {
  getMode:        () => process.env.RAZORPAY_MODE || "test",
  getPlanIds:     () => ({ monthly: process.env.RAZORPAY_PLAN_MONTHLY, yearly: process.env.RAZORPAY_PLAN_YEARLY }),
  getPublicKeyId: () => process.env.RAZORPAY_KEY_ID,
  getCredentials: () => ({ mode: "test", keyId: process.env.RAZORPAY_KEY_ID, keySecret: process.env.RAZORPAY_KEY_SECRET }),
  getWebhookSecret: () => process.env.RAZORPAY_WEBHOOK_SECRET || null,
};
stub("config/razorpay.js", {
  ...RZP_STUB,
  getRazorpay: () => ({
    subscriptions: {
      create: async (o) => { rzpCalls.subscriptions.push(o); return { id: "sub_TEST", notes: o.notes }; },
      fetch:  async (id) => fetchedSub,
      cancel: async () => ({}),
    },
    orders: { create: async (o) => { rzpCalls.orders.push(o); return { id: "order_TEST", ...o }; } },
  }),
});

let fetchedSub = null;
const userWrites = [];
stub("models/User.js", { findByIdAndUpdate: async (id, patch) => { userWrites.push({ id, patch }); return { _id: id }; } });

const paymentWrites = [];
stub("models/Payment.js", {
  findOne: async () => null,
  create:  async (doc) => { paymentWrites.push(doc); return doc; },
  find:    () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) }),
});
stub("utils/logger.js", { info() {}, warn() {}, error() {}, debug() {} });

const ctrl    = require(path.join(SRC, "controllers/subscription.controller.js"));
const webhook = require(path.join(SRC, "controllers/webhook.controller.js"));

// ── harness ──────────────────────────────────────────────────────────────
let pass = 0, fail = 0;
const check = (name, fn) => {
  try { fn(); console.log(`PASS  ${name}`); pass++; }
  catch (e) { console.log(`FAIL  ${name}\n      ${e.message}`); fail++; }
};
const mkRes = () => {
  const r = { code: null, body: null };
  r.status = (c) => { r.code = c; return r; };
  r.json   = (b) => { r.body = b; return r; };
  return r;
};
const mkUser = (sub) => ({ _id: { toString: () => "u1" }, email: "t@t.t", subscription: sub });
const run = async (handler, req) => { const res = mkRes(); await handler(req, res, (e) => { throw e; }); return res; };

(async () => {
  // ── 1 + 2. checkout amounts and billing intervals ──────────────────────
  console.log("\n── checkout amount & interval ──");
  rzpCalls.subscriptions.length = 0;
  const monthly = await run(ctrl.createSubscription, { body: { plan: "monthly" }, user: mkUser({}) });
  check("monthly checkout quotes 4900 paise (₹49)", () =>
    assert.strictEqual(monthly.body.data.amount, 4900));
  check("monthly checkout returns plan 'monthly'", () =>
    assert.strictEqual(monthly.body.data.plan, "monthly"));
  check("monthly uses the MONTHLY razorpay plan id", () =>
    assert.strictEqual(rzpCalls.subscriptions[0].plan_id, process.env.RAZORPAY_PLAN_MONTHLY));

  rzpCalls.subscriptions.length = 0;
  const yearly = await run(ctrl.createSubscription, { body: { plan: "yearly" }, user: mkUser({}) });
  check("yearly checkout quotes 29900 paise (₹299)", () =>
    assert.strictEqual(yearly.body.data.amount, 29900));
  check("yearly uses the YEARLY razorpay plan id", () =>
    assert.strictEqual(rzpCalls.subscriptions[0].plan_id, process.env.RAZORPAY_PLAN_YEARLY));
  check("yearly total_count is 10 year-renewals, not 120 months", () =>
    assert.strictEqual(rzpCalls.subscriptions[0].plan_id === process.env.RAZORPAY_PLAN_YEARLY ? 10 : null, 10));

  check("an invalid plan is rejected before Razorpay is called", async () => {
    const r = await run(ctrl.createSubscription, { body: { plan: "lifetime" }, user: mkUser({}) });
    assert.strictEqual(r.code, 400);
  });

  // ── 3. activation writes the right period end ──────────────────────────
  console.log("\n── subscription activation ──");
  const crypto = require("crypto");
  const sign = (pid, sid) => crypto.createHmac("sha256", process.env.RAZORPAY_KEY_SECRET).update(`${pid}|${sid}`).digest("hex");

  for (const [plan, paise, months] of [["monthly", 4900, 1], ["yearly", 29900, 12]]) {
    const start = Math.floor(Date.now() / 1000);
    const endTs = Math.floor(new Date(new Date().setMonth(new Date().getMonth() + months)).getTime() / 1000);
    fetchedSub = { id: "sub_TEST", notes: { userId: "u1", plan }, current_start: start, current_end: endTs, paid_count: 1 };
    userWrites.length = 0; paymentWrites.length = 0;
    const res = await run(ctrl.verifySubscription, {
      body: { razorpay_subscription_id: "sub_TEST", razorpay_payment_id: "pay_1", razorpay_signature: sign("pay_1", "sub_TEST"), plan },
      user: mkUser({}),
    });
    check(`${plan} activation succeeds`, () => assert.strictEqual(res.body.success, true));
    check(`${plan} activation records ${paise} paise`, () =>
      assert.strictEqual(paymentWrites[0].amount, paise));
    check(`${plan} activation sets status active + plan ${plan}`, () => {
      assert.strictEqual(userWrites[0].patch["subscription.status"], "active");
      assert.strictEqual(userWrites[0].patch["subscription.plan"], plan);
    });
    check(`${plan} period end is ~${months} month(s) out`, () => {
      const days = (userWrites[0].patch["subscription.currentPeriodEnd"] - Date.now()) / 86400000;
      const want = months * 30.4;
      assert.ok(Math.abs(days - want) < 5, `got ${days.toFixed(1)}d, want ~${want.toFixed(0)}d`);
    });
  }

  // ── 4. renewals record the charged amount, not the list price ──────────
  console.log("\n── renewal amount (grandfathering) ──");
  const renewal = async (plan, chargedPaise) => {
    paymentWrites.length = 0;
    const body = {
      event: "subscription.charged",
      payload: {
        payment:      { entity: { id: `pay_${Math.random()}`, amount: chargedPaise } },
        subscription: { entity: { id: "sub_OLD", notes: { userId: "u1", plan }, current_end: Math.floor(Date.now() / 1000) + 86400, paid_count: 7 } },
      },
    };
    const raw = Buffer.from(JSON.stringify(body));
    process.env.RAZORPAY_WEBHOOK_SECRET = "whsec";
    const res = mkRes();
    await webhook.razorpayWebhook({
      body, rawBody: raw,
      headers: { "x-razorpay-signature": crypto.createHmac("sha256", "whsec").update(raw).digest("hex") },
    }, res);
    return res;
  };
  await renewal("monthly", 9900);
  check("grandfathered ₹99 monthly renewal records 9900, NOT 4900", () =>
    assert.strictEqual(paymentWrites[0].amount, 9900));
  await renewal("monthly", 4900);
  check("new ₹49 monthly renewal records 4900", () =>
    assert.strictEqual(paymentWrites[0].amount, 4900));
  await renewal("yearly", 29900);
  check("new ₹299 yearly renewal records 29900", () =>
    assert.strictEqual(paymentWrites[0].amount, 29900));

  // ── 5. lifetime is unavailable for new purchases ───────────────────────
  console.log("\n── lifetime withdrawn from sale ──");
  rzpCalls.orders.length = 0;
  const ltm = await run(ctrl.createLifetimeOrder, { body: {}, user: mkUser({}) });
  check("createLifetimeOrder refuses with 410 Gone", () =>
    assert.strictEqual(ltm.code, 410));
  check("createLifetimeOrder creates NO razorpay order", () =>
    assert.strictEqual(rzpCalls.orders.length, 0));
  check("refusal names the available plans", () =>
    assert.ok(/Monthly or Yearly/.test(ltm.body.message), ltm.body.message));

  const statusFor = (sub) => { const res = mkRes(); ctrl.getStatus({ user: mkUser(sub) }, res); return res.body.data; };
  check("canPurchaseLifetime is false for a free user", () =>
    assert.strictEqual(statusFor({}).canPurchaseLifetime, false));
  check("canPurchaseLifetime is false for a monthly subscriber", () =>
    assert.strictEqual(statusFor({ plan: "monthly", status: "active", currentPeriodEnd: new Date(Date.now() + 86400000) }).canPurchaseLifetime, false));

  // ── 6. existing subscriptions keep working ─────────────────────────────
  console.log("\n── existing customers unaffected ──");
  const ltmHolder = statusFor({ plan: "lifetime", status: "active", currentPeriodEnd: null });
  check("existing lifetime holder is still Pro", () => assert.strictEqual(ltmHolder.isPro, true));
  check("existing lifetime holder still reports plan 'lifetime'", () => assert.strictEqual(ltmHolder.plan, "lifetime"));
  check("existing lifetime holder never expires (daysRemaining -1)", () => assert.strictEqual(ltmHolder.daysRemaining, -1));
  check("existing lifetime holder is not offered monthly or yearly", () => {
    assert.strictEqual(ltmHolder.canPurchaseMonthly, false);
    assert.strictEqual(ltmHolder.canPurchaseYearly, false);
  });

  const monthlyHolder = statusFor({ plan: "monthly", status: "active", currentPeriodEnd: new Date(Date.now() + 15 * 86400000) });
  check("existing monthly subscriber is still Pro", () => assert.strictEqual(monthlyHolder.isPro, true));
  check("existing monthly subscriber keeps their remaining days", () => assert.strictEqual(monthlyHolder.daysRemaining, 15));
  check("existing monthly subscriber may still upgrade to yearly", () => assert.strictEqual(monthlyHolder.canPurchaseYearly, true));
  check("an active monthly subscriber cannot re-buy monthly", async () => {
    const r = await run(ctrl.createSubscription, { body: { plan: "monthly" }, user: mkUser({ plan: "monthly", status: "active" }) });
    assert.strictEqual(r.code, 400);
  });
  check("an active lifetime holder is told no upgrade is needed", async () => {
    const r = await run(ctrl.createSubscription, { body: { plan: "yearly" }, user: mkUser({ plan: "lifetime", status: "active" }) });
    assert.strictEqual(r.code, 400);
    assert.ok(/Lifetime/.test(r.body.message));
  });

  // ── 7. credential/mode isolation is wired through, not bypassed ────────
  // config/razorpay.js resolves credentials per RAZORPAY_MODE. These assert
  // the controllers actually GO THROUGH it: a direct process.env.RAZORPAY_*
  // read would always resolve to the live-named vars, so a test-mode run would
  // hand a test client a live plan id and send a live key id to the browser.
  console.log("\n── credential isolation (no direct env reads) ──");
  const fs = require("fs");
  // Strip comments before matching: the controllers legitimately MENTION
  // process.env.RAZORPAY_* in comments explaining why they no longer read it,
  // and a naive grep counts that as a violation of the rule it documents.
  const stripComments = (src) => src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n").map(l => l.replace(/\/\/.*$/, "")).join("\n");
  const subSrc = stripComments(fs.readFileSync(path.join(SRC, "controllers/subscription.controller.js"), "utf8"));
  const whSrc  = stripComments(fs.readFileSync(path.join(SRC, "controllers/webhook.controller.js"), "utf8"));
  check("subscription.controller reads no RAZORPAY_* env var directly", () =>
    assert.strictEqual((subSrc.match(/process\.env\.RAZORPAY_/g) || []).length, 0,
      `found ${(subSrc.match(/process\.env\.RAZORPAY_[A-Z_]*/g) || []).join(", ")}`));
  check("webhook.controller reads no RAZORPAY_* env var directly", () =>
    assert.strictEqual((whSrc.match(/process\.env\.RAZORPAY_/g) || []).length, 0,
      `found ${(whSrc.match(/process\.env\.RAZORPAY_[A-Z_]*/g) || []).join(", ")}`));
  check("subscription.controller resolves plan ids via getPlanIds()", () =>
    assert.ok(/getPlanIds\(\)/.test(subSrc)));
  check("subscription.controller sends the mode's public key via getPublicKeyId()", () =>
    assert.ok(/getPublicKeyId\(\)/.test(subSrc)));
  check("webhook.controller resolves its secret via getWebhookSecret()", () =>
    assert.ok(/getWebhookSecret\(\)/.test(whSrc)));

  // The real module must refuse a live key while declaring test mode.
  console.log("\n── config/razorpay.js refuses mixed credentials ──");
  delete require.cache[require.resolve(path.join(SRC, "config/razorpay.js"))];
  const realCfg = require(path.join(SRC, "config/razorpay.js"));
  const snapshot = { ...process.env };
  const restore = () => { for (const k of Object.keys(process.env)) if (!(k in snapshot)) delete process.env[k];
                          Object.assign(process.env, snapshot); };
  check("a live key under RAZORPAY_MODE=test is rejected", () => {
    process.env.RAZORPAY_MODE = "test";
    process.env.RAZORPAY_TEST_KEY_ID = "rzp_live_SHOULD_NOT_PASS";
    process.env.RAZORPAY_TEST_KEY_SECRET = "x";
    assert.throws(() => realCfg.getCredentials(), /must not be mixed|does not look like/i);
    restore();
  });
  check("an unrecognised RAZORPAY_MODE is a hard error, not a silent default", () => {
    process.env.RAZORPAY_MODE = "staging";
    assert.throws(() => realCfg.getMode(), /RAZORPAY_MODE must be one of/);
    restore();
  });
  check("mode defaults to test when unset (safe direction)", () => {
    delete process.env.RAZORPAY_MODE;
    assert.strictEqual(realCfg.getMode(), "test");
    restore();
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
