// What a picture unpacks to, by its own header: 48 KB can hold 400 million pixels, and every window that draws it pays for them.
import { open } from "node:fs/promises";

const GIF_START = 1024 ** 2;
const JPEG_PARTS = 1_000;

type Read = (at: number, length: number) => Promise<Buffer>;

async function jpeg(read: Read): Promise<number> {
  for (let at = 2, part = 0; part < JPEG_PARTS; part++) {
    const head = await read(at, 9);
    const kind = head[1]!;
    if (head[0] !== 0xff || kind === 0xda) break;
    // C4, C8 and CC are tables among the frame heads
    if (kind >= 0xc0 && kind <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(kind)) return head.readUInt16BE(5) * head.readUInt16BE(7);
    at += kind === 0xff ? 1 : 2 + head.readUInt16BE(2);
  }
  return Infinity;
}

/** The screen, or the first picture on it where that is larger: a browser makes room for it. */
function gif(bytes: Buffer): number {
  const colors = (flags: number) => (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0);
  let at = 13 + colors(bytes[10]!);
  while (bytes[at] === 0x21) {
    for (at += 2; bytes[at]; at += bytes[at]! + 1);
    at++;
  }
  if (bytes[at] !== 0x2c) return Infinity;
  const side = (screen: number, from: number) => Math.max(bytes.readUInt16LE(screen), bytes.readUInt16LE(at + from) + bytes.readUInt16LE(at + from + 4));
  return side(6, 1) * side(8, 3);
}

function webp(head: Buffer): number {
  const kind = head.toString("latin1", 12, 16);
  if (kind === "VP8 ") return (head.readUInt16LE(26) & 0x3fff) * (head.readUInt16LE(28) & 0x3fff);
  if (kind === "VP8X") return (head.readUIntLE(24, 3) + 1) * (head.readUIntLE(27, 3) + 1);
  const sides = head.readUInt32LE(21);
  return kind === "VP8L" ? ((sides & 0x3fff) + 1) * (((sides >> 14) & 0x3fff) + 1) : Infinity;
}

/** Infinity when the header does not say. */
export async function picturePixels(path: string, type: string): Promise<number> {
  const file = await open(path, "r");
  const read = async (at: number, length: number) => {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, at);
    return buffer.subarray(0, bytesRead);
  };
  try {
    if (type === "image/jpeg") return await jpeg(read);
    if (type === "image/gif") return gif(await read(0, GIF_START));
    const head = await read(0, 30);
    return type === "image/webp" ? webp(head) : head.readUInt32BE(16) * head.readUInt32BE(20);
  } catch (error) {
    // the header ends before it says
    if (error instanceof RangeError) return Infinity;
    throw error;
  } finally {
    await file.close();
  }
}
