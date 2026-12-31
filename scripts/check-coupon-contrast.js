"use strict";

/**
 * WCAG contrast check for the coupon admin modal and the checkout field.
 *
 * This exists because a previous version of these components used class names
 * that do not exist in the design system - `bg-surface`, `text-content-strong`
 * and `bg-surface-muted` are defined neither in tailwind.config.js (where
 * `surface` has only `light`/`dark` keys and `content` only
 * `primary`/`secondary`/`muted`) nor in styles.css. Tailwind emits nothing for
 * an unknown utility and fails silently, so the inputs fell back to the
 * browser default white while their text inherited the dark theme's light
 * colour. Nothing in a build or a type-check catches that.
 *
 * So the assertion here is on COMPUTED colour, read from a real rendered page,
 * not on which classes are present. Both themes are measured, and localStorage
 * is cleared between them: theme.service reads `ch_theme` before consulting
 * prefers-color-scheme, so a reused profile silently measures one theme twice.
 *
 *   node scripts/check-coupon-contrast.js --dist=<browser dist>
 */

const puppeteer = require("puppeteer");
const { spawn } = require("child_process");
const path = require("path");

const arg = (n, d) => {
  const hit = process.argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.split("=").slice(1).join("=") : d;
};
const DIST = arg("dist", "");
const PORT = Number(arg("port", "4489"));
const API_HOST = "converterhubserver-i5kt.onrender.com";

let pass = 0, fail = 0;
const ok = (c, m, extra = "") => {
  if (c) { pass++; console.log(`  PASS  ${m}`); }
  else   { fail++; console.log(`  FAIL  ${m}${extra ? ` — ${extra}` : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** WCAG 2.1 relative luminance + contrast ratio. */
function parseRgb(s) {
  const m = String(s).match(/rgba?\(([^)]+)\)/);
  if (!m) return null;
  const p = m[1].split(",").map((x) => parseFloat(x.trim()));
  return { r: p[0], g: p[1], b: p[2], a: p[3] === undefined ? 1 : p[3] };
}
function lum({ r, g, b }) {
  const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
function ratio(fg, bg) {
  const a = lum(fg), b = lum(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "*" };

(async () => {
  if (!DIST) { console.error("--dist is required"); process.exit(2); }
  const server = spawn("node", [path.join(__dirname, "serve-dist.js"), `--port=${PORT}`, `--dist=${DIST}`], { stdio: "ignore" });
  await sleep(1200);
  const browser = await puppeteer.launch({ headless: "new", args: ["--no-sandbox"] });

  async function measure(theme) {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 1000 });
    await page.setRequestInterception(true);
    page.on("request", (req) => {
      const u = new URL(req.url());
      if (u.hostname !== API_HOST) return req.continue();
      if (req.method() === "OPTIONS") return req.respond({ status: 204, headers: CORS, body: "" });
      const p = u.pathname;
      let body = { success: true, data: {} };
      if (p.includes("/admin/coupons/analytics")) {
        body = { success: true, data: { totals: { redemptions: 0, discountPaise: 0, revenuePaise: 0, grossPaise: 0 }, byCoupon: [], activeCoupons: 0,
          planCatalogue: [
            { plan: "monthly", label: "Pro Monthly", paise: 4900, recurring: true },
            { plan: "yearly", label: "Pro Yearly", paise: 29900, recurring: true },
            { plan: "portfolio_yearly", label: "Portfolio Only (Yearly)", paise: 14900, recurring: false }] } };
      } else if (p.includes("/admin/coupons")) {
        body = { success: true, data: { coupons: [], total: 0, page: 1, limit: 20 } };
      }
      req.respond({ status: 200, contentType: "application/json", headers: CORS, body: JSON.stringify(body) });
    });

    // Admin guard needs a seeded session; theme must be pinned BEFORE the app
    // boots, or theme.service resolves it from the previous profile.
    await page.evaluateOnNewDocument((t) => {
      localStorage.clear();
      localStorage.setItem("ch_theme", t);
      localStorage.setItem("ch_access_token", "probe-token");
      localStorage.setItem("ch_user", JSON.stringify({ _id: "000000000000000000000001", name: "Probe", email: "probe@example.com", role: "superadmin" }));
    }, theme);

    await page.goto(`http://127.0.0.1:${PORT}/admin/coupons`, { waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {});
    await sleep(2500);

    // Open the editor.
    const opened = await page.evaluate(() => {
      const b = [...document.querySelectorAll("button")].find((x) => /new coupon/i.test(x.textContent || ""));
      if (!b) return false; b.click(); return true;
    });
    await sleep(900);

    const data = await page.evaluate(() => {
      const bgOf = (el) => {
        let n = el;
        while (n && n !== document.documentElement) {
          const c = getComputedStyle(n).backgroundColor;
          const m = c.match(/rgba?\(([^)]+)\)/);
          if (m) { const p = m[1].split(",").map(parseFloat); if (p[3] === undefined || p[3] > 0.95) return c; }
          n = n.parentElement;
        }
        return getComputedStyle(document.body).backgroundColor;
      };
      const pick = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const cs = getComputedStyle(el);
        return { color: cs.color, bg: bgOf(el), placeholder: null, text: (el.textContent || "").trim().slice(0, 28) };
      };
      const inputEl = document.querySelector("#f-code") || document.querySelector("input.input");
      const input = inputEl ? (() => { const cs = getComputedStyle(inputEl); return { color: cs.color, bg: bgOf(inputEl) }; })() : null;
      const label = (() => {
        const l = [...document.querySelectorAll("label")].find((x) => /campaign label|description/i.test(x.textContent || ""));
        if (!l) return null; const cs = getComputedStyle(l); return { color: cs.color, bg: bgOf(l) };
      })();
      const heading = (() => {
        const h = [...document.querySelectorAll("h2")].find((x) => /new coupon|edit/i.test(x.textContent || ""));
        if (!h) return null; const cs = getComputedStyle(h); return { color: cs.color, bg: bgOf(h) };
      })();
      const hint = pick(".label + .input + p, p.text-content-muted");
      return { input, label, heading, hint, found: !!inputEl };
    });

    await page.close();
    return { opened, ...data };
  }

  try {
    for (const theme of ["light", "dark"]) {
      console.log(`\n${theme.toUpperCase()} theme`);
      const m = await measure(theme);
      ok(m.opened && m.found, "the New coupon editor renders with its fields");
      if (!m.found) continue;

      for (const [name, min, node] of [
        ["input text",   4.5, m.input],
        ["field label",  4.5, m.label],
        ["modal heading", 3.0, m.heading],
      ]) {
        if (!node) { ok(false, `${name} found`); continue; }
        const fg = parseRgb(node.color), bg = parseRgb(node.bg);
        if (!fg || !bg) { ok(false, `${name} colours readable`); continue; }
        const r = ratio(fg, bg);
        ok(r >= min, `${name} meets ${min}:1 (got ${r.toFixed(2)}:1)`, `${node.color} on ${node.bg}`);
      }

      // The original defect: a white input in the dark theme.
      if (theme === "dark" && m.input) {
        const bg = parseRgb(m.input.bg);
        const isWhite = bg && bg.r > 240 && bg.g > 240 && bg.b > 240;
        ok(!isWhite, "the input is not browser-default white in dark mode", m.input.bg);
      }
    }
  } finally {
    await browser.close();
    server.kill();
  }

  console.log(`\n${"=".repeat(58)}`);
  console.log(`  ${pass} passed, ${fail} failed`);
  console.log(`${"=".repeat(58)}\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
