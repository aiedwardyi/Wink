import { createHash } from "node:crypto";

import { z } from "zod";

import { isAskUserCard } from "../shared/open-question.ts";
import { isOrder } from "./quick-route.ts";
import type { Message } from "./store.ts";

const ASK_STATUSES = ["open", "building", "waiting-for-user", "done", "declined"] as const;
// parked is saved as open with until, so the user's screen shows it as before
export const ASK_UPDATE_STATUSES = [...ASK_STATUSES, "parked"] as const;
export const ASK_VERDICT_MS = 3 * 24 * 60 * 60 * 1000;
export const ASK_LIMITS = { ask: 80, ref: 80, kept: 40, parts: 8 } as const;
export const MAX_STATUS_ASKS_BYTES = 128 * 1024;
export const ASKS_LIST = "[Wink asks list";

export const TASK_ASKS_PROMPT =
  "Add each ask the user makes to update_task_state asks in the same turn, counting a yes to something you proposed; open means not started yet. Close it as done or declined as soon as it settles; never drop one. Keep three lists for asks and work only: the plan is the to-do for now, asks marked building are the sprint, and the asks list holds every open ask; never start a separate list file, and keep your other records. Build any summary, status or release from the asks list, not from memory. Never leave work waiting for the user's review without showing it to them. Wink lists every open ask in a fresh session and on a status question, otherwise the asks the user's words name and, on a message the user typed, the newest asks marked building or waiting on them, and merges a repeat into the ask it matches. Park an ask with until when it waits on a date. An ask with no ref, or waiting on the user, and no change in 3 days needs your verdict: build it (helper or time), park it or close it yourself, and ask the user about at most 3 at a time.";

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

type AskPart = z.output<typeof askPartSchema>;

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
  /** Full words of a clipped update, independent of the unchecked filing key. */
  matchKey: askKeySchema.optional(),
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

// Only the parser can carry a full-title key through clipping. Ignore string fields on raw updates.
const parsedKey = Symbol("parsed ask key");

export function clippedAskTitle(full: string, ask: string) {
  const matchKey = askKeyOf(full);
  return { ask, matchKey, said: full, [parsedKey]: matchKey };
}

export interface TaskAskUpdate {
  id?: string;
  ask?: string;
  [parsedKey]?: string;
  status: (typeof ASK_UPDATE_STATUSES)[number];
  ref?: string;
  /** parked only: the date it comes back */
  until?: string;
  /** the full words when ask was cut to fit, so the parts they name are kept */
  said?: string;
}

const STATUS_TURN = /\b(summar(y|ies|i[sz]e)|recap|status|sprint|timeline|stand-?up|morning|brief(ing)?|release|progress|catch me up|where (are|were) we|what(['’]?s| is| are) (left|open|pending|next)|to-?dos?|open items)\b|요약|정리|현황|상태|상황|스프린트|타임라인|브리핑|아침|릴리[스즈]|남은|어디까지/i;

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

const clip = (text: string, max: number) => {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1).trimEnd()}…`;
};

// a spaced + joins parts that ship apart, "tall state + smooth release", but not inside a key chord (Ctrl + Enter, Cmd/Ctrl + K,
// ctrl + shift + k, Shift + click, Ctrl + Page Up), between two numbers or letters (15 + 27, A + B), two names (C + C++,
// Workers + People), or where it names the sign (the + button, + / -)
const JOIN = /\s+\+\s+/g;
// a short modifier is one in any case; one that is also a word (shift, option, windows) only capitalized outside Title Case, or inside a chord
const SHORT_MODIFIER = /^(?:ctrl|ctl|cmd|alt|opt|fn|[⌘⌥⇧⌃])$/i;
const WORD_MODIFIER = /^(?:shift|control|command|option|windows|win|meta|super|hyper)$/i;
// a platform key takes keys but no pointer: Windows + scroll restoration is two parts
const PLATFORM = /^(?:windows|win|meta|super|hyper)$/i;
const KEY_NAME = /^(?:f\d{1,2}|enter|return|tab|esc|escape|space(?:bar)?|backspace|del(?:ete)?|ins(?:ert)?|home|end|pgup|pgdn|page(?:up|down)?|up|down|left|right|arrows?|plus|minus|comma|period|slash|backslash|backtick|equals|print(?:screen)?|prtsc[nr]?|pause|break|caps(?:lock)?|num(?:lock)?|mouse|trackpad|touchpad)$/i;
const POINTER = /^(?:(?:right|left|middle|double|triple)-?)?(?:clicks?|drag|scroll|wheel|tap)$/i;
const NUMBER = /^\d+(?:[.,]\d+)*$/;
const SIGN_BEFORE = /^(?:a|an|the)$/i;
const SIGN_AFTER = /^(?:and|or|[^\p{L}\p{N}])$/iu;
const PLACE = /\s(?:to|into|onto|in|on|under)\s+\S/i;
const PLACEMENT = /^(?:put|place|move|add|pin|show|keep|wire|bind|map|link|connect)\s+\S/;
// The destination belongs to both labels in "Wire Search + Open results to the panel".
function sharedPlace(before: string, after: string): boolean {
  if (!PLACEMENT.test(words(before).replace(LEAD, "")) || PLACE.test(before)) return false;
  const place = PLACE.exec(after);
  return !!place && /^(?:actions|buttons|commands|items|options|results|tabs)?$/i.test(after.slice(0, place.index).trim());
}
// a word read as a key: quotes, brackets, emphasis, a possessive and closing punctuation off, and only its own side of a dash
const bare = (word: string, side: "left" | "right") => {
  const piece = side === "left" ? word.split(/[—–]/).pop()! : word.split(/[—–]/)[0]!;
  return piece.replace(/^[(["'“‘`*_~]+|(?:['’]s)?[)\]"'”’`.,;:!?？*_~…]*$/gu, "") || piece;
};
const capital = (word: string) => /^\p{Lu}/u.test(word);
const keysOf = (word: string) => word.split(/[/+]/);
// in Title Case a capital says nothing, so there a word modifier is one only inside a chord: Add an Export Option + Delete Old Exports
const isTitleCase = (text: string) => {
  const plain = text.split(/\s+/).map((word) => bare(word, "right")).filter((word) => /^\p{L}{3,}$/u.test(word) && ![SHORT_MODIFIER, WORD_MODIFIER, KEY_NAME, POINTER].some((names) => names.test(word)));
  return plain.length >= 3 && plain.every(capital);
};
const isModifier = (word: string, inChord: boolean, title: boolean) =>
  keysOf(word).every((key) => SHORT_MODIFIER.test(key) || (WORD_MODIFIER.test(key) && (inChord || (capital(key) && !title))));
// a lowercase letter or key name is a key only in a chord a short modifier opened (ctrl + k), never after a word (Windows + a build)
const isKey = (word: string, loose: boolean, pointer: boolean) => keysOf(word).every((key) =>
  [...key].length === 1 ? loose || !/\p{Ll}/u.test(key) : (pointer && POINTER.test(key)) || (KEY_NAME.test(key) && (loose || capital(key))));
const isAtom = (word: string) => [...word].length === 1 || NUMBER.test(word);
const isName = (word: string) => /^(?:[\p{Lu}\p{N}]|\p{Ll}+\p{Lu})/u.test(word);
// past the cap the last part keeps the rest of the words, so none fall outside a close; a single ask names none
function bundleOf(text: string): string[] {
  const joins = [...text.matchAll(JOIN)];
  if (!joins.length) return [];
  const parts: string[] = [];
  const title = isTitleCase(text);
  let from = 0;
  // the chord the last + was in: where its key ends, and whether a short modifier opened it
  let chord: { end: number; loose: boolean } | undefined;
  for (const match of joins) {
    const at = match.index!;
    const end = at + match[0].length;
    // a key is a short word, so each side is read within a few characters of the +
    const after = /^\S*/.exec(text.slice(end, end + 64))![0];
    const left = bare(/\S*$/.exec(text.slice(Math.max(0, at - 64), at))![0], "left");
    const right = bare(after, "right");
    const inChord = chord?.end === at;
    const loose = (inChord && chord!.loose) || keysOf(left).some((key) => SHORT_MODIFIER.test(key));
    const pointer = !keysOf(left).every((key) => PLATFORM.test(key));
    // a modifier after the + carries the chord on only when another + follows it: Ctrl + Shift + K, not Windows + command line
    const chorded = isModifier(left, inChord, title) &&
      (isKey(right, loose, pointer) || (isModifier(right, true, title) && /^\s+\+\s/.test(text.slice(end + after.length, end + after.length + 64))));
    chord = chorded ? { end: end + after.length, loose } : undefined;
    const order = capital(right) && end + after.length < text.length && isOrder(right);
    const names = isName(left) && isName(right) && (!order ||
      sharedPlace(text.slice(from, at), text.slice(end + after.length).split(JOIN, 1)[0]!));
    if (chorded || (isAtom(left) && isAtom(right)) || names || SIGN_BEFORE.test(left) || SIGN_AFTER.test(right)) continue;
    parts.push(text.slice(from, at).trim());
    from = end;
  }
  const named = [...parts, text.slice(from).trim()].filter(Boolean);
  if (named.length < 2) return [];
  return named.length > ASK_LIMITS.parts ? [...named.slice(0, ASK_LIMITS.parts - 1), named.slice(ASK_LIMITS.parts - 1).join(" + ")] : named;
}
/** A row's parts, fixed once from the full words it is first filed or captured with, or a question card's once the bot takes it on, each starting as the row does. */
const partsFrom = (text: string, status: TaskAsk["status"], now: number, until?: number): AskPart[] => bundleOf(text).map((ask) => {
  const part: AskPart = { ask: clip(ask, ASK_LIMITS.ask), status: status === "done" || status === "declined" ? "open" : status, changedAt: now };
  if (until !== undefined) part.until = until;
  return part;
});
// words cut to fit end in the clip mark: what was cut away may have been a key, a number or a part, so they name no parts of their own
const isCut = (text: string) => clippedTitle.test(text);
const partsRead = (text: string, status: TaskAsk["status"], now: number, until?: number): AskPart[] => isCut(text) ? [] : partsFrom(text, status, now, until);
// work saved on a question card: an older build kept a card the bot set building or gave a ref as a question
const isWorked = (ask: TaskAsk) => ask.status === "building" || Boolean(ask.ref);
// a row saved before its parts were reads them from its words by the same rule; a question card's words name none until the bot
// takes it on, and a closed row stays whole
const partsOf = (ask: TaskAsk): AskPart[] =>
  ask.parts ?? (!isOpenAsk(ask) || (isQuestion(ask) && !isWorked(ask)) ? [] : partsRead(ask.ask, ask.status, ask.changedAt, ask.until));
// what is left of a part's words once case, punctuation, articles, a request's opening (can you, I'd like you to, also), a closing
// please and its verb's -ing or -e are gone
const LEAD = /^(?:(?:hey|hi|ok|okay|so|also|and|then|just|please|pls) |(?:would|do) you mind |(?:can|could|would|will) (?:you|we) |should (?:i|we) |let (?:s|me) |(?:i d|i would) like (?:you )?to |i (?:want|need) you to |(?:i|we) need to |(?:i m|i am|we re|we are) going to |going to |gonna |(?:i|we) ll |(?:i|we) will )+/;
const gist = (text: string) => words(text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").replace(/\b(?:a|an|the)\b/g, " "))
  .replace(LEAD, "").replace(/ (?:please|pls|thanks|thank you)$/, "").replace(/^(\p{L}+?)(?:ing|e)(?= |$)/u, "$1");
// one part's words say another's again: the same gist, one ending in the other's two words or more (an opening the list misses), or the
// start of it where one was clipped
const restates = (one: string, other: string) => {
  const [a, b] = [gist(one), gist(other)];
  if (!a || !b) return false;
  const [long, short] = a.length >= b.length ? [a, b] : [b, a];
  return a === b || (short.includes(" ") && long.endsWith(` ${short}`)) || (one.endsWith("…") && b.startsWith(a)) || (other.endsWith("…") && a.startsWith(b));
};
const isParkedPart = (part: AskPart, now: number) => part.status !== "done" && part.status !== "declined" && part.until !== undefined && part.until > now;
const isSettledPart = (part: AskPart, now: number) => (part.status === "done" && part.ref !== undefined) || part.status === "declined" || isParkedPart(part, now);

/** Each part, by id and words, that keeps its ask from closing: not delivered with its own ref, declined or parked to a future date. */
export function partsLeft(ask: TaskAsk, now: number): string[] {
  return partsOf(ask).flatMap((part, index) => isSettledPart(part, now) ? [] : [`${ask.id}.${index + 1} ${part.ask}`]);
}

/** Why the ask cannot close done, or declined, yet, naming the call that fixes it; "" when it can. Every path that closes an ask asks this. */
function closeRefusal(ask: TaskAsk, now: number, status: "done" | "declined" = "done"): string {
  // a declined ask leaves no parked part to come back
  const left = partsLeft(ask, status === "done" ? now : Infinity);
  return left.length ? settleEach(ask, left, status) : "";
}

function settleEach(ask: TaskAsk, left: readonly string[], status: "done" | "declined"): string {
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

// a bundled ask follows its parts: on the list while one is owed, else parked to its first parked part's date; once each is
// settled, one parked closes, and one on the list stays there for the bot or its PR to close
function follow(ask: TaskAsk, now: number, close: boolean): void {
  const parts = partsOf(ask);
  if (!parts.length) return;
  if (parts.some((part) => !isSettledPart(part, now))) {
    if (!isOpenAsk(ask)) ask.status = "open";
    delete ask.until;
    return;
  }
  const parked = parts.filter((part) => isParkedPart(part, now));
  if (parked.length) Object.assign(ask, { status: "open", until: Math.min(...parked.map((part) => part.until!)) });
  else if (close && isParked(ask, now)) {
    ask.status = parts.every((part) => part.status === "declined") ? "declined" : "done";
    delete ask.until;
  }
}
const disposition = (ask: TaskAsk, now: number) => !isOpenAsk(ask) ? ask.status : isParked(ask, now) ? `parked ${ask.until}` : "listed";
// what the bot is told when an ask's parts left it other than its own update did
function followNote(ask: TaskAsk, now: number): string {
  if (!isOpenAsk(ask)) return `${ask.id} closed ${ask.status}: each part is settled.`;
  if (isParked(ask, now)) return `${ask.id} stays parked until its parked parts come back ${day(ask.until!)}.`;
  return `${ask.id} is back on the list: ${partsLeft(ask, now)[0]!.split(" ")[0]} is owed.`;
}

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

const clippedTitle = /…[?？]?$/;
const titleWords = (text: string) => text.trim().split(/\s+/)
  .map((word) => /[\\/]|[\p{L}\p{N}_-]\.[\p{L}\p{N}]/u.test(word) ? word : word.toLowerCase()).join(" ");
const askKeyOf = (text: string) => createHash("sha256").update(titleWords(text)).digest("hex");

function matchingAsk(asks: TaskAsk[], text: string, matchKey?: string) {
  const title = titleWords(text);
  let key = matchKey;
  return asks.find((ask) => {
    if (!isOpenAsk(ask)) return false;
    if (matchKey && ask.kind) return false;
    if (ask.matchKey) return ask.matchKey === (key ??= askKeyOf(text));
    return !matchKey && !clippedTitle.test(ask.ask) && titleWords(ask.ask) === title;
  });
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
  // the status the call last gave each ask itself, and the asks whose parts it changed
  const own = new Map<TaskAsk, TaskAskUpdate["status"]>();
  const moved = new Set<TaskAsk>();
  const notes: string[] = [];
  for (const update of updates) {
    const [, id, place] = /^(A\d+)(?:\.(\d+))?$/.exec(update.id?.trim().toUpperCase() ?? "") ?? [undefined, update.id?.trim().toUpperCase()];
    const full = update.ask?.trim() ?? "";
    const text = full.length > ASK_LIMITS.ask ? clip(full, ASK_LIMITS.ask) : full;
    const matchKey = update[parsedKey] ?? (full !== text ? askKeyOf(full) : undefined);
    const identity = matchKey ?? (clippedTitle.test(text) ? askKeyOf(text) : undefined);
    // the full words name the parts, even where the ask itself was cut to fit
    const said = update.said?.trim() || full;
    const target = id
      ? asks.find((ask) => ask.id === id)
      : text ? matchingAsk(asks, text, matchKey) : undefined;
    if (id && !target) {
      return { error: `Unknown ask id ${id}. Open asks: ${asks.filter(isOpenAsk).map((ask) => ask.id).join(", ") || "none"}.` };
    }
    // parts read from an older row's words are its own from the first touch, so a close earlier in the call cannot erase them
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
      if (text) part.ask = text;
      part.status = status;
      if (parked) part.until = until;
      else delete part.until;
      if (update.ref) part.ref = update.ref;
      else if (update.ref !== undefined) delete part.ref;
      part.changedAt = now;
      target.parts = parts;
      target.changedAt = now;
      moved.add(target);
      continue;
    }
    if (target) {
      // a question card the bot files as its own open ask, sets building or gives a ref becomes that work: no longer a question its answer settles
      const takes = isQuestion(target) && status !== "done" && status !== "declined" && (update.status === "building" || Boolean(update.ref) || (!id && update.status === "open"));
      // what the ask holds: its own parts, or a question card's, named by its words as the bot takes it on and before any rename
      const had = takes && !target.parts ? partsRead(target.ask, status, now, parked ? until : undefined) : partsOf(target);
      if (id && text && (matchKey || text !== target.ask)) {
        target.ask = text;
        if (target.key) target.key = filingKey(update[parsedKey] ? said : full);
        if (identity) target.matchKey = identity;
        else delete target.matchKey;
      }
      // new words add only the parts they name that the ask does not hold, restated or not, and a rename never drops one; a repeat
      // of a row's words adds none to one that has parts, and a question card's words name none until the bot takes it on
      const named = text && (id || !had.length) && (takes || !isQuestion(target))
        ? partsFrom(said, status, now, parked ? until : undefined).filter((part) => !had.some((kept) => restates(kept.ask, part.ask)))
        : [];
      if (had.length + named.length > ASK_LIMITS.parts) return { error: `${target.id} holds at most ${ASK_LIMITS.parts} parts; add the rest as a new ask.` };
      // a close whose words split a row holding none files the parts first, so the ids its note names are on the record
      if ((status === "done" || status === "declined") && !had.length && named.length) {
        target.parts = partsFrom(said, target.status, now, target.until);
        target.changedAt = now;
        const state = isParked(target, now) ? `parked until ${day(target.until!)}` : target.status;
        notes.push(`${target.id} stays ${state}; the parts its words name are saved now. ${settleEach(target, target.parts.map((part, index) => `${target.id}.${index + 1} ${part.ask}`), status)}`);
        if (!id && !merged.includes(target.id)) merged.push(target.id);
        continue;
      }
      if (had.length + named.length) target.parts = [...had, ...named];
      if (takes) {
        delete target.kind;
        delete target.choices;
      }
      own.set(target, update.status);
      target.status = status;
      if (parked) target.until = until;
      else delete target.until;
      if (update.ref) target.ref = update.ref;
      else if (update.ref !== undefined) delete target.ref;
      target.changedAt = now;
      // parking the ask parks each part it still owes; one parked to a sooner date keeps it
      if (parked && target.parts) {
        target.parts = target.parts.map((part) => part.status === "done" || part.status === "declined" || (isParkedPart(part, now) && part.until! <= until) ? part : { ...part, status: "open", until, changedAt: now });
      }
      if (!id && !merged.includes(target.id)) merged.push(target.id);
      continue;
    }
    if (!text) return { error: "A new ask needs ask, the user's words in brief; send id to update one." };
    last += 1;
    const parts = partsFrom(said, status, now, parked ? until : undefined);
    if (parts.length && (status === "done" || status === "declined")) return { error: `"${text}" has parts that ship apart: add it open or building, then settle each part by id before closing it.` };
    asks.push({ id: `A${last}`, ask: text, status, ...(identity ? { matchKey: identity } : {}), ...(update.ref ? { ref: update.ref } : {}), ...(parked ? { until } : {}), ...(parts.length ? { parts } : {}), at: now, changedAt: now });
    added.push(`A${last}`);
  }
  // checked once every update applied, so parts settled in the same call count wherever they sit in it, and before any trim:
  // a close is checked, a park or a part's change is followed, and an ask set open, building or waiting stays as set
  for (const target of new Set([...own.keys(), ...moved])) {
    const asked = own.get(target);
    const meant = disposition(target, now);
    if (asked === "declined" && closeRefusal(target, now, "declined")) return { error: closeRefusal(target, now, "declined") };
    if (asked === "done") {
      const closed = closedAsk(target, now);
      if (!closed) return { error: closeRefusal(target, now) };
      Object.assign(target, closed);
    } else if (asked === undefined || asked === "parked") follow(target, now, asked === undefined);
    if (disposition(target, now) !== meant) notes.push(followNote(target, now));
  }
  const trimmed = trimClosed(asks);
  const saved = [added.length ? `added ${added.join(", ")}` : "", merged.length ? `merged into ${merged.join(", ")}` : ""].filter(Boolean).join("; ");
  const parkedCount = asks.filter((ask) => isParked(ask, now)).length;
  const open = asks.filter(isOpenAsk).length - parkedCount;
  return { asks, lastAskId: last, trimmed, note: [`Asks saved${saved ? `: ${saved}` : ""}; ${open} open${parkedCount ? `, ${parkedCount} parked` : ""}.`, ...notes].join(" ") };
}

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

/** A group's asks as `botId` reads them: a skipped question shows only to the bot whose card it was. With no bot, none do. */
export function asksHeardBy(asks: TaskAsk[] | undefined, rows: readonly Message[], botId?: string): TaskAsk[] | undefined {
  if (!asks?.some(isQuestion)) return asks;
  const own = new Set(rows.flatMap((row) => (botId && isAskUserCard(row) && row.from?.botId === botId ? [words(clip(row.card!.subtitle, ASK_LIMITS.ask))] : [])));
  return asks.filter((ask) => !isQuestion(ask) || own.has(words(ask.ask)));
}

// an exact repeat of the same kind over the full words before the clip: case, spacing, apostrophe style and closing
// punctuation aside, so "the icon and layout" is new work beside a done "the icon", and a path keeps its case: src/Header.ts is not src/header.ts
const filingKey = (text: string) => askKeyOf(text.replace(/[‘’]/g, "'").replace(/[\s.!?]+$/, ""));

/** Files what a turn may have left open, unchecked, each with its own id: a promise as kind promise with any running line as its ref, never its status, and the user's question as their ask. It only adds: a filed ask, open, done or declined, takes nothing but an exact repeat of its full words. Null when nothing changes. */
export function fileLeftovers(book: AskBook | undefined, left: readonly { ask: string; promise?: true; note?: string }[], now: number): SavedAsks | null {
  const asks = (book?.asks ?? []).map((item) => ({ ...item }));
  const first = lastAskIdOf(book);
  let lastAskId = first;
  // an ask filed without a key (an engine's own, or older) matches on its text; a clipped one proves no repeat
  // keyed by kind as well, so each item is one lookup rather than a pass over every filed ask
  const filedKey = (promise: boolean, key: string) => `${promise ? "promise" : "ask"} ${key}`;
  const keys = new Set(asks.flatMap((filed) => {
    if (isQuestion(filed)) return [];
    const key = filed.key ?? (clippedTitle.test(filed.ask) ? filed.matchKey : filingKey(filed.ask));
    return key ? [filedKey(isPromise(filed), key)] : [];
  }));
  for (const item of left) {
    // a long question keeps its "?" so a later turn still reads it as one
    const mark = item.promise ? undefined : QUESTION_MARK.exec(item.ask.trim())?.[0];
    const ask = mark ? `${clip(item.ask.trim().slice(0, -1), ASK_LIMITS.ask - 1)}${mark}` : clip(item.ask, ASK_LIMITS.ask);
    const key = filingKey(item.ask);
    if (!ask || keys.has(filedKey(Boolean(item.promise), key))) continue;
    const matchKey = clippedTitle.test(ask) ? askKeyOf(item.ask) : undefined;
    if (matchKey && keys.has(filedKey(Boolean(item.promise), matchKey))) continue;
    lastAskId += 1;
    // shown 0: no turn showed it yet, so the next one does, resumed or not
    const filed: TaskAsk = { id: `A${lastAskId}`, ask, status: "open", shown: 0, key, at: now, changedAt: now };
    if (matchKey) filed.matchKey = matchKey;
    if (item.promise) filed.kind = "promise";
    if (item.note) filed.ref = clip(item.note, ASK_LIMITS.ref);
    // the full words name its parts as a bot's own filing would
    const parts = partsFrom(item.ask, "open", now);
    if (parts.length) filed.parts = parts;
    asks.push(filed);
    keys.add(filedKey(Boolean(item.promise), key));
  }
  if (lastAskId === first) return null;
  trimClosed(asks);
  return { asks, lastAskId };
}

/** Drops the questions filed from a line since taken back; one filed before that line, or worked on, stays. Null when none matches. */
export function dropLeftovers(book: AskBook | undefined, left: readonly { ask: string }[], lineAt: number): SavedAsks | null {
  const keys = new Set(left.map((item) => filingKey(item.ask)));
  const asks = book?.asks?.filter((ask) => ask.status !== "open" || ask.kind || isWorked(ask) || !ask.key || !keys.has(ask.key) || ask.at < lineAt);
  return asks && asks.length < book!.asks!.length ? { asks, lastAskId: lastAskIdOf(book) } : null;
}

/** A card answered after its question was filed: one filed for this card goes and an older one closes done. A question the bot
 * takes on stops being one; one saved with work on it before that (building, a ref or parts) stays as that work. Null when none matches. */
export function answerQuestionAsk(existing: readonly TaskAsk[] | undefined, question: string, cardAt: number, now: number): TaskAsk[] | null {
  const ask = words(clip(question, ASK_LIMITS.ask));
  const asks = (existing ?? []).map((item) => ({ ...item }));
  const index = asks.findIndex((item) => isQuestion(item) && isOpenAsk(item) && words(item.ask) === ask);
  if (index < 0) return null;
  const filed = asks[index]!;
  if (isWorked(filed) || filed.parts?.length) {
    delete filed.kind;
    delete filed.choices;
    filed.changedAt = now;
  } else if (filed.at >= cardAt) asks.splice(index, 1);
  else Object.assign(filed, { status: "done", changedAt: now });
  return asks;
}

/** Files a skipped question again once the answer sent at `lineAt` is taken back: one that answer only closed opens again, one settled another way since its card stays. */
export function reopenQuestionAsk(book: AskBook | undefined, question: string, choices: readonly string[], cardAt: number, lineAt: number, now: number): SavedAsks | null {
  const ask = words(clip(question, ASK_LIMITS.ask));
  const asks = (book?.asks ?? []).map((item) => ({ ...item }));
  const same = asks.filter((item) => words(item.ask) === ask);
  const closed = same.at(-1);
  if (same.some(isOpenAsk) || !closed || closed.changedAt < cardAt) return addQuestionAsk(book, question, choices, now);
  if (!isQuestion(closed) || isWorked(closed) || closed.status !== "done" || closed.changedAt < lineAt) return null;
  Object.assign(closed, { status: "open", changedAt: now });
  return { asks, lastAskId: lastAskIdOf(book) };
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
const MAX_LISTED_BUILDING = 3;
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
const partLines = (ask: TaskAsk, now: number) => partsOf(ask).map((part, index) =>
  `\n- ${ask.id}.${index + 1} ${isParkedPart(part, now) ? `parked back ${day(part.until!)}` : part.status}: ${part.ask}${part.ref ? ` (${part.ref})` : ""}`).join("");
const askLine = (ask: TaskAsk, now: number, carried = false, verdict = needsVerdict(ask, now), ownTools = false) => (isParked(ask, now)
  ? `- ${ask.id} parked back ${day(ask.until!)}: ${ask.ask}`
  : `- ${ask.id} ${ask.status}${ask.kind ? ` ${ask.kind}` : ""}${carried || unchecked(ask) ? " unchecked" : ""}${verdict ? ownTools ? " 3+ days" : " needs verdict" : ""} ${day(ask.at)}: ${ask.ask}${ask.choices ? ` (choices: ${ask.choices})` : ""}${ask.ref ? ` (${ask.ref})` : ""}`) + partLines(ask, now);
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
  const line = (ask: TaskAsk, ownTools = false) => (isParked(ask, now) || isWaiting(ask) || verdict(ask) ? askLine(ask, now, false, verdict(ask), ownTools) : shortLine(ask, now));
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
  const ids = new Set(Array.from(sent.matchAll(/^- (A\d+) waiting-for-user (?:needs verdict|3\+ days) /gm), (match) => match[1]));
  return (asks ?? []).filter((ask) => isWaiting(ask) && ids.has(ask.id)).map((ask) => ask.id);
}

/** Every open ask, then each parked one with the day it comes back. Empty when none is open. */
export function asksBlock(asks: readonly TaskAsk[] | undefined, now: number, statusTurn = false, ownTools = false): string {
  return listBlock(asks ?? [], now, statusTurn, false, [], ownTools).text;
}

/** The list, or with verdictOnly just the asks needing a verdict; off a status turn only the MAX_LISTED_WAITING least recently shown waiting ones say so. shown holds the rows it carries. */
function listBlock(asks: readonly TaskAsk[], now: number, statusTurn: boolean, verdictOnly: boolean, quiet: readonly TaskAsk[] = [], ownTools = false) {
  const open = asks.filter(isOpenAsk);
  if (!open.length) return { text: "", shown: open };
  const parked = open.filter((ask) => isParked(ask, now)).length;
  const due = open.filter((ask) => !quiet.includes(ask) && needsVerdict(ask, now));
  if (verdictOnly && !due.length) return { text: "", shown: due };
  const asked = statusTurn ? due : verdictRows(due);
  const { shown: listedRows, line } = listed(verdictOnly ? asked : asks, now, statusTurn ? undefined : new Set(asked));
  const shown = quiet.length ? listedRows.filter(ask => !quiet.includes(ask)) : listedRows;
  const them = due.length === 1 ? "it" : "them";
  const flagged = due.length ? `, ${due.length} need${due.length === 1 ? "s" : ""} a verdict: no ref and no change in 3+ days${due.some((ask) => ask.status === "waiting-for-user") ? ", or waiting on the user that long, so check whether the user already did their part, then" : ", so"} build, park or close ${them} yourself, and ask the user about at most 3 at a time` : "";
  const waiting = open.length - shown.length - quiet.length;
  const rotated = !waiting ? "" : verdictOnly ? ` ${waiting} more show on a status question.` : ` ${waiting} more wait for the next turn, least recently shown first.`;
  const questions = shown.some(isQuestion) ? " A question is your own card still unanswered on the user's screen: never re-ask it; close moot or answered ones." : "";
  const promises = shown.some(isPromise) ? ` A promise is your own "I'll" Wink read from a turn, maybe on another engine.` : "";
  const check = shown.some(unchecked) ? ` An unchecked row may be done or running already: ${ownTools ? "never start one twice." : CHECK}` : "";
  const text = [
    `${ASKS_LIST} - ${open.length - parked} open${quiet.length ? `, including ${quiet.length} above` : ""}${ownTools ? "" : flagged}.${rotated}${statusTurn ? " Build any summary or status from this list." : ""}${ownTools ? "" : questions}${promises}${check}]`,
    ...rows(shown, ask => line(ask, ownTools), statusTurn),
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

function leftBlock(asks: readonly TaskAsk[], now: number, ownTools: boolean): string {
  if (!asks.length) return "";
  return [
    `[Wink asks the last turn may have left open, unchecked - ${asks.length}: ${ownTools ? "never start one twice." : CHECK}]`,
    ...rows(asks, (ask) => askLine(ask, now, true), false),
  ].join("\n");
}

// another chat's ids mean nothing here, so its asks show without them
function elsewhereBlock(asks: readonly TaskAsk[], now: number, ownTools: boolean): string {
  if (!asks.length) return "";
  const shown = asks.slice(0, ASK_LIMITS.kept);
  const more = asks.length - shown.length;
  return [
    `[Wink asks from the user's other chats with you - ${asks.length}${ownTools ? "" : "; update them in that chat"}.${more ? ` ${more} more not shown.` : ""}]`,
    ...shown.map((ask) => askLine(ask, now, false, !ownTools && needsVerdict(ask, now)).replace(/^- A\d+(?:\.\d+)? /gm, "- ")),
  ].join("\n");
}

// "done" names nothing, so a typed reply carries the newest asks waiting on the user beside the verdict rows
function waitingBlock(asks: readonly TaskAsk[], now: number, ownTools: boolean): string {
  if (!asks.length) return "";
  const more = asks.length - MAX_LISTED_WAITING;
  return [
    `[Wink asks waiting on the user - ${asks.length} open, newest first.${ownTools ? "" : " If this message finishes or answers one, update it by ID and go on; otherwise leave them alone and do not nag."}]`,
    ...asks.slice(0, MAX_LISTED_WAITING).map((ask) => askLine(ask, now, false, false)),
    ...(more > 0 ? [`- +${more} more waiting on the user; a status question lists them`] : []),
  ].join("\n");
}

const QUIET = "[Wink quiet check - a ref alone is not progress. Check first, never start work twice.";
const QUIET_CHECK = QUIET + " For each, show proof (merged, released or test output) and close it, do the next step now and record it, or park it with a date and why. For decisions only the user can make, ask the user about at most 3 at a time. Record each outcome by ID through update_task_state.]";

export function ownToolsAskHistory(text: string): string {
  return text.replaceAll(CHECK, "never start one twice.").replaceAll(QUIET_CHECK, QUIET + "]")
    .replace(/^(\[Wink asks list - \d+ open)[^\n]*/gm, "$1.]")
    .replace(/^(- A\d+ [\w-]+(?: (?:promise|question))?(?: unchecked)?) needs verdict /gm, "$1 3+ days ");
}

const checkKey = (ask: TaskAsk) => `${ask.id}:${ask.at}`;

function quietAsks(asks: readonly TaskAsk[], now: number, checkedAt: Readonly<Record<string, number>>) {
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  if (Object.values(checkedAt).some(time => time >= midnight && time <= now)) return [];
  // Checks in one turn share a timestamp. Keep their order when a batch wraps around.
  const order = new Map(Object.keys(checkedAt).map((key, index) => [key, index]));
  const last = (ask: TaskAsk) => Math.max(ask.changedAt, checkedAt[checkKey(ask)] ?? 0);
  return asks.filter(ask => !isQuestion(ask) && !isParked(ask, now) && now - ask.changedAt >= 24 * 60 * 60 * 1000 &&
    (ask.status === "building" || (ask.status === "open" && (ask.ref || isPromise(ask)))))
    .sort((a, b) => last(a) - last(b) || (order.get(checkKey(a)) ?? -1) - (order.get(checkKey(b)) ?? -1) || byAge(a, b)).slice(0, 3);
}

export function shownChecks(asks: readonly TaskAsk[], sent: string, now: number, checkedAt: Readonly<Record<string, number>> = {}) {
  const header = sent.includes(QUIET_CHECK) ? QUIET_CHECK : QUIET + "]";
  const start = sent.indexOf(header + "\n- ");
  if (start < 0) return;
  const block = sent.slice(start + header.length + 1).split(/\n(?!- )/, 1)[0]!;
  const keys = new Map(asks.map(ask => [ask.id, checkKey(ask)]));
  const live = new Set(keys.values());
  const next = Object.fromEntries(Object.entries(checkedAt).filter(([key]) => live.has(key)));
  for (const [, id] of block.matchAll(/^- (A\d+) /gm)) {
    const key = keys.get(id!);
    if (!key) continue;
    delete next[key];
    next[key] = now;
  }
  return next;
}

/** Without a full record, show all open asks on status turns, verdicts and named asks otherwise.
 * On typed turns also show the newest work in progress and asks waiting on the user. */
export function asksNudge(asks: readonly TaskAsk[] | undefined, now: number, text: string, elsewhere: readonly TaskAsk[] = [], typed = false, checkedAt: Readonly<Record<string, number>> = {}, ownTools = false): string {
  const status = isStatusTurn(text);
  const all = asks ?? [];
  const quiet = quietAsks(all, now, checkedAt);
  const check = quiet.length ? [ownTools ? QUIET + "]" : QUIET_CHECK, ...quiet.map(ask => shortLine(ask, now))].join("\n") : "";
  if (status) return [check, listBlock(all, now, true, false, quiet, ownTools).text, elsewhereBlock(elsewhere.filter(isOpenAsk), now, ownTools)].filter(Boolean).join("\n");
  const own = quiet.length ? all.filter(ask => !quiet.includes(ask)) : all;
  const verdict = listBlock(own, now, false, true, [], ownTools);
  const left = own.filter((ask) => isOpenAsk(ask) && ask.shown === 0 && !needsVerdict(ask, now));
  // each ask rides one block: what the verdict rows or their budget left out stays nameable, and a named row asks no verdict
  const sent = new Set([...verdict.shown, ...left]);
  const recent = typed ? own.filter(ask => !sent.has(ask) && (ask.status === "building" || isWaiting(ask)))
    .sort((left, right) => right.changedAt - left.changedAt) : [];
  const waiting = recent.filter(ask => isWaiting(ask) && !isQuestion(ask) && !isPromise(ask));
  const building = recent.filter(ask => ask.status === "building");
  const sprint = building.slice(0, MAX_LISTED_BUILDING);
  const more = building.length - sprint.length;
  for (const ask of [...waiting.slice(0, MAX_LISTED_WAITING), ...sprint]) sent.add(ask);
  const mine = new Set(own.filter((ask) => !sent.has(ask)));
  const render = (picked: readonly TaskAsk[], plain = false) => {
    const hits = picked.filter((ask) => mine.has(ask));
    return [
      hits.length ? [`[Wink asks the user's message names - ${hits.length} of ${all.filter(isOpenAsk).length} open; a status question lists them all.${hits.some(unchecked) ? ` An unchecked row may be done already: check first,${plain ? "" : " close it by ID,"} never start one twice.` : ""}]`, ...hits.map((ask) => askLine(ask, now, false, false))].join("\n") : "",
      elsewhereBlock(picked.filter((ask) => !mine.has(ask)), now, plain),
    ].filter(Boolean).join("\n");
  };
  const picked: TaskAsk[] = [];
  // ref words only add matches: refs sharing a title's words never make that title common
  for (const ask of new Set([...named([...mine, ...elsewhere], text), ...named([...mine, ...elsewhere], text, true)])) {
    if (picked.length === NAMED_MAX) break;
    const next = render([...picked, ask]);
    if (!picked.length || Buffer.byteLength(next, "utf8") <= NAMED_BYTES) picked.push(ask);
  }
  // Pick the same rows on every engine before shortening the heading or clipping the best match.
  const matches = render(picked, ownTools);
  const hits = Buffer.byteLength(matches, "utf8") <= NAMED_BYTES ? matches
    : `${Buffer.from(matches, "utf8").subarray(0, NAMED_BYTES - 3).toString("utf8").replace(/\uFFFD+$/u, "")}…`;
  const work = sprint.length ? [
    "[Wink sprint - what you're building, newest first]",
    ...sprint.map((ask) => shortLine(ask, now)),
    ...(more ? ["- +" + more + " more building. A status question lists them all."] : []),
  ].join("\n") : "";
  return [check, verdict.text, leftBlock(left, now, ownTools), waitingBlock(waiting, now, ownTools), work, hits].filter(Boolean).join("\n");
}
