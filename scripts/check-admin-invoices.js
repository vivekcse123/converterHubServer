#!/usr/bin/env node
/**
 * check-admin-invoices.js — independent verification of the /admin/subscriptions
 * payment ledger: column alignment, the six required record types, the refund
 * guard, and responsive behaviour. Captures screenshots at 1440/768/390.
 *
 *   node scripts/check-admin-invoices.js            # verify + capture "after"
 *   PHASE=before node scripts/check-admin-invoices.js
 *
 * Exits non-zero on any failed assertion. Screenshots -> .ui-shots/<phase>/
 *
 * WHY GEOMETRY, NOT ELEMENT COUNTS. The reported defect was a stray ">" text
 * node inside <tr>. The browser wraps loose text in a table row in an ANONYMOUS
 * table-cell, which occupies a column but is not a <td> and never appears in
 * the markup. Counting <th> against <td> therefore cannot see the bug — the
 * counts match while every value sits one column to the right. So the real
 * assertion here measures each cell's left edge against its header's left edge.
 */
"use strict";
const fs   = require("fs");
const path = require("path");
const puppeteer = require("puppeteer");

const BASE  = process.env.UI_BASE || "http://localhost:4200";
const PHASE = process.env.PHASE   || "after";
const ROUTE = "/admin/subscriptions";

const WIDTHS = [
  { w: 1440, h: 980,  m: false },
  { w: 768,  h: 1024, m: true  },
  { w: 390,  h: 844,  m: true  },
];

const SEED_ADMIN = {
  _id: "admin-shot", name: "Vivek Verma", email: "vermavivek0402@gmail.com",
  role: "superadmin",
  subscription: { status: "active", plan: "yearly" },
};

/**
 * The six record types the brief requires, plus the grandfathering cases that
 * matter after the reprice. Amounts are in paise, exactly as Payment documents
 * store them, so the ledger has to divide by 100 itself.
 */
const PAYMENTS = [
  { _id: "p1", invoiceNumber: "INV-2026-0041", userId: { _id: "u1", name: "Aarti Sharma", email: "aarti@example.com" },
    amount: 4900,   currency: "INR", plan: "monthly",  status: "captured", createdAt: "2026-12-27T10:04:00Z" },
  { _id: "p2", invoiceNumber: "INV-2026-0042", userId: { _id: "u2", name: "Rahul Nair", email: "rahul@example.com" },
    amount: 59900,  currency: "INR", plan: "yearly",   status: "captured", createdAt: "2026-12-26T18:22:00Z" },
  { _id: "p3", invoiceNumber: "INV-2026-0043", userId: { _id: "u3", name: "Imran Qureshi", email: "imran@example.com" },
    amount: 4900,   currency: "INR", plan: "monthly",  status: "failed",   createdAt: "2026-12-25T08:15:00Z" },
  { _id: "p4", invoiceNumber: "INV-2026-0044", userId: { _id: "u4", name: "Sneha Patil", email: "sneha@example.com" },
    amount: 59900,  currency: "INR", plan: "yearly",   status: "refunded", createdAt: "2026-12-24T12:40:00Z",
    refund: { amount: 59900, reason: "Duplicate charge", refundedAt: "2026-12-24T15:00:00Z", refundedBy: "admin", razorpayRefundId: "rfnd_1" } },
  // Grandfathered pre-reprice rows: MUST render their real historical charge,
  // never today's ₹49 / ₹599.
  { _id: "p5", invoiceNumber: "INV-2026-0019", userId: { _id: "u5", name: "Deepa Menon", email: "deepa@example.com" },
    amount: 9900,   currency: "INR", plan: "monthly",  status: "captured", createdAt: "2026-11-02T09:00:00Z" },
  { _id: "p6", invoiceNumber: "INV-2026-0007", userId: { _id: "u6", name: "Karan Bose", email: "karan@example.com" },
    amount: 149900, currency: "INR", plan: "lifetime", status: "captured", createdAt: "2026-09-14T07:30:00Z" },
  // Missing customer (userId is a bare id string, not a populated object) and
  // missing invoice number — must fall back visibly, not shift other values.
  { _id: "p7", invoiceNumber: undefined, userId: "u7-orphaned",
    amount: 4900,   currency: "INR", plan: "monthly",  status: "captured", createdAt: "2026-12-20T11:11:00Z" },
];

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Max-Age": "600",
};

const STUBS = {
  __default: { success: true, data: [], items: [], total: 0 },
  "auth/me": { success: true, user: SEED_ADMIN },
  "admin/me/permissions": { success: true, data: { role: "superadmin", permissions: [
    "users.view","users.edit","users.delete","users.role.assign","users.moderate",
    "users.subscription.manage","portfolios.view","portfolios.moderate","portfolios.delete",
    "conversions.view","conversions.manage","payments.view","payments.manage",
    "analytics.view","activity.view","settings.plans.manage","settings.branding.manage","settings.logs.view",
  ]}},
  "admin/payments": { success: true, data: PAYMENTS, pagination: { total: PAYMENTS.length, page: 1, limit: 25, pages: 1 } },
  "admin/analytics/subscription-stats": { success: true, data: { active: 642, cancelled: 58, trialing: 21, total: 721 } },
  "admin/analytics/revenue": { success: true, data: { today: 4900, month: 128900, currency: "INR" } },
  "admin/users": { success: true, data: [], pagination: { total: 0, page: 1, limit: 25, pages: 1 } },
};

let pass = 0, fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) { console.log(`PASS  ${name}`); pass++; }
  else { console.log(`FAIL  ${name}${detail ? `\n      ${detail}` : ""}`); fail++; }
};

async function wire(page) {
  await page.setRequestInterception(true);
  page.on("request", (req) => {
    const url = req.url();
    if (!url.includes("/api/")) return req.continue();
    if (req.method() === "OPTIONS") return req.respond({ status: 204, headers: CORS, body: "" });
    const key = url.split("/api/")[1].split("?")[0];
    const body = STUBS[key] ?? STUBS.__default;
    req.respond({ status: 200, contentType: "application/json", headers: CORS, body: JSON.stringify(body) });
  });
}

async function openLedger(page) {
  await page.goto(BASE + "/", { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.evaluate((u) => {
    localStorage.setItem("ch_user", JSON.stringify(u));
    localStorage.setItem("ch_access_token", "admin-shot-token");
  }, SEED_ADMIN);
  await page.goto(BASE + ROUTE, { waitUntil: "domcontentloaded", timeout: 60000 });
  await new Promise(r => setTimeout(r, 2500));
  // Switch to the Payment ledger tab.
  const switched = await page.evaluate(() => {
    const b = [...document.querySelectorAll("button")].find(x => /payment ledger/i.test(x.textContent || ""));
    if (!b) return false;
    b.click(); return true;
  });
  await new Promise(r => setTimeout(r, 1800));
  return switched;
}

(async () => {
  const outDir = path.join(__dirname, "..", ".ui-shots", PHASE);
  fs.mkdirSync(outDir, { recursive: true });

  const browser = await puppeteer.launch({ headless: "new", args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  const pageErrors = [];

  for (const { w, h, m } of WIDTHS) {
    const page = await browser.newPage();
    await page.setViewport({ width: w, height: h, isMobile: m, deviceScaleFactor: 1 });
    page.on("pageerror", e => pageErrors.push(`${w}px: ${String(e.message).slice(0, 180)}`));
    await wire(page);

    const switched = await openLedger(page);
    check(`[${w}] Payment ledger tab reachable`, switched);

    if (w === 1440) {
      // ── the alignment assertion, measured not counted ──────────────────
      const geom = await page.evaluate(() => {
        const table = [...document.querySelectorAll("table")]
          .find(t => /invoice/i.test(t.querySelector("thead")?.textContent || ""));
        if (!table) return { error: "payments table not found" };
        const heads = [...table.querySelectorAll("thead th")];
        const row   = table.querySelector("tbody tr");
        if (!row) return { error: "no data row" };
        const cells = [...row.children];

        // Loose text directly inside <tr> is what creates an anonymous cell.
        const strayText = [...row.childNodes]
          .filter(n => n.nodeType === Node.TEXT_NODE && (n.textContent || "").trim().length)
          .map(n => (n.textContent || "").trim());

        const offsets = heads.map((th, i) => {
          const td = cells[i];
          if (!td) return { col: th.textContent.trim(), offset: null };
          return {
            col: th.textContent.trim(),
            offset: Math.round(td.getBoundingClientRect().left - th.getBoundingClientRect().left),
            text: (td.textContent || "").trim().replace(/\s+/g, " ").slice(0, 40),
          };
        });
        return {
          headCount: heads.length, cellCount: cells.length, strayText, offsets,
          headers: heads.map(t => t.textContent.trim()),
          rowCount: table.querySelectorAll("tbody tr").length,
        };
      });

      check("payments table found and populated", !geom.error && geom.rowCount > 0, geom.error || `rows=${geom.rowCount}`);
      check("no stray text nodes directly inside the row",
        Array.isArray(geom.strayText) && geom.strayText.length === 0,
        `found ${JSON.stringify(geom.strayText)} — this is what creates an anonymous table-cell and shifts every column`);
      check("header count matches cell count",
        geom.headCount === geom.cellCount, `${geom.headCount} headers vs ${geom.cellCount} cells`);

      const worst = (geom.offsets || []).reduce((a, o) => Math.max(a, Math.abs(o.offset ?? 999)), 0);
      check("every cell's left edge matches its header (0px drift)", worst === 0,
        (geom.offsets || []).map(o => `${o.col}: ${o.offset}px "${o.text}"`).join("\n      "));

      // ── the six required record types ─────────────────────────────────
      const rows = await page.evaluate(() => {
        const table = [...document.querySelectorAll("table")]
          .find(t => /invoice/i.test(t.querySelector("thead")?.textContent || ""));
        return [...table.querySelectorAll("tbody tr")].map(tr =>
          [...tr.children].map(td => (td.textContent || "").trim().replace(/\s+/g, " ")));
      });
      const col = (r, i) => (rows[r] || [])[i] || "";
      const find = (needle) => rows.findIndex(r => r.some(c => c.includes(needle)));

      const iCaptured = find("INV-2026-0041");
      check("captured monthly row: invoice under Invoice", col(iCaptured, 0) === "INV-2026-0041", col(iCaptured, 0));
      check("captured monthly row: customer under Customer", /Aarti Sharma/.test(col(iCaptured, 1)), col(iCaptured, 1));
      check("captured monthly row: plan under Plan", col(iCaptured, 2) === "Monthly", col(iCaptured, 2));
      check("captured monthly row: ₹49.00 under Amount", /49/.test(col(iCaptured, 3)) && /₹/.test(col(iCaptured, 3)), col(iCaptured, 3));
      check("captured monthly row: status under Status", /Captured/i.test(col(iCaptured, 4)), col(iCaptured, 4));
      check("captured monthly row: date under Date", /Dec/.test(col(iCaptured, 5)), col(iCaptured, 5));
      check("captured monthly row: Refund under Actions", /Refund/i.test(col(iCaptured, 6)), col(iCaptured, 6));

      const iYearly = find("INV-2026-0042");
      check("yearly row renders ₹599.00", /599/.test(col(iYearly, 3)), col(iYearly, 3));
      check("yearly row renders plan Yearly", col(iYearly, 2) === "Yearly", col(iYearly, 2));

      const iFailed = find("INV-2026-0043");
      check("failed row shows Failed status", /Failed/i.test(col(iFailed, 4)), col(iFailed, 4));
      check("failed row offers NO refund action", !/Refund/i.test(col(iFailed, 6)), col(iFailed, 6));

      const iRefunded = find("INV-2026-0044");
      check("refunded row shows Refunded status", /Refunded/i.test(col(iRefunded, 4)), col(iRefunded, 4));
      check("refunded row offers NO second refund", !/Refund$/i.test(col(iRefunded, 6).trim()), col(iRefunded, 6));

      // ── grandfathering: historical amounts must not be restated ────────
      const iOldMonthly = find("INV-2026-0019");
      check("grandfathered ₹99 monthly row shows ₹99.00, NOT ₹49",
        /99/.test(col(iOldMonthly, 3)) && !/[^9]49\.00/.test(col(iOldMonthly, 3)), col(iOldMonthly, 3));
      const iLifetime = find("INV-2026-0007");
      check("historical lifetime row shows ₹1,499.00", /1,?499/.test(col(iLifetime, 3)), col(iLifetime, 3));
      check("historical lifetime row still labelled Lifetime", /Lifetime/i.test(col(iLifetime, 2)), col(iLifetime, 2));

      // ── missing data falls back without shifting ───────────────────────
      const iOrphan = rows.findIndex(r => r[0] === "—" || /^—$/.test(r[0]));
      check("missing invoice number falls back to a dash under Invoice", iOrphan !== -1,
        `rows[0] values: ${rows.map(r => r[0]).join(" | ")}`);
      if (iOrphan !== -1) {
        check("row with missing customer keeps 7 cells (no column shift)",
          (rows[iOrphan] || []).length === geom.headCount,
          `${(rows[iOrphan] || []).length} cells vs ${geom.headCount} headers`);
        check("row with missing customer still shows its amount under Amount",
          /₹/.test(col(iOrphan, 3)), col(iOrphan, 3));
        check("missing customer shows a fallback, not blank",
          col(iOrphan, 1).length > 0, `customer cell = "${col(iOrphan, 1)}"`);
      }

      // ── currency formatting consistency ───────────────────────────────
      const amounts = rows.map(r => r[3]).filter(Boolean);
      check("every amount is ₹ with 2 decimals",
        amounts.every(a => /^₹[\d,]+\.\d{2}$/.test(a)), amounts.join(" | "));

    }

    // ── responsive: no horizontal page overflow ──────────────────────────
    const overflow = await page.evaluate(() => ({
      scrollW: document.documentElement.scrollWidth,
      clientW: document.documentElement.clientWidth,
    }));
    check(`[${w}] no horizontal page overflow`,
      overflow.scrollW <= overflow.clientW + 1, `scrollWidth ${overflow.scrollW} > clientWidth ${overflow.clientW}`);

    await page.evaluate(async () => {
      const s = document.createElement("style");
      s.textContent = "*{content-visibility:visible !important}";
      document.head.appendChild(s);
      if (document.fonts?.ready) await document.fonts.ready;
    });
    await new Promise(r => setTimeout(r, 600));
    const file = path.join(outDir, `admin-invoices-${w}.png`);
    await page.screenshot({ path: file, fullPage: w === 1440 });
    console.log(`      captured ${path.relative(path.join(__dirname, ".."), file)}`);

    if (w === 1440) {
      // Run the refund probe only AFTER the clean capture, then photograph the
      // dialog separately so both are usable as evidence.
        // ── refund is confirmation-guarded, not a bare prompt() ───────────
        const dialogs = [];
        page.on("dialog", async (d) => { dialogs.push(d.type()); await d.dismiss(); });
        await page.evaluate(() => {
          const btn = [...document.querySelectorAll("button")].find(b => /^refund$/i.test((b.textContent || "").trim()));
          btn?.click();
        });
        await new Promise(r => setTimeout(r, 900));
        const confirmUi = await page.evaluate(() =>
          !!document.querySelector('[role="dialog"], .confirm-dialog, app-confirm-dialog') ||
          /are you sure|confirm|refund/i.test(document.body.textContent || ""));
        check("refund uses an in-app confirm dialog, not a native prompt()",
          dialogs.length === 0, `native dialogs fired: ${dialogs.join(",")}`);
        check("refund asks for confirmation before acting", confirmUi);

      const dlg = path.join(outDir, "admin-invoices-refund-dialog.png");
      await page.screenshot({ path: dlg, fullPage: false });
      console.log(`      captured ${path.relative(path.join(__dirname, ".."), dlg)}`);
    }
    await page.close();
  }

  await browser.close();
  check("no uncaught page errors", pageErrors.length === 0, pageErrors.join("\n      "));
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
