"use strict";

/**
 * Serves a built Angular `dist` for verification runs.
 *
 * Needed because the checkers must not run against `ng serve`: the dev server
 * pushes a reload partway through a run ("Execution context was destroyed"),
 * and `networkidle` never settles against it. A static server over a fresh
 * build is what production actually looks like.
 *
 * Two behaviours the checkers depend on:
 *   - SPA fallback to index.html, so client-side routes like /p/<username>
 *     resolve. Prerendered .html files are preferred where they exist, which
 *     matches Vercel.
 *   - `/api/*` proxied to a real backend, so cache and payload assertions see
 *     real responses rather than fixtures.
 *
 *   node scripts/serve-dist.js --port=4411 --dist=<path> --api=http://localhost:3000
 */

const http = require("http");
const fs = require("fs");
const path = require("path");

const arg = (n, d) => {
  const hit = process.argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.split("=").slice(1).join("=") : d;
};

const PORT = Number(arg("port", 4411));
const DIST = path.resolve(arg("dist",
  path.join(__dirname, "..", "..", "..", "frontend", "converterHub", "dist", "converter-hub", "browser")));
const API = arg("api", "http://localhost:3000").replace(/\/$/, "");

const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
  ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8", ".map": "application/json; charset=utf-8",
};

if (!fs.existsSync(DIST)) {
  console.error(`dist not found: ${DIST}\nRun "npm run build" in the frontend first.`);
  process.exit(1);
}

const send = (res, status, body, headers = {}) => {
  res.writeHead(status, headers);
  res.end(body);
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  // ── API proxy ───────────────────────────────────────────────────────────
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/portfolio-media/")) {
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const headers = { ...req.headers };
      delete headers.host;
      delete headers["accept-encoding"];
      const upstream = await fetch(`${API}${url.pathname}${url.search}`, {
        method: req.method,
        headers,
        body: ["GET", "HEAD"].includes(req.method) ? undefined : Buffer.concat(chunks),
      });
      const buf = Buffer.from(await upstream.arrayBuffer());
      const out = {};
      upstream.headers.forEach((v, k) => {
        // Re-set by Node; copying them corrupts the response.
        if (!["content-encoding", "content-length", "transfer-encoding"].includes(k)) out[k] = v;
      });
      return send(res, upstream.status, buf, out);
    } catch (err) {
      return send(res, 502, JSON.stringify({ error: `proxy failed: ${err.message}` }),
        { "content-type": "application/json" });
    }
  }

  // ── Static, then prerendered HTML, then SPA fallback ────────────────────
  const rel = decodeURIComponent(url.pathname).replace(/^\/+/, "");
  const candidates = [
    path.join(DIST, rel),
    path.join(DIST, rel, "index.html"),
    path.join(DIST, `${rel}.html`),
  ];

  for (const file of candidates) {
    // Never serve outside the dist root, whatever the request path claims.
    if (!file.startsWith(DIST)) break;
    if (fs.existsSync(file) && fs.statSync(file).isFile()) {
      const ext = path.extname(file).toLowerCase();
      return send(res, 200, fs.readFileSync(file), {
        "content-type": TYPES[ext] || "application/octet-stream",
        // Hashed assets are immutable; index.html must not be, or a checker
        // measuring a second visit would read a stale shell.
        "cache-control": /-[A-Z0-9]{8}\.(js|css)$/i.test(file)
          ? "public, max-age=31536000, immutable"
          : "no-cache",
      });
    }
  }

  const shell = path.join(DIST, "index.html");
  if (fs.existsSync(shell)) {
    return send(res, 200, fs.readFileSync(shell), {
      "content-type": "text/html; charset=utf-8", "cache-control": "no-cache",
    });
  }
  return send(res, 404, "not found", { "content-type": "text/plain" });
});

server.listen(PORT, () => {
  console.log(`serving ${DIST}`);
  console.log(`  http://localhost:${PORT}   (/api -> ${API})`);
  console.log("READY");
});
