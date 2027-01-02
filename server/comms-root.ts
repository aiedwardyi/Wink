import { randomUUID } from "node:crypto";
import { turnRegistry } from "./turn-registry.ts";

export type RootStart =
  | { kind: "human"; messageKey: string }
  // a routine, wake_me or pane-note fire: its own root, which a retry of the same fire reuses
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

const MAX_IDLE = 48 * 60 * 60 * 1000;
const roots = new Map<string, number>();
const messages = new Map<string, string>();
const threads = new Map<string, string | null>();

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
    for (const [id, touched] of roots) if (now - touched >= MAX_IDLE) roots.delete(id);
    for (const [key, id] of messages) if (!roots.has(id)) messages.delete(key);
    for (const [thread, id] of threads) if (!id || !roots.has(id)) threads.delete(thread);
    const key = start.kind === "human" ? start.messageKey : `fire:${start.fireKey}`;
    rootId = messages.get(key) ?? randomUUID();
    messages.set(key, rootId);
    roots.set(rootId, now);
  } else {
    rootId = liveRoot(start.kind === "inherit" ? start.rootId : threads.get(last));
  }
  threads.set(last, rootId);
  return rootId;
}

/** The line or fire behind a turn, else behind the chat's newest one; its steers, follow-ups and account moves included. */
export function startOf(threadId: string, turnId?: string, forRefusal = false): Extract<RootStart, { kind: "human" | "scheduled" }> | undefined {
  const turn = turnId ? turnRegistry.get(turnId) : undefined;
  // An approved step inherits the chat for context, even when a helper note came last.
  if (forRefusal && turn?.keepGoingWake && !turn.attended) return;
  const rootId = turnId ? turn?.rootId : threads.get(threadId);
  const key = [...messages].find(([, id]) => id === rootId)?.[0];
  if (!key) return undefined;
  return key.startsWith("fire:") ? { kind: "scheduled", fireKey: key.slice(5) } : { kind: "human", messageKey: key };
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

export function _resetCommsRoots(): void {
  roots.clear();
  messages.clear();
  threads.clear();
}
