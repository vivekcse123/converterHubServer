"use strict";
const express = require("express");
const router  = express.Router();
const career  = require("../controllers/career.controller");
const { protect } = require("../middleware/auth.middleware");
const { requiresPro } = require("../middleware/requiresPro.middleware");

// Every route needs a signed-in user.
router.use(protect);

/**
 * Job Tracker entitlement.
 *
 * The Angular component renders a full "Upgrade to Pro — Unlock Tracker"
 * paywall when auth.isPro() is false, so the product treats this as a Pro
 * feature. The API, however, had no entitlement check at all: every endpoint
 * sat behind `protect` only, so any signed-in free user could create, edit
 * and delete applications by calling it directly. A UI-only gate is no gate.
 *
 * READS stay open to any authenticated user, deliberately. If an account ever
 * accumulated entries — an earlier build, an admin grant that has since
 * lapsed, or a downgrade — locking them out of their own records would
 * destroy access to their data. They can still read and export it.
 *
 * WRITES require Pro, which is what the paywall already advertises.
 */

router.get("/stats",                   career.getCareerStats);
router.get("/jobs",                    career.getJobs);
router.post("/jobs",                   requiresPro, career.createJob);
router.patch("/jobs/:id",              requiresPro, career.updateJob);
router.delete("/jobs/:id",             requiresPro, career.deleteJob);
router.post("/jobs/:id/timeline",      requiresPro, career.addTimeline);

module.exports = router;
