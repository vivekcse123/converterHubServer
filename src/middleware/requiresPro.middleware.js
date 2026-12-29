"use strict";
const { error } = require("../utils/response");
const { resolveIsPro } = require("../utils/entitlement");

const requiresPro = (req, res, next) => {
  // Shared, time-aware check — this used to test `status === "active"` alone,
  // which kept granting Pro on a subscription whose period had long elapsed.
  if (!resolveIsPro(req.user)) {
    return error(res, "This feature requires a Pro subscription. Upgrade at /pricing.", 403);
  }
  next();
};

module.exports = { requiresPro };
