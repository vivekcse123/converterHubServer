"use strict";

/**
 * Daily usage window.
 *
 * THE BUG THIS FIXES
 * ──────────────────
 * `usage.aiRequestsToday`, `usage.atsScansToday` and `usage.conversionsToday`
 * were incremented on every use but NOTHING ever reset them. The schema has a
 * `usage.lastUsageReset` field, and three node-cron jobs exist (file cleanup,
 * self-ping, subscription reminders), but none of them touched usage. The only
 * reset was the manual admin "Reset usage" button — which did not even include
 * `atsScansToday`.
 *
 * So every "per day" limit in config/constants.js was really "per lifetime":
 *
 *   free : 3 AI requests ever,  2 ATS scans ever
 *   pro  : 50 AI requests ever, 20 ATS scans ever
 *
 * A paying Pro customer was permanently cut off from the AI assistant after 50
 * requests and from the ATS checker after 20 scans, and the AI path told them
 * "AI request limit reached for your plan. Upgrade to continue." — an upgrade
 * prompt shown to someone who had already paid. There was no self-service way
 * back; ATS could not be reset even by an admin.
 *
 * WHY LAZY RESET RATHER THAN A CRON JOB
 * ─────────────────────────────────────
 * A cron would have to sweep every user document daily, and it silently does
 * nothing while the process is down — on a platform that sleeps between
 * requests (see utils/selfPing.js) that is a real failure mode. Resetting on
 * read is O(1), self-healing after any downtime, and cannot drift: the stored
 * `lastUsageReset` is the single source of truth for which window a counter
 * belongs to.
 *
 * Day boundaries are UTC so the window does not shift with server timezone.
 */

/** UTC midnight for the instant `d`. */
function utcDayStart(d) {
  const t = new Date(d);
  return Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate());
}

/** True when `last` falls in an earlier UTC day than now. */
function isStale(last, now = new Date()) {
  if (!last) return true;                 // never stamped → treat as stale
  return utcDayStart(last) < utcDayStart(now);
}

/**
 * Returns the user's counters for the CURRENT window, resetting them first if
 * the stored window has rolled over.
 *
 * Mutates `user.usage` in memory so the caller's subsequent limit check sees
 * the fresh values, and persists the reset. The persist is a targeted
 * `updateOne` guarded on `lastUsageReset` still being stale, so two concurrent
 * requests cannot double-reset or clobber an increment that landed between.
 *
 * @param {import('mongoose').Model} User  the User model
 * @param {object} user                    a user doc or lean object
 * @returns {Promise<{conversionsToday:number, aiRequestsToday:number, atsScansToday:number}>}
 */
async function ensureDailyWindow(User, user) {
  const usage = user?.usage ?? {};
  if (!user?._id || !isStale(usage.lastUsageReset)) {
    return {
      conversionsToday: usage.conversionsToday ?? 0,
      aiRequestsToday:  usage.aiRequestsToday  ?? 0,
      atsScansToday:    usage.atsScansToday    ?? 0,
    };
  }

  const now = new Date();
  const fresh = { conversionsToday: 0, aiRequestsToday: 0, atsScansToday: 0 };

  // Only the request that still sees a stale stamp performs the write.
  await User.updateOne(
    { _id: user._id, $or: [
        { "usage.lastUsageReset": { $lt: new Date(utcDayStart(now)) } },
        { "usage.lastUsageReset": { $exists: false } },
      ] },
    { $set: { ...Object.fromEntries(Object.entries(fresh).map(([k, v]) => [`usage.${k}`, v])),
              "usage.lastUsageReset": now } },
  ).catch(() => { /* a failed reset must never block the request */ });

  // Reflect it locally so the caller's check uses the new window either way.
  user.usage = { ...usage, ...fresh, lastUsageReset: now };
  return fresh;
}

module.exports = { ensureDailyWindow, isStale, utcDayStart };
