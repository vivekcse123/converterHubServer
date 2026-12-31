#!/usr/bin/env node
/**
 * Durable output storage (R2 driver) and the output ownership model.
 *
 * Runs the real app against an in-process S3-compatible server, so the r2
 * code path — streaming PUT, GET, HEAD, Range, DELETE, LIST sweep, presign —
 * is genuinely exercised without a Cloudflare account. Signatures are not
 * validated by the mock; everything else is real SDK traffic over HTTP.
 *
 * Ownership is checked against a stubbed ConversionHistory, because the only
 * Mongo this repo can reach is the production Atlas cluster and a test must
 * never touch it.
 *
 *   node scripts/check-output-storage.js
 */
const fs = require("fs");
const fse = require("fs-extra");
const path = require("path");
const http = require("http");
const jwt = require("jsonwebtoken");

const results = [];
const check = (n, pass, d = "") => { results.push({ n, pass, d });
  console.log(`  ${pass ? "[ ok ]" : "[FAIL]"} ${n}${d ? `   ${d}` : ""}`); };

// ── in-process S3-compatible object store ───────────────────────────────────
const objects = new Map();   // key -> { body: Buffer, type, lastModified }
let putBytesPeak = 0;

function mockS3() {
  return http.createServer((req, res) => {
    // path-style: /<bucket>/<key...>
    const url = new URL(req.url, "http://x");
    const parts = url.pathname.replace(/^\/+/, "").split("/");
    const bucket = parts.shift();
    const key = decodeURIComponent(parts.join("/"));

    if (req.method === "PUT") {
      const chunks = []; let n = 0;
      req.on("data", (c) => { chunks.push(c); n += c.length; putBytesPeak = Math.max(putBytesPeak, n); });
      req.on("end", () => {
        objects.set(key, {
          body: Buffer.concat(chunks),
          type: req.headers["content-type"] || "application/octet-stream",
          lastModified: new Date(),
        });
        res.writeHead(200, { ETag: '"mock"' }); res.end();
      });
      return;
    }
    if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") || "";
      const items = [...objects.entries()].filter(([k]) => k.startsWith(prefix));
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult><Name>${bucket}</Name><IsTruncated>false</IsTruncated>` +
        items.map(([k, v]) =>
          `<Contents><Key>${k}</Key><LastModified>${v.lastModified.toISOString()}</LastModified><Size>${v.body.length}</Size></Contents>`).join("") +
        `</ListBucketResult>`;
      res.writeHead(200, { "Content-Type": "application/xml" }); res.end(xml);
      return;
    }
    const obj = objects.get(key);
    if (req.method === "HEAD") {
      if (!obj) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { "Content-Length": obj.body.length, "Content-Type": obj.type }); return res.end();
    }
    if (req.method === "GET") {
      if (!obj) { res.writeHead(404, { "Content-Type": "application/xml" });
        return res.end("<Error><Code>NoSuchKey</Code></Error>"); }
      const range = req.headers.range;
      if (range) {
        const m = /bytes=(\d+)-(\d*)/.exec(range);
        const start = +m[1]; const end = m[2] ? +m[2] : obj.body.length - 1;
        const slice = obj.body.subarray(start, end + 1);
        res.writeHead(206, { "Content-Length": slice.length, "Content-Type": obj.type,
          "Content-Range": `bytes ${start}-${end}/${obj.body.length}` });
        return res.end(slice);
      }
      res.writeHead(200, { "Content-Length": obj.body.length, "Content-Type": obj.type });
      return res.end(obj.body);
    }
    if (req.method === "DELETE") { objects.delete(key); res.writeHead(204); return res.end(); }
    res.writeHead(400); res.end();
  });
}

function request(port, p, { method = "GET", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const t0 = process.hrtime.bigint();
    let ttfb = null, bytes = 0; const chunks = [];
    const r = http.request({ host: "127.0.0.1", port, path: p, method, headers }, (res) => {
      res.on("data", (c) => { if (ttfb === null) ttfb = Number(process.hrtime.bigint() - t0) / 1e6;
        bytes += c.length; if (bytes <= 2048) chunks.push(c); });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, bytes,
        head: Buffer.concat(chunks), ttfbMs: ttfb ?? Number(process.hrtime.bigint() - t0) / 1e6,
        totalMs: Number(process.hrtime.bigint() - t0) / 1e6 }));
    });
    r.on("error", reject); r.end();
  });
}

(async () => {
  const store = mockS3();
  await new Promise((r) => store.listen(0, "127.0.0.1", r));
  const storePort = store.address().port;

  process.env.JWT_SECRET = "storage-probe-secret";
  process.env.JWT_REFRESH_SECRET = "storage-probe-refresh";
  process.env.NODE_ENV = "test";
  process.env.STORAGE_DRIVER = "r2";
  process.env.STORAGE_BUCKET = "ch-outputs";
  process.env.STORAGE_ENDPOINT = `http://127.0.0.1:${storePort}`;
  process.env.STORAGE_ACCESS_KEY_ID = "probe";
  process.env.STORAGE_SECRET_ACCESS_KEY = "probe-secret";

  // Ownership source of truth, stubbed: production Atlas must not be touched.
  const owned = new Map();   // fileName -> userId
  const ConversionHistory = require("../src/models/ConversionHistory");
  ConversionHistory.exists = async (q) => {
    const f = q["outputFile.fileName"];
    return owned.get(f) === String(q.user) ? { _id: "x" } : null;
  };

  const storage = require("../src/services/storage.service");
  const { signDownloadToken } = require("../src/utils/downloadToken");
  const { OUTPUT_DIR } = require("../src/config/constants");
  const app = require("../src/app");
  const api = http.createServer(app);
  await new Promise((r) => api.listen(0, "127.0.0.1", r));
  const port = api.address().port;

  console.log(`\nobject store : http://127.0.0.1:${storePort} (in-process, S3-compatible)`);
  console.log(`app          : http://127.0.0.1:${port}   driver=${storage.DRIVER}\n`);

  await fse.ensureDir(OUTPUT_DIR);
  const BIG = "conv-9f2a1c-big.pdf";
  const bigPath = path.join(OUTPUT_DIR, BIG);
  const bigBuf = Buffer.alloc(25 * 1024 * 1024, 0x41);
  Buffer.from("%PDF-1.7\n").copy(bigBuf, 0);
  await fse.writeFile(bigPath, bigBuf);

  // ── upload ────────────────────────────────────────────────────────────────
  console.log("── Persisting an output ────────────────────");
  const t0 = Date.now();
  const put = await storage.putOutput(bigPath, BIG);
  const uploadMs = Date.now() - t0;

  check("25 MB output uploads successfully", put.stored === true, `key=${put.key} in ${uploadMs} ms`);
  check("object is in the bucket", objects.has(`outputs/${BIG}`));
  check("stored object is byte-exact (no aws-chunked framing written in)",
    objects.get(`outputs/${BIG}`)?.body.length === 25 * 1024 * 1024,
    `${objects.get(`outputs/${BIG}`)?.body.length} bytes`);
  check("stored content-type inferred from the extension",
    objects.get(`outputs/${BIG}`)?.type === "application/pdf", objects.get(`outputs/${BIG}`)?.type);
  check("local temp file removed only after confirmed upload", !fs.existsSync(bigPath));

  // Memory: a single RSS reading proves nothing here, because RSS counts
  // pages the allocator has not returned and garbage not yet collected. What
  // distinguishes streaming from buffering is how the cost SCALES: a buffered
  // upload grows with the file, a streamed one does not. Measured against a
  // sink that discards the body, since the mock above keeps objects resident.
  {
    const srv = http.createServer((rq, rs) => { rq.resume(); rq.on("end", () => { rs.writeHead(200); rs.end(); }); });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const prevEndpoint = process.env.STORAGE_ENDPOINT;
    process.env.STORAGE_ENDPOINT = `http://127.0.0.1:${srv.address().port}`;
    storage.__setClient(null);

    const growthFor = async (mb) => {
      const p = path.join(OUTPUT_DIR, `conv-mem-${mb}.bin`);
      await fse.writeFile(p, Buffer.alloc(mb * 1048576, 0x43));
      const before = process.memoryUsage().rss;
      await storage.putOutput(p, `conv-mem-${mb}.bin`);
      await fse.remove(p).catch(() => {});
      return (process.memoryUsage().rss - before) / 1048576;
    };
    const small = await growthFor(10);
    const large = await growthFor(100);
    check("upload streams: a 10x larger file does not cost 10x the memory",
      large < small + 40,
      `10 MB -> +${small.toFixed(1)} MB, 100 MB -> +${large.toFixed(1)} MB`);

    srv.close();
    process.env.STORAGE_ENDPOINT = prevEndpoint;
    storage.__setClient(null);
  }

  // ── survives a restart ────────────────────────────────────────────────────
  console.log("\n── Surviving a restart / redeploy ──────────");
  await fse.emptyDir(OUTPUT_DIR);               // what a Render redeploy does
  check("local output directory is now empty (simulated redeploy)",
    (await fse.readdir(OUTPUT_DIR)).filter(f => f !== ".gitkeep").length === 0);

  const dl = encodeURIComponent(signDownloadToken(BIG, {}, "Quarterly Report.pdf"));
  const after = await request(port, `/outputs/${BIG}?dl=${dl}`);
  check("download still works after the local disk was wiped", after.status === 200, `status=${after.status}`);
  check("full 25 MB is delivered", after.bytes === 25 * 1024 * 1024, `${(after.bytes / 1048576).toFixed(1)} MB`);
  check("signed filename preserved through object storage",
    /filename="Quarterly Report\.pdf"/.test(after.headers["content-disposition"] || ""),
    after.headers["content-disposition"]);
  check("content-type preserved", /application\/pdf/.test(after.headers["content-type"] || ""),
    after.headers["content-type"]);
  check("private, no-store preserved",
    /private/.test(after.headers["cache-control"] || "") && /no-store/.test(after.headers["cache-control"] || ""),
    after.headers["cache-control"]);
  console.log(`         TTFB ${after.ttfbMs.toFixed(1)} ms, total ${after.totalMs.toFixed(1)} ms`);

  // ── range ─────────────────────────────────────────────────────────────────
  console.log("\n── Range over object storage ───────────────");
  const rng = await request(port, `/outputs/${BIG}?dl=${dl}`, { headers: { Range: "bytes=0-1023" } });
  check("Range returns 206 from the bucket", rng.status === 206, `status=${rng.status}`);
  check("Range returns exactly the slice", rng.bytes === 1024, `${rng.bytes} bytes`);
  check("Content-Range present", !!rng.headers["content-range"], rng.headers["content-range"]);

  // ── HEAD (what the frontend probe uses) ──────────────────────────────────
  const hd = await request(port, `/outputs/${BIG}?dl=${dl}`, { method: "HEAD" });
  check("HEAD probe answers 200 without a body", hd.status === 200 && hd.bytes === 0,
    `status=${hd.status} bytes=${hd.bytes}`);

  // ── ownership ─────────────────────────────────────────────────────────────
  console.log("\n── Output ownership (the IDOR fix) ─────────");
  const OWNER = "507f1f77bcf86cd799439011";
  const OTHER = "507f1f77bcf86cd799439022";
  owned.set(BIG, OWNER);
  const jwtFor = (id) => jwt.sign({ id }, process.env.JWT_SECRET, { expiresIn: "1h" });

  const asOwner = await request(port, `/outputs/${BIG}?token=${jwtFor(OWNER)}`);
  check("owner can download with their JWT", asOwner.status === 200, `status=${asOwner.status}`);
  const asOther = await request(port, `/outputs/${BIG}?token=${jwtFor(OTHER)}`);
  check("another signed-in user is REFUSED (was previously allowed)",
    asOther.status === 401, `status=${asOther.status}`);
  check("refusal does not reveal that the file exists",
    !/exists|found|owner/i.test(asOther.head.toString()), asOther.head.toString().slice(0, 80));
  const guest = await request(port, `/outputs/${BIG}?dl=${dl}`);
  check("guest with the per-file token still downloads", guest.status === 200, `status=${guest.status}`);
  const noCred = await request(port, `/outputs/${BIG}`);
  check("no credential still refused", noCred.status === 401, `status=${noCred.status}`);

  // ── missing object ────────────────────────────────────────────────────────
  console.log("\n── Missing object ──────────────────────────");
  const goneTok = encodeURIComponent(signDownloadToken("conv-missing.pdf", {}, "Gone.pdf"));
  const gone = await request(port, `/outputs/conv-missing.pdf?dl=${goneTok}`);
  check("object absent from bucket and disk -> 404", gone.status === 404, `status=${gone.status}`);

  // ── backward compatibility ────────────────────────────────────────────────
  console.log("\n── Pre-migration files on local disk ───────");
  const LEGACY = "conv-legacy-on-disk.pdf";
  await fse.writeFile(path.join(OUTPUT_DIR, LEGACY), Buffer.alloc(4096, 0x42));
  const legacyTok = encodeURIComponent(signDownloadToken(LEGACY, {}, "Legacy.pdf"));
  const legacy = await request(port, `/outputs/${LEGACY}?dl=${legacyTok}`);
  check("file converted before the migration still downloads from disk",
    legacy.status === 200 && legacy.bytes === 4096, `status=${legacy.status} bytes=${legacy.bytes}`);

  // ── lifecycle sweep ───────────────────────────────────────────────────────
  console.log("\n── Retention sweep ─────────────────────────");
  objects.set("outputs/conv-ancient.pdf",
    { body: Buffer.alloc(16), type: "application/pdf", lastModified: new Date(Date.now() - 48 * 3600 * 1000) });
  const before = objects.size;
  const swept = await storage.sweepExpiredOutputs();
  check("expired object removed", !objects.has("outputs/conv-ancient.pdf"), JSON.stringify(swept));
  check("fresh object kept", objects.has(`outputs/${BIG}`), `${before} -> ${objects.size} objects`);

  // ── presigned delivery mode ───────────────────────────────────────────────
  console.log("\n── Presigned URL (redirect mode) ───────────");
  const signed = await storage.presignOutput(BIG, "Quarterly Report.pdf");
  check("presigned URL is generated", /X-Amz-Signature=/.test(signed));
  check("presigned URL pins the saved filename",
    /response-content-disposition=/i.test(signed), signed.slice(0, 60) + "…");
  check("presigned URL does not leak the bucket credentials",
    !signed.includes(process.env.STORAGE_SECRET_ACCESS_KEY));

  api.close(); store.close();
  await fse.remove(path.join(OUTPUT_DIR, LEGACY)).catch(() => {});

  const bad = results.filter(r => !r.pass);
  console.log(`\n${"=".repeat(64)}\n  ${results.length - bad.length}/${results.length} checks passed`);
  bad.forEach(b => console.log(`  FAILED  ${b.n}  ${b.d}`));
  console.log(`${"=".repeat(64)}`);
  process.exit(bad.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
