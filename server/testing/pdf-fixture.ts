import { deflateSync } from "node:zlib";

/** A one-page PDF pdf.js opens: catalog, page tree, Helvetica (WinAnsi) as /F1 and /F8, and this content stream, deflated when `flate`. */
export function pdfFixture(content: string | Buffer, flate = false): Buffer {
  const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, "latin1");
  const data = flate ? deflateSync(raw) : raw;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R /F8 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${data.length}${flate ? " /Filter /FlateDecode" : ""} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  ];
  const chunks = [Buffer.from("%PDF-1.4\n", "latin1")];
  const offsets: number[] = [];
  let size = chunks[0]!.length;
  objects.forEach((dict, index) => {
    offsets.push(size);
    const stream = index === 3 ? [Buffer.from("stream\n", "latin1"), data, Buffer.from("\nendstream\n", "latin1")] : [];
    const chunk = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n${dict}\n`, "latin1"), ...stream, Buffer.from("endobj\n", "latin1")]);
    chunks.push(chunk);
    size += chunk.length;
  });
  const xref = offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  chunks.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${size}\n%%EOF\n`, "latin1"));
  return Buffer.concat(chunks);
}
