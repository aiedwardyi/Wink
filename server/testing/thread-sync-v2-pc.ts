import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mock } from "node:test";
import { parentPort, workerData } from "node:worker_threads";
import { z } from "zod";

import { closeMessageDb, messageDatabase } from "../message-db.ts";
import { Store, type BotRecord, type Message, type StoreChange, type TaskRecord } from "../store.ts";
import { CONFLICT_NOTICE, loadThreadSyncLedger, markThreadDirty, pullThread, saveThreadSyncLedger, uploadThread, type ThreadSyncHost } from "../thread-sync.ts";
import { ThreadSyncV2 } from "../thread-sync-v2.ts";
import { createThreadSyncV2Store, type LiveIngestResult, type LivePacketBatch } from "../thread-sync-v2-store.ts";
import { createThreadSyncV2Gate } from "../thread-sync-v2-gate.ts";
import { createSyncEngine } from "../thread-sync-v2-engine.ts";
import { planPaneDelivery } from "../pane-delivery.ts";
import { paneNoteWaiting, paneWakeChats } from "../pane-wake.ts";
import { usagePc } from "../usage-pc.ts";
import type { ContextCompactionV1 } from "../../shared/context-compaction.ts";
import { bootRowsNow, testBootReads } from "./boot-rows.ts";

export interface TestArgs {
  threadId?: string;
  text?: string;
  role?: Message["role"];
  id?: string;
  patch?: Partial<Message>;
  count?: number;
  title?: string;
  value?: boolean;
  rows?: Message[];
  leaf?: string | null;
  at?: number;
  compaction?: ContextCompactionV1;
  after?: number;
  batch?: LivePacketBatch;
}

export interface Snapshot {
  rows: Message[];
  disk: Message[];
  leaf: string | null;
  events: Array<StoreChange & { importing: boolean }>;
  tasks: TaskRecord[];
  outbox: number;
  pending: number;
  files: string[];
  hasSync: boolean;
  noticeChecks: number;
  historyScans: number;
  headChecks: number;
  conflictScans: number;
  memo: number | null;
  pulls: string[];
  logs: string[];
  /** Rows read to look for hidden lines, while there is no folder and so no sync worker. */
  lineReads: number;
  /** Requests to the sync worker to hand on another PC's updates. */
  handOns: number;
  /** Requests to the sync worker to read the whole chat for hidden lines. */
  looks: number;
  /** The most ends the sync worker was asked to join at once. */
  endsAsked: number;
}

export type TestResult = Snapshot | LivePacketBatch | LiveIngestResult | Message | TaskRecord | BotRecord | string | null | undefined;

const input = z.object({ folder: z.string(), dataDir: z.string(), deviceId: z.string(), enabled: z.boolean(), legacy: z.boolean().optional(), auto: z.boolean().optional(), writer: z.string().optional() }).parse(workerData);
const selection = () => ({ instanceId: "test", model: "test" });
let store = new Store(selection);
let bot = store.bots[0] ?? store.createBot({}, { seedMessages: false });
if (!store.taskByThread(bot.id, "thread")) store.adoptSyncedTask(bot.id, { threadId: "thread", title: "Chat", createdAt: 1 }, [], null, true);
if (input.legacy) store.appendMessage("thread", { role: "user", kind: "text", text: "legacy" });
let live = false;
let away = true;
let held = false;
let openThread: string | null = null;
const pulls: string[] = [];
let runningCalls = 0;
let startAt = Infinity;
let startOnHead: (() => boolean) | undefined;
const events: Array<StoreChange & { importing: boolean }> = [];
const host = () => ({
  store,
  dataDir: input.dataDir,
  deviceId: input.deviceId,
  bootReads: testBootReads(input.dataDir),
  folder: () => input.folder,
  enabled: () => true,
  openThread: () => openThread,
  away: () => away,
  target: (threadId: string) => !held && store.taskByThread(bot.id, threadId) ? { botId: bot.id, botSyncId: "bot" } : null,
  bots: () => held ? [] : [{ botId: bot.id, botSyncId: "bot" }],
  running: () => {
    if (++runningCalls >= startAt || startOnHead?.()) live = true;
    return live;
  },
  project: (message: Message) => {
    const otherPc = usagePc(message, input.deviceId, () => [], () => true);
    return otherPc ? { ...message, tool: { ...message.tool!, otherPc } } : message;
  },
  imported: () => { if (!live) store.followNewestTask(bot.id); },
  maintenance: () => {},
  onPictures: () => { logs.push("pictures left"); },
});
const gate = createThreadSyncV2Gate(input.dataDir, "");
const ledger = loadThreadSyncLedger(input.dataDir);
const v1: ThreadSyncHost = {
  folder: input.folder, dataDir: input.dataDir, deviceId: input.deviceId, ledger,
  saveLedger: () => saveThreadSyncLedger(input.dataDir, ledger),
  local: (threadId) => {
    const task = store.taskByThread(bot.id, threadId);
    return task ? { title: task.title, createdAt: task.createdAt, messages: store.messagesFor(threadId), activeLeafId: store.activeLeaf(threadId) } : null;
  },
  running: () => live,
  adopt: (_botId, file) => { store.adoptSyncedTask(bot.id, file.task, file.messages, file.activeLeafId, true); },
  remove: (_botId, threadId) => { store.removeSyncedTask(bot.id, threadId); },
  conflicted: () => {},
};
let noticeChecks = 0;
let historyScans = 0;
let headChecks = 0;
let conflictScans = 0;
let handOns = 0;
let looks = 0;
let endsAsked = 0;
let lineReads = 0;
function traceQueries(): void {
  const prepare = messageDatabase().prepare.bind(messageDatabase());
  messageDatabase().prepare = (sql: string) => {
    if (sql.includes("json_extract(?, '$') AS TEXT")) headChecks++;
    if (sql.includes("GROUP BY kind, row_id")) conflictScans++;
    if (sql.includes("SELECT MAX(at)") || sql === "SELECT COUNT(*) AS n FROM sync_v2_snapshot") historyScans++;
    const statement = prepare(sql);
    if (sql.includes("AS previous FROM messages m")) {
      statement.get = new Proxy(statement.get.bind(statement), { apply: (read, self, params) => {
        lineReads++;
        return Reflect.apply(read, self, params);
      } });
    }
    return statement;
  };
}
traceQueries();
const logs: string[] = [];
const log = console.log;
console.log = (...args: Parameters<typeof console.log>) => {
  logs.push(args.join(" "));
  log(...args);
};
const transports = new Set<ThreadSyncV2>();
const originalFlush = ThreadSyncV2.prototype.flush;
ThreadSyncV2.prototype.flush = function (scope, crash, through) {
  transports.add(this);
  return originalFlush.call(this, scope, crash, through);
};
const originalRelay = ThreadSyncV2.prototype.relay;
ThreadSyncV2.prototype.relay = function (scope, gaps) {
  handOns++;
  return originalRelay.call(this, scope, gaps);
};
const originalLook = ThreadSyncV2.prototype.leftLines;
ThreadSyncV2.prototype.leftLines = function (...args) {
  looks++;
  return originalLook.apply(this, args);
};
const originalMerge = ThreadSyncV2.prototype.merge;
ThreadSyncV2.prototype.merge = function (scope, main, others, own) {
  endsAsked = Math.max(endsAsked, others.length);
  return originalMerge.call(this, scope, main, others, own);
};
const originalNotices = ThreadSyncV2.prototype.notices;
ThreadSyncV2.prototype.notices = function (scope, after, through) {
  noticeChecks++;
  return originalNotices.call(this, scope, after, through);
};
const originalPull = ThreadSyncV2.prototype.pull;
ThreadSyncV2.prototype.pull = function (scope) {
  transports.add(this);
  pulls.push(scope.threadId);
  return originalPull.call(this, scope);
};
if (input.writer) {
  messageDatabase().exec("CREATE TABLE IF NOT EXISTS sync_v2_identity (id INTEGER PRIMARY KEY CHECK (id = 1), device TEXT NOT NULL, writer TEXT NOT NULL)");
  messageDatabase().prepare("INSERT OR IGNORE INTO sync_v2_identity VALUES (1, ?, ?)").run(input.deviceId, input.writer);
}
let sync = createThreadSyncV2Store(host(), input.enabled && !input.auto);
function listen(): void {
  store.onChange((change) => {
    events.push({ ...structuredClone(change), importing: store.importingSync });
    if (gate.enabled || store.importingSync) return;
    if (change.type === "message" || change.type === "message.patch" || change.type === "thread") markThreadDirty(ledger, change.threadId);
  });
}
listen();

parentPort!.on("message", async ({ id, method, args = {} }: { id: number; method: string; args: TestArgs }) => {
  try {
    let value: TestResult;
    const threadId = args.threadId ?? "thread";
    switch (method) {
      case "seed": store.adoptSyncedTask(bot.id, { threadId, title: "Chat", createdAt: 1 }, args.rows ?? [], args.leaf ?? null, true); break;
      case "append": value = store.appendMessage(threadId, { role: args.role ?? "user", kind: "text", text: args.text, at: args.at ?? Date.now(), ...args.patch }); break;
      case "compaction": value = store.appendCompaction(threadId, args.compaction!); break;
      case "batch":
        for (let i = 0; i < Number(args.count); i++) store.appendMessage(threadId, { role: args.role ?? "user", kind: "text", text: `${args.text ?? "row"} ${i}` });
        break;
      case "patch": value = store.patchMessage(threadId, String(args.id), args.patch ?? {}); break;
      case "head": value = store.setActiveLeaf(threadId, String(args.id)); break;
      case "branch": value = store.branchMessage(threadId, String(args.id), String(args.text)); break;
      case "rename": value = store.renameTask(bot.id, threadId, String(args.title)); break;
      case "create": value = store.createTask(bot.id, "Other", false); break;
      case "delete": value = store.deleteTask(bot.id, threadId); break;
      case "notice": value = store.appendMessage(threadId, { role: "bot", kind: "activity", tool: { name: `error: ${CONFLICT_NOTICE}`, ok: false } }); break;
      case "migrationNotice": {
        writeFileSync(join(input.dataDir, "thread-sync-v2-cutover.json"), JSON.stringify({ version: 2, cutoverAt: 1 }));
        const message: Message = { id: args.id ?? "migration-notice", parentId: store.activeLeaf(threadId), at: args.at ?? Date.now(), role: "bot", kind: "activity", tool: { name: `error: ${CONFLICT_NOTICE}`, ok: false } };
        store.applySyncChanges(bot.id, threadId, [
          { cursor: 0, kind: "row", rowId: message.id, value: message, conflict: false },
          { cursor: 0, kind: "head", rowId: "", value: message.id, conflict: false },
        ]);
        messageDatabase().prepare("INSERT OR REPLACE INTO sync_v2_notices VALUES (?, 1)").run(threadId);
        value = message;
        break;
      }
      case "picture":
        mkdirSync(join(input.dataDir, "attachments"), { recursive: true });
        writeFileSync(join(input.dataDir, "attachments", "test.png"), "picture-bytes");
        value = store.appendMessage(threadId, { role: "bot", kind: "screen", image: "test.png", shown: true, png: "pixels", mime: "image/png" });
        break;
      case "live": live = Boolean(args.value); startAt = Infinity; startOnHead = undefined; break;
      case "open": openThread = threadId; break;
      case "clock": mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() }); break;
      case "still": mock.timers.enable({ apis: ["setTimeout"] }); break;
      case "start": sync?.start(); await sync?.poll(); break;
      case "tick": mock.timers.tick(args.at ?? 0); await sync?.poll(); break;
      case "race": live = false; runningCalls = 0; startAt = args.count ?? 3; break;
      case "raceHead": {
        live = false;
        const heads = messageDatabase().prepare("SELECT 1 FROM sync_v2_changes WHERE thread = ? AND kind = 'head' AND json_extract(json, '$') = ? LIMIT 1 OFFSET ?");
        startOnHead = () => Boolean(heads.get(threadId, args.id!, args.after!));
        break;
      }
      case "flush": value = await sync?.flush(threadId); break;
      case "settle": value = await sync?.settle(threadId); break;
      case "pull": await sync?.pull(threadId); break;
      case "letIn": live = true; startAt = Infinity; startOnHead = undefined; await sync?.letIn(threadId); break;
      case "startNow": sync?.startNow(threadId); break;
      case "track": store.markPaneNotesDelivered(bot.id, threadId, undefined); store.flushSaves(); break;
      case "owed": {
        const boot = bootRowsNow([], input.dataDir, Date.now(), [], { chats: paneWakeChats(store), deviceId: input.deviceId }).paneWakes.length;
        const planned = planPaneDelivery(store.activePath(threadId), new Set(), store.taskByThread(bot.id, threadId)!, 100_000).ids;
        value = JSON.stringify({ boot, planned, waiting: paneNoteWaiting(store, bot.id, threadId) });
        break;
      }
      case "away": away = Boolean(args.value); break;
      case "hold": held = Boolean(args.value); break;
      case "move": input.folder = args.text!; break;
      case "unscrubbed": {
        // As a version that masks less would have stored and sent it.
        const db = messageDatabase();
        const row = db.prepare("SELECT seq, json FROM sync_v2_packets WHERE thread = ? AND writer = ? AND json_extract(json, '$.kind') = 'row' ORDER BY seq DESC LIMIT 1").get(threadId, sync!.writerId)!;
        const packet = JSON.parse(String(row.json));
        Object.assign(packet.value, args.patch);
        const json = JSON.stringify(packet);
        db.prepare("UPDATE sync_v2_packets SET json = ?, hash = ? WHERE thread = ? AND writer = ? AND seq = ?").run(json, createHash("sha256").update(json).digest("hex"), threadId, sync!.writerId, row.seq);
        break;
      }
      case "faults": value = JSON.stringify({
        quarantine: messageDatabase().prepare("SELECT reason FROM sync_v2_quarantine").all().map((row) => row.reason),
        conflicts: Number(messageDatabase().prepare("SELECT COUNT(*) AS n FROM sync_v2_changes WHERE conflict = 1").get()!.n),
      }); break;
      case "packets": value = sync?.localPackets(threadId, args.after ?? 0); break;
      case "ingest": value = await sync?.ingestLivePackets(args.batch!); break;
      case "rejectCursor":
        messageDatabase().exec(`CREATE TEMP TRIGGER reject_cursor BEFORE UPDATE OF cursor ON sync_v2_store
          WHEN NEW.cursor > OLD.cursor BEGIN SELECT RAISE(ABORT, 'cursor rejected'); END`);
        break;
      case "allowCursor": messageDatabase().exec("DROP TRIGGER IF EXISTS reject_cursor"); break;
      case "note": value = sync?.notes(threadId)[0] ?? null; break;
      case "staleNote": {
        const engine = createSyncEngine({ folder: input.folder, dataDir: input.dataDir, deviceId: input.deviceId, staged: true });
        const row: Message = { id: "note", kind: "note", text: "Note", role: "bot", at: 4, parentId: store.activeLeaf(threadId), ...args.patch };
        // The old writer based its head on the latest packet even when the Store had gone back.
        engine.commit({ botSyncId: "bot", threadId }, [{ kind: "row", value: row }, { kind: "head", value: row.id }]);
        store.applySyncChanges(bot.id, threadId, [
          { cursor: 0, kind: "row", rowId: row.id, value: row, conflict: false },
          { cursor: 0, kind: "head", rowId: "", value: row.id, conflict: false },
        ]);
        break;
      }
      case "legacyHead":
      case "repeatHead": {
        const engine = createSyncEngine({ folder: input.folder, dataDir: input.dataDir, deviceId: input.deviceId, staged: true });
        const head = { kind: "head" as const, value: store.activeLeaf(threadId) };
        const scope = { botSyncId: "bot", threadId };
        if (method === "legacyHead") engine.recover(scope, [{ ...head, legacy: { sourceHash: "a".repeat(64), source: "main" } }]);
        else engine.commit(scope, Array.from({ length: args.count! }, () => head));
        break;
      }
      case "consumeForkByWriter": {
        const scope = { botSyncId: "bot", threadId };
        const engine = createSyncEngine({ folder: input.folder, dataDir: input.dataDir, deviceId: input.deviceId, staged: true });
        engine.pull(scope);
        while (engine.applyPending(scope).applied) {}
        let cursor = 0;
        for (;;) {
          const changes = engine.changes(scope, cursor);
          if (!changes.length) break;
          store.applySyncChanges(bot.id, threadId, changes);
          cursor = changes.at(-1)!.cursor;
        }
        const head = messageDatabase().prepare("SELECT json FROM sync_v2_frontier WHERE thread = ? AND kind = 'head' ORDER BY writer DESC, seq DESC LIMIT 1").get(threadId)!;
        store.applySyncChanges(bot.id, threadId, [{ cursor: 0, kind: "head", rowId: "", value: JSON.parse(String(head.json)).value, conflict: false }]);
        messageDatabase().prepare("UPDATE sync_v2_store SET cursor = ? WHERE threadId = ?").run(cursor, threadId);
        break;
      }
      case "poll":
        if (input.auto && !gate.check(input.folder)) {
          uploadThread(v1, "bot", threadId);
          pullThread(v1, bot.id, "bot", threadId);
        } else {
          if (input.auto) sync ??= createThreadSyncV2Store(host(), true);
          await sync?.poll();
        }
        break;
      case "cursor":
        store.setResumeCursor(bot.id, "test", "cursor");
        break;
      case "continuity": {
        const task = store.taskByThread(bot.id, threadId)!;
        task.lastInstanceId = "test";
        task.providerSessionBoundId = store.activeLeaf(threadId) ?? undefined;
        store.markResumeSeeded(bot.id, threadId, { instanceId: "test", cursor: "cursor", compactionId: null });
        store.setResumeCursor(bot.id, "test", "cursor", threadId);
        break;
      }
      case "bot": value = bot; break;
      case "import":
        store.applySyncChanges(bot.id, threadId, [
          ...(args.rows ?? []).map((row) => ({ cursor: 0, kind: "row" as const, rowId: row.id, value: row, conflict: false })),
          ...(args.leaf === undefined ? [] : [{ cursor: 0, kind: "head" as const, rowId: "", value: args.leaf, conflict: false }]),
        ]);
        break;
      case "fail":
        messageDatabase().exec("CREATE TEMP TRIGGER reject_outbox BEFORE INSERT ON sync_v2_packets BEGIN SELECT RAISE(ABORT, 'outbox rejected'); END");
        break;
      case "plant":
        writeFileSync(join(input.dataDir, `messages-${threadId}.json`), "{truncated");
        store.adoptSyncedTask(bot.id, { threadId, title: "Stuck", createdAt: 1 }, [], null, false);
        break;
      case "dropWorker": {
        const doomed = [...transports];
        transports.clear();
        if (!doomed.length) throw new Error("no sync worker");
        await Promise.all(doomed.map((worker) => worker.close()));
        break;
      }
      case "restart":
        await sync?.close();
        closeMessageDb();
        store = new Store(selection);
        bot = store.bots[0];
        traceQueries();
        sync = createThreadSyncV2Store(host(), input.enabled && (!input.auto || gate.enabled));
        listen();
        break;
      case "snapshot": {
        const db = messageDatabase();
        const hasSync = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'sync_v2_packets'").get());
        const outbox = hasSync ? Number(db.prepare("SELECT COUNT(*) AS n FROM sync_v2_packets WHERE writer = (SELECT writer FROM sync_v2_identity)").get()!.n) : 0;
        const pending = hasSync ? Number(db.prepare("SELECT COUNT(*) AS n FROM sync_v2_packets WHERE applied = 0").get()!.n) : 0;
        const disk = db.prepare("SELECT json FROM messages WHERE thread_id = ? ORDER BY rowid").all(threadId).map((row) => JSON.parse(String(row.json)));
        value = { rows: store.messagesFor(threadId), disk, leaf: store.activeLeaf(threadId), events: events.splice(0), tasks: store.tasks(bot.id), outbox, pending, files: readdirSync(input.dataDir), hasSync, noticeChecks, historyScans, headChecks, conflictScans,
          memo: hasSync ? Number(db.prepare("SELECT cursor FROM sync_v2_notices WHERE thread = ?").get(threadId)?.cursor ?? NaN) : null, pulls: pulls.splice(0), logs, handOns, looks, endsAsked, lineReads };
        break;
      }
      case "close":
        await sync?.close();
        closeMessageDb();
        parentPort!.postMessage({ id });
        parentPort!.close();
        return;
      default: throw new Error(`Unknown test operation: ${method}`);
    }
    parentPort!.postMessage({ id, value });
  } catch (error) {
    parentPort!.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
});
