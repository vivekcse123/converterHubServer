#!/usr/bin/env node
/**
 * Create the Pro monthly and yearly plans on Razorpay and print their ids.
 *
 *   RAZORPAY_MODE=test node src/scripts/setup-razorpay-plans.js
 *   RAZORPAY_MODE=live node src/scripts/setup-razorpay-plans.js --i-understand-this-creates-live-billable-plans
 *
 * ── READ BEFORE RUNNING ──────────────────────────────────────────────────
 * Razorpay plans are IMMUTABLE. An existing plan's amount cannot be edited,
 * so a price change means creating NEW plan ids and repointing the plan vars.
 *
 * Existing subscribers stay billed on the plan id their subscription was
 * created against, at the price they agreed to. That grandfathering is
 * intentional and automatic: a Razorpay subscription holds its own plan_id,
 * so nobody's active amount changes because this script ran. They move to the
 * new price only if they cancel and resubscribe.
 *
 * This script never writes to .env. It prints the ids and you place them —
 * deliberately, so it cannot clobber the live plan ids that are the only
 * on-disk record of what current subscribers are billed against.
 */
"use strict";
require("dotenv").config();
const readline = require("readline");
const { getRazorpay, getCredentials, getMode, redact, VARS } = require("../config/razorpay");

// Single backend source of truth for the amounts — see PLANS in
// controllers/subscription.controller.js. Asserted, not re-declared, so this
// script cannot drift from what checkout actually charges.
const { PLANS } = require("../controllers/subscription.controller");

const LIVE_ACK = "--i-understand-this-creates-live-billable-plans";

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((res) => rl.question(question, (a) => { rl.close(); res(a.trim()); }));
}

async function confirmLive(creds) {
  // Two independent gates: a flag you cannot type by accident, and a typed
  // phrase at the prompt. Either one missing and nothing is created.
  if (!process.argv.includes(LIVE_ACK)) {
    throw new Error(
      `RAZORPAY_MODE=live creates REAL, BILLABLE plans on the production account.\n` +
      `  Key: ${redact(creds.keyId)}\n\n` +
      `  Re-run with the acknowledgement flag if that is genuinely what you want:\n` +
      `    RAZORPAY_MODE=live node src/scripts/setup-razorpay-plans.js ${LIVE_ACK}\n\n` +
      `  Create and verify the TEST plans first:\n` +
      `    RAZORPAY_MODE=test node src/scripts/setup-razorpay-plans.js`,
    );
  }
  if (!process.stdin.isTTY) {
    throw new Error("Live plan creation requires an interactive terminal for confirmation. Refusing.");
  }
  console.log("\n─────────────────────────────────────────────────────────────");
  console.log("  LIVE MODE — this creates real, billable plans.");
  console.log(`  Account key : ${redact(creds.keyId)}`);
  console.log(`  Monthly     : ₹${PLANS.monthly.paise / 100}`);
  console.log(`  Yearly      : ₹${PLANS.yearly.paise / 100}`);
  console.log("  Existing subscribers are NOT repriced — they keep their own plan id.");
  console.log("─────────────────────────────────────────────────────────────\n");
  const typed = await ask('Type exactly  CREATE LIVE PLANS  to proceed: ');
  if (typed !== "CREATE LIVE PLANS") {
    throw new Error("Confirmation did not match. Nothing was created.");
  }
}

async function main() {
  const creds = getCredentials();          // throws on a mode/prefix mismatch
  const mode  = getMode();
  const names = VARS[mode];

  console.log(`\nRazorpay mode : ${mode.toUpperCase()}`);
  console.log(`Key           : ${redact(creds.keyId)}  (from ${names.keyId})`);

  if (mode === "live") await confirmLive(creds);

  console.log(`\nCreating plans at ₹${PLANS.monthly.paise / 100}/mo and ₹${PLANS.yearly.paise / 100}/yr…\n`);

  const monthly = await getRazorpay().plans.create({
    period: "monthly",
    interval: 1,
    item: {
      name:        "ApnaConverter Pro Monthly",
      amount:      PLANS.monthly.paise,
      currency:    "INR",
      description: "Pro Monthly — all templates, no watermark, cover letter, portfolio, job tracker, AI assistant",
    },
    notes: { plan: "monthly", mode },
  });

  const yearly = await getRazorpay().plans.create({
    period: "yearly",
    interval: 1,
    item: {
      name:        "ApnaConverter Pro Yearly",
      amount:      PLANS.yearly.paise,
      currency:    "INR",
      description: "Pro Yearly — everything in Monthly, billed once a year, plus early template access",
    },
    notes: { plan: "yearly", mode },
  });

  // Verify Razorpay stored what we asked for, rather than trusting the request.
  const mismatches = [];
  if (Number(monthly.item.amount) !== PLANS.monthly.paise) mismatches.push(`monthly ${monthly.item.amount} != ${PLANS.monthly.paise}`);
  if (Number(yearly.item.amount)  !== PLANS.yearly.paise)  mismatches.push(`yearly ${yearly.item.amount} != ${PLANS.yearly.paise}`);
  if (monthly.period !== "monthly") mismatches.push(`monthly period is "${monthly.period}"`);
  if (yearly.period  !== "yearly")  mismatches.push(`yearly period is "${yearly.period}"`);
  if (mismatches.length) {
    console.error(`\n✗ Razorpay returned unexpected plan data: ${mismatches.join("; ")}`);
    process.exit(1);
  }

  console.log("✓ Plans created and amounts verified against the server's PLANS table.\n");
  console.log(`Add these to your ${mode} environment:\n`);
  console.log(`${names.planMonthly}=${monthly.id}   # ₹${monthly.item.amount / 100} / ${monthly.period}`);
  console.log(`${names.planYearly}=${yearly.id}   # ₹${yearly.item.amount / 100} / ${yearly.period}`);
  console.log(`\nMode is selected by RAZORPAY_MODE=${mode}; these vars are only read in ${mode} mode.`);
  if (mode === "test") {
    console.log("Live plan ids in RAZORPAY_PLAN_MONTHLY / RAZORPAY_PLAN_YEARLY are untouched.");
  }
}

main().catch((err) => { console.error(`\n${err.message}\n`); process.exit(1); });
