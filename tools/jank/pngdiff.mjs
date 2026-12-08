// node pngdiff.mjs <a.png> <b.png>: differing pixels between two same-size screenshots, with their bounding box and the 40 px cells they fall in
import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";

function decode(file) {
  const buf = readFileSync(file);
  let pos = 8, width = 0, height = 0, type = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos), kind = buf.toString("ascii", pos + 4, pos + 8), data = buf.subarray(pos + 8, pos + 8 + len);
    if (kind === "IHDR") { width = data.readUInt32BE(0); height = data.readUInt32BE(4); type = data[9]; if (data[8] !== 8) throw new Error("8-bit PNG only"); }
    if (kind === "IDAT") idat.push(data);
    pos += 12 + len;
  }
  const bpp = type === 6 ? 4 : type === 2 ? 3 : 0;
  if (!bpp) throw new Error("RGB or RGBA PNG only");
  const raw = inflateSync(Buffer.concat(idat)), stride = width * bpp, px = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)], row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), out = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[out + x - bpp] : 0, b = y ? px[out - stride + x] : 0, c = x >= bpp && y ? px[out - stride + x - bpp] : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      const pred = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter];
      px[out + x] = (row[x] + pred) & 255;
    }
  }
  return { width, height, bpp, px };
}

const [a, b] = process.argv.slice(2).map(decode);
if (a.width !== b.width || a.height !== b.height) throw new Error(`size differs: ${a.width}x${a.height} vs ${b.width}x${b.height}`);
let n = 0, box = [Infinity, Infinity, -1, -1];
const cells = new Map();
for (let y = 0; y < a.height; y++) for (let x = 0; x < a.width; x++) {
  let same = true;
  for (let k = 0; k < 3; k++) if (a.px[(y * a.width + x) * a.bpp + k] !== b.px[(y * b.width + x) * b.bpp + k]) same = false;
  if (same) continue;
  n++;
  box = [Math.min(box[0], x), Math.min(box[1], y), Math.max(box[2], x), Math.max(box[3], y)];
  const cell = `${Math.floor(x / 40) * 40},${Math.floor(y / 40) * 40}`;
  cells.set(cell, (cells.get(cell) ?? 0) + 1);
}
console.log(JSON.stringify({ size: `${a.width}x${a.height}`, differing: n, box: n ? box : null, cells: [...cells].sort((p, q) => q[1] - p[1]).slice(0, 12) }));
