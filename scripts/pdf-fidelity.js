#!/usr/bin/env node
/**
 * pdf-fidelity.js — compare the DOWNLOADED PDF against the browser preview.
 *
 * The smoke test proves a PDF comes back. This proves it is the *same document*
 * the user was looking at: same page count, same page geometry, same text in
 * the same reading order (which is what an ATS parser consumes).
 *
 *   PDF_EMAIL=... PDF_PASSWORD=... node scripts/pdf-fidelity.js [templateId ...]
 */
const fs   = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');

const BASE = process.env.UI_BASE || 'http://localhost:4200';
const API  = process.env.API_BASE || 'http://localhost:3000/api';
const OUT  = path.join(__dirname, '..', '.ui-shots', 'pdf');

const TEMPLATES = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ['fresher', 'minimal', 'traditional', 'creative'];

/**
 * pdfjs emits each run as its own text item, so joining them reintroduces
 * spaces inside tokens the user sees as one word ("aditi . sharma @ email").
 * Comparing on alphanumerics only makes the two sides commensurable.
 */
const alnum = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');

const A4_W_PT = 595.28, A4_H_PT = 841.89, TOL = 2;

/** Normalise for comparison: collapse whitespace, drop zero-width chars. */
const norm = (s) => s.replace(/​/g, '').replace(/\s+/g, ' ').trim();

async function readPdf(buf) {
  const pdfjs = require('pdfjs-dist/legacy/build/pdf.js');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), useSystemFonts: true }).promise;
  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const pg = await doc.getPage(i);
    const vp = pg.getViewport({ scale: 1 });
    const tc = await pg.getTextContent();
    pages.push({
      width: vp.width, height: vp.height,
      text: norm(tc.items.map(it => it.str).join(' ')),
      items: tc.items.length,
    });
  }
  return { numPages: doc.numPages, pages };
}

/** Other sessions edit backend files constantly and nodemon restarts the API
 *  mid-run, so wait for it rather than failing on a transient ECONNREFUSED. */
async function waitForApi(timeoutMs = 120000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      const r = await fetch(API.replace(/\/api$/, '') + '/ping');
      if (r.ok) return true;
    } catch {}
    await new Promise(r => setTimeout(r, 2000));
  }
  console.log('API never became reachable'); process.exit(2);
}

async function login() {
  await waitForApi();
  const email = process.env.PDF_EMAIL, password = process.env.PDF_PASSWORD;
  if (!email || !password) { console.log('Set PDF_EMAIL and PDF_PASSWORD.'); process.exit(2); }
  const res = await fetch(`${API}/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const b = await res.json();
  if (!b?.success) { console.log(`login failed: ${b?.message}`); process.exit(2); }
  return { token: b.accessToken || b.token || b.data?.accessToken, user: b.user || b.data?.user };
}

(async () => {
  const { token, user } = await login();
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
  let failures = 0;

  for (const tpl of TEMPLATES) {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 1000 });
    await page.evaluateOnNewDocument(() => {
      window.__pdfB64 = null;
      const orig = window.fetch;
      window.fetch = async function (...a) {
        const r = await orig.apply(this, a);
        try {
          const u = typeof a[0] === 'string' ? a[0] : a[0]?.url ?? '';
          if (u.includes('/resume/render-html')) {
            const bytes = new Uint8Array(await r.clone().arrayBuffer());
            let s = ''; for (const b of bytes) s += String.fromCharCode(b);
            window.__pdfB64 = btoa(s);
          }
        } catch {}
        return r;
      };
    });

    try {
      await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.evaluate((t, u) => {
        localStorage.setItem('ch_access_token', t);
        localStorage.setItem('ch_user', JSON.stringify(u));
      }, token, user);
      await page.goto(`${BASE}/resume-builder?role=software-engineer&template=${tpl}`,
                      { waitUntil: 'domcontentloaded', timeout: 90000 });
      await new Promise(r => setTimeout(r, 6000));

      // What the user can read on screen, in DOM order.
      const preview = await page.evaluate(() => {
        const host = document.querySelector('.preview-page-host')
                  ?? document.querySelector('app-resume-preview');
        if (!host) return null;
        const el = host.querySelector('.resume-page') ?? host;
        // The preview renders ONE .resume-page and draws page-break guides over
        // it, so counting .resume-page elements always yields 1. The real
        // estimate is the toolbar readout fed by pageCountChange.
        const label = [...document.querySelectorAll('span,div,p')]
          .map(n => (n.textContent || '').trim())
          .find(t => /^~?\s*\d+\s+pages?\b/.test(t) || /\bpages?\s*·\s*estimate$/.test(t));
        const m = label && label.match(/(\d+)/);
        const guides = host.querySelectorAll('[class*="page-break"], .page-guide').length;
        return {
          text: el.innerText,
          pages: m ? Number(m[1]) : (guides > 0 ? guides + 1 : 1),
          label: label || null,
        };
      });
      if (!preview) { console.log(`FAIL ${tpl}: no preview host`); failures++; continue; }

      const clicked = await page.evaluate(() => {
        const b = [...document.querySelectorAll('button')]
          .find(x => /^\s*Download\s*$/i.test(x.textContent || '') && x.offsetParent !== null);
        if (!b) return false; b.click(); return true;
      });
      if (!clicked) { console.log(`FAIL ${tpl}: no visible Download button`); failures++; continue; }

      let b64 = null;
      for (let i = 0; i < 120 && !b64; i++) {
        b64 = await page.evaluate(() => window.__pdfB64);
        if (!b64) await new Promise(r => setTimeout(r, 500));
      }
      if (!b64) {
        // Retry once — the box runs several builds concurrently and the
        // Puppeteer render can exceed the first window under load.
        await page.evaluate(() => {
          const b = [...document.querySelectorAll('button')]
            .find(x => /^\s*Download\s*$/i.test(x.textContent || '') && x.offsetParent !== null);
          b && b.click();
        });
        for (let i = 0; i < 120 && !b64; i++) {
          b64 = await page.evaluate(() => window.__pdfB64);
          if (!b64) await new Promise(r => setTimeout(r, 500));
        }
      }
      if (!b64) { console.log(`FAIL ${tpl}: no PDF returned (after retry)`); failures++; continue; }

      const buf = Buffer.from(b64, 'base64');
      fs.writeFileSync(path.join(OUT, `${tpl}.pdf`), buf);
      const pdf = await readPdf(buf);

      const p1 = pdf.pages[0];
      const geomOk = Math.abs(p1.width - A4_W_PT) <= TOL && Math.abs(p1.height - A4_H_PT) <= TOL;
      const pagesOk = pdf.numPages === preview.pages;

      // Reading-order check: every heading the preview shows must appear in the
      // PDF text in the same relative order.
      const pdfFlat = alnum(pdf.pages.map(p => p.text).join(' '));
      const anchors = norm(preview.text).split(/\s+/)
        .map(alnum).filter(w => w.length >= 6).slice(0, 40);
      let cursor = -1, outOfOrder = 0, missing = 0;
      const missingWords = [];
      for (const w of anchors) {
        const at = pdfFlat.indexOf(w, cursor + 1);
        if (at === -1) { missing++; missingWords.push(w); continue; }
        if (at < cursor) outOfOrder++;
        cursor = at;
      }
      const orderOk = missing === 0 && outOfOrder === 0;

      const ok = geomOk && pagesOk && orderOk;
      if (!ok) failures++;
      console.log(`${ok ? 'PASS' : 'FAIL'} ${tpl}: ` +
        `pdfPages=${pdf.numPages} previewPages=${preview.pages} (label=${JSON.stringify(preview.label)}) ` +
        `page1=${p1.width.toFixed(1)}x${p1.height.toFixed(1)}pt ${geomOk ? '(A4)' : '(NOT A4)'} ` +
        `textItems=${p1.items} anchors=${anchors.length} missing=${missing}` +
        `${missingWords.length ? '[' + missingWords.slice(0, 4).join(',') + ']' : ''} outOfOrder=${outOfOrder} ` +
        `${(buf.length / 1024).toFixed(0)}KB`);
    } catch (e) {
      console.log(`FAIL ${tpl}: ${e.message.slice(0, 160)}`); failures++;
    } finally { await page.close(); }
  }

  await browser.close();
  console.log(failures ? `\n${failures} failing` : '\nall passing');
  process.exit(failures ? 1 : 0);
})();
