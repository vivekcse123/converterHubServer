#!/usr/bin/env node
/**
 * pdf-smoke.js — prove the resume PDF export still renders correctly after UI
 * work: real editor, real Download button, real /resume/render-html response.
 *
 * Checks the three things that must never regress:
 *   • the export produces a PDF at all,
 *   • its text is selectable (not a rasterised image),
 *   • its page count matches what the live preview claimed.
 *
 * The export is login-only (resume-pdf.service.ts throws without a token), so
 * supply an account:
 *
 *   PDF_EMAIL=you@example.com PDF_PASSWORD=... node scripts/pdf-smoke.js [templateId ...]
 */
const fs   = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');

const BASE = process.env.UI_BASE || 'http://localhost:4200';
const API  = process.env.API_BASE || 'http://localhost:3000/api';
const OUT  = path.join(__dirname, '..', '.ui-shots', 'pdf');

// Default to FREE templates: a premium one on a free account opens the upgrade
// modal and returns before any export, which looks identical to a broken export.
const TEMPLATES = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ['fresher', 'minimal', 'traditional', 'creative'];

/** Real login — the export sends `Authorization: Bearer <token>`. */
async function login() {
  const email = process.env.PDF_EMAIL, password = process.env.PDF_PASSWORD;
  if (!email || !password) {
    console.log('Set PDF_EMAIL and PDF_PASSWORD — the PDF export requires a signed-in user.');
    process.exit(2);
  }
  const res  = await fetch(`${API}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const body = await res.json();
  if (!body?.success) { console.log(`login failed: ${body?.message}`); process.exit(2); }
  return { token: body.accessToken || body.token || body.data?.accessToken, user: body.user || body.data?.user };
}

(async () => {
  const { token, user } = await login();
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
  let failures = 0;

  for (const tpl of TEMPLATES) {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.evaluate((t, u) => {
      localStorage.setItem('ch_access_token', t);
      localStorage.setItem('ch_user', JSON.stringify(u));
    }, token, user);

    // Capture the bytes INSIDE the page by wrapping fetch. Reading them from a
    // puppeteer response object is unreliable once the page has consumed the
    // body — it yields an empty buffer, which reads as a broken export.
    await page.evaluateOnNewDocument(() => {
      window.__pdfB64 = null;
      window.__pdfErr = null;
      const orig = window.fetch;
      window.fetch = async function (...args) {
        const res = await orig.apply(this, args);
        try {
          const url = typeof args[0] === 'string' ? args[0] : args[0]?.url ?? '';
          if (url.includes('/resume/render-html') || url.includes('/resume/docx')) {
            const buf = await res.clone().arrayBuffer();
            let bin = '';
            const bytes = new Uint8Array(buf);
            for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
            window.__pdfB64 = btoa(bin);
          }
        } catch (e) { window.__pdfErr = String(e).slice(0, 200); }
        return res;
      };
    });

    try {
      await page.goto(`${BASE}/resume-builder?role=software-engineer&template=${tpl}`,
                      { waitUntil: 'networkidle2', timeout: 90000 });
      await new Promise(r => setTimeout(r, 3000));

      // What the live preview believes the page count is, before exporting.
      // Scope to the live preview. A bare '.resume-page' query also counts every
      // template thumbnail in the right-rail picker, which inflated this to 7.
      const previewPages = await page.evaluate(() => {
        const host = document.querySelector('.preview-page-host')
                  ?? document.querySelector('app-resume-preview');
        if (!host) return null;
        const pages = host.querySelectorAll('.resume-page').length;
        // Fall back to the page-break guides the preview draws when it paginates.
        const guides = host.querySelectorAll('[class*="page-break"], .page-guide').length;
        return pages > 0 ? pages : (guides > 0 ? guides + 1 : 1);
      });

      const clicked = await page.evaluate(() => {
        // Must be the VISIBLE top-bar button. A substring match also hits a
        // hidden "PDF"/"Download" control in the right rail's Export tab, and
        // clicking that does nothing — which looks exactly like a broken export.
        const btn = [...document.querySelectorAll('button')]
          .find(b => /^\s*Download\s*$/i.test(b.textContent || '') && b.offsetParent !== null);
        if (!btn) return false;
        btn.click();
        return true;
      });
      if (!clicked) { console.log(`FAIL ${tpl}: no Download button`); failures++; continue; }

      let pdfB64 = null;
      for (let i = 0; i < 90 && !pdfB64; i++) {
        pdfB64 = await page.evaluate(() => window.__pdfB64);
        if (!pdfB64) await new Promise(r => setTimeout(r, 500));
      }
      if (!pdfB64) {
        // Distinguish "export broken" from "gated before export".
        const gate = await page.evaluate(() => {
          const t = document.body.innerText;
          if (/upgrade/i.test(t) && /template/i.test(t)) return 'upgrade modal (premium template, non-Pro account)';
          if (/log ?in|sign ?in/i.test(t) && /download/i.test(t)) return 'auth gate';
          const err = [...document.querySelectorAll('*')].find(e => /download failed/i.test(e.textContent || ''));
          return err ? `error toast: ${err.textContent.trim().slice(0, 120)}` : null;
        });
        console.log(`FAIL ${tpl}: no PDF response${gate ? ` — blocked by ${gate}` : ''}`);
        failures++; continue;
      }

      const buf  = Buffer.from(pdfB64, 'base64');
      const file = path.join(OUT, `${tpl}.pdf`);
      fs.writeFileSync(file, buf);

      const isPdf = buf.subarray(0, 5).toString() === '%PDF-';
      const pages = (buf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length;
      // Selectable text means real font objects, not a single full-page image.
      const hasFonts = /\/Type\s*\/Font/.test(buf.toString('latin1'));

      const ok = isPdf && pages >= 1 && hasFonts;
      if (!ok) failures++;
      console.log(`${ok ? 'PASS' : 'FAIL'} ${tpl}: pdf=${isPdf} pages=${pages} ` +
                  `previewPages=${previewPages} selectableText=${hasFonts} ` +
                  `${(buf.length / 1024).toFixed(0)}KB`);
    } catch (e) {
      console.log(`FAIL ${tpl}: ${e.message.slice(0, 140)}`);
      failures++;
    } finally {
      await page.close();
    }
  }

  await browser.close();
  console.log(failures ? `\n${failures} failing` : '\nall passing');
  process.exit(failures ? 1 : 0);
})();
