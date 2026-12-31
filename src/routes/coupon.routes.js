"use strict";
const express = require("express");
const { body } = require("express-validator");
const router = express.Router();
const coupon = require("../controllers/coupon.controller");
const { protect } = require("../middleware/auth.middleware");
const { validate } = require("../middleware/validate.middleware");
const { couponValidateLimiter } = require("../middleware/rateLimit.middleware");

/**
 * Customer-facing coupon pricing. Mounted at /api/coupons.
 *
 * Sign-in is required. Two of the eligibility rules - per-user limit and
 * new-customers-only - are about a specific account, so there is no honest
 * answer to give an anonymous caller, and allowing one would also turn this
 * into an unauthenticated oracle for brute-forcing codes.
 *
 * Rate limited on top of that: validation is cheap for us but each call is one
 * guess at a code, so an unbounded endpoint lets someone enumerate a campaign
 * before it launches.
 */
router.use(protect);

router.post(
  "/validate",
  couponValidateLimiter,
  [body("code").isString().trim().isLength({ min: 1, max: 32 }), body("plan").isString().trim().notEmpty()],
  validate,
  coupon.validateForCustomer,
);

module.exports = router;
