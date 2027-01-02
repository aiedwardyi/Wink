import { cpSync, existsSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";

import { CONFLICT_NOTICE, CONFLICT_NOTICE_V2 } from "../../shared/sync-notice.ts";
import type { Message } from "../store.ts";
import type { LivePacketBatch } from "../thread-sync-v2-store.ts";
import { removeTempDir } from "./cleanup.ts";
import { testHome } from "./test-home.ts";
import type { Snapshot, TestArgs, TestResult } from "./thread-sync-v2-pc.ts";
import type { PcRoutines, RoutinePress } from "./two-pcs-worker.ts";

export const LOW = "1a000000-0000-4000-8000-000000000000";
export const MIDDLE = "5b000000-0000-4000-8000-000000000000";
export const HIGH = "fc000000-0000-4000-8000-000000000000";

const roots: string[] = [];
const pcs: TwoPc[] = [];

export interface TwoPc {
  folder: string;
  dataDir: string;
  writer: string;
  call<T extends TestResult | RoutinePress | PcRoutines = TestResult>(method: string, args?: TestArgs): Promise<T>;
  snapshot(): Promise<Snapshot>;
  close(): Promise<void>;
}

/** An empty folder that is gone after the test. */
function temp(): string {
  const root = mkdtempSync(join(testHome(), "two-pcs-"));
  roots.push(root);
  return root;
}

/** One made-up PC in its own worker. Its sync folder is its own, so the test decides when the other PC's files arrive. */
export function twoPc(deviceId: string, writer: string, { dataDir = temp(), folder = temp(), auto = false, preload = "" } = {}): TwoPc {
  const worker = new Worker(new URL(auto ? "./thread-sync-v2-pc.ts" : "./two-pcs-worker.ts", import.meta.url), {
    workerData: { folder, dataDir, deviceId, enabled: true, auto, writer },
    env: { ...process.env, OMB_DATA_DIR: dataDir, OMB_THREAD_SYNC_V2: "1" },
    execArgv: ["--experimental-strip-types", ...(preload ? [`--import=data:text/javascript,${encodeURIComponent(preload)}`] : [])],
  });
  type Value = TestResult | RoutinePress | PcRoutines;
  let sequence = 0;
  let gone: Error | undefined;
  const pending = new Map<number, { resolve(value: Value): void; reject(error: Error): void }>();
  const fail = (error: Error) => {
    gone ??= error;
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  };
  worker.on("message", ({ id, value, error }: { id: number; value: Value; error?: string }) => {
    const request = pending.get(id);
    pending.delete(id);
    if (error) request?.reject(new Error(error));
    else request?.resolve(value);
  });
  worker.on("error", (error) => fail(error instanceof Error ? error : new Error(String(error))));
  const exited = new Promise<void>((resolve) => worker.on("exit", (code) => {
    fail(new Error(`worker exited with code ${code}`));
    resolve();
  }));
  function call<T extends Value = TestResult>(method: string, args: TestArgs = {}): Promise<T> {
    return new Promise((resolve, reject) => {
      if (gone) return reject(gone);
      const id = ++sequence;
      // SAFETY: Test callers pair each fixture method with its declared response.
      pending.set(id, { resolve: (value) => resolve(value as T), reject });
      worker.postMessage({ id, method, args });
    });
  }
  const pc: TwoPc = {
    folder, dataDir, writer, call,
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
  pcs.push(pc);
  return pc;
}

/** Everything `from` has written so far arrives in the other PC's sync folder. */
export function arrives(from: TwoPc, to: TwoPc): void {
  const dir = join("threads-v2", "bot", "thread", from.writer);
  if (existsSync(join(from.folder, dir))) cpSync(join(from.folder, dir), join(to.folder, dir), { recursive: true });
}

/** `from` sends what it has, and `to` reads it. */
export async function deliver(from: TwoPc, to: TwoPc): Promise<void> {
  await from.call("flush");
  arrives(from, to);
  await to.call("pull");
}

let newest = 0;
/** Rows are dated as they are written, one after the other: the join of what was typed soon after a start passes older ones by. */
const now = () => newest = Math.max(Date.now(), newest + 1);
export const types = (pc: TwoPc, text: string, patch: Partial<Message> = {}) => pc.call<Message>("append", { text, at: now(), patch });
/** A bot's row as the app writes it: its words say what began the turn. */
export const says = (pc: TwoPc, text: string, patch: Partial<Message> = {}) => pc.call<Message>("append", { role: "bot", text, at: now(), patch: { replySource: "final_answer", ...(!patch.kind && { turnStart: "typed" }), ...patch } });
/** The app writes an edit twice: its turn adds the model it starts with. */
export async function edits(pc: TwoPc, row: Message, text = row.text!): Promise<Message> {
  const { id, at } = await pc.call<Message>("branch", { id: row.id, text });
  newest = Math.max(newest, at);
  return pc.call<Message>("patch", { id, patch: { turnModel: { instanceId: "test", model: "test" } } });
}

/** Every PC in turn sends what it has and the others read it, four times round. */
export async function meet(...pcs: TwoPc[]): Promise<void> {
  for (let round = 0; round < 4; round++) for (const pc of pcs) {
    await pc.call("flush");
    for (const other of pcs) if (other !== pc) {
      arrives(pc, other);
      await other.call("poll");
    }
  }
}

/** What `from` has written reaches `to` at once, also while either of them is busy. */
export async function copy(from: TwoPc, to: TwoPc): Promise<void> {
  await to.call("ingest", { batch: await from.call<LivePacketBatch>("packets") });
  await to.call("pull");
}

export const isNotice = (row: Message) => [CONFLICT_NOTICE, CONFLICT_NOTICE_V2].some((notice) => row.tool?.name === `error: ${notice}`);

/** The chat as its window shows it: the rows from the first to the newest on the visible line. */
export function visible(snapshot: Snapshot): Message[] {
  const byId = new Map(snapshot.rows.map((row) => [row.id, row]));
  const line: Message[] = [];
  for (let row = snapshot.leaf ? byId.get(snapshot.leaf) : undefined; row && !line.includes(row); row = row.parentId ? byId.get(row.parentId) : undefined) line.unshift(row);
  return line;
}

/** The versions of one row a PC still keeps side by side: one when both PCs agree, more when a choice is open. */
export function versions(pc: TwoPc, id: string): Message[] {
  const db = new DatabaseSync(join(pc.dataDir, "messages.db"), { readOnly: true });
  try {
    // SAFETY: Kept row versions carry validated chat rows.
    return db.prepare("SELECT json FROM sync_v2_frontier WHERE thread = 'thread' AND kind = 'row' AND row_id = ? ORDER BY writer").all(id)
      .map((row) => JSON.parse(String(row.json)).value as Message);
  } finally {
    db.close();
  }
}

/** The texts on the visible line, without the sync notice. */
export const texts = (snapshot: Snapshot) => visible(snapshot).filter((row) => !isNotice(row)).map((row) => row.text);

export async function closeTwoPcs(): Promise<void> {
  await Promise.all(pcs.splice(0).map((pc) => pc.close()));
  await Promise.all(roots.splice(0).map(removeTempDir));
}

/** How often this PC's log named typed lines that left the screen. */
export const named = (snapshot: Snapshot): number => snapshot.logs.filter((line) => line.includes("no longer shows")).length;
