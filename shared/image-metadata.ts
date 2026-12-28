import { inflateSync } from "node:zlib";

const unpack = (data: Buffer) => inflateSync(data, { maxOutputLength: 1024 * 1024 });

// A measured screen's colour profile can be large. One that won't unpack has no words to read, and the parts behind it still have.
function colourProfile(data: Buffer): Buffer {
  try { return unpack(data); } catch { return Buffer.alloc(0); }
}

function webpChunks(bytes: Buffer, offset: number, end: number, safe: (data: Buffer) => boolean, frame = false): boolean {
  while (offset + 8 <= end) {
    const type = bytes.toString("latin1", offset, offset + 4), size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    offset = start + size + (size % 2);
    if (offset > end) return false;
    // Animated frames have a 16-byte header followed by their own padded chunks.
    if (type === "ANMF") {
      if (frame || !webpChunks(bytes, start + 16, start + size, safe, true)) return false;
    } else if (!["VP8 ", "VP8L", "ALPH"].includes(type) && !safe(bytes.subarray(start, start + size))) return false;
  }
  return offset === end;
}

export function safeImageMetadata(bytes: Buffer, mime: string, scrub: (text: string) => string): boolean {
  // Compressed pixels stay opaque to text filters.
  const safe = (data: Buffer) => { const text = data.toString("latin1"); return scrub(text) === text; };
  try {
    if (mime === "image/png") {
      for (let offset = 8; offset + 12 <= bytes.length;) {
        const size = bytes.readUInt32BE(offset), type = bytes.toString("latin1", offset + 4, offset + 8);
        const end = offset + 8 + size;
        if (end + 4 > bytes.length) return false;
        const data = bytes.subarray(offset + 8, end);
        if (type === "zTXt" || type === "iTXt" || type === "iCCP") {
          const keyword = data.indexOf(0);
          if (keyword < 0) return false;
          if (type !== "iTXt") {
            if (!safe(data.subarray(0, keyword)) || !safe((type === "iCCP" ? colourProfile : unpack)(data.subarray(keyword + 2)))) return false;
          } else {
            const language = data.indexOf(0, keyword + 3), translated = data.indexOf(0, language + 1);
            if (language < 0 || translated < 0 || !safe(data.subarray(0, translated))) return false;
            const text = data.subarray(translated + 1);
            if (!safe(data[keyword + 1] ? unpack(text) : text)) return false;
          }
        } else if (type !== "IDAT" && type !== "fdAT" && !safe(data)) return false;
        offset = end + 4;
        if (type === "IEND") return !size && safe(bytes.subarray(offset));
      }
      return false;
    } else if (mime === "image/jpeg") {
      for (let offset = 2; offset + 1 < bytes.length;) {
        if (bytes[offset++] !== 0xff) return false;
        while (bytes[offset] === 0xff) offset++;
        const marker = bytes[offset++]!;
        if (marker === 0xd9) return safe(bytes.subarray(offset));
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
        const size = bytes.readUInt16BE(offset);
        if (size < 2 || offset + size > bytes.length) return false;
        if (!safe(bytes.subarray(offset + 2, offset + size))) return false;
        offset += size;
        if (marker === 0xda) {
          while (offset < bytes.length) {
            offset = bytes.indexOf(0xff, offset);
            if (offset < 0) return false;
            const start = offset++;
            while (bytes[offset] === 0xff) offset++;
            const next = bytes[offset++]!;
            if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) continue;
            offset = start;
            break;
          }
        }
      }
      return false;
    } else if (mime === "image/webp") {
      const end = bytes.readUInt32LE(4) + 8;
      return end <= bytes.length && webpChunks(bytes, 12, end, safe) && safe(bytes.subarray(end));
    } else if (mime === "image/gif") {
      let offset = 13 + (bytes[10]! & 0x80 ? 3 * (1 << ((bytes[10]! & 7) + 1)) : 0);
      while (offset < bytes.length) {
        const marker = bytes[offset++];
        if (marker === 0x3b) return safe(bytes.subarray(offset));
        const metadata = marker === 0x21;
        if (metadata) offset++;
        else if (marker === 0x2c) {
          const packed = bytes[offset + 8]!;
          offset += 10 + (packed & 0x80 ? 3 * (1 << ((packed & 7) + 1)) : 0);
        } else return false;
        const parts: Buffer[] = [];
        while (bytes[offset]) {
          const size = bytes[offset++]!;
          if (offset + size > bytes.length) return false;
          if (metadata) parts.push(bytes.subarray(offset, offset + size));
          offset += size;
        }
        if (offset >= bytes.length) return false;
        offset++;
        if (metadata && !safe(Buffer.concat(parts))) return false;
      }
      return false;
    }
    return true;
  } catch { return false; }
}
