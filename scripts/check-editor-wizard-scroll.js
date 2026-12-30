#!/usr/bin/env node
/**
 * /portfolio/edit onboarding wizard — scroll + Continue reachability.
 *
 * Reproduces the "stuck on Step 1" report: drives the real editor route with a
 * seeded session and an intercepted `GET /api/portfolio` that returns no
 * document, which is what puts the editor into `showOnboarding()`.
 *
 * Measures, per viewport, whether the template grid is reachable and whether
 * the Continue button can actually be brought on screen by scrolling.
 *
 *   node scripts/check-editor-wizard-scroll.js --base=http://localhost:4200
 */
const puppeteer = require("puppeteer");

const arg = (n, d) => {
  const hit = process.argv.slice(2).find(a => a.startsWith(`--${n}=`));
  return hit ? hit.split("=").slice(1).join("=") : d;
};
const BASE = arg("base", "http://localhost:4200").replace(/\/$/, "");
const ONLY = arg("only", "");

const VIEWPORTS = [
  { w: 1920, h: 1080 }, { w: 1440, h: 900 }, { w: 1366, h: 768 },
  { w: 1280, h: 720 },  { w: 1024, h: 768 }, { w: 768, h: 1024 },
  { w: 390,  h: 844 },  { w: 360,  h: 800 },
].filter(v => !ONLY || `${v.w}` === ONLY);

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "*",
  "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
};
const json = (body) => ({
  status: 200, contentType: "application/json", headers: CORS, body: JSON.stringify(body),
});

const USER = {
  _id: "u-wizard-probe", name: "Wizard Probe", email: "wizard.probe@example.test",
  role: "user", subscription: { plan: "free", status: "active" },
};

async function seed(page) {
  await page.evaluateOnNewDocument((user) => {
    try {
      localStorage.setItem("ch_user", JSON.stringify(user));
      localStorage.setItem("ch_access_token", "probe-token");
      localStorage.setItem("ch_refresh_token", "probe-refresh");
      localStorage.removeItem("theme");
    } catch { /* private mode */ }
  }, USER);
}

async function route(page) {
  await page.setRequestInterception(true);
  page.on("request", (req) => {
    const url = req.url();
    if (req.method() === "OPTIONS") return req.respond({ status: 204, headers: CORS, body: "" });
    // The account has no portfolio yet -> editor renders the onboarding wizard.
    if (/\/api\/portfolio(\?|$)/.test(url)) return req.respond(json({ data: { portfolio: null } }));
    if (/\/api\/auth\/(me|profile)/.test(url)) return req.respond(json({ data: { user: USER } }));
    if (/\/api\/auth\/refresh/.test(url)) return req.respond(json({ data: { accessToken: "probe-token" } }));
    if (/onrender\.com|\/ping/.test(url)) return req.respond(json({}));
    if (/googletagmanager|google-analytics|doubleclick|adsbygoogle|pagead/.test(url))
      return req.respond({ status: 204, headers: CORS, body: "" });
    if (/\/api\//.test(url)) return req.respond(json({ data: {} }));
    return req.continue();
  });
}

const KILL_ANIM = `*,*::before,*::after{animation:none!important;transition:none!important}
html{scroll-behavior:auto!important}`;

async function probe(page, vp) {
  await page.setViewport({ width: vp.w, height: vp.h, deviceScaleFactor: 1, hasTouch: vp.w < 820 });
  await page.goto(`${BASE}/portfolio/edit`, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.addStyleTag({ content: KILL_ANIM });
  await page.waitForSelector("app-onboarding-wizard", { timeout: 30000 });
  // Theme thumbs resolve their components lazily; the aspect-ratio wrapper
  // fixes each card's height regardless, but wait so the grid is fully laid
  // out before anything is measured.
  await page.waitForFunction(
    () => document.querySelectorAll("[data-wizard-card]").length >= 5,
    { timeout: 30000 },
  ).catch(() => {});
  await new Promise(r => setTimeout(r, 1500));

  const geom = () => page.evaluate(() => {
    const de = document.scrollingElement || document.documentElement;
    const nav = document.querySelector("app-onboarding-wizard [data-wizard-nav]");
    // Scoped to the wizard's own hooks on purpose: each template thumb mounts a
    // complete theme component, which brings its own <button>s, <h2>s and a
    // sticky site nav. An unscoped selector measures those instead.
    const cont = document.querySelector("[data-wizard-nav] button");
    const cards = [...document.querySelectorAll("[data-wizard-card]")];
    const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect();
      return { top: Math.round(b.top), bottom: Math.round(b.bottom), h: Math.round(b.height) }; };
    const inView = (el) => { if (!el) return false; const b = el.getBoundingClientRect();
      return b.top >= -2 && b.bottom <= window.innerHeight + 2 && b.height > 0; };
    const lock = document.querySelector(".pf-editor-root");
    return {
      lockPresent: !!lock,
      docScrollTop: Math.round(de.scrollTop), docScrollH: de.scrollHeight, docClientH: de.clientHeight,
      docCanScroll: de.scrollHeight - de.clientHeight > 1,
      maxScroll: Math.max(0, de.scrollHeight - de.clientHeight),
      htmlOverflowY: getComputedStyle(document.documentElement).overflowY,
      bodyOverflowY: getComputedStyle(document.body).overflowY,
      cardCount: cards.length, lastCard: r(cards[cards.length - 1]),
      navRect: r(nav), navPosition: nav ? getComputedStyle(nav).position : null,
      continueRect: r(cont), continueInView: inView(cont),
      docW: de.scrollWidth, winW: window.innerWidth,
      viewportH: window.innerHeight,
    };
  });

  const start = await geom();

  // ---- real user input, which `overflow: hidden` genuinely blocks ----------
  await page.mouse.move(Math.round(vp.w / 2), Math.round(vp.h / 2));
  for (let i = 0; i < 12; i++) await page.mouse.wheel({ deltaY: 400 });
  await new Promise(r => setTimeout(r, 400));
  const afterWheel = await geom();

  // keyboard: focus the page body, then End
  await page.evaluate(() => { const a = document.activeElement; if (a && a.blur) a.blur(); });
  await page.keyboard.press("End");
  await new Promise(r => setTimeout(r, 400));
  const afterKeys = await geom();

  let afterTouch = null;
  if (vp.w < 820) {
    await page.evaluate(() => window.scrollTo(0, 0));
    await new Promise(r => setTimeout(r, 200));
    try {
      await page.touchscreen.touchStart(Math.round(vp.w / 2), Math.round(vp.h * 0.75));
      for (let y = 0.75; y >= 0.15; y -= 0.1)
        await page.touchscreen.touchMove(Math.round(vp.w / 2), Math.round(vp.h * y));
      await page.touchscreen.touchEnd();
      await new Promise(r => setTimeout(r, 500));
      afterTouch = await geom();
    } catch { afterTouch = null; }
  }

  return { start, afterWheel, afterKeys, afterTouch };
}

(async () => {
  const browser = await puppeteer.launch({ headless: "new", args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  let bad = 0;
  const fails = [];
  try {
    for (const vp of VIEWPORTS) {
      const page = await browser.newPage();
      await seed(page); await route(page);
      const errs = [];
      page.on("pageerror", e => errs.push(e.message.split("\n")[0]));
      let r;
      try { r = await probe(page, vp); }
      catch (e) {
        console.log(`\n── ${vp.w}x${vp.h} ──\n  FATAL ${e.message.split("\n")[0]}`);
        bad++; fails.push(`${vp.w}x${vp.h}: fatal`); await page.close(); continue;
      }
      const { start, afterWheel, afterKeys, afterTouch } = r;
      const problems = [];

      if (start.lockPresent) problems.push("wizard still inside .pf-editor-root (viewport lock)");
      if (!start.docCanScroll && start.docScrollH > start.docClientH + 1)
        problems.push("content exceeds viewport but document cannot scroll");
      if (start.docW > start.winW + 1) problems.push(`horizontal overflow (${start.docW} > ${start.winW})`);

      const needsScroll = start.maxScroll > 1;
      const wheelMoved = afterWheel.docScrollTop - start.docScrollTop;
      if (needsScroll && wheelMoved <= 1) problems.push("mouse wheel does not scroll the page");
      if (needsScroll && afterKeys.docScrollTop <= 1) problems.push("End key does not scroll the page");
      if (afterTouch && needsScroll && afterTouch.docScrollTop <= 1)
        problems.push("touch drag does not scroll the page");

      // The whole point: Continue must be usable.
      const contReachable = afterWheel.continueInView || afterKeys.continueInView || start.continueInView;
      if (!contReachable) problems.push("Continue button never reachable");
      if (afterKeys.navPosition !== "sticky") problems.push(`nav is position:${afterKeys.navPosition}, expected sticky`);

      // Sticky bar must not bury the last card once scrolled to the end.
      if (afterKeys.lastCard && afterKeys.navRect &&
          afterKeys.lastCard.bottom > afterKeys.navRect.top + 1)
        problems.push("sticky nav overlaps the last template card at full scroll");

      if (errs.length) problems.push(`runtime error: ${errs[0]}`);

      console.log(`\n── ${vp.w}x${vp.h} ─────────────────────────────`);
      console.log(`  viewport-lock class present: ${start.lockPresent}`);
      console.log(`  document ${start.docScrollH}px in ${start.docClientH}px  -> scrollable=${start.docCanScroll}, max=${start.maxScroll}px`);
      console.log(`  html/body overflow-y: ${start.htmlOverflowY}/${start.bodyOverflowY}   width ${start.docW} vs ${start.winW}`);
      console.log(`  cards ${start.cardCount}   nav position=${start.navPosition} at ${JSON.stringify(start.navRect)}`);
      console.log(`  Continue  initial: inView=${start.continueInView} ${JSON.stringify(start.continueRect)}`);
      console.log(`  wheel x12 -> scrollTop ${start.docScrollTop}->${afterWheel.docScrollTop} (moved ${wheelMoved}px), Continue inView=${afterWheel.continueInView}`);
      console.log(`  End key   -> scrollTop ${afterKeys.docScrollTop}, Continue inView=${afterKeys.continueInView}`);
      if (afterTouch) console.log(`  touch drag-> scrollTop ${afterTouch.docScrollTop}, Continue inView=${afterTouch.continueInView}`);
      console.log(`  last card bottom ${afterKeys.lastCard ? afterKeys.lastCard.bottom : "?"} vs nav top ${afterKeys.navRect ? afterKeys.navRect.top : "?"}`);
      if (problems.length) { problems.forEach(p => console.log(`  [FAIL] ${p}`)); bad++; fails.push(`${vp.w}x${vp.h}: ${problems[0]}`); }
      else console.log(`  [ ok ] scrolls by wheel/keyboard${afterTouch ? "/touch" : ""}, Continue reachable, nav sticky, no overlap`);
      await page.close();
    }
  } finally { await browser.close(); }
  console.log(`\n${"=".repeat(62)}`);
  console.log(`  ${VIEWPORTS.length - bad}/${VIEWPORTS.length} viewports OK`);
  fails.forEach(f => console.log(`  FAILED  ${f}`));
  console.log(`${"=".repeat(62)}`);
  process.exit(bad === 0 ? 0 : 1);
})();
