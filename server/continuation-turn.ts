// A turn.started the harness did not dispatch: a retained CLI woke on its own
// after `result` (a background task's notification) and the driver opened a
// continuation turn. An idle 1:1 bot adopts it like a user-sent turn, so the
// composer locks, the watchdog runs, and queued sends wait for its settle.
import type { ProviderAdapter, RuntimeEvent, RuntimeEventListener, SendTurnInput, TurnStartResult } from "./contracts.ts";
import type { TurnWatchdog } from "./turn-watchdog.ts";

interface EventSource {
  subscribe(listener: RuntimeEventListener): () => void;
}

type TurnTokens = { input: number; output: number; cachedInput?: number };
export type ContinuationUsage = Partial<TurnTokens> & { costUsd: number | null };

interface DivertedTurn {
  turnId: string;
  watch?: ReturnType<TurnWatchdog["watchDiverted"]>;
  usage?: TurnTokens;
  text: string[];
  delta: string;
  itemId?: string;
  stopped: boolean;
}

export interface ContinuationBus extends EventSource {
  divertedThreads(): Iterable<string>;
  hasDiverted(threadId: string): boolean;
  stopDiverted(threadId: string): string[];
}

/** A retained engine can wake on a thread now owned by another engine.
 * Keep its events in the provider log, but out of every live subscriber:
 * even its completion would release the foreground watchdog and provider.
 * Decide once at start, so another pick mid-wake cannot split the turn. */
export function routeContinuations(source: EventSource, deps: {
  previousEngine(threadId: string, instanceId: string): boolean;
  started(threadId: string): void;
  watch?(threadId: string, instanceId: string, turnId: string, markStopped: () => void): DivertedTurn["watch"];
  note(threadId: string, text: string): void;
  deny(threadId: string, instanceId: string, requestId: string): void;
  settled(threadId: string, usage: ContinuationUsage): void;
}): ContinuationBus {
  const diverted = new WeakSet<RuntimeEvent>();
  // Each adapter can own one turn per thread. None of these owns the
  // foreground provider slot, even when it is the only adapter running.
  const turns = new Map<string, Map<string, DivertedTurn>>();
  // An exit can beat the final turn event. Keep that event out of the foreground too.
  const exited = new Map<string, string>();
  source.subscribe((event) => {
    const { threadId, providerInstanceId } = event;
    if (!providerInstanceId) return;
    let owners = turns.get(threadId);
    let turn = owners?.get(providerInstanceId);
    const turnId = event.turnId ?? (event.type === "session.exited" ? turn?.turnId : undefined);
    if (!turnId) return;
    if (event.type === "turn.completed" && turn?.turnId !== turnId) {
      const key = `${threadId}\0${providerInstanceId}`;
      if (exited.get(key) === turnId) {
        diverted.add(event);
        exited.delete(key);
      }
      return;
    }
    let first = false;
    if (event.type === "turn.started" && turn?.turnId !== turnId && deps.previousEngine(threadId, providerInstanceId)) {
      if (!owners) {
        owners = new Map();
        turns.set(threadId, owners);
        first = true;
      }
      turn?.watch?.settle();
      const next: DivertedTurn = { turnId, text: [], delta: "", stopped: false };
      next.watch = deps.watch?.(threadId, providerInstanceId, turnId, () => { next.stopped = true; });
      turn = next;
      owners.set(providerInstanceId, turn);
    }
    if (!owners || turn?.turnId !== turnId) return;
    diverted.add(event);
    turn.watch?.activity(event);
    if (first) {
      deps.started(threadId);
    } else if (event.type === "thread.token-usage.updated") {
      // An interrupt may leave only the latest indicator. Never add the
      // running samples or share them with the active model on this thread.
      turn.usage = { input: event.input, output: event.output, cachedInput: event.cachedInput };
    } else if (event.type === "content.delta" && event.streamKind === "assistant_text") {
      if (turn.itemId && event.itemId && turn.itemId !== event.itemId) turn.delta = "";
      turn.itemId = event.itemId ?? turn.itemId;
      turn.delta += event.delta;
    } else if (event.type === "item.completed" && event.itemType === "assistant_text") {
      turn.text.push(event.text);
      turn.itemId = undefined;
      turn.delta = "";
    } else if (event.type === "request.opened" && event.requestId) {
      deps.deny(threadId, providerInstanceId, event.requestId);
    } else if (event.type === "turn.completed" || event.type === "session.exited") {
      turn.watch?.settle();
      owners.delete(providerInstanceId);
      if (!owners.size) turns.delete(threadId);
      if (event.type === "session.exited") {
        exited.set(`${threadId}\0${providerInstanceId}`, turnId);
        deps.settled(threadId, { ...turn.usage, costUsd: null });
        return;
      }
      try {
        const text = [...turn.text, turn.delta].join("\n\n").trim();
        if (!turn.stopped && event.ok && text) deps.note(threadId, text);
      } finally {
        deps.settled(threadId, { ...(event.usage ?? turn.usage), costUsd: event.cost ?? null });
      }
    }
  });
  return {
    divertedThreads: () => turns.keys(),
    hasDiverted: (threadId) => turns.has(threadId),
    stopDiverted(threadId) {
      const owners = turns.get(threadId);
      if (!owners) return [];
      // Interrupt may synchronously emit completion. Keep filtering through
      // that event, including a successful result that raced Stop.
      for (const turn of owners.values()) turn.stopped = true;
      return [...owners.keys()];
    },
    subscribe: (listener) => source.subscribe((event) => {
      if (!diverted.has(event)) listener(event);
    }),
  };
}

interface ContinuationBot {
  id: string;
  busy?: boolean;
  activeThreadId?: string;
}

export interface ContinuationDeps {
  botByThread(threadId: string): ContinuationBot | null | undefined;
  /** startTurn holds this bot's claim but may not have flipped busy yet. */
  claimed(botId: string): boolean;
  /** A room lane's own turn: it runs beside the bot's busy turn, so it is neither adopted nor disowned. */
  lane?(botId: string, threadId: string): boolean;
  adopt(botId: string, threadId: string, turnId: string): void;
  /** Busy elsewhere: its completion must not mark the bot idle. */
  disown(turnId: string): void;
}

export type ContinuationFold = "ignored" | "owned" | "adopted" | "disowned";

export function foldContinuationStart(
  event: { threadId: string; turnId?: string },
  deps: ContinuationDeps,
): ContinuationFold {
  const bot = deps.botByThread(event.threadId);
  if (!bot || !event.turnId) return "ignored";
  if ((bot.busy && bot.activeThreadId === event.threadId) || deps.lane?.(bot.id, event.threadId)) return "owned";
  if (bot.busy || deps.claimed(bot.id)) {
    deps.disown(event.turnId);
    return "disowned";
  }
  deps.adopt(bot.id, event.threadId, event.turnId);
  return "adopted";
}

/** A dispatch whose thread the engine took after the busy gate joins that turn like a mid-turn send; null sends as usual. */
export async function joinRunningTurn(
  adapter: Pick<ProviderAdapter, "capabilities" | "hasSession" | "steer">,
  turn: Pick<SendTurnInput, "threadId" | "text" | "resumeCursor" | "systemUpdate">,
  runningTurnId: string | undefined,
  /** The engine dropped a joined line that its model never read. */
  unread?: () => void,
  order = "",
  userDriver?: string,
): Promise<TurnStartResult | null> {
  if (!runningTurnId || adapter.capabilities.queueing !== true || !adapter.steer || !adapter.hasSession(turn.threadId)) return null;
  // a fresh session's text replays the thread, and a steer carries no systemUpdate
  if (turn.resumeCursor === undefined || turn.systemUpdate) return null;
  let joined = false;
  let dropped = false;
  const text = order ? turn.text.replace(`${order}\n\n`, "") : turn.text;
  joined = await adapter.steer(turn.threadId, text, (taken) => {
    dropped = !taken;
    if (dropped && joined) unread?.();
  }, userDriver === "codex" ? { fromUser: true } : userDriver === "claudeAgent" ? { typed: true } : undefined).catch(() => false) && !dropped;
  return joined ? { turnId: runningTurnId } : null;
}
