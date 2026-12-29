#!/usr/bin/env node
/**
 * palette-shots.js — photograph the Cmd+K command palette on both shells.
 *
 *   node scripts/palette-shots.js before
 *   node scripts/palette-shots.js after
 *
 * Captures /dashboard and /admin with the palette OPEN at the three
 * acceptance widths (1440 / 768 / 390) in light and dark mode, plus a
 * 2x-DPR crop of the panel so text sharpness is actually judgeable —
 * the whole complaint is about rasterisation, which a 1x shot of a
 * 1440px page is too coarse to show.
 *
 * Shares ui-shots.js's API stubbing: both shells log out and bounce to
 * "/" on a 401, so there is nothing to photograph without it.
 *
 * Writes scripts/../.ui-shots/palette/<phase>/<shell>-<theme>-<width>.png
 */
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');

const BASE = process.env.UI_BASE || 'http://localhost:4200';

const SEED_USER = {
  _id: 'ui-shot-user', name: 'Vivek Verma', email: 'vermavivek0402@gmail.com',
  role: 'user',
  subscription: { status: 'active', plan: 'yearly' },
};

const SHELLS = {
  dashboard: { route: '/dashboard', role: 'user' },
  admin:     { route: '/admin',     role: 'superadmin' },
};

const API_STUBS = {
  __default: { success: true, data: [], items: [], total: 0 },
  'auth/me': { success: true, user: SEED_USER },
  'portfolio': { success: true, data: null, portfolio: null },
  'history': { success: true, total: 0, page: 1, data: [] },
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
  'admin/analytics/overview': { success: true, data: {
    users:       { total: 12840, today: 37, week: 291, month: 1204, active: 3156 },
    conversions: { total: 98213, today: 412, week: 2890, month: 11340, failed: 118 },
  }},
  'admin/analytics/revenue': { success: true, data: { today: 4740, month: 128900, currency: 'INR' } },
  'admin/analytics/tools': { success: true, data: [{ tool: 'PDF to Word', count: 3120 }] },
  'admin/analytics/trending': { success: true, data: { trending: [
    { tool: 'PDF to Word', slug: 'pdf-to-word', count: 3120, changePct: 12 },
    { tool: 'Merge PDF',   slug: 'merge-pdf',   count: 2480, changePct: 7 },
  ]}},
  'admin/analytics/subscription-stats': { success: true, data: { active: 642, cancelled: 58, trialing: 21, total: 721 } },
  'admin/queue/stats': { success: true, data: { stats: { waiting: 6, active: 2, failed: 3, completed: 8820 }, available: true } },
  'admin/portfolios': { success: true, data: [], pagination: { total: 1830, page: 1, limit: 1 } },
  'admin/activity-logs': { success: true, data: [] },
  'subscription/me': { success: true, data: { plan: 'pro', status: 'active', renewsAt: '2027-06-01T00:00:00Z' } },
};

const WIDTHS = [
  { w: 1440, h: 900,  m: false },
  { w: 768,  h: 1024, m: true  },
  { w: 390,  h: 844,  m: true  },
];
const THEMES = ['light', 'dark'];

function stub(page, overrides = {}) {
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Max-Age': '600',
  };
  page.on('request', (req) => {
    const url = req.url();
    if (!url.includes('/api/')) return req.continue();
    if (req.method() === 'OPTIONS') return req.respond({ status: 204, headers: cors, body: '' });
    const p = url.split('/api/')[1].split('?')[0];
    const body = overrides[p] ?? API_STUBS[p] ?? API_STUBS.__default;
    req.respond({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify(body) });
  });
}

/** Report what the browser actually computed, so a "looks fine" shot is backed by numbers. */
async function probe(page) {
  return page.evaluate(() => {
    const host = document.querySelector('app-command-palette');
    if (!host) return { error: 'no app-command-palette in DOM' };
    const panel = host.querySelector('[role="dialog"]');
    if (!panel) return { error: 'palette closed — no [role=dialog]' };

    const chain = [];
    for (let el = panel; el && el !== document.documentElement; el = el.parentElement) {
      const cs = getComputedStyle(el);
      const flags = {};
      if (cs.filter !== 'none') flags.filter = cs.filter;
      if (cs.backdropFilter && cs.backdropFilter !== 'none') flags.backdropFilter = cs.backdropFilter;
      if (cs.opacity !== '1') flags.opacity = cs.opacity;
      if (cs.transform !== 'none') flags.transform = cs.transform;
      if (cs.animationName !== 'none') flags.animation = cs.animationName;
      if (Object.keys(flags).length) {
        chain.push({ el: el.tagName.toLowerCase() + (el.className ? '.' + String(el.className).split(/\s+/)[0] : ''), ...flags });
      }
    }

    // Freshness: proves the rebuilt component is what painted, not a stale
    // bundle the dev server kept serving after a compile error.
    const fresh = panel.classList.contains('cmdk-panel');

    const r = panel.getBoundingClientRect();
    const pcs = getComputedStyle(panel);
    // What is painted at the panel's own centre, per the compositor.
    return {
      fresh,
      panelBg: pcs.backgroundColor,
      panelZ: pcs.zIndex,
      panelRect: { top: +r.top.toFixed(2), left: +r.left.toFixed(2), w: +r.width.toFixed(2), h: +r.height.toFixed(2) },
      fractionalOffset: { top: r.top % 1 !== 0, left: r.left % 1 !== 0 },
      topmostAtCentre: (() => {
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + 24);
        return hit ? hit.tagName.toLowerCase() + (hit.className ? '.' + String(hit.className).split(/\s+/)[0] : '') : null;
      })(),
      ancestorEffects: chain,
      clipped: r.bottom > innerHeight || r.right > innerWidth || r.left < 0 || r.top < 0,
      overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      resultCount: panel.querySelectorAll('[role="option"]').length,

      // ── Brief items 1 & 2: position and size, as the browser computed
      //    them. A screenshot cannot distinguish "centred" from "near the
      //    top and about right", which is the defect being fixed.
      viewport: { w: innerWidth, h: innerHeight },
      position: pcs.position,
      declaredTransform: pcs.transform,
      centreOffset: {
        x: +((r.left + r.width / 2) - innerWidth / 2).toFixed(2),
        y: +((r.top + r.height / 2) - innerHeight / 2).toFixed(2),
      },
      widthVw: +((r.width / innerWidth) * 100).toFixed(1),
      heightVh: +((r.height / innerHeight) * 100).toFixed(1),

      // ── Brief item 2: the header and footer must not scroll away.
      chrome: (() => {
        const list = panel.querySelector('#cmdk-list');
        if (!list) return 'no #cmdk-list';
        const header = list.previousElementSibling;
        const footer = list.nextElementSibling;
        return {
          scrollsInsideList: list.scrollHeight > list.clientHeight,
          listOverflowY: getComputedStyle(list).overflowY,
          headerHasInput: !!header && !!header.querySelector('input'),
          footerHasHints: !!footer && /navigate/i.test(footer.textContent || ''),
          // Everything must fit the panel, i.e. nothing is clipped off the end.
          panelFitsChildren: Math.abs(
            panel.scrollHeight - panel.clientHeight,
          ) < 1,
        };
      })(),

      // ── Brief items 3 & 4: what is actually offered, and in what groups.
      groups: Array.from(panel.querySelectorAll('.dash-nav-group-label')).map(e => e.textContent.trim()),
      proBadges: panel.querySelectorAll('.cmdk-tag-pro').length,
      scrimIsSibling: (() => {
        const sc = host.querySelector('.cmdk-scrim');
        if (!sc) return 'no .cmdk-scrim';
        return sc.parentElement === panel.parentElement && !sc.contains(panel);
      })(),
      scrimBg: (() => {
        const sc = host.querySelector('.cmdk-scrim');
        return sc ? getComputedStyle(sc).backgroundColor : null;
      })(),
    };
  });
}

/**
 * Item 5 of the brief: the fix must not cost any behaviour. A screenshot
 * cannot show that, so drive the palette for real and assert each one.
 */
async function behaviourChecks(browser, shell, { route, role }) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
  await page.setRequestInterception(true);
  stub(page);
  const out = { shell };
  try {
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.evaluate((u) => {
      localStorage.setItem('ch_user', JSON.stringify(u));
      localStorage.setItem('ch_access_token', 'ui-shot-token');
      localStorage.setItem('ch_theme', 'light');
    }, { ...SEED_USER, role });
    await page.goto(BASE + route, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await new Promise(r => setTimeout(r, 3000));

    const isOpen = () => page.evaluate(() => !!document.querySelector('app-command-palette [role="dialog"]'));
    const activeLabel = () => page.evaluate(() => {
      const el = document.querySelector('app-command-palette [role="option"][aria-selected="true"], app-command-palette [role="option"].\\!bg-primary-50');
      return el ? el.textContent.trim().split('\n')[0].trim() : null;
    });
    const rowCount = () => page.evaluate(() => document.querySelectorAll('app-command-palette [role="option"], app-command-palette button[data-cmd-item]').length);

    // --- opens from the topbar search button (the surface in the report) ---
    await page.evaluate(() => {
      const b = Array.from(document.querySelectorAll('button'))
        .find(x => /search or jump to|^\s*search\s*$/i.test(x.textContent || ''));
      // focus() as well as click(): a scripted click does not move focus in
      // Chrome, and without a focused trigger there is nothing for the
      // focus-restore check below to assert against.
      if (b) { b.focus(); b.click(); }
    });
    await new Promise(r => setTimeout(r, 450));
    out.opensFromSearchButton = await isOpen();
    out.rowsOnOpen = await rowCount();

    // --- input is focused, so typing goes straight to the query ---
    out.inputAutofocused = await page.evaluate(() =>
      document.activeElement === document.querySelector('app-command-palette input'));

    // --- arrow-key selection moves ---
    const first = await activeLabel();
    await page.keyboard.press('ArrowDown');
    await new Promise(r => setTimeout(r, 150));
    const second = await activeLabel();
    await page.keyboard.press('ArrowUp');
    await new Promise(r => setTimeout(r, 150));
    out.arrowDownMovesSelection = !!first && !!second && first !== second;
    out.arrowUpReturns = (await activeLabel()) === first;

    // --- mouse hover moves the selection, click fires the row ---
    out.hoverMovesSelection = await page.evaluate(() => {
      const rows = document.querySelectorAll('app-command-palette [role="option"]');
      const target = rows[2] || rows[1];
      if (!target) return 'too few rows';
      target.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
      return true;
    });
    await new Promise(r => setTimeout(r, 150));
    out.hoverSelected = await activeLabel();

    // --- groups and recents (brief item 4) ---
    out.groupsOnOpen = await page.evaluate(() =>
      Array.from(document.querySelectorAll('app-command-palette .dash-nav-group-label')).map(e => e.textContent.trim()));

    // --- pinning (brief item 4) ---
    out.pinning = await page.evaluate(async () => {
      // The first row may be a dynamic one (a specific resume), which is
      // deliberately not pinnable — take the first row that offers a pin.
      const row = Array.from(document.querySelectorAll('app-command-palette [role="option"]'))
        .find(r => r.querySelector('button[aria-label^="Pin"], button[aria-label^="Unpin"]'));
      const pin = row && row.querySelector('button[aria-label^="Pin"], button[aria-label^="Unpin"]');
      if (!pin) return 'no pin control';
      const id = row.id;
      pin.click();
      await new Promise(r => setTimeout(r, 250));
      const stored = JSON.parse(localStorage.getItem('ch_cmdk_pins') || '[]');
      const headings = Array.from(document.querySelectorAll('app-command-palette .dash-nav-group-label'))
        .map(e => e.textContent.trim());
      // A pinned row must move INTO the Pinned group, not be listed twice.
      const label = row.querySelector('.cmdk-label').textContent.trim();
      const occurrences = Array.from(document.querySelectorAll('app-command-palette .cmdk-label'))
        .filter(e => e.textContent.trim() === label).length;
      return { rowId: id, label, stored, pinnedGroupShown: headings[0] === 'Pinned', occurrences };
    });

    // --- typing filters, and matches are highlighted (brief item 4) ---
    await page.keyboard.type('sett');
    await new Promise(r => setTimeout(r, 350));
    const filtered = await rowCount();
    out.typingFilters = filtered > 0 && filtered < out.rowsOnOpen;
    out.filteredTo = filtered;
    out.highlightsMatches = await page.evaluate(() => {
      const row = document.querySelector('app-command-palette [role="option"]');
      const marks = Array.from(row.querySelectorAll('.cmdk-label .cmdk-mark'));
      const joined = marks.map(m => m.textContent).join('').toLowerCase();
      return { marks: marks.length, joined, rebuildsQuery: joined === 'sett' };
    });

    // --- keyword search reaches things the label never says ---
    for (const probe of ['heic', 'invoice', 'dark mode', 'refund', 'audit']) {
      await page.evaluate(() => {
        const i = document.querySelector('app-command-palette input');
        i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await page.keyboard.type(probe);
      await new Promise(r => setTimeout(r, 250));
      out.keywordSearch = out.keywordSearch || {};
      out.keywordSearch[probe] = await page.evaluate(() => {
        const first = document.querySelector('app-command-palette [role="option"] .cmdk-label');
        return first ? first.textContent.replace(/\s+/g, ' ').trim() : null;
      });
    }

    // --- empty state (brief item 4) ---
    await page.evaluate(() => {
      const i = document.querySelector('app-command-palette input');
      i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.keyboard.type('zzzqqq');
    await new Promise(r => setTimeout(r, 300));
    out.emptyState = await page.evaluate(() => {
      const panel = document.querySelector('app-command-palette [role="dialog"]');
      const rows = panel.querySelectorAll('[role="option"]').length;
      return { rows, text: /no results for/i.test(panel.textContent || '') };
    });

    // --- back to a real query so Escape/Enter checks below still have a row ---
    await page.evaluate(() => {
      const i = document.querySelector('app-command-palette input');
      i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.keyboard.type('sett');
    await new Promise(r => setTimeout(r, 300));

    // --- Escape closes ---
    await page.keyboard.press('Escape');
    await new Promise(r => setTimeout(r, 350));
    out.escapeCloses = !(await isOpen());
    out.bodyScrollRestored = await page.evaluate(() => document.body.style.overflow === '');
    // Brief item 6: focus returns to whatever opened the palette.
    out.focusRestored = await page.evaluate(() => {
      const el = document.activeElement;
      return !!el && el !== document.body &&
        /search or jump to|^\s*search\s*$/i.test(el.textContent || '');
    });

    // --- Cmd/Ctrl+K reopens (shell-level shortcut still wired) ---
    await page.keyboard.down('Meta'); await page.keyboard.press('KeyK'); await page.keyboard.up('Meta');
    await new Promise(r => setTimeout(r, 400));
    out.cmdKOpens = await isOpen();

    // --- Enter navigates to the highlighted row ---
    const before = page.url();
    await page.keyboard.press('Enter');
    await new Promise(r => setTimeout(r, 900));
    out.enterNavigates = page.url() !== before || !(await isOpen());
    out.urlAfterEnter = page.url().replace(BASE, '');
    out.closedAfterEnter = !(await isOpen());
  } catch (e) {
    out.error = String(e.message).slice(0, 300);
  } finally {
    await page.close();
  }
  return out;
}

/**
 * Brief items 3 and 5: the palette must offer only what this particular
 * user may reach, and the Pro rows it does offer must behave like Pro
 * rows. Two throwaway identities, because neither can be observed from
 * the superadmin-with-a-yearly-plan the screenshots use.
 */
async function permissionChecks(browser) {
  const out = {};

  // (a) a free customer: Pro destinations stay visible but are labelled,
  //     and following one lands on pricing rather than the feature.
  {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    await page.setRequestInterception(true);
    const freeUser = { ...SEED_USER, role: 'user', subscription: { status: 'none', plan: 'free' } };
    stub(page, { 'auth/me': { success: true, user: freeUser } });
    try {
      await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.evaluate((u) => {
        localStorage.setItem('ch_user', JSON.stringify(u));
        localStorage.setItem('ch_access_token', 'ui-shot-token');
        localStorage.setItem('ch_theme', 'light');
        localStorage.removeItem('ch_cmdk_pins');
      }, freeUser);
      await page.goto(BASE + '/dashboard', { waitUntil: 'domcontentloaded', timeout: 60000 });
      await new Promise(r => setTimeout(r, 3000));
      await page.keyboard.down('Meta'); await page.keyboard.press('KeyK'); await page.keyboard.up('Meta');
      await new Promise(r => setTimeout(r, 600));

      out.freeUser = await page.evaluate(() => {
        const panel = document.querySelector('app-command-palette [role="dialog"]');
        return {
          open: !!panel,
          proBadges: panel ? panel.querySelectorAll('.cmdk-tag-pro').length : 0,
          jobTrackerLabelled: !!Array.from(panel.querySelectorAll('[role="option"]'))
            .find(r => /Job Tracker/.test(r.textContent) && r.querySelector('.cmdk-tag-pro')),
        };
      });

      // Follow the Pro row and see where proGuard actually puts us.
      await page.evaluate(() => {
        const row = Array.from(document.querySelectorAll('app-command-palette [role="option"]'))
          .find(r => /Job Tracker/.test(r.textContent));
        row && row.click();
      });
      await new Promise(r => setTimeout(r, 1200));
      out.freeUser.urlAfterProRow = page.url().replace(BASE, '');
    } catch (e) {
      out.freeUser = { error: String(e.message).slice(0, 200) };
    } finally { await page.close(); }
  }

  // (b) a support-role admin holding two permissions: every command whose
  //     permission they lack must be absent, not merely disabled.
  {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    await page.setRequestInterception(true);
    const supportUser = { ...SEED_USER, role: 'support' };
    stub(page, {
      'auth/me': { success: true, user: supportUser },
      'admin/me/permissions': {
        success: true,
        data: { role: 'support', permissions: ['users.view', 'activity.view'] },
      },
    });
    try {
      await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.evaluate((u) => {
        localStorage.setItem('ch_user', JSON.stringify(u));
        localStorage.setItem('ch_access_token', 'ui-shot-token');
        localStorage.setItem('ch_theme', 'light');
        localStorage.removeItem('ch_cmdk_pins');
        localStorage.removeItem('ch_cmdk_history');
      }, supportUser);
      await page.goto(BASE + '/admin/users', { waitUntil: 'domcontentloaded', timeout: 60000 });
      await new Promise(r => setTimeout(r, 3000));
      await page.keyboard.down('Meta'); await page.keyboard.press('KeyK'); await page.keyboard.up('Meta');
      await new Promise(r => setTimeout(r, 600));

      out.supportAdmin = await page.evaluate(() => {
        const panel = document.querySelector('app-command-palette [role="dialog"]');
        if (!panel) return { open: false };
        const labels = Array.from(panel.querySelectorAll('.cmdk-label')).map(e => e.textContent.trim());
        return {
          open: true,
          labels,
          // Permitted (users.view / activity.view) — must be present.
          hasUsers: labels.includes('Users'),
          hasActivityLogs: labels.includes('Activity Logs'),
          // Not permitted — must be absent entirely.
          leaksAnalytics: labels.includes('Analytics & Revenue'),
          leaksSubscriptions: labels.includes('Subscriptions & Payments'),
          leaksPortfolios: labels.includes('Portfolios'),
          leaksSettings: labels.includes('Settings'),
          leaksConversions: labels.includes('File Conversions'),
          leaksCreateUser: labels.includes('Create a user'),   // needs users.edit
        };
      });
    } catch (e) {
      out.supportAdmin = { error: String(e.message).slice(0, 200) };
    } finally { await page.close(); }
  }

  return out;
}

/**
 * Brief item 3 + the admin deep links: every route a command points at
 * must resolve to a real page, and the filtered admin links must arrive
 * with their filter already applied.
 */
async function deepLinkChecks(browser) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  await page.setRequestInterception(true);
  stub(page);
  const out = {};
  try {
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.evaluate((u) => {
      localStorage.setItem('ch_user', JSON.stringify(u));
      localStorage.setItem('ch_access_token', 'ui-shot-token');
      localStorage.setItem('ch_theme', 'light');
    }, { ...SEED_USER, role: 'superadmin' });

    const targets = [
      '/admin/users?plan=monthly', '/admin/users?role=admin', '/admin/users?status=suspended',
      '/admin/conversions?status=failed', '/admin/conversions?tab=queue',
      '/admin/portfolios?status=published', '/admin/portfolios?featured=true',
    ];
    for (const t of targets) {
      await page.goto(BASE + t, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await new Promise(r => setTimeout(r, 1800));
      out[t] = await page.evaluate(() => {
        const selects = Array.from(document.querySelectorAll('select')).map(s => s.value);
        const activeTab = Array.from(document.querySelectorAll('button'))
          .filter(b => /^(History|Live Queue)$/.test(b.textContent.trim()))
          .find(b => /border-primary-600/.test(b.className));
        return {
          notFound: /Page Not Found/i.test(document.body.innerText),
          selects,
          tab: activeTab ? activeTab.textContent.trim() : null,
        };
      });
    }
  } catch (e) {
    out.error = String(e.message).slice(0, 300);
  } finally { await page.close(); }
  return out;
}

(async () => {
  const phase = process.argv[2] || 'before';
  // Optional filters so a single surface can be re-checked in seconds:
  //   node scripts/palette-shots.js after dashboard 1440 light
  const argv = process.argv.slice(3).map(String);
  const onlyShell = argv.find(a => SHELLS[a]);
  const onlyWidth = argv.find(a => /^\d+$/.test(a));
  const onlyTheme = argv.find(a => THEMES.includes(a));
  const outDir = path.join(__dirname, '..', '.ui-shots', 'palette', phase);
  fs.mkdirSync(outDir, { recursive: true });

  const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const report = [];

  for (const [shell, { route, role }] of Object.entries(SHELLS)) {
    if (onlyShell && shell !== onlyShell) continue;
    for (const theme of THEMES) {
      if (onlyTheme && theme !== onlyTheme) continue;
      for (const { w, h, m } of WIDTHS) {
        if (onlyWidth && String(w) !== onlyWidth) continue;
        // 2x only for the one width where panel text legibility is the point.
        const dpr = (w === 1440 && theme === 'light') ? 2 : 1;
        const page = await browser.newPage();
        await page.setViewport({ width: w, height: h, isMobile: m, deviceScaleFactor: dpr });
        const errs = [];
        page.on('pageerror', e => errs.push(String(e.message).slice(0, 200)));
        await page.setRequestInterception(true);
        stub(page);

        const tag = `${shell}-${theme}-${w}`;
        try {
          await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 });
          await page.evaluate((u, t) => {
            localStorage.setItem('ch_user', JSON.stringify(u));
            localStorage.setItem('ch_access_token', 'ui-shot-token');
            localStorage.setItem('ch_theme', t);
          }, { ...SEED_USER, role }, theme);

          await page.goto(BASE + route, { waitUntil: 'domcontentloaded', timeout: 60000 });
          await new Promise(r => setTimeout(r, 3000));

          // Open via the topbar search button — the surface the bug report names.
          const opened = await page.evaluate(() => {
            const btns = Array.from(document.querySelectorAll('button'));
            const b = btns.find(x => /search or jump to|^\s*search\s*$/i.test(x.textContent || ''));
            if (!b) return false;
            b.click();
            return true;
          });
          if (!opened) {
            // Mobile hides the label; fall back to the keyboard shortcut.
            await page.keyboard.down('Meta');
            await page.keyboard.press('KeyK');
            await page.keyboard.up('Meta');
          }
          // Long enough that any entrance animation has finished — a shot
          // taken mid-fade would frame the animation as the bug.
          await new Promise(r => setTimeout(r, 900));
          await page.evaluate(() => document.fonts?.ready);

          const p = await probe(page);
          report.push({ tag, dpr, openedVia: opened ? 'search button' : 'cmd+k', errs, ...p });

          await page.screenshot({ path: path.join(outDir, `${tag}.png`) });

          // Tight crop of the panel at 2x — this is the sharpness evidence.
          if (dpr === 2 && p.panelRect) {
            const el = await page.$('[role="dialog"]');
            if (el) await el.screenshot({ path: path.join(outDir, `${tag}-panel@2x.png`) });
          }
          console.log(`captured ${tag} (dpr ${dpr})`);
        } catch (e) {
          report.push({ tag, error: String(e.message).slice(0, 300) });
          console.log(`FAILED ${tag}: ${e.message}`);
        } finally {
          await page.close();
        }
      }
    }
  }

  const behaviour = [];
  let permissions = null;
  let deepLinks = null;
  if (!onlyShell && !onlyWidth && !onlyTheme) {
    for (const [shell, cfg] of Object.entries(SHELLS)) behaviour.push(await behaviourChecks(browser, shell, cfg));
    permissions = await permissionChecks(browser);
    deepLinks = await deepLinkChecks(browser);
  }

  fs.writeFileSync(
    path.join(outDir, 'report.json'),
    JSON.stringify({ report, behaviour, permissions, deepLinks }, null, 2),
  );
  console.log('\n--- probe report ---');
  for (const r of report) console.log(JSON.stringify(r));
  if (behaviour.length) {
    console.log('\n--- behaviour checks ---');
    for (const b of behaviour) console.log(JSON.stringify(b));
  }
  if (permissions) {
    console.log('\n--- entitlement / RBAC ---');
    console.log(JSON.stringify(permissions, null, 2));
  }
  if (deepLinks) {
    console.log('\n--- deep links ---');
    console.log(JSON.stringify(deepLinks, null, 2));
  }
  await browser.close();
})();
