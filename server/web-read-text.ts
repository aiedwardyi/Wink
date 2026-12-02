// Page bytes to readable text, and the bot-check pages that must count as blocked.
import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";

export const TEXT_CAP = 8_000;

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "-", mdash: "-", hellip: "...", rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"', copy: "(c)", reg: "(R)", trade: "(TM)", middot: "·", bull: "*" };

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === "#") {
      const point = code[1]?.toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(point) && point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : whole;
    }
    return NAMED[code.toLowerCase()] ?? whole;
  });
}

// Raw-text elements skipped whole; hidden ones keep their tags (for <meta>) but not their text.
const RAW = new Set(["script", "style", "noscript", "svg", "template", "iframe", "canvas", "title", "textarea"]);
// A <form> keeps its text: ASP.NET, SharePoint, DNN and many Korean boards wrap the whole page in one; its controls (button, select, textarea) still drop.
const HIDDEN = new Set(["head", "nav", "header", "footer", "aside", "button", "select"]);
const BLOCK = new Set(["p", "div", "section", "article", "main", "blockquote", "pre", "table", "tr", "ul", "ol", "dl", "dt", "dd", "figure", "figcaption"]);
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);

function attribute(tag: string, name: string): string | undefined {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(tag);
  return match ? (match[1] ?? match[2] ?? match[3] ?? "") : undefined;
}

/** Where a tag ends: the first ">" outside a quoted attribute value, as browsers read it; -1 when a value never closes. */
function tagEnd(html: string, from: number): number {
  let i = from;
  while (i < html.length) {
    const c = html[i];
    if (c === ">") return i;
    i++;
    if (c !== "=") continue;
    while (i < html.length && " \t\n\r\f".includes(html[i]!)) i++;
    const quote = html[i];
    if (quote !== '"' && quote !== "'") continue;
    const close = html.indexOf(quote, i + 1);
    if (close < 0) return -1;
    i = close + 1;
  }
  return -1;
}

function tidy(raw: string): string {
  return decodeEntities(raw)
    .split("\n")
    .map((line) => line.replace(/[ \t\u00a0]+/g, " ").trim())
    .filter((line, index, lines) => line || (index > 0 && lines[index - 1]))
    .join("\n")
    .trim();
}

export type PageText = { title: string; description: string; text: string };

// Link text is wrapped in these while the page is read, so the menu skip can tell a link list from prose.
const LINK_OPEN = "\u0001";
const LINK_CLOSE = "\u0002";
/** A line with this many non-link, non-space chars, more than its link chars, is prose: the main text starts there. */
const PROSE_CHARS = 40;
/** Link text before the first prose line that counts as a menu worth skipping: a quarter of a part. */
const MENU_LINK_CHARS = 2_000;

/**
 * The text with a leading menu or table of contents dropped: the link lines before the first prose line, when they
 * are long and the page has more text after them than before (a page that is all links, like a board list, stays).
 */
function skipMenu(marked: string): string {
  const lines = marked.split("\n");
  const clean = (line: string) => (line.includes(LINK_OPEN) || line.includes(LINK_CLOSE) ? line.replace(/[\u0001\u0002]/g, "").replace(/ +/g, " ").trim() : line);
  const links: boolean[] = [];
  let menu = 0;
  let lead = 0;
  let prose = -1;
  for (let index = 0; index < lines.length && prose < 0; index++) {
    let link = 0;
    let plain = 0;
    let inLink = false;
    for (const ch of lines[index]!) {
      if (ch === LINK_OPEN) inLink = true;
      else if (ch === LINK_CLOSE) inLink = false;
      else if (ch !== " " && ch !== "-" && ch !== "|" && ch !== "#") inLink ? link++ : plain++;
    }
    if (plain >= PROSE_CHARS && plain > link) prose = index;
    else {
      links.push(link > 0 && link >= plain);
      lead += link + plain;
      if (link >= plain) menu += link;
    }
  }
  const after = prose < 0 ? 0 : clean(lines.slice(prose).join("\n")).length;
  const kept = menu >= MENU_LINK_CHARS && after >= lead ? lines.filter((line, index) => index >= prose || !(links[index] || line.trim() === "-")) : lines;
  // tidy's blank-line rule again, so a page with no menu reads exactly as before.
  return kept
    .map(clean)
    .filter((line, index, all) => line || (index > 0 && all[index - 1]))
    .join("\n")
    .trim();
}

/**
 * The page's main text: the biggest <article> or <main>, else the body, minus navigation chrome.
 * One left-to-right pass with indexOf, so hostile markup (unclosed tags, comments) stays linear.
 */
export function htmlToText(html: string): PageText {
  const metas = new Map<string, string>();
  let title = "";
  const body: string[] = [];
  const regions: string[][] = [];
  let region: string[] | null = null;
  let regionDepth = 0;
  let hidden = 0;
  if (html.includes(LINK_OPEN) || html.includes(LINK_CLOSE)) html = html.replace(/[\u0001\u0002]/g, "");
  const emit = (piece: string) => {
    if (hidden) return;
    body.push(piece);
    region?.push(piece);
  };
  let pos = 0;
  while (pos < html.length) {
    const open = html.indexOf("<", pos);
    if (open < 0) {
      emit(html.slice(pos));
      break;
    }
    if (open > pos) emit(html.slice(pos, open));
    if (html.startsWith("<!--", open)) {
      const close = html.indexOf("-->", open + 4);
      if (close < 0) break;
      pos = close + 3;
      continue;
    }
    const name = /^<(\/?)([a-zA-Z][a-zA-Z0-9-]*)/.exec(html.slice(open, open + 40));
    const special = html[open + 1] === "!" || html[open + 1] === "?";
    if (!name && !special) {
      emit("<");
      pos = open + 1;
      continue;
    }
    const end = name ? tagEnd(html, open + name[0].length) : html.indexOf(">", open + 1);
    if (end < 0) break;
    pos = end + 1;
    if (!name) continue;
    const closing = name[1] === "/";
    const tag = name[2]!.toLowerCase();
    if (!closing && RAW.has(tag)) {
      const finish = new RegExp(`</${tag}\\s*>`, "gi");
      finish.lastIndex = pos;
      const found = finish.exec(html);
      if (tag === "title" && !title) title = html.slice(pos, found ? found.index : Math.min(html.length, pos + 2000)).slice(0, 2000);
      if (!found) break;
      pos = found.index + found[0].length;
      continue;
    }
    if (tag === "meta" && !closing) {
      const tagText = html.slice(open, end);
      const key = (attribute(tagText, "property") ?? attribute(tagText, "name"))?.toLowerCase();
      const content = attribute(tagText, "content");
      if (key && content !== undefined && !metas.has(key)) metas.set(key, content);
      continue;
    }
    if (HIDDEN.has(tag)) {
      if (!VOID.has(tag) && !html.slice(open, end).endsWith("/")) hidden = Math.max(0, hidden + (closing ? -1 : 1));
      continue;
    }
    if (tag === "article" || tag === "main") {
      if (!closing && regionDepth++ === 0 && !hidden) regions.push((region = []));
      if (closing && regionDepth > 0 && --regionDepth === 0) region = null;
      emit("\n");
      continue;
    }
    const heading = /^h([1-6])$/.exec(tag);
    if (heading) emit(closing ? "\n" : `\n\n${"#".repeat(Number(heading[1]))} `);
    else if (tag === "li" && !closing) emit("\n- ");
    else if (tag === "a") emit(closing ? LINK_CLOSE : LINK_OPEN);
    else if (tag === "br" || tag === "hr") emit("\n");
    else if (BLOCK.has(tag)) emit("\n");
    else if (closing && (tag === "td" || tag === "th")) emit(" | ");
  }
  const meta = (key: string) => decodeEntities(metas.get(key) ?? "").trim();
  const best = regions.map((parts) => skipMenu(tidy(parts.join("")))).sort((a, b) => b.length - a.length)[0] ?? "";
  return {
    title: decodeEntities(title).replace(/\s+/g, " ").trim() || meta("og:title"),
    description: meta("og:description") || meta("description") || meta("twitter:description"),
    text: best.length >= 300 ? best : skipMenu(tidy(body.join(""))),
  };
}

// Marks only a challenge page carries: always a block.
const CHALLENGES: Array<[RegExp, string]> = [
  [/<title>\s*just a moment/i, "Cloudflare bot check (Just a moment)"],
  [/cf-browser-verification|cf_chl_/i, "Cloudflare bot check"],
  [/attention required! \| cloudflare/i, "Cloudflare block page"],
  [/blocked by network security/i, "site's network security block"],
  [/js_challenge/i, "JavaScript challenge page"],
  [/px-captcha|_pxcaptcha/i, "PerimeterX bot check"],
  [/_incapsula_resource|incapsula incident/i, "Imperva bot check"],
  [/access denied[\s\S]{0,400}reference #[\d.a-f]+/i, "Akamai access denied page"],
];
// Scripts and widgets a normal page may also carry: a block only when the page has little text.
const SHORT_CHALLENGES: Array<[RegExp, string]> = [
  [/challenge-platform|cf-turnstile/i, "Cloudflare bot check"],
  [/captcha-delivery\.com|datadome/i, "DataDome bot check"],
  [/g-recaptcha|h-captcha|hcaptcha\.com|verify (?:that )?you are (?:a )?human|are you a robot|unusual traffic/i, "CAPTCHA page"],
  [/sign ?in to (?:continue|view|see)|log ?in to (?:continue|view|see)|join now to see/i, "login wall"],
  [/enable javascript (?:and cookies )?to continue|please enable js/i, "JavaScript-only bot check"],
  // An article may quote it; PerimeterX's own page says little else.
  [/press (?:&amp;|&) hold/i, "PerimeterX bot check"],
];
const AUTH_PATH = /\/(login|signin|sign-in|sign_in|authwall|checkpoint|uas\/login|accounts\/login|i\/flow\/login)(\/|\?|$)/i;

/** A page that is a bot check, CAPTCHA or login wall rather than the content; null when it looks real. A sign-in address counts only when a redirect led there (a page about signing in is a page). */
export function challengeReason(html: string, finalUrl: URL, text: string, askedUrl: URL = finalUrl): string | null {
  const redirected = finalUrl.origin !== askedUrl.origin || finalUrl.pathname !== askedUrl.pathname;
  if (redirected && (AUTH_PATH.test(finalUrl.pathname + finalUrl.search) || /^accounts\.google\.com$|^login\./i.test(finalUrl.hostname))) return "login wall (redirected to sign-in)";
  const head = html.slice(0, 60_000);
  for (const [pattern, reason] of CHALLENGES) if (pattern.test(head)) return reason;
  if (text.length < 1_500) for (const [pattern, reason] of SHORT_CHALLENGES) if (pattern.test(head)) return reason;
  return null;
}

// PDF text: pdf.js in a worker thread, started for one PDF and ended after it, so the server never holds pdf.js or blocks on a parse.
const PDF_HEAP_MB = 512;
const isSpace = (c: string) => c === " " || c === "\n" || c === "\r" || c === "\t" || c === "\f" || c === "\0";

function pdfWorker(): URL {
  const source = new URL("./web-read-pdf-worker.ts", import.meta.url);
  return existsSync(source) ? source : new URL("./web-read-pdf-worker.js", import.meta.url);
}

/** Every page's text in a PDF; "" when it looks scanned or garbled, or the parse failed (`error`) or ran past `signal`. */
export async function pdfToText(buffer: Buffer, signal: AbortSignal): Promise<{ text: string; error?: string }> {
  if (signal.aborted) return { text: "" };
  // A hostile PDF runs its own worker out of memory, not the server.
  const worker = new Worker(pdfWorker(), { workerData: buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.length), resourceLimits: { maxOldGenerationSizeMb: PDF_HEAP_MB } });
  let reply: { text: string; error?: string };
  try {
    reply = await new Promise((resolve) => {
      const done = (got: { text: string; error?: string }) => {
        signal.removeEventListener("abort", stop);
        resolve(got);
      };
      const stop = () => done({ text: "" });
      signal.addEventListener("abort", stop, { once: true });
      worker.once("message", (got: { text?: unknown; error?: unknown }) => done({ text: typeof got.text === "string" ? got.text : "", ...(typeof got.error === "string" ? { error: got.error.slice(0, 200) } : {}) }));
      worker.once("error", (error: Error) => done({ text: "", error: error.message.slice(0, 200) }));
      worker.once("exit", stop);
    });
  } finally {
    await worker.terminate();
  }
  const raw = reply.text;
  // Control chars are glyph codes with no Unicode mapping, not text.
  let text = "";
  for (const ch of raw) {
    const code = ch.charCodeAt(0);
    text += code < 32 && ch !== "\n" ? (code === 9 ? " " : "") : code === 127 ? "" : ch;
  }
  text = text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  let letters = 0;
  let visible = 0;
  let run = 0;
  for (const ch of text) {
    const letter = /\p{L}/u.test(ch);
    if (!isSpace(ch)) visible++;
    run = letter ? run + 1 : 0;
    if (run === 2) letters += 2;
    else if (run > 2) letters++;
  }
  return { text: letters >= Math.max(40, visible * 0.5) ? text : "", ...(reply.error ? { error: reply.error } : {}) };
}

/** The body as text in the charset the server or the page declares; UTF-8 when none or unknown. */
export function bodyText(body: Buffer, contentType = ""): string {
  const declared = /charset=["']?([\w.:-]+)/i.exec(contentType)?.[1]
    ?? /<meta[^>]{0,200}?charset=["']?([\w.:-]+)/i.exec(body.subarray(0, 2048).toString("latin1"))?.[1];
  try {
    return new TextDecoder(declared ?? "utf-8").decode(body);
  } catch {
    return body.toString("utf8");
  }
}

export function capText(text: string, cap = TEXT_CAP): string {
  return text.length <= cap ? text : `${text.slice(0, cap)}\n[truncated: showing ${cap.toLocaleString("en-US")} of ${text.length.toLocaleString("en-US")} chars]`;
}

/** What one read shows of a page; later parts are opt-in by address: url#p2, or url#find=words. */
export const PART_CHARS = TEXT_CAP;

/** Where each part starts: every PART_CHARS chars, one earlier when the cut would split a surrogate pair. */
export function partStarts(text: string): number[] {
  const starts = [0];
  for (let at = PART_CHARS; at < text.length; at = starts.at(-1)! + PART_CHARS) {
    const code = text.charCodeAt(at - 1);
    starts.push(code >= 0xd800 && code <= 0xdbff ? at - 1 : at);
  }
  return starts;
}

/** Which part a read asks for, from its address's hash: #p3 or #find=some words; null for the first part. */
export type PartAsk = { part: number } | { find: string };

export function partAsk(hash: string): PartAsk | null {
  const part = /^#p(\d{1,7})$/i.exec(hash);
  if (part) return { part: Number(part[1]) };
  const find = /^#find=(.+)$/is.exec(hash);
  if (!find) return null;
  let words = find[1]!.replace(/\+/g, " ");
  try {
    words = decodeURIComponent(words);
  } catch {}
  words = words.replace(/\s+/g, " ").trim().slice(0, 200);
  return words ? { find: words } : null;
}

const n = (value: number) => value.toLocaleString("en-US");

/**
 * One part of a page and the line under it that says how to open the others. `later` is true for a part past the
 * first or a find, the reads a bot chose to make.
 */
export function pageView(text: string, ask: PartAsk | null, url: string): { text: string; line: string; later: boolean } {
  const starts = partStarts(text);
  const count = starts.length;
  const range = `${url}#p1 to #p${count}`;
  let part = 1;
  let found = "";
  if (ask && "part" in ask) {
    if (ask.part < 1 || ask.part > count) return { text: "", line: `[This page has ${count} part${count === 1 ? "" : "s"}: ${range}.]`, later: true };
    part = ask.part;
  } else if (ask) {
    const lower = text.toLowerCase();
    const phrase = new RegExp(ask.find.toLowerCase().split(" ").map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+"), "g");
    const hits = new Set<number>();
    for (const match of lower.matchAll(phrase)) hits.add(partOf(starts, match.index));
    if (hits.size) {
      [part] = hits;
      const more = [...hits].slice(1, 6);
      found = `Found "${ask.find}" in part ${part}${more.length ? ` (also in part${more.length > 1 ? "s" : ""} ${more.join(", ")}${hits.size > 6 ? ", ..." : ""})` : ""}. `;
    } else {
      // No exact phrase: the part holding the most of its words.
      const words = [...new Set(ask.find.toLowerCase().split(" ").filter((word) => word.length > 1))];
      const scores = starts.map((start, index) => {
        const slice = lower.slice(start, starts[index + 1] ?? lower.length);
        return words.filter((word) => slice.includes(word)).length;
      });
      const best = Math.max(0, ...scores);
      if (!best) return { text: "", line: `[No part of this page has "${ask.find}". It has ${count} part${count === 1 ? "" : "s"}: ${range}.]`, later: true };
      part = scores.indexOf(best) + 1;
      found = `No exact "${ask.find}"; part ${part} has ${best} of its ${words.length} words. `;
    }
  }
  const start = starts[part - 1]!;
  const end = starts[part] ?? text.length;
  const later = ask !== null;
  if (count === 1) return { text, line: found ? `\n[${found.trim()}]` : "", later };
  return { text: text.slice(start, end), line: `\n[${found}Part ${part} of ${count} (chars ${n(start + 1)}-${n(end)} of ${n(text.length)}). Other parts: ${range}; ${url}#find=words opens the part with those words.]`, later };
}

function partOf(starts: number[], at: number): number {
  let part = 1;
  while (part < starts.length && starts[part]! <= at) part++;
  return part;
}
