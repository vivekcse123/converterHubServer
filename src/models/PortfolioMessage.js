"use strict";
const mongoose = require("mongoose");

/**
 * An enquiry submitted through a published portfolio's contact form.
 *
 * Messages are persisted as well as emailed. Email delivery is best-effort —
 * `email.service.js` returns silently when SMTP is not configured — so storing
 * the message is what guarantees the customer can still reach their enquiry
 * rather than it being dropped into a void while the sender is told it sent.
 */
const portfolioMessageSchema = new mongoose.Schema(
  {
    // Owner of the portfolio the message was sent to.
    userId:      { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    portfolioId: { type: mongoose.Schema.Types.ObjectId, ref: "Portfolio", required: true, index: true },
    username:    { type: String, required: true, trim: true, lowercase: true, maxlength: 50 },

    // Sender-supplied, already trimmed and length-capped by the controller.
    name:    { type: String, required: true, trim: true, maxlength: 100 },
    email:   { type: String, required: true, trim: true, maxlength: 200 },
    subject: { type: String, trim: true, maxlength: 150 },
    message: { type: String, required: true, trim: true, maxlength: 4000 },

    // Request metadata, kept for abuse triage only.
    ip:        { type: String, trim: true, maxlength: 64 },
    userAgent: { type: String, trim: true, maxlength: 300 },

    readAt:    { type: Date, default: null },
    deletedAt: { type: Date, default: null, index: true },
  },
  { timestamps: true }
);

// The owner's inbox view: their messages, newest first.
portfolioMessageSchema.index({ userId: 1, createdAt: -1 });

module.exports = mongoose.model("PortfolioMessage", portfolioMessageSchema);
