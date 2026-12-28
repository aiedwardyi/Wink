import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it, vi } from "vitest";
import { createRoomLanes, laneKey } from "../room-lane.ts";

const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const between = (from: string, to: string) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));

it("keeps a joined room's task out of chat sync", () => {
  expect(between("function threadSyncTarget(", "\n}\n")).toContain("sideThreadIds().has(threadId)");
  expect(between("function sideThreadIds(", "\n}\n")).toContain("...roomTaskThreads()");
  expect(between("createThreadSyncV2Store({", "maintenance:")).toMatch(/target: \(threadId\) => \{[^}]*sideThreadIds\(\)\.has\(threadId\)\) return null;/);
});

it("never follows a joined room's task as the user chat", () => {
  const file = ts.createSourceFile("index.ts", source, ts.ScriptTarget.Latest);
  const follows: ts.CallExpression[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "followNewestTask") follows.push(node);
    ts.forEachChild(node, visit);
  };
  visit(file);
  expect(follows.map(call => call.arguments.map(arg => arg.getText(file)))).toEqual([
    ["botId", "sideThreadIds()"],
    ["botId", "sideThreadIds()"],
    ["botId", "sideThreadIds()"],
    ["bot.id", "sideThreads"],
  ]);
});

it("lets the memory pass save from a joined room's task like any other task", () => {
  expect(source).toContain(`memorySleep.onSettled(bot.id);
          restBack.onSettled(bot.id);
          memoryPass.onSettled(bot.id, event.threadId, flushNotes);
          if (!store.groupByThread(event.threadId)) {`);
  expect(source).not.toMatch(/memoryPass[^\n]*myRoomBot/);
});

it("routes a sent line to this PC's bots off the send path", () => {
  expect(source).toContain("onSent: (roomId, entry) => setImmediate(() => myRoomBotTurns.sent(roomId, entry)),");
});

it("gives all joined room asks the host's room lane", () => {
  expect(source).toContain("  busy: (botId) => !roomLanes.free(botId),");
  expect(between("function claimRoomLane(", "\n}\n")).toContain("roomLanes.claim(botId, threadId, true)");
  expect(between("async function startTurn(", "\n}\n")).toContain("claimRoomLane(botId, opts.threadId)");
  expect(between("const myRoomBotTurns: MyRoomBotTurns", "\n});\n")).toContain("laneKey(bot.id)");
  // a lane turn's end leaves the bot's own turn working, with its live screen
  expect(source).toContain("if (onRoomLane(bot.id, event.threadId)) queueMicrotask(drainQueuedSends);");
  expect(source).toContain("if (screenPollers.get(bot.id)?.threadId === event.threadId && !disowned) {");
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

it("asks one helper whether a turn is the bot's room lane turn", () => {
  expect(between("function onRoomLane(", "\n}\n")).toContain("return roomLanes.thread(botId) === threadId;");
  // a lane turn that cannot start leaves the bot's own running turn working
  expect(source).toContain('if (event.setup && bot && !onRoomLane(bot.id, event.threadId)) store.setActivity(bot.id, "dead");');
  expect(source).toContain("lane: onRoomLane,");
  const checks = source.match(/roomLanes\.thread\([^)]*\)\s*[!=]=/g) ?? [];
  expect(checks.length).toBe(1);
  // steerOtherChat reads the bot's active room lane slot to route a private pause
  expect(between("function steerOtherChat(", "\n}\n")).toContain("roomLanes.thread(botId)");
  expect(source.match(/roomLanes\.thread\b/g)).toHaveLength(2);
});
