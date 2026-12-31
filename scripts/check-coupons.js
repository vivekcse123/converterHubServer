"use strict";

/**
 * Coupon system checks.
 *
 * Runs against a THROWAWAY LOCAL DATABASE, never the configured one: this
 * project's .env points at the production Atlas cluster, so a test that
 * honoured it would write coupons and redemptions into live customer data.
 * The database name below is fixed, local, and dropped at the end.
 *
 *   node scripts/check-coupons.js
 */

process.env.MONGODB_URI = "";
const mongoose = require("mongoose");

const TEST_URI = process.env.COUPON_TEST_URI || "mongodb://127.0.0.1:27017/apnaconverter_coupon_check";

const Coupon = require("../src/models/Coupon");
const CouponRedemption = require("../src/models/CouponRedemption");
const Payment = require("../src/models/Payment");
const svc = require("../src/services/coupon.service");
const { PLANS } = require("../src/config/plans");

let pass = 0, fail = 0;
const ok = (c, m, extra = "") => {
  if (c) { pass++; console.log(`  PASS  ${m}`); }
  else   { fail++; console.log(`  FAIL  ${m}${extra ? ` — ${extra}` : ""}`); }
};
const section = (t) => console.log(`\n${t}`);

const PORTFOLIO = "portfolio_yearly";
const PF_PAISE = PLANS[PORTFOLIO].paise;
const uid = () => new mongoose.Types.ObjectId();

async function mkCoupon(over = {}) {
  return Coupon.create({
    code: over.code || `C${Math.random().toString(36).slice(2, 9).toUpperCase()}`,
    discountType: "percent",
    discountValue: 30,
    ...over,
  });
}

(async () => {
  await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 5000 });
  if (!/127\.0\.0\.1|localhost/.test(TEST_URI)) {
    console.error("Refusing to run against a non-local database."); process.exit(2);
  }
  await mongoose.connection.db.dropDatabase();
  await Promise.all([Coupon.syncIndexes(), CouponRedemption.syncIndexes()]);

  // ── Discount arithmetic (pure) ────────────────────────────────────────────
  section("Discount arithmetic");
  {
    const pct = { discountType: "percent", discountValue: 30, maxDiscountPaise: null };
    ok(svc.computeDiscount(pct, 10000).discountPaise === 3000, "30% of ₹100 is ₹30");
    ok(svc.computeDiscount(pct, 10000).finalPaise === 7000, "payable is the remainder");

    const fixed = { discountType: "fixed", discountValue: 5000, maxDiscountPaise: null };
    ok(svc.computeDiscount(fixed, 14900).discountPaise === 5000, "a fixed ₹50 coupon takes ₹50");

    const capped = { discountType: "percent", discountValue: 50, maxDiscountPaise: 2000 };
    ok(svc.computeDiscount(capped, 14900).discountPaise === 2000, "maxDiscount caps a percentage");

    // A coupon worth more than the plan must not produce a negative total.
    // Derived from the live price, not a literal: a reprice would otherwise
    // make this assert something different from what it claims to test.
    const over = { discountType: "fixed", discountValue: PF_PAISE * 2, maxDiscountPaise: null };
    const r = svc.computeDiscount(over, PF_PAISE);
    ok(r.finalPaise === svc.MIN_CHARGE_PAISE, "an over-large coupon still leaves the gateway minimum payable", `got ${r.finalPaise}`);
    ok(r.discountPaise === PF_PAISE - svc.MIN_CHARGE_PAISE, "and the discount is clamped to match");

    const hundred = { discountType: "percent", discountValue: 100, maxDiscountPaise: null };
    ok(svc.computeDiscount(hundred, PF_PAISE).finalPaise === svc.MIN_CHARGE_PAISE, "100% off charges ₹1, not ₹0 (Razorpay rejects ₹0)");

    ok(svc.computeDiscount(pct, 333).discountPaise === 99, "fractional paise round down");
  }

  // ── Model validation ──────────────────────────────────────────────────────
  section("Model validation");
  {
    let threw = false;
    try { await mkCoupon({ discountType: "percent", discountValue: 150 }); } catch { threw = true; }
    ok(threw, "a percentage above 100 is rejected");

    threw = false;
    try {
      await mkCoupon({ startsAt: new Date("2027-02-01"), expiresAt: new Date("2027-01-01") });
    } catch { threw = true; }
    ok(threw, "an expiry before the start date is rejected");

    const c = await mkCoupon({ code: "  lower-case_30 ".trim() });
    ok(c.code === "LOWER-CASE_30", "codes are normalised to uppercase", c.code);

    threw = false;
    try { await mkCoupon({ code: "LOWER-CASE_30" }); } catch { threw = true; }
    ok(threw, "duplicate codes are refused");
  }

  // ── Eligibility ───────────────────────────────────────────────────────────
  section("Eligibility rules");
  {
    const user = { _id: uid() };

    const good = await mkCoupon({ code: "GOOD30" });
    const r1 = await svc.validateCoupon({ code: "good30", plan: PORTFOLIO, user });
    ok(r1.ok, "a valid code applies, case-insensitively");
    ok(r1.quote.finalPaise === PF_PAISE - Math.floor(PF_PAISE * 0.3), "quote matches the arithmetic");

    const off = await mkCoupon({ code: "OFF30", isActive: false });
    const r2 = await svc.validateCoupon({ code: "OFF30", plan: PORTFOLIO, user });
    ok(!r2.ok && r2.reason === "inactive", "a deactivated coupon is refused");
    const r2b = await svc.validateCoupon({ code: "NOSUCHCODE", plan: PORTFOLIO, user });
    ok(r2.message === r2b.message, "and says the same thing as an unknown code, so codes cannot be probed");

    await mkCoupon({ code: "GONE", expiresAt: new Date(Date.now() - 1000) });
    ok((await svc.validateCoupon({ code: "GONE", plan: PORTFOLIO, user })).reason === "expired", "an expired coupon is refused");

    await mkCoupon({ code: "SOON", startsAt: new Date(Date.now() + 86_400_000) });
    ok((await svc.validateCoupon({ code: "SOON", plan: PORTFOLIO, user })).reason === "not_started", "a future coupon is refused");

    await mkCoupon({ code: "PFONLY", applicablePlans: [PORTFOLIO] });
    ok((await svc.validateCoupon({ code: "PFONLY", plan: "monthly", user })).reason !== undefined, "a plan-restricted coupon is refused elsewhere");

    await mkCoupon({ code: "BIGSPEND", minPurchasePaise: 500000 });
    ok((await svc.validateCoupon({ code: "BIGSPEND", plan: PORTFOLIO, user })).reason === "min_purchase", "minimum purchase is enforced");

    // Recurring plans: the central constraint.
    await mkCoupon({ code: "RECUR" });
    const rec = await svc.validateCoupon({ code: "RECUR", plan: "monthly", user });
    ok(!rec.ok && rec.reason === "recurring_unsupported", "a coupon without an Offer id is refused on a recurring plan");
    await mkCoupon({ code: "RECUROK", razorpayOfferId: "offer_ABC123" });
    ok((await svc.validateCoupon({ code: "RECUROK", plan: "monthly", user })).ok, "and accepted once an Offer id is attached");

    // New customers only.
    const payer = { _id: uid() };
    await Payment.create({ userId: payer._id, amount: 14900, plan: PORTFOLIO, status: "captured", razorpayPaymentId: `pay_${Date.now()}` });
    await mkCoupon({ code: "FIRSTTIME", newUsersOnly: true });
    ok((await svc.validateCoupon({ code: "FIRSTTIME", plan: PORTFOLIO, user: payer })).reason === "new_users_only", "new-customers-only rejects a returning customer");
    ok((await svc.validateCoupon({ code: "FIRSTTIME", plan: PORTFOLIO, user })).ok, "and accepts a first-time customer");
  }

  // ── Holds, redemption, limits ─────────────────────────────────────────────
  section("Holds and redemption");
  {
    const user = { _id: uid() };
    const coupon = await mkCoupon({ code: "HOLD30", maxRedemptions: 2, perUserLimit: 1 });
    const quote = svc.computeDiscount(coupon, PF_PAISE);

    const h = await svc.holdCoupon({ coupon, user, plan: PORTFOLIO, quote, razorpayOrderId: "order_H1" });
    ok(h.ok && h.hold.status === "held", "a hold is created at order time");

    const afterHold = await Coupon.findById(coupon._id).lean();
    ok(afterHold.redeemedCount === 0, "a hold does NOT count as a redemption");

    ok(await svc.expectedPaiseForOrder("order_H1") === quote.finalPaise, "the server's expected charge is readable from the hold");
    ok(await svc.expectedPaiseForOrder("order_UNKNOWN") === null, "an order with no coupon reports no expectation (full price path)");

    // Per-user limit counts the hold.
    const again = await svc.validateCoupon({ code: "HOLD30", plan: PORTFOLIO, user });
    ok(!again.ok && again.reason === "user_limit_reached", "an outstanding hold counts against the per-user limit");

    // Redeem.
    const red = await svc.redeemHold({ razorpayOrderId: "order_H1", razorpayPaymentId: "pay_H1" });
    ok(red.redeemed, "a verified payment promotes the hold to a redemption");
    const afterRedeem = await Coupon.findById(coupon._id).lean();
    ok(afterRedeem.redeemedCount === 1, "redeemedCount moves exactly once");
    ok(afterRedeem.discountedPaise === quote.discountPaise, "the discount total is recorded");

    // Idempotency.
    const twice = await svc.redeemHold({ razorpayOrderId: "order_H1", razorpayPaymentId: "pay_H1" });
    ok(!twice.redeemed, "replaying verification redeems nothing a second time");
    ok((await Coupon.findById(coupon._id).lean()).redeemedCount === 1, "and the counter does not move again");
  }

  // ── Concurrency ───────────────────────────────────────────────────────────
  section("Concurrency");
  {
    const coupon = await mkCoupon({ code: "RACE", maxRedemptions: 3, perUserLimit: 5 });
    const quote = svc.computeDiscount(coupon, PF_PAISE);
    const user = { _id: uid() };

    // Ten simultaneous checkouts against a cap of three.
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        svc.holdCoupon({ coupon, user, plan: PORTFOLIO, quote, razorpayOrderId: `order_R${i}` })
          .then((r) => r.ok).catch(() => false)),
    );
    const granted = results.filter(Boolean).length;
    const slots = await CouponRedemption.countDocuments({ couponId: coupon._id, status: "held" });
    ok(slots <= 3, `concurrent holds never exceed the cap (held=${slots}, granted=${granted})`);
    ok(granted === slots, "every admitted checkout has a matching reservation row", `granted=${granted} rows=${slots}`);
    ok((await Coupon.findById(coupon._id).lean()).heldCount === slots, "the atomic counter agrees with the rows");

    // Same order twice must not double-count. A FRESH coupon with headroom:
    // reusing the one above would just hit its exhausted cap and "pass" for
    // the wrong reason.
    const cDup = await mkCoupon({ code: "RACEDUP", maxRedemptions: 5, perUserLimit: 5 });
    const qDup = svc.computeDiscount(cDup, PF_PAISE);
    const dupUser = { _id: uid() };
    const dup = await Promise.all([
      svc.holdCoupon({ coupon: cDup, user: dupUser, plan: PORTFOLIO, quote: qDup, razorpayOrderId: "order_DUP" }),
      svc.holdCoupon({ coupon: cDup, user: dupUser, plan: PORTFOLIO, quote: qDup, razorpayOrderId: "order_DUP" }),
    ]).catch(() => null);
    const dupRows = await CouponRedemption.countDocuments({ couponId: cDup._id, razorpayOrderId: "order_DUP" });
    ok(dup !== null && dup.every((r) => r.ok) && dupRows === 1, "the same order can only hold the coupon once", `rows=${dupRows}`);
    ok((await Coupon.findById(cDup._id).lean()).heldCount === 1, "and a retried order does not consume two slots");

    // Per-user limit under a race.
    const cUser = await mkCoupon({ code: "RACEUSER", maxRedemptions: 50, perUserLimit: 1 });
    const qUser = svc.computeDiscount(cUser, PF_PAISE);
    const oneUser = { _id: uid() };
    const userRace = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        svc.holdCoupon({ coupon: cUser, user: oneUser, plan: PORTFOLIO, quote: qUser, razorpayOrderId: `order_U${i}` })
          .then((r) => r.ok).catch(() => false)),
    );
    const userHeld = await CouponRedemption.countDocuments({ couponId: cUser._id, userId: oneUser._id, status: "held" });
    ok(userHeld === 1, `one customer racing themselves holds the coupon once (held=${userHeld}, ok=${userRace.filter(Boolean).length})`);

    // Concurrent verification of one order.
    const c2 = await mkCoupon({ code: "RACE2" });
    const q2 = svc.computeDiscount(c2, PF_PAISE);
    await svc.holdCoupon({ coupon: c2, user, plan: PORTFOLIO, quote: q2, razorpayOrderId: "order_V1" });
    const verifies = await Promise.all([
      svc.redeemHold({ razorpayOrderId: "order_V1", razorpayPaymentId: "pay_V1" }),
      svc.redeemHold({ razorpayOrderId: "order_V1", razorpayPaymentId: "pay_V1" }),
    ]);
    ok(verifies.filter((v) => v.redeemed).length === 1, "concurrent verification redeems exactly once");
    ok((await Coupon.findById(c2._id).lean()).redeemedCount === 1, "and increments the counter exactly once");
  }

  // ── Hold expiry ───────────────────────────────────────────────────────────
  section("Hold expiry");
  {
    const coupon = await mkCoupon({ code: "EXPIRE", maxRedemptions: 1, perUserLimit: 1 });
    const quote = svc.computeDiscount(coupon, PF_PAISE);
    const user = { _id: uid() };
    await svc.holdCoupon({ coupon, user, plan: PORTFOLIO, quote, razorpayOrderId: "order_E1" });

    ok(!(await svc.validateCoupon({ code: "EXPIRE", plan: PORTFOLIO, user })).ok, "a fresh hold blocks the cap");

    // Age the hold past the TTL.
    await CouponRedemption.updateOne(
      { razorpayOrderId: "order_E1" },
      { $set: { heldAt: new Date(Date.now() - (CouponRedemption.HOLD_TTL_MINUTES + 5) * 60_000) } },
    );
    ok((await svc.validateCoupon({ code: "EXPIRE", plan: PORTFOLIO, user })).ok, "an abandoned checkout releases its slot after the TTL");

    const swept = await svc.sweepExpiredHolds();
    ok(swept >= 1, "the sweeper marks expired holds released");
    ok((await CouponRedemption.findOne({ razorpayOrderId: "order_E1" })).status === "released", "and the row reflects it");
  }

  const dropped = await mongoose.connection.db.dropDatabase().then(() => true).catch(() => false);
  await mongoose.disconnect();

  console.log(`\n${"=".repeat(62)}`);
  console.log(`  ${pass} passed, ${fail} failed   (test database dropped: ${dropped})`);
  console.log(`${"=".repeat(62)}\n`);
  process.exit(fail ? 1 : 0);
})().catch(async (e) => { console.error(e); try { await mongoose.disconnect(); } catch {} process.exit(1); });
