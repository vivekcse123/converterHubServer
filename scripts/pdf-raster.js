"use strict";
/**
 * Rasterises PDF pages to PNG using pdf.js inside headless Chromium, so the
 * harness needs no native `canvas` build (which isn't compiled in this repo).
 *
 *   const { rasterise } = require('./pdf-raster');
 *   await rasterise(browser, pdfBuffer, '/out/prefix');   // → prefix-page-1.png …
 */
const fs = require("fs");
const path = require("path");

const PDFJS = path.join(__dirname, "..", "node_modules", "pdfjs-dist", "build", "pdf.js");
const WORKER = path.join(__dirname, "..", "node_modules", "pdfjs-dist", "build", "pdf.worker.js");

let _cachedLib = null, _cachedWorker = null;
function libs() {
  if (!_cachedLib) _cachedLib = fs.readFileSync(PDFJS, "utf8");
  if (!_cachedWorker) _cachedWorker = fs.readFileSync(WORKER, "utf8");
  return { lib: _cachedLib, worker: _cachedWorker };
}

/** @returns {Promise<string[]>} written PNG paths */
async function rasterise(browser, pdfBuffer, outPrefix, scale = 1.6) {
  const { lib, worker } = libs();
  const page = await browser.newPage();
  try {
    await page.setViewport({ width: 1000, height: 1400, deviceScaleFactor: 1 });
    await page.setContent("<!DOCTYPE html><html><body style='margin:0'></body></html>");
    await page.addScriptTag({ content: lib });
    await page.evaluate((w) => {
      const blob = new Blob([w], { type: "application/javascript" });
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(blob);
    }, worker);

    const count = await page.evaluate(async (b64) => {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      window.__pdf = await window.pdfjsLib.getDocument({ data: bytes, verbosity: 0 }).promise;
      return window.__pdf.numPages;
    }, pdfBuffer.toString("base64"));

    const written = [];
    for (let i = 1; i <= count; i++) {
      const dims = await page.evaluate(async (i, scale) => {
        document.body.innerHTML = "";
        const p = await window.__pdf.getPage(i);
        const vp = p.getViewport({ scale });
        const c = document.createElement("canvas");
        c.id = "pg";
        c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
        c.style.display = "block";
        document.body.appendChild(c);
        await p.render({ canvasContext: c.getContext("2d"), viewport: vp }).promise;
        return { w: c.width, h: c.height };
      }, i, scale);
      await page.setViewport({ width: dims.w, height: dims.h, deviceScaleFactor: 1 });
      const out = `${outPrefix}-page-${i}.png`;
      await (await page.$("#pg")).screenshot({ path: out });
      written.push(out);
    }
    return written;
  } finally {
    await page.close().catch(() => {});
  }
}

module.exports = { rasterise };
