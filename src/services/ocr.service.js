"use strict";
const fse = require("fs-extra");
const path = require("path");
const { v4: uuidv4 } = require("uuid");
const { OUTPUT_DIR } = require("../config/constants");

// ── OCR: Extract searchable text from an image using Tesseract.js ────────────
const performOCR = async (
  filePath,
  { lang = "eng", outputFormat = "pdf" } = {},
) => {
  // tesseract.js cannot read PDFs — handing it one makes its worker emit
  // "Pdf reading is not supported" through an event rather than rejecting the
  // awaited promise, which escaped as an uncaughtException and left the request
  // with no response at all (the client saw a reset socket). Reject it here so
  // the caller gets a real, classifiable error instead.
  //
  // Rasterising the PDF to page images first is the correct behaviour and is
  // the remaining work for this tool; it needs the native `canvas` module that
  // `pdfToJpg` uses, so it must be implemented and verified in an environment
  // where canvas is built.
  if (/\.pdf$/i.test(filePath)) {
    const err = new Error(
      "OCR currently supports image files (JPG, PNG). For a scanned PDF, convert it to images with the PDF to JPG tool first, then run OCR on those.",
    );
    err.statusCode = 400;
    throw err;
  }

  const { createWorker } = require("tesseract.js");
  const worker = await createWorker(lang, 1, {
    logger: () => {}, // suppress console noise
    cachePath: path.join(__dirname, "../../.tessdata"),
  });

  // The worker is a real OS thread. It was previously terminated only on the
  // success path, so every failed recognition leaked one for the life of the
  // process.
  try {
    return await runRecognition(worker, filePath, outputFormat);
  } finally {
    await worker.terminate().catch(() => {});
  }
};

const runRecognition = async (worker, filePath, outputFormat) => {
  if (outputFormat === "txt") {
    const { data } = await worker.recognize(filePath);
    const fileName = `ocr-result-${uuidv4()}.txt`;
    const outputPath = path.join(OUTPUT_DIR, fileName);
    await fse.writeFile(outputPath, data.text, "utf8");
    const stat = await fse.stat(outputPath);
    return {
      outputPath,
      fileName,
      size: stat.size,
      text: data.text.slice(0, 500) + "…",
    };
  }

  // Default: return searchable text in a PDF (using pdfkit)
  const { data } = await worker.recognize(filePath);

  const PDFKit = require("pdfkit");
  const fileName = `ocr-result-${uuidv4()}.pdf`;
  const outputPath = path.join(OUTPUT_DIR, fileName);

  await new Promise((resolve, reject) => {
    const doc = new PDFKit({ margin: 50 });
    const stream = fse.createWriteStream(outputPath);
    doc.pipe(stream);
    doc
      .font("Helvetica")
      .fontSize(11)
      .fillColor("#333")
      .text("OCR Extracted Text", { align: "center", underline: true })
      .moveDown();
    doc.fontSize(10).text(data.text, { align: "left", lineGap: 3 });
    doc.end();
    stream.on("finish", resolve);
    stream.on("error", reject);
  });

  const stat = await fse.stat(outputPath);
  return { outputPath, fileName, size: stat.size, confidence: data.confidence };
};

module.exports = { performOCR };
