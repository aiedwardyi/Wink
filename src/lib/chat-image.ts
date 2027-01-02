import type { CSSProperties, SyntheticEvent } from "react";
import { z } from "zod";

const MAX_W = 512;
const MAX_H = 384;
const MAX_SIZES = 300;
const KEY = "omb-picture-sizes";

// a wrapper needs it too: fit-content sizing ignores the image's percentage max-width
export const CHAT_IMAGE: CSSProperties = { maxHeight: MAX_H, maxWidth: `min(${MAX_W}px, 100%)` };

/** `border`: of the picture as a reply draws it, unknown until one has. */
const Size = z.object({ w: z.number().positive(), h: z.number().positive(), border: z.number().optional() });
type Size = z.infer<typeof Size>;

function savedSizes(): [string, Size][] {
  try {
    return z.array(z.tuple([z.string(), Size])).parse(JSON.parse(localStorage.getItem(KEY) ?? "[]"));
  } catch {
    return [];
  }
}

// A file on disk can change behind its address; only these never do.
const lasts = (src: string) => /^\/api\/(?:attachments|rooms|joined)\/[^?]+$/.test(src);

const sizes = new Map<string, Size>(savedSizes());
globalThis.window?.addEventListener?.("storage", (event) => {
  if (event.key === KEY) for (const [src, size] of savedSizes()) if (!sizes.has(src)) sizes.set(src, size);
});

function sizeOf(src: string | undefined): Size | undefined {
  const size = src ? sizes.get(src) : undefined;
  if (!src || !size) return undefined;
  sizes.delete(src);
  sizes.set(src, size);
  return size;
}

const box = ({ w, h }: Size, border: number, maxW: number, maxH: number) =>
  ({ width: Math.min(w, maxW - border, ((maxH - border) * w) / h) + border, aspectRatio: `auto ${w} / ${h}` });

export function chatImageBox(src: string | undefined): CSSProperties {
  const size = sizeOf(src);
  return size?.border === undefined ? CHAT_IMAGE : { ...CHAT_IMAGE, ...box(size, size.border, MAX_W, MAX_H) };
}

// The limits are the thumbnail's own max-w and max-h classes, with its button's border.
export function sentImageBox(src: string): { width?: number; aspectRatio?: string } {
  const size = sizeOf(src);
  return size ? box(size, 2, 260, 222) : {};
}

function rememberSize(src: string | null | undefined, { w, h, border }: Size) {
  if (!src || src.startsWith("data:") || !w || !h) return;
  const known = sizes.get(src);
  const size = { w, h, border: border ?? known?.border };
  sizes.delete(src);
  sizes.set(src, size);
  const oldest = sizes.keys().next().value;
  if (sizes.size > MAX_SIZES && oldest !== undefined) sizes.delete(oldest);
  if (!lasts(src) || (known?.w === w && known.h === h && known.border === size.border)) return;
  try {
    localStorage.setItem(KEY, JSON.stringify([...sizes].filter(([address]) => lasts(address))));
  } catch {}
}

export function rememberChatImage({ currentTarget: img }: SyntheticEvent<HTMLImageElement>) {
  rememberSize(img.getAttribute("src"), { w: img.naturalWidth, h: img.naturalHeight, border: img.offsetWidth - img.clientWidth });
}

/** Under the picture's own address: a retry loads it from another one. */
export function rememberSentImage(src: string, img: HTMLImageElement) {
  rememberSize(src, { w: img.naturalWidth, h: img.naturalHeight });
}

const measured = new WeakMap<Blob, Size>();

// Loads the picture without drawing it: decoding one takes 4 bytes a pixel, 190 MB for a 48-megapixel photo.
export async function measurePicture(file: Blob): Promise<void> {
  if (measured.has(file) || !globalThis.Image) return;
  const img = new Image();
  const url = URL.createObjectURL(file);
  img.src = url;
  if (!img.complete) await new Promise((resolve) => (img.onload = img.onerror = resolve));
  URL.revokeObjectURL(url);
  if (img.naturalWidth && img.naturalHeight) measured.set(file, { w: img.naturalWidth, h: img.naturalHeight });
}

export function rememberFile(src: string | null | undefined, file: Blob) {
  const size = measured.get(file);
  if (size) rememberSize(src, size);
}
