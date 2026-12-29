#!/usr/bin/env node
/**
 * Acceptance check: the portfolio landing page, template gallery and template
 * previews must be reachable by a COMPLETELY logged-out visitor, while the
 * builder and the owner's dashboard must still demand authentication.
 *
 * Deliberately seeds no credentials. Every other Puppeteer checker in this
 * directory seeds `ch_user` + `ch_access_token` to get past the guards; this
 * one asserts the opposite, so a fresh profile with empty storage IS the
 * fixture. Each case runs in its own browser context so nothing — not a token,
 * not a theme preference, not a service worker — leaks between cases and
 * accidentally authenticates a later step.
 *
 *   node scripts/check-portfolio-public-access.js [--base http://localhost:4200]
 *
 * Exit code 0 = every assertion passed.
 *
 * Two practical notes, both learned the hard way against this app:
 *  - Pages here mount entire live-rendered websites (the gallery mounts five).
 *    One Chrome instance runs out of tabs partway through, so the suite is
 *    phased and the browser is recycled between phases.
 *  - `networkidle2` never fires against `ng serve` because the live-reload
 *    websocket stays open. Waits are `domcontentloaded` + an explicit settle.
 */

const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const baseIdx = args.indexOf('--base');
const BASE = baseIdx !== -1 ? args[baseIdx + 1] : 'http://localhost:4200';
const SHOT_DIR = path.join(__dirname, '..', '.ui-shots', 'portfolio-public-access');

const VIEWPORTS = {
  mobile:  { width: 390,  height: 844,  deviceScaleFactor: 1, isMobile: true,  hasTouch: true },
  tablet:  { width: 768,  height: 1024, deviceScaleFactor: 1, isMobile: false, hasTouch: true },
  desktop: { width: 1440, height: 900,  deviceScaleFactor: 1, isMobile: false, hasTouch: false },
};

const results = [];
const noise = [];
let failures = 0;

/** Third-party beacons and backend blips are environmental, not routing bugs.
 *  They are collected and printed, but they do not fail a routing acceptance. */
const NOISE = [
  'googlesyndication', 'doubleclick', 'google-analytics', 'googletagmanager',
  'gstatic', 'fundingchoicesmessages', 'adtrafficquality', 'localhost:3000',
];
function isNoise(text) {
  return NOISE.some(n => text.includes(n)) ||
    text === 'Failed to load resource: net::ERR_CONNECTION_REFUSED';
}

function record(name, pass, detail) {
  results.push({ name, pass, detail });
  if (!pass) failures += 1;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}

function pathOf(url) {
  try { const u = new URL(url); return u.pathname + u.search; } catch { return url; }
}

let browser;

async function newPage(ctx, viewport) {
  const page = await ctx.newPage();
  await page.setViewport(viewport);

  const consoleErrors = [];
  const navigations = [];
  const push = (text) => (isNoise(text) ? noise : consoleErrors).push(text);

  page.on('console', m => { if (m.type() === 'error') push(m.text()); });
  page.on('pageerror', e => push(`pageerror: ${e.message}`));
  page.on('requestfailed', r => push(`requestfailed: ${r.url()} (${r.failure()?.errorText})`));
  page.on('framenavigated', f => { if (f === page.mainFrame()) navigations.push(f.url()); });

  return { page, consoleErrors, navigations };
}

/** Settles Angular's initial render plus any guard redirect. */
async function settle(page) {
  await page.waitForFunction(
    () => document.querySelector('app-root')?.children.length > 0,
    { timeout: 20000 },
  ).catch(() => {});
  await new Promise(r => setTimeout(r, 900));
}

async function go(page, url) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await settle(page);
}

async function shoot(page, name) {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const file = path.join(SHOT_DIR, `${name}.png`);
  try {
    // A live-rendered theme can hold a running animation, and captureScreenshot
    // waits for a stable frame — which is what used to time out. Freeze first.
    await page.addStyleTag({
      content: '*,*::before,*::after{animation:none!important;transition:none!important;}',
    });
    await page.evaluate(() => window.scrollTo(0, 0));
    await new Promise(r => setTimeout(r, 250));
    await page.screenshot({ path: file, fullPage: false, captureBeyondViewport: false });
    console.log(`  shot → ${path.basename(file)}`);
  } catch (e) {
    // Evidence, not an assertion — never fail the run on a screenshot.
    console.log(`  (screenshot ${name} failed: ${String(e.message).split('\n')[0]})`);
  }
  return file;
}

async function phase(label) {
  if (browser) { try { await browser.close(); } catch {} }
  browser = await puppeteer.launch({
    headless: 'new',
    protocolTimeout: 240000,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  });
  console.log(`\n── ${label} ──`);
}

/** One case, own context, page always torn down. */
async function withCase(viewport, fn) {
  const ctx = await browser.createBrowserContext();
  try {
    const bundle = await newPage(ctx, viewport);
    try { return await fn(bundle); }
    finally { try { await bundle.page.close(); } catch {} }
  } finally { try { await ctx.close(); } catch {} }
}

const noLogin = (navs) => !navs.some(u => pathOf(u).startsWith('/login'));

(async () => {
  fs.mkdirSync(SHOT_DIR, { recursive: true });

  try {
    // ── 1. Homepage → Portfolio through the real site navigation ────────────
    await phase('1. Navigate from homepage to Portfolio');
    await withCase(VIEWPORTS.desktop, async ({ page, consoleErrors, navigations }) => {
      await go(page, BASE + '/');
      const clicked = await page.evaluate(() => {
        const links = [...document.querySelectorAll('a[href="/portfolio"]')];
        const visible = links.find(a => a.getBoundingClientRect().width > 0);
        if (!visible) return false;
        visible.click();
        return true;
      });
      await settle(page);

      const landed = pathOf(page.url());
      record('1. Homepage nav → /portfolio (not /login)',
        clicked && landed === '/portfolio', `clicked=${clicked} landed=${landed}`);
      record('1b. No app console errors',
        consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | ') || 'none');
      record('1c. No redirect through /login',
        noLogin(navigations), navigations.map(pathOf).join(' → '));
    });

    // ── 2/3. Direct URL + refresh, at each viewport ──────────────────────────
    for (const [label, vp] of Object.entries(VIEWPORTS)) {
      await phase(`2-3. Direct open + refresh (${label})`);
      await withCase(vp, async ({ page, consoleErrors, navigations }) => {
        await go(page, BASE + '/portfolio');
        const direct = pathOf(page.url());
        const heading = await page.evaluate(() =>
          document.querySelector('h1')?.textContent?.trim() ?? '');

        record(`2.${label} Direct /portfolio stays public`,
          direct === '/portfolio', `landed=${direct}`);
        record(`2.${label} Landing hero rendered`,
          /portfolio that stands out/i.test(heading), `h1="${heading.slice(0, 60)}"`);

        await shoot(page, `after-landing-${label}`);

        await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 });
        await settle(page);
        record(`3.${label} Refresh stays on landing`,
          pathOf(page.url()) === '/portfolio', `landed=${pathOf(page.url())}`);

        const overflow = await page.evaluate(() =>
          document.documentElement.scrollWidth - document.documentElement.clientWidth);
        record(`3.${label} No horizontal overflow`, overflow <= 1, `overflow=${overflow}px`);
        record(`3.${label} No app console errors`,
          consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | ') || 'none');
        record(`3.${label} No /login in nav history`, noLogin(navigations),
          navigations.map(pathOf).join(' → '));
      });
    }

    // ── 4. Template gallery ─────────────────────────────────────────────────
    await phase('4. Template gallery, logged out');
    await withCase(VIEWPORTS.desktop, async ({ page, consoleErrors, navigations }) => {
      await go(page, BASE + '/portfolio/templates');
      const landed = pathOf(page.url());
      const cards = await page.evaluate(() =>
        [...document.querySelectorAll('article')]
          .filter(a => !a.closest('app-template-thumb')).length);
      const backLabel = await page.evaluate(() => {
        const a = [...document.querySelectorAll('a')]
          .find(x => /back to portfolio overview|back to my portfolio/i.test(x.textContent || ''));
        return a ? `${a.textContent.trim()} -> ${a.getAttribute('href')}` : '';
      });

      record('4. /portfolio/templates public', landed === '/portfolio/templates', `landed=${landed}`);
      record('4b. Gallery rendered template cards', cards >= 5, `cards=${cards}`);
      record('4c. Guest back-link points at the public landing',
        /back to portfolio overview/i.test(backLabel) && /-> \/portfolio$/.test(backLabel),
        `link="${backLabel}"`);
      record('4d. No /login redirect', noLogin(navigations), navigations.map(pathOf).join(' → '));
      record('4e. No app console errors',
        consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | ') || 'none');
      await shoot(page, 'after-gallery-desktop');
    });

    // ── 5. Individual template previews ─────────────────────────────────────
    for (const id of ['minimal', 'creative', 'executive', 'devstudio', 'freelance']) {
      await phase(`5. Preview ${id}`);
      await withCase(VIEWPORTS.desktop, async ({ page, consoleErrors, navigations }) => {
        await go(page, `${BASE}/portfolio/templates/${id}`);
        const landed = pathOf(page.url());
        const textLen = await page.evaluate(() =>
          (document.body.innerText || '').replace(/\s+/g, ' ').trim().length);

        record(`5.${id} preview public`, landed === `/portfolio/templates/${id}`, `landed=${landed}`);
        record(`5.${id} rendered real content`, textLen > 400, `textLen=${textLen}`);
        record(`5.${id} no /login redirect`, noLogin(navigations), navigations.map(pathOf).join(' → '));
        record(`5.${id} no app console errors`,
          consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | ') || 'none');

        if (id === 'devstudio') await shoot(page, 'after-preview-devstudio-desktop');
      });
    }

    // ── 5m. A preview at phone width ────────────────────────────────────────
    await phase('5m. Preview on mobile');
    await withCase(VIEWPORTS.mobile, async ({ page }) => {
      await go(page, `${BASE}/portfolio/templates/minimal`);
      record('5m. Preview renders at 390px',
        pathOf(page.url()) === '/portfolio/templates/minimal', `landed=${pathOf(page.url())}`);
      await shoot(page, 'after-preview-minimal-mobile');
    });

    // ── 5z. Unknown slug canonicalises ──────────────────────────────────────
    await phase('5z. Unknown template slug');
    await withCase(VIEWPORTS.desktop, async ({ page }) => {
      await go(page, `${BASE}/portfolio/templates/does-not-exist`);
      record('5z. Unknown slug redirects to a real template',
        pathOf(page.url()) === '/portfolio/templates/minimal', `landed=${pathOf(page.url())}`);
    });

    // ── 6. Auth is requested only at "Create my portfolio" ──────────────────
    await phase('6. Create CTA reaches the auth prompt');
    await withCase(VIEWPORTS.desktop, async ({ page }) => {
      await go(page, BASE + '/portfolio');
      const clicked = await page.evaluate(() => {
        const btn = [...document.querySelectorAll('a')]
          .find(a => /create my portfolio/i.test(a.textContent || ''));
        if (!btn) return false;
        btn.click();
        return true;
      });
      await settle(page);

      const landed = pathOf(page.url());
      record('6. CTA reaches an auth prompt',
        clicked && /^\/(register|login)/.test(landed), `clicked=${clicked} landed=${landed}`);
      record('6b. Auth prompt carries a portfolio returnUrl',
        /returnUrl=/.test(landed) && /portfolio/.test(decodeURIComponent(landed)), `landed=${landed}`);
      await shoot(page, 'after-cta-register-desktop');

      // The cross-link must keep returnUrl, or signing up instead of signing in
      // silently drops the visitor on /dashboard.
      const crossHref = await page.evaluate(() => {
        const a = [...document.querySelectorAll('a')]
          .find(x => /sign in/i.test(x.textContent || ''));
        return a ? a.getAttribute('href') : null;
      });
      record('6c. register → login cross-link preserves returnUrl',
        !!crossHref && /returnUrl=/.test(crossHref), `href=${crossHref}`);
    });

    // ── 7. Private routes still protected ───────────────────────────────────
    await phase('7. Private routes still require auth');
    for (const priv of ['/portfolio/edit', '/portfolio/dashboard']) {
      await withCase(VIEWPORTS.desktop, async ({ page }) => {
        await go(page, BASE + priv);
        const landed = pathOf(page.url());
        record(`7. ${priv} still requires auth`,
          landed.startsWith('/login'), `landed=${landed}`);
        record(`7b. ${priv} returnUrl preserved`,
          landed.includes(encodeURIComponent(priv)) || landed.includes(priv), `landed=${landed}`);

        // The dashboard is the component that used to answer `/portfolio` with
        // the same guard it has always had, so its logged-out redirect is a
        // faithful picture of what `/portfolio` itself did BEFORE this change.
        if (priv === '/portfolio/dashboard') {
          await shoot(page, 'before-equivalent-dashboard-login-redirect');
        }
      });
    }

    // ── 8. Redirect-loop guard ──────────────────────────────────────────────
    await phase('8. Redirect-loop check');
    await withCase(VIEWPORTS.desktop, async ({ page, navigations }) => {
      await go(page, BASE + '/portfolio');
      await new Promise(r => setTimeout(r, 2500));
      const hits = navigations.filter(u => pathOf(u) === '/portfolio').length;
      record('8. No redirect loop on the landing page',
        hits <= 2 && navigations.length <= 4,
        `navigations=${navigations.map(pathOf).join(' → ')}`);
    });

  } finally {
    if (browser) { try { await browser.close(); } catch {} }
  }

  console.log('\n──────────────────────────────────────────');
  console.log(`${results.length - failures}/${results.length} assertions passed`);
  console.log(`screenshots: ${SHOT_DIR}`);
  if (noise.length) {
    console.log(`\nIgnored environmental noise (${noise.length}), not routing bugs:`);
    [...new Set(noise)].slice(0, 6).forEach(n => console.log(`  - ${n}`));
  }
  if (failures) {
    console.log('\nFAILURES:');
    results.filter(r => !r.pass).forEach(r => console.log(`  - ${r.name}: ${r.detail}`));
  }
  process.exit(failures ? 1 : 0);
})().catch(err => {
  console.error('checker crashed:', err);
  process.exit(1);
});
