"use strict";

/**
 * Coupon HTTP surface: routing, permissions, validation and the customer
 * pricing endpoint.
 *
 * check-coupons.js covers the service logic. This covers the parts only a
 * real request exercises - that the admin routes are actually permission
 * gated, that /analytics is not swallowed by /:id, that an unauthenticated
 * caller cannot price a coupon, and that the customer endpoint never leaks a
 * coupon's limits.
 *
 * Runs against a THROWAWAY LOCAL DATABASE. The configured MONGODB_URI points
 * at production Atlas, so it is overridden before anything is required.
 */

const TEST_URI = process.env.COUPON_TEST_URI || "mongodb://127.0.0.1:27017/apnaconverter_coupon_api";
process.env.MONGODB_URI = TEST_URI;
process.env.JWT_SECRET = process.env.JWT_SECRET || "coupon-api-check-secret";
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || "coupon-api-check-refresh";
process.env.NODE_ENV = "test";

const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");

const app = require("../src/app");
const User = require("../src/models/User");
const Coupon = require("../src/models/Coupon");
const CouponRedemption = require("../src/models/CouponRedemption");

let pass = 0, fail = 0;
const ok = (c, m, extra = "") => {
  if (c) { pass++; console.log(`  PASS  ${m}`); }
  else   { fail++; console.log(`  FAIL  ${m}${extra ? ` — ${extra}` : ""}`); }
};
const section = (t) => console.log(`\n${t}`);

const tokenFor = (u) => jwt.sign({ id: String(u._id) }, process.env.JWT_SECRET, { expiresIn: "1h" });

(async () => {
  if (!/127\.0\.0\.1|localhost/.test(TEST_URI)) { console.error("Refusing a non-local database."); process.exit(2); }
  await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 5000 });
  await mongoose.connection.db.dropDatabase();
  await Promise.all([Coupon.syncIndexes(), CouponRedemption.syncIndexes()]);

  const [customer, adminUser, support] = await Promise.all([
    User.create({ name: "Cust", email: `c${Date.now()}@example.com`, password: "Passw0rd!x", role: "user" }),
    User.create({ name: "Admin", email: `a${Date.now()}@example.com`, password: "Passw0rd!x", role: "admin" }),
    User.create({ name: "Supp", email: `s${Date.now()}@example.com`, password: "Passw0rd!x", role: "support" }),
  ]);

  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;

  const call = async (method, path, { token, body } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    let json = null;
    try { json = await res.json(); } catch { /* empty body */ }
    return { status: res.status, body: json };
  };

  const adminTok = tokenFor(adminUser);
  const custTok = tokenFor(customer);
  const supportTok = tokenFor(support);

  try {
    // ── Admin CRUD ────────────────────────────────────────────────────────
    section("Admin CRUD");
    let created = await call("POST", "/api/admin/coupons", {
      token: adminTok,
      body: { code: "api30", discountType: "percent", discountValue: 30, campaign: "API Test", perUserLimit: 1 },
    });
    ok(created.status === 201, "an admin can create a coupon", `status ${created.status} ${JSON.stringify(created.body)?.slice(0,120)}`);
    const couponId = created.body?.data?.coupon?._id;
    ok(created.body?.data?.coupon?.code === "API30", "the code is normalised to uppercase");

    const dup = await call("POST", "/api/admin/coupons", {
      token: adminTok, body: { code: "API30", discountType: "percent", discountValue: 10 },
    });
    ok(dup.status === 409, "a duplicate code is refused with 409", `status ${dup.status}`);

    const bad = await call("POST", "/api/admin/coupons", {
      token: adminTok, body: { code: "BADPCT", discountType: "percent", discountValue: 500 },
    });
    ok(bad.status === 400, "a percentage above 100 is refused", `status ${bad.status}`);

    const listed = await call("GET", "/api/admin/coupons", { token: adminTok });
    ok(listed.status === 200 && Array.isArray(listed.body?.data?.coupons), "the list endpoint returns coupons");

    // /analytics must not be captured by /:id
    const stats = await call("GET", "/api/admin/coupons/analytics", { token: adminTok });
    ok(stats.status === 200 && stats.body?.data?.totals, "analytics resolves before the :id route", `status ${stats.status}`);
    ok(Array.isArray(stats.body?.data?.planCatalogue), "analytics reports the plan catalogue");

    const renamed = await call("PATCH", `/api/admin/coupons/${couponId}`, {
      token: adminTok, body: { code: "SOMETHINGELSE" },
    });
    ok(renamed.status === 400, "renaming a live code is refused", `status ${renamed.status}`);

    const deact = await call("PATCH", `/api/admin/coupons/${couponId}/active`, { token: adminTok, body: { isActive: false } });
    ok(deact.status === 200 && deact.body?.data?.coupon?.isActive === false, "a coupon can be deactivated");
    await call("PATCH", `/api/admin/coupons/${couponId}/active`, { token: adminTok, body: { isActive: true } });

    // ── Permissions ───────────────────────────────────────────────────────
    section("Permissions");
    const anon = await call("GET", "/api/admin/coupons");
    ok(anon.status === 401, "an anonymous caller cannot list coupons", `status ${anon.status}`);

    const asCustomer = await call("GET", "/api/admin/coupons", { token: custTok });
    ok(asCustomer.status === 403 || asCustomer.status === 401, "a normal customer cannot reach the admin routes", `status ${asCustomer.status}`);

    const supportList = await call("GET", "/api/admin/coupons", { token: supportTok });
    ok(supportList.status === 200, "support can VIEW coupons", `status ${supportList.status}`);

    const supportWrite = await call("POST", "/api/admin/coupons", {
      token: supportTok, body: { code: "SUPPORTMADE", discountType: "percent", discountValue: 10 },
    });
    ok(supportWrite.status === 403, "but support cannot CREATE one", `status ${supportWrite.status}`);

    // ── Customer pricing ──────────────────────────────────────────────────
    section("Customer pricing");
    const anonPrice = await call("POST", "/api/coupons/validate", { body: { code: "API30", plan: "portfolio_yearly" } });
    ok(anonPrice.status === 401, "pricing requires sign-in, so codes cannot be probed anonymously", `status ${anonPrice.status}`);

    const priced = await call("POST", "/api/coupons/validate", {
      token: custTok, body: { code: "api30", plan: "portfolio_yearly" },
    });
    const d = priced.body?.data;
    ok(priced.status === 200 && d?.valid === true, "a customer can price a valid coupon", `status ${priced.status}`);
    // Derived from the plan catalogue rather than hardcoded: these literals
    // were pinned to one price and broke the moment the plan was repriced,
    // which tested the price rather than the discount.
    const { planPaise } = require("../src/config/plans");
    const base = planPaise("portfolio_yearly");
    const expDiscount = Math.floor(base * 0.3);
    ok(d?.originalPaise === base && d?.discountPaise === expDiscount && d?.finalPaise === base - expDiscount,
       "the server returns original, discount and final", JSON.stringify({ o: d?.originalPaise, d: d?.discountPaise, f: d?.finalPaise, base }));

    // Nothing about limits may leak to a customer.
    const leaked = ["maxRedemptions", "perUserLimit", "redeemedCount", "heldCount", "newUsersOnly", "isActive", "_id"]
      .filter((k) => d && k in d);
    ok(leaked.length === 0, "no coupon limits or internals are exposed to the customer", `leaked: ${leaked.join(", ")}`);

    const unknown = await call("POST", "/api/coupons/validate", {
      token: custTok, body: { code: "NOPE-NOT-REAL", plan: "portfolio_yearly" },
    });
    ok(unknown.status === 200 && unknown.body?.data?.valid === false,
       "an unknown code is a 200 with valid:false, not an HTTP error", `status ${unknown.status}`);

    const recurring = await call("POST", "/api/coupons/validate", {
      token: custTok, body: { code: "API30", plan: "monthly" },
    });
    ok(recurring.body?.data?.valid === false && recurring.body?.data?.reason === "recurring_unsupported",
       "a coupon with no Offer id is refused on a recurring plan");

    const noPlan = await call("POST", "/api/coupons/validate", { token: custTok, body: { code: "API30" } });
    // 422 is this project's convention for a failed express-validator check
    // (validate.middleware.js); the controller returns 400 for a plan that
    // parses but is not purchasable. Either is a correct refusal.
    ok(noPlan.status === 422 || noPlan.status === 400, "a missing plan is rejected", `status ${noPlan.status}`);

    const unknownPlan = await call("POST", "/api/coupons/validate", {
      token: custTok, body: { code: "API30", plan: "not_a_plan" },
    });
    ok(unknownPlan.status === 400, "an unknown plan name is rejected", `status ${unknownPlan.status}`);

    // ── Delete protection ─────────────────────────────────────────────────
    section("Delete protection");
    await Coupon.updateOne({ _id: couponId }, { $set: { redeemedCount: 3 } });
    const delRedeemed = await call("DELETE", `/api/admin/coupons/${couponId}`, { token: adminTok });
    ok(delRedeemed.status === 409, "a redeemed coupon cannot be deleted (it is revenue history)", `status ${delRedeemed.status}`);

    await Coupon.updateOne({ _id: couponId }, { $set: { redeemedCount: 0 } });
    const delClean = await call("DELETE", `/api/admin/coupons/${couponId}`, { token: adminTok });
    ok(delClean.status === 200, "an unused coupon can be deleted", `status ${delClean.status}`);
  } finally {
    server.close();
    const dropped = await mongoose.connection.db.dropDatabase().then(() => true).catch(() => false);
    await mongoose.disconnect();
    console.log(`\n${"=".repeat(62)}`);
    console.log(`  ${pass} passed, ${fail} failed   (test database dropped: ${dropped})`);
    console.log(`${"=".repeat(62)}\n`);
  }
  process.exit(fail ? 1 : 0);
})().catch(async (e) => { console.error(e); try { await mongoose.disconnect(); } catch {} process.exit(1); });
