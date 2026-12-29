"use strict";

/**
 * Portfolio backend checker.
 *
 * Named check-*.js, not *.test.js, deliberately: this repo has no Jest suites
 * at all, so `npm test` exits 1 and a *.test.js file would never run. These
 * checkers are the project's actual test convention.
 *
 * Covers the logic the redesign added that is easy to get quietly wrong:
 * template entitlement, theme sanitisation, section sanitisation, the legacy
 * v1/v2 upgrade path, and the contact form's spam and validation guards.
 * Pure-function checks run in-process; the contact-form checks hit a live
 * server when one is reachable and are skipped (not failed) when it is not.
 *
 *   node scripts/check-portfolio.js [--api=http://localhost:3000/api]
 */

const assert = require("assert");

const controller = require("../src/controllers/portfolio.controller");
const upgrade = require("../src/utils/portfolioUpgrade");
const Portfolio = require("../src/models/Portfolio");

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split("=").slice(1).join("=") : fallback;
};
const API = arg("api", "http://localhost:3000/api").replace(/\/$/, "");

const results = [];
let failures = 0;

function check(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
  } catch (err) {
    failures += 1;
    results.push({ name, ok: false, err: err.message });
  }
}

async function checkAsync(name, fn) {
  try {
    const skipped = await fn();
    results.push({ name, ok: true, skipped: skipped === "skip" });
  } catch (err) {
    failures += 1;
    results.push({ name, ok: false, err: err.message });
  }
}

// ── Template resolution & entitlement ───────────────────────────────────────

check("five live templates, two free and three premium", () => {
  assert.deepStrictEqual(controller.FREE_TEMPLATES, ["minimal", "creative"]);
  assert.deepStrictEqual(controller.PREMIUM_TEMPLATES, ["executive", "devstudio", "freelance"]);
});

check("every retired v2 template id maps to a live one", () => {
  const retired = ["aurora", "folio", "classic", "lumen", "noir", "terminal", "studio", "pulse"];
  const live = controller.FREE_TEMPLATES.concat(controller.PREMIUM_TEMPLATES);
  for (const id of retired) {
    const resolved = controller.resolveTemplateId(id);
    assert.ok(live.includes(resolved), `${id} resolved to "${resolved}", which is not a live template`);
  }
});

check("an unknown or missing template id falls back to minimal", () => {
  assert.strictEqual(controller.resolveTemplateId("not-a-template"), "minimal");
  assert.strictEqual(controller.resolveTemplateId(""), "minimal");
  assert.strictEqual(controller.resolveTemplateId(undefined), "minimal");
  assert.strictEqual(controller.resolveTemplateId(null), "minimal");
});

// ── Theme sanitisation ──────────────────────────────────────────────────────

check("theme sanitiser coerces unknown enum values instead of rejecting", () => {
  const t = controller.sanitizeTheme({
    templateId: "minimal",
    fontFamily: "comic-sans",        // not an allowed font
    navStyle: "floating",            // a value this build predates
    buttonStyle: "ghost",
    typeScale: "enormous",
    sectionSpacing: "airy",
  });
  assert.strictEqual(t.fontFamily, "inter");
  assert.strictEqual(t.navStyle, "minimal");
  assert.strictEqual(t.buttonStyle, "solid");
  // These two default to the designed middle option, not the first in the list.
  assert.strictEqual(t.typeScale, "default");
  assert.strictEqual(t.sectionSpacing, "default");
});

check("theme sanitiser rejects non-hex colours but keeps a cleared one", () => {
  const t = controller.sanitizeTheme({
    templateId: "minimal",
    accentColor: "javascript:alert(1)",
    secondaryColor: "",
    backgroundDark: "#0A0A0B",
  });
  assert.strictEqual(t.accentColor, "#2563eb", "a bad accent must fall back, not pass through");
  assert.strictEqual(t.secondaryColor, "", 'an empty string means "template default" and must survive');
  assert.strictEqual(t.backgroundDark, "#0A0A0B");
});

check("backgrounds are stored per appearance mode, not shared", () => {
  const t = controller.sanitizeTheme({
    templateId: "devstudio", mode: "dark",
    backgroundLight: "#ffffff", backgroundDark: "#0a0a0b",
  });
  assert.strictEqual(t.backgroundLight, "#ffffff");
  assert.strictEqual(t.backgroundDark, "#0a0a0b");
});

check("a legacy single backgroundColor migrates into the slot for its mode", () => {
  // This is the bug that made a dark template unreadable when switched to
  // Light: one mode-independent background against mode-derived foregrounds.
  const dark = controller.sanitizeTheme({ templateId: "devstudio", mode: "dark", backgroundColor: "#0a0a0b" });
  assert.strictEqual(dark.backgroundDark, "#0a0a0b", "a dark-mode background must land in the dark slot");
  assert.strictEqual(dark.backgroundLight, "", "and must not leak into the light slot");

  const light = controller.sanitizeTheme({ templateId: "executive", mode: "light", backgroundColor: "#fdfdfb" });
  assert.strictEqual(light.backgroundLight, "#fdfdfb");
  assert.strictEqual(light.backgroundDark, "");
});

check("theme sanitiser survives junk input", () => {
  for (const junk of [null, undefined, "nope", 42, []]) {
    const t = controller.sanitizeTheme(junk);
    assert.strictEqual(t.templateId, "minimal");
    assert.ok(/^#[0-9a-fA-F]{6}$/.test(t.accentColor));
  }
});

// ── Section sanitisation ────────────────────────────────────────────────────

check("section sanitiser drops unknown types rather than throwing", () => {
  const out = controller.sanitizeSections([
    { id: "a", type: "hero", config: {} },
    { id: "b", type: "pricing-table", config: {} },   // not a real section type
    { id: "c", type: "contact", config: {} },
  ]);
  assert.deepStrictEqual(out.map((s) => s.type), ["hero", "contact"]);
});

check("section sanitiser stamps order from array position", () => {
  const out = controller.sanitizeSections([
    { id: "a", type: "contact", order: 99 },
    { id: "b", type: "hero", order: 7 },
  ]);
  assert.deepStrictEqual(out.map((s) => s.order), [0, 1]);
});

check("section sanitiser caps the array and tolerates junk entries", () => {
  const many = Array.from({ length: 80 }, (_, i) => ({ id: `s${i}`, type: "projects" }));
  assert.strictEqual(controller.sanitizeSections(many).length, 40);
  assert.deepStrictEqual(controller.sanitizeSections(null), []);
  assert.deepStrictEqual(controller.sanitizeSections([null, undefined, 5, {}]), []);
});

check("all 15 section types are accepted by both the schema and the sanitiser", () => {
  const expected = [
    "hero", "about", "skills", "experience", "education", "projects", "services",
    "achievements", "certifications", "testimonials", "resume", "blog", "contact",
    "social", "custom",
  ];
  assert.deepStrictEqual(Portfolio.SECTION_TYPES.slice().sort(), expected.slice().sort());
  const out = controller.sanitizeSections(expected.map((t, i) => ({ id: `s${i}`, type: t })));
  assert.strictEqual(out.length, 15, "the sanitiser dropped a type the schema allows");
});

// ── Legacy upgrade ──────────────────────────────────────────────────────────

check("a v1 flat document upgrades to sections without losing content", () => {
  const legacy = {
    username: "oldtimer",
    displayName: "Old Timer",
    tagline: "Developer",
    about: "A bio written in 2024.",
    email: "old@example.com",
    location: "Pune",
    skills: [{ name: "PHP", level: "expert" }],
    projects: [{ title: "Legacy App", description: "Still running.", tags: ["php"] }],
    theme: { templateId: "noir", accentColor: "#a78bfa", mode: "dark" },
  };
  const out = upgrade.upgradeLegacyPortfolio(legacy);

  assert.strictEqual(out.theme.templateId, "devstudio", "noir should map to devstudio");
  assert.strictEqual(out.theme.mode, "dark", "a stored mode must not be overwritten by the default");

  const types = out.sections.map((s) => s.type);
  for (const t of ["hero", "about", "skills", "projects", "contact"]) {
    assert.ok(types.includes(t), `upgraded document lost its ${t} section`);
  }
  const hero = out.sections.find((s) => s.type === "hero");
  assert.strictEqual(hero.config.headline, "Old Timer");
  const skills = out.sections.find((s) => s.type === "skills");
  assert.strictEqual(skills.config.groups[0].items[0].name, "PHP");
  assert.ok(skills.config.groups[0].id, "skill groups need an id or @for tracking breaks");
  const contact = out.sections.find((s) => s.type === "contact");
  assert.strictEqual(contact.config.showForm, true, "upgraded contact sections should offer the form");
  assert.ok("showLocation" in contact.config, "v3 contact fields must be back-filled");
});

check("upgraded theme carries the full v3 token set", () => {
  const out = upgrade.upgradeLegacyPortfolio({ username: "x", theme: { templateId: "aurora" } });
  for (const key of ["paletteId", "typeScale", "buttonStyle", "sectionSpacing", "navStyle", "heroLayout", "footerStyle"]) {
    assert.ok(out.theme[key] !== undefined, `upgraded theme is missing ${key}`);
  }
});

check("withDraft/withPublished never return an empty blob", () => {
  const doc = { username: "x", displayName: "X", theme: { templateId: "classic" } };
  assert.ok(upgrade.withDraft(doc).draft.sections.length > 0);
  assert.ok(upgrade.withPublished(doc).published.sections.length > 0);
  // An existing blob must be left alone rather than regenerated from flat fields.
  const withBlob = { username: "y", draft: { sections: [{ id: "k", type: "hero", config: {} }] } };
  assert.strictEqual(upgrade.withDraft(withBlob).draft.sections[0].id, "k");
});

// ── Contact form (live server) ──────────────────────────────────────────────

async function post(path, body) {
  const res = await fetch(`${API}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON error page */ }
  return { status: res.status, json };
}

async function serverReachable() {
  try {
    const res = await fetch(`${API}/public/portfolio/__probe__`, { signal: AbortSignal.timeout(4000) });
    return res.status === 404 || res.ok;
  } catch {
    return false;
  }
}

async function runContactChecks() {
  if (!(await serverReachable())) {
    results.push({ name: "contact form guards (live server)", ok: true, skipped: true });
    return;
  }

  // The endpoint allows 10 posts an hour per IP. Running this checker a few
  // times in a row exhausts that budget, and every guard below then returns
  // 429 — which is the limiter working, not a regression. Detect it once and
  // skip, rather than reporting six false failures.
  const probe = await post("/public/portfolio/__rate_probe__/contact", {
    name: "probe", email: "probe@example.com", message: "probe message body", elapsedMs: 9000,
  });
  if (probe.status === 429) {
    results.push({
      name: "contact form guards (live server) — rate limit budget exhausted",
      ok: true, skipped: true,
    });
    return;
  }

  const base = { name: "Checker", email: "checker@example.com", message: "This is a long enough message.", elapsedMs: 9000 };
  const url = "/public/portfolio/__no_such_portfolio__/contact";

  await checkAsync("honeypot submissions are accepted silently, not errored", async () => {
    const r = await post(url, Object.assign({}, base, { website: "http://spam.example" }));
    assert.strictEqual(r.status, 200, "a filled honeypot should look successful to the bot");
  });

  await checkAsync("a sub-second submission is rejected", async () => {
    const r = await post(url, Object.assign({}, base, { elapsedMs: 150 }));
    assert.strictEqual(r.status, 400);
  });

  await checkAsync("a missing fill time is rejected", async () => {
    const r = await post(url, Object.assign({}, base, { elapsedMs: undefined }));
    assert.strictEqual(r.status, 400);
  });

  await checkAsync("an invalid email is rejected", async () => {
    const r = await post(url, Object.assign({}, base, { email: "not-an-email" }));
    assert.strictEqual(r.status, 400);
    assert.ok(/email/i.test(r.json.message));
  });

  await checkAsync("a too-short message is rejected", async () => {
    const r = await post(url, Object.assign({}, base, { message: "hi" }));
    assert.strictEqual(r.status, 400);
  });

  await checkAsync("a missing name is rejected", async () => {
    const r = await post(url, Object.assign({}, base, { name: "   " }));
    assert.strictEqual(r.status, 400);
  });

  await checkAsync("a valid message to an unpublished portfolio 404s, not 500s", async () => {
    const r = await post(url, base);
    assert.strictEqual(r.status, 404, "an unknown/unpublished portfolio must not accept enquiries");
  });

  await checkAsync("the authenticated portfolio routes still require a token", async () => {
    const res = await fetch(`${API}/portfolio`, { signal: AbortSignal.timeout(4000) });
    assert.ok(res.status === 401 || res.status === 403, `GET /portfolio returned ${res.status} without auth`);
  });
}

// ── Report ──────────────────────────────────────────────────────────────────

(async () => {
  await runContactChecks();

  const line = "=".repeat(74);
  console.log(line);
  console.log("PORTFOLIO BACKEND CHECK");
  console.log(line);
  for (const r of results) {
    const mark = r.ok ? (r.skipped ? "SKIP" : " ok ") : "FAIL";
    console.log(`  [${mark}] ${r.name}`);
    if (r.err) console.log(`         ${r.err}`);
  }
  const skipped = results.filter((r) => r.skipped).length;
  console.log(line);
  console.log(`${results.length - failures - skipped} passed, ${failures} failed, ${skipped} skipped`);
  if (skipped) console.log("(skipped checks need the API running — pass --api=... or start the dev server)");
  console.log(line);

  process.exit(failures ? 1 : 0);
})();
