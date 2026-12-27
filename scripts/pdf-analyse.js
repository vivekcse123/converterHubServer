"use strict";
/** Standalone: analyse every .pdf in a directory (page count, blanks, clipping,
 *  overlap, content box in mm) without re-driving the browser. */
const fs = require("fs"), path = require("path");
const MM = 25.4 / 72;

async function analyse(buf) {
  const pdfjsLib = require("pdfjs-dist/legacy/build/pdf.js");
  pdfjsLib.GlobalWorkerOptions.workerSrc = "";
  const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(buf), verbosity: 0, isEvalSupported: false }).promise;
  const pages = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const p = await pdf.getPage(i);
    const vp = p.getViewport({ scale: 1 });
    const content = await p.getTextContent();
    const ops = await p.getOperatorList();
    const hasImages = ops.fnArray.some(fn => fn === pdfjsLib.OPS.paintImageXObject || fn === pdfjsLib.OPS.paintJpegXObject);
    const boxes = content.items.filter(it => (it.str || "").trim()).map(it => {
      const [, , , , x, y] = it.transform;
      const h = Math.abs(it.height || it.transform[3] || 0);
      return { str: it.str, x, top: vp.height - y - h, bottom: vp.height - y, w: it.width || 0, h };
    });
    const clipped = boxes.filter(b => b.top < -0.5 || b.bottom > vp.height + 0.5 || b.x < -0.5 || b.x + b.w > vp.width + 0.5);
    const overlaps = [];
    const sorted = [...boxes].sort((a, b) => a.top - b.top || a.x - b.x);
    for (let a = 0; a < sorted.length; a++) for (let b = a + 1; b < sorted.length; b++) {
      if (sorted[b].top - sorted[a].top > 2) break;
      const ox = Math.min(sorted[a].x + sorted[a].w, sorted[b].x + sorted[b].w) - Math.max(sorted[a].x, sorted[b].x);
      if (Math.abs(sorted[a].bottom - sorted[b].bottom) < 2 && ox > 2) overlaps.push([sorted[a].str, sorted[b].str, +ox.toFixed(1)]);
    }
    pages.push({
      page: i, sizeMm: [+(vp.width*MM).toFixed(1), +(vp.height*MM).toFixed(1)],
      textItems: boxes.length, hasImages, blank: boxes.length === 0 && !hasImages,
      clipped: clipped.length, overlaps: overlaps.length,
      boxMm: boxes.length ? [
        +(Math.min(...boxes.map(b=>b.x))*MM).toFixed(1), +(Math.min(...boxes.map(b=>b.top))*MM).toFixed(1),
        +(Math.max(...boxes.map(b=>b.x+b.w))*MM).toFixed(1), +(Math.max(...boxes.map(b=>b.bottom))*MM).toFixed(1),
      ] : null,
    });
  }
  return { numPages: pdf.numPages, pages };
}

(async () => {
  const dir = process.argv[2];
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith(".pdf")).sort()) {
    const a = await analyse(fs.readFileSync(path.join(dir, f)));
    console.log(f.padEnd(34), "pages=" + a.numPages,
      "blank=[" + a.pages.filter(p=>p.blank).map(p=>p.page) + "]",
      "clipped=" + a.pages.reduce((s,p)=>s+p.clipped,0),
      "overlap=" + a.pages.reduce((s,p)=>s+p.overlaps,0),
      "| per-page boxMm(L,T,R,B):", JSON.stringify(a.pages.map(p=>p.boxMm)));
  }
})();
