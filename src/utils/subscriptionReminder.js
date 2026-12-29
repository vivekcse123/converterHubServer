"use strict";
const cron = require("node-cron");
const User = require("../models/User");
const { sendExpiryReminderEmail } = require("../services/email.service");
const { RENEWAL_GRACE_MS } = require("./entitlement");
const { getWebhookSecret, getMode } = require("../config/razorpay");
const userCache = require("./userCache");
const logger = require("./logger");

/**
 * Backstop for missed Razorpay webhooks.
 *
 * `subscription.status` is only ever moved off "active" by webhook.controller.js.
 * If an event is never delivered — endpoint down during a deploy, retries
 * exhausted, secret rotated — the row stays "active" with a past
 * `currentPeriodEnd` forever. resolveIsPro() already refuses to honour such a
 * row at request time, so access is correct either way; this sweep exists so
 * the stored state matches, which is what admin counts and reporting read.
 *
 * Deliberately narrow: lifetime plans and rows with no period end are never
 * touched, and the same grace window the entitlement check uses is applied
 * here so a renewal in flight is not marked expired.
 */
const reconcileExpiredSubscriptions = async () => {
  // Hard safety gate. `currentPeriodEnd` is only ever advanced by the
  // subscription.charged webhook, so with no webhook secret configured the
  // endpoint fails closed, no renewal is ever recorded, and EVERY paying
  // subscriber's stored period end goes stale and then past. Marking those
  // rows "expired" would revoke access from customers who are being charged
  // normally. Refuse to sweep until webhooks can actually keep the data fresh.
  if (!getWebhookSecret()) {
    logger.warn(
      `Subscription reconcile SKIPPED: no Razorpay webhook secret for RAZORPAY_MODE=${getMode()}. ` +
      "Renewals cannot be recorded, so period-end data is not trustworthy and " +
      "lapsed-looking rows may be paying customers.",
    );
    return 0;
  }

  const cutoff = new Date(Date.now() - RENEWAL_GRACE_MS);

  const stale = await User.find({
    "subscription.status":           "active",
    "subscription.plan":             { $in: ["monthly", "yearly"] },
    "subscription.currentPeriodEnd": { $ne: null, $lt: cutoff },
  }).select("_id").lean();

  if (!stale.length) {
    logger.info("Subscription reconcile: nothing stale");
    return 0;
  }

  const ids = stale.map((u) => u._id);
  await User.updateMany(
    { _id: { $in: ids } },
    { $set: { "subscription.status": "expired" } },
  );
  // req.user is served from a 30s TTL cache; drop these so the change is
  // visible immediately rather than on the next eviction.
  ids.forEach((id) => userCache.invalidate(String(id)));

  logger.warn(`Subscription reconcile: marked ${ids.length} lapsed subscription(s) expired`);
  return ids.length;
};

/**
 * Every day at 8 AM IST (2:30 AM UTC), find Pro users whose subscription
 * expires in exactly 7 days or 1 day and send them a reminder email.
 */
const scheduleSubscriptionReminders = () => {
  cron.schedule("30 2 * * *", async () => {
    logger.info("Running subscription expiry reminder check…");
    try {
      const now   = new Date();
      const check = [7, 1]; // days before expiry to notify

      for (const days of check) {
        const windowStart = new Date(now.getTime() + (days - 1) * 86_400_000);
        const windowEnd   = new Date(now.getTime() + days       * 86_400_000);

        const users = await User.find({
          "subscription.status":          "active",
          "subscription.plan":            { $in: ["monthly", "yearly"] },
          "subscription.currentPeriodEnd": { $gte: windowStart, $lt: windowEnd },
        }).select("name email subscription").lean();

        logger.info(`Expiry reminder (${days}d): ${users.length} user(s) to notify`);

        for (const user of users) {
          await sendExpiryReminderEmail(user, days);
        }
      }
    } catch (err) {
      logger.error("Subscription reminder cron failed:", err.message);
    }
  });

  // Hourly reconcile. Cheap (indexed on subscription.status + plan) and
  // frequent enough that a missed webhook self-heals the same day.
  cron.schedule("15 * * * *", async () => {
    try {
      await reconcileExpiredSubscriptions();
    } catch (err) {
      logger.error("Subscription reconcile cron failed:", err.message);
    }
  });

  logger.info("Subscription expiry reminder cron scheduled (daily 08:00 IST)");
  logger.info("Subscription reconcile cron scheduled (hourly at :15)");
};

module.exports = { scheduleSubscriptionReminders, reconcileExpiredSubscriptions };
