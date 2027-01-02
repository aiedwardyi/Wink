import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { AccountService } from "./accounts.ts";
import type { InstanceConfigMap } from "./contracts.ts";
import { STATIC_CLAUDE_MODELS } from "./drivers/claude.ts";
import { claudeRateLimitWindows } from "./drivers/rate-limits.ts";
import type { Login } from "./limit-rotation.ts";
import { hasCapacity } from "./limit-wait.ts";
import { createSpawnUsage } from "./spawn-usage.ts";
import { testHome } from "./testing/test-home.ts";
import { createWorkerLaunch } from "./worker-launch.ts";
import { createWorkerMove } from "./worker-move.ts";

it.each([
  ["claude-opus-5-6", "seven_day_opus", "C"],
  ["claude-opus-5-6", "seven_day_sonnet", "B"],
  ["claude-sonnet-5-6", "seven_day_opus", "B"],
  ["claude-sonnet-5-6", "seven_day_sonnet", "C"],
] as const)("routes a %s helper past spent Main when B has spent only %s", async (model, spent, expected) => {
  const root = mkdtempSync(join(testHome(), "claude-spare-"));
  const environment = { CLAUDE_CONFIG_DIR: join(root, "claude") };
  const bases: InstanceConfigMap = { claude: { driver: "claudeAgent", environment } };
  const accounts = new AccountService(root, () => bases);
  const B = await accounts.identify((await accounts.add("claude")).id, "second");
  const C = await accounts.identify((await accounts.add("claude")).id, "third");
  const slots: Login[] = ["claude", B.id, C.id].map(id => ({ id, base: "claude", engine: "claude",
    generation: accounts.get(id)?.generation ?? 0, identity: id, loginKey: id }));
  const resetsAt = Date.now() + 3_600_000;
  const rateLimits = new Map(slots.map(({ id }) => [id, { observedAt: new Date().toISOString(),
    windows: claudeRateLimitWindows({ unifiedWindows: {
      five_hour: { utilization: id === "claude" ? 1 : 0.2, resetsAt },
      seven_day: { utilization: 0.2, resetsAt },
      [spent]: { utilization: id === B.id ? 1 : 0.2, resetsAt },
    } }) }]));
  const reading = (id: string) => ({ retryAt: 0, report: rateLimits.get(id) });
  expect(hasCapacity(reading(B.id), model, Date.now())).toBe(expected === "B");
  expect(hasCapacity(reading(C.id), model, Date.now())).toBe(true);
  const rotation = { snapshot: () => structuredClone(slots), login: (id: string) => slots.find(s => s.id === id),
    main: () => "claude", allowed: () => true, verify: async () => true, label: (s: Login) => s.id,
    stored: (id: string) => rateLimits.get(id) };
  const turn = { instanceId: "claude", driverKind: "claudeAgent" };
  const launch = createWorkerLaunch({ enabled: () => true, resolveWorkerTurn: () => turn,
    bases: () => bases, accounts: () => accounts.snapshot, available: () => true,
    usage: createSpawnUsage({ rateLimits, refresh: async () => ({}), save() {}, environment: () => environment }) });
  const prepare = createWorkerMove(launch, { rotation, models: () => STATIC_CLAUDE_MODELS,
    account: id => accounts.get(id), usage: async ({ selection }) => reading(selection.instanceId) });
  const worker = await prepare({ botId: "bot", command: `claude --model ${model} task`, environment: {} });
  expect(worker).toMatchObject({ kind: "managed", session: { model } });
  const target = expected === "B" ? B : C;
  expect(worker).toMatchObject({ account: { id: target.id }, environment: { CLAUDE_CONFIG_DIR: target.home } });
});
