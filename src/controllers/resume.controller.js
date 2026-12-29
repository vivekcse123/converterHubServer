"use strict";
const { generatePdfBuffer, PREMIUM_TEMPLATE_IDS } = require("../services/resume-pdf.service");
const { generateDocxBuffer } = require("../services/resume-docx.service");
const { PDFDocument } = require("pdf-lib");
const ResumeDownloadLog = require("../models/ResumeDownloadLog");
const { error } = require("../utils/response");
const logger = require("../utils/logger");
const { resolveIsPro, getUserPlanType } = require("../utils/entitlement");

const GOOGLE_FONTS_URL =
  "https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700;800;900" +
  "&family=Roboto:ital,wght@0,300;0,400;0,500;0,700;1,300;1,400" +
  "&family=Georgia&display=swap";

// ── Google Fonts cache ────────────────────────────────────────────────────────
// On first PDF request we fetch the font CSS + every woff2 file and store them
// as base64 data-URIs so Puppeteer never makes external network calls for fonts.
let _fontsCss = null;

async function getEmbeddedFontsCss() {
  if (_fontsCss !== null) return _fontsCss;

  try {
    // Request woff2 format by spoofing a modern Linux Chrome UA
    const cssResp = await fetch(GOOGLE_FONTS_URL, {
      headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36" },
    });
    const css = await cssResp.text();

    // Find all font file URLs and embed them as base64 data-URIs in parallel
    const urlMatches = [...css.matchAll(/url\((https:\/\/fonts\.gstatic\.com[^)]+)\)/g)];
    let embedded = css;

    await Promise.all(urlMatches.map(async ([, url]) => {
      try {
        const buf = Buffer.from(await (await fetch(url)).arrayBuffer());
        embedded = embedded.replace(url, `data:font/woff2;base64,${buf.toString("base64")}`);
      } catch {}
    }));

    _fontsCss = embedded;
    logger.info(`[PDF] Google Fonts embedded (${Math.round(_fontsCss.length / 1024)} KB)`);
  } catch (err) {
    logger.warn("[PDF] Could not embed Google Fonts — will use system fonts:", err.message);
    _fontsCss = ""; // system-font fallback; don't keep retrying
  }

  return _fontsCss;
}

// ── Puppeteer browser singleton ───────────────────────────────────────────────
let _browser = null;

async function getBrowser() {
  if (_browser?.isConnected()) return _browser;
  const puppeteer = require("puppeteer");

  // PUPPETEER_EXECUTABLE_PATH is set in the Dockerfile (Alpine Chromium) or
  // via Render env vars. Falls back to Puppeteer's bundled Chrome in dev.
  const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH || undefined;

  _browser = await puppeteer.launch({
    headless: "new",
    executablePath,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--no-zygote",
      "--disable-gpu",
      // Force sRGB colour profile so accent colours in the PDF match the live preview
      // exactly. Without this, headless Chromium may apply a different colour transform
      // that shifts saturated colours (e.g. the resume header purple becomes darker).
      "--force-color-profile=srgb",
    ],
  });
  _browser.on("disconnected", () => { _browser = null; });
  return _browser;
}

// Pre-warm: launch browser + cache fonts at startup so the first real request
// isn't penalised by a cold Chromium boot (2–3 s) and font fetch (1–2 s).
async function warmup() {
  try {
    await Promise.all([getBrowser(), getEmbeddedFontsCss()]);
    logger.info("[PDF] Puppeteer browser and Google Fonts pre-warmed");
  } catch (err) {
    logger.warn("[PDF] Warmup failed (will retry on first request):", err.message);
  }
}
warmup();

const TEMPLATE_NAMES = {
  "ats-professional":    "ATS Professional",
  "modern-professional": "Modern Professional",
  "fresher":             "Fresher / Entry-Level",
  "executive":           "Executive",
  "creative":            "Creative",
  "minimal":             "Minimal",
  "tech":                "Tech",
  "elegant":             "Elegant",
  "compact":             "Compact",
  "bold":                "Bold",
};

// Entitlement lives in utils/entitlement.js so the PDF/DOCX gate, the
// requiresPro middleware and the status endpoint cannot drift apart. The
// local copies these replaced ignored currentPeriodEnd entirely.
const isPro = (user) => resolveIsPro(user);

function hasPurchasedTemplate(user, templateId) {
  return (user?.templatePurchases ?? []).some(p => p.templateId === templateId);
}

/**
 * POST /api/resume/pdf
 * Body: { resume: ResumeData, templateId: string, resumeName?: string }
 * Returns: PDF binary (application/pdf)
 */
const generatePdf = async (req, res) => {
  const { resume, templateId, resumeName } = req.body;

  if (!resume || !templateId) {
    return error(res, "resume and templateId are required", 400);
  }

  const userIsPro       = isPro(req.user);
  const isPremiumTmpl   = PREMIUM_TEMPLATE_IDS.includes(templateId);
  const planType        = getUserPlanType(req.user);
  const ip              = req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || req.ip || "";
  const userAgent       = req.headers["user-agent"] || "";

  // ── Block non-Pro users from premium templates (unless they purchased individually) ────
  const templatePurchased = hasPurchasedTemplate(req.user, templateId);
  if (isPremiumTmpl && !userIsPro && !templatePurchased) {
    await ResumeDownloadLog.create({
      userId:            req.user._id,
      templateId,
      templateName:      TEMPLATE_NAMES[templateId] || templateId,
      isPremiumTemplate: true,
      planType,
      action:            "blocked",
      success:           false,
      blocked:           true,
      reason:            "Premium template requires Pro subscription",
      ip,
      userAgent,
      resumeName:        resumeName || "Untitled",
    }).catch(() => {}); // don't fail the request if logging fails

    return error(
      res,
      "This template requires a Pro subscription. Upgrade at /pricing.",
      403
    );
  }

  // ── Generate PDF ─────────────────────────────────────────────────────────────
  // hasFullAccess = true means no watermark. True when:
  //   - user has a Pro subscription, OR
  //   - user purchased this specific template individually, OR
  //   - template is free (watermark never appears on free templates)
  const hasFullAccess = userIsPro || templatePurchased || !isPremiumTmpl;
  let pdfBuffer;
  try {
    pdfBuffer = await generatePdfBuffer(resume, templateId, hasFullAccess);
  } catch (err) {
    console.error("PDF generation error:", err);
    return error(res, "PDF generation failed. Please try again.", 500);
  }

  // ── Log the download ─────────────────────────────────────────────────────────
  await ResumeDownloadLog.create({
    userId:            req.user._id,
    templateId,
    templateName:      TEMPLATE_NAMES[templateId] || templateId,
    isPremiumTemplate: isPremiumTmpl,
    planType,
    action:            "download",
    success:           true,
    blocked:           false,
    ip,
    userAgent,
    resumeName:        resumeName || "Untitled",
  }).catch(() => {});

  // ── Return PDF ────────────────────────────────────────────────────────────────
  const filename = `${(resumeName || "resume").toLowerCase().replace(/[^a-z0-9]+/g, "-")}.pdf`;
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.setHeader("Content-Length", pdfBuffer.length);
  res.setHeader("Cache-Control", "no-store");
  return res.send(pdfBuffer);
};

// POST /api/resume/docx — Word (.docx) export built from the resume's structured
// data (not the visual template) — the standard "plain, ATS-friendly Word copy"
// most resume builders offer alongside a pixel-perfect PDF.
const generateDocx = async (req, res) => {
  const { resume, templateId, resumeName } = req.body;
  if (!resume) return error(res, "resume is required", 400);

  const userIsPro     = isPro(req.user);
  const isPremiumTmpl = PREMIUM_TEMPLATE_IDS.includes(templateId);
  const planType      = getUserPlanType(req.user);
  const ip            = req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || req.ip || "";
  const userAgent     = req.headers["user-agent"] || "";

  const templatePurchased = hasPurchasedTemplate(req.user, templateId);
  if (isPremiumTmpl && !userIsPro && !templatePurchased) {
    await ResumeDownloadLog.create({
      userId: req.user._id, templateId, templateName: TEMPLATE_NAMES[templateId] || templateId,
      isPremiumTemplate: true, planType, action: "blocked", success: false, blocked: true,
      reason: "Premium template requires Pro subscription", ip, userAgent,
      resumeName: resumeName || "Untitled",
    }).catch(() => {});
    return error(res, "This template requires a Pro subscription. Upgrade at /pricing.", 403);
  }

  let docxBuffer;
  try {
    docxBuffer = await generateDocxBuffer(resume, templateId);
  } catch (err) {
    logger.error("DOCX generation error:", err);
    return error(res, "Word export failed. Please try again.", 500);
  }

  await ResumeDownloadLog.create({
    userId: req.user._id, templateId, templateName: TEMPLATE_NAMES[templateId] || templateId,
    isPremiumTemplate: isPremiumTmpl, planType, action: "download", success: true, blocked: false,
    ip, userAgent, resumeName: resumeName || "Untitled",
  }).catch(() => {});

  const filename = `${(resumeName || "resume").toLowerCase().replace(/[^a-z0-9]+/g, "-")}.docx`;
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.setHeader("Content-Length", docxBuffer.length);
  res.setHeader("Cache-Control", "no-store");
  return res.send(docxBuffer);
};

/**
 * GET /api/admin/resume-logs
 * Returns paginated download logs for admin audit.
 */
const getDownloadLogs = async (req, res) => {
  try {
    const page  = Math.max(1, parseInt(req.query.page)  || 1);
    const limit = Math.min(100, parseInt(req.query.limit) || 50);
    const skip  = (page - 1) * limit;

    const filter = {};
    if (req.query.templateId) filter.templateId = req.query.templateId;
    if (req.query.action)     filter.action      = req.query.action;
    if (req.query.planType)   filter.planType     = req.query.planType;
    if (req.query.blocked === "true") filter.blocked = true;

    const [logs, total] = await Promise.all([
      ResumeDownloadLog.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate("userId", "name email")
        .lean(),
      ResumeDownloadLog.countDocuments(filter),
    ]);

    return res.json({
      success: true,
      data: { logs, total, page, pages: Math.ceil(total / limit) },
    });
  } catch (err) {
    console.error("getDownloadLogs error:", err);
    return error(res, "Failed to fetch logs", 500);
  }
};

/**
 * POST /api/resume/render-html
 * Accepts the live-rendered resume DOM (HTML string) + linked CSS URLs.
 * Puppeteer renders it in headless Chrome and returns a pixel-perfect A4 PDF.
 */
const renderHtml = async (req, res, next) => {
  const {
    html         = "",
    cssUrls      = [],
    inlineStyles = "",
    cssVarsCss   = "",
    filename     = "resume",
    templateId   = "",
    paperSize    = "a4",
    // True for full-bleed-header / two-column templates that supply their own
    // internal mm-based margin (see the frontend's `selfMargined` detection in
    // resume-pdf.service.ts) — these must get zero *additional* page margin here,
    // or their internal padding and this page-level margin stack, pushing a
    // full-bleed header inward from the true page edge.
    selfMargined = false,
    // Optional full-height sidebar strip, forwarded by the frontend from the
    // page element's computed background (see resume-pdf.service.ts). Applied
    // to <html> here because the root element's background propagates to the
    // page canvas, so it covers every page including the last — the page
    // element itself is only as tall as its content.
    pageBackground = null,
    // `.resume-page`'s own computed padding in mm, measured by the frontend.
    // This is the template's intended page margin: it is stripped from the CSS
    // here and reapplied as the page.pdf() margin so it repeats on every
    // physical page instead of only the first and last. Null from an older
    // cached bundle — see MIN_SELF_MARGIN_MM below for the fallback.
    pagePadding = null,
  } = req.body;

  if (!html) return error(res, "html is required", 400);

  // Server-side watermark decision — never trust the client for access rights.
  // Watermark is shown ONLY when the user is downloading a PREMIUM template they
  // haven't paid for. Free templates never carry a watermark regardless of plan.
  const userIsPro         = isPro(req.user);
  const isPremiumTmpl     = PREMIUM_TEMPLATE_IDS.includes(templateId);
  const templatePurchased = hasPurchasedTemplate(req.user, templateId);
  const needsWatermark    = isPremiumTmpl && !userIsPro && !templatePurchased;
  const watermarkCss = needsWatermark ? `
    body::after {
      content: 'ApnaConverter.com  \\2022  Upgrade to Pro';
      position: fixed; top: 50%; left: 50%;
      transform: translate(-50%, -50%) rotate(-25deg);
      font-size: 18pt; font-family: Arial, sans-serif;
      color: rgba(0,0,0,0.07); white-space: nowrap;
      pointer-events: none; z-index: 99999;
    }
  ` : "";

  // Fonts are pre-fetched and embedded as base64 data-URIs on first request,
  // so Puppeteer never makes external network calls — no latency on subsequent requests.
  const fontsCss = await getEmbeddedFontsCss();

  const isLetter     = paperSize === "letter";
  const pageSize     = isLetter ? "216mm 279mm" : "210mm 297mm";
  const pageWidthMm  = isLetter ? "216mm" : "210mm";
  const pageHeightMm = isLetter ? "279mm" : "297mm";
  // Single source of truth for the resume's visual margin. Must match
  // `.resume-page { padding: 14mm 16mm }` in
  // frontend/.../resume-builder/templates/shared/print.css — that padding is
  // what the on-screen preview uses (a single continuously-flowing box), but
  // here it is applied as a Puppeteer page.pdf() `margin` instead of CSS
  // padding. Chromium's print engine does NOT repeat a box's own padding on
  // every physical page it fragments across — only at the true top/bottom of
  // the box — so a 3+ page resume using CSS padding for its margin would get
  // full margin on page 1, zero top/bottom margin on interior pages, and a
  // ragged last page. The `margin` option below is applied by Chromium's
  // print-to-PDF machinery to every physical page consistently, which is the
  // only reliable way to get uniform margins across a multi-page export.
  //
  // Self-margined templates (full-bleed headers, two-column sidebars) are the
  // exception *horizontally*: they already reproduce the side margin themselves
  // via CSS padding on their own inner elements, specifically so a header or a
  // sidebar panel can bleed to the true page edge. Adding a left/right page
  // margin on top of that would double it and pull the "full-bleed" edge back
  // in, so for these the horizontal margin is zero and the printable width is
  // the *full* page width.
  // Vertically they are NOT an exception. Their inner padding only exists at
  // the very top and very bottom of the flow, so with a zero vertical page
  // margin every page after the first started its first line 2.9mm from the
  // trim edge. They get the same 14mm as everyone else, and `firstPageCss`
  // below gives page 1 — and only page 1 — a zero top margin so the full-bleed
  // header still reaches the paper edge where it is supposed to.
  //
  // The sizes themselves come from the template, not from a constant here: the
  // frontend measures `.resume-page`'s computed padding and forwards it as
  // `pagePadding` (mm). Hardcoding 14/16mm was right for the ~70 templates
  // that inherit print.css untouched and wrong for the ones that don't —
  // boxed-cv declares `padding: 8mm 10mm` and printed with a 16mm margin, and
  // left-stripe's `padding-left: calc(16mm + 9pt)` printed at 16mm — so both
  // wrapped their text differently from the preview the user had just
  // approved. Reading the padding keeps every template, including ones added
  // later, in sync by construction.
  //
  // `pagePadding` is absent from a request issued by an older cached frontend
  // bundle, hence the `selfMargined` fallback, which is what this did before.
  const MIN_SELF_MARGIN_MM = 2;   // below this a template is "self-margined" on that axis
  const DEFAULT_V_MARGIN_MM = 14; // vertical margin for self-margined templates, pages 2+
  const padMm = (() => {
    if (!pagePadding || typeof pagePadding !== "object") return null;
    const read = (v) => (typeof v === "number" && isFinite(v) && v >= 0 && v <= 60 ? v : null);
    const [t, r, b, l] = ["top", "right", "bottom", "left"].map(k => read(pagePadding[k]));
    return [t, r, b, l].every(v => v !== null) ? { top: t, right: r, bottom: b, left: l } : null;
  })();

  const marginLeftMm  = padMm ? padMm.left  : (selfMargined ? 0 : 16);
  const marginRightMm = padMm ? padMm.right : (selfMargined ? 0 : 16);
  // A full-bleed header has to touch the very top of page 1, but pages 2+ still
  // need a real top margin or their first line sits on the paper edge (measured:
  // 2.9mm from the trim edge before this). So when the template reserves no top
  // padding of its own, use the default vertical margin and zero it on page 1
  // alone. A CSS `@page` margin overrides the page.pdf() one, so `@page :first`
  // is the lever for that. Verified against this Chromium: page 1 header at
  // 13.8mm (its own padding, flush to the edge), page 2 text at 18mm.
  const topIsSelfMargined    = padMm ? padMm.top    < MIN_SELF_MARGIN_MM : selfMargined;
  const bottomIsSelfMargined = padMm ? padMm.bottom < MIN_SELF_MARGIN_MM : selfMargined;
  const marginTopMm    = topIsSelfMargined    ? DEFAULT_V_MARGIN_MM : (padMm ? padMm.top    : 14);
  const marginBottomMm = bottomIsSelfMargined ? DEFAULT_V_MARGIN_MM : (padMm ? padMm.bottom : 14);
  const firstPageCss = topIsSelfMargined ? "@page :first { margin-top: 0; }" : "";

  // Vertical margin goes to page.pdf(), horizontal margin goes to body padding.
  // They are not symmetric because Chromium's fragmentation isn't: a box's
  // left/right padding applies to every fragment it splits into, but its
  // top/bottom padding only appears at the true start and end of the box. So
  // padding is the right tool horizontally and the wrong one vertically.
  //
  // Doing the horizontal side with padding also keeps <html> as wide as the
  // sheet, which is what makes a forwarded sidebar/stripe panel land correctly:
  // the root's background propagates to the page canvas but is *positioned*
  // against the root's own box, so with a left page margin the strip was drawn
  // inset by that margin instead of at the paper edge — on left-stripe it
  // landed on top of the first character of every line.
  const pdfMargin = {
    top:    `${marginTopMm}mm`,
    bottom: `${marginBottomMm}mm`,
    left:   "0mm",
    right:  "0mm",
  };
  // The printable content area (page width minus the left/right margin that
  // page.pdf() applies) — .resume-page renders at this width both here and in
  // the Puppeteer viewport set below, so on-screen layout and the printed
  // output wrap text and position elements identically.
  const contentWidthMm  = `${parseFloat(pageWidthMm) - marginLeftMm - marginRightMm}mm`;
  // Printable height, the vertical counterpart of contentWidthMm. Used only to
  // redefine --r-page-height inside the export (see the capture-root guard
  // below) so a template sizing itself off that token gets the printable box
  // rather than the full sheet.
  const contentHeightMm = `${parseFloat(pageHeightMm) - marginTopMm - marginBottomMm}mm`;

  // Only accept a background built from the CSS functions a template strip
  // uses. Anything else — notably url() — is dropped rather than echoed into
  // the export document, so a crafted request can't make the renderer fetch.
  const strip = (() => {
    if (!pageBackground || typeof pageBackground !== "object") return null;
    const { image, size, position } = pageBackground;
    if (typeof image !== "string" || !/^(linear|radial|repeating-linear|repeating-radial)-gradient\(/.test(image.trim())) return null;
    if (/url\s*\(|@import|expression\s*\(/i.test(image)) return null;
    const plain = v => (typeof v === "string" && /^[a-z0-9%.,\s_-]*$/i.test(v) ? v : "");
    return { image, size: plain(size) || "auto", position: plain(position) || "0% 0%" };
  })();

  // Where the strip is painted.
  //
  // Preferred: leave it on `.resume-page` itself, where the template put it.
  // The element fragments across pages, so Chromium repaints its background on
  // every fragment, and the second rendering pass further down stretches that
  // element to span whole pages — so the panel covers the printable box of
  // every page including the last, which is what the preview shows and what
  // the canvas copy never managed (measured on a 3-page sidebar-right export:
  // page 1 full, page 2 blank, page 3 painted from 67mm down, because Chromium
  // does not tile a root background that is taller than one page across the
  // pages it spans).
  //
  // Fallback: a template whose `.resume-page` keeps a horizontal page margin
  // (left-stripe reserves `calc(16mm + 9pt)` on the left) renders that element
  // narrower than the sheet here, so its own background would be pulled inward
  // by that margin — a left-edge accent bar would land on the first character
  // of every line. Those keep the old canvas copy, which is positioned against
  // <html> and so still reaches the paper edge horizontally.
  const stripOnCanvas = !!strip && (marginLeftMm > 0 || marginRightMm > 0);
  const safeBg = stripOnCanvas ? `
    html {
      background-color: #ffffff;
      background-image: ${strip.image};
      background-size: ${strip.size};
      background-position: ${strip.position};
      background-repeat: repeat-y;
    }
    body { background: transparent !important; }` : "";

  const fullHtml = `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <style>
    /* Google Fonts — embedded as base64 data-URIs (no external fetch) */
    ${fontsCss}
    /* Size only — deliberately NO \`margin\` here. A CSS \`@page { margin }\`
       declaration takes precedence over the \`margin\` passed to page.pdf()
       below, so declaring \`margin: 0\` here silently threw that option away and
       produced an edge-to-edge PDF with no margins at all (text clipped at the
       top edge, content running off the right). Verified against this
       Chromium: with \`@page { margin: 0 }\` the first glyph lands at x=0mm
       despite a requested 16mm; with the size-only rule it lands at 15.9mm. */
    @page { size: ${pageSize}; }
    ${firstPageCss}
    /* Base reset — must come before inlineStyles so later rules can override.
       <body> is the full sheet width and carries the horizontal page margin as
       padding (see pdfMargin above); its content box is ${contentWidthMm}. */
    html, body {
      margin: 0; padding: 0;
      width: ${pageWidthMm};
      background: white;
      color-scheme: light;
      /* Match the browser's global body styles from styles.css @apply so the resume
         fonts and smoothing are identical in the PDF and in the live preview. */
      font-family: 'Inter', system-ui, sans-serif;
      -webkit-font-smoothing: antialiased;
      -moz-osx-font-smoothing: grayscale;
    }
    *, *::before, *::after { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
    .page-break-line, .page-break-label { display: none !important; }
    .preview-page-host, .shadow-card { box-shadow: none !important; }
    :root { ${cssVarsCss} }
    ${inlineStyles}
    /* ── Layout guard ─────────────────────────────────────────────────────────
       Chromium's page.pdf() may activate print media internally even when
       emulateMediaType("screen") is set.  These rules run AFTER inlineStyles so
       they override any @media print { .resume-page { ... } } resets that would
       otherwise conflict with the layout below.
       Important: both the plain rule AND an @media print repeat are needed —
       the plain rule wins on specificity when media is "screen", the print rule
       wins when Chromium internally switches to "print" for pdf().
       Padding is intentionally zeroed here: the visual margin is supplied by
       the page.pdf({ margin }) option below instead of CSS padding, so it
       repeats correctly on every physical page (see pdfMargin above). */
    .resume-page {
      padding: 0 !important;
      width: 100% !important;
      min-height: 0 !important;
      box-sizing: border-box !important;
    }
    @media print {
      .resume-page {
        padding: 0 !important;
        width: 100% !important;
        min-height: 0 !important;
        box-sizing: border-box !important;
      }
    }
    /* ── Capture-root guard ───────────────────────────────────────────────────
       \`body\` above is the *printable* area (page width minus the page margin),
       but the element the frontend captures is the preview's paper box — either
       \`.preview-page-host\`, whose own stylesheet says
       \`width: var(--r-page-width, 210mm)\`, or the off-screen wrapper, which is
       sized the same way. Left alone it re-asserts a full 210mm sheet inside a
       178mm body, so the resume laid itself out 32mm too wide and the right-hand
       column ran off the page. \`--r-page-*\` are redefined for the same reason:
       inside the export they describe the printable box, not the sheet, and
       \`.resume-page\` in print.css sizes itself from them.
       \`!important\` is required — the frontend forwards these custom properties
       as *inline* styles on the capture root, which a plain rule cannot beat.
       \`body > *\` matches only that one capture root, never template content. */
    body {
      padding-left: ${marginLeftMm}mm !important;
      padding-right: ${marginRightMm}mm !important;
      box-sizing: border-box !important;
    }
    body > * {
      --r-page-width: ${contentWidthMm} !important;
      --r-page-height: ${contentHeightMm} !important;
      width: 100% !important;
      max-width: 100% !important;
      box-sizing: border-box !important;
    }
    /* Must come after the base reset and the template styles: a later
       background shorthand on html/body would otherwise clear this image. */
    ${safeBg}
    ${watermarkCss}
  </style>
</head>
<body>${html}</body>
</html>`;

  // Set PDF_DEBUG_DIR to have every export document written out verbatim — the
  // only practical way to inspect what Chromium actually laid out, since the
  // page is built here and never exists on disk otherwise.
  if (process.env.PDF_DEBUG_DIR) {
    try {
      const fsp = require("fs");
      fsp.mkdirSync(process.env.PDF_DEBUG_DIR, { recursive: true });
      fsp.writeFileSync(
        require("path").join(process.env.PDF_DEBUG_DIR, `${String(filename).replace(/[^a-z0-9-_]/gi, "-")}-export.html`),
        fullHtml,
      );
    } catch (e) { logger.warn("[PDF] debug dump failed: " + e.message); }
  }

  const safeFilename = String(filename).replace(/[^a-z0-9-_]/gi, "-").slice(0, 100);
  const ip        = req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || req.ip || "";
  const userAgent = req.headers["user-agent"] || "";

  let page = null;
  try {
    const browser = await getBrowser();
    page = await browser.newPage();

    // Viewport width matches the full sheet (96 dpi). <body> spans that and
    // insets the horizontal margin as padding, so .resume-page — `width: 100%`
    // of body's content box — lays out at exactly contentWidthMm here, the same
    // width it will occupy in the printed output.
    const viewportWidth  = Math.round(parseFloat(pageWidthMm) * (96 / 25.4));
    // Height is set tall enough for a 5-page resume so Chromium never clips content
    // during layout. page.pdf() re-paginates independently of viewport height.
    const viewportHeight = 5000;
    await page.setViewport({ width: viewportWidth, height: viewportHeight, deviceScaleFactor: 1 });
    // Use screen media so @media print rules don't strip template padding.
    await page.emulateMediaType("screen");

    // All fonts are embedded inline — domcontentloaded is enough; no external
    // resources to wait for, so we don't block on network here.
    await page.setContent(fullHtml, { waitUntil: "domcontentloaded", timeout: 30_000 });

    // Wait for the font-face descriptors to parse and apply.
    await page.evaluate(() => document.fonts.ready);
    // Wait for actual layout readiness instead of a blind delay: every <img>
    // either finishes loading (or errors out) and two animation frames elapse
    // afterward so the browser has committed a real layout + paint. Capped at
    // 4s so a stalled image request can never hang the export.
    await page.evaluate(() => new Promise((resolve) => {
      const settle = () => requestAnimationFrame(() => requestAnimationFrame(resolve));
      const images = Array.from(document.images).filter((img) => !img.complete);
      if (!images.length) { settle(); return; }
      let remaining = images.length;
      const onOne = () => { if (--remaining <= 0) settle(); };
      images.forEach((img) => {
        img.addEventListener("load", onOne, { once: true });
        img.addEventListener("error", onOne, { once: true });
      });
      setTimeout(settle, 4000);
    }));

    // ── Layout guard, enforced on the element ────────────────────────────────
    // The CSS rules in the document above express the same thing, but they lose
    // the cascade to any template that styles its own root: Angular scopes
    // component styles to `.stripe-tpl[_ngcontent-xxx]` (specificity 0,2,0),
    // which outranks a plain `.resume-page` (0,1,0) even when the latter is
    // `!important` and the former is too. left-stripe does exactly that with
    // `padding-left: calc(16mm + 9pt) !important`, so its 19.175mm padding
    // survived into the export, stacked on top of the equal page margin, and
    // indented every line 38.2mm instead of 19.175mm.
    //
    // An inline declaration with `!important` outranks every stylesheet rule,
    // so set these on the elements and stop playing specificity games. This has
    // to run before anything is measured below, since it changes layout.
    await page.evaluate((stripMovedToCanvas, bodyPadLeftMm, bodyPadRightMm) => {
      document.body.style.setProperty("padding-left", bodyPadLeftMm + "mm", "important");
      document.body.style.setProperty("padding-right", bodyPadRightMm + "mm", "important");
      document.body.style.setProperty("box-sizing", "border-box", "important");
      const root = document.body.firstElementChild;
      if (root) {
        root.style.setProperty("width", "100%", "important");
        root.style.setProperty("max-width", "100%", "important");
        root.style.setProperty("box-sizing", "border-box", "important");
      }
      document.querySelectorAll(".resume-page").forEach((el) => {
        // The visual margin is reapplied as the page.pdf() margin so it repeats
        // on every physical page — see pdfMargin.
        el.style.setProperty("padding", "0", "important");
        el.style.setProperty("width", "100%", "important");
        el.style.setProperty("min-height", "0", "important");
        el.style.setProperty("box-sizing", "border-box", "important");
        // A forwarded sidebar/stripe panel has been re-painted on the document
        // root so it covers every page, margins included. Leaving the element's
        // own copy in place paints it a second time, offset inward by the page
        // margin: on left-stripe that put the accent bar exactly on top of the
        // first character of every line. On a template with no horizontal page
        // margin the two coincide and this is a no-op.
        if (stripMovedToCanvas) el.style.setProperty("background-image", "none", "important");
      });
    }, stripOnCanvas, marginLeftMm, marginRightMm);

    // ── Trailing blank-page trim ─────────────────────────────────────────────
    // Templates end with whitespace below their last line: a section's
    // `margin-bottom`, the content column's `padding-bottom`, a flex row that
    // stretches. When the flow happens to end just past a page boundary, that
    // whitespace alone becomes an extra physical page with no text and no
    // images on it — a blank page at the end of the PDF.
    //
    // So: find the bottom of the lowest *ink* (a non-whitespace text node or a
    // replaced element — backgrounds deliberately don't count, since a
    // full-height sidebar strip paints to the very bottom of the document and
    // would mask the problem) and work out the last page that ink actually
    // lands on. Anything past that page is whitespace, and the page.pdf()
    // `pageRanges` below stops there.
    const firstPageUsableMm = parseFloat(pageHeightMm)
      - (topIsSelfMargined ? 0 : marginTopMm) - marginBottomMm;
    const otherPageUsableMm = parseFloat(pageHeightMm) - marginTopMm - marginBottomMm;
    const trimDiag = await page.evaluate((firstPageUsableMm, otherPageUsableMm) => {
      const root = document.body.firstElementChild;
      if (!root) return null;

      const PX_PER_MM = 96 / 25.4;
      const docTop = document.documentElement.getBoundingClientRect().top;

      let inkBottom = 0;
      const mark = (el) => {
        const r = el.getBoundingClientRect();
        if (r.height > 0 || r.width > 0) inkBottom = Math.max(inkBottom, r.bottom - docTop);
      };
      // Replaced elements paint ink of their own.
      document.querySelectorAll("img, svg, canvas, video").forEach(mark);
      // Text nodes: measure the text itself, not its (possibly padded) parent.
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (!n.nodeValue || !n.nodeValue.trim()) continue;
        range.selectNodeContents(n);
        for (const r of range.getClientRects()) {
          if (r.height > 0) inkBottom = Math.max(inkBottom, r.bottom - docTop);
        }
      }
      if (!inkBottom) return null;

      // The flow's own height — NOT documentElement.scrollHeight, which is
      // floored at the (deliberately oversized) viewport height and would make
      // every short resume look like it overflowed by several pages.
      const docHeight = root.getBoundingClientRect().bottom - docTop;
      // Page 1 can be taller than the rest: a self-margined template gets
      // `@page :first { margin-top: 0 }` so its full-bleed header reaches the
      // paper edge, which leaves that page 14mm more printable height.
      const firstPx = firstPageUsableMm * PX_PER_MM;
      const otherPx = otherPageUsableMm * PX_PER_MM;
      let pagesNeeded = 1;
      let keepHeight = firstPx;
      while (keepHeight < inkBottom - 0.5) { keepHeight += otherPx; pagesNeeded++; }
      return {
        inkBottom: Math.round(inkBottom),
        docHeight: Math.round(docHeight),
        pagesNeeded,
        // Whitespace-only overflow past the last page that holds ink.
        overflow: Math.round(docHeight - keepHeight),
      };
    }, firstPageUsableMm, otherPageUsableMm);

    // Drop the trailing pages rather than reflowing the document: every way of
    // shrinking the flow from inside the page was tried and none of them moves
    // Chromium's page count — a negative bottom margin on the capture root
    // doesn't, an explicit smaller height on it doesn't (the children still
    // overflow and still generate page boxes), and `overflow: hidden` would
    // risk making the root monolithic. `pageRanges` is the one lever that acts
    // on pagination itself, and it cannot clip anything: the range always ends
    // at the last page `inkBottom` falls on.
    const dropTrailing = trimDiag && trimDiag.overflow > 1 && trimDiag.pagesNeeded >= 1;
    if (dropTrailing) {
      logger.info(`[PDF] dropping trailing blank page(s): ink ends on page ${trimDiag.pagesNeeded}, flow overflows by ${trimDiag.overflow}px`);
    }
    if (process.env.PDF_DEBUG_DIR) {
      logger.info("[PDF] margins " + JSON.stringify({ padMm, pdfMargin, contentWidthMm, firstPageUsableMm, otherPageUsableMm }));
      logger.info("[PDF] pagination diag " + JSON.stringify(trimDiag));
    }

    const pdfOptions = {
      format:          isLetter ? "Letter" : "A4",
      printBackground: true,
      margin:          pdfMargin,
    };

    // ── Carry the panel through the page margins ─────────────────────────────
    // Chromium clips everything the page itself paints — element backgrounds,
    // the root/canvas background, even `position: fixed` layers — to the page's
    // content box. Measured: with a 14mm vertical margin nothing lands in the
    // top or bottom 14mm of any page, whether that margin comes from
    // page.pdf({margin}) or from `@page { margin }`. So a full-bleed panel
    // cannot reach the paper edge from inside the document at all, and the
    // panel stopped 14mm short of the bottom of every page.
    //
    // Puppeteer's header/footer templates are the one thing that draws in the
    // margin, so the panel is repeated there as a band. Two details are
    // load-bearing, both measured against this Chromium:
    //   - `height: 100%` resolves against the margin box, so the band is exactly
    //     as tall as the margin — and collapses to nothing on a page whose
    //     margin is zero. That is what keeps the header band off page 1 of a
    //     self-margined template (`@page :first { margin-top: 0 }`), where the
    //     content already bleeds to the paper edge and a band would paint over
    //     the top of the sidebar. A `position: fixed` band has no such
    //     behaviour: it covers page 1's first 14mm of text.
    //   - Chromium insets header/footer content by 15pt from the paper edge,
    //     identically at A4 and Letter and at every margin tried (8/14/20mm).
    //     Pulling the band back by that much lands it flush: header at 0mm to
    //     marginTop, footer at pageHeight-marginBottom to pageHeight.
    if (strip) {
      // 15pt is the inset; the quarter-millimetre is slop. Two fills that abut
      // exactly still rasterise with a seam between them — measured one row of
      // rgb(117,123,134) between a rgb(30,41,59) band and the page's own panel
      // — so each band is grown to overlap the panel by 0.25mm, and the footer
      // band is also grown 1mm past the paper edge, where it is clipped, since
      // it otherwise stopped 0.33mm short and left a white line along the trim.
      // The header band's overlap also lands on page 1 of a self-margined
      // template, where the band is otherwise suppressed: 0.25mm of panel
      // colour over a page that starts with the panel there anyway.
      const band = (shift, grow) =>
        `<div style="margin:0;padding:0;font-size:0;line-height:0;width:100%;height:100%;">` +
        `<div style="width:100%;height:calc(100% + ${grow});${shift};background-image:${strip.image};` +
        `background-size:${strip.size};background-position:${strip.position};background-repeat:no-repeat;` +
        `-webkit-print-color-adjust:exact;print-color-adjust:exact;"></div></div>`;
      pdfOptions.displayHeaderFooter = true;
      pdfOptions.headerTemplate = band("margin-top:-5.291666mm", "0.25mm");
      pdfOptions.footerTemplate = band("margin-top:5.041666mm",  "1.25mm");
    }
    let rawPdf;
    try {
      rawPdf = await page.pdf(dropTrailing
        ? { ...pdfOptions, pageRanges: `1-${trimDiag.pagesNeeded}` }
        : pdfOptions);
    } catch (err) {
      // A pageRanges value Chromium rejects must never cost the user their
      // download — fall back to the untrimmed export.
      logger.warn(`[PDF] pageRanges 1-${trimDiag?.pagesNeeded} rejected (${err.message}); exporting all pages`);
      rawPdf = await page.pdf(pdfOptions);
    }

    // ── Second pass: fill the pages a page-level panel has to cover ──────────
    // A sidebar panel painted on `.resume-page` stops where that element stops,
    // and the element stops where the content does — so a resume whose flow
    // ends halfway down its last page exported with the panel cut off halfway
    // down, which is the white strip users reported. Stretching the element so
    // it spans whole pages fixes that, but only if we know how many pages there
    // really are, and `trimDiag.pagesNeeded` is a lower bound: it divides the
    // ink height by the printable height and so misses the space that
    // `break-inside: avoid` atoms push to the next page (measured: navy-gold's
    // 3-page fixture estimates 2). Pinning anything to that estimate loses
    // content off the end.
    //
    // Chromium is the only thing that knows the real page count, and the only
    // way to ask is to let it paginate — so the first pass above is rendered
    // exactly as it is today, its page count is read back, and the panel is
    // re-rendered against that number with `pageRanges` pinned to it. The
    // second pass therefore cannot change what the first pass decided: same
    // layout, same breaks, same page count, only the panel's height differs.
    if (strip && !stripOnCanvas) {
      try {
        const firstBuf  = Buffer.isBuffer(rawPdf) ? rawPdf : Buffer.from(rawPdf);
        const realPages = (await PDFDocument.load(firstBuf, { updateMetadata: false })).getPageCount();
        if (realPages > 0) {
          // One page of deliberate overshoot. Chromium does not fragment a box
          // across pages to the exact millimetre — measured on a 3-page export,
          // a box set to the arithmetic sum of the three printable heights
          // ended 1.7mm above the last page's content box and left a hairline
          // of white above the footer band. The overshoot absorbs that without
          // guessing its size, and cannot add a page because `pageRanges` below
          // is pinned to the count the first pass actually produced.
          const fillMm = firstPageUsableMm + realPages * otherPageUsableMm;
          await page.evaluate((mm) => {
            const root = document.body.firstElementChild;
            if (root) root.style.setProperty("min-height", mm + "mm", "important");
            document.querySelectorAll(".resume-page").forEach((el) => {
              el.style.setProperty("min-height", mm + "mm", "important");
            });
          }, fillMm);
          rawPdf = await page.pdf({ ...pdfOptions, pageRanges: `1-${realPages}` });
        }
      } catch (err) {
        // A failed fill pass must never cost the user their download — ship the
        // first pass, which is what this endpoint produced before.
        logger.warn("[PDF] panel fill pass skipped: " + err.message);
      }
    }

    // Newer Puppeteer versions return Uint8Array instead of Buffer.
    // Express's res.send() only handles Buffer correctly as binary.
    const pdfBuffer = Buffer.isBuffer(rawPdf) ? rawPdf : Buffer.from(rawPdf);

    // Page count read back from the buffer being sent, so the number always
    // describes this exact PDF. Only Chromium knows where it broke the pages —
    // the editor can only estimate — so this is what the UI reports as the
    // confirmed length. Counting never re-renders; it parses the bytes we
    // already have. A parse failure must not fail the download.
    let pageCount = null;
    try {
      pageCount = (await PDFDocument.load(pdfBuffer, { updateMetadata: false })).getPageCount();
    } catch (err) {
      logger.warn("[PDF] Could not read page count from export:", err.message);
    }

    res.setHeader("Content-Type",        "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${safeFilename}.pdf"`);
    res.setHeader("Content-Length",      pdfBuffer.length);
    res.setHeader("Cache-Control",       "no-store");
    if (pageCount) res.setHeader("X-Resume-Page-Count", String(pageCount));
    res.send(pdfBuffer);

    ResumeDownloadLog.create({
      userId:            req.user._id,
      templateId:        "render-html",
      templateName:      "Direct HTML Render",
      isPremiumTemplate: false,
      planType:          getUserPlanType(req.user),
      action:            "download",
      success:           true,
      blocked:           false,
      ip, userAgent,
      resumeName:        safeFilename,
    }).catch(() => {});

  } catch (err) {
    logger.error("Puppeteer PDF error:", err.message);
    next(err);
  } finally {
    if (page) { try { await page.close(); } catch {} }
  }
};

module.exports = { generatePdf, generateDocx, getDownloadLogs, renderHtml, warmup };
