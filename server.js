"use strict";
require("dotenv").config();

const http = require("http");
const app = require("./src/app");
const { connectDB } = require("./src/config/db");
const logger = require("./src/utils/logger");
const { describeConfig } = require("./src/config/razorpay");

/**
 * Report payment configuration at boot.
 *
 * A bad Razorpay config used to announce itself only when a customer clicked
 * Buy and got a 503 — the server started perfectly happily with no usable
 * credentials. Checking once here turns a silent revenue outage into a line in
 * the startup log. Never logs a secret: describeConfig() redacts the key id and
 * reports the secrets as booleans only.
 */
function logPaymentConfig() {
  let cfg;
  try {
    cfg = describeConfig();
  } catch (err) {
    logger.error(`Payments: MISCONFIGURED — ${err.message} Checkout will fail for every customer.`);
    return;
  }

  const problems = [];
  if (!cfg.keySecretSet || cfg.keyId === "(unset)") {
    problems.push(`${cfg.varNames.keyId}/${cfg.varNames.keySecret} not set`);
  }
  // Without this, every webhook is rejected — so payments that complete at
  // Razorpay but never return to the browser are silently never activated.
  if (!cfg.webhookSecretSet) problems.push(`${cfg.varNames.webhookSecret} not set (webhooks will be rejected)`);

  if (problems.length) {
    logger.error(`Payments: mode=${cfg.mode} key=${cfg.keyId} — ${problems.join("; ")}`);
  } else {
    logger.info(`Payments: mode=${cfg.mode} key=${cfg.keyId} webhook=configured`);
  }
  if (cfg.mode === "live") logger.warn("Payments: LIVE mode — real customer money.");
}
const { scheduleFileCleanup } = require("./src/utils/fileCleanup");
const { ensureDirectories } = require("./src/config/constants");
const { initSocket } = require("./sockets/index");
const { initQueue } = require("./src/services/queue.service");
const { scheduleSelfPing } = require("./src/utils/selfPing");
const { recoverStuckJobs } = require("./src/utils/jobRecovery");
const { scheduleSubscriptionReminders } = require("./src/utils/subscriptionReminder");
const { describeConfig: describeRazorpayConfig } = require("./src/config/razorpay");
const { warmup: warmupPdf } = require("./src/controllers/resume.controller");

const PORT = process.env.PORT || 3000;

process.on("uncaughtException", (err) =>
  logger.error("UNCAUGHT EXCEPTION:", err),
);
process.on("unhandledRejection", (reason) =>
  logger.error("UNHANDLED REJECTION:", reason),
);

const startServer = async () => {
  try {
    await ensureDirectories();
    await connectDB();

    // Recover jobs interrupted by previous crash/restart before accepting traffic
    await recoverStuckJobs();

    // Create HTTP server (needed for Socket.io to share the port)
    const httpServer = http.createServer(app);

    // Initialize WebSocket
    initSocket(httpServer);

    // Initialize queue (non-blocking — falls back to sync if Redis unavailable)
    await initQueue().catch((err) =>
      logger.warn("Queue init skipped:", err.message),
    );

    // Schedule file cleanup
    try {
      scheduleFileCleanup();
    } catch (err) {
      logger.warn("Cleanup scheduler failed:", err.message);
    }

    // Schedule self-ping keep-alive
    try {
      scheduleSelfPing();
    } catch (err) {
      logger.warn("Self-ping scheduler failed:", err.message);
    }

    // Schedule subscription expiry reminder emails
    try {
      scheduleSubscriptionReminders();
    } catch (err) {
      logger.warn("Subscription reminder scheduler failed:", err.message);
    }

    // Payments configuration banner. Secret-free: the key id is redacted and
    // only booleans are printed for the secrets. A missing webhook secret is
    // logged as an error rather than a warning because it silently disables
    // every subscription state transition — activation, renewal, cancellation
    // and expiry all arrive by webhook and nothing else writes them.
    try {
      const cfg = describeRazorpayConfig();
      logger.info(
        `Razorpay: mode=${cfg.mode} key=${cfg.keyId} secret=${cfg.keySecretSet ? "set" : "MISSING"} ` +
        `plans(monthly=${cfg.planMonthly}, yearly=${cfg.planYearly})`,
      );
      if (!cfg.webhookSecretSet) {
        logger.error(
          `Razorpay webhook secret (${cfg.varNames.webhookSecret}) is NOT set. ` +
          "/api/webhooks/razorpay will reject every delivery with 500, so no " +
          "renewal, cancellation or expiry will ever be recorded. Subscriptions " +
          "will not work correctly until this is configured.",
        );
      }
      if (!cfg.planMonthly || cfg.planMonthly === "(not created)" ||
          !cfg.planYearly  || cfg.planYearly  === "(not created)") {
        logger.warn(
          `Razorpay plan ids are not configured for mode=${cfg.mode} ` +
          `(${cfg.varNames.planMonthly} / ${cfg.varNames.planYearly}). ` +
          "Subscription checkout will fail until they are created and set.",
        );
      }
    } catch (err) {
      logger.error(`Razorpay configuration invalid: ${err.message}`);
    }

    httpServer.listen(PORT, () => {
      logger.info(`Converter Hub API v2.0 → http://localhost:${PORT}`);
      logger.info(`Environment: ${process.env.NODE_ENV || "development"}`);
      logPaymentConfig();
      // Pre-warm Puppeteer browser + cache Google Fonts so first PDF request is fast.
      warmupPdf();
    });

    const shutdown = (signal) => {
      logger.info(`${signal} → graceful shutdown`);
      httpServer.close(() => {
        logger.info("HTTP server closed");
        process.exit(0);
      });
      setTimeout(() => process.exit(1), 10_000);
    };
    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGINT", () => shutdown("SIGINT"));
  } catch (err) {
    console.error("=== SERVER STARTUP FAILED ===");
    console.error("Message:", err.message);
    console.error("Stack:", err.stack);
    logger.error("Failed to start server:", err);
    process.exit(1);
  }
};

startServer();
