// Reads one PDF's text with pdf.js, off the thread that serves the app. The parent ends this worker after each PDF, so pdf.js and its memory go with it.
import { registerHooks } from "node:module";
import { parentPort, workerData } from "node:worker_threads";
import { inflateSync } from "node:zlib";

// pdf.js holds each inflated stream whole, so a 2 MB deflate bomb would take gigabytes; image streams don't count, text reads never decode them.
export const MAX_PDF_INFLATED_BYTES = 64_000_000;

/** Whether the PDF's Flate streams (images aside) inflate past MAX_PDF_INFLATED_BYTES in all. A hand loop over the bytes, no regex on PDF data. */
export function inflatesPastCap(pdf: Buffer): boolean {
  const source = pdf.toString("latin1");
  let total = 0;
  let pos = 0;
  while (pos < source.length) {
    const keyword = source.indexOf("stream", pos);
    if (keyword < 0) return false;
    pos = keyword + 6;
    if (source.startsWith("end", keyword - 3)) continue;
    const dict = source.slice(Math.max(0, keyword - 4096), keyword);
    const start = pos + (source.startsWith("\r\n", pos) ? 2 : source[pos] === "\n" ? 1 : 0);
    const end = source.indexOf("endstream", start);
    if (end < 0) return false;
    pos = end + 9;
    const open = dict.lastIndexOf("<<");
    const own = open < 0 ? dict : dict.slice(open);
    if (!own.includes("FlateDecode") || own.includes("/Image")) continue;
    try {
      total += inflateSync(pdf.subarray(start, end), { maxOutputLength: MAX_PDF_INFLATED_BYTES - total + 1 }).length;
    } catch (error) {
      if ((error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") return true;
    }
    if (total > MAX_PDF_INFLATED_BYTES) return true;
  }
  return false;
}

if (parentPort) {
  const pdf = Buffer.from(workerData as ArrayBuffer);
  if (inflatesPastCap(pdf)) parentPort.postMessage({ text: "", error: `its streams inflate past ${MAX_PDF_INFLATED_BYTES / 1_000_000} MB` });
  else {
    // Text needs no canvas, but pdf.js loads the native @napi-rs/canvas binding on import; in short-lived workers it took the Windows process down (0xC0000005).
    registerHooks({
      resolve: (specifier, context, next) => {
        if (specifier === "@napi-rs/canvas") throw new Error("not loaded: PDF text needs no canvas");
        return next(specifier, context);
      },
    });
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    // pdf.js runs its parser here instead of starting a worker of its own.
    // @ts-expect-error pdf.js ships no types for its worker module.
    (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = await import("pdfjs-dist/legacy/build/pdf.worker.mjs");
    const pages: string[] = [];
    try {
      const doc = await pdfjs.getDocument({ data: new Uint8Array(pdf), isEvalSupported: false, disableFontFace: true, useSystemFonts: false, verbosity: 0 }).promise;
      for (let number = 1; number <= doc.numPages; number++) {
        const page = await doc.getPage(number);
        const content = await page.getTextContent();
        pages.push(content.items.map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : "") : "")).join(""));
        page.cleanup();
      }
      parentPort.postMessage({ text: pages.join("\n\n") });
    } catch (error) {
      parentPort.postMessage({ text: pages.join("\n\n"), error: (error as Error).message });
    }
  }
}
