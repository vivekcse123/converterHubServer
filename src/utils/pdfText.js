"use strict";

/**
 * Text extraction for PDFs, backed by the `pdfjs-dist` already in this project.
 *
 * Replaces `pdf-parse@1.1.4`, which bundles pdf.js v1.10.100 (2018) and has a
 * hard cold-start defect: the first `pdfParse()` call in a fresh Node process
 * throws "bad XRef entry" on a perfectly valid PDF, and every call after it
 * succeeds with the identical buffer. In production that means the first user
 * to hit any text-extraction tool after a deploy or a platform cold start gets
 * "The file appears to be corrupted or invalid" — which is exactly the
 * intermittent failure reported on pdf-to-txt / pdf-to-markdown / pdf-to-xml.
 *
 * The returned shape and the text layout deliberately match pdf-parse so this
 * is a drop-in swap: thirteen converters split the result on "\n" and "\n\n"
 * for structure, so the line-break rule (a newline whenever an item's baseline
 * Y changes) and the "\n\n" page separator are reproduced exactly.
 */

// The legacy build is the one that runs under plain Node. Required lazily and
// memoized: loading it prints DOMMatrix/Path2D polyfill warnings whenever the
// optional `canvas` native module isn't built, and keeping that out of boot
// also keeps pdf.js off the startup path for requests that never parse a PDF.
// (Harmless for this module either way — text extraction never rasterizes.)
let _pdfjs = null;
const getPdfjs = () => (_pdfjs ??= require("pdfjs-dist/legacy/build/pdf.js"));

/** Assemble one page's text using pdf-parse's exact line-break rule. */
async function renderPage(page) {
  const textContent = await page.getTextContent();
  let lastY;
  let text = "";
  for (const item of textContent.items) {
    // pdf.js >= 3 can emit marked-content markers that carry no `str`.
    if (typeof item.str !== "string") continue;
    if (lastY === item.transform[5] || !lastY) {
      text += item.str;
    } else {
      text += "\n" + item.str;
    }
    lastY = item.transform[5];
  }
  return text;
}

/**
 * @param {Buffer|Uint8Array} dataBuffer
 * @param {{ max?: number }} [options] max = page cap (0/absent = all pages)
 * @returns {Promise<{text:string,numpages:number,numrender:number,info:object|null,metadata:object|null,version:string}>}
 */
async function pdfText(dataBuffer, options = {}) {
  if (!dataBuffer || !dataBuffer.length) {
    throw new Error("Invalid PDF: empty file");
  }

  // pdf.js takes ownership of the array it is handed and detaches it, so give
  // it a private copy — callers reuse their buffer (e.g. compare-pdfs parses
  // two documents, pdf.service re-reads the same bytes for pdf-lib).
  const data = new Uint8Array(dataBuffer.length);
  data.set(dataBuffer);

  const pdfjs = getPdfjs();
  const loadingTask = pdfjs.getDocument({
    data,
    // Node has no DOM; these keep pdf.js off browser-only code paths.
    isEvalSupported: false,
    useSystemFonts: false,
    useWorkerFetch: false,
    disableFontFace: true,
    // Suppress pdf.js's own console chatter about recoverable oddities;
    // genuine failures still reject the promise.
    verbosity: pdfjs.VerbosityLevel.ERRORS,
  });

  let doc;
  try {
    doc = await loadingTask.promise;

    const meta = await doc.getMetadata().catch(() => null);

    const cap = typeof options.max === "number" && options.max > 0
      ? Math.min(options.max, doc.numPages)
      : doc.numPages;

    let text = "";
    for (let i = 1; i <= cap; i++) {
      let pageText = "";
      let page;
      try {
        page = await doc.getPage(i);
        pageText = await renderPage(page);
      } catch {
        // pdf-parse swallowed per-page render errors too; one unreadable page
        // shouldn't fail extraction for the whole document.
        pageText = "";
      } finally {
        // Release the page's operator list / font data as we go, so a large
        // document doesn't accumulate every page in memory.
        if (page) page.cleanup();
      }
      text = `${text}\n\n${pageText}`;
    }

    return {
      text,
      numpages: doc.numPages,
      numrender: cap,
      info: meta ? meta.info : null,
      metadata: meta ? meta.metadata : null,
      version: pdfjs.version,
    };
  } finally {
    // Always tear the worker port down, including on a parse failure, or the
    // process accumulates a dangling task per bad upload.
    if (doc) await doc.destroy().catch(() => {});
    else await loadingTask.destroy().catch(() => {});
  }
}

module.exports = pdfText;
