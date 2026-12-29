"use strict";
const mongoose = require("mongoose");

/**
 * Section types the builder supports (v3).
 *
 * Exported so the controller can reject unknown types with a 400 instead of
 * letting Mongoose throw a ValidationError that surfaces as a 500 — a client
 * sending a type we don't know is a bad request, not a server fault.
 */
const SECTION_TYPES = [
  "hero", "about", "skills", "experience", "education",
  "projects", "services", "achievements", "certifications",
  "testimonials", "resume", "blog", "contact", "social", "custom",
];

const portfolioSchema = new mongoose.Schema(
  {
    // One portfolio per user. This unique index is the reason multi-portfolio
    // support is NOT available: the data model has no room for a second
    // document per account, and the subscription model prices one site.
    userId:   { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, unique: true },
    username: { type: String, required: true, unique: true, trim: true, lowercase: true, maxlength: 50,
                match: /^[a-z0-9_-]{3,50}$/ },
    isPublic: { type: Boolean, default: true },

    // Profile
    displayName: { type: String, trim: true, maxlength: 100 },
    tagline:     { type: String, trim: true, maxlength: 200 },
    about:       { type: String, trim: true, maxlength: 2000 },
    photoUrl:    { type: String, trim: true, maxlength: 500 },
    location:    { type: String, trim: true, maxlength: 100 },
    email:       { type: String, trim: true, maxlength: 200 },
    phone:       { type: String, trim: true, maxlength: 30 },

    // Social links
    social: {
      linkedin:  { type: String, trim: true, maxlength: 300 },
      github:    { type: String, trim: true, maxlength: 300 },
      twitter:   { type: String, trim: true, maxlength: 300 },
      website:   { type: String, trim: true, maxlength: 300 },
      youtube:   { type: String, trim: true, maxlength: 300 },
      instagram: { type: String, trim: true, maxlength: 300 },
      dribbble:  { type: String, trim: true, maxlength: 300 },
      behance:   { type: String, trim: true, maxlength: 300 },
    },

    // ── Legacy flat fields (v1) ──────────────────────────────────────────────
    // Retained, not removed: `portfolioUpgrade.js` reads them to build a
    // sections snapshot for accounts that have not saved since v2. Dropping
    // them would silently empty those portfolios.
    skills: [{ name: { type: String, trim: true }, level: { type: String, enum: ["beginner","intermediate","advanced","expert"], default: "intermediate" } }],
    projects: [
      {
        title:       { type: String, trim: true, maxlength: 200 },
        description: { type: String, trim: true, maxlength: 1000 },
        url:         { type: String, trim: true, maxlength: 300 },
        githubUrl:   { type: String, trim: true, maxlength: 300 },
        imageUrl:    { type: String, trim: true, maxlength: 500 },
        tags:        [{ type: String, trim: true }],
        featured:    { type: Boolean, default: false },
      },
    ],

    // Pinned resume (public slug)
    pinnedResumeId: { type: String },

    // SEO
    metaTitle:       { type: String, trim: true, maxlength: 100 },
    metaDescription: { type: String, trim: true, maxlength: 300 },
    ogImageUrl:      { type: String, trim: true, maxlength: 500 },
    noIndex:         { type: Boolean, default: false },

    views: { type: Number, default: 0 },

    // ── Admin moderation ─────────────────────────────────────────────────────
    featured:     { type: Boolean, default: false, index: true },
    isHidden:     { type: Boolean, default: false }, // admin-forced unpublish, distinct from the owner's own draft/published toggle
    hiddenReason: String,
    deletedAt:    { type: Date, default: null, index: true }, // soft delete

    // ── Section-based builder ───────────────────────────────────────────────
    // Ordered, typed sections. `config` is intentionally untyped (Mixed) so new
    // section fields can be added without a schema migration.
    sections: [
      {
        _id:     false,
        id:      { type: String, required: true },
        type:    { type: String, required: true, enum: SECTION_TYPES },
        enabled: { type: Boolean, default: true },
        // Redundant with array position (the frontend doesn't send this) —
        // stamped server-side from array index before every save.
        order:   { type: Number, default: 0 },
        config:  { type: mongoose.Schema.Types.Mixed, default: {} },
        style:   { type: mongoose.Schema.Types.Mixed, default: {} },
      },
    ],

    // Theme is Mixed rather than an enumerated sub-schema.
    //
    // v2 enumerated every value, which meant adding an appearance control (a
    // new button style, a new nav variant) required a schema change, and any
    // client sending a value the enum predated failed the whole save with a
    // ValidationError. The controller sanitises theme against an allow-list on
    // write instead, which coerces unknown values to a sane default rather than
    // rejecting the document.
    theme: { type: mongoose.Schema.Types.Mixed, default: {} },

    // draft vs published: the owner always edits `draft`; the public page
    // always reads `published`. Publishing is a one-way copy draft -> published.
    status:      { type: String, enum: ["draft", "published"], default: "draft" },
    draft:       { type: mongoose.Schema.Types.Mixed },
    published:   { type: mongoose.Schema.Types.Mixed },
    publishedAt: { type: Date },
  },
  { timestamps: true }
);

// username and userId already indexed via unique:true in field definitions above

const Portfolio = mongoose.model("Portfolio", portfolioSchema);

module.exports = Portfolio;
module.exports.SECTION_TYPES = SECTION_TYPES;
