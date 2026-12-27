#!/usr/bin/env node
"use strict";

/**
 * seed-test-users.js — disposable accounts for exercising the entitlement and
 * export gates end to end. TEST ONLY. Never run this against production.
 *
 * Every account it creates is marked three ways so it can always be found and
 * removed: the email is on the reserved `@seed.test` domain, `isSeedAccount`
 * is set in adminNotes, and the name is prefixed "[TEST]".
 *
 *   node scripts/seed-test-users.js --list
 *   node scripts/seed-test-users.js --create
 *   node scripts/seed-test-users.js --cleanup
 *
 * SAFETY — this refuses to run unless all of the following hold:
 *   1. NODE_ENV is not "production".
 *   2. The target host is localhost / 127.0.0.1, OR SEED_ALLOW_REMOTE=1 is set
 *      explicitly by a human who has read the printed target.
 * Guard 2 matters here: this project's .env points at a hosted Atlas cluster
 * even with NODE_ENV=development, so "not production" is NOT sufficient
 * evidence that the database is disposable.
 */

require("dotenv").config({ path: require("path").join(__dirname, "../.env") });
const mongoose = require("mongoose");

const SEED_DOMAIN = "seed.test";
const SEED_MARKER = "isSeedAccount=true (scripts/seed-test-users.js)";
const PASSWORD    = "SeedTest@1234";
const DAY         = 86_400_000;

/** One account per entitlement state the server can be in. */
const FIXTURES = [
  { key: "pro-monthly",  plan: "monthly",  status: "active",    endDays: +25, note: "Pro, mid-cycle" },
  { key: "pro-yearly",   plan: "yearly",   status: "active",    endDays: +200, note: "Pro, mid-cycle" },
  { key: "pro-lifetime", plan: "lifetime", status: "active",    endDays: null, note: "Pro, never expires" },
  { key: "cancelling",   plan: "monthly",  status: "cancelled", endDays: +9,  note: "Cancelled, paid period still running -> still Pro" },
  { key: "past-due",     plan: "monthly",  status: "past_due",  endDays: +4,  note: "Failed renewal, period not over -> still Pro" },
  { key: "lapsed",       plan: "monthly",  status: "active",    endDays: -99, note: "Missed webhook: active row, period long gone -> NOT Pro" },
  { key: "expired",      plan: "monthly",  status: "expired",   endDays: -10, note: "Properly expired -> NOT Pro" },
  { key: "free",         plan: "free",     status: "free",      endDays: null, note: "Never subscribed -> NOT Pro" },
];

function redactUri(uri) {
  return String(uri || "").replace(/\/\/[^@]*@/, "//***@");
}

function assertSafeTarget(uri) {
  if (process.env.NODE_ENV === "production") {
    throw new Error("NODE_ENV=production — refusing to seed test users.");
  }
  const isLocal = /@?(localhost|127\.0\.0\.1)[:/]/.test(uri) || uri.startsWith("mongodb://localhost");
  if (!isLocal && process.env.SEED_ALLOW_REMOTE !== "1") {
    throw new Error(
      `Target is NOT a local database:\n    ${redactUri(uri)}\n\n` +
      "This looks like a hosted cluster, which may be shared with or be production.\n" +
      "Point MONGODB_URI at a local MongoDB, or re-run with SEED_ALLOW_REMOTE=1 if\n" +
      "you have confirmed this database is disposable.",
    );
  }
}

async function main() {
  const mode = process.argv.find((a) => ["--create", "--cleanup", "--list"].includes(a)) || "--list";
  const uri  = process.env.MONGODB_URI;
  if (!uri) throw new Error("MONGODB_URI is not set.");

  assertSafeTarget(uri);

  console.log(`mode   : ${mode}`);
  console.log(`target : ${redactUri(uri)}`);
  console.log(`NODE_ENV: ${process.env.NODE_ENV || "(unset)"}\n`);

  await mongoose.connect(uri);
  const User = require("../src/models/User");
  const { resolveIsPro, getUserPlanType } = require("../src/utils/entitlement");

  const emailFor = (key) => `${key}@${SEED_DOMAIN}`;

  if (mode === "--cleanup") {
    const res = await User.deleteMany({ email: new RegExp(`@${SEED_DOMAIN}$`) });
    console.log(`Removed ${res.deletedCount} seed account(s).`);
    await mongoose.disconnect();
    return;
  }

  if (mode === "--create") {
    for (const f of FIXTURES) {
      const email = emailFor(f.key);
      const subscription = {
        plan:   f.plan,
        status: f.status,
        currentPeriodStart: f.endDays === null ? null : new Date(Date.now() - 30 * DAY),
        currentPeriodEnd:   f.endDays === null ? null : new Date(Date.now() + f.endDays * DAY),
        cancelAtPeriodEnd:  f.status === "cancelled",
        grantedByAdmin: false,
        adminNotes: SEED_MARKER,
      };

      let user = await User.findOne({ email }).select("+password");
      if (user) {
        user.subscription = subscription;
        user.name = `[TEST] ${f.key}`;
        user.isActive = true;
        await user.save();
      } else {
        user = await User.create({
          name: `[TEST] ${f.key}`,
          email,
          password: PASSWORD,
          role: "user",
          isActive: true,
          subscription,
        });
      }
    }
    console.log(`Seeded ${FIXTURES.length} account(s). Password for all: ${PASSWORD}\n`);
  }

  // Always finish by reporting what the server actually decides for each row,
  // so the script doubles as a live check of the entitlement rules.
  const users = await User.find({ email: new RegExp(`@${SEED_DOMAIN}$`) }).lean();
  if (!users.length) {
    console.log("No seed accounts present. Run with --create.");
  } else {
    console.log("email".padEnd(30) + "plan".padEnd(10) + "status".padEnd(11) + "isPro".padEnd(7) + "quota");
    console.log("-".repeat(72));
    for (const f of FIXTURES) {
      const u = users.find((x) => x.email === emailFor(f.key));
      if (!u) continue;
      console.log(
        u.email.padEnd(30) +
        String(u.subscription?.plan).padEnd(10) +
        String(u.subscription?.status).padEnd(11) +
        String(resolveIsPro(u)).padEnd(7) +
        getUserPlanType(u) + "   # " + f.note,
      );
    }
  }

  await mongoose.disconnect();
}

main().catch((err) => { console.error(`\n${err.message}\n`); process.exit(1); });
