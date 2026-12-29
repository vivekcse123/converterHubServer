"use strict";
const express = require("express");
const router  = express.Router();
const portfolio = require("../controllers/portfolio.controller");
const share   = require("../controllers/share.controller");
const { portfolioContactLimiter } = require("../middleware/rateLimit.middleware");

// Public (no auth) routes
router.get("/portfolio/:username", portfolio.getPublicPortfolio);

// Contact form on a published portfolio. Rate-limited per IP on top of the
// controller's honeypot and minimum-fill-time checks — this endpoint sends
// mail to a real inbox, so it is the one public surface worth defending hardest.
router.post("/portfolio/:username/contact", portfolioContactLimiter, portfolio.submitContactMessage);

router.get("/r/:slug",             share.getPublicResume);

module.exports = router;
