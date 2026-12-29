"use strict";
const crypto = require("crypto");
const User   = require("../models/User");
const { getRazorpay, getPublicKeyId, getCredentials } = require("../config/razorpay");
const { success, error } = require("../utils/response");
const logger = require("../utils/logger");

// Shared with resume-pdf.service.js's watermark gate. This file used to carry
// its own 9-id copy while the gallery shipped 22, so 13 premium templates were
// advertised at ₹29 but rejected here as "not a premium template".
const { PREMIUM_TEMPLATE_IDS, TEMPLATE_PRICE_PAISE } = require("../config/premiumTemplates");

// POST /api/payments/create-order
const createOrder = async (req, res, next) => {
  try {
    const { templateId } = req.body;

    if (!PREMIUM_TEMPLATE_IDS.includes(templateId)) {
      return error(res, "This is not a premium template.", 400);
    }

    const alreadyOwned = (req.user.templatePurchases || []).some(
      (p) => p.templateId === templateId
    );
    if (alreadyOwned) {
      return error(res, "You have already purchased this template.", 400);
    }

    const razorpay = getRazorpay();
    const order = await razorpay.orders.create({
      amount:   TEMPLATE_PRICE_PAISE,
      currency: "INR",
      receipt:  `tpl_${templateId}_${Date.now()}`,
      notes:    { templateId, userId: req.user._id.toString() },
    });

    logger.info(`Razorpay order created: ${order.id} for template ${templateId} by user ${req.user._id}`);

    success(res, {
      orderId:    order.id,
      amount:     order.amount,
      currency:   order.currency,
      keyId:      getPublicKeyId(),
      templateId,
    });
  } catch (err) {
    next(err);
  }
};

// POST /api/payments/verify
const verifyPayment = async (req, res, next) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature, templateId } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature || !templateId) {
      return error(res, "Missing required payment fields.", 400);
    }

    if (!PREMIUM_TEMPLATE_IDS.includes(templateId)) {
      return error(res, "Invalid template ID.", 400);
    }

    // Verify Razorpay HMAC signature — NEVER trust the client alone
    const expected = crypto
      .createHmac("sha256", getCredentials().keySecret)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest("hex");

    if (expected !== razorpay_signature) {
      logger.warn(`Payment signature mismatch for order ${razorpay_order_id} by user ${req.user._id}`);
      return error(res, "Payment verification failed — signature mismatch.", 400);
    }

    // The signature covers only `order_id|payment_id`; `templateId` is an
    // unsigned body field. Without re-fetching the order, one genuine ₹29
    // payment could be replayed once per premium template — the ownership
    // check below is keyed per templateId, so each replay looked like a new
    // purchase — unlocking the entire premium catalogue for ₹29. The same
    // string is also signed by /api/subscriptions/verify-lifetime, so the
    // amount check keeps the two endpoints from being interchangeable.
    const order = await getRazorpay().orders.fetch(razorpay_order_id);

    if (order.notes?.templateId !== templateId) {
      logger.warn(`Template verify rejected: order ${razorpay_order_id} is for "${order.notes?.templateId}", claimed "${templateId}"`);
      return error(res, "This payment is not for the requested template.", 400);
    }
    if (order.notes?.userId && order.notes.userId !== req.user._id.toString()) {
      logger.warn(`Template verify rejected: order ${razorpay_order_id} belongs to ${order.notes.userId}, caller ${req.user._id}`);
      return error(res, "This payment does not belong to your account.", 403);
    }
    if (Number(order.amount) !== TEMPLATE_PRICE_PAISE) {
      logger.warn(`Template verify rejected: order ${razorpay_order_id} amount ${order.amount} != ${TEMPLATE_PRICE_PAISE}`);
      return error(res, "Payment amount does not match the template price.", 400);
    }

    // Idempotent: if already purchased, just return success
    const alreadyOwned = (req.user.templatePurchases || []).some(
      (p) => p.templateId === templateId
    );
    if (alreadyOwned) {
      return success(res, { templateId }, "Template already unlocked.");
    }

    await User.findByIdAndUpdate(req.user._id, {
      $push: {
        templatePurchases: {
          templateId,
          orderId:     razorpay_order_id,
          paymentId:   razorpay_payment_id,
          amount:      TEMPLATE_PRICE_PAISE,
          purchasedAt: new Date(),
        },
      },
    });

    logger.info(`Template ${templateId} unlocked for user ${req.user._id} via payment ${razorpay_payment_id}`);
    success(res, { templateId }, "Template unlocked successfully! 🎉");
  } catch (err) {
    next(err);
  }
};

// GET /api/payments/purchases  — returns the current user's purchased template IDs
const getPurchases = (req, res) => {
  const purchases   = req.user.templatePurchases || [];
  const templateIds = purchases.map((p) => p.templateId);
  success(res, { templateIds, purchases });
};

module.exports = { createOrder, verifyPayment, getPurchases };
