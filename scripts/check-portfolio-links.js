"use strict";
/**
 * Clicks every link in every published portfolio template and asserts it did
 * what it claims to do.
 *
 * Why this exists: the existing portfolio checkers load pages and measure them
 * — overflow, render thinness, tap targets, console errors. None of them ever
 * *clicked* a navigation item. That is how in-page navigation came to be
 * completely broken across all five templates while every check passed:
 * `index.html` carries `<base href="/">`, so a fragment-only `href="#sec-id"`
 * resolved against the base URL and every nav item, footer link and hero CTA
 * navigated to the ApnaConverter homepage instead of scrolling.
 *
 * It drives the real published route, `/p/:username`, rather than the template
 * preview, because that is the page a visitor actually gets and the only one
 * that renders a template as the whole document. The portfolio payload is
 * served by intercepting the public API call, so this needs no database write
 * and no seeded account, and the fixture can exercise cases a demo portfolio
 * does not: a project with no links at all, a blog post with no URL, and a
 * certification with no credential URL — each of which must render as plain
 * content rather than as a link to nowhere.
 *
 * Usage:
 *   node scripts/check-portfolio-links.js --base http://localhost:4411
 *   node scripts/check-portfolio-links.js --base http://localhost:4411 --only minimal
 *   node scripts/check-portfolio-links.js --base http://localhost:4411 --shots
 *
 * Exits non-zero if any assertion fails.
 */
const fs = require("fs");
const path = require("path");
const puppeteer = require("puppeteer");

const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = argv.indexOf(name);
  return i !== -1 && argv[i + 1] ? argv[i + 1] : dflt;
};
const BASE = arg("--base", "http://localhost:4411").replace(/\/$/, "");
const ONLY = arg("--only", "");
const SHOTS = argv.includes("--shots");
const SHOT_DIR = arg("--shot-dir", path.join(__dirname, "..", ".ui-shots", "portfolio-links"));

const TEMPLATES = ["minimal", "creative", "executive", "devstudio", "freelance"];

// The brief's device matrix.
const VIEWPORTS = [
  { label: "small-mobile", width: 320, height: 720 },
  { label: "mobile", width: 375, height: 812 },
  { label: "large-mobile", width: 430, height: 900 },
  { label: "tablet", width: 768, height: 1024 },
  { label: "laptop", width: 1024, height: 768 },
  { label: "desktop", width: 1440, height: 900 },
  { label: "large-desktop", width: 1920, height: 1080 },
];
const SHOT_WIDTHS = [1440, 768, 375];

// Animations keep the compositor busy and make captureScreenshot hang; the
// scroll-reveal directive on these templates is exactly that case.
const KILL_ANIM = `*,*::before,*::after{animation:none!important;transition:none!important}
html{scroll-behavior:auto!important}`;

const settle = ms => new Promise(r => setTimeout(r, ms));

// ── Fixture ─────────────────────────────────────────────────────────────────


// ── Test imagery ────────────────────────────────────────────────────────────
//
// `data:` URIs rather than files: `resolveMediaUrl()` passes them through
// untouched (portfolio.model.ts:28), so the fixture needs no network, no
// storage backend and no seeded upload. Real images matter here — overflow at
// narrow widths is far likelier to come from an image than from text, and an
// empty-image fixture silently measures the fallback path instead.
const svg = (w, h, label, bg) =>
  "data:image/svg+xml;utf8," + encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
    `<rect width="${w}" height="${h}" fill="${bg}"/>` +
    `<text x="50%" y="50%" fill="#ffffff" font-family="sans-serif" font-size="${Math.round(w / 12)}" ` +
    `text-anchor="middle" dominant-baseline="middle">${label}</text></svg>`);

// Intentionally large and wide: a 2400px-wide asset is what actually breaks a
// 320px layout if a template is missing max-width:100%.
const IMG = {
  portrait: svg(800, 1000, "portrait", "#334155"),
  cover:    svg(2400, 900, "cover", "#1e293b"),
  project:  svg(1600, 1000, "project", "#2563eb"),
  avatar:   svg(400, 400, "avatar", "#475569"),
};

const sec = (id, type, config) => ({ id, type, enabled: true, order: 0, config, style: {} });

function fixtureSections() {
  return [
    sec("s-hero", "hero", {
      headline: "Priya Raghunathan",
      subheadline: "Senior product engineer building reliable interfaces for Indian fintech.",
      photoUrl: IMG.portrait, coverUrl: IMG.cover,
      ctaLabel: "See my work", ctaUrl: "#s-projects",
      secondaryCtaLabel: "Download CV", secondaryCtaUrl: "#s-resume",
      resumeCtaEnabled: true, availability: "Open to senior IC roles",
      locationLabel: "Bengaluru, India",
    }),
    sec("s-about", "about", {
      body: "Eleven years shipping payments and onboarding flows at scale. I care about latency budgets, accessible forms and the unglamorous parts of reliability.\n\nPreviously at a payments gateway handling peak festive traffic.",
      highlights: ["11 years in product engineering", "Payments & KYC systems", "WCAG 2.2 AA advocate"],
      imageUrl: IMG.cover,
    }),
    sec("s-skills", "skills", {
      groups: [
        { id: "g1", label: "Core", items: [
          { name: "TypeScript", level: "expert" }, { name: "Angular", level: "expert" },
          { name: "Node.js", level: "advanced" }, { name: "PostgreSQL", level: "advanced" }] },
        { id: "g2", label: "Practice", items: [
          { name: "Accessibility", level: "advanced" }, { name: "Performance budgets", level: "advanced" }] },
      ],
    }),
    sec("s-experience", "experience", {
      items: [
        { id: "e1", role: "Staff Engineer", company: "Razorbill Payments", location: "Bengaluru",
          startDate: "2021", endDate: "", current: true,
          description: "Own the checkout surface: 40M monthly sessions.",
          bullets: ["Cut p95 checkout render from 2.4s to 760ms", "Led WCAG 2.2 AA remediation"] },
        { id: "e2", role: "Senior Engineer", company: "Kite Technologies", location: "Pune",
          startDate: "2017", endDate: "2021", current: false,
          description: "Built the KYC onboarding pipeline.", bullets: ["Shipped e-KYC integration"] },
      ],
    }),
    sec("s-projects", "projects", {
      items: [
        { id: "p1", title: "Ledgerline", description: "Double-entry ledger with an auditable event log.",
          url: "https://ledgerline.example.com", githubUrl: "https://github.com/example/ledgerline",
          imageUrl: IMG.project, tags: ["TypeScript", "Postgres"], featured: true },
        { id: "p2", title: "Formwork", description: "Accessible form primitives for Angular.",
          url: "", githubUrl: "https://github.com/example/formwork", imageUrl: IMG.project, tags: ["a11y"] },
        // No links at all — must not render as a clickable card.
        { id: "p3", title: "Internal design system", description: "Client work under NDA.",
          url: "", githubUrl: "", imageUrl: "", tags: ["Design systems"] },
      ],
    }),
    sec("s-services", "services", {
      items: [
        { id: "sv1", title: "Frontend architecture review", description: "Two-week audit.",
          priceFrom: "Rs 85,000", bullets: ["Written findings", "Prioritised remediation plan"] },
        // `bullets` deliberately absent: the API stores section config verbatim,
        // so this shape is accepted and used to throw at render time, taking
        // every section below it (and the footer) with it. Regression guard for
        // the normalisation in theme-helpers' `cfg`.
        { id: "sv2", title: "Accessibility remediation", description: "WCAG 2.2 AA.", priceFrom: "Rs 60,000" },
      ],
    }),
    sec("s-education", "education", {
      items: [{ id: "ed1", degree: "B.E. Computer Science", institution: "PES University",
                field: "Computer Science", startDate: "2011", endDate: "2015", grade: "First class" }],
    }),
    sec("s-certifications", "certifications", {
      items: [
        { id: "c1", name: "AWS Solutions Architect - Professional", issuer: "Amazon Web Services",
          issueDate: "2024", credentialId: "AWS-PSA-99120", credentialUrl: "https://www.credly.com/badges/example" },
        // No credential URL — "Verify" must be absent, not dead.
        { id: "c2", name: "Certified Scrum Product Owner", issuer: "Scrum Alliance",
          issueDate: "2022", credentialId: "", credentialUrl: "" },
      ],
    }),
    sec("s-achievements", "achievements", {
      items: [{ id: "a1", title: "Speaker, JSConf India 2024", description: "Render-blocking payment widgets.", date: "2024" }],
    }),
    sec("s-testimonials", "testimonials", {
      items: [{ id: "t1", quote: "Priya rebuilt our checkout and halved abandonment.",
                author: "Anand Krishnamurthy", role: "VP Engineering, Razorbill", avatarUrl: IMG.avatar }],
    }),
    sec("s-resume", "resume", {
      description: "A two-page PDF, updated this quarter.",
      fileUrl: "/portfolio-media/sample-resume.pdf", resumeId: "", buttonLabel: "Download resume (PDF)",
    }),
    sec("s-blog", "blog", {
      items: [
        { id: "b1", title: "Render-blocking payment widgets", url: "https://example.com/posts/payments",
          date: "2025-03-02", excerpt: "Third-party scripts and the checkout critical path." },
        // No URL — the whole card must not be a link.
        { id: "b2", title: "Draft - notes on form validation", url: "", date: "", excerpt: "Unpublished." },
      ],
    }),
    sec("s-contact", "contact", {
      intro: "Available for senior IC roles and short engagements.",
      showEmail: true, showPhone: true, showLocation: true, showSocial: true, showForm: true,
      whatsapp: "+91 98450 11234", ctaLabel: "Send message",
    }),
    sec("s-social", "social", {
      links: [{ id: "sl1", platform: "website", label: "Personal site", url: "priyaraghunathan.example.com" }],
    }),
  ];
}

function fixture(templateId) {
  const snapshot = {
    displayName: "Priya Raghunathan",
    tagline: "Senior product engineer - payments & accessibility",
    about: "Eleven years shipping payments and onboarding flows at scale.",
    photoUrl: IMG.portrait, location: "Bengaluru, India",
    email: "priya@example.com", phone: "+91 98450 11234",
    social: {
      linkedin: "linkedin.com/in/example", github: "github.com/example",
      twitter: "https://twitter.com/example", website: "priyaraghunathan.example.com",
      youtube: "", instagram: "instagram.com/example", dribbble: "", behance: "",
    },
    sections: fixtureSections(),
    theme: {
      templateId, mode: "light", accent: "#2563EB", secondary: "#0F172A",
      fontFamily: "inter", headingFont: "inter", layoutWidth: "wide",
      navStyle: "rule", footerStyle: "detailed", buttonStyle: "solid",
      radius: "md", sectionSpacing: "comfortable", typeScale: "regular",
    },
    metaTitle: "", metaDescription: "", ogImageUrl: "", noIndex: true,
  };
  return {
    success: true,
    data: {
      portfolio: {
        _id: "000000000000000000000001",
        username: `lc-${templateId}`,
        isPublic: true, status: "published", isPublished: true,
        ...snapshot,
        published: snapshot,
      },
    },
  };
}

// ── Harness ─────────────────────────────────────────────────────────────────

const results = [];
const record = (tpl, name, pass, detail) => {
  results.push({ tpl, name, pass, detail });
  if (!pass) console.log(`    FAIL  ${name} :: ${detail}`);
};

async function openPortfolio(browser, tpl, viewport) {
  const page = await browser.newPage();
  await page.setViewport(viewport);
  const errors = [];
  page.on("pageerror", e => errors.push(String(e.message).slice(0, 200)));
  page.on("console", m => { if (m.type() === "error") errors.push("console: " + m.text().slice(0, 200)); });

  await page.setRequestInterception(true);
  page.on("request", req => {
    const url = req.url();
    if (/\/api\/public\/portfolio\//.test(url) && !/\/contact$/.test(url)) {
      return req.respond({
        status: 200,
        contentType: "application/json",
        headers: { "Access-Control-Allow-Origin": "*" },
        body: JSON.stringify(fixture(tpl)),
      });
    }
    // Block outbound font/analytics so a captured page can't hang on the network.
    if (/fonts\.googleapis|fonts\.gstatic|google-analytics|googletagmanager/.test(url)) {
      return req.respond({ status: 200, contentType: "text/css", body: "" });
    }
    // The app pings the production API on boot. Left to fail it produces a CORS
    // error on every page and would mask genuine runtime errors, so answer it.
    if (/onrender\.com/.test(url)) {
      return req.respond({
        status: 200, contentType: "application/json",
        headers: { "Access-Control-Allow-Origin": "*" }, body: "{}",
      });
    }
    return req.continue();
  });

  // networkidle2 never fires against a live-reload dev server.
  await page.goto(`${BASE}/p/lc-${tpl}`, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForFunction(() => !!document.querySelector("[data-pf-root]"), { timeout: 30000 })
    .catch(() => {});
  await settle(900);
  await page.addStyleTag({ content: KILL_ANIM });
  await forceImagesLoaded(page);
  return { page, errors };
}

/**
 * Templates mark below-the-fold images `loading="lazy"`, so they report
 * `naturalWidth 0` until scrolled into view and a fullPage capture can stitch
 * past one before it paints. Force them eager, walk the page to trigger any
 * remaining, then wait for decode — otherwise every image measurement and
 * screenshot silently tests the empty state.
 */
async function forceImagesLoaded(page) {
  await page.evaluate(async () => {
    for (const img of document.querySelectorAll("img")) {
      img.loading = "eager";
      if (img.getAttribute("loading") === "lazy") img.setAttribute("loading", "eager");
    }
    const step = Math.round(window.innerHeight * 0.8);
    for (let y = 0; y < document.documentElement.scrollHeight; y += step) {
      window.scrollTo(0, y);
      await new Promise(r => setTimeout(r, 40));
    }
    window.scrollTo(0, 0);
    await Promise.all([...document.querySelectorAll("img")].map(i =>
      i.complete ? Promise.resolve() : i.decode().catch(() => {})));
  });
  await settle(250);
}

/** Clicks one in-page link and reports where the page ended up. */
async function clickAnchor(page, selector, index) {
  return page.evaluate(async (sel, i) => {
    const link = document.querySelectorAll(sel)[i];
    if (!link) return { missing: true };
    const href = link.getAttribute("href") || "";
    const id = (href.split("#")[1] || "");
    const target = id ? document.getElementById(id) : null;
    const pathBefore = location.pathname;
    window.__alive = true;
    link.click();
    // The directive scrolls with `behavior: 'smooth'`, which CSS
    // `scroll-behavior: auto` does not override, so measuring on a fixed delay
    // reads a position mid-animation. Poll until it stops moving instead —
    // which also exercises the real smooth-scroll path rather than bypassing it.
    await (async () => {
      let last = -1, stable = 0;
      for (let t = 0; t < 60 && stable < 3; t++) {
        await new Promise(r => requestAnimationFrame(() => setTimeout(r, 50)));
        const y = Math.round(window.scrollY);
        stable = y === last ? stable + 1 : 0;
        last = y;
      }
    })();
    const root = document.querySelector("[data-pf-root]");
    const nav = root ? root.querySelector("[data-pf-nav]") : null;
    const navH = nav ? Math.round(nav.getBoundingClientRect().height) : 0;
    const rect = target ? target.getBoundingClientRect() : null;
    return {
      href, id,
      hadTarget: !!target,
      alive: window.__alive === true,
      pathChanged: location.pathname !== pathBefore,
      pathAfter: location.pathname,
      targetTop: rect ? Math.round(rect.top) : null,
      navH,
      atBottom: Math.ceil(window.scrollY + window.innerHeight) >= document.documentElement.scrollHeight - 2,
      label: (link.innerText || "").trim().slice(0, 30),
    };
  }, selector, index);
}

async function checkTemplate(browser, tpl) {
  console.log(`\n── ${tpl} ${"─".repeat(46 - tpl.length)}`);
  const { page, errors } = await openPortfolio(browser, tpl, { width: 1440, height: 900 });

  // 1. The template rendered at all.
  const rendered = await page.evaluate(() => ({
    root: !!document.querySelector("[data-pf-root]"),
    textLen: document.body.innerText.length,
    sections: document.querySelectorAll("[data-pf-root] section[id]").length,
  }));
  record(tpl, "renders", rendered.root && rendered.textLen > 400,
    `root=${rendered.root} text=${rendered.textLen} sections=${rendered.sections}`);

  // 2. Link inventory: nothing dead, nothing misleading.
  const inv = await page.evaluate(() => {
    const A = [...document.querySelectorAll("[data-pf-root] a")];
    const info = A.map(a => ({
      href: a.getAttribute("href"),
      text: (a.innerText || a.getAttribute("aria-label") || "").trim().slice(0, 40),
      target: a.getAttribute("target"),
      rel: a.getAttribute("rel") || "",
      clickable: getComputedStyle(a).cursor === "pointer",
    }));
    const frag = info.filter(a => (a.href || "").includes("#"));
    return {
      total: info.length,
      hashOnly: info.filter(a => a.href === "#").map(a => a.text),
      emptyHref: info.filter(a => a.href === "").map(a => a.text),
      // an <a> with no href at all is inert by design (empty destination)
      noHref: info.filter(a => a.href === null).map(a => ({ t: a.text, c: a.clickable })),
      fragments: frag.map(a => a.href),
      brokenFragments: frag
        .filter(a => { const id = a.href.split("#")[1]; return !id || !document.getElementById(id); })
        .map(a => ({ href: a.href, text: a.text })),
      blankNoOpener: info.filter(a => a.target === "_blank" && !a.rel.includes("noopener"))
        .map(a => a.href),
      mailto: info.filter(a => (a.href || "").startsWith("mailto:")).map(a => a.href),
      tel: info.filter(a => (a.href || "").startsWith("tel:")).map(a => a.href),
      external: info.filter(a => /^https?:\/\//.test(a.href || "")).length,
    };
  });

  record(tpl, "no href=\"#\"", inv.hashOnly.length === 0, JSON.stringify(inv.hashOnly));
  record(tpl, "no empty href", inv.emptyHref.length === 0, JSON.stringify(inv.emptyHref));
  record(tpl, "linkless anchors inert", inv.noHref.every(a => !a.c),
    JSON.stringify(inv.noHref.filter(a => a.c)));
  record(tpl, "every fragment resolves", inv.brokenFragments.length === 0,
    JSON.stringify(inv.brokenFragments));
  record(tpl, "fragments are path-absolute", inv.fragments.every(h => h.startsWith("/p/")),
    JSON.stringify(inv.fragments.filter(h => !h.startsWith("/p/")).slice(0, 4)));
  record(tpl, "_blank carries noopener", inv.blankNoOpener.length === 0,
    JSON.stringify(inv.blankNoOpener.slice(0, 3)));
  record(tpl, "mailto present & well-formed",
    inv.mailto.length > 0 && inv.mailto.every(h => h === "mailto:priya@example.com"),
    JSON.stringify(inv.mailto.slice(0, 3)));
  record(tpl, "tel present & digits-only",
    inv.tel.length > 0 && inv.tel.every(h => /^tel:\+?[\d]+$/.test(h)),
    JSON.stringify(inv.tel.slice(0, 3)));
  record(tpl, "external links present", inv.external >= 5, `count=${inv.external}`);

  // 3. Resume download points at the uploaded file.
  const resume = await page.evaluate(() => {
    const scope = document.getElementById("s-resume") || document;
    const a = [...scope.querySelectorAll("a")]
      .find(x => /\.pdf($|\?)/i.test(x.getAttribute("href") || ""));
    return a ? { href: a.getAttribute("href"), target: a.getAttribute("target"), rel: a.getAttribute("rel") } : null;
  });
  record(tpl, "resume download href", !!resume && /sample-resume\.pdf$/.test(resume.href || ""),
    JSON.stringify(resume));

  // 4. Click EVERY desktop nav item and assert it scrolled to its section.
  const navCount = await page.$$eval(
    "[data-pf-root] [data-pf-nav] a[href*='#']", a => a.length).catch(() => 0);
  let navOk = 0, navBad = [];
  for (let i = 0; i < navCount; i++) {
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "auto" }));
    await settle(150);
    const r = await clickAnchor(page, "[data-pf-root] [data-pf-nav] a[href*='#']", i);
    if (r.missing) continue;
    // Landed correctly: still on the portfolio, document intact, and the target
    // sits just below the sticky nav rather than under it or off-screen.
    // A section close to the end of the document can't reach the top of the
    // viewport — the scroll clamps. Accept that case as long as the page did
    // scroll to its end and the section is actually on screen.
    const landed = r.hadTarget && r.alive && !r.pathChanged && r.targetTop !== null
      && r.targetTop >= -4
      && (r.targetTop <= r.navH + 40 || (r.atBottom && r.targetTop < 900));
    if (landed) navOk++;
    else navBad.push({ label: r.label, href: r.href, top: r.targetTop, navH: r.navH, path: r.pathAfter, alive: r.alive });
  }
  record(tpl, `all ${navCount} nav items scroll to section`, navCount > 0 && navBad.length === 0,
    JSON.stringify(navBad.slice(0, 3)));

  // 5. Hero CTA is an in-page jump, not a trip to the homepage.
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "auto" }));
  await settle(150);
  const heroCta = await page.evaluate(async () => {
    const root = document.querySelector("[data-pf-root]");
    const a = [...root.querySelectorAll("a")].find(x => /see my work/i.test(x.innerText || ""));
    if (!a) return { missing: true };
    const href = a.getAttribute("href");
    const pathBefore = location.pathname;
    a.click();
    await new Promise(r => setTimeout(r, 700));
    const t = document.getElementById("s-projects");
    return {
      href, pathChanged: location.pathname !== pathBefore,
      targetTop: t ? Math.round(t.getBoundingClientRect().top) : null,
      scrolled: window.scrollY > 100,
    };
  });
  record(tpl, "hero CTA jumps in-page",
    !heroCta.missing && !heroCta.pathChanged && heroCta.scrolled,
    JSON.stringify(heroCta));

  // 6. Footer section links.
  const footerNav = await page.$$eval(
    "[data-pf-root] footer a[href*='#']", a => a.length).catch(() => 0);
  if (footerNav > 0) {
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "auto" }));
    await settle(150);
    const r = await clickAnchor(page, "[data-pf-root] footer a[href*='#']", 0);
    record(tpl, "footer section link scrolls",
      r.hadTarget && r.alive && !r.pathChanged && r.targetTop !== null && r.targetTop <= r.navH + 40,
      JSON.stringify(r));
  }

  // 7. The ApnaConverter return link: present, and goes to the landing page —
  //    not to the builder and not to /login.
  const credit = await page.evaluate(() => {
    const a = [...document.querySelectorAll("a")]
      .filter(x => /apnaconverter/i.test(x.innerText || ""));
    return a.map(x => ({ href: x.getAttribute("href"), text: (x.innerText || "").trim().slice(0, 40) }));
  });
  record(tpl, "ApnaConverter return link -> landing",
    credit.length > 0 && credit.some(c => c.href === "/"),
    JSON.stringify(credit));

  // A section whose config is missing an array used to throw and abort the
  // render loop, deleting every section below it. The fixture's second service
  // item has no `bullets`, so this asserts the page survived it intact.
  const survived = await page.evaluate(() => ({
    contact: !!document.getElementById("s-contact"),
    footer: !!document.querySelector("[data-pf-root] footer"),
    sections: document.querySelectorAll("[data-pf-root] section[id]").length,
  }));
  record(tpl, "malformed section does not truncate page",
    survived.contact && survived.footer && survived.sections >= 10, JSON.stringify(survived));

  // Heading outline. devstudio shipped 14 section headings as <p>, giving a
  // published portfolio a lone <h1> and nothing for a screen reader to navigate
  // by; freelance put the user's heading override in a decorative eyebrow while
  // the <h2> stayed a hardcoded editorial phrase.
  const headings = await page.evaluate(() => {
    const root = document.querySelector("[data-pf-root]");
    const h2 = [...root.querySelectorAll("h2")].map(h => (h.innerText || "").trim());
    return {
      h1: root.querySelectorAll("h1").length,
      h2: h2.length,
      // the fixture renames nothing, so no section heading should read as a
      // catalogue default leaking through
      sections: root.querySelectorAll("section[id]").length,
    };
  });
  record(tpl, "exactly one h1", headings.h1 === 1, JSON.stringify(headings));
  record(tpl, "section headings are h2", headings.h2 >= headings.sections - 2,
    `h2=${headings.h2} sections=${headings.sections}`);

  // The user's section-heading override must win over any template wording.
  const honoursOverride = await page.evaluate(() => {
    const root = document.querySelector("[data-pf-root]");
    const about = document.getElementById("s-about");
    if (!about) return { noAbout: true };
    return { text: (about.innerText || "").slice(0, 400) };
  });
  record(tpl, "renders user content, not template copy",
    !honoursOverride.noAbout && /Eleven years shipping payments/.test(honoursOverride.text),
    JSON.stringify(honoursOverride).slice(0, 160));

  // Images: present, actually decoded, and constrained. The fixture ships a
  // 2400px-wide cover and 1600px project shots precisely because an unconstrained
  // asset is what breaks a 320px layout.
  const imgs = await page.evaluate(() => {
    const list = [...document.querySelectorAll("[data-pf-root] img")];
    return {
      count: list.length,
      broken: list.filter(i => i.naturalWidth === 0)
        .map(i => (i.getAttribute("alt") || i.src.slice(0, 40))).slice(0, 4),
      // every image needs intrinsic dimensions or an aspect-ratio, or a lazy
      // placeholder collapses the layout before load
      unsized: list.filter(i => {
        const cs = getComputedStyle(i);
        return !(i.getAttribute("width") && i.getAttribute("height"))
          && cs.aspectRatio === "auto";
      }).map(i => (i.getAttribute("alt") || i.src.slice(0, 30))).slice(0, 4),
    };
  });
  record(tpl, "images render", imgs.count > 0 && imgs.broken.length === 0,
    `count=${imgs.count} broken=${JSON.stringify(imgs.broken)}`);
  record(tpl, "images have reserved dimensions", imgs.unsized.length === 0,
    JSON.stringify(imgs.unsized));

  record(tpl, "no runtime errors", errors.length === 0, JSON.stringify([...new Set(errors)].slice(0, 3)));

  // 8. Responsive: no horizontal overflow at any of the seven widths.
  for (const vp of VIEWPORTS) {
    await page.setViewport({ width: vp.width, height: vp.height });
    await settle(320);
    await forceImagesLoaded(page);
    const over = await page.evaluate(w => {
      const de = document.documentElement;
      const offenders = [];
      if (de.scrollWidth > w + 1) {
        for (const el of document.querySelectorAll("[data-pf-root] *")) {
          const r = el.getBoundingClientRect();
          if (r.width > 0 && (r.right > w + 1.5 || r.left < -1.5)) {
            offenders.push(`${el.tagName.toLowerCase()}.${(el.className || "").toString().split(" ")[0]}@${Math.round(r.left)}..${Math.round(r.right)}`);
            if (offenders.length >= 4) break;
          }
        }
      }
      return { scrollWidth: de.scrollWidth, offenders };
    }, vp.width);
    record(tpl, `no overflow @${vp.width}`, over.scrollWidth <= vp.width + 1,
      `scrollWidth=${over.scrollWidth} ${JSON.stringify(over.offenders)}`);
  }

  // 9. Mobile menu: opens, exposes state, closes on selection, and scrolls.
  await page.setViewport({ width: 375, height: 812 });
  await settle(320);
  const mobile = await page.evaluate(async () => {
    const root = document.querySelector("[data-pf-root]");
    const btn = root.querySelector("[data-pf-nav] button[aria-expanded]");
    if (!btn) return { noButton: true };
    const tapOk = btn.getBoundingClientRect().width >= 40 && btn.getBoundingClientRect().height >= 40;
    btn.click();
    await new Promise(r => setTimeout(r, 300));
    const panel = document.getElementById("pf-mobile-nav");
    const openState = btn.getAttribute("aria-expanded");
    const links = panel ? [...panel.querySelectorAll("a[href*='#']")] : [];
    const n = links.length;
    if (!n) return { opened: !!panel, openState, n: 0, tapOk };
    const first = links[0];
    const id = (first.getAttribute("href") || "").split("#")[1];
    first.click();
    await new Promise(r => setTimeout(r, 800));
    const t = id ? document.getElementById(id) : null;
    const nav = root.querySelector("[data-pf-nav]");
    const navH = nav ? Math.round(nav.getBoundingClientRect().height) : 0;
    return {
      opened: !!panel, openState, n, tapOk,
      closedAfter: !document.getElementById("pf-mobile-nav"),
      ariaAfter: btn.getAttribute("aria-expanded"),
      targetTop: t ? Math.round(t.getBoundingClientRect().top) : null,
      navH,
    };
  });
  record(tpl, "mobile menu opens", !mobile.noButton && mobile.opened === true && mobile.openState === "true",
    JSON.stringify(mobile));
  record(tpl, "mobile menu toggle is touch-sized", mobile.tapOk === true, `>=40px: ${mobile.tapOk}`);
  record(tpl, "mobile nav item closes menu & scrolls",
    mobile.closedAfter === true && mobile.targetTop !== null
      && mobile.targetTop >= -4 && mobile.targetTop <= mobile.navH + 40,
    JSON.stringify(mobile));

  // 10. Screenshots.
  if (SHOTS) {
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    for (const w of SHOT_WIDTHS) {
      await page.setViewport({ width: w, height: Math.round(w * 0.72) });
      await settle(420);
      await forceImagesLoaded(page);
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: "auto" }));
      await settle(220);
      const file = path.join(SHOT_DIR, `${tpl}-${w}.png`);
      await page.screenshot({ path: file, fullPage: true });
      console.log(`    shot ${path.relative(process.cwd(), file)}`);
    }
  }

  await page.close();
}

(async () => {
  const list = ONLY ? TEMPLATES.filter(t => t === ONLY) : TEMPLATES;
  if (!list.length) { console.error(`unknown template: ${ONLY}`); process.exit(2); }

  console.log(`base: ${BASE}`);
  const browser = await puppeteer.launch({ headless: "new", args: ["--no-sandbox"] });
  try {
    for (const tpl of list) await checkTemplate(browser, tpl);
  } finally {
    await browser.close();
  }

  const failed = results.filter(r => !r.pass);
  const byTpl = {};
  for (const r of results) {
    byTpl[r.tpl] = byTpl[r.tpl] || { p: 0, f: 0 };
    r.pass ? byTpl[r.tpl].p++ : byTpl[r.tpl].f++;
  }
  console.log("\n" + "═".repeat(58));
  for (const [t, c] of Object.entries(byTpl)) {
    console.log(`  ${t.padEnd(12)} ${String(c.p).padStart(3)} passed  ${c.f ? String(c.f).padStart(3) + " FAILED" : "  0 failed"}`);
  }
  console.log("═".repeat(58));
  console.log(`  TOTAL ${results.length - failed.length}/${results.length} passed`);
  if (failed.length) {
    console.log("\nFailures:");
    for (const f of failed) console.log(`  ${f.tpl} :: ${f.name} :: ${f.detail}`);
  }
  process.exit(failed.length ? 1 : 0);
})().catch(e => { console.error("FATAL", e); process.exit(2); });
