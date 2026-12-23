import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, expect, it } from "vitest";
import { prepareModelContext } from "./context-compaction.ts";
import type { Message } from "./store.ts";
import { removeTestData, testHome } from "./testing/test-home.ts";
import type { Snapshot, TestArgs, TestResult } from "./testing/thread-sync-v2-pc.ts";

const roots: string[] = [];
const syncPeers: Array<{ close(): Promise<void> }> = [];

const temp = (prefix = "branch-merge-") => {
  const dir = mkdtempSync(join(testHome(), prefix));
  roots.push(dir);
  return dir;
};

function pc(folder: string, deviceId: string, writer?: string) {
  const dataDir = temp(`pc-${deviceId}-`);
  const worker = new Worker(new URL("./testing/thread-sync-v2-pc.ts", import.meta.url), {
    workerData: { folder, dataDir, deviceId, enabled: true, legacy: false, auto: false, writer },
    env: { ...process.env, OMB_DATA_DIR: dataDir, OMB_THREAD_SYNC_V2: "1" },
    execArgv: ["--experimental-strip-types"],
  });
  let seq = 0;
  const pending = new Map<number, { resolve(value: TestResult): void; reject(error: Error): void }>();
  let gone: Error | undefined;
  worker.on("message", ({ id, value, error }: { id: number; value: TestResult; error?: string }) => {
    const req = pending.get(id);
    pending.delete(id);
    if (error) req?.reject(new Error(error));
    else req?.resolve(value);
  });
  worker.on("error", (error) => {
    gone = error instanceof Error ? error : new Error(String(error));
    for (const req of pending.values()) req.reject(gone);
    pending.clear();
  });
  const exited = new Promise<void>((resolve) => worker.on("exit", (code) => {
    gone = new Error(`worker exited (${code})`);
    for (const req of pending.values()) req.reject(gone);
    pending.clear();
    resolve();
  }));
  function call<T extends TestResult = TestResult>(method: string, args: TestArgs = {}): Promise<T> {
    if (gone) return Promise.reject(gone);
    return new Promise((resolve, reject) => {
      const id = ++seq;
      // SAFETY: Test callers match each fixture method with its response type.
      pending.set(id, { resolve: (value) => resolve(value as T), reject });
      worker.postMessage({ id, method, args });
    });
  }
  const handle = {
    call,
    dataDir,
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
  syncPeers.push(handle);
  return handle;
}

function activeRows(snapshot: Snapshot): Message[] {
  const byId = new Map(snapshot.rows.map((row) => [row.id, row]));
  const chain: Message[] = [];
  const seen = new Set<string>();
  for (let id = snapshot.leaf; id && !seen.has(id); ) {
    seen.add(id);
    const row = byId.get(id);
    if (!row) break;
    chain.unshift(row);
    id = row.parentId ?? null;
  }
  return chain;
}

afterEach(async () => {
  await Promise.all(syncPeers.splice(0).map(peer => peer.close()));
  for (const dir of roots.splice(0)) removeTestData(dir);
});

it("replays a merged instruction after switching back to the version with a saved summary", async () => {
  const folder = temp();
  const a = pc(folder, "a");
  const b = pc(folder, "b");
  const append = (peer: typeof a, role: Message["role"], text: string, at: number) =>
    peer.call<Message>("append", { role, text, at });
  const t = Date.now() - 86_400_000;
  await append(a, "bot", "We are planning a conference.", t);
  await a.call("flush");
  await b.call("pull");
  const instruction = "Use only the south entrance at Thornfield.";
  const user = await append(a, "user", instruction, t + 1_000);
  await append(a, "bot", "Understood.", t + 2_000);
  await append(a, "user", "Check the delivery schedule.", t + 3_000);
  await append(a, "bot", "Deliveries start at noon.", t + 4_000);
  await append(a, "user", "Write the check-in plan next.", t + 5_000);
  await append(a, "bot", "I have a draft.", t + 6_000);

  await append(b, "bot", "The attendance report is ready.", t + 7_000);
  const report = await append(b, "bot", "Attendance by workshop. ".repeat(1_500), t + 8_000);
  const original = await append(b, "user", "How many attendees in total?", t + 9_000);
  await append(b, "bot", "Total attendance is 400.", t + 10_000);
  const source = activeRows(await b.snapshot());
  expect(source.some(row => row.id === user.id)).toBe(false);
  const summary = await prepareModelContext({
    messages: source, contextWindow: 8_192, taskRecordText: "",
    summarize: async () => "SUMMARY\nThe conference attendance report is ready.",
  });
  if (summary.status !== "ready" || !summary.compaction) throw new Error("expected a saved summary");
  expect(summary.compaction.coveredThroughId).toBe(report.id);
  const saved = await b.call<Message>("compaction", { compaction: summary.compaction });
  const edit = await b.call<Message>("branch", { id: original.id, text: "How many on Friday?" });
  await append(b, "bot", "Friday attendance is 250.", edit.at + 1);
  await b.call("flush");
  await a.call("pull");
  await a.call("flush");
  await b.call("pull");
  const merged = activeRows(await b.snapshot());
  expect(merged.map(row => row.id)).toContain(edit.id);
  expect(merged.map(row => row.id)).toContain(user.id);
  expect(merged.map(row => row.id)).not.toContain(saved.id);
  await b.call("head", { id: original.id });
  const restored = activeRows(await b.snapshot());
  const ids = restored.map(row => row.id);
  expect(ids).toContain(saved.id);
  expect(ids).toContain(user.id);
  expect(ids.indexOf(user.id)).toBeLessThan(ids.indexOf(report.id));
  const replay = await prepareModelContext({ messages: restored, contextWindow: 200_000, taskRecordText: "" });
  if (replay.status !== "ready") throw new Error(replay.status);
  expect(replay.transcript.map(row => row.text)).toContain(instruction);
  expect(replay.transcript.filter(row => row.text === instruction)).toHaveLength(1);
}, 60_000);
