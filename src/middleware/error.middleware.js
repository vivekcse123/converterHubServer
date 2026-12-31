"use strict";

const logger = require("../utils/logger");

/**
 * Map low-level error messages to user-friendly ones.
 * Returns { statusCode, message } or null to let default handling proceed.
 */
const classifyError = (err) => {
  const msg = (err.message || "").toLowerCase();
  const code = err.code || "";

  // File type not supported
  if (msg.includes("unsupported file type") || msg.includes("mimetype") || err.status === 415) {
    return { statusCode: 415, message: err.message || "This file type is not supported. Please check the accepted formats." };
  }

  // File size
  if (code === "LIMIT_FILE_SIZE" || msg.includes("too large") || msg.includes("file size")) {
    const mb = Math.round((parseInt(process.env.MAX_FILE_SIZE, 10) || 52_428_800) / 1_048_576);
    return { statusCode: 413, message: `Your file exceeds the ${mb} MB size limit. Please use a smaller file.` };
  }

  // Too many files
  if (code === "LIMIT_FILE_COUNT") {
    return { statusCode: 400, message: "Too many files uploaded at once." };
  }

  // Password-protected PDF
  if (msg.includes("password") || msg.includes("encrypted") || msg.includes("security handler")) {
    return { statusCode: 400, message: "This PDF is password-protected. Please unlock it first using the Unlock PDF tool, then retry." };
  }

  // Corrupted or invalid file
  if (
    msg.includes("bad xref") ||
    msg.includes("invalid pdf") ||
    msg.includes("malformed") ||
    msg.includes("corrupt") ||
    msg.includes("unexpected end")
  ) {
    return { statusCode: 400, message: "The file appears to be corrupted or invalid. Please try a different file." };
  }

  // Upload rejected by server-side magic-byte validation, or an unsupported
  // declared type. The caller sent the wrong bytes, so this is a 400 — it was
  // previously falling through to a generic 500, which read as a server fault
  // for what is an ordinary "wrong file" mistake.
  if (
    msg.includes("doesn't match the declared type") ||
    msg.includes("does not match the declared type") ||
    msg.includes("unsupported file type")
  ) {
    return {
      statusCode: 400,
      message: "That file doesn't look like the type it claims to be. Please upload a valid file and try again.",
    };
  }

  // Zero-byte upload
  if (msg.includes("empty file") || msg.includes("file is empty")) {
    return { statusCode: 400, message: "That file is empty. Please choose a different file." };
  }

  // Empty / no pages
  if (msg.includes("no pages") || msg.includes("empty pdf") || msg.includes("0 pages")) {
    return { statusCode: 400, message: "The PDF file appears to be empty (0 pages). Please check the file and try again." };
  }

  // OCR-specific
  if (msg.includes("tesseract") || msg.includes("ocr")) {
    return { statusCode: 500, message: "OCR processing failed. Please ensure the file is a clear scan and try again." };
  }

  // Conversion produced no output
  if (msg.includes("produced no output") || msg.includes("empty output")) {
    return { statusCode: 500, message: err.message };
  }

  // Timeout
  if (msg.includes("timeout") || msg.includes("etimedout") || msg.includes("timed out")) {
    return { statusCode: 408, message: "The conversion timed out. Your file may be too large or complex — please try a smaller file." };
  }

  // Disk space
  if (msg.includes("enospc") || msg.includes("no space left") || msg.includes("disk")) {
    return { statusCode: 507, message: "Server storage is temporarily full. Please try again in a few minutes." };
  }

  // Output file missing (post-conversion)
  if (msg.includes("enoent") || msg.includes("no such file or directory")) {
    return { statusCode: 500, message: "The converted file could not be retrieved. Please try again." };
  }

  // A dependency failed to load (e.g. a native module was never built on this
  // host). Nothing the user can do about it, so say so plainly instead of
  // surfacing a module-resolution error.
  if (code === "MODULE_NOT_FOUND" || msg.includes("cannot find module")) {
    return {
      statusCode: 503,
      message: "This tool is temporarily unavailable. Please try another tool or check back shortly.",
    };
  }

  // Razorpay is not configured on this host (missing keys, bad RAZORPAY_MODE,
  // credentials crossed between modes). Raised only by config/razorpay.js, and
  // always an operator fault — so the customer gets a plain "try later", never
  // the underlying message, which names internal env vars. The real reason is
  // already in the logs above, where whoever has to fix it will look.
  if (code === "PAYMENT_CONFIG") {
    return {
      statusCode: 503,
      message: "Payments are temporarily unavailable. Nothing has been charged — please try again shortly.",
    };
  }

  // Network / connection errors
  if (code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "ECONNRESET") {
    return { statusCode: 503, message: "A connection error occurred. Please check your network and try again." };
  }

  // LibreOffice / external binary errors
  if (msg.includes("libreoffice") || msg.includes("soffice")) {
    return { statusCode: 500, message: "Document conversion failed. Please ensure the file is a valid Word document and try again." };
  }

  // Ghostscript errors
  if (msg.includes("ghostscript") || msg.includes("gs:")) {
    return { statusCode: 500, message: "PDF processing failed. Please check the file is a valid PDF and try again." };
  }

  return null; // Let default handling proceed
};

/**
 * Strip anything that reveals the server's filesystem or internals before a
 * message is sent to a client. Guest-facing tools surface raw conversion
 * errors, and some underlying libraries embed absolute paths and require
 * stacks in `err.message` — the full detail still goes to the logs, but it
 * must never reach the response body.
 */
const scrubPaths = (message) => {
  if (typeof message !== "string" || !message) return "An error occurred";

  // Stack traces / require stacks are multi-line — keep only the headline.
  let out = message.split("\n")[0].trim();

  out = out
    // POSIX absolute paths (/Users/..., /app/src/..., /var/folders/...)
    .replace(/(?:\/[\w.@~-]+){2,}\/?/g, "[path]")
    // Windows absolute paths
    .replace(/[A-Za-z]:\\[^\s"')]+/g, "[path]")
    // Leftover relative module paths
    .replace(/\.{1,2}\/[\w./-]+/g, "[path]")
    .replace(/\s{2,}/g, " ")
    .trim();

  return out || "An error occurred";
};

/**
 * Centralized error handler — must come after all routes.
 */
const errorHandler = (err, req, res, _next) => {
  logger.error(`${req.method} ${req.path} → ${err.message}`, {
    stack: err.stack,
    code: err.code,
  });

  // Try to classify into a user-friendly message first
  const classified = classifyError(err);
  if (classified) {
    return res.status(classified.statusCode).json({
      success: false,
      message: scrubPaths(classified.message),
    });
  }

  // Mongoose validation error
  if (err.name === "ValidationError") {
    const messages = Object.values(err.errors).map((e) => e.message);
    return res
      .status(400)
      .json({ success: false, message: messages.join(", ") });
  }

  // Mongoose duplicate key
  if (err.code === 11000) {
    const field = Object.keys(err.keyValue || {})[0] || "field";
    return res.status(409).json({
      success: false,
      message: `${field.charAt(0).toUpperCase() + field.slice(1)} already exists.`,
    });
  }

  const statusCode = err.statusCode || err.status || 500;
  const isClientError = statusCode >= 400 && statusCode < 500;

  res.status(statusCode).json({
    success: false,
    message:
      isClientError || process.env.NODE_ENV !== "production"
        ? scrubPaths(err.message)
        : "An unexpected error occurred. Please try again.",
  });
};

/**
 * 404 handler — call after all routes are defined.
 */
const notFoundHandler = (req, res) => {
  res.status(404).json({
    success: false,
    message: `Cannot ${req.method} ${req.path}`,
  });
};

module.exports = { errorHandler, notFoundHandler, classifyError, scrubPaths };
