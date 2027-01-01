import type { Message } from "@/state/store";
import { wasTyped } from "../../shared/live-call";
import { serverTime } from "../../shared/send-clock";

declare const start: unique symbol;
/** When a bot's work began, on the server's clock. Only `workStart` makes one, so a working line can never be given a step. */
export type WorkStart = number & { readonly [start]: true };

export const workStart = ({ since }: { since?: number }) => since as WorkStart | undefined;

/** When an event heard at `now` on this device happened, on the server's clock. */
export const begunAt = (createdAt: string | undefined, now: number) => Math.min(Date.parse(createdAt ?? "") || Infinity, serverTime(now));

/** `observed` runs on this device's clock, the other two on the server's; `at` is its row's own time, later than this device's. */
type TurnOrigin = { turnKey: string; originMs: number; source: "dispatch" | "row" | "observed"; at?: number };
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
  | { type: "started"; turnKey: string; now: number; at?: number; row?: Message; retry?: boolean }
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
  // A list can be drawn before the server's clock is known: turnStart settles a future row once it is.
  return { turnKey, originMs: Math.min(at, now), source: valid && at <= now ? "row" : "observed", ...(at > now && { at }) };
}

export function turnStart({ active, origin }: TurnOriginState = { active: false }): WorkStart | undefined {
  if (!active || !origin) return undefined;
  return workStart({ since: origin.source === "observed" ? Math.min(origin.at ?? Infinity, serverTime(origin.originMs)) : origin.originMs });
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
      if (event.at !== undefined) return { active: true, providerTurnId: event.turnKey, origin: { turnKey: event.turnKey, originMs: event.at, source: "dispatch" } };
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
