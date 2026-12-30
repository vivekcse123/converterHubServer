#!/usr/bin/env node
/**
 * Browser-side download behaviour, cross-origin, as production is laid out:
 * the page is served from one origin and /outputs from another, exactly like
 * apnaconverter.com -> converterhubserver-i5kt.onrender.com.
 *
 * Runs the REAL backend app for the download origin and a throwaway static
 * server for the page origin, then exercises the current frontend download
 * code path and records what the browser actually did.
 *
 * NOTE: Chromium only. iOS Safari/WebKit cannot be driven from here.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || "pipeline-probe-secret";
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || "pipeline-probe-refresh";
process.env.NODE_ENV = "test";

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const puppeteer = require("puppeteer");
const { signDownloadToken } = require("../src/utils/downloadToken");

const OUT_DIR = path.join(__dirname, "..", "outputs");
const FILE = "7c3f1a92-4be8-4d21-9f3a-11223344aabb.pdf";   // UUID name, as produced
const FRIENDLY = "Quarterly-Report.pdf";                    // what the user expects

const results = [];
const check = (n, pass, d = "") => { results.push({ n, pass, d });
  console.log(`  ${pass ? "[ ok ]" : "[FAIL]"} ${n}${d ? `   ${d}` : ""}`); };

const DEVICES = [
  { label: "Desktop Chrome", width: 1280, height: 800, mobile: false,
    ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36" },
  { label: "Android Chrome", width: 393, height: 851, mobile: true,
    ua: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36" },
  { label: "Samsung Internet", width: 412, height: 915, mobile: true,
    ua: "Mozilla/5.0 (Linux; Android 13; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/23.0 Chrome/115.0 Mobile Safari/537.36" },
];

// The current production download implementation, verbatim in behaviour.
const CURRENT_IMPL = `
  function downloadResult(res, token) {
    const alreadySigned = /[?&]dl=/.test(res.downloadUrl);
    const href = alreadySigned || !token ? res.downloadUrl
      : res.downloadUrl + (res.downloadUrl.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(token);
    const a = document.createElement('a');
    a.href = href;
    a.download = res.fileName;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }
`;

(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const buf = Buffer.alloc(3 * 1024 * 1024, 0x41);
  Buffer.from("%PDF-1.7\n").copy(buf, 0);
  fs.writeFileSync(path.join(OUT_DIR, FILE), buf);

  // download origin = the real app
  const app = require("../src/app");
  const api = http.createServer(app);
  await new Promise(r => api.listen(0, "127.0.0.1", r));
  const apiPort = api.address().port;

  // page origin = a different port, therefore a different origin
  const page$ = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(`<!doctype html><meta charset=utf-8><title>dl</title><body><script>${CURRENT_IMPL}</script></body>`);
  });
  await new Promise(r => page$.listen(0, "127.0.0.1", r));
  const pagePort = page$.address().port;

  const dl = encodeURIComponent(signDownloadToken(FILE, {}, FRIENDLY));
  const downloadUrl = `http://127.0.0.1:${apiPort}/outputs/${FILE}?dl=${dl}`;
  console.log(`\npage origin : http://127.0.0.1:${pagePort}`);
  console.log(`file origin : http://127.0.0.1:${apiPort}   (cross-origin, as in production)\n`);

  const browser = await puppeteer.launch({ headless: "new", args: ["--no-sandbox"] });

  for (const d of DEVICES) {
    console.log(`── ${d.label} ──────────────────────────`);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dlprobe-"));
    const page = await browser.newPage();
    await page.setUserAgent(d.ua);
    await page.setViewport({ width: d.width, height: d.height, isMobile: d.mobile, hasTouch: d.mobile });

    const cdp = await page.createCDPSession();
    await cdp.send("Browser.setDownloadBehavior", {
      behavior: "allow", downloadPath: tmp, eventsEnabled: true,
    });
    const began = [];
    cdp.on("Browser.downloadWillBegin", e => began.push(e));
    let completed = null;
    cdp.on("Browser.downloadProgress", e => { if (e.state === "completed") completed = e; });

    const requests = [];
    page.on("request", r => { if (/\/outputs\//.test(r.url())) requests.push(r.url()); });

    await page.goto(`http://127.0.0.1:${pagePort}/`, { waitUntil: "domcontentloaded" });
    await page.evaluate((url, fn) => {
      window.downloadResult({ downloadUrl: url, fileName: fn }, null);
    }, downloadUrl, FRIENDLY);

    // wait for the download to land
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && !completed) await new Promise(r => setTimeout(r, 150));
    await new Promise(r => setTimeout(r, 400));

    const saved = fs.readdirSync(tmp).filter(f => !f.endsWith(".crdownload"));
    const suggested = began.length ? began[0].suggestedFilename : null;

    check(`${d.label}: download actually starts`, began.length > 0,
      began.length ? "" : "no download event fired");
    check(`${d.label}: file lands on disk`, saved.length === 1, saved.join(", ") || "nothing saved");
    check(`${d.label}: exactly one request (no duplicates)`, requests.length === 1, `${requests.length} request(s)`);
    const gotFriendly = saved.length === 1 && saved[0] === FRIENDLY;
    check(`${d.label}: saved with the friendly filename`, gotFriendly,
      `suggested="${suggested}" saved="${saved[0] || "-"}" expected="${FRIENDLY}"`);
    if (saved.length === 1) {
      const size = fs.statSync(path.join(tmp, saved[0])).size;
      check(`${d.label}: file is complete and uncorrupted`, size === 3 * 1024 * 1024,
        `${(size / 1048576).toFixed(2)} MB`);
    }
    await page.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log("");
  }

  await browser.close();
  api.close(); page$.close();
  try { fs.unlinkSync(path.join(OUT_DIR, FILE)); } catch {}

  const bad = results.filter(r => !r.pass);
  console.log(`${"=".repeat(62)}\n  ${results.length - bad.length}/${results.length} checks passed`);
  bad.forEach(b => console.log(`  FAILED  ${b.n}  ${b.d}`));
  console.log(`${"=".repeat(62)}`);
  process.exit(bad.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
