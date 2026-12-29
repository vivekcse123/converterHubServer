"use strict";

/**
 * Portfolio editor scrolling checker.
 *
 * Screenshots alone cannot prove a panel scrolls — a clipped panel and a
 * scrollable one look identical in a still. This measures the actual scroll
 * chain instead:
 *
 *   1. Is each region a real scroll container? (computed overflow-y)
 *   2. Is its content reachable? (scrollHeight vs clientHeight, and whether
 *      scrollTop can actually be moved to the bottom)
 *   3. Is content unreachable? (content taller than its clipping ancestor with
 *      nothing scrollable in between — the exact bug being fixed)
 *   4. Does scrolling one region move another? (scroll chaining)
 *   5. Does the document itself scroll or overflow horizontally?
 *
 * Named check-*.js, not *.test.js: this repo has no Jest suites, so `npm test`
 * exits 1 and a *.test.js file would never run.
 *
 *   node scripts/check-editor-scroll.js [--base=http://localhost:4410]
 *                                       [--out=.ui-shots/editor-scroll/after]
 *                                       [--label=after]
 */

const fs = require("fs");
const path = require("path");
const puppeteer = require("puppeteer");

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split("=").slice(1).join("=") : fallback;
};
const BASE = arg("base", "http://localhost:4410").replace(/\/$/, "");
const LABEL = arg("label", "after");
/** Which drawer to open on narrow layouts, where panels are summoned rather
 *  than always on screen. Both must be measured or half the responsive
 *  behaviour is asserted without evidence. */
const DRAWER = arg("drawer", "content");
/** Which left-pane tab to capture: the section list, or site Settings. */
const TAB = arg("tab", "content");
const OUT = path.resolve(__dirname, "..", arg("out", `.ui-shots/editor-scroll/${LABEL}`));

/** Exactly the seven the brief names. */
const VIEWPORTS = [
  { name: "1920x1080", width: 1920, height: 1080, mobile: false },
  { name: "1440x900",  width: 1440, height: 900,  mobile: false },
  { name: "1366x768",  width: 1366, height: 768,  mobile: false },
  { name: "1024x768",  width: 1024, height: 768,  mobile: false },
  { name: "768x1024",  width: 768,  height: 1024, mobile: true  },
  { name: "390x844",   width: 390,  height: 844,  mobile: true  },
  { name: "375x812",   width: 375,  height: 812,  mobile: true  },
];

const SEED_USER = {
  _id: "scroll-check-user",
  name: "Alex Rivera",
  email: "alex@example.com",
  role: "user",
  subscription: { status: "active", plan: "yearly" },
};

// A portfolio with every section type enabled and long lists inside them —
// the panels must be tall enough to need scrolling or this measures nothing.
const sec = (id, type, config) => ({ id, type, enabled: true, order: 0, config, style: {} });
const bullets = (n, p) => Array.from({ length: n }, (_, i) => `${p} point number ${i + 1} describing a concrete outcome`);

const SECTIONS = [
  sec("s-hero", "hero", {
    headline: "Alex Rivera",
    subheadline: "Product engineer and design partner building fast, accessible web products.",
    photoUrl: "https://images.unsplash.com/photo-1633332755192-727a05c4013d?w=600&h=750&fit=crop&crop=faces",
    ctaLabel: "View my work", ctaUrl: "#s-projects",
    secondaryCtaLabel: "Download CV", secondaryCtaUrl: "#s-resume",
    resumeCtaEnabled: true, availability: "Available for new projects", locationLabel: "Bengaluru, India",
  }),
  sec("s-about", "about", { body: "A long-form bio.\n\nWith two paragraphs.", highlights: bullets(6, "Credential") }),
  sec("s-skills", "skills", {
    groups: [
      { id: "g1", label: "Frontend", items: ["TypeScript", "Angular", "React", "Tailwind"].map((n) => ({ name: n, level: "expert" })) },
      { id: "g2", label: "Backend", items: ["Node.js", "PostgreSQL", "MongoDB"].map((n) => ({ name: n, level: "advanced" })) },
      { id: "g3", label: "Platform", items: ["AWS", "Docker", "CI/CD"].map((n) => ({ name: n, level: "advanced" })) },
    ],
  }),
  sec("s-experience", "experience", {
    items: [1, 2, 3].map((i) => ({
      id: `e${i}`, role: `Senior Engineer ${i}`, company: `Company ${i}`, location: "Remote",
      startDate: "Jan 2022", endDate: i === 1 ? "" : "Dec 2023", current: i === 1, bullets: bullets(4, "Delivery"),
    })),
  }),
  sec("s-education", "education", { items: [{ id: "ed1", institution: "IIT Bombay", degree: "B.Tech", field: "Computer Science", startDate: "2013", endDate: "2017", grade: "First class" }] }),
  sec("s-projects", "projects", {
    items: [1, 2, 3].map((i) => ({
      id: `p${i}`, title: `Project ${i}`, role: "Lead engineer", year: "2024",
      description: "A real-time analytics surface for a payments platform.",
      outcome: "Cut time-to-insight from 4 minutes to 20 seconds",
      imageUrl: "https://images.unsplash.com/photo-1551288049-bebda4e38f71?w=900&h=600&fit=crop",
      url: "https://example.com", githubUrl: "https://github.com", tags: ["Angular", "D3"], featured: i === 1,
    })),
  }),
  sec("s-services", "services", { items: [1, 2, 3].map((i) => ({ id: `sv${i}`, title: `Service ${i}`, description: "What it covers.", priceFrom: "From Rs 45,000", bullets: bullets(3, "Included") })) }),
  sec("s-achievements", "achievements", { items: [1, 2].map((i) => ({ id: `a${i}`, title: `Award ${i}`, issuer: "Org", date: "2024", description: "Why." })) }),
  sec("s-certifications", "certifications", { items: [{ id: "c1", name: "AWS Solutions Architect", issuer: "AWS", issueDate: "Mar 2023", credentialId: "X1", credentialUrl: "https://example.com" }] }),
  sec("s-testimonials", "testimonials", { items: [{ id: "t1", quote: "One of the strongest engineers I have worked with.", author: "Sarah Chen", role: "Director, Northwind" }] }),
  sec("s-resume", "resume", { description: "A two-page CV.", fileUrl: "https://example.com/cv.pdf", buttonLabel: "Download CV" }),
  sec("s-blog", "blog", { items: [{ id: "b1", title: "Shipping real-time UI", date: "Nov 2024", excerpt: "The cheaper path.", url: "https://example.com" }] }),
  sec("s-custom", "custom", { layout: "stats", body: "", items: [{ id: "x1", title: "42%", description: "Faster" }, { id: "x2", title: "2M+", description: "Users" }] }),
  sec("s-social", "social", { links: [{ id: "l1", platform: "dribbble", url: "https://dribbble.com", label: "Dribbble" }] }),
  sec("s-contact", "contact", { intro: "Tell me what you are building.", showEmail: true, showPhone: true, showLocation: true, showSocial: true, showForm: true, whatsapp: "+91 98765 43210", ctaLabel: "Send enquiry" }),
];

const BLOB = {
  username: "alexrivera", displayName: "Alex Rivera", tagline: "Product Engineer",
  email: "hello@alexrivera.dev", phone: "+91 98765 43210", location: "Bengaluru, India",
  social: { github: "https://github.com", linkedin: "https://linkedin.com", twitter: "https://twitter.com" },
  metaTitle: "Alex Rivera", metaDescription: "Product engineer.",
  sections: SECTIONS,
  theme: {
    templateId: "minimal", paletteId: "ink", accentColor: "#2563eb", secondaryColor: "#0ea5e9",
    backgroundColor: "", mode: "light", fontFamily: "inter", headingFont: "inter",
    typeScale: "default", layoutWidth: "wide", radius: "rounded", buttonStyle: "solid",
    sectionSpacing: "default", navStyle: "minimal", heroLayout: "split", footerStyle: "minimal",
    glassEffect: false,
  },
};

const DOC = {
  _id: "scroll-check-doc", userId: SEED_USER._id, username: "alexrivera",
  isPublic: true, status: "published", views: 1842,
  publishedAt: "2026-12-20T10:00:00Z", updatedAt: "2026-12-27T18:30:00Z",
  hasUnpublishedChanges: false, draft: BLOB, published: BLOB,
  theme: BLOB.theme, sections: SECTIONS,
};

/**
 * Walks the real layout and reports, for each labelled region, whether it is
 * a scroll container and whether its content is reachable.
 */
function probe() {
  const vw = window.innerWidth;

  const SELECTORS = {
    left:    "[data-pf-pane='content'], app-section-list, app-section-editor, app-portfolio-settings-panel",
    centre:  "[data-pf-pane='preview'], app-live-preview",
    right:   "[data-pf-pane='design'], app-design-panel",
  };

  /** The nearest ancestor-or-self that actually scrolls vertically. */
  const scroller = (start) => {
    for (let el = start; el && el !== document.body; el = el.parentElement) {
      const ov = getComputedStyle(el).overflowY;
      if ((ov === "auto" || ov === "scroll") && el.scrollHeight > el.clientHeight + 1) return el;
    }
    return null;
  };

  /** Deepest descendant that scrolls — the panel's own scroll region. */
  const innerScroller = (root) => {
    if (!root) return null;
    const all = [root].concat(Array.from(root.querySelectorAll("*")));
    for (const el of all) {
      const ov = getComputedStyle(el).overflowY;
      if ((ov === "auto" || ov === "scroll") && el.scrollHeight > el.clientHeight + 1) return el;
    }
    return null;
  };

  const describe = (key) => {
    const host = document.querySelector(SELECTORS[key]);
    if (!host) return { key, present: false };

    const el = innerScroller(host);
    const hostRect = host.getBoundingClientRect();

    // Is any content pushed below the visible area with nothing to scroll it?
    let overflowHidden = 0;
    if (!el) {
      const kids = Array.from(host.querySelectorAll("*"));
      const lowest = kids.reduce((m, k) => Math.max(m, k.getBoundingClientRect().bottom), 0);
      overflowHidden = Math.round(Math.max(0, lowest - window.innerHeight));
    }

    return {
      key, present: true,
      scrollable: !!el,
      scrollHeight: el ? el.scrollHeight : Math.round(host.scrollHeight),
      clientHeight: el ? el.clientHeight : Math.round(hostRect.height),
      hostHeight: Math.round(hostRect.height),
      overscroll: el ? getComputedStyle(el).overscrollBehaviorY : null,
      // Content that exists below the fold with no scroller to reach it.
      unreachablePx: overflowHidden,
    };
  };

  return {
    docScrollTop: document.documentElement.scrollTop,
    docOverflowX: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - vw,
    bodyScrolls: document.documentElement.scrollHeight > window.innerHeight + 1,
    regions: ["left", "centre", "right"].map(describe),
  };
}

/** Scrolls one region to the bottom and reports where every region ended up. */
function scrollOneToBottom(key) {
  const SELECTORS = {
    left:   "[data-pf-pane='content'], app-section-list, app-section-editor, app-portfolio-settings-panel",
    centre: "[data-pf-pane='preview'], app-live-preview",
    right:  "[data-pf-pane='design'], app-design-panel",
  };
  const innerScroller = (root) => {
    if (!root) return null;
    for (const el of [root].concat(Array.from(root.querySelectorAll("*")))) {
      const ov = getComputedStyle(el).overflowY;
      if ((ov === "auto" || ov === "scroll") && el.scrollHeight > el.clientHeight + 1) return el;
    }
    return null;
  };
  const get = (k) => innerScroller(document.querySelector(SELECTORS[k]));

  const before = { left: get("left")?.scrollTop ?? 0, centre: get("centre")?.scrollTop ?? 0, right: get("right")?.scrollTop ?? 0, doc: document.documentElement.scrollTop };
  const target = get(key);
  if (!target) return { moved: false, reason: "no scroll container", before, after: before };

  target.scrollTop = target.scrollHeight;
  const after = { left: get("left")?.scrollTop ?? 0, centre: get("centre")?.scrollTop ?? 0, right: get("right")?.scrollTop ?? 0, doc: document.documentElement.scrollTop };

  return {
    moved: after[key] > before[key],
    reachedBottom: Math.abs(target.scrollTop + target.clientHeight - target.scrollHeight) <= 2,
    before, after,
  };
}

async function run() {
  fs.mkdirSync(OUT, { recursive: true });

  const browser = await puppeteer.launch({
    headless: "new",
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--font-render-hinting=none"],
  });

  const rows = [];
  const problems = [];

  for (const vp of VIEWPORTS) {
    const page = await browser.newPage();
    await page.setViewport({ width: vp.width, height: vp.height, isMobile: vp.mobile, hasTouch: vp.mobile, deviceScaleFactor: 1 });

    await page.setRequestInterception(true);
    page.on("request", (req) => {
      const url = req.url();
      if (!url.includes("/api/")) return req.continue();
      const cors = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
        "Access-Control-Allow-Headers": "*",
      };
      if (req.method() === "OPTIONS") return req.respond({ status: 204, headers: cors, body: "" });
      const apiPath = url.split("/api/")[1].split("?")[0];
      let body = { success: true, data: {} };
      if (apiPath === "auth/me") body = { success: true, user: SEED_USER };
      else if (apiPath === "portfolio") body = { success: true, data: { portfolio: DOC } };
      else if (apiPath.startsWith("public/portfolio/")) body = { success: true, data: { portfolio: DOC } };
      else if (apiPath === "portfolio/media") body = { success: true, data: { media: [] } };
      req.respond({ status: 200, contentType: "application/json", headers: cors, body: JSON.stringify(body) });
    });

    try {
      await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 90000 });
      await page.evaluate((u) => {
        localStorage.setItem("ch_user", JSON.stringify(u));
        localStorage.setItem("ch_access_token", "scroll-check-token");
        localStorage.setItem("ch_theme", "light");
      }, SEED_USER);

      await page.goto(`${BASE}/portfolio/edit`, { waitUntil: "domcontentloaded", timeout: 90000 });
      await new Promise((r) => setTimeout(r, 2500));

      // On narrow layouts the panels live behind a control; open the content
      // panel so there is something to measure.
      await page.evaluate((which) => {
        const btn = document.querySelector(`[data-pf-open='${which}']`);
        if (btn) btn.click();
      }, DRAWER);
      await new Promise((r) => setTimeout(r, 400));

      // The Settings tab lives inside the Content pane on wide layouts and
      // inside the content drawer on narrow ones, so it is reached the same
      // way in both and must be captured separately from the section list.
      if (TAB === "settings") {
        await page.evaluate(() => {
          const tab = Array.from(document.querySelectorAll("[role='tab']"))
            .find((t) => t.innerText.trim() === "Settings");
          if (tab) { tab.click(); return; }
          const drawerBtn = document.querySelector("[data-pf-open='settings']");
          if (drawerBtn) drawerBtn.click();
        });
      }
      await new Promise((r) => setTimeout(r, 600));

      const state = await page.evaluate(probe);

      const left = state.regions.find((r) => r.key === "left");
      const centre = state.regions.find((r) => r.key === "centre");
      const right = state.regions.find((r) => r.key === "right");

      // Independence: scroll each region, assert the others stayed put.
      const independence = {};
      for (const key of ["left", "centre", "right"]) {
        const region = state.regions.find((r) => r.key === key);
        if (!region?.present || !region.scrollable) continue;
        const res = await page.evaluate(scrollOneToBottom, key);
        const others = ["left", "centre", "right"].filter((k) => k !== key);
        const bled = others.filter((k) => res.after[k] !== res.before[k]);
        if (res.after.doc !== res.before.doc) bled.push("document");
        independence[key] = { moved: res.moved, reachedBottom: res.reachedBottom, bled };
        // Reset so the next measurement starts clean.
        await page.evaluate(() => {
          document.querySelectorAll("*").forEach((el) => { if (el.scrollTop) el.scrollTop = 0; });
        });
      }

      await page.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
      const suffix = TAB === "settings" ? "-settings" : (DRAWER === "design" ? "-design" : "");
        const file = path.join(OUT, `editor-${vp.name}${suffix}.png`);
      await page.screenshot({ path: file });

      rows.push({ vp: vp.name, state, independence });

      // ── Judge ──
      for (const r of [left, right]) {
        if (!r?.present) continue;
        if (r.unreachablePx > 0) {
          problems.push(`${vp.name} ${r.key}: ${r.unreachablePx}px of content below the viewport with no scroll container`);
        }
        if (!r.scrollable && r.scrollHeight > r.clientHeight + 1) {
          problems.push(`${vp.name} ${r.key}: content is ${r.scrollHeight}px in a ${r.clientHeight}px box but nothing scrolls`);
        }
      }
      if (centre?.present && !centre.scrollable && centre.scrollHeight > centre.clientHeight + 1) {
        problems.push(`${vp.name} centre: preview content exceeds its box but does not scroll`);
      }
      for (const [key, res] of Object.entries(independence)) {
        if (!res.reachedBottom) problems.push(`${vp.name} ${key}: cannot scroll to the bottom`);
        if (res.bled.length) problems.push(`${vp.name} ${key}: scrolling it also moved ${res.bled.join(", ")}`);
      }
      if (state.docOverflowX > 1) problems.push(`${vp.name}: page overflows horizontally by ${state.docOverflowX}px`);
      if (state.bodyScrolls) problems.push(`${vp.name}: the document itself scrolls (editor should own the viewport)`);
    } catch (e) {
      problems.push(`${vp.name}: LOAD FAIL — ${String(e.message).slice(0, 120)}`);
    }
    await page.close();
    process.stdout.write(".");
  }

  await browser.close();

  const line = "=".repeat(78);
  console.log(`\n${line}`);
  console.log(`EDITOR SCROLL CHECK (${LABEL})  base=${BASE}  narrow-drawer=${DRAWER}`);
  console.log(line);

  for (const row of rows) {
    console.log(`\n  ${row.vp}`);
    for (const r of row.state.regions) {
      if (!r.present) { console.log(`    ${r.key.padEnd(7)} not present at this width`); continue; }
      const ind = row.independence[r.key];
      const flag = r.scrollable ? "scrolls" : "NO SCROLL";
      const reach = ind ? (ind.reachedBottom ? ", reaches bottom" : ", CANNOT reach bottom") : "";
      const bleed = ind && ind.bled.length ? `, BLEEDS into ${ind.bled.join("/")}` : "";
      const hidden = r.unreachablePx ? `, ${r.unreachablePx}px UNREACHABLE` : "";
      console.log(`    ${r.key.padEnd(7)} ${flag}  content=${r.scrollHeight} box=${r.clientHeight}${reach}${bleed}${hidden}`);
    }
    console.log(`    document  overflowX=${row.state.docOverflowX}  scrolls=${row.state.bodyScrolls}`);
  }

  console.log(`\n${line}`);
  if (problems.length) {
    console.log(`PROBLEMS (${problems.length}):`);
    for (const p of problems) console.log(`  - ${p}`);
  } else {
    console.log("PASS — every panel scrolls independently, reaches its bottom, and nothing bleeds.");
  }
  console.log(`screenshots: ${rows.length} -> ${path.relative(process.cwd(), OUT)}`);
  console.log(line);

  process.exitCode = problems.length ? 1 : 0;
}

run().catch((e) => { console.error("check failed:", e); process.exit(2); });
