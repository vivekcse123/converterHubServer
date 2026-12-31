"use strict";
/**
 * End-to-end check of the rebuilt user dashboard against the real dev stack
 * (ng serve :4200 + API :3000 + the real database).
 *
 * Creates its own probe user with a KNOWN set of documents, drives the real
 * UI as that user, asserts what is actually rendered, then deletes everything
 * it created. It never touches an existing account.
 *
 *   node scripts/check-dashboard-ui.js [outDir]
 */
require("dotenv").config();
const fs       = require("fs");
const path     = require("path");
const mongoose = require("mongoose");
const jwt      = require("jsonwebtoken");
const puppeteer = require("puppeteer");

const OUT  = process.argv[2] || path.join(__dirname, "..", ".ui-shots", "dashboard");
const APP  = process.env.APP_BASE || "http://localhost:4200";

let pass = 0, fail = 0;
const results = [];
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${!ok && detail ? "  — " + detail : ""}`);
  results.push({ label, ok, detail });
  ok ? pass++ : fail++;
};

let probeId = null, browser = null;

async function cleanup() {
  if (browser) { await browser.close().catch(() => {}); browser = null; }
  if (!probeId) return;
  const User = require("../src/models/User");
  const CH   = require("../src/models/ConversionHistory");
  const RDL  = require("../src/models/ResumeDownloadLog");
  const PM   = require("../src/models/PortfolioMessage");
  const PF   = require("../src/models/Portfolio");
  const c = await Promise.all([
    CH.deleteMany({ user: probeId }), RDL.deleteMany({ userId: probeId }),
    PM.deleteMany({ userId: probeId }), PF.deleteMany({ userId: probeId }),
    User.deleteOne({ _id: probeId }),
  ]);
  console.log(`\ncleanup: history=${c[0].deletedCount} downloads=${c[1].deletedCount} messages=${c[2].deletedCount} portfolio=${c[3].deletedCount} user=${c[4].deletedCount}`);
}
process.on("SIGINT",  async () => { await cleanup(); process.exit(130); });
process.on("SIGTERM", async () => { await cleanup(); process.exit(143); });

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  await mongoose.connect(process.env.MONGO_URI || process.env.MONGODB_URI);
  const User = require("../src/models/User");
  const CH   = require("../src/models/ConversionHistory");
  const RDL  = require("../src/models/ResumeDownloadLog");
  const PM   = require("../src/models/PortfolioMessage");
  const PF   = require("../src/models/Portfolio");

  const EMAIL = "dashboard-ui-probe@apnaconverter.local";
  await User.deleteMany({ email: EMAIL });
  const user = await User.create({ name: "Dash Probe", email: EMAIL, password: "Probe!2345", isVerified: true });
  probeId = user._id;

  await CH.insertMany([
    { user: user._id, tool: "pdf-to-word", status: "completed", inputSizeBytes: 2048, outputSizeBytes: 1024, processingTimeMs: 820,
      outputFile: { fileName: "quarterly-report.docx", size: 1024, url: "/outputs/probe.docx" } },
    { user: user._id, tool: "pdf-merge",   status: "completed", inputSizeBytes: 4096, outputSizeBytes: 4000, processingTimeMs: 400,
      outputFile: { fileName: "merged.pdf", size: 4000, url: "/outputs/merged.pdf" } },
    { user: user._id, tool: "pdf-compress", status: "failed", errorMessage: "Password-protected PDF" },
  ]);
  await RDL.insertMany([
    { userId: user._id, templateId: "ats-professional", templateName: "ATS Professional", action: "download", isPremiumTemplate: true },
    { userId: user._id, templateId: "minimal", templateName: "Minimal", action: "download" },
  ]);
  const pf = await PF.create({ userId: user._id, username: "dash-probe-" + Date.now().toString(36), status: "draft", views: 42 });
  await PM.insertMany([
    { userId: user._id, portfolioId: pf._id, username: pf.username, name: "Priya Raman",
      email: "priya@example.com", subject: "Freelance project", message: "Hi, I saw your portfolio and would like to discuss a contract role.", readAt: null },
    { userId: user._id, portfolioId: pf._id, username: pf.username, name: "Arun Mehta",
      email: "arun@example.com", subject: "Interview invite", message: "Are you available for a call next week?", readAt: null },
  ]);
  console.log(`Probe ${user._id}: 3 conversions, 2 resume downloads, 1 portfolio (42 views), 2 unread enquiries\n`);

  const token = jwt.sign({ id: String(user._id) }, process.env.JWT_SECRET, { expiresIn: "30m" });
  const seedUser = { _id: String(user._id), id: String(user._id), name: user.name, email: user.email, role: "user",
                     subscription: { plan: "free", status: "inactive" }, usage: {} };
  // Two resumes in localStorage — My Resumes reads the browser, not the server.
  const now = Date.now();
  const mkResume = (id, name, tpl, ago) => ({
    id, name, templateId: tpl, personal: { fullName: name + " Owner" }, summary: "", experience: [], education: [],
    projects: [], skills: [], certifications: [], achievements: [], languages: [], interests: [],
    customSections: [], sectionOrder: [], sectionVisibility: {}, updatedAt: now - ago,
  });
  const resumes = [mkResume("r-alpha", "Senior Engineer CV", "ats-professional", 1000),
                   mkResume("r-beta",  "Design Lead CV",     "minimal",          90_000_000)];

  browser = await puppeteer.launch({ headless: "new", args: ["--no-sandbox"], protocolTimeout: 120_000 });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 1000 });

  const consoleErrors = [];
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
  page.on("pageerror", (e) => consoleErrors.push("pageerror: " + e.message));

  await page.evaluateOnNewDocument((tok, u, rs) => {
    localStorage.setItem("ch_access_token", tok);
    localStorage.setItem("ch_user", JSON.stringify(u));
    localStorage.setItem("rb_resumes_v1", JSON.stringify(rs));
    localStorage.setItem("rb_active_id_v1", JSON.stringify("r-alpha"));
  }, token, seedUser, resumes);

  const go = async (route, waitFor) => {
    await page.goto(`${APP}${route}`, { waitUntil: "domcontentloaded", timeout: 60_000 });
    try { await page.waitForSelector(waitFor, { timeout: 25_000 }); } catch { /* asserted below */ }
    await new Promise((r) => setTimeout(r, 1200));           // settle signals/animations
    await page.screenshot({ path: path.join(OUT, route.replace(/\//g, "_") + ".png"), fullPage: true });
  };
  const text = () => page.evaluate(() => document.body.innerText);

  // ── 1. Overview ────────────────────────────────────────────────────────
  await go("/dashboard", "main");
  let t = await text();
  // The tile labels are CSS-uppercased, and innerText returns the TRANSFORMED
  // text, so these must be case-insensitive or they test the stylesheet.
  check("overview renders real conversion total (3)", /Total conversions[\s\S]{0,40}\b3\b/i.test(t));
  check("overview shows resume downloads (2)",        /Resume downloads[\s\S]{0,40}\b2\b/i.test(t));
  check("overview shows saved resumes from the browser (2)", /Saved resumes[\s\S]{0,40}\b2\b/i.test(t));
  check("overview shows portfolio visitors (42)",     /Portfolio visitors[\s\S]{0,40}\b42\b/i.test(t));
  check("overview shows enquiries (2)",               /Enquiries[\s\S]{0,40}\b2\b/i.test(t));
  check("overview names the plan",                    /Plan[\s\S]{0,30}Free/i.test(t));
  check("no fabricated credits tile",                 !/credit/i.test(t), "found 'credit' in overview");

  // ── 2. Sidebar navigation ──────────────────────────────────────────────
  const navLinks = await page.$$eval("aside a, nav a", (as) =>
    as.map((a) => ({ text: a.textContent.trim(), href: a.getAttribute("href") })).filter((x) => x.text));
  for (const want of ["My Resumes", "My Portfolio", "My Documents", "Enquiries", "Analytics", "Help"]) {
    check(`sidebar has "${want}"`, navLinks.some((l) => l.text.includes(want)));
  }
  // Every sidebar href must resolve to a real route, not the 404 page.
  const hrefs = [...new Set(navLinks.map((l) => l.href).filter((h) => h && h.startsWith("/")))];
  const dead = [];
  for (const h of hrefs) {
    await page.goto(`${APP}${h}`, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await new Promise((r) => setTimeout(r, 900));
    const bt = await text();
    if (/page not found|404/i.test(bt)) dead.push(h);
  }
  check(`all ${hrefs.length} sidebar links reach a real page`, dead.length === 0, dead.join(", "));

  // ── 3. My Resumes (localStorage-backed) ────────────────────────────────
  await go("/dashboard/resumes", "main");
  t = await text();
  check("My Resumes lists both browser resumes", /Senior Engineer CV/.test(t) && /Design Lead CV/.test(t));
  check("My Resumes states resumes are device-local", /not synced|this device/i.test(t));
  const dupBtn = await page.$$eval("button", (bs) => bs.filter((b) => /Duplicate/.test(b.textContent)).length);
  check("every resume card offers Duplicate", dupBtn === 2, `${dupBtn} buttons`);
  // Actually click Duplicate and confirm a third card appears.
  await page.evaluate(() => [...document.querySelectorAll("button")].find((b) => /Duplicate/.test(b.textContent))?.click());
  await new Promise((r) => setTimeout(r, 900));
  const cards = await page.$$eval("ul li", (ls) => ls.length);
  check("Duplicate really creates a resume", cards >= 3, `${cards} cards`);

  // ── 4. My Documents ────────────────────────────────────────────────────
  await go("/dashboard/documents", "main");
  t = await text();
  check("Documents lists the converted output filename", /quarterly-report\.docx/.test(t));
  check("Documents shows the failed row's reason", /Password-protected PDF/.test(t));
  check("Documents labels tools readably (PDF to Word)", /PDF to Word/.test(t));
  check("Documents offers a download link for completed rows",
    (await page.$$eval('a[aria-label^="Download"]', (a) => a.length)) >= 1);

  // ── 5. Enquiries — the page that did not exist before ──────────────────
  await go("/dashboard/inbox", "main");
  t = await text();
  check("Inbox lists both enquiries", /Priya Raman/.test(t) && /Arun Mehta/.test(t));
  check("Inbox shows the unread count (2)", /2 unread/.test(t));
  // Expanding marks read: assert the DB actually changed.
  await page.evaluate(() => [...document.querySelectorAll("button[aria-expanded]")][0]?.click());
  await new Promise((r) => setTimeout(r, 1500));
  t = await text();
  // Which row is first depends on createdAt ordering between two messages
  // inserted in the same millisecond, so assert on either, not on one.
  check("expanding reveals the message body",
    /would like to discuss a contract role/.test(t) || /available for a call next week/.test(t));
  check("expanding reveals the sender's email",
    /priya@example\.com/.test(t) || /arun@example\.com/.test(t));
  const readInDb = await PM.countDocuments({ userId: user._id, readAt: { $ne: null } });
  check("expanding persisted readAt to the database", readInDb === 1, `${readInDb} marked read`);
  await page.screenshot({ path: path.join(OUT, "_dashboard_inbox-expanded.png"), fullPage: true });

  // ── 6. Analytics ───────────────────────────────────────────────────────
  await go("/dashboard/analytics", "main");
  t = await text();
  check("Analytics renders charts for an active account", !/No activity to chart/.test(t));
  const bars = await page.$$eval("svg rect", (r) => r.length);
  check("daily chart draws 30 bars", bars >= 30, `${bars} rects`);
  check("Analytics lists most-used tools", /Most used tools/.test(t) && /PDF/.test(t));
  check("Analytics reports a success rate", /Success rate/.test(t));
  check("Analytics states there is no credit system", /no credit system/i.test(t));

  // ── 7. Help ────────────────────────────────────────────────────────────
  await go("/dashboard/help", "main");
  t = await text();
  check("Help lists FAQs", /Frequently asked questions/.test(t));
  check("Help answers the device-local resume question", /Where are my saved resumes stored/.test(t));
  check("Help links to the real contact page",
    (await page.$$eval('a[href="/contact"]', (a) => a.length)) >= 1);

  // ── 8. Settings ────────────────────────────────────────────────────────
  await go("/dashboard/settings", "main");
  check("Settings exposes a phone field",  (await page.$("#settings-phone"))  !== null);
  check("Settings exposes an avatar field", (await page.$("#settings-avatar")) !== null);
  // Save a phone number and confirm it persisted server-side.
  await page.type("#settings-phone", "+91 98765 43210");
  await page.evaluate(() => [...document.querySelectorAll("button")].find((b) => /Save|Update/i.test(b.textContent))?.click());
  await new Promise((r) => setTimeout(r, 1800));
  const saved = await User.findById(user._id).select("phone").lean();
  check("phone saved through the real API", saved?.phone === "+91 98765 43210", JSON.stringify(saved?.phone));

  // ── 9. Responsiveness ──────────────────────────────────────────────────
  for (const [w, h, name] of [[390, 844, "mobile"], [768, 1024, "tablet"], [1440, 1000, "desktop"]]) {
    await page.setViewport({ width: w, height: h });
    for (const r of ["/dashboard", "/dashboard/analytics", "/dashboard/inbox", "/dashboard/documents"]) {
      await page.goto(`${APP}${r}`, { waitUntil: "domcontentloaded", timeout: 60_000 });
      await new Promise((x) => setTimeout(x, 1100));
      const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      check(`${name} ${w}px: ${r} has no horizontal overflow`, over <= 1, `${over}px`);
      if (r === "/dashboard") await page.screenshot({ path: path.join(OUT, `responsive-${name}.png`), fullPage: true });
    }
  }

  // ── 10. Console health ─────────────────────────────────────────────────
  const real = consoleErrors.filter((e) => !/favicon|404 \(Not Found\)|ERR_|net::/i.test(e));
  check("no uncaught console errors across the dashboard", real.length === 0, real.slice(0, 3).join(" | "));

  fs.writeFileSync(path.join(OUT, "results.json"), JSON.stringify({ pass, fail, results }, null, 2));
  console.log(`\n${pass} passed, ${fail} failed   (screenshots: ${OUT})`);
  await cleanup();
  await mongoose.disconnect();
  process.exit(fail ? 1 : 0);
})().catch(async (e) => { console.error("ERR", e); await cleanup().catch(() => {}); process.exit(1); });
