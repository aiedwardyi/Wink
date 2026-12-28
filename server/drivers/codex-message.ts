import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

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
  let depth = 0;
  for (const match of row.matchAll(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[{}]/g)) {
    if (match[0] === "{") depth++;
    if (match[0] === "}" && --depth === 0) return match.index === row.length - 1;
  }
  return false;
}

export function codexMessage(text: string): string {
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
  const tree = fromMarkdown(plain, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  const visit = (node: typeof tree | (typeof tree)["children"][number]) => {
    if ((node.type === "code" || node.type === "blockquote") && node.position) {
      for (let n = node.position.start.line; n <= node.position.end.line; n++) commands.delete(n);
    } else if ("children" in node) node.children.forEach(visit);
  };
  visit(tree);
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

// A row alone can't tell a code block from an indented line, so every tag goes here and codexMessage decides on the whole reply.
const taggedCommand = (row: string) => commandRow(row.replace(/<\/?user\d+>/g, "").trim());

export class CodexMessageStream {
  private draft = "";
  private pending = "";
  private boundary?: RegExp;
  private splitName = false;
  private sent = 0;

  push(delta: string): string {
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
    const next = check && (this.splitName || rows.some(taggedCommand)) ? codexMessage(this.draft + ready).slice(this.sent) : ready;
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
    const text = codexMessage(raw);
    const delta = !this.sent || raw === this.draft + this.pending ? text.slice(this.sent) : "";
    return { text, delta };
  }
}
