import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

import { localFilePath, WINDOWS_PATH } from "../../shared/markdown-file-target.ts";
import { markdownPictureTargets } from "../../shared/markdown-pictures.ts";
import { unwrapUserTags } from "../../shared/user-tags.ts";

const LINE = /(\r\n?|[\n\u2028\u2029])/;
const PENDING = /(?:^|\r\n?|[\n\u2028\u2029])[^\S\r\n\u2028\u2029]*(?:<\/?user\d+>[^\S\r\n\u2028\u2029]*)*(?:(:(?::[\w-]*(\{.*)?)?)|(<[^>\r\n\u2028\u2029]*))?$/;

function boundary(held: RegExpExecArray | null) {
  if (!held) return;
  const [, command, args, tag] = held;
  if (args) return LINE;
  if (tag) return /[>\r\n\u2028\u2029]/;
  if (!command) return /[\S\r\n\u2028\u2029]/;
  if (command !== ":") return /[^\w-]/;
}

function commandRow(row: string) {
  if (!/^::[a-zA-Z][\w-]*\{.*\}$/.test(row)) return false;
  if (/^::[a-zA-Z][\w-]*\{\s*[-a-zA-Z][\w-]*\s*:/.test(row)) return false;
  let depth = 0;
  for (const match of row.matchAll(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[{}]/g)) {
    if (match[0] === "{") depth++;
    if (match[0] === "}" && --depth === 0) return match.index === row.length - 1;
  }
  return false;
}

// Rows of a code block or a quote, where a command is an example.
function exampleRows(plain: string) {
  const lines = new Set<number>();
  const tree = fromMarkdown(plain, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  const visit = (node: typeof tree | (typeof tree)["children"][number]) => {
    if ((node.type === "code" || node.type === "blockquote") && node.position) {
      for (let n = node.position.start.line; n <= node.position.end.line; n++) lines.add(n);
    } else if ("children" in node) node.children.forEach(visit);
  };
  visit(tree);
  return lines;
}

const ARGS = String.raw`(?:"[^"\r\n\u2028\u2029]*"|'[^'\r\n\u2028\u2029]*'|[^{}"'\r\n\u2028\u2029])*`;
const CODE = new RegExp(String.raw`(?<!:):codex-[a-zA-Z][\w-]*\{(?!\s*[-a-zA-Z][\w-]*\s*:)(${ARGS})\}`, "g");
const PART = new RegExp(String.raw`(?<!:):(?:c(?:o(?:d(?:ex?)?)?)?|codex-[\w-]*(?:\{${ARGS}(?:"[^"\r\n\u2028\u2029]*|'[^'\r\n\u2028\u2029]*)?)?)?$`);
// After a letter, digit or emoji the colon is the sentence's own and stays.
const OWN_COLON = /(?:^|[\s\p{P}|>])$/u;
const CODE_SPAN = /(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)/g;
const ROW_END = /^(?:[^\S\r\n\u2028\u2029]|<\/?user\d+>)*(?:([\r\n\u2028\u2029])|(?:<[^>\r\n\u2028\u2029]*)?$)/;
const slashes = (path: string) => WINDOWS_PATH.test(path) ? path.replaceAll("\\", "/").toLowerCase() : path;

function fileLink(args: string) {
  const [, double, single] = /(?:^|\s)path\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(args) ?? [];
  const given = (double ?? single ?? "").trim();
  const path = (/^file:/i.test(given) && localFilePath(given) || given).replace(/(?<!^)\\\\/g, "\\").replace(/[\\/]+$/, "");
  const name = path.split(/[\\/]/).pop()!.replace(/[\\[\]`*<]|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, "\\$&");
  if (!path.startsWith("/") && !WINDOWS_PATH.test(path)) return { text: name };
  const target = path.replace(/[%#?<>()]/g, (sign) => `%${sign.charCodeAt(0).toString(16).toUpperCase()}`);
  return { path, text: `[${name}](${/\s/.test(target) ? `<${target}>` : target})` };
}

/** Turns `:codex-<name>{path="..."}` into the file link a bot writes. A row with nothing to show becomes a `::` row, which hideCommands drops. */
class CodexLinks {
  out = "";
  private held = "";
  private before = "";

  push(delta: string, end = false): string {
    const text = this.before + this.held + delta;
    let at = this.before.length;
    let shown = "";
    const take = (to: number, as = text.slice(at, to)) => {
      this.out += as;
      shown += as;
      at = to;
    };
    const stop = (from: number) => {
      take(from);
      this.held = text.slice(at);
      const sent = text.slice(Math.max(0, at - 2), at);
      this.before = sent.endsWith(":") ? sent : sent.slice(-1);
      return shown;
    };
    const start = (index: number) => Math.max(at, OWN_COLON.test(text.slice(0, index)) ? index : index + 1);
    if (!text.includes(":")) return stop(text.length);
    for (const match of text.matchAll(CODE)) {
      const from = start(match.index);
      const to = match.index + match[0].length;
      const rest = text.slice(to);
      take(from);
      const row = this.out.split(LINE).at(-1)!;
      const tick = /`+/.exec(row.replace(CODE_SPAN, ""))?.[0];
      const { path, text: link } = fileLink(unwrapUserTags(match[1]!));
      const alone = !row.replace(/<\/?user\d+>/g, "").trim() && ROW_END.exec(rest);
      if (!end && (tick ? !LINE.test(rest) : alone && !alone[1])) return stop(from);
      const plain = unwrapUserTags((this.out + match[0]).replace(/\r\n?|[\u2028\u2029]/g, "\n"));
      const example = tick && new RegExp(`(?<!\`)${tick}(?!\`)`).test(rest.split(LINE)[0]!);
      if (example || exampleRows(plain).has(plain.split("\n").length)) take(to);
      else if (alone && (!link || (path && markdownPictureTargets(this.out).some(({ href }) => slashes(localFilePath(href) ?? "") === slashes(path))))) take(to, "::codex-x{}");
      else take(to, link);
    }
    const part = end ? null : PART.exec(text);
    return stop(part ? start(part.index) : text.length);
  }
}

export function codexMessage(text: string): string {
  return hideCommands(new CodexLinks().push(text, true));
}

function hideCommands(text: string): string {
  if (!text.includes("::")) return text;
  const raw = text.split(LINE);
  // Unwrapping a tag between CR and LF must not turn two rows into one.
  const plain = unwrapUserTags(text.replace(/\r\n?|[\u2028\u2029]/g, "\n"));
  const rows = plain.split("\n");
  const commands = new Set<number>();
  for (let i = 0; i < rows.length; i++) {
    if (commandRow(rows[i]!.trim())) commands.add(i + 1);
  }
  if (!commands.size) return text;
  for (const n of exampleRows(plain)) commands.delete(n);
  if (!commands.size) return text;
  let shown = "";
  let separator = "";
  for (let i = 0; i < raw.length; i += 2) {
    let row = raw[i]!;
    if (commands.has(i / 2 + 1)) {
      // Preserve a peer tag around a reply that continues on another line.
      row = (row.slice(0, row.indexOf("::")) + row.slice(row.lastIndexOf("}") + 1)).trim();
      if (!row || /^<user\d+><\/user\d+>$/.test(row)) continue;
    }
    shown += separator + row;
    separator = raw[i + 1] ?? "";
  }
  return unwrapUserTags(shown).trim() ? shown : "";
}

// A row alone can't tell a code block from an indented line, so every tag goes here and hideCommands decides on the whole reply.
const taggedCommand = (row: string) => commandRow(row.replace(/<\/?user\d+>/g, "").trim());

export class CodexMessageStream {
  private links = new CodexLinks();
  private draft = "";
  private pending = "";
  private boundary?: RegExp;
  private splitName = false;
  private sent = 0;

  push(delta: string): string {
    const linked = this.links.push(delta);
    return linked && this.show(linked);
  }

  private show(delta: string): string {
    if (this.boundary && !this.boundary.test(delta)) {
      this.pending += delta;
      return "";
    }
    const plain = this.sent && !this.pending && !LINE.test(delta);
    // Hold a possible command and the preceding line break until the row is settled.
    const tail = this.pending + delta;
    const held = plain ? null : PENDING.exec(tail);
    this.pending = tail;
    this.boundary = boundary(held);
    const ready = held ? tail.slice(0, held.index) : tail;
    if (!ready) return "";
    // A tag inside the name can turn an already streamed fragment into a command.
    this.splitName ||= /::?[\w-]*</.test(ready);
    const check = ready.includes("::") && (this.splitName || (!plain && ready.includes("}")));
    const rows = check ? ready.split(LINE) : [];
    const next = check && (this.splitName || rows.some(taggedCommand)) ? hideCommands(this.draft + ready).slice(this.sent) : ready;
    if (!next || (!this.sent && !unwrapUserTags(next).trim())) return "";
    this.sent += next.length;
    // A removed last row still owns the preceding break if more text follows.
    if (!held || !check || !taggedCommand(rows.at(-1)!)) {
      this.draft += ready;
      this.pending = held?.[0] ?? "";
      if (check && LINE.test(ready)) this.splitName = /::?[\w-]*</.test(rows.at(-1)!);
    }
    return next;
  }

  finish(raw: string) {
    const linked = new CodexLinks().push(raw, true);
    const rest = this.links.push("", true);
    const last = rest && linked === this.links.out ? this.show(rest) : "";
    const text = hideCommands(linked);
    const delta = !this.sent || linked === this.draft + this.pending ? text.slice(this.sent) : "";
    return { text, delta: last + delta };
  }
}
