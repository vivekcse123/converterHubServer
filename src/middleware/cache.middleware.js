"use strict";

const cache = require("../services/cache.service");

/**
 * Caches a public GET response for `ttlSec`.
 *
 * Deliberately narrow. It refuses to cache anything that could be
 * user-specific, because the cache is shared by every caller:
 *   - non-GET requests;
 *   - requests carrying an Authorization header or a cookie;
 *   - requests where an earlier middleware already attached req.user;
 *   - any response that isn't a 200.
 *
 * The guards are belt-and-braces: this is only ever mounted on routes that are
 * public by definition. But the failure mode of getting it wrong — serving one
 * user's data to another, or a stale entitlement that grants Pro — is severe
 * enough to check at the edge rather than rely on correct mounting.
 *
 * A skipped request is marked `private, no-store` so a CDN or proxy can't
 * retain it either.
 */
const cacheResponse = (ttlSec, keyFn) => (req, res, next) => {
  const isCacheable =
    req.method === "GET" &&
    !req.headers.authorization &&
    !req.headers.cookie &&
    !req.user;

  if (!isCacheable) {
    res.setHeader("Cache-Control", "private, no-store");
    return next();
  }

  const key = typeof keyFn === "function" ? keyFn(req) : `${req.baseUrl}${req.path}`;
  // Bound once, before any override, so the cached payload is always sent
  // through Express's real implementation rather than the interceptor below.
  const sendJson = res.json.bind(res);

  cache
    .wrap(
      key,
      ttlSec,
      () =>
        new Promise((resolve, reject) => {
          let settled = false;
          const abort = (reason) => {
            if (settled) return;
            settled = true;
            // `handled` tells the catch below that the response was already
            // written by the route or the error handler.
            reject(Object.assign(new Error(reason), { handled: true }));
          };

          // Intercept the handler's payload instead of letting it go straight
          // out, so the same body can be stored and sent. Handlers keep
          // calling res.json() exactly as before.
          res.json = (body) => {
            if (settled) return res;
            if (res.statusCode !== 200) {
              // Never cache a non-200 — send it as-is and store nothing.
              settled = true;
              reject(Object.assign(new Error("uncacheable status"), { handled: true }));
              return sendJson(body);
            }
            settled = true;
            resolve(body);
            return res;
          };

          res.on("close", () => abort("response closed"));
          next();
        }),
    )
    .then((body) => {
      res.json = sendJson;
      if (res.headersSent) return;
      res.setHeader("Cache-Control", `public, max-age=${ttlSec}`);
      sendJson(body);
    })
    .catch((err) => {
      res.json = sendJson;
      if (err && err.handled) return;
      if (!res.headersSent) next(err);
    });
};

module.exports = { cacheResponse };
