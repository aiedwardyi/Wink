import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { modelLimitReached } from "../shared/usage-limits.ts";
import { AccountService } from "./accounts.ts";
import { DATA_DIR } from "./config.ts";
import type { Login } from "./limit-rotation.ts";
import { hasCapacity } from "./limit-wait.ts";
import type { RateLimitsMap } from "./rate-limits-store.ts";
import { createSpawnUsage } from "./spawn-usage.ts";
import { createUsageRefresh } from "./usage-refresh.ts";
import { createWorkerLaunch } from "./worker-launch.ts";
import { createWorkerMove } from "./worker-move.ts";

vi.mock("./env-path.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./env-path.ts")>()),
  augmentedPath: () => "", cliLauncher: () => null,
}));

it("starts a new Luna helper on the spare when the free Main monthly window is spent", async () => {
  const now = Date.now();
  const root = join(DATA_DIR, "luna");
  const configs = { codex: { driver: "codex", environment: { CODEX_HOME: join(root, "main") } } };
  const accounts = new AccountService(root, () => configs);
  const backup = await accounts.identify((await accounts.add("codex")).id, "spare");
  const model = "gpt-6-luna";
  const rateLimits: RateLimitsMap = new Map();
  const read = async (minutes: number, usedPercent: number) => {
    const refresh = createUsageRefresh({ now: () => now, rpc: async () => ({ rateLimits: {
      planType: "free", primary: { usedPercent, windowDurationMins: minutes, resetsAt: now / 1000 + 3600 }, secondary: null,
    } }) });
    const { report } = await refresh("codex", { instanceId: "codex" });
    return report!;
  };
  const turn = { instanceId: "claude", driverKind: "claudeAgent" };
  const slots: Login[] = ["codex", backup.id].map(id => ({
    id, engine: "codex", base: "codex", generation: id === "codex" ? 0 : backup.generation, identity: id, loginKey: id,
  }));
  const usage = createSpawnUsage({ rateLimits, now: () => now, refresh: async () => ({}), save() {}, environment: () => ({}) });
  const prepare = createWorkerMove(createWorkerLaunch({
    enabled: () => true, resolveWorkerTurn: () => turn, bases: () => configs, available: () => true, usage,
  }), {
    rotation: {
      snapshot: () => slots, login: id => slots.find(slot => slot.id === id), allowed: () => true,
      stored: id => rateLimits.get(id), verify: async () => true, main: () => "codex", label: slot => slot.id,
    },
    usage: async row => ({ report: rateLimits.get(row.selection.instanceId), retryAt: 0 }),
    account: id => id === backup.id ? backup : undefined, models: () => undefined, now: () => now,
  });
  const input = { botId: "bot", command: "codex --model gpt-6-luna 'task'", environment: {} };
  rateLimits.set(backup.id, await read(43_200, 10));
  rateLimits.set("codex", await read(300, 100));
  expect(await prepare(input)).toMatchObject({ kind: "managed", account: { id: backup.id } });
  const report = await read(43_200, 100);
  rateLimits.set("codex", report);
  expect(report).toMatchObject({ singleWindow: true, planType: "free" });
  expect(modelLimitReached(report.windows, model, now)).toBe(true);
  expect(hasCapacity({ report, retryAt: 0 }, model, now)).toBe(false);
  expect(await prepare(input)).toMatchObject({ kind: "managed", account: { id: backup.id } });
});
