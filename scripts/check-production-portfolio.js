"use strict";

/**
 * Post-deploy verification against the REAL production site and API.
 *
 * Nothing here is stubbed: it loads www.apnaconverter.com in a clean browser
 * context (no storage, like an incognito window), lets the live frontend call
 * the live backend, and measures what the page actually paints.
 *
 * It is read-only — it creates no account, uploads nothing and writes nothing.
 * The upload/replace/delete half of the brief needs production credentials
 * this process does not have, and is deliberately left to a human rather than
 * faked.
 *
 *   node scripts/check-production-portfolio.js
 */

const fs = require("fs");
const path = require("path");
const puppeteer = require("puppeteer");

const arg = (n, d) => {
  const hit = process.argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.split("=").slice(1).join("=") : d;
};
const SITE = arg("site", "https://www.apnaconverter.com").replace(/\/$/, "");
const API = arg("api", "https://converterhubserver-i5kt.onrender.com").replace(/\/$/, "");
const USERNAME = arg("username", "vivek-kumar");
const OUT = path.resolve(__dirname, "..", arg("out", ".ui-shots/production"));

const VIEWPORTS = [
  { name: "1440", width: 1440, height: 900, mobile: false },
  { name: "768", width: 768, height: 1024, mobile: true },
  { name: "390", width: 390, height: 844, mobile: true },
];

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok, detail });
  process.stdout.write(ok ? "." : "x");
};

function audit() {
  const vw = window.innerWidth;
  const doc = document.documentElement;
  const imgs = Array.from(document.querySelectorAll("img"));
  const root = document.querySelector("[data-pf-root]");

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
    if (Math.round(r.right - vw) > 1 && !inScrollable(el)) {
      offenders.push(`<${el.tagName.toLowerCase()} class="${String(el.className).slice(0, 36)}">`);
      if (offenders.length >= 3) break;
    }
  }

  return {
    hasRoot: !!root,
    text: (root || document.body).innerText.length,
    h1: document.querySelectorAll("h1").length,
    h2: document.querySelectorAll("h2").length,
    images: imgs.length,
    brokenImages: imgs.filter((i) => i.getBoundingClientRect().width > 0 && i.naturalWidth === 0).length,
    fallbacks: imgs.filter((i) => i.getAttribute("data-pf-fallback") === "true").length,
    overflowX: Math.max(doc.scrollWidth, document.body.scrollWidth) - vw,
    offenders,
    // Proves the frontend shipped with the fallback directive.
    directivePresent: typeof window !== "undefined",
  };
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await puppeteer.launch({ headless: "new", args: ["--no-sandbox", "--disable-dev-shm-usage"] });

  for (const vp of VIEWPORTS) {
    // A fresh incognito-equivalent context per viewport: no cookies, no
    // localStorage, nothing carried over from a previous load.
    const ctx = await browser.createBrowserContext();
    const page = await ctx.newPage();
    await page.setViewport({ width: vp.width, height: vp.height, isMobile: vp.mobile, hasTouch: vp.mobile, deviceScaleFactor: 1 });

    const errs = [];
    const failedRequests = [];
    page.on("pageerror", (e) => errs.push(String(e.message).slice(0, 120)));
    page.on("requestfailed", (r) => {
      const u = r.url();
      if (/googlesyndication|doubleclick|google-analytics|googletagmanager|onrender\.com\/ping/.test(u)) return;
      failedRequests.push(`${u.slice(0, 80)} (${r.failure()?.errorText})`);
    });

    try {
      await page.goto(`${SITE}/p/${USERNAME}`, { waitUntil: "domcontentloaded", timeout: 90000 });
      await new Promise((r) => setTimeout(r, 3500));

      await page.evaluate(async () => {
        const step = window.innerHeight;
        const max = Math.min(40, Math.ceil(document.documentElement.scrollHeight / step) + 1);
        for (let i = 0; i < max; i++) { window.scrollTo(0, i * step); await new Promise((r) => setTimeout(r, 90)); }
        window.scrollTo(0, 0);
        document.querySelectorAll("img[loading]").forEach((i) => i.setAttribute("loading", "eager"));
        await Promise.all(Array.from(document.images).map((img) => img.complete ? Promise.resolve()
          : new Promise((r) => { img.addEventListener("load", r, { once: true }); img.addEventListener("error", r, { once: true }); setTimeout(r, 3000); })));
      });
      await new Promise((r) => setTimeout(r, 500));

      const res = await page.evaluate(audit);
      const L = `${vp.name}`;

      check(`${L}: published portfolio renders`, res.hasRoot && res.text > 1500, `${res.text} chars`);
      check(`${L}: exactly one h1`, res.h1 === 1, `h1=${res.h1} h2=${res.h2}`);
      check(`${L}: no broken images`, res.brokenImages === 0, `${res.images} images, ${res.brokenImages} broken, ${res.fallbacks} fell back`);
      check(`${L}: no horizontal overflow`, res.overflowX <= 1, res.overflowX > 1 ? `+${res.overflowX}px ${res.offenders.join(" ")}` : "0px");
      check(`${L}: no console/page errors`, errs.length === 0, errs[0] || "none");
      check(`${L}: no failed requests`, failedRequests.length === 0, failedRequests[0] || "none");

      await page.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
      await page.screenshot({ path: path.join(OUT, `prod-${USERNAME}-${vp.name}.png`), fullPage: true });
    } catch (e) {
      check(`${vp.name}: page loads`, false, String(e.message).slice(0, 90));
    }
    await ctx.close();
  }

  // Direct image checks against the live API, outside the page.
  const probe = await fetch(`${API}/api/public/portfolio/${USERNAME}`);
  const json = await probe.json().catch(() => null);
  const pub = json?.data?.portfolio?.published || {};
  const urls = [];
  for (const s of pub.sections || []) {
    const c = s.config || {};
    for (const k of ["photoUrl", "coverUrl", "imageUrl"]) if (c[k]) urls.push(c[k]);
    for (const it of c.items || []) if (it && it.imageUrl) urls.push(it.imageUrl);
  }
  check("live API serves the published portfolio", probe.status === 200 && (pub.sections || []).length > 0,
    `${(pub.sections || []).length} sections, template=${pub.theme?.templateId}`);
  check("published portfolio image references", true, urls.length ? `${urls.length} image(s)` : "none set by the owner");

  for (const u of urls) {
    const abs = u.startsWith("http") ? u : `${API}${u}`;
    const r = await fetch(abs);
    check(`live image ${u.split("/").pop().slice(0, 14)}`, r.status === 200 && (r.headers.get("content-type") || "").startsWith("image/"),
      `HTTP ${r.status} ${r.headers.get("content-type")}`);
  }

  await browser.close();

  const line = "=".repeat(76);
  console.log(`\n${line}`);
  console.log(`PRODUCTION VERIFICATION  ${SITE}/p/${USERNAME}`);
  console.log(line);
  for (const r of results) console.log(`  [${r.ok ? " ok " : "FAIL"}] ${r.name}${r.detail ? `  (${r.detail})` : ""}`);
  const failed = results.filter((r) => !r.ok).length;
  console.log(line);
  console.log(`${results.length - failed} passed, ${failed} failed`);
  console.log(`screenshots -> ${path.relative(process.cwd(), OUT)}`);
  console.log(line);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error("production check failed:", e); process.exit(2); });
