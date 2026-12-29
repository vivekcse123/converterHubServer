"use strict";

const express = require("express");
const { createSession } = require("../controllers/guest.controller");
const { guestSessionLimiter } = require("../middleware/rateLimit.middleware");

const router = express.Router();

// Public by design — this is the entry point for logged-out use.
router.post("/session", guestSessionLimiter, createSession);

module.exports = router;
