"use strict";

/**
 * An `express-rate-limit` store backed by the Redis connection this project
 * already uses for BullMQ — no additional dependency.
 *
 * Why this exists: the default memory store counts per process. With more than
 * one instance (or a restart) each process keeps its own tally, so the real
 * limit is `max × instances` and it resets on every deploy. Behind a shared
 * NAT the opposite happens — many users share one counter. Redis gives all
 * instances one shared window.
 *
 * Redis stays strictly optional, exactly as it is for the queue. When it is not
 * reachable this store transparently delegates to express-rate-limit's own
 * MemoryStore, so behaviour is unchanged from today rather than broken.
 *
 * Failure policy: if Redis is reachable at startup but a single command fails
 * later, that request is allowed through rather than rejected. For a free
 * conversion service, a brief lapse in throttling is a smaller harm than
 * locking every visitor out of a working tool because the cache blipped — and
 * the authorization checks on /outputs do not depend on this at all.
 */

const { MemoryStore } = require("express-rate-limit");
const { getRedisConnection, isRedisAvailable } = require("../config/redis");
const logger = require("../utils/logger");

class RedisRateLimitStore {
  /** @param {{ prefix?: string }} [opts] */
  constructor(opts = {}) {
    this.prefix = opts.prefix || "rl:";
    this.windowMs = 60_000;
    this.fallback = new MemoryStore();
    this.useRedis = false;
    this.localKeys = true; // express-rate-limit v7: keys are not IP-scoped by the store
  }

  init(options) {
    this.windowMs = options.windowMs;
    this.fallback.init(options);
    // Probe once, asynchronously — construction must stay synchronous because
    // limiters are built at module load, before any await is possible.
    isRedisAvailable()
      .then((up) => {
        this.useRedis = up;
        if (up) logger.info(`Rate limiting: using shared Redis store (${this.prefix})`);
        else logger.warn(`Rate limiting: Redis unavailable — using per-process memory store (${this.prefix})`);
      })
      .catch(() => { this.useRedis = false; });
  }

  _key(key) {
    return `${this.prefix}${key}`;
  }

  async increment(key) {
    if (!this.useRedis) return this.fallback.increment(key);
    try {
      const redisKey = this._key(key);
      const client = getRedisConnection();
      // Fixed window, matching MemoryStore's semantics: first hit in a window
      // sets the TTL, subsequent hits only increment.
      const [[, hits], [, ttlMs]] = await client
        .multi()
        .incr(redisKey)
        .pttl(redisKey)
        .exec();

      let resetMs = ttlMs;
      if (ttlMs === -1 || ttlMs === -2) {
        // No TTL yet (first hit, or key expired between INCR and PTTL).
        await client.pexpire(redisKey, this.windowMs);
        resetMs = this.windowMs;
      }
      return {
        totalHits: Number(hits),
        resetTime: new Date(Date.now() + Math.max(0, Number(resetMs))),
      };
    } catch (err) {
      logger.warn(`Rate-limit store: Redis increment failed (${err.message}) — allowing request`);
      // Fail open: report a single hit so this request is never the one that
      // trips the limit because of an infrastructure problem.
      return { totalHits: 1, resetTime: new Date(Date.now() + this.windowMs) };
    }
  }

  async decrement(key) {
    if (!this.useRedis) return this.fallback.decrement(key);
    try {
      await getRedisConnection().decr(this._key(key));
    } catch {
      // non-fatal
    }
  }

  async resetKey(key) {
    if (!this.useRedis) return this.fallback.resetKey(key);
    try {
      await getRedisConnection().del(this._key(key));
    } catch {
      // non-fatal
    }
  }
}

module.exports = { RedisRateLimitStore };
