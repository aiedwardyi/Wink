import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";

import { closeMessageDb, messageDatabase, scanThreadRows } from "./message-db.ts";
import { offPath, onActivePath } from "./thread-sync-path.ts";
import { createSyncEngine, syncOptionsSchema } from "./thread-sync-v2-engine.ts";
import { createThreadMigration } from "./thread-sync-v2-migration.ts";
import type { SyncRequest } from "./thread-sync-v2.ts";

const options = syncOptionsSchema.parse(workerData);
mkdirSync(options.dataDir, { recursive: true });
const ownership = options.staged ? null : new DatabaseSync(join(options.dataDir, "thread-sync-v2-owner.db"));
ownership?.exec("BEGIN EXCLUSIVE");
const engine = createSyncEngine(options);
const migration = createThreadMigration(options, engine);

const writer = String(messageDatabase().prepare("SELECT writer FROM sync_v2_identity WHERE id = 1").get()!.writer);

let queue = Promise.resolve();
const reading = new Map<number, ReturnType<typeof engine.pullFiles>>();
parentPort!.on("message", (request: SyncRequest & { id: number }) => {
  queue = queue.then(() => dispatch(request));
});

async function dispatch(request: SyncRequest & { id: number }): Promise<void> {
  const { id } = request;
  try {
    let value: unknown;
    switch (request.method) {
      case "commit": value = engine.commit(...request.args); break;
      case "recover": value = engine.recover(...request.args); break;
      case "flush": value = engine.flush(...request.args); break;
      case "pull":
      case "more": {
        const files = request.method === "pull" ? engine.pullFiles(...request.args) : reading.get(id)!;
        reading.delete(id);
        const step = files.next();
        if (!step.done) {
          reading.set(id, files);
          parentPort!.postMessage({ id, more: true });
          return;
        }
        value = step.value;
        break;
      }
      case "relay": engine.relay(...request.args); break;
      case "scan": value = scanThreadRows(...request.args); break;
      case "variants": value = engine.variants(...request.args); break;
      case "lookHeads": engine.lookHeads(...request.args); break;
      case "state": value = engine.state(...request.args); break;
      case "changes": value = engine.changes(...request.args); break;
      case "settledQuestions": value = engine.settledQuestions(...request.args); break;
      case "threads": value = engine.threads(...request.args); break;
      case "onPath": value = onActivePath(messageDatabase(), ...request.args); break;
      case "offPath": value = offPath(messageDatabase(), ...request.args); break;
      case "split": value = (await import("./thread-sync-v2-split.ts")).findSplit(messageDatabase(), engine, { writer, deviceId: options.deviceId }, ...request.args); break;
      case "unseen": value = (await import("./thread-sync-v2-split.ts")).findUnseen(messageDatabase(), engine, { writer, deviceId: options.deviceId }, ...request.args); break;
      case "alongside": value = (await import("./thread-sync-v2-split.ts")).findAlongside(messageDatabase(), engine, ...request.args); break;
      case "conflicts": value = (await import("./thread-sync-v2-split.ts")).findConflicts(messageDatabase(), engine, ...request.args); break;
      case "leftLines": value = (await import("./thread-sync-v2-split.ts")).findLeftLines(messageDatabase(), engine, ...request.args); break;
      case "merge": value = (await import("./thread-sync-v2-split.ts")).findConcurrentMerge(messageDatabase(), engine, { writer }, ...request.args); break;
      case "legacyThreads": value = migration.discover(...request.args); break;
      case "migrate": value = await migration.step(...request.args); break;
      case "close":
        closeMessageDb();
        ownership?.close();
        parentPort!.postMessage({ id });
        parentPort!.close();
        return;
      default: throw new Error("Unknown sync operation");
    }
    parentPort!.postMessage({ id, value });
  } catch (error) {
    parentPort!.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
}
