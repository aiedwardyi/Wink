import { cpSync, existsSync, mkdtempSync, renameSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { setSafeTimers } from "vitest/internal/browser";
import type { Message } from "../store.ts";
import { DATA_DIR } from "../config.ts";
import { CONFLICT_NOTICE } from "../thread-sync.ts";
import { writeDeviceRecord } from "../device-sync.ts";
import { removeTempDir } from "./cleanup.ts";
import type { LivePacketBatch } from "../thread-sync-v2-store.ts";
import type { Snapshot, TestArgs, TestResult } from "./thread-sync-v2-pc.ts";
import { testBootReads } from "./boot-rows.ts";
import { removeTestData, testHome } from "./test-home.ts";

const roots: string[] = [];
const peers: Array<{ close(): Promise<void> }> = [];
export const CONFLICT_NOTICE_V2 = "This chat also changed on another PC. Both versions were kept.";
export const isConflictNotice = (message: Message) => [CONFLICT_NOTICE, CONFLICT_NOTICE_V2].some((notice) => message.tool?.name === `error: ${notice}`);
export const temp = () => {
  const root = mkdtempSync(join(testHome(), "sync-v2-store-"));
  roots.push(root);
  return root;
};

export function pc(folder: string, deviceId: string, enabled = true, legacy = false, auto = false, writer?: string) {
  const dataDir = temp();
  const worker = new Worker(new URL("./thread-sync-v2-pc.ts", import.meta.url), {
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

export function migrationRow(dataDir: string, threadId: string): { phase: string; error: string | null; eligible: number } {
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

export function sourceRows(dataDir: string): Array<{ path: string; hash: string | null; done: number }> {
  const db = new DatabaseSync(join(dataDir, "messages.db"), { readOnly: true });
  try {
    // SAFETY: This projection selects path, hash, and done.
    return db.prepare("SELECT path, hash, done FROM sync_v2_sources ORDER BY id").all() as Array<{ path: string; hash: string | null; done: number }>;
  } finally {
    db.close();
  }
}

export const LOW = "1a000000-0000-4000-8000-000000000000";
export const MID = "5b000000-0000-4000-8000-000000000000";
export const HIGH = "fc000000-0000-4000-8000-000000000000";

export function isolated(writers: string[]) {
  return writers.map((writer, i) => {
    const folder = temp();
    return { folder, writer, peer: pc(folder, `pc${i}`, true, false, false, writer) };
  });
}

// Separate folders let each PC resolve before the others' resolving heads reach it.
export function share(to: Array<{ folder: string }>, from: Array<{ folder: string; writer: string }>): void {
  for (const source of from) {
    const dir = join("threads-v2", "bot", "thread", source.writer);
    if (!existsSync(join(source.folder, dir))) continue;
    for (const target of to) if (target.folder !== source.folder) cpSync(join(source.folder, dir), join(target.folder, dir), { recursive: true });
  }
}

export function heads(dataDir: string): Array<{ writer: string; value: string | null }> {
  const db = new DatabaseSync(join(dataDir, "messages.db"), { readOnly: true });
  try {
    // Writer order is the pick an older build makes.
    return db.prepare("SELECT writer, json FROM sync_v2_frontier WHERE kind = 'head' ORDER BY writer DESC, seq DESC").all()
      .map((row) => ({ writer: String(row.writer), value: JSON.parse(String(row.json)).value }));
  } finally {
    db.close();
  }
}

export function joinCount(dataDir: string): number {
  const db = new DatabaseSync(join(dataDir, "messages.db"), { readOnly: true });
  try {
    return Number(db.prepare("SELECT COUNT(*) AS n FROM sync_v2_joins").get()!.n);
  } finally {
    db.close();
  }
}

// A kept split puts its notice on top of the main tip.
export function tip(snapshot: Snapshot): string | null {
  const leaf = snapshot.rows.find((row) => row.id === snapshot.leaf);
  return leaf && isConflictNotice(leaf) ? leaf.parentId ?? null : snapshot.leaf;
}

export function path(snapshot: Snapshot): string[] {
  const ids: string[] = [];
  for (let id = snapshot.leaf; id;) {
    ids.unshift(id);
    id = snapshot.rows.find((row) => row.id === id)?.parentId ?? null;
  }
  return ids;
}

// c pulled only the base row before a typed 50 more.
export async function behind() {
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

export function shown(snapshot: Snapshot): string[] {
  return path(snapshot).flatMap((id) => snapshot.rows.find((row) => row.id === id)?.text ?? []);
}

export const DAY = 86400_000;

// Both PCs shared the chat in the old format; home moved to this sync alone once the laptop had been off for days.
export async function homeMoved([home, laptop]: readonly string[], shared?: (a: ReturnType<typeof pc>) => Promise<void>) {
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

export const RAN = ["Webhook fired", "Looking", "Found it", "Run complete"];

// This PC's routine ran in a chat that had shared its title before the run held it.
export async function ranHere(folder: string) {
  const { Store } = await import("../store.ts");
  const { createThreadSyncV2Store } = await import("../thread-sync-v2-store.ts");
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

export async function exchange(a: ReturnType<typeof pc>, c: ReturnType<typeof pc>): Promise<void> {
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
