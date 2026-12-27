"use strict";
/**
 * pdf-visual-check.js — end-to-end visual validation of the resume PDF export.
 *
 * Drives the real builder at localhost:4200 with a seeded Pro user, screenshots
 * the live preview, clicks the real Download PDF button, tees the real
 * /resume/render-html bytes out of the page, rasterises every PDF page, and
 * reports the failure modes that matter: horizontal clipping, blank pages,
 * overlapping glyphs, page-count drift and content lost between preview and
 * export. Writes preview.png + page-N.png side by side for eyeballing.
 *
 *   node scripts/pdf-visual-check.js <outdir> [tpl:profile ...]
 */
require("dotenv").config({ path: require("path").join(__dirname, "..", ".env") });
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const puppeteer = require("puppeteer");
const User = require("../src/models/User");
const { makeResume } = require("../pdf-fixtures");
const { rasterise } = require("./pdf-raster");

const OUT = process.argv[2] || path.join(__dirname, "..", ".ui-shots", "pdf-visual");
const FRONTEND = process.env.UI_BASE || "http://localhost:4200";
const EMAIL = "pdf-visual-probe@apnaconverter.local";

const CASES = (process.argv.slice(3).length ? process.argv.slice(3) : [
  "ats-professional:short",      // single column, short
  "ats-professional:long",       // single column, multi-page
  "two-col-balanced:short",      // two column
  "sidebar-right:long",          // right sidebar, multi-page
  "photo-sidebar-modern:photo",  // left sidebar + photo
  "modern-professional:long",    // full-bleed header, multi-page
]).map(spec => {
  // "templateId[:profile[:k=v,k=v]]" — the third field overrides design tokens,
  // e.g. "minimal:long:baseFontPt=12,paperSize=letter".
  const [templateId, profile = "short", designSpec = ""] = spec.split(":");
  const design = {};
  for (const pair of designSpec.split(",").filter(Boolean)) {
    const [k, v] = pair.split("=");
    design[k] = /^[0-9.]+$/.test(v) ? Number(v) : v;
  }
  return { templateId, profile, design, label: spec.replace(/[^a-z0-9]+/gi, "-") };
});

const MM_PER_PT = 25.4 / 72;

// ── PDF analysis ─────────────────────────────────────────────────────────────
function normalize(s) {
  return (s || "").replace(/\s+/g, " ").replace(/[–—]/g, "-").trim().toLowerCase();
}

async function analysePdf(buf) {
  const pdfjsLib = require("pdfjs-dist/legacy/build/pdf.js");
  pdfjsLib.GlobalWorkerOptions.workerSrc = "";
  const pdf = await pdfjsLib.getDocument({
    data: new Uint8Array(buf), verbosity: 0, isEvalSupported: false,
  }).promise;

  const pages = [];
  let allText = "";
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const vp = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    const ops = await page.getOperatorList();
    const hasImages = ops.fnArray.some(fn =>
      fn === pdfjsLib.OPS.paintImageXObject || fn === pdfjsLib.OPS.paintJpegXObject);

    const boxes = content.items.filter(it => (it.str || "").trim()).map(it => {
      const [, , , , x, y] = it.transform;
      const h = Math.abs(it.height || it.transform[3] || 0);
      return { str: it.str, x, top: vp.height - y - h, bottom: vp.height - y, w: it.width || 0, h };
    });

    // Clipping — a glyph box crossing the physical page edge.
    const clipped = boxes.filter(b =>
      b.top < -0.5 || b.bottom > vp.height + 0.5 || b.x < -0.5 || b.x + b.w > vp.width + 0.5);

    // Overlap — two boxes on the same baseline whose x-ranges intersect >2pt.
    const overlaps = [];
    const sorted = [...boxes].sort((a, b) => a.top - b.top || a.x - b.x);
    for (let a = 0; a < sorted.length; a++) {
      for (let b = a + 1; b < sorted.length; b++) {
        if (sorted[b].top - sorted[a].top > 2) break;
        const ox = Math.min(sorted[a].x + sorted[a].w, sorted[b].x + sorted[b].w) - Math.max(sorted[a].x, sorted[b].x);
        if (Math.abs(sorted[a].bottom - sorted[b].bottom) < 2 && ox > 2) {
          overlaps.push([sorted[a].str, sorted[b].str, +ox.toFixed(1)]);
        }
      }
    }

    allText += " " + content.items.map(it => it.str).join(" ");
    pages.push({
      page: i,
      sizeMm: { w: +(vp.width * MM_PER_PT).toFixed(1), h: +(vp.height * MM_PER_PT).toFixed(1) },
      textItems: boxes.length,
      hasImages,
      blank: boxes.length === 0 && !hasImages,
      clippedCount: clipped.length,
      clippedSample: clipped.slice(0, 4).map(c => ({ s: c.str.slice(0, 40), rightMm: +((c.x + c.w) * MM_PER_PT).toFixed(1) })),
      overlapCount: overlaps.length,
      overlapSample: overlaps.slice(0, 3),
      contentLeftMm:  boxes.length ? +(Math.min(...boxes.map(b => b.x)) * MM_PER_PT).toFixed(1) : null,
      contentRightMm: boxes.length ? +(Math.max(...boxes.map(b => b.x + b.w)) * MM_PER_PT).toFixed(1) : null,
      contentTopMm:   boxes.length ? +(Math.min(...boxes.map(b => b.top)) * MM_PER_PT).toFixed(1) : null,
      contentBottomMm:boxes.length ? +(Math.max(...boxes.map(b => b.bottom)) * MM_PER_PT).toFixed(1) : null,
    });
  }
  return { numPages: pdf.numPages, pages, text: allText };
}

// ── Main ─────────────────────────────────────────────────────────────────────
(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  await mongoose.connect(process.env.MONGODB_URI);
  await User.deleteOne({ email: EMAIL });
  const user = await User.create({
    name: "PDF Visual Probe", email: EMAIL,
    password: "Probe!" + Math.random().toString(36).slice(2) + "A1",
    role: "user", isActive: true,
    subscription: { plan: "yearly", status: "active", currentPeriodEnd: new Date(Date.now() + 86400e3) },
  });
  const token = jwt.sign({ id: user._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1d" });
  const chUser = {
    _id: user._id.toString(), id: user._id.toString(), name: user.name, email: user.email,
    role: "user", isActive: true,
    subscription: { plan: "yearly", status: "active", currentPeriodEnd: user.subscription.currentPeriodEnd },
    templatePurchases: [],
  };

  const browser = await puppeteer.launch({
    headless: "new", args: ["--no-sandbox", "--disable-setuid-sandbox", "--force-color-profile=srgb"],
    // Chromium is slow to answer when the machine is loaded; the default 180s
    // turns that into a spurious "Runtime.callFunctionOn timed out" failure.
    protocolTimeout: 600_000,
  });
  // Killing this script must not leave a detached Chromium behind: a handful of
  // interrupted runs left 221 orphaned processes and took the machine to load 73.
  const shutdown = async () => {
    try { await browser.close(); } catch {}
    try { await mongoose.disconnect(); } catch {}
    process.exit(130);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  const results = [];
  for (const { templateId, profile, design, label } of CASES) {
    const rec = { label, templateId, profile, errors: [] };
    const page = await browser.newPage();
    await page.setViewport({ width: 1600, height: 1200, deviceScaleFactor: 1 });

    let pdfB64 = null;
    let payload = null;
    await page.exposeFunction("__capturePdf", b64 => { pdfB64 = b64; });
    const resume = makeResume(templateId, profile, design);
    await page.evaluateOnNewDocument((t, u, r, api) => {
      if (api) window.__API_OVERRIDE = api;
      localStorage.setItem("ch_access_token", t);
      localStorage.setItem("ch_user", JSON.stringify(u));
      localStorage.setItem("rb_resumes_v1", JSON.stringify([r]));
      localStorage.setItem("rb_active_id_v1", r.id);
      const origFetch = window.fetch;
      window.fetch = async function (...args) {
        // Optional API override so the harness can exercise a second backend
        // instance (API_BASE=http://localhost:3001/api) without restarting the
        // long-running dev server the user has open.
        const apiOverride = window.__API_OVERRIDE;
        if (apiOverride && typeof args[0] === "string" && args[0].includes("/api/resume/")) {
          args[0] = args[0].replace(/^https?:\/\/[^/]+\/api/, apiOverride);
        }
        const res = await origFetch.apply(this, args);
        const url = typeof args[0] === "string" ? args[0] : args[0]?.url || "";
        if (url.includes("/resume/render-html") && res.ok) {
          res.clone().arrayBuffer().then(b => {
            let bin = ""; const bytes = new Uint8Array(b);
            for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
            window.__capturePdf(btoa(bin));
          }).catch(() => {});
        }
        return res;
      };
    }, token, chUser, resume, process.env.API_BASE || "");
    page.on("request", req => {
      if (req.url().includes("/resume/render-html") && req.method() === "POST") {
        try { payload = JSON.parse(req.postData()); } catch {}
      }
    });

    try {
      await page.goto(`${FRONTEND}/resume-builder`, { waitUntil: "networkidle2", timeout: 90000 });
      await page.waitForSelector(".resume-page", { timeout: 40000 });
      await new Promise(r => setTimeout(r, 2500));

      rec.preview = await page.evaluate(() => {
        const rp = document.querySelector(".resume-page");
        const host = rp.closest(".preview-page-host") || rp;
        const cs = getComputedStyle(rp);
        const lines = Array.from(document.querySelectorAll(".page-break-line"));
        return {
          predictedPages: lines.length + 1,
          guideTopsPx: lines.map(l => Math.round(parseFloat(getComputedStyle(l).top) || 0)),
          pageWidthPx: rp.offsetWidth,
          contentHeightPx: host.scrollHeight,
          paddingLeftPx: parseFloat(cs.paddingLeft),
          paddingTopPx: parseFloat(cs.paddingTop),
          text: (rp.innerText || "").replace(/\s+/g, " ").trim(),
        };
      });
      const paperW = design.paperSize === "letter" ? 216 : 210;
      const paperH = design.paperSize === "letter" ? 279 : 297;
      const PX_PER_MM = rec.preview.pageWidthPx / paperW;
      rec.preview.paddingLeftMm = +(rec.preview.paddingLeftPx / PX_PER_MM).toFixed(1);
      rec.preview.heightPages = +(rec.preview.contentHeightPx / (PX_PER_MM * paperH)).toFixed(2);

      await (await page.$(".resume-page")).screenshot({ path: path.join(OUT, `${label}-preview.png`) });

      const clicked = await page.evaluate(() => {
        const btn = Array.from(document.querySelectorAll("button")).find(b => {
          const t = (b.textContent || "").replace(/\s+/g, " ").trim();
          return /download/i.test(t) && !/word|docx/i.test(t);
        });
        if (!btn) return false;
        btn.click(); return true;
      });
      if (!clicked) throw new Error("Download PDF button not found");

      const deadline = Date.now() + 150000;
      while (!pdfB64 && Date.now() < deadline) await new Promise(r => setTimeout(r, 400));
      if (!pdfB64) throw new Error("no /resume/render-html response captured");

      const buf = Buffer.from(pdfB64, "base64");
      fs.writeFileSync(path.join(OUT, `${label}.pdf`), buf);
      if (payload) {
        rec.payload = {
          selfMargined: payload.selfMargined, paperSize: payload.paperSize,
          pageBackground: !!payload.pageBackground, htmlLen: payload.html.length,
        };
      }

      const a = await analysePdf(buf);
      await rasterise(browser, buf, path.join(OUT, label));
      rec.numPages = a.numPages;
      rec.pages = a.pages;
      rec.pageCountMatch = a.numPages === rec.preview.predictedPages;
      rec.blankPages = a.pages.filter(p => p.blank).map(p => p.page);
      rec.clippedPages = a.pages.filter(p => p.clippedCount > 0)
        .map(p => ({ page: p.page, n: p.clippedCount, sample: p.clippedSample }));
      rec.overlapPages = a.pages.filter(p => p.overlapCount > 0)
        .map(p => ({ page: p.page, n: p.overlapCount, sample: p.overlapSample }));

      const pdfWords = new Set(normalize(a.text).split(" ").filter(w => w.length > 3));
      const previewWords = normalize(rec.preview.text).split(" ").filter(w => w.length > 3);
      const missing = [...new Set(previewWords.filter(w => !pdfWords.has(w)))];
      rec.missingWordCount = missing.length;
      rec.missingSample = missing.slice(0, 12);
    } catch (err) {
      rec.errors.push(err.message);
    }

    results.push(rec);
    console.log(JSON.stringify({
      label,
      previewPadMm: rec.preview?.paddingLeftMm,
      predicted: rec.preview?.predictedPages, heightPages: rec.preview?.heightPages, actual: rec.numPages,
      pageSizeMm: rec.pages?.[0]?.sizeMm,
      contentLRMm: rec.pages?.[0] ? [rec.pages[0].contentLeftMm, rec.pages[0].contentRightMm] : null,
      blank: rec.blankPages, clippedPages: rec.clippedPages?.length, clippedGlyphs: rec.clippedPages?.reduce((s, p) => s + p.n, 0),
      overlapPages: rec.overlapPages?.length, missingWords: rec.missingWordCount,
      selfMargined: rec.payload?.selfMargined,
      errors: rec.errors,
    }));
    await page.close();
  }

  await browser.close();
  fs.writeFileSync(path.join(OUT, "results.json"), JSON.stringify(results, null, 2));
  await User.deleteOne({ email: EMAIL });
  await mongoose.disconnect();
  console.log("\nArtifacts in " + OUT);
  process.exit(0);   // mongoose/puppeteer can keep the loop alive otherwise
})().catch(async e => {
  console.error("FATAL", e);
  try { await User.deleteOne({ email: EMAIL }); await mongoose.disconnect(); } catch {}
  process.exit(1);
});
