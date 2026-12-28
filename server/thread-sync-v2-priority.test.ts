import { Worker } from "node:worker_threads";
import { expect, it, vi } from "vitest";

import { roomOrder } from "../shared/room-order.ts";
import { syncedPage } from "./cold-thread.ts";
import { DATA_DIR } from "./config.ts";
import { replaceThread } from "./message-db.ts";
import { Store, type Message, type StoreChange } from "./store.ts";
import { pc, temp } from "./testing/thread-sync-v2-store-pcs.ts";
import { createThreadSyncV2Store } from "./thread-sync-v2-store.ts";
import { ThreadSyncV2 } from "./thread-sync-v2.ts";

it("reads the selected chat between files of another chat", async () => {
  const folder = temp();
  const other = new ThreadSyncV2({ folder, dataDir: temp(), deviceId: "there", headBytes: 4096 });
  const here = new ThreadSyncV2({ folder, dataDir: temp(), deviceId: "here", headBytes: 4096, staged: true });
  const scope = { botSyncId: "bot", threadId: "large" };
  try {
    await other.commit(scope, Array.from({ length: 30 }, (_, i) => ({
      kind: "row", value: { id: `row-${i}`, role: "user", kind: "text", text: "x".repeat(500), at: i, parentId: null },
    })));
    await other.flush(scope);
    const done: string[] = [];
    await Promise.all(["large", "selected"].map(async threadId => {
      await here.pull({ ...scope, threadId });
      done.push(threadId);
    }));
    expect(done).toEqual(["selected", "large"]);
  } finally {
    await Promise.all([other.close(), here.close()]);
  }
});

async function joining(fetchChat?: (threadId: string) => Promise<void> | undefined, openThread?: () => string) {
  const folder = temp();
  const other = pc(folder, "home");
  await other.call("batch", { count: 205, text: "away" });
  await other.call("flush");
  const store = new Store(() => ({ instanceId: "test", model: "test" }));
  const bot = store.createBot({});
  const target = { botId: bot.id, botSyncId: "bot" };
  const sync = createThreadSyncV2Store({
    store, dataDir: DATA_DIR, deviceId: "here", folder: () => folder, enabled: () => true,
    target: id => store.taskByThread(bot.id, id) ? target : null, bots: () => [target],
    running: () => false, project: message => message, maintenance: () => {}, fetchChat, openThread,
    imported: id => store.followNewestTask(id),
  })!;
  return { store, bot, sync, other, folder };
}

it("keeps a poll from showing the first files while the chat's head is still downloading", async () => {
  let reached!: () => void, release!: () => void;
  const reading = new Promise<void>(done => { reached = done; });
  const ready = new Promise<void>(done => { release = done; });
  const { store, bot, sync } = await joining(id => {
    if (id !== "thread") return;
    reached();
    return ready;
  });
  const frames: string[] = [];
  store.onChange(() => {}, id => { frames.push(id); });
  const pull = sync.poll();
  try {
    await Promise.race([reading, pull]);
    expect(frames).toEqual([]);
    release();
    await pull;
    expect(frames).toEqual([bot.threadId]);
  } finally {
    release();
    await sync.close();
  }
});

it("publishes a local line while another chat is still downloading", async () => {
  let reached!: () => void, release!: () => void;
  const reading = new Promise<void>(done => { reached = done; });
  const ready = new Promise<void>(done => { release = done; });
  const { store, bot, sync } = await joining(id => {
    if (id !== "thread") return;
    reached();
    return ready;
  });
  const own = bot.threadId;
  store.appendMessage(own, { role: "user", kind: "text", text: "from here" });
  const poll = sync.poll();
  try {
    await reading;
    const sent: string[] = [];
    const flush = sync.flush(own).then(result => sent.push(result));
    await sync.pull(own);
    await sync.pull(own);
    expect(sent).toEqual(["written"]);
    expect(store.taskByThread(bot.id, "thread")).toBeUndefined();
    release();
    await Promise.all([poll, flush]);
    expect(store.messagesFor("thread")).toHaveLength(205);
  } finally {
    release();
    await sync.close();
  }
});

it("lands a downloaded line before a turn while another chat still holds the poll", async () => {
  const { store, bot, sync, folder } = await joining();
  const remote = new ThreadSyncV2({ folder, dataDir: temp(), deviceId: "away" });
  const scope = { botSyncId: "bot", threadId: bot.threadId };
  let reached!: () => void, release!: () => void;
  const reading = new Promise<void>(done => { reached = done; });
  const ready = new Promise<void>(done => { release = done; });
  const pull = ThreadSyncV2.prototype.pull;
  const held = vi.spyOn(ThreadSyncV2.prototype, "pull").mockImplementation(async function(this: ThreadSyncV2, task) {
    if (task.threadId === "thread") {
      reached();
      await ready;
    }
    return pull.call(this, task);
  });
  const poll = sync.poll();
  let arrived: Promise<void> | undefined;
  try {
    await Promise.race([reading, poll]);
    await remote.commit(scope, [
      { kind: "row", value: { id: "late", role: "user", kind: "text", text: "one more line", at: Date.now(), parentId: null } },
      { kind: "head", value: "late" },
    ]);
    await remote.flush(scope);
    arrived = sync.downloaded(scope.threadId);
    await sync.letIn(scope.threadId);
    expect(store.activeLeaf(scope.threadId)).toBe("late");
    expect(store.taskByThread(bot.id, "thread")).toBeUndefined();
  } finally {
    release();
    held.mockRestore();
    await Promise.all([poll, arrived]);
    await Promise.all([sync.close(), remote.close()]);
  }
});

it("takes one background download at a time but lets the open chat, a selection and a send through", async () => {
  const { store, bot, sync } = await joining(undefined, () => "open");
  const chats = ["first", "waiting", "selected", "thread", "open"];
  for (const threadId of chats) store.adoptSyncedTask(bot.id, { threadId, title: threadId, createdAt: 1 }, [], null);
  let release!: () => void;
  const ready = new Promise<void>(done => { release = done; });
  const reads = new Set<string>();
  const pull = ThreadSyncV2.prototype.pull;
  const held = vi.spyOn(ThreadSyncV2.prototype, "pull").mockImplementation(async function(this: ThreadSyncV2, task) {
    reads.add(task.threadId);
    if (task.threadId === "first") await ready;
    return pull.call(this, task);
  });
  const downloads = chats.map(id => sync.downloaded(id));
  try {
    await Promise.all([sync.pull("selected"), sync.letIn("thread"), downloads.at(-1)]);
    expect(store.messagesFor("thread")).toHaveLength(205);
    const line = store.appendMessage("thread", { role: "user", kind: "text", text: "from here" });
    expect(line.parentId).toBe(store.messagesFor("thread").at(-2)!.id);
    expect(await sync.settle("thread")).toBe("written");
    expect(reads).toEqual(new Set(["first", "selected", "thread", "open"]));
  } finally {
    release();
    await Promise.all(downloads);
    held.mockRestore();
    await sync.close();
  }
  expect(reads).toContain("waiting");
});

it("reads a named first task before a sibling when both have incoming lines", async () => {
  const { store, bot, sync, folder } = await joining();
  const remote = new ThreadSyncV2({ folder, dataDir: temp(), deviceId: "away" });
  const scope = { botSyncId: "bot", threadId: bot.threadId };
  try {
    await remote.commit(scope, [
      { kind: "row", value: { id: "mine", role: "user", kind: "text", text: "mine", at: Date.now(), parentId: null } },
      { kind: "head", value: "mine" },
    ]);
    await remote.flush(scope);
    await sync.pull(scope.threadId);
    expect(bot.threadId).toBe(scope.threadId);
    expect(store.activeLeaf(bot.threadId)).toBe("mine");
    expect(store.taskByThread(bot.id, "thread")).toBeUndefined();
  } finally {
    await Promise.all([sync.close(), remote.close()]);
  }
});

it.each(["append", "edit", "remove"])("keeps a room %s made while a sync page is in flight", async change => {
  const first: Message = { id: "start", parentId: null, at: 1, role: "user", kind: "text", text: "question" };
  const last: Message = { ...first, id: "end", at: 2, parentId: first.id, text: "reply" };
  const next = change === "edit" ? [first, { ...last, text: "edited" }] : change === "remove" ? [first]
    : [first, last, { ...last, id: "late", at: 3, parentId: last.id, text: "late" }];
  replaceThread("room", [first, last], last.id);
  const { emit } = Worker.prototype;
  const read = vi.spyOn(Worker.prototype, "emit").mockImplementation(function (this: Worker, event: string | symbol, ...args: unknown[]) {
    if (event === "message") {
      read.mockRestore();
      replaceThread("room", next, next.at(-1)!.id);
    }
    return Reflect.apply(emit, this, [event, ...args]) as boolean;
  });
  const page = await syncedPage("room", 200, true);
  expect(page.messages.map(row => row.text)).toEqual(next.map(row => row.text));
});

it("shows the last room page in reply order when a fork crosses its boundary", async () => {
  const rows = Array.from({ length: 202 }, (_, i): Message => ({
    id: `r${i}`, at: i, parentId: i ? `r${i === 2 || i === 3 ? i - 2 : i - 1}` : null, role: "bot", kind: "text", text: String(i),
  }));
  replaceThread("room", rows, "r201");
  const page = await syncedPage("room", 200, true);
  expect(page.messages.map(row => row.id)).toEqual(roomOrder(rows, "r201").slice(-200).map(row => row.id));
  expect(page.hasMore).toBe(true);
});

it.each([2, 5, 205])("shows %i new lines in place unless a whole backlog is waiting", async count => {
  const { store, sync, other } = await joining();
  try {
    await sync.poll();
    await other.call("batch", { count, text: "later" });
    await other.call("flush");
    const frames: string[] = [];
    store.onChange(change => frames.push(change.type), id => { frames.push(id); });
    await sync.pull("thread");
    expect(store.messagesFor("thread").at(-1)?.text).toBe(`later ${count - 1}`);
    if (count === 205) expect(frames).toEqual(["thread"]);
    else expect(frames.filter(type => type === "message")).toHaveLength(count);
  } finally {
    await sync.close();
  }
});

it("updates lines above the last page during a long import", async () => {
  const { store, bot, sync } = await joining();
  try {
    await sync.poll();
    const rows = store.messagesFor(bot.threadId);
    const visible = new Map(rows.map(row => [row.id, row.text]));
    store.onChange(change => {
      if (change.type === "message.patch") visible.set(change.message.id, change.message.text);
    }, async id => {
      for (const row of (await syncedPage(id, 200, false)).messages) visible.set(row.id, row.text);
    });
    const show = store.beginHistory(bot.threadId);
    store.applySyncChanges(bot.id, bot.threadId, rows.map((row, cursor) => ({
      cursor, kind: "row", rowId: row.id, value: { ...row, text: "edited " + row.id }, conflict: false,
    })));
    await show();
    expect(visible.get(rows[0]!.id)).toBe("edited " + rows[0]!.id);
    expect([...visible.values()]).toEqual(store.messagesFor(bot.threadId).map(row => row.text));
  } finally {
    await sync.close();
  }
});

it("a failed window listener cannot interrupt an import or another listener", async () => {
  const store = new Store(() => ({ instanceId: "test", model: "test" }));
  const show = store.beginHistory("chat");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const received = vi.fn();
  store.onChange(() => {}, () => { throw new Error("closed"); });
  store.onChange(() => {}, received);
  try {
    store.emit({ type: "thread", threadId: "chat", activeLeafId: "leaf" }, "chat");
    await show();
    expect(received).toHaveBeenCalledWith("chat");
  } finally { log.mockRestore(); }
});

it("fetches the selected bot's chat before the first poll has found its task", async () => {
  const { store, bot, sync } = await joining();
  try {
    const first = bot.threadId;
    await sync.pull(first);
    expect(bot.threadId).toBe("thread");
    expect(store.messagesFor(bot.threadId).at(-1)?.text).toBe("away 204");
    expect(store.taskByThread(bot.id, first)).toBeUndefined();
  } finally {
    await sync.close();
  }
});

it("shows a whole import once and still delivers every committed row to the server", async () => {
  const { store, bot, sync } = await joining();
  const frames: Array<StoreChange["type"] | string[]> = [];
  let rows = 0;
  store.onChange(change => { if (change.type === "message" && change.imported) rows++; });
  store.onChange(change => frames.push(change.type), threadId => {
    frames.push([threadId, bot.threadId, store.messagesFor(threadId).at(-1)!.text!]);
  });
  try {
    await sync.poll();
    expect(rows).toBe(205);
    expect(frames).toEqual(["thread.deleted", ["thread", "thread", "away 204"]]);
    store.appendMessage("thread", { role: "user", kind: "text", text: "here" });
    expect(frames).toContain("message");
  } finally {
    await sync.close();
  }
});
