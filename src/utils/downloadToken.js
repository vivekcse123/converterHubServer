"use strict";

/**
 * Short-lived, output-scoped download tokens.
 *
 * `/outputs` previously required a full user JWT with no anonymous path, so
 * every guest conversion produced a file the guest could not fetch (HTTP 401)
 * even though the product advertises "no sign-up required". These tokens close
 * that gap without opening the output directory: a token authorizes exactly one
 * output file, for a short window, and carries no user identity or entitlement.
 *
 * Key separation: download tokens are signed with a secret derived from — but
 * not equal to — JWT_SECRET, so a download token can never be replayed as a
 * user access token (and vice versa) even if a verifier is ever reused by
 * mistake. Set DOWNLOAD_TOKEN_SECRET to override with an independent key.
 */

const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const { FILE_EXPIRY_HOURS } = require("../config/constants");

const TYPE_DOWNLOAD = "dl";
const TYPE_GUEST = "guest";

let _secret = null;
const secret = () => {
  if (_secret) return _secret;
  if (process.env.DOWNLOAD_TOKEN_SECRET) {
    _secret = process.env.DOWNLOAD_TOKEN_SECRET;
    return _secret;
  }
  if (!process.env.JWT_SECRET) {
    throw new Error("JWT_SECRET is required to derive the download-token secret");
  }
  _secret = crypto
    .createHmac("sha256", process.env.JWT_SECRET)
    .update("apnaconverter:download-token:v1")
    .digest("hex");
  return _secret;
};

/**
 * Token lifetime is pinned to the file-retention window: a token must never
 * outlive the file it points at, and never grant a longer window than the
 * 2-hour deletion promise shown in the UI.
 */
const ttlSeconds = () => Math.max(300, FILE_EXPIRY_HOURS * 60 * 60);

/**
 * Mint a token that authorizes exactly one output file.
 * @param {string} fileName bare output filename (no path separators)
 * @param {{ sid?: string, userId?: string }} [owner]
 */
const signDownloadToken = (fileName, owner = {}) => {
  if (!fileName || typeof fileName !== "string") {
    throw new Error("signDownloadToken requires a fileName");
  }
  return jwt.sign(
    {
      typ: TYPE_DOWNLOAD,
      f: fileName,
      ...(owner.sid ? { sid: owner.sid } : {}),
      ...(owner.userId ? { uid: owner.userId } : {}),
    },
    secret(),
    { expiresIn: ttlSeconds() },
  );
};

/**
 * Verify a token and confirm it was minted for `fileName`.
 * Returns the payload, or throws with a `code` the caller maps to a response.
 */
const verifyDownloadToken = (token, fileName) => {
  let payload;
  try {
    payload = jwt.verify(token, secret());
  } catch (err) {
    const e = new Error(
      err.name === "TokenExpiredError"
        ? "This download link has expired."
        : "Invalid download link.",
    );
    e.code = err.name === "TokenExpiredError" ? "EXPIRED" : "INVALID";
    throw e;
  }
  if (payload.typ !== TYPE_DOWNLOAD) {
    const e = new Error("Invalid download link.");
    e.code = "WRONG_TYPE";
    throw e;
  }
  // Output-specific authorization: a token for one file must never fetch
  // another. Compared exactly, after the caller has reduced the request path
  // to a bare filename.
  if (payload.f !== fileName) {
    const e = new Error("This download link is not valid for this file.");
    e.code = "FILE_MISMATCH";
    throw e;
  }
  return payload;
};

/**
 * Append a freshly minted, file-scoped download token to an output URL.
 *
 * Used by the conversion controllers so every successful conversion hands back
 * a URL the caller can actually fetch — including an anonymous one. The token
 * rides in `?dl=` rather than `?token=` so a client that separately appends its
 * own user token cannot collide the two into `?token=A?token=B`.
 *
 * @param {string} url absolute URL ending in /outputs/<fileName>
 * @param {string} fileName the output filename the token should authorize
 * @param {{ sid?: string, userId?: string }} [owner]
 */
const withDownloadToken = (url, fileName, owner = {}) => {
  const token = signDownloadToken(fileName, owner);
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}dl=${encodeURIComponent(token)}`;
};

/** Issue a guest session identity. Grants nothing on its own. */
const signGuestSession = (sid) =>
  jwt.sign({ typ: TYPE_GUEST, sid }, secret(), { expiresIn: "12h" });

const verifyGuestSession = (token) => {
  const payload = jwt.verify(token, secret());
  if (payload.typ !== TYPE_GUEST) throw new Error("Not a guest session token");
  return payload;
};

const newSessionId = () => crypto.randomUUID();

module.exports = {
  signDownloadToken,
  withDownloadToken,
  verifyDownloadToken,
  signGuestSession,
  verifyGuestSession,
  newSessionId,
  TYPE_DOWNLOAD,
  TYPE_GUEST,
};
