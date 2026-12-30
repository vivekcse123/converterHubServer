"use strict";

/**
 * Serves `/outputs/<file>` from durable object storage.
 *
 * Runs after `outputAccess`, so by the time anything here executes the caller
 * has already proved it may have this file. Falls through to the local
 * `express.static` handler when the object is not in the bucket, which is
 * what keeps files converted before the migration downloadable.
 *
 * ── Proxy or redirect ──────────────────────────────────────────────────────
 *
 *   STORAGE_DELIVERY=proxy     (default) stream the object through this host
 *   STORAGE_DELIVERY=redirect            302 to a short-lived presigned URL
 *
 * `proxy` is the default because it is the more reliable of the two and this
 * work exists to fix reliability. Everything stays on one origin, so the
 * bucket needs no CORS policy, the frontend's HEAD probe behaves normally,
 * Range requests are passed straight through, and the response headers are
 * the ones already verified by the download tests.
 *
 * `redirect` is cheaper: bytes go from the bucket to the browser without
 * crossing this host, which on R2 means no egress charge and no application
 * bandwidth. It is worth switching on once the bucket has a CORS rule and the
 * behaviour has been confirmed on real devices. The redirect is only ever
 * issued after the ownership check, and the presigned URL it points at lives
 * for minutes rather than the download token's hours.
 */

const storage = require("../services/storage.service");
const { contentDisposition } = require("../utils/downloadToken");
const logger = require("../utils/logger");

const DELIVERY = (process.env.STORAGE_DELIVERY || "proxy").toLowerCase();

/** Headers every output response carries, whoever serves it. */
function baseHeaders(res, { contentType, downloadName }) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  // These are one user's converted documents on a shared host: they must
  // never land in a shared or CDN cache.
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Accept-Ranges", "bytes");
  if (contentType) res.setHeader("Content-Type", contentType);
  const cd = contentDisposition(downloadName);
  if (cd && !res.getHeader("Content-Disposition")) {
    res.setHeader("Content-Disposition", cd);
  }
}

const outputDelivery = async (req, res, next) => {
  if (!storage.IS_REMOTE) return next();           // local driver: express.static

  const fileName = req.downloadAuth?.file || decodeURIComponent((req.path || "").replace(/^\/+/, ""));
  if (!fileName) return next();

  const downloadName = req.downloadAuth?.name;

  let head;
  try {
    head = await storage.headOutput(fileName);
  } catch (err) {
    logger.warn(`outputDelivery: head failed for "${fileName}": ${err.message}`);
    return next();                                  // let the disk path try
  }
  // Not in the bucket. It may still be a pre-migration file on local disk,
  // and express.static will 404 honestly if it is not.
  if (!head.exists) return next();

  if (req.method === "HEAD") {
    baseHeaders(res, { contentType: head.contentType, downloadName });
    if (head.size != null) res.setHeader("Content-Length", String(head.size));
    return res.status(200).end();
  }

  if (DELIVERY === "redirect") {
    try {
      const url = await storage.presignOutput(fileName, downloadName);
      // Short-lived and single-object. Not cacheable: the signature expires.
      res.setHeader("Cache-Control", "private, no-store");
      return res.redirect(302, url);
    } catch (err) {
      logger.warn(`outputDelivery: presign failed for "${fileName}", proxying instead: ${err.message}`);
      // fall through to proxying rather than failing the download
    }
  }

  try {
    const obj = await storage.getOutputStream(fileName, { range: req.headers.range });
    baseHeaders(res, { contentType: obj.contentType, downloadName });
    if (obj.contentRange) res.setHeader("Content-Range", obj.contentRange);
    if (obj.contentLength != null) res.setHeader("Content-Length", String(obj.contentLength));
    res.status(obj.status);

    // Piping keeps memory flat: bytes move bucket -> socket without the whole
    // object ever being resident.
    obj.body.on("error", (err) => {
      logger.warn(`outputDelivery: stream error for "${fileName}": ${err.message}`);
      res.destroy();
    });
    // A user who navigates away mid-download should not leave the upstream
    // read open.
    res.on("close", () => obj.body.destroy?.());
    return obj.body.pipe(res);
  } catch (err) {
    logger.error(`outputDelivery: could not serve "${fileName}": ${err.message}`);
    if (!res.headersSent) return next();
    return res.destroy();
  }
};

const outputDeliverySafe = (req, res, next) =>
  Promise.resolve(outputDelivery(req, res, next)).catch((err) => {
    logger.error(`outputDelivery crashed: ${err.message}`);
    if (!res.headersSent) next();
  });

module.exports = { outputDelivery: outputDeliverySafe, DELIVERY };
