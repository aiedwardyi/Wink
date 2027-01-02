// One shimmer label per real wait phase. Partial reply text paints above the
// mascot once deltas arrive; before the first token, this label is what
// separates a slow provider from a wedged one. Every phase below reads a
// signal the client already receives.
import { fromMarkdown } from "mdast-util-from-markdown";
import { isVoiceLine, type CallTag } from "../../shared/live-call";
import { isActiveRunStatus } from "../../shared/working-thread";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

import type { Message } from "@/state/store";
import { isRetryRow } from "./activity-runs";
import { worksInGroup, type Speakers } from "./group-speakers";
import { t } from "./i18n";
import { snapshotCoversHello } from "./live-events";
import type { PeerPreview } from "./live-sync-preview";

/** Last turn-lifecycle runtime event seen on a thread. Cleared each turn. */
export type TurnSignal = "preparing" | "started" | "retrying";

export type TurnSignals = Readonly<Record<string, TurnSignal>>;

/** What just happened to a thread, in the vocabulary of the live event stream. */
export type TurnEvent =
  | "started"
  | "retrying"
  | "settled-message"
  | "rewound"
  | "completed"
  | "sent"
  | "hydrated"
  | "edited"
  | "dispatched";

export type TurnPhase = "preparing" | "waiting" | "retrying" | "reasoning" | "tool" | "responding";

export type StreamKind = "assistant_text" | "reasoning_text";

export type StreamBuffers = {
  streaming?: string;
  replyTurnId?: string;
  reasoning?: string;
};

export type TurnStreamState = {
  streaming: Record<string, string>;
  replyTurnId?: Record<string, string>;
  reasoning: Record<string, string>;
  signal: TurnSignals;
  /** `peerAt`: the text is another PC's answer, not this PC's turn, and began then. */
  reveal?: Record<string, { whole: number; ended?: boolean; cached?: boolean; peerAt?: number; beside?: boolean }>;
  /** Other PCs' lines typed while a turn runs here: rows of their own, so the live row leaves their text alone (`reveal.beside`). */
  beside?: Record<string, PeerPreview[]>;
  /** Client wait generation. Bumped when a turn starts before the tail moves. */
  gen?: Record<string, number>;
  /** Identity the current buffers were written under, per thread. */
  turn?: Record<string, string>;
  /** Engine events seen per thread; each one restarts the no-reply wait. Only grows: the turn id keeps each wait key unique. */
  heard?: Record<string, number>;
};

/** Identity of the wait on screen: generation plus the transcript tail. */
export function currentTurnId(
  state: Pick<TurnStreamState, "gen">,
  threadId: string,
  lastMessageId?: string,
): string {
  return `${state.gen?.[threadId] ?? 0}:${lastMessageId ?? ""}`;
}

export function heardEngine(prev: TurnStreamState, threadId: string): TurnStreamState {
  return { ...prev, heard: { ...prev.heard, [threadId]: (prev.heard?.[threadId] ?? 0) + 1 } };
}

/** Discard buffers that do not belong to this thread's current wait. */
export function buffersForTurn(
  state: Pick<TurnStreamState, "streaming" | "reasoning" | "gen" | "turn" | "reveal">,
  threadId: string,
  lastMessageId?: string,
): StreamBuffers {
  if ((state.turn?.[threadId] ?? "") !== currentTurnId(state, threadId, lastMessageId)) return {};
  return { streaming: state.reveal?.[threadId]?.beside ? undefined : state.streaming[threadId], reasoning: state.reasoning[threadId] };
}

/** A thread's turn without its typed text: it changes per stage, not per frame. */
export type ThreadTurn = {
  signal?: TurnSignal;
  replyTurnId?: string;
  turnId: string;
  heard: number;
  /** "" once that stream kind arrived, as turnPhase reads it. */
  streaming?: "";
  reasoning?: "";
  replying: boolean;
  ended: boolean;
  cached?: boolean;
  /** The live row holds another PC's answer, begun then: it says nothing about a turn running here. */
  peerAt?: number;
};

export function threadTurn(state: TurnStreamState, threadId: string, lastMessageId?: string): ThreadTurn {
  const live = buffersForTurn(state, threadId, lastMessageId);
  const peerAt = state.reveal?.[threadId]?.peerAt;
  return {
    signal: state.signal[threadId],
    replyTurnId: state.replyTurnId?.[threadId],
    turnId: currentTurnId(state, threadId, lastMessageId),
    heard: state.heard?.[threadId] ?? 0,
    streaming: peerAt !== undefined || live.streaming === undefined ? undefined : "",
    reasoning: live.reasoning === undefined ? undefined : "",
    replying: Boolean(live.streaming),
    ended: state.reveal?.[threadId]?.ended === true,
    cached: state.reveal?.[threadId]?.cached,
    peerAt,
  };
}

export function sameThreadTurn(a: ThreadTurn, b: ThreadTurn): boolean {
  return a.signal === b.signal && a.turnId === b.turnId && a.replyTurnId === b.replyTurnId && a.heard === b.heard && a.streaming === b.streaming
    && a.reasoning === b.reasoning && a.replying === b.replying && a.ended === b.ended && a.cached === b.cached && a.peerAt === b.peerAt;
}

export type LiveReply = { text: string; whole?: number };

export function liveReply(state: TurnStreamState, threadId: string, lastMessageId?: string): LiveReply | null {
  const text = buffersForTurn(state, threadId, lastMessageId).streaming;
  return text ? { text, whole: state.reveal?.[threadId]?.whole } : null;
}

export function sameLiveReply(a: LiveReply | null, b: LiveReply | null): boolean {
  return a === b || (a !== null && b !== null && a.text === b.text && a.whole === b.whole);
}

/** Thread to backfill from a busy snapshot, or none if the work may be elsewhere. */
export function hydrationTurnThread(
  bot: { id?: string; busy?: boolean; threadId: string; workingThreadId?: string | null },
  groups: readonly Speakers[] = [],
): string | undefined {
  if (!bot.busy) return undefined;
  if (bot.workingThreadId) return bot.workingThreadId;
  if (bot.id && groups.some((group) => worksInGroup(group, bot.id))) return undefined;
  return bot.threadId;
}

/** An idle snapshot supersedes earlier starts, even when the completion was lost. */
export function idleSnapshotCoversStart(
  snapshot: { cursor?: string; bots: readonly { threadId: string; busy?: boolean }[] },
  threadId: string,
  seq?: number,
): boolean {
  const { cursor, bots } = snapshot;
  if (!cursor || !Number.isSafeInteger(seq)) return false;
  return snapshotCoversHello(cursor, `${cursor.slice(0, cursor.lastIndexOf(":"))}:${seq}`) &&
    bots.some(bot => bot.threadId === threadId && bot.busy === false);
}

/** Where a busy bot's turn runs when that is not its own open chat. */
export function turnElsewhere(
  bot: { id?: string; busy?: boolean; threadId: string; workingThreadId?: string | null },
  groups: readonly (Speakers & { name: string; threadId: string; tasks?: readonly { threadId: string }[] })[] = [],
  runs: readonly { routineName: string; status: string; threadId?: string }[] = [],
  joined: readonly { state: { roomName: string } | null; myBots?: readonly { botId: string; working?: boolean }[] }[] = [],
): { kind: "room" | "routine"; name: string } | null {
  if (!bot.busy && !bot.id) return null;
  const thread = hydrationTurnThread(bot, groups);
  if (thread === bot.threadId) return null;
  const group = groups.find((candidate) =>
    thread
      ? candidate.threadId === thread || candidate.tasks?.some((task) => task.threadId === thread)
      : worksInGroup(candidate, bot.id),
  );
  if (group) return { kind: "room", name: group.name };
  const run = thread && runs.find((candidate) => candidate.threadId === thread && isActiveRunStatus(candidate.status));
  if (run) return { kind: "routine", name: run.routineName };
  // A joined room's turn runs in a hidden task, so only the room's own flag names it.
  const room = joined.find((candidate) => candidate.myBots?.some((mine) => mine.botId === bot.id && mine.working));
  return room?.state ? { kind: "room", name: room.state.roomName } : null;
}

/** Last visible message id as frames fold, including before React commits. */
export function rememberStreamTail(tails: Record<string, string>, threadId: string, messageId: string) {
  if (tails[threadId] === messageId) return tails;
  return { ...tails, [threadId]: messageId };
}

const DISPATCH_PENDING = "\u0000dispatch-pending:";
type PendingDispatch = { previous: string | null; dispatchedAt: number };

function pendingDispatch(value: string | undefined): PendingDispatch | null {
  if (!value?.startsWith(DISPATCH_PENDING)) return null;
  try {
    const parsed = JSON.parse(value.slice(DISPATCH_PENDING.length)) as Partial<PendingDispatch>;
    return typeof parsed.dispatchedAt === "number" && Number.isFinite(parsed.dispatchedAt)
      ? { previous: typeof parsed.previous === "string" ? parsed.previous : null, dispatchedAt: parsed.dispatchedAt }
      : null;
  } catch {
    return null;
  }
}

/** Live provider turn id per thread; dispatch pending uses a private marker. */
export function liveTurnIdAfter(
  live: Record<string, string>,
  threadId: string,
  event: { type: string; turnId?: string },
) {
  if ((event.type === "turn.started" || event.type === "turn.retrying") && event.turnId) {
    const current = live[threadId];
    if (pendingDispatch(current)?.previous === event.turnId) return live;
    return live[threadId] === event.turnId ? live : { ...live, [threadId]: event.turnId };
  }
  if (event.type === "turn.completed") {
    if (event.turnId && live[threadId] && live[threadId] !== event.turnId) return live;
    if (!(threadId in live)) return live;
    const { [threadId]: _ended, ...rest } = live;
    return rest;
  }
  return live;
}

/** Invalidate the provider turn until the replacement announces its id. */
export function liveTurnIdAfterDispatch(live: Record<string, string>, threadId: string, dispatchedAt?: string | number) {
  const current = live[threadId];
  if (pendingDispatch(current)) return live;
  const timestamp = typeof dispatchedAt === "number" ? dispatchedAt : dispatchedAt ? Date.parse(dispatchedAt) : Date.now();
  return {
    ...live,
    [threadId]: `${DISPATCH_PENDING}${JSON.stringify({ previous: current ?? null, dispatchedAt: Number.isFinite(timestamp) ? timestamp : Date.now() })}`,
  };
}

/** False when an old start/retry frame arrives before the replacement starts. */
export function isReplacementTurnStart(
  live: Record<string, string>,
  threadId: string,
  eventTurnId?: string,
  eventCreatedAt?: string,
): boolean {
  const current = live[threadId];
  const pending = pendingDispatch(current);
  if (!pending) return true;
  if (!eventTurnId || eventTurnId === pending.previous) return false;
  const eventTimestamp = eventCreatedAt ? Date.parse(eventCreatedAt) : NaN;
  if (pending.previous === null) return Number.isFinite(eventTimestamp) && eventTimestamp >= pending.dispatchedAt;
  return !Number.isFinite(eventTimestamp) || eventTimestamp >= pending.dispatchedAt;
}

/** False when a runtime event belongs to an invalidated or older turn. */
export function isCurrentTurnEvent(
  live: Record<string, string>,
  threadId: string,
  eventTurnId?: string,
): boolean {
  const current = live[threadId];
  if (!(threadId in live)) return true;
  if (!eventTurnId) return !current.startsWith(DISPATCH_PENDING);
  if (current.startsWith(DISPATCH_PENDING)) return false;
  return current === eventTurnId;
}

/** False when a stopped turn reports completion after a newer one is live. */
export function isCurrentTurnCompletion(
  live: Record<string, string>,
  threadId: string,
  eventTurnId?: string,
): boolean {
  return isCurrentTurnEvent(live, threadId, eventTurnId);
}

/** Key present = that stream kind arrived; the payload may be "" while redaction holds it. */
function receivedStream(value?: string): boolean {
  return value !== undefined;
}

/** Retry signals persist; only output from the turn ends Reconnecting. */
export function turnPhase(input: {
  signal?: TurnSignal;
  lastMessage?: Message;
  messages?: readonly Message[];
  streaming?: string;
  reasoning?: string;
}): TurnPhase {
  const tool = input.lastMessage?.kind === "activity" ? input.lastMessage.tool : undefined;
  if (receivedStream(input.streaming)) return "responding";
  if (tool && tool.ok === undefined) return "tool";
  if (receivedStream(input.reasoning)) return "reasoning";
  const lastTurnMessage = input.messages
    ? input.messages.findLast((m) => m.role === "bot" && m.kind !== "note")
    : input.lastMessage;
  if (input.signal === "retrying" && isRetryRow(lastTurnMessage)) return "retrying";
  if (input.signal === "started" || input.signal === "retrying") return "waiting";
  return "preparing";
}

/**
 * The signal is turn-scoped, and a settled assistant message is not a turn
 * boundary: a bot finishes a preamble and keeps working, so clearing there
 * would drop a running turn back to "Preparing".
 *
 * "sent" / "edited" bound the scope. A turn can die without ever emitting
 * turn.completed - the stall watchdog's grace fallback and a provider reload
 * both settle killed turns silently - so the next client action that starts
 * a turn drops whatever the last one left behind, whichever way it ended.
 */
export function nextTurnSignals(signals: TurnSignals, threadId: string, event: TurnEvent): TurnSignals {
  switch (event) {
    case "settled-message":
      return signals;
    case "dispatched":
      return signals[threadId] === "preparing" ? signals : { ...signals, [threadId]: "preparing" };
    case "started":
    case "retrying":
      return signals[threadId] === event ? signals : { ...signals, [threadId]: event };
    case "hydrated":
      // Snapshot has busy but not StreamState.signal. Don't clobber a live retry.
      return threadId in signals ? signals : { ...signals, [threadId]: "started" };
    case "rewound":
    case "completed":
    case "sent":
    case "edited": {
      if (!(threadId in signals)) return signals;
      const { [threadId]: _ended, ...rest } = signals;
      return rest;
    }
    default: {
      // `satisfies` is erased at runtime; this branch must still return signals.
      const unhandled: never = event;
      void unhandled;
      return signals;
    }
  }
}

/**
 * A tool call closes the model's reasoning block, but not the stream: only
 * settled assistant text does that. Leaving the reasoning buffer set past a
 * tool pins the label to "Thinking" for the whole post-tool model wait.
 */
export function streamResetFor(message: { role?: string; kind?: string; call?: CallTag; quick?: Message["quick"] }): "stream" | "reasoning" | null {
  if (isVoiceLine(message) || message.quick?.state === "answer") return null;
  if (message.role === "bot" && message.kind === "text") return "stream";
  if (message.kind === "activity") return "reasoning";
  return null;
}

/** Receipt of the stream kind, independent of whether redaction held the text. */
export function applyStreamDelta(buffers: StreamBuffers, kind: StreamKind, delta: string): StreamBuffers {
  if (kind === "assistant_text") return { ...buffers, streaming: (buffers.streaming ?? "") + delta };
  return { ...buffers, reasoning: (buffers.reasoning ?? "") + delta };
}

/** How long a live delta takes to type out, so the screen never trails a steady engine by more. */
const STREAM_REVEAL_MS = 150;

/** A burst types out no later than this after the engine's last delta. */
const STREAM_PACE_MS = 1000;
const STREAM_PACE_CHARS_PER_MS = 0.4;
// 60 characters in 50 ms opens a burst; 60 over STREAM_REVEAL_MS is the pace floor.
const STREAM_BURST_MS = 50;
const STREAM_BURST_CHARS = 60;
// Grok lands up to 260 characters at once mid-reply; pacing those would trail it by a second.
const STREAM_LUMP_CHARS = 300;

/** `arrived` since `since` is what the engine really sent: a pace ramp's `chars` is the whole backlog. */
export type StreamRamp = readonly [chars: number, at: number, ms: number, arrived: number, since: number];

/** `backlog` is the text not yet on screen, this delta included; `shown` is what the reply already shows. A burst swaps every ramp for one that types the backlog at an even pace. */
export function rampStream(ramps: readonly StreamRamp[], chars: number, backlog: number, shown: number, now: number): StreamRamp[] {
  // A steady engine's opening lump is paced too: on arrival it looks the same as a short reply sent whole.
  const opening = shown <= STREAM_BURST_CHARS;
  let fresh = chars;
  let since = now;
  let chained = false;
  for (const [, at, ms, arrived, from] of ramps) {
    chained ||= ms > STREAM_REVEAL_MS && now - at < STREAM_BURST_MS;
    if (now - from >= STREAM_BURST_MS) continue;
    fresh += arrived;
    since = Math.min(since, from);
  }
  if (fresh <= STREAM_BURST_CHARS || !(opening || chained || fresh > STREAM_LUMP_CHARS)) return [...ramps, [chars, now, STREAM_REVEAL_MS, chars, now]];
  return [[backlog, now, Math.min(STREAM_PACE_MS, Math.max(STREAM_REVEAL_MS, backlog / STREAM_PACE_CHARS_PER_MS)), fresh, since]];
}

/** Each ramp types its characters out evenly from its arrival, so a bigger backlog types faster. */
export function revealStream(text: string, ramps: readonly StreamRamp[], now: number) {
  let held = 0;
  for (const [chars, at, ms] of ramps) held += chars * Math.max(0, 1 - (now - at) / ms);
  let shown = text.length - Math.min(text.length, Math.floor(held));
  // A cut inside a surrogate pair would paint half an emoji for a frame.
  if ((text.codePointAt(shown - 1) ?? 0) > 0xffff) shown++;
  return {
    shown: text.slice(0, shown),
    rest: text.slice(shown),
    ramps: ramps.filter(([, at, ms]) => now - at < ms),
  };
}

/** Start of markup a half-typed paragraph has opened but not closed, or -1. */
function openMarkup(text: string): number {
  let tilde = -1;
  const em: Record<string, number> = { _: -1, "*": -1 };
  const earliest = (stop: number) => {
    const open = [tilde, em._, em["*"], stop].filter((index) => index >= 0);
    return open.length ? Math.min(...open) : -1;
  };
  for (let at = 0; at < text.length; at++) {
    const c = text[at];
    if (c === "\\") at++;
    else if (c === "`") {
      let n = 1;
      while (text[at + n] === "`") n++;
      const close = text.indexOf("`".repeat(n), at + n);
      if (close < 0) return earliest(-1);
      at = close + n - 1;
    } else if (c === "[") {
      const from = text[at - 1] === "!" ? at - 1 : at;
      const end = text.indexOf("]", at);
      if (end < 0) return earliest(from);
      if (text[end + 1] !== "(") {
        if (end === text.length - 1) return earliest(from);
        continue;
      }
      const target = /\((?:[^()]|\([^()]*\))*\)/y;
      target.lastIndex = end + 1;
      if (!target.test(text)) return earliest(from);
      at = target.lastIndex - 1;
    } else if (c === "<" && /[A-Za-z/!]/.test(text[at + 1] ?? "")) {
      if (text.indexOf(">", at) < 0) return earliest(at);
    } else if (c === "!" && at === text.length - 1) return earliest(at);
    else if (c === "~" && (at === text.length - 1 || text[at + 1] === "~")) {
      if (at === text.length - 1) return earliest(at);
      tilde = tilde < 0 ? at : -1;
      at++;
    } else if (c === "_" || c === "*") {
      let n = 1;
      while (text[at + n] === c) n++;
      if (c === "_" || n === 1) {
        const prev = text[at - 1] ?? " ";
        const next = text[at + n] ?? "";
        if (em[c] >= 0 && next && !/\s/.test(prev) && !/[\p{L}\p{N}]/u.test(next)) em[c] = -1;
        else if (em[c] < 0 && (!next || /[\p{L}\p{N}]/u.test(next)) && !/[\p{L}\p{N}]/u.test(prev)) em[c] = at;
      }
      at += n - 1;
    }
  }
  return earliest(-1);
}

/** The first paragraph while it is still arriving: nothing that could still turn into another block or half-draw markup. */
function openParagraph(block: string, settle: (text: string) => string): string[] {
  const [head, next] = block.split("\n");
  const table = head.includes("|") && (next === undefined || /^[\s|:-]*$/.test(next));
  if (table && next !== undefined) return [];
  const body = (table ? head.slice(0, head.indexOf("|")) : block).replace(/(^|\n)\s*\d{1,9}\s*$/, "");
  if (/^[-*_=\s]*$/.test(body)) return [];
  const cut = openMarkup(body);
  const shown = settle(cut < 0 ? body : body.slice(0, cut)).trimEnd();
  return shown ? [shown] : [];
}

export function splitReplyBlocks(text: string, complete = false, whole = 0, settle = (block: string) => block): string[] {
  if (/^ {0,3}\[[^\]\n]+\]:/m.test(text)) return complete || whole >= text.length ? [text] : [];
  const nodes = fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }).children;
  return nodes.flatMap((node, i) => {
    const start = text.lastIndexOf("\n", node.position!.start.offset! - 1) + 1;
    const end = node.position!.end.offset!;
    const block = text.slice(start, end);
    const mark = node.type === "code" ? /^ {0,3}(`{3,}|~{3,})/.exec(block)?.[1] : undefined;
    const closed = mark && new RegExp(`\\n {0,3}${mark[0]}{${mark.length},}[ \\t]*\\r?$`).test(block);
    const blank = !["list", "blockquote", "code", "html"].includes(node.type) && /^\r?\n[ \t]*\r?\n/.test(text.slice(end));
    if (complete || i < nodes.length - 1 || closed || blank) return [block.trimEnd()];
    if (whole > start) return [text.slice(start, whole).trimEnd()];
    if (i) return [];
    const setext = node.type === "heading" ? /\n {0,3}[-=]+[ \t]*$/.exec(block) : null;
    if (setext) return openParagraph(block.slice(0, setext.index), settle);
    return node.type === "paragraph" ? openParagraph(block, settle) : [];
  });
}

function bumpedGen(prev: TurnStreamState, threadId: string) {
  return { ...prev.gen, [threadId]: (prev.gen?.[threadId] ?? 0) + 1 };
}

function withoutThreadBuffers(
  prev: TurnStreamState,
  threadId: string,
  signal: TurnSignals,
  gen: Record<string, number> | undefined = prev.gen,
): TurnStreamState {
  const hasTurn = Boolean(prev.turn && threadId in prev.turn);
  if (
    !(threadId in prev.streaming) &&
    !(threadId in prev.reasoning) &&
    !hasTurn &&
    !prev.reveal?.[threadId] &&
    signal === prev.signal &&
    gen === prev.gen
  ) {
    return prev;
  }
  const { [threadId]: _s, ...streaming } = prev.streaming;
  const { [threadId]: _id, ...replyTurnId } = prev.replyTurnId ?? {};
  const { [threadId]: _r, ...reasoning } = prev.reasoning;
  const { [threadId]: _t, ...turn } = prev.turn ?? {};
  const { [threadId]: _v, ...reveal } = prev.reveal ?? {};
  return { ...prev, streaming, reasoning, replyTurnId, turn, signal, gen, reveal: prev.reveal && reveal };
}

/**
 * Buffers belong to one wait. `sent` / `edited` / `dispatched` bump generation
 * because those start a turn before the transcript tail moves. `dispatched`
 * is what startTurn broadcasts, so resume/routine/delegation/drain are
 * covered without enumerating HTTP call sites. `hydrated` drops them because
 * the snapshot is authoritative and does not include ephemeral stream text.
 * `started` / `retrying` only touch the lifecycle signal, or a retry would
 * wipe the tokens that should keep the label on Responding.
 */
export function nextStreamState(prev: TurnStreamState, threadId: string, event: TurnEvent): TurnStreamState {
  const signal = nextTurnSignals(prev.signal, threadId, event);
  switch (event) {
    case "started":
    case "retrying":
      return signal === prev.signal ? prev : { ...prev, signal };
    case "hydrated":
    case "sent":
    case "edited":
    case "dispatched":
      return withoutThreadBuffers(prev, threadId, signal, bumpedGen(prev, threadId));
    case "settled-message":
    case "rewound":
    case "completed":
      return withoutThreadBuffers(prev, threadId, signal);
    default: {
      const unhandled: never = event;
      void unhandled;
      return prev;
    }
  }
}

/** Write a delta into the current wait; a different wait starts a fresh buffer. */
export function writeStreamDelta(
  prev: TurnStreamState,
  threadId: string,
  delta: StreamBuffers,
  currentTurn: string,
): TurnStreamState {
  const same = prev.turn?.[threadId] === currentTurn;
  const streaming = { ...prev.streaming };
  const reasoning = { ...prev.reasoning };
  if (delta.streaming !== undefined) {
    streaming[threadId] = (same ? (streaming[threadId] ?? "") : "") + delta.streaming;
  } else if (!same) {
    delete streaming[threadId];
  }
  if (delta.reasoning !== undefined) {
    reasoning[threadId] = (same ? (reasoning[threadId] ?? "") : "") + delta.reasoning;
  } else if (!same) {
    delete reasoning[threadId];
  }
  const { [threadId]: _v, ...reveal } = prev.reveal ?? {};
  const replyTurnId = delta.replyTurnId && prev.replyTurnId?.[threadId] !== delta.replyTurnId
    ? { ...prev.replyTurnId, [threadId]: delta.replyTurnId } : prev.replyTurnId;
  return { ...prev, streaming, reasoning, replyTurnId, turn: { ...prev.turn, [threadId]: currentTurn }, reveal: same ? prev.reveal : prev.reveal && reveal };
}

/** Move the current wait onto a new tail without dropping its buffers. */
export function retargetStreamTurn(
  prev: TurnStreamState,
  threadId: string,
  fromTail: string,
  toTail: string,
): TurnStreamState {
  if (prev.turn?.[threadId] !== currentTurnId(prev, threadId, fromTail)) return prev;
  return { ...prev, turn: { ...prev.turn, [threadId]: currentTurnId(prev, threadId, toTail) } };
}

/** `toolLabel` stays authoritative for tools: it honours Show tool calls. */
export function turnStageLabel(phase: TurnPhase, toolLabel: string, retryLabel?: string, waitLabel?: string): string {
  switch (phase) {
    case "responding":
      return t("activity.responding");
    case "tool":
      return toolLabel;
    case "reasoning":
      return t("activity.thinking");
    case "retrying":
      return retryLabel ?? t("activity.reconnecting");
    case "waiting":
      return waitLabel ?? t("activity.waitingModel");
    case "preparing":
      return t("activity.preparing");
    default:
      return phase satisfies never;
  }
}
