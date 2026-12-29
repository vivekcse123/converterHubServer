"use strict";

/**
 * The premium (₹29 one-time) resume templates — single backend source of truth.
 *
 * This list had been copy-pasted into payment.controller.js and
 * resume-pdf.service.js and both copies had fallen 13 behind the frontend,
 * which ships 22. The consequences were a matched pair of bugs:
 *   - createOrder rejected the 13 missing ids with "This is not a premium
 *     template", so templates the gallery advertises at ₹29 could not be bought.
 *   - the PDF watermark branch never fired for them, so free users could export
 *     13 premium designs clean.
 *
 * Mirrors PREMIUM_TEMPLATE_IDS in
 * frontend/converterHub/src/app/features/resume-builder/data/resume-templates.data.ts.
 * Keep the two in step — scripts/check-premium-parity.js fails the build if they drift.
 */
const PREMIUM_TEMPLATE_IDS = [
  "ats-professional",
  "modern-professional",
  "tech",
  "executive-elite",
  "creative-portfolio-pro",
  "startup-founder",
  "photo-government",
  "photo-executive",
  "sales-achiever",
  "grotesk-bold",
  "ux-case-study",
  "dark-matter",
  "skills-bar",
  "navy-gold",
  "design-portfolio-compact",
  "model-metrics-bold",
  "executive-serif",
  "ux-flow",
  "bold-statement",
  "data-notebook-sidebar",
  "portfolio-sidebar",
  "executive-minimal",
];

const TEMPLATE_PRICE_PAISE = 2900; // ₹29

module.exports = { PREMIUM_TEMPLATE_IDS, TEMPLATE_PRICE_PAISE };
