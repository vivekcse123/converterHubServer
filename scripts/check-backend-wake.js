"use strict";

/**
 * Verifies the cold-start retry interceptor against the real production bundle.
 *
 * Not a unit test of a copy of the logic: it serves the actual built dist and
 * drives a real Angular HttpClient call (the public portfolio page), then
 * answers that call from Puppeteer with the statuses a sleeping Render
 * instance produces. What is asserted is observable behaviour - how many
 * attempts reached the network, and whether the user was told what was
 * happening - rather than anything about the source.
 *
 *   node scripts/check-backend-wake.js --dist=<path to browser dist>
 */

const puppeteer = require("puppeteer");
const { spawn } = require("child_process");
const path = require("path");

const arg = (n, d) => {
  const hit = process.argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.split("=").slice(1).join("=") : d;
};

const DIST = arg("dist", "");
const PORT = Number(arg("port", "4477"));
const API_HOST = "converterhubserver-i5kt.onrender.com";

let pass = 0, fail = 0;
const ok = (c, m, extra = "") => {
  if (c) { pass++; console.log(`  PASS  ${m}`); }
  else   { fail++; console.log(`  FAIL  ${m}${extra ? ` — ${extra}` : ""}`); }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  if (!DIST) { console.error("--dist is required"); process.exit(2); }

  const server = spawn("node", [path.join(__dirname, "serve-dist.js"), `--port=${PORT}`, `--dist=${DIST}`], { stdio: "ignore" });
  await sleep(1200);

  const browser = await puppeteer.launch({ headless: "new", args: ["--no-sandbox"] });

  /**
   * Loads /p/<user> with the API answered by `plan`, a list of statuses handed
   * out in order. Returns how many attempts actually hit the network and
   * whether the waking notice was ever shown.
   */
  async function run(plan, { method = "GET", waitMs = 12_000 } = {}) {
    const page = await browser.newPage();
    let attempts = 0;
    let sawNotice = false;

    await page.setRequestInterception(true);
    page.on("request", (req) => {
      const u = new URL(req.url());
      if (u.hostname === API_HOST && u.pathname.startsWith("/api/public/portfolio")) {
        const status = plan[Math.min(attempts, plan.length - 1)];
        attempts++;
        return req.respond({
          status,
          contentType: "application/json",
          headers: { "Access-Control-Allow-Origin": "*" },
          body: status === 200
            ? JSON.stringify({ success: true, data: { portfolio: { username: "t", displayName: "T", theme: "minimal", isPublic: true, sections: [], projects: [], skills: [], social: {} } } })
            : JSON.stringify({ success: false, message: "cold" }),
        });
      }
      if (u.hostname === API_HOST) {
        return req.respond({ status: 200, contentType: "application/json", headers: { "Access-Control-Allow-Origin": "*" }, body: "{}" });
      }
      req.continue();
    });

    // Poll for the notice while the retry cycle runs.
    const poller = setInterval(async () => {
      try {
        if (await page.$("[data-backend-waking]")) sawNotice = true;
      } catch { /* page may be navigating */ }
    }, 150);

    await page.goto(`http://127.0.0.1:${PORT}/p/testuser`, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
    await sleep(waitMs);
    clearInterval(poller);
    await page.close();
    return { attempts, sawNotice };
  }

  try {
    console.log("\nCold start: 503, 503, then 200");
    const cold = await run([503, 503, 200]);
    ok(cold.attempts === 3, "retries twice then succeeds (3 attempts)", `saw ${cold.attempts}`);
    ok(cold.sawNotice, "tells the user the server is starting");

    console.log("\nServer awake and answering 404");
    const notFound = await run([404], { waitMs: 6_000 });
    ok(notFound.attempts === 1, "a 404 is not retried", `saw ${notFound.attempts}`);
    ok(!notFound.sawNotice, "no waking notice for a real answer");

    console.log("\nBackend genuinely down (503 throughout)");
    const down = await run([503, 503, 503, 503], { waitMs: 14_000 });
    ok(down.attempts === 3, "retrying is bounded, not a loop (3 attempts)", `saw ${down.attempts}`);

    console.log("\nNon-idempotent request (login POST) answered 503");
    // The safety property that matters most. A retried POST could mint a
    // second Razorpay order or a second conversion job, so a mutation must
    // fail once and stay failed, however cold the backend looks.
    {
      const page = await browser.newPage();
      let posts = 0;
      await page.setRequestInterception(true);
      page.on("request", (req) => {
        const u = new URL(req.url());
        // A JSON POST is preflighted. Answering OPTIONS without
        // Allow-Methods/Allow-Headers makes the browser abandon the request
        // before the POST is ever sent, which would make the assertion below
        // pass on zero requests instead of on the behaviour it names.
        if (u.hostname === API_HOST && req.method() === "OPTIONS") {
          return req.respond({ status: 204, headers: {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type,Authorization,X-Requested-With",
            "Access-Control-Max-Age": "0",
          }, body: "" });
        }
        if (u.hostname === API_HOST && req.method() === "POST") {
          posts++;
          return req.respond({ status: 503, contentType: "application/json",
            headers: { "Access-Control-Allow-Origin": "*" }, body: JSON.stringify({ success: false }) });
        }
        if (u.hostname === API_HOST) {
          return req.respond({ status: 200, contentType: "application/json",
            headers: { "Access-Control-Allow-Origin": "*" }, body: "{}" });
        }
        req.continue();
      });
      await page.goto(`http://127.0.0.1:${PORT}/login`, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
      await sleep(2500);
      await page.type("#login-email", "probe@example.com").catch(() => {});
      await page.type('input[name="password"]', "probe-password").catch(() => {});
      await page.click('button[type="submit"]').catch(() => {});
      await sleep(12_000);
      ok(posts >= 1, "the login POST actually reached the network (guards the next check)", `saw ${posts}`);
      ok(posts === 1, "a POST is never retried, however cold the backend looks", `saw ${posts}`);
      await page.close();
    }

    console.log("\nSuccess first time");
    const fine = await run([200], { waitMs: 5_000 });
    ok(fine.attempts === 1, "a healthy request is not retried", `saw ${fine.attempts}`);
    ok(!fine.sawNotice, "no notice when nothing went wrong");
  } finally {
    await browser.close();
    server.kill();
  }

  console.log(`\n  ${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
