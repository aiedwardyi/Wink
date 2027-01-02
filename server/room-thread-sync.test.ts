import type { IncomingMessage, ServerResponse } from "node:http";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { createGroupRoutes } from "./group-routes.ts";
import { closeMessageDb, readMessage, withMessageTransaction } from "./message-db.ts";
import { createRoomThreads } from "./room-thread-sync.ts";
import { turnAddedMessage } from "./turn-reply.ts";
import { Store } from "./store.ts";
import { syncHold } from "./sync-hold.ts";
import { ThreadSyncV2, type SyncChange } from "./thread-sync-v2.ts";
import { createThreadSyncV2Store } from "./thread-sync-v2-store.ts";
import { testHome } from "./testing/test-home.ts";

const OWN = "own-writer";

beforeEach(() => {
  rmSync(join(DATA_DIR, "groups.json"), { force: true });
  rmSync(join(DATA_DIR, "bots.json"), { force: true });
  syncHold.reset();
});

afterEach(() => {
  vi.useRealTimers();
  syncHold.reset();
});

describe("room sends and chat sync", () => {
  it("holds a room send while a peer head for its thread is still downloading", async () => {
    const store = new Store(() => ({ instanceId: "fake", model: "m" }));
    const atlas = store.createBot({ name: "Atlas" }, { seedMessages: false });
    const group = store.createGroup("Plans", [atlas.id]);
    const folder = join(DATA_DIR, "google-drive");
    const head = `threads-v2/room-${group.id}/${group.threadId}/peer-writer/head.json`;
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    syncHold.feed(folder, new Map([[head, [{
      id: "head", name: "head.json", md5Checksum: "a".repeat(32), createdTime: "2026-10-25T00:00:00Z", modifiedTime: "2026-10-25T00:00:00Z", trashed: false,
    }]]]), { profileDeviceId: "local", writerId: OWN, memoryDeviceId: "a".repeat(12) });
    const startGroupTurn = vi.fn(() => ({ id: "message-1" }));
    const routes = createGroupRoutes({
      store, startGroupTurn, groupIsWorking: () => false, resolveReplyTarget: () => undefined, syncSettled: (threadId: string) => syncHold.settle(threadId),
      sendSequencer: { run: (_key: unknown, _print: unknown, work: () => unknown) => work() },
    } as unknown as Parameters<typeof createGroupRoutes>[0]);
    const res = { writeHead: vi.fn(), end: vi.fn() };
    const sent = routes.postMessage(Readable.from([JSON.stringify({ text: "hi" })]) as unknown as IncomingMessage, res as unknown as ServerResponse, ["", group.id] as RegExpMatchArray);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(startGroupTurn).not.toHaveBeenCalled();
    syncHold.release(group.threadId);
    await vi.advanceTimersByTimeAsync(200);
    await sent;
    expect(startGroupTurn).toHaveBeenCalledWith(group.id, "hi", undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined);
    expect(res.writeHead.mock.calls[0][0]).toBe(202);
  });

  it("sends a room message at once when no peer head is pending", async () => {
    const store = new Store(() => ({ instanceId: "fake", model: "m" }));
    const group = store.createGroup("Plans", []);
    const startGroupTurn = vi.fn(() => ({ id: "message-1" }));
    const routes = createGroupRoutes({
      store, startGroupTurn, groupIsWorking: () => false, resolveReplyTarget: () => undefined, syncSettled: (threadId: string) => syncHold.settle(threadId),
      sendSequencer: { run: (_key: unknown, _print: unknown, work: () => unknown) => work() },
    } as unknown as Parameters<typeof createGroupRoutes>[0]);
    const res = { writeHead: vi.fn(), end: vi.fn() };
    await routes.postMessage(Readable.from([JSON.stringify({ text: "hi" })]) as unknown as IncomingMessage, res as unknown as ServerResponse, ["", group.id] as RegExpMatchArray);
    expect(startGroupTurn).toHaveBeenCalledTimes(1);
  });
});

describe("room chats from another PC", () => {
  it("checks for a waiting pin only when a task first arrives", () => {
    const store = new Store(() => ({ instanceId: "fake", model: "m" }));
    const group = store.createGroup("Plans", []);
    const added = vi.fn();
    const rooms = createRoomThreads({ store, botMap: () => ({}), syncId: (id) => id, added });
    const value = { id: "m1", at: 10, role: "bot", kind: "text", text: "Apple" };
    const row = { cursor: 1, kind: "row" as const, rowId: value.id, value, conflict: false };
    rooms.apply(group.id, "red", [row]);
    rooms.apply(group.id, "red", [row]);
    expect(added).toHaveBeenCalledTimes(1);
  });

  it("keeps room tasks and delete callbacks behind the commit and ignores a different DM thread", () => {
    const store = new Store(() => ({ instanceId: "fake", model: "m" }));
    const group = store.createGroup("Plans", []);
    const dm = store.createGroup("Direct", [], true);
    const deleted = vi.fn();
    const rooms = createRoomThreads({ store, botMap: () => ({}), syncId: (id) => id, deleted });
    const row = store.appendMessage(group.threadId, { role: "user", kind: "text", text: "original" });
    const events = vi.fn();
    store.onChange(events);
    const prior = structuredClone(group);
    const incoming = { cursor: 1, kind: "row" as const, rowId: row.id, value: { ...row, text: "changed" }, conflict: false };
    rooms.apply(dm.id, "other", [incoming]);
    expect(readMessage("other", row.id)).toBeUndefined();
    expect(() => withMessageTransaction(() => {
      rooms.apply(group.id, "other", [incoming]);
      rooms.apply(group.id, group.threadId, [{ cursor: 2, kind: "delete", rowId: "", value: null, conflict: false }]);
      throw new Error("abort");
    })).toThrow("abort");
    expect(group).toEqual(prior);
    expect(store.messagesFor(group.threadId)).toEqual([row]);
    expect(readMessage("other", row.id)).toBeUndefined();
    expect(readMessage(group.threadId, row.id)).toEqual(row);
    expect(deleted).not.toHaveBeenCalled();
    expect(events).not.toHaveBeenCalled();
  });

  it("keeps a synced wake hidden and imports its reply once across replay", () => {
    const store = new Store(() => ({ instanceId: "fake", model: "m" }));
    const group = store.createGroup("Marketing", []);
    const rooms = createRoomThreads({ store, botMap: () => ({}), syncId: (id) => id });
    const events: string[] = [];
    store.onChange((change) => {
      if (change.type === "message" && change.imported) events.push(change.message.id);
    });
    const wake = { id: "wake", at: 10, role: "bot", kind: "routine.run", text: "Routine completed.",
      routineRun: { runId: "r", routineId: "routine", routineName: "Check in", status: "completed", wake: true } };
    const reply = { id: "reply", at: 11, role: "bot", kind: "text", text: "Launch confirmed." };
    const apply = (value: typeof wake | typeof reply) => rooms.apply(group.id, group.threadId, [
      { cursor: value.at, kind: "row", rowId: value.id, value, conflict: false },
    ]);
    apply(wake);
    expect(group.unread).toBe(false);
    expect(store.messagesFor(group.threadId)[0].routineRun?.wake).toBe(true);
    expect(turnAddedMessage(store.messagesFor(group.threadId), 0)).toBe(false);
    store.patchGroup(group.id, { unread: true, readAt: 9 });
    apply(reply);
    apply(reply);
    expect(group.unread).toBe(true);
    expect(turnAddedMessage(store.messagesFor(group.threadId), 0)).toBe(true);
    expect(events).toEqual(["wake", "reply"]);
    expect(store.messagesFor(group.threadId).map(m => m.id)).toEqual(["wake", "reply"]);
  });

  it("tells the server when a peer's delete removes the active task", () => {
    const store = new Store(() => ({ instanceId: "fake", model: "m" }));
    const group = store.createGroup("Plans", []);
    const ideas = store.createGroupTask(group.id, "Ideas")!;
    const deleted = vi.fn();
    const rooms = createRoomThreads({ store, botMap: () => ({}), syncId: (botId) => botId, deleted });
    rooms.apply(group.id, ideas.threadId, [{ cursor: 1, kind: "delete", rowId: "", value: null, conflict: false }]);
    expect(store.group(group.id)!.threadId).toBe(group.threadId);
    expect(deleted).toHaveBeenCalledWith(group.id);
  });

  it("sends a task rename through chat sync", () => {
    const store = new Store(() => ({ instanceId: "fake", model: "m" }));
    const group = store.createGroup("Plans", []);
    const task = store.groupTaskByThread(group.id, group.threadId)!;
    const writes: unknown[] = [];
    store.setSyncWriter((threadId, mutations, write) => {
      writes.push([threadId, mutations]);
      write();
    });
    store.renameGroupTask(group.id, group.threadId, "Launch");
    expect(writes).toEqual([[group.threadId, [{ kind: "metadata", value: { title: "Launch", createdAt: task.createdAt } }]]]);
  });

  it.each([["with", 2], ["without", 1]])("sends the end along when another PC's change only moves a line above it, in a page %s it", (_, count) => {
    const store = new Store(() => ({ instanceId: "fake", model: "m" }));
    const group = store.createGroup("Plans", []);
    const rooms = createRoomThreads({ store, botMap: () => ({}), syncId: (id) => id });
    const [, moved, , end] = ["one", "two", "three", "four"].map((text) => store.appendMessage(group.threadId, { role: "user", kind: "text", text }));
    const events: string[][] = [];
    store.onChange((change) => {
      if ("message" in change) events.push([change.type, change.message.text!]);
      if (change.type === "thread") events.push([change.type, change.activeLeafId]);
    });
    const page: SyncChange[] = [
      { cursor: 1, kind: "row", rowId: moved!.id, value: { ...moved, parentId: null }, conflict: false },
      { cursor: 2, kind: "head", rowId: "", value: end!.id, conflict: false },
    ];
    rooms.apply(group.id, group.threadId, page.slice(0, count));
    expect(events).toEqual([["message.patch", "four"], ["message.patch", "two"], ["thread", end!.id]]);
  });

  it("maps the bot on a routine request card", () => {
    const store = new Store(() => ({ instanceId: "fake", model: "m" }));
    const atlas = store.createBot({ name: "Atlas" }, { seedMessages: false });
    const rooms = createRoomThreads({ store, botMap: () => ({ [atlas.id]: "sync-atlas" }), syncId: () => "sync-atlas" });
    const card = { routineRequest: { version: 1, requestId: "r1", botId: atlas.id, threadId: "t1", createdAt: 1 } };
    const message = { id: "m1", role: "bot", kind: "text", text: "", createdAt: 1, card } as unknown as Parameters<typeof rooms.outgoing>[0];
    expect(rooms.outgoing(message).card?.routineRequest?.botId).toBe("sync-atlas");
    expect(rooms.incoming(rooms.outgoing(message)).card?.routineRequest?.botId).toBe(atlas.id);
  });

  it("maps the bots of a question's card, and leaves one this PC does not know", () => {
    const store = new Store(() => ({ instanceId: "fake", model: "m" }));
    const atlas = store.createBot({ name: "Atlas" }, { seedMessages: false });
    const rooms = createRoomThreads({ store, botMap: () => ({ [atlas.id]: "sync-atlas" }), syncId: () => "sync-atlas" });
    const card = (own: string) => ({ seats: [{ botId: own, name: "Atlas" }, { botId: "far", name: "Juno" }], ends: { [own]: "failed" as const }, verdict: { decision: "Go", reason: "Now", agree: ["far", own] } });
    const message = { id: "m1", at: 1, role: "user" as const, kind: "text" as const, text: "Go or wait?", council: card(atlas.id), askedIds: [atlas.id, "far"] };
    expect(rooms.outgoing(message)).toMatchObject({ council: card("sync-atlas"), askedIds: ["sync-atlas", "far"] });
    expect(rooms.incoming(rooms.outgoing(message))).toEqual(message);
  });

  it("keeps what was typed into a room thread after a peer's delete through a restart", async () => {
    const boot = () => {
      const store = new Store(() => ({ instanceId: "fake", model: "m" }));
      const rooms = createRoomThreads({ store, botMap: () => ({}), syncId: (botId) => botId });
      const sync = createThreadSyncV2Store({
        store, dataDir: DATA_DIR, deviceId: "local", folder: () => null, enabled: () => true, target: (threadId) => rooms.target(threadId),
        bots: () => [], running: () => false, project: (message) => message, imported: () => {}, maintenance: () => {}, rooms,
      })!;
      return { store, rooms, sync };
    };
    let pc = boot();
    const group = pc.store.createGroup("Plans", []);
    pc.store.appendMessage(group.threadId, { role: "user", kind: "text", text: "before" });
    pc.rooms.apply(group.id, group.threadId, [{ cursor: 1, kind: "delete", rowId: "", value: { deletedAt: 1 }, conflict: false }]);
    pc.store.appendMessage(group.threadId, { role: "user", kind: "text", text: "after" });
    pc.sync.stop();
    await pc.sync.close();
    closeMessageDb();
    pc = boot();
    expect(pc.store.messagesFor(group.threadId).map((message) => message.text)).toEqual(["after"]);
    pc.sync.stop();
    await pc.sync.close();
  });

  it("never hands on another PC's updates of a group, also when its newest file overtakes an older one", async () => {
    const store = new Store(() => ({ instanceId: "fake", model: "m" }));
    const rooms = createRoomThreads({ store, botMap: () => ({}), syncId: (botId) => botId });
    const group = store.createGroup("Plans", []);
    const { threadId } = group;
    const scope = { botSyncId: `room-${group.id}`, threadId };
    const temp = () => mkdtempSync(join(testHome(), "room-hand-on-"));
    const [folder, remote] = [temp(), temp()];
    const sync = createThreadSyncV2Store({
      store, dataDir: DATA_DIR, deviceId: "local", folder: () => folder, enabled: () => true, target: (id) => rooms.target(id),
      bots: () => [], running: () => false, project: (message) => message, imported: () => {}, maintenance: () => {}, rooms,
    })!;
    const peer = new ThreadSyncV2({ dataDir: temp(), folder: remote, deviceId: "peer" });
    try {
      const { writerId } = await peer.state(scope);
      const dir = (root: string, writer: string) => join(root, "threads-v2", scope.botSyncId, threadId, writer);
      mkdirSync(dir(folder, writerId), { recursive: true });
      let parentId: string | null = null;
      for (const [id, text] of [["one", "first"], ["two", "x".repeat(500_000)]]) {
        await peer.commit(scope, [
          { kind: "row", value: { id, role: "user", kind: "text", text, parentId, at: 2 } },
          { kind: "head", value: id },
        ]);
        parentId = id;
        await peer.flush(scope);
        copyFileSync(join(dir(remote, writerId), "head.json"), join(dir(folder, writerId), "head.json"));
        await sync.pull(threadId);
      }
      expect(readdirSync(dir(remote, writerId)).some((name) => name.startsWith("seg-"))).toBe(true);
      // The file with "one" is still on its way here, which looks like a hole the other PC left.
      expect(store.messagesFor(threadId).map((message) => message.id)).toEqual(["one"]);
      store.appendMessage(threadId, { role: "user", kind: "text", text: "on top" });
      await sync.flush(threadId);
      await sync.pull(threadId);
      expect(existsSync(dir(folder, sync.writerId))).toBe(true);
      expect(readdirSync(dir(folder, sync.writerId)).filter((name) => name.startsWith("from-"))).toEqual([]);
    } finally {
      await peer.close();
      await sync.close();
      closeMessageDb();
    }
  });
});
