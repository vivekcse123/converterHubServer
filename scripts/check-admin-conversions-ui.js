/**
 * Visual + structural check for Admin → File Conversions on the LIVE site.
 *
 * Why this exists: the table rendered a literal `[title]="c.errorMessage || ''">`
 * because a malformed `<tr>` opening tag compiled into a text node that was the
 * row's FIRST child. A stray text node inside a <tr> is wrapped in an anonymous
 * table cell, so it both showed the markup and shifted every column one place
 * right. This script proves, against the deployed bundle, that each value sits
 * under its own header.
 *
 * /admin is client-rendered behind a client-side guard, so we seed the auth
 * keys the guard reads and stub only the admin API responses. Everything that
 * matters here — the bundle, the compiled template, the CSS — is the real
 * deployed artifact.
 *
 *   node scripts/check-admin-conversions-ui.js --label before
 *   node scripts/check-admin-conversions-ui.js --label after --base http://localhost:4321
 */
const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const argOf = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };

const LABEL   = argOf('label', 'run');
const BASE    = (argOf('base', 'https://www.apnaconverter.com')).replace(/\/$/, '');
const OUT_DIR = argOf('out', path.join(__dirname, '..', '..', '..', 'logs', 'admin-conversions-ui'));
const API_HOST = 'converterhubserver-i5kt.onrender.com';

const VIEWPORTS = [
  { name: '1440', width: 1440, height: 980 },
  { name: '768',  width: 768,  height: 1024 },
  { name: '390',  width: 390,  height: 844 },
];
const THEMES = ['light', 'dark'];

// Shaped exactly like AdminConversion in core/models/admin.model.ts.
const CONVERSIONS = [
  { _id: '1', tool: 'pdf-to-word',   status: 'completed',  user: { _id: 'u1', name: 'Aarti Sharma', email: 'aarti.sharma@gmail.com' }, sessionId: 's1', inputSizeBytes: 2411724, processingTimeMs: 4120, createdAt: '2026-12-28T09:14:00.000Z' },
  { _id: '2', tool: 'image-compress', status: 'completed', user: { _id: 'u2', name: 'Rohit Verma',  email: 'rohit.verma.longaddress@example.co.in' }, sessionId: 's2', inputSizeBytes: 884736, processingTimeMs: 910, createdAt: '2026-12-28T09:02:00.000Z' },
  { _id: '3', tool: 'docx-to-pdf',   status: 'failed',     sessionId: 's3', inputSizeBytes: 15728640, processingTimeMs: 2300, errorMessage: 'Conversion failed: unsupported embedded font (TrueType collection)', createdAt: '2026-12-28T08:47:00.000Z' },
  { _id: '4', tool: 'merge-pdf',     status: 'processing', user: { _id: 'u3', name: 'Neha K', email: 'neha@apnaconverter.com' }, sessionId: 's4', inputSizeBytes: 640, createdAt: '2026-12-28T08:31:00.000Z' },
  { _id: '5', tool: 'background-remover', status: 'completed', sessionId: 's5', inputSizeBytes: 512000, processingTimeMs: 15400, createdAt: '2026-12-27T19:58:00.000Z' },
];

// Stubs are cross-origin (page on apnaconverter.com, API on onrender.com), so
// they must carry CORS headers or the browser drops them and the admin guard
// bounces the route back to '/'.
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PATCH,PUT,DELETE,OPTIONS',
};
const json = (body) => ({ status: 200, contentType: 'application/json', headers: CORS, body: JSON.stringify(body) });

const stubFor = (url) => {
  // Only ever stub the backend API. The page navigation to /admin/conversions
  // shares that path, so matching on path alone would hijack the document.
  if (!url.includes(API_HOST)) return null;
  if (url.includes('/auth/me')) {
    return json({ success: true, data: { user: { _id: 'admin1', name: 'UI Check', email: 'ui-check@local', role: 'superadmin' } } });
  }
  if (url.includes('/admin/me/permissions')) {
    return json({ success: true, data: { role: 'superadmin', permissions: ['conversions.view', 'conversions.manage'] } });
  }
  if (url.includes('/admin/conversions')) {
    return json({ success: true, data: CONVERSIONS, pagination: { total: 128, page: 1, limit: 25 } });
  }
  if (url.includes('/admin/queue/stats')) {
    return json({ success: true, data: { available: true, stats: { waiting: 3, active: 1, completed: 1842, failed: 7, delayed: 0 } } });
  }
  if (url.includes('/admin/queue/failed')) {
    return json({ success: true, data: { jobs: [{ id: '9001', name: 'docx-to-pdf', failedReason: 'unsupported embedded font (TrueType collection)', attemptsMade: 3, timestamp: Date.now() }] } });
  }
  if (url.includes(`${API_HOST}/api/`)) return json({ success: true, data: {} });
  return null;
};

(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
  const report = { label: LABEL, base: BASE, when: new Date().toISOString(), shots: [], checks: {}, consoleErrors: [] };

  for (const theme of THEMES) {
    for (const vp of VIEWPORTS) {
      const page = await browser.newPage();
      await page.setViewport({ width: vp.width, height: vp.height, deviceScaleFactor: 2 });

      page.on('console', (m) => {
        if (m.type() === 'error') report.consoleErrors.push(`[${theme}/${vp.name}] ${m.text()}`);
      });
      page.on('pageerror', (e) => report.consoleErrors.push(`[${theme}/${vp.name}] pageerror: ${e.message}`));

      await page.evaluateOnNewDocument((t) => {
        localStorage.setItem('ch_access_token', 'ui-check-token');
        localStorage.setItem('ch_user', JSON.stringify({
          _id: 'admin1', name: 'UI Check', email: 'ui-check@local', role: 'superadmin',
        }));
        localStorage.setItem('ch_theme', t);
      }, theme);

      await page.setRequestInterception(true);
      page.on('request', (req) => {
        if (req.method() === 'OPTIONS' && req.url().includes(API_HOST)) {
          return req.respond({ status: 204, headers: CORS, body: '' });
        }
        const stub = stubFor(req.url());
        if (stub) return req.respond(stub);
        req.continue();
      });

      await page.goto(`${BASE}/admin/conversions`, { waitUntil: 'networkidle2', timeout: 90000 });
      await page.waitForSelector('table.data-table tbody tr td', { timeout: 30000 }).catch(() => {});
      await new Promise((r) => setTimeout(r, 1200));

      // Structural truth, measured from the rendered boxes rather than counted
      // from the markup: an anonymous cell has no element to count.
      const probe = await page.evaluate(() => {
        const table = document.querySelector('table.data-table');
        if (!table) return { error: 'no table' };
        const headers = [...table.querySelectorAll('thead th')].map((th) => ({
          text: th.textContent.trim(), left: Math.round(th.getBoundingClientRect().left), width: Math.round(th.getBoundingClientRect().width),
        }));
        const rows = [...table.querySelectorAll('tbody tr')].map((tr) => ({
          firstChildIsText: tr.firstChild ? tr.firstChild.nodeType === Node.TEXT_NODE && tr.firstChild.textContent.trim().length > 0 : false,
          cellCount: tr.children.length,
          cells: [...tr.children].map((td) => ({
            text: td.textContent.trim().slice(0, 40), left: Math.round(td.getBoundingClientRect().left),
          })),
        }));
        return {
          headers, rows,
          bodyText: document.body.innerText,
          rowTitle: table.querySelector('tbody tr') ? table.querySelector('tbody tr').getAttribute('title') : null,
          htmlHasDark: document.documentElement.classList.contains('dark'),
          docScrollX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
        };
      });

      const file = path.join(OUT_DIR, `${LABEL}-${theme}-${vp.name}.png`);
      const card = await page.$('table.data-table');
      if (card) {
        const box = await card.boundingBox();
        await page.screenshot({ path: file, clip: box ? { x: Math.max(0, box.x - 16), y: Math.max(0, box.y - 70), width: Math.min(vp.width, box.width + 32), height: Math.min(box.height + 90, vp.height) } : undefined });
      } else {
        await page.screenshot({ path: file });
      }

      const key = `${theme}/${vp.name}`;
      report.checks[key] = {
        literalMarkupVisible: /\[title\]="c\.errorMessage/.test(probe.bodyText || ''),
        strayTextNodeInRow:   (probe.rows || []).some((r) => r.firstChildIsText),
        cellCounts:           [...new Set((probe.rows || []).map((r) => r.cellCount))],
        headers:              (probe.headers || []).map((h) => h.text),
        columnWidths:         (probe.headers || []).map((h) => h.width),
        alignment:            alignmentOf(probe),
        darkApplied:          probe.htmlHasDark,
        pageScrollsX:         probe.docScrollX,
        error:                probe.error,
      };
      report.shots.push(file);
      await page.close();
    }
  }

  await browser.close();
  fs.writeFileSync(path.join(OUT_DIR, `${LABEL}-report.json`), JSON.stringify(report, null, 2));

  console.log(`\n=== ${LABEL} @ ${BASE} ===`);
  for (const [k, v] of Object.entries(report.checks)) {
    console.log(`\n${k}`);
    console.log(`  literal markup visible : ${v.literalMarkupVisible ? 'YES  <-- DEFECT' : 'no'}`);
    console.log(`  stray text node in row : ${v.strayTextNodeInRow ? 'YES  <-- DEFECT' : 'no'}`);
    console.log(`  cells per row          : ${JSON.stringify(v.cellCounts)}`);
    console.log(`  headers                : ${JSON.stringify(v.headers)}`);
    console.log(`  header widths px       : ${JSON.stringify(v.columnWidths)}`);
    console.log(`  dark class applied     : ${v.darkApplied}`);
    console.log(`  page scrolls sideways  : ${v.pageScrollsX}`);
    console.log(`  alignment              : ${v.alignment}`);
    if (v.error) console.log(`  ERROR                  : ${v.error}`);
  }
  console.log(`\nconsole errors: ${report.consoleErrors.length}`);
  report.consoleErrors.slice(0, 10).forEach((e) => console.log(`  ${e}`));
  console.log(`\nscreenshots + report -> ${OUT_DIR}`);
})();

/** Each cell must start at its header's left edge; a shifted row reports the drift. */
function alignmentOf(probe) {
  if (!probe.headers || !probe.rows || !probe.rows.length) return 'n/a';
  const hs = probe.headers;
  const bad = [];
  for (const r of probe.rows) {
    if (r.cellCount !== hs.length) { bad.push(`cellCount ${r.cellCount} != headers ${hs.length}`); continue; }
    r.cells.forEach((c, i) => {
      if (Math.abs(c.left - hs[i].left) > 2) bad.push(`"${c.text}" under "${hs[i].text}" off by ${c.left - hs[i].left}px`);
    });
  }
  return bad.length ? `MISALIGNED: ${bad.slice(0, 4).join('; ')}` : 'every cell starts at its header edge';
}
