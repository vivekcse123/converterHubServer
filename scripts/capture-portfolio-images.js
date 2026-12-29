"use strict";

/**
 * Renders a portfolio whose images come from the real upload pipeline and
 * asserts that every one of them actually paints.
 *
 * `HTTP 200` on an image URL is not proof it renders — a wrong content type, a
 * zero-byte body or a CSS rule can all leave a blank box. The decisive check
 * here is `naturalWidth > 0` on every `<img>` in the page, measured in the
 * browser after load.
 *
 *   node scripts/capture-portfolio-images.js --api=http://localhost:3102/api
 *                                            --site=http://localhost:4410
 */

const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const sharp = require("sharp");
const puppeteer = require("puppeteer");

const arg = (n, d) => {
  const hit = process.argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.split("=").slice(1).join("=") : d;
};
const API = arg("api", "http://localhost:3102/api").replace(/\/$/, "");
const ORIGIN = API.replace(/\/api\/?$/, "");
const SITE = arg("site", "http://localhost:4410").replace(/\/$/, "");
const DB = arg("db", "mongodb://localhost:27017/ch_e2e_portfolio");
const OUT = path.resolve(__dirname, "..", arg("out", ".ui-shots/portfolio-images"));

const VIEWPORTS = [
  { name: "1440", width: 1440, height: 900, mobile: false },
  { name: "768", width: 768, height: 1024, mobile: true },
  { name: "390", width: 390, height: 844, mobile: true },
];

/**
 * Templates render different image slots — `minimal` has no about image, while
 * `creative` does — so the expected count is per template. What matters in
 * every case is that nothing found is broken.
 */
const CASES = [
  { templateId: "minimal", minImages: 3 },
  { templateId: "creative", minImages: 4 },
];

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
  let json = null; try { json = await res.json(); } catch {}
  return { status: res.status, json };
}

async function upload(token, buf, kind) {
  const form = new FormData();
  form.append("image", new Blob([buf], { type: "image/png" }), "img.png");
  form.append("kind", kind);
  const res = await fetch(`${API}/portfolio/upload-image`, {
    method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form,
  });
  const json = await res.json();
  return json?.data?.url;
}

/** A recognisable gradient, so a rendered image is obvious in a screenshot. */
const swatch = (w, h, rgb) =>
  sharp({ create: { width: w, height: h, channels: 3, background: rgb } })
    .composite([{
      input: Buffer.from(
        `<svg width="${w}" height="${h}"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
         <stop offset="0%" stop-color="rgb(${rgb.r},${rgb.g},${rgb.b})"/>
         <stop offset="100%" stop-color="rgb(${255 - rgb.r},${255 - rgb.g},${255 - rgb.b})"/>
         </linearGradient></defs><rect width="${w}" height="${h}" fill="url(#g)"/></svg>`),
    }])
    .png().toBuffer();

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  await mongoose.connect(DB);
  const db = mongoose.connection.db;
  const stamp = Date.now();
  const email = `shot-${stamp}@example.com`;
  const password = "E2ePassw0rd!23";

  await api("POST", "/auth/register", { body: { name: "Shot", email, password } });
  await db.collection("users").updateOne({ email },
    { $set: { subscription: { plan: "yearly", status: "active", currentPeriodEnd: new Date(Date.now() + 8.64e7 * 60) } } });
  const login = await api("POST", "/auth/login", { body: { email, password } });
  const token = login.json?.data?.accessToken || login.json?.accessToken;
  if (!token) { console.error("no token"); process.exit(2); }
  const user = await db.collection("users").findOne({ email });

  const avatar = await upload(token, await swatch(600, 600, { r: 37, g: 99, b: 235 }), "avatar");
  const proj1 = await upload(token, await swatch(900, 600, { r: 16, g: 160, b: 110 }), "cover");
  const proj2 = await upload(token, await swatch(900, 600, { r: 220, g: 90, b: 40 }), "cover");
  const about = await upload(token, await swatch(800, 1000, { r: 140, g: 40, b: 180 }), "cover");
  check("four images uploaded", [avatar, proj1, proj2, about].every(Boolean));

  // Absolute URLs so the rendered page fetches from the test API rather than
  // whatever origin the built bundle was compiled against.
  const abs = (u) => `${ORIGIN}${u}`;

  const sections = [
    { id: "s-hero", type: "hero", enabled: true, order: 0, style: {},
      config: { headline: "Image Pipeline", subheadline: "Every image below came through the real upload endpoint.",
        photoUrl: abs(avatar), coverUrl: "", ctaLabel: "View work", ctaUrl: "#s-projects", resumeCtaEnabled: false,
        availability: "", locationLabel: "Hyderabad, India" } },
    { id: "s-about", type: "about", enabled: true, order: 1, style: {},
      config: { body: "About copy beside an uploaded image.", highlights: ["One", "Two"], imageUrl: abs(about) } },
    { id: "s-projects", type: "projects", enabled: true, order: 2, style: {},
      config: { items: [
        { id: "p1", title: "Project One", description: "With an uploaded thumbnail.", imageUrl: abs(proj1), tags: ["Angular"], featured: true, url: "https://example.com" },
        { id: "p2", title: "Project Two", description: "Second thumbnail.", imageUrl: abs(proj2), tags: ["Node"], featured: false, url: "https://example.com" },
      ] } },
    { id: "s-contact", type: "contact", enabled: true, order: 3, style: {},
      config: { showEmail: true, showPhone: false, showLocation: true, showSocial: true, showForm: true, ctaLabel: "Send" } },
  ];
  const themeFor = (templateId) => ({ templateId, paletteId: "ink", accentColor: "#2563eb", mode: "light",
    fontFamily: "inter", headingFont: "inter", typeScale: "default", layoutWidth: "wide", radius: "rounded",
    buttonStyle: "solid", sectionSpacing: "default", navStyle: "minimal", heroLayout: "split", footerStyle: "minimal" });

  const blob = { username: `shot-${stamp}`, displayName: "Image Pipeline", tagline: "Test",
    email: "shot@example.com", location: "Hyderabad, India", social: {}, sections };
  const docFor = (templateId) => {
    const b = Object.assign({}, blob, { theme: themeFor(templateId) });
    return { _id: "shot", userId: String(user._id), username: blob.username, isPublic: true,
      status: "published", draft: b, published: b, theme: b.theme, sections };
  };

  const browser = await puppeteer.launch({ headless: "new", args: ["--no-sandbox", "--disable-dev-shm-usage"] });

  for (const c of CASES) {
   const DOC = docFor(c.templateId);
   for (const vp of VIEWPORTS) {
    const page = await browser.newPage();
    await page.setViewport({ width: vp.width, height: vp.height, isMobile: vp.mobile, hasTouch: vp.mobile, deviceScaleFactor: 1 });

    // Only /api/ is stubbed; image requests go to the real server untouched.
    await page.setRequestInterception(true);
    page.on("request", (req) => {
      const url = req.url();
      if (!url.includes("/api/")) return req.continue();
      const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "GET,POST,OPTIONS" };
      if (req.method() === "OPTIONS") return req.respond({ status: 204, headers: cors, body: "" });
      const p = url.split("/api/")[1].split("?")[0];
      const body = p.startsWith("public/portfolio/") ? { success: true, data: { portfolio: DOC } } : { success: true, data: {} };
      req.respond({ status: 200, contentType: "application/json", headers: cors, body: JSON.stringify(body) });
    });

    await page.goto(`${SITE}/p/${blob.username}`, { waitUntil: "domcontentloaded", timeout: 60000 });
    await new Promise((r) => setTimeout(r, 2500));

    // Templates mark below-the-fold images `loading="lazy"`, so an image that
    // has never entered the viewport legitimately reports naturalWidth 0.
    // Scroll the whole page the way a visitor would, then wait for every
    // image to settle, so the measurement reflects what a reader actually sees
    // rather than what happened to be in the first screenful.
    await page.evaluate(async () => {
      const step = window.innerHeight;
      // Bounded: scroll-reveal animations grow scrollHeight as they run, so a
      // `y < document.body.scrollHeight` loop can chase a moving target
      // forever. Snapshot the height and cap the passes.
      const total = document.documentElement.scrollHeight;
      const maxSteps = Math.min(40, Math.ceil(total / step) + 1);
      for (let i = 0; i < maxSteps; i++) {
        window.scrollTo(0, i * step);
        await new Promise((r) => setTimeout(r, 100));
      }
      window.scrollTo(0, 0);
      // Per-image timeout so one never-settling request cannot hang the page.
      await Promise.all(Array.from(document.images).map((img) =>
        img.complete ? Promise.resolve() : new Promise((r) => {
          const done = () => r();
          img.addEventListener("load", done, { once: true });
          img.addEventListener("error", done, { once: true });
          setTimeout(done, 3000);
        })));
    });
    await new Promise((r) => setTimeout(r, 600));

    // The real assertion: did the browser decode pixels for every <img>?
    const imgs = await page.evaluate(() => Array.from(document.querySelectorAll("img")).map((i) => ({
      src: i.currentSrc || i.src,
      natural: i.naturalWidth,
      shown: i.getBoundingClientRect().width > 0,
    })));
    const broken = imgs.filter((i) => i.shown && i.natural === 0);
    check(`${c.templateId} @${vp.name}: every image decodes`,
      imgs.length >= c.minImages && broken.length === 0,
      broken.length
        ? `${broken.length} BROKEN: ${broken.map((b) => b.src.split("/").pop()).join(",")}`
        : `${imgs.length} images, all painted`);

    // fullPage stitches the page from several viewport captures, and a lazy
    // image that has scrolled back out of view can be skipped mid-stitch —
    // leaving a gap in the evidence for an image that demonstrably decoded.
    // Force eager and re-settle before shooting.
    await page.evaluate(async () => {
      document.querySelectorAll("img[loading]").forEach((i) => i.setAttribute("loading", "eager"));
      await Promise.all(Array.from(document.images).map((img) =>
        img.complete ? Promise.resolve() : new Promise((r) => {
          img.addEventListener("load", r, { once: true });
          img.addEventListener("error", r, { once: true });
          setTimeout(r, 3000);
        })));
    });
    await new Promise((r) => setTimeout(r, 500));
    await page.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
    await page.screenshot({ path: path.join(OUT, `images-${c.templateId}-${vp.name}.png`), fullPage: true });
    await page.close();
   }
  }

  await browser.close();
  await db.collection("portfoliomedias").deleteMany({ userId: user._id });
  await db.collection("users").deleteMany({ email });
  await mongoose.disconnect();

  const line = "=".repeat(74);
  console.log(`\n${line}`);
  console.log("PORTFOLIO IMAGE RENDER CHECK");
  console.log(line);
  for (const r of results) console.log(`  [${r.ok ? " ok " : "FAIL"}] ${r.name}${r.detail ? `  (${r.detail})` : ""}`);
  const failed = results.filter((r) => !r.ok).length;
  console.log(line);
  console.log(`${results.length - failed} passed, ${failed} failed`);
  console.log(`screenshots -> ${path.relative(process.cwd(), OUT)}`);
  console.log(line);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error("capture failed:", e); process.exit(2); });
