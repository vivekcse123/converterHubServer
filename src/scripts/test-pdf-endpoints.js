"use strict";
/**
 * HTTP-level verification for the previously-flaky text-extraction endpoints.
 * Covers: cold start (first request after boot), valid, invalid, large and
 * concurrent inputs. Usage: node src/scripts/test-pdf-endpoints.js <pdf> [base]
 */
require("dotenv").config();
const fse = require("fs-extra");

const SAMPLE = process.argv[2];
const BASE = process.argv[3] || "http://localhost:3000";
const TOOLS = ["pdf-to-txt", "pdf-to-markdown", "pdf-to-xml", "pdf-to-json", "pdf-to-csv"];

let pass = 0, fail = 0;
const check = (n, ok, d = "") => { console.log(`${ok ? "  PASS" : "  FAIL"}  ${n}${d ? "  — " + d : ""}`); ok ? pass++ : fail++; };

const post = async (tool, buf, name = "s.pdf", type = "application/pdf") => {
  const fd = new FormData();
  fd.append("file", new Blob([buf], { type }), name);
  const r = await fetch(`${BASE}/api/convert/${tool}`, { method: "POST", body: fd });
  let body = null;
  try { body = await r.json(); } catch { /* non-json */ }
  return { status: r.status, body };
};

(async () => {
  const buf = await fse.readFile(SAMPLE);

  console.log("\n━━━ COLD START (first request to each endpoint after boot) ━━━");
  for (const t of TOOLS) {
    const r = await post(t, buf);
    check(`${t} cold request succeeds`, r.status === 200 && r.body?.success === true,
      r.body?.message || `HTTP ${r.status}`);
  }

  console.log("\n━━━ VALID INPUT, REPEATED (8x sequential each) ━━━");
  for (const t of TOOLS) {
    let ok = 0; const msgs = new Set();
    for (let i = 0; i < 8; i++) {
      const r = await post(t, buf);
      if (r.status === 200 && r.body?.success) ok++; else msgs.add(r.body?.message || `HTTP ${r.status}`);
    }
    check(`${t} 8/8 sequential`, ok === 8, ok === 8 ? "" : `${ok}/8 — ${[...msgs].join("; ")}`);
  }

  console.log("\n━━━ CONCURRENT (8x parallel each) ━━━");
  for (const t of TOOLS) {
    const rs = await Promise.all(Array.from({ length: 8 }, () => post(t, buf)));
    const ok = rs.filter(r => r.status === 200 && r.body?.success).length;
    const msgs = new Set(rs.filter(r => !(r.status === 200 && r.body?.success)).map(r => r.body?.message || `HTTP ${r.status}`));
    check(`${t} 8/8 concurrent`, ok === 8, ok === 8 ? "" : `${ok}/8 — ${[...msgs].join("; ")}`);
  }

  console.log("\n━━━ MIXED CONCURRENT (all five at once, 3x) ━━━");
  const mixed = await Promise.all(TOOLS.flatMap(t => Array.from({ length: 3 }, () => post(t, buf).then(r => ({ t, r })))));
  const bad = mixed.filter(({ r }) => !(r.status === 200 && r.body?.success));
  check(`all ${mixed.length} mixed-concurrent requests succeed`, bad.length === 0,
    bad.length ? bad.map(b => `${b.t}:${b.r.body?.message}`).join("; ") : "");

  console.log("\n━━━ INVALID INPUT (must fail cleanly, not 500) ━━━");
  const garbage = Buffer.from("this is definitely not a pdf at all");
  for (const t of TOOLS) {
    const r = await post(t, garbage);
    check(`${t} rejects garbage with 4xx`, r.status >= 400 && r.status < 500,
      `HTTP ${r.status} — ${r.body?.message}`);
  }
  const truncated = buf.subarray(0, Math.floor(buf.length / 2));
  const rt = await post("pdf-to-txt", truncated);
  check("truncated PDF rejected with 4xx", rt.status >= 400 && rt.status < 500,
    `HTTP ${rt.status} — ${rt.body?.message}`);
  const empty = await post("pdf-to-txt", Buffer.alloc(0));
  check("empty file rejected with 4xx", empty.status >= 400 && empty.status < 500,
    `HTTP ${empty.status} — ${empty.body?.message}`);

  console.log("\n━━━ LARGE INPUT ━━━");
  // A genuinely large, valid PDF: many pages of real text.
  const PDFKit = require("pdfkit");
  const doc = new PDFKit({ autoFirstPage: false });
  const chunks = [];
  doc.on("data", (c) => chunks.push(c));
  for (let p = 0; p < 120; p++) {
    doc.addPage();
    doc.fontSize(16).text(`Page ${p + 1} heading`);
    doc.fontSize(10);
    for (let i = 0; i < 18; i++) {
      doc.text(`Line ${i} of page ${p + 1}: ` +
        "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor. ".repeat(3));
    }
  }
  const bigBuf = await new Promise((r) => { doc.on("end", () => r(Buffer.concat(chunks))); doc.end(); });
  console.log(`  (generated ${(bigBuf.length / 1024).toFixed(0)} KB / 120-page PDF)`);
  for (const t of TOOLS) {
    const started = Date.now();
    const r = await post(t, bigBuf, "large.pdf");
    check(`${t} handles 120-page PDF`, r.status === 200 && r.body?.success,
      `${Date.now() - started}ms ${r.body?.message || "HTTP " + r.status}`);
  }

  console.log(`\n━━━ RESULT: ${pass} passed, ${fail} failed ━━━\n`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error("harness error:", e); process.exit(1); });
