import { StatementSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { messageDatabase } from "./message-db.ts";
import { Store } from "./store.ts";
import { createThreadSyncV2Store } from "./thread-sync-v2-store.ts";

afterEach(() => vi.restoreAllMocks());

it("tells how chat sync stands without counting every line ever moved into it", async () => {
  const sync = createThreadSyncV2Store({
    store: new Store(() => ({ instanceId: "claude", model: "opus" })), dataDir: DATA_DIR, deviceId: "here", folder: () => null, enabled: () => true, target: () => null, bots: () => [],
    running: () => false, project: (message) => message, imported: () => {}, maintenance: () => {},
  })!;
  const asked: string[] = [];
  const { get } = StatementSync.prototype;
  vi.spyOn(StatementSync.prototype, "get").mockImplementation(function (this: StatementSync, ...args: unknown[]) {
    asked.push(this.sourceSQL);
    return Reflect.apply(get, this, args);
  });
  try {
    sync.migrationStatus();
    vi.restoreAllMocks();
    const plans = asked.flatMap((sql) => messageDatabase().prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((step) => String(step.detail)));
    expect(plans.length).toBeGreaterThan(0);
    expect(plans.filter((step) => step.startsWith("SCAN sync_v2_snapshot"))).toEqual([]);
  } finally {
    await sync.close();
  }
});
