"use strict";
const express = require("express");
const { body } = require("express-validator");
const router = express.Router();
const coupon = require("../controllers/coupon.controller");
const { requirePermission } = require("../middleware/admin.middleware");
const { validate } = require("../middleware/validate.middleware");
const { DISCOUNT_TYPES } = require("../models/Coupon");
const { PAID_PLAN_KEYS } = require("../config/plans");

/**
 * Mounted at /api/admin/coupons by admin.routes.js, which has already applied
 * protect + restrictTo. Only the per-action permission is added here.
 *
 * Route order matters: "/analytics" is declared before "/:id", or Express
 * matches it as an id and the analytics call 404s on an ObjectId cast.
 */

const couponBody = [
  body("discountType").optional().isIn(DISCOUNT_TYPES),
  body("discountValue").optional().isInt({ min: 1 }),
  body("maxDiscountPaise").optional({ nullable: true }).isInt({ min: 0 }),
  body("minPurchasePaise").optional().isInt({ min: 0 }),
  body("maxRedemptions").optional({ nullable: true }).isInt({ min: 1 }),
  body("perUserLimit").optional().isInt({ min: 1 }),
  body("newUsersOnly").optional().isBoolean(),
  body("isActive").optional().isBoolean(),
  body("applicablePlans").optional().isArray(),
  body("applicablePlans.*").optional().isIn(PAID_PLAN_KEYS),
  body("startsAt").optional({ nullable: true }).isISO8601(),
  body("expiresAt").optional({ nullable: true }).isISO8601(),
];

router.get("/analytics", requirePermission("coupons.view"), coupon.getAnalytics);
router.get("/", requirePermission("coupons.view"), coupon.listCoupons);
router.get("/:id", requirePermission("coupons.view"), coupon.getCoupon);

router.post(
  "/",
  requirePermission("coupons.manage"),
  [body("code").isString().trim().isLength({ min: 3, max: 32 }), body("discountType").isIn(DISCOUNT_TYPES), body("discountValue").isInt({ min: 1 }), ...couponBody],
  validate,
  coupon.createCoupon,
);

router.patch("/:id", requirePermission("coupons.manage"), couponBody, validate, coupon.updateCoupon);
router.patch("/:id/active", requirePermission("coupons.manage"), [body("isActive").isBoolean()], validate, coupon.setActive);
router.delete("/:id", requirePermission("coupons.manage"), coupon.deleteCoupon);

module.exports = router;
