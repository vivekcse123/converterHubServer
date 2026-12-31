"use strict";
/**
 * A Razorpay misconfiguration must not reach the customer.
 *
 * Added after a live incident: with no test keys set, clicking "Get Portfolio
 * Plan" put the literal string "RAZORPAY_TEST_KEY_ID and
 * RAZORPAY_TEST_KEY_SECRET must be set for RAZORPAY_MODE=test." into a toast in
 * the browser. Two faults in one: internal env var names were disclosed, and
 * the status was a 500, which reads as "the payment may have gone through".
 *
 * Run: node scripts/check-payment-config-error.js
 */
process.env.NODE_ENV = "development"; // the leakiest branch of the handler
delete process.env.RAZORPAY_MODE;
delete process.env.RAZORPAY_TEST_KEY_ID;
delete process.env.RAZORPAY_TEST_KEY_SECRET;

const express = require("express");
const request = require("supertest");
const { errorHandler } = require("../src/middleware/error.middleware");
const { getRazorpay, getMode } = require("../src/config/razorpay");

let failures = 0;
const check = (name, pass, detail = "") => {
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
  if (!pass) failures++;
};

const app = express();
// Mirrors how every payment controller reaches Razorpay.
app.get("/buy", (_req, _res, next) => {
  try { getRazorpay(); } catch (e) { return next(e); }
});
// A mode typo is the other operator fault that must not leak.
app.get("/bad-mode", (_req, _res, next) => {
  process.env.RAZORPAY_MODE = "prod";          // not a valid mode
  try { getMode(); } catch (e) { return next(e); }
  finally { delete process.env.RAZORPAY_MODE; }
});
app.use(errorHandler);

const SECRETY = /RAZORPAY_|KEY_ID|KEY_SECRET|rzp_(test|live)_|WEBHOOK_SECRET/;

(async () => {
  for (const [route, label] of [["/buy", "missing credentials"], ["/bad-mode", "invalid mode"]]) {
    const r = await request(app).get(route);
    const body = JSON.stringify(r.body);
    console.log(`\n── ${label} (${route}) ──`);
    console.log(`   ${body}`);
    check(`${label}: answers 503, not 500`, r.status === 503, `got ${r.status}`);
    check(`${label}: no env var or key detail in the response`, !SECRETY.test(body));
    check(`${label}: tells the customer nothing was charged`,
      /nothing has been charged/i.test(r.body.message ?? ""));
    check(`${label}: response is not successful`, r.body.success === false);
  }

  console.log("\n" + "─".repeat(52));
  console.log(failures ? `${failures} FAILED` : "all checks passed");
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error("suite crashed:", e); process.exit(1); });
