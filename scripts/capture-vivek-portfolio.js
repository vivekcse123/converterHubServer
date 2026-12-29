"use strict";

/**
 * Renders Vivek Kumar's portfolio and captures it at every required width.
 *
 * The content is imported from `seed-vivek-portfolio.js`, so these captures
 * show exactly what that script writes — not a parallel copy that can drift.
 * The API is stubbed, so this renders the portfolio WITHOUT writing anything
 * to the database: the live page at /p/vivek-kumar is untouched.
 *
 *   node scripts/capture-vivek-portfolio.js [--base=http://localhost:4410]
 *                                           [--out=.ui-shots/vivek-portfolio]
 */

const fs = require("fs");
const path = require("path");
const puppeteer = require("puppeteer");
const { SECTIONS, THEME, IDENTITY } = require("./seed-vivek-portfolio");

const arg = (n, d) => {
  const hit = process.argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.split("=").slice(1).join("=") : d;
};
const BASE = arg("base", "http://localhost:4410").replace(/\/$/, "");
const OUT = path.resolve(__dirname, "..", arg("out", ".ui-shots/vivek-portfolio"));

const VIEWPORTS = [
  { name: "1440", width: 1440, height: 900, mobile: false },
  { name: "1280", width: 1280, height: 900, mobile: false },
  { name: "1024", width: 1024, height: 768, mobile: false },
  { name: "768", width: 768, height: 1024, mobile: true },
  { name: "430", width: 430, height: 932, mobile: true },
  { name: "390", width: 390, height: 844, mobile: true },
];

const BLOB = Object.assign({}, IDENTITY, {
  sections: SECTIONS.map((s, i) => Object.assign({}, s, { order: i })),
  theme: THEME,
});

const DOC = {
  _id: "vivek-doc", userId: "vivek-user", username: IDENTITY.username,
  isPublic: true, status: "published", views: 0,
  publishedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  draft: BLOB, published: BLOB, theme: THEME, sections: BLOB.sections,
};

function audit() {
  const vw = window.innerWidth;
  const doc = document.documentElement;
  const overflowX = Math.max(doc.scrollWidth, document.body.scrollWidth) - vw;

  const inScrollable = (el) => {
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const ov = getComputedStyle(p).overflowX;
      if (ov === "auto" || ov === "scroll" || ov === "hidden") return true;
    }
    return false;
  };
  const offenders = [];
  for (const el of Array.from(document.querySelectorAll("body *"))) {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden") continue;
    const r = el.getBoundingClientRect();
    if (!r.width && !r.height) continue;
    const past = Math.round(r.right - vw);
    if (past > 1 && !inScrollable(el)) {
      offenders.push(`<${el.tagName.toLowerCase()} class="${String(el.className).slice(0, 48)}"> +${past}px`);
      if (offenders.length >= 4) break;
    }
  }

  const root = document.querySelector("[data-pf-root]") || document.body;
  return {
    overflowX: overflowX > 1 ? overflowX : 0,
    offenders,
    textLength: (root.innerText || "").length,
    h1: document.querySelectorAll("h1").length,
    headings: document.querySelectorAll("h2").length,
    links: document.querySelectorAll("a[href]").length,
    imagesNoAlt: Array.from(document.querySelectorAll("img")).filter((i) => !i.hasAttribute("alt")).length,
  };
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await puppeteer.launch({ headless: "new", args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  const problems = [];
  const rows = [];

  for (const vp of VIEWPORTS) {
    const page = await browser.newPage();
    await page.setViewport({ width: vp.width, height: vp.height, isMobile: vp.mobile, hasTouch: vp.mobile, deviceScaleFactor: 1 });

    const errs = [];
    page.on("pageerror", (e) => errs.push(String(e.message).slice(0, 120)));

    await page.setRequestInterception(true);
    page.on("request", (req) => {
      const url = req.url();
      if (!url.includes("/api/")) return req.continue();
      const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "GET,POST,OPTIONS" };
      if (req.method() === "OPTIONS") return req.respond({ status: 204, headers: cors, body: "" });
      const apiPath = url.split("/api/")[1].split("?")[0];
      const body = apiPath.startsWith("public/portfolio/")
        ? { success: true, data: { portfolio: DOC } }
        : { success: true, data: {} };
      req.respond({ status: 200, contentType: "application/json", headers: cors, body: JSON.stringify(body) });
    });

    try {
      await page.goto(`${BASE}/p/${IDENTITY.username}`, { waitUntil: "domcontentloaded", timeout: 60000 });
      await new Promise((r) => setTimeout(r, 1800));
      const res = await page.evaluate(audit);
      rows.push({ vp: vp.name, ...res });

      await page.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
      await page.screenshot({ path: path.join(OUT, `vivek-${vp.name}-full.png`), fullPage: true });
      await page.screenshot({ path: path.join(OUT, `vivek-${vp.name}-fold.png`) });

      if (res.overflowX) problems.push(`${vp.name}: horizontal overflow ${res.overflowX}px`);
      for (const o of res.offenders) problems.push(`${vp.name}: ${o}`);
      if (res.imagesNoAlt) problems.push(`${vp.name}: ${res.imagesNoAlt} img without alt`);
      if (res.h1 !== 1) problems.push(`${vp.name}: ${res.h1} <h1> (expected exactly 1)`);
      if (res.textLength < 2000) problems.push(`${vp.name}: only ${res.textLength} chars rendered — thin render`);
      if (errs.length) problems.push(`${vp.name}: runtime error — ${errs[0]}`);
    } catch (e) {
      problems.push(`${vp.name}: LOAD FAIL ${String(e.message).slice(0, 90)}`);
    }
    await page.close();
    process.stdout.write(".");
  }
  await browser.close();

  const line = "=".repeat(74);
  console.log(`\n${line}`);
  console.log(`VIVEK KUMAR PORTFOLIO — ${THEME.templateId} / ${THEME.mode}`);
  console.log(line);
  for (const r of rows) {
    console.log(`  ${r.vp.padEnd(5)} overflowX=${r.overflowX}  h1=${r.h1}  h2=${r.headings}  links=${r.links}  text=${r.textLength} chars`);
  }
  console.log(line);
  if (problems.length) {
    console.log(`PROBLEMS (${problems.length}):`);
    for (const p of problems) console.log(`  - ${p}`);
  } else {
    console.log("PASS — no overflow, no runtime errors, one h1, full content at every width.");
  }
  console.log(`screenshots -> ${path.relative(process.cwd(), OUT)}`);
  console.log(line);
  process.exitCode = problems.length ? 1 : 0;
})().catch((e) => { console.error("capture failed:", e); process.exit(2); });
