import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import { hasExplicitProvider, resolveAutomaticSelection, supportsAutomaticBot } from "./automatic-selection.ts";
import type { AccountService } from "./accounts.ts";
import { BotAccounts, SIGN_IN_UNCONFIRMED } from "./bot-accounts.ts";
import { modelWindows } from "./limit-rotation.ts";
import { automaticContinuity, usageMovePatch } from "./pending-model.ts";
import { mergeSyncedModelSelection } from "./profile-sync.ts";
import { modelRequirements, sameModelSelection } from "../shared/model-selection.ts";
import { isGrok5 } from "../shared/model-effort.ts";
import { currentModel, offeredModel, REPLACED_MODELS, replacedModelLine, savedModel } from "../shared/replaced-models.ts";
import { GEMINI_KEY_MODEL, GEMINI_KEY_MODEL_MOVED, geminiChatAuth, geminiKeyRuns, recordGeminiKeyModelUnavailable } from "./gemini-key-mode.ts";
import type { ModelSelection, ProviderInstance } from "./contracts.ts";
import type { ProviderRegistry } from "./harness/registry.ts";
import type { BotRecord, Store } from "./store.ts";

const source = ts.createSourceFile("index.ts", readFileSync(fileURLToPath(new URL("./index.ts", import.meta.url)), "utf8"), ts.ScriptTarget.Latest, true);
const names = ["automaticCandidate", "liveAutomaticCandidate", "automaticSaves", "resolvedBotSelection", "automaticBotSelection", "defaultSelection", "instanceOffersModel", "instanceOffersSyncedModel"];
const OLDER_AGY = { default: "gemini-4-carbon-high", options: [{ id: "gemini-4-carbon-high" }, { id: "gemini-4-hydrogen-high" }] };
const RETIRED_AGY = ["claude-opus-4-6-thinking", "claude-sonnet-4-6", "gpt-oss-120b-medium"];
const extracted = source.statements.flatMap((node) => {
  if (ts.isFunctionDeclaration(node) && node.name && names.includes(node.name.text)) return [node.getText(source)];
  if (ts.isVariableStatement(node) && node.declarationList.declarations.some((declaration) => ts.isIdentifier(declaration.name) && names.includes(declaration.name.text))) return [node.getText(source)];
  return [];
}).join("\n");

function fixture(useDefault = true) {
  const bot = { id: "bot", modelSelection: { instanceId: "claude", model: "picked", mode: "automatic" }, approvePeerComms: false } as BotRecord;
  const instances = ["claude", "added", "other", "codex", "antigravity"].map((instanceId) => ({
    instanceId, driverKind: instanceId === "codex" ? "codex" : instanceId === "antigravity" ? "antigravityAgent" : "claudeAgent", enabled: true,
    models: { default: "picked", options: [{ id: "picked" }, { id: "claude-opus-5-6" }, { id: "old" }, ...REPLACED_MODELS.map((row) => ({ id: row.to }))] },
    adapter: { capabilities: { agentsMcp: true, effortLevels: ["medium"] } },
    ...(["added", "other"].includes(instanceId) ? { account: { of: "claude" } } : {}),
  })) as unknown as ProviderInstance[];
  const availability = new Map(instances.map((instance) => [instance.instanceId, instance.instanceId !== "antigravity"]));
  const rates = new Map();
  const signedOut = new Set<string>();
  const patch = vi.fn((_id: string, changes: Partial<BotRecord>) => Object.assign(bot, changes));
  const append = vi.fn();
  let main = useDefault ? "added" : undefined;
  const accounts = { defaultFor: (of: string) => of === "claude" ? main : undefined,
    get: (id: string) => ["added", "other"].includes(id) ? { of: "claude", state: "ready" } : undefined,
    drains: {},
  } as unknown as AccountService;
  const registry = { get: (id: string) => instances.find((instance) => instance.instanceId === id),
    accountAvailable: (id: string) => instances.some((instance) => instance.instanceId === id) && availability.get(id) !== false,
    instances: () => instances, accountBlocked: () => false, engineAccess: () => "subscription",
    logins: { state: () => undefined },
  } as unknown as ProviderRegistry;
  const botAccounts = new BotAccounts(accounts, registry, {} as Store, { captured: () => null });
  interface FixtureCfg { gemini?: { apiKey?: string; chatAuth?: "login" | "key" } }
  const cfg: FixtureCfg = {};
  const globals = { accounts, botAccounts, registry, cfg, isGrok5, geminiChatAuth, geminiKeyRuns, GEMINI_KEY_MODEL, GEMINI_KEY_MODEL_MOVED,
    automaticRequirements: modelRequirements, automaticAvailability: availability, rateLimitsByInstance: rates, modelWindows, resolveAutomaticSelection, automaticContinuity,
    hasExplicitProvider, supportsAutomaticBot, SIGN_IN_UNCONFIRMED,
    providerSnapshots: { get: (id: string) => ({ state: "available", authenticated: !signedOut.has(id) }) },
    store: { bot: () => bot, patchBot: patch, appendMessage: append }, currentModel, offeredModel, replacedModelLine, savedModel, sameModelSelection, rememberAutomaticAvailability: () => {},
    describeInstances: async () => instances.map((instance) => ({ ...instance, accountOf: instance.account?.of,
      snapshot: { state: availability.get(instance.instanceId) === false ? "unavailable" : "available", authenticated: !signedOut.has(instance.instanceId) },
      capabilities: instance.adapter.capabilities })),
  };
  const context = runInNewContext(ts.transpile(`${extracted}\n({ resolvedBotSelection, defaultSelection, instanceOffersModel, instanceOffersSyncedModel });`, { target: ts.ScriptTarget.ES2022 }), globals) as {
    resolvedBotSelection: (record: BotRecord, task?: { lastInstanceId: string; lastModel: string; threadId?: string }, purpose?: "summary") => Promise<ModelSelection & { current?(): boolean }>;
    defaultSelection: () => Promise<ModelSelection>;
    instanceOffersModel: (instanceId: string, model: string) => boolean;
    instanceOffersSyncedModel: (instanceId: string, model: string) => boolean;
  };
  return { ...context, bot, botAccounts, instances, availability, rates, signedOut, patch, append, cfg, setMain: (id: string) => { main = id; } };
}

describe("server account selection paths", () => {
  it.each([["grok-5", "grok-5-beta"], ["grok-5-beta", "grok-5"]])("uses Main's spelling of %s", (model, listed) => {
    const f = fixture();
    const [base, main] = f.instances;
    Object.assign(base, { driverKind: "grokAgent" });
    Object.assign(main, { driverKind: "grokAgent" });
    main.models.options.push({ id: listed, label: "Grok 5" });
    const selection = { instanceId: base.instanceId, model };
    expect(f.instanceOffersModel(base.instanceId, model)).toBe(true);
    expect(f.instanceOffersSyncedModel(base.instanceId, model)).toBe(true);
    expect(f.botAccounts.checkSelection(selection).model).toBe(listed);
    expect(f.botAccounts.resolve({ modelSelection: selection })).toMatchObject({ instanceId: main.instanceId, model: listed });
  });

  it.each([true, false])("checks helper and synced Grok 5 picks against Main (listed: %s)", (listed) => {
    const f = fixture();
    const [base, main] = f.instances;
    const instanceId = "grok";
    Object.assign(base, { instanceId, driverKind: "grokAgent" });
    Object.assign(main, { driverKind: "grokAgent", account: { of: instanceId } });
    vi.spyOn(f.botAccounts, "routedAccount").mockReturnValue(main.instanceId);
    const model = "grok-5";
    (listed ? main : base).models.options.push({ id: model, label: "Grok 5" });
    expect([f.instanceOffersModel(instanceId, model), f.instanceOffersSyncedModel(instanceId, model)]).toEqual([listed, listed]);
  });

  it("keeps an unread line on the built-in account when Main moves to an added one", () => {
    const f = fixture(false);
    const original = f.botAccounts.resolve(f.bot);
    f.setMain("added");
    const account = { id: original.instanceId, generation: 0 };
    expect(f.botAccounts.forRetry(f.bot.modelSelection, account)).toEqual(original);
  });

  it("retries only with the same login even after Main moves", () => {
    const f = fixture();
    const original = f.botAccounts.resolve(f.bot);
    const account = { id: original.instanceId, generation: 7 };
    const login = f.instances.find((instance) => instance.instanceId === account.id)!.account!;
    Object.assign(login, account);
    f.setMain("other");
    const retry = () => f.botAccounts.forRetry(f.bot.modelSelection, account);
    expect(retry()).toEqual(original);
    expect(f.botAccounts.resolve(f.bot).instanceId).toBe("other");
    Object.assign(login, { generation: 8 });
    expect(retry).toThrow();
  });

  it("honors a sign-out switch on the recovered task without changing another task's continuity", async () => {
    const f = fixture(false);
    const task = { threadId: "here", lastInstanceId: "claude", lastModel: "picked" };
    Object.assign(f.bot, usageMovePatch(f.bot, { instanceId: "codex", model: "picked", mode: "automatic" }, task.threadId));
    expect((await f.resolvedBotSelection(f.bot, { ...task, threadId: "there" })).instanceId).toBe("claude");
    expect((await f.resolvedBotSelection(f.bot, task)).instanceId).toBe("codex");
  });

  it.each(["automatic", "pinned"] as const)("invalidates a running %s summary when routing changes or becomes unavailable", async mode => {
    const f = fixture();
    f.bot.modelSelection.mode = mode;
    const selection = await f.resolvedBotSelection(f.bot, undefined, "summary");
    expect(selection.instanceId).toBe("added");
    expect(selection.current?.()).toBe(true);
    f.setMain("other");
    expect(selection.current?.()).toBe(false);
    f.setMain("added");
    f.availability.set("added", false);
    expect(selection.current?.()).toBe(false);
    expect(f.patch).not.toHaveBeenCalled();
  });

  it("keeps the routed summary when a send saves its automatic choice", async () => {
    const f = fixture();
    f.bot.modelSelection = { instanceId: "codex", model: "picked", mode: "automatic" };
    const task = { lastInstanceId: "added", lastModel: "claude-opus-5-6" };
    const summary = await f.resolvedBotSelection(f.bot, task, "summary");
    expect(f.patch).not.toHaveBeenCalled();
    expect(summary.current?.()).toBe(true);
    const sent = await f.resolvedBotSelection(f.bot, task);
    expect(sameModelSelection(summary, sent)).toBe(true);
    expect(f.bot.modelSelection).toEqual({ ...sent, instanceId: "claude" });
    expect(f.patch).toHaveBeenCalledOnce();
    expect(summary.current?.()).toBe(true);
    f.setMain("other");
    expect(summary.current?.()).toBe(false);
    f.setMain("added");
    f.bot.modelSelection = { ...f.bot.modelSelection, model: "picked" };
    expect(summary.current?.()).toBe(false);
  });

  it("distinguishes an automatic sibling save from the same explicit pick", async () => {
    const f = fixture();
    const task = { threadId: "first", lastInstanceId: "added", lastModel: "claude-opus-5-6" };
    const sibling = { threadId: "second", lastInstanceId: "added", lastModel: "picked" };
    const original = { ...f.bot.modelSelection, model: task.lastModel, effort: "medium" as const };
    f.bot.modelSelection = original;
    const summary = await f.resolvedBotSelection(f.bot, task, "summary");
    await f.resolvedBotSelection(f.bot, sibling);
    expect(f.bot.modelSelection.model).toBe(sibling.lastModel);
    expect(f.patch).toHaveBeenCalledOnce();
    expect(summary.current?.()).toBe(true);
    f.setMain("other");
    expect(summary.current?.()).toBe(false);
    f.setMain("added");
    f.bot.modelSelection = { ...f.bot.modelSelection };
    expect(summary.current?.()).toBe(false);
    await f.resolvedBotSelection(f.bot, task);
    expect(f.bot.modelSelection).toEqual(original);
    expect(summary.current?.()).toBe(false);
  });

  it("leaves a replacement for the next send to announce and save", async () => {
    const f = fixture(false);
    f.bot.modelSelection = { instanceId: "codex", model: "gpt-6.1-sol", mode: "pinned" };
    const selection = await f.resolvedBotSelection(f.bot, undefined, "summary");
    expect(selection.model).toBe("gpt-6.2-sol");
    expect(selection.current?.()).toBe(true);
    expect(f.patch).not.toHaveBeenCalled();
    expect(f.append).not.toHaveBeenCalled();
    await f.resolvedBotSelection(f.bot);
    expect(f.patch).toHaveBeenCalledOnce();
    expect(f.append).toHaveBeenCalledOnce();
    expect(selection.current?.()).toBe(false);
  });

  it("resolves the engine default after continuity without publishing its id", async () => {
    const f = fixture();
    const task = { lastInstanceId: "claude", lastModel: "picked" };
    await expect(f.resolvedBotSelection(f.bot, task)).resolves.toMatchObject({ instanceId: "added", mode: "automatic", model: "picked" });
    expect(task.lastInstanceId).toBe("claude");
    expect(f.patch).not.toHaveBeenCalled();
  });

  it.each(["muse-spark-1.2", "muse-spark-1.2-contributor", "muse-spark-1.3", "muse-spark-1.3-contributor"])("moves a saved Muse bot on %s to Ember without losing effort", async (model) => {
    const f = fixture(false);
    f.instances.push({ ...f.instances[3]!, instanceId: "muse", driverKind: "museAgent" });
    f.bot.modelSelection = { instanceId: "muse", model, mode: "pinned", effort: "high" };
    const next = { ...f.bot.modelSelection, model: "muse-ember-1.1" };
    await expect(f.resolvedBotSelection(f.bot)).resolves.toEqual(next);
    expect(f.bot.modelSelection).toEqual(next);
    expect(f.patch).toHaveBeenCalledOnce();
  });

  it("maps old account continuity back to its engine before resolving the default", async () => {
    const f = fixture();
    const task = { lastInstanceId: "other", lastModel: "picked" };
    expect((await f.resolvedBotSelection(f.bot, task)).instanceId).toBe("added");
    expect(task.lastInstanceId).toBe("other");
  });

  it("starts a new bot on a signed-in engine when Claude reads signed out", async () => {
    const f = fixture(false);
    f.signedOut.add("claude");
    expect((await f.defaultSelection()).instanceId).toBe("codex");
    f.signedOut.add("codex");
    expect((await f.defaultSelection()).instanceId).toBe("");
  });

  it.each(["auth", "capability"])("lets Auto choose another engine when the default fails %s", async (reason) => {
    const f = fixture();
    if (reason === "auth") f.availability.set("added", false);
    else {
      f.bot.approvePeerComms = true;
      f.instances[1].adapter.capabilities.agentsMcp = false;
    }
    expect((await f.resolvedBotSelection(f.bot)).instanceId).toBe("codex");
    expect(f.patch.mock.calls[0]?.[1].modelSelection?.instanceId).toBe("codex");
  });

  it("keeps a pinned engine on its default and refuses unavailable defaults", async () => {
    const f = fixture();
    f.bot.modelSelection.mode = "pinned";
    expect((await f.resolvedBotSelection(f.bot)).instanceId).toBe("added");
    f.availability.set("added", false);
    await expect(f.resolvedBotSelection(f.bot)).rejects.toThrow(/account|choose/i);
    expect(f.patch).not.toHaveBeenCalled();
  });

  it("refuses a pinned default that cannot run the bot's tools", async () => {
    const f = fixture();
    f.bot.modelSelection.mode = "pinned";
    f.bot.approvePeerComms = true;
    f.instances[1].adapter.capabilities.agentsMcp = false;
    await expect(f.resolvedBotSelection(f.bot)).rejects.toThrow(/account|choose/i);
    expect(f.patch).not.toHaveBeenCalled();
  });

  it("uses only the default's limits for fresh Auto and never a non-default added account", async () => {
    const f = fixture();
    f.rates.set("added", { windows: [{ id: "seven_day", usedPercent: 100, resetsAt: null }] });
    expect((await f.defaultSelection()).instanceId).toBe("codex");
    f.rates.clear();
    f.rates.set("claude", { windows: [{ id: "seven_day", usedPercent: 100, resetsAt: null }] });
    expect((await f.defaultSelection()).instanceId).toBe("claude");
    f.availability.set("added", false);
    f.availability.set("codex", false);
    await expect(f.resolvedBotSelection(f.bot)).rejects.toThrow(/engine|account/i);
  });

  it("sends a bot saved on GPT-6.1 Sol as GPT-6.2 Sol, with one plain line", async () => {
    const f = fixture(false);
    f.bot.modelSelection = { instanceId: "codex", model: "gpt-6.1-sol", mode: "pinned", effort: "high" };
    const updated = { ...f.bot.modelSelection, model: "gpt-6.2-sol" };
    expect(await f.resolvedBotSelection(f.bot)).toEqual(updated);
    expect(f.patch).toHaveBeenCalledWith("bot", { modelSelection: updated });
    expect(f.append).toHaveBeenCalledTimes(1);
    expect(f.append.mock.calls[0]![1]).toMatchObject({
      role: "bot", kind: "activity", tool: { name: "GPT-6.1 Sol was replaced by GPT-6.2 Sol" },
    });
  });

  it.each(["gpt-6-astra", "gpt-6.2-astra", "openai::gpt-6.2-astra"])(
    "keeps the saved %s pick while requesting GPT-6.3 Astra",
    async (model) => {
      const f = fixture(false);
      const saved = { instanceId: "codex", model, mode: "pinned", effort: "high" } as const;
      f.bot.modelSelection = saved;
      expect(await f.resolvedBotSelection(f.bot)).toEqual({ ...saved, model: "gpt-6.3-astra" });
      expect(f.patch).not.toHaveBeenCalled();
      expect(f.append).not.toHaveBeenCalled();
    },
  );

  it.each(["pinned", "automatic"] as const)("sends a bot saved on a non-Gemini model on a Gemini key as the key-mode default in %s mode", async (mode) => {
    const f = fixture(false);
    f.cfg.gemini = { chatAuth: "key" };
    f.availability.set("antigravity", true);
    f.bot.modelSelection = { instanceId: "antigravity", model: "claude-opus-5-5-high", mode };
    expect((await f.resolvedBotSelection(f.bot)).model).toBe(GEMINI_KEY_MODEL);
    expect(f.bot.modelSelection).toMatchObject({ instanceId: "antigravity", model: GEMINI_KEY_MODEL, mode });
    expect(f.append).toHaveBeenCalledTimes(1);
    expect(f.append.mock.calls[0]![1]).toMatchObject({ role: "bot", kind: "activity", tool: { name: GEMINI_KEY_MODEL_MOVED } });
  });

  it("keeps a Google-login bot on a login-only model", async () => {
    const f = fixture(false);
    f.bot.modelSelection = { instanceId: "antigravity", model: "claude-opus-5-5-high", mode: "pinned" };
    expect((await f.resolvedBotSelection(f.bot)).model).toBe("claude-opus-5-5-high");
    expect(f.patch).not.toHaveBeenCalled();
  });

  it("moves a Gemini key bot off a model Google answered limit: 0 for on that key, without affecting another key", async () => {
    const freeKey = "account-selection-free-key";
    const paidKey = "account-selection-paid-key";
    recordGeminiKeyModelUnavailable(freeKey, "gemini-4-neon");

    const fFree = fixture(false);
    fFree.cfg.gemini = { apiKey: freeKey, chatAuth: "key" };
    fFree.availability.set("antigravity", true);
    fFree.bot.modelSelection = { instanceId: "antigravity", model: "gemini-4-neon-high", mode: "pinned" };
    expect((await fFree.resolvedBotSelection(fFree.bot)).model).toBe(GEMINI_KEY_MODEL);
    expect(fFree.append).toHaveBeenCalledTimes(1);
    expect(fFree.append.mock.calls[0]![1]).toMatchObject({ role: "bot", kind: "activity", tool: { name: GEMINI_KEY_MODEL_MOVED } });

    const fPaid = fixture(false);
    fPaid.cfg.gemini = { apiKey: paidKey, chatAuth: "key" };
    fPaid.availability.set("antigravity", true);
    fPaid.bot.modelSelection = { instanceId: "antigravity", model: "gemini-4-neon-high", mode: "pinned" };
    expect((await fPaid.resolvedBotSelection(fPaid.bot)).model).toBe("gemini-4-neon-high");
    expect(fPaid.patch).not.toHaveBeenCalled();
    expect(fPaid.append).not.toHaveBeenCalled();
  });

  it.each([
    ["gemini-4-argon-high", "gemini-4-neon-high", "Gemini 4 Argon (High) was replaced by Gemini 4 Neon (High)"],
    ["gemini-3.8-flash-low", "gemini-4-hydrogen-low", "Gemini 3.8 Flash (Low) was replaced by Gemini 4 Hydrogen (Low)"],
    ["gemini-3.1-pro-high", "gemini-4-carbon-high", "Gemini 3.1 Pro (High) was replaced by Gemini 4 Carbon (High)"],
  ])("sends a Gemini bot saved on %s as %s, with one plain line", async (saved, current, line) => {
    const f = fixture(false);
    f.bot.modelSelection = { instanceId: "antigravity", model: saved, mode: "pinned" };
    expect((await f.resolvedBotSelection(f.bot)).model).toBe(current);
    expect(f.bot.modelSelection).toMatchObject({ instanceId: "antigravity", model: current, mode: "pinned" });
    expect(f.append).toHaveBeenCalledTimes(1);
    expect(f.append.mock.calls[0]![1]).toMatchObject({ role: "bot", kind: "activity", tool: { name: line } });
  });

  it.each([...RETIRED_AGY, "gemini-4-neon-high"])("runs a Gemini bot saved on %s on the engine default when an older agy doesn't list Neon, keeping the pick", async (saved) => {
    const f = fixture(false);
    Object.assign(f.instances[4]!, { models: OLDER_AGY });
    f.bot.modelSelection = { instanceId: "antigravity", model: saved, mode: "pinned" };
    expect((await f.resolvedBotSelection(f.bot)).model).toBe("gemini-4-carbon-high");
    expect(f.bot.modelSelection.model).toBe(saved);
    expect(f.patch).not.toHaveBeenCalled();
  });

  it.each(RETIRED_AGY)("syncs an automatic Gemini bot on %s onto a pinned Codex bot when an older agy doesn't list Neon", (model) => {
    const f = fixture(false);
    Object.assign(f.instances[4]!, { models: OLDER_AGY });
    const current: ModelSelection = { instanceId: "codex", model: "picked", mode: "pinned" };
    const driverKind = (instanceId: string) => f.instances.find((instance) => instance.instanceId === instanceId)?.driverKind;
    expect(mergeSyncedModelSelection(current, { instanceId: "antigravity", model, modelMode: "automatic" }, f.instanceOffersSyncedModel, driverKind))
      .toEqual({ instanceId: "antigravity", model: "gemini-4-neon-high", mode: "automatic" });
  });

  it.each([...RETIRED_AGY, "gemini-4-neon-high"])("sets Main and drains a Gemini bot on %s to an account whose older agy doesn't list Neon", (model) => {
    const instances = ["antigravity", "acct_main", "acct_next"].map((instanceId) => ({ instanceId, driverKind: "antigravityAgent", models: OLDER_AGY, adapter: { capabilities: {} } }));
    const rows = ["acct_main", "acct_next"].map((id) => ({ id, of: "antigravity", state: "ready" }));
    const accounts = { list: () => rows, get: (id: string) => rows.find((row) => row.id === id), drains: {}, defaultFor: () => "acct_main",
      setDefault: (of: string, id: string) => ({ of, id }) } as unknown as AccountService;
    const registry = { get: (id: string) => instances.find((instance) => instance.instanceId === id), accountAvailable: () => true } as unknown as ProviderRegistry;
    const store = { bots: [{ modelSelection: { instanceId: "antigravity", model, mode: "pinned" } }] } as unknown as Store;
    const botAccounts = new BotAccounts(accounts, registry, store, { captured: () => null });
    expect(botAccounts.useForBots("acct_next")).toEqual({ of: "antigravity", id: "acct_next" });
    expect(botAccounts.destination("acct_main", "acct_next")).toEqual({ of: "antigravity", accountId: "acct_next" });
  });

  it.each([...RETIRED_AGY, "gemini-4-neon-high"])("syncs but won't create a bot on %s on an older agy that doesn't list Neon", (model) => {
    const f = fixture(false);
    Object.assign(f.instances[4]!, { models: OLDER_AGY });
    expect(f.instanceOffersModel("antigravity", model)).toBe(false);
    expect(f.instanceOffersSyncedModel("antigravity", model)).toBe(true);
  });

  it.each([
    ["claudeAgent", "claude-sonnet-5-6", "claude-opus-5-6"],
    ["codex", "gpt-6.2-sol", "gpt-6-luna"],
    ["grokAgent", "grok-4.7", "grok-4.5"],
    ["museAgent", "muse-ember-1.1", "muse-spark-1.3"],
  ])("keeps a %s bot on %s off an account that only offers %s", (driverKind, model, other) => {
    const narrow = { default: other, options: [{ id: other }] };
    const instances = ["engine", "acct_main", "acct_narrow"].map((instanceId) => ({ instanceId, driverKind,
      models: instanceId === "acct_narrow" ? narrow : { default: model, options: [{ id: model }] }, adapter: { capabilities: {} } }));
    const rows = ["acct_main", "acct_narrow"].map((id) => ({ id, of: "engine", state: "ready" }));
    let main = "acct_main";
    const accounts = { list: () => rows, get: (id: string) => rows.find((row) => row.id === id), drains: {}, defaultFor: () => main,
      setDefault: (of: string, id: string) => ({ of, id }) } as unknown as AccountService;
    const registry = { get: (id: string) => instances.find((instance) => instance.instanceId === id), accountAvailable: () => true } as unknown as ProviderRegistry;
    const bot = { name: "Bot", modelSelection: { instanceId: "engine", model, mode: "pinned" } } as BotRecord;
    const botAccounts = new BotAccounts(accounts, registry, { bots: [bot] } as unknown as Store, { captured: () => null });
    const thrown = (run: () => unknown) => { try { run(); } catch (error) { return error; } };
    expect(thrown(() => botAccounts.useForBots("acct_narrow"))).toMatchObject({ status: 400, code: "main-model" });
    expect(thrown(() => botAccounts.destination("acct_main", "acct_narrow"))).toMatchObject({ status: 400 });
    main = "acct_narrow";
    expect(thrown(() => botAccounts.resolve(bot))).toMatchObject({ status: 400 });
    const f = fixture(false);
    Object.assign(f.instances[3]!, { driverKind, models: narrow });
    expect(f.instanceOffersSyncedModel("codex", model)).toBe(false);
  });

  it("says nothing for a model that was never replaced", async () => {
    const f = fixture(false);
    f.bot.modelSelection = { instanceId: "codex", model: "gpt-6.2-sol", mode: "pinned" };
    await f.resolvedBotSelection(f.bot);
    expect(f.append).not.toHaveBeenCalled();
  });

  it.each(["pinned", "automatic"] as const)("writes one replacement notice for two first sends in %s mode", async (mode) => {
    const f = fixture(false);
    f.bot.modelSelection = { instanceId: "codex", model: "gpt-6.1-sol", mode, effort: "medium" };
    const results = await Promise.all(["first", "second"].map((threadId) => f.resolvedBotSelection({ ...f.bot }, {
      threadId, lastInstanceId: "codex", lastModel: "gpt-6.2-sol",
    })));
    expect(results).toEqual([f.bot.modelSelection, f.bot.modelSelection]);
    expect(f.append).toHaveBeenCalledExactlyOnceWith("first", {
      role: "bot", kind: "activity", tool: { name: "GPT-6.1 Sol was replaced by GPT-6.2 Sol", ok: true },
    });
    expect(f.patch).toHaveBeenCalledTimes(1);
  });

  it.each(["pinned", "automatic"] as const)("sends a Grok bot saved on Grok 4.6 as Grok 4.7 with one line for two first sends in %s mode", async (mode) => {
    const f = fixture(false);
    f.instances.push({ ...f.instances[3]!, instanceId: "grok", driverKind: "grokAgent" } as ProviderInstance);
    f.bot.modelSelection = { instanceId: "grok", model: "grok-4.6", mode, effort: "medium" };
    const results = await Promise.all(["first", "second"].map((threadId) => f.resolvedBotSelection({ ...f.bot }, {
      threadId, lastInstanceId: "grok", lastModel: "grok-4.7",
    })));
    expect(f.bot.modelSelection).toEqual({ instanceId: "grok", model: "grok-4.7", mode, effort: "medium" });
    expect(results).toEqual([f.bot.modelSelection, f.bot.modelSelection]);
    expect(f.append).toHaveBeenCalledExactlyOnceWith("first", {
      role: "bot", kind: "activity", tool: { name: "Grok 4.6 was replaced by Grok 4.7", ok: true },
    });
    expect(f.patch).toHaveBeenCalledTimes(1);
  });

  it("returns the same pinned modelSelection object with no default", async () => {
    const f = fixture(false);
    f.bot.modelSelection.mode = "pinned";
    expect(await f.resolvedBotSelection(f.bot)).toBe(f.bot.modelSelection);
  });
});
