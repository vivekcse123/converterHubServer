"use strict";

/**
 * Behavioural checks for the public response cache (services/cache.service.js)
 * and its middleware guard (middleware/cache.middleware.js).
 *
 * Runs entirely in-process with no Redis and no database — the memory tier and
 * the guards are exactly what production exercises today, since the deployed
 * API has no Redis attached.
 *
 *   node scripts/check-cache.js
 */

process.env.REDIS_URL = process.env.REDIS_URL || "redis://127.0.0.1:1"; // unreachable on purpose

const assert = require("assert");
const express = require("express");
const http = require("http");

const cache = require("../src/services/cache.service");
const { cacheResponse } = require("../src/middleware/cache.middleware");

let passed = 0;
let failed = 0;

const check = (label, fn) => {
  try {
    const out = fn();
    if (out instanceof Promise) return out.then(
      () => { passed++; console.log(`PASS  ${label}`); },
      (err) => { failed++; console.log(`FAIL  ${label}\n        ${err.message}`); },
    );
    passed++;
    console.log(`PASS  ${label}`);
  } catch (err) {
    failed++;
    console.log(`FAIL  ${label}\n        ${err.message}`);
  }
  return Promise.resolve();
};

const get = (port, path, headers = {}) =>
  new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port, path, headers }, (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
      })
      .on("error", reject);
  });

(async () => {
  console.log("\n── cache.service: core behaviour ──────────────────────────────");

  cache.resetMemory();

  await check("a miss runs the producer, a hit does not", async () => {
    let runs = 0;
    const producer = async () => { runs++; return { n: runs }; };
    const a = await cache.wrap("k1", 60, producer);
    const b = await cache.wrap("k1", 60, producer);
    assert.strictEqual(runs, 1, `producer ran ${runs} times, expected 1`);
    assert.deepStrictEqual(a, b);
  });

  await check("a value expires after its TTL", async () => {
    let runs = 0;
    const producer = async () => { runs++; return runs; };
    await cache.wrap("k2", 0.05, producer);
    await new Promise((r) => setTimeout(r, 90));
    await cache.wrap("k2", 0.05, producer);
    assert.strictEqual(runs, 2, "expected the producer to run again after expiry");
  });

  await check("concurrent misses run the producer once (no stampede)", async () => {
    let runs = 0;
    const producer = async () => {
      runs++;
      await new Promise((r) => setTimeout(r, 30));
      return runs;
    };
    const results = await Promise.all(
      Array.from({ length: 10 }, () => cache.wrap("k3", 60, producer)),
    );
    assert.strictEqual(runs, 1, `producer ran ${runs} times under 10 concurrent misses`);
    assert.ok(results.every((r) => r === results[0]), "all callers should get the same value");
  });

  await check("a failing producer is not cached as a success", async () => {
    let runs = 0;
    const boom = async () => { runs++; throw new Error("upstream down"); };
    await assert.rejects(() => cache.wrap("k4", 60, boom));
    await assert.rejects(() => cache.wrap("k4", 60, boom));
    assert.strictEqual(runs, 2, "a rejected producer must be retried, not cached");
  });

  await check("invalidate() drops a key", async () => {
    let runs = 0;
    const producer = async () => { runs++; return runs; };
    await cache.wrap("k5", 60, producer);
    await cache.invalidate("k5");
    await cache.wrap("k5", 60, producer);
    assert.strictEqual(runs, 2);
  });

  await check("invalidate() drops a whole prefix", async () => {
    let runs = 0;
    const producer = async () => { runs++; return runs; };
    await cache.wrap("pre:a", 60, producer);
    await cache.wrap("pre:b", 60, producer);
    await cache.invalidate("pre:");
    await cache.wrap("pre:a", 60, producer);
    await cache.wrap("pre:b", 60, producer);
    assert.strictEqual(runs, 4, "both prefixed keys should have been dropped");
  });

  await check("works with Redis unreachable (graceful fallback)", async () => {
    // REDIS_URL points at a dead port; every call above already proved the
    // memory tier serves correctly without it.
    const stats = cache.stats();
    assert.ok(stats.total > 0, "expected recorded activity");
    assert.ok(stats.redisHits === 0, "no Redis hits expected when Redis is down");
  });

  await check("stats() reports hits, misses and a hit rate", () => {
    const s = cache.stats();
    assert.ok(typeof s.hits === "number" && typeof s.misses === "number");
    assert.ok(s.hitRate >= 0 && s.hitRate <= 1, `hitRate out of range: ${s.hitRate}`);
  });

  console.log("\n── cache.middleware: what may and may not be cached ───────────");

  cache.resetMemory();

  let handlerRuns = 0;
  const app = express();
  app.get(
    "/public",
    cacheResponse(60, () => "test:public"),
    (req, res) => {
      handlerRuns++;
      res.json({ ok: true, runs: handlerRuns });
    },
  );
  app.get(
    "/boom",
    cacheResponse(60, () => "test:boom"),
    (req, res) => {
      handlerRuns++;
      res.status(500).json({ ok: false });
    },
  );

  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const port = server.address().port;

  await check("an anonymous GET is cached and the handler runs once", async () => {
    handlerRuns = 0;
    const a = await get(port, "/public");
    const b = await get(port, "/public");
    assert.strictEqual(a.status, 200);
    assert.strictEqual(a.body, b.body, "cached body should be byte-identical");
    assert.strictEqual(handlerRuns, 1, `handler ran ${handlerRuns} times, expected 1`);
    assert.match(a.headers["cache-control"], /public, max-age=60/);
  });

  await check("a request with Authorization is never cached", async () => {
    handlerRuns = 0;
    const r1 = await get(port, "/public", { Authorization: "Bearer x" });
    const r2 = await get(port, "/public", { Authorization: "Bearer y" });
    assert.strictEqual(r1.headers["cache-control"], "private, no-store");
    assert.strictEqual(handlerRuns, 2, "each authenticated request must reach the handler");
    assert.ok(r2.status === 200);
  });

  await check("a request with a Cookie is never cached", async () => {
    handlerRuns = 0;
    const r = await get(port, "/public", { Cookie: "session=abc" });
    assert.strictEqual(r.headers["cache-control"], "private, no-store");
    assert.strictEqual(handlerRuns, 1);
  });

  await check("a non-200 response is not cached", async () => {
    handlerRuns = 0;
    const a = await get(port, "/boom");
    const b = await get(port, "/boom");
    assert.strictEqual(a.status, 500);
    assert.strictEqual(b.status, 500);
    assert.strictEqual(handlerRuns, 2, "a 500 must be re-run, never served from cache");
  });

  server.close();

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})();
