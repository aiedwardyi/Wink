// Continuation turns: an idle bot adopts one like a user-sent turn, and a
// send that arrives meanwhile waits in the queue until it settles.
import { chmodSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ensureDirs } from "./config.ts";
import { foldContinuationStart, joinRunningTurn, routeContinuations, type ContinuationDeps } from "./continuation-turn.ts";
import { TurnRegistry } from "./turn-registry.ts";
import type { ProviderAdapter, ProviderInstance } from "./contracts.ts";
import { ClaudeDriver } from "./drivers/claude.ts";
import { EventBus } from "./harness/bus.ts";
import { orderPrompt } from "./main-order.ts";
import { drainSteeredMessages, queueSteeredMessage, retryAccountFor, _queuedCount, _resetSteerQueue, type SteerStore } from "./steer-queue.ts";
import type { BotRecord, Message } from "./store.ts";
import { recordEvents, type EventRecorder } from "./testing/events.ts";
import { turnStartedByUser } from "./turn-context.ts";
import { createWorkerTurns } from "./worker-turn.ts";
import { createWorkerLaunch } from "./worker-launch.ts";
import { TurnWatchdog } from "./turn-watchdog.ts";
import { VoiceRequests } from "./voice-outcome.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-claude-cli.ts");

function fakeBot(busy = false): BotRecord {
  return {
    id: "bot-a",
    threadId: "thread-a",
    name: "bot-a",
    title: "",
    description: "",
    notifications: false,
    color: "green",
    unread: false,
    modelSelection: { instanceId: "fake", model: "fake-model" },
    resumeCursors: {},
    busy,
    createdAt: 0,
  };
}

function rig(bot: BotRecord, claimed = false) {
  const watchdog = new TurnWatchdog({ stallMs: 10_000, checkMs: 60_000, onStall: () => {}, onQuiet: () => {} });
  const disowned: string[] = [];
  const deps: ContinuationDeps = {
    botByThread: (threadId) => (threadId === bot.threadId ? bot : null),
    claimed: () => claimed,
    adopt: (botId, threadId) => {
      bot.busy = true;
      bot.activeThreadId = threadId;
      watchdog.watch(threadId, botId);
    },
    disown: (turnId) => disowned.push(turnId),
  };
  return { watchdog, disowned, deps };
}

describe("previous engine continuations", () => {
  const base = { provider: "claudeAgent", providerInstanceId: "old", threadId: "thread", turnId: "wake", createdAt: "2026-01-01", eventId: "event" } as const;

  it("announces only the first diverted start until all previous engines settle", () => {
    const source = new EventBus(vi.fn());
    const started = vi.fn();
    const bus = routeContinuations(source, { previousEngine: () => true, started, note: vi.fn(), deny: vi.fn(), settled: vi.fn() });
    const other = { ...base, providerInstanceId: "another", turnId: "second" };
    for (const turn of [base, base, other]) source.publish({ ...turn, type: "turn.started" });
    source.publish({ ...base, type: "turn.completed", ok: true });
    expect(bus.hasDiverted("thread")).toBe(true);
    expect(started).toHaveBeenCalledExactlyOnceWith("thread");
    source.publish({ ...other, type: "turn.completed", ok: true });
    expect(bus.hasDiverted("thread")).toBe(false);
    source.publish({ ...base, turnId: "next", type: "turn.started" });
    expect(started).toHaveBeenCalledTimes(2);
  });

  it("notes only the new words of a restarted answer", () => {
    const source = new EventBus(vi.fn());
    const note = vi.fn();
    routeContinuations(source, { previousEngine: () => true, started: vi.fn(), note, deny: vi.fn(), settled: vi.fn() });
    const turn = { ...base, threadId: "chat" };
    source.publish({ ...turn, type: "turn.started" });
    for (const [itemId, delta] of [["a", "Apple "], ["a", "Ban"], ["b", "Pear "], ["b", "Plum"]]) {
      source.publish({ ...turn, type: "content.delta", streamKind: "assistant_text", itemId, delta });
    }
    source.publish({ ...turn, type: "turn.completed", ok: true });
    expect(note.mock.calls).toEqual([["chat", "Pear Plum"]]);
  });

  it("keeps the foreground turn live and delivers one note even if the account changes again", () => {
    const source = new EventBus(vi.fn());
    const note = vi.fn();
    const deny = vi.fn();
    const live = vi.fn();
    let current = "new";
    routeContinuations(source, { previousEngine: (_, id) => id !== current, started: vi.fn(), note, deny, settled: vi.fn() }).subscribe(live);
    source.publish({ ...base, type: "turn.started" });
    source.publish({ ...base, type: "content.delta", streamKind: "assistant_text", itemId: "a", delta: "first" });
    source.publish({ ...base, type: "item.completed", itemType: "assistant_text", itemId: "a", text: "first" });
    const foreground = { ...base, providerInstanceId: current, type: "turn.started" } as const;
    source.publish(foreground);
    current = "old";
    source.publish({ ...base, type: "request.opened", requestId: "r", requestType: "permission", tool: "read", summary: "file" });
    expect(deny).toHaveBeenCalledExactlyOnceWith("thread", "old", "r");
    source.publish({ ...base, type: "item.completed", itemType: "assistant_text", itemId: "b", text: "second" });
    expect(note).not.toHaveBeenCalled();
    source.publish({ ...base, type: "turn.completed", ok: true });
    expect(note).toHaveBeenCalledExactlyOnceWith("thread", "first\n\nsecond");
    expect(live).toHaveBeenCalledExactlyOnceWith(foreground);
  });

  it("keeps streamed output without a final item and drops failed partials", () => {
    const source = new EventBus(vi.fn());
    const note = vi.fn();
    const live = vi.fn();
    routeContinuations(source, { previousEngine: () => true, started: vi.fn(), note, deny: vi.fn(), settled: vi.fn() }).subscribe(live);
    for (const turnId of ["failed", "done"]) {
      source.publish({ ...base, turnId, type: "turn.started" });
      source.publish({ ...base, turnId, type: "content.delta", streamKind: "assistant_text", delta: turnId });
      source.publish({ ...base, turnId, type: "turn.completed", ok: turnId === "done" });
    }
    expect(note).toHaveBeenCalledExactlyOnceWith("thread", "done");
    expect(live).not.toHaveBeenCalled();
  });

  it("fences stopped output until settlement and leaves other threads and the foreground watchdog alone", () => {
    const source = new EventBus(vi.fn());
    const note = vi.fn();
    const settled = vi.fn();
    const bus = routeContinuations(source, { previousEngine: (_, id) => id === "old", started: vi.fn(), note, deny: vi.fn(), settled });
    const { watchdog } = rig(fakeBot());
    bus.subscribe(event => {
      if (event.type === "turn.started") watchdog.watch(event.threadId, "bot");
      if (event.type === "turn.completed") watchdog.settle(event.threadId);
    });
    const foreground = { ...base, providerInstanceId: "new", turnId: "live" };
    const other = { ...base, threadId: "other", turnId: "other-wake" };
    for (const turn of [foreground, base, other]) source.publish({ ...turn, type: "turn.started" });
    expect(bus.stopDiverted("thread")).toEqual(["old"]);
    expect(bus.hasDiverted("thread")).toBe(true);
    source.publish({ ...base, type: "content.delta", streamKind: "assistant_text", delta: "late" });
    source.publish({ ...base, type: "turn.completed", ok: true });
    expect(bus.hasDiverted("thread")).toBe(false);
    expect(bus.hasDiverted("other")).toBe(true);
    expect(settled).toHaveBeenCalledExactlyOnceWith("thread", { costUsd: null });
    expect(note).not.toHaveBeenCalled();
    expect(watchdog.watching("thread")).toBe(true);
    source.publish({ ...other, type: "content.delta", streamKind: "assistant_text", delta: "kept" });
    source.publish({ ...other, type: "turn.completed", ok: true });
    expect(note).toHaveBeenCalledExactlyOnceWith("other", "kept");
    source.publish({ ...foreground, type: "turn.completed", ok: true });
    expect(watchdog.watching("thread")).toBe(false);
    expect(settled).toHaveBeenCalledTimes(2);
  });

  it.each([undefined, base.turnId])("settles a wake once when its engine exits with turn id %s", (turnId) => {
    const source = new EventBus(vi.fn());
    const settled = vi.fn();
    const note = vi.fn();
    const live = vi.fn();
    const watch = { activity: vi.fn(), settle: vi.fn(() => true) };
    const bus = routeContinuations(source, {
      previousEngine: () => true, started: vi.fn(), note, deny: vi.fn(), settled, watch: () => watch,
    });
    bus.subscribe(live);
    source.publish({ ...base, type: "turn.started" });
    source.publish({ ...base, type: "thread.token-usage.updated", input: 7, cachedInput: 1, output: 4 });
    source.publish({ ...base, type: "content.delta", streamKind: "assistant_text", delta: "unfinished" });
    const unrelated = { ...base, turnId: "other", type: "session.exited" } as const;
    source.publish(unrelated);
    expect(bus.hasDiverted("thread")).toBe(true);
    source.publish({ ...base, turnId, type: "session.exited" });
    expect(bus.hasDiverted("thread")).toBe(false);
    expect(bus.stopDiverted("thread")).toEqual([]);
    expect(watch.settle).toHaveBeenCalledOnce();
    expect(settled).toHaveBeenCalledExactlyOnceWith("thread", { input: 7, cachedInput: 1, output: 4, costUsd: null });
    source.publish({ ...base, type: "turn.completed", ok: true, cost: 0.25 });
    expect(note).not.toHaveBeenCalled();
    expect(settled).toHaveBeenCalledOnce();
    expect(live).toHaveBeenCalledExactlyOnceWith(unrelated);
  });

  it("banks stopped spend once and keeps each engine's latest token report separate", () => {
    const source = new EventBus(vi.fn());
    const settled = vi.fn();
    const note = vi.fn();
    const live = vi.fn();
    const bus = routeContinuations(source, { previousEngine: () => true, started: vi.fn(), note, deny: vi.fn(), settled });
    bus.subscribe(live);
    const other = { ...base, providerInstanceId: "another", turnId: "second" };
    for (const turn of [base, other]) source.publish({ ...turn, type: "turn.started" });
    for (const input of [2, 7]) source.publish({ ...base, type: "thread.token-usage.updated", input, cachedInput: 1, output: 4 });
    source.publish({ ...other, type: "thread.token-usage.updated", input: 12, output: 1 });
    bus.stopDiverted("thread");
    source.publish({ ...base, type: "turn.completed", ok: false, cost: 0.25 });
    source.publish({ ...other, type: "turn.completed", ok: true, cost: 0.5, usage: { input: 15, cachedInput: 3, output: 5 } });
    expect(settled.mock.calls).toEqual([
      ["thread", { input: 7, cachedInput: 1, output: 4, costUsd: 0.25 }],
      ["thread", { input: 15, cachedInput: 3, output: 5, costUsd: 0.5 }],
    ]);
    expect(note).not.toHaveBeenCalled();
    expect(live).not.toHaveBeenCalled();
  });

  it("stalls only the silent engine while a foreground turn and another tool stay live", () => {
    let now = 0;
    const onStall = vi.fn();
    const onQuiet = vi.fn();
    const dog = new TurnWatchdog({ stallMs: 100, checkMs: 10, now: () => now, onStall, onQuiet });
    const source = new EventBus(vi.fn());
    const note = vi.fn();
    const interrupt = vi.fn();
    const bus = routeContinuations(source, {
      previousEngine: () => true, started: vi.fn(), settled: vi.fn(), deny: vi.fn(), note,
      watch: (thread, instance, id, markStopped) => dog.watchDiverted(thread, "bot", () => {
        markStopped();
        interrupt(instance, id);
      }),
    });
    const tool = { ...base, providerInstanceId: "tool", turnId: "other", itemId: "call", itemType: "tool" } as const;
    dog.watch(base.threadId, "bot");
    source.publish({ ...base, type: "turn.started" });
    source.publish({ ...tool, type: "turn.started" });
    source.publish({ ...tool, type: "item.started" });
    now = 80;
    source.publish({ ...base, type: "content.delta", streamKind: "assistant_text", delta: "partial" });
    dog.touch(base.threadId);
    now = 100;
    dog.sweep();
    expect(interrupt).not.toHaveBeenCalled();
    dog.touch(base.threadId);
    now = 180;
    dog.sweep();
    expect(interrupt).toHaveBeenCalledExactlyOnceWith("old", "wake");
    source.publish({ ...base, type: "turn.completed", ok: true });
    expect(note).not.toHaveBeenCalled();
    expect(bus.hasDiverted(base.threadId)).toBe(true);
    expect(dog.watching(base.threadId)).toBe(true);
    expect(onStall).not.toHaveBeenCalled();
    expect(onQuiet).not.toHaveBeenCalled();
    source.publish({ ...tool, type: "item.completed", ok: true });
    source.publish({ ...tool, type: "turn.completed", ok: true });
    dog.settle(base.threadId);
    now = 300;
    dog.sweep();
    expect(interrupt).toHaveBeenCalledTimes(1);
  });
});

describe("foldContinuationStart", () => {
  afterEach(() => _resetSteerQueue());

  it("marks an idle bot busy and watches the thread", () => {
    const bot = fakeBot();
    const { watchdog, deps } = rig(bot);
    expect(foldContinuationStart({ threadId: "thread-a", turnId: "turn-late" }, deps)).toBe("adopted");
    expect(bot.busy).toBe(true);
    expect(bot.activeThreadId).toBe("thread-a");
    expect(watchdog.watching("thread-a")).toBe(true);
  });

  it.each([false, true])("keeps who was watching the chat in a turn the engine starts by itself (unattended %s)", (unattended) => {
    const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const window = index.slice(index.indexOf("const unattendedThreads = new Map"), index.indexOf("let routines: RoutineManager"));
    const adopt = index.slice(index.indexOf("adopt: (botId, threadId, turnId) => {"), index.indexOf("disown: (turnId) => disownedTurnIds.add(turnId)"));
    const run = new Function("scope", ts.transpile(`with (scope) { ${window}; return { adopting: { ${adopt} }, markUnattended, isUnattended }; }`, {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None,
    }));
    const { adopting, markUnattended, isUnattended } = run({
      event: {}, turnRegistry: new TurnRegistry(), rootForStart: () => null, store: { setActivity() {} }, tickTurnClock: () => 1,
      dispatchedThreads: new Map(), liveTurnIdByThread: new Map(), dispatchKeys: new Map(), workStarts: new Map(), turnDispatchedAt: new Map(), turnStartedAtMs: new Map(),
      watchdog: { watch() {} }, paneNoteTurnThreads: new Set(), wordlessReply: { dispatched() {} },
    });
    if (unattended) markUnattended("thread-a");
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_600_000);
    try {
      expect(isUnattended("bot", "thread-a")).toBe(unattended);
    } finally {
      clock.mockRestore();
    }
    adopting.adopt("bot", "thread-a", "own-turn");
    expect(isUnattended("bot", "thread-a", "own-turn")).toBe(unattended);
    expect(isUnattended("bot", "thread-a", "other-turn")).toBe(true);
  });

  it("leaves a turn the harness dispatched alone", () => {
    const bot = { ...fakeBot(true), activeThreadId: "thread-a" };
    const { watchdog, disowned, deps } = rig(bot);
    expect(foldContinuationStart({ threadId: "thread-a", turnId: "turn-1" }, deps)).toBe("owned");
    expect(watchdog.watching("thread-a")).toBe(false);
    expect(disowned).toEqual([]);
  });

  it("owns a room lane's turn beside the bot's own turn, busy or idle", () => {
    // a room's task thread belongs to the bot, like its own chat
    const onLane = (deps: ContinuationDeps, bot: BotRecord): ContinuationDeps => ({
      ...deps, botByThread: () => bot, lane: (_botId, threadId) => threadId === "room-task",
    });
    const working = { ...fakeBot(true), activeThreadId: "thread-b" };
    const busy = rig(working);
    expect(foldContinuationStart({ threadId: "room-task", turnId: "turn-lane" }, onLane(busy.deps, working))).toBe("owned");
    expect(busy.disowned).toEqual([]);
    expect(working.activeThreadId).toBe("thread-b");
    const idle = fakeBot();
    const free = rig(idle);
    expect(foldContinuationStart({ threadId: "room-task", turnId: "turn-lane" }, onLane(free.deps, idle))).toBe("owned");
    expect(idle.busy).toBeFalsy();
    expect(free.watchdog.watching("room-task")).toBe(false);
  });

  it("disowns a continuation while the bot works another thread or holds a claim", () => {
    const busyElsewhere = { ...fakeBot(true), activeThreadId: "thread-b" };
    const first = rig(busyElsewhere);
    expect(foldContinuationStart({ threadId: "thread-a", turnId: "turn-late" }, first.deps)).toBe("disowned");
    expect(first.disowned).toEqual(["turn-late"]);
    expect(busyElsewhere.activeThreadId).toBe("thread-b");

    const second = rig(fakeBot(), true);
    expect(foldContinuationStart({ threadId: "thread-a", turnId: "turn-late" }, second.deps)).toBe("disowned");
  });

  it("ignores room and unknown threads", () => {
    const { deps } = rig(fakeBot());
    expect(foldContinuationStart({ threadId: "room-1", turnId: "turn-late" }, deps)).toBe("ignored");
  });

  it("holds a user send until the continuation settles", () => {
    const bot = fakeBot();
    const { deps } = rig(bot);
    const messages: Message[] = [];
    const store: SteerStore = {
      bot: (id) => (id === bot.id ? bot : null),
      messagesFor: () => messages,
      row: (_threadId, id) => messages.find((message) => message.id === id),
      appendMessage: (threadId, message) => {
        const full: Message = { id: `m${messages.length + 1}-${threadId}`, at: 0, ...message };
        messages.push(full);
        return full;
      },
      patchMessage: () => null,
    };
    foldContinuationStart({ threadId: "thread-a", turnId: "turn-late" }, deps);
    queueSteeredMessage(bot.id, bot.threadId, "next step");
    const run = vi.fn();

    drainSteeredMessages(store, run);
    expect(run).not.toHaveBeenCalled();
    expect(_queuedCount("thread-a")).toBe(1);

    // turn.completed folds the bot idle before the drain subscriber runs
    bot.busy = false;
    drainSteeredMessages(store, run);
    expect(run).toHaveBeenCalledTimes(1);
    expect(messages[0]).toMatchObject({ role: "user", text: "next step" });
  });
});

describe("joinRunningTurn", () => {
  const turn = { threadId: "thread-a", text: "A pane note arrived. Act on it.", resumeCursor: "session-1", systemUpdate: "" };

  // Exercise the dispatch branch that adopts a successful steer without booting the server.
  const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  const start = source.indexOf("const preparedInput = prepareInput();");
  const end = source.indexOf("trace?.input(currentPrompt", start);
  if (start < 0 || end <= start) throw new Error("Missing join dispatch");
  const dispatch = source.slice(start, end);
  const runJoin = new Function("scope", ts.transpile(`with (scope) { return (async () => { ${dispatch} })(); }`, {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None,
  }));

  function joining(live: Pick<ProviderInstance, "instanceId" | "driverKind"> & { adapter: Pick<ProviderAdapter, "hasSession" | "steer" | "capabilities"> }, turnId: string, threadId = turn.threadId) {
    const workerTurns = createWorkerTurns();
    const scope = {
      bot: { id: "bot", autoApprove: true }, live, threadId, workerTurns, myRoomBotTurns: { workerAsk: () => undefined }, joinRunningTurn, turnStartedByUser, lane: false, pauseTarget: null, registration: undefined,
      folded: [], late: [], foldedOwners: [], notOwnerChats: () => new Set(), order: "", retryAccountFor,
      input: { ...turn, threadId, approval: "auto", attended: true, readOnly: false },
      opts: { sendId: "send", commsDepth: 0 }, webhook: false, taskOnly: false, reportTurn: false, session: undefined, isUnattended: () => false, isSendCancelled: () => false,
      epoch: 1, currentTurnEpoch: () => 1, holdNotes: false, paneNoteIds: ["note"],
      mailParts: [], markMailRead: vi.fn(), markPaneMailRead: vi.fn(),
      ownsSend: (): boolean => scope.currentTurnEpoch() === scope.epoch && !scope.isSendCancelled(),
      prepareInput: (): { input: typeof turn; leaf: string } => ({ input: scope.input, leaf: "current" }),
      store: { bot: () => scope.bot, activeLeaf: () => "current", markPaneNotesDelivered: vi.fn() },
      runningTurnIdByThread: new Map([[threadId, turnId]]), disownedTurnIds: new Set([turnId]), interruptedTurnIds: new Set<string>(),
      turnRegistry: { started: vi.fn() }, limitWaits: { bind: vi.fn() }, keyModelMoves: new Map<string, { turnId?: string }>(), voiceRequests: new VoiceRequests(() => {}),
    };
    const launch = createWorkerLaunch({ enabled: () => false, resolveWorkerTurn: workerTurns.resolveWorkerTurn,
      bases: () => ({}), available: () => true, usage: vi.fn() });
    return { scope, launch: () => launch({ botId: "bot", command: "codex task", environment: {} }) };
  }

  function engine(holds: boolean, written = true) {
    const steered: string[] = [];
    const adapter = {
      capabilities: { queueing: true } as ProviderAdapter["capabilities"],
      hasSession: () => holds,
      steer: async (_threadId: string, text: string) => {
        steered.push(text);
        return written;
      },
    };
    return { adapter, steered };
  }

  it.each(["person", "peer", "bot caller"])("marks only a person's late send for an immediate answer (%s)", async sender => {
    const steer = vi.fn(async () => true);
    const { scope } = joining({ instanceId: "held", driverKind: "codex", adapter: { ...engine(true).adapter, steer } }, "held");
    if (sender === "peer") scope.opts.commsDepth = 1;
    if (sender === "bot caller") Object.assign(scope.opts, { botCaller: true });
    await runJoin(scope);
    expect(steer).toHaveBeenCalledOnce();
    if (sender !== "person") expect(steer).not.toHaveBeenCalledWith(turn.threadId, turn.text, expect.any(Function), expect.objectContaining({ fromUser: true }));
    else expect(steer).toHaveBeenCalledWith(turn.threadId, turn.text, expect.any(Function), expect.objectContaining({ fromUser: true }));
  });

  it.each([false, true])("marks only a person's joined line for recovery (bot %s)", async (botCaller) => {
    const steer = vi.fn(async () => true);
    const { scope } = joining({ instanceId: "held", driverKind: "claudeAgent", adapter: { ...engine(true).adapter, steer } }, "held");
    if (botCaller) Object.assign(scope.opts, { botCaller: "other" });
    await runJoin(scope);
    expect(steer).toHaveBeenCalledWith(turn.threadId, turn.text, expect.any(Function), botCaller ? undefined : { typed: true });
  });

  it("leaves an idle thread, a fresh session and a system update to sendTurn", async () => {
    const idle = engine(false);
    await expect(joinRunningTurn(idle.adapter, turn, "turn-done")).resolves.toBeNull();
    const held = engine(true);
    await expect(joinRunningTurn(held.adapter, { ...turn, resumeCursor: undefined }, "turn-late")).resolves.toBeNull();
    await expect(joinRunningTurn(held.adapter, { ...turn, systemUpdate: "changed" }, "turn-late")).resolves.toBeNull();
    expect([...idle.steered, ...held.steered]).toEqual([]);
  });

  it("tells once of a joined line the turn never read, and sends one dropped before that as usual", async () => {
    let tell!: (taken: boolean) => void;
    const unread = vi.fn();
    const adapter = (early: boolean) => ({
      ...engine(true).adapter,
      steer: async (_threadId: string, _text: string, consumed?: (taken: boolean) => void) => {
        tell = consumed!;
        if (early) tell(false);
        return true;
      },
    });
    await expect(joinRunningTurn(adapter(true), turn, "turn-late", unread)).resolves.toBeNull();
    expect(unread).not.toHaveBeenCalled();
    await expect(joinRunningTurn(adapter(false), turn, "turn-late", unread)).resolves.toEqual({ turnId: "turn-late" });
    tell(false);
    expect(unread).toHaveBeenCalledOnce();
  });

  it.each([["typed as it started", undefined, 7], ["taken from the front of the queue", "queued-1", 0]])("gives a joined line the turn never read its own turn, on the same row and in its place: %s", async (_label, queueId, place) => {
    let tell!: (taken: boolean) => void;
    const adapter = { ...engine(true).adapter, steer: async (_threadId: string, _text: string, consumed?: (taken: boolean) => void) => { tell = consumed!; return true; } };
    const { scope } = joining({ instanceId: "red", driverKind: "claudeAgent", adapter }, "held");
    Object.assign(scope.live, { account: { id: "red", of: "held", generation: 7 } });
    const row = { id: "typed", text: "use the blue logo", queueId, steered: undefined as boolean | undefined };
    const requeueDroppedCall = vi.fn();
    const drainQueuedSends = () => {};
    const modelSelection = { instanceId: "held", model: "m" };
    Object.assign(scope, { selection: { ...modelSelection, instanceId: "red" }, botAccounts: { messageModel: (selection: object) => ({ ...selection, instanceId: "held" }) } });
    Object.assign(scope, { userMessage: row, text: row.text, claimMark: 7, hostShutdownStarted: false, requeueDroppedCall, drainQueuedSends });
    Object.assign(scope.store, { patchRow: (_threadId: string, _id: string, patch: object) => Object.assign(row, patch) });
    await runJoin(scope);
    Object.assign(scope.bot, { modelSelection: { instanceId: "codex", model: "picked since" } });
    tell(false);
    expect(row.steered).toBe(true);
    expect(requeueDroppedCall).toHaveBeenCalledExactlyOnceWith(scope.store, "bot", turn.threadId, row, drainQueuedSends, row.text, modelSelection, place, { id: "red", generation: 7 });
  });

  it.each([true, false])("leaves the standing order for a new turn when a steer lands: %s", async (written) => {
    const { adapter, steered } = engine(true, written);
    const { scope } = joining({ instanceId: "held", driverKind: "claudeAgent", adapter }, "held");
    scope.order = "[The user's main order of Monday]\nFinish the harbor map.";
    const notes = ["Keep the scale."];
    const current = `Quote this:\n\n${scope.order}\n\nThen check the pier.`;
    scope.input.text = orderPrompt(notes, current, scope.order);
    await runJoin(scope);
    expect(steered).toEqual([orderPrompt(notes, current, "")]);
    expect(scope.input.text).toBe(orderPrompt(notes, current, scope.order));
  });

  it("sends as usual when the running turn ended before the steer landed", async () => {
    await expect(joinRunningTurn(engine(true, false).adapter, turn, "turn-late")).resolves.toBeNull();
  });

  it.each([true, false])("lets a new send after Stop fall through to sendTurn while the previous turn exits (session %s)", async holds => {
    const { adapter, steered } = engine(holds);
    const { scope } = joining({ instanceId: "held", driverKind: "claudeAgent", adapter }, "held");
    scope.interruptedTurnIds.add("held");
    await expect(runJoin(scope)).resolves.toBeUndefined();
    expect(steered).toEqual([]);
    expect(scope.store.markPaneNotesDelivered).not.toHaveBeenCalled();
    expect(scope.turnRegistry.started).not.toHaveBeenCalled();
    expect(scope.interruptedTurnIds.has("held")).toBe(true);
  });

  it("never steers an already cancelled send into a retained session", async () => {
    const { adapter, steered } = engine(true);
    const { scope } = joining({ instanceId: "held", driverKind: "claudeAgent", adapter }, "held");
    scope.isSendCancelled = () => true;
    await expect(runJoin(scope)).rejects.toMatchObject({ cancelled: true });
    expect(steered).toEqual([]);
  });

  it.each(["epoch", "send", "interrupt", "settled"])("does not adopt a stale steer after %s cancellation", async reason => {
    const adapter = engine(true).adapter;
    const { scope } = joining({ instanceId: "held", driverKind: "claudeAgent", adapter }, "held");
    adapter.steer = async () => {
      if (reason === "epoch") scope.currentTurnEpoch = () => 2;
      if (reason === "send") scope.isSendCancelled = () => true;
      if (reason === "interrupt") scope.interruptedTurnIds.add("held");
      if (reason === "settled") scope.runningTurnIdByThread.delete(turn.threadId);
      return true;
    };
    await expect(runJoin(scope)).rejects.toMatchObject({ cancelled: true });
    expect(scope.workerTurns.resolveWorkerTurn("bot")).toBeUndefined();
    expect(scope.store.markPaneNotesDelivered).not.toHaveBeenCalled();
    expect(scope.disownedTurnIds.has("held")).toBe(true);
    expect(scope.turnRegistry.started).not.toHaveBeenCalled();
    expect(scope.limitWaits.bind).not.toHaveBeenCalled();
  });

  it("leaves the bot's own worker capture alone on a room lane dispatch", async () => {
    const { scope } = joining({ instanceId: "held", driverKind: "claudeAgent", adapter: engine(true).adapter }, "held");
    scope.lane = true;
    scope.workerTurns.capture("bot", "private", { instanceId: "private", driverKind: "claudeAgent" });
    await runJoin(scope);
    expect(scope.workerTurns.resolveWorkerTurn("bot", "private")?.instanceId).toBe("private");
    expect(scope.workerTurns.resolveWorkerTurn("bot", turn.threadId)?.instanceId).toBe("held");
    expect(scope.workerTurns.activeThread("bot")).toBeUndefined();
  });

  it("hands a pending free-key model move the turn it joined", async () => {
    const { scope } = joining({ instanceId: "held", driverKind: "claudeAgent", adapter: engine(true).adapter }, "held");
    const move: { turnId?: string } = {};
    scope.keyModelMoves.set(turn.threadId, move);
    scope.keyModelMoves.set("other-thread", {});
    await expect(runJoin(scope)).resolves.toEqual({ turnId: "held" });
    expect(scope.markPaneMailRead).toHaveBeenCalledExactlyOnceWith(scope.store, turn.threadId, ["note"], "held", "fold");
    expect(move.turnId).toBe("held");
    expect(scope.keyModelMoves.get("other-thread")?.turnId).toBeUndefined();
  });

  it.each(["ask", "unattended", "peer", "read-only"])("applies the bot setting for %s on a joined dispatch", async mode => {
    const { scope, launch } = joining({ instanceId: "held", driverKind: "claudeAgent", adapter: engine(true).adapter }, "held");
    if (mode === "ask") scope.input.approval = "ask";
    if (mode === "unattended") scope.input.attended = false;
    if (mode === "peer") scope.opts.commsDepth = 1;
    if (mode === "read-only") scope.input.readOnly = true;
    await runJoin(scope);
    expect(scope.workerTurns.activeThread("bot")).toBe(turn.threadId);
    if (mode === "read-only") {
      await expect(launch()).rejects.toThrow(/read-only/);
      return;
    }
    const worker = await launch();
    if (worker?.kind !== "unrouted") throw new Error("Expected an unrouted launch");
    expect(worker.args).not.toContain("sandbox_mode='workspace-write'");
    if (mode === "ask") expect(worker.args).toContain("approvals_reviewer='user'");
    else expect(worker.args).toContain("approval_policy='never'");
  });

  describe("on the Claude driver (fake CLI)", () => {
    let instance: ProviderInstance | undefined;
    let recorder: EventRecorder | undefined;

    afterEach(async () => {
      recorder?.stop();
      await instance?.dispose();
      instance = undefined;
    });

    it("steers a dispatch into the turn the CLI woke into after the busy gate", async () => {
      ensureDirs();
      chmodSync(FAKE_CLI, 0o755);
      instance = await ClaudeDriver.create({
        instanceId: "claude-join",
        displayName: "Claude",
        enabled: true,
        environment: { FAKE_CLAUDE_MODE: "late-wake" },
        config: { cli: FAKE_CLI, permissionMode: "acceptEdits" },
      });
      const { adapter } = instance;
      const events = (recorder = recordEvents(adapter));
      const first = await adapter.sendTurn({ threadId: "t-join", text: "one" });
      await events.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
      const woke = await events.until((e) => e.type === "turn.started" && e.turnId !== first.turnId);
      const opened = await events.until((e) => e.type === "request.opened" && e.turnId === woke.turnId);

      const wake = { ...turn, threadId: "t-join" };
      await expect(adapter.sendTurn(wake)).rejects.toThrow("a turn is already running on this thread");
      const { scope, launch } = joining(instance, woke.turnId!, wake.threadId);
      await expect(runJoin(scope)).resolves.toEqual({ turnId: woke.turnId });
      expect(scope.workerTurns.resolveWorkerTurn("bot")).toMatchObject({ instanceId: instance.instanceId, approval: "auto" });
      const worker = await launch();
      if (worker?.kind !== "unrouted") throw new Error("Expected an unrouted launch");
      expect(worker.args).toContain("sandbox_mode='danger-full-access'");
      expect(worker.args).toContain("approval_policy='never'");
      scope.bot.autoApprove = false;
      await expect(launch()).rejects.toThrow(/permissions changed/);

      await adapter.respondToRequest("t-join", (opened as { requestId: string }).requestId, { behavior: "allow" });
      await events.until((e) => e.type === "turn.completed" && e.turnId === woke.turnId);
      expect(events.events).toContainEqual(expect.objectContaining({
        type: "item.completed",
        itemType: "assistant_text",
        text: `background allow + steered: ${turn.text}`,
        turnId: woke.turnId,
      }));
      expect(events.events.filter((e) => e.type === "turn.started")).toHaveLength(2);
    });
  });
});
