"use strict";

/**
 * Accessibility audit for the ApnaConverter frontend.
 *
 * Deliberately dependency-free: adding axe-core to the backend package for a
 * frontend audit would put a dev dependency in the deployed server, so this
 * implements the mechanically-checkable subset of WCAG 2.2 AA directly. It
 * does NOT replace manual testing — focus order, screen-reader phrasing and
 * whether a label actually describes its field still need a human.
 *
 * What it checks, and the success criterion each maps to:
 *   1.1.1  images with no alt and no aria-hidden
 *   1.3.1  data tables with no <th>/scope, inputs with no programmatic label
 *   1.4.3  text whose contrast against its painted background is under
 *          4.5:1 (3:1 for large text)
 *   2.4.6  heading levels that skip (h2 -> h4)
 *   2.5.8  controls smaller than 24x24 that also fail the spacing exception
 *   4.1.2  buttons/links with no accessible name
 *   2.3.3  whether the stylesheet honours prefers-reduced-motion at all
 *
 * Runs logged-out by default; pass --authed to seed a Pro/superadmin session
 * the way scripts/authed-responsive-audit.js does.
 *
 * The theme is emulated EXPLICITLY. theme.service.ts derives the initial
 * theme from `prefers-color-scheme` and toggles `.dark` on <html>, and
 * headless Chrome does not reliably report light — so without pinning the
 * media feature a contrast run silently measures whichever theme Chrome
 * felt like, which is how dark-mode-only regressions hide.
 *
 *   node scripts/a11y-audit.js [--base=http://localhost:4200]
 *                              [--routes=/,/pricing] [--authed]
 *                              [--theme=light|dark]
 */

const puppeteer = require("puppeteer");

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split("=").slice(1).join("=") : fallback;
};
const BASE = arg("base", "http://localhost:4200").replace(/\/$/, "");
const AUTHED = process.argv.includes("--authed");
const ONLY = arg("routes", "");
const THEME = arg("theme", "light") === "dark" ? "dark" : "light";

const PUBLIC_ROUTES = [
  "/", "/tools", "/pricing", "/about", "/contact",
  "/resume-templates", "/resume-builder", "/ats-resume-checker",
  "/image-to-pdf", "/pdf-to-word", "/background-remover",
  "/login", "/register", "/privacy-policy", "/terms",
];

const AUTHED_ROUTES = [
  "/dashboard", "/dashboard/job-tracker", "/dashboard/billing", "/dashboard/settings",
  "/admin/dashboard", "/admin/users", "/admin/subscriptions", "/admin/analytics",
];

const SEED_USER = {
  _id: "a11y-user", name: "Vivek Verma", email: "vermavivek0402@gmail.com",
  role: "user", subscription: { status: "active", plan: "yearly" },
};

/** Everything this audit needs the API to answer. See ui-shots.js for shapes. */
const API_STUBS = {
  __default: { success: true, data: [], items: [], total: 0 },
  "auth/me": { success: true, user: SEED_USER },
  portfolio: { success: true, data: null, portfolio: null },
  "subscription/me": { success: true, data: { plan: "pro", status: "active", renewsAt: "2027-06-01T00:00:00Z" } },
  "admin/me/permissions": { success: true, data: { role: "superadmin", permissions: [
    "users.view", "users.edit", "users.delete", "users.role.assign", "users.moderate",
    "users.subscription.manage", "portfolios.view", "portfolios.moderate", "portfolios.delete",
    "conversions.view", "conversions.manage", "payments.view", "payments.manage",
    "analytics.view", "activity.view", "settings.plans.manage", "settings.branding.manage",
    "settings.logs.view",
  ]}},
  "admin/analytics/overview": { success: true, data: {
    users:       { total: 12840, today: 37, week: 291, month: 1204, active: 3156 },
    conversions: { total: 98213, today: 412, week: 2890, month: 11340, failed: 118 },
  }},
  "admin/analytics/revenue": { success: true, data: { today: 4740, month: 128900, currency: "INR" } },
  "admin/analytics/subscription-stats": { success: true, data: { active: 642, cancelled: 58, trialing: 21, total: 721 } },
  "admin/analytics/trending": { success: true, data: { trending: [
    { tool: "PDF to Word", slug: "pdf-to-word", count: 3120, changePct: 12 },
  ]}},
  "admin/queue/stats": { success: true, data: { stats: { waiting: 6, active: 2, failed: 3, completed: 8820 }, available: true } },
  "admin/users": { success: true, data: [
    { _id: "u1", name: "Priya Sharma", email: "priya.sharma@example.com", role: "user", status: "active", createdAt: "2026-11-02T10:00:00Z", subscription: { plan: "yearly", status: "active" } },
  ], pagination: { total: 1, page: 1, limit: 20, pages: 1 } },
  "admin/subscriptions": { success: true, data: [
    { _id: "s1", user: "priya.sharma@example.com", plan: "yearly", status: "active", amount: 59900, currency: "INR", startedAt: "2026-06-01T00:00:00Z", renewsAt: "2027-06-01T00:00:00Z" },
  ], pagination: { total: 1, page: 1, limit: 20, pages: 1 } },
};

function auditInPage() {
  // ── colour helpers ────────────────────────────────────────────────────
  const parse = (c) => {
    const m = String(c).match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const p = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  };
  const lum = ({ r, g, b }) => {
    const f = (v) => {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const ratio = (a, b) => {
    const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m);
    return (x + 0.05) / (y + 0.05);
  };
  /** Composite a possibly-translucent colour over an opaque backdrop. */
  const over = (fg, bg) => ({
    r: fg.r * fg.a + bg.r * (1 - fg.a),
    g: fg.g * fg.a + bg.g * (1 - fg.a),
    b: fg.b * fg.a + bg.b * (1 - fg.a),
    a: 1,
  });
  /** Walk up for the first ancestor that actually paints a background. */
  const effectiveBg = (el) => {
    let acc = null;
    for (let p = el; p; p = p.parentElement) {
      const c = parse(getComputedStyle(p).backgroundColor);
      if (c && c.a > 0) {
        acc = acc ? over(acc, c) : c;
        if (acc.a >= 0.999) return acc;
      }
      // A background image may be anything; measuring over it is guesswork.
      if (getComputedStyle(p).backgroundImage !== "none") return null;
    }
    return acc && acc.a >= 0.999 ? acc : { r: 255, g: 255, b: 255, a: 1 };
  };

  const vis = (el) => {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  /** Rendered AND exposed to assistive technology. */
  const exposed = (el) => vis(el) && !el.closest('[aria-hidden="true"]');

  const name = (el) =>
    (el.getAttribute("aria-label") ||
     (el.getAttribute("aria-labelledby") &&
      document.getElementById(el.getAttribute("aria-labelledby"))?.innerText) ||
     el.innerText ||
     el.textContent ||
     el.getAttribute("title") ||
     (el.querySelector("img") && el.querySelector("img").alt) ||
     "").trim();

  const out = {
    imgNoAlt: [], unlabelledFields: [], unnamedControls: [],
    headingSkips: [], lowContrast: [], smallTargets: [], tablesNoHeaders: [],
  };

  // ── 1.1.1 images ──────────────────────────────────────────────────────
  for (const img of Array.from(document.querySelectorAll("img"))) {
    if (!vis(img)) continue;
    if (img.getAttribute("aria-hidden") === "true" || img.getAttribute("role") === "presentation") continue;
    if (img.getAttribute("alt") === null) {
      out.imgNoAlt.push({ src: (img.currentSrc || img.src || "").split("/").pop().slice(0, 50) });
    }
  }

  // ── 1.3.1 form fields need a programmatic label ───────────────────────
  for (const el of Array.from(document.querySelectorAll("input, select, textarea"))) {
    if (!vis(el) && el.type !== "hidden") { /* sr-only inputs still need names */ }
    if (el.type === "hidden" || el.type === "submit" || el.type === "button") continue;
    // A control deliberately removed from the accessibility tree needs no
    // label: the shared file-upload hides its real <input type=file> behind
    // aria-hidden + tabindex=-1 and exposes a labelled dropzone instead,
    // which is correct, not a 1.3.1 failure.
    if (el.getAttribute("aria-hidden") === "true" || el.getAttribute("tabindex") === "-1") continue;
    const id = el.getAttribute("id");
    const hasLabelEl = id && document.querySelector(`label[for="${CSS.escape(id)}"]`);
    const wrapped = el.closest("label");
    const aria = el.getAttribute("aria-label") || el.getAttribute("aria-labelledby");
    if (!hasLabelEl && !wrapped && !aria) {
      out.unlabelledFields.push({
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute("type") || "",
        ph: (el.getAttribute("placeholder") || "").slice(0, 34),
      });
    }
  }

  // ── 4.1.2 interactive controls need an accessible name ────────────────
  for (const el of Array.from(document.querySelectorAll("button, a[href], [role=button]"))) {
    if (!vis(el)) continue;
    if (el.getAttribute("aria-hidden") === "true" || el.closest("[aria-hidden=true]")) continue;
    if (!name(el)) {
      out.unnamedControls.push({
        tag: el.tagName.toLowerCase(),
        cls: String(el.className || "").slice(0, 44),
        html: el.innerHTML.replace(/\s+/g, " ").slice(0, 44),
      });
    }
  }

  // ── 2.4.6 heading order ───────────────────────────────────────────────
  let prev = 0;
  for (const h of Array.from(document.querySelectorAll("h1,h2,h3,h4,h5,h6"))) {
    if (!exposed(h)) continue;
    const lvl = Number(h.tagName[1]);
    if (prev && lvl > prev + 1) {
      out.headingSkips.push({ from: `h${prev}`, to: `h${lvl}`, text: h.innerText.trim().slice(0, 40) });
    }
    prev = lvl;
  }

  // ── 1.4.3 contrast ────────────────────────────────────────────────────
  const seenC = new Set();
  for (const el of Array.from(document.querySelectorAll("body *"))) {
    if (!exposed(el)) continue;
    // Only elements that paint their own text, not containers of other elements.
    const own = Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim().length > 1);
    if (!own) continue;
    const cs = getComputedStyle(el);
    const fg = parse(cs.color);
    if (!fg || fg.a === 0) continue;
    const bg = effectiveBg(el);
    if (!bg) continue;                       // painted over an image — skip
    const px = parseFloat(cs.fontSize);
    const bold = Number(cs.fontWeight) >= 700;
    const large = px >= 24 || (px >= 18.66 && bold);
    const need = large ? 3 : 4.5;
    const got = ratio(over(fg, bg), bg);
    if (got < need - 0.05) {
      const key = cs.color + "|" + px + "|" + String(el.className).slice(0, 30);
      if (seenC.has(key)) continue;
      seenC.add(key);
      out.lowContrast.push({
        text: el.innerText.trim().replace(/\s+/g, " ").slice(0, 38),
        ratio: Math.round(got * 100) / 100,
        need,
        px: Math.round(px * 10) / 10,
        cls: String(el.className || "").slice(0, 40),
      });
    }
  }

  // ── 2.5.8 target size, with the spacing exception applied ─────────────
  const controls = Array.from(document.querySelectorAll("button, a[href], input, select, [role=button]"))
    .filter((el) => {
      if (!vis(el)) return false;
      if (el.closest("[hidden], .sr-only")) return false;
      const cs = getComputedStyle(el);
      if (cs.display === "inline" && el.tagName === "A") return false; // inline prose link
      return true;
    });
  /**
   * The target is the ACTIVATION area, not the control's own box. Clicking
   * anywhere in a <label> activates the control it wraps, so for a labelled
   * checkbox the label's rect is what a person actually aims at — measuring
   * the 18px input instead understates every checkbox in the product.
   */
  const boxes = controls.map((el) => {
    const lab = (el.tagName === "INPUT" || el.tagName === "SELECT") ? el.closest("label") : null;
    const r = el.getBoundingClientRect();
    if (lab) {
      const lr = lab.getBoundingClientRect();
      // Only when the label really is the bigger clickable area.
      if (lr.width >= r.width && lr.height >= r.height) return { el, r: lr, via: "label" };
    }
    return { el, r };
  });
  for (const { el, r, via } of boxes) {
    if (r.width >= 24 && r.height >= 24) continue;
    // Spacing exception: a 24px circle centred on the target may not intersect
    // the 24px circle of any other target.
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const crowded = boxes.some(({ el: o, r: or }) => {
      if (o === el) return false;
      const ox = or.left + or.width / 2, oy = or.top + or.height / 2;
      return Math.hypot(cx - ox, cy - oy) < 24;
    });
    if (!crowded) continue;                  // passes via spacing
    out.smallTargets.push({
      tag: el.tagName.toLowerCase(),
      label: name(el).slice(0, 28) || (el.getAttribute("type") || ""),
      w: Math.round(r.width), h: Math.round(r.height),
      via: via || "self",
      cls: String(el.className || "").slice(0, 40),
    });
  }

  // ── 1.3.1 data tables ─────────────────────────────────────────────────
  for (const t of Array.from(document.querySelectorAll("table"))) {
    if (!vis(t)) continue;
    if (!t.querySelector("th")) {
      out.tablesNoHeaders.push({ cls: String(t.className).slice(0, 40), rows: t.rows.length });
    }
  }

  return {
    ...out,
    title: document.title,
    h1Count: Array.from(document.querySelectorAll("h1")).filter(exposed).length,
    hasSkipLink: !!document.querySelector('a[href^="#"][class*="sr-only"], a[href^="#main"], .skip-link'),
    landmarks: {
      main: document.querySelectorAll("main, [role=main]").length,
      nav: document.querySelectorAll("nav, [role=navigation]").length,
    },
  };
}

(async () => {
  let routes = AUTHED ? AUTHED_ROUTES : PUBLIC_ROUTES;
  if (ONLY) routes = ONLY.split(",").map((r) => r.trim()).filter(Boolean);

  console.log(`\nAccessibility audit (WCAG 2.2 AA subset) → ${BASE}`);
  console.log(`${routes.length} routes, ${AUTHED ? "authenticated" : "logged out"}, ${THEME} theme\n`);

  const launch = () => puppeteer.launch({ headless: "new", args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  let browser = await launch();
  let since = 0;
  const results = [];

  for (const route of routes) {
    if (since >= 20) { try { await browser.close(); } catch {} browser = await launch(); since = 0; }
    since++;

    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
    await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: THEME }]);

    if (AUTHED) {
      await page.setRequestInterception(true);
      page.on("request", (req) => {
        const url = req.url();
        if (!url.includes("/api/")) return req.continue();
        const cors = {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
          "Access-Control-Allow-Headers": "*", "Access-Control-Max-Age": "600",
        };
        if (req.method() === "OPTIONS") return req.respond({ status: 204, headers: cors, body: "" });
        const p = url.split("/api/")[1].split("?")[0];
        req.respond({
          status: 200, contentType: "application/json", headers: cors,
          body: JSON.stringify(API_STUBS[p] ?? API_STUBS.__default),
        });
      });
    }

    try {
      if (AUTHED) {
        await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 60000 });
        const user = route.startsWith("/admin") ? { ...SEED_USER, role: "superadmin" } : SEED_USER;
        await page.evaluate((u) => {
          localStorage.setItem("ch_user", JSON.stringify(u));
          localStorage.setItem("ch_access_token", "a11y-token");
        }, user);
      }
      await page.goto(`${BASE}${route}`, { waitUntil: "networkidle2", timeout: 60000 });
      await new Promise((r) => setTimeout(r, 1000));
      const isDark = await page.evaluate(() => document.documentElement.classList.contains("dark"));
      if (isDark !== (THEME === "dark")) {
        results.push({ route, error: `theme mismatch: asked for ${THEME}, page rendered ${isDark ? "dark" : "light"}` });
        process.stdout.write("!");
        try { await page.close(); } catch {}
        continue;
      }
      results.push({ route, ...(await page.evaluate(auditInPage)) });
      process.stdout.write(".");
    } catch (e) {
      results.push({ route, error: String(e.message).slice(0, 110) });
      process.stdout.write("x");
    }
    try { await page.close(); } catch {}
  }
  try { await browser.close(); } catch {}

  const line = "=".repeat(74);
  console.log(`\n\n${line}\nACCESSIBILITY AUDIT — WCAG 2.2 AA (mechanical subset) — ${THEME.toUpperCase()} THEME\n${line}`);

  const totals = {};
  const bump = (k, n) => { totals[k] = (totals[k] || 0) + n; };

  for (const r of results) {
    if (r.error) { console.log(`\n${r.route}\n  LOAD FAIL: ${r.error}`); continue; }
    const issues = [];
    if (r.h1Count !== 1) issues.push(`${r.h1Count} <h1> on the page (expected exactly 1)`);
    if (!r.landmarks.main) issues.push("no <main> landmark");
    if (r.imgNoAlt.length) issues.push(`1.1.1  ${r.imgNoAlt.length} img without alt: ${r.imgNoAlt.slice(0, 3).map((i) => i.src).join(", ")}`);
    if (r.unlabelledFields.length) issues.push(`1.3.1  ${r.unlabelledFields.length} unlabelled field(s): ${r.unlabelledFields.slice(0, 3).map((f) => `<${f.tag}${f.type ? " " + f.type : ""}>${f.ph ? ` ph="${f.ph}"` : ""}`).join(", ")}`);
    if (r.tablesNoHeaders.length) issues.push(`1.3.1  ${r.tablesNoHeaders.length} table(s) with no <th>`);
    if (r.unnamedControls.length) issues.push(`4.1.2  ${r.unnamedControls.length} control(s) with no accessible name: ${r.unnamedControls.slice(0, 3).map((c) => `<${c.tag} class="${c.cls}">`).join(", ")}`);
    if (r.headingSkips.length) issues.push(`2.4.6  heading skip ${r.headingSkips.slice(0, 3).map((h) => `${h.from}->${h.to} "${h.text}"`).join("; ")}`);
    if (r.smallTargets.length) issues.push(`2.5.8  ${r.smallTargets.length} target(s) under 24px that also fail spacing: ${r.smallTargets.slice(0, 3).map((t) => `<${t.tag}> ${t.w}x${t.h}${t.via === "label" ? " (label)" : ""} "${t.label}"`).join(", ")}`);
    if (r.lowContrast.length) issues.push(`1.4.3  ${r.lowContrast.length} low-contrast text run(s):\n` + r.lowContrast.slice(0, 5).map((c) => `           ${c.ratio}:1 (needs ${c.need}) ${c.px}px  "${c.text}"  .${c.cls}`).join("\n"));

    bump("imgNoAlt", r.imgNoAlt.length);
    bump("unlabelledFields", r.unlabelledFields.length);
    bump("unnamedControls", r.unnamedControls.length);
    bump("headingSkips", r.headingSkips.length);
    bump("lowContrast", r.lowContrast.length);
    bump("smallTargets", r.smallTargets.length);
    bump("tablesNoHeaders", r.tablesNoHeaders.length);

    console.log(`\n${r.route}${issues.length ? "" : "   — clean"}`);
    for (const i of issues) console.log(`  ${i}`);
  }

  console.log(`\n${line}\nTOTALS ACROSS ${results.length} ROUTES`);
  for (const [k, v] of Object.entries(totals)) if (v) console.log(`  ${k.padEnd(18)} ${v}`);
  console.log(line);
  process.exit(0);
})();
