#!/usr/bin/env node
/**
 * Portfolio Only (₹149/yr) — payment, entitlement and regression suite.
 *
 * WHAT THIS DOES AND DOES NOT PROVE
 *
 * It exercises the REAL Express routes, the REAL controllers, the REAL
 * mongoose models and the REAL entitlement rules against a local MongoDB.
 * Signatures are genuine HMAC-SHA256 computed with a test secret, so the
 * verification path is the production one, not a mock of it.
 *
 * What it stubs is Razorpay's HTTP API — `orders.create` / `orders.fetch`.
 * It therefore does NOT prove that Razorpay's hosted checkout works, that a
 * real card is charged, or that Razorpay delivers webhooks to this server.
 * Proving those needs sandbox credentials, and this project has only live
 * keys (RAZORPAY_MODE is unset so it defaults to "test", and no
 * RAZORPAY_TEST_* vars exist — `getCredentials()` throws). Running real money
 * through live keys to produce a test report is not an acceptable trade, so
 * that gap is reported rather than papered over.
 *
 *   node scripts/check-portfolio-subscription.js
 *
 * Exit 0 = every assertion passed. Uses its own database and drops it.
 */

const crypto   = require("crypto");
const express  = require("express");
const request  = require("supertest");
const mongoose = require("mongoose");

const TEST_SECRET         = "test_secret_do_not_use_in_production";
const TEST_WEBHOOK_SECRET = "test_webhook_secret";
const DB = process.env.TEST_MONGO_URI || "mongodb://localhost:27017/convterhub_paytest";

// ── Stub Razorpay BEFORE any controller requires it ────────────────────────
// Controllers destructure these at module load, so the exports object must be
// mutated first or they capture the originals.
const rzpConfig = require("../src/config/razorpay");

const orders = new Map();
let orderSeq = 0;

function makeOrder({ amount, notes, status = "paid", currency = "INR" }) {
  const id = `order_TEST${++orderSeq}`;
  const o = { id, amount, currency, status, notes };
  orders.set(id, o);
  return o;
}

rzpConfig.getRazorpay = () => ({
  orders: {
    create: async ({ amount, currency, notes }) =>
      makeOrder({ amount, currency, notes, status: "created" }),
    fetch: async (id) => {
      const o = orders.get(id);
      if (!o) throw new Error(`order ${id} not found`);
      return o;
    },
  },
  subscriptions: { cancel: async () => ({}), create: async () => ({}), fetch: async () => ({}) },
});
rzpConfig.getCredentials  = () => ({ mode: "test", keyId: "rzp_test_stub", keySecret: TEST_SECRET });
rzpConfig.getPublicKeyId  = () => "rzp_test_stub";
rzpConfig.getWebhookSecret = () => TEST_WEBHOOK_SECRET;
rzpConfig.getMode         = () => "test";

// ── Stub auth, also before the routes load ─────────────────────────────────
// Authentication is not what this suite tests, and the real `protect` wants a
// JWT. Note that `router.use(protect)` IS present on every route here in
// production, so none of these endpoints is anonymously reachable.
const authMiddleware = require("../src/middleware/auth.middleware");
let currentUserId = null;
authMiddleware.protect = async (req, res, next) => {
  if (!currentUserId) return res.status(401).json({ success: false, message: "no test user" });
  req.user = await require("../src/models/User").findById(currentUserId);
  next();
};

// ── Now the real app pieces ────────────────────────────────────────────────
const User    = require("../src/models/User");
const Payment = require("../src/models/Payment");
const subscriptionRoutes = require("../src/routes/subscription.routes");
const { razorpayWebhook } = require("../src/controllers/webhook.controller");
const { requiresPro }     = require("../src/middleware/requiresPro.middleware");
const { hasCapability, resolveIsPro, getPlanTier } = require("../src/utils/entitlement");
const { CAP, PLANS }      = require("../src/config/plans");

// ── Harness ────────────────────────────────────────────────────────────────
const results = [];
let failures = 0;

function check(name, pass, detail = "") {
  results.push({ name, pass, detail });
  if (!pass) failures++;
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
}

function section(t) { console.log(`\n── ${t} ──`); }

function sign(a, b) {
  return crypto.createHmac("sha256", TEST_SECRET).update(`${a}|${b}`).digest("hex");
}

/**
 * The app under test. `protect` is replaced with a header-driven stand-in
 * because auth is not what is being tested here — but note the real routes
 * put `protect` in front of every endpoint, so none of these are reachable
 * anonymously in production.
 */
function buildApp() {
  const app = express();
  app.use(express.json({
    verify: (req, _res, buf) => { req.rawBody = buf; },
  }));
  app.use("/api/subscriptions", subscriptionRoutes);
  app.post("/api/webhooks/razorpay", razorpayWebhook);

  // A representative Complete-package route, to prove plan isolation.
  app.get("/api/pro-only", async (req, _res, next) => {
    req.user = await User.findById(currentUserId); next();
  }, requiresPro, (_req, res) => res.json({ ok: true }));

  // Surface controller errors instead of letting Express's default HTML
  // handler swallow them — a silent 500 here looks like a failed assertion.
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    console.log(`    [controller error] ${err.message}`);
    res.status(500).json({ success: false, message: err.message });
  });
  return app;
}

async function freshUser(overrides = {}) {
  const u = await User.create({
    name: "Test User",
    email: `t${Date.now()}${Math.random().toString(36).slice(2, 7)}@example.com`,
    password: "Password123!",
    ...overrides,
  });
  currentUserId = u._id;
  return u;
}

const reload = (id) => User.findById(id).lean();

function webhookPost(app, body) {
  const raw = JSON.stringify(body);
  const sig = crypto.createHmac("sha256", TEST_WEBHOOK_SECRET).update(raw).digest("hex");
  return request(app).post("/api/webhooks/razorpay")
    .set("x-razorpay-signature", sig)
    .set("content-type", "application/json")
    .send(raw);
}

/** Buys Portfolio Only the happy way; returns { orderId, paymentId }. */
async function buyPortfolio(app) {
  const created = await request(app).post("/api/subscriptions/portfolio/create-order").send({});
  const orderId = created.body?.data?.orderId;
  orders.get(orderId).status = "paid";          // Razorpay marks it paid
  const paymentId = `pay_TEST${orderId.slice(-4)}${Math.random().toString(36).slice(2, 6)}`;
  const verify = await request(app).post("/api/subscriptions/portfolio/verify")
    .send({
      razorpay_order_id: orderId,
      razorpay_payment_id: paymentId,
      razorpay_signature: sign(orderId, paymentId),
    });
  return { orderId, paymentId, created, verify };
}

(async () => {
  await mongoose.connect(DB);
  await mongoose.connection.dropDatabase();
  const app = buildApp();

  // ═══ 0. Pricing ═════════════════════════════════════════════════════════
  section("0. Pricing is configured, not hardcoded");
  check("Portfolio Only is ₹149 (14900 paise)", PLANS.portfolio_yearly.paise === 14900,
    `${PLANS.portfolio_yearly.paise}`);
  check("Monthly unchanged at ₹49",  PLANS.monthly.paise === 4900,  `${PLANS.monthly.paise}`);
  check("Yearly repriced to ₹299",   PLANS.yearly.paise === 29900,  `${PLANS.yearly.paise}`);
  // Yearly must stay below a year of Monthly, or the "save 49%" copy on the
  // pricing page, the homepage badge and YEARLY_EXTRA all become false.
  check("Yearly is cheaper than 12 × Monthly, as the copy claims",
    PLANS.yearly.paise < PLANS.monthly.paise * 12,
    `₹${PLANS.yearly.paise / 100} vs ₹${(PLANS.monthly.paise * 12) / 100}`);
  // Portfolio Only must stay below Yearly, or the cheaper plan would cost more
  // than the one that is a strict superset of it.
  check("Portfolio Only is cheaper than the Complete package it is a subset of",
    PLANS.portfolio_yearly.paise < PLANS.yearly.paise,
    `₹${PLANS.portfolio_yearly.paise / 100} vs ₹${PLANS.yearly.paise / 100}`);
  check("Portfolio Only is 12 months", PLANS.portfolio_yearly.durationMonths === 12);
  check("Portfolio Only is NOT fullPro", PLANS.portfolio_yearly.fullPro === false);
  check("Portfolio Only is not advertised as recurring",
    PLANS.portfolio_yearly.recurring === false);

  // ═══ A. Successful payment ══════════════════════════════════════════════
  section("A. Successful payment");
  {
    const u = await freshUser();
    const { verify, paymentId } = await buyPortfolio(app);
    const after = await reload(u._id);

    check("A1 verify returns 200", verify.status === 200, `status=${verify.status}`);
    check("A2 subscription.plan = portfolio_yearly", after.subscription.plan === "portfolio_yearly",
      after.subscription.plan);
    check("A3 status active", after.subscription.status === "active");
    check("A4 period end ~12 months out", (() => {
      const months = (new Date(after.subscription.currentPeriodEnd) - Date.now()) / 2.628e9;
      return months > 11.5 && months < 12.5;
    })());
    check("A5 portfolio premium templates UNLOCKED",
      hasCapability(after, CAP.PORTFOLIO_PREMIUM_TEMPLATES) === true);
    check("A6 payment recorded as captured", !!(await Payment.findOne({
      razorpayPaymentId: paymentId, status: "captured", plan: "portfolio_yearly",
    })));
    check("A7 exactly ONE payment row for the order",
      (await Payment.countDocuments({ razorpayPaymentId: paymentId })) === 1);
    check("A8 recorded amount is ₹149", (await Payment.findOne({ razorpayPaymentId: paymentId })).amount === 14900);
  }

  // ═══ Plan isolation — the core security property ════════════════════════
  section("A'. Portfolio Only must NOT grant the Complete package");
  {
    const after = await reload(currentUserId);
    check("I1 isPro is FALSE", resolveIsPro(after) === false);
    check("I2 quota tier stays free (not Pro AI/ATS volume)", getPlanTier(after) === "free");
    check("I3 resume premium templates LOCKED",
      hasCapability(after, CAP.RESUME_PREMIUM_TEMPLATES) === false);
    check("I4 cover letter LOCKED", hasCapability(after, CAP.COVER_LETTER) === false);
    check("I5 job tracker LOCKED",  hasCapability(after, CAP.JOB_TRACKER) === false);

    const res = await request(app).get("/api/pro-only");
    check("I6 a requiresPro route rejects a Portfolio Only customer (403)",
      res.status === 403, `status=${res.status}`);
  }

  // ═══ E. Invalid payments ════════════════════════════════════════════════
  section("E. Invalid payment attempts are rejected");
  {
    const u = await freshUser();
    const created = await request(app).post("/api/subscriptions/portfolio/create-order").send({});
    const orderId = created.body.data.orderId;
    orders.get(orderId).status = "paid";
    const pid = "pay_TESTINVALID";

    const bad = await request(app).post("/api/subscriptions/portfolio/verify").send({
      razorpay_order_id: orderId, razorpay_payment_id: pid,
      razorpay_signature: "deadbeef".repeat(8),
    });
    check("E1 forged signature rejected", bad.status === 400, `status=${bad.status}`);
    check("E1b no activation after forged signature",
      (await reload(u._id)).subscription.plan !== "portfolio_yearly");

    // Replay a genuine ₹29 template order against the ₹149 endpoint. Same
    // signed string, same secret — only the order re-fetch stops this.
    const cheap = makeOrder({ amount: 2900, notes: { templateId: "tech", userId: String(u._id) }, status: "paid" });
    const replay = await request(app).post("/api/subscriptions/portfolio/verify").send({
      razorpay_order_id: cheap.id, razorpay_payment_id: pid,
      razorpay_signature: sign(cheap.id, pid),
    });
    check("E2 ₹29 template order replayed at ₹149 endpoint is rejected", replay.status === 400,
      `status=${replay.status} body=${JSON.stringify(replay.body?.message ?? "")}`);

    // Right plan note, wrong amount.
    const underpaid = makeOrder({ amount: 100, notes: { plan: "portfolio_yearly", userId: String(u._id) }, status: "paid" });
    const under = await request(app).post("/api/subscriptions/portfolio/verify").send({
      razorpay_order_id: underpaid.id, razorpay_payment_id: pid,
      razorpay_signature: sign(underpaid.id, pid),
    });
    check("E3 underpaid order (₹1) rejected", under.status === 400, `status=${under.status}`);

    // Someone else's order.
    const other = makeOrder({ amount: PLANS.portfolio_yearly.paise, notes: { plan: "portfolio_yearly", userId: String(new mongoose.Types.ObjectId()) }, status: "paid" });
    const foreign = await request(app).post("/api/subscriptions/portfolio/verify").send({
      razorpay_order_id: other.id, razorpay_payment_id: pid,
      razorpay_signature: sign(other.id, pid),
    });
    check("E4 another customer's order rejected (403)", foreign.status === 403, `status=${foreign.status}`);

    // Wrong currency.
    const usd = makeOrder({ amount: PLANS.portfolio_yearly.paise, currency: "USD", notes: { plan: "portfolio_yearly", userId: String(u._id) }, status: "paid" });
    const wrongCcy = await request(app).post("/api/subscriptions/portfolio/verify").send({
      razorpay_order_id: usd.id, razorpay_payment_id: pid,
      razorpay_signature: sign(usd.id, pid),
    });
    check("E5 mismatched currency rejected", wrongCcy.status === 400, `status=${wrongCcy.status}`);

    check("E6 still no subscription after every invalid attempt",
      (await reload(u._id)).subscription.plan !== "portfolio_yearly");
  }

  // ═══ D. Pending payment ═════════════════════════════════════════════════
  section("D. Pending payment must not grant access");
  {
    const u = await freshUser();
    const created = await request(app).post("/api/subscriptions/portfolio/create-order").send({});
    const orderId = created.body.data.orderId;
    // Order exists but Razorpay has NOT marked it paid.
    const pid = "pay_TESTPENDING";
    const res = await request(app).post("/api/subscriptions/portfolio/verify").send({
      razorpay_order_id: orderId, razorpay_payment_id: pid, razorpay_signature: sign(orderId, pid),
    });
    check("D1 unpaid order rejected", res.status === 400, `status=${res.status}`);
    check("D2 no access granted while pending",
      hasCapability(await reload(u._id), CAP.PORTFOLIO_PREMIUM_TEMPLATES) === false);
    check("D3 audit row still 'created'",
      (await Payment.findOne({ razorpayOrderId: orderId })).status === "created");

    // Razorpay later confirms it.
    orders.get(orderId).status = "paid";
    const ok = await request(app).post("/api/subscriptions/portfolio/verify").send({
      razorpay_order_id: orderId, razorpay_payment_id: pid, razorpay_signature: sign(orderId, pid),
    });
    check("D4 activates once genuinely paid", ok.status === 200, `status=${ok.status}`);
    check("D5 access granted after confirmation",
      hasCapability(await reload(u._id), CAP.PORTFOLIO_PREMIUM_TEMPLATES) === true);
  }

  // ═══ B/C. Failed and cancelled ══════════════════════════════════════════
  section("B/C. Failed and abandoned checkouts");
  {
    const u = await freshUser();
    const created = await request(app).post("/api/subscriptions/portfolio/create-order").send({});
    const orderId = created.body.data.orderId;

    const wh = await webhookPost(app, {
      event: "payment.failed",
      payload: { payment: { entity: { id: "pay_TESTFAILED", order_id: orderId, amount: PLANS.portfolio_yearly.paise } } },
    });
    check("B1 payment.failed webhook accepted", wh.status === 200, `status=${wh.status}`);
    check("B2 audit row marked failed",
      (await Payment.findOne({ razorpayOrderId: orderId })).status === "failed");
    check("B3 no subscription activated on failure",
      (await reload(u._id)).subscription.plan !== "portfolio_yearly");

    // Abandoned: customer closes checkout, nothing else ever arrives.
    const u2 = await freshUser();
    const c2 = await request(app).post("/api/subscriptions/portfolio/create-order").send({});
    check("C1 abandoned checkout leaves row at 'created'",
      (await Payment.findOne({ razorpayOrderId: c2.body.data.orderId })).status === "created");
    check("C2 abandoned checkout grants nothing",
      hasCapability(await reload(u2._id), CAP.PORTFOLIO_PREMIUM_TEMPLATES) === false);
  }

  // ═══ F. Duplicate webhooks + duplicate verify ═══════════════════════════
  section("F. Duplicate notifications activate exactly once");
  {
    const u = await freshUser();
    const created = await request(app).post("/api/subscriptions/portfolio/create-order").send({});
    const orderId = created.body.data.orderId;
    orders.get(orderId).status = "paid";
    const pid = "pay_TESTDUP";

    const body = {
      event: "payment.captured",
      payload: { payment: { entity: { id: pid, order_id: orderId, amount: PLANS.portfolio_yearly.paise } } },
    };
    const r1 = await webhookPost(app, body);
    const r2 = await webhookPost(app, body);
    const r3 = await webhookPost(app, body);

    check("F1 all three deliveries return 200",
      [r1, r2, r3].every((r) => r.status === 200),
      [r1, r2, r3].map((r) => r.status).join(","));
    check("F2 webhook alone activated the plan (browser never called verify)",
      (await reload(u._id)).subscription.plan === "portfolio_yearly");
    check("F3 exactly ONE captured payment row",
      (await Payment.countDocuments({ razorpayOrderId: orderId, status: "captured" })) === 1);
    check("F4 exactly ONE payment row in total for the order",
      (await Payment.countDocuments({ razorpayOrderId: orderId })) === 1);

    // And a verify on top of the webhook must not double-activate either.
    const v = await request(app).post("/api/subscriptions/portfolio/verify").send({
      razorpay_order_id: orderId, razorpay_payment_id: pid, razorpay_signature: sign(orderId, pid),
    });
    check("F5 verify after webhook is idempotent (200, no new row)",
      v.status === 200 && (await Payment.countDocuments({ razorpayOrderId: orderId })) === 1,
      `status=${v.status}`);

    const spoof = await request(app).post("/api/webhooks/razorpay")
      .set("x-razorpay-signature", "0".repeat(64))
      .set("content-type", "application/json")
      .send(JSON.stringify(body));
    check("F6 webhook with a bad signature is rejected", spoof.status === 400, `status=${spoof.status}`);
  }

  // ═══ G. Existing customers ══════════════════════════════════════════════
  section("G. Existing customers and plan conflicts");
  {
    // Complete-package holder must not be sold something they already have.
    const pro = await freshUser();
    await User.findByIdAndUpdate(pro._id, {
      "subscription.plan": "yearly", "subscription.status": "active",
      "subscription.currentPeriodEnd": new Date(Date.now() + 200 * 864e5),
    });
    const blocked = await request(app).post("/api/subscriptions/portfolio/create-order").send({});
    check("G1 Complete subscriber cannot buy Portfolio Only", blocked.status === 400,
      `status=${blocked.status}`);
    check("G2 their plan is untouched", (await reload(pro._id)).subscription.plan === "yearly");

    // Portfolio Only holder cannot double-buy.
    const pf = await freshUser();
    await buyPortfolio(app);
    const again = await request(app).post("/api/subscriptions/portfolio/create-order").send({});
    check("G3 active Portfolio Only cannot be bought twice", again.status === 400,
      `status=${again.status}`);

    // A portfolio payment landing AFTER the customer upgraded must not
    // downgrade them.
    const up = await freshUser();
    const created = await request(app).post("/api/subscriptions/portfolio/create-order").send({});
    const orderId = created.body.data.orderId;
    orders.get(orderId).status = "paid";
    await User.findByIdAndUpdate(up._id, {
      "subscription.plan": "monthly", "subscription.status": "active",
      "subscription.currentPeriodEnd": new Date(Date.now() + 30 * 864e5),
    });
    const pid = "pay_TESTRACE";
    const late = await request(app).post("/api/subscriptions/portfolio/verify").send({
      razorpay_order_id: orderId, razorpay_payment_id: pid, razorpay_signature: sign(orderId, pid),
    });
    const upAfter = await reload(up._id);
    check("G4 late portfolio payment does NOT downgrade a Complete plan",
      upAfter.subscription.plan === "monthly", upAfter.subscription.plan);
    check("G5 that payment is still recorded (money is never silently kept)",
      !!(await Payment.findOne({ razorpayPaymentId: pid, status: "captured" })),
      `verify=${late.status}`);
  }

  // ═══ H. Expiry ══════════════════════════════════════════════════════════
  section("H. Expiry revokes access");
  {
    const u = await freshUser();
    await buyPortfolio(app);
    check("H1 access held while inside the period",
      hasCapability(await reload(u._id), CAP.PORTFOLIO_PREMIUM_TEMPLATES) === true);

    // Past the period AND past the 3-day renewal grace window.
    await User.findByIdAndUpdate(u._id, {
      "subscription.currentPeriodEnd": new Date(Date.now() - 10 * 864e5),
    });
    const expired = await reload(u._id);
    check("H2 premium templates revoked after expiry",
      hasCapability(expired, CAP.PORTFOLIO_PREMIUM_TEMPLATES) === false);
    check("H3 still not Pro after expiry", resolveIsPro(expired) === false);

    currentUserId = u._id;
    const canRebuy = await request(app).post("/api/subscriptions/portfolio/create-order").send({});
    check("H4 an expired customer can buy again", canRebuy.status === 200, `status=${canRebuy.status}`);

    // Inside the grace window access must survive — a renewal must not lock
    // out a paying customer.
    await User.findByIdAndUpdate(u._id, {
      "subscription.currentPeriodEnd": new Date(Date.now() - 1 * 864e5),
    });
    check("H5 access survives inside the 3-day renewal grace window",
      hasCapability(await reload(u._id), CAP.PORTFOLIO_PREMIUM_TEMPLATES) === true);
  }

  // ═══ Status endpoint ════════════════════════════════════════════════════
  section("Status endpoint reports the new plan correctly");
  {
    const u = await freshUser();
    await buyPortfolio(app);
    const st = (await request(app).get("/api/subscriptions/status")).body.data;
    check("S1 isPro false", st.isPro === false);
    check("S2 isPortfolioOnly true", st.isPortfolioOnly === true);
    check("S3 plan reported", st.plan === "portfolio_yearly", st.plan);
    check("S4 capabilities list has portfolio templates only",
      JSON.stringify(st.capabilities) === JSON.stringify([CAP.PORTFOLIO_PREMIUM_TEMPLATES]),
      JSON.stringify(st.capabilities));
    check("S5 cannot re-purchase while active", st.canPurchasePortfolio === false);
    check("S6 does NOT claim auto-renewal", st.autoRenews === false);

    const free = await freshUser();
    const stFree = (await request(app).get("/api/subscriptions/status")).body.data;
    check("S7 free user is offered the plan", stFree.canPurchasePortfolio === true);
    check("S8 free user holds no capabilities", stFree.capabilities.length === 0);
    void free;
  }

  // ═══ Regression ═════════════════════════════════════════════════════════
  section("Regression: existing plans still behave as before");
  {
    for (const [plan, months] of [["monthly", 1], ["yearly", 12]]) {
      const u = await freshUser();
      await User.findByIdAndUpdate(u._id, {
        "subscription.plan": plan, "subscription.status": "active",
        "subscription.currentPeriodEnd": new Date(Date.now() + months * 30 * 864e5),
      });
      const fresh = await reload(u._id);
      check(`R-${plan} is Pro`, resolveIsPro(fresh) === true);
      check(`R-${plan} has Pro quotas`, getPlanTier(fresh) === "pro");
      check(`R-${plan} holds every Complete capability`,
        Object.values(CAP).every((c) => hasCapability(fresh, c)));
      currentUserId = u._id;
      check(`R-${plan} passes a requiresPro route`,
        (await request(app).get("/api/pro-only")).status === 200);
    }

    const life = await freshUser();
    await User.findByIdAndUpdate(life._id, {
      "subscription.plan": "lifetime", "subscription.status": "active",
      "subscription.currentPeriodEnd": null,
    });
    const lifeFresh = await reload(life._id);
    check("R-lifetime still never expires", resolveIsPro(lifeFresh) === true);

    const anon = await freshUser();
    check("R-free user is not Pro", resolveIsPro(await reload(anon._id)) === false);
    check("R-free user holds no capabilities",
      Object.values(CAP).every((c) => !hasCapability(anon, c)));
  }

  // ── I. Admin manual plan management ──────────────────────────────────────
  // The admin endpoint can hand out a plan without a payment. That path has to
  // produce the SAME subscription shape as a paid activation, or the grant is
  // either inert (status left at "free", which entitlement rejects) or
  // unbounded (currentPeriodEnd left empty, which fails open forever).
  {
    section("I. Admin manual grants produce a valid, bounded subscription");

    const adminApp = express();
    adminApp.use(express.json());
    let actingAdmin = null;
    const logged = [];
    // Capture what the audit log was told, since "an admin granted a paid plan"
    // is the one action on that endpoint that is worth money.
    const activityLog = require("../src/utils/activityLog");
    const realLog = activityLog.logActivity;
    activityLog.logActivity = (_req, action, _t, _id, _email, meta) => {
      logged.push({ action, meta });
    };
    const adminCtl = require("../src/controllers/admin.controller");
    adminApp.patch("/users/:id", (req, _res, next) => {
      req.user = actingAdmin; next();
    }, adminCtl.updateUser);

    const target = await freshUser();
    actingAdmin = await User.create({
      name: "Admin", email: `a${Date.now()}@example.com`,
      password: "Password123!", role: "admin",
    });
    currentUserId = target._id;

    const granted = await request(adminApp)
      .patch(`/users/${target._id}`)
      .send({ plan: "portfolio_yearly" });
    check("I1 grant accepted", granted.status === 200, `status ${granted.status}`);

    const afterGrant = await reload(target._id);
    check("I2 plan written", afterGrant.subscription.plan === "portfolio_yearly",
      afterGrant.subscription.plan);
    check("I3 status set to active, so the grant is not inert",
      afterGrant.subscription.status === "active", afterGrant.subscription.status);
    check("I4 period end is bounded, not open-ended",
      afterGrant.subscription.currentPeriodEnd instanceof Date,
      String(afterGrant.subscription.currentPeriodEnd));
    check("I5 period is ~12 months out", (() => {
      const months = (afterGrant.subscription.currentPeriodEnd - Date.now()) / 86400000 / 30.4;
      return months > 11.3 && months < 12.6;
    })());
    check("I6 grant actually confers the capability",
      hasCapability(afterGrant, CAP.PORTFOLIO_PREMIUM_TEMPLATES) === true);
    check("I7 grant does NOT confer the Complete package",
      resolveIsPro(afterGrant) === false);

    check("I8 audit log records the plan change, not just the field name",
      logged.some((l) => l.meta?.planChange?.to === "portfolio_yearly"
                      && l.meta?.planChange?.from === "free"),
      JSON.stringify(logged.at(-1)?.meta ?? null));
    check("I9 audit log flags it as granted without payment",
      logged.at(-1)?.meta?.planChange?.grantedManually === true);

    // Revoking has to tear the whole subscription down too, or the plan reads
    // "free" while an active status and a live period end still sit beside it.
    const revoked = await request(adminApp)
      .patch(`/users/${target._id}`)
      .send({ plan: "free" });
    check("I10 revoke accepted", revoked.status === 200, `status ${revoked.status}`);
    const afterRevoke = await reload(target._id);
    check("I11 revoke clears status and period",
      afterRevoke.subscription.status === "free"
      && afterRevoke.subscription.currentPeriodEnd == null,
      `${afterRevoke.subscription.status} / ${afterRevoke.subscription.currentPeriodEnd}`);
    check("I12 revoke removes the capability",
      hasCapability(afterRevoke, CAP.PORTFOLIO_PREMIUM_TEMPLATES) === false);

    const bogus = await request(adminApp)
      .patch(`/users/${target._id}`)
      .send({ plan: "portfolio_monthly_free_lol" });
    check("I13 unknown plan key is refused", bogus.status === 400, `status ${bogus.status}`);
    check("I14 refusal left the row untouched",
      (await reload(target._id)).subscription.plan === "free");

    activityLog.logActivity = realLog;
  }

  // ── Report ───────────────────────────────────────────────────────────────
  console.log("\n" + "─".repeat(60));
  console.log(`${results.length - failures}/${results.length} assertions passed`);
  if (failures) {
    console.log("\nFAILURES:");
    results.filter((r) => !r.pass).forEach((r) => console.log(`  - ${r.name}  ${r.detail}`));
  }

  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  process.exit(failures ? 1 : 0);
})().catch(async (err) => {
  console.error("suite crashed:", err);
  try { await mongoose.disconnect(); } catch {}
  process.exit(1);
});
