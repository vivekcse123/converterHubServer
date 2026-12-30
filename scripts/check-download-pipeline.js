#!/usr/bin/env node
/**
 * /outputs download pipeline — headers, streaming, Range, security, timing.
 *
 * Boots the real `src/app.js` (which connects to no database and starts no
 * cron) against a scratch output directory, so this measures the production
 * download path without touching production data.
 *
 *   node scripts/check-download-pipeline.js
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || "pipeline-probe-secret";
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || "pipeline-probe-refresh";
process.env.NODE_ENV = "test";

const fs = require("fs");
const path = require("path");
const http = require("http");
const { signDownloadToken } = require("../src/utils/downloadToken");

const OUT_DIR = path.join(__dirname, "..", "outputs");
const results = [];
const check = (name, pass, detail = "") => {
  results.push({ name, pass, detail });
  console.log(`  ${pass ? "[ ok ]" : "[FAIL]"} ${name}${detail ? `   ${detail}` : ""}`);
};

const FIXTURES = [
  { name: "probe-small.pdf", bytes: 48 * 1024,        type: "application/pdf" },
  { name: "probe-large.pdf", bytes: 25 * 1024 * 1024, type: "application/pdf" },
  { name: "probe-image.png", bytes: 512 * 1024,       type: "image/png" },
  { name: "probe-bundle.zip", bytes: 8 * 1024 * 1024, type: "application/zip" },
  { name: "probe-doc.docx",  bytes: 256 * 1024,
    type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
];

function makeFixtures() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  for (const f of FIXTURES) {
    const p = path.join(OUT_DIR, f.name);
    const buf = Buffer.alloc(f.bytes, 0x41);
    if (f.name.endsWith(".pdf")) Buffer.from("%PDF-1.7\n").copy(buf, 0);
    if (f.name.endsWith(".zip")) Buffer.from("PK\u0003\u0004").copy(buf, 0);
    if (f.name.endsWith(".png")) Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]).copy(buf, 0);
    fs.writeFileSync(p, buf);
  }
}
function removeFixtures() {
  for (const f of FIXTURES) { try { fs.unlinkSync(path.join(OUT_DIR, f.name)); } catch {} }
}

/** Single request; returns status, headers, timing and byte count. */
function get(port, pathname, { headers = {}, method = "GET" } = {}) {
  return new Promise((resolve, reject) => {
    const t0 = process.hrtime.bigint();
    let ttfb = null, bytes = 0;
    const req = http.request({ host: "127.0.0.1", port, path: pathname, method, headers }, (res) => {
      res.on("data", (c) => {
        if (ttfb === null) ttfb = Number(process.hrtime.bigint() - t0) / 1e6;
        bytes += c.length;
      });
      res.on("end", () => {
        const total = Number(process.hrtime.bigint() - t0) / 1e6;
        resolve({ status: res.statusCode, headers: res.headers, bytes,
          ttfbMs: ttfb === null ? total : ttfb, totalMs: total });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

(async () => {
  makeFixtures();
  const app = require("../src/app");
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  console.log(`\nprobing the real app on 127.0.0.1:${port}\n`);

  const tok = (f) => encodeURIComponent(signDownloadToken(f));

  // ── headers ──────────────────────────────────────────────────────────────
  console.log("── Response headers ────────────────────────");
  const small = await get(port, `/outputs/probe-small.pdf?dl=${tok("probe-small.pdf")}`);
  check("authorized download returns 200", small.status === 200, `status=${small.status}`);
  check("Content-Disposition is attachment", /^attachment/i.test(small.headers["content-disposition"] || ""),
    small.headers["content-disposition"]);
  check("Content-Length is set", !!small.headers["content-length"], `${small.headers["content-length"]} bytes`);
  check("Cache-Control is private/no-store",
    /private/.test(small.headers["cache-control"] || "") && /no-store/.test(small.headers["cache-control"] || ""),
    small.headers["cache-control"]);
  check("X-Content-Type-Options: nosniff", small.headers["x-content-type-options"] === "nosniff");
  check("Accept-Ranges: bytes (resumable)", small.headers["accept-ranges"] === "bytes",
    small.headers["accept-ranges"] || "absent");
  check("PDF served as application/pdf", /application\/pdf/.test(small.headers["content-type"] || ""),
    small.headers["content-type"]);

  // filename in Content-Disposition
  const cd = small.headers["content-disposition"] || "";
  const fnMatch = cd.match(/filename="?([^"]+)"?/);
  check("Content-Disposition carries a filename", !!fnMatch, fnMatch ? fnMatch[1] : "none");

  // ── MIME per type ────────────────────────────────────────────────────────
  console.log("\n── Content-Type by format ──────────────────");
  for (const f of FIXTURES.slice(1)) {
    const r = await get(port, `/outputs/${f.name}?dl=${tok(f.name)}`);
    const ct = (r.headers["content-type"] || "").split(";")[0];
    check(`${f.name} -> ${ct || "none"}`, ct === f.type, ct === f.type ? "" : `expected ${f.type}`);
  }

  // ── Range ────────────────────────────────────────────────────────────────
  console.log("\n── Range / resumability ────────────────────");
  const rng = await get(port, `/outputs/probe-large.pdf?dl=${tok("probe-large.pdf")}`,
    { headers: { Range: "bytes=0-1023" } });
  check("Range request returns 206", rng.status === 206, `status=${rng.status}`);
  check("Range returns exactly the requested slice", rng.bytes === 1024, `${rng.bytes} bytes`);
  check("Content-Range present", !!rng.headers["content-range"], rng.headers["content-range"]);

  // ── streaming vs buffering (timing) ──────────────────────────────────────
  console.log("\n── Transfer timing (loopback) ──────────────");
  const big = await get(port, `/outputs/probe-large.pdf?dl=${tok("probe-large.pdf")}`);
  const mb = big.bytes / 1048576;
  check("large file transfers completely", big.bytes === 25 * 1024 * 1024, `${mb.toFixed(1)} MB`);
  console.log(`         TTFB ${big.ttfbMs.toFixed(1)} ms, total ${big.totalMs.toFixed(1)} ms, ${(mb / (big.totalMs / 1000)).toFixed(0)} MB/s`);
  check("TTFB stays low (streamed, not buffered into memory)", big.ttfbMs < 150,
    `${big.ttfbMs.toFixed(1)} ms for a 25 MB file`);

  const rssBefore = process.memoryUsage().rss;
  await Promise.all([1,2,3,4].map(() => get(port, `/outputs/probe-large.pdf?dl=${tok("probe-large.pdf")}`)));
  const rssAfter = process.memoryUsage().rss;
  const growthMb = (rssAfter - rssBefore) / 1048576;
  check("4 concurrent 25 MB downloads do not balloon RSS", growthMb < 60, `RSS +${growthMb.toFixed(1)} MB`);

  // ── security ─────────────────────────────────────────────────────────────
  console.log("\n── Security ────────────────────────────────");
  const noTok = await get(port, "/outputs/probe-small.pdf");
  check("no credential -> 401", noTok.status === 401, `status=${noTok.status}`);
  const wrongFile = await get(port, `/outputs/probe-image.png?dl=${tok("probe-small.pdf")}`);
  check("token for another file -> 401 (no cross-file access)", wrongFile.status === 401, `status=${wrongFile.status}`);
  for (const t of ["/outputs/../package.json", "/outputs/..%2Fpackage.json", "/outputs/%2e%2e/package.json",
                   "/outputs/sub/dir.pdf", "/outputs/%00.pdf"]) {
    const r = await get(port, `${t}?dl=${tok("probe-small.pdf")}`);
    check(`traversal blocked: ${t}`, r.status !== 200, `status=${r.status}`);
  }
  const missing = await get(port, `/outputs/does-not-exist.pdf?dl=${tok("does-not-exist.pdf")}`);
  check("missing file -> 404 (not 200, not a hang)", missing.status === 404, `status=${missing.status}`);
  const leaks = JSON.stringify(missing.headers) + String(missing.bytes);
  check("404 does not leak a filesystem path", !/\/Users\/|\/home\/|\/var\/www/.test(leaks));

  // ── signed download name ─────────────────────────────────────────────────
  console.log("\n── Signed Content-Disposition name ─────────");
  const named = signDownloadToken("probe-small.pdf", {}, "Quarterly Report.pdf");
  const nr = await get(port, `/outputs/probe-small.pdf?dl=${encodeURIComponent(named)}`);
  check("signed name reaches Content-Disposition",
    /filename="Quarterly Report\.pdf"/.test(nr.headers["content-disposition"] || ""),
    nr.headers["content-disposition"]);
  check("RFC 5987 form present for non-ASCII clients",
    /filename\*=UTF-8''/.test(nr.headers["content-disposition"] || ""));

  const uni = signDownloadToken("probe-small.pdf", {}, "Rapport Trimestriel \u2014 Q4.pdf");
  const ur = await get(port, `/outputs/probe-small.pdf?dl=${encodeURIComponent(uni)}`);
  check("non-ASCII name is percent-encoded, header stays valid",
    /filename\*=UTF-8''Rapport%20Trimestriel/.test(ur.headers["content-disposition"] || ""),
    ur.headers["content-disposition"]);

  // a signed name is still untrusted input: it must not be able to inject
  const evil = signDownloadToken("probe-small.pdf", {},
    'x.pdf"\r\nSet-Cookie: pwned=1\r\nX-Injected: yes');
  const er = await get(port, `/outputs/probe-small.pdf?dl=${encodeURIComponent(evil)}`);
  check("CRLF in the name cannot inject a header",
    !er.headers["set-cookie"] && !er.headers["x-injected"] && er.status === 200,
    `status=${er.status} cd=${er.headers["content-disposition"]}`);
  const trav = signDownloadToken("probe-small.pdf", {}, "../../etc/passwd");
  const tr = await get(port, `/outputs/probe-small.pdf?dl=${encodeURIComponent(trav)}`);
  check("path separators stripped from the saved name",
    !/\.\.\//.test(tr.headers["content-disposition"] || ""), tr.headers["content-disposition"]);

  // tokens minted before this change carry no name and must still work
  const legacy = signDownloadToken("probe-small.pdf");
  const lr = await get(port, `/outputs/probe-small.pdf?dl=${encodeURIComponent(legacy)}`);
  check("legacy token (no name) still downloads, falls back to on-disk name",
    lr.status === 200 && /filename="probe-small\.pdf"/.test(lr.headers["content-disposition"] || ""),
    `status=${lr.status} cd=${lr.headers["content-disposition"]}`);

  // expired token
  const jwt = require("jsonwebtoken");
  const crypto = require("crypto");
  const sec = crypto.createHmac("sha256", process.env.JWT_SECRET)
    .update("apnaconverter:download-token:v1").digest("hex");
  const expired = jwt.sign({ typ: "dl", f: "probe-small.pdf" }, sec, { expiresIn: -10 });
  const exp = await get(port, `/outputs/probe-small.pdf?dl=${encodeURIComponent(expired)}`);
  check("expired token -> 401", exp.status === 401, `status=${exp.status}`);

  server.close();
  removeFixtures();
  const bad = results.filter(r => !r.pass);
  console.log(`\n${"=".repeat(62)}\n  ${results.length - bad.length}/${results.length} checks passed`);
  bad.forEach(b => console.log(`  FAILED  ${b.name}  ${b.detail}`));
  console.log(`${"=".repeat(62)}`);
  process.exit(bad.length ? 1 : 0);
})().catch(e => { console.error(e); removeFixtures(); process.exit(1); });
