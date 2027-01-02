// The one rule for what a tap on a file does, so a file opens the same way from every surface, desktop and phone.
import type { MessageKey } from "./i18n";
import type { PreviewImage } from "./media-viewer";
import { linkedFileSrc, showItem, showKind, showName, type PaneKind } from "./show-pane";

export type FileOpen = "picture" | "video" | "audio" | "pdf" | "text" | "page" | "download";

const kinds = (open: FileOpen, exts: string) => exts.split(" ").map((ext): [string, FileOpen] => [ext, open]);
const BY_EXT = new Map([
  ...kinds("video", "mp4 m4v mov webm"),
  ...kinds("audio", "mp3 m4a wav ogg aac flac"),
  ...kinds("text", "txt md markdown csv tsv json jsonl log yaml yml toml ini xml ts tsx js jsx mjs cjs py rb go rs java kt c h cpp hpp cs php swift sh ps1 bat sql css scss"),
]);
const SHOWN = { image: "picture", pdf: "pdf", page: "page" } as const;

export function fileOpen(path: string): FileOpen {
  const shown = showKind(path);
  if (shown) return SHOWN[shown];
  const name = showName(path);
  const dot = name.lastIndexOf(".");
  return (dot > 0 && BY_EXT.get(name.slice(dot + 1).toLowerCase())) || "download";
}

/** The kind a card marks as the pane's: what a tap shows there, and a picture, which keeps the mark it has always had. */
export function paneKind(path: string): PaneKind | null {
  const open = fileOpen(path);
  return open === "picture" ? "image" : open === "pdf" || open === "text" || open === "page" ? open : null;
}

export interface FileTap {
  /** a local path, or a room file's name */
  path: string;
  /** the chat whose pane shows it; without one, what the pane would show downloads */
  threadId?: string;
  /** a room file's own URL, or a bot's file read from another PC; any other goes through linked-file */
  src?: string;
  /** A captured picture is identified by its bytes even if the original extension differs. */
  picture?: boolean;
  /** a room file's sniffed type, which knows a clip its name doesn't */
  type?: string;
  /** read as text by its surface, whatever its name */
  text?: boolean;
}

export const tapOpen = (file: Pick<FileTap, "path" | "type" | "picture">): FileOpen => file.picture ? "picture" : file.type?.startsWith("video/") ? "video" : file.type === "application/zip" ? "download" : fileOpen(file.path);

/** What the surface holding the file can do itself. */
export interface FileHands {
  view?(media: PreviewImage): void;
  /** plays audio where the file shows */
  play?(src: string): void;
  /** the button tapped, for a clip on another PC whose card had no frame to show */
  opener?: HTMLElement;
  /** the desktop's own opener, which says why it could not */
  rest?(): void;
}

/** Pictures and clips open in the viewer, audio plays in place, PDFs, pages and text show in the pane; the rest opens in its app on the desktop, else downloads. */
export function openFile(file: FileTap, hands: FileHands = {}): void {
  const { path, threadId } = file;
  const src = file.src ?? (threadId ? linkedFileSrc(threadId, path) : "");
  // A bot's file at another PC's own address: a phone opens it there, with its sign-in on that PC.
  if (/^https:\/\/[^/]+\/api\/threads\//.test(src)) return openOutside(src);
  const open = file.text ? "text" : tapOpen(file);
  if ((open === "picture" || open === "video") && hands.view) return hands.view({ src, name: showName(path), video: open === "video" || undefined, ...(file.picture && { retryPicture: true }) });
  if (open === "audio" && hands.play) return hands.play(src);
  const kind = open === "picture" ? "image" : open === "pdf" || open === "text" || open === "page" ? open : null;
  if (kind && threadId) return showItem(file.src ? { threadId, path, kind, src: file.src } : { threadId, path, kind });
  if (hands.rest) return hands.rest();
  const app = file.src ? undefined : window.ogb?.openFile;
  if (app) return void app(path).catch(() => {});
  saveFile(src, showName(path));
}

/** The themed page on a fresh grant: the address the pane kept lapses after an hour. Falls back to it when no grant comes back. */
async function freshPage(src: string, page: string): Promise<string> {
  const res = await fetch(src, { headers: { Range: "bytes=0-0" } }).catch(() => null);
  return res && (res.ok || res.status === 416) && res.url ? res.url + new URL(page, location.href).search : page;
}

/** A kit page's own file has no kit styles, so the desktop writes the themed page the pane shows; any other file is left to copy. */
async function kitCopy(src: string, page?: string): Promise<Uint8Array | undefined> {
  const res = page ? await fetch(await freshPage(src, page)).catch(() => null) : null;
  return res?.ok && res.headers.has("x-page-kit") ? new Uint8Array(await res.arrayBuffer()) : undefined;
}

/** The desktop app copies a bot's file through its save dialog; elsewhere the browser downloads it. `page` is the themed address of a page the pane shows. */
export function saveFile(src: string, name: string, path?: string, page?: string, onError?: (message: string) => void) {
  const save = path ? window.ogb?.saveFile : undefined;
  if (save) {
    return void kitCopy(src, page)
      .then((copy) => (copy ? save(path!, copy) : save(path!)))
      .catch((error) => onError?.(error instanceof Error ? error.message : String(error)));
  }
  // An empty link would download this page instead.
  if (!src) return;
  const download = (href: string) => {
    const link = document.createElement("a");
    link.href = href;
    link.download = name;
    // A room's file is on another origin, where the browser ignores `download` and would leave the app.
    link.target = "_blank";
    link.rel = "noreferrer";
    link.click();
  };
  if (page) void freshPage(src, page).then(download);
  else download(src);
}

export const FILE_LINK_MESSAGES = new Map<string, MessageKey>([
  ["Files open in the desktop app", "chat.fileLink.desktopOnly"],
  ["Your PC is offline", "chat.fileLink.pcOffline"],
  ["Opening files needs a newer version of the desktop app", "chat.fileLink.needsUpdate"],
  ["That file path is invalid", "chat.fileLink.invalidPath"],
  ["That file no longer exists", "chat.fileLink.missing"],
  ["That file is outside the bot's folder", "chat.fileLink.outsideFolder"],
  ["That path is not a file", "chat.fileLink.notAFile"],
  ["That file could not be opened", "chat.fileLink.fileFailed"],
  ["That folder could not be opened", "chat.fileLink.folderFailed"],
]);

/** The desktop app hands a local file to its own app, rejecting with a reason a link can say. */
export function openInApp(path: string, base?: string): Promise<void> {
  const open = window.ogb?.openFile;
  return open ? open(path, base) : Promise.reject(new Error(window.ogb ? "Opening files needs a newer version of the desktop app" : "Files open in the desktop app"));
}

/** The desktop app opens a file another PC holds, read with that PC's sign-in, or from `deviceId` through this PC's server; null in a browser. */
export const openOnPc = (host: string, threadId: string, path: string, deviceId?: string): Promise<void> | null =>
  (deviceId ? window.ogb?.openPeerFile?.(host, threadId, path, deviceId) : window.ogb?.openPeerFile?.(host, threadId, path)) ?? null;

/** Whether openOutside would hand a signed-in Wink address to the system browser, which has no Wink session: the desktop app and its windows on other PCs. */
export const openLosesSignIn = (src: string, path?: string) => !path && src.startsWith("/api/") && (Boolean(window.ogb) || /\bElectron\//.test(navigator.userAgent));

/** The pane's Open: the desktop hands its own file to its app, anything else opens in a new tab. */
export function openOutside(src: string, path?: string, page?: string, onError?: (message: string) => void) {
  const open = window.ogb?.openFile;
  if (open && path) {
    void kitCopy(src, page)
      .then((copy) => (copy ? open(path, undefined, copy) : open(path)))
      .catch((error) => onError?.(error instanceof Error ? error.message : String(error)));
  }
  else if (page) {
    // The tab opens inside the tap: a popup opened after the grant's round trip is no longer a tap's and gets blocked.
    const tab = window.open("", "_blank");
    if (tab) tab.opener = null;
    void freshPage(src, page).then((href) => (tab ? void (tab.location.href = href) : window.open(href, "_blank", "noopener,noreferrer")));
  }
  else window.open(src, "_blank", "noopener,noreferrer");
}

/** Opens a tab after an answer and says whether the browser let it: an iPhone blocks one that is no longer the tap's own. */
export function openLate(src: string): boolean {
  const tab = window.open(src, "_blank");
  if (tab) tab.opener = null;
  return Boolean(tab);
}

/** The phone's PC answered nothing, or a proxy answered for it. */
export const pcOffline = (res: Response | null) => !res || res.status === 502 || res.status === 503 || res.status === 504;

// A Dockerfile, .gitignore or page has no text ending: its first bytes say whether it shows as text.
async function readsAsText(src: string) {
  try {
    const res = await fetch(src);
    const reader = res.ok ? res.body?.getReader() : undefined;
    const first = await reader?.read();
    void reader?.cancel();
    return !!first && (first.done || !first.value.includes(0));
  } catch { return false; }
}

/** A file of the project itself, from the Code or the Folders tab. */
export function openProjectFile(file: { threadId?: string; path: string; src: string }): void {
  const open = fileOpen(file.path);
  if (open !== "download" && open !== "page") return openFile(file);
  void readsAsText(file.src).then((text) => openFile({ ...file, text }));
}
