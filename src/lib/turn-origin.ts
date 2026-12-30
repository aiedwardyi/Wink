import type { Message } from "@/state/store";
import { wasTyped } from "../../shared/live-call";
import { sendClock } from "../../shared/send-clock";
import { isTurnStep, writesAnswer, type LiveStep } from "../../shared/turn-step";

type StepEvent = { itemType?: string; streamKind?: string; threadId: string; eventId?: string; createdAt?: string };
type Step = { at: number; receivedAt: number; since: number; eventId?: string };

// Convert server time to this window's clock, even for frames held behind hydration.
const stepSince = ({ at, receivedAt }: Pick<Step, "at" | "receivedAt">) => Number.isFinite(at) ? Math.min(receivedAt, Date.now() - (sendClock() - at)) : receivedAt;

const stepListeners = new Set<() => void>();

/** Calls `listener` when a working line's latest step moves, so its old number goes at once and not at the next second. */
export function onStep(listener: () => void): () => void {
  stepListeners.add(listener);
  return () => void stepListeners.delete(listener);
}

export class TurnSteps {
  private readonly steps = new Map<string, Step>();
  /** Threads with a piece of the answer under way. */
  private readonly writing = new Set<string>();

  since(threadId: string, origin?: number) {
    return origin === undefined ? undefined : this.steps.get(threadId)?.since ?? origin;
  }

  clear(threadId: string) {
    this.steps.delete(threadId);
    this.writing.delete(threadId);
  }

  /** A turn was sent or started. */
  start(event: StepEvent, receivedAt: number, replayed: boolean) {
    this.writing.delete(event.threadId);
    this.note(event, receivedAt, replayed);
  }

  /** An event of the running turn; only a real step restarts the count. */
  hear(event: StepEvent & { type: string }, receivedAt: number, replayed: boolean) {
    const wrote = this.writing.has(event.threadId);
    if (isTurnStep(event, wrote)) this.note(event, receivedAt, replayed);
    this.setWriting(event.threadId, writesAnswer(event, wrote));
  }

  private setWriting(threadId: string, writing: boolean) {
    if (writing) this.writing.add(threadId);
    else this.writing.delete(threadId);
  }

  private note(event: StepEvent, receivedAt: number, replayed: boolean) {
    const at = event.createdAt ? Date.parse(event.createdAt) : NaN;
    if (replayed && !Number.isFinite(at)) return;
    this.record(event.threadId, at, receivedAt, event.eventId);
  }

  /** `live` is the server's own step. Rows stand in when it has none: they carry no end time and no start of the answer. */
  hydrate(threadId: string, messages: readonly Message[], prompt?: Message, live?: LiveStep) {
    if (live) {
      const receivedAt = Date.now(), held = this.steps.get(threadId);
      // the chat on screen may have moved on since the list was read
      if (!held || stepSince({ at: live.at, receivedAt }) >= held.since) this.setWriting(threadId, live.writing);
      this.record(threadId, live.at, receivedAt);
      return;
    }
    const step = messages.findLast(row => row === prompt || (row.role === "bot" && (row.kind === "activity" || row.kind === "text")));
    if (step && Number.isFinite(step.at)) this.record(threadId, step.at, Date.now(), step.id);
  }

  private record(threadId: string, at: number, receivedAt: number, eventId?: string) {
    const previous = this.steps.get(threadId);
    if (eventId && previous?.eventId === eventId) return;
    const since = stepSince({ at, receivedAt });
    if (previous && since <= previous.since) return;
    this.steps.set(threadId, { at, receivedAt, since, eventId });
    for (const listener of stepListeners) listener();
  }

  /** The first hello brings the server's clock; steps drawn before it went by this device's. */
  retime() {
    for (const step of this.steps.values()) step.since = stepSince(step);
    for (const listener of stepListeners) listener();
  }
}

declare const step: unique symbol;
/** What a working line counts from. Only stepClock and roomStepClock make one, so a turn's start can never stand there by itself. */
export type StepClock = (() => number) & { readonly [step]: true };

/** Counts a turn from its latest step; from its start until it has one. `start` is for a reply whose own start this window never saw. */
export function stepClock(turnOrigin: (threadId: string, latestStep?: boolean, start?: number) => number | undefined, threadId: string, start = turnOrigin(threadId)): StepClock | undefined {
  if (start === undefined) return undefined;
  const read = () => turnOrigin(threadId, true, start) ?? start;
  // SAFETY: `read` counts from the latest step, which is what the mark stands for; the mark exists only in types.
  return read as StepClock;
}

/** The latest step of each room bot whose turn runs on another PC or in another chat, on the server's clock. */
const roomSteps = new Map<string, number>();
const roomStepKey = (roomId: string, id: string) => `${roomId}\n${id}`;

export function noteRoomStep({ roomId, id, at }: { roomId: string; id: string; at: number | null }) {
  const key = roomStepKey(roomId, id);
  if (at === null) roomSteps.delete(key);
  else roomSteps.set(key, Math.max(at, roomSteps.get(key) ?? 0));
  for (const listener of stepListeners) listener();
}

/** Counts a room bot from its latest step; from its start when its PC reports none. */
export function roomStepClock(roomId: string | undefined, bot: { id: string; since?: number; stepAt?: number }): StepClock | undefined {
  const { id, since, stepAt = 0 } = bot;
  if (since === undefined) return undefined;
  const read = () => {
    const at = Math.max(stepAt, (roomId && roomSteps.get(roomStepKey(roomId, id))) || 0);
    return at ? Date.now() - (sendClock() - at) : since;
  };
  // SAFETY: `read` counts from the room bot's latest step; the mark exists only in types.
  return read as StepClock;
}

type TurnOrigin = { turnKey: string; originMs: number; source: "dispatch" | "row" | "observed" };
export type TurnOriginState = {
  origin?: TurnOrigin;
  dispatchKey?: string;
  providerTurnId?: string;
  rowId?: string;
  active: boolean;
};

type OriginRow = Pick<Message, "id" | "at" | "steered">;

type Event =
  | { type: "dispatch"; turnKey: string; dispatchKey: string; now: number }
  | { type: "started"; turnKey: string; now: number; row?: Message; retry?: boolean }
  | { type: "row"; row: Message; now: number }
  | { type: "history"; row?: OriginRow }
  | { type: "hydrated"; turnKey: string; row?: OriginRow; now: number }
  | { type: "completed" };

export function turnOriginRow(messages: readonly Message[]): Message | undefined {
  const users = messages.filter((row) => wasTyped(row) && !row.placeholder && !row.queued);
  return users.findLast((row) => !row.steered) ?? users[0];
}

function fromRow(turnKey: string, row: OriginRow | undefined, now: number): TurnOrigin {
  const valid = row && Number.isFinite(row.at);
  const at = valid ? row.at : now;
  // A full reload cannot recover clock offset, so future rows start at first observation.
  return { turnKey, originMs: Math.min(at, now), source: valid && at <= now ? "row" : "observed" };
}

/** Dispatch and provider ids own the turn; transcript tail moves only attach its first row. */
export function nextTurnOrigin(prev: TurnOriginState, event: Event): TurnOriginState {
  switch (event.type) {
    case "dispatch":
      if (prev.dispatchKey === event.dispatchKey) return prev;
      return {
        active: true, dispatchKey: event.dispatchKey,
        origin: { turnKey: event.turnKey, originMs: event.now, source: "dispatch" },
      };
    case "started": {
      if (prev.providerTurnId === event.turnKey) return prev;
      if (prev.active && (!prev.providerTurnId || event.retry)) {
        return { ...prev, providerTurnId: event.turnKey };
      }
      return {
        active: true, providerTurnId: event.turnKey, rowId: event.row?.id,
        origin: fromRow(event.turnKey, event.row, event.now),
      };
    }
    case "row": {
      const row = event.row;
      if (!wasTyped(row) || row.placeholder || row.queued || (prev.active && prev.rowId) || prev.rowId === row.id) return prev;
      if (!prev.active) return { active: true, rowId: row.id, origin: fromRow(row.id, row, event.now) };
      return {
        ...prev, active: true, rowId: row.id,
        origin: prev.origin && prev.origin.source !== "observed"
          ? prev.origin
          : fromRow(prev.origin?.turnKey ?? row.id, row, prev.origin?.originMs ?? event.now),
      };
    }
    case "history": {
      if (!prev.active || prev.origin?.source !== "observed" || !event.row || event.row.steered) return prev;
      const origin = fromRow(prev.origin.turnKey, event.row, prev.origin.originMs);
      if (origin.originMs === prev.origin.originMs && origin.source === prev.origin.source && prev.rowId === event.row.id) return prev;
      return { ...prev, rowId: event.row.id, origin };
    }
    case "hydrated":
      // a busy bot's hydration claims its room thread rowless; the room's own hydration brings the row
      if (prev.active && !prev.rowId && event.row) return nextTurnOrigin(prev, { type: "history", row: event.row });
      if (prev.active && (!event.row || !prev.rowId || prev.rowId === event.row.id)) return prev;
      return { active: true, rowId: event.row?.id, origin: fromRow(event.turnKey, event.row, event.now) };
    case "completed":
      return prev.active ? { ...prev, active: false } : prev;
  }
}

export function nextTurnOrigins(prev: Record<string, TurnOriginState>, action: { threadId: string; event: Event }): Record<string, TurnOriginState> {
  const current = prev[action.threadId] ?? { active: false };
  const next = nextTurnOrigin(current, action.event);
  return next === current ? prev : { ...prev, [action.threadId]: next };
}
