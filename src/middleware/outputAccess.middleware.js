"use strict";

/**
 * Authorization gate for `/outputs/<file>`.
 *
 * Accepts either:
 *   1. a registered user's access token (unchanged from the previous
 *      behavior — existing logged-in downloads keep working exactly as before), or
 *   2. a short-lived download token minted for *this specific output file*.
 *
 * The output directory itself is never public: without one of the two, the
 * request is refused. Download tokens carry no identity and no entitlement, so
 * they cannot be used to reach another user's output or to unlock paid
 * features — a token is valid for one filename and nothing else.
 */

const jwt = require("jsonwebtoken");
const path = require("path");
const { verifyDownloadToken, contentDisposition } = require("../utils/downloadToken");
const logger = require("../utils/logger");
const ConversionHistory = require("../models/ConversionHistory");

/**
 * Did this account actually produce this output?
 *
 * The conversion log already records who ran each conversion and the output
 * it produced, so ownership is a lookup rather than new bookkeeping. A miss
 * is treated as "not yours": the frontend always downloads via the per-file
 * `dl` token minted with the conversion response, so the bare-JWT route is a
 * legacy fallback and has no legitimate reason to reach an output the caller
 * did not create.
 *
 * Fails CLOSED. If the database is unreachable this denies rather than waving
 * the request through, because the alternative is that a database blip turns
 * into open access to every output on the host.
 */
async function userOwnsOutput(userId, fileName) {
  try {
    return !!(await ConversionHistory.exists({
      user: userId,
      "outputFile.fileName": fileName,
    }));
  } catch (err) {
    logger.error(`Ownership check failed for "${fileName}": ${err.message}`);
    return false;
  }
}

/** Generic refusal — never reveals whether the file exists or why a token failed. */
const deny = (res, message = "This download link is invalid or has expired.") =>
  res.status(401).json({ success: false, message });

/**
 * Reduce the request path to a bare filename, refusing anything that tries to
 * escape the output directory or address a nested path.
 * Returns null when the path isn't a plain filename.
 */
const safeFileName = (reqPath) => {
  let decoded;
  try {
    decoded = decodeURIComponent(reqPath || "");
  } catch {
    return null; // malformed percent-encoding
  }
  const trimmed = decoded.replace(/^\/+/, "");
  if (!trimmed) return null;
  // Reject traversal and any nesting outright rather than normalizing it away.
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("\0")) return null;
  if (trimmed === "." || trimmed === ".." || trimmed.includes("..")) return null;
  // Defence in depth: basename must be unchanged by normalization.
  if (path.basename(trimmed) !== trimmed) return null;
  return trimmed;
};

/**
 * The two credentials travel in separate query params on purpose:
 *   ?dl=    per-file download token (minted by the backend at conversion time)
 *   ?token= registered user's access token (appended by the frontend)
 * Keeping them distinct means a URL that already carries one can still be
 * decorated with the other without the two colliding into `?token=A?token=B`.
 */
const userToken = (req) =>
  req.headers.authorization?.startsWith("Bearer ")
    ? req.headers.authorization.slice(7)
    : req.query.token;

const outputAccess = async (req, res, next) => {
  const fileName = safeFileName(req.path);
  if (!fileName) return deny(res, "Invalid download request.");

  // ── 1. Output-scoped download token (the guest path) ───────────────────────
  const dl = req.query.dl;
  if (typeof dl === "string" && dl) {
    try {
      const payload = verifyDownloadToken(dl, fileName);
      req.downloadAuth = {
        kind: "download",
        file: fileName,
        sid: payload.sid,
        userId: payload.uid,
        name: payload.n,
      };
      // Outputs are stored under a generated UUID name, which is what the user
      // would otherwise be handed. The page cannot rename the file itself —
      // the HTML `download` attribute is ignored cross-origin, and the site and
      // the API are different origins in production — so the saved name has to
      // be decided here. The name comes from the signed token, never the query
      // string, so it cannot be used to inject a header.
      const disposition = contentDisposition(payload.n);
      if (disposition) res.setHeader("Content-Disposition", disposition);
      return next();
    } catch (err) {
      // Log the real reason server-side; the client gets one generic message so
      // a caller can't probe which outputs exist or why a token was refused.
      logger.warn(
        `Output access denied (${err.code || "ERROR"}) for "${fileName}" from ${req.ip}`,
      );
      return deny(res);
    }
  }

  // ── 2. Registered user access token (pre-existing path, unchanged) ─────────
  const token = userToken(req);
  if (typeof token === "string" && token) {
    try {
      const payload = jwt.verify(token, process.env.JWT_SECRET);
      // A user access token identifies a user; anything else signed with
      // JWT_SECRET but carrying no id is not a valid credential here.
      if (payload?.id) {
        // Being signed in is not authorization to read an arbitrary output.
        // Outputs are UUID-named, so this was hard to exploit, but "hard to
        // guess" is not an access control: any authenticated caller who
        // learned a filename could fetch another customer's converted
        // document. Ownership is now checked on every request.
        if (!(await userOwnsOutput(payload.id, fileName))) {
          logger.warn(
            `Output access denied (NOT_OWNER) for "${fileName}" by user ${payload.id} from ${req.ip}`,
          );
          return deny(res);
        }
        req.downloadAuth = { kind: "user", userId: payload.id };
        return next();
      }
    } catch {
      // fall through to the generic refusal
    }
    logger.warn(`Output access denied (USER_TOKEN) for "${fileName}" from ${req.ip}`);
    return deny(res);
  }

  return deny(res);
};

/**
 * Express 4 does not catch a rejected promise from middleware: it would hang
 * the request until the socket timed out. Any unexpected throw becomes the
 * same generic refusal every other failure gets.
 */
const outputAccessSafe = (req, res, next) =>
  Promise.resolve(outputAccess(req, res, next)).catch((err) => {
    logger.error(`Output access crashed for "${req.path}": ${err.message}`);
    if (!res.headersSent) deny(res);
  });

module.exports = { outputAccess: outputAccessSafe, safeFileName, userOwnsOutput };
