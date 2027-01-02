// Real markdown for bot bubbles: react-markdown + GFM (tables, task lists,
// strikethrough, autolinks) with a chromed code block — language label, copy
// button, lazy Shiki highlighting. Model output never reaches the DOM as raw
// HTML: no rehype-raw, so HTML in the text renders as text; Shiki's output is
// generator-escaped. While a message is still streaming, a code block renders
// as plain <pre> until its content has held still for STREAM_SETTLE_MS (the
// fence is very likely complete), then highlights and caches.
import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type MouseEvent, type ReactNode } from "react";
import Markdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Extension } from "mdast-util-from-markdown";
import { Check, Copy, PanelRight } from "lucide-react";
import { LinkedFolderLink } from "./LinkedFolderLink";
import { LocalPageLink } from "./LocalPageLink";
import { FileMenu, type FileMenuAt } from "./MediaMenu";
import { ImportProviderButtons } from "./ImportProviderButtons";
import { InlineAudio } from "./InlineAudio";
import { ReadableImage, useMediaViewer } from "./MediaViewerProvider";
import { PhoneVideo } from "./PhoneVideo";
import { BADGE, ShowCard } from "./ShowCard";
import { z } from "zod";

import { openedPath, sharedFileUrl } from "@/lib/chat-media";
import { useCopyText } from "@/lib/clipboard";
import { useI18n } from "@/lib/i18n";
import { importOfferFence, isImportPrompt } from "@/lib/import-links";
import { EASE_STANDARD, MOTION_LARGE_MS } from "@/lib/motion";
import { FILE_LINK_MESSAGES, fileOpen, openFile, openInApp, openLate, openOnPc, paneKind, pcOffline, tapOpen, type FileHands } from "@/lib/open-file";
import { elsewhereSrc, linkedFileSrc, linkedFolder, showFolder, showKind, showName, takeTurn } from "@/lib/show-pane";
import { isTerminalSkin, useSkin } from "@/lib/skins";
import { usePictureRetry } from "@/lib/use-picture-retry";
import { useReplyStyle } from "@/lib/reply-style";
import { useAskAgainTurn } from "@/lib/use-when-back";
import type { RoomFile } from "@/lib/team-rooms";
import { splitReplyBlocks } from "@/lib/turn-stage";
import type { Message } from "@/state/store-types";
import { cardFile } from "../../shared/file-cards";
import { localPage } from "../../shared/local-page";
import { unwrapUserTags } from "../../shared/user-tags";
import { decodeHref, fileTarget, isRelativeHref, localFilePath, WINDOWS_PATH, withoutLine } from "../../shared/markdown-file-target";
import { attachmentPictureName, savedPictureName, spacedLinks } from "../../shared/markdown-pictures";
import { windowsPathLinks } from "../../shared/windows-path-links";
import { remarkDateLines } from "@/lib/date-lines";
import { remarkWebLinks } from "@/lib/web-links";

export { isRelativeHref, resolveRelativePath } from "../../shared/markdown-file-target";

// tiny highlight cache so revisiting a thread doesn't re-tokenize settled
// blocks; keys are content-hashed and capped. Streamed partials may land here
// under their own hash — harmless (never collides with the final content's
// key, and the cap evicts it), and the final content's entry is exactly what
// makes the settled bubble render highlighted on mount.
const highlightCache = new Map<string, string>();
const CACHE_MAX = 200;
// how long a streaming block's content must be unchanged before we spend a
// tokenize on it — long enough to skip per-token churn mid-fence, short
// enough that the highlight lands before the stream settles
const STREAM_SETTLE_MS = 250;
const TALL_CODE_LINES = 15;
const hash = (s: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
};
const highlightKey = (code: string, lang: string) => `${lang}:${hash(code)}`;

// react-markdown's default transform blanks file: URLs and "C:\…" paths (an
// unknown scheme to it), and a blank href opened the app origin. Keep those
// for links and pictures only; fileTarget never lets them into the DOM.
const urlTransform = (url: string, key: string): string =>
  (key === "href" || key === "src") && (/^file:/i.test(url) || WINDOWS_PATH.test(decodeHref(url)) || isRelativeHref(url)) ? url : defaultUrlTransform(url);

function remarkWindowsPaths(this: { data(): object }) {
  // SAFETY: remark-parse reads its mdast extensions from this list on the processor data.
  const data = this.data() as { fromMarkdownExtensions?: Extension[] };
  (data.fromMarkdownExtensions ??= []).push(windowsPathLinks);
}

const cardLink = (href: string) => {
  const path = localFilePath(href) ?? (isRelativeHref(href) ? href : null);
  return Boolean(path && (showKind(path) || cardFile(path)));
};

type MdNode = { type: string; value?: string; url?: string; title?: string | null; alt?: string | null; children?: MdNode[]; data?: { hProperties?: Record<string, unknown> }; position?: { start: { offset: number }; end: { offset: number } } };

// A bot often wraps a file link in "( )", which left lone parens above and below its card.
function remarkCardParens() {
  const walk = (node: MdNode) => node.children?.forEach((child, i, all) => {
    const before = all[i - 1];
    const after = all[i + 1];
    if (child.type === "link" && child.url && cardLink(child.url) && before?.type === "text" && after?.type === "text" && /\(\s*$/.test(before.value ?? "") && after.value?.startsWith(")")) {
      before.value = before.value!.replace(/\(\s*$/, "");
      after.value = after.value.slice(1);
    }
    walk(child);
  });
  return walk;
}

// A card is a block, so one named mid-line split its sentence; those draw as a plain link, and a file alone on its line keeps the card.
function remarkInlineFiles() {
  const walk = (node: MdNode) => {
    if (node.type !== "paragraph" && node.type !== "heading" && node.type !== "tableCell") return void node.children?.forEach(walk);
    let cards: MdNode[] = [];
    let worded = false;
    const endLine = () => {
      if (worded) for (const card of cards) card.data = { ...card.data, hProperties: { ...card.data?.hProperties, dataInline: "" } };
      cards = [];
      worded = false;
    };
    const read = (child: MdNode) => {
      if (child.type === "link" && child.url && cardLink(child.url)) cards.push(child);
      else if (child.data?.hProperties?.dataWaiting !== undefined) worded = true;
      else if (child.type === "break") endLine();
      else if (child.children) child.children.forEach(read);
      else if (child.type !== "text") worded = true;
      else child.value?.split("\n").forEach((part, i) => {
        if (i) endLine();
        if (part.trim()) worded = true;
      });
    };
    node.children?.forEach(read);
    endLine();
  };
  return walk;
}

const StreamingContext = createContext(false);
const MarkdownTextContext = createContext("");
const RowContext = createContext<string | undefined>(undefined);

/** Reads its row by context: in the component map, a reply's new id at its end draws every block anew. */
function PageLink(props: Omit<ComponentProps<typeof LocalPageLink>, "row">) {
  return <LocalPageLink {...props} row={useContext(RowContext)} />;
}
type LinkedPictureTarget = { path: string; src?: string; room?: boolean };
const PictureContext = createContext<((target: LinkedPictureTarget) => () => void) | null>(null);

// Streaming replies split at blank lines that open a top-level block, so only
// the growing block re-parses per frame. HTML or a fence of unclear depth stops
// the split; a link definition keeps the reply whole.
const LIST_ITEM = /^(?:[-+*]|\d{1,9}[.)]?)(?:[ \t]|$)/;
const FENCE = /^( {0,3})(`{3,}(?=[^`]*$)|~{3,})/;

function backtickRunAt(line: string, length: number, from: number) {
  for (let at = from; at < line.length; at++) {
    if (line[at] !== "`") continue;
    let n = 1;
    while (line[at + n] === "`") n++;
    if (n === length) return at;
    at += n - 1;
  }
  return -1;
}

const isSpace = (c: string | undefined) => c === undefined || /\s/.test(c);
const isPunct = (c: string | undefined) => c !== undefined && /[\p{P}\p{S}]/u.test(c);

// The growing tail paints as if an unambiguous open `**` or backtick were
// already closed, and leaves out a marker with nothing after it yet, so raw
// markdown never flashes. Anything less certain stays raw, as it settles.
// With `links`, a `**` right before a whole link counts as open too.
export function settleStreamTail(block: string, links = false): string {
  let fence = "";
  for (const row of block.split("\n")) {
    const mark = FENCE.exec(row);
    if (!fence) fence = mark?.[2] ?? "";
    else if (mark && mark[2][0] === fence[0] && mark[2].length >= fence.length && !row.slice(mark[0].length).trim()) fence = "";
  }
  if (fence) return block;
  const start = block.lastIndexOf("\n") + 1;
  const line = block.slice(start);
  // Indented code, or a list continuation that reads the same: never rewrite code.
  if (/^(?: {4}|\t)/.test(line)) return block;
  if (/^\s*(?:[-*+>]|\d{1,9}[.)]|#{1,6})\s*$/.test(line)) return block.slice(0, start);
  const open: { at: number; n: number }[] = [];
  let visible = line.length;
  let tick = "";
  for (let at = 0; at < line.length; at++) {
    const c = line[at];
    if (c === "\\") {
      at++;
      continue;
    }
    if (c !== "`" && c !== "*") continue;
    let n = 1;
    while (line[at + n] === c) n++;
    const prev = line[at - 1];
    const next = line[at + n];
    if (c === "`") {
      const close = backtickRunAt(line, n, at + n);
      if (close >= 0) {
        at = close + n - 1;
        continue;
      }
      if (line.slice(at + n).trim()) tick = line.slice(at, at + n);
      else visible = at;
      break;
    }
    // A trailing run is an opener, half a closer or a bullet: unknown until the next character.
    if (next === undefined) {
      if (open.at(-1)?.n === n && !isSpace(prev)) open.pop();
      else visible = at;
      break;
    }
    // CommonMark flanking: an opener leans on the text after it, a closer on the text before.
    const opens = !isSpace(next) && (!isPunct(next) || isSpace(prev) || isPunct(prev));
    const closes = !isSpace(prev) && (!isPunct(prev) || isSpace(next) || isPunct(next));
    if (closes && open.at(-1)?.n === n) open.pop();
    else if (opens) open.push({ at, n });
    at += n - 1;
  }
  // Only `**` opening a word is safe to close early; a lone `*` is as often `*.ts` or `*args` as italics.
  const strong = open.length === 1 && open[0].n === 2 && (open[0].at === 0 || /[\s([{"']/.test(line[open[0].at - 1]))
    && (/[\p{L}\p{N}]/u.test(line[open[0].at + 2]) || (links && opensWithLink(line.slice(open[0].at + 2))));
  const shown = line.slice(0, visible);
  const kept = shown.trimEnd();
  return block.slice(0, start) + kept + tick + (strong ? "**" : "") + shown.slice(kept.length);
}

/** What the link target opening at `at` still lacks: "" once it is whole, null when it can be none. */
function targetLacks(text: string, at: number): string | null {
  if (/\n[ \t>]*\r?\n/.test(text.slice(at))) return null;
  // A lone backslash at the end would take the bracket after it.
  const slash = /(?<!\\)(?:\\\\)*\\$/.test(text) ? "\\" : "";
  const gap = () => void (at += /^(?:[ \t\r]|\n[ \t>]*)*/.exec(text.slice(at))![0].length);
  const to = (stops: string) => {
    for (; at < text.length && !stops.includes(text[at]); at++) if (text[at] === "\\" && /[\\<>()"']/.test(text[at + 1] ?? "")) at++;
    return text[at];
  };
  gap();
  if (text[at] === "<") {
    at++;
    const end = to("<>\n");
    if (end !== ">") return end ? null : `${slash}>)`;
    at++;
  } else {
    let depth = 0;
    for (let c = to("() \t\r\n"); c === "(" || (c === ")" && depth); c = to("() \t\r\n")) {
      depth += c === "(" ? 1 : -1;
      at++;
    }
    if (at === text.length) return slash + ")".repeat(depth + 1);
    if (depth) return null;
  }
  const from = at;
  gap();
  const quote = at > from && { '"': '"', "'": "'", "(": ")" }[text[at]];
  if (quote) {
    at++;
    if (!to(quote)) return slash + quote + ")";
    at++;
    gap();
  }
  return at === text.length ? ")" : text[at] === ")" ? "" : null;
}

function opensWithLink(text: string): boolean {
  const name = /^!?\[(?:!\[)?(?:\\.|[^[\]\\])+\]\(/.exec(text);
  return name !== null && targetLacks(text, name[0].length) === "";
}

type ClosedTail = { text: string; end: number };
type DrawnBlocks = { blocks: string[]; closed?: ClosedTail };

/** The growing block with its last link's target, or the bold around one, written to its end: right only if the reader ends one there. */
function closeTail(block: string, settled: string): ClosedTail | undefined {
  const at = block.lastIndexOf("](") + 2;
  if (at < 2) return;
  const lacks = targetLacks(block, at);
  if (lacks) {
    const named = `${block.slice(0, at)})`;
    return { text: block + lacks + settleStreamTail(named, true).slice(named.length), end: block.length + lacks.length };
  }
  const text = settleStreamTail(block, true);
  return text === settled ? undefined : { text, end: text.trimEnd().length };
}

// Too short to tell a relative file from the start of a web address, or of a drive or file: address.
const WEB_START = /^(?:h|ht|htt|https?)?$/i;
const PATH_START = /^(?:[a-z]|file):\/{0,2}$/i;
// Dots so far: they can still climb out of the folder, to a file that has no box.
const DOTS_START = /^(?:\.|%2e)?(?:\.|%2?|%2e)$/i;

/** A file link is a button, whose long name wraps as a box, so its name waits in a box too. */
function waitsInBox(target: string, baseDir: string | null | undefined, localLinks: boolean): boolean {
  if (!localLinks || WEB_START.test(target) || DOTS_START.test(target)) return false;
  const local = fileTarget(target, baseDir, localLinks);
  return PATH_START.test(target) || (local !== "web" && local.path !== null);
}

/** Reads the closed tail in place of the block when the reader agrees with its end. A half link keeps its name and loses its address. */
function remarkClosedTail(this: { parser?: unknown }, { text, end }: ClosedTail) {
  // SAFETY: remark-parse, always the first plugin, sets the parser on the processor.
  const processor = this as { parser: (text: string, file: { value: unknown }) => MdNode };
  const read = processor.parser;
  processor.parser = (block, file) => {
    const tree = read(text, file);
    const endsThere = ({ type, position }: MdNode) => position?.end.offset === end
      && (type === "strong" || ((type === "link" || type === "image") && /[[!]/.test(text[position.start.offset])));
    let node: MdNode | undefined = tree;
    while (node && !endsThere(node)) node = node.children?.at(-1);
    if (!node) return read(block, file);
    file.value = text;
    if (node.type !== "strong") {
      const dataWaiting = node.type === "link" ? node.url : "";
      Object.assign(node, { type: "link", url: "", title: null, children: node.children ?? [{ type: "text", value: node.alt ?? "" }], data: { hProperties: { dataWaiting } } });
    }
    return tree;
  };
}

export function streamBlocks(text: string): string[] {
  if (/^ {0,3}\[[^\]\n]+\]:/m.test(text)) return [text];
  const blocks: string[] = [];
  let start = 0;
  let blank = false;
  let fence: { mark: string; indent: number } | null = null;
  for (let at = 0; at < text.length; ) {
    const end = text.indexOf("\n", at);
    const next = end === -1 ? text.length : end + 1;
    const line = text.slice(at, next);
    const indent = line.length - line.trimStart().length;
    if (fence) {
      const close = FENCE.exec(line);
      if (close && close[2][0] === fence.mark[0] && close[2].length >= fence.mark.length && !line.slice(close[0].length).trim()) {
        if (indent < fence.indent) break;
        fence = null;
      } else if (line.trim() && indent < fence.indent) break;
    } else if (!line.trim()) {
      blank = true;
    } else {
      if (blank && indent === 0 && !LIST_ITEM.test(line)) {
        blocks.push(text.slice(start, at));
        start = at;
      }
      blank = false;
      if (/^ {0,3}</.test(line)) break;
      const open = FENCE.exec(line);
      if (open) fence = { mark: open[2], indent: open[1].length };
    }
    at = next;
  }
  blocks.push(text.slice(start));
  return blocks;
}

const REMARK = [remarkGfm, remarkWindowsPaths, remarkDateLines, remarkCardParens, remarkInlineFiles, remarkWebLinks];

/** Parses a scrap at idle, so the first reply doesn't pay the parser's compile. */
export function warmMarkdown() {
  Markdown({ children: "**a** `b`\n\n- c", remarkPlugins: REMARK, urlTransform });
}

const MarkdownBlock = memo(function MarkdownBlock({ text, closed, components }: { text: string; closed?: ClosedTail; components: Components }) {
  return (
    <MarkdownTextContext.Provider value={text}>
      <Markdown remarkPlugins={closed ? [...REMARK, [remarkClosedTail, closed]] : REMARK} components={components} urlTransform={urlTransform}>
        {text}
      </Markdown>
    </MarkdownTextContext.Provider>
  );
});

function CodeBlock({ code, lang, importOffer = false }: { code: string; lang: string; importOffer?: boolean }) {
  const { t } = useI18n();
  const copyText = useCopyText();
  const streaming = useContext(StreamingContext);
  const [html, setHtml] = useState<string | null>(() => (streaming ? null : highlightCache.get(highlightKey(code, lang)) ?? null));
  const highlighted = useMemo(() => ({ __html: html ?? "" }), [html]);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const key = highlightKey(code, lang);
    const cached = highlightCache.get(key);
    if (cached) return setHtml(cached);
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const highlight = () => {
      import("shiki")
        .then((shiki) =>
          shiki.codeToHtml(code, {
            lang: lang || "text",
            theme: "github-dark-default",
          }),
        )
        .then((out) => {
          if (highlightCache.size >= CACHE_MAX) {
            const first = highlightCache.keys().next().value;
            if (first) highlightCache.delete(first);
          }
          highlightCache.set(key, out);
          if (alive) setHtml(out);
        })
        .catch(() => {
          /* unknown language or shiki failed — the plain <pre> stays */
        });
    };
    if (streaming) {
      // any earlier highlight is of a shorter snapshot — drop it so the
      // growing plain <pre> shows the real content, then wait for the block
      // to hold still. The effect re-runs (and this cleanup clears the timer)
      // on every content change, which is the debounce.
      setHtml(null);
      timer = setTimeout(highlight, STREAM_SETTLE_MS);
    } else {
      highlight();
    }
    return () => {
      alive = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [code, lang, streaming]);

  const copy = async () => {
    if (!await copyText(code)) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };
  const tall = code.split("\n").length > TALL_CODE_LINES;

  return (
    <>
    <div className="my-2 overflow-hidden rounded-lg border border-hairline/40 bg-inset">
      <div className="flex items-center justify-between border-b border-hairline/30 px-3 py-1">
        <span className="text-[11px] uppercase tracking-wide text-ink-secondary">{lang || "code"}</span>
        <button
          onClick={() => void copy()}
          className="rounded p-1 text-ink-secondary hover:bg-raised hover:text-ink"
          title={t("chat.copyCode")}
        >
          {copied ? <Check size={13} className="text-success" /> : <Copy size={13} />}
        </button>
      </div>
      {html ? (
        <div
          className="overflow-x-auto text-[13px] leading-relaxed [&_pre]:!bg-transparent [&_pre]:m-0 [&_pre]:p-3"
          dangerouslySetInnerHTML={highlighted}
        />
      ) : (
        <pre className="overflow-x-auto p-3 text-[13px] leading-relaxed text-ink">{code}</pre>
      )}
      {tall && (
        <div className="flex justify-end border-t border-hairline/30 px-3 py-1">
          <button
            onClick={() => void copy()}
            className="rounded p-1 text-ink-secondary hover:bg-raised hover:text-ink"
            title={t("chat.copyCode")}
          >
            {copied ? <Check size={13} className="text-success" /> : <Copy size={13} />}
          </button>
        </div>
      )}
    </div>
    {importOffer && isImportPrompt(code) && <ImportProviderButtons prompt={code} />}
    </>
  );
}

const missingFileSchema = z.object({ deviceId: z.string().min(1).optional(), row: z.string().optional(), reason: z.literal("outside").optional(), silent: z.boolean().optional() });
const deviceListSchema = z.object({
  devices: z.array(z.object({
    deviceId: z.string(),
    name: z.string().min(1),
    host: z.string().min(1),
    current: z.boolean().optional(),
    offline: z.boolean().optional(),
  })).optional(),
});

/** The other PC the server named for a file it does not have, when the device list knows it. */
async function otherPc(deviceId: string | undefined): Promise<{ name: string; host: string; offline: boolean } | null> {
  if (!deviceId) return null;
  const listed = deviceListSchema.safeParse(await fetch("/api/devices").then((response) => response.json()).catch(() => null));
  const device = listed.success
    ? listed.data.devices?.find((item) => item.deviceId === deviceId && !item.current && item.host && item.name)
    : undefined;
  return device ? { name: device.name, host: device.host, offline: device.offline === true } : null;
}

// A local file link renders as a button that asks the shell to open the file,
// not an anchor. An absolute path in an href resolves against the page origin
// (http://127.0.0.1:8799<path>, a second chat UI in the browser), and an
// <a href="file://…"> would still reach setWindowOpenHandler on a middle or
// modifier click. The shell decides whether to open or only reveal the file.
function DesktopFileLink({ filePath, base, threadId, card, note, inline, pictured, pictureSrc, children }: { filePath: string; base?: string; note?: string; threadId?: string; card?: boolean; inline?: boolean; pictured?: boolean; pictureSrc?: string; children?: ReactNode }) {
  const { t } = useI18n();
  const [reason, setReason] = useState("");
  const [onPc, setOnPc] = useState("");
  const [menuAt, setMenuAt] = useState<FileMenuAt | null>(null);
  const [playing, setPlaying] = useState("");
  const viewer = useMediaViewer();
  const ref = useRef<HTMLButtonElement>(null);
  const terminal = isTerminalSkin(useSkin());
  const text = useContext(MarkdownTextContext);
  const row = useContext(RowContext);
  // No bridge at all means a phone or browser, not an outdated desktop app.
  const desktop = Boolean(window.ogb);
  const reasonKey = FILE_LINK_MESSAGES.get(reason);
  const asCard = card && !inline ? threadId : undefined;
  // A card's menu also takes a file the bot's folder only links to.
  const menuBase = asCard ? undefined : base;
  // A link alone on its line is the one the Terminal skin draws as `⎿ path`.
  useLayoutEffect(() => {
    if (!terminal) return;
    const link = ref.current;
    if (link) link.toggleAttribute("data-file-line", link.parentElement?.textContent?.trim() === link.textContent?.trim());
    return () => link?.removeAttribute("data-file-line");
  }, [terminal, text, children]);

  // False when no other PC is named for the file, so the first reason stands. A link may also mean another file here than `path`.
  const fromOtherPc = async (thread: string, here: () => boolean, hands: FileHands | undefined, path: string) => {
    const res = await fetch(linkedFileSrc(thread, filePath, row), { headers: { Range: "bytes=0-0" } }).catch(() => null);
    const local = res && (res.ok || res.status === 416) ? openedPath(res, filePath) : path;
    if (local !== path) return open(hands, here, local).then(() => true);
    const body = res && !res.ok ? missingFileSchema.safeParse(await res.json().catch(() => null)) : null;
    const deviceId = body?.success ? body.data.deviceId : undefined;
    const line = body?.success ? body.data.row : undefined;
    let silent = false;
    if (deviceId) {
      const src = elsewhereSrc(thread, filePath, deviceId, line);
      const got = await fetch(src, { headers: { Range: "bytes=0-0" } }).catch(() => null);
      if (got?.ok || got?.status === 416) {
        if (!here()) return true;
        const opener = hands?.opener;
        const view: FileHands["view"] = hands?.view ?? (viewer && opener ? (media) => viewer.open(media, opener) : undefined);
        // that PC may keep it in another folder, so only the name is this link's
        openFile({ threadId: thread, path: filePath.replace(/[^\\/]*$/, () => showName(openedPath(got, filePath))), src }, { ...hands, view, rest: () => void openOnPc("", thread, filePath, deviceId)?.catch((error: unknown) => setReason(error instanceof Error ? error.message : "That file could not be opened")) });
        return true;
      }
      // Asleep: the same wait again for a folder or the other way in finds nothing.
      silent = missingFileSchema.safeParse(await got?.json().catch(() => null)).data?.silent === true;
      const listing = silent ? null : await linkedFolder(thread, filePath, deviceId, line);
      if (listing) {
        if (here()) showFolder(thread, filePath, listing, src);
        return true;
      }
    }
    const pc = await otherPc(deviceId);
    if (!pc) return false;
    const peer = pc.offline || silent || !here() ? null : openOnPc(pc.host, thread, filePath);
    const refused = peer ? await peer.then(() => null, (error: unknown) => (error instanceof Error ? error.message : "")) : "";
    if (refused === "That file is outside the bot's folder") setReason(refused);
    else if (refused !== null) setOnPc(pc.name);
    return true;
  };

  const linePath = withoutLine(filePath);
  const open = async (hands?: FileHands, here = takeTurn(), path = filePath, within: string | null = base ?? null) => {
    try {
      setReason("");
      setOnPc("");
      if (pictureSrc) return openFile({ threadId, path: filePath, src: pictureSrc, picture: true });
      await openInApp(path, within ?? undefined);
    } catch (error) {
      const message = error instanceof Error ? error.message : "That file could not be opened";
      // A plain path is invalid where another kind of PC wrote it, or for its line number.
      const foreign = message === "That file path is invalid" && !/^[\\/]{2}|:/.test(linePath.replace(/^[a-z]:/i, ""));
      if ((foreign || message === "That file no longer exists") && threadId && (await fromOtherPc(threadId, here, hands, path))) return;
      setReason(message);
    }
  };

  const menu = (event: MouseEvent<HTMLElement>) => {
    if (!window.ogb?.openFile) return;
    event.preventDefault();
    if (asCard) event.stopPropagation();
    setReason("");
    setOnPc("");
    setMenuAt({ x: event.clientX, y: event.clientY, opener: event.currentTarget });
  };

  // A file this PC doesn't have would only fail in the pane or viewer; the desktop opens it the link's way instead.
  const tap = async (thread: string, hands: FileHands) => {
    const here = takeTurn();
    setReason("");
    setOnPc("");
    if (pictureSrc) return openFile({ threadId: thread, path: filePath, src: pictureSrc, picture: true }, hands);
    if (desktop && linePath === filePath && fileOpen(filePath) === "download") return open(undefined, here);
    const src = linkedFileSrc(thread, filePath);
    const res = await fetch(src, { headers: { Range: "bytes=0-0" } }).catch(() => null);
    if (!desktop && pcOffline(res)) return setReason("Your PC is offline");
    if (!res || (!res.ok && res.status !== 416)) return desktop ? open(hands, here) : setReason("That file no longer exists");
    const path = openedPath(res, filePath);
    openFile({ threadId: thread, path, ...(path !== filePath && { src }) }, { ...hands, rest: desktop ? () => void open(undefined, here, path) : undefined });
  };

  return (
    <>
      {playing ? <InlineAudio src={playing} name={showName(filePath)} autoPlay /> : asCard ? <ShowCard threadId={asCard} path={filePath} note={note} pictureSrc={pictureSrc} bare={pictured} onOpen={(hands) => void tap(asCard, hands)} onMenu={menu} /> : <button
        ref={ref}
        type="button"
        onClick={(event) => {
          const opener = event.currentTarget;
          void (threadId ? tap(threadId, { view: viewer ? (media) => viewer.open(media, opener) : undefined, play: setPlaying }) : open());
        }}
        onContextMenu={menu}
        title={filePath}
        data-file-link
        className="break-words text-left text-accent underline decoration-accent/40 hover:decoration-accent"
      >
        {children}
      </button>}
      <FileMenu at={menuAt} path={filePath} base={menuBase} src={pictureSrc} onOpen={() => void open(undefined, undefined, undefined, menuBase ?? null)} onError={setReason} onClose={() => setMenuAt(null)} />
      {onPc
        ? <span data-file-on-pc className="block break-keep [overflow-wrap:anywhere]">{t("chat.fileLink.onOtherPc", { name: onPc })}</span>
        : reason && <span className={`ml-1.5 text-[12px] ${desktop ? "text-danger" : "text-ink-secondary"}`}>{reasonKey ? t(reasonKey) : reason}</span>}
    </>
  );
}

function PhoneFile({
  filePath,
  threadId,
  note,
  inline,
  pictured,
  children,
}: {
  filePath: string;
  threadId: string;
  note?: string;
  inline?: boolean;
  pictured?: boolean;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const viewer = useMediaViewer();
  const row = useContext(RowContext);
  const src = linkedFileSrc(threadId, filePath);
  const probe = linkedFileSrc(threadId, filePath, row);
  const [path, setPath] = useState(filePath);
  const open = fileOpen(path);
  const [phase, setPhase] = useState<"pending" | "local" | "remote" | "outside" | "offline" | "missing">("pending");
  const [remote, setRemote] = useState<{ name: string; host: string; deviceId: string; row?: string } | null>(null);
  const [asked, setAsked] = useState(false);
  const turn = useRef<(() => boolean) | undefined>(undefined);
  const follow = useRef(false);
  /** The press that waits for the file, while nothing else was pressed since. */
  const waits = useRef<(() => boolean) | undefined>(undefined);
  const [again, asking] = useAskAgainTurn();
  const file = { threadId, path, ...(path !== filePath && { src }) };

  useEffect(() => {
    if (phase !== "local") return;
    if (waits.current?.() && paneKind(path)) openFile(file);
    waits.current = undefined;
  }, [phase]);

  useEffect(() => {
    let alive = true;
    const lost = asking();
    fetch(probe, { headers: { Range: "bytes=0-0" } })
      .then(async (res) => {
        if (!alive) return;
        if (res.ok || (res.status === 416 && res.headers.get("content-range") === "bytes */0")) {
          setPath(openedPath(res, filePath));
          setPhase("local");
          return;
        }
        if (pcOffline(res)) {
          setPhase("offline");
          lost();
          return;
        }
        const body = missingFileSchema.safeParse(await res.json().catch(() => null));
        if (body.success && body.data.reason === "outside") {
          setPhase("outside");
          return;
        }
        const deviceId = body.success ? body.data.deviceId : undefined;
        const device = await otherPc(deviceId);
        if (!alive) return;
        if (!deviceId || !device) {
          setPhase("missing");
          return;
        }
        setRemote({ name: device.name, host: device.host, deviceId, row: body.data?.row });
        setPhase("remote");
      })
      .catch(() => {
        if (!alive) return;
        setPhase("offline");
        lost();
      });
    return () => {
      alive = false;
    };
  }, [probe, again, asking]);

  if (phase === "outside") {
    return (
      <span title={filePath} data-file-unavailable="outside" className="block">
        <span className="text-accent underline decoration-accent/40 [overflow-wrap:anywhere]">{children}</span>
        <span className="block break-keep [overflow-wrap:normal]">{t("chat.fileLink.remoteOutsideFolder")}</span>
      </span>
    );
  }
  // No extension reads as a folder, which the folder sheet lists instead.
  const folder = !/\.\w+$/.test(showName(withoutLine(filePath)));
  if (phase === "missing" && folder) {
    return <LinkedFolderLink folderPath={filePath} threadId={threadId}>{children}</LinkedFolderLink>;
  }
  if (phase === "remote" && remote) {
    const { deviceId, row: line } = remote;
    const there = `https://${remote.host}`;
    const list = async () => {
      const asking = turn.current;
      turn.current = takeTurn();
      if (asking) return;
      const listing = await linkedFolder(threadId, filePath, deviceId, line);
      const here = turn.current();
      turn.current = undefined;
      if (!here) return;
      if (listing) return showFolder(threadId, filePath, listing, there + elsewhereSrc(threadId, filePath, deviceId, line));
      // Where the browser blocks a tab this late, a file's next tap follows the link itself; a PC that gave no answer is asked again.
      follow.current = !openLate(there + src) && listing === null;
    };
    return (
      <a
        href={there + src}
        target="_blank"
        rel="noreferrer"
        onClick={folder ? (event) => { if (follow.current) return void (follow.current = false); event.preventDefault(); void list(); } : undefined}
        data-open-on-pc={remote.name}
        className="break-words text-left text-accent underline decoration-accent/40 hover:decoration-accent"
      >
        {children}
        <span className="ml-1.5">{t("chat.openOnPc", { name: remote.name })}</span>
      </a>
    );
  }
  if (phase !== "local") {
    return (
      <>
        <button type="button" onClick={() => { setAsked(true); waits.current = takeTurn(); }} title={filePath} className="break-words text-left text-accent underline decoration-accent/40 hover:decoration-accent">
          {children}
        </button>
        {asked && <span className="ml-1.5 text-[12px] text-ink-secondary">{t(phase === "offline" ? "chat.fileLink.pcOffline" : phase === "missing" ? "chat.fileLink.missing" : "chat.fileLink.checking")}</span>}
      </>
    );
  }
  if (open === "picture" && !inline && !pictured) {
    return <ReadableImage src={src} alt="" data-phone-media="image" className="rounded-lg border border-hairline/30" />;
  }
  if (open === "audio") return <InlineAudio src={src} name={showName(path)} />;
  if (open === "video") return <PhoneVideo src={src} name={showName(path)} />;
  if (!inline && (showKind(path) || cardFile(path))) return <ShowCard threadId={threadId} path={path} note={note} bare={pictured} onOpen={path === filePath ? undefined : (hands) => openFile(file, hands)} />;
  return (
    <button type="button" onClick={(event) => { const opener = event.currentTarget; openFile(file, { view: viewer ? (media) => viewer.open(media, opener) : undefined }); }} title={filePath} data-file-link className="break-words text-left text-accent underline decoration-accent/40 hover:decoration-accent">
      {children}
    </button>
  );
}

function LocalFileLink({
  filePath,
  base,
  threadId,
  note,
  inline,
  pictured,
  pictureSrc,
  children,
}: {
  filePath: string;
  base?: string;
  threadId?: string;
  note?: string;
  inline?: boolean;
  pictured?: boolean;
  pictureSrc?: string;
  children?: ReactNode;
}) {
  const streaming = useContext(StreamingContext);
  const picture = useContext(PictureContext);
  const linked = inline && !pictured && !streaming && (pictureSrc || showKind(filePath) === "image");
  useEffect(() => (linked ? picture?.({ path: filePath, src: pictureSrc }) : undefined), [linked, picture, filePath, pictureSrc]);
  if (!window.ogb && !streaming && threadId && pictureSrc && !inline && !pictured) {
    return <SavedMarkdownPicture src={pictureSrc} name={showName(filePath)} data-phone-media="image" />;
  }
  if (!pictureSrc && !window.ogb && !streaming && threadId) return <PhoneFile filePath={filePath} threadId={threadId} note={note} inline={inline} pictured={pictured}>{children}</PhoneFile>;
  return <DesktopFileLink filePath={filePath} base={base} threadId={threadId} note={note} card={Boolean(threadId && (pictureSrc || (window.ogb && (showKind(filePath) || cardFile(filePath)))))} pictureSrc={pictureSrc} inline={inline} pictured={pictured}>{children}</DesktopFileLink>;
}

/** A file a group holds a copy of: it opens from the room as the owner's link opens the file itself, and nothing on this PC is asked for the path. */
function SharedFileLink({ file, base, threadId, note, inline, children }: { file: RoomFile; base: string; threadId: string; note?: string; inline?: boolean; children?: ReactNode }) {
  const viewer = useMediaViewer();
  const picture = useContext(PictureContext);
  const [playing, setPlaying] = useState("");
  const room = { src: sharedFileUrl(base, file), type: file.type };
  const open = tapOpen({ path: file.name, type: file.type });
  const drawn = inline && open === "picture";
  useEffect(() => (drawn ? picture?.({ path: file.name, src: room.src, room: true }) : undefined), [drawn, picture, file.name, room.src]);
  if (playing) return <InlineAudio src={playing} name={file.name} autoPlay />;
  if (!window.ogb) {
    if (open === "picture" && !inline) return <ReadableImage src={room.src} name={file.name} alt="" data-phone-media="image" className="rounded-lg border border-hairline/30" />;
    if (open === "audio") return <InlineAudio src={room.src} name={file.name} />;
    if (open === "video") return <PhoneVideo src={room.src} name={file.name} />;
  }
  if (!inline && (showKind(file.name) || cardFile(file.name))) return <ShowCard threadId={threadId} path={file.name} note={note} room={room} />;
  return (
    <button type="button" onClick={(event) => { const opener = event.currentTarget; openFile({ threadId, path: file.name, ...room }, { view: viewer ? (media) => viewer.open(media, opener) : undefined, play: setPlaying }); }} title={file.name} data-file-link className="break-words text-left text-accent underline decoration-accent/40 hover:decoration-accent">
      {children}
    </button>
  );
}

/** A picture embedded by file path. Its file is only served once the reply is a saved message, so it waits for the stream to end. */
function LocalPicture({ src, name, alt }: { src: string; name?: string; alt?: string }) {
  const streaming = useContext(StreamingContext);
  if (streaming) return <>{alt}</>;
  return <ReadableImage src={src} name={name} alt={alt ?? ""} loading="lazy" className="rounded-lg border border-hairline/30" />;
}

function SavedMarkdownPicture({ src, ...props }: Omit<React.ComponentProps<typeof ReadableImage>, "src" | "displaySrc" | "onError"> & { src: string }) {
  const retry = usePictureRetry(src);
  return <ReadableImage src={src} displaySrc={retry.src} retryPicture onError={retry.onError} loading="lazy" className="rounded-lg border border-hairline/30" {...props} />;
}

/** A picture a sentence links to, drawn under the reply with the card's pane mark and file menu. A click opens the viewer; one that can't load draws nothing. */
function LinkedPicture({ threadId, path, src, room }: LinkedPictureTarget & { threadId: string }) {
  const [failed, setFailed] = useState(false);
  const [menuAt, setMenuAt] = useState<FileMenuAt | null>(null);
  if (failed) return null;
  const menu = (event: MouseEvent<HTMLElement>) => {
    if (room || !window.ogb?.openFile) return;
    event.preventDefault();
    event.stopPropagation();
    setMenuAt({ x: event.clientX, y: event.clientY, opener: event.currentTarget });
  };
  const badge = <span className={`${BADGE} right-1.5 top-1.5`}><PanelRight data-show-icon size={11} aria-hidden="true" /></span>;
  return (
    <div data-linked-picture onContextMenu={menu}>
      {src ? <SavedMarkdownPicture src={src} name={showName(path)} badge={badge} /> : <ReadableImage src={linkedFileSrc(threadId, path)} loading="lazy"
        className="rounded-lg border border-hairline/30" onError={() => setFailed(true)} badge={badge} />}
      <FileMenu at={menuAt} path={path} src={src} onOpen={() => src ? openFile({ threadId, path, src, picture: true }) : void openInApp(path).catch(() => {})} onClose={() => setMenuAt(null)} />
    </div>
  );
}

// Spoiler spans: GFM parses ~~text~~ to <del>; in bot messages that content
// is usually a spoiler (answers, plot points, surprises), not a deletion —
// hide it behind a tap-to-reveal chip instead of striking it through.
// Display only: the stored markdown, exports, and the model's own context
// all keep the raw ~~text~~.
function Spoiler({ children }: { children?: ReactNode }) {
  const { t } = useI18n();
  const [revealed, setRevealed] = useState(false);
  if (!revealed) {
    return (
      <span className="relative mx-px inline-block rounded px-1 py-px">
        <span
          aria-hidden="true"
          className="pointer-events-none select-none bg-raised text-transparent [&_*]:!text-transparent [&_a]:!no-underline"
        >
          {children}
        </span>
        <button
          type="button"
          aria-label={t("chat.revealSpoiler")}
          title={t("chat.revealSpoiler")}
          onClick={() => setRevealed(true)}
          className="absolute inset-0 rounded bg-raised/90"
        />
      </span>
    );
  }
  return (
    <span className="mx-px inline rounded px-1 py-px text-[13px] leading-relaxed text-ink underline decoration-dotted decoration-hairline underline-offset-2">
      {children}
      <button
        type="button"
        aria-label={t("chat.hideSpoiler")}
        title={t("chat.hideSpoiler")}
        onClick={() => setRevealed(false)}
        className="ml-1 rounded px-0.5 text-[11px] text-ink-secondary hover:text-ink"
      >
        Hide
      </button>
    </span>
  );
}

const OFFER_LANG = "text-import-offer";

const linkName = (href: string) => showName(decodeHref(href.replace(/[#?].*$/, "")));

/** The names two or more different links of a reply share, a line each. */
function sharedNames(text: string): string {
  const names = [...new Set([...text.matchAll(/\]\((?:<([^<>\n]+)>|([^\s)]+))/g)].map((match) => match[1] ?? match[2]!))].map(linkName);
  return names.filter((name, i) => names.indexOf(name) !== i).join("\n");
}

/** What tells such a link's card apart: its own words, else its folder's name. */
function cardNote(href: string, children: ReactNode, twins: string): string | undefined {
  const name = linkName(href);
  if (!twins.split("\n").includes(name)) return;
  const words = [children].flat().filter((child) => typeof child === "string").join("").trim();
  return words && words !== name ? words : decodeHref(href).split(/[\\/]/).at(-2);
}

// A bot's reply: text lines set apart, 14px between blocks, 20px above a heading.
// Code blocks and tables keep their own line height.
const ROOMY_TEXT = "leading-[1.65]";
const ROOMY_LIST = "space-y-2 pl-5.5 leading-[1.65] marker:text-accent-text";
// sized off the reply text, so a skin with larger text keeps headings above it;
// a heading stays font-semibold: the skins find headings by that class
const ROOMY_HEADING = "font-semibold text-ink [.chat-md>*+&]:mt-5";
// bold inside a link keeps the link color
const ROOMY_STRONG = "font-semibold text-ink [a_&]:text-current";

function ChatMarkdownComponent({
  text: source,
  streaming = false,
  whole = 0,
  baseDir,
  threadId,
  localLinks = true,
  localPages = localLinks,
  roomLinks,
  roomBase,
  pictured = false,
  savedPictures,
  importOffer = false,
  reply = false,
  row,
}: {
  text: string;
  streaming?: boolean;
  whole?: number;
  baseDir?: string | null;
  threadId?: string;
  /** False for text written on another PC: its file paths mean nothing here. */
  localLinks?: boolean;
  localPages?: boolean;
  /** The group's copies of files the text links, by href, and the room's address. */
  roomLinks?: Message["roomLinks"];
  roomBase?: string;
  /** The chat already shows this reply's picture, so its file links draw none. */
  pictured?: boolean;
  savedPictures?: Record<string, string>;
  /** The new-bot offer reply: its import prompt gets provider buttons. */
  importOffer?: boolean;
  /** A bot's reply bubble: roomier blocks, accent markers, firmer bold and headings. */
  reply?: boolean;
  /** The message this text is. */
  row?: string;
}) {
  const { text, marked } = useMemo(() => {
    const plain = spacedLinks(unwrapUserTags(source));
    // relabel the offer's own fence, so a quote of the prompt elsewhere in the reply gets no buttons
    const at = importOffer && !plain.includes(OFFER_LANG) ? importOfferFence(plain) : -1;
    return at < 0 ? { text: plain, marked: false } : { text: plain.slice(0, at) + "```" + OFFER_LANG + plain.slice(at + "```text".length), marked: true };
  }, [source, importOffer]);
  const twins = useMemo(() => sharedNames(text), [text]);
  const style = useReplyStyle();
  // the terminal skins keep their dense transcript
  const skin = useSkin();
  const roomy = reply && !isTerminalSkin(skin);
  const root = useRef<HTMLDivElement>(null);
  const seen = useRef(new WeakSet<Element>());
  const previousWhole = useRef(0);
  const previousStyle = useRef(style);
  const [pictures, setPictures] = useState<LinkedPictureTarget[]>([]);
  const picture = useCallback((target: LinkedPictureTarget) => {
    setPictures((targets) => [...targets, target]);
    return () => setPictures((targets) => targets.filter((item) => item !== target));
  }, []);
  // Live typing keeps its blocks once settled.
  const [split, setSplit] = useState(streaming);
  if (streaming && !split) setSplit(true);
  const { blocks, closed } = useMemo((): DrawnBlocks => {
    if (style === "paragraphs") return { blocks: streaming ? splitReplyBlocks(text, false, whole, settleStreamTail) : [text] };
    if (!split) return { blocks: [text] };
    const parts = streamBlocks(text);
    if (!streaming) return { blocks: parts };
    const tail = parts[parts.length - 1];
    const settled = settleStreamTail(tail);
    parts[parts.length - 1] = settled;
    // A reply that is over but not saved yet is shown whole: nothing more comes to finish its link.
    return { blocks: parts, closed: whole < source.length ? closeTail(tail, settled) : undefined };
  }, [split, text, source.length, streaming, style, whole]);
  useLayoutEffect(() => {
    const catchup = whole > previousWhole.current || whole >= text.length;
    const typing = blocks.length === 1 && !/\n[ \t]*\r?\n/.test(text);
    const fade = style === "paragraphs" && previousStyle.current === style && streaming && !catchup && !typing
      && document.visibilityState === "visible" && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    for (const child of root.current?.children ?? []) {
      if (!seen.current.has(child) && fade) child.animate?.(
        [{ opacity: 0, transform: "translateY(8px)" }, { opacity: 1, transform: "translateY(0)" }],
        { duration: MOTION_LARGE_MS, easing: EASE_STANDARD },
      );
      seen.current.add(child);
    }
    previousWhole.current = whole;
    previousStyle.current = style;
  }, [blocks, streaming, style, whole, text.length]);
  useEffect(() => {
    const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const stop = () => {
      if (media?.matches) root.current?.getAnimations?.({ subtree: true }).forEach((animation) => animation.cancel());
    };
    media?.addEventListener?.("change", stop);
    return () => media?.removeEventListener?.("change", stop);
  }, []);
  const components = useMemo(() => ({
    pre({ children }: { children?: ReactNode }) {
      // fenced code arrives as <pre><code class="language-x">…</code></pre>
      const child: any = Array.isArray(children) ? children[0] : children;
      const className: string = child?.props?.className ?? "";
      const lang = /language-([\w-]+)/.exec(className)?.[1] ?? "";
      // children can be a string OR an array of strings/nodes - flatten
      // strings only, so String() never comma-joins an array
      const flat = (n: any): string =>
        typeof n === "string" ? n : Array.isArray(n) ? n.map(flat).join("") : (n?.props?.children ? flat(n.props.children) : "");
      const code = flat(child?.props?.children).replace(/\n$/, "");
      const offer = marked && lang === OFFER_LANG;
      return <CodeBlock code={code} lang={offer ? "text" : lang} importOffer={offer} />;
    },
    img({ src, alt }: { src?: string; alt?: string }) {
      const name = src && (savedPictureName(savedPictures, src) ?? attachmentPictureName(src));
      if (name) return <SavedMarkdownPicture src={`/api/attachments/${name}`} name={showName(decodeHref(src.replace(/[#?].*$/, "")))} alt={alt} />;
      const shared = src && roomBase && roomLinks && Object.hasOwn(roomLinks, src) ? roomLinks[src] : undefined;
      if (shared) return <LocalPicture src={sharedFileUrl(roomBase!, shared)} name={shared.name} alt={alt} />;
      const local = src ? fileTarget(src, baseDir, localLinks, true) : "web";
      const linked = local !== "web" && local.path && threadId ? linkedFileSrc(threadId, local.path) : null;
      if (local !== "web") return linked ? <LocalPicture src={linked} alt={alt} /> : <>{alt}</>;
      return (
        <ReadableImage
          src={src}
          alt={alt ?? ""}
          loading="lazy"
          className="rounded-lg border border-hairline/30"
        />
      );
    },
    code({ children }: { children?: ReactNode }) {
      return (
        <code className="rounded bg-inset px-1 py-px text-[13px]">{children}</code>
      );
    },
    a({ href, children, "data-inline": inline, "data-waiting": waiting }: { href?: string; children?: ReactNode; "data-inline"?: string; "data-waiting"?: string }) {
      // a stripped target (javascript:, empty) would open the app origin
      if (!href) return waiting && waitsInBox(waiting, baseDir, localLinks) ? <span className="inline-block break-words">{children}</span> : <>{children}</>;
      const note = cardNote(href, children, twins);
      const shared = roomBase && threadId && roomLinks && Object.hasOwn(roomLinks, href) ? roomLinks[href] : undefined;
      if (shared) return <SharedFileLink file={shared} base={roomBase!} threadId={threadId!} note={note} inline={inline !== undefined}>{children}</SharedFileLink>;
      const name = savedPictureName(savedPictures, href);
      const local = fileTarget(href, baseDir, localLinks);
      if (name && href !== `/api/attachments/${name}`) {
        const filePath = local !== "web" && local.path || decodeHref(href.replace(/[#?].*$/, ""));
        return <LocalFileLink filePath={filePath} pictureSrc={`/api/attachments/${name}`} threadId={threadId} note={note} inline={inline !== undefined} pictured={pictured}>{children}</LocalFileLink>;
      }
      if (!name && local !== "web") {
        return local.path ? <LocalFileLink filePath={local.path} base={local.base} threadId={threadId} note={note} inline={inline !== undefined} pictured={pictured}>{children}</LocalFileLink> : <>{children}</>;
      }
      const look = "break-words text-accent underline decoration-accent/40 hover:decoration-accent";
      if (localPages && threadId && localPage(href)) return <PageLink href={href} threadId={threadId} className={look}>{children}</PageLink>;
      return (
        <a
          href={href}
          title={href}
          target="_blank"
          rel="noreferrer"
          className={look}
        >
          {children}
        </a>
      );
    },
    table({ children }: { children?: ReactNode }) {
      return (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-[13.5px]">{children}</table>
        </div>
      );
    },
    th({ children }: { children?: ReactNode }) {
      return (
        <th className="border-b border-hairline/40 px-2 py-1.5 text-left font-semibold">{children}</th>
      );
    },
    td({ children }: { children?: ReactNode }) {
      return <td className="border-b border-hairline/20 px-2 py-1.5 align-top">{children}</td>;
    },
    p({ children }: { children?: ReactNode }) {
      return <p className={roomy ? ROOMY_TEXT : undefined}>{children}</p>;
    },
    strong({ children }: { children?: ReactNode }) {
      return <strong className={roomy ? ROOMY_STRONG : undefined}>{children}</strong>;
    },
    ul({ children }: { children?: ReactNode }) {
      return <ul className={roomy ? `list-disc ${ROOMY_LIST}` : "list-disc space-y-1 pl-5"}>{children}</ul>;
    },
    ol({ children, start }: { children?: ReactNode; start?: number }) {
      return <ol start={start} className={roomy ? `list-decimal ${ROOMY_LIST}` : "list-decimal space-y-1 pl-5"}>{children}</ol>;
    },
    h1({ children }: { children?: ReactNode }) {
      return <div className={roomy ? `${ROOMY_HEADING} text-[1.25em]` : "mt-2 text-[16px] font-semibold"}>{children}</div>;
    },
    h2({ children }: { children?: ReactNode }) {
      return <div className={roomy ? `${ROOMY_HEADING} text-[1.18em]` : "mt-2 text-[15.5px] font-semibold"}>{children}</div>;
    },
    h3({ children }: { children?: ReactNode }) {
      return <div className={roomy ? `${ROOMY_HEADING} text-[1.1em]` : "mt-1.5 font-semibold"}>{children}</div>;
    },
    h4({ children }: { children?: ReactNode }) {
      return <div className={roomy ? `${ROOMY_HEADING} text-[1.05em]` : "mt-1.5 font-semibold"}>{children}</div>;
    },
    h5({ children }: { children?: ReactNode }) {
      return <div className={roomy ? ROOMY_HEADING : "mt-1.5 text-[14px] font-semibold"}>{children}</div>;
    },
    h6({ children }: { children?: ReactNode }) {
      return <div className={roomy ? ROOMY_HEADING : "mt-1.5 text-[13.5px] font-semibold text-ink-secondary"}>{children}</div>;
    },
    blockquote({ children }: { children?: ReactNode }) {
      return (
        <blockquote className="border-l-2 border-hairline pl-3 text-ink-secondary">{children}</blockquote>
      );
    },
    del({ children }: { children?: ReactNode }) {
      return <Spoiler>{children}</Spoiler>;
    },
    hr() {
      return <hr className="border-hairline/40" />;
    },
  }), [baseDir, threadId, localLinks, localPages, roomLinks, roomBase, pictured, savedPictures, marked, roomy, twins]);
  return (
    <StreamingContext.Provider value={streaming}><RowContext.Provider value={row}>
      <PictureContext.Provider value={picture}>
        <div ref={root} className={roomy ? "chat-md min-w-0 [&>*+*]:mt-3.5" : "chat-md min-w-0 [&>*+*]:mt-2"}>
          {blocks.map((block, i) => (
            <MarkdownBlock key={i} text={block} closed={i === blocks.length - 1 ? closed : undefined} components={components} />
          ))}
          {threadId && [...new Map(pictures.map((target) => [target.src ?? target.path, target])).entries()].map(([key, target]) => (
            <LinkedPicture key={key} threadId={threadId} {...target} />
          ))}
        </div>
      </PictureContext.Provider>
    </RowContext.Provider></StreamingContext.Provider>
  );
}

export const ChatMarkdown = memo(ChatMarkdownComponent);
