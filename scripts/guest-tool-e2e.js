"use strict";

/**
 * End-to-end proof of the guest acceptance criterion:
 * a first-time visitor, with no account and no stored credentials, can open a
 * tool, add a file, convert it and receive the downloaded result — with no
 * login redirect and no auth prompt anywhere in the flow.
 *
 *   node scripts/guest-tool-e2e.js [--base=http://localhost:4200] [--mobile]
 */

const puppeteer = require("puppeteer");
const fse = require("fs-extra");
const path = require("path");
const os = require("os");

const arg = (n, d) => {
  const hit = process.argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.split("=").slice(1).join("=") : d;
};
const BASE = arg("base", "http://localhost:4200").replace(/\/$/, "");
const MOBILE = process.argv.includes("--mobile");

const DOWNLOAD_DIR = path.join(os.tmpdir(), `guest-e2e-${Date.now()}`);

// A real PNG, written to disk so the file chooser has something to take.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

(async () => {
  await fse.ensureDir(DOWNLOAD_DIR);
  const fixture = path.join(DOWNLOAD_DIR, "fixture.png");
  await fse.writeFile(fixture, PNG);

  const browser = await puppeteer.launch({ headless: "new", args: ["--no-sandbox"] });
  const page = await browser.newPage();

  if (MOBILE) {
    await page.setViewport({ width: 375, height: 812, isMobile: true, hasTouch: true });
  } else {
    await page.setViewport({ width: 1440, height: 900 });
  }

  // Hard guarantee of a logged-out, first-time visitor.
  await page.evaluateOnNewDocument(() => {
    try { localStorage.clear(); sessionStorage.clear(); } catch {}
  });

  const authCalls = [];
  page.on("request", (r) => {
    const u = r.url();
    if (/\/api\/auth\/(login|register)/.test(u)) authCalls.push(u);
  });

  const client = await page.target().createCDPSession();
  await client.send("Page.setDownloadBehavior", {
    behavior: "allow",
    downloadPath: DOWNLOAD_DIR,
  });

  const step = (msg, ok) => console.log(`  ${ok ? "PASS" : "FAIL"}  ${msg}`);
  let failures = 0;
  const check = (msg, ok) => { step(msg, ok); if (!ok) failures++; };

  console.log(`\nGuest tool E2E (${MOBILE ? "mobile 375px" : "desktop 1440px"}) → ${BASE}/image-to-pdf\n`);

  await page.goto(`${BASE}/image-to-pdf`, { waitUntil: "networkidle2", timeout: 60000 });
  await new Promise((r) => setTimeout(r, 800));

  check("tool page loads without redirecting to login",
    !/\/(login|register)/.test(new URL(page.url()).pathname));

  // Confirm we really are a guest: the header offers sign-in.
  const isGuest = await page.evaluate(() =>
    !localStorage.getItem("ch_access_token") && !localStorage.getItem("ch_user"));
  check("no credentials present in browser storage", isGuest);

  // Attach the file through the real <input type=file>.
  const input = await page.$('input[type="file"]');
  check("file input present on the page", !!input);
  if (!input) { await browser.close(); process.exit(1); }
  await input.uploadFile(fixture);
  await new Promise((r) => setTimeout(r, 1200));

  const fileShown = await page.evaluate(() => document.body.innerText.includes("fixture.png"));
  check("selected file is listed back to the user", fileShown);

  // Find and press the convert action.
  const clicked = await page.evaluate(() => {
    const btns = Array.from(document.querySelectorAll("button"));
    const b = btns.find((x) => /convert|create pdf|process/i.test(x.innerText) && !x.disabled);
    if (!b) return false;
    b.click();
    return true;
  });
  check("convert action available to a guest", clicked);

  // Wait for the real download control to appear. Matching the word
  // "download" anywhere in the page text is not enough — it occurs in the
  // static help copy too, so a text match fires before the conversion has
  // even finished and the subsequent click hits nothing.
  const findDownload = () =>
    page.evaluate(() => {
      const els = Array.from(document.querySelectorAll("button, a"));
      const hit = els.find(
        (e) =>
          e.offsetParent !== null &&
          !e.disabled &&
          (/^download\b/i.test((e.innerText || "").trim()) ||
            e.hasAttribute("download")),
      );
      if (hit) {
        hit.setAttribute("data-e2e-download", "1");
        return true;
      }
      return /error|failed|something went wrong/i.test(document.body.innerText)
        ? "error"
        : false;
    });

  let outcome = "timeout";
  for (let i = 0; i < 60; i++) {
    const s = await findDownload();
    if (s === true) { outcome = "ready"; break; }
    if (s === "error") { outcome = "error"; break; }
    await new Promise((r) => setTimeout(r, 1000));
  }
  check(`conversion completed (got: ${outcome})`, outcome === "ready");

  // Press the download control and confirm bytes land on disk.
  if (outcome === "ready") {
    await page.evaluate(() => {
      const d = document.querySelector("[data-e2e-download]");
      if (d) d.click();
    });

    let got = null;
    for (let i = 0; i < 30; i++) {
      const files = (await fse.readdir(DOWNLOAD_DIR))
        .filter((f) => f !== "fixture.png" && !f.endsWith(".crdownload"));
      if (files.length) { got = files[0]; break; }
      await new Promise((r) => setTimeout(r, 500));
    }
    check(`downloaded file received${got ? ` (${got})` : ""}`, !!got);
    if (got) {
      const size = (await fse.stat(path.join(DOWNLOAD_DIR, got))).size;
      check(`downloaded file is non-empty (${size} bytes)`, size > 100);
    }
  }

  check("no login/register API call was made during the flow", authCalls.length === 0);

  const landed = new URL(page.url()).pathname;
  check(`never navigated to auth (ended on ${landed})`, !/\/(login|register)/.test(landed));

  await browser.close();
  await fse.remove(DOWNLOAD_DIR);

  console.log(`\n${failures ? `GUEST E2E FAILED (${failures})` : "GUEST E2E PASSED"}\n`);
  process.exit(failures ? 1 : 0);
})().catch(async (e) => {
  console.error("harness error:", e.message);
  process.exit(1);
});
