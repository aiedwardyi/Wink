import { tooLongLine } from "../shared/too-long.ts";
import { clipText, estimateContextTokens, nativeReplayBudget } from "./context-compaction.ts";
import { GLIMMER_CHAT_SHARE } from "./drivers/local-inject.ts";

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
  history: () => Line[];
  files?: string;
  /** the task record and the asks, as they stand in the text */
  record: string[];
}

export interface FittedText {
  text: string;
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

/** The last question and answer first, then as many lines before them as fit. */
function newest(lines: readonly Line[], max: number, message: boolean): string {
  const all = lines.map((line) => line.text).join("\n");
  if (bytes(all) <= max) return all;
  const kept = new Map<number, string>();
  let left = max - OMITTED_BYTES;
  const keep = (at: number, text: string) => {
    if (!text) return;
    kept.set(at, text);
    left -= bytes(text) + 1;
  };
  const question = lines.findLastIndex((line) => line.role === "user");
  const answer = lines.findLastIndex((line) => line.role === "assistant");
  if (question >= 0) keep(question, message ? lines[question]!.text : clip(lines[question]!.text, Math.max(left / 2, left - bytes(lines[answer]?.text ?? "") - 1)));
  if (answer >= 0) keep(answer, clip(lines[answer]!.text, left - 1));
  for (let at = lines.length - 1; at >= 0; at--) {
    if (kept.has(at)) continue;
    if (bytes(lines[at]!.text) >= left) break;
    keep(at, lines[at]!.text);
  }
  const gone = lines.length - kept.size;
  return [...(gone ? [`[Wink omitted ${gone} history items]`] : []), ...[...kept].sort(([a], [b]) => a - b).map(([, text]) => text)].join("\n");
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

function fit({ prompt, history, files = "", record }: StartText, body: string, room: number): string {
  if (bytes(body) <= room) return body;
  const end = prompt === undefined ? -1 : body.lastIndexOf(prompt);
  let head = end < 0 ? body : body.slice(0, end);
  const tail = body.slice(head.length);
  const give = (part: string, less: (max: number) => string) => {
    const from = part ? head.indexOf(part) : -1;
    const over = bytes(head) + bytes(tail) - room;
    if (from < 0 || over <= 0) return part;
    const smaller = less(bytes(part) - over);
    head = head.slice(0, from) + smaller + head.slice(from + part.length);
    return smaller;
  };
  const lines = history();
  const message = prompt === undefined;
  const pair = give(lines.map((line) => line.text).join("\n"), (max) => newest(lines, Math.max(max, PAIR_BYTES), message));
  give(files, () => "");
  const asks = record.map((part) => give(part, (max) => fewerAsks(part, max)));
  for (const part of asks) give(part, (max) => clip(part, Math.max(max, RECORD_BYTES)));
  give(pair, () => newest(lines, 0, message));
  return head + tail;
}

/** The one sum for every way a turn starts. Past the room, old history gives way first, then the files, then the asks. */
export function fitRoom(start: StartText): FittedText {
  const room = textRoom(start);
  const fresh = textRoom({ ...start, held: undefined });
  // any other engine shortens a session it resumes by itself
  const text = start.held !== undefined && !start.ownTools ? start.text : fit(start, start.text, room);
  const fallback = start.fallback && fit(start, start.fallback, fresh);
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
