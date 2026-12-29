"use strict";

/**
 * Light/dark contrast checker for every portfolio template.
 *
 * The bug this exists to catch: backgrounds used to be stored as one
 * mode-independent colour, so switching Developer Studio (near-black) to Light
 * left the page black while every foreground was recomputed toward black —
 * black text on a black page. Nothing in the build, the type system or a
 * screenshot audit catches that; only measuring the painted pixels does.
 *
 * For each template x {light, dark} x {default palette, custom background} it
 * renders the real published page and measures the actual computed colours of
 * real text nodes against their actual backdrop.
 *
 *   node scripts/check-portfolio-theme-contrast.js [--base=http://localhost:4410]
 */

const fs = require("fs");
const path = require("path");
const puppeteer = require("puppeteer");

const arg = (n, d) => {
  const hit = process.argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.split("=").slice(1).join("=") : d;
};
const BASE = arg("base", "http://localhost:4410").replace(/\/$/, "");
const OUT = path.resolve(__dirname, "..", arg("out", ".ui-shots/theme-modes"));

const TEMPLATES = ["minimal", "creative", "executive", "devstudio", "freelance"];

/** Cases chosen to include the two that used to break outright. */
const CASES = [
  { id: "light", mode: "light", backgroundLight: "", backgroundDark: "" },
  { id: "dark", mode: "dark", backgroundLight: "", backgroundDark: "" },
  // A customer who picks a dark custom background while in Light mode. Before
  // the fix this produced dark text on a dark page.
  { id: "light+darkbg", mode: "light", backgroundLight: "#101014", backgroundDark: "" },
  // The mirror: a near-white custom background in Dark mode.
  { id: "dark+lightbg", mode: "dark", backgroundLight: "", backgroundDark: "#f6f7fb" },
];

const sec = (id, type, config) => ({ id, type, enabled: true, order: 0, config, style: {} });
const SECTIONS = [
  sec("s-hero", "hero", {
    headline: "Alex Rivera", subheadline: "Product engineer building accessible web products.",
    photoUrl: "", ctaLabel: "View my work", ctaUrl: "#s-projects",
    secondaryCtaLabel: "Download CV", secondaryCtaUrl: "#s-contact",
    resumeCtaEnabled: false, availability: "Available for work", locationLabel: "Bengaluru, India",
  }),
  sec("s-about", "about", { body: "A paragraph about the work.", highlights: ["Eight years", "Design systems"] }),
  sec("s-skills", "skills", { groups: [{ id: "g1", label: "Frontend", items: [{ name: "TypeScript", level: "expert" }, { name: "Angular", level: "expert" }] }] }),
  sec("s-experience", "experience", { items: [{ id: "e1", role: "Staff Engineer", company: "Northwind", location: "Remote", startDate: "2022", endDate: "", current: true, bullets: ["Cut first paint by 42%"] }] }),
  sec("s-projects", "projects", { items: [{ id: "p1", title: "Atlas Analytics", description: "Real-time analytics surface.", imageUrl: "", url: "https://example.com", githubUrl: "https://github.com", tags: ["Angular"], featured: true, role: "Lead", year: "2024", outcome: "4 min to 20 s" }] }),
  sec("s-contact", "contact", { intro: "Get in touch.", showEmail: true, showPhone: true, showLocation: true, showSocial: true, showForm: true, whatsapp: "", ctaLabel: "Send enquiry" }),
];

function docFor(templateId, c) {
  const blob = {
    username: "alexrivera", displayName: "Alex Rivera", tagline: "Product Engineer",
    email: "hello@alexrivera.dev", phone: "+91 90000 00000", location: "Bengaluru, India",
    social: { github: "https://github.com", linkedin: "https://linkedin.com" },
    metaTitle: "", metaDescription: "", sections: SECTIONS,
    theme: {
      templateId, paletteId: "custom", accentColor: "#2563eb", secondaryColor: "#0ea5e9",
      backgroundLight: c.backgroundLight, backgroundDark: c.backgroundDark,
      mode: c.mode, fontFamily: "inter", headingFont: "inter", typeScale: "default",
      layoutWidth: "wide", radius: "rounded", buttonStyle: "solid", sectionSpacing: "default",
      navStyle: "minimal", heroLayout: "split", footerStyle: "detailed", glassEffect: false,
    },
  };
  return {
    _id: "contrast-doc", userId: "contrast-user", username: "alexrivera",
    isPublic: true, status: "published", views: 1, draft: blob, published: blob,
    theme: blob.theme, sections: SECTIONS,
  };
}

/** Measures real text nodes against the backdrop actually painted behind them. */
function measureContrast() {
  const srgb = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
  const parse = (c) => {
    const m = String(c).match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const p = m[1].split(",").map((x) => parseFloat(x.trim()));
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  };
  const lum = (c) => 0.2126 * srgb(c.r) + 0.7152 * srgb(c.g) + 0.0722 * srgb(c.b);
  const ratio = (a, b) => {
    const l1 = lum(a), l2 = lum(b);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };

  /** Walks up for the first non-transparent background actually painted. */
  const backdrop = (el) => {
    for (let n = el; n; n = n.parentElement) {
      const bg = parse(getComputedStyle(n).backgroundColor);
      if (bg && bg.a > 0.95) return bg;
    }
    return { r: 255, g: 255, b: 255, a: 1 };
  };

  const root = document.querySelector("[data-pf-root]") || document.body;
  const worst = [];

  const nodes = Array.from(root.querySelectorAll("h1,h2,h3,p,li,a,span,dd,dt,blockquote,button,label"));
  for (const el of nodes) {
    // Only elements holding their own visible text.
    const own = Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim().length > 1);
    if (!own) continue;
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) < 0.3) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;

    const fg = parse(cs.color);
    if (!fg || fg.a < 0.5) continue;
    const bg = backdrop(el);
    const cr = ratio(fg, bg);

    const size = parseFloat(cs.fontSize);
    const bold = (parseInt(cs.fontWeight, 10) || 400) >= 700;
    // WCAG 1.4.3: large text (>=24px, or >=18.66px bold) needs 3:1, else 4.5:1.
    const required = size >= 24 || (bold && size >= 18.66) ? 3 : 4.5;

    if (cr < required) {
      worst.push({
        text: (el.textContent || "").trim().slice(0, 36),
        tag: el.tagName.toLowerCase(),
        color: cs.color,
        bg: `rgb(${bg.r}, ${bg.g}, ${bg.b})`,
        ratio: Math.round(cr * 100) / 100,
        required,
        size: Math.round(size),
      });
    }
  }

  // De-duplicate by colour pair — one report per distinct failure, not per node.
  const seen = new Set();
  const unique = worst.filter((w) => {
    const k = `${w.color}|${w.bg}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  const rootBg = backdrop(root);
  return {
    pageBg: `rgb(${rootBg.r}, ${rootBg.g}, ${rootBg.b})`,
    textNodes: nodes.length,
    failures: unique.slice(0, 6),
    failureCount: worst.length,
  };
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await puppeteer.launch({ headless: "new", args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  const rows = [];
  let failed = 0;

  for (const templateId of TEMPLATES) {
    for (const c of CASES) {
      const page = await browser.newPage();
      await page.setViewport({ width: 1280, height: 900 });
      const doc = docFor(templateId, c);

      await page.setRequestInterception(true);
      page.on("request", (req) => {
        const url = req.url();
        if (!url.includes("/api/")) return req.continue();
        const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "GET,POST,OPTIONS" };
        if (req.method() === "OPTIONS") return req.respond({ status: 204, headers: cors, body: "" });
        const apiPath = url.split("/api/")[1].split("?")[0];
        const body = apiPath.startsWith("public/portfolio/")
          ? { success: true, data: { portfolio: doc } }
          : { success: true, data: {} };
        req.respond({ status: 200, contentType: "application/json", headers: cors, body: JSON.stringify(body) });
      });

      try {
        await page.goto(`${BASE}/p/alexrivera`, { waitUntil: "domcontentloaded", timeout: 60000 });
        await new Promise((r) => setTimeout(r, 1400));
        const res = await page.evaluate(measureContrast);
        rows.push({ templateId, case: c.id, ...res });
        await page.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
        await page.screenshot({ path: path.join(OUT, `${templateId}-${c.id}.png`) });
        if (res.failureCount > 0) failed += 1;
      } catch (e) {
        rows.push({ templateId, case: c.id, error: String(e.message).slice(0, 90) });
        failed += 1;
      }
      await page.close();
      process.stdout.write(".");
    }
  }
  await browser.close();

  const line = "=".repeat(78);
  console.log(`\n${line}`);
  console.log("PORTFOLIO THEME CONTRAST CHECK  (WCAG 1.4.3, real painted colours)");
  console.log(line);
  for (const r of rows) {
    const label = `${r.templateId.padEnd(10)} ${r.case.padEnd(13)}`;
    if (r.error) { console.log(`  [FAIL] ${label} ${r.error}`); continue; }
    const ok = r.failureCount === 0;
    console.log(`  [${ok ? " ok " : "FAIL"}] ${label} bg=${r.pageBg.padEnd(18)} ${r.textNodes} text nodes` +
      (ok ? "" : `  ${r.failureCount} below threshold`));
    for (const f of r.failures) {
      console.log(`           "${f.text}" ${f.color} on ${f.bg} = ${f.ratio}:1 (needs ${f.required}:1, ${f.size}px ${f.tag})`);
    }
  }
  console.log(line);
  console.log(`${rows.length - failed} passed, ${failed} failed  (${TEMPLATES.length} templates x ${CASES.length} cases)`);
  console.log(`screenshots -> ${path.relative(process.cwd(), OUT)}`);
  console.log(line);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error("check failed:", e); process.exit(2); });
