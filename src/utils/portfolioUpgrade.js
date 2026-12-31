"use strict";

/**
 * Lazy-upgrade helpers for the section-based Portfolio redesign.
 * There is no migration framework in this app, so old flat-field Portfolio
 * documents are upgraded to the new `sections`/`theme` shape on read, not via
 * a bulk migration script. These functions are pure — they never write to the
 * DB; the caller decides whether to persist the result (only on explicit
 * save/publish).
 */

// Must stay in step with the client's DEFAULT_THEME (portfolio.model.ts) and
// with Professional Minimal's own defaults in portfolio-templates.data.ts.
// A legacy document upgraded with a stale theme renders in a design its owner
// never chose, which reads as the redesign having broken their site.
const DEFAULT_THEME = {
  templateId:     "minimal",
  paletteId:      "ink",
  accentColor:    "#2563eb",
  secondaryColor: "#0ea5e9",
  backgroundLight: "",
  backgroundDark:  "",
  fontFamily:     "inter",
  headingFont:    "inter",
  typeScale:      "default",
  mode:           "light",
  layoutWidth:    "wide",
  radius:         "rounded",
  buttonStyle:    "solid",
  sectionSpacing: "default",
  navStyle:       "minimal",
  heroLayout:     "split",
  footerStyle:    "minimal",
  glassEffect:    false,
};

// v2 shipped eight templates; v3 ships five. A legacy doc may carry a retired
// id, so it is mapped rather than left pointing at a component that no longer
// exists (which would silently fall back to Professional Minimal).
const LEGACY_TEMPLATE_MAP = {
  aurora: "minimal", folio: "minimal",
  classic: "executive", lumen: "executive",
  noir: "devstudio", terminal: "devstudio",
  studio: "creative", pulse: "freelance",
};

const LIVE_TEMPLATES = ["minimal", "creative", "executive", "devstudio", "freelance"];

function resolveLegacyTheme(theme) {
  if (!theme || !theme.templateId) return Object.assign({}, DEFAULT_THEME);
  const id = LIVE_TEMPLATES.includes(theme.templateId)
    ? theme.templateId
    : (LEGACY_TEMPLATE_MAP[theme.templateId] || "minimal");
  return Object.assign({}, DEFAULT_THEME, theme, { templateId: id });
}

/** Builds a default `sections` array from a legacy flat Portfolio document. */
function buildSectionsFromLegacy(doc) {
  const sections = [];
  let order = 0;

  sections.push({
    id: "hero", type: "hero", enabled: true, order: order++,
    config: {
      headline:         doc.displayName || doc.username || "",
      subheadline:      doc.tagline || "",
      photoUrl:         doc.photoUrl || "",
      ctaLabel:         "",
      ctaUrl:           "",
      resumeCtaEnabled: !!doc.pinnedResumeId,
    },
  });

  if (doc.about) {
    sections.push({
      id: "about", type: "about", enabled: true, order: order++,
      config: { body: doc.about, highlights: [] },
    });
  }

  if (Array.isArray(doc.skills) && doc.skills.length) {
    sections.push({
      id: "skills", type: "skills", enabled: true, order: order++,
      config: { groups: [{ id: "grp-legacy", label: "Skills", items: doc.skills.map(s => ({ name: s.name, level: s.level })) }] },
    });
  }

  if (Array.isArray(doc.projects) && doc.projects.length) {
    sections.push({
      id: "projects", type: "projects", enabled: true, order: order++,
      config: {
        items: doc.projects.map(p => ({
          title: p.title, description: p.description, imageUrl: p.imageUrl,
          url: p.url, githubUrl: p.githubUrl, tags: p.tags || [], featured: !!p.featured,
        })),
      },
    });
  }

  sections.push({
    id: "contact", type: "contact", enabled: true, order: order++,
    config: {
      showEmail: !!doc.email, showPhone: !!doc.phone, showLocation: !!doc.location,
      showSocial: true, showForm: true, intro: "", whatsapp: "", ctaLabel: "Send message",
    },
  });

  return sections;
}

/** Returns a fully section-based snapshot built from a document's legacy flat fields. */
function upgradeLegacyPortfolio(doc) {
  return {
    username:        doc.username,
    isPublic:        doc.isPublic,
    displayName:     doc.displayName,
    tagline:         doc.tagline,
    about:           doc.about,
    photoUrl:        doc.photoUrl,
    location:        doc.location,
    email:           doc.email,
    phone:           doc.phone,
    social:          doc.social,
    pinnedResumeId:  doc.pinnedResumeId,
    metaTitle:       doc.metaTitle,
    metaDescription: doc.metaDescription,
    ogImageUrl:      doc.ogImageUrl,
    noIndex:         !!doc.noIndex,
    sections:        buildSectionsFromLegacy(doc),
    theme:           resolveLegacyTheme(doc.theme),
  };
}

/** Ensures a lean portfolio doc has a populated `draft` blob (upgrading legacy fields if needed). */
function withDraft(doc) {
  if (!doc) return doc;
  if (doc.draft && Object.keys(doc.draft).length > 0) return doc;
  return { ...doc, draft: upgradeLegacyPortfolio(doc) };
}

/** Ensures a lean portfolio doc has a populated `published` blob (upgrading legacy fields if needed). */
function withPublished(doc) {
  if (!doc) return doc;
  if (doc.published && Object.keys(doc.published).length > 0) return doc;
  return { ...doc, published: upgradeLegacyPortfolio(doc) };
}

/**
 * The shape `GET /api/public/portfolio/:username` is allowed to return.
 *
 * The endpoint used to answer with the whole Mongo document, which was wrong in
 * three separate ways:
 *
 *   - It shipped `draft`. That is unpublished work: a visitor could read what
 *     the owner was still writing, including sections they had switched off,
 *     by opening devtools on a live page. ~12 KB, and nobody's business.
 *   - It shipped the legacy flat fields *and* `sections`, which `withPublished`
 *     has by then already folded into the `published` blob. ~10 KB of the exact
 *     same content, twice.
 *   - It shipped `email` and `phone` from the document root regardless of the
 *     contact section's `showEmail` / `showPhone` toggles, so an owner who had
 *     deliberately hidden a phone number still published it as JSON.
 *
 * Together that was 37 KB where 6 KB was needed, on the one request that blocks
 * first paint of a published portfolio.
 *
 * Written as an allowlist, not a blocklist: a field added to the schema later
 * is private until someone names it here, which is the safe direction to fail.
 */
function publicPortfolioView(doc) {
  if (!doc) return doc;

  // Must run first — it is what makes the flat legacy fields redundant. A
  // pre-v3 document has an empty `published`, and this synthesises it from
  // those flat fields; stripping them before this point would empty the page.
  const full = withPublished(doc);
  const published = { ...(full.published || {}) };

  // Honour the owner's own visibility switches. `upgradeLegacyPortfolio` seeds
  // these from whether the field had a value, so a legacy document keeps
  // showing what it showed before.
  const contact = (published.sections || []).find((s) => s && s.type === "contact");
  const show = (contact && contact.config) || {};
  if (show.showEmail === false) delete published.email;
  if (show.showPhone === false) delete published.phone;

  return {
    _id:         full._id,
    username:    full.username,
    isPublic:    !!full.isPublic,
    status:      full.status || "draft",
    views:       full.views,
    publishedAt: full.publishedAt,
    updatedAt:   full.updatedAt,
    published,
  };
}

module.exports = { upgradeLegacyPortfolio, buildSectionsFromLegacy, withDraft, withPublished, publicPortfolioView, resolveLegacyTheme, DEFAULT_THEME };
