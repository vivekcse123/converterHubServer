"use strict";
const path = require("path");
const fse = require("fs-extra");
const sharp = require("sharp");
const { v4: uuidv4 } = require("uuid");
const mongoose = require("mongoose");
const Portfolio = require("../models/Portfolio");
const PortfolioMedia = require("../models/PortfolioMedia");
const PortfolioMessage = require("../models/PortfolioMessage");
const User = require("../models/User");
const { withDraft, withPublished, publicPortfolioView, upgradeLegacyPortfolio, DEFAULT_THEME } = require("../utils/portfolioUpgrade");
const { success, error } = require("../utils/response");
const { PORTFOLIO_MEDIA_DIR } = require("../config/constants");
const { handlePortfolioImageUpload } = require("../config/portfolioMulter");
const { hasCapability } = require("../utils/entitlement");
const { CAP } = require("../config/plans");
const { sendPortfolioEnquiryEmail } = require("../services/email.service");
const logger = require("../utils/logger");

const SECTION_TYPES = Portfolio.SECTION_TYPES;

// ── Template entitlement ────────────────────────────────────────────────────
//
// Two templates are free to build and publish on; three require Pro. This is
// the authoritative check — the client's `canUseTemplate` is a UI affordance,
// not a boundary.
const FREE_TEMPLATES = ["minimal", "creative"];
const PREMIUM_TEMPLATES = ["executive", "devstudio", "freelance"];
const ALL_TEMPLATES = FREE_TEMPLATES.concat(PREMIUM_TEMPLATES);

// v2 shipped eight templates; v3 ships five. Retired ids resolve to their
// closest survivor so existing portfolios keep rendering instead of falling
// back to an unrelated design.
const LEGACY_TEMPLATE_MAP = {
  aurora: "minimal", folio: "minimal",
  classic: "executive", lumen: "executive",
  noir: "devstudio", terminal: "devstudio",
  studio: "creative", pulse: "freelance",
};

function resolveTemplateId(id) {
  if (!id) return "minimal";
  if (ALL_TEMPLATES.includes(id)) return id;
  return LEGACY_TEMPLATE_MAP[id] || "minimal";
}

// ── Theme sanitisation ──────────────────────────────────────────────────────
//
// `theme` is Mixed in the schema, so validation lives here. Values are coerced
// to a known default rather than rejected: a client sending an appearance value
// this build predates should not fail the customer's entire save.
const THEME_ENUMS = {
  paletteId:      null, // free-form id, length-capped below
  fontFamily:     ["inter", "poppins", "georgia", "jetbrains-mono"],
  headingFont:    ["inter", "poppins", "georgia", "jetbrains-mono"],
  typeScale:      ["compact", "default", "large"],
  mode:           ["light", "dark"],
  layoutWidth:    ["narrow", "wide"],
  radius:         ["sharp", "rounded", "pill"],
  buttonStyle:    ["solid", "outline", "soft"],
  sectionSpacing: ["compact", "default", "roomy"],
  navStyle:       ["minimal", "solid", "centered", "hidden"],
  heroLayout:     ["split", "centered", "stacked"],
  footerStyle:    ["minimal", "detailed", "cta"],
};

const HEX_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

function sanitizeColor(value, fallback) {
  return typeof value === "string" && HEX_RE.test(value.trim()) ? value.trim() : fallback;
}

function sanitizeTheme(raw) {
  const input = raw && typeof raw === "object" ? raw : {};
  const out = {
    templateId:  resolveTemplateId(input.templateId),
    paletteId:   typeof input.paletteId === "string" ? input.paletteId.slice(0, 40) : "custom",
    accentColor: sanitizeColor(input.accentColor, "#2563eb"),
    glassEffect: !!input.glassEffect,
  };

  // Optional colours: an empty string is meaningful (it means "use the
  // template default"), so it is preserved rather than coerced to a hex.
  out.secondaryColor = input.secondaryColor === "" ? "" : sanitizeColor(input.secondaryColor, "");

  // Backgrounds are stored per appearance mode. A single mode-independent
  // background was the cause of dark-template-in-light-mode rendering as
  // black text on a black page, so both slots travel separately and the
  // retired key is migrated rather than kept.
  out.backgroundLight = input.backgroundLight === "" ? "" : sanitizeColor(input.backgroundLight, "");
  out.backgroundDark  = input.backgroundDark === "" ? "" : sanitizeColor(input.backgroundDark, "");
  if (!out.backgroundLight && !out.backgroundDark && input.backgroundColor) {
    const migrated = sanitizeColor(input.backgroundColor, "");
    // `out.mode` is not assigned until the enum loop below, so read the input
    // directly — reading `out.mode` here would always be undefined and send
    // every migrated background to the light slot.
    if (input.mode === "dark") out.backgroundDark = migrated;
    else out.backgroundLight = migrated;
  }

  for (const [key, allowed] of Object.entries(THEME_ENUMS)) {
    if (!allowed) continue;
    out[key] = allowed.includes(input[key]) ? input[key] : allowed[0];
  }

  // `mode` and `typeScale` default to the middle/light option rather than the
  // first alphabetically-listed one, which is what the ramps are designed for.
  if (!THEME_ENUMS.typeScale.includes(input.typeScale)) out.typeScale = "default";
  if (!THEME_ENUMS.sectionSpacing.includes(input.sectionSpacing)) out.sectionSpacing = "default";

  return out;
}

// ── Section sanitisation ────────────────────────────────────────────────────

const MAX_SECTIONS = 40;

function sanitizeSections(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((s) => s && typeof s.id === "string" && SECTION_TYPES.includes(s.type))
    .slice(0, MAX_SECTIONS)
    .map((s, i) => ({
      id: String(s.id).slice(0, 80),
      type: s.type,
      enabled: s.enabled !== false,
      order: i,
      config: s.config && typeof s.config === "object" ? s.config : {},
      style: s.style && typeof s.style === "object" ? s.style : {},
    }));
}

// Resize/re-encode profiles. "avatar" cover-crops to a square for hero/profile
// photos; "cover" fits within a max edge for project/testimonial imagery.
const IMAGE_PROFILES = {
  avatar: (img) => img.resize(512, 512, { fit: "cover" }),
  cover:  (img) => img.resize(1600, 1600, { fit: "inside", withoutEnlargement: true }),
};

/** Resizes/re-encodes an uploaded image buffer and writes it to persistent storage. Returns its public URL. */
/** Mongo refuses documents over 16MB; stay well clear with a 8MB ceiling. */
const MAX_STORED_BYTES = 8 * 1024 * 1024;

/**
 * Resizes/re-encodes an uploaded image and stores it durably. Returns its
 * public URL.
 *
 * Mongo is the authoritative store, because the application host has an
 * ephemeral filesystem: anything written to `portfolio-media/` at runtime is
 * gone on the next deploy, which is why uploaded images used to 404 on the
 * published site while still rendering in the builder.
 *
 * The file is ALSO written to disk, but only as a cache. `express.static`
 * serves it on the hot path, and the Mongo-backed route below answers when
 * the disk copy is missing — which is the normal state after a deploy. A
 * failed disk write is therefore not an error worth failing the upload for.
 */
async function storePortfolioImage(userId, buffer, kind) {
  const profile = IMAGE_PROFILES[kind] ? kind : "cover";
  const filename = `${uuidv4()}.webp`;

  const encoded = await IMAGE_PROFILES[profile](sharp(buffer)).webp({ quality: 82 }).toBuffer();
  if (encoded.length > MAX_STORED_BYTES) {
    const err = new Error("That image is too large to store. Please use a smaller file.");
    err.statusCode = 400;
    throw err;
  }

  await PortfolioMedia.create({
    userId, filename, contentType: "image/webp", size: encoded.length,
    data: encoded, kind: profile,
  });

  try {
    const userDir = path.join(PORTFOLIO_MEDIA_DIR, String(userId));
    await fse.ensureDir(userDir);
    await fse.writeFile(path.join(userDir, filename), encoded);
  } catch (diskErr) {
    logger.warn(`Portfolio image disk cache failed (serving from Mongo): ${diskErr.message}`);
  }

  return `/portfolio-media/${userId}/${filename}`;
}

/**
 * GET /portfolio-media/:userId/:filename — the fallback behind express.static.
 *
 * Public on purpose: these are images on a published personal website. Access
 * is still scoped by the (userId, filename) pair, so one customer's UUID
 * cannot address another's image, and the filename is validated to a bare
 * basename so no path can escape.
 */
/**
 * Whether a user's portfolio is live, cached briefly.
 *
 * Every image request would otherwise cost a second query. 30 seconds is short
 * enough that an unpublish takes effect almost immediately, and the cache is
 * cleared outright by publish/unpublish so the common case is instant.
 */
const PUBLIC_STATE_TTL_MS = 30_000;
const publicStateCache = new Map();

function invalidatePublicState(userId) {
  publicStateCache.delete(String(userId));
}

async function ownerPortfolioIsPublic(userId) {
  const key = String(userId);
  const hit = publicStateCache.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;

  const live = await Portfolio.exists({
    userId, isPublic: true, status: "published", isHidden: { $ne: true }, deletedAt: null,
  });
  const value = !!live;
  publicStateCache.set(key, { value, expires: Date.now() + PUBLIC_STATE_TTL_MS });
  return value;
}

/**
 * GET/HEAD /portfolio-media/:userId/:filename — the fallback behind express.static.
 *
 * ── On access control ──────────────────────────────────────────────────────
 *
 * Reads are by capability URL: the filename is a server-generated UUID, so the
 * path is unguessable, and it is always scoped by (userId, filename) so one
 * account's id can never address another's image.
 *
 * Reads are deliberately NOT hard-gated on the portfolio being published. The
 * builder previews a draft with plain `<img src>` tags, which carry no
 * Authorization header, so gating would leave every unpublished portfolio
 * showing broken images in its own editor. Closing that properly needs signed
 * URLs, which would change the stored URL format and break existing links.
 *
 * What visibility does change is caching: a live portfolio's images are
 * `public, immutable` and may be held by shared caches, while a draft's are
 * `private, no-store` and marked noindex, so an unpublished image is never
 * retained by a CDN or surfaced by a crawler.
 *
 * ── On memory ──────────────────────────────────────────────────────────────
 *
 * Metadata is fetched first and the bytes only when they are actually going to
 * be written. A conditional request that revalidates, and every HEAD, therefore
 * costs no image memory at all.
 */
const serveMedia = async (req, res, next) => {
  try {
    const { userId, filename } = req.params;
    if (!filename || filename !== path.basename(filename)) return res.status(400).end();
    if (!mongoose.Types.ObjectId.isValid(userId)) return res.status(404).end();

    const meta = await PortfolioMedia.findOne({ userId, filename }).select("-data").lean();
    if (!meta) return res.status(404).end();

    // Strong ETag: filenames are content-addressed UUIDs that are never reused,
    // so a given (id, size) pair always denotes the same bytes.
    const etag = `"${meta._id}-${meta.size}"`;
    const isOwner = req.user && String(req.user._id) === String(userId);
    const isLive = await ownerPortfolioIsPublic(userId);

    res.setHeader("ETag", etag);
    res.setHeader("Content-Type", meta.contentType || "image/webp");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Last-Modified", new Date(meta.updatedAt || meta.createdAt).toUTCString());

    if (isLive) {
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    } else {
      // Draft or unpublished: never let a shared cache keep it, never index it.
      res.setHeader("Cache-Control", "private, no-store, max-age=0, must-revalidate");
      res.setHeader("X-Robots-Tag", "noindex, noimageindex");
    }
    if (isOwner) res.setHeader("X-Media-Owner", "true");

    // Revalidation: answer before the bytes are ever read out of Mongo.
    if (req.headers["if-none-match"] === etag) return res.status(304).end();

    res.setHeader("Content-Length", String(meta.size));
    if (req.method === "HEAD") return res.end();

    const full = await PortfolioMedia.findById(meta._id).select("data").lean();
    if (!full || !full.data) return res.status(404).end();
    const buf = Buffer.isBuffer(full.data) ? full.data : Buffer.from(full.data.buffer || full.data);
    res.end(buf);
  } catch (err) { next(err); }
};

const IDENTITY_FIELDS = [
  "username", "isPublic", "displayName", "tagline", "about", "photoUrl",
  "location", "email", "phone", "social", "pinnedResumeId",
  "metaTitle", "metaDescription", "ogImageUrl", "noIndex",
];

function pickIdentity(body) {
  const out = {};
  for (const key of IDENTITY_FIELDS) {
    if (body[key] !== undefined) out[key] = body[key];
  }
  if (out.noIndex !== undefined) out.noIndex = !!out.noIndex;
  return out;
}

/**
 * Whether the draft differs from what is currently published.
 *
 * Compared on the serialised snapshots because both are Mixed blobs with no
 * stable key order guarantee from Mongo — a deep compare of the JSON is cheaper
 * to maintain than a field-by-field diff, and only has to answer "is there
 * anything to publish".
 */
function computeUnpublishedChanges(doc) {
  if (!doc || doc.status !== "published") return false;
  if (!doc.published) return true;
  try {
    return JSON.stringify(doc.draft || {}) !== JSON.stringify(doc.published || {});
  } catch {
    return true;
  }
}

/** Adds derived, non-persisted fields the client needs. */
function decorate(doc) {
  if (!doc) return doc;
  return Object.assign({}, doc, { hasUnpublishedChanges: computeUnpublishedChanges(doc) });
}

// GET /api/portfolio  (own — always reflects the draft being edited)
const getOwnPortfolio = async (req, res, next) => {
  try {
    const doc = await Portfolio.findOne({ userId: req.user._id, deletedAt: null }).lean();
    if (!doc) return success(res, { portfolio: null });
    success(res, { portfolio: decorate(withDraft(doc)) });
  } catch (err) { next(err); }
};

// PUT /api/portfolio  (create or update draft; upsert)
const saveDraft = async (req, res, next) => {
  try {
    const { username, sections, theme } = req.body;

    if (username) {
      const existing = await Portfolio.findOne({ username, userId: { $ne: req.user._id } });
      if (existing) return error(res, "Username already taken", 409);
    }

    const current = await Portfolio.findOne({ userId: req.user._id }).lean();
    const nextTheme = sanitizeTheme(theme);
    const currentTemplate = resolveTemplateId(current && current.theme && current.theme.templateId);

    // Premium templates are paid — but only to SWITCH TO one. A customer
    // whose subscription lapsed while already on a premium template keeps
    // saving normally; locking them out of their own content would risk losing
    // work over a billing state, which is a disproportionate response.
    //
    // Asks for the CAPABILITY, not for Pro. The Portfolio Only plan (₹149/yr)
    // buys exactly this and nothing else, so a `resolveIsPro` check here would
    // refuse the one thing those customers actually paid for.
    if (
      PREMIUM_TEMPLATES.includes(nextTheme.templateId) &&
      nextTheme.templateId !== currentTemplate &&
      !hasCapability(req.user, CAP.PORTFOLIO_PREMIUM_TEMPLATES)
    ) {
      return error(
        res,
        "That template is part of Pro or the Portfolio Only plan. " +
        "Professional Minimal and Creative Portfolio are free to use and publish.",
        403
      );
    }

    const identity = pickIdentity(req.body);
    const normalizedSections = sanitizeSections(sections);
    const draftSnapshot = Object.assign({}, identity, {
      sections: normalizedSections,
      theme: nextTheme,
    });

    const update = Object.assign({}, identity, {
      sections: normalizedSections,
      theme: nextTheme,
      draft: draftSnapshot,
      userId: req.user._id,
    });

    const portfolio = await Portfolio.findOneAndUpdate(
      { userId: req.user._id },
      update,
      { new: true, upsert: true, runValidators: true }
    ).lean();

    success(res, { portfolio: decorate(withDraft(portfolio)) });
  } catch (err) {
    if (err && err.code === 11000) return error(res, "Username already taken", 409);
    if (err && err.name === "ValidationError") return error(res, err.message, 400);
    next(err);
  }
};

// POST /api/portfolio/publish  (copy draft -> published)
const publish = async (req, res, next) => {
  try {
    const doc = await Portfolio.findOne({ userId: req.user._id });
    if (!doc) return error(res, "Save a draft before publishing", 404);
    if (!doc.username) return error(res, "Claim a portfolio URL before publishing", 400);

    const draftSnapshot = doc.draft && Object.keys(doc.draft).length > 0
      ? doc.draft
      : upgradeLegacyPortfolio(doc.toObject());

    doc.published   = draftSnapshot;
    doc.status      = "published";
    doc.publishedAt = new Date();
    // Publishing after an unpublish has to put the page back online. Without
    // this, "Publish" appeared to succeed while `isPublic:false` kept the
    // public route returning 404.
    doc.isPublic    = true;
    await doc.save();
    invalidatePublicState(req.user._id);

    success(res, { portfolio: decorate(withDraft(doc.toObject())) });
  } catch (err) { next(err); }
};

// POST /api/portfolio/unpublish  (take the live page down; keeps `published` snapshot intact for re-publish)
const unpublish = async (req, res, next) => {
  try {
    const doc = await Portfolio.findOneAndUpdate(
      { userId: req.user._id },
      { isPublic: false },
      { new: true }
    ).lean();
    if (!doc) return error(res, "Portfolio not found", 404);
    invalidatePublicState(req.user._id);
    success(res, { portfolio: decorate(withDraft(doc)) });
  } catch (err) { next(err); }
};

// POST /api/portfolio/upload-image  (multipart form: image file + optional "kind" = avatar|cover)
const uploadImage = async (req, res, next) => {
  try {
    await handlePortfolioImageUpload(req, res);
    if (!req.file) return error(res, "No image file provided", 400);
    const url = await storePortfolioImage(req.user._id, req.file.buffer, req.body.kind);
    success(res, { url });
  } catch (err) {
    if (err.message && err.message.startsWith("Unsupported image type")) return error(res, err.message, 400);
    if (err.statusCode === 400) return error(res, err.message, 400);
    next(err);
  }
};

// GET /api/portfolio/media  (list previously uploaded images for reuse)
const listMedia = async (req, res, next) => {
  try {
    const userId = String(req.user._id);
    const stored = await PortfolioMedia.find({ userId: req.user._id })
      .select("filename size createdAt")
      .sort({ createdAt: -1 })
      .lean();

    const media = stored.map((m) => ({
      url: `/portfolio-media/${userId}/${m.filename}`,
      filename: m.filename,
      uploadedAt: m.createdAt,
    }));

    // Images uploaded before durable storage existed live only on disk. Union
    // them in so a customer's older uploads do not vanish from the picker.
    try {
      const userDir = path.join(PORTFOLIO_MEDIA_DIR, userId);
      if (await fse.pathExists(userDir)) {
        const known = new Set(media.map((m) => m.filename));
        for (const filename of await fse.readdir(userDir)) {
          if (!filename.endsWith(".webp") || known.has(filename)) continue;
          const stat = await fse.stat(path.join(userDir, filename));
          media.push({ url: `/portfolio-media/${userId}/${filename}`, filename, uploadedAt: stat.mtime });
        }
      }
    } catch { /* disk is a cache; its absence is normal after a deploy */ }

    media.sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt));
    success(res, { media });
  } catch (err) { next(err); }
};

// DELETE /api/portfolio/media/:filename
const deleteMedia = async (req, res, next) => {
  try {
    const { filename } = req.params;
    // Reject anything that isn't a bare filename — blocks path traversal (../, /, etc.)
    if (!filename || filename !== path.basename(filename)) {
      return error(res, "Invalid filename", 400);
    }

    // Scoped to the caller: a filename alone can never reach another account's
    // image, because the query is always (userId, filename).
    const removed = await PortfolioMedia.deleteOne({ userId: req.user._id, filename });

    const filePath = path.join(PORTFOLIO_MEDIA_DIR, String(req.user._id), filename);
    const onDisk = await fse.pathExists(filePath);
    if (onDisk) await fse.remove(filePath);

    if (!removed.deletedCount && !onDisk) return error(res, "File not found", 404);
    success(res, {}, "Image deleted");
  } catch (err) { next(err); }
};

// GET /api/portfolio/check-username/:username
const checkUsername = async (req, res, next) => {
  try {
    const taken = !!(await Portfolio.findOne({ username: req.params.username }));
    success(res, { username: req.params.username, available: !taken });
  } catch (err) { next(err); }
};

// GET /api/portfolio/messages  (owner's enquiry inbox)
const listMessages = async (req, res, next) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 100);
    const messages = await PortfolioMessage
      .find({ userId: req.user._id, deletedAt: null })
      .sort({ createdAt: -1 })
      .limit(limit)
      .select("-ip -userAgent")
      .lean();
    success(res, { messages });
  } catch (err) { next(err); }
};

// PATCH /api/portfolio/messages/:id/read   { read?: boolean }
//
// `readAt` has been on the schema since the model was written but nothing ever
// set it, because there was no UI to read a message in. Scoped to the caller's
// own userId, so an id belonging to someone else matches nothing and 404s
// rather than exposing or mutating another owner's enquiry.
const markMessageRead = async (req, res, next) => {
  try {
    const read = req.body?.read !== false; // default: mark as read
    const msg = await PortfolioMessage.findOneAndUpdate(
      { _id: req.params.id, userId: req.user._id, deletedAt: null },
      { readAt: read ? new Date() : null },
      { new: true },
    ).select("-ip -userAgent").lean();
    if (!msg) return error(res, "Message not found", 404);
    success(res, { message: msg });
  } catch (err) { next(err); }
};

// DELETE /api/portfolio/messages/:id
//
// Soft delete: `deletedAt` is already the filter every read path uses. A hard
// delete would destroy the only stored copy of an enquiry whose email delivery
// may have silently failed (email.service.js is best-effort by design).
const deleteMessage = async (req, res, next) => {
  try {
    const msg = await PortfolioMessage.findOneAndUpdate(
      { _id: req.params.id, userId: req.user._id, deletedAt: null },
      { deletedAt: new Date() },
      { new: true },
    ).select("_id").lean();
    if (!msg) return error(res, "Message not found", 404);
    success(res, { id: String(msg._id) });
  } catch (err) { next(err); }
};

// GET /api/public/portfolio/:username  (public, no auth — reads `published` only)
//
// `publicPortfolioView` is what makes the "published only" in that line true.
// Before it, this handler returned the raw document, `draft` included.
const getPublicPortfolio = async (req, res, next) => {
  try {
    const portfolio = await Portfolio.findOne({
      username: req.params.username, isPublic: true, isHidden: { $ne: true }, deletedAt: null,
    })
      // `draft` is the single largest field on the document and is never part
      // of a public response. Excluding it at the database saves reading and
      // decoding it, not just sending it.
      .select("-draft")
      .lean();
    if (!portfolio) return error(res, "Portfolio not found", 404);
    Portfolio.findByIdAndUpdate(portfolio._id, { $inc: { views: 1 } }).catch(() => {});
    success(res, { portfolio: publicPortfolioView(portfolio) });
  } catch (err) { next(err); }
};

// ── Contact form ────────────────────────────────────────────────────────────

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
/** Fastest a human plausibly fills and submits the form. Bots post instantly. */
const MIN_FILL_MS = 1500;

const str = (value, max) => (typeof value === "string" ? value.trim().slice(0, max) : "");

// POST /api/public/portfolio/:username/contact
const submitContactMessage = async (req, res, next) => {
  try {
    // Honeypot: a field no human sees. Answered with a 200 rather than an
    // error, so a bot gets no signal that it was detected — while nothing is
    // stored or sent.
    if (str(req.body.website, 200)) {
      return success(res, {}, "Message sent");
    }

    const elapsed = Number(req.body.elapsedMs);
    if (!Number.isFinite(elapsed) || elapsed < MIN_FILL_MS) {
      return error(res, "That was too quick — please try again.", 400);
    }

    const name = str(req.body.name, 100);
    const email = str(req.body.email, 200);
    const subject = str(req.body.subject, 150);
    const message = str(req.body.message, 4000);

    if (!name) return error(res, "Please add your name.", 400);
    if (!EMAIL_RE.test(email)) return error(res, "Please add a valid email address.", 400);
    if (message.length < 10) return error(res, "Please write a message of at least 10 characters.", 400);

    // Only a live portfolio accepts enquiries. An unpublished or hidden one
    // must not act as an open relay to its owner's inbox.
    const portfolio = await Portfolio.findOne({
      username: String(req.params.username || "").toLowerCase(),
      isPublic: true,
      isHidden: { $ne: true },
      deletedAt: null,
      status: "published",
    }).lean();
    if (!portfolio) return error(res, "Portfolio not found", 404);

    const stored = await PortfolioMessage.create({
      userId: portfolio.userId,
      portfolioId: portfolio._id,
      username: portfolio.username,
      name, email, subject, message,
      ip: req.ip,
      userAgent: str(req.get("user-agent"), 300),
    });

    // Delivery is best-effort and must not fail the request: the message is
    // already persisted, so a dead SMTP config costs the owner a notification,
    // not the enquiry itself.
    try {
      const owner = await User.findById(portfolio.userId).select("email name").lean();
      const to = (portfolio.published && portfolio.published.email) || portfolio.email || (owner && owner.email);
      if (to) {
        await sendPortfolioEnquiryEmail({
          to,
          ownerName: (portfolio.published && portfolio.published.displayName) || portfolio.displayName || (owner && owner.name) || "there",
          username: portfolio.username,
          from: { name, email },
          subject,
          message,
        });
      }
    } catch (mailErr) {
      logger.error(`Portfolio enquiry email failed for ${portfolio.username}: ${mailErr.message}`);
    }

    success(res, { id: stored._id }, "Message sent");
  } catch (err) { next(err); }
};

module.exports = {
  getOwnPortfolio,
  saveDraft,
  publish,
  unpublish,
  uploadImage,
  listMedia,
  deleteMedia,
  checkUsername,
  listMessages,
  markMessageRead,
  deleteMessage,
  getPublicPortfolio,
  submitContactMessage,
  serveMedia,
  // Exported for tests/checkers.
  sanitizeTheme,
  sanitizeSections,
  resolveTemplateId,
  FREE_TEMPLATES,
  PREMIUM_TEMPLATES,
};
