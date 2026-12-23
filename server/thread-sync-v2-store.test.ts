import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { setTimeout as delay } from "node:timers/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setSafeTimers } from "vitest/internal/browser";

import { askStates } from "../shared/open-question.ts";
import { settledAsk } from "./ask-user.ts";
import type { BotRecord, Message, TaskRecord } from "./store.ts";
import { DATA_DIR } from "./config.ts";
import { CONFLICT_NOTICE } from "./thread-sync.ts";
import { ThreadSyncV2, type SyncMutation } from "./thread-sync-v2.ts";
import { writeDeviceRecord } from "./device-sync.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import type { LivePacketBatch } from "./thread-sync-v2-store.ts";
import type { Snapshot, TestArgs, TestResult } from "./testing/thread-sync-v2-pc.ts";
import { bootRowsNow, testBootReads } from "./testing/boot-rows.ts";
import { removeTestData, testHome } from "./testing/test-home.ts";

const roots: string[] = [];
const peers: Array<{ close(): Promise<void> }> = [];
const CONFLICT_NOTICE_V2 = "This chat also changed on another PC. Both versions were kept.";
const isConflictNotice = (message: Message) => [CONFLICT_NOTICE, CONFLICT_NOTICE_V2].some((notice) => message.tool?.name === `error: ${notice}`);
const temp = () => {
  const root = mkdtempSync(join(testHome(), "sync-v2-store-"));
  roots.push(root);
  return root;
};

function pc(folder: string, deviceId: string, enabled = true, legacy = false, auto = false, writer?: string) {
  const dataDir = temp();
  const worker = new Worker(new URL("./testing/thread-sync-v2-pc.ts", import.meta.url), {
    workerData: { folder, dataDir, deviceId, enabled, legacy, auto, writer },
    env: { ...process.env, OMB_DATA_DIR: dataDir, OMB_THREAD_SYNC_V2: enabled ? "1" : "0" },
    execArgv: ["--experimental-strip-types"],
  });
  let sequence = 0;
  const pending = new Map<number, { resolve(value: TestResult): void; reject(error: Error): void }>();
  worker.on("message", ({ id, value, error }: { id: number; value: TestResult; error?: string }) => {
    const request = pending.get(id);
    pending.delete(id);
    if (error) request?.reject(new Error(error));
    else request?.resolve(value);
  });
  worker.on("error", (error) => {
    for (const request of pending.values()) request.reject(error instanceof Error ? error : new Error(String(error)));
    pending.clear();
  });
  let gone: Error | undefined;
  const exited = new Promise<void>((resolve) => worker.on("exit", (code) => {
    gone = new Error(`worker exited with code ${code}`);
    for (const request of pending.values()) request.reject(gone);
    pending.clear();
    resolve();
  }));
  function call<T extends TestResult = TestResult>(method: string, args: TestArgs = {}): Promise<T> {
    return new Promise((resolve, reject) => {
      if (gone) return reject(gone);
      const id = ++sequence;
      // SAFETY: Test callers pair each fixture method with its declared response.
      pending.set(id, { resolve: (value) => resolve(value as T), reject });
      worker.postMessage({ id, method, args });
    });
  }
  const peer = {
    call,
    dataDir,
    worker,
    snapshot: () => call<Snapshot>("snapshot"),
    async close() {
      const timer = setTimeout(() => void worker.terminate(), 10_000);
      try {
        await call("close").catch(() => {});
        await exited;
      } finally {
        clearTimeout(timer);
      }
    },
  };
  peers.push(peer);
  return peer;
}

function migrationRow(dataDir: string, threadId: string): { phase: string; error: string | null; eligible: number } {
  const db = new DatabaseSync(join(dataDir, "messages.db"), { readOnly: true });
  try {
    // SAFETY: This projection selects the migration phase, its error, and eligibility.
    const row = db.prepare(`SELECT m.phase AS phase, m.error AS error, s.eligible AS eligible
      FROM sync_v2_migration m JOIN sync_v2_store s ON s.threadId = m.thread WHERE m.thread = ?`).get(threadId) as { phase: string; error: string | null; eligible: number } | undefined;
    if (!row) throw new Error(`missing migration for ${threadId}`);
    return row;
  } finally {
    db.close();
  }
}

function sourceRows(dataDir: string): Array<{ path: string; hash: string | null; done: number }> {
  const db = new DatabaseSync(join(dataDir, "messages.db"), { readOnly: true });
  try {
    // SAFETY: This projection selects path, hash, and done.
    return db.prepare("SELECT path, hash, done FROM sync_v2_sources ORDER BY id").all() as Array<{ path: string; hash: string | null; done: number }>;
  } finally {
    db.close();
  }
}

const LOW = "1a000000-0000-4000-8000-000000000000";
const MID = "5b000000-0000-4000-8000-000000000000";
const HIGH = "fc000000-0000-4000-8000-000000000000";

function isolated(writers: string[]) {
  return writers.map((writer, i) => {
    const folder = temp();
    return { folder, writer, peer: pc(folder, `pc${i}`, true, false, false, writer) };
  });
}

// Separate folders let each PC resolve before the others' resolving heads reach it.
function share(to: Array<{ folder: string }>, from: Array<{ folder: string; writer: string }>): void {
  for (const source of from) {
    const dir = join("threads-v2", "bot", "thread", source.writer);
    if (!existsSync(join(source.folder, dir))) continue;
    for (const target of to) if (target.folder !== source.folder) cpSync(join(source.folder, dir), join(target.folder, dir), { recursive: true });
  }
}

function heads(dataDir: string): Array<{ writer: string; value: string | null }> {
  const db = new DatabaseSync(join(dataDir, "messages.db"), { readOnly: true });
  try {
    // Writer order is the pick an older build makes.
    return db.prepare("SELECT writer, json FROM sync_v2_frontier WHERE kind = 'head' ORDER BY writer DESC, seq DESC").all()
      .map((row) => ({ writer: String(row.writer), value: JSON.parse(String(row.json)).value }));
  } finally {
    db.close();
  }
}

function joinCount(dataDir: string): number {
  const db = new DatabaseSync(join(dataDir, "messages.db"), { readOnly: true });
  try {
    return Number(db.prepare("SELECT COUNT(*) AS n FROM sync_v2_joins").get()!.n);
  } finally {
    db.close();
  }
}

// A kept split puts its notice on top of the main tip.
function tip(snapshot: Snapshot): string | null {
  const leaf = snapshot.rows.find((row) => row.id === snapshot.leaf);
  return leaf && isConflictNotice(leaf) ? leaf.parentId ?? null : snapshot.leaf;
}

function path(snapshot: Snapshot): string[] {
  const ids: string[] = [];
  for (let id = snapshot.leaf; id;) {
    ids.unshift(id);
    id = snapshot.rows.find((row) => row.id === id)?.parentId ?? null;
  }
  return ids;
}

// c pulled only the base row before a typed 50 more.
async function behind() {
  const folder = temp();
  const a = pc(folder, "a", true, false, false, LOW);
  const c = pc(folder, "c", true, false, false, HIGH);
  await a.call("append", { text: "base" });
  await a.call("flush");
  await c.call("pull");
  await a.call("batch", { count: 50 });
  await a.call("flush");
  return { a, c, main: (await a.snapshot()).leaf };
}

function shown(snapshot: Snapshot): string[] {
  return path(snapshot).flatMap((id) => snapshot.rows.find((row) => row.id === id)?.text ?? []);
}

const DAY = 86400_000;

// Both PCs shared the chat in the old format; home moved to this sync alone once the laptop had been off for days.
async function homeMoved([home, laptop]: readonly string[], shared?: (a: ReturnType<typeof pc>) => Promise<void>) {
  const folder = temp();
  const now = Date.now();
  const seen = (deviceId: string, at: number, moved = false) => {
    const record = { deviceId, name: deviceId, host: `${deviceId}.example.com` };
    writeDeviceRecord(folder, moved ? { ...record, chatSync: 2 } : record, at);
  };
  const a = pc(folder, "home", true, false, true, home);
  const c = pc(folder, "laptop", true, false, true, laptop);
  await a.call("append", { text: "base", at: now - 5 * DAY });
  await a.call("append", { text: "answer", role: "bot", at: now - 5 * DAY + 1 });
  await shared?.(a);
  seen("home", now);
  seen("laptop", now);
  await a.call("poll");
  await c.call("poll");
  seen("home", now, true);
  seen("laptop", now - 4 * DAY);
  await a.call("poll");
  await a.call("flush");
  expect((await a.snapshot()).hasSync).toBe(true);
  seen("laptop", now);
  const say = async (peer: typeof a, at: number, turns: string[]) => {
    for (const [i, text] of turns.entries()) {
      await peer.call("append", { text, at: at + 2 * i });
      await peer.call("append", { text: `${text}, answered`, role: "bot", at: at + 2 * i + 1 });
    }
  };
  return {
    folder, a, c,
    home: (...turns: string[]) => say(a, now - 2 * DAY, turns),
    laptop: (...turns: string[]) => say(c, now - DAY / 24, turns),
    /** The laptop's last pass on the old format, then its update. */
    async move() {
      await c.call("poll");
      expect((await c.snapshot()).hasSync).toBe(false);
      seen("laptop", now, true);
      await c.call("restart");
      await c.call("poll");
      await c.call("flush");
      expect((await c.snapshot()).hasSync).toBe(true);
    },
    async settle() {
      for (const peer of [a, c, a, c]) {
        await peer.call("poll");
        await peer.call("flush");
      }
      return [await a.snapshot(), await c.snapshot()];
    },
    /** The laptop moves before home's files are in its folder; home has the laptop's by then and goes on. */
    async moveAhead(...turns: string[]) {
      const files = join(folder, "threads-v2", "bot", "thread", home);
      const later = join(temp(), "later");
      renameSync(files, later);
      await this.move();
      renameSync(later, files);
      await a.call("poll");
      await this.home(...turns);
    },
  };
}

const RAN = ["Webhook fired", "Looking", "Found it", "Run complete"];

// This PC's routine ran in a chat that had shared its title before the run held it.
async function ranHere(folder: string) {
  const { Store } = await import("./store.ts");
  const { createThreadSyncV2Store } = await import("./thread-sync-v2-store.ts");
  const selection = () => ({ instanceId: "test", model: "test" });
  let store = new Store(selection);
  const bot = store.createBot({}, { seedMessages: false });
  const target = { botId: bot.id, botSyncId: "bot" };
  const runs = new Set<string>();
  const open = () => createThreadSyncV2Store({
    store, dataDir: DATA_DIR, bootReads: testBootReads(DATA_DIR), deviceId: "a", folder: () => folder, enabled: () => true,
    target: (id) => !runs.has(id) && store.taskByThread(bot.id, id) ? target : null, bots: () => [target],
    running: () => false, project: (message) => message, imported: () => {}, maintenance: () => {},
  })!;
  let sync = open();
  const { threadId } = store.createTask(bot.id, "Webhook", true)!;
  runs.add(threadId);
  for (const text of RAN) store.appendMessage(threadId, { role: text === RAN[0] ? "user" : "bot", kind: "text", text });
  await sync.flush(threadId);
  return {
    threadId, runs,
    poll: () => sync.poll(),
    ingest: (batch: LivePacketBatch) => sync.ingestLivePackets(batch),
    has: () => Boolean(store.taskByThread(bot.id, threadId)),
    rows: () => store.messagesFor(threadId).map((row) => row.text),
    shown: () => store.activePath(threadId).map((row) => row.text),
    async restart() {
      await sync.close();
      store = new Store(selection);
      sync = open();
    },
    close: () => sync.close(),
  };
}

async function exchange(a: ReturnType<typeof pc>, c: ReturnType<typeof pc>): Promise<void> {
  await c.call("flush");
  await a.call("pull");
  await a.call("flush");
  await c.call("pull");
  await c.call("flush");
  await a.call("pull");
}

beforeEach(() => {
  if (existsSync(DATA_DIR)) removeTestData(DATA_DIR);
});

afterEach(async () => {
  const fakeTimers = vi.isFakeTimers();
  vi.useRealTimers();
  setSafeTimers();
  vi.restoreAllMocks();
  await Promise.all(peers.splice(0).map((peer) => peer.close()));
  await Promise.all(roots.splice(0).map(removeTempDir));
  expect(fakeTimers, "restore real timers in test cleanup").toBe(false);
});

describe("store delta sync", { timeout: 60_000 }, () => {
  it("shows a message a bot left from a group once on the owner's other PC", async () => {
    const { Store } = await import("./store.ts");
    const { createOwnerPosts } = await import("./owner-post.ts");
    const { createThreadSyncV2Store } = await import("./thread-sync-v2-store.ts");
    const folder = temp();
    const store = new Store(() => ({ instanceId: "test", model: "test" }));
    const bot = store.createBot({}, { seedMessages: false });
    const target = { botId: bot.id, botSyncId: "bot" };
    const sync = createThreadSyncV2Store({
      store, dataDir: DATA_DIR, bootReads: testBootReads(DATA_DIR), deviceId: "a", folder: () => folder, enabled: () => true,
      target: id => store.taskByThread(bot.id, id) ? target : null, bots: () => [target],
      running: () => false, project: message => message, imported: () => {}, maintenance: () => {},
    })!;
    try {
      const { threadId } = bot;
      store.appendMessage(threadId, { role: "user", kind: "text", text: "hi" });
      createOwnerPosts({ store, sideThreads: () => new Set(), writing: () => false }).post({ botId: bot.id, group: { id: "g1", name: "Crew" }, text: "It is live." });
      await sync.flush(threadId);
      const b = pc(folder, "b");
      await b.call("poll");
      await b.call("open", { threadId });
      await b.call("poll");
      await b.call("poll");
      const shown = (await b.call<Snapshot>("snapshot", { threadId })).rows.filter((row) => row.kind === "text").map((row) => row.text);
      expect(shown).toEqual(["hi", "Crew: It is live."]);
      await sync.poll();
      expect(store.messagesFor(threadId).filter((row) => row.text?.includes("It is live."))).toHaveLength(2);
    } finally {
      await sync.close();
    }
  });

  it("keeps a message a bot left from a group while the owner's other PC was writing a reply", async () => {
    const { Store } = await import("./store.ts");
    const { createOwnerPosts } = await import("./owner-post.ts");
    const { createThreadSyncV2Store } = await import("./thread-sync-v2-store.ts");
    const folder = temp();
    const store = new Store(() => ({ instanceId: "test", model: "test" }));
    const bot = store.createBot({}, { seedMessages: false });
    const target = { botId: bot.id, botSyncId: "bot" };
    const sync = createThreadSyncV2Store({
      store, dataDir: DATA_DIR, bootReads: testBootReads(DATA_DIR), deviceId: "a", folder: () => folder, enabled: () => true,
      target: id => store.taskByThread(bot.id, id) ? target : null, bots: () => [target],
      running: () => false, project: message => message, imported: () => {}, maintenance: () => {},
    })!;
    try {
      const { threadId } = bot;
      store.appendMessage(threadId, { role: "user", kind: "text", text: "hi" });
      await sync.flush(threadId);
      const b = pc(folder, "b");
      await b.call("poll");
      await b.call("open", { threadId });
      await b.call("pull", { threadId });
      await b.call("live", { value: true });
      await b.call("append", { threadId, text: "question" });
      createOwnerPosts({ store, sideThreads: () => new Set(), writing: () => false }).post({ botId: bot.id, group: { id: "g1", name: "Crew" }, text: "It is live." });
      await sync.flush(threadId);
      await b.call("append", { threadId, role: "bot", text: "answer" });
      await b.call("live", { value: false });
      await b.call("settle", { threadId });
      for (let round = 0; round < 2; round++) {
        await b.call("flush", { threadId });
        await sync.pull(threadId);
        await sync.flush(threadId);
        await b.call("pull", { threadId });
      }
      const snapshot = await b.call<Snapshot>("snapshot", { threadId });
      const there = path(snapshot).map((id) => snapshot.rows.find((row) => row.id === id)!);
      for (const rows of [store.activePath(threadId), there]) {
        expect(rows.filter((row) => row.kind === "text").map((row) => row.text).sort()).toEqual(["Crew: It is live.", "answer", "hi", "question"]);
      }
    } finally {
      await sync.close();
    }
  });

  it("receives a reply to a webhook chat and all six chats started after it", async () => {
    const { Store } = await import("./store.ts");
    const { createThreadSyncV2Store } = await import("./thread-sync-v2-store.ts");
    const folder = temp();
    const store = new Store(() => ({ instanceId: "test", model: "test" }));
    const bot = store.createBot({}, { seedMessages: false });
    const target = { botId: bot.id, botSyncId: "bot" };
    const runs = new Set<string>();
    const sync = createThreadSyncV2Store({
      store, dataDir: DATA_DIR, bootReads: testBootReads(DATA_DIR), deviceId: "a", folder: () => folder, enabled: () => true,
      target: id => !runs.has(id) && store.taskByThread(bot.id, id) ? target : null, bots: () => [target],
      running: () => false, project: message => message, imported: () => {}, maintenance: () => {},
    })!;
    try {
      const { threadId } = store.createTask(bot.id, "Webhook", true)!;
      runs.add(threadId);
      store.appendMessage(threadId, { role: "bot", kind: "text", text: "Run complete" });
      await sync.flush(threadId);
      const b = pc(folder, "b");
      await b.call("poll");
      const copy = await b.call<Snapshot>("snapshot", { threadId });
      expect(copy.tasks).toContainEqual(expect.objectContaining({ threadId, title: "Webhook" }));
      expect(copy.rows).toEqual([]);
      await b.call("open", { threadId });
      await b.call("append", { threadId, text: "Follow up" });
      await b.call("flush", { threadId });
      const chats = ["-first", "new-2", "new-3", "new-4", "new-5", "new-6"];
      for (const id of chats) {
        await b.call("seed", { threadId: id });
        await b.call("append", { threadId: id, text: id });
        await b.call("flush", { threadId: id });
      }
      await expect.soft(sync.poll()).resolves.toBeUndefined();
      expect.soft(chats.flatMap(id => store.messagesFor(id).map(row => row.text))).toEqual(chats);
      expect(store.messagesFor(threadId).map(row => row.text)).toEqual(["Run complete", "Follow up"]);
      await sync.poll();
      expect(store.messagesFor(threadId)).toHaveLength(2);
    } finally { await sync.close(); }
  });

  it.each(["in the folder", "live", "after the run left the list"])("keeps a routine's chat when another PC deletes the empty copy of it (%s)", async (how) => {
    const folder = temp();
    const a = await ranHere(folder);
    try {
      const { threadId } = a;
      const b = pc(folder, "b");
      await b.call("poll");
      const listed = async () => (await b.snapshot()).tasks.some((task) => task.threadId === threadId);
      expect(await listed()).toBe(true);
      await b.call("delete", { threadId });
      if (how === "after the run left the list") a.runs.clear();
      if (how === "live") await a.ingest(await b.call<LivePacketBatch>("packets", { threadId }));
      await b.call("flush", { threadId });
      for (const step of ["arrived", "again", "restarted"]) {
        if (step === "restarted") await a.restart();
        await a.poll();
        expect(a.has(), step).toBe(true);
        expect(a.rows(), step).toEqual(RAN);
        expect(a.shown(), step).toEqual(RAN);
      }
      await b.call("poll");
      expect(await listed()).toBe(false);
    } finally { await a.close(); }
  });

  it.each([1, 2])("keeps a routine's own lines shown when %i other PCs type into the empty copy of it", async (count) => {
    const folder = temp();
    const a = await ranHere(folder);
    try {
      const { threadId } = a;
      const others = Array.from({ length: count }, (_, i) => pc(folder, `other${i}`));
      for (const other of others) await other.call("poll");
      const typed = others.map((_, i) => `Typed on ${i}`);
      for (const [i, other] of others.entries()) await other.call("append", { threadId, text: typed[i] });
      for (const other of others) await other.call("flush", { threadId });
      for (const step of ["arrived", "again", "restarted"]) {
        if (step === "restarted") await a.restart();
        await a.poll();
        expect(a.shown(), step).toEqual(RAN);
        expect(a.rows().sort(), step).toEqual([...RAN, ...typed].sort());
      }
      for (const other of others) {
        await other.call("poll");
        expect((await other.call<Snapshot>("snapshot", { threadId })).rows.map((row) => row.text)).toEqual(expect.arrayContaining(typed));
      }
      await others[0].call("delete", { threadId });
      await others[0].call("flush", { threadId });
      await a.poll();
      expect(a.shown()).toEqual(RAN);
    } finally { await a.close(); }
  });

  it.each(["reply", "repeat"])("keeps a question open when its only %s is on a discarded branch", async kind => {
    const folder = temp();
    const a = pc(folder, "a");
    const card: Message["card"] = { title: "Choose", subtitle: "Deploy?", options: ["Yes", "No"], askUser: true, staysOpen: true };
    const ask = await a.call<Message>("append", { role: "bot", patch: { kind: "options", card } });
    const line = await a.call<Message>("append", { text: kind === "reply" ? "Yes" : "Later" });
    if (kind === "repeat") await a.call("append", { role: "bot", patch: { kind: "options", card } });
    await a.call("branch", { id: line.id, text: "Wait" });
    await a.call("batch", { count: 65 });
    await a.call("patch", { id: ask.id, patch: { card: { ...card, title: "Choose one" } } });
    await a.call("flush");
    const client = "../src/lib/open-question.ts";
    const { askUserStatus }: { askUserStatus(rows: Message[], ask: Message, leaf: string | null): { state: string } } = await import(client);
    const status = ({ rows, leaf }: Snapshot) => askUserStatus(rows, rows.find(row => row.id === ask.id)!, leaf).state;
    const original = await a.snapshot();
    expect(status(original)).toBe("waiting");
    const b = pc(folder, "b");
    await b.call("pull");
    const first = await b.snapshot();
    expect.soft(status(first)).toBe("waiting");
    for (const event of first.events) {
      if ("message" in event && event.message.id === ask.id) {
        expect.soft(event.message.card).not.toHaveProperty("answered");
        expect.soft(event.message.card).not.toHaveProperty("dismissed");
      }
    }
    await b.call("restart");
    const reopened = await b.snapshot();
    expect(status(reopened)).toBe("waiting");
    expect(reopened.disk).toEqual(original.disk);
  });

  it("does not turn an empty pull into a chat at restart and still imports it when it arrives", async () => {
    const { Store } = await import("./store.ts");
    const { createThreadSyncV2Store } = await import("./thread-sync-v2-store.ts");
    const store = new Store(() => ({ instanceId: "test", model: "test" }));
    const bot = store.createBot({}, { seedMessages: false });
    const folder = temp();
    const target = { botId: bot.id, botSyncId: "bot" };
    const boot = () => createThreadSyncV2Store({
      store, dataDir: DATA_DIR, bootReads: testBootReads(DATA_DIR), deviceId: "local", folder: () => folder, enabled: () => true,
      target: () => target, bots: () => [target], running: () => false, project: message => message, imported: () => {}, maintenance: () => {},
    })!;
    const first = boot();
    try {
      await first.pull("thread");
      expect(store.taskByThread(bot.id, "thread")).toBeUndefined();
    } finally { await first.close(); }
    const again = boot();
    try {
      expect(store.taskByThread(bot.id, "thread")).toBeUndefined();
      const remote = pc(folder, "peer");
      await remote.call("append", { text: "arrived" });
      await remote.call("flush");
      await again.pull("thread");
      expect(store.taskByThread(bot.id, "thread")).toBeDefined();
      expect(store.messagesFor("thread").map(row => row.text)).toContain("arrived");
    } finally { await again.close(); }
  });

  it("reads boot state through an index, never a scan of every message", async () => {
    const { Store } = await import("./store.ts");
    const { messageDatabase } = await import("./message-db.ts");
    const { createThreadSyncV2Store } = await import("./thread-sync-v2-store.ts");
    const store = new Store(() => ({ instanceId: "test", model: "test" }));
    const bot = store.createBot({}, { seedMessages: false });
    const prepare = DatabaseSync.prototype.prepare;
    const prepared: string[] = [];
    vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql: string) {
      prepared.push(sql);
      return prepare.call(this, sql);
    });
    await createThreadSyncV2Store({
      store, dataDir: DATA_DIR, bootReads: testBootReads(DATA_DIR), deviceId: "local", folder: () => temp(), enabled: () => true,
      target: () => ({ botId: bot.id, botSyncId: "bot" }), bots: () => [{ botId: bot.id, botSyncId: "bot" }],
      running: () => false, project: (message) => message, imported: () => {}, maintenance: () => {},
    })!.close();
    vi.restoreAllMocks();
    const plans = prepared.filter((sql) => /^\s*SELECT/i.test(sql) && /\bmessages\b/.test(sql))
      .flatMap((sql) => messageDatabase().prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => String(row.detail)));
    expect(plans.filter((detail) => /^SCAN (m|messages)$/.test(detail))).toEqual([]);
  });

  it("flushes without counting the chat's outbox", async () => {
    const { Store } = await import("./store.ts");
    const { createThreadSyncV2Store } = await import("./thread-sync-v2-store.ts");
    const store = new Store(() => ({ instanceId: "test", model: "test" }));
    const bot = store.createBot({}, { seedMessages: false });
    store.adoptSyncedTask(bot.id, { threadId: "thread", title: "Chat", createdAt: 1 }, [], null, true);
    const folder = temp();
    const sync = createThreadSyncV2Store({
      store, dataDir: DATA_DIR, bootReads: testBootReads(DATA_DIR), deviceId: "local", folder: () => folder, enabled: () => true,
      target: () => ({ botId: bot.id, botSyncId: "bot" }), bots: () => [{ botId: bot.id, botSyncId: "bot" }],
      running: () => false, project: (message) => message, imported: () => {}, maintenance: () => {},
    })!;
    const prepare = DatabaseSync.prototype.prepare;
    const prepared: string[] = [];
    try {
      vi.useFakeTimers();
      // A reintroduced waitFor must use this clock to expose its deadline.
      setSafeTimers();
      const flush = ThreadSyncV2.prototype.flush;
      vi.spyOn(ThreadSyncV2.prototype, "flush").mockImplementationOnce(async function (this: ThreadSyncV2, ...args) {
        await vi.advanceTimersByTimeAsync(1_000);
        return flush.apply(this, args);
      });
      store.appendMessage("thread", { role: "user", kind: "text", text: "local" });
      vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql: string) {
        prepared.push(sql);
        return prepare.call(this, sql);
      });
      expect(await sync.flush("thread")).toBe("written");
    } finally {
      vi.restoreAllMocks();
      try {
        await sync.close();
      } finally {
        vi.useRealTimers();
        setSafeTimers();
      }
    }
    expect(prepared.filter((sql) => /COUNT\(\*\)[\s\S]*sync_v2_packets/.test(sql))).toEqual([]);
  });

  it("flushes a task saved at boot as soon as its notice cleanup lands", async () => {
    const { Store } = await import("./store.ts");
    const { createThreadSyncV2Store } = await import("./thread-sync-v2-store.ts");
    const store = new Store(() => ({ instanceId: "test", model: "test" }));
    const bot = store.createBot({}, { seedMessages: false });
    store.adoptSyncedTask(bot.id, { threadId: "thread", title: "Chat", createdAt: 1 }, [], null, true);
    const folder = temp();
    const options = {
      store, dataDir: DATA_DIR, deviceId: "local", folder: () => folder, enabled: () => true,
      target: () => ({ botId: bot.id, botSyncId: "bot" }), bots: () => [{ botId: bot.id, botSyncId: "bot" }],
      running: () => false, project: (message: Message) => message, imported: () => {}, maintenance: () => {},
    };
    const first = createThreadSyncV2Store({ ...options, bootReads: testBootReads(DATA_DIR) })!;
    store.appendMessage("thread", { role: "user", kind: "text", text: "local" });
    expect(await first.flush("thread")).toBe("written");
    await first.close();
    let release!: () => void;
    const rows = new Promise<void>((resolve) => { release = resolve; }).then(() => bootRowsNow([], DATA_DIR));
    const sync = createThreadSyncV2Store({ ...options, bootReads: () => rows })!;
    try {
      store.appendMessage("thread", { role: "user", kind: "text", text: "after restart" });
      const flushed = sync.flush("thread");
      release();
      expect(await flushed).toBe("written");
    } finally {
      await sync.close();
    }
  });

  it("drops a flush still waiting on boot cleanup when the store closes", async () => {
    const { Store } = await import("./store.ts");
    const { createThreadSyncV2Store } = await import("./thread-sync-v2-store.ts");
    const store = new Store(() => ({ instanceId: "test", model: "test" }));
    const bot = store.createBot({}, { seedMessages: false });
    store.adoptSyncedTask(bot.id, { threadId: "thread", title: "Chat", createdAt: 1 }, [], null, true);
    const folder = temp();
    const options = {
      store, dataDir: DATA_DIR, deviceId: "local", folder: () => folder, enabled: () => true,
      target: () => ({ botId: bot.id, botSyncId: "bot" }), bots: () => [{ botId: bot.id, botSyncId: "bot" }],
      running: () => false, project: (message: Message) => message, imported: () => {}, maintenance: () => {},
    };
    const first = createThreadSyncV2Store({ ...options, bootReads: testBootReads(DATA_DIR) })!;
    store.appendMessage("thread", { role: "user", kind: "text", text: "local" });
    expect(await first.flush("thread")).toBe("written");
    await first.close();
    let release!: () => void;
    const rows = new Promise<void>((resolve) => { release = resolve; }).then(() => bootRowsNow([], DATA_DIR));
    const sync = createThreadSyncV2Store({ ...options, bootReads: () => rows })!;
    store.appendMessage("thread", { role: "user", kind: "text", text: "after restart" });
    const flushed = sync.flush("thread");
    const closed = sync.close();
    release();
    expect(await flushed).toBe("skipped");
    await closed;
  });

  it("does not note a pulled head after the folder switches while adoption awaits", async () => {
    const { Store } = await import("./store.ts");
    const { syncHold } = await import("./sync-hold.ts");
    const { createThreadSyncV2Store } = await import("./thread-sync-v2-store.ts");
    const original = temp();
    const replacement = temp();
    const a = pc(original, "a");
    await a.call("append", { text: "remote" });
    await a.call("flush");
    const store = new Store(() => ({ instanceId: "test", model: "test" }));
    const bot = store.createBot({}, { seedMessages: false });
    store.adoptSyncedTask(bot.id, { threadId: "thread", title: "Chat", createdAt: 1 }, [], null, true);
    let folder = original;
    const sync = createThreadSyncV2Store({
      store, dataDir: DATA_DIR, bootReads: testBootReads(DATA_DIR), deviceId: "local", folder: () => folder, enabled: () => true,
      target: () => ({ botId: bot.id, botSyncId: "bot" }), bots: () => [{ botId: bot.id, botSyncId: "bot" }],
      running: () => false, project: (message) => message, imported: () => {}, maintenance: () => {},
    })!;
    const apply = store.applySyncChanges.bind(store);
    let scheduled = false;
    vi.spyOn(store, "applySyncChanges").mockImplementation((...args) => {
      apply(...args);
      if (!scheduled) {
        scheduled = true;
        setImmediate(() => { folder = replacement; });
      }
    });
    const pulled = vi.spyOn(syncHold, "pulled");
    try {
      await sync.pull("thread");
      expect(scheduled).toBe(true);
      expect(folder).toBe(replacement);
      expect(pulled).not.toHaveBeenCalled();
    } finally {
      await sync.close();
      syncHold.reset();
      vi.restoreAllMocks();
    }
  });

  it("prefers main history after a stale PC sees a newer conflict branch first", async () => {
    const main = temp();
    const stale = temp();
    const row = (id: string, parentId: string | null, at: number): Message => ({ id, parentId, at, role: "user", kind: "text", text: id });
    const base = row("base", null, 1);
    const parked = row("parked", "base", 1000);
    const current = row("current", "base", 2);
    for (const folder of [main, stale]) {
      const dir = join(folder, "threads", "bot");
      mkdirSync(dir, { recursive: true });
      const file = { format: "orbit.thread-sync", version: 1, revision: 1, writerDeviceId: "old", updatedAt: 1,
        task: { threadId: "thread", title: "Chat", createdAt: 1 } };
      writeFileSync(join(dir, "thread.json"), JSON.stringify({ ...file, messages: folder === main ? [base, current] : [base], activeLeafId: folder === main ? current.id : base.id }));
      writeFileSync(join(dir, "thread.conflict-old.json"), JSON.stringify({ ...file, messages: [base, parked], activeLeafId: parked.id }));
    }
    const a = pc(main, "a", true, false, true);
    const b = pc(main, "b", true, false, true);
    const c = pc(stale, "c", true, false, true);
    for (const [peer, messages] of [[a, [base, current]], [b, [base, current]], [c, [base]]] as const) {
      await peer.call("seed", { rows: [...messages], leaf: messages.at(-1)!.id });
      await peer.call("poll");
      await peer.call("flush");
    }
    expect((await c.snapshot()).rows.some((message) => message.id === parked.id)).toBe(true);
    cpSync(join(main, "threads-v2"), join(stale, "threads-v2 (1)"), { recursive: true });
    for (const peer of [a, b, c]) {
      await peer.call("poll");
      const snapshot = await peer.snapshot();
      expect(snapshot.leaf).toBe(current.id);
      expect(snapshot.rows.map((message) => message.id).sort()).toEqual(["base", "current", "parked"]);
      expect(snapshot.rows.filter(isConflictNotice)).toHaveLength(0);
      await peer.call("restart");
      await peer.call("poll");
      expect((await peer.snapshot()).leaf).toBe(current.id);
    }
  });

  it("removes a migration notice on restart and reconnects later messages", async () => {
    const a = pc(temp(), "a", true, true);
    await a.call("poll");
    const before = await a.snapshot();
    await a.call("migrationNotice");
    const child = await a.call<Message>("append", { text: "after migration" });
    expect((await a.snapshot()).rows.filter(isConflictNotice)).toHaveLength(1);
    await a.call("restart");
    const after = await a.snapshot();
    expect(after.rows.filter(isConflictNotice)).toHaveLength(0);
    expect(bootRowsNow([], a.dataDir).migration).toEqual([]);
    expect(after.rows.find((row) => row.id === child.id)?.parentId).toBe(before.leaf);
    expect(after.leaf).toBe(child.id);
    expect(after.disk).toEqual(after.rows);
    await a.call("restart");
    expect((await a.snapshot()).rows).toEqual(after.rows);
    await a.call("migrationNotice", { at: 0 });
    await a.call("restart");
    expect((await a.snapshot()).rows.some((message) => message.id === "migration-notice")).toBe(true);
  });

  it("retains an old notice when native edits really conflicted, even after resolution", async () => {
    const folder = temp();
    const a = pc(folder, "a");
    const b = pc(folder, "b");
    const row = await a.call<Message>("append", { text: "base" });
    await a.call("flush");
    await b.call("pull");
    await a.call("patch", { id: row.id, patch: { text: "a" } });
    await b.call("patch", { id: row.id, patch: { text: "b" } });
    await a.call("flush");
    await b.call("pull");
    expect((await b.snapshot()).rows.some((message) => message.tool?.name === `error: ${CONFLICT_NOTICE_V2}`)).toBe(true);
    await b.call("migrationNotice");
    await b.call("patch", { id: row.id, patch: { text: "resolved" } });
    await b.call("restart");
    expect((await b.snapshot()).rows.some((message) => message.id === "migration-notice")).toBe(true);
  });

  it("removes a migration notice when only the branch heads forked", async () => {
    const folder = temp();
    const a = pc(folder, "a");
    const b = pc(folder, "b");
    await a.call("append", { text: "base" });
    await a.call("flush");
    await b.call("pull");
    await a.call("append", { text: "a" });
    await b.call("append", { text: "b" });
    await a.call("flush");
    await b.call("pull");
    await b.call("migrationNotice");
    await b.call("restart");
    expect((await b.snapshot()).rows.some((message) => message.id === "migration-notice")).toBe(false);
  });

  it("heals two current PCs and a stale laptop after simultaneous migration into split roots", async () => {
    const folders = [temp(), temp(), temp()];
    const rows: Message[] = Array.from({ length: 300 }, (_, i) => ({ id: `m${i}`, parentId: i ? `m${i - 1}` : null, at: i, role: "user", kind: "text", text: `row ${i}` }));
    for (const [i, folder] of folders.entries()) {
      const messages = i === 2 ? rows.slice(0, 30) : rows;
      const dir = join(folder, "threads", "bot");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "thread.json"), JSON.stringify({ format: "orbit.thread-sync", version: 1, revision: 1, writerDeviceId: "old", updatedAt: 1,
        task: { threadId: "thread", title: "Chat", createdAt: 1 }, messages, activeLeafId: messages.at(-1)!.id }));
    }
    const all = folders.map((folder, i) => pc(folder, `pc${i}`, true, false, true));
    for (const [i, peer] of all.entries()) {
      const messages = i === 2 ? rows.slice(0, 30) : rows;
      await peer.call("seed", { rows: messages, leaf: messages.at(-1)!.id });
    }
    for (const peer of all) { await peer.call("poll"); await peer.call("flush"); }
    for (const [i, folder] of folders.entries()) {
      for (const [j, source] of folders.entries()) {
        if (i !== j) cpSync(join(source, "threads-v2"), join(folder, `threads-v2 (${j + 1})`), { recursive: true });
      }
    }
    for (const peer of all) {
      await peer.call("poll");
      const after = await peer.snapshot();
      expect(after.rows.map((row) => row.id).sort()).toEqual(rows.map((row) => row.id).sort());
      expect(after.leaf).toBe("m299");
      expect(after.disk).toEqual(after.rows);
      await peer.call("poll");
      await peer.call("poll");
      expect((await peer.snapshot()).headChecks).toBe(after.headChecks);
      await peer.call("restart");
      await peer.call("poll");
      expect((await peer.snapshot()).leaf).toBe("m299");
    }
  });

  it("retries a failed scheduled publication without another local edit", async () => {
    const folder = temp();
    const blocked = join(folder, "threads-v2");
    writeFileSync(blocked, "unavailable");
    const a = pc(folder, "a");
    const b = pc(folder, "b");
    const row = await a.call<Message>("append", { text: "retry me" });
    await delay(3_300);
    unlinkSync(blocked);
    await a.call("poll");
    await vi.waitFor(async () => {
      await b.call("pull");
      expect((await b.snapshot()).rows).toMatchObject([{ id: row.id, text: "retry me" }]);
    }, { timeout: 15_000, interval: 250 });
  });

  it("does not recount migrated history on idle polls", async () => {
    const a = pc(temp(), "a", true, true);
    await a.call("poll");
    await a.call("flush");
    const other = await a.call<TaskRecord>("create");
    await a.call("append", { threadId: other.threadId, text: "other task" });
    await a.call("flush", { threadId: other.threadId });
    await a.call("poll");
    const first = await a.snapshot();
    await a.call("poll");
    await a.call("poll");
    expect((await a.snapshot()).historyScans).toBe(first.historyScans);
  });

  it("polls the most recently opened thread first, once per poll", async () => {
    const a = pc(temp(), "a");
    await a.call("clock");
    for (const threadId of ["a-other", "z-open"]) {
      await a.call("seed", { threadId });
      await a.call("append", { threadId, text: threadId });
      await a.call("flush", { threadId });
    }
    await a.call("open", { threadId: "a-other" });
    await a.call("open", { threadId: "z-open" });
    await a.snapshot();
    for (let round = 0; round < 2; round++) {
      await a.call("poll");
      expect((await a.snapshot()).pulls).toEqual(["z-open", "a-other"]);
    }
  });

  it("checks the active path once per new conflict and keeps one notice", async () => {
    const folder = temp();
    const a = pc(folder, "a");
    const b = pc(folder, "b");
    const row = await a.call<Message>("append", { text: "base" });
    await a.call("flush");
    await b.call("pull");
    await a.call("patch", { id: row.id, patch: { text: "a" } });
    await b.call("patch", { id: row.id, patch: { text: "b" } });
    await a.call("flush");
    await b.call("pull");
    const first = await b.snapshot();
    expect(first.noticeChecks).toBe(1);
    await b.call("poll");
    await b.call("poll");
    expect((await b.snapshot()).noticeChecks).toBe(first.noticeChecks);
    await a.call("patch", { id: row.id, patch: { text: "a again" } });
    await a.call("flush");
    await b.call("pull");
    const second = await b.snapshot();
    expect(second.noticeChecks).toBe(first.noticeChecks + 1);
    expect(second.rows.filter(isConflictNotice)).toHaveLength(1);
    await b.call("restart");
    await b.call("poll");
    expect((await b.snapshot()).noticeChecks).toBe(second.noticeChecks);
  });

  it("adds no notice for an old unsettled mail mark when another PC writes during a turn", async () => {
    const pcs = isolated(["8d000000-0000-4000-8000-000000000000", "ba000000-0000-4000-8000-000000000000", "bf000000-0000-4000-8000-000000000000", "ec000000-0000-4000-8000-000000000000"]);
    const [home, laptop, work, main] = pcs;
    let at = Date.now() - 3_600_000;
    const say = (on: typeof home, text: string, patch?: Partial<Message>) => on.peer.call<Message>("append", { role: "bot", text, at: at += 1_000, patch });
    const comm: NonNullable<Message["comm"]> = { groupId: "dm", withBotId: "wink", withName: "Wink", withColor: "white" };
    const mailComm: NonNullable<Message["comm"]> = { ...comm, peer: "reply", state: "done", mailKey: "mail" };
    const mail = await say(home, "mail", { kind: "activity", comm: mailComm });
    await home.peer.call("flush");
    share([laptop], [home]);
    await laptop.peer.call("pull");
    // Two PCs each mark the mail read, and nothing ever settles it.
    for (const on of [home, laptop]) {
      await on.peer.call("patch", { id: mail.id, patch: { comm: { ...mailComm, read: { state: "read", via: "fold", turnId: on.writer, upto: 4, part: 1, at: at += 1_000 } } } });
      await on.peer.call("flush");
    }
    share(pcs, [home, laptop]);
    for (const on of [home, work, main]) await on.peer.call("pull");
    await say(home, "next row");
    await home.peer.call("flush");
    share([work, main], [home]);
    for (const on of [work, main]) await on.peer.call("pull");
    const before = await main.peer.snapshot();
    expect(before.rows.filter(isConflictNotice)).toHaveLength(1);
    expect(before.rows.filter((row) => path(before).includes(row.id) && isConflictNotice(row))).toHaveLength(0);

    // The chat is used only here; what arrives waits for the turn to end.
    const stream = async () => {
      await main.peer.call("live", { value: false });
      await main.peer.call("flush");
      await main.peer.call("live", { value: true });
      share([home, work], [main]);
      for (const [on, other] of [[home, work], [work, home]]) {
        await on.peer.call("pull");
        await on.peer.call("flush");
        share([other], [on]);
      }
    };
    await main.peer.call("append", { text: "question", at: at += 1_000 });
    await say(main, "tool 1", { kind: "activity", tool: { name: "cmd 1", ok: true } });
    await stream();
    await say(home, "message from Wink", { kind: "activity", tool: { name: "Message from Wink" }, comm: { ...comm, peer: "from" } });
    await home.peer.call("flush");
    // Home moves this row under its own while the turn finishes it here.
    const racing = await say(main, "tool 2", { kind: "activity", tool: { name: "cmd 2" } });
    await stream();
    await main.peer.call("patch", { id: racing.id, patch: { tool: { name: "cmd 2", ok: true } } });
    await stream();
    await say(main, "final reply");
    await main.peer.call("live", { value: false });
    await main.peer.call("flush");
    share([main], [home, work]);
    await main.peer.call("pull");

    const after = await main.peer.snapshot();
    expect(after.memo).toBeGreaterThan(before.memo!);
    expect(path(after).map((id) => after.rows.find((row) => row.id === id)!).filter((row) => !isConflictNotice(row)).map((row) => row.text))
      .toEqual(["mail", "next row", "question", "tool 1", "message from Wink", "tool 2", "final reply"]);
    expect(after.rows.filter(isConflictNotice)).toHaveLength(1);
  });

  it("keeps a checked conflict's memo through migration cleanup and never rescans it on boot", async () => {
    const folder = temp();
    const a = pc(folder, "a");
    const b = pc(folder, "b");
    const row = await a.call<Message>("append", { text: "base" });
    await a.call("flush");
    await b.call("pull");
    await a.call("patch", { id: row.id, patch: { text: "a" } });
    await b.call("patch", { id: row.id, patch: { text: "b" } });
    await a.call("flush");
    await b.call("pull");
    const checked = await b.snapshot();
    expect(checked.memo).toBeGreaterThan(0);
    writeFileSync(join(b.dataDir, "thread-sync-v2-cutover.json"), JSON.stringify({ version: 2, cutoverAt: 1 }));
    for (const _ of [1, 2]) {
      await b.call("restart");
      await b.call("poll");
    }
    const booted = await b.snapshot();
    expect({ conflictScans: booted.conflictScans, memo: booted.memo }).toEqual({ conflictScans: checked.conflictScans, memo: checked.memo });
  });

  it("keeps v1 working until both fresh PCs update, then migrates once", async () => {
    const folder = temp();
    const now = Date.now();
    const record = (deviceId: string) => ({ deviceId, name: deviceId, host: `${deviceId}.example.com` });
    writeDeviceRecord(folder, { ...record("a"), chatSync: 2 }, now);
    writeDeviceRecord(folder, record("b"), now);
    writeDeviceRecord(folder, record("c"), now - 4 * 86400_000);
    const a = pc(folder, "a", true, true, true);
    const b = pc(folder, "b", true, true, true);
    const before = [(await a.snapshot()).rows[0].id, (await b.snapshot()).rows[0].id];
    await a.call("poll");
    await b.call("poll");
    expect((await a.snapshot()).hasSync).toBe(false);
    expect((await b.snapshot()).hasSync).toBe(false);
    const dir = join(folder, "threads", "bot");
    const frozen = readdirSync(dir).sort().map((name) => [name, readFileSync(join(dir, name), "utf8")]);
    writeDeviceRecord(folder, { ...record("b"), chatSync: 2 }, now);
    await a.call("poll");
    await a.call("flush");
    await b.call("poll");
    await b.call("flush");
    await a.call("poll");
    writeDeviceRecord(folder, record("old"), now);
    await a.call("restart");
    await a.call("poll");
    for (const peer of [a, b]) {
      const state = await peer.snapshot();
      expect(state.hasSync).toBe(true);
      const ids = state.rows.filter((row) => row.kind === "text").map((row) => row.id);
      expect(ids.sort()).toEqual(before.sort());
    }
    expect(readdirSync(dir).sort().map((name) => [name, readFileSync(join(dir, name), "utf8")])).toEqual(frozen);
  });

  for (const [order, home, laptop] of [["higher", "8d89407d-0000-4000-8000-000000000000", "8d98ea7a-0000-4000-8000-000000000000"],
    ["lower", "8d98ea7a-0000-4000-8000-000000000000", "8d89407d-0000-4000-8000-000000000000"]]) {
    it(`keeps every PC on the main conversation when a stale PC's writer id sorts ${order}`, async () => {
      const folder = temp();
      const a = pc(folder, "a", true, false, false, home);
      const b = pc(folder, "b");
      const c = pc(folder, "c", true, false, false, laptop);
      await a.call("append", { text: "base" });
      await a.call("flush");
      await c.call("pull");
      await a.call("batch", { count: 50 });
      await a.call("flush");
      const main = (await a.snapshot()).leaf;
      await c.call("batch", { count: 4 });
      const stale = (await c.snapshot()).rows.slice(1);
      await c.call("pull");
      await c.call("flush");
      for (const peer of [a, b]) await peer.call("pull");
      for (const peer of [a, b, c]) {
        const snapshot = await peer.snapshot();
        expect(tip(snapshot)).toBe(main);
        expect(snapshot.rows.filter(isConflictNotice)).toHaveLength(peer === c ? 1 : 0);
        expect(stale.every((row) => snapshot.rows.some((message) => message.id === row.id))).toBe(true);
        await peer.call("restart");
        await peer.call("poll");
        expect(tip(await peer.snapshot())).toBe(main);
      }
      expect(await b.call("head", { id: stale[0].id })).toBe(stale.at(-1)!.id);
    });
  }

  it("joins a stale PC's send and reply onto the main branch on every PC", async () => {
    const { a, c, main } = await behind();
    const typed = await c.call<Message>("append", { text: "typed while stale" });
    const reply = await c.call<Message>("append", { text: "reply", role: "bot" });
    await exchange(a, c);
    for (const peer of [a, c]) {
      const snapshot = await peer.snapshot();
      expect(snapshot.leaf).toBe(reply.id);
      expect(snapshot.rows.find((message) => message.id === typed.id)?.parentId).toBe(main);
      expect(path(snapshot)).toHaveLength(snapshot.rows.length);
      expect(snapshot.rows.filter(isConflictNotice)).toHaveLength(0);
      expect(heads(peer.dataDir).map((head) => head.value)).toEqual([reply.id]);
      await peer.call("restart");
      await peer.call("poll");
      expect(path(await peer.snapshot())).toEqual(path(snapshot));
    }
  });

  for (const scenario of ["duplicate interrupted turn", "duplicate completed turn", "distinct interrupted turn"]) {
    it(`R11 keeps a ${scenario} split below the home final`, async () => {
      const folder = temp();
      const a = pc(folder, "home", true, false, false, LOW);
      const c = pc(folder, "laptop", true, false, false, HIGH);
      const base = await a.call<Message>("append", { text: "base" });
      await a.call("flush");
      await c.call("pull");
      const request = "Check the video KB, slides and comments";
      const sent = await c.call<Message>("append", { text: scenario.startsWith("duplicate") ? request : "Check another video" });
      await c.call("append", { role: "bot", text: "I'll check the video, slides and comments." });
      for (const ok of [false, false, true]) {
        await c.call("append", { role: "bot", patch: { kind: "activity", tool: { name: "Read", ok } } });
      }
      if (scenario === "duplicate completed turn") await c.call("append", { role: "bot", text: "Laptop final" });
      const laptopTip = (await c.snapshot()).leaf;
      await a.call("append", { text: request });
      for (let i = 0; i < 6; i++) await a.call("append", { role: "bot", patch: { kind: "activity", tool: { name: "Read", ok: true } } });
      const final = await a.call<Message>("append", { role: "bot", text: "Home final: checked the video, slides and comments." });
      await a.call("flush");
      await exchange(a, c);
      for (const peer of [a, c]) {
        const snapshot = await peer.snapshot();
        expect(tip(snapshot)).not.toBe(laptopTip);
        expect(tip(snapshot)).toBe(final.id);
        expect(path(snapshot)).not.toContain(sent.id);
        expect(snapshot.rows.find((row) => row.id === sent.id)?.parentId).toBe(base.id);
        expect(snapshot.rows.some((row) => row.id === laptopTip)).toBe(true);
        expect(snapshot.rows.filter(isConflictNotice)).toHaveLength(peer === c ? 1 : 0);
        expect(heads(peer.dataDir).map((head) => head.value)).toEqual([final.id]);
        await peer.call("restart");
        await peer.call("poll");
        expect(tip(await peer.snapshot())).toBe(final.id);
      }
    });
  }

  it("R12 keeps resume state when another PC imports off-path rows", async () => {
    const { a, c, main } = await behind();
    await a.call("continuity");
    const before = (await a.snapshot()).tasks.find((task) => task.threadId === "thread")!;
    await c.call("batch", { count: 4 });
    const stale = (await c.snapshot()).rows.slice(1);
    await exchange(a, c);
    const after = await a.snapshot();
    expect(after.leaf).toBe(main);
    expect(stale.every((row) => after.rows.some((message) => message.id === row.id))).toBe(true);
    expect(after.tasks.find((task) => task.threadId === "thread")).toEqual(before);
    expect((await a.call<BotRecord>("bot")).resumeCursors).toEqual({ test: "cursor" });
    await a.call("restart");
    expect((await a.snapshot()).tasks.find((task) => task.threadId === "thread")).toEqual(before);
  });

  it("R13 joins a short stale send that was not answered elsewhere", async () => {
    const { a, c, main } = await behind();
    const sent = await c.call<Message>("append", { text: "A new request typed while stale" });
    await exchange(a, c);
    for (const peer of [a, c]) {
      const snapshot = await peer.snapshot();
      expect(snapshot.leaf).toBe(sent.id);
      expect(snapshot.rows.find((row) => row.id === sent.id)?.parentId).toBe(main);
      expect(snapshot.rows.filter(isConflictNotice)).toHaveLength(0);
    }
  });

  it("joins completed Claude narration, tools and final without changing output", async () => {
    const { a, c, main } = await behind();
    const sent = await c.call<Message>("append", { text: "A distinct request" });
    const narration = await c.call<Message>("append", { role: "bot", text: "Checking the file", patch: { summarized: true } });
    const tool = await c.call<Message>("append", { role: "bot", patch: { kind: "activity", tool: { name: "Read", ok: true } } });
    const final = await c.call<Message>("append", { role: "bot", text: "Claude final: the file is correct." });
    await exchange(a, c);
    for (const peer of [a, c]) {
      const snapshot = await peer.snapshot();
      expect(snapshot.leaf).toBe(final.id);
      expect(snapshot.rows.find((row) => row.id === sent.id)?.parentId).toBe(main);
      expect(snapshot.rows.filter((row) => [narration.id, tool.id, final.id].includes(row.id))).toEqual([narration, tool, final]);
      expect(snapshot.rows.filter(isConflictNotice)).toHaveLength(0);
    }
  });

  for (const change of ["metadata", "equal head", "equal row", "off-path edit", "active ancestor edit", "active ancestor reparent", "head switch"]) {
    it(`keeps resume state only while the active path stays unchanged (${change})`, async () => {
      const folder = temp();
      const a = pc(folder, "a");
      const b = pc(folder, "b");
      const base = await a.call<Message>("append", { text: "base" });
      const ancestor = await a.call<Message>("append", { text: "active request" });
      const final = await a.call<Message>("append", { role: "bot", text: "active final" });
      await a.call("flush");
      await b.call("pull");
      const side: Message = { id: "side", parentId: base.id, at: Date.now(), role: "user", kind: "text", text: "off path" };
      await b.call("import", { rows: [side] });
      await b.call("continuity");
      const before = (await b.snapshot()).tasks.find((task) => task.threadId === "thread")!;
      if (change === "metadata") {
        await a.call("rename", { title: "Renamed" });
        await a.call("flush");
        await b.call("pull");
      } else if (change === "equal head") await b.call("import", { leaf: final.id });
      else if (change === "equal row") await b.call("import", { rows: [ancestor] });
      else if (change === "off-path edit") await b.call("import", { rows: [{ ...side, text: "edited off path" }], leaf: final.id });
      else if (change === "active ancestor edit") await b.call("import", { rows: [{ ...ancestor, text: "changed context" }] });
      else if (change === "active ancestor reparent") await b.call("import", { rows: [{ ...ancestor, parentId: side.id }] });
      else await b.call("import", { leaf: side.id });
      const after = (await b.snapshot()).tasks.find((task) => task.threadId === "thread")!;
      if (change.startsWith("active ancestor") || change === "head switch") {
        expect(after.resumeCursors).toEqual({});
        expect(after.lastInstanceId).toBeUndefined();
        expect(after.providerSessionBoundId).toBeUndefined();
        expect(after.resumeSeed).toBeUndefined();
        expect((await b.call<BotRecord>("bot")).resumeCursors).toEqual({});
      } else {
        expect(after).toEqual({ ...before, title: change === "metadata" ? "Renamed" : before.title });
        expect((await b.call<BotRecord>("bot")).resumeCursors).toEqual({ test: "cursor" });
      }
    });
  }

  for (const [setup, reason] of [["4 user turns", "4 user turns"], ["outside wake window", "outside wake window"], ["edit of the stale send", "edit or regenerate"],
    ["edit of a row both PCs had", "edit or regenerate"], ["switch back to the stale send", "branch switch"], ["another writer", "another writer"],
    ["edit, switch back, send again", "branch switch"], ["compaction in the stale rows", "compaction"]]) {
    it(`keeps a stale send split with a notice and a log line (${setup})`, async () => {
      const folder = temp();
      const a = pc(folder, "a", true, false, false, LOW);
      const c = pc(folder, "c", true, false, false, HIGH);
      const base = await a.call<Message>("append", { text: "base" });
      await a.call("flush");
      if (setup === "another writer") {
        const b = pc(folder, "b", true, false, false, MID);
        await b.call("pull");
        await b.call("append", { text: "from another PC" });
        await b.call("flush");
      }
      await c.call("pull");
      await a.call("batch", { count: 50 });
      await a.call("flush");
      const main = (await a.snapshot()).leaf;
      if (setup === "4 user turns") await c.call("batch", { count: 4 });
      else if (setup === "outside wake window") await c.call("append", { text: "typed late", at: Date.now() + 11 * 60_000 });
      else if (setup === "edit of a row both PCs had") await c.call("branch", { id: base.id, text: "edited" });
      else if (setup === "compaction in the stale rows") {
        const covered = await c.call<Message>("append", { text: "old work" });
        const kept = await c.call<Message>("append", { text: "recent work" });
        await c.call("compaction", { compaction: {
          v: 1,
          coveredThroughId: covered.id,
          firstKeptId: kept.id,
          contextWindow: 200_000,
          estimatedTokensBefore: 900,
          sourceMessageCount: 1,
          summary: "old work summary",
        } });
      } else {
        const sent = await c.call<Message>("append", { text: "typed while stale" });
        if (setup !== "another writer") await c.call("branch", { id: sent.id, text: "edited" });
        if (setup === "switch back to the stale send" || setup === "edit, switch back, send again") await c.call("head", { id: sent.id });
        if (setup === "edit, switch back, send again") await c.call("append", { text: "sent again" });
      }
      const stale = (await c.snapshot()).rows.slice(1);
      await exchange(a, c);
      for (const peer of [a, c]) {
        const snapshot = await peer.snapshot();
        expect(tip(snapshot)).toBe(main);
        expect(stale.every((row) => snapshot.rows.some((message) => message.id === row.id))).toBe(true);
        expect(snapshot.rows.filter(isConflictNotice)).toHaveLength(peer === c ? 1 : 0);
      }
      expect((await c.snapshot()).logs).toContain(`chat sync v2: kept thread split (${reason})`);
    });
  }

  it("joins a stale send when only the main PC wrote another version at the fork", async () => {
    const { a, c, main } = await behind();
    await a.call("branch", { id: (await a.snapshot()).rows[1].id, text: "edited on main" });
    await a.call("head", { id: main! });
    await a.call("flush");
    const sent = await c.call<Message>("append", { text: "typed while stale" });
    await exchange(a, c);
    for (const peer of [a, c]) {
      const snapshot = await peer.snapshot();
      expect(snapshot.leaf).toBe(sent.id);
      expect(snapshot.rows.find((row) => row.id === sent.id)?.parentId).toBe(main);
      expect(snapshot.rows.filter(isConflictNotice)).toHaveLength(0);
    }
  });

  for (const [length, home, laptop] of [["shorter", ["Home one", "Home two"], ["Laptop one"]], ["longer", ["Home one"], ["Laptop one", "Laptop two", "Laptop three"]]] as const) {
    for (const [first, writers] of [["home", [LOW, HIGH]], ["laptop", [HIGH, LOW]], ["home", [HIGH, LOW]], ["laptop", [LOW, HIGH]], ["laptop, and home saw its files", [LOW, HIGH]]] as const) {
      it(`shows both lines after a late laptop with the ${length} one moves over (${first} first, writer ${writers[1]})`, async () => {
        const pcs = await homeMoved(writers);
        await pcs.laptop(...laptop);
        await pcs.c.call("continuity");
        if (first === "home") {
          await pcs.home(...home);
          await pcs.a.call("flush");
          await pcs.move();
        } else if (first === "laptop") {
          await pcs.move();
          await pcs.home(...home);
        } else {
          await pcs.home(home[0]);
          await pcs.a.call("flush");
          await pcs.moveAhead(...home.slice(1));
        }
        const settled = await pcs.settle();
        const lines = ["base", "answer", ...[...home, ...laptop].flatMap((text) => [text, `${text}, answered`])];
        for (const snapshot of settled) {
          expect(shown(snapshot)).toEqual(lines);
          expect(snapshot.rows).toHaveLength(lines.length);
        }
        expect(settled[1].tasks.find((task) => task.threadId === "thread")?.resumeCursors).toEqual({});
        expect(await pcs.c.call("note")).toBe(`[Chat sync] ${home.length * 2} messages from the other PC arrived before your last reply.`);
        for (const [i, peer] of [pcs.a, pcs.c].entries()) {
          expect(heads(peer.dataDir).map((head) => head.value)).toEqual([settled[i].leaf]);
          await peer.call("restart");
          await peer.call("poll");
        }
        for (const [i, snapshot] of (await pcs.settle()).entries()) {
          expect(shown(snapshot)).toEqual(lines);
          expect(snapshot.outbox).toBe(settled[i].outbox);
        }
      });
    }
  }

  for (const [edit, notices, end] of [["home edits its new line", [0, 0], "Laptop one, answered"], ["the laptop edits its new line", [0, 1], "Home one, answered"],
    ["the laptop edits a line both had", [0, 1], "Home one, answered"], ["the laptop goes on for longer than a join takes", [1, 0], "Laptop four, answered"],
    ["home only looks at an old version", [0, 0], "Laptop one, answered"], ["home only looks at an old version and the laptop goes on for longer than a join takes", [0, 0], "Laptop four, answered"]] as const) {
    for (const first of ["home", "laptop"]) {
      it(`shows a late laptop's line or the notice when ${edit} (${first} first)`, async () => {
        const looks = edit.startsWith("home only looks");
        const pcs = await homeMoved([LOW, HIGH], looks ? async (a) => { await a.call("branch", { id: (await a.snapshot()).rows[0].id, text: "base, edited" }); } : undefined);
        const row = async (peer: typeof pcs.a, text: string) => (await peer.snapshot()).rows.find((message) => message.text === text)!.id;
        const home = async () => {
          if (looks) {
            await pcs.a.call("head", { id: await row(pcs.a, "answer") });
            await pcs.a.call("head", { id: await row(pcs.a, "base, edited") });
            return;
          }
          await pcs.home("Home one");
          if (edit !== "home edits its new line") return;
          await pcs.a.call("branch", { id: await row(pcs.a, "Home one"), text: "Home one, edited" });
          await pcs.a.call("append", { role: "bot", text: "Answer to the edit" });
        };
        if (edit === "the laptop edits a line both had") await pcs.c.call("branch", { id: await row(pcs.c, "base"), text: "base, edited" });
        else await pcs.laptop("Laptop one", ...edit.endsWith("takes") ? ["Laptop two", "Laptop three", "Laptop four"] : []);
        if (edit === "the laptop edits its new line") await pcs.c.call("branch", { id: await row(pcs.c, "Laptop one"), text: "Laptop one, edited" });
        if (first === "home") {
          await home();
          await pcs.a.call("flush");
          await pcs.move();
        } else {
          await pcs.move();
          await home();
        }
        const settled = await pcs.settle();
        const all = new Set(settled.flatMap((snapshot) => snapshot.rows.flatMap((message) => message.text ?? [])));
        for (const [i, snapshot] of settled.entries()) {
          expect(shown(snapshot).at(-1)).toBe(end);
          expect(snapshot.rows.filter(isConflictNotice)).toHaveLength(notices[i]);
          expect(snapshot.rows.flatMap((message) => message.text ?? []).sort()).toEqual([...all].sort());
        }
        for (const peer of [pcs.a, pcs.c]) await peer.call("restart");
        for (const [i, snapshot] of (await pcs.settle()).entries()) {
          expect(shown(snapshot).at(-1)).toBe(end);
          expect(snapshot.rows.filter(isConflictNotice)).toHaveLength(notices[i]);
          expect(snapshot.outbox).toBe(settled[i].outbox);
        }
      });
    }
  }

  for (const last of ["home", "a third PC"]) {
    it(`shows a late laptop's line when home and a third PC have routine lines open (${last} last)`, async () => {
      const pcs = await homeMoved([LOW, HIGH]);
      const third = pc(pcs.folder, "third");
      await third.call("poll");
      await pcs.laptop("Laptop one");
      const routines = last === "home" ? [third, pcs.a] : [pcs.a, third];
      for (const [i, peer] of routines.entries()) await peer.call("append", { text: `Routine ${i}`, role: "bot", at: Date.now() - DAY + i });
      for (const peer of routines) await peer.call("flush");
      await pcs.move();
      for (const peer of [pcs.a, third, pcs.c, pcs.a, third]) {
        await peer.call("poll");
        await peer.call("flush");
      }
      const lines = ["base", "answer", "Routine 0", "Routine 1", "Laptop one", "Laptop one, answered"];
      for (const snapshot of [await third.snapshot(), ...await pcs.settle()]) {
        expect(shown(snapshot)).toEqual(lines);
        expect(snapshot.rows).toHaveLength(lines.length);
      }
    });
  }

  for (const wrote of ["nothing", "nothing, and home edited an old line", "nothing, and it had an old version open"]) {
    it(`shows no notice when a late laptop wrote ${wrote}`, async () => {
      const editBase = async (peer: ReturnType<typeof pc>) => { await peer.call("branch", { id: (await peer.snapshot()).rows[0].id, text: "base, edited" }); };
      const pcs = await homeMoved([LOW, HIGH], wrote.endsWith("open") ? editBase : undefined);
      if (wrote.endsWith("open")) await pcs.c.call("head", { id: (await pcs.c.snapshot()).rows[1].id });
      if (wrote.endsWith("line")) await editBase(pcs.a);
      await pcs.home("Home one");
      await pcs.a.call("flush");
      await pcs.move();
      const outbox = (await pcs.c.snapshot()).outbox;
      await pcs.c.call("restart");
      const settled = await pcs.settle();
      expect(settled.map((snapshot) => shown(snapshot).at(-1))).toEqual(["Home one, answered", "Home one, answered"]);
      expect(settled.flatMap((snapshot) => snapshot.rows.filter(isConflictNotice))).toEqual([]);
      expect(settled[1].outbox).toBe(outbox);
    });
  }

  for (const [setup, home, laptop, pick] of [["edit of the stale send", LOW, HIGH], ["edit of the stale send", HIGH, LOW],
    ["outside wake window", LOW, HIGH], ["outside wake window", HIGH, LOW], ["edit of the stale send", LOW, HIGH, "pick main"]]) {
    it(`keeps the split notice on the active path after a late same-tip head and 60 seconds of polls (${setup}, ${laptop}${pick ? `, ${pick}` : ""})`, async () => {
      const all = isolated([home, laptop]);
      const [a, c] = all;
      for (const item of all) await item.peer.call("clock");
      await a.peer.call("append", { text: "base" });
      await a.peer.call("flush");
      share([c], [a]);
      await c.peer.call("pull");
      await a.peer.call("batch", { count: 20 });
      await a.peer.call("flush");
      const main = (await a.peer.snapshot()).leaf;
      const sent = await c.peer.call<Message>("append", { text: "typed while stale", at: setup === "outside wake window" ? Date.now() + 11 * 60_000 : undefined });
      if (setup === "edit of the stale send") await c.peer.call("branch", { id: sent.id, text: "edited" });
      await c.peer.call("flush");
      share([c], [a]);
      await c.peer.call("pull");
      const noticed = await c.peer.snapshot();
      const notice = noticed.rows.find(isConflictNotice)!;
      expect(notice).toMatchObject({ parentId: main });
      expect(path(noticed)).toContain(notice.id);
      if (pick) expect(await c.peer.call("head", { id: main! })).toBe(notice.id);
      const headPath = join(a.folder, "threads-v2", "bot", "thread", a.writer, "head.json");
      const before = JSON.parse(readFileSync(headPath, "utf8"));
      share([a], [c]);
      await a.peer.call("pull");
      await a.peer.call("flush");
      const after = JSON.parse(readFileSync(headPath, "utf8"));
      expect(after.lastSeq).toBeGreaterThan(before.lastSeq);
      expect(after.versions.filter((version: { kind: string }) => version.kind === "head").at(-1).value).toBe(main);
      share([c], [a]);
      await c.peer.call("pull");
      const raced = await c.peer.snapshot();
      if (setup === "edit of the stale send") {
        expect(raced.leaf).toBe(notice.id);
        expect(path(raced)).toContain(notice.id);
      }
      expect(raced.rows.filter(isConflictNotice)).toHaveLength(1);
      expect(raced.rows.some((row) => row.id === sent.id)).toBe(true);
      for (const item of all) await item.peer.call("start");
      for (let round = 0; round < 2; round++) {
        for (const item of all) await item.peer.call("tick", { at: 30_000 });
        share(all, all);
      }
      await c.peer.call("poll");
      const settled = await c.peer.snapshot();
      expect(settled.leaf).toBe(notice.id);
      expect(path(settled)).toContain(notice.id);
      expect(settled.rows.filter(isConflictNotice)).toHaveLength(1);
      expect((await a.peer.snapshot()).rows.filter(isConflictNotice)).toHaveLength(0);
      expect([...new Set(heads(c.peer.dataDir).map((head) => head.value))]).toEqual([main]);
      await c.peer.call("restart");
      await c.peer.call("poll");
      expect(path(await c.peer.snapshot())).toContain(notice.id);
    });
  }

  it("notes the other PC's messages until a reply after a join and never after a normal pull", async () => {
    const { a, c } = await behind();
    await c.call("append", { text: "typed while stale" });
    await c.call("append", { text: "reply", role: "bot" });
    await exchange(a, c);
    await c.call("restart");
    const next = await c.call<Message>("append", { text: "next turn" });
    await c.call("append", { text: "reply on another branch", role: "bot" });
    await c.call("branch", { id: next.id, text: "retry without a reply" });
    expect(await c.call("note")).toBe("[Chat sync] 50 messages from the other PC arrived before your last reply.");
    expect(await c.call("note")).toBe("[Chat sync] 50 messages from the other PC arrived before your last reply.");
    expect(joinCount(a.dataDir)).toBe(0);
    expect(await a.call("note")).toBeNull();
    expect(joinCount(a.dataDir)).toBe(0);
    await exchange(a, c);
    await a.call("append", { text: "after the join" });
    await a.call("flush");
    await c.call("pull");
    expect(await c.call("note")).toBe("[Chat sync] 50 messages from the other PC arrived before your last reply.");
    await c.call("append", { text: "next reply", role: "bot" });
    expect(await c.call("note")).toBeNull();
    expect(joinCount(c.dataDir)).toBe(0);
    await exchange(a, c);
    await a.call("append", { text: "a normal pull" });
    await a.call("flush");
    await c.call("pull");
    expect(await c.call("note")).toBeNull();
    expect(joinCount(c.dataDir)).toBe(0);
  });

  for (const change of ["a reply from the other PC", "a branch switch"]) {
    it(`drops a join note after ${change}`, async () => {
      const { a, c } = await behind();
      const sent = await c.call<Message>("append", { text: "typed while stale" });
      await c.call("append", { text: "reply", role: "bot" });
      await exchange(a, c);
      if (change === "a reply from the other PC") {
        await a.call("append", { text: "continued on the other PC" });
        await a.call("append", { text: "later reply", role: "bot" });
        await a.call("flush");
        await c.call("pull");
      } else await c.call("branch", { id: sent.id, text: "another version" });
      expect(await c.call("note")).toBeNull();
      expect(joinCount(c.dataDir)).toBe(0);
    });
  }

  for (const outcome of ["a failed turn", "an empty stopped turn"]) {
    it(`keeps a join note after ${outcome} until a reply follows`, async () => {
      const { a, c } = await behind();
      await c.call("append", { text: "typed while stale" });
      await c.call("append", { text: "reply", role: "bot" });
      await exchange(a, c);
      await c.call("append", { text: "next turn" });
      expect(await c.call("note")).toBe("[Chat sync] 50 messages from the other PC arrived before your last reply.");
      if (outcome === "a failed turn") {
        const error = await c.call<Message>("notice");
        await c.call("patch", { id: error.id, patch: { tool: { name: "error: provider unavailable", ok: false } } });
      }
      await c.call("restart");
      expect(await c.call("note")).toBe("[Chat sync] 50 messages from the other PC arrived before your last reply.");
      expect(joinCount(c.dataDir)).toBe(1);
      await c.call("append", { text: "retry replied", role: "bot" });
      expect(await c.call("note")).toBeNull();
      expect(joinCount(c.dataDir)).toBe(0);
    });
  }

  it("converges on one head when the main PC keeps typing during a join", async () => {
    const { a, c } = await behind();
    await c.call("append", { text: "typed while stale" });
    await c.call("append", { text: "reply", role: "bot" });
    await c.call("flush");
    await a.call("pull");
    await a.call("flush");
    await c.call("pull");
    await a.call("append", { text: "typed on main before the join landed" });
    for (let round = 0; round < 4; round++) {
      for (const peer of [a, c]) await peer.call("flush");
      for (const peer of [a, c]) await peer.call("pull");
    }
    const [left, right] = await Promise.all([a.snapshot(), c.snapshot()]);
    expect(right.leaf).toBe(left.leaf);
    for (const [peer, snapshot] of [[a, left], [c, right]] as const) {
      expect(heads(peer.dataDir).map((head) => head.value)).toEqual([snapshot.leaf]);
      expect(snapshot.rows).toHaveLength(54);
      expect(path(snapshot)).toHaveLength(54);
    }
  });

  it("converges a PC that picks by writer id once the resolving head lands", async () => {
    const folder = temp();
    const a = pc(folder, "a", true, false, false, "1a000000-0000-4000-8000-000000000000");
    const b = pc(folder, "b", true, false, false, "5b000000-0000-4000-8000-000000000000");
    const c = pc(folder, "c", true, false, false, "fc000000-0000-4000-8000-000000000000");
    await a.call("append", { text: "base" });
    await a.call("flush");
    await c.call("pull");
    await a.call("batch", { count: 50 });
    await a.call("flush");
    await b.call("pull");
    const main = (await a.snapshot()).leaf;
    await c.call("batch", { count: 4 });
    await c.call("flush");
    await a.call("pull");
    await a.call("flush");
    const outbox = (await b.snapshot()).outbox;
    for (const peer of [b, c]) await peer.call("pull");
    for (const peer of [b, c]) {
      const frontier = heads(peer.dataDir);
      expect(frontier).toHaveLength(1);
      expect(frontier[0].value).toBe(main);
    }
    expect((await b.snapshot()).outbox).toBe(outbox);
  });

  it("applies the main head to the local store after upgrading an already consumed fork", async () => {
    const folder = temp();
    const a = pc(folder, "a", true, false, false, LOW);
    const c = pc(folder, "c", true, false, false, HIGH);
    await a.call("append", { text: "base" });
    await a.call("flush");
    await c.call("pull");
    await a.call("batch", { count: 20 });
    await a.call("flush");
    const main = (await a.snapshot()).leaf;
    await c.call("batch", { count: 4 });
    await c.call("flush");
    const before = await c.snapshot();
    await c.call("consumeForkByWriter");
    expect(heads(c.dataDir)[0].value).toBe(before.leaf);
    const db = new DatabaseSync(join(c.dataDir, "messages.db"), { readOnly: true });
    try {
      await c.call("restart");
      expect((await c.snapshot()).leaf).toBe(before.leaf);
      expect(heads(c.dataDir)).toHaveLength(2);
      await c.call("pull");
      const after = await c.snapshot();
      expect(tip(after)).toBe(main);
      expect(db.prepare("SELECT active_leaf_id FROM thread_state WHERE thread_id = ?").get("thread")?.active_leaf_id).toBe(after.leaf);
      expect(after.disk).toEqual(after.rows);
      expect(after.events.some((event) => event.type === "thread" && event.activeLeafId === main && event.importing)).toBe(true);
      expect(after.outbox).toBe(before.outbox + 1);
      expect(heads(c.dataDir).map((head) => head.value)).toEqual([main]);
      await c.call("restart");
      await c.call("poll");
      expect(tip(await c.snapshot())).toBe(main);
      expect((await c.snapshot()).outbox).toBe(after.outbox);
    } finally {
      db.close();
    }
  });

  it("resolves a later head fork after migrating a live chat with a stale v1 tombstone", async () => {
    const folder = temp();
    const dir = join(folder, "threads", "bot");
    mkdirSync(dir, { recursive: true });
    const base: Message = { id: "base", parentId: null, at: 1, role: "user", kind: "text", text: "base" };
    writeFileSync(join(dir, "thread.json"), JSON.stringify({ format: "orbit.thread-sync", version: 1, revision: 1, writerDeviceId: "old", updatedAt: 1,
      task: { threadId: "thread", title: "Chat", createdAt: 1 }, messages: [base], activeLeafId: base.id }));
    const tombstone = JSON.stringify({ syncedRevision: 1 });
    writeFileSync(join(dir, "thread.deleted.json"), tombstone);
    const a = pc(folder, "a", true, false, true, LOW);
    const c = pc(folder, "c", true, false, true, HIGH);
    for (const peer of [a, c]) {
      await peer.call("seed", { rows: [base], leaf: base.id });
      await peer.call("poll");
      await peer.call("flush");
      expect(migrationRow(peer.dataDir, "thread")).toEqual({ phase: "done", error: null, eligible: 1 });
    }
    await a.call("pull");
    await a.call("batch", { count: 20 });
    await a.call("flush");
    const main = (await a.snapshot()).leaf;
    await c.call("batch", { count: 4 });
    await c.call("flush");
    const before = await c.snapshot();
    const db = new DatabaseSync(join(c.dataDir, "messages.db"), { readOnly: true });
    try {
      expect(db.prepare("SELECT json_extract(json, '$.legacy') AS legacy FROM sync_v2_frontier WHERE kind = 'delete'").get()?.legacy).toBeTruthy();
      expect(db.prepare("SELECT deleted FROM sync_v2_store WHERE threadId = ?").get("thread")?.deleted).toBe(0);
      await c.call("pull");
      expect((await c.snapshot()).outbox).toBe(before.outbox + 1);
      expect(heads(c.dataDir).map((head) => head.value)).toEqual([main]);
    } finally {
      db.close();
    }
    await c.call("flush");
    await a.call("pull");
    for (const peer of [a, c]) {
      const after = await peer.snapshot();
      expect(tip(after)).toBe(main);
      expect(after.rows.filter(isConflictNotice)).toHaveLength(peer === c ? 1 : 0);
      expect(after.disk).toEqual(after.rows);
      await peer.call("restart");
      await peer.call("poll");
      expect(tip(await peer.snapshot())).toBe(main);
      expect((await peer.snapshot()).outbox).toBe(after.outbox);
    }
    expect(readFileSync(join(dir, "thread.deleted.json"), "utf8")).toBe(tombstone);
  });

  it("blocks head resolution for native deletion conflicts and effective deletions", async () => {
    const all = isolated([LOW, MID, HIGH]);
    const [a, b, c] = all;
    await a.peer.call("append", { text: "base" });
    await a.peer.call("flush");
    share(all, [a]);
    for (const item of [b, c]) await item.peer.call("pull");
    await b.peer.call("create");
    await b.peer.call("delete");
    await b.peer.call("flush");
    await a.peer.call("batch", { count: 20 });
    await a.peer.call("flush");
    await c.peer.call("batch", { count: 4 });
    await c.peer.call("flush");
    share([c], [a, b]);
    const before = await c.peer.snapshot();
    await c.peer.call("pull");
    expect((await c.peer.snapshot()).outbox).toBe(before.outbox);
    expect(heads(c.peer.dataDir)).toHaveLength(2);
    expect((await c.peer.snapshot()).tasks.some((task) => task.threadId === "thread")).toBe(true);
    const transport = new ThreadSyncV2({ folder: c.folder, dataDir: c.peer.dataDir, deviceId: "pc2", staged: true });
    try {
      const scope = { botSyncId: "bot", threadId: "thread" };
      expect((await transport.variants(scope, "delete")).some((item) => !item.version.legacy)).toBe(true);
      expect((await transport.state(scope)).deleted).toBe(false);
      await c.peer.call("create");
      await c.peer.call("delete");
      const deleted = await c.peer.snapshot();
      expect((await transport.state(scope)).deleted).toBe(true);
      await c.peer.call("poll");
      const after = await c.peer.snapshot();
      expect(after.outbox).toBe(deleted.outbox);
      expect(after.tasks.some((task) => task.threadId === "thread")).toBe(false);
      expect(after.disk).toEqual([]);
      expect(heads(c.peer.dataDir)).toHaveLength(2);
    } finally {
      await transport.close();
    }
  });

  for (const count of [2, 3]) {
    it(`folds equal heads from ${count} PCs that resolve at once into one head with one more write`, async () => {
      const all = isolated([LOW, MID, HIGH]);
      const [a, , c] = all;
      const resolvers = count === 2 ? [a, c] : all;
      await a.peer.call("append", { text: "base" });
      await a.peer.call("flush");
      share(all, [a]);
      for (const item of all.slice(1)) await item.peer.call("pull");
      await a.peer.call("batch", { count: 2 });
      await a.peer.call("flush");
      const main = (await a.peer.snapshot()).leaf;
      await c.peer.call("append", { text: "row 0", at: 1 });
      await c.peer.call("flush");
      share(resolvers, [a, c]);
      const start = await Promise.all(all.map((item) => item.peer.snapshot()));
      for (const item of resolvers) await item.peer.call("pull");
      for (const item of resolvers) await item.peer.call("flush");
      for (let round = 0; round < 2; round++) {
        share(all, all);
        for (const item of all) await item.peer.call("pull");
        for (const item of all) await item.peer.call("flush");
      }
      share(all, all);
      for (const item of all) await item.peer.call("pull");
      const settled = await Promise.all(all.map((item) => item.peer.snapshot()));
      for (let round = 0; round < 3; round++) {
        for (const item of all) {
          await item.peer.call("poll");
          await item.peer.call("flush");
        }
        share(all, all);
      }
      const after = await Promise.all(all.map((item) => item.peer.snapshot()));
      expect(after.map((snapshot) => snapshot.outbox)).toEqual(settled.map((snapshot) => snapshot.outbox));
      expect(settled.reduce((sum, snapshot, i) => sum + snapshot.outbox - start[i].outbox, 0)).toBe(count + 1);
      for (const [i, item] of all.entries()) {
        expect(tip(after[i])).toBe(main);
        expect(after[i].rows.filter(isConflictNotice)).toHaveLength(item === c ? 1 : 0);
        expect(heads(item.peer.dataDir).map((head) => head.value)).toEqual([main]);
      }
    });
  }

  it("keeps a version picked after both branches when another PC's resolving head arrives late", async () => {
    const all = isolated([LOW, HIGH, MID]);
    const [a, c] = all;
    await a.peer.call("append", { text: "base" });
    await a.peer.call("flush");
    share([c], [a]);
    await c.peer.call("pull");
    await a.peer.call("batch", { count: 2 });
    await a.peer.call("flush");
    const side = await c.peer.call<Message>("append", { text: "side" });
    await c.peer.call("flush");
    share([a, c], [a, c]);
    await a.peer.call("pull");
    await c.peer.call("pull");
    expect(await a.peer.call("head", { id: side.id })).toBe(side.id);
    await c.peer.call("flush");
    share([a], [c]);
    await a.peer.call("pull");
    expect((await a.peer.snapshot()).leaf).toBe(side.id);
    for (let round = 0; round < 3; round++) {
      for (const item of all) {
        await item.peer.call("poll");
        await item.peer.call("flush");
      }
      share(all, all);
    }
    for (const item of all) {
      const snapshot = await item.peer.snapshot();
      expect(snapshot.leaf).toBe(side.id);
      expect(snapshot.rows.filter(isConflictNotice)).toHaveLength(0);
      expect(heads(item.peer.dataDir).map((head) => head.value)).toEqual([side.id]);
    }
  });

  it("keeps a version picked after every resolving head and still follows newer typing deeper first", async () => {
    const folder = temp();
    const a = pc(folder, "a", true, false, false, LOW);
    const c = pc(folder, "c", true, false, false, HIGH);
    await a.call("append", { text: "base" });
    await a.call("flush");
    await c.call("pull");
    await a.call("batch", { count: 20 });
    await a.call("flush");
    const main = (await a.snapshot()).leaf!;
    const side = await c.call<Message>("append", { text: "side", at: 1 });
    await c.call("flush");
    for (let round = 0; round < 2; round++) {
      for (const peer of [a, c]) await peer.call("pull");
      for (const peer of [a, c]) await peer.call("flush");
    }
    expect(heads(a.dataDir).map((head) => head.value)).toEqual([main]);
    await a.call("head", { id: side.id });
    await a.call("flush");
    await c.call("pull");
    expect((await c.snapshot()).leaf).toBe(side.id);
    const reply = await c.call<Message>("append", { text: "on the picked branch" });
    await c.call("flush");
    await a.call("pull");
    expect((await a.snapshot()).leaf).toBe(reply.id);
    await a.call("head", { id: main });
    const longer = await a.call<Message>("append", { text: "longer branch" });
    const shorter = await c.call<Message>("append", { text: "shorter branch" });
    for (const peer of [a, c]) await peer.call("flush");
    for (let round = 0; round < 2; round++) {
      for (const peer of [a, c]) await peer.call("pull");
      for (const peer of [a, c]) await peer.call("flush");
    }
    for (const peer of [a, c]) {
      const snapshot = await peer.snapshot();
      expect(tip(snapshot)).toBe(longer.id);
      expect(snapshot.rows.some((row) => row.id === shorter.id)).toBe(true);
    }
  });

  it("does not publish a page whose cursor write aborts, then imports it once", async () => {
    const folder = temp();
    const b = pc(folder, "b");
    const scope = { botSyncId: "bot", threadId: "thread" };
    const state = async () => {
      const { rows, disk, leaf, tasks, events, outbox } = await b.snapshot();
      const bots: BotRecord[] = JSON.parse(readFileSync(join(b.dataDir, "bots.json"), "utf8"));
      const db = new DatabaseSync(join(b.dataDir, "messages.db"), { readOnly: true });
      try {
        return {
          rows: rows.map((row) => [row.id, row.parentId]), disk: disk.map((row) => [row.id, row.parentId]), leaf,
          tasks, saved: bots[0].tasks, events: events.map((event) => [event.type, event.importing]), outbox,
          sql: db.prepare(`SELECT cursor, title, deleted, active_leaf_id AS leaf FROM sync_v2_store
            LEFT JOIN thread_state ON thread_id = threadId WHERE threadId = ?`).get("thread"),
        };
      } finally {
        db.close();
      }
    };
    await b.call("continuity");
    await b.snapshot();
    const prior = await state();
    const a = new ThreadSyncV2({ folder, dataDir: temp(), deviceId: "a" });
    try {
      await a.commit(scope, [
        { kind: "metadata", value: { title: "Renamed", createdAt: 1 } },
        { kind: "row", value: { id: "p0", parentId: null, role: "user", kind: "text", at: 2, text: "first" } },
        { kind: "head", value: "p0" },
      ]);
      await a.flush(scope);
    } finally {
      await a.close();
    }
    await b.call("rejectCursor");
    try {
      await expect(b.call("pull")).rejects.toThrow("cursor rejected");
      expect.soft(await state()).toEqual(prior);
    } finally {
      await b.call("allowCursor");
    }
    await b.call("pull");
    const retried = await state();
    const task = { threadId: "thread", title: "Renamed", resumeCursors: {} };
    expect.soft(retried).toMatchObject({
      rows: [["p0", null]], disk: [["p0", null]], leaf: "p0", outbox: 0,
      sql: { cursor: 3, title: "Renamed", deleted: 0, leaf: "p0" },
      tasks: expect.arrayContaining([expect.objectContaining(task)]), saved: expect.arrayContaining([expect.objectContaining(task)]),
      events: [["message", true], ["thread", true], ["bot", true]],
    });
    await b.call("pull");
    expect.soft(await state()).toEqual({ ...retried, events: [] });
    await b.call("restart");
    expect(await state()).toEqual({ ...retried, events: [] });
  });

  async function questionPeers(ask: Message, changes: SyncMutation[]) {
    const { Store } = await import("./store.ts");
    const { syncHold } = await import("./sync-hold.ts");
    const { createThreadSyncV2Store } = await import("./thread-sync-v2-store.ts");
    const folder = temp();
    const createStore = () => new Store(() => ({ instanceId: "test", model: "test" }));
    const b = createStore();
    const bot = b.createBot({}, { seedMessages: false });
    const threadId = bot.threadId;
    const target = { botId: bot.id, botSyncId: "bot" };
    const scope = { threadId, botSyncId: target.botSyncId };
    const peer = { folder, dataDir: temp(), deviceId: "a" };
    const a = new ThreadSyncV2(peer);
    try {
      for (let i = 0; i < changes.length; i += 128) await a.commit(scope, changes.slice(i, i + 128));
      await a.flush(scope);
    } finally {
      await a.close();
    }

    let running = false;
    const start = (store: typeof b) => createThreadSyncV2Store({
      store, dataDir: DATA_DIR, bootReads: testBootReads(DATA_DIR), deviceId: "b", folder: () => folder, enabled: () => true,
      target: id => id === threadId ? target : null, bots: () => [target], openThread: () => threadId,
      running: () => running, project: message => message, imported: () => {}, maintenance: () => {},
    })!;
    const sync = start(b);
    b.onChange(event => {
      if (event.type === "message" && event.message.id === ask.id) running = true;
    });
    return { b, threadId, createStore, peer, scope, sync, syncHold, start, resume: () => { running = false; } };
  }

  it("keeps a settled question closed during a long pull and agrees with its peer after restart", async () => {
    const { closeMessageDb, messageDatabase, readMessage } = await import("./message-db.ts");
    const card: Message["card"] = { title: "Choose", subtitle: "Deploy?", options: ["Yes", "No"], askUser: true, staysOpen: true };
    const ask: Message = { id: "q", parentId: null, role: "bot", kind: "options", card, at: 1 };
    const changes: SyncMutation[] = [{ kind: "metadata", value: { title: "Chat", createdAt: 1 } },
      { kind: "row", value: ask }, { kind: "head", value: ask.id }];
    let parentId = ask.id;
    for (let i = 0; i < 64; i++) {
      const id = "tool-" + i;
      changes.push({ kind: "row", value: { id, parentId, at: 2 + i, role: "bot", kind: "activity", tool: { name: "Read" } } },
        { kind: "head", value: id });
      parentId = id;
    }
    changes.push({ kind: "row", value: { ...ask, card: { ...card, answered: "Yes" } } },
      { kind: "row", value: { id: "yes", parentId, at: 70, role: "user", kind: "text", text: "Yes", answersCard: ask.id } },
      { kind: "head", value: "yes" });
    const { b, threadId, createStore, peer, scope, sync: first, syncHold, start, resume } = await questionPeers(ask, changes);
    let sync = first;
    try {
      await sync.pull(threadId);
      const rows = b.messagesFor(threadId);
      const question = rows.find(row => row.id === ask.id)!;
      const state = askStates(rows).get(question)?.state;
      expect.soft(state, "first committed page").toBe("answered");
      expect.soft(messageDatabase().prepare("SELECT seq FROM sync_v2_progress WHERE thread = ?").get(threadId)?.seq).toBe(128);
      if (state === "waiting") b.patchMessage(threadId, ask.id, { card: { ...question.card!, dismissed: true } });
      resume();
      await sync.pull(threadId);
      await sync.pull(threadId);
      await sync.settle(threadId);
      expect(b.messagesFor(threadId).filter(row => row.answersCard === ask.id).map(row => row.text)).toEqual(["Yes"]);
      const reopened = new ThreadSyncV2(peer);
      try {
        await reopened.pull(scope);
        const versions = await reopened.variants(scope, "row", ask.id);
        expect(versions).toHaveLength(1);
        const winner = versions[0].version.value;
        expect.soft(winner, "original PC after receiving the dismissal").toMatchObject({ card: { answered: "Yes" } });
        expect.soft(readMessage(threadId, ask.id), "new PC vs original PC").toEqual(winner);
        await sync.close();
        b.flushSaves();
        closeMessageDb();
        const restored = createStore();
        sync = start(restored);
        await sync.pull(threadId);
        expect.soft(restored.row(threadId, ask.id), "reopened store vs original PC").toEqual(winner);
      } finally {
        await reopened.close();
      }
    } finally {
      await sync.close();
      syncHold.reset();
    }
  });

  it.each(["askedAgain", "plain reply"])("keeps a settled question closed between pages (%s)", async kind => {
    const card: Message["card"] = { title: "Your bot has a question", subtitle: "Deploy?", options: ["Yes", "No"], askUser: true, staysOpen: true };
    const changes: SyncMutation[] = [{ kind: "metadata", value: { title: "Chat", createdAt: 1 } }];
    let parentId: string | null = null;
    const ask: Message = { id: "q", parentId: "tool-59", role: "bot", kind: "options", card, at: 61 };
    for (let i = 0; i < 64; i++) {
      if (i === 60) {
        changes.push({ kind: "row", value: ask }, { kind: "head", value: ask.id });
        parentId = ask.id;
      }
      const id = "tool-" + i;
      changes.push({ kind: "row", value: { id, parentId, at: i < 60 ? i + 1 : i + 2, role: "bot", kind: "activity", tool: { name: "Read" } } },
        { kind: "head", value: id });
      parentId = id;
    }
    if (kind === "askedAgain") {
      const next = { ...ask, id: "q2", parentId, at: 69 };
      changes.push({ kind: "row", value: next }, { kind: "head", value: next.id });
      parentId = next.id;
    }
    changes.push(
      { kind: "row", value: { id: "yes", parentId, at: 70, role: "user", kind: "text", text: "Yes" } },
      { kind: "head", value: "yes" });
    const client = "../src/lib/open-question.ts";
    const { canAnswerCard }: { canAnswerCard(rows: readonly Message[], id: string): boolean } = await import(client);
    const original = changes.flatMap(change => change.kind === "row" ? [change.value] : []);
    expect(askStates(original).get(ask)?.state).toBe(kind === "askedAgain" ? "askedAgain" : "answered");
    expect(canAnswerCard(original, ask.id)).toBe(false);
    expect(settledAsk(original, ask.id)).not.toBeNull();
    const { b, threadId, sync, syncHold, resume } = await questionPeers(ask, changes);
    try {
      await sync.pull(threadId);
      const rows = b.messagesFor(threadId);
      const published = rows.find(row => row.id === ask.id);
      if (published) {
        expect.soft(askStates(rows).get(published)?.state, "first published state").not.toBe("waiting");
        expect.soft(canAnswerCard(rows, ask.id), "client still offers the choices").toBe(false);
        expect.soft(settledAsk(rows, ask.id), "can still take a stale tap").not.toBeNull();
      }
      resume();
      await sync.pull(threadId);
      await sync.settle(threadId);
      const final = b.messagesFor(threadId);
      expect(final).toEqual(original);
      expect(askStates(final).get(final.find(row => row.id === ask.id)!)?.state).toBe(kind === "askedAgain" ? "askedAgain" : "answered");
      expect(final.filter(row => row.text === "Yes")).toHaveLength(1);
    } finally {
      await sync.close();
      syncHold.reset();
    }
  });

  it.each([
    { settlement: "answer", before: 50, gap: 70 },
    { settlement: "dismissal", before: 0, gap: 64 },
    { settlement: "dismissal", before: 63, gap: 135 },
    { settlement: "plain reply", before: 0, gap: 135 },
  ])("keeps a question closed through $gap messages before its $settlement", async ({ settlement, before, gap }) => {
    const folder = temp();
    const a = pc(folder, "a");
    if (before) await a.call("batch", { count: before });
    if (before === 63) await a.call("rename", { title: "Renamed" });
    const card: Message["card"] = { title: "Choose", subtitle: "Ship now?", options: ["Yes", "No"], askUser: true, staysOpen: true };
    const ask = await a.call<Message>("append", { role: "bot", patch: { kind: "options", card } });
    await a.call("batch", { count: gap });
    if (settlement === "dismissal") {
      await a.call("patch", { id: ask.id, patch: { card: { ...card, dismissed: true } } });
    } else if (settlement === "answer") {
      await a.call("patch", { id: ask.id, patch: { card: { ...card, answered: "Yes" } } });
      await a.call("append", { text: "Yes", patch: { answersCard: ask.id } });
    } else {
      await a.call("append", { text: "Yes" });
    }
    await a.call("flush");

    const b = pc(folder, "b");
    await b.call("open");
    await b.call("pull");
    const first = await b.snapshot();
    const added = first.events.flatMap(event => event.type === "message" ? [event.message] : []);
    expect(added.filter(({ card }) => card?.askUser && !card.answered && !card.dismissed).map(row => row.id)).toEqual([]);
    const { rows } = await a.snapshot();
    if (before === 63) {
      const db = new DatabaseSync(join(b.dataDir, "messages.db"), { readOnly: true });
      try {
        expect(db.prepare("SELECT MIN(cursor) AS first FROM sync_v2_changes WHERE row_id = ?").get(ask.id)?.first).toBe(129);
      } finally { db.close(); }
    }
    expect(added.map(row => row.id)).toEqual(rows.map(row => row.id));
    expect(first.disk).toEqual(rows);
    expect(first.rows).toEqual(rows);
    await b.call("restart");
    expect((await b.snapshot()).rows).toEqual(rows);
  });

  it("publishes old questions already settled across first pull pages", async () => {
    const folder = temp();
    const a = pc(folder, "a");
    const ids: string[] = [];
    for (let i = 0; i < 104; i++) {
      const card: Message["card"] = { title: "Choose", subtitle: `Question ${i}`, options: ["Yes", "No"], askUser: true, staysOpen: true };
      const ask = await a.call<Message>("append", { role: "bot", patch: { kind: "options", card } });
      ids.push(ask.id);
      if (i >= 102) continue;
      if (i % 2) {
        await a.call("patch", { id: ask.id, patch: { card: { ...card, dismissed: true } } });
      } else {
        await a.call("patch", { id: ask.id, patch: { card: { ...card, answered: "Yes" } } });
        const reply = await a.call<Message>("append", { text: "Yes", patch: { answersCard: ask.id } });
        ids.push(reply.id);
      }
    }
    await a.call("flush");
    const b = pc(folder, "b");
    await b.call("open");
    await b.call("pull");
    const first = await b.snapshot();
    const added = first.events.flatMap(event => event.type === "message" ? [event.message] : []);
    expect(added.map(row => row.id)).toEqual(ids);
    expect(added.filter(({ card }) => card?.askUser && !card.answered && !card.dismissed).map(row => row.id)).toEqual(ids.slice(-2));
    await b.call("pull");
    const replay = await b.snapshot();
    expect(replay.events).toEqual([]);
    await b.call("restart");
    for (const state of [first, replay, await b.snapshot()]) {
      expect(state.rows.map(row => row.id)).toEqual(ids);
      expect(state.disk).toEqual(state.rows);
    }
  });

  it("leaves a page and its hold alone when the target or cursor changes during pull", async () => {
    const { Store } = await import("./store.ts");
    const { messageDatabase } = await import("./message-db.ts");
    const { syncHold } = await import("./sync-hold.ts");
    const { createThreadSyncV2Store } = await import("./thread-sync-v2-store.ts");
    const folder = temp();
    const store = new Store(() => ({ instanceId: "test", model: "test" }));
    const bot = store.createBot({}, { seedMessages: false });
    const threadId = bot.threadId;
    const target = { botId: bot.id, botSyncId: "bot" };
    const a = pc(folder, "peer");
    await a.call("seed", { threadId });
    await a.call("append", { threadId, text: "incoming" });
    await a.call("flush", { threadId });
    let present = true;
    const imported = vi.fn();
    const sync = createThreadSyncV2Store({
      store, dataDir: DATA_DIR, bootReads: testBootReads(DATA_DIR), deviceId: "local", folder: () => folder, enabled: () => true,
      target: (id) => present && id === threadId ? target : null, bots: () => [target],
      running: () => false, project: (message) => message, imported, maintenance: () => {},
    })!;
    const db = messageDatabase();
    const cursor = () => db.prepare("SELECT cursor FROM sync_v2_store WHERE threadId = ?").get(threadId)?.cursor;
    const set = (value: number) => db.prepare("UPDATE sync_v2_store SET cursor = ? WHERE threadId = ?").run(value, threadId);
    const pulled = vi.spyOn(syncHold, "pulled");
    const events = vi.fn();
    store.onChange(events);
    const pull = ThreadSyncV2.prototype.pull;
    try {
      vi.spyOn(ThreadSyncV2.prototype, "pull").mockImplementationOnce(async function (this: ThreadSyncV2, scope) {
        const result = await pull.call(this, scope);
        present = false;
        return result;
      }).mockImplementationOnce(async function (this: ThreadSyncV2, scope) {
        const result = await pull.call(this, scope);
        set(99);
        return result;
      });
      await expect(sync.pull(threadId)).rejects.toThrow("target changed");
      expect(cursor()).toBe(0);
      present = true;
      await expect(sync.pull(threadId)).rejects.toThrow("cursor changed");
      expect(cursor()).toBe(99);
      expect(store.messagesFor(threadId)).toEqual([]);
      expect(events).not.toHaveBeenCalled();
      expect(pulled).not.toHaveBeenCalled();
      expect(imported).not.toHaveBeenCalled();
      set(0);
      await sync.pull(threadId);
      expect(store.messagesFor(threadId).map((row) => row.text)).toEqual(["incoming"]);
      expect(imported).toHaveBeenCalledOnce();
      expect(pulled).toHaveBeenCalledOnce();
    } finally {
      await sync.close();
      syncHold.reset();
    }
  });

  it("adopts local edits on two PCs, emits events, invalidates cursors and suppresses echo", async () => {
    const folder = temp();
    const a = pc(folder, "a");
    const b = pc(folder, "b");
    const row = await a.call<Message>("append", { role: "bot", text: "first", patch: { engine: "grokAgent" } });
    await a.call("flush");
    await b.call("cursor");
    await b.call("pull");
    const first = await b.snapshot();
    expect(first.rows).toMatchObject([{ id: row.id, text: "first", engine: "grokAgent" }]);
    expect(first.events).toContainEqual(expect.objectContaining({ type: "message", imported: true, importing: true }));
    expect(first.tasks.find((task) => task.threadId === "thread")?.resumeCursors).toEqual({});
    expect(first.outbox).toBe(0);
    await a.call("patch", { id: row.id, patch: { text: "edited" } });
    await a.call("rename", { title: "Renamed" });
    await a.call("flush");
    await b.call("pull");
    const second = await b.snapshot();
    expect(second.rows[0]).toMatchObject({ text: "edited", engine: "grokAgent" });
    expect(second.events).toContainEqual(expect.objectContaining({ type: "message.patch", imported: true, importing: true }));
    expect(second.tasks.find((task) => task.threadId === "thread")?.title).toBe("Renamed");
    expect(second.outbox).toBe(0);
    await b.call("pull");
    expect((await b.snapshot()).events).toEqual([]);
  });

  it("defers flush while a turn is running", async () => {
    const folder = temp();
    const a = pc(folder, "a");
    await a.call("append", { text: "stream" });
    await a.call("live", { value: true });
    expect(await a.call("flush")).toBe("running");
    expect(existsSync(join(folder, "threads-v2"))).toBe(false);
    await a.call("live", { value: false });
    expect(await a.call("flush")).toBe("written");
  });

  it("coalesces writes on the three-second timer and retries after a running turn", async () => {
    const folder = temp();
    const a = pc(folder, "a");
    const b = pc(folder, "b");
    const row = await a.call<Message>("append", { text: "first" });
    await a.call("patch", { id: row.id, patch: { text: "latest" } });
    await a.call("live", { value: true });
    await delay(3_300);
    expect(existsSync(join(folder, "threads-v2"))).toBe(false);
    await a.call("live", { value: false });
    await vi.waitFor(async () => {
      await b.call("pull");
      expect((await b.snapshot()).rows[0]?.text).toBe("latest");
    }, { timeout: 15_000, interval: 250 });
  });

  it("publishes a settled turn at once instead of on the three-second timer", async () => {
    const folder = temp();
    const a = pc(folder, "a");
    const b = pc(folder, "b");
    await a.call("live", { value: true });
    await a.call("append", { role: "bot", text: "reply" });
    await a.call("live", { value: false });
    expect(await a.call("settle")).toBe("written");
    const writers = join(folder, "threads-v2", "bot", "thread");
    expect(readdirSync(writers).filter((writer) => existsSync(join(writers, writer, "head.json")))).toHaveLength(1);
    await b.call("pull");
    expect((await b.snapshot()).rows.map((row) => row.text)).toEqual(["reply"]);
  });

  it("bounds worker publication to the versions captured while idle", async () => {
    const folder = temp();
    const a = new ThreadSyncV2({ folder, dataDir: temp(), deviceId: "a" });
    const b = new ThreadSyncV2({ folder, dataDir: temp(), deviceId: "b" });
    const scope = { botSyncId: "bot", threadId: "thread" };
    const row: Message = { id: "row", role: "user", kind: "text", at: 1, text: "idle" };
    try {
      await a.commit(scope, [{ kind: "row", value: row }]);
      const idle = await a.state(scope);
      await a.commit(scope, [{ kind: "row", value: { ...row, text: "streaming" } }]);
      await a.flush(scope, undefined, idle.seen[idle.writerId]);
      await b.pull(scope);
      expect((await b.scan("thread")).messages[0].text).toBe("idle");
      await a.flush(scope);
      await b.pull(scope);
      expect((await b.scan("thread")).messages[0].text).toBe("streaming");
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  });

  it("stages an in-flight pull without clobbering a turn that starts during worker I/O", async () => {
    const folder = temp();
    const a = pc(folder, "a");
    const b = pc(folder, "b");
    const row = await a.call<Message>("append", { text: "base" });
    await a.call("flush");
    await b.call("pull");
    await a.call("patch", { id: row.id, patch: { text: "remote edit" } });
    await a.call("flush");
    await b.call("race");
    await b.call("pull");
    await b.call("patch", { id: row.id, patch: { text: "streaming" } });
    const during = await b.snapshot();
    expect(during.pending).toBeGreaterThan(0);
    expect(during.rows[0].text).toBe("streaming");
    expect(during.disk[0].text).toBe("streaming");
    await b.call("live", { value: false });
    await b.call("pull");
    expect((await b.snapshot()).rows.some(isConflictNotice)).toBe(true);
  });

  it("keeps notice filtering, lifted parents and picture publication", async () => {
    const folder = temp();
    const a = pc(folder, "a");
    const b = pc(folder, "b");
    const first = await a.call<Message>("append", { text: "parent" });
    await a.call("notice");
    const row = await a.call<Message>("picture");
    await a.call("flush");
    await b.call("pull");
    const remote = await b.snapshot();
    expect(remote.rows).toHaveLength(2);
    expect(remote.rows[1]).toMatchObject({ id: row.id, parentId: first.id, image: "test.png", shown: true });
    expect(remote.rows[1].png).toBeUndefined();
    expect(remote.rows[1].mime).toBeUndefined();
    expect((await a.snapshot()).rows.at(-1)?.png).toBe("pixels");
    expect(readFileSync(join(folder, "pictures", "test.png"), "utf8")).toBe("picture-bytes");
  });

  it("rolls back the local row when the outbox transaction fails", async () => {
    const a = pc(temp(), "a");
    await a.call("fail");
    await expect(a.call("append", { text: "must roll back" })).rejects.toThrow("outbox rejected");
    const state = await a.snapshot();
    expect(state.disk).toEqual([]);
    expect(state.outbox).toBe(0);
  });

  it("rolls back metadata and deletion with a rejected outbox", async () => {
    const a = pc(temp(), "a");
    await a.call("append", { text: "keep" });
    await a.call("create");
    await a.call("fail");
    await expect(a.call("rename", { title: "Rejected" })).rejects.toThrow("outbox rejected");
    await expect(a.call("delete")).rejects.toThrow("outbox rejected");
    expect((await a.snapshot()).disk[0].text).toBe("keep");
    await a.call("restart");
    expect((await a.snapshot()).tasks.find((task) => task.threadId === "thread")?.title).toBe("Chat");
  });

  it("discovers and follows a new task without echoing the discarded empty task", async () => {
    const folder = temp();
    const a = pc(folder, "a");
    const b = pc(folder, "b");
    const task = await a.call<TaskRecord>("create");
    await a.call("append", { threadId: task.threadId, text: "new task" });
    await a.call("flush", { threadId: task.threadId });
    await b.call("poll");
    const state = await b.snapshot();
    expect(state.tasks.map((item) => item.threadId)).toEqual([task.threadId]);
    expect(state.outbox).toBe(0);
    await b.call("restart");
    expect((await b.snapshot()).tasks.map((item) => item.threadId)).toEqual([task.threadId]);
  });

  it("replays bounded pages and metadata after restart on three PCs", async () => {
    const folder = temp();
    const a = pc(folder, "a");
    const b = pc(folder, "b");
    const c = pc(folder, "c");
    await a.call("batch", { count: 140 });
    await a.call("rename", { title: "Durable" });
    await a.call("restart");
    await a.call("flush");
    await b.call("poll");
    await c.call("poll");
    for (const peer of [b, c]) {
      const state = await peer.snapshot();
      expect(state.rows).toHaveLength(140);
      expect(state.tasks.find((task) => task.threadId === "thread")?.title).toBe("Durable");
      expect(state.outbox).toBe(0);
    }
  });

  it("syncs branch heads and deletes without import echo", async () => {
    const folder = temp();
    const a = pc(folder, "a");
    const b = pc(folder, "b");
    const first = await a.call<Message>("append", { text: "original" });
    const branch = await a.call<Message>("branch", { id: first.id, text: "branch" });
    await a.call("flush");
    await b.call("pull");
    expect((await b.snapshot()).leaf).toBe(branch.id);
    await a.call("head", { id: first.id });
    await a.call("flush");
    await b.call("pull");
    expect((await b.snapshot()).leaf).toBe(first.id);
    await a.call("create");
    await a.call("delete");
    await a.call("flush");
    await b.call("pull");
    const state = await b.snapshot();
    expect(state.tasks.some((task) => task.threadId === "thread")).toBe(false);
    expect(state.disk).toEqual([]);
    expect(state.outbox).toBe(0);
  });

  it("syncs a repaired compaction row and head like any message row", async () => {
    const folder = temp();
    const a = pc(folder, "a");
    const b = pc(folder, "b");
    const covered = await a.call<Message>("append", { text: "old work" });
    const kept = await a.call<Message>("append", { text: "recent work" });
    const row = {
      v: 1 as const,
      coveredThroughId: covered.id,
      firstKeptId: kept.id,
      contextWindow: 200_000,
      estimatedTokensBefore: 900,
      sourceMessageCount: 1,
    };
    const fallback = await a.call<Message>("compaction", {
      compaction: { ...row, summary: "Model summary unavailable; full transcript retained by Wink.\ndigest" },
    });
    await a.call("flush");
    await b.call("pull");
    const repaired = await a.call<Message>("compaction", { compaction: { ...row, summary: "repaired summary" } });
    await a.call("flush");
    await b.call("pull");

    const state = await b.snapshot();
    expect(state.leaf).toBe(repaired.id);
    expect(state.rows.find((message) => message.id === repaired.id)).toMatchObject({
      kind: "compaction",
      parentId: fallback.id,
      compaction: { ...row, summary: "repaired summary" },
    });
    expect(state.rows.find((message) => message.id === fallback.id)?.compaction).toMatchObject({ summary: expect.stringContaining("digest") });
    expect(state.rows.some(isConflictNotice)).toBe(false);
  });

  it("recovers every row when an offline edit races an already applied deletion", async () => {
    const folder = temp();
    const a = pc(folder, "a");
    const b = pc(folder, "b");
    const c = pc(folder, "c");
    const first = await a.call<Message>("append", { text: "first" });
    await a.call("append", { text: "keep this too" });
    await a.call("flush");
    await b.call("pull");
    await c.call("pull");
    await a.call("create");
    await a.call("delete");
    await a.call("flush");
    await b.snapshot();
    await b.call("rejectCursor");
    try {
      await expect(b.call("pull")).rejects.toThrow("cursor rejected");
      const kept = await b.snapshot();
      expect(kept.rows).toEqual(kept.disk);
      expect(kept.rows).toHaveLength(2);
      expect(kept.tasks.some((task) => task.threadId === "thread")).toBe(true);
      expect(kept.events).toEqual([]);
    } finally {
      await b.call("allowCursor");
    }
    await b.call("pull");
    await c.call("patch", { id: first.id, patch: { text: "offline edit" } });
    await c.call("flush");
    await b.snapshot();
    await b.call("rejectCursor");
    try {
      await expect(b.call("poll")).rejects.toThrow("cursor rejected");
      const removed = await b.snapshot();
      expect(removed.rows).toEqual([]);
      expect(removed.disk).toEqual([]);
      expect(removed.tasks.some((task) => task.threadId === "thread")).toBe(false);
      expect(removed.events).toEqual([]);
    } finally {
      await b.call("allowCursor");
    }
    await b.call("poll");
    expect((await b.snapshot()).rows.filter((row) => row.kind === "text").map((row) => row.text).sort()).toEqual(["keep this too", "offline edit"]);
  });

  it("leaves legacy rows untouched until migration", async () => {
    const folder = temp();
    const a = pc(folder, "a");
    const b = pc(folder, "b", true, true);
    await a.call("append", { text: "remote" });
    await a.call("flush");
    await b.call("pull");
    expect((await b.snapshot()).rows).toMatchObject([{ text: "legacy" }]);
    expect(await b.call("flush")).toBe("skipped");
    await b.call("poll");
    await b.call("flush");
    await a.call("pull");
    expect((await a.snapshot()).rows.filter((row) => row.kind === "text").map((row) => row.text).sort()).toEqual(["legacy", "remote"]);
    expect((await b.snapshot()).rows.filter((row) => row.kind === "text").map((row) => row.text).sort()).toEqual(["legacy", "remote"]);
  });

  it("snapshots local edits made before migration and includes a late laptop", async () => {
    const folder = temp();
    const a = pc(folder, "a", true, true);
    const b = pc(folder, "b", true, true);
    const c = pc(folder, "c", true, true);
    const original = (await a.snapshot()).rows[0];
    await a.call("patch", { id: original.id, patch: { text: "edited" } });
    await a.call("append", { text: "during migration" });
    await a.call("poll");
    await a.call("flush");
    await b.call("poll");
    await b.call("flush");
    await a.call("poll");
    await c.call("append", { text: "laptop only" });
    await c.call("poll");
    await c.call("flush");
    await a.call("poll");
    await b.call("poll");
    for (const peer of [a, b, c]) {
      const rows = (await peer.snapshot()).rows.filter((row) => row.kind === "text");
      expect(new Set(rows.map((row) => row.id)).size).toBe(5);
      expect(rows.map((row) => row.text)).toContain("laptop only");
      expect(rows.find((row) => row.id === original.id)?.text).toBe("edited");
    }
  });

  it("flushes local rows while an inventoried source is unreadable, then recovers it without clobbering v2", async () => {
    const folder = temp();
    const dir = join(folder, "threads", "bot");
    mkdirSync(dir, { recursive: true });
    const a = pc(folder, "a", true, true);
    const b = pc(folder, "b");
    const local = (await a.snapshot()).rows.find((row) => row.kind === "text");
    if (!local) throw new Error("missing local row");
    const source = join(dir, "thread.json");
    const legacy = {
      format: "orbit.thread-sync", version: 1, revision: 1, writerDeviceId: "old", updatedAt: 1,
      task: { threadId: "thread", title: "Chat", createdAt: 1 }, activeLeafId: "remote",
      messages: [
        { id: local.id, role: "user", kind: "text", at: 1, parentId: null, text: "source copy" },
        { id: "remote", role: "user", kind: "text", at: 1, parentId: null, text: "remote" },
      ],
    };
    writeFileSync(source, JSON.stringify(legacy));
    const saved = readFileSync(source);
    const stuck = join(dir, "thread.conflict-stuck.json");
    writeFileSync(stuck, "{truncated");
    const before = readdirSync(dir).sort();
    await a.call("live", { value: true });
    await a.call("poll");
    writeFileSync(source, "{truncated");
    await a.call("live", { value: false });
    await a.call("poll");
    const sent = await a.call<Message>("append", { text: "fresh" });
    await a.call("patch", { id: local.id, patch: { text: "native" } });
    expect(await a.call("flush")).toBe("written");
    await b.call("pull");
    expect((await b.snapshot()).rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: sent.id, text: "fresh" }),
      expect.objectContaining({ id: local.id, text: "native" }),
    ]));
    const pending = sourceRows(a.dataDir);
    expect(pending.every((row) => row.done === 0 && row.hash === null)).toBe(true);
    expect(pending).toHaveLength(2);
    writeFileSync(source, saved);
    let restored = sourceRows(a.dataDir);
    for (let i = 0; i < 5 && !restored.some((row) => row.path.endsWith("thread.json") && row.done === 1); i++) {
      await a.call("poll");
      restored = sourceRows(a.dataDir);
    }
    expect(await a.call("flush")).toBe("written");
    await b.call("pull");
    for (const peer of [a, b]) {
      const rows = (await peer.snapshot()).rows.filter((row) => row.kind === "text");
      expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
      expect(rows.find((row) => row.id === local.id)?.text).toBe("native");
      expect(rows.filter((row) => row.id === "remote")).toHaveLength(1);
    }
    const done = sourceRows(a.dataDir);
    expect(done.find((row) => row.path.endsWith("thread.json"))).toMatchObject({ done: 1 });
    expect(done.find((row) => row.path.endsWith("thread.conflict-stuck.json"))).toMatchObject({ done: 0, hash: null });
    expect(readFileSync(source)).toEqual(saved);
    expect(readFileSync(stuck, "utf8")).toBe("{truncated");
    expect(readdirSync(dir).sort()).toEqual(before);
  });

  it("replaces a dead sync worker on the next flush and pull", async () => {
    const folder = temp();
    const a = pc(folder, "a");
    const b = pc(folder, "b");
    const first = await a.call<Message>("append", { text: "before" });
    expect(await a.call("flush")).toBe("written");
    await b.call("pull");
    expect((await b.snapshot()).rows).toMatchObject([{ id: first.id, text: "before" }]);
    await a.call("dropWorker");
    await b.call("dropWorker");
    const second = await a.call<Message>("append", { text: "after" });
    expect(await a.call("flush")).toBe("written");
    await b.call("pull");
    expect((await b.snapshot()).rows).toEqual([
      expect.objectContaining({ id: first.id, text: "before" }),
      expect.objectContaining({ id: second.id, text: "after" }),
    ]);
  });

  it("pulls another chat while a snapshot stays errored", async () => {
    const folder = temp();
    const a = pc(folder, "a");
    const b = pc(folder, "b");
    const remote = await a.call<Message>("append", { text: "remote" });
    expect(await a.call("flush")).toBe("written");
    await b.call("plant", { threadId: "stuck" });
    await b.call("poll");
    expect((await b.snapshot()).rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: remote.id, text: "remote" }),
    ]));
    expect(migrationRow(b.dataDir, "stuck")).toMatchObject({ phase: "snapshot", eligible: 0, error: expect.any(String) });
    const later = await a.call<Message>("append", { text: "later" });
    expect(await a.call("flush")).toBe("written");
    await b.call("poll");
    expect((await b.snapshot()).rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: remote.id, text: "remote" }),
      expect.objectContaining({ id: later.id, text: "later" }),
    ]));
    expect(migrationRow(b.dataDir, "stuck")).toMatchObject({ phase: "snapshot", eligible: 0, error: expect.any(String) });
  });

  it("creates no v2 tables, files or worker with the switch off", async () => {
    const folder = temp();
    const a = pc(folder, "a", false);
    await a.call("append", { text: "v1" });
    await a.call("flush");
    await a.call("poll");
    const state = await a.snapshot();
    expect(state.hasSync).toBe(false);
    expect(state.files.some((name) => name.includes("sync-v2"))).toBe(false);
    expect(existsSync(join(folder, "threads-v2"))).toBe(false);
    expect(state.rows[0].text).toBe("v1");
  });

  it("rejects a pending call when the worker exits", async () => {
    const [{ peer }] = isolated([LOW]);
    const pending = peer.call("snapshot");
    await peer.worker.terminate();
    await expect(pending).rejects.toThrow(/worker exited/);
    await expect(peer.call("snapshot")).rejects.toThrow(/worker exited/);
  });
});
