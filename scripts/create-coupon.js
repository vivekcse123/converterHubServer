"use strict";

/**
 * Creates a single coupon from the command line.
 *
 * The admin panel is the intended way to run a campaign; this exists for the
 * first one, before anyone has logged in to create it, and for scripted
 * environments.
 *
 * Refuses a non-local database unless --i-understand is passed: this project's
 * .env points MONGODB_URI at the production Atlas cluster, and a live
 * promotional code is real money.
 *
 *   node scripts/create-coupon.js --code=WELCOME30 --percent=30 --new-users-only \
 *     --plans=portfolio_yearly --days=60 --max=200 --uri=mongodb://127.0.0.1:27017/apnaconverter
 */

const mongoose = require("mongoose");

const flag = (n) => process.argv.includes(`--${n}`);
const arg = (n, d) => {
  const hit = process.argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.split("=").slice(1).join("=") : d;
};


// --from-env reads MONGODB_URI out of .env rather than taking it on the
// command line, so a production credential never lands in argv, a shell
// history file or this script's own output.
if (flag("from-env")) { try { require("dotenv").config(); } catch { /* optional */ } }
const URI      = arg("uri", flag("from-env")
  ? (process.env.MONGODB_URI || "")
  : "mongodb://127.0.0.1:27017/apnaconverter");
const CODE     = arg("code", "");
const PERCENT  = arg("percent", "");
const RUPEES   = arg("rupees", "");
const DAYS     = Number(arg("days", "60"));
const MAX      = arg("max", "");
const PER_USER = Number(arg("per-user", "1"));
const PLANS    = arg("plans", "portfolio_yearly").split(",").filter(Boolean);
const CAMPAIGN = arg("campaign", "");
const DESC     = arg("desc", "");

(async () => {
  if (!CODE) { console.error("--code is required"); process.exit(2); }
  if (!PERCENT && !RUPEES) { console.error("Pass --percent=<n> or --rupees=<n>"); process.exit(2); }

  const isLocal = /(^|\/\/)(127\.0\.0\.1|localhost)(:|\/)/.test(URI);
  if (!isLocal && !flag("i-understand")) {
    console.error(
      `\nRefusing to write a coupon to a non-local database.\n` +
      `  ${URI.replace(/\/\/[^@]*@/, "//<redacted>@")}\n\n` +
      `This creates a live discount real customers can redeem.\n` +
      `Re-run with --i-understand if that is genuinely what you want.\n`,
    );
    process.exit(2);
  }

  await mongoose.connect(URI, { serverSelectionTimeoutMS: 8000 });
  const Coupon = require("../src/models/Coupon");
  const { PLANS: CATALOG, planPaise } = require("../src/config/plans");
  const { computeDiscount } = require("../src/services/coupon.service");

  const code = CODE.trim().toUpperCase();
  if (await Coupon.exists({ code })) {
    console.error(`\n${code} already exists. Edit it in the admin panel rather than recreating it.\n`);
    await mongoose.disconnect(); process.exit(1);
  }

  // Warn rather than refuse: a coupon on a recurring plan is legal, it just
  // needs a Razorpay Offer id before it will apply to one.
  const recurring = PLANS.filter((p) => CATALOG[p]?.recurring);
  if (recurring.length) {
    console.log(`\n  NOTE: ${recurring.join(", ")} bill through immutable Razorpay plans.`);
    console.log(`        This coupon will be REFUSED on them until an admin adds a Razorpay Offer id.`);
  }

  const doc = await Coupon.create({
    code,
    description: DESC || (PERCENT ? `${PERCENT}% off` : `₹${RUPEES} off`),
    campaign: CAMPAIGN || null,
    discountType: PERCENT ? "percent" : "fixed",
    discountValue: PERCENT ? Number(PERCENT) : Math.round(Number(RUPEES) * 100),
    applicablePlans: PLANS,
    newUsersOnly: flag("new-users-only"),
    perUserLimit: PER_USER,
    maxRedemptions: MAX ? Number(MAX) : null,
    expiresAt: DAYS > 0 ? new Date(Date.now() + DAYS * 86_400_000) : null,
    isActive: true,
  });

  console.log(`\n  Created ${doc.code}`);
  console.log(`    ${doc.discountType === "percent" ? doc.discountValue + "% off" : "₹" + doc.discountValue / 100 + " off"}`);
  console.log(`    plans            ${doc.applicablePlans.join(", ") || "all"}`);
  console.log(`    new customers    ${doc.newUsersOnly ? "yes" : "no"}`);
  console.log(`    per customer     ${doc.perUserLimit}`);
  console.log(`    total limit      ${doc.maxRedemptions ?? "unlimited"}`);
  console.log(`    expires          ${doc.expiresAt ? doc.expiresAt.toDateString() : "never"}`);

  console.log(`\n  What a customer will be charged:`);
  for (const p of doc.applicablePlans.length ? doc.applicablePlans : Object.keys(CATALOG)) {
    const base = planPaise(p);
    if (base == null) continue;
    const q = computeDiscount(doc, base);
    const note = CATALOG[p]?.recurring ? "  (refused: needs a Razorpay Offer id)" : "";
    console.log(`    ${CATALOG[p].label.padEnd(24)} ₹${base / 100}  →  ₹${q.finalPaise / 100}   (saves ₹${q.discountPaise / 100})${note}`);
  }
  console.log("");

  await mongoose.disconnect();
})().catch(async (e) => { console.error(e.message); try { await mongoose.disconnect(); } catch {} process.exit(1); });
