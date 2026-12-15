import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it, vi } from "vitest";
import { createRoomLanes, laneKey } from "../room-lane.ts";
import { turnStartedByUser } from "../turn-context.ts";

const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const between = (from: string, to: string) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));

it("keeps a joined room's task out of chat sync", () => {
  expect(between("function threadSyncTarget(", "\n}\n")).toContain("sideThreadIds().has(threadId)");
  expect(between("function sideThreadIds(", "\n}\n")).toContain("...myRoomBotThreads()");
  expect(between("createThreadSyncV2Store({", "maintenance:")).toMatch(/target: \(threadId\) => \{[^}]*sideThreadIds\(\)\.has\(threadId\)\) return null;/);
});

it("never follows a joined room's task as the user chat", () => {
  const follows = source.match(/followNewestTask\([^\n;]*?\);/g) ?? [];
  expect(follows.length).toBeGreaterThanOrEqual(4);
  for (const call of follows) expect(call).toMatch(/, side(ThreadIds\(\)|Threads)\);$/);
});

it("lets the memory pass save from a joined room's task like any other task", () => {
    expect(source).toMatch(/replySettled\(\{ \.\.\.completion, notesFor: bot\.id, flushNotes \}\);\s*if \(!store\.groupByThread\(event\.threadId\)\)/);
    expect(source).toContain("memoryPass.onSettled(notesFor, turn.threadId, flushNotes)");
  expect(source).not.toMatch(/memoryPass[^\n]*myRoomBot/);
});

it("routes a sent line to this PC's bots off the send path", () => {
  expect(source).toContain("onSent: (roomId, entry) => setImmediate(() => myRoomBotTurns.sent(roomId, entry)),");
});

it("gives a joined room's read-only asks the host's room lane", () => {
  expect(source).toContain("  lane: roomLaneOpen,");
  expect(between("function claimRoomLane(", "\n}\n")).toContain("roomLanes.claim(botId, threadId)");
  expect(between("async function startTurn(", "\n}\n")).toContain("claimRoomLane(botId, opts.threadId)");
  expect(between("const myRoomBotTurns: MyRoomBotTurns", "\n});\n")).toContain("laneKey(bot.id)");
  // a lane turn's end leaves the bot's own turn working, with its live screen
  expect(source).toContain("if (onRoomLane(bot.id, event.threadId)) queueMicrotask(drainQueuedSends);");
  expect(source).toContain("if (screenPollers.has(bot.id) && !onRoomLane(bot.id, event.threadId)) {");
});

it.each([
  { dispatchFailed: true, settled: false, free: true },
  { dispatchFailed: false, settled: false, free: false },
  { dispatchFailed: false, settled: true, free: true },
])("wakes queued sends when a lane frees (dispatchFailed=$dispatchFailed, settled=$settled)", async ({ dispatchFailed, settled, free }) => {
  const roomLanes = createRoomLanes();
  expect(roomLanes.claim("bot", "room")).toBe(true);
  const drainQueuedSends = vi.fn();
  const deps = {
    roomLanes, laneKey, drainQueuedSends, takeStartingHold: () => vi.fn(),
    traceClaimedTurn: (_meta: unknown, run: () => unknown) => run(),
    startClaimedTurn: async () => {
      if (settled) roomLanes.settle("room");
      return { dispatchFailed };
    },
  };
  const code = between("async function startRoomLaneTurn(", "\n}\n") + "\n}";
  const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
  const start = new Function(...Object.keys(deps), js + "\nreturn startRoomLaneTurn;")(...Object.values(deps));
  await start("bot", "hello", {}, "room");
  expect(roomLanes.free("bot")).toBe(free);
  expect(drainQueuedSends).toHaveBeenCalledTimes(free ? 1 : 0);
});

it.each([
  { stop: "the room's Stop", active: "room-task", idle: true },
  { stop: "the chat's Stop, which frees the bot itself", active: undefined, idle: false },
  { stop: "the chat's Stop, with the bot already on another chat", active: "other-chat", idle: false },
  { stop: "a newer start on the same thread", active: "room-task", newer: true, idle: false },
])("settles a joined room's turn that was still starting at $stop", ({ active, newer, idle }) => {
  const code = between("      pendingInterruptThreads.bind(threadId, turnKey, epoch);\n      trace?.finish(\"send-failed\");", "\n    } finally {\n      releaseStarting();");
  expect(code).toContain("turnSeeds.release(threadId, seed);");
  const seed = {};
  const bot = { id: "bot", activeThreadId: active };
  const noop: unknown = new Proxy(() => undefined, { get: () => noop });
  const scope: Record<string, unknown> = {
    e: Object.assign(new Error("turn cancelled before dispatch"), { cancelled: true }),
    threadId: "room-task", turnKey: "bot", epoch: 1, lane: false, bot, seed, registration: undefined, watch: undefined, systemSeed: undefined, trace: undefined,
    currentTurnEpoch: () => 2, ownsSend: () => false, joinedRoomThreads: new Set(["room-task"]), turnSeeds: { get: () => (newer ? {} : seed), release: vi.fn() },
    activeVpsThreads: new Map(), store: { bot: () => bot, setActivity: vi.fn() }, opts: { onDispatchError: vi.fn() }, drainQueuedSends: vi.fn(), clearSendRunning: vi.fn(),
  };
  const run = new Function("scope", ts.transpile(`with (scope) { return (() => { ${code} })(); }`, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }));
  run(new Proxy(scope, { has: (target, key) => key in target || !(key in globalThis), get: (target, key) => (key in target ? target[key as string] : key === Symbol.unscopables ? undefined : noop) }));
  const { setActivity } = scope.store as { setActivity: ReturnType<typeof vi.fn> };
  expect(setActivity.mock.calls).toEqual(idle ? [["bot", "idle"]] : []);
  expect((scope.opts as { onDispatchError: unknown }).onDispatchError).toHaveBeenCalledTimes(newer ? 0 : 1);
  expect(scope.drainQueuedSends).toHaveBeenCalledTimes(newer ? 0 : 1);
});

it.each([
  { who: "its owner", guest: false },
  { who: "a teammate", guest: true },
])("lifts the owner's Stop and counts a typed turn only for the owner's own line, not for $who", ({ guest }) => {
  const started: object[] = [];
  const wiring = between("  startTurn: (botId, threadId, prompt, typed, failed, readOnly, guest, repliedTo, lane) => {", "\n  },\n  readOnlyTurns:");
  const start = new Function("joinedRoomThreads", "joinedGuestThreads", "startTurn", ts.transpile(`return ({ ${wiring} } }).startTurn;`, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }))(
    new Set(), new Set(), (_botId: string, _prompt: string, opts: object) => started.push(opts),
  ) as (...args: unknown[]) => void;
  start("bot", "room-task", "prompt", "typed", () => {}, false, guest, undefined, false);
  const block = between("  if (!lane) {\n    clearUnattended(bot.id);", "\n  if (latencySendId)");
  const scope = {
    lane: false, bot: { id: "bot" }, threadId: "room-task", opts: started[0], turnStartedByUser,
    clearUnattended: vi.fn(), markUnattended: vi.fn(), routineTriggerIsUnattended: () => false, resumePaneWakes: vi.fn(), keepGoing: { turnStarted: vi.fn() },
  };
  new Function("scope", ts.transpile(`with (scope) { ${block} }`, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }))(scope);
  expect(scope.resumePaneWakes).toHaveBeenCalledTimes(guest ? 0 : 1);
  expect(scope.keepGoing.turnStarted.mock.calls).toEqual([["bot", "room-task", !guest]]);
  expect(scope.markUnattended).not.toHaveBeenCalled();
});

it("asks one helper whether a turn is the bot's room lane turn", () => {
  expect(between("function onRoomLane(", "\n}\n")).toContain("return roomLanes.thread(botId) === threadId;");
  // a lane turn that cannot start leaves the bot's own running turn working
  expect(source).toContain('if (event.setup && bot && !onRoomLane(bot.id, event.threadId)) store.setActivity(bot.id, "dead");');
  expect(source).toContain("lane: onRoomLane,");
  const asks = source.match(/roomLanes\.thread\b/g) ?? [];
  expect(asks.length).toBe(1);
});
