import { expect, it } from "vitest";
import type { Message } from "./store.ts";
import { TurnRegistry, unreadLines } from "./turn-registry.ts";

it("binds a prepared user turn before its tools run", () => {
  const registry = new TurnRegistry();
  registry.prepare({ botId: "a", threadId: "t", owner: "user", depth: 0 });
  registry.started("one", "t");
  expect(registry.current("t")).toEqual({ turnId: "one", botId: "a", threadId: "t", owner: "user", depth: 0, rootId: null, nowWatch: [], routineAsks: new Map() });
});

it("scopes Stop to live senders in that room", () => {
  const registry = new TurnRegistry();
  registry.start("one", { botId: "a", threadId: "room", owner: "room", depth: 0 }, "side");
  registry.start("two", { botId: "b", threadId: "private", owner: "user", depth: 0 });
  const stopped = registry.liveAtStop("room");
  expect(stopped.has(registry.get("one")!)).toBe(true);
  expect(stopped.has(registry.get("two")!)).toBe(false);
});

it("keeps independent room callers on the same public thread", () => {
  const registry = new TurnRegistry();
  for (const botId of ["a", "b"]) {
    registry.prepare({ botId, threadId: "room", owner: "room", depth: 0 }, "run-" + botId);
    registry.started("turn-" + botId, "run-" + botId);
  }
  expect(registry.current("room", "a")?.turnId).toBe("turn-a");
  expect(registry.current("room", "other")).toBeUndefined();
  registry.settle("turn-a");
  expect(registry.current("room", "b")?.turnId).toBe("turn-b");
  expect(registry.current("run-a")).toBeUndefined();
});

it("keeps a replacement turn when the previous turn settles late", () => {
  const registry = new TurnRegistry();
  registry.start("one", { botId: "a", threadId: "t", owner: "peer", depth: 1 });
  registry.start("two", { botId: "a", threadId: "t", owner: "room", depth: 1 });
  registry.settle("one");
  expect(registry.current("t")?.turnId).toBe("two");
  expect(registry.get("one")).toBeUndefined();
  registry.settle("two");
  expect(registry.current("t")).toBeUndefined();
});

it("keeps a pending replacement when an older start fails", () => {
  const registry = new TurnRegistry();
  const turn = { botId: "a", threadId: "t", owner: "user" as const, depth: 0 };
  const first = registry.prepare(turn);
  registry.prepare(turn);
  registry.cancel("t", first);
  registry.started("two", "t");
  expect(registry.current("t")?.turnId).toBe("two");
});

it("cancels a failed start without registering a live turn", () => {
  const registry = new TurnRegistry();
  registry.prepare({ botId: "a", threadId: "t", owner: "peer", depth: 1 });
  registry.cancel("t");
  registry.started("one", "t");
  expect(registry.current("t")).toBeUndefined();
});

const line = (id: string, more: Partial<Message> = {}): Message => ({ id, at: 0, role: "user", kind: "text", text: id, ...more });
const said = (id: string, botId: string, turnLineId: string, more: Partial<Message> = {}) => line(id, { role: "bot", from: { botId, name: botId, color: "blue" }, turnLineId, ...more });
const guest = line("guest", { author: { kind: "person", id: "mina", name: "Mina" } });

it.each<[string, Message[], (string | null)[]]>([
  ["nothing after its own answer", [guest, line("one"), said("a", "me", "one"), line("two")], ["two"]],
  ["another bot's answer", [line("one"), said("a", "me", "one"), line("two"), said("b", "other", "two"), line("three")], ["two", null, "three"]],
  ["a guest's line", [line("one"), said("a", "me", "one"), guest, line("two")], [null, "two"]],
  ["a guest's line that came while it worked", [line("one"), guest, said("a", "me", "one"), line("two")], [null, "two"]],
  ["another bot's post that came while it worked", [line("one"), said("b", "other", "one", { turnLineId: undefined, posted: true }), said("a", "me", "one"), line("two")], [null, "two"]],
  ["an answer given beside its own", [line("one"), said("b", "other", "one", { roomReplyId: "b" }), said("a", "me", "one", { roomReplyId: "a" }), line("two")], [null, "two"]],
  ["no answer before its own, which it read", [line("one"), said("b", "other", "one"), said("a", "me", "one"), line("two")], ["two"]],
  ["what a failed turn was sent", [line("one"), said("a", "me", "one"), said("b", "other", "one"), line("two"), said("x", "me", "two", { kind: "activity" }), line("three")], [null, "two", "three"]],
  ["all of it before its first answer", [line("one"), said("b", "other", "one"), line("two")], ["one", null, "two"]],
])("knows what a group's bot has not read yet: %s", (_what, rows, unread) => {
  expect(unreadLines("me", rows).map((row) => row && row.id)).toEqual(unread);
});
