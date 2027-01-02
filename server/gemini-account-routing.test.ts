import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { AccountService } from "./accounts.ts";
import { resolveAutomaticSelection } from "./automatic-selection.ts";
import { BotAccounts } from "./bot-accounts.ts";
import type { InstanceConfigMap } from "./contracts.ts";
import { modelWindows, type Login } from "./limit-rotation.ts";
import type { RateLimitsMap } from "./rate-limits-store.ts";
import { createSpawnUsage } from "./spawn-usage.ts";
import { testHome } from "./testing/test-home.ts";
import { createUsageRefresh } from "./usage-refresh.ts";
import { createWorkerLaunch } from "./worker-launch.ts";
import { createWorkerMove } from "./worker-move.ts";
import { baseAccount } from "./worker-resume.ts";

const base = "antigravity";
const model = "gemini-4-hydrogen-medium";
const driverKind = "antigravityAgent";

async function fixture(mainGemini: number, mainThirdParty: number, spareThirdParty: number, requested = model) {
  const root = mkdtempSync(join(testHome(), "gemini-routing-"));
  const environment = { HOME: root, USERPROFILE: root };
  const bases: InstanceConfigMap = { [base]: { driver: driverKind, environment } };
  const accounts = new AccountService(root, () => bases);
  const other = await accounts.identify((await accounts.add(base)).id, "second");
  const models = { default: model, options: [{ id: requested, label: requested }] };
  const rateLimits: RateLimitsMap = new Map();
  function group(name: string, left: number) {
    return { name, buckets: ["5h", "weekly"].map(id => ({
      id, remaining_fraction: id === "5h" ? left : 0.8, reset_time: new Date(Date.now() + 3_600_000).toISOString(),
    })) };
  }
  const slots: Login[] = [base, other.id].map(id => ({ id, base, engine: "gemini",
    generation: accounts.get(id)?.generation ?? 0, identity: id, loginKey: id }));
  for (const slot of slots) {
    const main = slot.id === base;
    const refresh = createUsageRefresh({ antigravity: async () => ({ groups: [
      group("Gemini Models", main ? mainGemini : 0.8),
      group("Claude and GPT models", main ? mainThirdParty : spareThirdParty),
    ] }) });
    const result = await refresh(driverKind, { instanceId: slot.id, environment, account: accounts.get(slot.id) });
    expect(result.report?.poolWindows).toHaveLength(4);
    rateLimits.set(slot.id, result.report!);
    expect(modelWindows(result.report, model)?.find(w => w.id === "gemini:five_hour")?.usedPercent)
      .toBe(main ? 100 - 100 * mainGemini : 20);
  }
  const rotation = { snapshot: () => structuredClone(slots), login: (id: string) => slots.find(s => s.id === id),
    main: () => base, allowed: () => true, verify: async () => true, label: (slot: Login) => slot.id,
    stored: (id: string) => rateLimits.get(id) };
  const registry = { accountAvailable: () => true, accountBlocked: () => false,
    get: (id: string) => ({ account: accounts.get(id), driverKind, models }) };
  // SAFETY: resolution uses the stub registry above and no saved bots.
  const bots = new BotAccounts(accounts, registry as never, {} as never, { captured: () => null, rotation: () => rotation });
  const account = (id: string) => id === base ? baseAccount(id, driverKind, environment) : accounts.get(id);
  const turn = { instanceId: "claude", driverKind: "claudeAgent" };
  const launch = createWorkerLaunch({ enabled: () => true, bases: () => bases, available: () => true,
    resolveWorkerTurn: () => turn, geminiModels: () => models,
    mainAccount: of => bots.mainAccount(of), accounts: () => accounts.snapshot, resumeAccount: account,
    usage: createSpawnUsage({ rateLimits, refresh: async () => ({}), save() {}, environment: () => environment }) });
  const prepare = createWorkerMove(launch, { rotation, models: () => models, account,
    usage: async ({ selection }) => ({ retryAt: 0, report: rateLimits.get(selection.instanceId) }) });
  const candidates = slots.map(({ id }) => bots.automaticCandidate({ instanceId: id, driverKind,
    accountOf: id === other.id ? base : undefined, available: true, authenticated: true, capabilities: {},
    defaultModel: model, rateLimits: rateLimits.get(id)?.windows }, () => undefined));
  const current = { mode: "automatic" as const, instanceId: base, model: requested };
  const modelSelection = resolveAutomaticSelection({ candidates, current, requireAccess: true })!;
  return { prepare, other, auto: () => bots.resolve({ modelSelection }, [], true) };
}

it("keeps a fresh Auto chat on Main when only its Claude/GPT pool is spent", async () => {
  const f = await fixture(0.8, 0, 0.8);
  expect(f.auto()).toMatchObject({ instanceId: base, model });
});

it("keeps a new Gemini helper on Main when only its Claude/GPT pool is spent", async () => {
  const f = await fixture(0.8, 0, 0.8);
  const worker = await f.prepare({ botId: "bot", command: `agy --model ${model} -i task`, environment: {} });
  expect(worker).toMatchObject({ kind: "managed", account: { id: base, generation: 0 } });
  expect(worker && "line" in worker && worker.line).toContain("5h 80%");
});

it.each(["claude-sonnet-4", "gpt-5"])("keeps Auto and a helper on Main for %s when only Gemini is spent", async requested => {
  const f = await fixture(0, 0.8, 0.8, requested);
  expect(f.auto()).toMatchObject({ instanceId: base, model: requested });
  const worker = await f.prepare({ botId: "bot", command: `agy --model=${requested} -i task`, environment: {} });
  expect(worker).toMatchObject({ kind: "managed", account: { id: base }, session: { model: requested } });
});

it("uses the spare's Gemini pool for Auto and a new helper when Main is spent", async () => {
  const f = await fixture(0, 0.8, 0);
  expect(f.auto()).toMatchObject({ instanceId: f.other.id, model });
  const worker = await f.prepare({ botId: "bot", command: `agy -m ${model} -i task`, environment: {} });
  expect(worker).toMatchObject({ kind: "managed", account: { id: f.other.id } });
});

it("moves a spent Gemini helper to a login with Gemini quota even if its Claude/GPT pool is spent", async () => {
  const move = (f: Awaited<ReturnType<typeof fixture>>) => f.prepare({ botId: "bot", command: "agy", environment: {}, move: {
    engine: "agy", accountId: base, accountGeneration: 0, nativeId: null, model,
    template: { executable: "agy", args: ["--model", model, "-i", "task"] },
  } });
  const control = await fixture(0, 0.8, 0.8);
  expect(await move(control)).toMatchObject({ kind: "managed", account: { id: control.other.id } });
  const f = await fixture(0, 0.8, 0);
  expect(await move(f)).toMatchObject({ kind: "managed", account: { id: f.other.id } });
});
