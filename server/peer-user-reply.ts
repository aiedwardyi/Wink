import { UserTagScanner, unwrapUserTags } from "../shared/user-tags.ts";
import type { ProviderInstance, RuntimeEvent } from "./contracts.ts";
import { startQueuedTurn, writeChatError } from "./chat-error.ts";
import { answerableLines, hasWords, owedLines } from "./owed-lines.ts";
import { _resetOwedReplies, answering, bindOwedReply, cancelOwedReplies, drainOwedReplies, finishOwedReply, oweReply, waitingForAnswer, type AnswerStart } from "./owed-reply.ts";
import { hasPeerWatch } from "./peer-takeover.ts";
import { linkedAnswerText } from "./replies.ts";
import { foldQueuedSends, retryAccountFor } from "./steer-queue.ts";
import type { Message, Store } from "./store.ts";
import type { TerminalBridgeAccess } from "./terminal-snapshot.ts";

export { recoverOwedReplies } from "./owed-reply.ts";

interface UserInput {
  botId: string;
  prompt: string;
  message?: Message;
  // No later reply is owed. A reaction is enough for that, but only `closed` cuts a tagged answer.
  answered: boolean;
  closed?: boolean;
  beforeRead?: () => string | undefined;
  afterId?: string;
  // Tags route the reply. Only the adapter knows whether it took the input.
  delivery?: "pending" | "taken" | "dropped" | "folded";
  starting?: boolean;
}

interface SplitTurn {
  turnId?: string;
  threadId: string;
  groupId?: string;
  toPeer?: (text: string) => boolean;
  lastAnswerId?: string;
  split: boolean;
  ready: boolean;
  inputs: Map<number, UserInput>;
}

const turns = new Map<string, SplitTurn>();
const settled = new Set<SplitTurn>();
const liveTurns = new Map<string, string | undefined>();
const streams = new Map<string, { turnId?: string; scanner: UserTagScanner }>();
let nextInput = 0;
let nextPlain = 0;

function splitText(text: string): { peer: string; users: Array<{ id: number; text: string }> } {
  const users: Array<{ id: number; text: string }> = [];
  const peer = text.replace(/<user(\d+)>([\s\S]*?)<\/user\1>/g, (_match, id: string, body: string) => {
    users.push({ id: Number(id), text: body.trim() });
    return "";
  });
  return { peer: users.length ? peer.trim() : peer, users };
}

export const peerReplyText = (text: string): string => splitText(text).peer;

function collect(turn: SplitTurn): void {
  for (const [id, input] of turn.inputs) {
    if (input.answered || input.delivery === "dropped" && !turn.split) turn.inputs.delete(id);
    else if (input.message && input.delivery === "taken") {
      oweReply(input.botId, turn.threadId, input.message, turn.groupId, turn.lastAnswerId ?? input.afterId);
      turn.inputs.delete(id);
    }
  }
  if (!turn.inputs.size) settled.delete(turn);
}

export function beginPeerUserReply(botId: string, slot: string, prompt: string, delivery?: UserInput["delivery"], room?: { threadId: string; id: string; toPeer: (text: string) => boolean }, said = prompt) {
  const split = !room && hasPeerWatch(slot);
  if (!split && (!delivery || answering(room?.threadId ?? slot, said, botId))) return undefined;
  const turn: SplitTurn = turns.get(slot) ?? {
    turnId: liveTurns.get(slot), threadId: room?.threadId ?? slot, groupId: room?.id, toPeer: room?.toPeer, split, ready: false, inputs: new Map(),
  };
  const id = split ? ++nextInput : --nextPlain;
  const input: UserInput = { botId, prompt, delivery, answered: false };
  turn.inputs.set(id, input);
  turns.set(slot, turn);
  return {
    split,
    prompt: split ? `${prompt}\n\nFor this reply only, answer in <user${id}>one short line</user${id}>; keep the peer answer outside. Never use that tag in later turns.` : prompt,
    accept: (message: Message) => {
      input.message = message;
      if (turn.ready) collect(turn);
      return turn.ready && input.delivery === "taken";
    },
    consumed: (taken: boolean) => {
      if (taken && input.beforeRead) input.afterId = input.beforeRead();
      input.delivery = taken ? "taken" : "dropped";
      if (turn.ready) collect(turn);
      return turn.ready && !!input.message;
    },
    cancel: () => {
      turn.inputs.delete(id);
      if (!turn.inputs.size && turns.get(slot) === turn) turns.delete(slot);
      if (!turn.inputs.size) settled.delete(turn);
    },
  };
}

export type TakenLine = { row: Message; prompt: string; cancel?: () => void };

export function foldPeerQueuedSends(store: Store, botId: string, threadId: string, since: number, steering: boolean, instance?: ProviderInstance, taken?: TakenLine[]): string[] {
  if (hasPeerWatch(threadId) && !steering) return [];
  const rows: Message[] = [];
  const prompts = foldQueuedSends(store, botId, threadId, since, rows, steering, retryAccountFor(instance));
  let messages: Message[] | undefined;
  return prompts.map((prompt, index) => {
    const row = rows[index]!;
    if (row.answersCard && row.text === prompt) {
      messages ??= store.activePath(threadId);
      prompt = linkedAnswerText(messages, messages.length, row.answersCard, prompt, (id) => store.row(threadId, id));
    }
    const input = beginPeerUserReply(botId, threadId, prompt, "folded", undefined, row.text);
    if (input) input.accept(row);
    taken?.push({ row, prompt, cancel: input?.cancel });
    return input?.prompt ?? prompt;
  });
}

function joinedTurn(event: RuntimeEvent): SplitTurn | undefined {
  const turn = turns.get(event.threadId);
  return turn && !turn.ready && (!turn.turnId || !event.turnId || turn.turnId === event.turnId) ? turn : undefined;
}

function splitTurn(event: RuntimeEvent): SplitTurn | undefined {
  const turn = joinedTurn(event);
  return turn?.split ? turn : undefined;
}

export function stripStrayUserTags(event: RuntimeEvent): RuntimeEvent {
  const held = streams.get(event.threadId);
  const own = held && held.turnId === event.turnId;
  if (event.type === "turn.started" || (own && event.type === "turn.completed")) streams.delete(event.threadId);
  if (event.type === "item.completed" && event.itemType === "assistant_text") {
    if (own) streams.delete(event.threadId);
    return splitTurn(event) ? event : { ...event, text: unwrapUserTags(event.text) };
  }
  if (event.type !== "content.delta" || event.streamKind !== "assistant_text" || splitTurn(event)) return event;
  const stream = own ? held! : { turnId: event.turnId, scanner: new UserTagScanner() };
  streams.set(event.threadId, stream);
  const next = stream.scanner.push(event.delta);
  return { ...event, delta: next };
}

export function openPeerLines(threadId: string, botId: string, rows: Message[]): Set<string> {
  const turn = turns.get(threadId);
  const ids = waitingForAnswer(threadId, botId);
  if (turn?.split) for (const input of turn.inputs.values()) {
    if (input.botId === botId && input.message && !input.answered && input.delivery !== "dropped") ids.push(input.message.id);
  }
  if (!ids.length) return new Set();
  const inputs = ids.map(id => ({ id, taken: true, afterId: turn?.lastAnswerId }));
  return new Set(owedLines(rows, [{ botId, inputs }]).map(line => line.id));
}

function checkPriorAnswers(turn: SplitTurn, store?: Partial<Pick<Store, "activePath">>) {
  if (!store?.activePath) return;
  const rows = store.activePath(turn.threadId);
  const botId = turn.inputs.values().next().value?.botId;
  if (!botId) return;
  const open = openPeerLines(turn.threadId, botId, rows);
  const answerable = answerableLines(rows);
  for (const input of turn.inputs.values()) {
    if (input.delivery === "dropped" || !input.message) continue;
    if (!open.has(input.message.id)) input.answered = true;
    if (!answerable.has(input.message.id)) input.closed = true;
  }
}

function answers(turn: SplitTurn, text: string) {
  const seen = new Set<number>();
  return splitText(text).users.filter(user => {
    const input = turn.inputs.get(user.id);
    if (!input || input.closed || seen.has(user.id) || !hasWords(user.text)) return false;
    seen.add(user.id);
    return true;
  });
}

export function peerUserRuntime(event: RuntimeEvent, store?: Pick<Store, "activePath">): RuntimeEvent | null {
  if (event.type === "turn.started") {
    liveTurns.set(event.threadId, event.turnId);
    bindOwedReply(event.threadId, event.turnId);
    const turn = turns.get(event.threadId);
    if (turn && !turn.ready) turn.turnId ??= event.turnId;
  }
  if (event.type === "turn.completed") finishOwedReply(event.threadId, event.turnId);
  const turn = joinedTurn(event);
  if (!turn) return event;
  if (event.type === "turn.completed" && (event.promptAccepted || event.ok)) {
    for (const input of turn.inputs.values()) if (input.delivery === "folded") input.delivery = "taken";
  }
  if (!turn.split) return event;
  if (event.type === "content.delta" && event.streamKind === "assistant_text") return null;
  if (event.type !== "item.completed" || event.itemType !== "assistant_text") return event;
  if (!event.summarized) checkPriorAnswers(turn, store);
  const text = event.summarized ? "" : answers(turn, event.text).map(user => user.text).join("\n");
  return { ...event, text, phase: undefined };
}

/** Hands what this PC shows of a runtime event to each viewer, so the owner's other PCs never see more than its windows. */
export function showPeerUserRuntime(event: RuntimeEvent, show: (visible: RuntimeEvent) => void, sync: (visible: RuntimeEvent) => void, store?: Pick<Store, "activePath">): void {
  const visible = peerUserRuntime(event, store);
  if (visible) {
    show(visible);
    sync(visible);
  }
}

export function persistPeerUserReply(
  store: Pick<Store, "appendMessage"> & Partial<Pick<Store, "activePath" | "findLastOnPath">>,
  event: RuntimeEvent,
  lastReply?: Map<string, { text: string; messageId: string }>,
): boolean {
  if (event.type !== "item.completed" || event.itemType !== "assistant_text") return false;
  const turn = joinedTurn(event);
  if (!turn?.split) {
    if (turn && !event.summarized && !event.beforeLine && hasWords(event.text) && !turn.toPeer?.(event.text)) {
      for (const input of turn.inputs.values()) {
        if (input.delivery === "taken" || input.delivery === "folded") input.answered = true;
        else if (input.delivery === "pending") input.beforeRead = () => store.findLastOnPath?.(turn.threadId, () => true)?.id;
      }
    }
    return false;
  }
  if (event.summarized) return true;
  checkPriorAnswers(turn, store);
  for (const user of answers(turn, event.text)) {
    const input = turn.inputs.get(user.id)!;
    const message = store.appendMessage(event.threadId, { role: "bot", kind: "text", text: user.text, engine: event.provider, turnStart: "typed" });
    input.answered = input.closed = true;
    turn.lastAnswerId = message.id;
    lastReply?.set(event.threadId, { text: user.text, messageId: message.id });
  }
  return true;
}

export function settlePeerUserReplies(threadId: string, turnId?: string): void {
  const turn = turns.get(threadId);
  if (turn && (!turn.turnId || !turnId || turn.turnId === turnId)) {
    turns.delete(threadId);
    turn.ready = true;
    settled.add(turn);
    collect(turn);
  }
  if (!turnId || liveTurns.get(threadId) === turnId) liveTurns.delete(threadId);
}

export function peerUserJoined(threadId: string): boolean {
  const turn = turns.get(threadId);
  return Boolean(turn?.split && !turn.ready && [...turn.inputs.values()].some(input => input.message && input.delivery !== "dropped"));
}

export function cancelPeerUserReplies(botId: string, stoppedThreadId?: string): void {
  cancelOwedReplies(botId, stoppedThreadId);
  const cancel = (turn: SplitTurn) => {
    if (stoppedThreadId && turn.threadId !== stoppedThreadId) return;
    for (const [id, input] of turn.inputs) if (input.botId === botId) turn.inputs.delete(id);
    return !turn.inputs.size;
  };
  for (const [slot, turn] of turns) if (cancel(turn)) turns.delete(slot);
  for (const turn of settled) if (cancel(turn)) settled.delete(turn);
}

type ReplyStart = (botId: string, prompt: string, opts: { threadId: string; userMessage: Message; excludeMessageIds: string[] }) => Promise<unknown>;

export function drainPeerUserReplies(store: Parameters<typeof drainOwedReplies>[0], start: ReplyStart, busy: (botId: string, threadId: string) => boolean, access: TerminalBridgeAccess | null = null, answer?: AnswerStart): void {
  const started = new Set<string>();
  if (answer) drainOwedReplies(store, answer, busy, started, access);
  for (const turn of settled) {
    const { threadId } = turn;
    for (const [id, input] of turn.inputs) {
      const bot = store.bot(input.botId);
      if (input.delivery === "pending" || !input.message && input.delivery === "taken") continue;
      if (input.answered || !input.message || !bot || !store.taskByThread(input.botId, threadId)) {
        turn.inputs.delete(id);
        continue;
      }
      if (input.starting || started.has(bot.id) || busy(bot.id, threadId)) continue;
      input.starting = true;
      started.add(bot.id);
      const message = input.message;
      const cancelled = () => !settled.has(turn) || !turn.inputs.has(id);
      void startQueuedTurn(() => start(bot.id, input.prompt, { threadId, userMessage: message, excludeMessageIds: [message.id] }), cancelled, access).catch((error) => {
        if (cancelled()) return;
        const line = `queued message could not start - ${error instanceof Error ? error.message : String(error)}`;
        if (writeChatError(line, access)) store.appendMessage(threadId, {
          role: "bot", kind: "activity", tool: { name: `error: ${line}`, ok: false },
        });
      }).finally(() => {
        if (cancelled()) return;
        turn.inputs.delete(id);
        if (!turn.inputs.size) settled.delete(turn);
        queueMicrotask(() => drainPeerUserReplies(store, start, busy, access, answer));
      });
    }
    if (!turn.inputs.size) settled.delete(turn);
  }
}

export function _resetPeerUserReplies(): void {
  turns.clear();
  settled.clear();
  _resetOwedReplies();
  liveTurns.clear();
  streams.clear();
  nextInput = 0;
  nextPlain = 0;
}
