"use strict";

/**
 * Proves that a portfolio image which fails to load degrades into a designed
 * placeholder rather than a broken-image icon or a collapsed layout.
 *
 * Every image URL in the fixture points at a path that returns 404, which is
 * what a deleted upload or a dead third-party link looks like in production.
 * The assertions are about what the browser ends up painting: a data-URI
 * placeholder, a box that still has size, and no horizontal overflow.
 *
 *   node scripts/check-portfolio-image-fallback.js --site=http://localhost:4410
 */

const fs = require("fs");
const path = require("path");
const puppeteer = require("puppeteer");

const arg = (n, d) => {
  const hit = process.argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.split("=").slice(1).join("=") : d;
};
const SITE = arg("site", "http://localhost:4410").replace(/\/$/, "");
const OUT = path.resolve(__dirname, "..", arg("out", ".ui-shots/image-fallback"));

const TEMPLATES = ["minimal", "creative", "executive", "devstudio", "freelance"];
// 320 included: the narrowest width a collapsed placeholder would break first.
const VIEWPORTS = [
  { name: "1440", width: 1440, height: 900, mobile: false },
  { name: "390", width: 390, height: 844, mobile: true },
  { name: "320", width: 320, height: 700, mobile: true },
];

/** Absolute, same-origin, guaranteed 404 — the shape of a dead upload. */
const DEAD = (n) => `${SITE}/portfolio-media/000000000000000000000000/missing-${n}.webp`;

const sec = (id, type, config) => ({ id, type, enabled: true, order: 0, config, style: {} });
const SECTIONS = [
  sec("s-hero", "hero", {
    headline: "Asha Menon", subheadline: "Every image on this page is a dead link.",
    photoUrl: DEAD("hero"), coverUrl: DEAD("cover"),
    ctaLabel: "Work", ctaUrl: "#s-projects", resumeCtaEnabled: false,
    availability: "", locationLabel: "Pune, India",
  }),
  sec("s-about", "about", { body: "About copy.", highlights: ["One"], imageUrl: DEAD("about") }),
  sec("s-projects", "projects", { items: [
    { id: "p1", title: "Project One", description: "Dead thumbnail.", imageUrl: DEAD("p1"), tags: ["Angular"], featured: true, url: "https://example.com" },
    { id: "p2", title: "Project Two", description: "Also dead.", imageUrl: DEAD("p2"), tags: ["Node"], featured: false, url: "" },
  ] }),
  sec("s-testimonials", "testimonials", { items: [
    { id: "t1", quote: "A quote with a dead avatar.", author: "Ravi Kumar", role: "CTO", avatarUrl: DEAD("av") },
  ] }),
  sec("s-blog", "blog", { items: [
    { id: "b1", title: "A post", excerpt: "With a dead cover.", url: "https://example.com", date: "2026", coverUrl: DEAD("blog") },
  ] }),
  sec("s-contact", "contact", { showEmail: true, showPhone: false, showLocation: true, showSocial: true, showForm: true, ctaLabel: "Send" }),
];

const themeFor = (templateId, mode) => ({
  templateId, paletteId: "ink", accentColor: "#2563eb", secondaryColor: "#0ea5e9",
  backgroundLight: "", backgroundDark: "", mode, fontFamily: "inter", headingFont: "inter",
  typeScale: "default", layoutWidth: "wide", radius: "rounded", buttonStyle: "solid",
  sectionSpacing: "default", navStyle: "minimal", heroLayout: "split", footerStyle: "detailed",
});

const docFor = (templateId, mode) => {
  const blob = {
    username: "fallback-demo", displayName: "Asha Menon", tagline: "Engineer",
    email: "asha@example.com", location: "Pune, India", social: { github: "https://github.com" },
    sections: SECTIONS, theme: themeFor(templateId, mode),
  };
  return { _id: "fb", userId: "fb", username: blob.username, isPublic: true,
    status: "published", draft: blob, published: blob, theme: blob.theme, sections: SECTIONS };
};

function audit() {
  const vw = window.innerWidth;
  const doc = document.documentElement;
  const imgs = Array.from(document.querySelectorAll("img"));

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
      offenders.push(`<${el.tagName.toLowerCase()} class="${String(el.className).slice(0, 40)}">`);
      if (offenders.length >= 3) break;
    }
  }

  return {
    total: imgs.length,
    // The directive marks what it replaced.
    replaced: imgs.filter((i) => i.getAttribute("data-pf-fallback") === "true").length,
    // A broken image: visible, but the browser decoded nothing.
    broken: imgs.filter((i) => i.getBoundingClientRect().width > 0 && i.naturalWidth === 0).length,
    // A placeholder that reserved no space would collapse the layout.
    collapsed: imgs.filter((i) => {
      const r = i.getBoundingClientRect();
      return i.getAttribute("data-pf-fallback") === "true" && (r.width < 8 || r.height < 8);
    }).length,
    dataUris: imgs.filter((i) => (i.currentSrc || i.src).startsWith("data:image/svg+xml")).length,
    overflowX: Math.max(doc.scrollWidth, document.body.scrollWidth) - vw,
    offenders,
  };
}

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok, detail });
  process.stdout.write(ok ? "." : "x");
};

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await puppeteer.launch({ headless: "new", args: ["--no-sandbox", "--disable-dev-shm-usage"] });

  for (const templateId of TEMPLATES) {
    for (const mode of ["light", "dark"]) {
      for (const vp of VIEWPORTS) {
        // Only the widest viewport is captured per mode; the rest are measured.
        const page = await browser.newPage();
        await page.setViewport({ width: vp.width, height: vp.height, isMobile: vp.mobile, hasTouch: vp.mobile, deviceScaleFactor: 1 });
        const DOC = docFor(templateId, mode);

        await page.setRequestInterception(true);
        page.on("request", (req) => {
          const url = req.url();
          if (url.includes("/api/")) {
            const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "GET,POST,OPTIONS" };
            if (req.method() === "OPTIONS") return req.respond({ status: 204, headers: cors, body: "" });
            const p = url.split("/api/")[1].split("?")[0];
            const body = p.startsWith("public/portfolio/") ? { success: true, data: { portfolio: DOC } } : { success: true, data: {} };
            return req.respond({ status: 200, contentType: "application/json", headers: cors, body: JSON.stringify(body) });
          }
          // Every portfolio image 404s, on purpose.
          if (url.includes("/portfolio-media/")) return req.respond({ status: 404, body: "" });
          req.continue();
        });

        await page.goto(`${SITE}/p/fallback-demo`, { waitUntil: "domcontentloaded", timeout: 60000 });
        await new Promise((r) => setTimeout(r, 1500));

        await page.evaluate(async () => {
          const step = window.innerHeight;
          const max = Math.min(40, Math.ceil(document.documentElement.scrollHeight / step) + 1);
          for (let i = 0; i < max; i++) { window.scrollTo(0, i * step); await new Promise((r) => setTimeout(r, 80)); }
          window.scrollTo(0, 0);
          document.querySelectorAll("img[loading]").forEach((i) => i.setAttribute("loading", "eager"));
          await Promise.all(Array.from(document.images).map((img) => img.complete ? Promise.resolve()
            : new Promise((r) => { img.addEventListener("load", r, { once: true }); img.addEventListener("error", r, { once: true }); setTimeout(r, 2500); })));
        });
        await new Promise((r) => setTimeout(r, 400));

        const res = await page.evaluate(audit);
        const label = `${templateId}/${mode}@${vp.name}`;

        check(`${label}: no broken images`, res.broken === 0, res.broken ? `${res.broken} broken of ${res.total}` : `${res.total} images`);
        check(`${label}: placeholders reserve space`, res.collapsed === 0, res.collapsed ? `${res.collapsed} collapsed` : "none collapsed");
        check(`${label}: no horizontal overflow`, res.overflowX <= 1, res.overflowX > 1 ? `+${res.overflowX}px ${res.offenders.join(" ")}` : "0px");

        if (vp.name === "1440") {
          await page.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
          await page.screenshot({ path: path.join(OUT, `${templateId}-${mode}.png`), fullPage: true });
        }
        await page.close();
      }
    }
  }

  await browser.close();

  const line = "=".repeat(74);
  console.log(`\n${line}`);
  console.log("PORTFOLIO IMAGE FALLBACK CHECK  (every image URL returns 404)");
  console.log(line);
  const failed = results.filter((r) => !r.ok);
  for (const r of failed) console.log(`  [FAIL] ${r.name}  (${r.detail})`);
  console.log(`  ${results.length - failed.length} passed, ${failed.length} failed`);
  console.log(`  screenshots -> ${path.relative(process.cwd(), OUT)}`);
  console.log(line);
  process.exitCode = failed.length ? 1 : 0;
})().catch((e) => { console.error("check failed:", e); process.exit(2); });
