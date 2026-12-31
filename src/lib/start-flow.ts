// The start page's six lines: what was started in a chat, and where they leave its background. Small on purpose: every chat asks here, only the page itself is loaded late.
import { useSyncExternalStore } from "react";

import type { Message } from "@/state/store";

/** The six in their order; the names are the ones the usage counters know. */
export const START_LINES = ["build", "phone", "friend", "duo", "model", "point"] as const;
export type StartLine = typeof START_LINES[number];

/** The background's dim spot: behind the page's words, or back in the middle once a line was started. */
export type StartLight = "0.25" | "0.49";

/** What happens on another screen, so no message tells it. */
export type StartSign = "scan" | "expired" | "phoneIn" | "send" | "ai" | "allow" | "browser" | "atPc" | "install" | "installing" | "stopped";

export type StartFlow = {
  /** Started last; none while words typed by hand wait for an AI. */
  line?: StartLine;
  done: StartLine[];
  /** The newest row at that moment: what the line brought stands below it. */
  after?: string;
  /** In the bot's chat the room a line opened, in that room the bot whose chat has the six. */
  room?: string;
  bot?: string;
  /** In that room the game it opens with. */
  game?: string;
  /** The engine and model that answered then. */
  model?: string;
  /** The six stand over the chat. This and all below ends with the window. */
  open?: boolean;
  sign?: StartSign;
  /** The first card asks for the sign-in; the chat does not repeat it. */
  asks?: "sign-in";
  /** Asked for outside the card: a line, or a message that waits in its box for an AI. */
  press?: StartLine | Typed;
};
export type Typed = { text: string };
/** The question that goes with the photo, while its line is still wanted. */
export type PhotoAsk = { ask: string; wanted: () => boolean };
const PASSING = new Set(["open", "sign", "asks", "press"]);

declare global {
  interface WindowEventMap {
    "orbit:pick-photo": CustomEvent<PhotoAsk & { threadId: string }>;
    "orbit:send-typed": CustomEvent<Typed & { threadId: string }>;
  }
}

const KEPT = "omb-start-flow";
let raw: string | null = null;
let flows: Readonly<Record<string, StartFlow>> = {};
const lights = new Map<string, StartLight>();
const watchers = new Set<() => void>();

function watch(watcher: () => void) {
  watchers.add(watcher);
  return () => void watchers.delete(watcher);
}
const tell = () => watchers.forEach((watcher) => watcher());

/** With storage blocked, what this window knows still counts. */
function stored() {
  try {
    return globalThis.localStorage?.getItem(KEPT) ?? null;
  } catch {
    return raw;
  }
}

function all() {
  const now = stored();
  if (now === raw) return flows;
  raw = now;
  try {
    const read: Record<string, StartFlow> = JSON.parse(now ?? "{}");
    flows = Object.fromEntries(Object.entries(read).filter(([, flow]) => flow?.done && (!flow.line || START_LINES.includes(flow.line))));
  } catch {
    flows = {};
  }
  return flows;
}

function keep(next: Readonly<Record<string, StartFlow>>) {
  flows = next;
  const now = Object.keys(next).length ? JSON.stringify(next, (key, value) => PASSING.has(key) ? undefined : value) : null;
  try {
    if (now) localStorage.setItem(KEPT, now);
    else localStorage.removeItem(KEPT);
    raw = now;
  } catch {
    raw = stored();
  }
  tell();
}

/** Where the picture stands; typed words wait at the one of the AIs. */
export const startRoom = (flow?: StartFlow) => START_LINES.indexOf(flow?.line ?? "model");
export const startFlow = (threadId: string): StartFlow | undefined => all()[threadId];
export function useStartFlow(threadId: string) {
  const now = () => startFlow(threadId);
  return useSyncExternalStore(watch, now, now);
}

// Not for others: a press writes through the calls below, which read what stands now. The flow its button was drawn with is the one before.
function setStartFlow(threadId: string, flow: StartFlow) {
  keep({ ...all(), [threadId]: flow });
}
/** A line starts: its own tick goes, the others stay, and nothing else of the line before. */
export function beginStartFlow(threadId: string, line: StartLine | undefined, more: Partial<StartFlow> = {}) {
  const before = startFlow(threadId);
  setStartFlow(threadId, { open: before?.open, ...more, line, done: before?.done.filter((each) => each !== line) ?? [] });
}
/** The first card takes it from here, also in a chat that shows none. */
export const pressStart = (threadId: string, press: StartFlow["press"]) => beginStartFlow(threadId, typeof press === "string" ? press : undefined, { press });
/** Nothing to change where no line was started. */
export function patchStartFlow(threadId: string, patch: Partial<StartFlow>) {
  const flow = startFlow(threadId);
  if (!flow) return;
  const next = { ...flow, ...patch };
  if (JSON.stringify(next) !== JSON.stringify(flow)) setStartFlow(threadId, next);
}
/** The room of a line leads on, from its bot's chat only while that line is on; none where the page was closed meanwhile. */
export function roomStartFlow(threadId: string, bot: string, line: StartLine, room: { id: string; threadId: string; game?: string }) {
  const flow = startFlow(threadId);
  if (!flow) return;
  setStartFlow(room.threadId, { line, done: flow.done, bot, game: room.game ?? startFlow(room.threadId)?.game });
  if (flow.line === line) patchStartFlow(threadId, { room: room.id });
}
export function tickStartFlow(threadId: string, line: StartLine) {
  const done = startFlow(threadId)?.done ?? [];
  if (!done.includes(line)) patchStartFlow(threadId, { done: [...done, line] });
}
/** The page is closed, or its person has gone on alone: for good, in every chat. */
export function endStartFlows() {
  if (Object.keys(all()).length) keep({});
}

/** The rows a line brought: everything below the one that was newest at its start. */
export function rowsSince(rows: readonly Message[], after: string | undefined): readonly Message[] {
  return after ? rows.slice(rows.findIndex((row) => row.id === after) + 1) : rows;
}
/** What the bot asks on the way stands in the first card, not above the message box. More than one, or a long one, keeps its place there. */
export function startQuestion(flow: StartFlow | undefined, open: readonly Message[], rows: readonly Message[]) {
  const [asked, second] = open;
  const options = asked?.card?.options?.length ?? 0;
  if (!flow || flow.line !== "build" && flow.line !== "phone" || second || !options || options > 4) return undefined;
  return rowsSince(rows, flow.after).includes(asked) ? asked : undefined;
}

export function setStartLight(threadId: string, light: StartLight | undefined) {
  if (lights.get(threadId) === light) return;
  if (light) lights.set(threadId, light);
  else lights.delete(threadId);
  tell();
}

export function useStartLight(threadId: string) {
  const now = () => lights.get(threadId);
  return useSyncExternalStore(watch, now, now);
}
