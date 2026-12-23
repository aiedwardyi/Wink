import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "./config.ts";
import { _loadPending, bindPeerTurn, discardDelegations, discardDelegationsFrom, discardOrphanedDelegations, drainDelegations, drainWaitingOn, findDelegationReceipt, finishDelegatedTurn, queueDelegation, recordDelegationReceipt } from "./delegations.ts";
import { recoverHandedMail } from "./mail-index.ts";
import { handMail, mailForTurn, settleMail } from "./mail.ts";
import { bootRowsNow } from "./testing/boot-rows.ts";
import { turnRegistry } from "./turn-registry.ts";
import { Store } from "./store.ts";
import { removeTestData } from "./testing/test-home.ts";

beforeEach(() => {
  removeTestData(DATA_DIR);
  _loadPending();
});

const setup = () => {
  const store = new Store(() => ({ instanceId: "claude", model: "fake" }));
  const from = store.createBot();
  const target = store.createBot();
  const wakeSender = vi.fn();
  const bus = { store, broadcast: () => {}, wakeSender };
  return { store, from, target, bus, wakeSender };
};

it("persists an accepted delegation before dispatch", () => {
  const { from, target, bus } = setup();
  const queued = queueDelegation(bus, from, { toBotId: target.id, message: "work", depth: 0 }, 1);
  expect(findDelegationReceipt(queued.id!)?.state).toBe("held");
  _loadPending();
  expect(findDelegationReceipt(queued.id!)?.source?.threadId).toBe(from.threadId);
});

it.each([true, false])("keeps the source turn's attendance when a handoff waits through restart (%s)", async attended => {
  const { store, from, target, bus } = setup();
  const source = { botId: from.id, threadId: from.threadId, owner: "user" as const, depth: 0 };
  turnRegistry.start("original", { ...source, attended });
  store.setActivity(target.id, "working");
  queueDelegation(bus, from, { toBotId: target.id, message: "review", depth: 0 }, 1);
  const run = vi.fn();
  drainDelegations(bus, bus, from.threadId, run);
  turnRegistry.settle("original");
  _loadPending();
  turnRegistry.start("later", { ...source, attended: !attended });
  try {
    store.setActivity(target.id, "idle");
    drainWaitingOn(bus, bus, run);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect(run.mock.calls[0]!.at(-1)).toBe(attended);
  } finally {
    turnRegistry.settle("later");
  }
});

it("keeps ready work through more than three busy settles", async () => {
  const { store, from, target, bus } = setup();
  store.setActivity(target.id, "working");
  const queued = queueDelegation(bus, from, { toBotId: target.id, message: "work", depth: 0 }, 1);
  const run = vi.fn();
  drainDelegations(bus, bus, from.threadId, run);
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    drainWaitingOn(bus, bus, run);
  }
  await new Promise((resolve) => setImmediate(resolve));
  expect(findDelegationReceipt(queued.id!)?.state).toBe("ready");
  store.setActivity(target.id, "idle");
  drainWaitingOn(bus, bus, run);
  await new Promise((resolve) => setImmediate(resolve));
  expect(run).toHaveBeenCalledTimes(1);
});

it("schedules one wake for an idle sender's final delegation reply", async () => {
  const { from, target, bus, wakeSender } = setup();
  const queued = queueDelegation(bus, from, { toBotId: target.id, message: "work", depth: 0 }, 1);
  const run = vi.fn();
  drainDelegations(bus, bus, from.threadId, run);
  await new Promise((resolve) => setImmediate(resolve));
  const [, , , sourceThreadId, channel] = run.mock.calls[0];
  const turn = { toBotId: target.id, taskId: queued.id, sourceThreadId, sourceBotId: from.id, channelId: channel.id };
  finishDelegatedTurn(bus, turn, true, "The work is finished.");
  finishDelegatedTurn(bus, turn, true, "The work is finished.");
  expect(wakeSender).toHaveBeenCalledExactlyOnceWith(from.id, from.threadId);
});

it("keeps a busy sender's final reply for its next turn with zero wakes", async () => {
  const { store, from, target, bus, wakeSender } = setup();
  const queued = queueDelegation(bus, from, { toBotId: target.id, message: "work", depth: 0 }, 1);
  const run = vi.fn();
  drainDelegations(bus, bus, from.threadId, run);
  await new Promise((resolve) => setImmediate(resolve));
  store.setActivity(from.id, "working");
  finishDelegatedTurn(bus, { toBotId: target.id, taskId: queued.id, sourceThreadId: from.threadId, sourceBotId: from.id }, true, "Finished work");
  store.setActivity(from.id, "idle");
  expect(wakeSender).not.toHaveBeenCalled();
  expect(mailForTurn(store, from.threadId)[0].text).toContain("Finished work");
});

it("does not wake for an inline ask result", () => {
  const { from, target, bus, wakeSender } = setup();
  finishDelegatedTurn(bus, { taskId: "inline", toBotId: target.id, sourceThreadId: from.threadId, sourceBotId: from.id, ask: true, inline: true }, true, "inline answer");
  handMail(bus.store, from.threadId, "inline", "turn", "request");
  settleMail(bus.store, from.threadId, "turn", true);
  expect(wakeSender).not.toHaveBeenCalled();
  expect(mailForTurn(bus.store, from.threadId)).toEqual([]);
});

it("drops only the stopped turn's held work and preserves earlier ready work", () => {
  const { store, from, target, bus } = setup();
  store.setActivity(target.id, "working");
  turnRegistry.start("older", { botId: from.id, threadId: from.threadId, owner: "user", depth: 0 });
  const older = queueDelegation(bus, from, { toBotId: target.id, message: "older", depth: 0 }, 1);
  drainDelegations(bus, bus, from.threadId, () => {});
  turnRegistry.start("stopped", { botId: from.id, threadId: from.threadId, owner: "user", depth: 0 });
  const stopped = queueDelegation(bus, from, { toBotId: target.id, message: "stopped", depth: 0 }, 1);
  discardDelegations(bus, from.threadId, from.id, "stopped");
  expect(findDelegationReceipt(older.id!)?.state).toBe("ready");
  expect(findDelegationReceipt(stopped.id!)?.state).toBe("dropped");
  turnRegistry.settle("stopped");
});

it("keeps earlier ready work when a failed turn has no turn id", () => {
  const { store, from, target, bus } = setup();
  store.setActivity(target.id, "working");
  const ready = queueDelegation(bus, from, { toBotId: target.id, message: "ready", depth: 0 }, 1);
  drainDelegations(bus, bus, from.threadId, () => {});
  const held = queueDelegation(bus, from, { toBotId: target.id, message: "held", depth: 0 }, 1);
  discardDelegations(bus, from.threadId, from.id);
  expect(findDelegationReceipt(ready.id!)?.state).toBe("ready");
  expect(findDelegationReceipt(held.id!)?.state).toBe("dropped");
});

it("terminalizes running work on restart and repairs publication without waking", async () => {
  const { from, target, bus, wakeSender } = setup();
  const queued = queueDelegation(bus, from, { toBotId: target.id, message: "work", depth: 0 }, 1);
  drainDelegations(bus, bus, from.threadId, () => {});
  await new Promise((resolve) => setImmediate(resolve));
  _loadPending();
  discardOrphanedDelegations(bus);
  expect(findDelegationReceipt(queued.id!)?.state).toBe("failed");
  expect(findDelegationReceipt(queued.id!)?.result).toBe("interrupted by a restart");
  expect(wakeSender).not.toHaveBeenCalled();
  const before = bus.store.messagesFor(from.threadId).length;
  discardOrphanedDelegations(bus);
  expect(bus.store.messagesFor(from.threadId)).toHaveLength(before);
});

it("releases a reply handed to a room turn after a restart", () => {
  const { store, from, target, bus } = setup();
  const room = store.createGroup("Room", [from.id, target.id]);
  const mailKey = `room-task:reply:${room.threadId}`;
  const row = store.appendMessage(room.threadId, { role: "bot", kind: "text", text: "Room reply", from: { botId: target.id, name: target.name, color: target.color }, comm: { groupId: room.id, withBotId: target.id, withName: target.name, withColor: target.color, peer: "reply", taskId: "room-task", mailKey, state: "done" } });
  handMail(store, room.threadId, "room-task", "crashed", "request");
  expect(mailForTurn(store, room.threadId)).toEqual([]);
  _loadPending();
  discardOrphanedDelegations(bus);
  recoverHandedMail(store, bootRowsNow().handed, Date.now() + 1);
  expect(mailForTurn(store, room.threadId).map((part) => part.id)).toEqual([row.id]);
});

it("leaves mail handed to a live turn of this process at boot", () => {
  const { store, from, target } = setup();
  const room = store.createGroup("Room", [from.id, target.id]);
  const mailKey = `room-task:reply:${room.threadId}`;
  store.appendMessage(room.threadId, { role: "bot", kind: "text", text: "Room reply", from: { botId: target.id, name: target.name, color: target.color }, comm: { groupId: room.id, withBotId: target.id, withName: target.name, withColor: target.color, peer: "reply", taskId: "room-task", mailKey, state: "done" } });
  const since = Date.now();
  handMail(store, room.threadId, "room-task", "live", "request");
  recoverHandedMail(store, bootRowsNow().handed, since);
  expect(mailForTurn(store, room.threadId)).toEqual([]);
});

it("keeps a delegated reply when the receipt file cannot be written", async () => {
  const { store, from, target, bus } = setup();
  const queued = queueDelegation(bus, from, { toBotId: target.id, message: "work", depth: 0 }, 1);
  drainDelegations(bus, bus, from.threadId, () => {});
  await new Promise((resolve) => setImmediate(resolve));
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const file = join(DATA_DIR, "delegation-receipts.json");
  rmSync(file, { force: true });
  mkdirSync(file);
  expect(() => bindPeerTurn(target.threadId, "target-turn")).not.toThrow();
  expect(() => finishDelegatedTurn(bus, { toBotId: target.id, taskId: queued.id, sourceThreadId: from.threadId, sourceBotId: from.id }, true, "Finished work")).not.toThrow();
  expect(mailForTurn(store, from.threadId)[0].text).toContain("Finished work");
  expect(error).toHaveBeenCalledWith("delegations: could not persist receipts", expect.anything());
  error.mockRestore();
});

it("fails every open receipt targeting a deleted bot", () => {
  const { from, target, bus } = setup();
  const queued = queueDelegation(bus, from, { toBotId: target.id, message: "work", depth: 0 }, 1);
  discardDelegationsFrom(bus, target.id);
  expect(findDelegationReceipt(queued.id!)?.state).toBe("failed");
  expect(findDelegationReceipt(queued.id!)?.result).toBe(`error: delegation to ${target.id} failed — no such bot`);
});

it("retains an open receipt while pruning terminal receipts", () => {
  const { from, target, bus } = setup();
  const queued = queueDelegation(bus, from, { toBotId: target.id, message: "work", depth: 0 }, 1);
  for (let i = 0; i < 105; i++) recordDelegationReceipt({ id: `terminal-${i}`, sourceThreadId: from.threadId, toBotId: target.id, toBotName: target.name, status: "done" });
  _loadPending();
  expect(findDelegationReceipt(queued.id!)?.state).toBe("held");
});

it("repairs a question reply without arming a restart wake", () => {
  const { from, target, bus, wakeSender } = setup();
  const mailKey = `repair:reply:${from.threadId}`;
  recordDelegationReceipt({ id: "repair", sourceThreadId: from.threadId, toBotId: target.id, toBotName: target.name, source: { botId: from.id, threadId: from.threadId, turnId: "source" }, kind: "delegation", state: "finishing", status: "done", result: "Which branch?", publish: [{ threadId: from.threadId, mailKey, row: { role: "bot", kind: "activity", text: "Which branch?", origin: "local", comm: { groupId: "dm", withBotId: target.id, withName: target.name, withColor: target.color, peer: "reply", taskId: "repair", mailKey, wake: true, state: "done" } } }] });
  _loadPending();
  discardOrphanedDelegations(bus);
  discardOrphanedDelegations(bus);
  const rows = bus.store.messagesFor(from.threadId).filter((row) => row.comm?.mailKey === mailKey);
  expect(rows).toHaveLength(1);
  expect(rows[0].comm?.wake).toBeUndefined();
  expect(rows[0].origin).toBeUndefined();
  expect(wakeSender).not.toHaveBeenCalled();
  expect(mailForTurn(bus.store, from.threadId)[0].text).toContain("Which branch?");
});

it.each(["old chat file", "bot list"])("a start whose %s does not read keeps an unposted reply, and a later start posts it once", (what) => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const { store, target } = setup();
  const other = store.createBot();
  const third = store.createBot({}, { seedMessages: false });
  store.flushSaves();
  const finishing = (id: string, threadId: string, botId: string) => {
    const mailKey = `${id}:reply:${threadId}`;
    recordDelegationReceipt({ id, sourceThreadId: threadId, toBotId: target.id, toBotName: target.name, source: { botId, threadId, turnId: "source" }, kind: "delegation", state: "finishing", status: "done", result: "All green", publish: [{ threadId, mailKey, row: { role: "bot", kind: "activity", text: "All green", comm: { groupId: "dm", withBotId: target.id, withName: target.name, withColor: target.color, peer: "reply", taskId: id, mailKey, state: "done" } } }] });
  };
  finishing("reads", other.threadId, other.id);
  finishing("waits", third.threadId, third.id);
  recordDelegationReceipt({ id: "cut-off", sourceThreadId: third.threadId, toBotId: target.id, toBotName: target.name, source: { botId: third.id, threadId: third.threadId, turnId: "source" }, kind: "delegation", state: "running", status: "running" });
  const path = join(DATA_DIR, what === "bot list" ? "bots.json" : `messages-${third.threadId}.json`);
  const whole = what === "bot list" ? readFileSync(path, "utf8") : JSON.stringify([{ id: "first", role: "user", kind: "text", text: "Keep me", at: 1 }]);
  const start = () => {
    const next = new Store(() => ({ instanceId: "claude", model: "fake" }));
    _loadPending();
    discardOrphanedDelegations({ store: next, broadcast: () => {} });
    return (threadId: string) => next.messagesFor(threadId).filter((row) => row.comm?.taskId).map((row) => row.text ?? row.tool?.name);
  };
  writeFileSync(path, whole.slice(0, -5));
  const bad = start();
  expect(bad(other.threadId)).toEqual(what === "bot list" ? [] : ["All green"]);
  expect(findDelegationReceipt("waits")?.state).toBe("finishing");
  expect(findDelegationReceipt("cut-off")?.state).not.toBe("failed");

  writeFileSync(path, whole);
  for (let round = 0; round < 2; round++) {
    const rows = start();
    expect(rows(other.threadId)).toEqual(["All green"]);
    expect(rows(third.threadId).sort()).toEqual(["All green", "interrupted by a restart"]);
  }
  expect(["reads", "waits", "cut-off"].map((id) => findDelegationReceipt(id)?.state)).toEqual(["done", "done", "failed"]);
  error.mockRestore();
});

it("keeps a deleted chat's delegation reply in the receipt and channel only", async () => {
  const { store, from, target, bus, wakeSender } = setup();
  const sourceThreadId = from.threadId;
  const queued = queueDelegation(bus, from, { toBotId: target.id, message: "work", depth: 0 }, 1);
  const run = vi.fn();
  drainDelegations(bus, bus, sourceThreadId, run);
  await new Promise((resolve) => setImmediate(resolve));
  const channel = store.dmGroup(from.id, target.id)!;
  const other = store.createTask(from.id, "Other project")!;
  store.deleteTask(from.id, sourceThreadId);
  finishDelegatedTurn(bus, { taskId: queued.id, toBotId: target.id, sourceThreadId, sourceBotId: from.id, channelId: channel.id }, true, "Completed work");
  expect(findDelegationReceipt(queued.id!)).toMatchObject({ state: "done", result: "Completed work" });
  expect(store.messagesFor(channel.threadId).filter(row => row.text === "Completed work")).toHaveLength(1);
  expect(store.messagesFor(other.threadId)).toHaveLength(0);
  expect(wakeSender).not.toHaveBeenCalled();
  expect(store.taskByThread(from.id, sourceThreadId)).toBeUndefined();
  expect(store.messagesFor(sourceThreadId)).toHaveLength(0);
});

it("publishes running work to a surviving channel after its sender is deleted", async () => {
  const { store, from, target, bus, wakeSender } = setup();
  const queued = queueDelegation(bus, from, { toBotId: target.id, message: "work", depth: 0 }, 1);
  const run = vi.fn();
  drainDelegations(bus, bus, from.threadId, run);
  await new Promise((resolve) => setImmediate(resolve));
  const channel = store.dmGroup(from.id, target.id)!;
  discardDelegationsFrom(bus, from.id);
  store.deleteBot(from.id);
  finishDelegatedTurn(bus, { taskId: queued.id, toBotId: target.id, sourceThreadId: from.threadId, sourceBotId: from.id }, true, "Completed work");
  expect(store.messagesFor(channel.threadId).filter((row) => row.text === "Completed work")).toHaveLength(1);
  expect(findDelegationReceipt(queued.id!)?.state).toBe("done");
  expect(wakeSender).not.toHaveBeenCalled();
});
