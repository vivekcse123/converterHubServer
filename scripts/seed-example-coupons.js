"use strict";

/**
 * Creates the example campaigns from the brief (NEWYEAR30, DIWALI40,
 * CHRISTMAS25, LAUNCH50) as ordinary rows.
 *
 * These are examples, not fixtures the system depends on: nothing in the code
 * references any of these codes, and deleting them all leaves coupons working
 * normally. The admin panel is the intended way to create a campaign; this
 * script exists only to populate a demo or a fresh environment quickly.
 *
 * ── Safety ─────────────────────────────────────────────────────────────────
 *
 * This project's .env points MONGODB_URI at the PRODUCTION Atlas cluster, so
 * this script refuses to run against anything that is not plainly local
 * unless --i-understand is passed. Writing promotional codes into live data by
 * accident is not recoverable by re-running something.
 *
 *   node scripts/seed-example-coupons.js --uri=mongodb://127.0.0.1:27017/apnaconverter
 */

const mongoose = require("mongoose");

const arg = (n, d) => {
  const hit = process.argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.split("=").slice(1).join("=") : d;
};
const FORCED = process.argv.includes("--i-understand");
const URI = arg("uri", "mongodb://127.0.0.1:27017/apnaconverter");

const PORTFOLIO = "portfolio_yearly";

/** Dates are relative to the run, so a seeded campaign is live immediately
 *  rather than already expired the moment it is created. */
const days = (n) => new Date(Date.now() + n * 86_400_000);

const EXAMPLES = [
  { code: "NEWYEAR30", campaign: "New Year 2027", description: "30% off the Portfolio plan",
    discountType: "percent", discountValue: 30, expiresAt: days(31), applicablePlans: [PORTFOLIO] },
  { code: "DIWALI40", campaign: "Diwali", description: "40% off the Portfolio plan",
    discountType: "percent", discountValue: 40, expiresAt: days(21), applicablePlans: [PORTFOLIO] },
  { code: "CHRISTMAS25", campaign: "Christmas", description: "25% off the Portfolio plan",
    discountType: "percent", discountValue: 25, expiresAt: days(14), applicablePlans: [PORTFOLIO] },
  { code: "LAUNCH50", campaign: "Launch", description: "50% off for first-time customers",
    discountType: "percent", discountValue: 50, newUsersOnly: true, maxRedemptions: 100,
    applicablePlans: [PORTFOLIO] },
];

(async () => {
  const isLocal = /(^|\/\/)(127\.0\.0\.1|localhost)(:|\/)/.test(URI);
  if (!isLocal && !FORCED) {
    console.error(
      `\nRefusing to seed a non-local database.\n  ${URI.replace(/\/\/[^@]*@/, "//<redacted>@")}\n\n` +
      `Pass --i-understand only if you genuinely intend to write these coupons there.\n`,
    );
    process.exit(2);
  }

  await mongoose.connect(URI, { serverSelectionTimeoutMS: 8000 });
  const Coupon = require("../src/models/Coupon");

  let created = 0, skipped = 0;
  for (const spec of EXAMPLES) {
    // Never overwrite: an existing code may be a live campaign with
    // redemptions behind it, and re-seeding must not reset its limits.
    const exists = await Coupon.exists({ code: spec.code });
    if (exists) { console.log(`  skip    ${spec.code} (already exists)`); skipped++; continue; }
    await Coupon.create({ ...spec, isActive: true, perUserLimit: 1 });
    console.log(`  created ${spec.code}  ${spec.discountValue}% off`);
    created++;
  }

  console.log(`\n  ${created} created, ${skipped} left alone\n`);
  await mongoose.disconnect();
})().catch(async (e) => { console.error(e.message); try { await mongoose.disconnect(); } catch {} process.exit(1); });
