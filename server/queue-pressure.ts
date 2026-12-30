// Queue pressure: while a bot works, the owner's asks pile up; Wink tells it once a turn to reply and hand the rest to one worker.
import { onlySteers } from "./quick-route.ts";
import type { Message } from "./store.ts";
import { webhookWork } from "./webhook-work.ts";
import { isVoiceLine, wasTyped } from "../shared/live-call.ts";

export const QUEUE_PRESSURE_WAIT_MS = 60_000;
export const QUEUE_PRESSURE_NOTE = "[Wink note: unanswered asks. Give the rest to one worker (terminal_playbook), reply, end turn.]";
export const QUEUE_PRESSURE_WORKER_NOTE = "[Wink note: unanswered asks. Send them to your worker, reply, end your turn.]";

export type WaitingAsk = { text?: string; at?: number; queueId?: string };
export type PressureNote = { text: string; settle: (taken: boolean) => void };

/** Two asks waiting, or one waiting a minute. Approvals, refusals and stops steer the work and never count. */
export function queuePressure(asks: ReadonlyArray<WaitingAsk>, now: number): boolean {
  const open = asks.filter((ask) => !onlySteers(ask.text ?? ""));
  return open.length >= 2 || open.some((ask) => now - (ask.at ?? now) >= QUEUE_PRESSURE_WAIT_MS);
}

const visibleReply = (message: Message) => message.role === "bot" && message.kind === "text" && Boolean(message.text?.trim()) && !message.quick && !message.roomEcho && !message.summarized && !message.beforeLine && message.replySource !== "summary" && !isVoiceLine(message);

/** The owner's own lines since the bot's last visible reply and since `since`, then the sends still queued. */
export function waitingAsks(path: ReadonlyArray<Message>, waiting: ReadonlyArray<WaitingAsk>, since: number): WaitingAsk[] {
  const tail = path.slice(path.findLastIndex(visibleReply) + 1);
  const joined = tail.filter((message) => wasTyped(message) && !webhookWork(message) && !message.from && !message.comm && message.quick?.state !== "asked" && message.at > since);
  const shown = new Set(tail.flatMap((message) => [message.id, message.queueId ?? ""]));
  return [...joined, ...waiting.filter((item) => !item.queueId || !shown.has(item.queueId))];
}

const noteFor = (livePanes: number | null) => (livePanes ? QUEUE_PRESSURE_WORKER_NOTE : QUEUE_PRESSURE_NOTE);

export interface QueuePressureDeps {
  turn(threadId: string): { turnId: string; botId: string; helperHint?: boolean } | undefined;
  startedAt(threadId: string): number | undefined;
  room(threadId: string): boolean;
  workerReady(): boolean;
  livePanes(botId: string): Promise<number | null>;
  messages(threadId: string): Message[];
  waiting(threadId: string): WaitingAsk[];
  now?(): number;
}

/** One latch per turn, shared by every hook; a note the engine never took frees it. */
export function createQueuePressure(deps: QueuePressureDeps) {
  const latched = new Map<string, string>();
  const now = () => deps.now?.() ?? Date.now();
  return {
    /** A typed 1:1 turn, as a line arrives (`arriving`, not yet saved) or a tool step finishes. */
    async note(botId: string, threadId: string, arriving?: WaitingAsk): Promise<PressureNote | null> {
      const turn = deps.turn(threadId);
      if (!turn?.helperHint || turn.botId !== botId || latched.get(threadId) === turn.turnId) return null;
      if (deps.room(threadId) || !deps.workerReady()) return null;
      const asks = waitingAsks(deps.messages(threadId), deps.waiting(threadId), deps.startedAt(threadId) ?? now());
      if (!queuePressure(arriving ? [...asks, arriving] : asks, now())) return null;
      latched.set(threadId, turn.turnId);
      const text = noteFor(await deps.livePanes(botId).catch(() => null));
      if (deps.turn(threadId)?.turnId !== turn.turnId) return null;
      let settled = false;
      return {
        text,
        settle: (taken) => {
          if (settled) return;
          settled = true;
          if (!taken && latched.get(threadId) === turn.turnId) latched.delete(threadId);
        },
      };
    },
    /** A queued line starting a turn on an engine that takes no line mid-turn, with more still waiting behind it; `fold` brings the rest into this turn so the bot can read what it hands off. */
    async drained(botId: string, threadId: string, fold: () => number): Promise<string> {
      if (deps.room(threadId) || !deps.workerReady()) return "";
      const waiting = deps.waiting(threadId);
      if (!waiting.length || !queuePressure(waitingAsks(deps.messages(threadId), waiting, 0), now())) return "";
      const panes = await deps.livePanes(botId).catch(() => null);
      return fold() ? noteFor(panes) : "";
    },
  };
}

export type QueuePressure = ReturnType<typeof createQueuePressure>;
