// A page a group shares opens where its folder isn't, so its own css, scripts,
// fonts and pictures go inside it as data URLs.
import { dirname, join, relative, sep } from "node:path";

import { assetType, mediaType, SHARED_PAGE_MAX } from "./linked-files.ts";
import { keptOnce, packedBytes, siteTail } from "./page-site.ts";

type Read = (path: string) => Promise<{ real: string; bytes: Buffer }>;
/** The data URLs the pages of one site share. */
type Made = Map<string, Promise<string | null>>;

const ATTRIBUTE = /([^\s"'>/=]+)(\s*=\s*)("[^"]*"|'[^']*'|[^\s"'>]+)/g;
const CSS_FILE = /@import\s+(?:"([^"\n]*)"|'([^'\n]*)')|url\(\s*(?:"([^"\n]*)"|'([^'\n]*)'|([^"'()\s]+))\s*\)/gi;
const MODULE = /(\bfrom\s*|\bimport\s*\(?\s*)(["'])(\.{1,2}\/[^"'\n]+)\2/g;
const MEDIA_NAME = /(["'`])([^"'`\n${}<>]+\.(?:png|jpe?g|gif|webp|svg|mp4|webm|mov|mp3|m4a|wav|woff2?|ttf|otf))\1/gi;
const SOURCE_TAGS = new Set(["img", "source", "video", "audio", "track", "input", "script", "image", "embed"]);
const SRCSET = /([^\s,]\S*?)(?=,*(?:\s|$))(\s[^,]*)?/g;
/** A script of any other type is data, and its words stay as written. */
const CODE_TYPE = /^$|^module$|(java|ecma|type)script|babel|jsx/i;
const RAW_TAGS = new Set(["script", "style", "textarea", "title"]);

async function replaceAll(text: string, pattern: RegExp, next: (match: RegExpMatchArray) => Promise<string>): Promise<string> {
  let out = "";
  let from = 0;
  for (const match of text.matchAll(pattern)) {
    out += text.slice(from, match.index) + await next(match);
    from = match.index + match[0].length;
    if (out.length > SHARED_PAGE_MAX) throw new Error("the page is too big");
  }
  return out + text.slice(from);
}

/** Each tag outside comments, with the text only its end tag closes. */
function* tags(html: string): Generator<{ name: string; start: number; end: number; bodyEnd: number }> {
  for (let start = html.indexOf("<"); start >= 0;) {
    if (html.startsWith("<!--", start)) {
      const end = html.indexOf("-->", start + 4);
      if (end < 0) return;
      start = html.indexOf("<", end + 3);
      continue;
    }
    const name = /^<([a-z][\w:-]*)/i.exec(html.slice(start, start + 40))?.[1]?.toLowerCase();
    if (!name) {
      start = html.indexOf("<", start + 1);
      continue;
    }
    let end = start + 1;
    for (let quote = ""; end < html.length; end++) {
      const at = html[end]!;
      if (quote) quote = at === quote ? "" : quote;
      else if (at === '"' || at === "'") quote = at;
      else if (at === ">") break;
    }
    if (end >= html.length) return;
    end++;
    let bodyEnd = end;
    if (RAW_TAGS.has(name)) {
      const close = new RegExp(`</${name}`, "gi");
      close.lastIndex = end;
      bodyEnd = close.exec(html)?.index ?? html.length;
    }
    yield { name, start, end, bodyEnd };
    start = html.indexOf("<", bodyEnd);
  }
}

/** The file a page or its css names beside itself. */
function beside(ref: string, from: string): string | null {
  const rel = ref.trim().replaceAll("&amp;", "&").replace(/[#?].*$/, "");
  // A scheme, a host or a root path is not a file beside the page.
  if (!rel || /^([a-z][a-z\d+.-]*:|[\\/])/i.test(rel)) return null;
  try {
    return join(dirname(from), decodeURIComponent(rel));
  } catch {
    return null;
  }
}

function linkedPages(html: string, from: string): string[] {
  return [...tags(html)].filter(({ name }) => name === "a" || name === "area").flatMap(({ start, end }) => {
    const href = [...html.slice(start, end).matchAll(ATTRIBUTE)].find((match) => match[1]!.toLowerCase() === "href")?.[3];
    const path = href && beside(href.replace(/^(["'])(.*)\1$/s, "$2"), from);
    return path && /\.html?$/i.test(path) ? [path] : [];
  });
}

/** Reading each page has its price, and a bot's answer waits for all of them: this many take about half a second. */
const SITE_PAGES = 400;

/** What goes behind `page` so its links to pages beside it open too, and theirs, nearest first, until one no longer fits. */
export async function sitePages(html: string, page: string, size: number, read: Read): Promise<Buffer> {
  const pages = new Map<string, string>();
  const files = new Map<string, number>();
  const made: Made = new Map();
  const seen = new Set([page]);
  const next = linkedPages(html, page);
  let root = dirname(page);
  let total = size + 200 + Buffer.byteLength(page);
  let kept = 0;
  for (const path of next) {
    if (pages.size === SITE_PAGES) break;
    if (seen.has(path)) continue;
    seen.add(path);
    const file = await read(path).catch(() => null);
    if (!file) continue;
    const text = file.bytes.toString("utf8");
    const slim = await selfContained(text, path, read, made, (url) => keptOnce(url, files)).catch(() => null);
    if (slim === null) break;
    total += packedBytes(path) + packedBytes(slim) + [...files.keys()].slice(kept).reduce((sum, own) => sum + own.length + 3, 0);
    if (total > SHARED_PAGE_MAX) break;
    kept = files.size;
    pages.set(path, slim);
    for (const link of linkedPages(text, path)) next.push(link);
    while (relative(root, path).startsWith("..")) root = dirname(root);
  }
  const at = (path: string) => relative(root, path).split(sep).join("/");
  return pages.size ? siteTail(at(page), new Map([...pages].map(([path, slim]) => [at(path), slim])), [...files.keys()].slice(0, kept)) : Buffer.alloc(0);
}

/** `read` refuses what may not be shared; a file it refuses keeps its plain address, which opens nothing. */
export async function selfContained(html: string, page: string, read: Read, made: Made = new Map(), put = (url: string) => url): Promise<string> {
  const open = new Set<string>();

  async function dataUrl(ref: string, from: string): Promise<string | null> {
    const path = beside(ref, from);
    if (!path) return null;
    const type = mediaType(path) ?? assetType(path);
    if (!type || /^(text\/html|application\/)/.test(type) || open.has(path)) return null;
    // A script names its pictures from the page, so pages in two folders may not share it.
    const own = type.startsWith("text/javascript") ? `${dirname(page)}\n${path}` : path;
    let url = made.get(path) ?? made.get(own);
    if (!url) made.set(own, (url = load(path, type)));
    const got = await url;
    // Only what goes into the page itself: a file inside another is packed with it.
    return got && !open.size ? put(got) : got;
  }

  async function load(path: string, type: string): Promise<string | null> {
    const file = await read(path).catch(() => null);
    if (!file) return null;
    open.add(path);
    try {
      const text = /^text\/(css|javascript)/.test(type) ? file.bytes.toString("utf8") : null;
      const names = text !== null && type.startsWith("text/javascript") && [MODULE, MEDIA_NAME].some((pattern) => text.search(pattern) >= 0);
      const own = text === null ? null : names ? await script(text, path) : type.startsWith("text/css") ? await css(text, path) : text;
      const url = `data:${type.replace(" ", "")};base64,${(own === null ? file.bytes : Buffer.from(own)).toString("base64")}`;
      if (!names) made.set(path, Promise.resolve(url));
      return url;
    } finally {
      open.delete(path);
    }
  }

  const css = (text: string, from: string) => replaceAll(text, CSS_FILE, async (match) => {
    const url = await dataUrl(match.slice(1).find((part) => part !== undefined) ?? "", from);
    return !url ? match[0] : match[0].startsWith("@") ? `@import url(${url})` : `url(${url})`;
  });

  async function script(text: string, from: string): Promise<string> {
    const linked = await replaceAll(text, MODULE, async (match) => {
      const url = await dataUrl(match[3]!, from);
      return url ? `${match[1]}${match[2]}${url}${match[2]}` : match[0];
    });
    // A script names its pictures from the page, wherever the script lies.
    return replaceAll(linked, MEDIA_NAME, async (match) => {
      const url = await dataUrl(match[2]!, page);
      return url ? match[1]! + url + match[1]! : match[0];
    });
  }

  const attributes = (tag: string, name: string) => {
    const sheet = name === "link" && /\brel\s*=\s*["']?[^"'>]*\b(stylesheet|icon)\b/i.test(tag);
    return replaceAll(tag, ATTRIBUTE, async (match) => {
      const attribute = match[1]!.toLowerCase();
      const quoted = /^["']/.test(match[3]!);
      const value = quoted ? match[3]!.slice(1, -1) : match[3]!;
      let next: string | null = null;
      if (attribute === "style") next = await css(value, page);
      else if (attribute === "srcset" && SOURCE_TAGS.has(name)) {
        next = await replaceAll(value, SRCSET, async ([, ref, size = ""]) => (await dataUrl(ref!, page) ?? ref!) + size);
      } else if (sheet ? attribute === "href" : SOURCE_TAGS.has(name) && /^(src|poster|href|xlink:href)$/.test(attribute)) next = await dataUrl(value, page);
      if (next === null || next === value) return match[0];
      const quote = match[3]!.startsWith("'") ? "'" : '"';
      return `${match[1]}${match[2]}${quote}${next}${quote}`;
    });
  };

  const runs = (tag: string) => CODE_TYPE.test([...tag.matchAll(ATTRIBUTE)].find((match) => match[1]!.toLowerCase() === "type")?.[3]!.replace(/["']/g, "").trim() ?? "");

  let out = "";
  let from = 0;
  for (const { name, start, end, bodyEnd } of tags(html)) {
    const body = html.slice(end, bodyEnd);
    const tag = html.slice(start, end);
    out += html.slice(from, start) + await attributes(tag, name)
      + (name === "style" ? await css(body, page) : name === "script" && runs(tag) ? await script(body, page) : body);
    from = bodyEnd;
    if (out.length > SHARED_PAGE_MAX) throw new Error("the page is too big");
  }
  return out + html.slice(from);
}
