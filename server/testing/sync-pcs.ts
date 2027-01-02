import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

import { removeTempDir } from "./cleanup.ts";
import { testHome } from "./test-home.ts";
import type { Snapshot, TestArgs, TestResult } from "./thread-sync-v2-pc.ts";

const roots: string[] = [];
const pcs: SyncPc[] = [];

export function syncFolder(): string {
  const root = mkdtempSync(join(testHome(), "sync-pcs-"));
  roots.push(root);
  return root;
}

export interface SyncPc {
  dataDir: string;
  call<T extends TestResult = TestResult>(method: string, args?: TestArgs): Promise<T>;
  snapshot(): Promise<Snapshot>;
  close(): Promise<void>;
}

/** One made-up PC in its own worker, with its own data folder, on a shared sync folder. */
export function syncPc(folder: string, deviceId: string, writer: string, dataDir = syncFolder()): SyncPc {
  const worker = new Worker(new URL("./thread-sync-v2-pc.ts", import.meta.url), {
    workerData: { folder, dataDir, deviceId, enabled: true, writer },
    env: { ...process.env, OMB_DATA_DIR: dataDir, OMB_THREAD_SYNC_V2: "1" },
    execArgv: ["--experimental-strip-types"],
  });
  let sequence = 0;
  let gone: Error | undefined;
  const pending = new Map<number, { resolve(value: TestResult): void; reject(error: Error): void }>();
  const fail = (error: Error) => {
    gone ??= error;
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  };
  worker.on("message", ({ id, value, error }: { id: number; value: TestResult; error?: string }) => {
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
  function call<T extends TestResult = TestResult>(method: string, args: TestArgs = {}): Promise<T> {
    return new Promise((resolve, reject) => {
      if (gone) return reject(gone);
      const id = ++sequence;
      // SAFETY: Test callers pair each fixture method with its declared response.
      pending.set(id, { resolve: (value) => resolve(value as T), reject });
      worker.postMessage({ id, method, args });
    });
  }
  const pc: SyncPc = {
    dataDir,
    call,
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

export async function closeSyncPcs(): Promise<void> {
  await Promise.all(pcs.splice(0).map((pc) => pc.close()));
  await Promise.all(roots.splice(0).map(removeTempDir));
}
