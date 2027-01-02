import { tooLongLine } from "../shared/too-long.ts";
import { clipText, clipTextHead, estimateContextTokens, nativeReplayBudget } from "./context-compaction.ts";
import { GLIMMER_CHAT_SHARE } from "./drivers/local-inject.ts";
import { replayExchanges } from "./replay-exchanges.ts";
import { REPLY_MARKER, type ReplayMessage } from "./turn-context.ts";

// Jennova's first request in a real chat: 62,500 bytes were 17,458 tokens, and 13,129 of them her CLI's own text and tools.
const BYTES_PER_TOKEN = 3.5;
const OWN_BYTES = 13_300;
/** What the last question and answer may take while files and asks still give way. */
export const PAIR_BYTES = 1_536;
const RECORD_BYTES = 1_024;
const OMITTED_BYTES = 48;

const bytes = (text: string) => Buffer.byteLength(text);
const clip = (text: string, max: number) => clipText(text, Math.max(0, Math.floor(max / 3)));

interface Line { role: "user" | "assistant"; text: string }

interface Room {
  /** the model's whole window in tokens */
  window: number;
  ownTools: boolean;
  system: string;
  /** tokens a resumed session holds already, its system text and tools with them */
  held?: number;
}

export interface StartText extends Room {
  text: string;
  /** what goes instead when the engine lost its session */
  fallback?: string;
  /** Notes and message: nothing from here on gives way. Without it the last question in the history is the message. */
  prompt?: string;
  history: () => ReplayMessage[];
  nativeHistory?: boolean;
  files?: string;
  /** the task record and the asks, as they stand in the text */
  record: string[];
}

export interface FittedText {
  text: string;
  nativeHistory?: { before: string; lines: readonly Line[] };
  itemTokens?: number;
  fallback?: string;
  overhead?: number;
  /** tokens past the share that a note may take to go whole */
  spare?: number;
}

/** The bytes one start's text may take. Jennova's CLI shortens a session past its share; any other engine only has to take it. */
export function textRoom({ window, ownTools, system, held }: Room, share = ownTools ? GLIMMER_CHAT_SHARE : 1): number {
  const all = Math.floor(window * share * BYTES_PER_TOKEN);
  return held === undefined ? all - (ownTools ? OWN_BYTES : 0) - bytes(system) : all - Math.ceil(held * BYTES_PER_TOKEN);
}

/** The lines that may go along with a message and still leave half the window to everything else. */
export function alongside<T extends { text?: string }>(lines: T[], message: string, room: Pick<Room, "window" | "ownTools">): T[] {
  let left = textRoom({ ...room, system: "" }, 1) / 2 - bytes(message);
  return lines.filter(({ text = "" }) => bytes(text) <= left && (left -= bytes(text)) >= 0);
}

const labelOf = (line: string) => /^(?:-- [^\n]+ --\n)?(?:User|Assistant(?: \(on \w+\))?): /.exec(line)?.[0] ?? "";

/** The last question and answer first, then as many lines before them as fit. */
function newest(lines: readonly ReplayMessage[], max: number, message: boolean, fitted?: (lines: Line[]) => void): string {
  const all = lines.map((line) => line.text).join("\n");
  if (!fitted && bytes(all) <= max) return all;
  const itemBytes = (text: string) => fitted ? Math.ceil(replayItemTokens([{ text }]) * BYTES_PER_TOKEN) : 0;
  const size = (rows: Line[]) => bytes(rows.map((row) => row.text).join("\n")) + (fitted ? Math.ceil(replayItemTokens(rows) * BYTES_PER_TOKEN) : 0);
  // Measured with the count it goes out with: one digit more can cost a token.
  const counted = (rows: Line[]) => {
    const gone = lines.length - rows.length;
    return gone && rows.length ? [{ ...rows[0]!, text: `[Wink omitted ${gone} history items]\n${rows[0]!.text}` }, ...rows.slice(1)] : rows;
  };
  const mixed = lines.some(row => row.helper) && lines.some(row => row.role === "user" && !row.helper);
  if (mixed) {
    const gap = (count: number) => `[Wink omitted ${count} history items]`;
    const selected = replayExchanges(lines, {
      room: max + 1, line: (_, text) => text, cost: text => bytes(text) + (/^\[Wink omitted \d+ history items\]$/.test(text) ? 0 : itemBytes(text)) + 1,
      gap,
    });
    if (selected) {
      if (size(selected.kept) <= max) {
        fitted?.(selected.kept);
        return selected.kept.map(row => row.text).join("\n");
      }
    }
  }
  const kept = new Map<number, string>();
  let left = max - OMITTED_BYTES;
  const keep = (at: number, text: string) => {
    if (!text) return;
    kept.set(at, text);
    left -= bytes(text) + itemBytes(text) + 1;
  };
  // The person's last words and their answer do not fit whole: both are cut, and no report takes their place.
  const cut = mixed && !message;
  const question = lines.findLastIndex((line) => line.role === "user" && !(cut && line.helper));
  const answer = lines.findLastIndex((line) => line.role === "assistant" && !(cut && line.helper));
  const pair = [question, answer].filter((at) => at >= 0).sort((a, b) => a - b).map((at) => lines[at]!);
  const whole = !cut && size(counted(pair)) <= max;
  if (question >= 0) {
    // a cut line can cost one token more than the whole one
    const items = cut || fitted ? 2 * itemBytes("") + 3 * Math.ceil(BYTES_PER_TOKEN) : 0;
    const room = Math.max(left / 2, left - bytes(lines[answer]?.text ?? "") - items - 1);
    const text = lines[question]!.text;
    const label = labelOf(text);
    if (message || whole || bytes(text) <= room) keep(question, text);
    else if (room > bytes(label)) keep(question, label + clipTextHead(text.slice(label.length), Math.floor((room - bytes(label)) / 3)));
  }
  if (answer >= 0) {
    const said = lines[answer]!.text, label = labelOf(said);
    const text = whole ? said : clip(said, left - itemBytes(said) - 1);
    // a label with no word behind it is no answer
    if (text === said || (text.startsWith(label) && text.length > label.length)) keep(answer, text);
  }
  if (cut && answer > question && !kept.has(answer)) {
    fitted?.([]);
    return `[Wink omitted ${lines.length} history items]`;
  }
  for (let at = lines.length - 1; at >= 0; at--) {
    if (kept.has(at)) continue;
    if (bytes(lines[at]!.text) + itemBytes(lines[at]!.text) >= left) break;
    keep(at, lines[at]!.text);
  }
  const selected = counted([...kept].sort(([a], [b]) => a - b).map(([index, text]) => ({ role: lines[index]!.role, text })));
  fitted?.(selected);
  return selected.length ? selected.map((line) => line.text).join("\n") : `[Wink omitted ${lines.length} history items]`;
}

// what waits on the user, what is being built, this chat's other asks, then parked ones and other chats'
const standing = (row: string) => (/^- (?:A\d+ )?(?:waiting-for-user|\S+ question)\b/.test(row) ? 3 : /^- (?:A\d+ )?building\b/.test(row) ? 2 : /^- A\d+ (?!parked )/.test(row) ? 1 : 0);

/** Leaves out rows of the asks lists, the least pressing and oldest first; each heading says how many. */
export function fewerAsks(text: string, max: number): string {
  const lines = text.split("\n");
  const rows: { heading: number; from: number; to: number; rank: number }[] = [];
  let heading = -1;
  for (const [at, line] of lines.entries()) {
    if (line.startsWith("[")) heading = line.startsWith("[Wink asks ") ? at : -1;
    else if (heading < 0) continue;
    // an ask's parts go with it
    else if (/^- (?!A\d+\.\d)/.test(line)) rows.push({ heading, from: at, to: at + 1, rank: standing(line) });
    else if (rows.at(-1)?.heading === heading) rows.at(-1)!.to = at + 1;
  }
  const gone = new Map<number, number>();
  const dropped = new Set<number>();
  let size = bytes(text);
  for (const row of rows.sort((a, b) => a.rank - b.rank)) {
    if (size <= max) break;
    if (!gone.has(row.heading)) size += bytes(" 999 more not shown.");
    gone.set(row.heading, (gone.get(row.heading) ?? 0) + 1);
    for (let at = row.from; at < row.to; at++) {
      dropped.add(at);
      size -= bytes(lines[at]!) + 1;
    }
  }
  return lines.flatMap((line, at) => dropped.has(at) ? [] : [gone.has(at)
    ? line.replace(/(?: (\d+) more not shown\.)?\]$/, (_, before = 0) => ` ${Number(before) + gone.get(at)!} more not shown.]`)
    : line]).join("\n");
}

const replyBoundary = "\n\n" + REPLY_MARKER + "\n\n";

function historyAt({ prompt, files, record }: StartText, body: string, joined: string): number {
  if (!joined) return -1;
  const exchange = "\n\n" + joined + replyBoundary + (prompt ?? "");
  let at = body.indexOf(exchange);
  // A goal can quote the entire exchange, and a later note can quote it again.
  for (const part of [...record, files]) {
    if (at < 0 || !part || !part.includes(exchange)) continue;
    const from = body.indexOf(part);
    if (from >= 0 && from <= at && at < from + part.length) at = body.indexOf(exchange, from + part.length);
  }
  return at;
}

function fit(start: StartText, body: string, room: number, fitted?: (lines: Line[]) => void): string {
  if (!fitted && bytes(body) <= room) return body;
  const { prompt, history, files = "", record } = start;
  const lines = history();
  const joined = lines.map((line) => line.text).join("\n");
  const at = fitted ? historyAt(start, body, joined) : -1;
  const boundary = at >= 0 ? at + 2 + joined.length : -1;
  let extra = at >= 0 ? Math.ceil(replayItemTokens(lines) * BYTES_PER_TOKEN) : 0;
  if (bytes(body) + extra <= room) return body;
  const end = boundary >= 0 ? boundary : prompt === undefined ? -1 : body.lastIndexOf(prompt);
  let head = end < 0 ? body : body.slice(0, end);
  const tail = body.slice(head.length);
  const give = (part: string, less: (max: number) => string) => {
    const from = boundary >= 0 && head.endsWith(part) ? head.length - part.length : part ? head.indexOf(part) : -1;
    const over = bytes(head) + bytes(tail) + extra - room;
    if (from < 0 || over <= 0) return part;
    const smaller = less(bytes(part) - over);
    head = head.slice(0, from) + smaller + head.slice(from + part.length);
    return smaller;
  };
  const message = prompt === undefined;
  const capture = fitted && ((rows: Line[]) => {
    extra = Math.ceil(replayItemTokens(rows) * BYTES_PER_TOKEN);
    fitted(rows);
  });
  const pair = give(joined, (max) => newest(lines, Math.max(max + extra, PAIR_BYTES), message, capture));
  give(files, () => "");
  const asks = record.map((part) => give(part, (max) => fewerAsks(part, max)));
  for (const part of asks) give(part, (max) => clip(part, Math.max(max, RECORD_BYTES)));
  give(pair, () => newest(lines, 0, message, capture));
  return head + tail;
}

/** The body already pays for the joined text. Charge the remaining per-message cost. */
export function replayItemTokens(lines: Array<{ text: string }>): number {
  return estimateContextTokens(lines) - Math.floor(bytes(lines.map((line) => line.text).join("\n")) / 3);
}

/** The one sum for every way a turn starts. Past the room, old history gives way first, then the files, then the asks. */
export function fitRoom(start: StartText): FittedText {
  const room = textRoom(start);
  const fresh = textRoom({ ...start, held: undefined });
  let kept: Line[] | undefined;
  const capture = start.nativeHistory ? (lines: Line[]) => { kept = lines; } : undefined;
  // any other engine shortens a session it resumes by itself
  const text = start.held !== undefined && !start.ownTools ? start.text : fit(start, start.text, room, capture);
  const fallback = start.fallback && fit(start, start.fallback, fresh, capture);
  if (start.nativeHistory) {
    const lines = kept ?? start.history().map(({ role, text }) => ({ role, text }));
    const body = fallback ?? text;
    const joined = lines.map((line) => line.text).join("\n");
    const at = historyAt(start, body, joined);
    if (at >= 0) return { text, fallback, itemTokens: replayItemTokens(lines), nativeHistory: { before: body.slice(0, at), lines } };
  }
  if (!start.ownTools) return { text, fallback };
  // so the notes are measured against the same room
  const overhead = nativeReplayBudget(start.window) - estimateContextTokens([{ text: start.system }]) - Math.ceil(Math.min(room, fallback ? fresh : room) / 3) - 32;
  return { text, fallback, overhead, spare: Math.floor((textRoom(start, 1) - room) / 3) };
}

/** The chat's one line when a model refuses even the fitted text: the message is too much for it, what the turn did, or all that goes with every message. */
export function refusedLine(start: StartText, message: string, model: string, { ran, resumed }: { ran: boolean; resumed: boolean }): string {
  const room = textRoom({ ...start, held: undefined }, 1);
  // the room is an estimate, and nothing old was left beside a new session's message
  const tooBig = !ran && room > 0 && bytes(message) * (resumed ? 1 : 2) > room;
  return tooLongLine(tooBig ? "message" : ran || resumed ? "turn" : "chat", model);
}
