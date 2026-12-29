"use strict";
/**
 * Temporary PDF regression harness — drives the real resume builder UI at
 * localhost:4200, clicks the real Download button, tees the real
 * /resume/render-html response bytes out of the page, and checks the exported
 * PDF for the failure modes that matter: wrong page count vs the editor's
 * guides, clipped text, overlapping text, blank pages, and content dropped
 * between the preview and the export.
 *
 * Run: node pdf-regression.js <outdir>    (delete this file when done)
 */
require("dotenv").config();
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const puppeteer = require("puppeteer");
const User = require("./src/models/User");
const { makeResume } = require("./pdf-fixtures");

const OUT = process.argv[2] || "/tmp/pdf-regression";
const FRONTEND = "http://localhost:4200";
const TEST_EMAIL = "pdf-regression-probe@apnaconverter.local";

const TEMPLATES = process.env.TPL
  ? process.env.TPL.split(",")
  : ["ats-professional", "sidebar-right", "photo-sidebar-modern", "two-col-balanced"];
const PROFILES = ["short", "long"];

// ── PDF analysis (pure JS — no native canvas needed) ─────────────────────────
function normalize(s) {
  return (s || "").replace(/\s+/g, " ").replace(/[–—]/g, "-").trim().toLowerCase();
}

async function analysePdf(pdfPath) {
  const pdfjsLib = require("pdfjs-dist/legacy/build/pdf.js");
  pdfjsLib.GlobalWorkerOptions.workerSrc = "";
  const data = new Uint8Array(fs.readFileSync(pdfPath));
  const pdf = await pdfjsLib.getDocument({ data, verbosity: 0, disableFontFace: true, isEvalSupported: false }).promise;

  const pages = [];
  let allText = "";
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const vp = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    const ops = await page.getOperatorList();
    const hasImages = ops.fnArray.some(fn => fn === pdfjsLib.OPS.paintImageXObject || fn === pdfjsLib.OPS.paintJpegXObject);

    // Text item boxes in PDF user space, y measured from page TOP.
    const boxes = content.items
      .filter(it => (it.str || "").trim())
      .map(it => {
        const [, , , , x, y] = it.transform;
        const h = Math.abs(it.height || it.transform[3] || 0);
        return { str: it.str, x, top: vp.height - y - h, bottom: vp.height - y, w: it.width || 0, h };
      });

    // Clipping: any glyph box crossing the physical page edge.
    const clipped = boxes.filter(b => b.top < -0.5 || b.bottom > vp.height + 0.5 || b.x < -0.5 || b.x + b.w > vp.width + 0.5);

    // Overlap: two text boxes on the same visual line whose x-ranges intersect
    // by more than 2pt — the signature of sections colliding.
    const overlaps = [];
    const sorted = [...boxes].sort((a, b) => a.top - b.top || a.x - b.x);
    for (let a = 0; a < sorted.length; a++) {
      for (let b = a + 1; b < sorted.length; b++) {
        if (sorted[b].top - sorted[a].top > 2) break;          // different line
        const overlapX = Math.min(sorted[a].x + sorted[a].w, sorted[b].x + sorted[b].w) - Math.max(sorted[a].x, sorted[b].x);
        const sameLine = Math.abs(sorted[a].bottom - sorted[b].bottom) < 2;
        if (sameLine && overlapX > 2) overlaps.push([sorted[a].str, sorted[b].str, +overlapX.toFixed(1)]);
      }
    }

    const text = content.items.map(it => it.str).join(" ");
    allText += " " + text;
    pages.push({
      page: i,
      size: { w: +vp.width.toFixed(1), h: +vp.height.toFixed(1) },
      textItems: boxes.length,
      hasImages,
      blank: boxes.length === 0 && !hasImages,
      clippedCount: clipped.length,
      clippedSample: clipped.slice(0, 3).map(c => c.str),
      overlapCount: overlaps.length,
      overlapSample: overlaps.slice(0, 3),
      contentTop: boxes.length ? +Math.min(...boxes.map(b => b.top)).toFixed(1) : null,
      contentBottom: boxes.length ? +Math.max(...boxes.map(b => b.bottom)).toFixed(1) : null,
    });
  }
  return { numPages: pdf.numPages, pages, text: allText };
}

// ── Main ─────────────────────────────────────────────────────────────────────
(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  await mongoose.connect(process.env.MONGODB_URI);

  await User.deleteOne({ email: TEST_EMAIL });
  const user = await User.create({
    name: "PDF Regression Probe",
    email: TEST_EMAIL,
    password: "Probe!" + Math.random().toString(36).slice(2) + "A1",
    role: "user",
    isActive: true,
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
    headless: "new",
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--force-color-profile=srgb"],
  });

  const results = [];
  for (const templateId of TEMPLATES) {
    for (const profile of PROFILES) {
      const label = `${templateId}-${profile}`;
      const rec = { label, templateId, profile, errors: [] };
      const page = await browser.newPage();
      await page.setViewport({ width: 1600, height: 1200, deviceScaleFactor: 1 });

      // Tee the PDF bytes out of the page: the app reads the response as a blob,
      // which leaves Puppeteer's own response.buffer() empty.
      let pdfB64 = null;
      await page.exposeFunction("__capturePdf", (b64) => { pdfB64 = b64; });
      const resume = makeResume(templateId, profile);
      await page.evaluateOnNewDocument((t, u, r) => {
        localStorage.setItem("ch_access_token", t);
        localStorage.setItem("ch_user", JSON.stringify(u));
        localStorage.setItem("rb_resumes_v1", JSON.stringify([r]));
        localStorage.setItem("rb_active_id_v1", r.id);
        const origFetch = window.fetch;
        window.fetch = async function (...args) {
          const res = await origFetch.apply(this, args);
          const url = typeof args[0] === "string" ? args[0] : args[0]?.url || "";
          if (url.includes("/resume/render-html") && res.ok) {
            res.clone().arrayBuffer().then(buf => {
              let bin = "";
              const bytes = new Uint8Array(buf);
              for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
              window.__capturePdf(btoa(bin));
            }).catch(() => {});
          }
          return res;
        };
      }, token, chUser, resume);

      try {
        await page.goto(`${FRONTEND}/resume-builder`, { waitUntil: "networkidle2", timeout: 60000 });
        await page.waitForSelector(".resume-page", { timeout: 30000 });
        await new Promise(r => setTimeout(r, 2000));

        rec.preview = await page.evaluate(() => {
          const el = document.querySelector(".resume-page");
          const host = el.closest(".preview-page-host") || el;
          const lines = Array.from(document.querySelectorAll(".page-break-line"));
          return {
            predictedPages: lines.length + 1,
            breakTops: lines.map(l => Math.round(parseFloat(getComputedStyle(l).top) || 0)),
            pageWidthPx: el.offsetWidth,
            contentHeightPx: host.scrollHeight,
            paddingLeft: getComputedStyle(el).paddingLeft,
            text: (el.innerText || "").replace(/\s+/g, " ").trim(),
          };
        });
        // Height-based expectation, independent of the guide algorithm.
        rec.preview.heightPages = +(rec.preview.contentHeightPx /
          (rec.preview.pageWidthPx * 297 / 210)).toFixed(2);

        await (await page.$(".resume-page")).screenshot({ path: path.join(OUT, `${label}-preview.png`) });

        const clicked = await page.evaluate(() => {
          const btn = Array.from(document.querySelectorAll("button"))
            .find(b => /^\s*(⬇\s*)?download(\s+pdf)?\s*$/i.test((b.textContent || "").replace(/\s+/g, " ")));
          if (!btn) return false;
          btn.click();
          return true;
        });
        if (!clicked) throw new Error("Download button not found");

        const deadline = Date.now() + 120000;
        while (!pdfB64 && Date.now() < deadline) await new Promise(r => setTimeout(r, 500));
        if (!pdfB64) throw new Error("no /resume/render-html response captured");

        const pdfPath = path.join(OUT, `${label}.pdf`);
        fs.writeFileSync(pdfPath, Buffer.from(pdfB64, "base64"));
        rec.pdfBytes = fs.statSync(pdfPath).size;

        const a = await analysePdf(pdfPath);
        rec.numPages = a.numPages;
        rec.pages = a.pages;
        rec.pageCountMatch = a.numPages === rec.preview.predictedPages;
        rec.blankPages = a.pages.filter(p => p.blank).map(p => p.page);
        rec.clippedPages = a.pages.filter(p => p.clippedCount > 0).map(p => ({ page: p.page, n: p.clippedCount, sample: p.clippedSample }));
        rec.overlapPages = a.pages.filter(p => p.overlapCount > 0).map(p => ({ page: p.page, n: p.overlapCount, sample: p.overlapSample }));

        // Content fidelity: every word visible in the preview should survive export.
        const pdfWords = new Set(normalize(a.text).split(" ").filter(w => w.length > 3));
        const previewWords = normalize(rec.preview.text).split(" ").filter(w => w.length > 3);
        const missing = [...new Set(previewWords.filter(w => !pdfWords.has(w)))];
        rec.missingWordCount = missing.length;
        rec.missingSample = missing.slice(0, 12);
        rec.pdfTextLen = a.text.length;
      } catch (err) {
        rec.errors.push(err.message);
      }
      results.push(rec);
      console.log(JSON.stringify({
        label,
        predicted: rec.preview?.predictedPages, heightPages: rec.preview?.heightPages, actual: rec.numPages,
        match: rec.pageCountMatch, bytes: rec.pdfBytes,
        blank: rec.blankPages, clipped: rec.clippedPages?.length, overlap: rec.overlapPages?.length,
        missingWords: rec.missingWordCount, errors: rec.errors,
      }));
      await page.close();
    }
  }

  await browser.close();
  fs.writeFileSync(path.join(OUT, "results.json"), JSON.stringify(results, null, 2));
  await User.deleteOne({ email: TEST_EMAIL });
  await mongoose.disconnect();
  console.log("\nDone. Artifacts in " + OUT);
})().catch(async (e) => {
  console.error("FATAL", e);
  try { await User.deleteOne({ email: TEST_EMAIL }); await mongoose.disconnect(); } catch {}
  process.exit(1);
});
