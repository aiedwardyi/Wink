// A shared page brings the pages it links to behind its own end, so one room file
// holds the whole small site; a browser given all of it runs nothing of that part.
import { SHARED_PAGE_MAX } from "./linked-files.ts";

const OPEN = '<script type="application/json" data-wink-site>';
const CLOSE = "</script>";
const KEPT = /\0(\d+)\0/g;

export interface Site {
  main: Buffer;
  /** The first page's own address among the others. */
  at: string;
  pages: Map<string, string>;
  files: string[];
}

const packed = (value: unknown) => JSON.stringify(value).replaceAll("<", "\\u003c");

/** The number that stands in a page for a css, font or picture, which many pages share. */
export function keptOnce(file: string, files: Map<string, number>): string {
  if (!files.has(file)) files.set(file, files.size);
  return `\0${files.get(file)}\0`;
}

export const packedBytes = (value: unknown): number => Buffer.byteLength(packed(value)) + 1;

export const siteTail = (at: string, pages: ReadonlyMap<string, string>, files: readonly string[] = []): Buffer =>
  Buffer.from(`${OPEN}${packed({ at, files, pages: Object.fromEntries(pages) })}${CLOSE}`);

/** Null for a page that brings no others. */
export function openSite(file: Buffer): Site | null {
  if (file.subarray(-CLOSE.length).toString("latin1") !== CLOSE) return null;
  const start = file.lastIndexOf(OPEN);
  if (start < 0) return null;
  try {
    const { at, pages, files } = JSON.parse(file.toString("utf8", start + OPEN.length, file.length - CLOSE.length)) as { at: unknown; pages: object; files: unknown[] };
    // Anyone can write this part, and `..` in an address would lead to another route.
    if (typeof at !== "string" || at.split("/").some((part) => /^\.{0,2}$/.test(part))) return null;
    return { main: file.subarray(0, start), at, pages: new Map(Object.entries(pages).filter(([, page]) => typeof page === "string")), files: files.map(String) };
  } catch {
    return null;
  }
}

export function sitePage(site: Site, at: string): string | undefined {
  let bytes = 0;
  return site.pages.get(at)?.replace(KEPT, (_, n: string) => {
    const file = site.files[Number(n)] ?? "";
    // One made by hand may name a big file a million times.
    if ((bytes += file.length) > SHARED_PAGE_MAX) throw new Error("the page is too big");
    return file;
  });
}
