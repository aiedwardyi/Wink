import { createHash } from "node:crypto";

import { z } from "zod";

export const ASK_STATUSES = ["open", "building", "waiting-for-user", "done", "declined"] as const;
// parked is saved as open with until, so the user's screen shows it as before
export const ASK_UPDATE_STATUSES = [...ASK_STATUSES, "parked"] as const;
export const ASK_VERDICT_MS = 3 * 24 * 60 * 60 * 1000;
export const ASK_LIMITS = { ask: 80, ref: 80, kept: 40, parts: 8 } as const;
export const MAX_STATUS_ASKS_BYTES = 128 * 1024;
export const ASKS_LIST = "[Wink asks list";

export const TASK_ASKS_PROMPT =
  "Add each ask the user makes to update_task_state asks in the same turn, counting a yes to something you proposed; open means not started yet. Close it as done or declined as soon as it settles; never drop one. Keep three lists for asks and work only: the plan is the to-do for now, asks marked building are the sprint, and the asks list holds every open ask; never start a separate list file, and keep your other records. Build any summary, status or release from the asks list, not from memory. Never leave work waiting for the user's review without showing it to them. Wink lists every open ask in a fresh session and on a status question, otherwise the asks the user's words name and, on a message the user typed, the newest asks waiting on them, and merges a repeat into the ask it matches. Park an ask with until when it waits on a date. An ask with no ref, or waiting on the user, and no change in 3 days needs your verdict: build it (helper or time), park it or close it yourself, and ask the user about at most 3 at a time.";

/** a sha-256 of an ask's full words */
export const askKeySchema = z.string().regex(/^[0-9a-f]{64}$/);

/** One part of a bundled ask that can ship alone, its id the ask's and its place, like A3.1; parked is saved as open with until, as for an ask */
export const askPartSchema = z.object({
  ask: z.string().min(1).max(ASK_LIMITS.ask),
  status: z.enum(ASK_STATUSES),
  ref: z.string().min(1).max(ASK_LIMITS.ref).optional(),
  until: z.number().int().nonnegative().optional(),
  changedAt: z.number().int().nonnegative(),
}).strict();

export type AskPart = z.output<typeof askPartSchema>;

export const taskAskSchema = z.object({
  id: z.string().regex(/^A\d{1,6}$/),
  ask: z.string().min(1).max(ASK_LIMITS.ask),
  status: z.enum(ASK_STATUSES),
  ref: z.string().min(1).max(ASK_LIMITS.ref).optional(),
  /** question: the bot's own ask_user card left unanswered; promise: its own "I'll do X" a turn left undone. Wink adds these, not the bot */
  kind: z.enum(["question", "promise"]).optional(),
  choices: z.string().min(1).max(ASK_LIMITS.ref).optional(),
  due: z.number().int().nonnegative().optional(),
  /** the wake Wink set for due, so moving or closing the ask cancels it */
  wake: z.string().min(1).max(128).optional(),
  /** parked: off the bots' list until this time, then open again */
  until: z.number().int().nonnegative().optional(),
  /** when a list past MAX_STATUS_ASKS_BYTES, or a waiting ask's verdict row, last showed it */
  shown: z.number().int().nonnegative().optional(),
  /** Wink filed it from a turn's words: the full words' identity, so a repeat matches past the clip; unchecked while open */
  key: askKeySchema.optional(),
  /** saved beside the packet, like key, so an older build still reads it */
  parts: z.array(askPartSchema).max(ASK_LIMITS.parts).optional(),
  at: z.number().int().nonnegative(),
  changedAt: z.number().int().nonnegative(),
}).strict();

export type TaskAsk = z.output<typeof taskAskSchema>;

/** A thread's asks and the highest id it ever gave, so an id that fell off is never handed out again. */
export interface AskBook { readonly asks?: readonly TaskAsk[]; readonly lastAskId?: number }
export interface SavedAsks { asks: TaskAsk[]; lastAskId: number }

export const lastAskIdOf = (book: AskBook | undefined): number =>
  Math.max(book?.lastAskId ?? 0, ...(book?.asks ?? []).map((ask) => Number(ask.id.slice(1))));

export interface TaskAskUpdate {
  id?: string;
  ask?: string;
  status: (typeof ASK_UPDATE_STATUSES)[number];
  ref?: string;
  /** parked only: the date it comes back */
  until?: string;
}

const STATUS_TURN = /\b(summar(y|ies|i[sz]e)|recap|status|stand-?up|morning|brief(ing)?|release|progress|catch me up|where (are|were) we|what(['’]?s| is| are) (left|open|pending|next)|to-?dos?|open items)\b|요약|정리|현황|상태|상황|브리핑|아침|릴리[스즈]|남은|어디까지/i;

export const isStatusTurn = (text: string): boolean => STATUS_TURN.test(text);
export const isOpenAsk = (ask: TaskAsk): boolean => ask.status !== "done" && ask.status !== "declined";
const isQuestion = (ask: TaskAsk) => ask.kind === "question";
const isPromise = (ask: TaskAsk) => ask.kind === "promise";
// what Wink filed from a turn's words is unchecked: only an engine that looked closes it, by ID
const CHECK = "check the transcript, files and running processes first; give or do in this reply what is still owed now, then close each by ID, set it building with the job's ref, or leave it open if the user put it off, through update_task_state; never start one twice.";
const QUESTION_MARK = /[?？]$/;
const isParked = (ask: TaskAsk, now: number) => isOpenAsk(ask) && ask.until !== undefined && ask.until > now;
// a skipped question waits for a natural pause, so it never nags an ordinary turn
// a ref spares only work that runs: an ask waiting on the user goes stale with one once they did their part
const isWaiting = (ask: TaskAsk) => ask.status === "waiting-for-user";
// once its verdict row rode, a waiting ask waits 3 more days, so the next turn reaches the next ones instead of repeating it
const needsVerdict = (ask: TaskAsk, now: number) =>
  isOpenAsk(ask) && !isParked(ask, now) && !isQuestion(ask) && !isPromise(ask) && (ask.key === undefined || isWaiting(ask)) && (!ask.ref || isWaiting(ask)) && now - Math.max(ask.changedAt, ask.until ?? 0, isWaiting(ask) ? ask.shown ?? 0 : 0) >= ASK_VERDICT_MS;
const words = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();

// "tall state + smooth release": parts that can ship apart; "Fix Ctrl + Enter" stays whole, since a part names its work in two words or more
const BUNDLE = /\s+\+\s+/;
const bundleOf = (text: string): string[] => {
  const parts = text.split(BUNDLE).map((part) => part.trim());
  if (parts.some((part) => part.split(/\s+/).length < 2)) return [text.trim()];
  // past the cap the last part keeps the rest of the words, so none fall outside a close
  return parts.length > ASK_LIMITS.parts ? [...parts.slice(0, ASK_LIMITS.parts - 1), parts.slice(ASK_LIMITS.parts - 1).join(" + ")] : parts;
};
const fresh = (texts: readonly string[], status: TaskAsk["status"], now: number): AskPart[] =>
  texts.map((text) => ({ ask: text, status: status === "done" || status === "declined" ? "open" : status, changedAt: now }));
// an engine's open bundled ask from before parts were stored splits by its words; one Wink filed from a turn, or one already closed, stays whole
const partsOf = (ask: TaskAsk): AskPart[] => {
  if (ask.parts) return ask.parts;
  const texts = ask.kind || ask.key || !isOpenAsk(ask) ? [] : bundleOf(ask.ask);
  return texts.length > 1 ? fresh(texts, ask.status, ask.changedAt) : [];
};
const isParkedPart = (part: AskPart, now: number) => part.status !== "done" && part.status !== "declined" && part.until !== undefined && part.until > now;
const isSettledPart = (part: AskPart, now: number) => (part.status === "done" && part.ref !== undefined) || part.status === "declined" || isParkedPart(part, now);

/** Each part, by id and words, that keeps its ask from closing: not delivered with its own ref, declined or parked to a future date. */
export function partsLeft(ask: TaskAsk, now: number): string[] {
  return partsOf(ask).flatMap((part, index) => isSettledPart(part, now) ? [] : [`${ask.id}.${index + 1} ${part.ask}`]);
}

/** Why the ask cannot close done, or declined, yet, naming the call that fixes it; "" when it can. Every path that closes an ask asks this. */
export function closeRefusal(ask: TaskAsk, now: number, status: "done" | "declined" = "done"): string {
  // a declined ask leaves no parked part to come back
  const left = partsLeft(ask, status === "done" ? now : Infinity);
  if (!left.length) return "";
  const first = left[0]!.split(" ")[0]!;
  return `${ask.id} has parts not settled: ${left.join("; ")}. Mark each delivered with its own ref (id ${first}, status done, ref), ${status === "done" ? "declined, or parked with until" : "or declined"}; then close ${ask.id}.`;
}

/** The ask closed done, or parked until its first parked part comes back; null while closeRefusal holds it. */
export function closedAsk(ask: TaskAsk, now: number): TaskAsk | null {
  if (closeRefusal(ask, now)) return null;
  const parked = partsOf(ask).filter((part) => isParkedPart(part, now));
  if (!parked.length) {
    const done: TaskAsk = { ...ask, status: "done", changedAt: now };
    delete done.until;
    return done;
  }
  return { ...ask, status: "open", until: Math.min(...parked.map((part) => part.until!)), changedAt: now };
}

// an ask closed or parked by its parts follows them: back on the list while one is owed, else parked to its first parked part's date, else closed
function reflow(ask: TaskAsk, now: number): void {
  if (partsLeft(ask, now).length) {
    if (!isOpenAsk(ask)) ask.status = "open";
    delete ask.until;
    return;
  }
  const closed = closedAsk({ ...ask, status: "done" }, now)!;
  if (closed.status === "open" || ask.status !== "declined") Object.assign(ask, closed);
}
const earliest = (ask: TaskAsk, now: number) => Math.min(...partsOf(ask).filter((part) => isParkedPart(part, now)).map((part) => part.until!));

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
// a bare date is the user's local midnight, not UTC's
const untilTime = (text: string) => {
  const date = DATE.exec(text.trim());
  return date ? new Date(Number(date[1]), Number(date[2]) - 1, Number(date[3])).getTime() : Date.parse(text);
};

// only closed asks fall off, oldest first; an open ask is never dropped or refused
export function trimClosed(asks: TaskAsk[]): TaskAsk[] {
  const trimmed: TaskAsk[] = [];
  for (let closed = asks.findIndex((ask) => !isOpenAsk(ask)); asks.length > ASK_LIMITS.kept && closed >= 0; closed = asks.findIndex((ask) => !isOpenAsk(ask))) {
    trimmed.push(...asks.splice(closed, 1));
  }
  return trimmed;
}

/** No id adds an ask unless an open one matches its words, an id updates it; closing keeps it, and only the oldest closed asks fall off past the cap, into trimmed as this update left them. */
export function mergeTaskAsks(
  book: AskBook | undefined,
  updates: readonly TaskAskUpdate[],
  now: number,
): (SavedAsks & { note: string; trimmed: TaskAsk[] }) | { error: string } {
  const asks = (book?.asks ?? []).map((ask) => ({ ...ask }));
  const added: string[] = [];
  const merged: string[] = [];
  let last = lastAskIdOf(book);
  const own = new Set<TaskAsk>();
  const follows = new Map<TaskAsk, boolean>();
  for (const update of updates) {
    const [, id, place] = /^(A\d+)(?:\.(\d+))?$/.exec(update.id?.trim().toUpperCase() ?? "") ?? [undefined, update.id?.trim().toUpperCase()];
    const text = update.ask?.trim() ?? "";
    const target = id
      ? asks.find((ask) => ask.id === id)
      : text ? asks.find((ask) => isOpenAsk(ask) && words(ask.ask) === words(text)) : undefined;
    if (id && !target) {
      return { error: `Unknown ask id ${id}. Open asks: ${asks.filter(isOpenAsk).map((ask) => ask.id).join(", ") || "none"}.` };
    }
    // a split read from the words is kept from the first touch, so a close earlier in the call cannot erase it
    if (target && !target.parts && partsOf(target).length) target.parts = partsOf(target);
    const parked = update.status === "parked";
    const until = parked ? untilTime(update.until ?? "") : NaN;
    if (parked && !(until > now)) return { error: "A parked ask needs until, the future date it comes back, like 2026-12-01." };
    const status = update.status === "parked" ? "open" : update.status;
    if (target && place) {
      const parts = partsOf(target).map((part) => ({ ...part }));
      const part = parts[Number(place) - 1];
      if (!part) return { error: `Unknown part ${id}.${place}. ${parts.length ? `Parts: ${parts.map((_, index) => `${id}.${index + 1}`).join(", ")}.` : `${id} has no parts; to split it, send its words with each part joined by +.`}` };
      if (status === "done" && !update.ref && !part.ref) return { error: `A part closes done with its own ref: send ref, the PR or card that delivered ${id}.${place}.` };
      if (!follows.has(target)) follows.set(target, !isOpenAsk(target) || (target.until !== undefined && target.until === earliest(target, now)));
      if (text) part.ask = text;
      part.status = status;
      if (parked) part.until = until;
      else delete part.until;
      if (update.ref) part.ref = update.ref;
      else if (update.ref !== undefined) delete part.ref;
      part.changedAt = now;
      target.parts = parts;
      target.changedAt = now;
      continue;
    }
    if (target) {
      // a merge by words splits as a retitle does, and a retitle keeps the parts the old words held
      if (text) {
        const had = partsOf(target);
        if (id) target.ask = text;
        const added = bundleOf(text).filter((part) => !had.some((kept) => words(kept.ask) === words(part)));
        const parts = [...had, ...fresh(added, target.status, now)];
        if (parts.length > ASK_LIMITS.parts) return { error: `${target.id} holds at most ${ASK_LIMITS.parts} parts; add the rest as a new ask.` };
        if (parts.length > 1) target.parts = parts;
      }
      own.add(target);
      target.status = status;
      if (parked) target.until = until;
      else delete target.until;
      if (update.ref) target.ref = update.ref;
      else if (update.ref !== undefined) delete target.ref;
      target.changedAt = now;
      if (!id && !merged.includes(target.id)) merged.push(target.id);
      continue;
    }
    if (!text) return { error: "A new ask needs ask, the user's words in brief; send id to update one." };
    last += 1;
    const parts = bundleOf(text);
    if (parts.length > 1 && (status === "done" || status === "declined")) return { error: `"${text}" has parts that ship apart: add it open or building, then settle each part by id before closing it.` };
    asks.push({ id: `A${last}`, ask: text, status, ...(update.ref ? { ref: update.ref } : {}), ...(parked ? { until } : {}), ...(parts.length > 1 ? { parts: fresh(parts, status, now) } : {}), at: now, changedAt: now });
    added.push(`A${last}`);
  }
  // checked once every update applied, so parts settled in the same call count wherever they sit in it, and before any trim
  const held: string[] = [];
  for (const target of own) {
    if (target.status === "declined" && closeRefusal(target, now, "declined")) return { error: closeRefusal(target, now, "declined") };
    if (target.status !== "done") continue;
    const closed = closedAsk(target, now);
    if (!closed) return { error: closeRefusal(target, now) };
    Object.assign(target, closed);
    if (closed.status === "open") held.push(`${target.id} stays parked until its parked parts come back ${day(closed.until!)}.`);
  }
  for (const [target, follow] of follows) if (follow && !own.has(target)) reflow(target, now);
  const trimmed = trimClosed(asks);
  const saved = [added.length ? `added ${added.join(", ")}` : "", merged.length ? `merged into ${merged.join(", ")}` : ""].filter(Boolean).join("; ");
  const parkedCount = asks.filter((ask) => isParked(ask, now)).length;
  const open = asks.filter(isOpenAsk).length - parkedCount;
  return { asks, lastAskId: last, trimmed, note: [`Asks saved${saved ? `: ${saved}` : ""}; ${open} open${parkedCount ? `, ${parkedCount} parked` : ""}.`, ...held].join(" ") };
}

const clip = (text: string, max: number) => {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1).trimEnd()}…`;
};

/** Files a question card left unanswered as an open question; null when an open ask has its words. */
export function addQuestionAsk(book: AskBook | undefined, question: string, choices: readonly string[], now: number): SavedAsks | null {
  const ask = clip(question, ASK_LIMITS.ask);
  const asks = (book?.asks ?? []).map((item) => ({ ...item }));
  if (!ask || asks.some((item) => isOpenAsk(item) && words(item.ask) === words(ask))) return null;
  const listed = clip(choices.join(" / "), ASK_LIMITS.ref);
  const lastAskId = lastAskIdOf(book) + 1;
  asks.push({ id: `A${lastAskId}`, ask, status: "open", kind: "question", ...(listed ? { choices: listed } : {}), at: now, changedAt: now });
  trimClosed(asks);
  return { asks, lastAskId };
}

// an exact repeat of the same kind over the full words before the clip: case, spacing, apostrophe style and closing
// punctuation aside, so "the icon and layout" is new work beside a done "the icon", and a path keeps its case: src/Header.ts is not src/header.ts
const keyOf = (text: string) => createHash("sha256").update(text.replace(/[‘’]/g, "'").replace(/[\s.!?]+$/, "").trim().split(/\s+/)
  .map((word) => /[\\/]|[\p{L}\p{N}_-]\.[\p{L}\p{N}]/u.test(word) ? word : word.toLowerCase()).join(" ")).digest("hex");

/** Files what a turn may have left open, unchecked, each with its own id: a promise as kind promise with any running line as its ref, never its status, and the user's question as their ask. It only adds: a filed ask, open, done or declined, takes nothing but an exact repeat of its full words. Null when nothing changes. */
export function fileLeftovers(book: AskBook | undefined, left: readonly { ask: string; promise?: true; note?: string }[], now: number): SavedAsks | null {
  const asks = (book?.asks ?? []).map((item) => ({ ...item }));
  const first = lastAskIdOf(book);
  let lastAskId = first;
  // an ask filed without a key (an engine's own, or older) matches on its text; a clipped one proves no repeat
  const keys = asks.map((filed) => filed.key ?? (/…\??$/.test(filed.ask) ? undefined : keyOf(filed.ask)));
  for (const item of left) {
    // a long question keeps its "?" so a later turn still reads it as one
    const mark = item.promise ? undefined : QUESTION_MARK.exec(item.ask.trim())?.[0];
    const ask = mark ? `${clip(item.ask.trim().slice(0, -1), ASK_LIMITS.ask - 1)}${mark}` : clip(item.ask, ASK_LIMITS.ask);
    const key = keyOf(item.ask);
    if (!ask || asks.some((filed, index) => isPromise(filed) === Boolean(item.promise) && !isQuestion(filed) && keys[index] === key)) continue;
    lastAskId += 1;
    // shown 0: no turn showed it yet, so the next one does, resumed or not
    const filed: TaskAsk = { id: `A${lastAskId}`, ask, status: "open", shown: 0, key, at: now, changedAt: now };
    if (item.promise) filed.kind = "promise";
    if (item.note) filed.ref = clip(item.note, ASK_LIMITS.ref);
    asks.push(filed);
    keys.push(key);
  }
  if (lastAskId === first) return null;
  trimClosed(asks);
  return { asks, lastAskId };
}

/** A card answered after its question was filed: one filed for this card goes, an older one closes done. Null when none matches. */
export function answerQuestionAsk(existing: readonly TaskAsk[] | undefined, question: string, cardAt: number, now: number): TaskAsk[] | null {
  const ask = words(clip(question, ASK_LIMITS.ask));
  const asks = (existing ?? []).map((item) => ({ ...item }));
  const index = asks.findIndex((item) => isQuestion(item) && isOpenAsk(item) && words(item.ask) === ask);
  if (index < 0) return null;
  if (asks[index]!.at >= cardAt) asks.splice(index, 1);
  else Object.assign(asks[index]!, { status: "done", changedAt: now });
  return asks;
}

function day(at: number): string {
  const date = new Date(at);
  return `${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

// a promise, or anything Wink filed from a turn, is unchecked on every list until an engine settles it by ID
const unchecked = (ask: TaskAsk) => ask.status === "open" && (isPromise(ask) || ask.key !== undefined || (ask.shown === 0 && !isQuestion(ask)));
// past the first few, unchecked promises ride as their IDs on one line; each keeps its row, and a status question lists them all
const MAX_LISTED_PROMISES = 3;
export const MORE_PROMISES = "more unchecked promises, each open by ID; a status question lists them:";
// a waiting ask needs the user, so past the first few an ordinary turn holds the rest for later instead of asking about them all; the least recently shown go first
const MAX_LISTED_WAITING = 3;
const byAge = (left: TaskAsk, right: TaskAsk) => left.at - right.at;
const verdictRows = (due: readonly TaskAsk[]) => {
  const oldest = due.filter(isWaiting).sort((left, right) => (left.shown ?? 0) - (right.shown ?? 0) || byAge(left, right)).slice(0, MAX_LISTED_WAITING);
  return due.filter((ask) => !isWaiting(ask) || oldest.includes(ask));
};
const rows = (asks: readonly TaskAsk[], line: (ask: TaskAsk) => string, all: boolean) => {
  const batched = all ? [] : asks.filter((ask) => isPromise(ask) && unchecked(ask)).slice(MAX_LISTED_PROMISES);
  const lines = asks.filter((ask) => !batched.includes(ask)).map(line);
  return batched.length ? [...lines, `- +${batched.length} ${MORE_PROMISES} ${batched.map((ask) => ask.id).join(", ")}`] : lines;
};
// a bundled ask's parts ride under it as rows of their own
const partLines = (ask: TaskAsk, now: number) => (ask.parts ?? []).map((part, index) =>
  `\n- ${ask.id}.${index + 1} ${isParkedPart(part, now) ? `parked back ${day(part.until!)}` : part.status}: ${part.ask}${part.ref ? ` (${part.ref})` : ""}`).join("");
const askLine = (ask: TaskAsk, now: number, carried = false, verdict = needsVerdict(ask, now)) => (isParked(ask, now)
  ? `- ${ask.id} parked back ${day(ask.until!)}: ${ask.ask}`
  : `- ${ask.id} ${ask.status}${ask.kind ? ` ${ask.kind}` : ""}${carried || unchecked(ask) ? " unchecked" : ""}${verdict ? " needs verdict" : ""} ${day(ask.at)}: ${ask.ask}${ask.choices ? ` (choices: ${ask.choices})` : ""}${ask.ref ? ` (${ask.ref})` : ""}`) + partLines(ask, now);
// an ask the user need not act on keeps its words and its job's ref; its day and choices stay in the record
const shortLine = (ask: TaskAsk, now: number) => `- ${ask.id} ${ask.status}${ask.kind ? ` ${ask.kind}` : ""}${unchecked(ask) ? " unchecked" : ""}: ${ask.ask}${ask.ref ? ` (${ask.ref})` : ""}${partLines(ask, now)}`;

/** Open asks, needing a verdict first and then oldest, then parked ones by return day; past MAX_STATUS_ASKS_BYTES the least recently shown come first and the rest wait. With flagged, only those rows say needs verdict. */
function listed(asks: readonly TaskAsk[] | undefined, now: number, flagged?: ReadonlySet<TaskAsk>) {
  const open = (asks ?? []).filter((ask) => isOpenAsk(ask) && !isParked(ask, now));
  const parked = (asks ?? []).filter((ask) => isParked(ask, now)).sort((left, right) => left.until! - right.until!);
  const due = open.filter((ask) => needsVerdict(ask, now)).sort(byAge);
  const rest = open.filter((ask) => !needsVerdict(ask, now)).sort(byAge);
  const ordered = [...due, ...rest.filter((ask) => !isQuestion(ask)), ...rest.filter(isQuestion)];
  const verdict = (ask: TaskAsk) => (flagged ? flagged.has(ask) : needsVerdict(ask, now));
  const line = (ask: TaskAsk) => (isParked(ask, now) || isWaiting(ask) || verdict(ask) ? askLine(ask, now, false, verdict(ask)) : shortLine(ask, now));
  const bytes = (ask: TaskAsk) => Buffer.byteLength(line(ask), "utf8") + 1;
  const all = [...ordered, ...parked];
  if (all.reduce((sum, ask) => sum + bytes(ask), 0) <= MAX_STATUS_ASKS_BYTES) return { ordered, parked, due, shown: all, line };
  const picked = new Set<TaskAsk>();
  let used = 0;
  for (const ask of all.toSorted((left, right) => (left.shown ?? 0) - (right.shown ?? 0))) {
    if ((used += bytes(ask)) > MAX_STATUS_ASKS_BYTES) break;
    picked.add(ask);
  }
  return { ordered, parked, due, shown: all.filter((ask) => picked.has(ask)), line };
}

/** The ids a list past MAX_STATUS_ASKS_BYTES shows, to stamp shown on; null when every open and parked ask fits. */
export function rotatedAsks(asks: readonly TaskAsk[] | undefined, now: number): string[] | null {
  const { ordered, parked, shown } = listed(asks, now);
  return shown.length < ordered.length + parked.length ? shown.map((ask) => ask.id) : null;
}

/** The waiting asks the sent context carries a verdict row for, to stamp shown on. */
export function shownVerdicts(asks: readonly TaskAsk[] | undefined, sent: string): string[] {
  const ids = new Set(Array.from(sent.matchAll(/^- (A\d+) waiting-for-user needs verdict /gm), (match) => match[1]));
  return (asks ?? []).filter((ask) => isWaiting(ask) && ids.has(ask.id)).map((ask) => ask.id);
}

/** Every open ask, then each parked one with the day it comes back. Empty when none is open. */
export function asksBlock(asks: readonly TaskAsk[] | undefined, now: number, statusTurn = false): string {
  return listBlock(asks ?? [], now, statusTurn, false).text;
}

/** The list, or with verdictOnly just the asks needing a verdict; off a status turn only the MAX_LISTED_WAITING least recently shown waiting ones say so. shown holds the rows it carries. */
function listBlock(asks: readonly TaskAsk[], now: number, statusTurn: boolean, verdictOnly: boolean) {
  const open = asks.filter(isOpenAsk);
  if (!open.length) return { text: "", shown: open };
  const parked = open.filter((ask) => isParked(ask, now)).length;
  const due = open.filter((ask) => needsVerdict(ask, now));
  if (verdictOnly && !due.length) return { text: "", shown: due };
  const asked = statusTurn ? due : verdictRows(due);
  const { shown, line } = listed(verdictOnly ? asked : asks, now, new Set(asked));
  const them = due.length === 1 ? "it" : "them";
  const flagged = due.length ? `, ${due.length} need${due.length === 1 ? "s" : ""} a verdict: no ref and no change in 3+ days${due.some((ask) => ask.status === "waiting-for-user") ? ", or waiting on the user that long, so check whether the user already did their part, then" : ", so"} build, park or close ${them} yourself, and ask the user about at most 3 at a time` : "";
  const waiting = open.length - shown.length;
  const rotated = !waiting ? "" : verdictOnly ? ` ${waiting} more show on a status question.` : ` ${waiting} more wait for the next turn, least recently shown first.`;
  const questions = shown.some(isQuestion) ? " A question is your own card still unanswered on the user's screen: never re-ask it; close moot or answered ones." : "";
  const promises = shown.some(isPromise) ? ` A promise is your own "I'll" Wink read from a turn, maybe on another engine.` : "";
  const check = shown.some(unchecked) ? ` An unchecked row may be done or running already: ${CHECK}` : "";
  const text = [
    `${ASKS_LIST} - ${open.length - parked} open${flagged}.${rotated}${statusTurn ? " Build any summary or status from this list." : ""}${questions}${promises}${check}]`,
    ...rows(shown, line, statusTurn),
  ].join("\n");
  return { text, shown };
}

const SKIPPED_TERMS = new Set("about again also asked being change could does doing done from have into just like list make more need next please really should still that them then there they thing things this want what when where which will with would your".split(" "));
const terms = (text: string) => new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
  .filter((word) => word.length >= (/^[a-z0-9]+$/.test(word) ? 4 : 2) && !SKIPPED_TERMS.has(word))
  .map((word) => word.replace(/(?<=[a-z]{3})s$/, "")));

const NAMED_MAX = 3;
// about 100 tokens at three bytes a token
const NAMED_BYTES = 300;

/** The user's open or parked asks sharing 2+ uncommon words with the message's title, or with refs its title and ref, or its only word, most shared first; a word more than NAMED_MAX asks hold is common. */
function named(asks: readonly TaskAsk[], text: string, refs = false): TaskAsk[] {
  const said = terms(text);
  // words with none of the message's terms can't match or make one common, so they skip the split
  const pool = asks.filter((ask) => isOpenAsk(ask) && !isQuestion(ask)).map((ask) => ({ ask, words: (refs ? `${ask.ask} ${ask.ref ?? ""}` : ask.ask).toLowerCase() }))
    .filter(({ words }) => [...said].some((term) => words.includes(term))).map(({ ask, words }) => ({ ask, terms: [...terms(words)] }));
  const held = new Map<string, number>();
  for (const { terms } of pool) for (const term of terms) held.set(term, (held.get(term) ?? 0) + 1);
  const need = Math.min(2, said.size);
  return pool
    .map(({ ask, terms }) => ({ ask, shared: terms.filter((term) => said.has(term) && held.get(term)! <= NAMED_MAX).length }))
    .filter(({ shared }) => need && shared >= need)
    .sort((left, right) => right.shared - left.shared)
    .map(({ ask }) => ask);
}

function leftBlock(asks: readonly TaskAsk[], now: number): string {
  if (!asks.length) return "";
  return [
    `[Wink asks the last turn may have left open, unchecked - ${asks.length}: ${CHECK}]`,
    ...rows(asks, (ask) => askLine(ask, now, true), false),
  ].join("\n");
}

// another chat's ids mean nothing here, so its asks show without them
function elsewhereBlock(asks: readonly TaskAsk[], now: number): string {
  if (!asks.length) return "";
  const shown = asks.slice(0, ASK_LIMITS.kept);
  const more = asks.length - shown.length;
  return [
    `[Wink asks from the user's other chats with you - ${asks.length}; update them in that chat.${more ? ` ${more} more not shown.` : ""}]`,
    ...shown.map((ask) => askLine(ask, now).replace(/^- A\d+(?:\.\d+)? /gm, "- ")),
  ].join("\n");
}

// "done" names nothing, so a typed reply carries the newest asks waiting on the user beside the verdict rows
function waitingBlock(asks: readonly TaskAsk[], now: number): string {
  if (!asks.length) return "";
  const more = asks.length - MAX_LISTED_WAITING;
  return [
    `[Wink asks waiting on the user - ${asks.length} open, newest first. If this message finishes or answers one, update it by ID and go on; otherwise leave them alone and do not nag.]`,
    ...asks.slice(0, MAX_LISTED_WAITING).map((ask) => askLine(ask, now, false, false)),
    ...(more > 0 ? [`- +${more} more waiting on the user; a status question lists them`] : []),
  ].join("\n");
}

/** For a turn the record does not ride: every open ask on a status turn, the asks needing a verdict on any other, on a typed one the newest asks waiting on the user, and up to NAMED_MAX asks the message names in NAMED_BYTES; asks from the bot's other chats ride the same way. */
export function asksNudge(asks: readonly TaskAsk[] | undefined, now: number, text: string, elsewhere: readonly TaskAsk[] = [], typed = false): string {
  const status = isStatusTurn(text);
  const own = asks ?? [];
  if (status) return [asksBlock(asks, now, true), elsewhereBlock(elsewhere.filter(isOpenAsk), now)].filter(Boolean).join("\n");
  const verdict = listBlock(own, now, false, true);
  const left = own.filter((ask) => isOpenAsk(ask) && ask.shown === 0 && !needsVerdict(ask, now));
  // each ask rides one block: what the verdict rows or their budget left out stays nameable, and a named row asks no verdict
  const sent = new Set([...verdict.shown, ...left]);
  const waiting = typed ? own.filter((ask) => isWaiting(ask) && !isQuestion(ask) && !isPromise(ask) && !sent.has(ask)).sort((left, right) => right.changedAt - left.changedAt) : [];
  for (const ask of waiting.slice(0, MAX_LISTED_WAITING)) sent.add(ask);
  const mine = new Set(own.filter((ask) => !sent.has(ask)));
  const render = (picked: readonly TaskAsk[]) => {
    const hits = picked.filter((ask) => mine.has(ask));
    return [
      hits.length ? [`[Wink asks the user's message names - ${hits.length} of ${own.filter(isOpenAsk).length} open; a status question lists them all.${hits.some(unchecked) ? " An unchecked row may be done already: check first, close it by ID, never start one twice." : ""}]`, ...hits.map((ask) => askLine(ask, now, false, false))].join("\n") : "",
      elsewhereBlock(picked.filter((ask) => !mine.has(ask)), now),
    ].filter(Boolean).join("\n");
  };
  let picked: TaskAsk[] = [];
  let hits = "";
  // ref words only add matches: refs sharing a title's words never make that title common
  for (const ask of new Set([...named([...mine, ...elsewhere], text), ...named([...mine, ...elsewhere], text, true)])) {
    if (picked.length === NAMED_MAX) break;
    const next = render([...picked, ask]);
    if (Buffer.byteLength(next, "utf8") <= NAMED_BYTES) [picked, hits] = [[...picked, ask], next];
    // the best match alone past the budget is clipped, never dropped
    else if (!picked.length) {
      hits = `${Buffer.from(next, "utf8").subarray(0, NAMED_BYTES - 3).toString("utf8").replace(/\uFFFD+$/u, "")}…`;
      break;
    }
  }
  return [verdict.text, leftBlock(left, now), waitingBlock(waiting, now), hits].filter(Boolean).join("\n");
}
