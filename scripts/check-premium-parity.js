#!/usr/bin/env node
"use strict";

/**
 * Fails if the backend's premium-template list drifts from the frontend's.
 *
 * These had diverged badly: the frontend shipped 22 premium templates while
 * payment.controller.js and resume-pdf.service.js each carried their own
 * hardcoded copy of 9. The effect was a matched pair of revenue bugs — 13
 * templates advertised at ₹29 that createOrder refused to sell, and 13
 * premium designs that the PDF watermark branch never stamped for free users.
 *
 *   node scripts/check-premium-parity.js
 */

const fs   = require("fs");
const path = require("path");

const FRONTEND_DATA = path.join(
  __dirname,
  "../../../frontend/converterHub/src/app/features/resume-builder/data/resume-templates.data.ts",
);

let pass = 0, fail = 0;
const t = (name, ok, detail = "") => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `\n        ${detail}`}`);
};

const src = fs.readFileSync(FRONTEND_DATA, "utf8");

/** Ids listed in the frontend's PREMIUM_TEMPLATE_IDS export. */
const frontendGated = [
  ...src.match(/PREMIUM_TEMPLATE_IDS[^=]*=\s*\[([\s\S]*?)\];/)[1].matchAll(/'([^']+)'/g),
].map((m) => m[1]);

/** Ids whose own metadata carries isPremium: true. */
const frontendByMeta = [...src.matchAll(/id:\s*'([^']+)'[\s\S]*?(?=\n {2}\{|\n\];)/g)]
  .filter((m) => /isPremium:\s*true/.test(m[0]))
  .map((m) => m[1]);

const { PREMIUM_TEMPLATE_IDS: backend } = require("../src/config/premiumTemplates");

const diff = (a, b) => a.filter((x) => !b.includes(x));

// The frontend must agree with itself first — a template flagged premium but
// left out of the gate list is sold as premium and exported for free.
t(
  `frontend self-consistent (${frontendByMeta.length} isPremium vs ${frontendGated.length} gated)`,
  diff(frontendByMeta, frontendGated).length === 0 && diff(frontendGated, frontendByMeta).length === 0,
  `only isPremium: ${diff(frontendByMeta, frontendGated).join(", ") || "none"} | only gated: ${diff(frontendGated, frontendByMeta).join(", ") || "none"}`,
);

t(
  `backend matches frontend (${backend.length} vs ${frontendGated.length})`,
  diff(frontendGated, backend).length === 0 && diff(backend, frontendGated).length === 0,
  `missing from backend: ${diff(frontendGated, backend).join(", ") || "none"} | extra in backend: ${diff(backend, frontendGated).join(", ") || "none"}`,
);

// resume-pdf.service.js is owned by another workstream; assert against it only
// if it still defines its own copy, so this test reports the drift rather than
// silently passing once that copy is removed in favour of the shared config.
const pdfSrc = fs.readFileSync(path.join(__dirname, "../src/services/resume-pdf.service.js"), "utf8");
const pdfOwnCopy = pdfSrc.match(/const PREMIUM_TEMPLATE_IDS\s*=\s*\[([\s\S]*?)\]/);
if (pdfOwnCopy) {
  const pdfIds = [...pdfOwnCopy[1].matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
  t(
    `resume-pdf.service watermark list matches (${pdfIds.length} vs ${frontendGated.length})`,
    diff(frontendGated, pdfIds).length === 0,
    `not watermarked for free users: ${diff(frontendGated, pdfIds).join(", ") || "none"}`,
  );
} else {
  t("resume-pdf.service uses the shared config (no local copy)", true);
}

// ── plan price parity ───────────────────────────────────────────────────────
// What checkout charges must equal what the pricing page advertises. The
// backend source is PLANS in subscription.controller.js; the frontend mirrors
// it in PLAN_PRICES. Nothing enforced that they agree until now.
const { PLANS } = require("../src/controllers/subscription.controller");
const planSrc = fs.readFileSync(
  path.join(__dirname, "../../../frontend/converterHub/src/app/features/resume-builder/data/plan-features.ts"),
  "utf8",
);
const frontendPaise = (key) => {
  const m = planSrc.match(new RegExp(`${key}\\s*:\\s*\\{[\\s\\S]*?paise:\\s*(\\d+)`));
  return m ? Number(m[1]) : null;
};
for (const key of ["monthly", "yearly"]) {
  const be = PLANS[key]?.paise;
  const fe = frontendPaise(key);
  t(`${key} price matches across stack (backend ${be} vs frontend ${fe})`, be != null && be === fe,
    "checkout would charge a different amount from the one advertised");
}
// Lifetime is retired from sale but must stay priced for historical rendering.
t("lifetime price retained for historical records", typeof PLANS.lifetime?.paise === "number",
  "existing lifetime customers must remain describable");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
