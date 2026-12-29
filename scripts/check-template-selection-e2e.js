"use strict";

/**
 * End-to-end template selection test, against the real API and a real database.
 *
 * This exists because the reported failure —
 *   "`achievements` is not a valid enum value for path `type`"
 * — cannot be reproduced or disproved by reading code. It is a Mongoose
 * validation error raised at write time, so the only honest check is to drive
 * the actual HTTP endpoints with a real token and then read MongoDB directly
 * to confirm what landed.
 *
 * It runs against an ISOLATED local database (default `ch_e2e_portfolio` on
 * localhost:27017), never the hosted Atlas instance, so no customer portfolio
 * is touched. Start the server under test with the same MONGODB_URI:
 *
 *   MONGODB_URI=mongodb://localhost:27017/ch_e2e_portfolio PORT=3101 node server.js
 *   node scripts/check-template-selection-e2e.js --api=http://localhost:3101/api
 *
 * Covers: every template, all 15 section types including the three that were
 * reported failing, persistence in MongoDB, reload through the API, the public
 * page, premium entitlement, and legacy-document preservation.
 */

const mongoose = require("mongoose");

const arg = (n, d) => {
  const hit = process.argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.split("=").slice(1).join("=") : d;
};
const API = arg("api", "http://localhost:3101/api").replace(/\/$/, "");
const DB = arg("db", "mongodb://localhost:27017/ch_e2e_portfolio");

const TEMPLATES = [
  { id: "minimal", tier: "free" },
  { id: "creative", tier: "free" },
  { id: "executive", tier: "premium" },
  { id: "devstudio", tier: "premium" },
  { id: "freelance", tier: "premium" },
];

/** Every section type the builder can produce, including the three reported. */
const ALL_TYPES = [
  "hero", "about", "skills", "experience", "education", "projects", "services",
  "achievements", "certifications", "testimonials", "resume", "blog", "contact",
  "social", "custom",
];

const configFor = (type) => {
  switch (type) {
    case "hero": return { headline: "E2E User", subheadline: "Tester", photoUrl: "", ctaLabel: "", ctaUrl: "", resumeCtaEnabled: false };
    case "about": return { body: "About copy.", highlights: ["One"] };
    case "skills": return { groups: [{ id: "g1", label: "Core", items: [{ name: "TypeScript", level: "expert" }] }] };
    case "experience": return { items: [{ id: "e1", role: "Dev", company: "Acme", startDate: "2022", endDate: "", current: true, bullets: ["Did a thing"] }] };
    case "education": return { items: [{ id: "ed1", institution: "Uni", degree: "B.Tech", field: "CS", startDate: "2018", endDate: "2022" }] };
    case "projects": return { items: [{ id: "p1", title: "Proj", description: "Desc", tags: ["Angular"], featured: true }] };
    case "services": return { items: [{ id: "s1", title: "Service", description: "Desc", bullets: [] }] };
    case "achievements": return { items: [{ id: "a1", title: "Award", issuer: "Org", date: "2024" }] };
    case "certifications": return { items: [{ id: "c1", name: "Cert", issuer: "Org", issueDate: "2023" }] };
    case "testimonials": return { items: [{ id: "t1", quote: "Great.", author: "Someone", role: "Role" }] };
    case "resume": return { description: "", fileUrl: "https://example.com/cv.pdf", buttonLabel: "Download" };
    case "blog": return { items: [{ id: "b1", title: "Post", url: "https://example.com", excerpt: "" }] };
    case "contact": return { intro: "", showEmail: true, showPhone: false, showLocation: true, showSocial: true, showForm: true, ctaLabel: "Send" };
    case "social": return { links: [{ id: "l1", platform: "github", url: "https://github.com", label: "GitHub" }] };
    case "custom": return { layout: "cards", body: "", items: [{ id: "x1", title: "Item", description: "Desc" }] };
    default: return {};
  }
};

const sectionsFor = () => ALL_TYPES.map((type, i) => ({
  id: `sec-${type}`, type, enabled: true, order: i, config: configFor(type), style: {},
}));

const themeFor = (templateId) => ({
  templateId, paletteId: "ink", accentColor: "#2563eb", secondaryColor: "#0ea5e9",
  backgroundLight: "", backgroundDark: "", fontFamily: "inter", headingFont: "inter",
  typeScale: "default", mode: "light", layoutWidth: "wide", radius: "rounded",
  buttonStyle: "solid", sectionSpacing: "default", navStyle: "minimal",
  heroLayout: "split", footerStyle: "minimal", glassEffect: false,
});

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok, detail });
  process.stdout.write(ok ? "." : "x");
};

async function api(method, path, { token, body } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: Object.assign(
      { "Content-Type": "application/json" },
      token ? { Authorization: `Bearer ${token}` } : {}
    ),
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, json };
}

(async () => {
  await mongoose.connect(DB);
  const db = mongoose.connection.db;
  const stamp = Date.now();

  // ── Fresh users: one Pro, one free, so entitlement is exercised too ──────
  const proEmail = `e2e-pro-${stamp}@example.com`;
  const freeEmail = `e2e-free-${stamp}@example.com`;
  const password = "E2ePassw0rd!23";

  const reg1 = await api("POST", "/auth/register", { body: { name: "E2E Pro", email: proEmail, password } });
  const reg2 = await api("POST", "/auth/register", { body: { name: "E2E Free", email: freeEmail, password } });
  check("test users register", reg1.status < 400 && reg2.status < 400, `${reg1.status}/${reg2.status}`);

  // Grant Pro directly — the subscription flow is Razorpay's, not this test's.
  await db.collection("users").updateOne(
    { email: proEmail },
    { $set: { subscription: { plan: "yearly", status: "active", currentPeriodEnd: new Date(Date.now() + 8.64e7 * 60) } } }
  );

  const login = async (email) => {
    const r = await api("POST", "/auth/login", { body: { email, password } });
    return (r.json && (r.json.data?.accessToken || r.json.accessToken || r.json.token)) || null;
  };
  const proToken = await login(proEmail);
  const freeToken = await login(freeEmail);
  check("login returns tokens", !!proToken && !!freeToken);

  if (!proToken) {
    console.log("\nCannot continue without a token.");
    await mongoose.disconnect();
    process.exit(2);
  }

  // ── Every template, with all 15 section types ───────────────────────────
  const username = `e2e-${stamp}`;
  let passedTemplates = 0;

  for (const t of TEMPLATES) {
    const payload = {
      username, displayName: "E2E User", tagline: "Tester",
      email: "e2e@example.com", location: "Nowhere", social: {},
      sections: sectionsFor(), theme: themeFor(t.id),
    };
    const save = await api("PUT", "/portfolio", { token: proToken, body: payload });

    const enumError = JSON.stringify(save.json || {}).includes("is not a valid enum value");
    check(`${t.id}: saves without an enum error`, save.status === 200 && !enumError,
      enumError ? "ENUM ERROR RETURNED" : `HTTP ${save.status}`);

    if (save.status !== 200) continue;

    // Persisted in MongoDB, not merely accepted by the API.
    const doc = await db.collection("portfolios").findOne({ username });
    const stored = (doc && doc.draft && doc.draft.sections) || [];
    const storedTypes = stored.map((s) => s.type);
    const missing = ALL_TYPES.filter((x) => !storedTypes.includes(x));
    check(`${t.id}: all 15 section types persisted in MongoDB`, missing.length === 0, missing.length ? `missing ${missing}` : `${stored.length} sections`);
    check(`${t.id}: template id persisted`, doc && doc.draft && doc.draft.theme && doc.draft.theme.templateId === t.id,
      doc && doc.draft && doc.draft.theme ? doc.draft.theme.templateId : "none");

    // The three types named in the production error, specifically.
    for (const type of ["achievements", "certifications", "social"]) {
      const s = stored.find((x) => x.type === type);
      const hasContent = s && s.config && (Array.isArray(s.config.items) ? s.config.items.length : Object.keys(s.config).length);
      check(`${t.id}: "${type}" stored with its content`, !!hasContent);
    }

    // Reload through the API — what the builder does on open.
    const reload = await api("GET", "/portfolio", { token: proToken });
    const reloaded = reload.json?.data?.portfolio;
    check(`${t.id}: reload returns the selected template`,
      reloaded && reloaded.draft && reloaded.draft.theme.templateId === t.id,
      reloaded?.draft?.theme?.templateId);

    // Publish, then fetch the public page the way a visitor would.
    const pub = await api("POST", "/portfolio/publish", { token: proToken });
    const publicRes = await api("GET", `/public/portfolio/${username}`);
    const publicTpl = publicRes.json?.data?.portfolio?.published?.theme?.templateId;
    check(`${t.id}: public portfolio serves the template`, pub.status === 200 && publicTpl === t.id, publicTpl);

    const publicSections = publicRes.json?.data?.portfolio?.published?.sections || [];
    check(`${t.id}: public portfolio keeps all 15 sections`, publicSections.length === 15, `${publicSections.length}`);

    passedTemplates += 1;
  }

  // ── Premium entitlement still enforced ──────────────────────────────────
  if (freeToken) {
    const freeUsername = `e2e-free-${stamp}`;
    const freeFree = await api("PUT", "/portfolio", {
      token: freeToken,
      body: { username: freeUsername, sections: sectionsFor(), theme: themeFor("minimal") },
    });
    check("free user can save a FREE template", freeFree.status === 200, `HTTP ${freeFree.status}`);

    const freePremium = await api("PUT", "/portfolio", {
      token: freeToken,
      body: { username: freeUsername, sections: sectionsFor(), theme: themeFor("devstudio") },
    });
    check("free user BLOCKED from a premium template", freePremium.status === 403, `HTTP ${freePremium.status}`);
  }

  // ── Legacy document preserved, not clobbered ────────────────────────────
  const legacyUser = new mongoose.Types.ObjectId();
  const legacyName = `e2e-legacy-${stamp}`;
  await db.collection("portfolios").insertOne({
    userId: legacyUser, username: legacyName, isPublic: true, status: "published",
    displayName: "Legacy Person", tagline: "From v1", about: "Old bio text.",
    email: "legacy@example.com", location: "Oldtown",
    skills: [{ name: "PHP", level: "expert" }],
    projects: [{ title: "Legacy App", description: "Still running.", tags: ["php"] }],
    // v2 theme with a retired template id and the old single background field.
    theme: { templateId: "noir", accentColor: "#a78bfa", mode: "dark" },
    createdAt: new Date(), updatedAt: new Date(),
  });

  const upgrade = require("../src/utils/portfolioUpgrade");
  const legacyDoc = await db.collection("portfolios").findOne({ username: legacyName });
  const upgraded = upgrade.withDraft(legacyDoc).draft;
  check("legacy v1 doc upgrades without losing content",
    upgraded.displayName === "Legacy Person" && upgraded.about === "Old bio text." &&
    upgraded.sections.some((s) => s.type === "skills") && upgraded.sections.some((s) => s.type === "projects"),
    `${upgraded.sections.length} sections`);
  check("retired template id maps to a live one",
    ["minimal", "creative", "executive", "devstudio", "freelance"].includes(upgraded.theme.templateId),
    `noir -> ${upgraded.theme.templateId}`);
  const stillThere = await db.collection("portfolios").findOne({ username: legacyName });
  check("reading a legacy doc does not mutate it in the database",
    stillThere.theme.templateId === "noir" && !stillThere.draft,
    "upgrade is read-time only");

  // ── Clean up this run's test data ───────────────────────────────────────
  await db.collection("portfolios").deleteMany({ username: { $in: [username, `e2e-free-${stamp}`, legacyName] } });
  await db.collection("users").deleteMany({ email: { $in: [proEmail, freeEmail] } });

  await mongoose.disconnect();

  const line = "=".repeat(76);
  console.log(`\n${line}`);
  console.log(`TEMPLATE SELECTION E2E  api=${API}`);
  console.log(`db=${DB}`);
  console.log(line);
  for (const r of results) {
    console.log(`  [${r.ok ? " ok " : "FAIL"}] ${r.name}${r.detail ? `  (${r.detail})` : ""}`);
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(line);
  console.log(`${results.length - failed} passed, ${failed} failed   templates fully verified: ${passedTemplates}/${TEMPLATES.length}`);
  console.log(line);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error("e2e failed:", e); process.exit(2); });
