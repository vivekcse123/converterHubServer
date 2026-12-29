"use strict";
/**
 * Reproduction harness for the intermittent "corrupted or invalid" failures on
 * pdf-to-txt / pdf-to-markdown / pdf-to-xml. Calls the services directly so the
 * raw parser error is visible instead of the error-middleware's mapped message.
 *
 * Usage: node src/scripts/repro-pdf-flake.js <sample.pdf> [iterations]
 */
require("dotenv").config();
const fse = require("fs-extra");
const path = require("path");
const ext = require("../services/extended-converters.service");

const SAMPLE = process.argv[2];
const N = parseInt(process.argv[3], 10) || 8;

const FNS = {
  "pdf-to-txt": ext.pdfToTxt,
  "pdf-to-markdown": ext.pdfToMarkdown,
  "pdf-to-xml": ext.pdfToXml,
  "pdf-to-json": ext.pdfToJson,
  "pdf-to-csv": ext.pdfToCsv,
};

(async () => {
  if (!SAMPLE || !(await fse.pathExists(SAMPLE))) {
    console.error("give me a real pdf path"); process.exit(1);
  }
  const tmpDir = path.join(__dirname, "..", "..", "uploads");
  await fse.ensureDir(tmpDir);

  console.log(`\n=== SEQUENTIAL (${N} each) ===`);
  for (const [name, fn] of Object.entries(FNS)) {
    const res = { ok: 0, fail: 0, errs: new Set() };
    for (let i = 0; i < N; i++) {
      // fresh copy per call, exactly as multer would produce
      const p = path.join(tmpDir, `repro-${name}-${i}-${Date.now()}.pdf`);
      await fse.copy(SAMPLE, p);
      try { await fn(p); res.ok++; }
      catch (e) { res.fail++; res.errs.add(e.message.split("\n")[0].slice(0, 110)); }
      finally { await fse.remove(p).catch(() => {}); }
    }
    console.log(`${name.padEnd(18)} ok=${res.ok} fail=${res.fail}` +
      (res.errs.size ? `\n    ${[...res.errs].join("\n    ")}` : ""));
  }

  console.log(`\n=== CONCURRENT (${N} in parallel, per tool) ===`);
  for (const [name, fn] of Object.entries(FNS)) {
    const paths = [];
    for (let i = 0; i < N; i++) {
      const p = path.join(tmpDir, `repro-c-${name}-${i}-${Date.now()}.pdf`);
      await fse.copy(SAMPLE, p); paths.push(p);
    }
    const out = await Promise.allSettled(paths.map((p) => fn(p)));
    const errs = new Set(out.filter(o => o.status === "rejected")
      .map(o => o.reason.message.split("\n")[0].slice(0, 110)));
    console.log(`${name.padEnd(18)} ok=${out.filter(o=>o.status==="fulfilled").length} fail=${out.filter(o=>o.status==="rejected").length}` +
      (errs.size ? `\n    ${[...errs].join("\n    ")}` : ""));
    await Promise.all(paths.map(p => fse.remove(p).catch(() => {})));
  }

  console.log("\n=== MIXED CONCURRENT (all tools at once) ===");
  const jobs = [];
  for (const [name, fn] of Object.entries(FNS)) {
    for (let i = 0; i < 3; i++) {
      const p = path.join(tmpDir, `repro-m-${name}-${i}-${Date.now()}.pdf`);
      await fse.copy(SAMPLE, p);
      jobs.push({ name, run: () => fn(p), p });
    }
  }
  const results = await Promise.allSettled(jobs.map(j => j.run()));
  const byTool = {};
  results.forEach((r, i) => {
    const n = jobs[i].name;
    byTool[n] = byTool[n] || { ok: 0, fail: 0, errs: new Set() };
    if (r.status === "fulfilled") byTool[n].ok++;
    else { byTool[n].fail++; byTool[n].errs.add(r.reason.message.split("\n")[0].slice(0, 110)); }
  });
  Object.entries(byTool).forEach(([n, v]) =>
    console.log(`${n.padEnd(18)} ok=${v.ok} fail=${v.fail}` + (v.errs.size ? `\n    ${[...v.errs].join("\n    ")}` : "")));
  await Promise.all(jobs.map(j => fse.remove(j.p).catch(() => {})));
  process.exit(0);
})();
