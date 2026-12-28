import { createHash } from "node:crypto";
import { CALL_ID, OPENAI_SEND_PREFIX, isVoiceLine, voiceAnswerContent, type VoiceAnswer } from "../shared/live-call.ts";
import { isSentByPerson } from "../shared/open-question.ts";
import type { RuntimeEvent, SendTurnInput } from "./contracts.ts";
import type { Message, Store } from "./store.ts";
import { webhookWork } from "./webhook-work.ts";

// Survives the bus's object spread but never JSON, including imported chat rows.
export const voiceTurn = Symbol("voiceTurn");
export type VoiceTurn = Omit<VoiceAnswer, "turnId" | "answerIds" | "answerHash" | "byTurn" | "answerFrom"> & {
  question: string;
  items: Set<string>;
  finals: Map<string, string>;
  current: () => boolean;
  /** Set for an engine without its own final mark: the turn this request started, once the engine named it. */
  turnId?: string;
  confirmed?: true;
  moving?: true;
  /** The last step's own words in a joined text; null when they cannot be told apart. */
  final?: string | null;
  answered?: VoiceAnswer & { kind: string };
};

// How Claude and Gemini name a turn that ended by itself.
const GOOD_END = new Set(["end_turn", "completed", "SUCCESS"]);

function direct(row: Message, questionId?: string) {
  return !row.from && !row.comm && !webhookWork(row) && !row.quick && !row.steered && !row.queued &&
    !row.guest && !row.origin && !row.roomEcho && !row.takenHome && !row.roomReplyId && (!row.turnLineId || row.turnLineId === questionId);
}

export function bindVoiceTurn(input: SendTurnInput, botId: string, row: Message, question: string, current: () => boolean) {
  if (!row.sendId?.startsWith(OPENAI_SEND_PREFIX) || !row.call?.order || row.call.ask || !CALL_ID.test(row.call.id) ||
      input.hosted || input.webhook || input.readOnly ||
      !isSentByPerson(row) || !direct(row) || row.replyToId || row.answersCard || row.text !== question) return;
  input[voiceTurn] = {
    botId, threadId: input.threadId, callId: row.call.id, sendId: row.sendId, questionId: row.id,
    question, items: new Set(), finals: new Map(), current,
  };
}

type VoiceStore = Pick<Store, "activePath" | "groupByThread"> & { bot(id: string): { threadId: string } | null };

export function voiceAnswer(store: VoiceStore, event: Extract<RuntimeEvent, { type: "turn.completed" }>, rows: readonly Message[]) {
  const order = event[voiceTurn];
  if (!order || !event.ok || (event.stopReason && !GOOD_END.has(event.stopReason)) || !event.turnId || !order.finals.size ||
      order.finals.size !== order.items.size || !order.current()) return;
  const { botId, threadId, callId, sendId, questionId, finals, final } = order;
  const codex = event.provider === "codex";
  if (!codex && (!order.confirmed || order.turnId !== event.turnId || final === null)) return;
  if (event.threadId !== threadId || store.bot(botId)?.threadId !== threadId || store.groupByThread(threadId)) return;
  const path = store.activePath(threadId);
  const ask = path.find(row => row.id === questionId);
  if (!ask || !direct(ask) || !isSentByPerson(ask) || ask.sendId !== sendId || ask.text !== order.question ||
      ask.call?.id !== callId || !ask.call.order || ask.call.ask) return;
  const answerIds: string[] = [];
  for (const row of rows) {
    // The call's own lines are saved while the bot works.
    if (isVoiceLine(row)) continue;
    if (row.role === "user" || row.kind === "note" || row.kind === "routine.run" || row.comm || row.from) return;
    if (!finals.has(row.id)) continue;
    if (!direct(row, order.moving ? questionId : undefined) || row.kind !== "text" || row.role !== "bot" || row.stopped || row.call || row.replyToId ||
        row.replyTurnId !== event.turnId || row.replySource !== (codex ? "final_answer" : "answer") || row.text !== finals.get(row.id)) return;
    if (!row.summarized && !row.restated && row.text?.trim()) answerIds.push(row.id);
  }
  if (!answerIds.length || rows.filter(row => finals.has(row.id)).length !== finals.size) return;
  const shown = path.slice(path.indexOf(ask) + 1).filter(row => finals.has(row.id) && !row.summarized && !row.restated);
  if (shown.length !== answerIds.length || shown.some((row, i) => row.id !== answerIds[i] || row.text !== finals.get(row.id))) return;
  const parts = answerIds.map(id => finals.get(id)!);
  let answerFrom: number | undefined;
  if (final !== undefined && final !== null) {
    if (parts.length !== 1 || !final.trim() || !parts[0]!.endsWith(final)) return;
    answerFrom = parts[0]!.length - final.length;
    parts[0] = final;
  }
  const answerHash = createHash("sha256").update(voiceAnswerContent(sendId, parts)).digest("hex");
  return order.answered = {
    kind: "voice.answer", botId, threadId, callId, sendId, questionId, turnId: event.turnId, answerIds, answerHash,
    ...(!codex && { byTurn: true as const }), ...(answerFrom && { answerFrom }),
  };
}
