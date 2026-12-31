"use strict";
/**
 * Exercises GET /api/dashboard/stats against the real database for the user
 * who actually has the most conversion history, and asserts that every figure
 * it reports is reproducible by counting the same documents independently.
 *
 *   node scripts/check-dashboard-stats.js [http://localhost:3000/api]
 */
require("dotenv").config();
const mongoose = require("mongoose");
const jwt      = require("jsonwebtoken");

const BASE = process.argv[2] || process.env.API_BASE || "http://localhost:3000/api";

let pass = 0, fail = 0;
let cleanupUserId = null;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? "  — " + detail : ""}`);
  ok ? pass++ : fail++;
};

(async () => {
  await mongoose.connect(process.env.MONGO_URI || process.env.MONGODB_URI);
  const User = require("../src/models/User");
  const ConversionHistory = require("../src/models/ConversionHistory");
  const ResumeDownloadLog = require("../src/models/ResumeDownloadLog");
  const PortfolioMessage  = require("../src/models/PortfolioMessage");

  // A dedicated probe account with KNOWN data. The shared database is real
  // state, so this never mutates an existing user; it creates its own, seeds
  // an exact set of documents, asserts the endpoint reproduces them, and
  // removes everything it made in the finally block below.
  const PROBE = "dashboard-stats-probe@apnaconverter.local";
  await User.deleteMany({ email: PROBE });
  const user = await User.create({
    name: "Dashboard Stats Probe", email: PROBE, password: "Probe!2345",
    isVerified: true,
  });
  cleanupUserId = user._id;

  // Known seed: 7 completed + 2 failed + 1 processing = 10 conversions.
  const tools = ["pdf-to-word", "pdf-to-word", "pdf-to-word", "pdf-merge", "pdf-merge", "pdf-compress", "pdf-to-jpg"];
  const rows = [];
  tools.forEach((tool, i) => rows.push({
    user: user._id, tool, status: "completed",
    inputSizeBytes: 1000, outputSizeBytes: 500, processingTimeMs: 100 + i,
    createdAt: new Date(Date.now() - i * 864e5),           // spread over recent days
  }));
  rows.push({ user: user._id, tool: "pdf-merge", status: "failed", createdAt: new Date() });
  rows.push({ user: user._id, tool: "pdf-merge", status: "failed", createdAt: new Date() });
  rows.push({ user: user._id, tool: "pdf-compress", status: "processing", createdAt: new Date() });
  await ConversionHistory.insertMany(rows);

  // 3 resume downloads, 1 blocked.
  await ResumeDownloadLog.insertMany([
    { userId: user._id, templateId: "ats-professional", templateName: "ATS Professional", action: "download", isPremiumTemplate: true },
    { userId: user._id, templateId: "ats-professional", templateName: "ATS Professional", action: "download", isPremiumTemplate: true },
    { userId: user._id, templateId: "minimal", templateName: "Minimal", action: "download" },
    { userId: user._id, templateId: "minimal", templateName: "Minimal", action: "blocked", blocked: true },
  ]);

  console.log(`Probe user ${user._id}: seeded 10 conversions (7 completed / 2 failed / 1 processing), 3 downloads + 1 blocked\n`);

  const token = jwt.sign({ id: String(user._id) }, process.env.JWT_SECRET, { expiresIn: "10m" });
  const res = await fetch(`${BASE}/dashboard/stats`, { headers: { Authorization: `Bearer ${token}` } });
  check("endpoint responds 200", res.status === 200, `got ${res.status}`);
  const body = await res.json();
  if (!body.success) { console.log(JSON.stringify(body, null, 2)); process.exit(1); }
  const d = body.data;

  // ── independent recounts ────────────────────────────────────────────────
  const realTotal     = await ConversionHistory.countDocuments({ user: user._id });
  const realCompleted = await ConversionHistory.countDocuments({ user: user._id, status: "completed" });
  const realFailed    = await ConversionHistory.countDocuments({ user: user._id, status: "failed" });
  const realDownloads = await ResumeDownloadLog.countDocuments({ userId: user._id, action: "download" });
  const realUnread    = await PortfolioMessage.countDocuments({ userId: user._id, deletedAt: null, readAt: null });

  check("conversions.total matches a direct count",     d.conversions.total === realTotal,         `${d.conversions.total} vs ${realTotal}`);
  check("conversions.completed matches",                d.conversions.completed === realCompleted, `${d.conversions.completed} vs ${realCompleted}`);
  check("conversions.failed matches",                   d.conversions.failed === realFailed,       `${d.conversions.failed} vs ${realFailed}`);
  check("resumes.downloads matches",                    d.resumes.downloads === realDownloads,     `${d.resumes.downloads} vs ${realDownloads}`);
  check("messages.unread matches",                      d.messages.unread === realUnread,          `${d.messages.unread} vs ${realUnread}`);

  // ── shape / invariants ──────────────────────────────────────────────────
  check("daily series has exactly 30 continuous days", d.analytics.daily.length === 30, `${d.analytics.daily.length}`);
  check("monthly series has exactly 12 months",        d.analytics.monthly.length === 12, `${d.analytics.monthly.length}`);
  check("daily series is chronological + gap-free", (() => {
    const DAY = 864e5;
    return d.analytics.daily.every((p, i, a) =>
      i === 0 || (Date.parse(p.date) - Date.parse(a[i - 1].date)) === DAY);
  })());
  check("daily counts sum to <= total (window is a subset)",
    d.analytics.daily.reduce((s, p) => s + p.count, 0) <= d.conversions.total);
  check("status buckets sum to the total",
    d.conversions.completed + d.conversions.failed + d.conversions.processing + d.conversions.cancelled === d.conversions.total);
  check("no 'credits' field is invented", !("credits" in d) && !("credits" in (d.billing || {})));
  check("topTools are real tool names, descending",
    d.analytics.topTools.every((t, i, a) => typeof t.tool === "string" && t.tool.length > 0 && (i === 0 || a[i-1].count >= t.count)));
  check("portfolio block reports existence honestly",
    typeof d.portfolio.exists === "boolean" && (d.portfolio.exists ? typeof d.portfolio.username === "string" : Object.keys(d.portfolio).length === 1));
  // Exact values, not just self-consistency: these are what was seeded.
  check("total is exactly the 10 seeded conversions", d.conversions.total === 10, String(d.conversions.total));
  check("completed is exactly 7",   d.conversions.completed === 7,  String(d.conversions.completed));
  check("failed is exactly 2",      d.conversions.failed === 2,     String(d.conversions.failed));
  check("processing is exactly 1",  d.conversions.processing === 1, String(d.conversions.processing));
  check("downloads is exactly 3 (blocked excluded)", d.resumes.downloads === 3, String(d.resumes.downloads));
  check("blockedDownloads is exactly 1", d.resumes.blockedDownloads === 1, String(d.resumes.blockedDownloads));
  check("premiumDownloads is exactly 2", d.resumes.premiumDownloads === 2, String(d.resumes.premiumDownloads));
  // pdf-merge appears 4x (2 completed + 2 failed) vs pdf-to-word 3x. topTools
  // counts every attempt regardless of status, which is what "most used" means.
  check("top tool is pdf-merge with 4 (counts attempts, not just successes)",
        d.analytics.topTools[0]?.tool === "pdf-merge" && d.analytics.topTools[0]?.count === 4,
        JSON.stringify(d.analytics.topTools[0]));
  check("second tool is pdf-to-word with 3",
        d.analytics.topTools[1]?.tool === "pdf-to-word" && d.analytics.topTools[1]?.count === 3,
        JSON.stringify(d.analytics.topTools[1]));
  check("top template is ATS Professional with 2",
        d.resumes.topTemplates[0]?.name === "ATS Professional" && d.resumes.topTemplates[0]?.count === 2,
        JSON.stringify(d.resumes.topTemplates[0]));
  check("inputBytes sums the 7 sized rows (7000)", d.conversions.inputBytes === 7000, String(d.conversions.inputBytes));
  check("portfolio.exists is false for a fresh account", d.portfolio.exists === false);

  check("billing.plan is a real plan id",
    ["free","monthly","yearly","lifetime","portfolio_yearly"].includes(d.billing.plan), d.billing.plan);

  console.log(`\n${pass} passed, ${fail} failed`);
  await cleanup();
  await mongoose.disconnect();
  process.exit(fail ? 1 : 0);
})().catch(async (e) => { console.error("ERR", e); await cleanup().catch(() => {}); process.exit(1); });

/** Remove every document this script created. The database is shared, real state. */
async function cleanup() {
  if (!cleanupUserId) return;
  const User = require("../src/models/User");
  const ConversionHistory = require("../src/models/ConversionHistory");
  const ResumeDownloadLog = require("../src/models/ResumeDownloadLog");
  const r1 = await ConversionHistory.deleteMany({ user: cleanupUserId });
  const r2 = await ResumeDownloadLog.deleteMany({ userId: cleanupUserId });
  const r3 = await User.deleteOne({ _id: cleanupUserId });
  console.log(`cleanup: ${r1.deletedCount} history, ${r2.deletedCount} downloads, ${r3.deletedCount} user removed`);
}
