"use strict";
/**
 * Does what the site ADVERTISES match what Razorpay actually CHARGES?
 *
 * Monthly and Yearly are billed through `subscriptions.create({ plan_id })`.
 * The amount lives on the Razorpay plan, which is IMMUTABLE — editing
 * config/plans.js changes the price shown and the server-side validation, but
 * not one paisa of what the customer is billed. The two can therefore drift
 * apart silently, and did: on 2026-12-31 this script found the live plans
 * charging ₹9/month and ₹99/year while the site advertised ₹49 and ₹599,
 * because the December reprice never recreated the plans.
 *
 * One-time plans (Portfolio Only, Lifetime) are not checked against Razorpay:
 * they pass an explicit `amount` per order, so config/plans.js IS
 * authoritative for them and cannot drift.
 *
 * Run: node scripts/check-plan-price-drift.js
 * Exits non-zero on any mismatch, so it is safe to run before a deploy.
 */
require("dotenv").config();
const { getRazorpay, getPlanIds, describeConfig } = require("../src/config/razorpay");
const { PLANS } = require("../src/config/plans");

let failures = 0;
const check = (name, pass, detail = "") => {
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
  if (!pass) failures++;
};

(async () => {
  const cfg = describeConfig();
  console.log(`mode=${cfg.mode}  key=${cfg.keyId}\n`);

  const ids = getPlanIds();
  // Only the recurring plans can drift; the rest are priced per order.
  const recurring = Object.entries(PLANS).filter(([, v]) => v.recurring);

  for (const [key, plan] of recurring) {
    const id = ids[key];
    console.log(`── ${key} (advertised ₹${plan.paise / 100}) ──`);

    if (!id) {
      check(`${key}: a Razorpay plan id is configured`, false,
        `no plan id set — recurring checkout cannot work at all`);
      continue;
    }

    let live;
    try {
      live = await getRazorpay().plans.fetch(id);
    } catch (e) {
      check(`${key}: plan id ${id} resolves at Razorpay`, false,
        e?.error?.description || e.message);
      continue;
    }

    const charged = live.item.amount;
    check(
      `${key}: Razorpay charges what the site advertises`,
      charged === plan.paise,
      charged === plan.paise
        ? `both ₹${charged / 100}`
        : `site says ₹${plan.paise / 100} but Razorpay charges ₹${charged / 100} ` +
          `(plan ${id}, created ${new Date(live.created_at * 1000).toISOString().slice(0, 10)})`,
    );
    check(`${key}: currency is INR`, live.item.currency === "INR", live.item.currency);

    const expectedPeriod = plan.durationMonths === 1 ? "monthly" : "yearly";
    check(`${key}: billing period is ${expectedPeriod}`,
      live.period === expectedPeriod, `plan says ${live.period}`);
  }

  console.log("\n" + "─".repeat(64));
  if (failures) {
    console.log(`${failures} MISMATCH(ES).`);
    console.log("Razorpay plans are immutable: a reprice needs a NEW plan created,");
    console.log("then its id written to the RAZORPAY_PLAN_* var for this mode.");
    console.log("Existing subscribers stay on their own plan id at their agreed price.");
  } else {
    console.log("Advertised prices and Razorpay plan amounts agree.");
  }
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error("drift check failed:", e?.error?.description || e.message);
  process.exit(1);
});
