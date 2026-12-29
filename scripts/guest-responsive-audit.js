"use strict";

/**
 * Guest + responsive audit for the ApnaConverter frontend.
 *
 * Drives a logged-out browser across the public surface at every viewport in
 * the product spec and reports layout failures that a human would notice:
 * horizontal overflow, elements wider than the screen, unreachable tap
 * targets, and — critically — any page that bounces a guest to /login.
 *
 * Lives in the backend package because that is where puppeteer resolves.
 *
 *   node scripts/guest-responsive-audit.js [--base=http://localhost:4200] [--quick]
 */

const puppeteer = require("puppeteer");

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split("=").slice(1).join("=") : fallback;
};
const BASE = arg("base", "http://localhost:4200").replace(/\/$/, "");
const QUICK = process.argv.includes("--quick");
const ONLY = arg("routes", "");

// Viewports named by the product spec.
const VIEWPORTS = [
  { name: "320",  width: 320,  height: 568,  mobile: true },
  { name: "375",  width: 375,  height: 812,  mobile: true },
  { name: "390",  width: 390,  height: 844,  mobile: true },
  { name: "430",  width: 430,  height: 932,  mobile: true },
  { name: "639",  width: 639,  height: 900,  mobile: true },
  { name: "768",  width: 768,  height: 1024, mobile: true },
  { name: "1024", width: 1024, height: 768,  mobile: false },
  { name: "1280", width: 1280, height: 800,  mobile: false },
  { name: "1440", width: 1440, height: 900,  mobile: false },
  { name: "1920", width: 1920, height: 1080, mobile: false },
];

// Every route a guest is entitled to reach without an account.
const GUEST_ROUTES = [
  "/", "/tools", "/pricing", "/about", "/contact", "/privacy-policy", "/terms", "/refund-policy",
  "/resume-templates", "/resume-examples", "/resume-builder", "/biodata-maker",
  "/ats-resume-checker", "/fresher-resume-builder", "/marriage-biodata-maker", "/government-resume-builder",
  "/background-remover", "/image-to-pdf", "/pdf-to-word", "/word-to-pdf", "/compress",
  "/image-editor", "/pdf-editor", "/text-to-pdf", "/pdf-to-jpg", "/ocr", "/sign-pdf",
  "/watermark-pdf", "/organize-pdf", "/protect-pdf", "/unlock-pdf", "/compare-pdfs",
  "/login", "/register",
];

const QUICK_ROUTES = ["/", "/tools", "/resume-builder", "/background-remover", "/image-to-pdf"];
const QUICK_VIEWPORTS = ["320", "375", "768", "1280", "1920"];

/** Collected in-page: the layout facts we care about. */
function auditInPage() {
  const doc = document.documentElement;
  const vw = window.innerWidth;

  const overflowX = Math.max(doc.scrollWidth, document.body.scrollWidth) - vw;

  const offenders = [];
  const seen = new Set();
  for (const el of Array.from(document.querySelectorAll("body *"))) {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || cs.position === "fixed") continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    // Something sticking out past the right edge by a real margin.
    const spill = Math.round(r.right - vw);
    if (spill > 2) {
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

  // Tap targets smaller than the 24px floor.
  // Only discrete *controls* count. An inline text link inside a paragraph or
  // a footer column is legitimately ~17px tall — flagging those buries the
  // real offenders (icon buttons, carousel dots, tight checkboxes) in noise.
  const tiny = [];
  for (const el of Array.from(document.querySelectorAll("button, a, input, select, [role=button]"))) {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden") continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 1 || r.height <= 1) continue;           // sr-only / clipped
    if (el.closest("[hidden], .sr-only")) continue;
    if (cs.display === "inline" && el.tagName === "A") continue; // inline text link
    if (el.tagName === "INPUT" && el.type === "hidden") continue;
    // A control that wraps only text and flows inline is a text link too.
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

  // Inputs/forms wider than the viewport.
  const wideFields = Array.from(document.querySelectorAll("input, textarea, select, form"))
    .filter((el) => el.getBoundingClientRect().width > vw + 2)
    .map((el) => ({ tag: el.tagName.toLowerCase(), w: Math.round(el.getBoundingClientRect().width) }));

  return {
    overflowX: overflowX > 2 ? overflowX : 0,
    offenders: offenders.sort((a, b) => b.spill - a.spill).slice(0, 6),
    tinyTargets: tiny.slice(0, 6),
    tinyCount: tiny.length,
    wideFields: wideFields.slice(0, 4),
    title: document.title,
  };
}

(async () => {
  let routes = QUICK ? QUICK_ROUTES : GUEST_ROUTES;
  if (ONLY) routes = ONLY.split(",").map((r) => r.trim()).filter(Boolean);
  const viewports = QUICK ? VIEWPORTS.filter((v) => QUICK_VIEWPORTS.includes(v.name)) : VIEWPORTS;

  console.log(`\nGuest + responsive audit → ${BASE}`);
  console.log(`${routes.length} routes × ${viewports.length} viewports = ${routes.length * viewports.length} checks\n`);

  const launch = () => puppeteer.launch({ headless: "new", args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  let browser = await launch();
  let sinceRecycle = 0;
  // A single Chrome instance does not survive hundreds of sequential page
  // loads here, so recycle it periodically rather than losing the whole run.
  const RECYCLE_EVERY = 40;
  const findings = [];
  const loginBounces = [];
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
      // Guaranteed logged-out: no token, no cached user.
      await page.setViewport({
        width: vp.width,
        height: vp.height,
        isMobile: vp.mobile,
        hasTouch: vp.mobile,
        deviceScaleFactor: 1,
      });
      await page.evaluateOnNewDocument(() => {
        try { localStorage.clear(); sessionStorage.clear(); } catch {}
      });

      const errs = [];
      page.on("pageerror", (e) => errs.push(String(e.message).slice(0, 120)));

      try {
        await page.goto(`${BASE}${route}`, { waitUntil: "networkidle2", timeout: 45000 });
        // Let lazy chunks and fonts settle so measurements are real.
        await new Promise((r) => setTimeout(r, 600));

        const landed = new URL(page.url()).pathname;
        if (/^\/(login|register)/.test(landed) && !/^\/(login|register)/.test(route)) {
          loginBounces.push({ route, viewport: vp.name, landed });
          try { await page.close(); } catch {}
          continue;
        }

        const res = await page.evaluate(auditInPage);

        if (res.overflowX || res.wideFields.length || res.tinyCount) {
          findings.push({ route, viewport: `${vp.name} (${vp.width}px)`, ...res });
        }
        if (errs.length) pageErrors.push({ route, viewport: vp.name, errs: errs.slice(0, 2) });
      } catch (e) {
        pageErrors.push({ route, viewport: vp.name, errs: [`LOAD FAIL: ${String(e.message).slice(0, 100)}`] });
      }
      try { await page.close(); } catch {}
    }
    process.stdout.write(".");
  }

  try { await browser.close(); } catch {}

  // ── Report ────────────────────────────────────────────────────────────────
  console.log("\n\n=========== GUEST ACCESS ===========");
  if (!loginBounces.length) {
    console.log("PASS — no guest route redirected to login/register.");
  } else {
    console.log(`FAIL — ${loginBounces.length} guest redirect(s) to auth:`);
    for (const b of loginBounces) console.log(`  ${b.route} @ ${b.viewport} → ${b.landed}`);
  }

  console.log("\n=========== RESPONSIVE LAYOUT ===========");
  const overflow = findings.filter((f) => f.overflowX);
  if (!overflow.length) {
    console.log("PASS — no horizontal page overflow at any tested viewport.");
  } else {
    console.log(`FAIL — horizontal overflow on ${overflow.length} route/viewport combos:\n`);
    for (const f of overflow) {
      console.log(`  ${f.route}  @ ${f.viewport}  overflow +${f.overflowX}px`);
      for (const o of f.offenders) {
        console.log(`      <${o.tag}> w=${o.width} spill=+${o.spill}  ${o.cls}`);
      }
    }
  }

  const wide = findings.filter((f) => f.wideFields.length);
  if (wide.length) {
    console.log(`\nForm fields wider than viewport (${wide.length}):`);
    for (const f of wide) console.log(`  ${f.route} @ ${f.viewport}: ${JSON.stringify(f.wideFields)}`);
  }

  const tiny = findings.filter((f) => f.tinyCount);
  if (tiny.length) {
    console.log(`\nTap targets under 24px (${tiny.length} route/viewport combos):`);
    for (const f of tiny.slice(0, 12)) {
      console.log(`  ${f.route} @ ${f.viewport}: ${f.tinyCount} — ${f.tinyTargets.map((t) => `${t.tag}"${t.label}" ${t.w}x${t.h}`).join("; ")}`);
    }
  }

  if (pageErrors.length) {
    console.log(`\n=========== PAGE / CONSOLE ERRORS (${pageErrors.length}) ===========`);
    for (const p of pageErrors.slice(0, 15)) console.log(`  ${p.route} @ ${p.viewport}: ${p.errs.join(" | ")}`);
  }

  const hardFail = loginBounces.length || overflow.length;
  console.log(`\n${hardFail ? "AUDIT FAILED" : "AUDIT PASSED"}\n`);
  process.exit(hardFail ? 1 : 0);
})();
