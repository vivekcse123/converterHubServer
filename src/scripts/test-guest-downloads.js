"use strict";
/**
 * End-to-end verification of the logged-out journey and the download-token
 * authorization rules. Runs against a live server (default http://localhost:3000).
 *
 * Usage: node src/scripts/test-guest-downloads.js <sample.pdf> [baseUrl]
 */
require("dotenv").config();
const fse = require("fs-extra");
const jwt = require("jsonwebtoken");
const { signDownloadToken } = require("../utils/downloadToken");

const SAMPLE = process.argv[2];
const BASE = process.argv[3] || "http://localhost:3000";

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  ok ? pass++ : fail++;
};

const convert = async (tool, filePath) => {
  const fd = new FormData();
  fd.append("file", new Blob([await fse.readFile(filePath)], { type: "application/pdf" }), "sample.pdf");
  const r = await fetch(`${BASE}/api/convert/${tool}`, { method: "POST", body: fd });
  return { status: r.status, body: await r.json() };
};

const headOrGet = async (url, headers = {}) => {
  const r = await fetch(url, { headers });
  return { status: r.status, type: r.headers.get("content-type"), len: r.headers.get("content-length"), body: r };
};

(async () => {
  if (!SAMPLE || !(await fse.pathExists(SAMPLE))) { console.error("need a pdf"); process.exit(1); }

  console.log("\n━━━ 1. GUEST SESSION ━━━");
  const gs = await fetch(`${BASE}/api/guest/session`, { method: "POST" });
  const gsBody = await gs.json();
  check("guest session created without auth", gs.status === 200 && !!gsBody.data?.token);
  check("session exposes retention window", gsBody.data?.fileRetentionHours > 0,
    `${gsBody.data?.fileRetentionHours}h`);
  const guestToken = gsBody.data?.token;
  check("guest token is NOT accepted as a user credential",
    (await fetch(`${BASE}/api/history`, { headers: { Authorization: `Bearer ${guestToken}` } })).status === 401);

  console.log("\n━━━ 2. LOGGED-OUT CONVERT → DOWNLOAD → OPEN ━━━");
  const conv = await convert("pdf-to-txt", SAMPLE);
  check("anonymous conversion succeeds", conv.status === 200 && conv.body.success === true,
    conv.body.message);
  const dlUrl = conv.body?.data?.downloadUrl;
  check("response carries a download URL with a dl token", !!dlUrl && dlUrl.includes("dl="));

  let fileName = "", dlToken = "";
  if (dlUrl) {
    fileName = dlUrl.split("/outputs/")[1].split("?")[0];
    dlToken = decodeURIComponent(new URL(dlUrl).searchParams.get("dl"));
  }

  const good = await headOrGet(dlUrl);
  check("anonymous download with valid token → 200", good.status === 200, `HTTP ${good.status}`);
  const text = good.status === 200 ? await good.body.text() : "";
  check("downloaded file opens with real extracted content",
    text.includes("ApnaConverter Redesign Smoke Test"), `${text.length} bytes`);

  console.log("\n━━━ 3. TOKEN AUTHORIZATION RULES ━━━");
  const bare = await headOrGet(`${BASE}/outputs/${fileName}`);
  check("no token → 401", bare.status === 401, `HTTP ${bare.status}`);

  const badTok = await headOrGet(`${BASE}/outputs/${fileName}?dl=not-a-token`);
  check("invalid token → 401", badTok.status === 401, `HTTP ${badTok.status}`);

  const expired = jwt.sign(
    { typ: "dl", f: fileName },
    process.env.DOWNLOAD_TOKEN_SECRET ||
      require("crypto").createHmac("sha256", process.env.JWT_SECRET)
        .update("apnaconverter:download-token:v1").digest("hex"),
    { expiresIn: -10 },
  );
  const expRes = await headOrGet(`${BASE}/outputs/${fileName}?dl=${expired}`);
  check("expired token → 401", expRes.status === 401, `HTTP ${expRes.status}`);

  // Second conversion gives us a genuinely different output to cross-test.
  const conv2 = await convert("pdf-to-json", SAMPLE);
  const url2 = conv2.body?.data?.downloadUrl;
  const file2 = url2 ? url2.split("/outputs/")[1].split("?")[0] : "";
  const tok2 = url2 ? decodeURIComponent(new URL(url2).searchParams.get("dl")) : "";
  check("second anonymous conversion succeeds", conv2.status === 200 && !!file2);

  const cross = await headOrGet(`${BASE}/outputs/${file2}?dl=${dlToken}`);
  check("token for output A cannot fetch output B → 401", cross.status === 401, `HTTP ${cross.status}`);
  const cross2 = await headOrGet(`${BASE}/outputs/${fileName}?dl=${tok2}`);
  check("token for output B cannot fetch output A → 401", cross2.status === 401, `HTTP ${cross2.status}`);
  check("each token still works for its own file",
    (await headOrGet(url2)).status === 200 && (await headOrGet(dlUrl)).status === 200);

  console.log("\n━━━ 4. PATH TRAVERSAL / UNAUTHORIZED OUTPUT ACCESS ━━━");
  const forged = signDownloadToken("../../.env");
  for (const p of ["/outputs/../.env", "/outputs/..%2f.env", "/outputs/%2e%2e%2f.env"]) {
    const r = await headOrGet(`${BASE}${p}?dl=${forged}`);
    check(`traversal blocked: ${p}`, r.status !== 200, `HTTP ${r.status}`);
  }
  const dirList = await headOrGet(`${BASE}/outputs/`);
  check("output directory is not listable", dirList.status !== 200, `HTTP ${dirList.status}`);

  console.log("\n━━━ 5. REGISTERED USER PATH (must be unchanged) ━━━");
  const userJwt = jwt.sign({ id: "000000000000000000000001", role: "user" },
    process.env.JWT_SECRET, { expiresIn: "10m" });
  const asUser = await headOrGet(`${BASE}/outputs/${fileName}?token=${userJwt}`);
  check("registered user ?token= download → 200", asUser.status === 200, `HTTP ${asUser.status}`);
  const asUserHdr = await headOrGet(`${BASE}/outputs/${fileName}`, { Authorization: `Bearer ${userJwt}` });
  check("registered user Bearer download → 200", asUserHdr.status === 200, `HTTP ${asUserHdr.status}`);
  const noIdJwt = jwt.sign({ foo: "bar" }, process.env.JWT_SECRET, { expiresIn: "10m" });
  const asNoId = await headOrGet(`${BASE}/outputs/${fileName}?token=${noIdJwt}`);
  check("JWT without a user id is refused → 401", asNoId.status === 401, `HTTP ${asNoId.status}`);

  console.log("\n━━━ 6. PAID FEATURES STAY SEPARATE ━━━");
  const proEndpoints = ["/api/career/cover-letter"];
  for (const ep of proEndpoints) {
    const anon = await fetch(`${BASE}${ep}`, { method: "POST",
      headers: { "Content-Type": "application/json" }, body: "{}" });
    check(`guest cannot reach pro endpoint ${ep}`, [401, 403].includes(anon.status), `HTTP ${anon.status}`);
    const withDl = await fetch(`${BASE}${ep}`, { method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${dlToken}` }, body: "{}" });
    check(`download token does not unlock ${ep}`, [401, 403].includes(withDl.status), `HTTP ${withDl.status}`);
  }

  console.log(`\n━━━ RESULT: ${pass} passed, ${fail} failed ━━━\n`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error("harness error:", e); process.exit(1); });
