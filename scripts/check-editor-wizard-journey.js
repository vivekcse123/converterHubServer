#!/usr/bin/env node
/**
 * /portfolio/edit onboarding wizard — full three-step journey for a NEW user.
 *
 * Covers the regression list: scroll the grid, pick a free template, advance,
 * go back and forward, confirm a Pro template is gated for a free account, and
 * finish at step 3. Runs against a static build; `ng serve` reloads mid-run.
 *
 *   node scripts/check-editor-wizard-journey.js --base=http://localhost:4411
 */
const puppeteer = require("puppeteer");

const arg = (n, d) => {
  const hit = process.argv.slice(2).find(a => a.startsWith(`--${n}=`));
  return hit ? hit.split("=").slice(1).join("=") : d;
};
const BASE = arg("base", "http://localhost:4411").replace(/\/$/, "");
const SHOTS = process.argv.includes("--shots");
const OUT = require("path").resolve(__dirname, "..", ".ui-shots/wizard");

const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "*",
  "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS" };
const json = (b) => ({ status: 200, contentType: "application/json", headers: CORS, body: JSON.stringify(b) });
const USER = { _id: "u-journey", name: "Journey", email: "journey@example.test",
  role: "user", subscription: { plan: "free", status: "active" } };

const results = [];
const check = (name, pass, detail = "") => {
  results.push({ name, pass, detail });
  console.log(`  ${pass ? "[ ok ]" : "[FAIL]"} ${name}${detail ? `   ${detail}` : ""}`);
};

const state = (page) => page.evaluate(() => {
  const txt = (s) => { const e = document.querySelector(s); return e ? (e.textContent || "").trim() : null; };
  const nav = document.querySelector("[data-wizard-nav]");
  const cont = nav ? nav.querySelector("button:not([disabled]), button[disabled]") : null;
  const btns = nav ? [...nav.querySelectorAll("button")] : [];
  const primary = btns.find(b => /continue|create my portfolio/i.test(b.textContent || ""));
  const backBtn = btns.find(b => /^back$/i.test((b.textContent || "").trim()));
  const de = document.scrollingElement || document.documentElement;
  const cards = [...document.querySelectorAll("[data-wizard-card]")];
  const selected = cards.findIndex(c => c.getAttribute("aria-pressed") === "true");
  const inView = (el) => { if (!el) return false; const b = el.getBoundingClientRect();
    return b.top >= -2 && b.bottom <= window.innerHeight + 2 && b.height > 0; };
  return {
    stepLabel: txt("app-onboarding-wizard p"),
    heading: txt("app-onboarding-wizard h1"),
    cardCount: cards.length,
    selectedIndex: selected,
    selectedName: selected >= 0 ? (cards[selected].querySelector("h2") || {}).textContent : null,
    primaryText: primary ? (primary.textContent || "").trim() : null,
    primaryDisabled: primary ? primary.disabled : null,
    primaryInView: inView(primary),
    hasBack: !!backBtn,
    lockedNotice: !!(document.body.textContent || "").match(/That template is part of Pro/i),
    scrollTop: Math.round(de.scrollTop),
    maxScroll: Math.max(0, de.scrollHeight - de.clientHeight),
    usernameInput: !!document.querySelector("app-onboarding-wizard input"),
  };
});

const clickCard = async (page, i) => {
  await page.evaluate((idx) => document.querySelectorAll("[data-wizard-card]")[idx].click(), i);
  await new Promise(r => setTimeout(r, 300));
};
const clickPrimary = async (page) => {
  await page.evaluate(() => {
    const nav = document.querySelector("[data-wizard-nav]");
    const b = [...nav.querySelectorAll("button")].find(x => /continue|create my portfolio/i.test(x.textContent || ""));
    b.click();
  });
  await new Promise(r => setTimeout(r, 500));
};
const clickBack = async (page) => {
  await page.evaluate(() => {
    const nav = document.querySelector("[data-wizard-nav]");
    const b = [...nav.querySelectorAll("button")].find(x => /^back$/i.test((x.textContent || "").trim()));
    b.click();
  });
  await new Promise(r => setTimeout(r, 400));
};

(async () => {
  const fs = require("fs");
  if (SHOTS) fs.mkdirSync(OUT, { recursive: true });
  const browser = await puppeteer.launch({ headless: "new", args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  const page = await browser.newPage();
  const errs = [];
  page.on("pageerror", e => errs.push(e.message.split("\n")[0]));

  await page.evaluateOnNewDocument((u) => {
    localStorage.setItem("ch_user", JSON.stringify(u));
    localStorage.setItem("ch_access_token", "t");
    localStorage.removeItem("theme");
  }, USER);
  await page.setRequestInterception(true);
  let created = null;
  page.on("request", (req) => {
    const url = req.url(), m = req.method();
    if (m === "OPTIONS") return req.respond({ status: 204, headers: CORS, body: "" });
    if (/\/api\/portfolio\/check-username\//.test(url)) return req.respond(json({ data: { available: true } }));
    if (/\/api\/portfolio(\?|$)/.test(url) && (m === "POST" || m === "PUT" || m === "PATCH")) {
      try { created = JSON.parse(req.postData() || "{}"); } catch { created = {}; }
      return req.respond(json({ data: { portfolio: { ...created, _id: "p-new-1" } } }));
    }
    if (/\/api\/portfolio(\?|$)/.test(url)) return req.respond(json({ data: { portfolio: null } }));
    if (/\/api\//.test(url)) return req.respond(json({ data: { user: USER } }));
    if (/onrender|googletag|analytics|adsby|pagead|doubleclick/.test(url)) return req.respond(json({}));
    return req.continue();
  });

  await page.setViewport({ width: 1366, height: 768 });
  await page.goto(`${BASE}/portfolio/edit`, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.addStyleTag({ content: `*,*::before,*::after{animation:none!important;transition:none!important}html{scroll-behavior:auto!important}` });
  await page.waitForSelector("[data-wizard-card]", { timeout: 30000 });
  await new Promise(r => setTimeout(r, 1200));

  console.log(`\nbase: ${BASE}\n\n── Step 1: template selection ──────────────`);
  let s = await state(page);
  check("step 1 renders all five templates", s.cardCount === 5, `cards=${s.cardCount}`);
  check("Continue visible without scrolling", s.primaryInView, `rect in view, scrollTop=${s.scrollTop}`);
  check("grid is scrollable past the fold", s.maxScroll > 0, `${s.maxScroll}px of scroll`);

  // scroll through the whole grid
  await page.mouse.move(683, 384);
  for (let i = 0; i < 12; i++) await page.mouse.wheel({ deltaY: 400 });
  await new Promise(r => setTimeout(r, 400));
  let sc = await state(page);
  check("wheel reaches the bottom of the grid", sc.scrollTop >= sc.maxScroll - 2, `scrollTop=${sc.scrollTop}/${sc.maxScroll}`);
  check("Continue still visible at full scroll", sc.primaryInView);
  if (SHOTS) await page.screenshot({ path: `${OUT}/step1-1366x768-scrolled.png`, fullPage: false });

  // Pro template must be gated for a free account (executive = index 2)
  await clickCard(page, 2);
  s = await state(page);
  check("picking a Pro template shows the upgrade notice", s.lockedNotice);
  check("picking a Pro template disables Continue", s.primaryDisabled === true);
  if (SHOTS) await page.screenshot({ path: `${OUT}/step1-pro-locked.png`, fullPage: false });

  // Free template (creative = index 1)
  await clickCard(page, 1);
  s = await state(page);
  check("picking a free template clears the notice", !s.lockedNotice);
  check("picking a free template enables Continue", s.primaryDisabled === false);
  check("selection is highlighted via aria-pressed", s.selectedIndex === 1, `index=${s.selectedIndex}`);
  const scrollAfterPick = s.scrollTop;
  check("selecting does not reset scroll position", scrollAfterPick > 0, `scrollTop=${scrollAfterPick}`);

  console.log(`\n── Step 2: claim URL ───────────────────────`);
  await clickPrimary(page);
  s = await state(page);
  check("advances to step 2", /Step 2 of 3/i.test(s.stepLabel || ""), s.stepLabel);
  check("step change scrolls back to top", s.scrollTop === 0, `scrollTop=${s.scrollTop}`);
  check("step 2 shows the URL field", s.usernameInput);
  check("Back button appears from step 2", s.hasBack);
  check("Continue gated until the URL is valid", s.primaryDisabled === true);

  await page.type("app-onboarding-wizard input", "journey-demo", { delay: 12 });
  await new Promise(r => setTimeout(r, 900));
  s = await state(page);
  check("available URL enables Continue", s.primaryDisabled === false);
  if (SHOTS) await page.screenshot({ path: `${OUT}/step2-1366x768.png`, fullPage: false });

  console.log(`\n── Navigation: back and forward ────────────`);
  await clickBack(page);
  s = await state(page);
  check("Back returns to step 1", /Step 1 of 3/i.test(s.stepLabel || ""), s.stepLabel);
  check("chosen template survives going back", s.selectedIndex === 1, `index=${s.selectedIndex}`);
  await clickPrimary(page);
  s = await state(page);
  check("forward again reaches step 2 with the URL kept", /Step 2 of 3/i.test(s.stepLabel || "") && s.primaryDisabled === false);

  console.log(`\n── Step 3: finish ──────────────────────────`);
  await clickPrimary(page);
  s = await state(page);
  check("advances to step 3", /Step 3 of 3/i.test(s.stepLabel || ""), s.stepLabel);
  check("final button reads Create my portfolio", /create my portfolio/i.test(s.primaryText || ""), s.primaryText);
  check("final button is reachable", s.primaryInView);
  if (SHOTS) await page.screenshot({ path: `${OUT}/step3-1366x768.png`, fullPage: false });

  await clickPrimary(page);
  await new Promise(r => setTimeout(r, 1500));
  check("create request was sent with the chosen template", !!created && /creative/.test(JSON.stringify(created)),
    created ? `templateId=${(created.theme || {}).templateId}` : "no request");
  check("left the wizard after creating", !(await page.$("[data-wizard-card]")));

  check("no runtime errors during the journey", errs.length === 0, errs[0] || "");

  // mobile pass
  console.log(`\n── Mobile 390x844 ──────────────────────────`);
  const m = await browser.newPage();
  await m.evaluateOnNewDocument((u) => {
    localStorage.setItem("ch_user", JSON.stringify(u)); localStorage.setItem("ch_access_token", "t");
  }, USER);
  await m.setRequestInterception(true);
  m.on("request", (req) => {
    const url = req.url();
    if (req.method() === "OPTIONS") return req.respond({ status: 204, headers: CORS, body: "" });
    if (/\/api\/portfolio\/check-username\//.test(url)) return req.respond(json({ data: { available: true } }));
    if (/\/api\/portfolio(\?|$)/.test(url)) return req.respond(json({ data: { portfolio: null } }));
    if (/\/api\//.test(url)) return req.respond(json({ data: { user: USER } }));
    if (/onrender|googletag|analytics|adsby|pagead/.test(url)) return req.respond(json({}));
    return req.continue();
  });
  await m.setViewport({ width: 390, height: 844, hasTouch: true, isMobile: true });
  await m.goto(`${BASE}/portfolio/edit`, { waitUntil: "domcontentloaded", timeout: 60000 });
  await m.addStyleTag({ content: `*,*::before,*::after{animation:none!important;transition:none!important}` });
  await m.waitForSelector("[data-wizard-card]", { timeout: 30000 });
  await new Promise(r => setTimeout(r, 1200));
  const ms = await state(m);
  check("mobile: five cards render", ms.cardCount === 5);
  check("mobile: Continue visible without scrolling", ms.primaryInView);
  check("mobile: page scrolls", ms.maxScroll > 0, `${ms.maxScroll}px`);
  const tooSmall = await m.evaluate(() => {
    const nav = document.querySelector("[data-wizard-nav]");
    return [...nav.querySelectorAll("button")].filter(b => b.getBoundingClientRect().height < 44).length;
  });
  check("mobile: nav buttons are touch-sized (>=44px)", tooSmall === 0, `${tooSmall} undersized`);
  if (SHOTS) await m.screenshot({ path: `${OUT}/step1-390x844.png`, fullPage: false });

  await browser.close();
  const bad = results.filter(r => !r.pass);
  console.log(`\n${"=".repeat(60)}\n  ${results.length - bad.length}/${results.length} checks passed`);
  bad.forEach(b => console.log(`  FAILED  ${b.name}  ${b.detail}`));
  console.log(`${"=".repeat(60)}`);
  if (SHOTS) console.log(`  screenshots -> ${OUT}`);
  process.exit(bad.length ? 1 : 0);
})();
