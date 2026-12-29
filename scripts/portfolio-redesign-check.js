"use strict";

/**
 * Verification pass for the Portfolio Builder redesign.
 *
 * Drives the three authenticated workspace routes and all five published
 * templates through a real browser at the viewports the brief names, captures
 * a screenshot of each, and measures the failure modes that actually matter for
 * a published personal site: horizontal overflow, runtime errors, missing
 * section content, and whether the nav/hero/cards survive a 390px phone.
 *
 * Auth and the API are stubbed the same way scripts/ui-shots.js and
 * scripts/authed-responsive-audit.js do it — the app bounces to "/" on a 401,
 * so a stubbed API is the only way to photograph a populated workspace without
 * a seeded database. Lives in the backend package because that is where
 * puppeteer resolves.
 *
 *   node scripts/portfolio-redesign-check.js [--base=http://localhost:4200]
 *                                           [--out=.ui-shots/portfolio-redesign]
 *                                           [--free]      run as a non-Pro user
 *                                           [--theme=light|dark]
 *                                           [--quick]
 */

const fs = require("fs");
const path = require("path");
const puppeteer = require("puppeteer");

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split("=").slice(1).join("=") : fallback;
};
const BASE = arg("base", "http://localhost:4200").replace(/\/$/, "");
const OUT = path.resolve(__dirname, "..", arg("out", ".ui-shots/portfolio-redesign"));
const THEME = arg("theme", "light") === "dark" ? "dark" : "light";
const FREE_USER = process.argv.includes("--free");
const QUICK = process.argv.includes("--quick");
/** Comma-separated target keys, so a run can be split into small batches. */
const ONLY = arg("targets", "");

/** The four widths the brief asks for evidence at, plus 320 — the width the
 *  previous editor header overflowed by 10px, so it is worth re-measuring. */
const VIEWPORTS = [
  { name: "320",  width: 320,  height: 700,  mobile: true,  label: "small mobile" },
  { name: "390",  width: 390,  height: 844,  mobile: true,  label: "mobile" },
  { name: "768",  width: 768,  height: 1024, mobile: true,  label: "tablet" },
  { name: "1366", width: 1366, height: 820,  mobile: false, label: "laptop" },
  { name: "1440", width: 1440, height: 900,  mobile: false, label: "desktop" },
];
const QUICK_VIEWPORTS = ["390", "1440"];

const TEMPLATES = [
  { id: "minimal",   name: "Professional Minimal", tier: "free" },
  { id: "creative",  name: "Creative Portfolio",   tier: "free" },
  { id: "executive", name: "Executive Pro",        tier: "premium" },
  { id: "devstudio", name: "Developer Studio",     tier: "premium" },
  { id: "freelance", name: "Freelancer Studio",    tier: "premium" },
];

const SEED_USER = {
  _id: "pf-check-user",
  name: "Alex Rivera",
  email: "alex@example.com",
  role: "user",
  // auth.service.ts's isPro() reads `subscription`, not an isPro flag.
  subscription: FREE_USER ? { status: "none", plan: "free" } : { status: "active", plan: "yearly" },
};

// ── Fixture ─────────────────────────────────────────────────────────────────
//
// A fully-populated portfolio covering every one of the 15 section types, so a
// capture exercises each template's full range rather than just its hero. Kept
// in sync by shape with data/portfolio-demo-content.data.ts; this is the server
// response that file's client-side equivalent would produce.

const IMG = {
  portrait: "https://images.unsplash.com/photo-1633332755192-727a05c4013d?w=600&h=750&fit=crop&crop=faces",
  work1: "https://images.unsplash.com/photo-1551288049-bebda4e38f71?w=900&h=600&fit=crop",
  work2: "https://images.unsplash.com/photo-1517694712202-14dd9538aa97?w=900&h=600&fit=crop",
  avatar1: "https://images.unsplash.com/photo-1580489944761-15a19d654956?w=160&h=160&fit=crop&crop=faces",
};

const sec = (id, type, config, style) => ({ id, type, enabled: true, order: 0, config, style: style || {} });

const SECTIONS = [
  sec("s-hero", "hero", {
    headline: "Alex Rivera",
    subheadline: "Product engineer and design partner. I build fast, accessible web products — from first prototype to production scale.",
    photoUrl: IMG.portrait,
    ctaLabel: "View my work", ctaUrl: "#s-projects",
    secondaryCtaLabel: "Download CV", secondaryCtaUrl: "#s-resume",
    resumeCtaEnabled: true,
    availability: "Available for new projects",
    locationLabel: "Bengaluru, India",
  }),
  sec("s-about", "about", {
    body: "I'm a product engineer with eight years spent shipping software that people actually use.\n\nI care about the unglamorous parts: page weight, keyboard access, error states, and the handful of decisions that make a product feel considered rather than assembled.",
    highlights: ["8+ years shipping products", "Design systems & accessibility", "Open-source maintainer", "Mentors junior engineers"],
  }),
  sec("s-skills", "skills", {
    groups: [
      { id: "g1", label: "Frontend", items: [{ name: "TypeScript", level: "expert" }, { name: "Angular", level: "expert" }, { name: "React", level: "advanced" }, { name: "Tailwind CSS", level: "expert" }] },
      { id: "g2", label: "Backend", items: [{ name: "Node.js", level: "expert" }, { name: "PostgreSQL", level: "advanced" }, { name: "MongoDB", level: "advanced" }] },
      { id: "g3", label: "Platform", items: [{ name: "AWS", level: "advanced" }, { name: "Docker", level: "advanced" }] },
    ],
  }),
  sec("s-experience", "experience", {
    items: [
      { id: "e1", role: "Staff Product Engineer", company: "Northwind", location: "Remote", startDate: "Jan 2022", endDate: "", current: true,
        bullets: ["Led the rebuild of the rendering pipeline, cutting first contentful paint by 42%", "Shipped real-time collaboration used by 2M+ people each week"] },
      { id: "e2", role: "Senior Engineer", company: "Lumen Pay", location: "Bengaluru", startDate: "Jun 2019", endDate: "Dec 2021", current: false,
        bullets: ["Built the internal tooling platform adopted by 30+ product teams"] },
    ],
  }),
  sec("s-projects", "projects", {
    items: [
      { id: "p1", title: "Atlas Analytics", role: "Lead engineer", year: "2024",
        description: "A real-time analytics surface for a payments platform, streaming 50k events a second into a dashboard that still renders in under a second on a mid-range phone.",
        outcome: "Cut median time-to-insight from 4 minutes to 20 seconds",
        imageUrl: IMG.work1, url: "https://example.com", githubUrl: "https://github.com",
        tags: ["Angular", "WebSockets", "D3"], featured: true },
      { id: "p2", title: "Querylight", role: "Creator", year: "2023",
        description: "An open-source devtools extension for inspecting GraphQL traffic in production.",
        outcome: "8k weekly active installs, 1.2k GitHub stars",
        imageUrl: IMG.work2, url: "https://example.com", githubUrl: "https://github.com",
        tags: ["TypeScript", "Chrome API"], featured: true },
    ],
  }),
  sec("s-services", "services", {
    items: [
      { id: "sv1", title: "Product engineering", priceFrom: "From ₹1,20,000",
        description: "End-to-end delivery for a focused scope — I work as an embedded engineer on your team.",
        bullets: ["Discovery and scoping", "Build and ship", "Handover with documentation"] },
      { id: "sv2", title: "Frontend architecture review", priceFrom: "From ₹45,000",
        description: "A structured audit of an existing codebase with a prioritised, costed remediation plan.",
        bullets: ["Performance and bundle analysis", "Accessibility audit"] },
    ],
  }),
  sec("s-education", "education", {
    items: [{ id: "ed1", institution: "Indian Institute of Technology, Bombay", degree: "B.Tech", field: "Computer Science", startDate: "2013", endDate: "2017", grade: "First class with distinction" }],
  }),
  sec("s-achievements", "achievements", {
    items: [
      { id: "a1", title: "Speaker — JSConf India", issuer: "JSConf", date: "2024", description: "Talk on shipping accessible real-time interfaces without a framework rewrite." },
      { id: "a2", title: "Engineering Excellence Award", issuer: "Northwind", date: "2023", description: "Awarded for the rendering pipeline rebuild." },
    ],
  }),
  sec("s-certifications", "certifications", {
    items: [
      { id: "c1", name: "AWS Certified Solutions Architect — Associate", issuer: "Amazon Web Services", issueDate: "Mar 2023", credentialId: "AWS-ASA-20193", credentialUrl: "https://example.com/verify" },
    ],
  }),
  sec("s-testimonials", "testimonials", {
    items: [
      { id: "t1", quote: "Alex is one of the strongest engineers I have worked with — technically sharp, but just as good at bringing the rest of the team along with the decision.", author: "Sarah Chen", role: "Director of Engineering, Northwind", avatarUrl: IMG.avatar1 },
    ],
  }),
  sec("s-resume", "resume", { description: "A two-page CV covering roles, stack and selected work.", fileUrl: "https://example.com/cv.pdf", buttonLabel: "Download CV (PDF)" }),
  sec("s-blog", "blog", {
    items: [{ id: "b1", title: "Shipping real-time UI without rewriting your framework", date: "Nov 2024", excerpt: "Most teams reach for a rewrite when they need live data. Here is the cheaper path.", url: "https://example.com/post-1" }],
  }),
  sec("s-custom", "custom", {
    layout: "stats", body: "",
    items: [
      { id: "x1", title: "42%", description: "Faster first paint" },
      { id: "x2", title: "2M+", description: "Weekly active users" },
      { id: "x3", title: "30+", description: "Teams onboarded" },
    ],
  }),
  sec("s-social", "social", { links: [{ id: "l1", platform: "dribbble", url: "https://dribbble.com", label: "Dribbble" }] }),
  sec("s-contact", "contact", {
    intro: "I take on a small number of projects each quarter. Tell me what you are building and I will come back within two working days.",
    showEmail: true, showPhone: true, showLocation: true, showSocial: true, showForm: true,
    whatsapp: "+91 98765 43210", ctaLabel: "Send enquiry",
  }),
];

const THEME_FOR = {
  minimal:   { paletteId: "ink",      accentColor: "#2563eb", secondaryColor: "#0ea5e9", backgroundColor: "",        mode: "light", fontFamily: "inter",           headingFont: "inter",   typeScale: "default", radius: "rounded", buttonStyle: "solid", sectionSpacing: "default", navStyle: "minimal",  heroLayout: "split",    footerStyle: "minimal",  layoutWidth: "wide" },
  creative:  { paletteId: "ember",    accentColor: "#ea580c", secondaryColor: "#f59e0b", backgroundColor: "",        mode: "light", fontFamily: "inter",           headingFont: "poppins", typeScale: "large",   radius: "rounded", buttonStyle: "solid", sectionSpacing: "roomy",   navStyle: "centered", heroLayout: "centered", footerStyle: "cta",      layoutWidth: "wide" },
  executive: { paletteId: "graphite", accentColor: "#1e3a8a", secondaryColor: "#64748b", backgroundColor: "#fdfdfb", mode: "light", fontFamily: "inter",           headingFont: "georgia", typeScale: "default", radius: "sharp",   buttonStyle: "solid", sectionSpacing: "roomy",   navStyle: "solid",    heroLayout: "centered", footerStyle: "detailed", layoutWidth: "narrow" },
  devstudio: { paletteId: "carbon",   accentColor: "#22d3ee", secondaryColor: "#34d399", backgroundColor: "#0a0a0b", mode: "dark",  fontFamily: "jetbrains-mono",  headingFont: "inter",   typeScale: "default", radius: "rounded", buttonStyle: "solid", sectionSpacing: "default", navStyle: "minimal",  heroLayout: "split",    footerStyle: "detailed", layoutWidth: "wide" },
  freelance: { paletteId: "plum",     accentColor: "#7c3aed", secondaryColor: "#db2777", backgroundColor: "",        mode: "light", fontFamily: "inter",           headingFont: "poppins", typeScale: "default", radius: "pill",    buttonStyle: "solid", sectionSpacing: "default", navStyle: "solid",    heroLayout: "centered", footerStyle: "cta",      layoutWidth: "wide" },
};

function portfolioDoc(templateId) {
  const blob = {
    username: "alexrivera",
    displayName: "Alex Rivera",
    tagline: "Product Engineer",
    email: "hello@alexrivera.dev",
    phone: "+91 98765 43210",
    location: "Bengaluru, India",
    social: { github: "https://github.com", linkedin: "https://linkedin.com", twitter: "https://twitter.com", website: "https://example.com" },
    metaTitle: "Alex Rivera — Product Engineer",
    metaDescription: "Product engineer building fast, accessible web products.",
    sections: SECTIONS,
    theme: Object.assign({ templateId, glassEffect: false }, THEME_FOR[templateId] || THEME_FOR.minimal),
  };
  return {
    _id: "pf-check-doc",
    userId: SEED_USER._id,
    username: "alexrivera",
    isPublic: true,
    status: "published",
    views: 1842,
    publishedAt: "2026-12-20T10:00:00Z",
    updatedAt: "2026-12-27T18:30:00Z",
    hasUnpublishedChanges: false,
    draft: blob,
    published: blob,
    theme: blob.theme,
    sections: SECTIONS,
  };
}

// ── In-page measurement ─────────────────────────────────────────────────────

function measure() {
  const doc = document.documentElement;
  const vw = window.innerWidth;

  const overflowX = Math.max(doc.scrollWidth, document.body.scrollWidth) - vw;

  /** An element inside an overflow-x:auto wrapper is meant to be wide. */
  const inScrollable = (el) => {
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const ov = getComputedStyle(p).overflowX;
      if (ov === "auto" || ov === "scroll" || ov === "hidden") return true;
    }
    return false;
  };

  const offenders = [];
  const seen = new Set();
  for (const el of Array.from(document.querySelectorAll("body *"))) {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden") continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    const past = Math.round(r.right - vw);
    if (past > 1 && !inScrollable(el)) {
      const key = el.tagName + "." + String(el.className).slice(0, 40);
      if (seen.has(key)) continue;
      seen.add(key);
      offenders.push({
        tag: el.tagName.toLowerCase(),
        cls: String(el.className || "").slice(0, 70),
        past,
        width: Math.round(r.width),
      });
      if (offenders.length >= 6) break;
    }
  }

  /**
   * Decorative, non-interactive subtrees. The template gallery renders a REAL
   * site scaled down with a transform, so every link inside it reports its
   * scaled size and would otherwise flood this report with phantom 11x11
   * targets. Those subtrees are aria-hidden and pointer-events:none, which is
   * exactly the signal that they are not targets at all.
   */
  const isDecorative = (el) => {
    for (let p = el; p && p !== document.body; p = p.parentElement) {
      if (p.getAttribute && p.getAttribute("aria-hidden") === "true") return true;
      if (getComputedStyle(p).pointerEvents === "none") return true;
    }
    return false;
  };

  /**
   * For a control wrapped in a label (the shared `.switch-field` /
   * `.checkbox-field` pattern), the label IS the tap target — it is what a
   * finger lands on and what toggles the control. Measuring the bare input
   * reports a failure that users never experience.
   */
  const targetRect = (el) => {
    const own = el.getBoundingClientRect();
    const label = el.closest("label");
    if (!label) return own;
    const lr = label.getBoundingClientRect();
    return (lr.width >= own.width && lr.height >= own.height) ? lr : own;
  };

  // Tap targets below the 24x24 WCAG 2.2 SC 2.5.8 minimum.
  const smallTargets = [];
  for (const el of Array.from(document.querySelectorAll("a,button,input,select,textarea,[role=switch]"))) {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden") continue;
    if (isDecorative(el)) continue;
    const r = targetRect(el);
    // A 1x1 clipped box is a visually-hidden skip link, which only becomes a
    // target once focused — at which point it is full size.
    if (r.width <= 2 && r.height <= 2) continue;
    if (r.width === 0 || r.height === 0) continue;
    if (r.width < 24 || r.height < 24) {
      smallTargets.push({
        tag: el.tagName.toLowerCase(),
        label: (el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 30),
        size: `${Math.round(r.width)}x${Math.round(r.height)}`,
      });
      if (smallTargets.length >= 6) break;
    }
  }

  const headings = Array.from(document.querySelectorAll("h1,h2,h3"))
    .filter((h) => h.getBoundingClientRect().height > 0);

  return {
    overflowX: overflowX > 1 ? overflowX : 0,
    offenders,
    smallTargets,
    h1Count: document.querySelectorAll("h1").length,
    headingCount: headings.length,
    sectionCount: document.querySelectorAll("section[id], div[id^='s-']").length,
    imgNoAlt: Array.from(document.querySelectorAll("img")).filter((i) => !i.hasAttribute("alt")).length,
    darkClass: doc.classList.contains("dark"),
    bodyText: (document.body.innerText || "").length,
    navPresent: !!document.querySelector("header nav, nav"),
  };
}

// ── Runner ──────────────────────────────────────────────────────────────────

async function run() {
  fs.mkdirSync(OUT, { recursive: true });

  const viewports = QUICK ? VIEWPORTS.filter((v) => QUICK_VIEWPORTS.includes(v.name)) : VIEWPORTS;

  const targets = [
    { key: "overview",      path: "/portfolio/dashboard", label: "Overview dashboard",      chrome: true },
    { key: "gallery",       path: "/portfolio/templates", label: "Template gallery",        chrome: true },
    { key: "gallery-guest", path: "/portfolio/templates", label: "Template gallery (guest)", chrome: true, guest: true },
    { key: "editor",        path: "/portfolio/edit",      label: "Editor workspace",        chrome: true },
    ...TEMPLATES.map((t) => ({
      key: `public-${t.id}`,
      path: "/p/alexrivera",
      label: `${t.name} (published)`,
      templateId: t.id,
      chrome: false,
    })),
  ].filter((t) => !ONLY || ONLY.split(",").map((x) => x.trim()).includes(t.key));

  const launch = () => puppeteer.launch({
    headless: "new",
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--font-render-hinting=none"],
  });

  let browser = await launch();
  let first = true;

  const findings = [];
  const pageErrors = [];
  const bounces = [];
  const shots = [];

  for (const target of targets) {
    // Fresh browser per target: a single long-lived instance ran out of memory
    // around capture 30 and died with ConnectionClosedError, losing the run.
    if (!first) {
      try { await browser.close(); } catch {}
      browser = await launch();
    }
    first = false;

    for (const vp of viewports) {
      const page = await browser.newPage();
      await page.setViewport({
        width: vp.width, height: vp.height,
        isMobile: vp.mobile, hasTouch: vp.mobile, deviceScaleFactor: 1,
      });

      const errs = [];
      page.on("pageerror", (e) => errs.push(String(e.message).slice(0, 160)));
      /**
       * Resource failures are judged by request URL, not console text.
       * Chrome logs "Failed to load resource: net::ERR_FAILED" with no URL in
       * it, so filtering on the message alone either hides every real failure
       * or reports the app's own cross-origin self-ping five times per page.
       * `requestfailed` carries the URL, so it can be judged accurately.
       */
      const IGNORED_HOSTS = [
        // utils/selfPing.js pings the production backend on an interval; from a
        // local origin that is guaranteed CORS noise, not a page defect.
        "converterhubserver-i5kt.onrender.com",
        // AdSense is loaded globally from index.html. Its requests abort
        // routinely and are not this feature's concern — no ad slot is
        // rendered on a published portfolio (the shell is hidden).
        "googlesyndication.com",
        "doubleclick.net",
        "google-analytics.com",
        "googletagmanager.com",
      ];
      page.on("requestfailed", (req) => {
        const url = req.url();
        if (IGNORED_HOSTS.some((h) => url.includes(h))) return;
        errs.push(`request failed: ${url.slice(0, 110)} (${req.failure()?.errorText || "unknown"})`);
      });
      page.on("console", (m) => {
        if (m.type() !== "error") return;
        const text = String(m.text());
        // Judged above, by URL.
        if (text.startsWith("Failed to load resource")) return;
        if (IGNORED_HOSTS.some((h) => text.includes(h))) return;
        errs.push(`console: ${text.slice(0, 140)}`);
      });

      const doc = portfolioDoc(target.templateId || "minimal");

      await page.setRequestInterception(true);
      page.on("request", (req) => {
        const url = req.url();
        if (!url.includes("/api/")) return req.continue();
        // The app calls another origin, so an Authorization header triggers a
        // CORS preflight; answering it wrongly cancels the guarded navigation.
        const cors = {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
          "Access-Control-Allow-Headers": "*",
          "Access-Control-Max-Age": "600",
        };
        if (req.method() === "OPTIONS") return req.respond({ status: 204, headers: cors, body: "" });

        const apiPath = url.split("/api/")[1].split("?")[0];
        let body = { success: true, data: {} };
        if (apiPath === "auth/me") body = { success: true, user: SEED_USER };
        else if (apiPath === "portfolio") body = { success: true, data: { portfolio: doc } };
        else if (apiPath.startsWith("public/portfolio/")) body = { success: true, data: { portfolio: doc } };
        else if (apiPath === "portfolio/media") body = { success: true, data: { media: [] } };
        else if (apiPath.startsWith("portfolio/check-username/")) body = { success: true, data: { available: true } };
        else if (apiPath === "portfolio/messages") body = { success: true, data: { messages: [] } };

        req.respond({ status: 200, contentType: "application/json", headers: cors, body: JSON.stringify(body) });
      });

      try {
        await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 90000 });

        // theme.service.ts reads ch_theme BEFORE prefers-color-scheme, so the
        // theme must be written explicitly — otherwise a previous run's value
        // is read back and a "dark" capture silently comes out light.
        await page.evaluate((u, theme, guest) => {
          if (guest) {
            // A logged-out capture has to start genuinely logged out — a
            // leftover token from a previous page in the same profile would
            // silently make this an authenticated render.
            localStorage.removeItem("ch_user");
            localStorage.removeItem("ch_access_token");
          } else {
            localStorage.setItem("ch_user", JSON.stringify(u));
            localStorage.setItem("ch_access_token", "pf-check-token");
          }
          localStorage.setItem("ch_theme", theme);
        }, SEED_USER, THEME, !!target.guest);

        await page.goto(`${BASE}${target.path}`, { waitUntil: "networkidle2", timeout: 90000 });
        // Lazy chunks, scroll-reveal observers and web fonts need to settle
        // before any measurement is real.
        await new Promise((r) => setTimeout(r, 1800));

        const landed = new URL(page.url()).pathname;
        if (landed !== target.path) {
          bounces.push({ target: target.key, viewport: vp.name, landed });
          await page.close();
          continue;
        }

        // The peer's lesson: assert the theme actually applied rather than
        // trusting that we asked for it.
        const res = await page.evaluate(measure);
        if (target.chrome && res.darkClass !== (THEME === "dark")) {
          pageErrors.push({ target: target.key, viewport: vp.name, errs: [`THEME MISMATCH: wanted ${THEME}, got ${res.darkClass ? "dark" : "light"}`] });
        }

        await page.addStyleTag({
          content: "*,*::before,*::after{animation:none!important;transition:none!important}",
        });

        const file = path.join(OUT, `${target.key}-${vp.name}${THEME === "dark" ? "-dark" : ""}.png`);
        await page.screenshot({ path: file, fullPage: !target.chrome });
        shots.push(path.relative(path.resolve(__dirname, ".."), file));

        if (res.overflowX || res.offenders.length || res.smallTargets.length || res.imgNoAlt) {
          findings.push({ target: target.key, label: target.label, viewport: `${vp.name} (${vp.label})`, ...res });
        }
        if (errs.length) pageErrors.push({ target: target.key, viewport: vp.name, errs: errs.slice(0, 3) });

        // A published template that renders almost no text means a section
        // switch fell through — worth failing loudly rather than shipping.
        if (!target.chrome && res.bodyText < 600) {
          pageErrors.push({ target: target.key, viewport: vp.name, errs: [`THIN RENDER: only ${res.bodyText} chars of text`] });
        }
      } catch (e) {
        pageErrors.push({ target: target.key, viewport: vp.name, errs: [`LOAD FAIL: ${String(e.message).slice(0, 130)}`] });
      }
      try { await page.close(); } catch {}
    }
    process.stdout.write(".");
  }

  try { await browser.close(); } catch {}

  const line = "=".repeat(76);
  console.log(`\n${line}`);
  console.log(`PORTFOLIO REDESIGN CHECK — ${THEME} theme, ${FREE_USER ? "FREE" : "PRO"} user`);
  console.log(`base=${BASE}  viewports=${viewports.map((v) => v.name).join(",")}`);
  console.log(line);
  console.log(`screenshots: ${shots.length} -> ${path.relative(process.cwd(), OUT)}`);

  if (bounces.length) {
    console.log(`\nREDIRECTED (${bounces.length}) — route guard sent the browser elsewhere:`);
    for (const b of bounces) console.log(`  ${b.target} @${b.viewport} -> ${b.landed}`);
  }

  if (pageErrors.length) {
    console.log(`\nRUNTIME PROBLEMS (${pageErrors.length}):`);
    for (const p of pageErrors) {
      console.log(`  ${p.target} @${p.viewport}`);
      for (const e of p.errs) console.log(`      ${e}`);
    }
  }

  if (findings.length) {
    console.log(`\nLAYOUT FINDINGS (${findings.length}):`);
    for (const f of findings) {
      console.log(`  ${f.label} @${f.viewport}`);
      if (f.overflowX) console.log(`      page overflows x by ${f.overflowX}px`);
      for (const o of f.offenders) console.log(`      <${o.tag} class="${o.cls}"> extends ${o.past}px past the viewport (w=${o.width})`);
      for (const t of f.smallTargets) console.log(`      tap target ${t.size} — ${t.tag} "${t.label}"`);
      if (f.imgNoAlt) console.log(`      ${f.imgNoAlt} <img> without an alt attribute`);
    }
  }

  const clean = !bounces.length && !pageErrors.length && !findings.length;
  console.log(`\n${clean ? "PASS — no overflow, no runtime errors, no undersized targets." : "ISSUES FOUND (see above)."}`);
  console.log(line);

  process.exitCode = clean ? 0 : 1;
}

run().catch((e) => {
  console.error("check failed:", e);
  process.exit(2);
});
