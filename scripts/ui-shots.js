#!/usr/bin/env node
/**
 * ui-shots.js — capture before/after screenshots of the key product surfaces
 * at the three acceptance widths (1440 / 768 / 390).
 *
 *   node scripts/ui-shots.js before            # all pages, all widths
 *   node scripts/ui-shots.js after gallery     # one page key
 *
 * Writes to scripts/../.ui-shots/<phase>/<page>-<width>.png
 */
const fs   = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');

const BASE = process.env.UI_BASE || 'http://localhost:4200';

// Seeded so proGuard / authGuard pages render instead of bouncing to login.
const SEED_USER = {
  _id: 'ui-shot-user', name: 'Vivek Verma', email: 'vermavivek0402@gmail.com',
  role: 'user',
  // auth.service.ts's isPro() reads `subscription`, not an isPro flag —
  // without this, proGuard bounces /portfolio to /pricing.
  subscription: { status: 'active', plan: 'yearly' },
};

const PAGES = {
  gallery:        '/resume-templates',
  builder:        '/resume-builder',
  // ?role= seeds a filled sample resume and ?template= skips the onboarding
  // picker, so this lands straight in the editing workspace.
  editor:         '/resume-builder?role=software-engineer&template=modern-professional',
  dashboard:      '/dashboard',
  'portfolio-editor': '/portfolio',
  admin:          '/admin',
  home:           '/',
};

/** Minimal but realistic payloads — enough for each surface to render populated. */
const API_STUBS = {
  __default: { success: true, data: [], items: [], total: 0 },
  'auth/me':  { success: true, user: SEED_USER },
  'portfolio': { success: true, data: null, portfolio: null },
  'history': {
    success: true, total: 3, page: 1,
    data: [
      { _id: 'h1', tool: 'PDF to Word',  fileName: 'offer-letter.pdf', status: 'completed', createdAt: '2026-12-26T09:14:00Z', sizeBytes: 284_117 },
      { _id: 'h2', tool: 'Image Compress', fileName: 'profile.png',    status: 'completed', createdAt: '2026-12-24T17:02:00Z', sizeBytes: 1_904_552 },
      { _id: 'h3', tool: 'Merge PDF',    fileName: 'portfolio.pdf',    status: 'completed', createdAt: '2026-12-21T11:48:00Z', sizeBytes: 5_221_003 },
    ],
  },
  // Mirrors GET /api/admin/me/permissions — superadmin is unrestricted, so
  // grant every key in src/config/adminPermissions.js.
  'admin/me/permissions': {
    success: true,
    data: {
      role: 'superadmin',
      permissions: [
        'users.view', 'users.edit', 'users.delete', 'users.role.assign',
        'users.moderate', 'users.subscription.manage',
        'portfolios.view', 'portfolios.moderate', 'portfolios.delete',
        'conversions.view', 'conversions.manage',
        'payments.view', 'payments.manage',
        'analytics.view', 'activity.view',
        'settings.plans.manage', 'settings.branding.manage', 'settings.logs.view',
      ],
    },
  },
  // Shapes mirror admin.controller.js so the admin dashboard populates instead
  // of sitting in its loading skeletons.
  'admin/analytics/overview': { success: true, data: {
    users:       { total: 12840, today: 37, week: 291, month: 1204, active: 3156 },
    conversions: { total: 98213, today: 412, week: 2890, month: 11340, failed: 118 },
  }},
  'admin/analytics/revenue': { success: true, data: { today: 4740, month: 128900, currency: 'INR' } },
  'admin/analytics/tools': { success: true, data: [
    { tool: 'PDF to Word', count: 3120 }, { tool: 'Merge PDF', count: 2480 },
  ]},
  // getTrending() is read as `.data.trending`.
  'admin/analytics/trending': { success: true, data: { trending: [
    { tool: 'PDF to Word',  slug: 'pdf-to-word',  count: 3120, changePct: 12 },
    { tool: 'Merge PDF',    slug: 'merge-pdf',    count: 2480, changePct: 7 },
    { tool: 'Compress PDF', slug: 'compress-pdf', count: 1975, changePct: -3 },
    { tool: 'Image to PDF', slug: 'image-to-pdf', count: 1610, changePct: 21 },
    { tool: 'Split PDF',    slug: 'split-pdf',    count: 1288, changePct: 4 },
    { tool: 'OCR',          slug: 'ocr',          count: 940,  changePct: 15 },
  ]}},
  'admin/analytics/subscription-stats': { success: true, data: { active: 642, cancelled: 58, trialing: 21, total: 721 } },
  'admin/queue/stats': { success: true, data: { stats: { waiting: 6, active: 2, failed: 3, completed: 8820 }, available: true } },
  // The dashboard reads `.pagination.total`, not `.data.total`.
  'admin/portfolios': { success: true, data: [], pagination: { total: 1830, page: 1, limit: 1 } },
  'admin/activity-logs': { success: true, data: [
    { _id: 'a1', action: 'user.suspend', actor: 'admin@apnaconverter.com', createdAt: '2026-12-27T09:12:00Z' },
    { _id: 'a2', action: 'plan.update',  actor: 'editor@apnaconverter.com', createdAt: '2026-12-27T08:40:00Z' },
    { _id: 'a3', action: 'portfolio.hide', actor: 'mod@apnaconverter.com', createdAt: '2026-12-26T19:05:00Z' },
  ]},
  'subscription/me': { success: true, data: { plan: 'pro', status: 'active', renewsAt: '2027-06-01T00:00:00Z' } },
};

/** Infinite-scroll pages: fullPage capture is unreliable, use a tall viewport. */
const NO_FULLPAGE = new Set(['gallery']);

const WIDTHS = [
  { w: 1440, h: 900, m: false },
  { w: 768,  h: 1024, m: true },
  { w: 390,  h: 844, m: true },
];

/**
 * Assert the dev server is serving the CURRENT build, not its last good bundle.
 * Angular keeps answering 200 with a stale bundle after a compile error, so
 * "the page rendered" does not mean "the page rendered this code". Pass a
 * string that exists in the source you just changed.
 *   UI_ASSERT='app-site-nav' node scripts/ui-shots.js <phase> <page...>
 */
async function assertFreshBuild(browser, needle) {
  const page = await browser.newPage();
  try {
    const urls = [];
    page.on('response', r => { if (/\.(js|css)(\?|$)/.test(r.url())) urls.push(r.url()); });
    await page.goto(BASE + '/', { waitUntil: 'networkidle2', timeout: 60000 });
    for (const u of urls) {
      const txt = await page.evaluate(async (x) => {
        try { return await (await fetch(x)).text(); } catch { return ''; }
      }, u);
      if (txt.includes(needle)) { console.log(`build freshness OK — "${needle}" found in ${u.split('/').pop()}`); return true; }
    }
    console.log(`BUILD MAY BE STALE — "${needle}" not found in ${urls.length} served bundles. Captures below are NOT trustworthy.`);
    return false;
  } finally { await page.close(); }
}

(async () => {
  const phase = process.argv[2] || 'before';
  const only  = process.argv.slice(3);
  const keys  = only.length ? only : Object.keys(PAGES);

  const outDir = path.join(__dirname, '..', '.ui-shots', phase);
  fs.mkdirSync(outDir, { recursive: true });

  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });

  if (process.env.UI_ASSERT) await assertFreshBuild(browser, process.env.UI_ASSERT);

  for (const key of keys) {
    const route = PAGES[key];
    if (!route) { console.log(`skip unknown page "${key}"`); continue; }

    for (const { w, h, m } of WIDTHS) {
      const page = await browser.newPage();
      await page.setViewport({ width: w, height: h, isMobile: m, deviceScaleFactor: 1 });
      const errs = [];
      page.on('pageerror', e => errs.push(String(e.message).slice(0, 200)));

      // The dashboard and admin shells log out and bounce to "/" on a 401, so
      // without a real account there is nothing to photograph. Stub the API
      // with plausible success payloads instead of seeding a database user.
      await page.setRequestInterception(true);
      page.on('request', (req) => {
        const url = req.url();
        if (!url.includes('/api/')) return req.continue();
        // The app calls :3000 from :4200, so an Authorization header triggers
        // a CORS preflight. Answering it wrongly makes the fetch reject, which
        // rejects adminGuard's canActivate and silently cancels the navigation.
        const cors = {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
          'Access-Control-Allow-Headers': '*',
          'Access-Control-Max-Age': '600',
        };
        if (req.method() === 'OPTIONS') {
          return req.respond({ status: 204, headers: cors, body: '' });
        }
        const path = url.split('/api/')[1].split('?')[0];
        const body = API_STUBS[path] ?? API_STUBS.__default;
        req.respond({
          status: 200,
          contentType: 'application/json',
          headers: cors,
          body: JSON.stringify(typeof body === 'function' ? body() : body),
        });
      });

      try {
        // Seed auth before the app bootstraps so guards see a signed-in Pro user.
        await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 });
        // /admin is behind a role check, so photograph it as a superadmin.
        const user = key === 'admin' ? { ...SEED_USER, role: 'superadmin' } : SEED_USER;
        await page.evaluate((u) => {
          localStorage.setItem('ch_user', JSON.stringify(u));
          localStorage.setItem('ch_access_token', 'ui-shot-token');
        }, user);

        await page.goto(BASE + route, { waitUntil: 'domcontentloaded', timeout: 60000 });
        // Let @defer(on idle) template previews and fonts settle.
        await new Promise(r => setTimeout(r, 3500));
        await page.evaluate(async () => {
          // content-visibility:auto skips painting offscreen cards, which makes
          // fullPage captures come out blank. Force everything to paint, then
          // walk the page so @defer(on viewport) blocks all hydrate.
          const s = document.createElement('style');
          s.textContent = '*{content-visibility:visible !important}';
          document.head.appendChild(s);
          // Thumbnails hydrate on IntersectionObserver, so the walk has to
          // dwell long enough for each screenful to render before moving on.
          for (let pass = 0; pass < 2; pass++) {
            for (let y = 0; y < document.body.scrollHeight; y += 500) {
              window.scrollTo(0, y);
              await new Promise(r => setTimeout(r, pass === 0 ? 450 : 120));
            }
          }
          window.scrollTo(0, 0);
          if (document.fonts?.ready) await document.fonts.ready;
        });
        await new Promise(r => setTimeout(r, 800));

        const file = path.join(outDir, `${key}-${w}.png`);
        if (NO_FULLPAGE.has(key)) {
          // Show a generous slice of the real page rather than a stitched
          // full-page image that the growing document corrupts.
          await page.setViewport({ width: w, height: Math.min(h * 3, 2600), isMobile: m });
          await new Promise(r => setTimeout(r, 1200));
          await page.evaluate(() => window.scrollTo(0, 0));
          await new Promise(r => setTimeout(r, 400));
          await page.screenshot({ path: file, fullPage: false });
        } else {
          await page.screenshot({ path: file, fullPage: w === 1440 });
        }
        console.log(`${phase}/${key}-${w}.png  url=${page.url().replace(BASE, '')}` +
                    (errs.length ? `  ERRORS: ${errs.slice(0, 2).join(' | ')}` : ''));
      } catch (e) {
        console.log(`FAIL ${key}-${w}: ${e.message.slice(0, 160)}`);
      } finally {
        await page.close();
      }
    }
  }

  await browser.close();
})();
