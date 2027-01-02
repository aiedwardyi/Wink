import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import threads from "node:worker_threads";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { BOT_REPLIES_BY_ENGINE, BOT_REPLIES_PER_DAY, closeMessageDb, insertMessage, messageDatabase, messageDbFile } from "./message-db.ts";
import { loadProfileSyncSettings } from "./profile-sync.ts";
import { replyActivity } from "./reply-activity.ts";
import type { Message } from "./store.ts";
import { disconnectSyncFolder, hasJoinedSync } from "./sync-history.ts";
import { createSyncEngine } from "./thread-sync-v2-engine.ts";
import { countRows } from "./testing/count-rows.ts";
import { removeTestData } from "./testing/test-home.ts";

let seq = 0;
const reply = (at: number, extra: Partial<Message> = {}) =>
  insertMessage("t1", { id: `m${seq++}`, role: "bot", kind: "text", text: "done", at, ...extra });
const local = (month: number, day: number, hour = 12, minute = 0) => new Date(2026, month - 1, day, hour, minute).getTime();

describe("replyActivity", () => {
  const zone = process.env.TZ;
  beforeEach(() => {
    closeMessageDb();
    removeTestData(DATA_DIR);
    mkdirSync(DATA_DIR, { recursive: true });
    messageDatabase();
    process.env.TZ = "Asia/Seoul";
  });
  afterEach(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });

  it("is empty with no replies", async () => {
    const activity = await replyActivity(local(11, 4));
    expect(activity).toMatchObject({ start: "2026-05-10", since: null, busiest: null, total: 0, workers: 0, engines: [] });
    expect(activity).not.toHaveProperty("streak");
    expect(activity.counts).toHaveLength(25 * 7 + 4);
    expect(activity.counts.every((count) => count === 0)).toBe(true);
  });

  it.each(["Asia/Seoul", "America/Los_Angeles", "Asia/Kathmandu"])("splits days at local midnight in %s", async (tz) => {
    process.env.TZ = tz;
    reply(local(11, 2, 23, 59));
    reply(local(11, 3, 0, 0));
    reply(local(11, 3, 0, 14));
    reply(local(11, 4, 23, 59));
    const { counts } = await replyActivity(local(11, 4, 23, 59));
    expect(counts.slice(-3)).toEqual([1, 2, 1]);
  });

  it("counts only bot text, in the grid for 26 weeks and in the totals since the first reply", async () => {
    reply(local(11, 4), { role: "user" });
    reply(local(11, 4), { kind: "activity" });
    reply(new Date(2025, 5, 3, 9).getTime());
    reply(local(5, 9, 23, 59));
    reply(local(11, 5, 0, 0));
    reply(local(5, 10, 0, 0));
    const activity = await replyActivity(local(11, 4));
    expect(activity.counts.reduce((sum, count) => sum + count, 0)).toBe(1);
    expect(activity).toMatchObject({ since: "2025-06-03", total: 3 });
  });

  it("runs the busiest day back past the grid", async () => {
    for (let day = 0; day < 200; day++) reply(new Date(2026, 3, 19 + day, 12).getTime());
    for (const hour of [9, 10]) reply(new Date(2026, 0, 2, hour).getTime());
    const activity = await replyActivity(local(11, 4));
    expect(activity.busiest).toEqual({ day: "2026-01-02", count: 2 });
    expect(activity.since).toBe("2026-01-02");
  });

  it("reads the most workers at once from the peak file", async () => {
    const file = join(DATA_DIR, "worker-peak.json");
    writeFileSync(file, JSON.stringify({ count: 12 }));
    expect((await replyActivity(local(11, 4))).workers).toBe(12);
    writeFileSync(file, "{");
    expect((await replyActivity(local(11, 4))).workers).toBe(0);
    writeFileSync(file, JSON.stringify({ count: -3 }));
    expect((await replyActivity(local(11, 4))).workers).toBe(0);
  });

  it("counts tagged replies by their engine, biggest first", async () => {
    for (let n = 0; n < 3; n++) reply(local(11, 1), { engine: "codex" } as Partial<Message>);
    reply(local(11, 1), { engine: "museAgent" });
    reply(local(11, 2));
    insertMessage("room", { id: `m${seq++}`, role: "bot", kind: "text", text: "hi", at: local(11, 2), from: { botId: "b2", name: "B2", color: "#000" } });
    insertMessage("gone", { id: `m${seq++}`, role: "bot", kind: "text", text: "hi", at: local(11, 2) });
    reply(local(11, 3), { kind: "activity", engine: "grokAgent" } as Partial<Message>);
    const activity = await replyActivity(local(11, 4));
    expect(activity.engines).toEqual([{ engine: "codex", count: 3 }, { engine: "museAgent", count: 1 }]);
    expect(activity.total).toBe(7);
  });

  it("keeps the local 90/10 estimate until the PC joins sync", async () => {
    const now = local(11, 14);
    for (let i = 0; i < 90; i++) reply(now);
    for (let i = 0; i < 10; i++) reply(now, { engine: "codex" });
    const standalone = await replyActivity(now, () => "claudeAgent");
    const joined = await replyActivity(now);
    expect(standalone.engines).toEqual([{ engine: "claudeAgent", count: 90 }, { engine: "codex", count: 10 }]);
    expect(joined.engines).toEqual([{ engine: "codex", count: 10 }]);
    expect(standalone.total).toBe(100);
    expect({ ...joined, engines: standalone.engines }).toEqual(standalone);
  });

  it("remembers a folder after disconnect and restart even before chats are enabled", () => {
    const settings = loadProfileSyncSettings(DATA_DIR);
    expect(hasJoinedSync(settings)).toBe(false);
    expect(hasJoinedSync(disconnectSyncFolder(DATA_DIR, settings))).toBe(false);
    settings.folder = join(DATA_DIR, "mirror");
    expect(hasJoinedSync(settings)).toBe(true);
    disconnectSyncFolder(DATA_DIR, settings);
    const restarted = loadProfileSyncSettings(DATA_DIR);
    expect(restarted.folder).toBeNull();
    expect(hasJoinedSync(restarted)).toBe(true);
  });

  it("recognizes a disconnected legacy profile from its sync checkpoint", () => {
    const settings = loadProfileSyncSettings(DATA_DIR);
    expect(hasJoinedSync({ ...settings, seenCheckpoint: "remote-op" })).toBe(true);
  });

  it("recognizes a restored peer receipt even when only the transcript database remains", () => {
    const settings = loadProfileSyncSettings(DATA_DIR);
    createSyncEngine({ dataDir: DATA_DIR, folder: join(DATA_DIR, "mirror"), deviceId: settings.deviceId });
    expect(hasJoinedSync(settings)).toBe(false);
    messageDatabase().prepare("INSERT INTO sync_v2_heads VALUES (?, ?, ?, ?, ?, ?)").run("t1", "peer", 1, 0, 1, "hash");
    expect(hasJoinedSync(settings)).toBe(true);
  });

  it.each(["google-binding.json", "google-drive-table.json", "thread-sync.json", "thread-sync-v2-cutover.json"])(
    "recognizes sync history from %s without a current folder", (name) => {
      writeFileSync(join(DATA_DIR, name), "{}");
      expect(hasJoinedSync(loadProfileSyncSettings(DATA_DIR))).toBe(true);
    },
  );

  it("counts an older reply that syncs in meanwhile for the days and the engines alike", async () => {
    reply(local(11, 4), { engine: "codex" });
    const reading = replyActivity(local(11, 4));
    reply(new Date(2025, 5, 3, 9).getTime(), { engine: "museAgent" });
    const { total, engines } = await reading;
    expect(engines.reduce((sum, { count }) => sum + count, 0)).toBe(total);
  });

  it("counts the days and the engines from one state of the store", async () => {
    reply(local(11, 4), { engine: "codex" });
    const gate = new Int32Array(new SharedArrayBuffer(4));
    const { Worker } = threads;
    const held = vi.spyOn(threads, "Worker").mockImplementation(function (code, options) {
      return new Worker(`{ const { StatementSync } = require("node:sqlite"), { all } = StatementSync.prototype, { gate } = require("node:worker_threads").workerData;
        StatementSync.prototype.all = function (...params) {
          const rows = all.apply(this, params);
          if (!Atomics.add(gate, 0, 1)) Atomics.wait(gate, 0, 1);
          return rows;
        }; }` + code, { ...options, workerData: { ...options?.workerData, gate } });
    });
    syncBuiltinESMExports();
    try {
      const reading = replyActivity(local(11, 4));
      await vi.waitFor(() => expect(gate[0]).toBe(1), { timeout: 10_000 });
      reply(local(11, 4), { engine: "museAgent" });
      Atomics.store(gate, 0, 2);
      Atomics.notify(gate, 0);
      expect(await reading).toMatchObject({ total: 1, engines: [{ engine: "codex", count: 1 }] });
    } finally {
      held.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it.each(["start", "finish"])("still counts when its worker does not %s", async (what) => {
    reply(local(11, 4), { engine: "codex" });
    const { Worker } = threads;
    const warned = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = vi.spyOn(threads, "Worker").mockImplementation(function () {
      if (what === "start") throw new Error("no thread");
      return new Worker("throw new Error('no answer')", { eval: true });
    });
    syncBuiltinESMExports();
    try {
      expect(await replyActivity(local(11, 4))).toMatchObject({ since: "2026-11-04", total: 1, engines: [{ engine: "codex", count: 1 }] });
      expect(failing).toHaveBeenCalledOnce();
    } finally {
      failing.mockRestore();
      syncBuiltinESMExports();
      warned.mockRestore();
    }
  });

  it("puts no empty file where the messages file was moved away", async () => {
    reply(local(11, 4));
    const file = messageDbFile();
    closeMessageDb();
    renameSync(file, `${file}.moved`);
    const warned = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(replyActivity(local(11, 4))).rejects.toThrow("unable to open database file");
      expect(existsSync(file)).toBe(false);
    } finally {
      closeMessageDb();
      rmSync(file, { force: true });
      renameSync(`${file}.moved`, file);
      warned.mockRestore();
    }
  });

  it("names the busiest day, the latest on a tie", async () => {
    for (const hour of [9, 10, 11]) reply(local(10, 13, hour));
    for (const hour of [9, 10]) reply(local(10, 20, hour));
    for (const hour of [9, 10, 11]) reply(local(10, 27, hour));
    expect(await replyActivity(local(11, 4))).toMatchObject({ busiest: { day: "2026-10-27", count: 3 }, total: 8 });
  });
});

describe("replyActivity at 200k rows", () => {
  const zone = process.env.TZ;
  let now = 0;
  // the insert alone outran the 20 s test timeout on loaded Windows runners; only the read is timed
  beforeAll(() => {
    closeMessageDb();
    removeTestData(DATA_DIR);
    mkdirSync(DATA_DIR, { recursive: true });
    messageDatabase();
    process.env.TZ = "Asia/Seoul";
    now = local(11, 4);
    const insert = messageDatabase().prepare(
      "INSERT INTO messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    const body = "x".repeat(400);
    messageDatabase().exec("BEGIN");
    for (let index = 0; index < 200_000; index++) {
      const role = index % 3 ? "bot" : "user";
      const kind = index % 4 ? "text" : "activity";
      const at = now - Math.floor((index / 200_000) * 365 * 86_400_000);
      insert.run(`t${index % 50}`, `r${index}`, at, role, kind, body, JSON.stringify({ id: `r${index}`, role, kind, text: body, at, engine: "claudeAgent" }));
    }
    messageDatabase().exec("COMMIT");
    closeMessageDb();
    messageDatabase();
  }, 120_000);
  afterAll(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });

  it("counts 200k rows off the server thread, from the indexes alone", async () => {
    const count = countRows();
    const activity = await replyActivity(now);
    expect(count).toEqual({ rows: 0, statements: 0 });
    vi.restoreAllMocks();
    expect(activity.total).toBeGreaterThan(40_000);
    expect(activity.engines).toEqual([{ engine: "claudeAgent", count: activity.total }]);
    // SAFETY: EXPLAIN QUERY PLAN names each step in its detail column.
    const plan = (sql: string, ...params: string[]) => (messageDatabase().prepare("EXPLAIN QUERY PLAN " + sql).all(...params) as Array<{ detail: string }>).map((step) => step.detail).join("\n");
    expect(plan(BOT_REPLIES_PER_DAY, "[1,2]")).toContain("COVERING INDEX messages_bot_text_at");
    expect(plan(BOT_REPLIES_BY_ENGINE)).toContain("INDEX messages_bot_engine");
  });
});
