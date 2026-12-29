"use strict";
/**
 * Authentication and Pro-authorization regression suite.
 * Confirms the guest-download work did not loosen any existing check.
 * Usage: node src/scripts/test-auth-pro.js [baseUrl]
 */
require("dotenv").config();
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const { signDownloadToken, signGuestSession } = require("../utils/downloadToken");

const BASE = process.argv[2] || "http://localhost:3000";
let pass = 0, fail = 0;
const check = (n, ok, d = "") => { console.log(`  ${ok ? "PASS" : "FAIL"}  ${n}${d ? "  — " + d : ""}`); ok ? pass++ : fail++; };

const dlSecret = () =>
  process.env.DOWNLOAD_TOKEN_SECRET ||
  crypto.createHmac("sha256", process.env.JWT_SECRET)
    .update("apnaconverter:download-token:v1").digest("hex");

const req = async (p, { method = "GET", token, body } = {}) => {
  const r = await fetch(`${BASE}${p}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  let j = null; try { j = await r.json(); } catch {}
  return { status: r.status, body: j };
};

// Routes behind `protect` (authenticated) and behind `requiresPro`.
const PROTECTED = ["/api/history", "/api/auth/me"];
const PRO = ["/api/career/cover-letter"];
const ADMIN = ["/api/admin/users", "/api/admin/stats"];

(async () => {
  console.log("\n━━━ 1. UNAUTHENTICATED ACCESS IS REFUSED ━━━");
  for (const p of PROTECTED) {
    const r = await req(p);
    check(`${p} without a token → 401`, r.status === 401, `HTTP ${r.status}`);
  }

  console.log("\n━━━ 2. MALFORMED / FORGED USER TOKENS ━━━");
  const wrongSecret = jwt.sign({ id: "000000000000000000000001" }, "not-the-real-secret", { expiresIn: "10m" });
  check("token signed with the wrong secret → 401",
    (await req("/api/history", { token: wrongSecret })).status === 401);
  const expiredUser = jwt.sign({ id: "000000000000000000000001" }, process.env.JWT_SECRET, { expiresIn: -30 });
  check("expired user token → 401",
    (await req("/api/history", { token: expiredUser })).status === 401);
  check("garbage token → 401", (await req("/api/history", { token: "abc.def.ghi" })).status === 401);
  const noId = jwt.sign({ foo: "bar" }, process.env.JWT_SECRET, { expiresIn: "10m" });
  check("validly-signed token with no user id → 401",
    (await req("/api/history", { token: noId })).status === 401);
  const alg = jwt.sign({ id: "000000000000000000000001" }, "", { algorithm: "none" });
  check("alg:none token → 401", (await req("/api/history", { token: alg })).status === 401);

  console.log("\n━━━ 3. GUEST/DOWNLOAD TOKENS CANNOT ACT AS USER SESSIONS ━━━");
  const guestTok = signGuestSession("test-session-id");
  const dlTok = signDownloadToken("some-output.txt");
  for (const p of PROTECTED) {
    check(`guest session token rejected at ${p}`,
      (await req(p, { token: guestTok })).status === 401);
    check(`download token rejected at ${p}`,
      (await req(p, { token: dlTok })).status === 401);
  }
  // Same claim shapes, but signed with the *user* secret — must still be refused
  // because `protect` rejects any payload carrying `typ`.
  const forgedGuest = jwt.sign({ typ: "guest", sid: "x", id: "000000000000000000000001" },
    process.env.JWT_SECRET, { expiresIn: "10m" });
  check("token with typ=guest signed by JWT_SECRET → 401",
    (await req("/api/history", { token: forgedGuest })).status === 401);
  const forgedDl = jwt.sign({ typ: "dl", f: "x.txt", id: "000000000000000000000001" },
    process.env.JWT_SECRET, { expiresIn: "10m" });
  check("token with typ=dl signed by JWT_SECRET → 401",
    (await req("/api/history", { token: forgedDl })).status === 401);

  console.log("\n━━━ 4. KEY SEPARATION BETWEEN THE TWO SECRETS ━━━");
  const userTok = jwt.sign({ id: "000000000000000000000001" }, process.env.JWT_SECRET, { expiresIn: "10m" });
  const asDl = await fetch(`${BASE}/outputs/some-output.txt?dl=${encodeURIComponent(userTok)}`);
  check("user JWT presented as ?dl= → 401", asDl.status === 401, `HTTP ${asDl.status}`);
  const dlAsUser = await fetch(`${BASE}/outputs/some-output.txt?token=${encodeURIComponent(dlTok)}`);
  check("download token presented as ?token= → 401", dlAsUser.status === 401, `HTTP ${dlAsUser.status}`);
  const crossSigned = jwt.sign({ typ: "dl", f: "some-output.txt" }, process.env.JWT_SECRET, { expiresIn: "10m" });
  const cs = await fetch(`${BASE}/outputs/some-output.txt?dl=${encodeURIComponent(crossSigned)}`);
  check("dl-shaped token signed with JWT_SECRET → 401", cs.status === 401, `HTTP ${cs.status}`);

  console.log("\n━━━ 5. PRO AUTHORIZATION ━━━");
  for (const p of PRO) {
    check(`${p} anonymous → 401/403`, [401, 403].includes((await req(p, { method: "POST", body: {} })).status));
    check(`${p} with guest token → 401/403`,
      [401, 403].includes((await req(p, { method: "POST", token: guestTok, body: {} })).status));
    check(`${p} with download token → 401/403`,
      [401, 403].includes((await req(p, { method: "POST", token: dlTok, body: {} })).status));
    // A real, validly-signed *free* user must still be refused by requiresPro.
    const freeUser = jwt.sign({ id: "000000000000000000000002", role: "user" },
      process.env.JWT_SECRET, { expiresIn: "10m" });
    const r = await req(p, { method: "POST", token: freeUser, body: {} });
    check(`${p} with a non-Pro user token → 401/403 (never 200)`,
      [401, 403].includes(r.status), `HTTP ${r.status} — ${r.body?.message || ""}`);
    // Claims cannot self-grant Pro: entitlement is read from the DB record.
    const fakePro = jwt.sign(
      { id: "000000000000000000000002", role: "superadmin",
        subscription: { status: "active", plan: "lifetime" } },
      process.env.JWT_SECRET, { expiresIn: "10m" });
    const r2 = await req(p, { method: "POST", token: fakePro, body: {} });
    check(`${p} cannot be unlocked by forged subscription claims`,
      [401, 403].includes(r2.status), `HTTP ${r2.status}`);
  }

  console.log("\n━━━ 6. ANONYMOUS JOB ACCESS IS SESSION-SCOPED ━━━");
  // /api/jobs uses optionalAuth on purpose so guests can track their own
  // conversions. The guarantee is not "401" — it is "you see only your own".
  const jobsAnon = await req("/api/jobs");
  check("anonymous job listing returns 200 but is empty",
    jobsAnon.status === 200 && Array.isArray(jobsAnon.body?.data) && jobsAnon.body.data.length === 0,
    `HTTP ${jobsAnon.status}, ${jobsAnon.body?.data?.length ?? "?"} rows`);

  const randomSid = await fetch(`${BASE}/api/jobs`, { headers: { "x-session-id": crypto.randomUUID() } });
  const randomSidBody = await randomSid.json();
  check("unknown session id yields no jobs",
    randomSid.status === 200 && randomSidBody.data?.length === 0,
    `${randomSidBody.data?.length ?? "?"} rows`);

  // A job owned by an account must never be readable by an anonymous caller,
  // with or without a guessed session id.
  const mongoose = require("mongoose");
  await mongoose.connect(process.env.MONGODB_URI);
  const Job = require("../models/Job");
  const planted = await Job.create({
    user: new mongoose.Types.ObjectId("000000000000000000000009"),
    sessionId: "private-session-" + crypto.randomUUID(),
    tool: "pdf-to-txt", status: "completed",
    inputFiles: [{ path: "/app/uploads/victim-secret.pdf" }],
  });
  const byId = await fetch(`${BASE}/api/jobs/${planted._id}`);
  check("anonymous read of an account-owned job by id → 404",
    byId.status === 404, `HTTP ${byId.status}`);
  const byIdSid = await fetch(`${BASE}/api/jobs/${planted._id}`,
    { headers: { "x-session-id": planted.sessionId } });
  check("even with the job's own sessionId, an account-owned job is not served",
    byIdSid.status === 404, `HTTP ${byIdSid.status}`);
  const withDlTok = await fetch(`${BASE}/api/jobs/${planted._id}`,
    { headers: { Authorization: `Bearer ${dlTok}` } });
  check("download token cannot read an account-owned job",
    withDlTok.status === 404, `HTTP ${withDlTok.status}`);
  await Job.deleteOne({ _id: planted._id });
  await mongoose.disconnect();

  console.log("\n━━━ 7. ADMIN SURFACE ━━━");
  for (const p of ADMIN) {
    check(`${p} anonymous → 401/403`, [401, 403].includes((await req(p)).status));
    const fakeAdmin = jwt.sign({ id: "000000000000000000000002", role: "superadmin" },
      process.env.JWT_SECRET, { expiresIn: "10m" });
    const r = await req(p, { token: fakeAdmin });
    check(`${p} cannot be unlocked by a forged role claim`,
      [401, 403].includes(r.status), `HTTP ${r.status}`);
  }

  console.log(`\n━━━ RESULT: ${pass} passed, ${fail} failed ━━━\n`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error("harness error:", e); process.exit(1); });
