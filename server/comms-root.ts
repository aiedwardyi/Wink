import { randomUUID } from "node:crypto";
import { turnRegistry } from "./turn-registry.ts";

export type RootStart =
  | { kind: "human"; messageKey: string }
  // a routine, wake_me or pane-note fire: its own root, which a retry of the same fire reuses; past FIRE_ROOTS an hour it inherits
  | { kind: "scheduled"; fireKey: string }
  | { kind: "inherit"; rootId: string | null | undefined }
  | { kind: "inherit-thread" };

export interface CallerSnapshot {
  botId: string;
  threadId: string;
  turnId: string;
  rootId: string | null;
  depth: number;
}

export const ROOT_TURNS = 24;
export type StartKind = "ask" | "delegation" | "rerun" | "wake" | "room";
export interface Reservation { readonly id: string; readonly rootId: string; readonly kind: StartKind }
export type ReserveResult =
  | { ok: true; reservation: Reservation }
  | { ok: false; reason: "exhausted" | "reserved" | "missing" };

const MAX_IDLE = 48 * 60 * 60 * 1000;
const FIRE_ROOTS = 6;
const FIRE_WINDOW = 60 * 60 * 1000;
const fires = new Map<string, number[]>();
const roots = new Map<string, number>();
const messages = new Map<string, string>();
const threads = new Map<string, string | null>();
const homes = new Map<string, string>();
const budgets = new Map<string, { committed: number; pending: Set<string> }>();

function liveRoot(rootId: string | null | undefined): string | null {
  if (!rootId) return null;
  const touched = roots.get(rootId);
  if (touched === undefined) return null;
  const now = Date.now();
  if (now - touched >= MAX_IDLE) {
    roots.delete(rootId);
    return null;
  }
  roots.set(rootId, now);
  return rootId;
}

/** `botId` in a group: bots there work side by side, so each keeps its own last request and never the chat's. */
export function rootForStart(threadId: string, start: RootStart, botId?: string): string | null {
  const last = botId ? `${threadId} ${botId}` : threadId;
  let rootId: string | null;
  if (start.kind === "human" || start.kind === "scheduled") {
    const now = Date.now();
    for (const [id, touched] of roots) {
      if (now - touched < MAX_IDLE) continue;
      roots.delete(id);
      homes.delete(id);
      budgets.delete(id);
    }
    for (const [key, id] of messages) if (!roots.has(id)) messages.delete(key);
    for (const [thread, id] of threads) if (!id || !roots.has(id)) threads.delete(thread);
    const key = start.kind === "human" ? start.messageKey : `fire:${start.fireKey}`;
    if (start.kind === "scheduled" && !messages.has(key)) {
      // A helper's report never uses up what an alarm or routine has.
      const count = start.fireKey.startsWith("pane:") ? `pane:${threadId}` : threadId;
      const recent = (fires.get(count) ?? []).filter((at) => now - at < FIRE_WINDOW);
      if (recent.length >= FIRE_ROOTS) return rootForStart(threadId, { kind: "inherit-thread" }, botId);
      fires.set(count, [...recent, now]);
    }
    rootId = messages.get(key) ?? randomUUID();
    messages.set(key, rootId);
    roots.set(rootId, now);
    if (!homes.has(rootId)) homes.set(rootId, threadId);
  } else {
    rootId = liveRoot(start.kind === "inherit" ? start.rootId : threads.get(last));
  }
  threads.set(last, rootId);
  return rootId;
}

/** `taker`: the group bot whose running turn took the line, and where that turn runs. */
export function adoptHumanRoot(threadId: string, messageKey: string, taker?: { botId: string; slot: string }): string {
  const rootId = rootForStart(threadId, { kind: "human", messageKey }, taker?.botId)!;
  turnRegistry.adoptRoot(taker?.slot ?? threadId, rootId);
  return rootId;
}

export function callerSnapshot(botId: string, threadId: string): CallerSnapshot | null {
  const turn = turnRegistry.current(threadId, botId);
  if (!turn || turn.botId !== botId) return null;
  return { botId, threadId, turnId: turn.turnId, rootId: liveRoot(turn.rootId), depth: turn.depth };
}

export function reserve(rootId: string | null | undefined, kind: StartKind): ReserveResult {
  const live = liveRoot(rootId);
  if (!live) return { ok: false, reason: "missing" };
  const budget = budgets.get(live) ?? { committed: 0, pending: new Set<string>() };
  budgets.set(live, budget);
  if (budget.committed >= ROOT_TURNS) return { ok: false, reason: "exhausted" };
  if (budget.committed + budget.pending.size >= ROOT_TURNS) return { ok: false, reason: "reserved" };
  const reservation: Reservation = { id: randomUUID(), rootId: live, kind };
  budget.pending.add(reservation.id);
  return { ok: true, reservation };
}

// Both are no-ops once the reservation left pending: one terminal outcome each.
export function commit(reservation: Reservation): void {
  const budget = budgets.get(reservation.rootId);
  if (budget?.pending.delete(reservation.id)) budget.committed++;
}

export function release(reservation: Reservation): void {
  budgets.get(reservation.rootId)?.pending.delete(reservation.id);
}

export function rootThreadOf(rootId: string): string | null {
  return homes.get(rootId) ?? null;
}

export function _resetCommsRoots(): void {
  roots.clear();
  messages.clear();
  threads.clear();
  homes.clear();
  budgets.clear();
  fires.clear();
}
