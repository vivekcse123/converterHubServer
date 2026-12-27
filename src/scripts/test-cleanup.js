"use strict";
/** Verifies temp-upload cleanup after conversion and retention-based purging. */
require("dotenv").config();
const fse = require("fs-extra");
const path = require("path");
const { UPLOAD_DIR, OUTPUT_DIR, FILE_EXPIRY_HOURS } = require("../config/constants");
const { cleanDirectory } = require("../utils/fileCleanup");

const BASE = process.argv[3] || "http://localhost:3000";
let pass = 0, fail = 0;
const check = (n, ok, d = "") => { console.log(`${ok ? "  PASS" : "  FAIL"}  ${n}${d ? "  — " + d : ""}`); ok ? pass++ : fail++; };
const countFiles = async (dir) =>
  (await fse.readdir(dir)).filter((f) => f !== ".gitkeep" && f !== "temp").length;

(async () => {
  const buf = await fse.readFile(process.argv[2]);

  console.log("\n━━━ TEMP UPLOAD CLEANUP AFTER CONVERSION ━━━");
  const before = await countFiles(UPLOAD_DIR);
  const fd = new FormData();
  fd.append("file", new Blob([buf], { type: "application/pdf" }), "cleanup.pdf");
  const r = await (await fetch(`${BASE}/api/convert/pdf-to-txt`, { method: "POST", body: fd })).json();
  check("conversion succeeded", r.success === true, r.message);
  await new Promise((s) => setTimeout(s, 1500)); // cleanup is fire-and-forget
  const after = await countFiles(UPLOAD_DIR);
  check("uploaded input file removed after conversion", after <= before, `uploads ${before} → ${after}`);

  const outName = r.data?.downloadUrl?.split("/outputs/")[1]?.split("?")[0];
  check("output file exists on disk", !!outName && await fse.pathExists(path.join(OUTPUT_DIR, outName)));

  console.log("\n━━━ RETENTION PURGE ━━━");
  console.log(`  (retention window: ${FILE_EXPIRY_HOURS}h)`);
  // Plant a file with an mtime older than the window and confirm it is purged,
  // while a fresh file in the same directory survives.
  const stale = path.join(OUTPUT_DIR, `cleanup-test-stale-${Date.now()}.txt`);
  const fresh = path.join(OUTPUT_DIR, `cleanup-test-fresh-${Date.now()}.txt`);
  await fse.writeFile(stale, "stale");
  await fse.writeFile(fresh, "fresh");
  const old = new Date(Date.now() - (FILE_EXPIRY_HOURS * 60 * 60 * 1000 + 60_000));
  await fse.utimes(stale, old, old);

  await cleanDirectory(OUTPUT_DIR);
  check("file older than retention window is purged", !(await fse.pathExists(stale)));
  check("fresh file survives the purge", await fse.pathExists(fresh));
  check("the conversion's own output survived", !!outName && await fse.pathExists(path.join(OUTPUT_DIR, outName)));
  await fse.remove(fresh).catch(() => {});

  console.log("\n━━━ TOKEN LIFETIME vs FILE LIFETIME ━━━");
  const { signDownloadToken } = require("../utils/downloadToken");
  const jwtLib = require("jsonwebtoken");
  const decoded = jwtLib.decode(signDownloadToken("x.txt"));
  const ttlHours = (decoded.exp - decoded.iat) / 3600;
  check("download token never outlives the file retention window",
    ttlHours <= FILE_EXPIRY_HOURS, `token ${ttlHours}h vs retention ${FILE_EXPIRY_HOURS}h`);

  console.log(`\n━━━ RESULT: ${pass} passed, ${fail} failed ━━━\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error("harness error:", e); process.exit(1); });
