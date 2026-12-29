"use strict";

/**
 * End-to-end test for the portfolio image pipeline.
 *
 * The bug this covers: uploads were written only to the application's local
 * filesystem, which on this host is ephemeral. Images therefore uploaded fine,
 * rendered in the builder, and 404'd on the published site after the next
 * deploy. A test that only checks "upload returns 200" cannot see that — so
 * the decisive step here is step 6, which DELETES THE DISK COPY to simulate a
 * deploy and then re-requests the image. Before the fix that is a 404; after
 * it, the bytes come back from Mongo.
 *
 * Runs against an isolated local database, never hosted Atlas.
 *
 *   MONGODB_URI=mongodb://localhost:27017/ch_e2e_portfolio PORT=3101 node server.js
 *   node scripts/check-portfolio-media-e2e.js --api=http://localhost:3101/api
 */

const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const sharp = require("sharp");

const arg = (n, d) => {
  const hit = process.argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.split("=").slice(1).join("=") : d;
};
const API = arg("api", "http://localhost:3101/api").replace(/\/$/, "");
const ORIGIN = API.replace(/\/api\/?$/, "");
const DB = arg("db", "mongodb://localhost:27017/ch_e2e_portfolio");
const MEDIA_DIR = path.join(__dirname, "..", "portfolio-media");

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok, detail });
  process.stdout.write(ok ? "." : "x");
};

async function api(method, p, { token, body } = {}) {
  const res = await fetch(`${API}${p}`, {
    method,
    headers: Object.assign({ "Content-Type": "application/json" }, token ? { Authorization: `Bearer ${token}` } : {}),
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch {}
  return { status: res.status, json };
}

/** A real PNG, generated rather than committed, so the test carries no binary. */
async function makePng(w, h, rgb) {
  return sharp({ create: { width: w, height: h, channels: 3, background: rgb } }).png().toBuffer();
}

async function uploadImage(token, buffer, kind, filename) {
  const form = new FormData();
  form.append("image", new Blob([buffer], { type: "image/png" }), filename);
  form.append("kind", kind);
  const res = await fetch(`${API}/portfolio/upload-image`, {
    method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form,
  });
  let json = null;
  try { json = await res.json(); } catch {}
  return { status: res.status, json };
}

const fetchImage = async (url) => {
  const res = await fetch(`${ORIGIN}${url}`);
  const buf = res.ok ? Buffer.from(await res.arrayBuffer()) : Buffer.alloc(0);
  return { status: res.status, type: res.headers.get("content-type"), bytes: buf.length, buf };
};

(async () => {
  await mongoose.connect(DB);
  const db = mongoose.connection.db;
  const stamp = Date.now();
  const email = `media-${stamp}@example.com`;
  const password = "E2ePassw0rd!23";

  await api("POST", "/auth/register", { body: { name: "Media E2E", email, password } });
  await db.collection("users").updateOne({ email },
    { $set: { subscription: { plan: "yearly", status: "active", currentPeriodEnd: new Date(Date.now() + 8.64e7 * 60) } } });
  const login = await api("POST", "/auth/login", { body: { email, password } });
  const token = login.json?.data?.accessToken || login.json?.accessToken || login.json?.token;
  check("test user authenticates", !!token);
  if (!token) { await mongoose.disconnect(); process.exit(2); }

  const user = await db.collection("users").findOne({ email });
  const userId = String(user._id);

  // ── 1. Upload every image kind the builder produces ─────────────────────
  const uploads = {};
  for (const [label, kind, dims, rgb] of [
    ["profile/avatar", "avatar", [600, 600], { r: 30, g: 90, b: 200 }],
    ["hero cover", "cover", [1400, 800], { r: 200, g: 80, b: 30 }],
    ["project thumbnail", "cover", [900, 600], { r: 20, g: 160, b: 110 }],
    ["about image", "cover", [800, 1000], { r: 140, g: 40, b: 180 }],
  ]) {
    const png = await makePng(dims[0], dims[1], rgb);
    const up = await uploadImage(token, png, kind, `${label.replace(/\W+/g, "-")}.png`);
    const url = up.json?.data?.url;
    uploads[label] = url;
    check(`upload ${label}`, up.status === 200 && typeof url === "string" && url.startsWith("/portfolio-media/"), url || `HTTP ${up.status}`);
  }

  const avatarUrl = uploads["profile/avatar"];
  const projectUrl = uploads["project thumbnail"];

  // ── 2. Stored in MongoDB, not just on disk ──────────────────────────────
  const storedCount = await db.collection("portfoliomedias").countDocuments({ userId: user._id });
  check("images persisted in MongoDB", storedCount === 4, `${storedCount} documents`);

  const avatarName = avatarUrl.split("/").pop();
  const avatarDoc = await db.collection("portfoliomedias").findOne({ userId: user._id, filename: avatarName });
  check("stored document carries real bytes", avatarDoc && avatarDoc.size > 0 && avatarDoc.data,
    avatarDoc ? `${avatarDoc.size}B ${avatarDoc.contentType}` : "missing");
  check("avatar was square-cropped by the avatar profile", await (async () => {
    if (!avatarDoc) return false;
    const meta = await sharp(avatarDoc.data.buffer ? Buffer.from(avatarDoc.data.buffer) : avatarDoc.data).metadata();
    return meta.width === 512 && meta.height === 512 && meta.format === "webp";
  })());

  // ── 3. Served over HTTP ─────────────────────────────────────────────────
  const first = await fetchImage(avatarUrl);
  check("image served over HTTP", first.status === 200 && first.bytes > 0 && /image\/webp/.test(first.type || ""),
    `HTTP ${first.status} ${first.bytes}B ${first.type}`);

  // ── 4. Saved against the portfolio and returned by the API ──────────────
  const username = `media-${stamp}`;
  const sections = [
    { id: "s-hero", type: "hero", enabled: true, order: 0, style: {},
      config: { headline: "Media E2E", subheadline: "x", photoUrl: avatarUrl, coverUrl: uploads["hero cover"], ctaLabel: "", ctaUrl: "", resumeCtaEnabled: false } },
    { id: "s-about", type: "about", enabled: true, order: 1, style: {},
      config: { body: "About.", highlights: [], imageUrl: uploads["about image"] } },
    { id: "s-projects", type: "projects", enabled: true, order: 2, style: {},
      config: { items: [{ id: "p1", title: "Proj", description: "d", imageUrl: projectUrl, tags: [], featured: true }] } },
    { id: "s-contact", type: "contact", enabled: true, order: 3, style: {},
      config: { showEmail: true, showPhone: false, showLocation: true, showSocial: true, showForm: true, ctaLabel: "Send" } },
  ];
  const theme = { templateId: "minimal", paletteId: "ink", accentColor: "#2563eb", mode: "light",
    fontFamily: "inter", headingFont: "inter", typeScale: "default", layoutWidth: "wide", radius: "rounded",
    buttonStyle: "solid", sectionSpacing: "default", navStyle: "minimal", heroLayout: "split", footerStyle: "minimal" };

  const save = await api("PUT", "/portfolio", { token, body: { username, displayName: "Media E2E", sections, theme } });
  check("portfolio saves with image references", save.status === 200, `HTTP ${save.status}`);

  const doc = await db.collection("portfolios").findOne({ username });
  const hero = (doc?.draft?.sections || []).find((s) => s.type === "hero");
  check("image URLs persisted in MongoDB portfolio", hero?.config?.photoUrl === avatarUrl, hero?.config?.photoUrl);

  const reload = await api("GET", "/portfolio", { token });
  const reHero = (reload.json?.data?.portfolio?.draft?.sections || []).find((s) => s.type === "hero");
  check("builder reload returns the image", reHero?.config?.photoUrl === avatarUrl, reHero?.config?.photoUrl);

  // ── 5. Published portfolio carries the images ───────────────────────────
  await api("POST", "/portfolio/publish", { token });
  const pub = await api("GET", `/public/portfolio/${username}`);
  const pubSections = pub.json?.data?.portfolio?.published?.sections || [];
  const pubHero = pubSections.find((s) => s.type === "hero");
  const pubProject = pubSections.find((s) => s.type === "projects");
  check("published portfolio carries the hero image", pubHero?.config?.photoUrl === avatarUrl);
  check("published portfolio carries the project image", pubProject?.config?.items?.[0]?.imageUrl === projectUrl);

  // ── 6. THE DECISIVE ONE: survive a deploy ───────────────────────────────
  // Wipe the disk copies exactly as a redeploy to an ephemeral host does.
  const userDir = path.join(MEDIA_DIR, userId);
  let wiped = 0;
  if (fs.existsSync(userDir)) {
    for (const f of fs.readdirSync(userDir)) { fs.unlinkSync(path.join(userDir, f)); wiped += 1; }
    fs.rmdirSync(userDir);
  }
  check("disk copies wiped (simulating a deploy)", wiped === 4, `${wiped} files removed`);

  for (const [label, url] of Object.entries(uploads)) {
    const after = await fetchImage(url);
    check(`${label} still served after the wipe`, after.status === 200 && after.bytes > 0,
      `HTTP ${after.status} ${after.bytes}B`);
  }

  const publicAfter = await fetchImage(avatarUrl);
  check("bytes identical before and after the wipe",
    publicAfter.bytes === first.bytes && publicAfter.buf.equals(first.buf),
    `${first.bytes}B -> ${publicAfter.bytes}B`);

  // ── 6b. Caching: ETag, 304, HEAD, and visibility-aware directives ──────
  const headReq = await fetch(`${ORIGIN}${projectUrl}`, { method: "HEAD" });
  check("HEAD returns metadata without a body",
    headReq.status === 200 && headReq.headers.get("etag") && headReq.headers.get("content-length"),
    `etag=${headReq.headers.get("etag")} len=${headReq.headers.get("content-length")}`);

  const full = await fetch(`${ORIGIN}${projectUrl}`);
  const etag = full.headers.get("etag");
  check("response carries a strong ETag", !!etag && !etag.startsWith("W/"), etag);

  const revalidated = await fetch(`${ORIGIN}${projectUrl}`, { headers: { "If-None-Match": etag } });
  check("conditional request returns 304 (bytes never read)", revalidated.status === 304, `HTTP ${revalidated.status}`);

  // The portfolio is published at this point, so images may be shared-cached.
  check("published portfolio images are publicly cacheable",
    /public/.test(full.headers.get("cache-control") || "") && /immutable/.test(full.headers.get("cache-control") || ""),
    full.headers.get("cache-control"));

  // Unpublish and confirm the directives flip to private + noindex.
  await api("POST", "/portfolio/unpublish", { token });
  const draftRes = await fetch(`${ORIGIN}${projectUrl}`);
  check("unpublished portfolio images are not shared-cached",
    /private|no-store/.test(draftRes.headers.get("cache-control") || ""),
    draftRes.headers.get("cache-control"));
  check("unpublished portfolio images are marked noindex",
    /noindex/.test(draftRes.headers.get("x-robots-tag") || ""),
    draftRes.headers.get("x-robots-tag"));
  await api("POST", "/portfolio/publish", { token });
  const rePub = await fetch(`${ORIGIN}${projectUrl}`);
  check("republishing restores public caching",
    /public/.test(rePub.headers.get("cache-control") || ""), rePub.headers.get("cache-control"));

  // ── 6c. Concurrent uploads ──────────────────────────────────────────────
  const burst = await Promise.all([1, 2, 3, 4, 5, 6].map(async (n) =>
    uploadImage(token, await makePng(300 + n, 300 + n, { r: n * 30, g: 60, b: 120 }), "cover", `burst-${n}.png`)));
  const urls = burst.map((b) => b.json?.data?.url).filter(Boolean);
  check("six concurrent uploads all succeed", urls.length === 6, `${urls.length}/6`);
  check("concurrent uploads get distinct URLs", new Set(urls).size === 6, `${new Set(urls).size} unique`);
  const burstServed = await Promise.all(urls.map((u) => fetchImage(u)));
  check("every concurrently uploaded image serves", burstServed.every((r) => r.status === 200 && r.bytes > 0),
    burstServed.map((r) => r.status).join(","));

  // ── 7. Replace and delete ───────────────────────────────────────────────
  const replacement = await makePng(500, 500, { r: 10, g: 10, b: 10 });
  const rep = await uploadImage(token, replacement, "avatar", "replacement.png");
  check("replacing an image yields a new URL", rep.status === 200 && rep.json?.data?.url !== avatarUrl);
  const stillOld = await fetchImage(avatarUrl);
  check("the old image is untouched by a replacement", stillOld.status === 200);

  const del = await api("DELETE", `/portfolio/media/${avatarName}`, { token });
  check("delete removes the image", del.status === 200, `HTTP ${del.status}`);
  const afterDelete = await fetchImage(avatarUrl);
  check("deleted image no longer serves", afterDelete.status === 404, `HTTP ${afterDelete.status}`);
  const goneFromDb = await db.collection("portfoliomedias").countDocuments({ userId: user._id, filename: avatarName });
  check("delete removes the MongoDB document", goneFromDb === 0);

  // ── 8. Ownership: another account cannot delete this one's image ────────
  const otherEmail = `media-other-${stamp}@example.com`;
  await api("POST", "/auth/register", { body: { name: "Other", email: otherEmail, password } });
  const otherLogin = await api("POST", "/auth/login", { body: { email: otherEmail, password } });
  const otherToken = otherLogin.json?.data?.accessToken || otherLogin.json?.accessToken;
  const projectName = projectUrl.split("/").pop();
  const steal = await api("DELETE", `/portfolio/media/${projectName}`, { token: otherToken });
  check("another account cannot delete this one's image", steal.status === 404, `HTTP ${steal.status}`);
  const survived = await fetchImage(projectUrl);
  check("the targeted image survives that attempt", survived.status === 200);

  // ── 9. Path traversal rejected ──────────────────────────────────────────
  const traversal = await fetch(`${API}/portfolio/media/${encodeURIComponent("../../package.json")}`, {
    method: "DELETE", headers: { Authorization: `Bearer ${token}` },
  });
  check("path traversal on delete rejected", traversal.status === 400 || traversal.status === 404, `HTTP ${traversal.status}`);

  // ── 10. Media listing ───────────────────────────────────────────────────
  const list = await api("GET", "/portfolio/media", { token });
  const listed = list.json?.data?.media || [];
  check("media library lists the surviving uploads", listed.length >= 3, `${listed.length} items`);

  // ── Clean up ────────────────────────────────────────────────────────────
  await db.collection("portfoliomedias").deleteMany({ userId: user._id });
  await db.collection("portfolios").deleteMany({ username });
  await db.collection("users").deleteMany({ email: { $in: [email, otherEmail] } });

  await mongoose.disconnect();

  const line = "=".repeat(78);
  console.log(`\n${line}`);
  console.log(`PORTFOLIO MEDIA E2E   api=${API}`);
  console.log(line);
  for (const r of results) console.log(`  [${r.ok ? " ok " : "FAIL"}] ${r.name}${r.detail ? `  (${r.detail})` : ""}`);
  const failed = results.filter((r) => !r.ok).length;
  console.log(line);
  console.log(`${results.length - failed} passed, ${failed} failed`);
  console.log(line);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error("media e2e failed:", e); process.exit(2); });
