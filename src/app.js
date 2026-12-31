"use strict";
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const morgan = require("morgan");
const compression = require("compression");
const path = require("path");

const {
  errorHandler,
  notFoundHandler,
} = require("./middleware/error.middleware");
const { globalRateLimiter,
  downloadRateLimiter,
} = require("./middleware/rateLimit.middleware");
const { outputAccess } = require("./middleware/outputAccess.middleware");
const { outputDelivery } = require("./middleware/outputDelivery.middleware");
const { OUTPUT_DIR } = require("./config/constants");

const authRoutes = require("./routes/auth.routes");
const guestRoutes = require("./routes/guest.routes");
const converterRoutes = require("./routes/converter.routes");
const historyRoutes = require("./routes/history.routes");
const adminRoutes = require("./routes/admin.routes");
const aiRoutes = require("./routes/ai.routes");
const jobsRoutes     = require("./routes/jobs.routes");
const trendingRoutes = require("./routes/trending.routes");
const paymentRoutes      = require("./routes/payment.routes");
const subscriptionRoutes = require("./routes/subscription.routes");
const webhookRoutes      = require("./routes/webhook.routes");
const careerRoutes       = require("./routes/career.routes");
const shareRoutes        = require("./routes/share.routes");
const publicRoutes       = require("./routes/public.routes");
const resumeRoutes       = require("./routes/resume.routes");
const portfolioRoutes    = require("./routes/portfolio.routes");
const couponRoutes       = require("./routes/coupon.routes");
const dashboardRoutes = require("./routes/dashboard.routes");
const portfolioController = require("./controllers/portfolio.controller");
const { optionalAuth } = require("./middleware/auth.middleware");
const logger = require("./utils/logger");

const app = express();

// Trust Render/Vercel reverse proxy so req.protocol returns https
app.set("trust proxy", 1);

// ── Security ─────────────────────────────────────────────────────────────────
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
    // API-only server — responses are JSON, not HTML. Use a restrictive CSP
    // that blocks any accidental HTML rendering from injecting scripts.
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'none'"],
        scriptSrc:  ["'none'"],
        objectSrc:  ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
    // Tell clients to only connect over HTTPS for the next year
    strictTransportSecurity: { maxAge: 31_536_000, includeSubDomains: true },
  }),
);

// app.use(cors({
//   origin: [
//     (
//       "https://converter-hub-eight.vercel.app",
//       "http://localhost:4200"
//     )
//   ],
//   credentials:  true,
//   methods:      ["GET","POST","PUT","PATCH","DELETE","OPTIONS"],
//   allowedHeaders: ["Content-Type","Authorization","X-Session-ID"],
// }));

// ── CORS ─────────────────────────────────────────────────────────────────────
const allowedOrigins = (process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

// Always include these origins; env var can add more.
// localhost:4200 is only allowed in non-production to prevent accidental
// cross-origin access from developer machines in prod.
const corsOrigins = [
  ...(process.env.NODE_ENV !== "production" ? ["http://localhost:4200"] : []),
  "https://converter-hub-eight.vercel.app",
  "https://www.apnaconverter.com",
  "https://apnaconverter.com",
  ...allowedOrigins,
];

app.use(
  cors({
    origin: corsOrigins,
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS", "PATCH"],
    allowedHeaders: ["Content-Type", "Authorization"],
    // Without this the browser hides the header from fetch(), so the resume
    // builder could not read the exported PDF's confirmed page count.
    exposedHeaders: ["X-Resume-Page-Count"],
    credentials: true,
  }),
);

// ── Request timeout (5 min — enough for large file conversions) ───────────────
app.use((req, res, next) => {
  res.setTimeout(5 * 60 * 1_000, () => {
    if (!res.headersSent) {
      res.status(408).json({ success: false, message: "Request timed out." });
    }
  });
  next();
});

// ── Response-time header + slow-request logging ───────────────────────────────
// Override res.end() so the header is written BEFORE the response is flushed.
// Also emits a structured warning for any request that exceeds the thresholds
// below so bottlenecks are visible in Render logs without any extra tooling.
//   SLOW     > 500 ms  (target: login/auth APIs should be < 500 ms)
//   VERY_SLOW > 1000 ms (resume generation, conversions expected here)
//   CRITICAL > 3000 ms (investigate immediately)
// Liveness/readiness probes. Mounted at both the bare and the /api-prefixed
// path: the bare paths are what Render and the self-ping use, while external
// uptime monitors and the frontend both reach the backend through its /api
// base URL, where /health would otherwise 404. Excluded from the perf log and
// the access log below, or a 5-minute keep-alive would dominate both.
const PROBE_PATHS = new Set(["/health", "/ping", "/api/health", "/api/ping"]);
const SKIP_PERF_LOG = PROBE_PATHS;
app.use((req, res, next) => {
  const start = Date.now();
  const _end = res.end.bind(res);
  res.end = function (...args) {
    const ms = Date.now() - start;
    if (!res.headersSent) {
      res.setHeader("X-Response-Time", `${ms}ms`);
    }
    if (!SKIP_PERF_LOG.has(req.path)) {
      if (ms > 3_000) {
        logger.error(`CRITICAL ${req.method} ${req.path} ${ms}ms [${res.statusCode}]`);
      } else if (ms > 1_000) {
        logger.warn(`VERY_SLOW ${req.method} ${req.path} ${ms}ms [${res.statusCode}]`);
      } else if (ms > 500) {
        logger.warn(`SLOW ${req.method} ${req.path} ${ms}ms [${res.statusCode}]`);
      }
    }
    return _end(...args);
  };
  next();
});

// ── Compression & Parsing ─────────────────────────────────────────────────────
// Use highest compression level for text/JSON — CPU cost is negligible vs latency saved.
app.use(compression({ level: 6, threshold: 512 }));
// Resume JSON bodies can be large (embedded base64 images); other API routes
// do not need more than 1 MB. Keep the global limit low and override per-route.
// The parsers are built once at startup rather than per request. Calling
// express.json() inside the handler re-created a parser (and re-compiled its
// options) on every single request; there are only four distinct variants, so
// they are prepared up front and selected per path.
//
// The Razorpay webhook HMAC must be verified against the exact bytes Razorpay
// sent, not `JSON.stringify(req.body)` — re-serializing the already-parsed
// object can differ from the original payload (key order, whitespace, number
// formatting), causing genuine webhooks to fail signature checks. That variant
// stashes the raw buffer before parsing discards it.
const jsonParsers = {
  default:     express.json({ limit: "1mb" }),
  resume:      express.json({ limit: "2mb" }),
  resumeHtml:  express.json({ limit: "5mb" }),
  razorpay:    express.json({
    limit: "1mb",
    verify: (verifyReq, _verifyRes, buf) => { verifyReq.rawBody = buf; },
  }),
};

app.use((req, _res, next) => {
  if (req.path === "/api/webhooks/razorpay")      return jsonParsers.razorpay(req, _res, next);
  if (req.path === "/api/resume/render-html")     return jsonParsers.resumeHtml(req, _res, next);
  if (req.path.startsWith("/api/resume"))         return jsonParsers.resume(req, _res, next);
  return jsonParsers.default(req, _res, next);
});
app.use(express.urlencoded({ extended: true, limit: "1mb" }));

// ── Logging ───────────────────────────────────────────────────────────────────
// /outputs downloads accept a JWT via `?token=` (see below) for contexts that
// can't set an Authorization header (e.g. a plain <a href> or <img src>).
// Overriding morgan's built-in `:url` token here redacts that value so
// bearer tokens never land in combined.log — applies to every route using
// the "combined" format, not just /outputs, in case any future route adds a
// similar query-string-credential pattern.
// Query-string credentials must never reach a log file. Two params carry one:
// `token` (a user JWT, for contexts that can't set an Authorization header)
// and `dl` (a per-file download token). Both are redacted here rather than at
// the call site, so this holds for every route using the "combined" format and
// at any LOG_LEVEL — morgan's http output is below the default `info`
// threshold today, but raising LOG_LEVEL to debug a production issue must not
// silently start writing credentials to disk.
const CREDENTIAL_PARAMS = ["token", "dl"];

const redactCredentials = (urlish) => {
  if (typeof urlish !== "string" || !urlish) return urlish;
  const qIndex = urlish.indexOf("?");
  if (qIndex === -1) return urlish;
  const pathPart = urlish.slice(0, qIndex);
  const params = new URLSearchParams(urlish.slice(qIndex + 1));
  let touched = false;
  for (const name of CREDENTIAL_PARAMS) {
    if (params.has(name)) {
      params.set(name, "REDACTED");
      touched = true;
    }
  }
  if (!touched) return urlish;
  const qs = params.toString();
  return qs ? `${pathPart}?${qs}` : pathPart;
};

morgan.token("url", (req) => redactCredentials(req.originalUrl));
// A shared or mistyped link can put a tokenized URL in the Referer header too.
morgan.token("referrer", (req) =>
  redactCredentials(req.headers.referer || req.headers.referrer || "-"),
);
app.use(
  morgan("combined", {
    stream: { write: (msg) => logger.http(msg.trim()) },
    skip: (req) => PROBE_PATHS.has(req.url.split("?")[0]),
  }),
);

// ── Probe aliases ─────────────────────────────────────────────────────────────
// Registered *before* the rate limiter on purpose. An uptime monitor polling
// every few minutes would otherwise spend the shared /api budget that real
// customers draw from, and a burst of probes could rate-limit the very check
// meant to prove the service is healthy.
//
// The handlers are referenced through a wrapper rather than passed directly:
// they are declared further down this file, so naming them here would read a
// const before its initialiser has run. The wrapper defers that read to
// request time, by which point both are defined.
app.get("/api/health", (req, res, next) => healthHandler(req, res, next));
app.get("/api/ping",   (req, res, next) => pingHandler(req, res, next));

// ── Rate Limiting ─────────────────────────────────────────────────────────────
app.use("/api/", globalRateLimiter);

// ── Static Files (output downloads) ──────────────────────────────────────────
// /outputs is not public: files are UUID-named, and a caller must present
// either a per-file download token (minted at conversion time — this is what
// lets a *guest* collect their own finished conversion without an account)
// or a valid user JWT. Guests must never be forced to sign in just to
// download a completed free conversion, so the token path is the primary one.
// Path-traversal rejection, output-scoped authorization and generic refusals
// live in the middleware so this stays a single wiring line.
app.use("/outputs", downloadRateLimiter, outputAccess);
// Durable storage first; falls through to the local disk below for anything
// converted before the bucket existed.
app.use("/outputs", outputDelivery);
app.use(
  "/outputs",
  // OUTPUT_DIR, not a second hardcoded "outputs": conversions write to
  // OUTPUT_DIR, so if the two ever disagree (which they would the moment
  // OUTPUT_DIR is pointed at a mounted disk) every download 404s while
  // conversion still reports success.
  express.static(OUTPUT_DIR, {
    setHeaders: (res, filePath) => {
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "private, no-store");
      // outputAccess sets this from the signed token when it knows the name
      // the user expects; only fall back to the on-disk UUID if it did not.
      if (!res.getHeader("Content-Disposition")) {
        const fileName = path.basename(filePath);
        res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
      }
    },
  }),
);

// Portfolio hero/project images — public read (unlike /outputs above), long-cache since
// filenames are content-addressed UUIDs written once by the portfolio image upload endpoint.
app.use(
  "/portfolio-media",
  express.static(path.join(__dirname, "..", "portfolio-media"), {
    setHeaders: (res) => {
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    },
  }),
);

// Durable fallback, deliberately AFTER the static handler.
//
// This host's filesystem is ephemeral: images uploaded at runtime are gone on
// the next deploy, which is why published portfolios lost their images while
// the builder still showed them. The bytes are stored in Mongo, and this route
// serves them when the disk copy is absent. Static stays in front so images
// already on disk (including ones committed to the repo) keep being served
// without a database round trip.
// optionalAuth so an authenticated owner is recognised (which only affects
// caching headers — see the controller for why reads are not hard-gated).
app.get("/portfolio-media/:userId/:filename", optionalAuth, portfolioController.serveMedia);
app.head("/portfolio-media/:userId/:filename", optionalAuth, portfolioController.serveMedia);

// ── Health ────────────────────────────────────────────────────────────────────
// Public: returns only a simple OK status. Internal details gated by header.
const healthHandler = async (req, res) => {
  const internalKey = process.env.HEALTH_SECRET;
  const isInternal  = internalKey && req.headers["x-health-secret"] === internalKey;

  const payload = { status: "OK", timestamp: new Date().toISOString() };

  if (isInternal) {
    const mem = process.memoryUsage();
    payload.uptime  = Math.round(process.uptime());
    payload.version = process.env.npm_package_version || "2.0.0";
    payload.memory  = {
      heapUsedMb:  Math.round(mem.heapUsed  / 1_048_576),
      heapTotalMb: Math.round(mem.heapTotal / 1_048_576),
      rssMb:       Math.round(mem.rss       / 1_048_576),
    };
    payload.queue = { available: false };

    // Response-cache effectiveness (hits/misses/hitRate, and which tier served
    // them). Internal-only, same gate as the rest of this block.
    try {
      payload.cache = require("./services/cache.service").stats();
    } catch { /* cache service unavailable — not fatal for a health check */ }

    try {
      const queueService = require("./services/queue.service");
      if (queueService.isAvailable) {
        const stats = await Promise.race([
          queueService.getQueueStats(),
          new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 1_000)),
        ]);
        payload.queue = { available: true, ...stats };
      }
    } catch { /* Redis may be offline */ }

    try {
      const fse = require("fs-extra");
      const { UPLOAD_DIR, OUTPUT_DIR } = require("./config/constants");
      const [uploadFiles, outputFiles] = await Promise.all([
        fse.readdir(UPLOAD_DIR).then((f) => f.length).catch(() => -1),
        fse.readdir(OUTPUT_DIR).then((f) => f.length).catch(() => -1),
      ]);
      payload.storage = { uploadsPending: uploadFiles, outputsReady: outputFiles };
    } catch { payload.storage = { error: "could not read directories" }; }

    // Whether outputs actually survive a restart. Worth reporting because the
    // failure mode is invisible from the outside: conversions succeed, links
    // are handed out, and the files are gone after the next deploy.
    try {
      const { describeStorage } = require("./services/storage.service");
      payload.outputStorage = describeStorage();
      if (!payload.outputStorage.durable) {
        payload.outputStorage.warning =
          "Outputs are on the container filesystem and will be lost on restart or deploy. " +
          "Set STORAGE_DRIVER=r2 with STORAGE_BUCKET and credentials to make them durable.";
      }
    } catch (err) { payload.outputStorage = { error: err.message }; }
  }

  res.json(payload);
};

// ── Keep-alive ping ───────────────────────────────────────────────────────────
// Deliberately the cheapest possible response: no database call, no disk read,
// no await. A cold Render instance has to answer this while it is still
// warming, so anything it depends on would make the wake-up slower, not faster.
const pingHandler = (_req, res) => res.json({ pong: true, ts: Date.now() });

app.get("/health", healthHandler);
app.get("/ping", pingHandler);

// ── API Routes ────────────────────────────────────────────────────────────────
app.use("/api/guest",         guestRoutes);
app.use("/api/auth", authRoutes);
app.use("/api/convert", converterRoutes);
app.use("/api/history", historyRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/ai",        aiRoutes);
app.use("/api/jobs",      jobsRoutes);
app.use("/api/converters", trendingRoutes);
app.use("/api/payments",      paymentRoutes);
app.use("/api/subscriptions", subscriptionRoutes);
app.use("/api/webhooks",      webhookRoutes);
app.use("/api/career",        careerRoutes);
app.use("/api/share",         shareRoutes);
app.use("/api/public",        publicRoutes);
app.use("/api/resume",        resumeRoutes);
app.use("/api/portfolio",     portfolioRoutes);
app.use("/api/dashboard",     dashboardRoutes);
app.use("/api/coupons",       couponRoutes);

// ── Error Handlers ────────────────────────────────────────────────────────────
app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;
