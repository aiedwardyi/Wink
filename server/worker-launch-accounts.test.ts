import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { AccountService } from "./accounts.ts";
import { resolveAutomaticSelection } from "./automatic-selection.ts";
import { BotAccounts } from "./bot-accounts.ts";
import type { InstanceConfigMap } from "./contracts.ts";
import type { Login } from "./limit-rotation.ts";
import { createSpawnUsage } from "./spawn-usage.ts";
import { testHome } from "./testing/test-home.ts";
import { createWorkerLaunch } from "./worker-launch.ts";
import { createWorkerMove } from "./worker-move.ts";

async function fixture(base: "claude" | "antigravity" | "codex") {
  const root = mkdtempSync(join(testHome(), "launch-"));
  const bases: InstanceConfigMap = {
    claude: { driver: "claudeAgent", environment: { CLAUDE_CONFIG_DIR: join(root, "claude") } },
    codex: { driver: "codex", environment: { CODEX_HOME: join(root, "codex") } },
    antigravity: { driver: "antigravityAgent", environment: { HOME: root, USERPROFILE: root } },
  };
  const accounts = new AccountService(root, () => bases);
  const other = await accounts.identify((await accounts.add(base)).id, "second");
  const model = base === "codex" ? "gpt-6.3-astra" : base === "claude" ? "opus" : "gemini-4-hydrogen-medium";
  const models = (id: string) => ({ default: base === "codex" && id === other.id ? "gpt-6.2-sol" : model, options: [] });
  const registry = { accountAvailable: () => true, accountBlocked: () => false,
    get: (id: string) => ({ account: accounts.get(id), driverKind: bases[base].driver, models: models(id) }) };
  const slots: Login[] = [base, other.id].map(id => ({ id, base, engine: base === "antigravity" ? "gemini" : base,
    generation: accounts.get(id)?.generation ?? 0, identity: id, loginKey: id }));
  const rateLimits = new Map(slots.map(({ id }) => [id, { observedAt: new Date().toISOString(),
    windows: ["five_hour", "seven_day"].map(name => ({ id: name, usedPercent: id === base ? 100 : 20, resetsAt: null })) }]));
  const rotation = { snapshot: () => slots, login: (id: string) => slots.find(slot => slot.id === id), main: () => base,
    offers: (id: string, name: string) => models(id).default === name,
    allowed: () => true, verify: async () => true, label: (slot: Login) => slot.id, stored: (id: string) => rateLimits.get(id) };
  // SAFETY: resolving a launch reads only the registry methods above and no saved bots.
  const bots = new BotAccounts(accounts, registry as never, {} as never, { captured: () => null, rotation: () => rotation });
  expect(bots.mainAccount(base)).toBeUndefined();
  const turn = { instanceId: "claude", driverKind: "claudeAgent" };
  const launch = createWorkerLaunch({ enabled: () => true, resolveWorkerTurn: () => turn, bases: () => bases, available: () => true,
    mainAccount: of => bots.mainAccount(of), nameOf: id => id, accounts: () => accounts.snapshot,
    usage: createSpawnUsage({ rateLimits, refresh: async () => ({}), save() {}, environment: () => ({}) }) });
  const prepare = createWorkerMove(launch, { rotation, models, account: id => accounts.get(id),
    usage: async ({ selection }) => ({ retryAt: 0, report: rateLimits.get(selection.instanceId) }) });
  return { prepare, bots, other, rotation, rateLimits, model };
}

it("uses a spare with no listed Astra for both a fresh Auto chat and a new helper at a limit", async () => {
  const { prepare, bots, other, model } = await fixture("codex");
  const modelSelection = { mode: "automatic" as const, instanceId: "codex", model };
  expect.soft(bots.resolve({ modelSelection }, [], true)).toMatchObject({ instanceId: other.id, model });
  const worker = await prepare({ botId: "bot", command: "codex --model " + model + " task", environment: {} });
  expect(worker).toMatchObject({ kind: "managed", account: { id: other.id } });
});

it.each([["antigravity", "agy -i task"], ["claude", "claude task"]] as const)("launches the %s helper past the exhausted original Main from a Claude turn", async (base, command) => {
  const { prepare, other } = await fixture(base);
  const worker = await prepare({ botId: "bot", command, environment: {} });
  expect(worker).toMatchObject({ kind: "managed", account: { id: other.id, generation: other.generation } });
  expect(worker && "line" in worker && worker.line).toContain(`${base} has no usage left this week, so this helper uses ${other.id}.`);
});

it.each(["claude", "antigravity"] as const)("dispatches a fresh Auto chat on a %s sibling with room without changing Main", async base => {
  const { bots, rotation, other, rateLimits, model } = await fixture(base);
  const current = { mode: "automatic" as const, instanceId: base, model };
  const candidates = rotation.snapshot().map(({ id }) => bots.automaticCandidate({ instanceId: id, driverKind: base === "claude" ? "claudeAgent" : "antigravityAgent",
    accountOf: id === other.id ? base : undefined, available: true, authenticated: true, capabilities: {}, defaultModel: model,
    rateLimits: rateLimits.get(id)?.windows }, () => undefined));
  const modelSelection = resolveAutomaticSelection({ candidates, current, requireAccess: true })!;
  expect(bots.resolve({ modelSelection }, [], true)).toMatchObject({ instanceId: other.id, model });
  expect(bots.mainAccount(base)).toBeUndefined();
  expect(bots.resolve({ modelSelection }).instanceId).toBe(base);
  rotation.allowed = () => false;
  expect(bots.resolve({ modelSelection }, [], true).instanceId).toBe(base);
});

it.each(["used up", "signed out"] as const)("takes over onto the ready spare in the same way for pinned chat, Keep Going, and helper when Main is %s", async (why) => {
  const { prepare, bots, other, rotation, rateLimits, model } = await fixture("claude");
  const pinned = { mode: "pinned" as const, instanceId: "claude", model };
  if (why === "signed out") {
    rateLimits.set("claude", { observedAt: new Date().toISOString(), windows: [{ id: "five_hour", usedPercent: 10, resetsAt: null }] });
    const baseSlots = rotation.snapshot();
    const signedOutSlot = baseSlots.find(slot => slot.id === "claude")!;
    Object.assign(rotation, {
      signedOut: (id: string) => id === "claude" ? signedOutSlot : undefined,
      snapshot: (_refused?: string, source?: Login) => [
        ...(source ? [source] : []),
        ...baseSlots.filter(slot => slot.id !== "claude"),
      ],
    });
  }
  expect(bots.resolve({ modelSelection: pinned }, [], true)).toMatchObject({ instanceId: other.id, model });
  expect(bots.forWake({ modelSelection: pinned } as never, pinned)).toMatchObject({ instanceId: other.id, model });
  if (why === "used up") {
    const worker = await prepare({ botId: "bot", command: "claude task", environment: {} });
    expect(worker).toMatchObject({ kind: "managed", account: { id: other.id } });
  }
});
