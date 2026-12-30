"use strict";

/**
 * Durable storage for conversion outputs.
 *
 * ── Why this exists ────────────────────────────────────────────────────────
 *
 * Outputs were written only to `outputs/` on the application's local disk.
 * That disk is ephemeral: a deploy, a restart or a scale event destroys it.
 * The symptom is a conversion that succeeds, hands back a download link valid
 * for two hours, and then 404s before that window is up. Portfolio images hit
 * the same wall and were moved into Mongo (see models/PortfolioMedia.js), but
 * that answer does not transfer here: a single BSON document caps at 16MB and
 * conversion outputs routinely exceed it.
 *
 * ── Driver model ───────────────────────────────────────────────────────────
 *
 *   STORAGE_DRIVER=local   (default)  outputs/ on local disk, as before
 *   STORAGE_DRIVER=r2                 Cloudflare R2, S3-compatible
 *   STORAGE_DRIVER=s3                 AWS S3
 *
 * `local` is the default on purpose. An unconfigured deploy keeps working
 * exactly as it does today rather than failing closed on a missing bucket;
 * durability is opt-in via env, and `describeStorage()` reports which driver
 * is live so the health endpoint can surface "still ephemeral".
 *
 * ── Streaming, not buffering ───────────────────────────────────────────────
 *
 * Uploads stream from disk and downloads stream from the bucket. The previous
 * implementation did `fse.readFile(filePath)` before every PutObject, which
 * pulls the whole output into the heap; four concurrent 25MB conversions is
 * 100MB of avoidable resident memory on a small instance. Passing a read
 * stream with an explicit ContentLength avoids both the buffering and the
 * multipart machinery (`@aws-sdk/lib-storage`), since a single PUT handles
 * anything up to 5GB and outputs are far below that.
 */

const fs = require("fs");
const fse = require("fs-extra");
const path = require("path");
const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
} = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");
const mime = require("mime-types");
const { OUTPUT_DIR, FILE_EXPIRY_HOURS } = require("../config/constants");
const { contentDisposition } = require("../utils/downloadToken");
const logger = require("../utils/logger");

const DRIVER = (process.env.STORAGE_DRIVER || "local").toLowerCase();
const IS_REMOTE = DRIVER === "r2" || DRIVER === "s3";

/** Everything lives under one prefix so a bucket can be shared safely. */
const KEY_PREFIX = process.env.STORAGE_PREFIX || "outputs";

const BUCKET = process.env.STORAGE_BUCKET || process.env.AWS_BUCKET_NAME || "";

const PRESIGN_TTL = Math.max(
  60,
  parseInt(process.env.STORAGE_PRESIGN_TTL, 10) || 300,
);

let _client = null;

/**
 * R2 needs an account-scoped endpoint and the literal region "auto"; S3 needs
 * a real region and no endpoint override. Built lazily so importing this
 * module never throws in a deploy that does not use object storage.
 */
function client() {
  if (_client) return _client;
  if (!IS_REMOTE) throw new Error("storage: no object-store driver configured");
  if (!BUCKET) throw new Error("storage: STORAGE_BUCKET is required when STORAGE_DRIVER is r2 or s3");

  const accessKeyId = process.env.STORAGE_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = process.env.STORAGE_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey) {
    throw new Error("storage: STORAGE_ACCESS_KEY_ID / STORAGE_SECRET_ACCESS_KEY are required");
  }

  if (DRIVER === "r2") {
    const endpoint =
      process.env.STORAGE_ENDPOINT ||
      (process.env.R2_ACCOUNT_ID
        ? `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`
        : "");
    if (!endpoint) {
      throw new Error("storage: STORAGE_ENDPOINT or R2_ACCOUNT_ID is required for the r2 driver");
    }
    _client = new S3Client({
      region: "auto",
      endpoint,
      credentials: { accessKeyId, secretAccessKey },
      forcePathStyle: true,
      // Send the body as-is instead of aws-chunked framing with a trailing
      // checksum. Recent SDK versions default to that for streamed uploads,
      // which wraps every 64KB in its own length header: a 25MB output picks
      // up ~3.6KB of framing that a store which does not decode the encoding
      // writes straight into the object, corrupting it. R2 has had exactly
      // this friction. SigV4 still signs the request; only the per-chunk
      // trailer is dropped.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    });
    return _client;
  }

  _client = new S3Client({
    region: process.env.STORAGE_REGION || process.env.AWS_REGION || "us-east-1",
    ...(process.env.STORAGE_ENDPOINT ? { endpoint: process.env.STORAGE_ENDPOINT } : {}),
    credentials: { accessKeyId, secretAccessKey },
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
  return _client;
}

/** Test seam: let a harness inject a stubbed or mock-server-backed client. */
function __setClient(c) {
  _client = c;
}

/**
 * Object key for an output.
 *
 * `fileName` has already been reduced to a bare filename by the caller
 * (safeFileName in outputAccess, or a UUID the converter generated), but this
 * refuses separators again rather than trusting that: a key is the one place
 * where a stray `../` would escape the prefix and address an unrelated object.
 */
function keyFor(fileName) {
  const base = path.basename(String(fileName || ""));
  if (!base || base !== fileName || base.includes("/") || base.includes("\\")) {
    throw new Error("storage: refusing a non-bare output filename");
  }
  return `${KEY_PREFIX}/${base}`;
}

const localPathFor = (fileName) => path.join(OUTPUT_DIR, path.basename(fileName));

// ── Writes ───────────────────────────────────────────────────────────────────

/**
 * Move a finished output into durable storage.
 *
 * Returns `{ stored, driver, key, size }`. The local copy is removed only
 * after the upload is confirmed, and a failed upload leaves it in place and
 * reports `stored: false`, so the caller can still serve the file from disk
 * rather than losing the user's conversion to a transient bucket error.
 */
async function putOutput(localPath, fileName, { contentType } = {}) {
  const stat = await fse.stat(localPath);
  // express.static derives this from the extension when serving from disk;
  // an object store only knows what it was told at upload time, and a PDF
  // stored without a type arrives as application/octet-stream and prompts a
  // save dialog where the browser would otherwise preview it.
  const type = contentType || mime.lookup(fileName) || "application/octet-stream";
  if (!IS_REMOTE) {
    return { stored: true, driver: "local", key: null, size: stat.size };
  }

  const key = keyFor(fileName);
  let stream;
  try {
    stream = fs.createReadStream(localPath);
    await client().send(
      new PutObjectCommand({
        Bucket: BUCKET,
        Key: key,
        Body: stream,
        // Required when the body is a stream: without it the SDK would have
        // to buffer the whole thing to learn its length.
        ContentLength: stat.size,
        ContentType: type,
      }),
    );
  } catch (err) {
    stream?.destroy();
    logger.error(`storage: upload failed for ${key}: ${err.message}`);
    return { stored: false, driver: DRIVER, key: null, size: stat.size, error: err.message };
  }

  // Only now is it safe to drop the local copy.
  await fse.remove(localPath).catch(() => {});
  return { stored: true, driver: DRIVER, key, size: stat.size };
}

// ── Reads ────────────────────────────────────────────────────────────────────

/** Does the object exist? Used to answer HEAD without streaming a body. */
async function headOutput(fileName) {
  if (!IS_REMOTE) {
    try {
      const s = await fse.stat(localPathFor(fileName));
      return { exists: true, size: s.size };
    } catch {
      return { exists: false };
    }
  }
  try {
    const r = await client().send(
      new HeadObjectCommand({ Bucket: BUCKET, Key: keyFor(fileName) }),
    );
    return { exists: true, size: r.ContentLength, contentType: r.ContentType };
  } catch {
    return { exists: false };
  }
}

/**
 * A readable stream of the object, plus what is needed to set response
 * headers. `range` is forwarded verbatim so a resumed or seeking download
 * (a mobile browser re-requesting a byte range) is served by the bucket
 * rather than re-read in full.
 */
async function getOutputStream(fileName, { range } = {}) {
  const r = await client().send(
    new GetObjectCommand({
      Bucket: BUCKET,
      Key: keyFor(fileName),
      ...(range ? { Range: range } : {}),
    }),
  );
  return {
    body: r.Body,
    contentLength: r.ContentLength,
    contentType: r.ContentType,
    contentRange: r.ContentRange,
    status: r.ContentRange ? 206 : 200,
  };
}

/**
 * A short-lived URL the browser can fetch directly from the bucket.
 *
 * `ResponseContentDisposition` is the reason this is usable at all: the saved
 * filename is decided by the server, and without this override the object's
 * stored key (a UUID) is what the user would get. It carries the same signed
 * display name the proxied path uses, so both routes save the same filename.
 *
 * Only ever handed out *after* ownership has been checked. The URL itself is
 * a bearer capability, which is why its lifetime is minutes, not hours.
 */
async function presignOutput(fileName, downloadName, ttlSeconds = PRESIGN_TTL) {
  const disposition = contentDisposition(downloadName);
  const cmd = new GetObjectCommand({
    Bucket: BUCKET,
    Key: keyFor(fileName),
    ...(disposition ? { ResponseContentDisposition: disposition } : {}),
    ResponseCacheControl: "private, no-store",
  });
  return getSignedUrl(client(), cmd, { expiresIn: ttlSeconds });
}

// ── Deletes / lifecycle ──────────────────────────────────────────────────────

async function deleteOutput(fileName) {
  if (!IS_REMOTE) {
    await fse.remove(localPathFor(fileName)).catch(() => {});
    return;
  }
  try {
    await client().send(new DeleteObjectCommand({ Bucket: BUCKET, Key: keyFor(fileName) }));
  } catch (err) {
    logger.warn(`storage: delete failed for ${fileName}: ${err.message}`);
  }
}

/**
 * Remove objects past the retention window.
 *
 * A bucket lifecycle rule is the cheaper way to do this and should be
 * configured too, but it is not something the application can guarantee is
 * present, and an un-expired bucket silently accrues cost. This sweep is the
 * backstop. It deliberately uses the same FILE_EXPIRY_HOURS as the local
 * cleaner and the download-token TTL, so a link never outlives its object.
 */
async function sweepExpiredOutputs({ olderThanMs = FILE_EXPIRY_HOURS * 3600 * 1000 } = {}) {
  if (!IS_REMOTE) return { scanned: 0, deleted: 0, skipped: "local driver" };
  const cutoff = Date.now() - olderThanMs;
  let token;
  let scanned = 0;
  let deleted = 0;
  do {
    const page = await client().send(
      new ListObjectsV2Command({
        Bucket: BUCKET,
        Prefix: `${KEY_PREFIX}/`,
        ContinuationToken: token,
      }),
    );
    for (const obj of page.Contents || []) {
      scanned++;
      if (obj.LastModified && obj.LastModified.getTime() < cutoff) {
        try {
          await client().send(new DeleteObjectCommand({ Bucket: BUCKET, Key: obj.Key }));
          deleted++;
        } catch (err) {
          logger.warn(`storage: sweep could not delete ${obj.Key}: ${err.message}`);
        }
      }
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  if (deleted) logger.info(`storage: swept ${deleted} expired object(s) of ${scanned} scanned`);
  return { scanned, deleted };
}

/** Surfaced by /health so an ephemeral deploy is visible rather than assumed. */
function describeStorage() {
  return {
    driver: DRIVER,
    durable: IS_REMOTE,
    bucket: IS_REMOTE ? BUCKET : null,
    prefix: IS_REMOTE ? KEY_PREFIX : OUTPUT_DIR,
    presignTtlSeconds: IS_REMOTE ? PRESIGN_TTL : null,
  };
}

module.exports = {
  DRIVER,
  IS_REMOTE,
  putOutput,
  headOutput,
  getOutputStream,
  presignOutput,
  deleteOutput,
  sweepExpiredOutputs,
  describeStorage,
  keyFor,
  __setClient,
};
