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
const { verifyDownloadToken } = require("../utils/downloadToken");
const logger = require("../utils/logger");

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

const outputAccess = (req, res, next) => {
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
      };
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

module.exports = { outputAccess, safeFileName };
