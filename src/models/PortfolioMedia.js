"use strict";
const mongoose = require("mongoose");

/**
 * Durable storage for portfolio images.
 *
 * ── Why the bytes live in Mongo ────────────────────────────────────────────
 *
 * Uploads used to be written only to `portfolio-media/` on the application's
 * local filesystem. That host has an ephemeral disk: anything written at
 * runtime is gone on the next deploy or restart. The symptom was images that
 * uploaded fine, appeared in the builder, and then 404'd on the published
 * site. Proven by request: an image committed into the repo returns 200 from
 * the deployed API, while one uploaded at runtime returns 404.
 *
 * S3 would be the usual answer and `services/storage.service.js` already
 * supports it, but no bucket or credentials are provisioned
 * (`AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_BUCKET_NAME` are
 * unset), so that path is inert today. Mongo is already the durable layer for
 * everything else in this app and survives deploys, so it is where the bytes
 * go until object storage exists. `storePortfolioImage` prefers S3
 * automatically if those variables are ever set.
 *
 * Size is not a concern in practice: every upload is re-encoded by sharp to
 * WebP at a maximum edge of 1600px (512x512 for avatars), which lands at
 * roughly 20-300KB — far below the 16MB BSON document limit. The controller
 * refuses anything over 8MB anyway rather than risking a write that cannot be
 * stored.
 */
const portfolioMediaSchema = new mongoose.Schema(
  {
    userId:   { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    // The UUID filename, which is also the public URL segment. Content is
    // addressed by (userId, filename), so one customer can never read or
    // delete another's image by guessing a name.
    filename:    { type: String, required: true, trim: true, maxlength: 120 },
    contentType: { type: String, required: true, default: "image/webp" },
    size:        { type: Number, required: true },
    /** The re-encoded image itself. Never the originally uploaded bytes. */
    data:        { type: Buffer, required: true },
    /** avatar | cover — which sharp profile produced it. */
    kind:        { type: String, enum: ["avatar", "cover"], default: "cover" },
  },
  { timestamps: true }
);

// The lookup the serving route performs on every image request.
portfolioMediaSchema.index({ userId: 1, filename: 1 }, { unique: true });

module.exports = mongoose.model("PortfolioMedia", portfolioMediaSchema);
