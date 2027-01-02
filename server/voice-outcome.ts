import { createHash } from "node:crypto";
import { OPENAI_SEND_PREFIX, isVoiceLine, voiceAnswerContent, type VoiceAnswer, type VoiceOutcome } from "../shared/live-call.ts";
import { isSentByPerson } from "../shared/open-question.ts";
import type { RuntimeEvent } from "./contracts.ts";
import type { Message } from "./store.ts";
import { voiceTurn, type VoiceTurn } from "./voice-answer.ts";
import { webhookWork } from "./webhook-work.ts";

/** The caller said it to the OpenAI voice, which reads out the bot's answer. */
export const isSpokenRequest = ({ sendId, call }: Pick<Message, "sendId" | "call">) =>
  Boolean(sendId?.startsWith(OPENAI_SEND_PREFIX) && call?.order && !call.ask);

type Told = VoiceOutcome["outcome"];
type Request = Omit<VoiceOutcome, "outcome" | "also"> & {
  questionId: string;
  sent?: true;
  question?: string;
  moving?: true;
  /** A running turn's model took it in. */
  joined?: true;
  /** The next text to begin answers it. */
  due?: boolean;
  /** Read out already, by the turn's last text so far or by one before that. */
  answered?: "last" | "before";
};
type Frame = { kind: string; sendId: string };
// Enough for every request of a call whose window lost its connection.
const RECENT = 20;

/** What became of each spoken request. Every one that reached the chat is told once: by its proven answer, or by what happened instead. */
export class VoiceRequests {
  private readonly open = new Map<string, Request[]>();
  private readonly turns = new Map<string, VoiceTurn>();
  private readonly limited = new Map<string, string | undefined>();
  /** The text each thread is writing, with the requests that waited when it began. */
  private readonly writing = new Map<string, Request[]>();
  private readonly written = new Map<string, { turnId: string | undefined; due: Request[] }>();
  private readonly movedTo = new Map<string, string>();
  private readonly recent: Frame[] = [];
  private readonly broadcast: (frame: Frame) => void;

  constructor(broadcast: (frame: Frame) => void) {
    this.broadcast = broadcast;
  }

  /** A row landed in the chat: a request's own, or the text that answers one that joined. */
  landed(botId: string, threadId: string, row: Message) {
    if (row.role === "bot") return this.said(threadId, row);
    const { sendId } = row;
    if (!sendId || !row.call || !isSpokenRequest(row) || row.queued || !isSentByPerson(row)) {
      // The next text may answer this line instead.
      if (!isVoiceLine(row)) for (const request of this.of(threadId)) request.due = false;
      return;
    }
    if (this.of(threadId).some(request => request.sendId === sendId)) return;
    this.open.set(threadId, [...this.of(threadId), { botId, threadId, callId: row.call.id, sendId, questionId: row.id }]);
  }

  /** A running turn's model took the request in. `read`: every text begun from now on was written with it in view. */
  joined(threadId: string, sendId: string | undefined, read: boolean) {
    const request = this.of(threadId).find(open => open.sendId === sendId);
    if (!request) return;
    request.sent = true;
    request.joined = true;
    request.due = read;
  }

  /** The person went on in another call. It hears what the one before had asked. Without `to` they had hung up. */
  movedOn(from: string, to?: string) {
    if (to) this.movedTo.set(from, to);
    // A call that opens has moved nowhere yet, so the links never form a ring.
    this.movedTo.delete(to ?? from);
  }

  /** A turn that carries the thread's requests goes to its engine. Codex checks its own items, so only the others are followed here. */
  dispatched(threadId: string, turn?: VoiceTurn) {
    for (const request of this.of(threadId)) {
      request.sent = true;
      request.due = !request.joined;
      request.question = turn?.questionId === request.questionId ? turn.question : undefined;
      if (turn && request.question && request.moving) turn.moving = true;
    }
    if (turn) this.turns.set(threadId, turn);
    else this.turns.delete(threadId);
  }

  movingQuestion(threadId: string, row: Message) {
    const requests = this.of(threadId);
    const request = requests[0];
    if (requests.length === 1 && request?.moving && request.questionId === row.id &&
        request.sendId === row.sendId && request.callId === row.call?.id) return request.question;
  }

  /** The engine named the turn it started: events of any other turn prove nothing. */
  started(threadId: string, turnId: string | undefined) {
    const turn = this.turns.get(threadId);
    if (!turn) return;
    if (turnId && turn.turnId === turnId) turn.confirmed = true;
    else this.turns.delete(threadId);
  }

  /** Binds the answer once for every engine: the texts after the turn's last tool call are its final ones. */
  stamp(event: RuntimeEvent, asking: (threadId: string) => boolean): RuntimeEvent {
    this.follow(event);
    if (event.type === "turn.completed" && event[voiceTurn] && (!this.of(event.threadId).length || asking(event.threadId))) return { ...event, [voiceTurn]: undefined };
    const turn = this.turns.get(event.threadId);
    if (!turn || event.provider === "codex" || !event.turnId) return event;
    if (event.type === "turn.started") turn.turnId ??= event.turnId;
    if (turn.turnId !== event.turnId) return event;
    if (event.type === "item.started" && event.itemType === "tool") {
      turn.items.clear();
      turn.finals.clear();
      turn.final = undefined;
    } else if (event.type === "item.completed" && event.itemType === "assistant_text" && !event.summarized) {
      turn.items.add(event.eventId);
      turn.final = event.final;
      return { ...event, [voiceTurn]: turn };
    } else if (event.type === "turn.completed") {
      this.turns.delete(event.threadId);
      if (turn.confirmed && this.of(event.threadId).length && !asking(event.threadId)) return { ...event, [voiceTurn]: turn };
    }
    return event;
  }

  limit(threadId: string, turnId: string | undefined) {
    if (this.of(threadId).length) this.limited.set(threadId, turnId);
  }

  /** `waits`: a usage limit or sign-out may still move the work to another account or AI. `asking`: its question card is about to appear. */
  completed(event: Extract<RuntimeEvent, { type: "turn.completed" }>, { interrupted, waits, asking }: { interrupted: boolean; waits: boolean; asking: boolean }) {
    const { threadId } = event;
    const answer = event[voiceTurn]?.answered;
    if (answer) {
      this.keep(answer);
      return this.close(threadId, this.sent(threadId));
    }
    if (interrupted) return this.tell(threadId, "stopped", this.sent(threadId));
    if (event.ok && asking) {
      return this.sent(threadId).forEach(request => {
        // The move is over: this turn has its answer, the card.
        delete request.moving;
        this.send(request, "moving");
      });
    }
    if (event.ok) {
      // The turn said nothing after the text that was read out.
      this.close(threadId, this.sent(threadId).filter(request => request.answered === "last"));
      return this.tell(threadId, "chat", this.sent(threadId));
    }
    if (!waits) this.failed(threadId, event.turnId);
  }

  /** The turn is over. `moving`: the work goes on elsewhere, so the request stays open. */
  ended(threadId: string, turnId: string | undefined, ok: boolean, moving: boolean) {
    if (!moving) return ok ? undefined : this.failed(threadId, turnId);
    for (const request of this.sent(threadId)) {
      request.moving = true;
      this.send(request, "moving");
    }
  }

  /** The move ended without a new turn. */
  stayed(threadId: string, outcome: Told) {
    this.tell(threadId, outcome, this.of(threadId).filter(request => request.moving));
  }

  settle(threadId: string, outcome: Told) {
    this.tell(threadId, outcome, this.of(threadId));
  }

  stopped(botId: string) {
    for (const [threadId, requests] of this.open) if (requests[0]?.botId === botId) this.settle(threadId, "stopped");
  }

  /** This request's turn never started. */
  refused(threadId: string, sendId: string | undefined) {
    this.tell(threadId, "failed", this.of(threadId).filter(request => request.sendId === sendId));
  }

  /** For a window that could not resume its stream. */
  replay() { return this.recent; }

  private follow(event: RuntimeEvent) {
    const { threadId } = event;
    const due = () => this.of(threadId).filter(request => request.due);
    if (event.type === "turn.completed") this.writing.delete(threadId);
    else if (event.type === "content.delta" && event.streamKind === "assistant_text") {
      if (!this.writing.has(threadId)) this.writing.set(threadId, due());
    } else if (event.type === "item.completed" && event.itemType === "assistant_text") {
      if (!event.summarized) this.written.set(threadId, { turnId: event.turnId, due: this.writing.get(threadId) ?? due() });
      this.writing.delete(threadId);
    }
  }

  private said(threadId: string, row: Message) {
    const text = this.written.get(threadId);
    if (!text || row.kind !== "text" || row.replyTurnId !== text.turnId) return;
    this.written.delete(threadId);
    const open = this.of(threadId);
    const due = text.due.filter(request => request.due && open.includes(request));
    const before = open.filter(request => request.answered);
    for (const request of due) request.due = false;
    for (const request of before) request.answered = "before";
    const request = due.findLast(one => one.joined);
    if (!request || !text.turnId || !row.text?.trim() || row.comm || row.from || webhookWork(row)) return;
    request.answered = "last";
    const others = [...before, ...due].filter(one => one !== request);
    this.close(threadId, others);
    const { botId, sendId, questionId } = request;
    const answer: VoiceAnswer & Frame = {
      kind: "voice.answer", botId, threadId, callId: this.callOf(request), sendId, questionId, turnId: text.turnId, answerIds: [row.id],
      answerHash: createHash("sha256").update(voiceAnswerContent(sendId, [row.text])).digest("hex"),
      joined: true, ...(others.length && { also: others.map(one => one.sendId) }),
    };
    this.keep(answer);
    this.broadcast(answer);
  }

  /** Only a request that joined goes on in the person's next call. */
  private callOf({ callId, joined }: Request) {
    let call = callId;
    for (let next: string | undefined = call; joined && next; next = this.movedTo.get(call)) call = next;
    return call;
  }

  private of(threadId: string) { return this.open.get(threadId) ?? []; }
  private sent(threadId: string) { return this.of(threadId).filter(request => request.sent); }

  private failed(threadId: string, turnId: string | undefined) {
    this.tell(threadId, this.limited.has(threadId) && this.limited.get(threadId) === turnId ? "limit" : "failed", this.sent(threadId));
  }

  private tell(threadId: string, outcome: Told, requests: Request[]) {
    this.close(threadId, requests);
    if (!requests.some(request => request.joined)) return requests.forEach(request => this.send(request, outcome));
    // One turn did the work of all of them, so its end is told once.
    const last = requests.findLast(request => !request.answered) ?? requests.at(-1)!;
    this.send(last, outcome, requests.filter(request => request !== last).map(request => request.sendId));
  }

  private close(threadId: string, requests: Request[]) {
    const left = this.of(threadId).filter(request => !requests.includes(request));
    if (left.length) return void this.open.set(threadId, left);
    this.open.delete(threadId);
    this.limited.delete(threadId);
  }

  private send(request: Request, outcome: Told, also: string[] = []) {
    const { botId, threadId, sendId } = request;
    const frame = { kind: "voice.outcome", botId, threadId, callId: this.callOf(request), sendId, outcome, ...(also.length && { also }) };
    this.keep(frame);
    this.broadcast(frame);
  }

  private keep(frame: Frame) {
    this.recent.push(frame);
    if (this.recent.length > RECENT) this.recent.shift();
  }
}
