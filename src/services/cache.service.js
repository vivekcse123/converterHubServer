"use strict";

/**
 * Read-through cache for public, non-user-specific API responses.
 *
 * Two backends, picked at call time:
 *   - Redis, when it is actually reachable (shared across instances);
 *   - otherwise a bounded in-process Map.
 *
 * The in-process tier is not a token fallback. REDIS_URL defaults to
 * redis://localhost:6379 and the deployed API runs on a single Render
 * instance with no Redis attached, so in practice the memory tier is the one
 * doing the work today — a Redis-only cache would have been a no-op in
 * production. If Redis is later provisioned, the same call sites start using
 * it with no code change.
 *
 * Guarantees:
 *   - never throws: any backend error degrades to calling the producer;
 *   - single-flight: concurrent misses for one key run the producer once, so
 *     an expired hot key can't stampede the database;
 *   - hit/miss/error counters for verification, via stats().
 *
 * This is only ever used for responses that are identical for every caller.
 * Authenticated, entitlement and payment responses must not pass through it —
 * cacheResponse() in middleware/cache.middleware.js enforces that at the edge.
 */

const { getRedisConnection, isRedisAvailable } = require("../config/redis");
const logger = require("../utils/logger");

const PREFIX = "apicache:";
const MAX_MEMORY_ENTRIES = 500;

/** key -> { value, expiresAt } */
const memory = new Map();
/** key -> Promise, so concurrent misses share one producer run. */
const inFlight = new Map();

const metrics = {
  hits: 0,
  misses: 0,
  errors: 0,
  redisHits: 0,
  memoryHits: 0,
  singleFlightJoins: 0,
};

const memoryGet = (key) => {
  const entry = memory.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    memory.delete(key);
    return undefined;
  }
  return entry.value;
};

const memorySet = (key, value, ttlSec) => {
  // Drop expired entries first, then the oldest, so the map stays bounded.
  if (memory.size >= MAX_MEMORY_ENTRIES) {
    const now = Date.now();
    for (const [k, v] of memory) if (v.expiresAt <= now) memory.delete(k);
    while (memory.size >= MAX_MEMORY_ENTRIES) {
      const oldest = memory.keys().next();
      if (oldest.done) break;
      memory.delete(oldest.value);
    }
  }
  memory.set(key, { value, expiresAt: Date.now() + ttlSec * 1000 });
};

/**
 * Returns the cached value for `key`, or runs `producer()` and caches it.
 *
 * @param {string}   key       cache key, unique per distinct response
 * @param {number}   ttlSec    seconds to retain the value
 * @param {Function} producer  async function producing a JSON-serialisable value
 */
const wrap = async (key, ttlSec, producer) => {
  const fullKey = PREFIX + key;

  // 1. Memory tier — always checked first; it is strictly cheaper than Redis.
  const local = memoryGet(fullKey);
  if (local !== undefined) {
    metrics.hits++;
    metrics.memoryHits++;
    return local;
  }

  // 2. Redis tier, when available.
  let redisReady = false;
  try {
    redisReady = await isRedisAvailable();
    if (redisReady) {
      const raw = await getRedisConnection().get(fullKey);
      if (raw != null) {
        const value = JSON.parse(raw);
        // Mirror into memory so repeat hits on this instance skip the round-trip.
        memorySet(fullKey, value, ttlSec);
        metrics.hits++;
        metrics.redisHits++;
        return value;
      }
    }
  } catch (err) {
    metrics.errors++;
    logger.warn(`Cache read failed for ${key}: ${err.message}`);
  }

  metrics.misses++;

  // 3. Miss — single-flight so a hot expired key runs the producer once.
  const existing = inFlight.get(fullKey);
  if (existing) {
    metrics.singleFlightJoins++;
    return existing;
  }

  const run = (async () => {
    const value = await producer();
    memorySet(fullKey, value, ttlSec);
    if (redisReady) {
      try {
        await getRedisConnection().set(fullKey, JSON.stringify(value), "EX", ttlSec);
      } catch (err) {
        metrics.errors++;
        logger.warn(`Cache write failed for ${key}: ${err.message}`);
      }
    }
    return value;
  })().finally(() => inFlight.delete(fullKey));

  inFlight.set(fullKey, run);
  return run;
};

/** Drops one key, or every key under a prefix. Call after the data changes. */
const invalidate = async (keyOrPrefix) => {
  const full = PREFIX + keyOrPrefix;
  for (const k of [...memory.keys()]) {
    if (k === full || k.startsWith(full)) memory.delete(k);
  }
  try {
    if (!(await isRedisAvailable())) return;
    const client = getRedisConnection();
    const exact = await client.del(full);
    if (exact) return;
    // Prefix sweep. SCAN rather than KEYS so a large keyspace is never blocked.
    let cursor = "0";
    do {
      const [next, found] = await client.scan(cursor, "MATCH", `${full}*`, "COUNT", 100);
      cursor = next;
      if (found.length) await client.del(...found);
    } while (cursor !== "0");
  } catch (err) {
    metrics.errors++;
    logger.warn(`Cache invalidate failed for ${keyOrPrefix}: ${err.message}`);
  }
};

const stats = () => {
  const total = metrics.hits + metrics.misses;
  return {
    ...metrics,
    total,
    hitRate: total ? +(metrics.hits / total).toFixed(3) : 0,
    memoryEntries: memory.size,
  };
};

/** Test/ops helper — drops everything held in this process. */
const resetMemory = () => {
  memory.clear();
  inFlight.clear();
};

module.exports = { wrap, invalidate, stats, resetMemory };
