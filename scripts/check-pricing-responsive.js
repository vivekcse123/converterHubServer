"use strict";
/**
 * Does the 2026-12-31 reprice render correctly, at every viewport?
 *
 * Checks the figures a customer actually sees (not the constants), that the
 * withdrawn ₹599 appears nowhere, that the savings claim is arithmetically
 * true against the prices on the page, and that nothing overflows sideways.
 *
 * Run: node scripts/check-pricing-responsive.js   (needs ng serve on :4200)
 */
const puppeteer = require("puppeteer");

const BASE = process.env.BASE_URL || "http://localhost:4200";
const VIEWS = [
  { name: "mobile",  width: 390,  height: 844 },
  { name: "tablet",  width: 768,  height: 1024 },
  { name: "desktop", width: 1440, height: 900 },
];
const PAGES = ["/pricing", "/"];

let failures = 0;
const check = (name, pass, detail = "") => {
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
  if (!pass) failures++;
};

(async () => {
  const browser = await puppeteer.launch({ headless: "new", args: ["--no-sandbox"] });

  for (const path of PAGES) {
    for (const v of VIEWS) {
      const page = await browser.newPage();
      await page.setViewport({ width: v.width, height: v.height });
      // networkidle2 never fires against ng serve (the live-reload socket
      // stays open), so settle explicitly instead.
      await page.goto(BASE + path, { waitUntil: "domcontentloaded", timeout: 60000 });
      await new Promise((r) => setTimeout(r, 2500));

      const res = await page.evaluate(() => {
        return {
          // innerText only, and the homepage FAQ answers would be invisible:
          // they live inside collapsed <details>, so the price copy in them is
          // real and shipped but absent from the rendered text.
          text:     document.body.innerText,
          domText:  document.body.textContent || "",
          scrollW: document.documentElement.scrollWidth,
          clientW: document.documentElement.clientWidth,
        };
      });

      const label = `${path} @ ${v.name}`;
      console.log(`\n── ${label} (${v.width}px) ──`);

      // Checked against the DOM, so a withdrawn price cannot hide inside a
      // collapsed accordion and ship unnoticed.
      check(`${label}: withdrawn ₹599 is absent from the DOM`, !res.domText.includes("₹599"));
      check(`${label}: no horizontal overflow`,
        res.scrollW <= res.clientW + 1, `scrollW ${res.scrollW} vs ${res.clientW}`);

      if (path === "/") {
        // The homepage carries NO pricing cards — pricing-preview.component is
        // dead code, never imported by home.component. Its only price copy is
        // the FAQ, whose answers are rendered only for the open question
        // (openFaqIdx), so neither innerText nor textContent sees them at load.
        //
        // Two separate surfaces, both of which must carry the new price: the
        // FAQPage JSON-LD that search engines read, and the answer a visitor
        // sees after clicking. A reprice that updates only one of them leaves
        // a stale price quoted in search results.
        const ld = await page.evaluate(() =>
          [...document.querySelectorAll('script[type="application/ld+json"]')]
            .map((n) => n.textContent || "").join("\n"));
        check(`${label}: FAQ structured data quotes ₹299`, ld.includes("₹299"));
        check(`${label}: FAQ structured data quotes ₹149`, ld.includes("₹149"));

        // Now the visitor-facing path: open the pricing question.
        const opened = await page.evaluate(() => {
          const btns = [...document.querySelectorAll("button, summary, [role=button]")];
          const target = btns.find((b) => /completely free/i.test(b.textContent || ""));
          if (!target) return false;
          target.click();
          return true;
        });
        check(`${label}: the pricing FAQ question is reachable`, opened);
        if (opened) {
          await new Promise((r) => setTimeout(r, 400));
          const after = await page.evaluate(() => document.body.innerText);
          check(`${label}: opened FAQ answer shows ₹299`, after.includes("₹299"));
          check(`${label}: opened FAQ answer shows ₹149`, after.includes("₹149"));
        }
      }

      if (path === "/pricing") {
        check(`${label}: yearly ₹299 is visible on screen`, res.text.includes("₹299"));
        check(`${label}: monthly ₹49 is shown`, res.text.includes("₹49"));
        check(`${label}: Portfolio Only ₹149 is shown`, res.text.includes("₹149"));
        // The savings claim must agree with the prices printed beside it.
        const saving = 49 * 12 - 299;
        check(`${label}: savings copy matches the prices on the page`,
          res.text.includes(`₹${saving}`), `expected ₹${saving} (12×49 − 299)`);
      }

      await page.close();
    }
  }

  await browser.close();
  console.log("\n" + "─".repeat(58));
  console.log(failures ? `${failures} FAILED` : "all checks passed");
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error("crashed:", e.message); process.exit(1); });
