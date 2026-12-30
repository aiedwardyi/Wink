import { createHash } from "node:crypto";
import { isVoiceLine } from "../shared/live-call.ts";
import type { Message } from "./store.ts";

interface Input {
  id: string;
  taken: boolean;
  answered?: boolean;
  text?: string;
  digest?: string;
  afterId?: string | null;
}

interface Turn {
  botId: string;
  inputs: Input[];
  local?: boolean;
  stopped?: boolean;
  attempted?: boolean;
  answers?: string[];
}

export const lineDigest = (text: string) => createHash("sha256").update(text).digest("hex");
export const hasWords = (text?: string) => Boolean(text && /[^\s\p{Cf}\p{Default_Ignorable_Code_Point}]/u.test(text));

// a half above a line, or a message its turn never finished, answers none
const isReply = (row: Message) => row.role === "bot" && row.kind === "text" && !row.summarized && !row.beforeLine && !("unfinished" in row) && row.replySource !== "summary" && !row.comm && !row.roomEcho && !isVoiceLine(row) && hasWords(row.text);

/** Undefined for a plain reply, which names no line. */
function namedLines(row: Message) {
  if (row.quick) return row.quick.state === "answer" && !row.quick.receipt ? [row.quick.askId, ...row.quick.covers ?? []] : [];
  return row.replyToId ? [row.replyToId] : undefined;
}

/** Lines the turn that read them may still answer. A reaction or a reply that names no line does not close one. */
export function answerableLines(rows: readonly Message[]): Set<string> {
  const named = new Set(rows.flatMap(row => isReply(row) ? namedLines(row) ?? [] : []));
  return new Set(rows.filter(row => !row.takenBack && !row.stopped && !named.has(row.id)).map(row => row.id));
}

/** Only local reads can open a question. A reply arriving from any PC can close it. */
export function owedLines(rows: readonly Message[], turns: readonly Turn[]) {
  const open = new Map<string, { botId: string; input: Input }>();
  const closed = new Set<string>();
  for (const turn of turns) {
    for (const id of turn.answers ?? []) closed.add(id);
    for (const input of turn.inputs) {
      if (input.answered || turn.stopped || turn.attempted) closed.add(input.id);
      else if (input.taken && turn.local !== false) open.set(input.id, { botId: turn.botId, input });
    }
  }
  const boundaries = new Set([...open.values()].map(read => read.input.afterId));
  const pending = new Map<string, string>();
  for (const row of rows) {
    const read = open.get(row.id);
    if (read && row.role === "user" && row.kind === "text" && hasWords(row.text) && !row.takenBack && !row.stopped &&
      !row.reactions?.some(mark => mark.by === read.botId) &&
      (read.input.text === undefined || read.input.text === row.text) &&
      (!read.input.digest || read.input.digest === lineDigest(row.text!))) pending.set(row.id, read.botId);
    boundaries.delete(row.id);
    if (!isReply(row)) continue;
    const named = namedLines(row);
    if (named) {
      for (const id of named) if (id) closed.add(id);
    } else {
      for (const [id, botId] of pending) {
        if (row.from && (row.from.botId !== botId || /(?:^|\s)@\S/u.test(row.text!))) continue;
        const after = open.get(id)!.input.afterId;
        if (!after || after !== row.id && !boundaries.has(after)) closed.add(id);
      }
    }
  }
  return [...pending.keys()].filter(id => !closed.has(id)).map(id => ({ id, reason: "taken here, no visible answer or reaction" }));
}
