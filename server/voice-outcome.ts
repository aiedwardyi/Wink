import { OPENAI_SEND_PREFIX, type VoiceOutcome } from "../shared/live-call.ts";
import { isSentByPerson } from "../shared/open-question.ts";
import type { RuntimeEvent } from "./contracts.ts";
import type { Message } from "./store.ts";
import { voiceTurn, type VoiceTurn } from "./voice-answer.ts";

type Told = VoiceOutcome["outcome"];
type Request = Omit<VoiceOutcome, "outcome"> & { sent?: true; moving?: true };
type Frame = { kind: string; sendId: string };
// Enough for every request of a call whose window lost its connection.
const RECENT = 20;

/** What became of each spoken request. Every one that reached the chat is told once: by its proven answer, or by what happened instead. */
export class VoiceRequests {
  private readonly open = new Map<string, Request[]>();
  private readonly turns = new Map<string, VoiceTurn>();
  private readonly limited = new Map<string, string | undefined>();
  private readonly recent: Frame[] = [];
  private readonly broadcast: (frame: Frame) => void;

  constructor(broadcast: (frame: Frame) => void) {
    this.broadcast = broadcast;
  }

  /** The request's own row landed in the chat. */
  landed(botId: string, threadId: string, row: Message) {
    if (!row.sendId?.startsWith(OPENAI_SEND_PREFIX) || !row.call?.order || row.call.ask || row.queued || !isSentByPerson(row)) return;
    this.open.set(threadId, [...this.of(threadId), { botId, threadId, callId: row.call.id, sendId: row.sendId }]);
  }

  /** A turn that carries the thread's requests goes to its engine. Codex checks its own items, so only the others are followed here. */
  dispatched(threadId: string, turn?: VoiceTurn) {
    for (const request of this.of(threadId)) request.sent = true;
    if (turn) this.turns.set(threadId, turn);
    else this.turns.delete(threadId);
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
    if (event.ok) return this.tell(threadId, "chat", this.sent(threadId));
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

  private of(threadId: string) { return this.open.get(threadId) ?? []; }
  private sent(threadId: string) { return this.of(threadId).filter(request => request.sent); }

  private failed(threadId: string, turnId: string | undefined) {
    this.tell(threadId, this.limited.has(threadId) && this.limited.get(threadId) === turnId ? "limit" : "failed", this.sent(threadId));
  }

  private tell(threadId: string, outcome: Told, requests: Request[]) {
    this.close(threadId, requests);
    for (const request of requests) this.send(request, outcome);
  }

  private close(threadId: string, requests: Request[]) {
    const left = this.of(threadId).filter(request => !requests.includes(request));
    if (left.length) return void this.open.set(threadId, left);
    this.open.delete(threadId);
    this.limited.delete(threadId);
  }

  private send({ botId, threadId, callId, sendId }: Request, outcome: Told) {
    const frame = { kind: "voice.outcome", botId, threadId, callId, sendId, outcome };
    this.keep(frame);
    this.broadcast(frame);
  }

  private keep(frame: Frame) {
    this.recent.push(frame);
    if (this.recent.length > RECENT) this.recent.shift();
  }
}
