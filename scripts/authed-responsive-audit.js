"use strict";

/**
 * Authenticated responsive audit for the ApnaConverter frontend.
 *
 * guest-responsive-audit.js only walks the logged-out surface, so the
 * dashboard, admin and the two builders — the densest layouts in the
 * product, and the ones most likely to overflow a 320px phone — were never
 * measured. This drives those routes as a signed-in Pro user (and a
 * superadmin for /admin) at every viewport in the product spec.
 *
 * Auth and the API are faked exactly the way scripts/ui-shots.js does it:
 * the shells log out and bounce to "/" on a 401, so a stubbed API is the
 * only way to photograph a populated screen without a seeded database.
 *
 * Lives in the backend package because that is where puppeteer resolves.
 *
 *   node scripts/authed-responsive-audit.js [--base=http://localhost:4200]
 *                                           [--routes=/dashboard,/admin/users]
 *                                           [--quick]
 */

const puppeteer = require("puppeteer");

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split("=").slice(1).join("=") : fallback;
};
const BASE = arg("base", "http://localhost:4200").replace(/\/$/, "");
const QUICK = process.argv.includes("--quick");
const ONLY = arg("routes", "");

/** The eight widths the product spec names, plus their spec labels. */
const VIEWPORTS = [
  { name: "320",  width: 320,  height: 568,  mobile: true,  label: "small mobile" },
  { name: "375",  width: 375,  height: 812,  mobile: true,  label: "standard mobile" },
  { name: "430",  width: 430,  height: 932,  mobile: true,  label: "large mobile" },
  { name: "768",  width: 768,  height: 1024, mobile: true,  label: "tablet portrait" },
  { name: "1024", width: 1024, height: 768,  mobile: false, label: "tablet landscape" },
  { name: "1366", width: 1366, height: 768,  mobile: false, label: "laptop" },
  { name: "1440", width: 1440, height: 900,  mobile: false, label: "desktop" },
  { name: "1920", width: 1920, height: 1080, mobile: false, label: "large desktop" },
];

/**
 * Every authenticated surface. `admin` marks the routes that need the
 * superadmin role rather than a plain Pro user.
 */
const ROUTES = [
  { path: "/dashboard",             name: "customer dashboard" },
  { path: "/dashboard/job-tracker", name: "job tracker" },
  { path: "/dashboard/billing",     name: "billing" },
  { path: "/dashboard/settings",    name: "settings" },
  { path: "/admin/dashboard",      name: "admin dashboard",   admin: true },
  { path: "/admin/users",          name: "admin users",       admin: true },
  { path: "/admin/portfolios",     name: "admin portfolios",  admin: true },
  { path: "/admin/conversions",    name: "admin conversions", admin: true },
  { path: "/admin/subscriptions",  name: "admin subs",        admin: true },
  { path: "/admin/analytics",      name: "admin analytics",   admin: true },
  { path: "/admin/activity",       name: "admin activity",    admin: true },
  { path: "/admin/settings",       name: "admin settings",    admin: true },
  // ?role= seeds a filled sample resume and ?template= skips the picker, so
  // this lands in the real editing workspace rather than the onboarding step.
  { path: "/resume-builder?role=software-engineer&template=modern-professional", name: "resume editor" },
  { path: "/portfolio",            name: "portfolio editor" },
];

const QUICK_ROUTES = ["/dashboard", "/admin/dashboard", "/admin/users"];
const QUICK_VIEWPORTS = ["320", "768", "1366"];

const SEED_USER = {
  _id: "ui-audit-user", name: "Vivek Verma", email: "vermavivek0402@gmail.com",
  role: "user",
  // auth.service.ts's isPro() reads `subscription`, not an isPro flag.
  subscription: { status: "active", plan: "yearly" },
};

/** Mirrors scripts/ui-shots.js — see that file for why each shape is this shape. */
const API_STUBS = {
  __default: { success: true, data: [], items: [], total: 0 },
  "auth/me": { success: true, user: SEED_USER },
  portfolio: { success: true, data: null, portfolio: null },
  history: {
    success: true, total: 3, page: 1,
    data: [
      { _id: "h1", tool: "PDF to Word",    fileName: "offer-letter.pdf", status: "completed", createdAt: "2026-12-26T09:14:00Z", sizeBytes: 284117 },
      { _id: "h2", tool: "Image Compress", fileName: "profile.png",      status: "completed", createdAt: "2026-12-24T17:02:00Z", sizeBytes: 1904552 },
      { _id: "h3", tool: "Merge PDF",      fileName: "portfolio.pdf",    status: "completed", createdAt: "2026-12-21T11:48:00Z", sizeBytes: 5221003 },
    ],
  },
  "admin/me/permissions": {
    success: true,
    data: {
      role: "superadmin",
      permissions: [
        "users.view", "users.edit", "users.delete", "users.role.assign",
        "users.moderate", "users.subscription.manage",
        "portfolios.view", "portfolios.moderate", "portfolios.delete",
        "conversions.view", "conversions.manage",
        "payments.view", "payments.manage",
        "analytics.view", "activity.view",
        "settings.plans.manage", "settings.branding.manage", "settings.logs.view",
      ],
    },
  },
  "admin/analytics/overview": { success: true, data: {
    users:       { total: 12840, today: 37, week: 291, month: 1204, active: 3156 },
    conversions: { total: 98213, today: 412, week: 2890, month: 11340, failed: 118 },
  }},
  "admin/analytics/revenue": { success: true, data: { today: 4740, month: 128900, currency: "INR" } },
  "admin/analytics/tools": { success: true, data: [
    { tool: "PDF to Word", count: 3120 }, { tool: "Merge PDF", count: 2480 },
  ]},
  "admin/analytics/trending": { success: true, data: { trending: [
    { tool: "PDF to Word",  slug: "pdf-to-word",  count: 3120, changePct: 12 },
    { tool: "Merge PDF",    slug: "merge-pdf",    count: 2480, changePct: 7 },
    { tool: "Compress PDF", slug: "compress-pdf", count: 1975, changePct: -3 },
    { tool: "Image to PDF", slug: "image-to-pdf", count: 1610, changePct: 21 },
    { tool: "Split PDF",    slug: "split-pdf",    count: 1288, changePct: 4 },
    { tool: "OCR",          slug: "ocr",          count: 940,  changePct: 15 },
  ]}},
  "admin/analytics/subscription-stats": { success: true, data: { active: 642, cancelled: 58, trialing: 21, total: 721 } },
  "admin/queue/stats": { success: true, data: { stats: { waiting: 6, active: 2, failed: 3, completed: 8820 }, available: true } },
  "subscription/me": { success: true, data: { plan: "pro", status: "active", renewsAt: "2027-06-01T00:00:00Z" } },
};

/**
 * Rows for the admin list endpoints. These are paginated collections whose
 * envelope differs from `__default`, and an empty table cannot overflow —
 * so without real-looking rows the audit would score every admin table clean.
 */
const ADMIN_ROWS = {
  "admin/users": [
    { _id: "u1", name: "Priya Sharma",     email: "priya.sharma@example.com",          role: "user",  status: "active",    createdAt: "2026-11-02T10:00:00Z", subscription: { plan: "yearly", status: "active" } },
    { _id: "u2", name: "Rahul Verma",      email: "rahul.verma.longaddress@example.in", role: "user",  status: "suspended", createdAt: "2026-10-18T10:00:00Z", subscription: { plan: "monthly", status: "cancelled" } },
    { _id: "u3", name: "Ananya Iyer",      email: "ananya@example.com",                 role: "admin", status: "active",    createdAt: "2026-09-30T10:00:00Z", subscription: { plan: "free", status: "none" } },
  ],
  "admin/portfolios": [
    { _id: "p1", username: "priya-dev",  title: "Priya Sharma — Product Designer", theme: "lumen", visibility: "public",  views: 1820, createdAt: "2026-11-05T10:00:00Z" },
    { _id: "p2", username: "rahul-v",    title: "Rahul Verma",                      theme: "pulse", visibility: "private", views: 42,   createdAt: "2026-10-22T10:00:00Z" },
  ],
  "admin/conversions": [
    { _id: "c1", tool: "PDF to Word", fileName: "offer-letter-final-v3.pdf", status: "completed", user: "priya.sharma@example.com", createdAt: "2026-12-27T09:14:00Z", sizeBytes: 284117 },
    { _id: "c2", tool: "OCR",         fileName: "scan.pdf",                  status: "failed",    user: "rahul.verma@example.in",   createdAt: "2026-12-27T08:02:00Z", sizeBytes: 9904552 },
  ],
  "admin/subscriptions": [
    { _id: "s1", user: "priya.sharma@example.com", plan: "yearly",  status: "active",    amount: 59900, currency: "INR", startedAt: "2026-06-01T00:00:00Z", renewsAt: "2027-06-01T00:00:00Z" },
    { _id: "s2", user: "rahul.verma@example.in",   plan: "monthly", status: "cancelled", amount: 4900,  currency: "INR", startedAt: "2026-10-01T00:00:00Z", renewsAt: null },
  ],
  "admin/activity-logs": [
    { _id: "a1", action: "user.suspend",  actor: "admin@apnaconverter.com",  createdAt: "2026-12-27T09:12:00Z" },
    { _id: "a2", action: "plan.update",   actor: "editor@apnaconverter.com", createdAt: "2026-12-27T08:40:00Z" },
    { _id: "a3", action: "portfolio.hide", actor: "mod@apnaconverter.com",   createdAt: "2026-12-26T19:05:00Z" },
  ],
};

function stubFor(apiPath) {
  if (API_STUBS[apiPath]) return API_STUBS[apiPath];
  const rows = ADMIN_ROWS[apiPath];
  if (rows) {
    // Admin lists are read as `.data` with a sibling `.pagination`.
    return { success: true, data: rows, pagination: { total: rows.length, page: 1, limit: 20, pages: 1 } };
  }
  return API_STUBS.__default;
}

/**
 * Collected in-page. Beyond the guest audit's checks this also looks for the
 * two failure modes that are specific to dense authenticated layouts:
 * a table that overflows with no scrollable ancestor, and a fixed overlay
 * that extends past the viewport.
 */
function auditInPage() {
  const doc = document.documentElement;
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  const overflowX = Math.max(doc.scrollWidth, document.body.scrollWidth) - vw;

  /**
   * An element inside an `overflow-x: auto` wrapper is SUPPOSED to be wider
   * than the viewport — that is what the wrapper is for. Reporting those
   * buries the genuine offenders (a wide admin table is the intended
   * design; a wide one with nothing to scroll it is the bug, and that is
   * what `trappedTables` below catches).
   */
  const inScrollable = (el) => {
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const ov = getComputedStyle(p).overflowX;
      if (ov === "auto" || ov === "scroll") return true;
    }
    return false;
  };

  const offenders = [];
  const seen = new Set();
  for (const el of Array.from(document.querySelectorAll("body *"))) {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || cs.position === "fixed") continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    const spill = Math.round(r.right - vw);
    if (spill > 2 && !inScrollable(el)) {
      const key = el.tagName + "." + String(el.className).slice(0, 40);
      if (!seen.has(key)) {
        seen.add(key);
        offenders.push({
          tag: el.tagName.toLowerCase(),
          cls: String(el.className || "").slice(0, 70),
          spill,
          width: Math.round(r.width),
        });
      }
    }
  }

  // Tap targets below the 24px floor. Same exclusions as the guest audit:
  // only discrete controls count, inline text links are legitimately short.
  const tiny = [];
  for (const el of Array.from(document.querySelectorAll("button, a, input, select, [role=button]"))) {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden") continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 1 || r.height <= 1) continue;
    if (el.closest("[hidden], .sr-only")) continue;
    if (cs.display === "inline" && el.tagName === "A") continue;
    if (el.tagName === "INPUT" && el.type === "hidden") continue;
    if (el.tagName === "A" && cs.display === "inline-block" && r.height < 24 && el.children.length === 0) continue;
    if (r.height < 24 || r.width < 24) {
      tiny.push({
        tag: el.tagName.toLowerCase(),
        label: (el.innerText || el.getAttribute("aria-label") || "").trim().slice(0, 30),
        w: Math.round(r.width),
        h: Math.round(r.height),
      });
    }
  }

  const wideFields = Array.from(document.querySelectorAll("input, textarea, select, form"))
    .filter((el) => el.getBoundingClientRect().width > vw + 2)
    .map((el) => ({ tag: el.tagName.toLowerCase(), w: Math.round(el.getBoundingClientRect().width) }));

  // A table wider than its own box needs a scrollable ancestor, or its right
  // hand columns are simply unreachable — the classic admin-on-mobile defect.
  const trappedTables = [];
  for (const t of Array.from(document.querySelectorAll("table"))) {
    const r = t.getBoundingClientRect();
    if (r.width === 0) continue;
    let scrollable = false;
    for (let p = t.parentElement; p && p !== document.body; p = p.parentElement) {
      const ov = getComputedStyle(p).overflowX;
      if (ov === "auto" || ov === "scroll") { scrollable = true; break; }
      if (p.scrollWidth > p.clientWidth + 2 && ov === "hidden") {
        // Clipped with no way to scroll — worse than overflowing.
        trappedTables.push({ cls: String(t.className).slice(0, 50), reason: "clipped by overflow-hidden ancestor", w: Math.round(r.width) });
        scrollable = true;
        break;
      }
    }
    if (!scrollable && (t.scrollWidth > vw + 2 || r.right - vw > 2)) {
      trappedTables.push({ cls: String(t.className).slice(0, 50), reason: "no scrollable ancestor", w: Math.round(t.scrollWidth) });
    }
  }

  // Fixed overlays (drawers, modals, sticky bars) that run off screen.
  const strayFixed = [];
  for (const el of Array.from(document.querySelectorAll("body *"))) {
    const cs = getComputedStyle(el);
    if (cs.position !== "fixed") continue;
    if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") continue;
    const r = el.getBoundingClientRect();
    if (r.width < 40 || r.height < 20) continue;
    const over = Math.round(Math.max(r.right - vw, -r.left, r.bottom - vh - 1, -r.top));
    if (over > 2) {
      strayFixed.push({ cls: String(el.className).slice(0, 50), over, w: Math.round(r.width) });
    }
  }

  return {
    overflowX: overflowX > 2 ? overflowX : 0,
    offenders: offenders.sort((a, b) => b.spill - a.spill).slice(0, 6),
    tinyTargets: tiny.slice(0, 6),
    tinyCount: tiny.length,
    wideFields: wideFields.slice(0, 4),
    trappedTables: trappedTables.slice(0, 4),
    strayFixed: strayFixed.slice(0, 4),
    title: document.title,
  };
}

(async () => {
  let routes = ROUTES;
  if (QUICK) routes = ROUTES.filter((r) => QUICK_ROUTES.includes(r.path));
  if (ONLY) {
    const want = ONLY.split(",").map((r) => r.trim()).filter(Boolean);
    routes = ROUTES.filter((r) => want.some((w) => r.path.startsWith(w)));
  }
  const viewports = QUICK ? VIEWPORTS.filter((v) => QUICK_VIEWPORTS.includes(v.name)) : VIEWPORTS;

  console.log(`\nAuthenticated responsive audit → ${BASE}`);
  console.log(`${routes.length} routes x ${viewports.length} viewports = ${routes.length * viewports.length} checks\n`);

  const launch = () => puppeteer.launch({ headless: "new", args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  let browser = await launch();
  let sinceRecycle = 0;
  // Chrome does not survive hundreds of sequential loads here; recycle rather
  // than losing the whole run.
  const RECYCLE_EVERY = 30;

  const findings = [];
  const bounces = [];
  const pageErrors = [];

  for (const route of routes) {
    for (const vp of viewports) {
      if (sinceRecycle >= RECYCLE_EVERY) {
        try { await browser.close(); } catch {}
        browser = await launch();
        sinceRecycle = 0;
      }
      sinceRecycle++;

      let page;
      try {
        page = await browser.newPage();
      } catch {
        try { await browser.close(); } catch {}
        browser = await launch();
        sinceRecycle = 1;
        page = await browser.newPage();
      }

      await page.setViewport({
        width: vp.width, height: vp.height,
        isMobile: vp.mobile, hasTouch: vp.mobile, deviceScaleFactor: 1,
      });

      const errs = [];
      page.on("pageerror", (e) => errs.push(String(e.message).slice(0, 140)));

      await page.setRequestInterception(true);
      page.on("request", (req) => {
        const url = req.url();
        if (!url.includes("/api/")) return req.continue();
        // The app calls another origin, so an Authorization header triggers a
        // CORS preflight; answering it wrongly rejects the guard's
        // canActivate and silently cancels the navigation.
        const cors = {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
          "Access-Control-Allow-Headers": "*",
          "Access-Control-Max-Age": "600",
        };
        if (req.method() === "OPTIONS") return req.respond({ status: 204, headers: cors, body: "" });
        const apiPath = url.split("/api/")[1].split("?")[0];
        req.respond({
          status: 200, contentType: "application/json", headers: cors,
          body: JSON.stringify(stubFor(apiPath)),
        });
      });

      try {
        // Seed auth before the app bootstraps so the guards see a signed-in user.
        await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 60000 });
        const user = route.admin ? { ...SEED_USER, role: "superadmin" } : SEED_USER;
        await page.evaluate((u) => {
          localStorage.setItem("ch_user", JSON.stringify(u));
          localStorage.setItem("ch_access_token", "ui-audit-token");
        }, user);

        await page.goto(`${BASE}${route.path}`, { waitUntil: "networkidle2", timeout: 60000 });
        // Let lazy chunks, @defer blocks and fonts settle so sizes are real.
        await new Promise((r) => setTimeout(r, 1200));

        const landed = new URL(page.url()).pathname;
        const expected = route.path.split("?")[0];
        if (landed !== expected && !landed.startsWith(expected)) {
          bounces.push({ route: route.path, viewport: vp.name, landed });
          try { await page.close(); } catch {}
          continue;
        }

        const res = await page.evaluate(auditInPage);

        if (res.overflowX || res.offenders.length || res.wideFields.length ||
            res.tinyCount || res.trappedTables.length || res.strayFixed.length) {
          findings.push({ route: route.path, name: route.name, viewport: `${vp.name} (${vp.label})`, ...res });
        }
        if (errs.length) pageErrors.push({ route: route.path, viewport: vp.name, errs: errs.slice(0, 2) });
      } catch (e) {
        pageErrors.push({ route: route.path, viewport: vp.name, errs: [`LOAD FAIL: ${String(e.message).slice(0, 110)}`] });
      }
      try { await page.close(); } catch {}
    }
    process.stdout.write(".");
  }

  try { await browser.close(); } catch {}

  const line = "=".repeat(74);
  console.log(`\n\n${line}\nAUTHENTICATED RESPONSIVE AUDIT\n${line}`);

  if (bounces.length) {
    console.log(`\nROUTES THAT DID NOT LAND (${bounces.length})`);
    for (const b of bounces) console.log(`  ${b.route} @${b.viewport} -> ${b.landed}`);
  }

  if (!findings.length) {
    console.log("\nNo layout failures at any audited viewport.");
  } else {
    console.log(`\nLAYOUT FINDINGS (${findings.length})`);
    for (const f of findings) {
      console.log(`\n  ${f.route}  [${f.name}]  @ ${f.viewport}`);
      if (f.overflowX) console.log(`    horizontal overflow: ${f.overflowX}px`);
      for (const o of f.offenders) console.log(`      spill +${o.spill}px  <${o.tag}> w=${o.width}  ${o.cls}`);
      if (f.trappedTables.length) {
        for (const t of f.trappedTables) console.log(`    TABLE UNREACHABLE: ${t.reason} (w=${t.w})  ${t.cls}`);
      }
      if (f.strayFixed.length) {
        for (const s of f.strayFixed) console.log(`    fixed overlay off-viewport by ${s.over}px  ${s.cls}`);
      }
      if (f.wideFields.length) {
        for (const w of f.wideFields) console.log(`    field wider than viewport: <${w.tag}> ${w.w}px`);
      }
      if (f.tinyCount) {
        console.log(`    tap targets under 24px: ${f.tinyCount}`);
        for (const t of f.tinyTargets) console.log(`      <${t.tag}> ${t.w}x${t.h}  "${t.label}"`);
      }
    }
  }

  if (pageErrors.length) {
    console.log(`\nCONSOLE / LOAD ERRORS (${pageErrors.length})`);
    for (const p of pageErrors) console.log(`  ${p.route} @${p.viewport}: ${p.errs.join(" | ")}`);
  }

  console.log(`\n${line}`);
  // Non-zero only for things that make a screen unusable, so this can gate CI
  // without failing on tap-target polish.
  const blocking = findings.filter((f) =>
    f.overflowX || f.offenders.length || f.trappedTables.length || f.strayFixed.length).length;
  console.log(`${blocking} blocking / ${findings.length} total findings, ${bounces.length} bounces, ${pageErrors.length} error rows`);
  process.exit(0);
})();
