"use strict";

const { signGuestSession, newSessionId } = require("../utils/downloadToken");
const { success } = require("../utils/response");
const { FILE_EXPIRY_HOURS } = require("../config/constants");

/**
 * Issue a guest session so anonymous visitors can convert and download without
 * registering. The returned token is an identifier only — it authorizes no
 * downloads and confers no entitlements. Permission to fetch a specific output
 * comes from the per-file download token returned with each conversion.
 */
const createSession = async (req, res) => {
  const sessionId = newSessionId();
  return success(
    res,
    {
      sessionId,
      token: signGuestSession(sessionId),
      // Surfaced so the UI can tell users how long their files stay available.
      fileRetentionHours: FILE_EXPIRY_HOURS,
    },
    "Guest session created",
  );
};

module.exports = { createSession };
