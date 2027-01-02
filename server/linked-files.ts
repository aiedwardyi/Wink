// Linked media and pages may leave the bot's output roots, excluding private and system folders; in the owner's own chat any linked file may.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, createReadStream, existsSync, fstatSync, openSync, readdirSync, readFileSync, realpathSync, statSync, type Dirent } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { basename, dirname, isAbsolute, join, parse, relative } from "node:path";
import { pipeline } from "node:stream";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

import { cardFile } from "../shared/file-cards.ts";
import { fileHref, linkNames, withoutLine } from "../shared/markdown-file-target.ts";
import { markdownPictureTargets, spacedLinks } from "../shared/markdown-pictures.ts";
import { webhookWork } from "../shared/open-question.ts";
import { fromTeammate } from "../shared/room-routing.ts";
import { windowsPathLinks } from "../shared/windows-path-links.ts";
import { remarkWebLinks } from "../src/lib/web-links.ts";
import { byteRange } from "./byte-range.ts";
import { steadyNow } from "../shared/steady-time.ts";
import { afterDoctype, PAGE_KIT_MAX, withPageKit } from "./page-kit.ts";
import { openSite, sitePage } from "./page-site.ts";
import { asksStream, fileMark, streamFile } from "./file-watch.ts";
import { apiRequestAuthorized } from "./remote-access.ts";
import { roomTaskThreads } from "./rooms/joined.ts";
import { secretName } from "./secret-files.ts";
import { waitingSends } from "./steer-queue.ts";

const MEDIA = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  m4v: "video/mp4",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  ogg: "audio/ogg",
  aac: "audio/aac",
  flac: "audio/flac",
  pdf: "application/pdf",
} as const;

type MediaExt = keyof typeof MEDIA;

function isMediaExt(value: string): value is MediaExt {
  return Object.hasOwn(MEDIA, value);
}

const WINDOWS_PATH = /^[a-zA-Z]:[\\/]/;
const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const DEVICE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const GRANT_KEY = randomBytes(32);
const GRANT_MS = 60 * 60_000;
const FOLDER_FILES = 200;
const SYSTEM_NAMES = new Set(["desktop.ini", "thumbs.db"]);

export interface LinkedMessage {
  id: string;
  at?: number;
  replyTurnId?: string;
  role?: string;
  text?: string;
  /** Files its tool call wrote: Wink opens a first app that no line links yet. */
  wrote?: readonly string[];
  fromBotId?: string;
  /** Who a shared group's line is by; its link opens nothing here when that is not this PC. */
  author?: { kind: string; owner?: string };
  /** Its text came from outside, so a file it names as attached is not one. */
  webhook?: true;
}

/** What another PC of the owner asks with: its own grant for a page, the row whose link was tapped, and that link as written. */
export interface PeerAsk {
  grant: string;
  row: string;
  link: string;
}

/** Who asks for a link. Only Wink's own window on this PC may ask another PC, for itself and the pages it opened, and a signed-in phone for a folder's list. */
export type LinkAsker =
  | { from: "app" }
  | { from: "phone"; id: string }
  /** A phone still on the shared key from before phones had ids. */
  | { from: "old-phone" }
  /** Nobody signed in: a page's own files come on its grant alone. */
  | { from: "page" }
  /** Another PC of the owner, which checks its own grant. */
  | { from: "pc"; ask: PeerAsk };

/** `remote` is a sign-in over the Tailscale link; one without a phone is the old shared key. */
export function linkAsker(bearerOk: boolean, phone: { id: string } | null, remote: { phone: { id: string } | null } | null): LinkAsker {
  const signedIn = phone ?? remote?.phone;
  if (signedIn) return { from: "phone", id: signedIn.id };
  if (remote) return { from: "old-phone" };
  return { from: bearerOk ? "app" : "page" };
}

export interface ServeLinkedFileOptions {
  bearerOk: boolean;
  remoteKey: string | undefined;
  /** A valid phone session on a relay request; see requestCredentials. */
  phoneSession?: boolean;
  who: LinkAsker;
  threadId: string;
  /** Every message that may link `target`; more is fine, the text is checked here. */
  messages(target: string): Iterable<LinkedMessage>;
  duoGame?: string;
  deviceId: string;
  writerDeviceId(messageId: string): string | null;
  rootsFor(message: LinkedMessage): readonly string[];
  /** The owner's own chat, where any file a bot links or its person attached opens; a room's turns can come from other people's text, so it keeps the folder limit. */
  own?: boolean;
  /** Not even media opens outside the roots: a shared group's current chat. */
  inFolders?: boolean;
  /** Answers from the PC a tap named, passing on only a `redirect` it allows; false when that PC refused, null when it said nothing. */
  elsewhere?(deviceId: string, ask: PeerAsk, redirect: (to: string) => boolean): Promise<boolean | null>;
}

/** A room turn, hosted or joined, keeps the folder limit; `live` loses joined rooms on a restart, so their saved threads count too. */
export function ownChat(threadId: string, hosted: boolean, live: ReadonlySet<string>): boolean {
  return !hosted && !live.has(threadId) && !roomTaskThreads().has(threadId);
}

interface LinkedFolderFile {
  name: string;
  path: string;
  size: number;
  modified: number;
}

/** A link nothing answers, in words: a page's own frame or a tab shows what comes back to a person. */
export function sendMissing(res: ServerResponse): void {
  const ko = /^ko\b/i.test(header(res.req.headers["accept-language"]) ?? "");
  const [title, text] = ko
    ? ["이 링크는 여기서 열리지 않아요", "연결된 파일이 공유되지 않았거나 더 이상 없어요. 전에 열렸다면 이 페이지를 새로고침하세요."]
    : ["This link doesn't open here", "The file it goes to wasn't shared, or it's gone. If it opened before, reload this page."];
  res.writeHead(404, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'" });
  res.end(`<!doctype html><html lang="${ko ? "ko" : "en"}"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><style>:root{color-scheme:light dark}body{max-width:32em;margin:18vh auto;padding:0 24px;font:15px/1.6 system-ui,sans-serif;text-align:center;word-break:keep-all}h1{font-size:18px}</style><h1>${title}</h1><p>${text}</p></html>`);
}

export function sendJson(res: ServerResponse, status: number, body: { error: string; deviceId?: string; reason?: "outside"; silent?: boolean; row?: string } | { files: LinkedFolderFile[]; more: number }): void {
  if (status === 404 && /^(iframe|document)$/.test(header(res.req.headers["sec-fetch-dest"]) ?? "")) return sendMissing(res);
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(data),
    "cache-control": "private, no-store",
  });
  res.end(data);
}

function header(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function mediaType(filePath: string): (typeof MEDIA)[MediaExt] | null {
  const name = basename(filePath);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return null;
  const ext = name.slice(dot + 1).toLowerCase();
  return isMediaExt(ext) ? MEDIA[ext] : null;
}

function absolutePath(value: string): string | null {
  if (value.startsWith("/") && WINDOWS_PATH.test(value.slice(1))) return value.slice(1);
  if (value.startsWith("/") || WINDOWS_PATH.test(value)) return value;
  return null;
}

function decodeHref(href: string): string {
  try {
    return decodeURIComponent(href);
  } catch {
    return href;
  }
}

function localFilePath(href: string): string | null {
  href = fileHref(href);
  if (/^file:\/\//i.test(href)) {
    try {
      return absolutePath(decodeURIComponent(new URL(href).pathname));
    } catch {
      return null;
    }
  }
  return absolutePath(decodeHref(href));
}

function resolveRelativePath(href: string, base: string): string | null {
  const root = absolutePath(base);
  if (!root || /^[#?]/.test(href)) return null;
  const rel = decodeHref(fileHref(href));
  const win = WINDOWS_PATH.test(root);
  const drive = win ? `${root.slice(0, 2)}\\` : "/";
  const parts = root.slice(win ? 3 : 1).split(/[\\/]+/).filter(Boolean);
  const depth = parts.length;
  for (const seg of rel.split(/[\\/]+/)) {
    if (seg === "..") {
      if (parts.length === depth) return null;
      parts.pop();
    } else if (seg && seg !== ".") parts.push(seg);
  }
  return drive + parts.join(win ? "\\" : "/");
}

/** `pages`: the links a chat shows, bare addresses too, and no pictures. */
export function linkUrls(text: string, pages = false): string[] {
  let tree: ReturnType<typeof fromMarkdown>;
  try {
    tree = fromMarkdown(spacedLinks(text), {
      extensions: [gfm()],
      mdastExtensions: [gfmFromMarkdown(), windowsPathLinks],
    });
  } catch {
    return [];
  }
  if (pages) remarkWebLinks()(tree, { value: text });
  const defs = new Map<string, string>();
  const urls: string[] = [];
  const refs: string[] = [];
  const walk = (node: typeof tree | (typeof tree)["children"][number]) => {
    if (node.type === "code" || node.type === "inlineCode" || (pages && /^image/.test(node.type))) return;
    if (node.type === "definition") defs.set(node.identifier, node.url);
    else if (node.type === "link" || node.type === "image") urls.push(node.url);
    else if (node.type === "linkReference" || node.type === "imageReference") refs.push(node.identifier);
    if ("children" in node) for (const child of node.children) walk(child);
  };
  walk(tree);
  for (const id of refs) {
    const url = defs.get(id);
    if (url) urls.push(url);
  }
  return urls;
}

function destPaths(dest: string, roots: readonly string[]): string[] {
  const local = localFilePath(dest);
  if (local) return [local];
  return SCHEME.test(withoutLine(dest)) ? [] : roots.flatMap((root) => resolveRelativePath(dest, root) ?? []);
}

/** Every path the link may mean here, the one its chat asks for first. */
const allPaths = (dest: string, roots: readonly string[]) => linkNames(dest).flatMap((name) => destPaths(name, roots));

/** Where each link in `text` may lie on this PC, by the href its transcript shows. */
export function linkPaths(text: string, roots: readonly string[]): Map<string, string[]> {
  return new Map(markdownPictureTargets(text).map(({ href }) => [href, allPaths(href, roots)] as const).filter(([, paths]) => paths.length));
}

function nameForms(filePath: string): string[] {
  const name = filePath.split(/[\\/]/).pop() ?? "";
  return name ? [...new Set([name, encodeURI(name), encodeURIComponent(name)])] : [];
}

// A bot may escape only the spaces of a Korean name, which is none of nameForms.
function decodedRuns(text: string): string {
  return text.includes("%") ? text.replace(/(?:%[0-9a-f]{2})+/gi, decodeHref) : text;
}

const ENTITY: Record<string, string> = { quot: "\"", lt: "<", gt: ">", amp: "&" };

function attachedFiles(text: string): string[] {
  return [...text.matchAll(/<attached-file\s+path="([^"]*)"/g)].map(([, path]) =>
    path!.replace(/&(?:#(\d+)|(\w+));/g, (entity, code?: string, name?: string) => (code ? String.fromCharCode(Number(code)) : ENTITY[name!] ?? entity)));
}

function contentDisposition(name: string, attachment: boolean): string {
  const fallback = name.replace(/[^\x20-\x7E]/g, "_").replaceAll("\\", "_").replaceAll("\"", "") || "file";
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${attachment ? "attachment" : "inline"}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

function samePath(a: string, b: string): boolean {
  const slash = (value: string) => value.replaceAll("\\", "/");
  const left = slash(a);
  const right = slash(b);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function insideRoot(real: string, roots: readonly string[]): boolean {
  return roots.some((root) => {
    if (/^[\\/]{2}/.test(root)) return false;
    try {
      const from = relative(realpathSync.native(root), real);
      return from !== "" && !from.startsWith("..") && !isAbsolute(from);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) console.warn("linked file: root check failed", root, error);
      return false;
    }
  });
}

function outsideMedia(real: string): boolean {
  if (!(mediaType(real) || cardFile(real) || /\.html?$/i.test(real)) || /^[\\/]{2}/.test(real)) return false;
  const normalized = real.replaceAll("\\", "/").toLowerCase();
  if (normalized.split("/").some((part) => part.startsWith(".") || part === "appdata")) return false;
  return !systemFolder(real);
}

/** A project's own file, checked by its caller to lie in `root`: a picture or PDF as itself, anything else as text. */
export async function sendProjectFile(req: IncomingMessage, res: ServerResponse, real: string, root: string): Promise<void> {
  const info = await stat(real);
  if (!info.isFile()) throw Object.assign(new Error("not served"), { status: 404 });
  if (res.destroyed) return;
  if (asksStream(req.headers.accept)) return streamFile(res, real, root);
  const media = mediaType(real);
  res.writeHead(200, {
    "content-type": media === "application/pdf" || media?.startsWith("image/") ? media : "text/plain; charset=utf-8",
    "content-length": info.size, "x-file-mark": fileMark(info), "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "sandbox",
  });
  // A bare pipe keeps the file open once the viewer leaves.
  pipeline(createReadStream(real), res, (error) => { if (error) res.destroy(); });
}

function systemFolder(real: string): boolean {
  const normalized = real.replaceAll("\\", "/").toLowerCase();
  const system = [
    process.env.WINDIR, process.env.SystemRoot, process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.ProgramData,
    ...["Windows", "Program Files", "Program Files (x86)", "ProgramData"].map((folder) => join(parse(real).root, folder)),
  ];
  return system.some((root) => {
    if (!root) return false;
    let canonical = root;
    try { canonical = realpathSync.native(root); } catch { /* folder may not exist */ }
    const prefix = canonical.replaceAll("\\", "/").toLowerCase().replace(/\/+$/, "");
    return normalized === prefix || normalized.startsWith(`${prefix}/`);
  });
}

function listable(name: string): boolean {
  return name !== "" && !name.startsWith(".") && !name.startsWith("~$") && !SYSTEM_NAMES.has(name.toLowerCase());
}

/** On Windows a colon after the drive letter names a hidden part of a file, so no such file is there. */
function realPath(path: string): string {
  if (process.platform === "win32" && path.includes(":", 2)) throw Object.assign(new Error("no such file"), { code: "ENOENT" });
  return realpathSync.native(path);
}

/** The real path of a linked folder inside one of its message's roots, or null. */
function folderGrant(folder: string, roots: readonly string[]): string | null {
  try {
    const real = realPath(folder);
    const root = roots.find((root) => insideRoot(real, [root]));
    if (!root || !statSync(real).isDirectory() || systemFolder(real)) return null;
    // A root may be a whole home folder, whose dot folders and AppData stay private.
    const from = relative(realpathSync.native(root), real).split(/[\\/]/);
    return from.some((part) => part.startsWith(".") || part.toLowerCase() === "appdata") ? null : real;
  } catch {
    return null;
  }
}

interface LinkingRow {
  id: string;
  by?: string;
  roots: readonly string[];
  link: string;
}

const parsedLinks = new WeakMap<LinkedMessage, { text: string; urls: string[] }>();

function messageLinks(message: LinkedMessage, text: string): string[] {
  const saved = parsedLinks.get(message);
  if (saved?.text === text) return saved.urls;
  const urls = linkUrls(text);
  parsedLinks.set(message, { text, urls });
  return urls;
}

interface LinkCandidate {
  id: string;
  match(): LinkingRow | undefined;
}

function linkCandidates(options: ServeLinkedFileOptions, target: string, folder = false): LinkCandidate[] {
  const forms = nameForms(target);
  const rows: LinkCandidate[] = [];
  const peer = peerAsk(options);
  // Wink opens the game before the first bot can link it.
  if (options.own && !peer && !folder && options.duoGame === target) {
    rows.push({ id: options.threadId, match: () => ({ id: options.threadId, roots: [dirname(target)], link: target }) });
  }
  const attached = !folder && (options.own || mediaType(target)?.startsWith("image/"));
  for (const message of options.messages(target)) {
    if (fromTeammate(message.author) || (peer && message.id !== peer.row)) continue;
    // A picture the user attached by path shows on its own file chip.
    if (attached && message.role === "user" && !webhookWork(message) && attachedFiles(message.text ?? "").some((path) => samePath(path, target))) {
      rows.push({ id: message.id, match: () => ({ id: message.id, roots: [], link: "" }) });
      continue;
    }
    if (message.role !== undefined && message.role !== "bot") continue;
    if (options.own && !peer && !folder && message.wrote?.some((path) => samePath(path, target))) {
      rows.push({ id: message.id, match: () => ({ id: message.id, roots: options.rootsFor(message), link: target }) });
      continue;
    }
    const text = message.text ?? "";
    // Parsing every message of a long chat took seconds; only a message naming the file can link it.
    if (!forms.some((form) => text.includes(form)) && !(forms[0] && decodedRuns(text).includes(forms[0]))) continue;
    rows.push({ id: message.id, match: () => {
      const roots = options.rootsFor(message);
      const link = messageLinks(message, text).find((dest) => destPaths(dest, roots).some((path) => samePath(folder ? path.replace(/[\\/]+$/, "") : path, target)));
      return link === undefined ? undefined : { id: message.id, by: message.fromBotId, roots, link };
    } });
  }
  return rows;
}

const matches = (rows: LinkCandidate[]) => rows.flatMap((row) => row.match() ?? []);

/** The file here that the same link means when the asked one is not: another reading of it, or of the folder that file lies in. */
function otherReading(asked: string, rows: LinkCandidate[], inFolder: boolean): { path: string; real: string } | undefined {
  let hit: LinkingRow | undefined;
  for (const row of rows) if ((hit = row.match())) break;
  const paths = hit ? allPaths(hit.link, hit.roots) : [];
  for (const path of inFolder ? paths.flatMap((path) => [join(path, basename(asked)), withoutLine(join(path, basename(asked)))]) : paths) {
    if (/^[\\/]{2}/.test(path)) continue;
    try {
      const real = realPath(path);
      if (statSync(real).isFile()) return { path, real };
    } catch { /* not this one */ }
  }
}

/** Where a page another PC has was opened here, by its grant: its parts come from there too. */
const away = new Map<string, { deviceId: string; row: string | null }>();

const peerAsk = ({ who }: ServeLinkedFileOptions) => who.from === "pc" ? who.ask : undefined;

/** The PC a tap in the app named, or the one a page the app opened came from. A page inside the app taps nothing. */
function otherPc(req: IncomingMessage, { elsewhere, who }: ServeLinkedFileOptions, url: URL, key = ""): string | null | undefined {
  if (!elsewhere) return undefined;
  if (key) return who.from === "app" || who.from === "page" ? away.get(key)?.deviceId : undefined;
  return who.from === "app" && !framed(req) ? url.searchParams.get("elsewhere") : undefined;
}

/** Answers from `deviceId`, the PC a tap named, else with the 404 that names it. */
function sendElsewhere(res: ServerResponse, options: ServeLinkedFileOptions, hits: LinkingRow[], deviceId: string, url: URL, asked: string, key = ""): void {
  const row = key ? away.get(key)?.row ?? null : url.searchParams.get("row");
  const theirs = deviceId === options.deviceId ? [] : hits.filter(({ id }) => options.writerDeviceId(id) === deviceId);
  const hit = theirs.find(({ id }) => id === row) ?? theirs[0];
  const missing = (sent?: boolean | null) => sendJson(res, 404, hit ? { error: "not found", deviceId, silent: sent === null || undefined } : { error: "not found" });
  if (!hit) return missing();
  const mine = key || grant(options.threadId, asked, PC_HOLDER);
  if (!key) away.set(mine, { deviceId, row });
  const page = `/api/threads/${encodeURIComponent(options.threadId)}/linked-file/${encodeURIComponent(asked)}/${mine}/`;
  const outside = key && URL.parse(url.searchParams.get("wink-to") ?? "")?.href;
  const redirect = (to: string) => key ? to === outside : to.startsWith(page) && URL.parse(to, url)?.pathname === to;
  void options.elsewhere!(deviceId, { grant: mine, row: hit.id, link: hit.link }, redirect).then((sent) => { if (!sent) missing(sent); }, () => missing());
}

/** The path here of what another PC asks for: it read a relative link from its own bot folders. */
function ownPath(options: ServeLinkedFileOptions, asked: string): string {
  const { link, row } = peerAsk(options) ?? {};
  if (!link || localFilePath(link)) return asked;
  const name = asked.split(/[\\/]/).pop()!;
  for (const root of [...options.messages(asked)].filter((message) => message.id === row).flatMap((message) => options.rootsFor(message))) {
    const [path] = destPaths(link, [root]);
    if (!path) continue;
    const inside = path.split(/[\\/]/).pop() !== name;
    const at = (one: string) => inside ? join(one, name) : one;
    if (allPaths(link, [root]).some((one) => existsSync(at(one)) || existsSync(withoutLine(at(one))))) return at(path);
  }
  return asked;
}

function sendFile(req: IncomingMessage, res: ServerResponse, filePath: string, size: number, mime: string, attachment = false, scope?: string, body?: Buffer, name = basename(filePath)): void {
  // A viewer closed by now has no one left to answer, and a pipe to it would throw.
  if (res.destroyed) return;
  // The size, the range and the bytes come from one open file: a bot may write a new one between two reads.
  let fd: number | undefined;
  try {
    if (!body) {
      try {
        fd = openSync(filePath, "r");
        const stat = fstatSync(fd);
        size = stat.size;
        res.setHeader("etag", `"${Math.round(stat.mtimeMs)}-${size}"`);
      } catch {
        res.removeHeader("x-file-mark");
        return sendJson(res, 404, { error: "not found" });
      }
    }
    const unchanged = [undefined, res.getHeader("etag")].includes(header(req.headers["if-range"]));
    const range = unchanged ? byteRange(header(req.headers.range), size) : "all";
    if (range === "bad") {
      res.writeHead(416, { "content-range": `bytes */${size}`, "accept-ranges": "bytes" });
      res.end();
      return;
    }
    const start = range === "all" ? 0 : range.start;
    const end = range === "all" ? size - 1 : range.end;
    const status = range === "all" ? 200 : 206;
    const shared: OutgoingHttpHeaders = {
      "content-type": mime,
      "content-length": String(end - start + 1),
      "accept-ranges": "bytes",
      "cache-control": "private",
      "x-content-type-options": "nosniff",
      "content-disposition": contentDisposition(name, attachment),
    };
    if (body) shared["x-page-kit"] = "1";
    if (scope && mime === "text/html; charset=utf-8") shared["content-security-policy"] = htmlPolicy(req, scope);
    else if (scope || mime === "image/svg+xml") {
      shared["content-security-policy"] = "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:";
      // Fonts and module scripts load in CORS mode from the page's opaque origin.
      if (scope) shared["access-control-allow-origin"] = "*";
    }
    res.writeHead(status, status === 206 ? { ...shared, "content-range": `bytes ${start}-${end}/${size}` } : shared);
    if (size === 0 || body) {
      res.end(body?.subarray(start, end + 1));
      return;
    }
    // An unread 'error' from the file stream is uncaught and kills the utility process.
    pipeline(createReadStream(filePath, { fd, start, end }), res, (error) => {
      if (error) res.destroy();
    });
    fd = undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Who a page's grant was minted for: this PC, or the id of the phone that opened it. */
export const PC_HOLDER = "pc";

function grant(threadId: string, filePath: string, holder: string, expires = steadyNow() + GRANT_MS): string {
  return `${expires.toString(36)}.${holder}.${createHmac("sha256", GRANT_KEY).update(`${threadId}\n${filePath}\n${holder}\n${expires}`).digest("base64url")}`;
}

function grantValid(threadId: string, filePath: string, value: string, renewing = false): boolean {
  const [stamp = "", holder = ""] = value.split(".");
  const expires = Number.parseInt(stamp, 36);
  if (!(renewing || Math.max(expires, renewed.get(value) ?? 0) > steadyNow()) || ended.has(value) || !/^[\w-]{1,64}$/.test(holder)) return false;
  const got = Buffer.from(value);
  const want = Buffer.from(grant(threadId, filePath, holder, expires));
  return got.length === want.length && timingSafeEqual(got, want);
}

/** Addresses an open pane asked to keep, and until when. */
const renewed = new Map<string, number>();
/** Closed for good: an address can be renewed long after its own hour, so none of these is forgotten. */
const ended = new Set<string>();
function endGrant(value: string): void {
  renewed.delete(value);
  away.delete(value);
  ended.add(value);
}

/** An open pane asks for one more hour for its page's address, also after a night asleep: who may ask may get a new one anyway. True when it answered. */
function renewGrant(req: IncomingMessage, res: ServerResponse, id: string, path: string, holder: string): boolean {
  const key = header(req.headers["x-page-grant"]);
  if (!key) return false;
  if (key.split(".")[1] !== holder || !grantValid(id, path, key, true)) {
    sendJson(res, 404, { error: "not found" });
    return true;
  }
  for (const [old, until] of renewed) if (!(until > steadyNow())) renewed.delete(old);
  renewed.set(key, steadyNow() + GRANT_MS);
  res.writeHead(204, { "cache-control": "no-store" });
  res.end();
  return true;
}

const pageWord = (key: string) => createHmac("sha256", GRANT_KEY).update(`word\n${key}`).digest("base64url");

const framed = (req: IncomingMessage) => header(req.headers["sec-fetch-dest"]) === "iframe";

// The frame cannot leave Wink, so a tapped link to another site goes to the window around it, which opens it outside. A link that climbs out of `root`, the page's own address, would reach Wink's, and one for a new tab opens nothing in the frame.
// Escape goes to that window too, once the page had its turn and left it: an open dialog or popover of the page takes its own.
// A press or a key is told too, before the page can stop it; a finger that only scrolls ends in pointercancel.
// How far down it stands is told as well, and a newer version gets that as its frame's `name`; it goes there after the page's own load listeners, which may draw it.
// Only this script and the window around it know `word`: strict, and in a block, so nothing the page puts in its way can read it or call the listener itself.
const pageLinks = (root: string, word: string) => `<script>"use strict";document.currentScript.remove();{const up=parent,word="${word}",later=setTimeout,at=parseFloat(name)||0,down=new Set,tell=y=>up.postMessage({winkAt:y,word},"*");let kept=false;name="";tell(at);addEventListener("scroll",()=>tell(scrollY),true);if(at)addEventListener("DOMContentLoaded",()=>addEventListener("load",()=>{scrollTo({top:at,behavior:"instant"});tell(scrollY)}));addEventListener("keydown",e=>{if(e.key==="Escape"&&e.isTrusted&&!e.repeat&&!e.isComposing&&e.keyCode!==229&&!document.querySelector(":is(:modal,:popover-open:not([popover=manual i]))"))later(()=>{if(!e.defaultPrevented)up.postMessage({winkEscape:true,word},"*")})});for(const press of ["pointerdown","pointercancel","pointerup","dragstart","keydown","input"])addEventListener(press,e=>{if(!e.isTrusted)return;if(press==="pointerdown")down.add(e.pointerId);else{down.delete(e.pointerId);kept||=press!=="pointercancel"}up.postMessage({winkPressed:kept||down.size>0,word},"*")},true);addEventListener("click",e=>{const a=e.composedPath().find(n=>n.matches?.("a,area")&&n.href);if(!a||e.defaultPrevented)return;const u=new URL(a.href.baseVal??a.href,document.baseURI),r=${JSON.stringify(root)};if(!/^https?:$/.test(u.protocol))return;if(u.host!==new URL(document.baseURI).host){e.preventDefault();if(e.isTrusted)up.postMessage({winkLink:u.href,word},"*")}else if(!u.pathname.startsWith(r)||a.target){e.preventDefault();location.href=u.pathname.startsWith(r)?u.href:r+"-"}})}</script>`;
const TAB_LINKS = `const {word}=document.currentScript.dataset;onmessage=e=>{if(e.source===frames[0]&&e.data?.winkLink&&e.data.word===word&&navigator.userActivation?.isActive!==false)open(location.pathname+"?wink-to="+encodeURIComponent(e.data.winkLink),"_blank","noopener,noreferrer")}`;
const TAB_POLICY = `default-src 'none'; frame-src 'self'; style-src 'unsafe-inline'; script-src 'sha256-${createHash("sha256").update(TAB_LINKS).digest("base64")}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

function writtenLink(page: string, href: string): boolean {
  return [...page.matchAll(/https?:\/\/[^\s"'<>]+/gi)].some(([link]) => URL.parse(link.replaceAll("&amp;", "&"))?.href === href);
}

/** A closed pane ends its page's address, also one whose hour is over. True when it answered. */
function endPage(res: ServerResponse, url: URL, key: string, genuine: boolean): boolean {
  if (!url.searchParams.has("wink-end") || !genuine) return false;
  endGrant(key);
  res.writeHead(204, { "cache-control": "no-store" });
  res.end();
  return true;
}

/** What a page's address does besides showing the page. True when it answered. */
function pageErrand(req: IncomingMessage, res: ServerResponse, url: URL, key: string, name: string, read: () => string): boolean {
  const to = URL.parse(url.searchParams.get("wink-to") ?? "");
  if (to && /^https?:$/.test(to.protocol)) {
    // A link its script made may carry the page's address, so that address stops first.
    if (!writtenLink(read(), to.href)) endGrant(key);
    res.writeHead(302, { location: to.href, "cache-control": "no-store", "referrer-policy": "no-referrer" });
    res.end();
    return true;
  }
  // A phone's address works from anywhere, and nothing holds a bare tab, so Wink's own page frames it there.
  if (header(req.headers["sec-fetch-dest"]) !== "document" || key.split(".")[1] === PC_HOLDER) {
    if (!framed(req)) {
      res.setHeader("x-page-word", pageWord(key));
      res.setHeader("x-page-grant", key);
    }
    return false;
  }
  const text = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "content-security-policy": TAB_POLICY });
  res.end(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>${text(name)}</title><style>html,body,iframe{display:block;width:100%;height:100%;margin:0;border:0}</style><iframe sandbox="allow-scripts" src="${text(url.pathname + url.search)}"></iframe><script data-word="${pageWord(key)}">${TAB_LINKS}</script>`);
  return true;
}

const SHARED_PAGE = /^\/api\/(?:joined\/)?rooms\/([\w-]+)\/files\/([A-Za-z0-9_-]{24})\/page\/([^/]+)(?:\/(.*))?$/;
/** A shared page carries its own files, so it grew past what the page kit reads elsewhere. */
export const SHARED_PAGE_MAX = 32 * 1024 * 1024;

/** A room's copy of a page: signed in to `…/page`, then on its grant alone like any linked page. A drawing opens there too, since a room file's own address sends it as plain text. */
export async function serveSharedPage(req: IncomingMessage, res: ServerResponse, roomId: string, file: { id: string; name: string; bytes: number }, blob: string, holder = PC_HOLDER): Promise<void> {
  if (/\.svg$/i.test(file.name)) return sendFile(req, res, blob, file.bytes, "image/svg+xml", false, "data:", undefined, file.name);
  if (!/\.html?$/i.test(file.name)) return sendJson(res, 404, { error: "not found" });
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const [, , , key, rest = ""] = SHARED_PAGE.exec(url.pathname) ?? [];
  if (key && endPage(res, url, key, grantValid(roomId, file.id, key, true))) return;
  if (key && !grantValid(roomId, file.id, key)) return sendJson(res, 404, { error: "not found" });
  if (!key && renewGrant(req, res, roomId, file.id, holder)) return;
  const whole = file.bytes <= SHARED_PAGE_MAX ? await readFile(blob) : null;
  const site = whole && openSite(whole);
  const main = site?.at ?? file.name;
  if (!key) {
    res.writeHead(302, { location: `${url.pathname}/${grant(roomId, file.id, holder)}/${main.split("/").map(encodeURIComponent).join("/")}`, "cache-control": "private, no-store" });
    res.end();
    return;
  }
  if (pageErrand(req, res, url, key, file.name, () => [site?.main ?? whole ?? "", ...(site?.pages.values() ?? [])].join("\n"))) return;
  const at = decodeHref(rest);
  const own = !at || at === main;
  const other = own || !site ? undefined : sitePage(site, at);
  if (!own && other === undefined) return sendJson(res, 404, { error: "not found" });
  const page = other === undefined ? site?.main ?? whole : Buffer.from(other);
  // The first page, never one it links to, may ask for the page kit.
  let shown = (own && page && withPageKit(page, url.searchParams)) || (site ? page : null);
  if (page && framed(req)) shown = afterDoctype(shown ?? page, pageLinks(url.pathname.slice(0, url.pathname.lastIndexOf(`/${key}`) + key.length + 1) + "/", pageWord(key)));
  sendFile(req, res, blob, shown?.length ?? file.bytes, "text/html; charset=utf-8", false, "data:", shown ?? undefined, own ? file.name : basename(at));
}

/** `path` must be the parsed pathname the router matches, so `..` cannot carry a grant to another route. `holds` says whether the grant's holder may use it here. */
export function linkedFileGrant(method: string | undefined, path: string, holds: (holder: string) => boolean): boolean {
  const match = /^\/api\/threads\/([\w-]+)\/linked-file\/([^/]+)\/([^/]+)\//.exec(path) ?? SHARED_PAGE.exec(path);
  if (method !== "GET" || !match) return false;
  try {
    const [, holder = ""] = match[3]!.split(".");
    return grantValid(match[1]!, decodeURIComponent(match[2]!), match[3]!) && holds(holder);
  } catch {
    return false;
  }
}

export function serveLinkedFile(req: IncomingMessage, res: ServerResponse, options: ServeLinkedFileOptions): void {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const prefix = `/api/threads/${encodeURIComponent(options.threadId)}/linked-file/`;
  const scoped = url.pathname.startsWith(prefix);
  if (!scoped && !options.phoneSession && !apiRequestAuthorized(options.bearerOk, header(req.headers.cookie), options.remoteKey, url.pathname)) {
    sendJson(res, 401, { error: "unauthorized" });
    return;
  }
  let requested = url.searchParams.get("path") ?? "";
  if (!scoped && renewGrant(req, res, options.threadId, requested, options.who.from === "phone" ? options.who.id : PC_HOLDER)) return;
  const peer = peerAsk(options);
  let key = "";
  let asset = "";
  if (scoped) {
    try {
      const parts = (req.url ?? "").split("?")[0]!.slice(prefix.length).split("/");
      requested = decodeURIComponent(parts.shift() ?? "");
      key = parts.shift() ?? "";
      asset = parts.map(decodeURIComponent).join("/");
      if (key && endPage(res, url, key, peer ? key === peer.grant : grantValid(options.threadId, requested, key, true))) return;
      if (!key || !(peer ? key === peer.grant && !ended.has(key) : grantValid(options.threadId, requested, key)) || asset.split(/[\\/]/).some((part) => part.startsWith(".")) ||
          /[\\:\0]/.test(asset) || asset.startsWith("/") || (asset !== "" && !asset.endsWith("/") && !(mediaType(asset) ?? assetType(asset)))) {
        sendJson(res, 404, { error: "not found" });
        return;
      }
    } catch {
      sendJson(res, 404, { error: "not found" });
      return;
    }
  }
  // UNC and device paths can block realpath on a network share.
  if (!requested || /^[\\/]{2}/.test(requested) || requested.startsWith("\\\\?\\") || requested.startsWith("\\\\.\\")) {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  const asked = requested;
  requested = ownPath(options, asked);
  let rows = linkCandidates(options, requested);
  let linked = rows.some((row) => row.match());
  // A file directly inside a linked folder counts as linked.
  const folder = linked || !listable(basename(requested)) ? "" : dirname(requested);
  if (folder) {
    rows = linkCandidates(options, folder, true);
    linked = rows.some((row) => row.match());
  }
  if (!linked) {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  const from = otherPc(req, options, url, key);
  if (from) return sendElsewhere(res, options, matches(rows), from, url, asked, key);
  const named = requested;
  let real: string | null = null;
  let noFile = true;
  try {
    real = realPath(requested);
    noFile = statSync(real).isDirectory() && listable(basename(real)) && !secretName(real);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      sendJson(res, 404, { error: "not found" });
      return;
    }
  }
  const other = noFile && otherReading(named, rows, Boolean(folder));
  if (other) ({ path: requested, real } = other);
  if (!real) {
    const row = url.searchParams.get("row");
    // A missing file can come only from another PC. Check its links before naming it.
    const far = rows.flatMap((candidate) => {
      const writer = options.writerDeviceId(candidate.id);
      if (!writer || writer === options.deviceId || !DEVICE_ID.test(writer)) return [];
      const hit = candidate.match();
      return hit ? [{ ...hit, writer }] : [];
    });
    const hit = far.find(({ id }) => id === row) ?? far[0];
    // Named only when that PC would take another bot's file for it, so one file keeps one tab.
    const same = far.filter(({ writer }) => writer === hit?.writer);
    const line = same[0]?.by === hit?.by ? undefined : same.find(({ by }) => by === hit?.by)?.id;
    if (!hit) res.setHeader("x-file-gone", "1");
    sendJson(res, 404, { error: "not found", deviceId: hit?.writer, row: line });
    return;
  }
  const roots = matches(rows).flatMap((hit) => hit.roots);
  if (folder) {
    const parent = folderGrant(dirname(requested), roots);
    if (!parent || !samePath(dirname(real), parent) || !listable(basename(real))) {
      sendJson(res, 404, { error: "not found" });
      return;
    }
  }
  const inRoot = insideRoot(real, roots);
  if (!inRoot && !options.own && (options.inFolders || !outsideMedia(real))) {
    let file = false;
    try { file = statSync(real).isFile(); } catch { /* file disappeared */ }
    sendJson(res, 404, file ? { error: "not found", reason: "outside" } : { error: "not found" });
    return;
  }
  if (requested !== named) {
    if (!listable(basename(real)) || secretName(real)) return sendJson(res, 404, { error: "not found" });
    res.setHeader("x-file-path", encodeURIComponent(requested));
  }
  const html = /\.html?$/i.test(requested) && /\.html?$/i.test(real);
  let scopedBase = "";
  if (scoped) {
    let file = false;
    try { file = statSync(real).isFile(); } catch { /* file disappeared */ }
    if (!html || !file) {
      sendJson(res, 404, { error: "not found" });
      return;
    }
    const { base, at } = pageBase(real);
    scopedBase = base;
    if (asset === at) asset = "";
    if (asset) {
      const resolved = safeScopedAsset(join(base, asset), base, inRoot, roots);
      if (!resolved) {
        sendJson(res, 404, { error: "not found" });
        return;
      }
      real = resolved;
    }
  }
  let size = 0;
  try {
    const stat = statSync(real);
    if (!stat.isFile()) {
      sendJson(res, 404, { error: "not found" });
      return;
    }
    size = stat.size;
    res.setHeader("x-file-mark", fileMark(stat));
    if (waitingSends()[options.threadId]) res.setHeader("x-sends-next", "1");
  } catch {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  if (!scoped && asksStream(req.headers.accept)) {
    const root = roots.find((each) => insideRoot(real, [each]));
    return streamFile(res, real, root ? realpathSync.native(root) : dirname(real));
  }
  if (html && !scoped) {
    res.writeHead(302, { location: `${prefix}${encodeURIComponent(asked)}/${peer?.grant ?? grant(options.threadId, asked, options.who.from === "phone" ? options.who.id : PC_HOLDER)}/${pageBase(real).at.split("/").map(encodeURIComponent).join("/")}`, "cache-control": "private, no-store" });
    res.end();
    return;
  }
  const filePath = asset || requested;
  const mime = (inRoot ? mediaType(filePath) : mediaType(real)) ?? (html || asset || /\.svg$/i.test(real) ? assetType(filePath) : null);
  let kit: Buffer | null = null;
  if (scoped && !asset && pageErrand(req, res, url, key, basename(requested), () => size <= SHARED_PAGE_MAX ? readFileSync(real, "utf8") : "")) return;
  try {
    // The linked page itself, never a file beside it, may ask for the page kit.
    if (scoped && !asset && size <= PAGE_KIT_MAX) {
      kit = withPageKit(readFileSync(real), url.searchParams, siblingStyle(real, scopedBase, inRoot, roots, PAGE_KIT_MAX - size));
    }
    if (scoped && framed(req) && /\.html?$/i.test(real) && size <= SHARED_PAGE_MAX) kit = afterDoctype(kit ?? readFileSync(real), pageLinks(`${prefix}${encodeURIComponent(asked)}/${key}/`, pageWord(key)));
  } catch { /* file disappeared */ }
  sendFile(req, res, real, kit?.length ?? size, mime ?? "application/octet-stream", mime === null, scoped ? `${prefix}${encodeURIComponent(asked)}/${key}/` : undefined, kit ?? undefined);
}

export function serveLinkedFolder(req: IncomingMessage, res: ServerResponse, options: ServeLinkedFileOptions): void {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (!options.phoneSession && !apiRequestAuthorized(options.bearerOk, header(req.headers.cookie), options.remoteKey, url.pathname)) {
    sendJson(res, 401, { error: "unauthorized" });
    return;
  }
  const asked = (url.searchParams.get("path") ?? "").replace(/(?<=.)[\\/]+$/, "");
  const requested = ownPath(options, asked).replace(/(?<=.)[\\/]+$/, "");
  // UNC and device paths can block realpath on a network share.
  const hits = /^[\\/]{2}/.test(requested) ? [] : matches(linkCandidates(options, requested, true));
  // The list has names and no contents: a phone opens a file of it on that PC, with its sign-in there.
  const from = otherPc(req, options.who.from === "phone" ? { ...options, who: { from: "app" } } : options, url);
  if (from) return sendElsewhere(res, options, hits, from, url, asked);
  const roots = hits.flatMap((hit) => hit.roots);
  const real = roots.length ? [requested, ...hits.flatMap((hit) => allPaths(hit.link, hit.roots))].map((path) => folderGrant(path, roots)).find(Boolean) ?? null : null;
  let entries: Dirent[] | null = null;
  try {
    if (real) entries = readdirSync(real, { withFileTypes: true });
  } catch { /* folder disappeared */ }
  if (!real || !entries) {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  const files: LinkedFolderFile[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !listable(entry.name)) continue;
    try {
      const stat = statSync(join(real, entry.name));
      files.push({ name: entry.name, path: join(asked, entry.name), size: stat.size, modified: stat.mtimeMs });
    } catch { /* file disappeared */ }
  }
  files.sort((a, b) => b.modified - a.modified || a.name.localeCompare(b.name));
  sendJson(res, 200, { files: files.slice(0, FOLDER_FILES), more: Math.max(0, files.length - FOLDER_FILES) });
}

/** Resolves a file under a linked page's base with the same folder, dotfile and secret checks as asset serving. */
function safeScopedAsset(target: string, base: string, inRoot: boolean, roots: readonly string[]): string | null {
  let resolved: string;
  try {
    resolved = realpathSync.native(target);
  } catch {
    return null;
  }
  if (!insideRoot(resolved, [base]) || (inRoot && !insideRoot(resolved, roots)) || secretName(resolved) ||
      relative(base, resolved).split(/[\\/]/).some((part) => (part.startsWith(".") && part !== ".pnpm") || (!inRoot && part.toLowerCase() === "appdata")) || (!inRoot && systemFolder(resolved))) {
    return null;
  }
  return resolved;
}

/** Reads local sibling `.css` files referenced by a linked page, bounded in count and bytes. */
function siblingStyle(page: string, base: string, inRoot: boolean, roots: readonly string[], budget: number): (href: string) => string | null {
  let left = Math.min(budget, 512 * 1024);
  let files = 8;
  const folder = dirname(page);
  return (href: string) => {
    if (files <= 0 || left <= 0) return null;
    const clean = href.trim().replace(/[#?].*$/, "");
    if (!clean || SCHEME.test(clean) || /^[\\/]|[\0:]/.test(clean)) return null;
    let decoded: string;
    try { decoded = decodeURIComponent(clean); } catch { return null; }
    if (!/\.css$/i.test(decoded) || decoded.split(/[\\/]/).some((part) => part.startsWith(".") && part !== "." && part !== "..")) return null;
    const resolved = safeScopedAsset(join(folder, decoded), base, inRoot, roots);
    if (!resolved) return null;
    try {
      const stat = statSync(resolved);
      if (!stat.isFile() || stat.size > left) return null;
      files--;
      left -= stat.size;
      return readFileSync(resolved, "latin1");
    } catch {
      return null;
    }
  };
}

/** A page sits at its path under its nearest repo root, so `../shared/logo.svg` reaches up to that root and no further. */
export function pageBase(page: string): { base: string; at: string } {
  const folder = dirname(page);
  for (let dir = folder; dirname(dir) !== dir; dir = dirname(dir)) {
    if (!existsSync(join(dir, ".git"))) continue;
    const parts = relative(dir, folder).split(/[\\/]/).filter(Boolean);
    // A page under a dot folder or AppData keeps to its own folder.
    if (parts.some((part) => part.startsWith(".") || part.toLowerCase() === "appdata")) break;
    return { base: dir, at: parts.map((part) => `${part}/`).join("") };
  }
  return { base: folder, at: "" };
}

export function htmlPolicy(req: IncomingMessage, scope: string): string {
  const host = new URL(`http://${header(req.headers.host) || "127.0.0.1"}`).host;
  // A shared page's files are inside it, so it loads none of Wink's.
  const sources = scope === "data:" ? scope : `http://${host}${scope} https://${host}${scope}`;
  // Never allow-same-origin: the page would share Wink's storage and session. Its files ride the grant.
  return `sandbox allow-scripts; default-src ${sources}; script-src ${sources} 'unsafe-inline'; style-src ${sources} 'unsafe-inline'; img-src ${sources} data: blob:; media-src ${sources} data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors http://${host} https://${host}`;
}

export function assetType(filePath: string): string | null {
  const types: Record<string, string> = {
    html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8",
    css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8",
    svg: "image/svg+xml", ico: "image/x-icon", json: "application/json", wasm: "application/wasm",
    woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", otf: "font/otf",
  };
  const ext = basename(filePath).split(".").pop()?.toLowerCase() ?? "";
  return Object.hasOwn(types, ext) ? types[ext]! : null;
}
