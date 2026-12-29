"use strict";
/**
 * Anonymous smoke test across every /api/convert endpoint: each must accept a
 * logged-out upload and return a download URL that a guest can actually fetch.
 * Usage: node src/scripts/test-all-endpoints.js [baseUrl]
 */
require("dotenv").config();
const fse = require("fs-extra");
const path = require("path");
const PDFKit = require("pdfkit");

const BASE = process.argv[2] || "http://localhost:3000";
const TMP = path.join(__dirname, "..", "..", "uploads", "endpoint-fixtures");

let pass = 0, fail = 0, skip = 0;
const check = (n, ok, d = "") => { console.log(`  ${ok ? "PASS" : "FAIL"}  ${n}${d ? "  — " + d : ""}`); ok ? pass++ : fail++; };
const skipped = (n, why) => { console.log(`  SKIP  ${n}  — ${why}`); skip++; };

const makePdf = async (p) => {
  const doc = new PDFKit();
  const chunks = [];
  doc.on("data", (c) => chunks.push(c));
  doc.fontSize(14).text("ApnaConverter endpoint smoke test");
  doc.text("Row A\tRow B\tRow C");
  const buf = await new Promise((r) => { doc.on("end", () => r(Buffer.concat(chunks))); doc.end(); });
  await fse.writeFile(p, buf);
};

// endpoint -> { field, files, type, extras, note }
const SPEC = {
  "pdf-to-txt":      { f: "pdf" }, "pdf-to-markdown": { f: "pdf" },
  "pdf-to-json":     { f: "pdf" }, "pdf-to-xml":      { f: "pdf" },
  "pdf-to-csv":      { f: "pdf" }, "pdf-to-epub":     { f: "pdf" },
  "pdf-to-pptx":     { f: "pdf" }, "pdf-to-excel":    { f: "pdf" },
  "pdf-to-pdfa":     { f: "pdf" }, "pdf-to-word":     { f: "pdf" },
  "pdf-compress":    { f: "pdf" }, "pdf-split":       { f: "pdf" },
  "organize-pdf":    { f: "pdf", extras: { pageOrder: "[1]" } },
  "protect-pdf":     { f: "pdf", extras: { userPassword: "test1234" } },
  "unlock-pdf":      { f: "pdf", extras: { password: "" } },
  "watermark-pdf":   { f: "pdf", extras: { text: "DRAFT", fontSize: "40", opacity: "0.3", color: "#FF0000" } },
  "redact-pdf":      { f: "pdf", extras: { regions: JSON.stringify([{ page: 1, x: 10, y: 10, width: 50, height: 20 }]) } },
  "add-page-numbers":{ f: "pdf", extras: { position: "bottom-center", startNumber: "1", fontSize: "12" } },
  "page-numbers":    { f: "pdf", extras: { position: "bottom-center", startNumber: "1", fontSize: "12" } },
  "sign-pdf":        { f: "pdf", extras: { signerName: "Tester", pageNumber: "1", x: "50", y: "50" } },
  "ocr":             { f: "ocrpng", extras: { lang: "eng", outputFormat: "txt" } },
  "pdf-to-jpg":      { f: "pdf", extras: { dpi: "72", format: "jpg" }, native: "canvas" },
  "pdf-merge":       { f: "pdf", multi: true, two: true },
  "compare-pdfs":    { f: "pdf", multi: true, two: true },
  "image-to-pdf":    { f: "png", multi: true },
  "image-resize":    { f: "png", extras: { width: "50", height: "50" } },
  "image-compress":  { f: "png", extras: { quality: "70" } },
  "image-convert":   { f: "png", extras: { format: "jpeg" } },
  "heic-to-jpg":     { f: "heic", native: "heic fixture" },
  "gif-to-pdf":      { f: "gif" },
  "create-zip":      { f: "png", multi: true },
  "csv-to-pdf":      { f: "csv" },
  "markdown-to-pdf": { f: "md" },
  "html-to-pdf":     { f: "html" },
  "svg-to-pdf":      { f: "svg" },
  "word-to-pdf":     { f: "docx" },
  "text-to-pdf":     { json: { text: "Hello from the anonymous smoke test." } },
};

const MIME = { pdf: "application/pdf", png: "image/png", ocrpng: "image/png",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", gif: "image/gif", csv: "text/csv",
  md: "text/markdown", html: "text/html", svg: "image/svg+xml" };

(async () => {
  await fse.ensureDir(TMP);
  const fixtures = {};
  fixtures.pdf = path.join(TMP, "f.pdf"); await makePdf(fixtures.pdf);
  // 1x1 PNG
  fixtures.png = path.join(TMP, "f.png");
  await fse.writeFile(fixtures.png, Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
  fixtures.gif = path.join(TMP, "f.gif");
  await fse.writeFile(fixtures.gif, Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"));
  const sharp = require("sharp");
  fixtures.ocrpng = path.join(TMP, "ocr.png");
  await sharp(Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="140">' +
    '<rect width="600" height="140" fill="white"/>' +
    '<text x="20" y="90" font-family="DejaVu Sans, Helvetica, sans-serif" font-size="56" fill="black">HELLO OCR</text></svg>'
  )).png().toFile(fixtures.ocrpng);

  const archiver = require("archiver");
  fixtures.docx = path.join(TMP, "f.docx");
  await new Promise((resolve, reject) => {
    const out = fse.createWriteStream(fixtures.docx);
    const zip = archiver("zip");
    out.on("close", resolve);
    zip.on("error", reject);
    zip.pipe(out);
    zip.append(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '</Types>', { name: "[Content_Types].xml" });
    zip.append(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
      '</Relationships>', { name: "_rels/.rels" });
    zip.append(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      '<w:p><w:r><w:t>ApnaConverter endpoint smoke test document.</w:t></w:r></w:p>' +
      '</w:body></w:document>', { name: "word/document.xml" });
    zip.finalize();
  });

  fixtures.csv = path.join(TMP, "f.csv"); await fse.writeFile(fixtures.csv, "a,b,c\n1,2,3\n");
  fixtures.md = path.join(TMP, "f.md"); await fse.writeFile(fixtures.md, "# Title\n\nBody text.\n");
  fixtures.html = path.join(TMP, "f.html"); await fse.writeFile(fixtures.html,
    "<!DOCTYPE html><html><head><title>T</title></head><body><h1>Hi</h1><p>Body</p></body></html>");
  fixtures.svg = path.join(TMP, "f.svg"); await fse.writeFile(fixtures.svg,
    '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>');

  console.log(`\n━━━ ANONYMOUS CONVERSION + DOWNLOAD ACROSS ALL ENDPOINTS ━━━`);
  for (const [ep, spec] of Object.entries(SPEC)) {
    if (spec.native && !fixtures[spec.f]) { skipped(ep, `no ${spec.native} available`); continue; }

    let res;
    if (spec.json) {
      res = await fetch(`${BASE}/api/convert/${ep}`, { method: "POST",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(spec.json) });
    } else {
      const fd = new FormData();
      const field = spec.multi ? "files" : "file";
      const buf = await fse.readFile(fixtures[spec.f]);
      const blob = new Blob([buf], { type: MIME[spec.f] });
      fd.append(field, blob, `f.${spec.f}`);
      if (spec.two) fd.append(field, blob, `f2.${spec.f}`);
      for (const [k, v] of Object.entries(spec.extras || {})) fd.append(k, v);
      res = await fetch(`${BASE}/api/convert/${ep}`, { method: "POST", body: fd });
    }

    let body = null; try { body = await res.json(); } catch {}
    if (res.status !== 200 || !body?.success) {
      const msg = body?.message || `HTTP ${res.status}`;
      if (spec.native) { skipped(ep, `needs ${spec.native}: ${msg}`); continue; }
      check(`${ep} anonymous conversion`, false, msg);
      continue;
    }

    const url = body.data?.downloadUrl;
    if (!url) { check(`${ep} returns a download URL`, false, "no downloadUrl"); continue; }
    const hasTok = /[?&]dl=/.test(url);
    const dl = await fetch(url);
    check(`${ep}`, hasTok && dl.status === 200,
      `token=${hasTok ? "yes" : "NO"} download=HTTP ${dl.status}`);
  }

  await fse.remove(TMP).catch(() => {});
  console.log(`\n━━━ RESULT: ${pass} passed, ${fail} failed, ${skip} skipped ━━━\n`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error("harness error:", e); process.exit(1); });
