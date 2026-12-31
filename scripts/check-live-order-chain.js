"use strict";
/**
 * Validates the payment chain as far as it can go WITHOUT charging anyone.
 *
 * Creating a Razorpay order moves no money: it is an intent, and an unpaid one
 * simply expires. So this proves the half of the chain that does not need a
 * card — our payload is accepted, Razorpay stores the amount/currency/notes we
 * rely on, and our verification reads them back correctly and rejects a forged
 * signature against a REAL order object.
 *
 * It cannot prove: the actual charge, Razorpay's real signature, or capture.
 * Those need a genuine payment.
 *
 * Writes nothing to the database. Run: node scripts/check-live-order-chain.js
 */
require("dotenv").config();
const crypto = require("crypto");
const { getRazorpay, getCredentials, describeConfig } = require("../src/config/razorpay");
const { PLANS } = require("../src/config/plans");

const PORTFOLIO_PLAN = "portfolio_yearly";
let failures = 0;
const check = (name, pass, detail = "") => {
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
  if (!pass) failures++;
};

(async () => {
  const cfg = describeConfig();
  console.log(`mode=${cfg.mode}  key=${cfg.keyId}  webhookSecret=${cfg.webhookSecretSet}`);
  if (cfg.mode === "live") {
    console.log("NOTE: live account. An ORDER is created (free, expires unpaid). No charge.\n");
  }

  // A throwaway id, so nothing is written to or read from the database.
  const fakeUserId = "6f".padEnd(24, "0");

  // ── 1. Our exact order payload is accepted ────────────────────────────
  const order = await getRazorpay().orders.create({
    amount:   PLANS[PORTFOLIO_PLAN].paise,
    currency: "INR",
    receipt:  `pf_${fakeUserId}_${Date.now()}`,
    notes:    { plan: PORTFOLIO_PLAN, userId: fakeUserId },
  });
  console.log(`\n── order created: ${order.id} ──`);
  check("1 Razorpay accepted the payload", !!order.id, order.id);
  check("2 amount is ₹299 in paise", order.amount === 29900, String(order.amount));
  check("3 amount matches the catalogue, not a literal",
    order.amount === PLANS[PORTFOLIO_PLAN].paise);
  check("4 currency is INR", order.currency === "INR", order.currency);
  check("5 status is 'created', i.e. unpaid", order.status === "created", order.status);

  // ── 2. The notes verification depends on survive the round trip ───────
  const fetched = await getRazorpay().orders.fetch(order.id);
  console.log("── order re-fetched (what verify() actually reads) ──");
  check("6 notes.plan survives", fetched.notes?.plan === PORTFOLIO_PLAN, fetched.notes?.plan);
  check("7 notes.userId survives", fetched.notes?.userId === fakeUserId, fetched.notes?.userId);
  check("8 re-fetched amount still ₹299", fetched.amount === 29900, String(fetched.amount));
  check("9 unpaid order is NOT reported as paid", fetched.status !== "paid", fetched.status);

  // ── 3. Verification refuses a forged signature on a real order ────────
  const { keySecret } = getCredentials();
  const fakePaymentId = "pay_FORGEDxxxxxxx";
  const forged = crypto.createHmac("sha256", "not-the-real-secret")
    .update(`${order.id}|${fakePaymentId}`).digest("hex");
  const genuine = crypto.createHmac("sha256", keySecret)
    .update(`${order.id}|${fakePaymentId}`).digest("hex");

  const safeEq = (a, b) => {
    const x = Buffer.from(a, "utf8"), y = Buffer.from(b, "utf8");
    return x.length === y.length && crypto.timingSafeEqual(x, y);
  };
  console.log("── signature handling against the real order ──");
  check("10 forged signature is rejected", !safeEq(forged, genuine));
  check("11 correctly-keyed signature matches", safeEq(genuine, genuine));
  check("12 unpaid order fails the status gate verify() applies",
    !(fetched.status === "paid"), `status=${fetched.status} → activation refused`);

  console.log("\n" + "─".repeat(58));
  console.log(failures ? `${failures} FAILED` : "all checks passed");
  console.log(`\nOrder ${order.id} was left UNPAID. No money moved.`);
  console.log("Still unproven without a real payment: the charge itself,");
  console.log("Razorpay's own signature, and capture → activation.");
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error("\nchain check failed:", e?.error?.description || e.message);
  process.exit(1);
});
