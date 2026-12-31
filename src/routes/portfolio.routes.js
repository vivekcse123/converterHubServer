"use strict";
const express = require("express");
const router  = express.Router();
const portfolio = require("../controllers/portfolio.controller");
const { protect } = require("../middleware/auth.middleware");

/**
 * Portfolio routes.
 *
 * `requiresPro` has been removed from save/publish/upload. Entitlement is now
 * enforced per *template* inside `saveDraft` — the two free templates are
 * usable and publishable by any signed-in customer, the three premium ones
 * require Pro. Gating these endpoints wholesale would have made the free tier,
 * and the upgrade flow the free tier exists to feed, impossible.
 *
 * Image upload is deliberately open to the free tier too: a portfolio without a
 * photo or project images is not a portfolio, and uploads are already
 * re-encoded, resized and size-capped by `portfolioMulter` + `sharp`.
 */
router.use(protect);

router.get("/",                         portfolio.getOwnPortfolio);
router.put("/",                         portfolio.saveDraft);
router.post("/publish",                 portfolio.publish);
router.post("/unpublish",               portfolio.unpublish);
router.post("/upload-image",            portfolio.uploadImage);
router.get("/media",                    portfolio.listMedia);
router.delete("/media/:filename",       portfolio.deleteMedia);
router.get("/messages",                 portfolio.listMessages);
router.patch("/messages/:id/read",       portfolio.markMessageRead);
router.delete("/messages/:id",           portfolio.deleteMessage);
router.get("/check-username/:username", portfolio.checkUsername);

module.exports = router;
