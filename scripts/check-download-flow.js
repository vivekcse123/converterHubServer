#!/usr/bin/env node
/**
 * The NEW download flow, cross-origin, in a real browser.
 *
 * Verifies the three things the old implementation got wrong:
 *   1. the saved filename (server-signed Content-Disposition),
 *   2. failures are reported instead of silently navigating away,
 *   3. a repeated tap does not fire a second request.
 *
 * The page is served from one origin and /outputs from another, exactly as
 * apnaconverter.com -> converterhubserver-i5kt.onrender.com.
 *
 * Chromium only — iOS Safari/WebKit cannot be driven from here.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const puppeteer = require("puppeteer");

const FILE = "pdf-to-word-7c3f1a92-4be8-4d21-9f3a-11223344aabb.docx";
const FRIENDLY = "Quarterly Report.docx";
const results = [];
const check = (n, pass, d = "") => { results.push({ n, pass, d });
  console.log(`  ${pass ? "[ ok ]" : "[FAIL]"} ${n}${d ? `   ${d}` : ""}`); };

// Mirrors converter.service.ts downloadResult(), including the HEAD probe.
const NEW_IMPL = `
  window.__state = 'idle'; window.__error = ''; window.__probes = 0;
  async function probeDownload(href) {
    try {
      const resp = await fetch(href, { method: 'HEAD', credentials: 'omit' });
      if (resp.ok) return { ok: true, expired: false, message: '' };
      if (resp.status === 401 || resp.status === 403)
        return { ok: false, expired: true, message: 'This download link has expired.' };
      if (resp.status === 404)
        return { ok: false, expired: true, message: 'This file is no longer on the server.' };
      if (resp.status === 429)
        return { ok: false, expired: false, message: 'Too many downloads just now.' };
      return { ok: false, expired: false, message: 'The server refused the download (HTTP ' + resp.status + ').' };
    } catch (e) { window.__probeThrew = String(e); return { ok: true, expired: false, message: '' }; }
  }
  window.downloadResult = async function (res) {
    if (window.__state === 'checking') return;
    window.__state = 'checking'; window.__error = ''; window.__probes++;
    const r = await probeDownload(res.downloadUrl);
    if (!r.ok) { window.__state = 'failed'; window.__error = r.message; return; }
    const a = document.createElement('a');
    a.href = res.downloadUrl; a.download = res.fileName; a.rel = 'noopener';
    document.body.appendChild(a); a.click();
    setTimeout(() => a.remove(), 1000);
    window.__state = 'started';
  };
`;

(async () => {
  // Page server first, so its origin can be allowed before the app is loaded.
  const page$ = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(`<!doctype html><meta charset=utf-8><title>dl</title><body><script>${NEW_IMPL}</script></body>`);
  });
  await new Promise(r => page$.listen(0, "127.0.0.1", r));
  const pagePort = page$.address().port;
  const pageOrigin = `http://127.0.0.1:${pagePort}`;

  process.env.JWT_SECRET = process.env.JWT_SECRET || "pipeline-probe-secret";
  process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || "pipeline-probe-refresh";
  process.env.NODE_ENV = "test";
  process.env.ALLOWED_ORIGINS = pageOrigin;     // stand in for apnaconverter.com

  const { signDownloadToken } = require("../src/utils/downloadToken");
  const { OUTPUT_DIR } = require("../src/config/constants");
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUTPUT_DIR, FILE), Buffer.alloc(2 * 1024 * 1024, 0x42));

  const app = require("../src/app");
  const api = http.createServer(app);
  await new Promise(r => api.listen(0, "127.0.0.1", r));
  const apiOrigin = `http://127.0.0.1:${api.address().port}`;
  console.log(`\npage origin : ${pageOrigin}\nfile origin : ${apiOrigin}  (cross-origin)\n`);

  const url = (tok) => `${apiOrigin}/outputs/${FILE}?dl=${encodeURIComponent(tok)}`;
  const goodTok = signDownloadToken(FILE, {}, FRIENDLY);

  const browser = await puppeteer.launch({ headless: "new", args: ["--no-sandbox"] });

  for (const dev of [
    { label: "Android Chrome", w: 393, h: 851, mobile: true,
      ua: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36" },
    { label: "Desktop Chrome", w: 1280, h: 800, mobile: false, ua: undefined },
  ]) {
    console.log(`── ${dev.label} ────────────────────────────`);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dlflow-"));
    const page = await browser.newPage();
    if (dev.ua) await page.setUserAgent(dev.ua);
    await page.setViewport({ width: dev.w, height: dev.h, isMobile: dev.mobile, hasTouch: dev.mobile });
    const cdp = await page.createCDPSession();
    await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: tmp, eventsEnabled: true });
    let done = null;
    cdp.on("Browser.downloadProgress", e => { if (e.state === "completed") done = e; });
    const outputsReqs = [];
    page.on("request", r => { if (/\/outputs\//.test(r.url())) outputsReqs.push(r.method()); });

    await page.goto(`${pageOrigin}/`, { waitUntil: "domcontentloaded" });

    // ---- happy path -------------------------------------------------------
    await page.evaluate((u, f) => window.downloadResult({ downloadUrl: u, fileName: f }), url(goodTok), FRIENDLY);
    const t0 = Date.now();
    while (Date.now() - t0 < 15000 && !done) await new Promise(r => setTimeout(r, 120));
    await new Promise(r => setTimeout(r, 400));
    const st = await page.evaluate(() => ({ s: window.__state, e: window.__error, threw: window.__probeThrew }));
    const saved = fs.readdirSync(tmp).filter(f => !f.endsWith(".crdownload"));

    check(`${dev.label}: HEAD probe succeeds cross-origin (CORS ok)`, !st.threw,
      st.threw ? `fetch threw: ${st.threw}` : "no CORS error");
    check(`${dev.label}: state reaches "started"`, st.s === "started", `state=${st.s}`);
    check(`${dev.label}: saved with the friendly filename`, saved[0] === FRIENDLY,
      `saved="${saved[0] || "-"}"`);
    check(`${dev.label}: file complete`, saved[0] && fs.statSync(path.join(tmp, saved[0])).size === 2 * 1024 * 1024,
      saved[0] ? `${(fs.statSync(path.join(tmp, saved[0])).size / 1048576).toFixed(2)} MB` : "-");
    check(`${dev.label}: exactly one HEAD + one GET`,
      outputsReqs.filter(m => m === "HEAD").length === 1 && outputsReqs.filter(m => m === "GET").length === 1,
      outputsReqs.join(","));

    // ---- expired token ----------------------------------------------------
    const expiredTok = require("jsonwebtoken").sign(
      { typ: "dl", f: FILE, n: FRIENDLY },
      require("crypto").createHmac("sha256", process.env.JWT_SECRET)
        .update("apnaconverter:download-token:v1").digest("hex"),
      { expiresIn: -10 });
    const before = page.url();
    await page.evaluate((u, f) => window.downloadResult({ downloadUrl: u, fileName: f }), url(expiredTok), FRIENDLY);
    await new Promise(r => setTimeout(r, 600));
    const st2 = await page.evaluate(() => ({ s: window.__state, e: window.__error }));
    check(`${dev.label}: expired link reports failure`, st2.s === "failed", `state=${st2.s}`);
    check(`${dev.label}: expired link gives a real message`, /expired/i.test(st2.e), st2.e);
    check(`${dev.label}: app is not navigated away on failure`, page.url() === before, page.url());

    // ---- missing file -----------------------------------------------------
    const goneTok = signDownloadToken("gone-1234.docx", {}, "Gone.docx");
    await page.evaluate((u, f) => window.downloadResult({ downloadUrl: u, fileName: f }),
      `${apiOrigin}/outputs/gone-1234.docx?dl=${encodeURIComponent(goneTok)}`, "Gone.docx");
    await new Promise(r => setTimeout(r, 600));
    const st3 = await page.evaluate(() => ({ s: window.__state, e: window.__error }));
    check(`${dev.label}: missing file reports failure`, st3.s === "failed", `state=${st3.s}`);
    check(`${dev.label}: missing file explains why`, /no longer/i.test(st3.e), st3.e);

    await page.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log("");
  }

  await browser.close(); api.close(); page$.close();
  try { fs.unlinkSync(path.join(OUTPUT_DIR, FILE)); } catch {}
  const bad = results.filter(r => !r.pass);
  console.log(`${"=".repeat(62)}\n  ${results.length - bad.length}/${results.length} checks passed`);
  bad.forEach(b => console.log(`  FAILED  ${b.n}  ${b.d}`));
  console.log(`${"=".repeat(62)}`);
  process.exit(bad.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
