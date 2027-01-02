import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { AccountService } from "./accounts.ts";
import { BotAccounts } from "./bot-accounts.ts";
import { DATA_DIR, ensureDirs, instanceConfigs } from "./config.ts";
import type { InstanceConfigMap, ProviderInstance } from "./contracts.ts";
import { ProviderRegistry } from "./harness/registry.ts";
import { chooseHandoff, recoverAccount, showSignOutSwitch, signedOutLogin, subscriptionLabel, subscriptionLogin } from "./limit-handoff.ts";
import type { Login } from "./limit-rotation.ts";
import type { LimitWait } from "./limit-wait-store.ts";
import { LimitWaits } from "./limit-wait.ts";
import { usageMovePatch } from "./pending-model.ts";
import { Store, type BotRecord } from "./store.ts";
import { makeFakeDriver } from "./testing/fake-driver.ts";

type Plan = "paid" | "free" | "signed out";
const registries: ProviderRegistry[] = [];
afterEach(async () => { await Promise.all(registries.splice(0).map((registry) => registry.disposeAll())); });

async function world(main: Plan, { second, codex = false, mode = "pinned" }: { second?: Plan; codex?: boolean; mode?: "pinned" | "automatic" }) {
  ensureDirs();
  const root = mkdtempSync(join(DATA_DIR, "free-account-"));
  const bases: InstanceConfigMap = { claude: { driver: "claudeAgent", config: {} }, ...(codex && { codex: { driver: "codex", config: {} } }) };
  const accounts = new AccountService(root, () => bases);
  const plans = new Map<string, Plan>([["claude", main], ["codex", "paid"]]);
  if (second) {
    const { id } = await accounts.add("claude");
    await accounts.identify(id, "second-user");
    plans.set(id, second);
  }
  const drivers = ["claudeAgent", "codex"].map((kind) => {
    const { driver } = makeFakeDriver({ kind, effortLevels: ["low", "medium", "high"] });
    const create = driver.create;
    driver.create = async (input) => ({ ...await create(input), account: input.account, snapshot: async () => {
      const plan = plans.get(input.instanceId)!;
      const who = accounts.get(input.instanceId)?.identity ?? `${input.instanceId}-user`;
      if (plan === "signed out") return { state: "available", authenticated: false };
      return { state: "available", authenticated: true, accountIdentity: who, account: `${who}@example.test`, ...(plan === "free" && { reason: "inactive_subscription" }) };
    } });
    return driver;
  });
  const configs = () => instanceConfigs({ instances: bases }, accounts.snapshot);
  const registry = new ProviderRegistry(drivers);
  registries.push(registry);
  await registry.load(configs());
  await registry.describe({ refresh: true });
  const store = new Store(() => ({ instanceId: "claude", model: "claudeAgent-1", mode, effort: "high" }));
  store.bots.length = 0;
  const bot = store.createBot({ name: "Scout" }, { seedMessages: false });
  const bots = new BotAccounts(accounts, registry, store, { captured: () => null, geminiKeyMode: () => false });
  // Codex reads its login from a file of the real program; the stand-in is always a paid one.
  const login = (id: string): Login | undefined => id === "codex" ? { id, base: id, engine: "codex", generation: 0, identity: "codex-user", loginKey: "codex-user" }
    : subscriptionLogin(id, configs()[id], registry, accounts, () => false);
  const waits: LimitWaits = new LimitWaits({
    file: join(root, "waits.json"), deviceId: () => "here",
    current: () => ({ threadId: bot.threadId, controlKey: "bot", busy: false }),
    rotation: {
      login, signedOut: (id) => signedOutLogin(id, registry, accounts),
      snapshot: (_, source) => Object.keys(configs()).flatMap((id) => source?.id === id ? source : login(id) ?? []),
      main: (base) => accounts.defaultFor(base) ?? base, allowed: () => true, verify: async () => true,
      eligible: (slot, row) => slot.base !== "claude" || bots.canRotate(slot.id, { ...row.selection, instanceId: slot.id }, () => [], bot),
      current: () => true, control: () => "bot",
      label: (slot, row) => subscriptionLabel(slot, row, { number: accounts.get(slot.id) ? 2 : 1, nickname: null }, undefined),
      commit: async (id, guard) => { await accounts.setDefault("claude", id, guard); },
    },
    handoff: (row, slots, refresh) => chooseHandoff(row, slots, bot, {
      accounts, registry, botAccounts: bots, automaticRequirements: () => [], control: () => "bot",
      candidate: (instance) => ({ instanceId: instance.instanceId, driverKind: instance.driverKind, defaultModel: instance.models.default,
        authenticated: registry.accountSnapshot(instance.instanceId)?.authenticated, available: registry.accountSnapshot(instance.instanceId)?.state === "available", capabilities: {} }),
      activate: (choice) => { store.patchBot(bot.id, usageMovePatch(bot, choice, refresh ? row.threadId : undefined)); },
    }),
    usage: async () => ({ retryAt: 0, report: { observedAt: new Date().toISOString(), singleWindow: true, windows: [{ id: "seven_day", usedPercent: 11, resetsAt: null }] } }),
    changed: (row, usageWait) => { if (usageWait?.signedOut) showSignOutSwitch(store, bots, row, usageWait); },
    dispatch: async () => { throw new Error("Opening a chat sends nothing"); },
  });
  return {
    registry,
    send: () => recoverAccount(waits, bots, registry, bot, bot.threadId, () => true),
    // What the chat view asks for when it opens: POST .../recover-account
    open: async () => Boolean(await recoverAccount(waits, bots, registry, bot, bot.threadId, () => true, bots.catalogInstanceId(bot.modelSelection))),
    uses: () => { const { instanceId, model, mode } = store.bot(bot.id)!.modelSelection; return `${instanceId}/${model}/${mode}`; },
    runsOn: () => { const { instanceId } = bots.resolve(store.bot(bot.id)!); return accounts.get(instanceId) ? "Claude 2" : instanceId; },
    line: () => store.messagesFor(bot.threadId).flatMap((row) => row.tool ?? []),
  };
}

it.each(["automatic", "pinned"] as const)("keeps the same Astra when the spare becomes Main in %s mode", mode => {
  const model = "gpt-6.2-astra";
  const account = { id: "other", of: "codex", state: "ready" };
  const instance = { instanceId: account.id, driverKind: "codex", account, adapter: { capabilities: {} },
    models: { default: model, options: [{ id: model, label: model }] }, modelForTurn: () => model } as unknown as ProviderInstance;
  const slot: Login = { id: account.id, base: account.of, engine: "codex", generation: 1, identity: "second", loginKey: "second" };
  let main = "codex";
  const accounts = { drains: {}, list: () => [account], get: (id: string) => id === account.id ? account : undefined,
    defaultFor: () => main === "codex" ? undefined : main } as unknown as AccountService;
  const registry = { get: () => instance, accountAvailable: () => true } as unknown as ProviderRegistry;
  const botAccounts = new BotAccounts(accounts, registry, { bots: [] } as unknown as Store, { captured: () => null });
  const selection = { instanceId: "claude", model: "claude-opus-5-6", mode };
  const pick = () => chooseHandoff({ selection } as LimitWait, [{ ...slot, mainId: main }], { modelSelection: selection } as BotRecord, {
    accounts, registry, botAccounts, automaticRequirements: () => [], control: () => "bot", activate: () => {},
    candidate: () => ({ instanceId: account.id, driverKind: "codex", defaultModel: model, authenticated: true, available: true, capabilities: {} }),
  })?.selection;
  const spare = pick();
  expect(spare).toMatchObject({ instanceId: account.id, mode, model });
  main = account.id;
  expect(pick()).toEqual(spare);
});

it("waits for a new terminal login before handing a line to another account", async () => {
  const w = await world("signed out", { second: "paid" });
  const live = w.registry.get("claude")!;
  live.snapshot = async () => ({ state: "available", signInPending: true });
  await w.registry.recheck("claude");
  let answer!: () => void;
  const check = new Promise<void>((resolve) => { answer = resolve; });
  live.afterSignInCheck = async (work) => {
    await check;
    live.snapshot = async () => ({ state: "available", authenticated: true });
    await w.registry.recheck("claude");
    return work({ authenticated: true });
  };
  const recovery = w.send();
  answer();
  expect(await recovery).toBe(false);
  expect(w.runsOn()).toBe("claude");
});

it("leaves a hand-picked Claude model alone when its chat opens while Claude has no plan", async () => {
  const w = await world("free", { codex: true });
  const before = w.uses();
  expect(await w.open()).toBe(false);
  expect(w.uses()).toBe(before);
  expect(w.line()).toEqual([]);
});

it("goes over to a paid second Claude with the same model", async () => {
  const w = await world("free", { second: "paid", codex: true });
  const before = w.uses();
  expect(await w.open()).toBe(true);
  expect(w.uses()).toBe(before);
  expect(w.runsOn()).toBe("Claude 2");
});

it.each([["free", "automatic"], ["signed out", "pinned"], ["signed out", "automatic"]] as const)("moves to Codex when the chat opens, Claude %s, model %s", async (plan, mode) => {
  const w = await world(plan, { codex: true, mode });
  expect(await w.open()).toBe(true);
  expect(w.runsOn()).toBe("codex");
});

it.each([["free", true], ["signed out", undefined]] as const)("marks the row after going over from a Claude that is %s", async (plan, free) => {
  const w = await world(plan, { second: "paid" });
  expect(await w.open()).toBe(true);
  expect(w.line().map((tool) => tool.usageWait)).toEqual([expect.objectContaining({ account: "Claude 2", signedOut: true })]);
  expect(w.line()[0]!.usageWait!.free).toBe(free);
});
