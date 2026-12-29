"use strict";
/**
 * Proves the premium/free gating on the PDF export still behaves after the
 * layout work: a non-Pro user downloading a PREMIUM template gets the
 * watermark, the same user downloading a FREE template does not, and a Pro
 * user never does. Drives the real builder and the real endpoint.
 */
require("dotenv").config({ path: require("path").join(__dirname, "..", ".env") });
const fs = require("fs"), path = require("path");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const puppeteer = require("puppeteer");
const User = require("../src/models/User");
const { makeResume } = require("../pdf-fixtures");

const OUT = process.argv[2] || path.join(__dirname, "..", ".ui-shots", "pdf-watermark");
const FRONTEND = process.env.UI_BASE || "http://localhost:4200";
const MARK = "Upgrade to Pro";

// Through the UI. A non-Pro user on a PREMIUM template never reaches the
// export at all — resume-builder.component.ts `download()` opens the upgrade
// modal and returns — so the expectation there is "blocked, no PDF". The
// server-side watermark branch is only reachable by calling the endpoint
// directly, which `apiCases` below does.
const UI_CASES = [
  { tpl: "ats-professional", pro: false, expectBlocked: true,  expectMark: null  }, // premium, unpaid → paywalled
  { tpl: "ats-professional", pro: true,  expectBlocked: false, expectMark: false }, // premium, Pro    → clean
  { tpl: "minimal",          pro: false, expectBlocked: false, expectMark: false }, // free, unpaid    → clean
];

async function pdfText(buf) {
  const pdfjsLib = require("pdfjs-dist/legacy/build/pdf.js");
  pdfjsLib.GlobalWorkerOptions.workerSrc = "";
  const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(buf), verbosity: 0, isEvalSupported: false }).promise;
  let t = "";
  for (let i = 1; i <= pdf.numPages; i++) {
    t += (await (await pdf.getPage(i)).getTextContent()).items.map(x => x.str).join(" ") + " ";
  }
  return t;
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  await mongoose.connect(process.env.MONGODB_URI);
  const browser = await puppeteer.launch({
    headless: "new", args: ["--no-sandbox", "--disable-setuid-sandbox", "--force-color-profile=srgb"],
    protocolTimeout: 600_000,
  });
  const shutdown = async () => { try { await browser.close(); } catch {} try { await mongoose.disconnect(); } catch {} process.exit(130); };
  process.on("SIGINT", shutdown); process.on("SIGTERM", shutdown);

  let failures = 0;
  for (const { tpl, pro, expectBlocked, expectMark } of UI_CASES) {
    const email = `wm-${pro ? "pro" : "free"}-probe@apnaconverter.local`;
    await User.deleteOne({ email });
    const user = await User.create({
      name: "WM Probe", email,
      password: "Probe!" + Math.random().toString(36).slice(2) + "A1",
      role: "user", isActive: true,
      ...(pro ? { subscription: { plan: "yearly", status: "active", currentPeriodEnd: new Date(Date.now() + 86400e3) } } : {}),
    });
    const token = jwt.sign({ id: user._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1d" });
    const chUser = {
      _id: user._id.toString(), id: user._id.toString(), name: user.name, email,
      role: "user", isActive: true,
      subscription: pro ? { plan: "yearly", status: "active", currentPeriodEnd: user.subscription.currentPeriodEnd } : undefined,
      templatePurchases: [],
    };

    const page = await browser.newPage();
    await page.setViewport({ width: 1600, height: 1200 });
    let pdfB64 = null;
    await page.exposeFunction("__capturePdf", b64 => { pdfB64 = b64; });
    await page.evaluateOnNewDocument((t, u, r, api) => {
      if (api) window.__API_OVERRIDE = api;
      localStorage.setItem("ch_access_token", t);
      localStorage.setItem("ch_user", JSON.stringify(u));
      localStorage.setItem("rb_resumes_v1", JSON.stringify([r]));
      localStorage.setItem("rb_active_id_v1", r.id);
      const of = window.fetch;
      window.fetch = async function (...a) {
        if (window.__API_OVERRIDE && typeof a[0] === "string" && a[0].includes("/api/resume/")) {
          a[0] = a[0].replace(/^https?:\/\/[^/]+\/api/, window.__API_OVERRIDE);
        }
        const res = await of.apply(this, a);
        const url = typeof a[0] === "string" ? a[0] : a[0]?.url || "";
        if (url.includes("/resume/render-html") && res.ok) {
          res.clone().arrayBuffer().then(b => {
            let s = ""; const by = new Uint8Array(b);
            for (let i = 0; i < by.length; i++) s += String.fromCharCode(by[i]);
            window.__capturePdf(btoa(s));
          }).catch(() => {});
        }
        return res;
      };
    }, token, chUser, makeResume(tpl, "short"), process.env.API_BASE || "");
    page.on("request", req => {
      if (req.url().includes("/resume/render-html") && req.method() === "POST") {
        try { fs.writeFileSync(path.join(OUT, "captured-payload.json"), req.postData()); } catch {}
      }
    });

    const label = `${tpl}-${pro ? "pro" : "free"}`;
    try {
      await page.goto(`${FRONTEND}/resume-builder`, { waitUntil: "networkidle2", timeout: 120000 });
      await page.waitForSelector(".resume-page", { timeout: 60000 });
      await new Promise(r => setTimeout(r, 2500));
      const clicked = await page.evaluate(() => {
        const b = Array.from(document.querySelectorAll("button")).find(x => {
          const t = (x.textContent || "").replace(/\s+/g, " ").trim();
          return /download/i.test(t) && !/word|docx/i.test(t);
        });
        if (!b) return false; b.click(); return true;
      });
      if (!clicked) throw new Error("Download button not found");
      const dl = Date.now() + (expectBlocked ? 20000 : 150000);
      while (!pdfB64 && Date.now() < dl) await new Promise(r => setTimeout(r, 400));

      if (expectBlocked) {
        const modal = await page.evaluate(() =>
          /unlock your complete career toolkit|just want this template/i.test(document.body.innerText || ""));
        const ok = !pdfB64 && modal;
        if (!ok) failures++;
        console.log(`${label.padEnd(30)} ${ok ? "OK  " : "FAIL"} paywalled=${!pdfB64} upgradePromptShown=${modal}`);
      } else {
        if (!pdfB64) throw new Error("no render-html response");
        const buf = Buffer.from(pdfB64, "base64");
        fs.writeFileSync(path.join(OUT, `${label}.pdf`), buf);
        const has = (await pdfText(buf)).includes(MARK);
        const ok = has === expectMark;
        if (!ok) failures++;
        console.log(`${label.padEnd(30)} ${ok ? "OK  " : "FAIL"} watermark=${has} expected=${expectMark}`);
      }
    } catch (e) {
      failures++;
      console.log(`${label.padEnd(30)} FAIL ${e.message}`);
    }
    await page.close();
    await User.deleteOne({ email });
  }
  // ── Server-side branch, reached only by calling the endpoint directly ─────
  // Captures a real export payload from the builder, then replays it with a
  // non-Pro token to prove renderHtml still stamps the watermark itself rather
  // than trusting the client's access claim.
  {
    const email = "wm-api-probe@apnaconverter.local";
    await User.deleteOne({ email });
    const freeUser = await User.create({
      name: "WM API Probe", email,
      password: "Probe!" + Math.random().toString(36).slice(2) + "A1",
      role: "user", isActive: true,
    });
    const freeToken = jwt.sign({ id: freeUser._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1d" });
    const payloadPath = path.join(OUT, "captured-payload.json");
    if (fs.existsSync(payloadPath)) {
      for (const [tpl, expectMark] of [["ats-professional", true], ["minimal", false]]) {
        const body = JSON.parse(fs.readFileSync(payloadPath, "utf8"));
        body.templateId = tpl;
        const res = await fetch(`${process.env.API_BASE || "http://localhost:3001/api"}/resume/render-html`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${freeToken}` },
          body: JSON.stringify(body),
        });
        if (!res.ok) { console.log(`api ${tpl} (free)`.padEnd(30) + ` FAIL http ${res.status}`); failures++; continue; }
        const has = (await pdfText(Buffer.from(await res.arrayBuffer()))).includes(MARK);
        const ok = has === expectMark;
        if (!ok) failures++;
        console.log(`api ${tpl} (free)`.padEnd(30) + ` ${ok ? "OK  " : "FAIL"} watermark=${has} expected=${expectMark}`);
      }
    } else {
      console.log("api watermark check        SKIP no captured payload");
    }
    await User.deleteOne({ email });
  }

  await browser.close();
  await mongoose.disconnect();
  console.log(failures ? `\n${failures} failure(s)` : "\nall watermark expectations met");
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error("FATAL", e); process.exit(1); });
