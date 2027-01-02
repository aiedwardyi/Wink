import { existsSync } from "node:fs";
import { MessageChannel, Worker } from "node:worker_threads";

import type { MemorySyncLedger } from "./memory-sync.ts";
import type { helperLogs } from "./drivers/antigravity-auth.ts";

export type FolderCheck =
  | { board: string }
  | { logs: string; run: string; before?: string[]; owner?: string; held?: boolean }
  | { folder: string; bot: string; workspace: string; ledger: MemorySyncLedger; host: string; now: number };

let reader: Worker | undefined;

function start() {
  const source = new URL("./folder-check-worker.ts", import.meta.url);
  const entry = existsSync(source) ? source : new URL("./folder-check-worker.js", import.meta.url);
  const worker = new Worker(entry, { execArgv: entry.pathname.endsWith(".ts") ? ["--experimental-strip-types"] : [] });
  worker.unref();
  worker.once("error", (error) => console.warn("folder check failed", error));
  worker.once("exit", () => { if (reader === worker) reader = undefined; });
  return worker;
}

export function checkFolder(input: Extract<FolderCheck, { logs: string }>): Promise<ReturnType<typeof helperLogs> | undefined>;
export function checkFolder(input: Exclude<FolderCheck, { logs: string }>): Promise<string | boolean | undefined>;
export function checkFolder(input: FolderCheck): Promise<string | boolean | ReturnType<typeof helperLogs> | undefined> {
  return new Promise((resolve) => {
    const worker = reader ??= start();
    const { port1, port2 } = new MessageChannel();
    port1.once("message", resolve);
    port1.once("close", () => resolve(undefined));
    worker.postMessage({ input, port: port2 }, [port2]);
  });
}
