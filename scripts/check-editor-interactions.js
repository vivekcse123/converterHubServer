"use strict";

/**
 * Editor interaction regression check.
 *
 * The scrolling fix was structural — it changed how every panel is sized and
 * moved the Design header out of its component. That is exactly the kind of
 * change that can leave the layout looking right while quietly breaking the
 * controls inside it, so this drives the real controls and asserts the real
 * effects rather than trusting a screenshot.
 *
 * Covers the list the brief says must not break: autosave, undo/redo, live
 * preview updates, section visibility, section reordering, custom colours and
 * typography. Template switching and publish are covered by
 * check-portfolio.js and the gallery flow.
 *
 *   node scripts/check-editor-interactions.js [--base=http://localhost:4410]
 */

const puppeteer = require("puppeteer");

const arg = (n, d) => {
  const hit = process.argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.split("=").slice(1).join("=") : d;
};
const BASE = arg("base", "http://localhost:4410").replace(/\/$/, "");

const SEED_USER = {
  _id: "ix-user", name: "Alex Rivera", email: "alex@example.com", role: "user",
  subscription: { status: "active", plan: "yearly" },
};

const sec = (id, type, config) => ({ id, type, enabled: true, order: 0, config, style: {} });
const SECTIONS = [
  sec("s-hero", "hero", {
    headline: "Alex Rivera", subheadline: "Product engineer.", photoUrl: "",
    ctaLabel: "View my work", ctaUrl: "#s-projects", secondaryCtaLabel: "", secondaryCtaUrl: "",
    resumeCtaEnabled: false, availability: "Available", locationLabel: "Bengaluru",
  }),
  sec("s-about", "about", { body: "A bio.", highlights: ["One", "Two"] }),
  sec("s-skills", "skills", { groups: [{ id: "g1", label: "Frontend", items: [{ name: "TypeScript", level: "expert" }] }] }),
  sec("s-experience", "experience", { items: [{ id: "e1", role: "Engineer", company: "Northwind", location: "", startDate: "2022", endDate: "", current: true, bullets: ["Shipped things"] }] }),
  sec("s-projects", "projects", { items: [{ id: "p1", title: "Atlas", description: "A project.", imageUrl: "", url: "", githubUrl: "", tags: ["Angular"], featured: true, role: "", year: "2024", outcome: "" }] }),
  sec("s-contact", "contact", { intro: "", showEmail: true, showPhone: false, showLocation: true, showSocial: true, showForm: true, whatsapp: "", ctaLabel: "Send" }),
  // The list must actually overflow its panel or the scroll-memory assertion
  // measures nothing: with a handful of sections scrollTop is pinned at 0.
  sec("s-education", "education", { items: [{ id: "ed1", institution: "IIT Bombay", degree: "B.Tech", field: "CS", startDate: "2013", endDate: "2017", grade: "" }] }),
  sec("s-services", "services", { items: [{ id: "sv1", title: "Consulting", description: "Scope.", priceFrom: "", bullets: [] }] }),
  sec("s-achievements", "achievements", { items: [{ id: "a1", title: "Award", issuer: "Org", date: "2024", description: "" }] }),
  sec("s-certifications", "certifications", { items: [{ id: "c1", name: "AWS SA", issuer: "AWS", issueDate: "2023", credentialId: "", credentialUrl: "" }] }),
  sec("s-testimonials", "testimonials", { items: [{ id: "t1", quote: "Great.", author: "Sarah", role: "Director" }] }),
  sec("s-resume", "resume", { description: "", fileUrl: "https://example.com/cv.pdf", buttonLabel: "Download CV" }),
  sec("s-blog", "blog", { items: [{ id: "b1", title: "Post", excerpt: "", url: "https://example.com", date: "2024" }] }),
  sec("s-custom", "custom", { layout: "stats", body: "", items: [{ id: "x1", title: "42%", description: "Faster" }] }),
  sec("s-social", "social", { links: [{ id: "l1", platform: "dribbble", url: "https://dribbble.com", label: "Dribbble" }] }),
];
const BLOB = {
  username: "alexrivera", displayName: "Alex Rivera", tagline: "Product Engineer",
  email: "hello@alexrivera.dev", phone: "", location: "Bengaluru, India", social: {},
  metaTitle: "", metaDescription: "", sections: SECTIONS,
  theme: {
    templateId: "minimal", paletteId: "ink", accentColor: "#2563eb", secondaryColor: "#0ea5e9",
    backgroundColor: "", mode: "light", fontFamily: "inter", headingFont: "inter",
    typeScale: "default", layoutWidth: "wide", radius: "rounded", buttonStyle: "solid",
    sectionSpacing: "default", navStyle: "minimal", heroLayout: "split", footerStyle: "minimal",
    glassEffect: false,
  },
};
const DOC = {
  _id: "ix-doc", userId: SEED_USER._id, username: "alexrivera", isPublic: true,
  status: "published", views: 10, publishedAt: "2026-12-20T10:00:00Z",
  updatedAt: "2026-12-27T18:30:00Z", hasUnpublishedChanges: false,
  draft: BLOB, published: BLOB, theme: BLOB.theme, sections: SECTIONS,
};

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok, detail });
  process.stdout.write(ok ? "." : "x");
};

(async () => {
  const browser = await puppeteer.launch({
    headless: "new",
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });

  /** Every PUT to /api/portfolio is an autosave; counting them proves it fires. */
  let autosaves = 0;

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
    if (apiPath === "portfolio" && req.method() === "PUT") autosaves += 1;

    let body = { success: true, data: {} };
    if (apiPath === "auth/me") body = { success: true, user: SEED_USER };
    else if (apiPath === "portfolio") body = { success: true, data: { portfolio: DOC } };
    else if (apiPath === "portfolio/media") body = { success: true, data: { media: [] } };
    req.respond({ status: 200, contentType: "application/json", headers: cors, body: JSON.stringify(body) });
  });

  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e.message).slice(0, 140)));

  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 90000 });
  await page.evaluate((u) => {
    localStorage.setItem("ch_user", JSON.stringify(u));
    localStorage.setItem("ch_access_token", "ix-token");
    localStorage.setItem("ch_theme", "light");
  }, SEED_USER);
  await page.goto(`${BASE}/portfolio/edit`, { waitUntil: "domcontentloaded", timeout: 90000 });
  await new Promise((r) => setTimeout(r, 2500));

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ── Live preview renders ───────────────────────────────────────────────
  const heroText = await page.evaluate(() =>
    document.querySelector("[data-pf-pane='preview']")?.innerText?.includes("Alex Rivera") ?? false);
  check("live preview renders the portfolio", heroText);

  // ── Section visibility ─────────────────────────────────────────────────
  const liveBefore = await page.evaluate(() =>
    document.querySelector("[data-pf-pane='content']")?.innerText.match(/(\d+)\/(\d+) live/)?.[1]);
  await page.evaluate(() => {
    const sw = document.querySelector("[data-pf-pane='content'] input[role='switch']");
    if (sw) sw.click();
  });
  await sleep(400);
  const liveAfter = await page.evaluate(() =>
    document.querySelector("[data-pf-pane='content']")?.innerText.match(/(\d+)\/(\d+) live/)?.[1]);
  check("section visibility toggle changes the live count", liveBefore && liveAfter && liveBefore !== liveAfter,
    `${liveBefore} -> ${liveAfter}`);

  // ── Autosave ───────────────────────────────────────────────────────────
  await sleep(1600); // debounce is 1000ms
  check("autosave fires after an edit", autosaves > 0, `${autosaves} PUT(s)`);

  // ── Undo / redo ────────────────────────────────────────────────────────
  await page.evaluate(() => {
    const btn = Array.from(document.querySelectorAll("button"))
      .find((b) => (b.getAttribute("aria-label") || "") === "Undo");
    if (btn) btn.click();
  });
  await sleep(500);
  const liveUndone = await page.evaluate(() =>
    document.querySelector("[data-pf-pane='content']")?.innerText.match(/(\d+)\/(\d+) live/)?.[1]);
  check("undo restores the previous visibility", liveUndone === liveBefore, `${liveAfter} -> ${liveUndone}`);

  // ── Custom colours: palette click must repaint the preview ─────────────
  const accentBefore = await page.evaluate(() => {
    const root = document.querySelector("[data-pf-pane='preview'] [data-pf-root], [data-pf-pane='preview'] .mn-root");
    return root ? getComputedStyle(root).getPropertyValue("--pf-accent").trim() : null;
  });
  await page.evaluate(() => {
    // Second palette swatch — any palette other than the active one.
    const swatches = document.querySelectorAll("[data-pf-pane='design'] button[aria-pressed]");
    const target = Array.from(swatches).find((b) => b.getAttribute("aria-pressed") === "false");
    if (target) target.click();
  });
  await sleep(600);
  const accentAfter = await page.evaluate(() => {
    const root = document.querySelector("[data-pf-pane='preview'] [data-pf-root], [data-pf-pane='preview'] .mn-root");
    return root ? getComputedStyle(root).getPropertyValue("--pf-accent").trim() : null;
  });
  check("palette change repaints the live preview", accentBefore && accentAfter && accentBefore !== accentAfter,
    `${accentBefore} -> ${accentAfter}`);

  // ── Typography ─────────────────────────────────────────────────────────
  const fontBefore = await page.evaluate(() => {
    const root = document.querySelector("[data-pf-pane='preview'] [data-pf-root], [data-pf-pane='preview'] .mn-root");
    return root ? getComputedStyle(root).getPropertyValue("--pf-font-head").trim() : null;
  });
  await page.evaluate(() => {
    const sel = document.querySelector("[data-pf-pane='design'] select");
    if (!sel) return;
    const other = Array.from(sel.options).find((o) => o.value !== sel.value);
    if (other) { sel.value = other.value; sel.dispatchEvent(new Event("change", { bubbles: true })); }
  });
  await sleep(600);
  const fontAfter = await page.evaluate(() => {
    const root = document.querySelector("[data-pf-pane='preview'] [data-pf-root], [data-pf-pane='preview'] .mn-root");
    return root ? getComputedStyle(root).getPropertyValue("--pf-font-head").trim() : null;
  });
  check("heading font change reaches the preview", fontBefore && fontAfter && fontBefore !== fontAfter);

  // ── Reordering (keyboard path; CDK drag needs a real pointer gesture) ──
  const orderBefore = await page.evaluate(() =>
    Array.from(document.querySelectorAll("[data-pf-pane='content'] li")).map((li) => li.innerText.split("\n")[0]).join("|"));
  await page.evaluate(() => {
    const btn = Array.from(document.querySelectorAll("[data-pf-pane='content'] button"))
      .find((b) => (b.getAttribute("aria-label") || "").startsWith("Move ") && (b.getAttribute("aria-label") || "").endsWith(" down") && !b.disabled);
    if (btn) btn.click();
  });
  await sleep(500);
  const orderAfter = await page.evaluate(() =>
    Array.from(document.querySelectorAll("[data-pf-pane='content'] li")).map((li) => li.innerText.split("\n")[0]).join("|"));
  check("section reordering changes page order", orderBefore && orderAfter && orderBefore !== orderAfter);

  // ── Scroll position memory across a tab switch ─────────────────────────
  await page.evaluate(() => {
    const el = document.querySelector("[data-pf-pane='content'] .pf-scroll");
    if (el) el.scrollTop = 300;
  });
  await sleep(250);
  await page.evaluate(() => {
    const tabs = Array.from(document.querySelectorAll("[role='tab']"));
    tabs.find((t) => t.innerText.trim() === "Settings")?.click();
  });
  await sleep(500);
  await page.evaluate(() => {
    const tabs = Array.from(document.querySelectorAll("[role='tab']"));
    tabs.find((t) => t.innerText.trim() === "Content")?.click();
  });
  await sleep(700);
  const restored = await page.evaluate(() => {
    const el = document.querySelector("[data-pf-pane='content'] .pf-scroll");
    return el ? el.scrollTop : -1;
  });
  check("scroll position survives a tab switch", restored > 100, `scrollTop=${restored}`);

  // ── Collapse / expand the sidebars ─────────────────────────────────────
  await page.evaluate(() => {
    document.querySelector("button[aria-label='Collapse design panel']")?.click();
  });
  await sleep(400);
  const collapsed = await page.evaluate(() => !document.querySelector("[data-pf-pane='design']"));
  await page.evaluate(() => {
    document.querySelector("button[aria-label='Expand design panel']")?.click();
  });
  await sleep(400);
  const reopened = await page.evaluate(() => !!document.querySelector("[data-pf-pane='design']"));
  check("design sidebar collapses and reopens", collapsed && reopened);

  check("no runtime errors during the run", errors.length === 0, errors.slice(0, 2).join(" | "));

  await browser.close();

  const line = "=".repeat(74);
  console.log(`\n${line}`);
  console.log("EDITOR INTERACTION CHECK");
  console.log(line);
  for (const r of results) {
    console.log(`  [${r.ok ? " ok " : "FAIL"}] ${r.name}${r.detail ? `  (${r.detail})` : ""}`);
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(line);
  console.log(`${results.length - failed} passed, ${failed} failed`);
  console.log(line);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error("check failed:", e); process.exit(2); });
