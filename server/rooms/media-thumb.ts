import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

import type { RoomFile } from "./db.ts";

const SIZE = 320;
type Port = { postMessage(value: unknown): void };
const desktop = (process as NodeJS.Process & { parentPort?: Port }).parentPort;
const pending = new Map<number, (png: Buffer | null) => void>();
let next = 0;

/** index.ts hands these on: the first listener on the desktop port gets everything that waited there, the Google sign-in too. */
export function applyMediaThumbMessage(message: unknown): boolean {
  const data = message as { type?: string; id: number; png?: Uint8Array } | null | undefined;
  if (data?.type !== "room-thumb") return false;
  pending.get(data.id)?.(data.png ? Buffer.from(data.png) : null);
  pending.delete(data.id);
  return true;
}

export async function mediaThumb(file: RoomFile, path: string): Promise<Buffer | null> {
  if (!file.type.startsWith("image/") || file.deleted) return null;
  if (desktop) return new Promise(resolve => {
    const id = ++next;
    pending.set(id, resolve);
    desktop.postMessage({ type: "room-thumb", id, path, size: SIZE });
  });
  // Standalone Node has no nativeImage. Use the canvas that ships with pdf.js.
  try {
    const require = createRequire(import.meta.url);
    const { createCanvas, loadImage } = createRequire(require.resolve("pdfjs-dist"))("@napi-rs/canvas");
    const image = await loadImage(await readFile(path));
    const { width, height } = image;
    const side = Math.min(width, height);
    const size = Math.min(side, SIZE);
    const canvas = createCanvas(size, size);
    canvas.getContext("2d").drawImage(image, Math.floor((width - side) / 2), Math.floor((height - side) / 2), side, side, 0, 0, size, size);
    return canvas.toBuffer("image/png");
  } catch {
    return null;
  }
}
