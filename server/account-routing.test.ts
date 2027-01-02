import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import fs from "node:fs";
import fsAsync from "node:fs/promises";
import children from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AccountService } from "./accounts.ts";
import { BotAccounts } from "./bot-accounts.ts";
import { claudeAuthStatus } from "./drivers/claude.ts";
import { lateSignIn, SIGN_IN_ANSWER_MS } from "./drivers/auth-status.ts";
import { AntigravityDriver } from "./drivers/antigravity.ts";
import * as auth from "./drivers/antigravity-auth.ts";
import type { NoteLimits } from "./memory-pass.ts";
import { automaticContinuity, usageMovePatch } from "./pending-model.ts";
import { recordEvents } from "./testing/events.ts";
import { chooseHandoff, recoverAccount, recoverySelection, signedOutLogin, subscriptionLogin } from "./limit-handoff.ts";
import { LimitWaits } from "./limit-wait.ts";
import { createAccountRuntime } from "./account-runtime.ts";
import { createAccountRoutes } from "./account-routes.ts";
import { DATA_DIR, ensureDirs, instanceConfigs } from "./config.ts";
import { createBotChatRoutes } from "./bot-chat-routes.ts";
import { createBotRoutes } from "./bot-routes.ts";
import { resolveAutomaticSelection, type AutomaticCandidate } from "./automatic-selection.ts";
import type { InstanceConfigMap, ModelSelection, ProviderInstance, ProviderSnapshot } from "./contracts.ts";
import type { JsonValue } from "./schema.ts";
import { EventBus } from "./harness/bus.ts";
import { ProviderRegistry } from "./harness/registry.ts";
import { ProviderReload } from "./harness/provider-reload.ts";
import { mergeSyncedModelSelection } from "./profile-sync.ts";
import { Store, type BotRecord } from "./store.ts";
import { readGrokModelCatalog } from "./drivers/acp/grok.ts";
import { createStartupTiming } from "./startup-timing.ts";
import { makeFakeDriver } from "./testing/fake-driver.ts";
import { evalSlice, sliceBetween } from "./testing/source-slice.ts";
import { createUsageRefresh } from "./usage-refresh.ts";

const registries: ProviderRegistry[] = [];
const controllers: ReturnType<typeof createAccountRuntime>[] = [];
let serial = 0;

afterEach(async () => {
  vi.useRealTimers();
  for (const controller of controllers.splice(0)) controller.dispose?.();
  await Promise.all(registries.splice(0).map((registry) => registry.disposeAll()));
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function fixture(empty = false, of = "claude") {
  const root = join(DATA_DIR, `routing-${++serial}`);
  mkdirSync(root, { recursive: true });
  const bases: InstanceConfigMap = { claude: { driver: "claudeAgent" }, codex: { driver: "codex" }, grok: { driver: "grokAgent" }, work: { driver: "claudeAgent", environment: { PROFILE: "work" } }, custom: { driver: "custom" } };
  const accounts = new AccountService(root, () => bases);
  const added = [];
  if (!empty) for (let i = 0; i < 3; i++) {
    const row = await accounts.add(of);
    added.push(await accounts.identify(row.id, `identity-${i}`));
  }
  const active = new Set<string>();
  const helpers = new Set<string>();
  const generators = new Map<string, ReturnType<typeof vi.fn<() => Promise<string>>>>();
  const checks = new Map<string, ReturnType<typeof lateSignIn<ProviderSnapshot>>>();
  const fakeDrivers = ["claudeAgent", "codex", "grokAgent", "custom"].map((kind) => {
    const fake = makeFakeDriver({ kind, effortLevels: ["low", "medium", "high"] }).driver;
    const create = fake.create;
    fake.create = async (input) => {
      const generateText = vi.fn(async () => input.instanceId);
      generators.set(input.instanceId, generateText);
      const check = lateSignIn<ProviderSnapshot>({ state: "available" }, (answer) => answer.authenticated);
      checks.set(input.instanceId, check);
      return { ...await create(input), account: input.account,
        onSignInChanged: check.onLate,
        models: { ...fake.models, options: fake.models.options.map((option) => ({ ...option })) },
        generateText, accountBusy: () => helpers.has(input.instanceId),
        snapshot: async () => ({ state: "available", authenticated: true, accountIdentity: accounts.get(input.instanceId)?.identity }),
      };
    };
    return fake;
  });
  const registry = new ProviderRegistry(fakeDrivers);
  registries.push(registry);
  const configs = () => instanceConfigs({ instances: bases }, accounts.snapshot);
  await registry.load(configs());
  const providers = new ProviderReload(registry, new EventBus(() => {}), configs());
  const store = new Store(() => ({ instanceId: of, model: of === "codex" ? "codex-1" : of === "grok" ? "grokAgent-1" : "claudeAgent-1", mode: "automatic" }));
  store.bots.length = 0;
  store.groups.length = 0;
  const bot = store.createBot({ name: "Routing fixture" });
  const logout = vi.spyOn(registry, "signOut").mockResolvedValue(true);
  const panes = vi.fn<typeof fetch>(async () => Response.json({ count: 0, unknown: 0, generations: {} }));
  vi.stubGlobal("fetch", panes);
  const deps = { accounts, registry, providers, store, reload: () => providers.reload(configs()), changed: vi.fn(),
    rateLimits: new Map(), saveRateLimits: () => {}, usage: createUsageRefresh(), availability: new Map(),
    invalidateWaits: vi.fn(), botActive: (id: string) => active.has(id) || store.bot(id)?.busy === true,
    terminal: () => ({ url: "http://127.0.0.1:1", token: "fixture" }), configBusy: vi.fn(() => false) };
  const controller = createAccountRuntime(deps);
  controllers.push(controller);
  const request = async (method: string, path: string, value: unknown = {}, owner = "pc:") => {
    const req = Object.assign(Readable.from([JSON.stringify(value)]), { headers: { "content-type": "application/json" } }) as unknown as IncomingMessage;
    let status = 0;
    let output = "";
    const res = { writeHead: (code: number) => { status = code; }, end: (body: string) => { output = body; } } as unknown as ServerResponse;
    const handled = await createAccountRoutes(controller, registry)(req, res, method, path, owner);
    return { handled, status, body: output ? JSON.parse(output) : undefined };
  };
  const useDefault = (id: string) => request("POST", `/api/accounts/${id}/default`);
  const resolve = () => controller.bots?.resolve(bot) ?? bot.modelSelection;
  const notes = (usage?: NoteLimits) => controller.bots!.notes(store.bot(bot.id)!, usage);
  let startup: Promise<unknown> | undefined;
  const routes = createBotRoutes({ cfg: {}, store, registry, accountBots: controller.bots, wireBot: (record: BotRecord) => record,
    checkedModelSelection: (raw: unknown) => {
      try { return { ok: true, selection: controller.bots?.checkSelection(raw as ModelSelection) ?? raw as ModelSelection }; }
      catch (error) { return { ok: false, status: 400, error: (error as Error).message }; }
    },
    restoreWait: (of?: string) => (of === undefined ? undefined : controller.restoredFor(of)) ?? startup,
  } as unknown as Parameters<typeof createBotRoutes>[0]);
  const patchModel = async (selection: ModelSelection, wait?: Promise<unknown>, extra: Record<string, unknown> = {}) => {
    startup = wait;
    let status = 0;
    const req = Object.assign(Readable.from([JSON.stringify({ modelSelection: selection, ...extra })]), { headers: { "content-type": "application/json" } }) as unknown as IncomingMessage;
    const res = { writeHead: (code: number) => { status = code; }, end: () => {} } as unknown as ServerResponse;
    await routes.patch(req, res, ["", bot.id] as RegExpMatchArray);
    return status;
  };
  return { root, bases, accounts, added, registry, providers, store, bot, active, helpers, generators, checks, logout, controller, deps, panes, request, useDefault, resolve, notes, patchModel };
}

async function slowMain(f: Awaited<ReturnType<typeof fixture>>) {
  const [main] = f.added;
  expect((await f.useDefault(main.id)).status).toBe(200);
  const live = f.registry.get(main.id)!;
  const check = f.checks.get(main.id)!;
  const yes = await live.snapshot();
  let answer!: (snapshot: ProviderSnapshot) => void;
  const result = new Promise<ProviderSnapshot>((resolve) => { answer = resolve; });
  live.snapshot = async () => ({ ...await check.wait(result), signInPending: check.pending() });
  vi.useFakeTimers();
  return { main, yes, answer };
}

it("leaves a Claude sign-in check inconclusive while the login file is being rewritten", async () => {
  const f = await fixture(true);
  const file = join(f.root, ".credentials.json");
  const recorded = JSON.parse(readFileSync(new URL("../test/fixtures/recorded/claude/auth-status-torn-credentials.json", import.meta.url), "utf8"));
  writeFileSync(file, '{"token":');
  const check = vi.fn<typeof import("./procs.ts").execCli>((_cli, _args, _options, done) => {
    done(new Error("exit code 1"), JSON.stringify(recorded.reply));
  });
  f.registry.get("claude")!.snapshot = async () => {
    const status = await claudeAuthStatus("fixture", { CLAUDE_CONFIG_DIR: f.root }, check);
    return { state: "available", authenticated: status.signedIn };
  };
  await f.registry.recheck("claude");
  expect(check).toHaveBeenCalledOnce();
  expect(f.registry.accountSnapshot("claude")?.authenticated).toBeUndefined();
  expect(signedOutLogin("claude", f.registry, f.accounts)).toBeUndefined();
});

it("keeps a prior signed-out label out of a new inconclusive Claude check", async () => {
  ensureDirs();
  const { driver } = makeFakeDriver({ kind: "claudeAgent" });
  const bases = { claude: { driver: "claudeAgent", config: {} } };
  const accounts = new AccountService(DATA_DIR, () => bases);
  const registry = new ProviderRegistry([driver]);
  registries.push(registry);
  await registry.load(bases);
  const instance = registry.get("claude")!;
  const probe = vi.spyOn(instance, "snapshot").mockResolvedValue({ state: "available", authenticated: false });
  await registry.describe({ refresh: true });
  expect(signedOutLogin("claude", registry, accounts)).toBeDefined();
  probe.mockReset().mockResolvedValue({ state: "available", authenticated: undefined });
  await registry.describe({ refresh: true });
  expect(probe).toHaveBeenCalled();
  expect(registry.accountStopped("claude")).toBe(false);
  expect(registry.accountSnapshot("claude")?.authenticated).toBeUndefined();
  expect(registry.describeSaved()[0].snapshot.authenticated).toBe(false);
  expect(registry.describeSaved()[0].snapshot.authChecked).toBeUndefined();
  expect(signedOutLogin("claude", registry, accounts)).toBeUndefined();
});

it.each([
  ["authentication failed or timed out", false, false],
  ["authentication failed", false, false],
  ["MCP session expired during tool call", false, false],
  ["Authentication required: request timed out", false, false],
  ["HTTP 409 Conflict", false, false],
  ["HTTP 409 Conflict: sign-in already in progress", false, false],
  ["HTTP 403 Forbidden", false, false],
  ["HTTP 503 Service unavailable", false, false],
  ["request timed out", false, false],
  ["429 rate limit", false, false],
  ["Authentication expired. Please log back in.", true, false],
  ["You are not logged into Antigravity.", true, false],
  ["Request failed with status 401: UNAUTHENTICATED", true, false],
  ["OAuth token revoked", true, false],
  ["Session expired", true, false],
  ["INVALID_ARGUMENT (code 400): API key not valid. Please pass a valid API key.", false, true],
] as const)("classifies Gemini for an automatic account change after %s", async (message, signedOut, keyMode) => {
  ensureDirs();
  const create = auth.antigravitySignIn;
  vi.spyOn(auth, "antigravitySignIn").mockImplementation(() => create(async () => true));
  vi.stubEnv("FAKE_AGY_RESULT_ERROR", message);
  const cli = fileURLToPath(new URL("./testing/fake-agy-cli.ts", import.meta.url));
  const bases: InstanceConfigMap = { claude: { driver: "claudeAgent", config: {} },
    gemini: { driver: "antigravityAgent", config: { cli, fullAuto: false, ...(keyMode && { auth: "key" }) },
    ...(keyMode && { environment: { GEMINI_API_KEY: "fake-gemini-key" } }) } };
  const accounts = new AccountService(DATA_DIR, () => bases);
  const { driver } = makeFakeDriver({ kind: "claudeAgent" });
  const createClaude = driver.create;
  driver.create = async input => ({ ...await createClaude(input),
    snapshot: async () => ({ state: "available", authenticated: true, accountIdentity: "claude-user" }) });
  const registry = new ProviderRegistry([AntigravityDriver, driver]);
  registries.push(registry);
  await registry.load(bases);
  await registry.describe({ refresh: true });
  expect(registry.accountSnapshot("gemini")).toMatchObject({ authenticated: true, authChecked: true });
  const { adapter } = registry.get("gemini")!;
  const events = recordEvents(adapter);
  try {
    await adapter.sendTurn({ threadId: "probe", text: "hello" });
    const retry = message === "429 rate limit" || message === "HTTP 503 Service unavailable";
    if (retry) {
      await events.until(event => event.type === "turn.retrying");
      await adapter.interruptTurn("probe");
    }
    await events.until(event => event.type === "turn.completed");
    if (keyMode) await registry.describe({ refresh: true });
    else if (!retry) {
      expect(events.events.some(event => event.type === "runtime.error" && event.message === message)).toBe(true);
    }
    const store = new Store(() => ({ instanceId: "gemini", mode: "automatic", model: "gemini-4-hydrogen-medium" }));
    const bot = store.createBot({}, { seedMessages: false });
    store.markTaskDispatched(bot.id, bot.threadId, "gemini", bot.modelSelection.model);
    const bots = new BotAccounts(accounts, registry, store, { captured: () => null, geminiKeyMode: () => keyMode });
    const login = (id: string) => subscriptionLogin(id, bases[id], registry, accounts, () => false);
    expect(login("claude")?.id).toBe("claude");
    const candidate = (instance: ProviderInstance): AutomaticCandidate => ({
      instanceId: instance.instanceId, driverKind: instance.driverKind, defaultModel: instance.models.default,
      authenticated: registry.accountSnapshot(instance.instanceId)?.authenticated,
      available: registry.accountSnapshot(instance.instanceId)?.state === "available", capabilities: {},
    });
    const waits = new LimitWaits({
      file: join(DATA_DIR, "routing-waits.json"), deviceId: () => "here",
      current: () => ({ threadId: bot.threadId, controlKey: "bot", busy: false }),
      rotation: {
        login, signedOut: id => signedOutLogin(id, registry, accounts),
        snapshot: (_, source) => accounts.list().flatMap(({ id }) => source?.id === id ? source : login(id) ?? []),
        main: base => accounts.defaultFor(base) ?? base, allowed: () => true, verify: async () => true,
        eligible: () => true, current: () => true, control: () => "bot", label: slot => slot.id,
        commit: async () => { throw new Error("Both providers use their base login"); },
      },
      handoff: (row, slots, refresh) => chooseHandoff(row, slots, bot, {
        accounts, registry, botAccounts: bots, automaticRequirements: () => [], candidate, control: () => "bot",
        activate: choice => { store.patchBot(bot.id, usageMovePatch(bot, choice, refresh ? row.threadId : undefined)); },
      }),
      usage: async () => ({ retryAt: 0, report: { observedAt: new Date().toISOString(), singleWindow: true,
        windows: [{ id: "seven_day", usedPercent: 11, resetsAt: null }] } }),
      dispatch: async () => { throw new Error("A preflight cannot send a prompt"); },
    });
    expect.soft(Boolean(signedOutLogin("gemini", registry, accounts)), "sign-out verdict").toBe(signedOut);
    const switched = await recoverAccount(waits, bots, registry, bot, bot.threadId, () => true);
    expect.soft(Boolean(switched), "actual switch").toBe(signedOut);
    expect(bot.modelSelection.instanceId).toBe(signedOut ? "claude" : "gemini");
    if (signedOut) {
      expect(bot.modelSelection.mode).toBe("automatic");
      expect(recoverAccount(waits, bots, registry, bot, bot.threadId, () => true)).toBeUndefined();
      const task = store.taskByThread(bot.id, bot.threadId)!;
      expect(task.lastInstanceId).toBe("gemini");
      const next = resolveAutomaticSelection({
        candidates: registry.instances().map(candidate), current: bots.normalizeEffort(bot.modelSelection),
        continuity: automaticContinuity(bot, task.threadId, task.lastInstanceId, task.lastModel), requireAccess: !task.lastInstanceId,
      });
      const selection = next && bots.resolve({ modelSelection: next });
      expect(selection?.instanceId, "first ordinary Auto send after switching away from Gemini").toBe("claude");
    }
  } finally {
    events.stop();
  }
});

describe("engine default account routing", () => {
  it.each(["ultra", "persistent"] as const)("routes a saved Codex %s bot through Main at Max", async (effort) => {
    const f = await fixture(false, "codex");
    const main = f.added[0].id;
    f.registry.get(main)!.adapter.capabilities.effortLevels = ["max"];
    f.store.patchBot(f.bot.id, { modelSelection: { ...f.bot.modelSelection, effort } });
    expect((await f.useDefault(main)).status).toBe(200);
    expect(f.controller.bots!.resolve(f.store.bot(f.bot.id)!)).toMatchObject({ instanceId: main, effort: "max" });
  });

  it("hands Claude paste-back capture only to the managed account's starter, never in pushed rows", async () => {
    const f = await fixture();
    const added = f.added[0].id;
    const capture = { url: "https://claude.com/cai/oauth/authorize?code=true", inputGeneration: 7 };
    vi.spyOn(f.registry.logins, "captureFor").mockReturnValue(capture);
    vi.spyOn(f.registry.logins, "state").mockReturnValue("pending");
    const instances = await f.registry.describeCached();
    expect(instances.filter((row) => "loginCapture" in row)).toEqual([]);
    expect(f.registry.signInCapture(added, "pc:")).toEqual(capture);
    expect(f.registry.signInCapture("claude", "pc:")).toEqual({ url: capture.url });
  });

  it("trims only surrounding whitespace before submitting a code to a known engine's pending login", async () => {
    const f = await fixture();
    const submit = vi.fn(() => true);
    Object.assign(f.registry.logins, { submit });
    const path = `/api/accounts/${f.added[0].id}/sign-in/code`;
    expect((await f.request("POST", path, { generation: 7, code: " \treturned-code#state \r\n" })).status).toBe(200);
    expect(submit).toHaveBeenCalledExactlyOnceWith(f.added[0].id, 7, "returned-code#state");
    submit.mockClear();
    for (const value of [{ generation: 7, code: "a\nb" }, { generation: 7, code: "a b" }, { generation: 7, code: " \t\n" }, { generation: 7, code: "" }, { generation: 0, code: "code" }, { code: "code" }]) {
      expect((await f.request("POST", path, value)).status).toBe(400);
    }
    expect((await f.request("POST", "/api/accounts/missing/sign-in/code", { generation: 7, code: "code" })).status).toBe(404);
    expect(submit).not.toHaveBeenCalled();
    expect((await f.request("POST", "/api/accounts/claude/sign-in/code", { generation: 7, code: "code" })).status).toBe(200);
    expect(submit).toHaveBeenCalledExactlyOnceWith("claude", 7, "code");
    submit.mockReturnValue(false);
    expect((await f.request("POST", path, { generation: 7, code: "stale" })).status).toBe(409);
  });

  it("takes a code or Cancel only from the session that started the sign-in", async () => {
    const f = await fixture();
    const id = f.added[0].id;
    const script = join(f.root, "paste-login.cjs");
    const received = join(f.root, "received.txt");
    writeFileSync(script, `process.stdout.write("Paste code here if prompted > ");
      process.stdin.once("data", (code) => require("node:fs").writeFileSync(${JSON.stringify(received)}, code)); setInterval(() => {}, 1000);`);
    const phone = `phone:phone-1:${"a".repeat(32)}`;
    const capture = await f.registry.logins.start(id, `"${process.execPath}" "${script}"`, [], {}, [], { mode: "code", scope: "claudeAgent", paste: true, owner: phone });
    expect(capture.inputGeneration).toBe(f.registry.logins.generation(id));
    const cancel = vi.spyOn(f.registry, "cancelSignIn").mockImplementation(async (login) => { await f.registry.logins.cancel(login); return true; });
    const code = { generation: capture.inputGeneration, code: "other-session#state" };
    for (const other of [`phone:phone-2:${"a".repeat(32)}`, `pc:${"b".repeat(32)}`, "pc:"]) {
      expect((await f.request("POST", `/api/accounts/${id}/sign-in/code`, code, other)).status).toBe(403);
      expect((await f.request("DELETE", `/api/accounts/${id}/sign-in`, {}, other)).status).toBe(403);
      expect((await f.request("DELETE", `/api/instances/${id}/sign-in`, {}, other)).status).toBe(403);
    }
    expect(f.registry.logins.state(id)).toBe("pending");
    expect(cancel).not.toHaveBeenCalled();
    expect(f.registry.logins.capture(id).inputGeneration).toBe(capture.inputGeneration);
    expect(existsSync(received)).toBe(false);
    expect((await f.request("POST", `/api/accounts/${id}/sign-in/code`, { ...code, code: "own-session#state" }, phone)).status).toBe(200);
    await vi.waitFor(() => expect(readFileSync(received, "utf8")).toBe("own-session#state\n"));
    expect((await f.request("DELETE", `/api/accounts/${id}/sign-in`, {}, `pc:${"b".repeat(32)}`)).status).toBe(403);
    expect(f.registry.logins.state(id)).toBe("pending");
    expect((await f.request("DELETE", `/api/accounts/${id}/sign-in`, {}, phone)).status).toBe(200);
    expect(cancel).toHaveBeenCalledExactlyOnceWith(id);
    expect(f.registry.logins.state(id)).toBe("cancelled");
  });

  it("lets Sign Out, Remove and a queued Cancel end only the pending sign-in they saw, from the tab that started it", async () => {
    const f = await fixture();
    const id = f.added[0].id;
    const script = join(f.root, "wait-login.cjs");
    writeFileSync(script, `process.stdout.write("Visit: https://claude.com/cai/oauth/authorize?code=true\\nPaste code here if prompted > "); setInterval(() => {}, 1000);`);
    const tab = `phone:phone-1:${"a".repeat(32)}`;
    const otherTab = `phone:phone-1:${"b".repeat(32)}`;
    const start = () => f.registry.logins.start(id, `"${process.execPath}" "${script}"`, [], {}, [], { mode: "code", scope: "claudeAgent", paste: true, owner: tab });
    vi.spyOn(f.registry, "cancelSignIn").mockImplementation(async (login) => { await f.registry.logins.cancel(login); return true; });
    await start();
    for (const [method, path] of [["POST", `/api/accounts/${id}/sign-out`], ["DELETE", `/api/accounts/${id}`], ["POST", `/api/instances/${id}/sign-out`], ["DELETE", `/api/accounts/${id}/sign-in`]] as const) {
      expect((await f.request(method, path, {}, otherTab)).body).toMatchObject({ code: "sign-in-elsewhere" });
    }
    expect(f.registry.logins.state(id)).toBe("pending");
    expect(f.accounts.get(id)).toBeDefined();
    expect(f.logout).not.toHaveBeenCalled();
    // Hold the account queue, then let this tab's Cancel wait behind it while its sign-in is replaced by a newer one.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(f.registry, "startSignIn").mockImplementationOnce(async () => { await held; throw new Error("held"); });
    const queued = [vi.spyOn(f.controller, "cancel"), vi.spyOn(f.controller, "remove")];
    const busy = f.controller.signIn(f.added[1].id, false, "pc:").catch(() => {});
    await vi.waitFor(() => expect(f.registry.startSignIn).toHaveBeenCalled());
    const cancel = f.request("DELETE", `/api/accounts/${id}/sign-in`, {}, tab);
    const remove = f.request("DELETE", `/api/accounts/${id}`, {}, tab);
    await vi.waitFor(() => { for (const spy of queued) expect(spy).toHaveBeenCalled(); });
    const first = f.registry.logins.generation(id);
    await f.registry.logins.cancel(id);
    await start();
    expect(f.registry.logins.generation(id)).not.toBe(first);
    release();
    await busy;
    expect((await cancel).status).toBe(409);
    expect((await remove).status).toBe(409);
    expect(f.registry.logins.state(id)).toBe("pending");
    expect(f.accounts.get(id)).toBeDefined();
    expect((await f.request("DELETE", `/api/accounts/${id}/sign-in`, {}, tab)).status).toBe(200);
    expect(f.registry.logins.state(id)).toBe("cancelled");
  });

  it("uses the default for every existing and new bot without publishing account ids", async () => {
    const f = await fixture();
    const sibling = f.store.createBot({ name: "Sibling" });
    const before = JSON.stringify(f.store.bots);
    const patch = vi.spyOn(f.store, "patchBot");
    expect((await f.useDefault(f.added[2].id)).status).toBe(200);
    const next = f.store.createBot({ name: "New follower" });
    for (const bot of [f.bot, sibling, next]) {
      expect(f.controller.bots?.resolve(bot)).toMatchObject({ instanceId: f.added[2].id, mode: "automatic" });
      expect(bot.modelSelection.instanceId).toBe("claude");
    }
    expect(JSON.stringify(f.store.bots.filter((bot) => bot.id !== next.id))).toBe(before);
    expect(patch).not.toHaveBeenCalled();
    const disk = JSON.parse(readFileSync(join(f.root, "accounts.json"), "utf8"));
    expect(disk.defaults).toEqual({ claude: f.added[2].id });
    expect(disk).not.toHaveProperty("bindings");
  });

  it("marks only the effective default and clears the entry when the base is picked", async () => {
    const f = await fixture();
    const defaults = async () => (await f.request("GET", "/api/accounts")).body.accounts
      .filter((row: { of: string; default?: boolean }) => row.of === "claude" && row.default).map((row: { id: string }) => row.id);
    expect(await defaults()).toEqual(["claude"]);
    expect((await f.useDefault(f.added[1].id)).status).toBe(200);
    expect(await defaults()).toEqual([f.added[1].id]);
    expect((await f.useDefault("claude")).status).toBe(200);
    expect(await defaults()).toEqual(["claude"]);
    expect(JSON.parse(readFileSync(join(f.root, "accounts.json"), "utf8")).defaults?.claude).toBeUndefined();
    expect(f.resolve()).toBe(f.bot.modelSelection);
  });

  it("keeps this PC's default when another PC imports a base model change", async () => {
    const f = await fixture();
    expect((await f.useDefault(f.added[2].id)).status).toBe(200);
    f.store.patchBot(f.bot.id, { modelSelection: mergeSyncedModelSelection(f.bot.modelSelection,
      { instanceId: "claude", model: "new-model", modelMode: "automatic" }, () => true) });
    f.registry.get(f.added[2].id)!.models.options.push({ id: "new-model", label: "New" });
    expect(f.resolve()).toMatchObject({ instanceId: f.added[2].id, model: "new-model", mode: "automatic" });
    expect(JSON.stringify(f.bot.modelSelection)).not.toContain("acct_");
  });

  it("keeps the captured running instance while the next dispatch takes the new default", async () => {
    const f = await fixture();
    expect((await f.useDefault(f.added[0].id)).status).toBe(200);
    const task = f.store.taskByThread(f.bot.id, f.bot.threadId)!;
    task.lastInstanceId = f.added[0].id;
    f.providers.started(f.bot.threadId, f.resolve().instanceId);
    f.store.setActivity(f.bot.id, "working", f.bot.threadId);
    const before = JSON.stringify(f.bot);
    expect((await f.useDefault(f.added[2].id)).status).toBe(200);
    expect(f.resolve().instanceId).toBe(f.added[2].id);
    expect(f.controller.bots?.instance(f.bot)?.instanceId).toBe(f.added[0].id);
    expect(task.lastInstanceId).toBe(f.added[0].id);
    expect(JSON.stringify(f.bot)).toBe(before);
    f.providers.settled(f.bot.threadId);
    expect(f.controller.bots?.instance(f.bot)?.instanceId).toBe(f.added[2].id);
  });

  it("names the same engine on messages answered before and after Main changes", async () => {
    const f = await fixture();
    for (const account of [f.added[0], f.added[2]]) {
      expect((await f.useDefault(account.id)).status).toBe(200);
      const answeredBy = f.resolve();
      expect(answeredBy.instanceId).toBe(account.id);
      expect(f.controller.bots!.messageModel(answeredBy)).toEqual({ ...answeredBy, instanceId: "claude" });
    }
  });

  it("restores the default after restart without pending account state", async () => {
    const f = await fixture();
    expect((await f.useDefault(f.added[2].id)).status).toBe(200);
    f.controller.dispose();
    const accounts = new AccountService(f.root, () => f.bases);
    const controller = createAccountRuntime({ ...f.deps, accounts });
    controllers.push(controller);
    await controller.restore();
    expect(controller.bots?.resolve(f.bot).instanceId).toBe(f.added[2].id);
    expect(f.bot.pendingModelSelection).toBeUndefined();
  });

  it("verifies saved accounts side by side at startup", async () => {
    const f = await fixture();
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    for (const account of f.added) {
      const instance = f.registry.get(account.id)!;
      const snapshot = instance.snapshot.bind(instance);
      vi.spyOn(instance, "snapshot").mockImplementation(async (options) => { started.push(account.id); await gate; return snapshot(options); });
    }
    const restoring = f.controller.restore();
    await vi.waitFor(() => expect(started.sort()).toEqual(f.added.map((account) => account.id).sort()));
    release();
    await restoring;
    expect(f.added.map((account) => f.registry.accountBlocked(account.id))).toEqual([false, false, false]);
  });

  it("starts a bot's first message while an unfinished account still lists its models", async () => {
    const f = await fixture();
    expect((await f.useDefault(f.added[0].id)).status).toBe(200);
    f.store.patchBot(f.bot.id, { modelSelection: { instanceId: "claude", model: "claudeAgent-1" } });
    const unfinished = await f.accounts.add("codex");
    await f.deps.reload();
    let listed!: () => void;
    const modelsReady = new Promise<void>((resolve) => { listed = resolve; });
    Object.assign(f.registry.get(unfinished.id)!, { modelsReady });
    const startupTiming = createStartupTiming({ write: () => {} });
    startupTiming.background("models", modelsReady);
    startupTiming.afterPaint("accounts", () => f.controller.restore());
    const source = sliceBetween(readFileSync(new URL("./index.ts", import.meta.url), "utf8"), "function engineReady(", "async function startClaimedTurn(", "server/index.ts");
    const engineReady = evalSlice<(bot: BotRecord) => Promise<unknown>>({
      enginesReady: false, startupTiming, recoverySelection, registry: f.registry, botAccounts: f.controller.bots, accountRuntime: f.controller,
    }, `${ts.transpile(source, { target: ts.ScriptTarget.ESNext })}; return engineReady;`, "engineReady");
    const ready = vi.fn();
    const starting = engineReady(f.store.bot(f.bot.id)!).then(ready);
    startupTiming.paint();
    try {
      await vi.waitFor(() => expect(ready).toHaveBeenCalled());
    } finally {
      listed();
      await starting;
    }
    expect(f.accounts.get(unfinished.id)).toBeUndefined();
  });

  it("lets a model switch through while another account restores and holds one to the restoring account", async () => {
    const f = await fixture();
    expect((await f.useDefault(f.added[0].id)).status).toBe(200);
    const instance = f.registry.get(f.added[0].id)!;
    const snapshot = instance.snapshot.bind(instance);
    let verify!: () => void;
    const verified = new Promise<void>((resolve) => { verify = resolve; });
    vi.spyOn(instance, "snapshot").mockImplementation(async (options) => { await verified; return snapshot(options); });
    const restoring = f.controller.restore();
    expect(f.registry.accountBlocked(f.added[0].id)).toBe(true);
    expect(await f.patchModel({ instanceId: "codex", model: "codex-1" }, restoring)).toBe(200);
    const statuses: string[] = [];
    const toAccount = f.patchModel({ instanceId: "claude", model: "claudeAgent-1" }, restoring).then((status) => statuses.push(`switch ${status}`));
    const rename = f.patchModel({ instanceId: "codex", model: "codex-1" }, restoring, { name: "Renamed" }).then((status) => statuses.push(`rename ${status}`));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(statuses).toEqual([]);
    verify();
    await Promise.all([toAccount, rename, restoring]);
    expect(statuses).toEqual(["switch 200", "rename 200"]);
    expect(f.bot.name).toBe("Renamed");
  });

  async function waitingChoice(model: boolean) {
    const f = await fixture();
    await f.controller.restore();
    const [main, other] = f.added;
    expect((await f.useDefault(main.id)).status).toBe(200);
    const target = model ? main : other;
    const live = f.registry.get(target.id)!;
    const yes = await live.snapshot();
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    let confirmed: boolean | undefined;
    live.matchesLogin = () => confirmed;
    const joined = vi.fn();
    live.afterSignInCheck = async work => { joined(); await pending; confirmed = true; return work(yes); };
    f.registry.recordAccountCheck(target.id, { ...yes, signInPending: true });
    return { f, main, other, live, joined, finish };
  }

  it.each(["model", "Main", "destination"])("waits for the selected login before applying a %s change", async (press) => {
    const { f, main, other, live, joined, finish } = await waitingChoice(press === "model");
    const done = vi.fn();
    const result = (press === "model" ? f.patchModel({ instanceId: "claude", model: "claudeAgent-1" })
      : press === "Main" ? f.useDefault(other.id).then(row => row.status)
        : f.request("POST", `/api/accounts/${main.id}/sign-out`, { destinationId: other.id }).then(row => row.status)).then(done);
    await vi.waitFor(() => expect(joined).toHaveBeenCalledOnce());
    expect(done).not.toHaveBeenCalled();
    finish();
    await result;
    expect(done).toHaveBeenCalledWith(200);
    expect(live.matchesLogin!()).toBe(true);
  });

  it.each(["Main", "model", "sign out first", "sign out last"])("keeps the later choice when a login answers out of order: %s", async (press) => {
    const { f, main, other, joined, finish } = await waitingChoice(press === "model");
    const third = f.added[2].id;
    const remove = (destinationId: string) => f.request("POST", `/api/accounts/${main.id}/sign-out`, { destinationId });
    const first = press === "model" ? f.patchModel({ instanceId: "claude", model: "claudeAgent-1" })
      : press === "sign out first" ? remove(other.id) : f.useDefault(other.id);
    await vi.waitFor(() => expect(joined).toHaveBeenCalledOnce());
    if (press === "model") {
      const last = f.patchModel({ instanceId: "codex", model: "codex-1" });
      finish();
      expect(await Promise.all([first, last])).toEqual([200, 200]);
      expect(f.bot.modelSelection.instanceId).toBe("codex");
      return;
    }
    const last = press === "sign out last" ? await remove(third) : await f.useDefault(press === "Main" ? main.id : third);
    finish();
    await first;
    expect(last.status).toBe(200);
    expect(f.resolve().instanceId).toBe(press === "Main" ? main.id : third);
    if (press !== "Main") expect(f.logout).toHaveBeenCalledOnce();
  });

  it.each(["ready", "refused", "changed login"])("holds the departing Main through its replacement's check: %s", async (result) => {
    const { f, main, other, joined, finish, live } = await waitingChoice(false);
    const leaving = f.request("POST", `/api/accounts/${main.id}/sign-out`, {
      destinationId: other.id, ...(result === "changed login" && { login: "previous@example.test" }),
    });
    await vi.waitFor(() => expect(joined).toHaveBeenCalledOnce());
    try {
      expect(f.resolve).toThrow();
      expect(f.registry.accountAvailable(main.id)).toBe(false);
      expect(f.logout).not.toHaveBeenCalled();
    } finally {
      if (result === "refused") live.matchesLogin = () => false;
      finish();
      await leaving;
    }
    if (result === "ready") {
      expect(f.resolve().instanceId).toBe(other.id);
      expect(f.logout).toHaveBeenCalledOnce();
    } else {
      expect(f.resolve().instanceId).toBe(main.id);
      expect(f.logout).not.toHaveBeenCalled();
    }
  });

  it("keeps the latest model pick when an earlier one waits for a restoring account", async () => {
    const f = await fixture();
    expect((await f.useDefault(f.added[0].id)).status).toBe(200);
    const instance = f.registry.get(f.added[0].id)!;
    const snapshot = instance.snapshot.bind(instance);
    let verify!: () => void;
    const verified = new Promise<void>((resolve) => { verify = resolve; });
    vi.spyOn(instance, "snapshot").mockImplementation(async (options) => { await verified; return snapshot(options); });
    const restoring = f.controller.restore();
    const first = f.patchModel({ instanceId: "claude", model: "claudeAgent-1" }, restoring);
    const latest = f.patchModel({ instanceId: "codex", model: "codex-1" }, restoring);
    await new Promise((resolve) => setTimeout(resolve, 20));
    verify();
    expect(await Promise.all([first, latest, restoring.then(() => 0)])).toEqual([200, 200, 0]);
    expect(f.bot.modelSelection.instanceId).toBe("codex");
  });

  it.each(["stopped", "missing"])("asks for a choice for a %s default account", async (reason) => {
    const f = await fixture();
    expect((await f.useDefault(f.added[2].id)).status).toBe(200);
    if (reason === "stopped") await f.accounts.stop(f.added[2].id);
    else f.registry.remove(f.added[2].id);
    expect(f.resolve).toThrow(/account|choose/i);
    expect(f.logout).not.toHaveBeenCalled();
  });

  it("keeps separately configured profiles outside explicit account groups", async () => {
    const f = await fixture();
    expect((await f.useDefault(f.added[2].id)).status).toBe(200);
    const work = f.store.createBot({ name: "Work", modelSelection: { instanceId: "work", model: "claudeAgent-1" } });
    expect(f.controller.bots?.resolve(work)).toBe(work.modelSelection);
    expect(f.bases.work.environment).toEqual({ PROFILE: "work" });
    const result = await f.request("GET", "/api/accounts");
    expect(result.body.accounts.filter((row: { of: string }) => row.of === "claude")).toHaveLength(4);
    expect(result.body.accounts.find((row: { id: string }) => row.id === "work")).toMatchObject({ default: true, of: "work" });
  });

  it.each(["model", "effort"])("refuses unsupported %s before changing the default", async (kind) => {
    const f = await fixture();
    expect((await f.useDefault(f.added[0].id)).status).toBe(200);
    if (kind === "model") Object.assign(f.registry.get(f.added[2].id)!.models, { default: "other", options: [] });
    else {
      f.registry.get(f.added[2].id)!.adapter.capabilities.effortLevels = ["low"];
      f.store.patchBot(f.bot.id, { modelSelection: { ...f.bot.modelSelection, effort: "high" } });
    }
    const before = readFileSync(join(f.root, "accounts.json"), "utf8");
    expect((await f.useDefault(f.added[2].id)).status).toBe(400);
    expect(readFileSync(join(f.root, "accounts.json"), "utf8")).toBe(before);
  });

  it("tells the Usage page which bot and which setting blocked a Main switch", async () => {
    const f = await fixture();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    f.store.patchBot(f.bot.id, { modelSelection: { ...f.bot.modelSelection, model: "claudeAgent-retired" } });
    expect(await f.useDefault(f.added[0].id)).toMatchObject({ status: 400, body: { code: "main-model", bot: "Routing fixture" } });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("refused (main-model)"));
    f.store.patchBot(f.bot.id, { modelSelection: { ...f.bot.modelSelection, model: "claudeAgent-1", effort: "max" } });
    expect((await f.useDefault(f.added[0].id)).body).toMatchObject({ code: "main-effort", bot: "Routing fixture" });
    await f.accounts.stop(f.added[1].id);
    expect((await f.useDefault(f.added[1].id)).body.code).toBe("main-unavailable");
    expect(f.accounts.defaultFor("claude")).toBeUndefined();
  });

  it("shows Grok 5 only when the current Main lists it, even with rotation", async () => {
    const f = await fixture(false, "grok");
    const [a, b] = f.added;
    f.registry.get(b.id)!.models.options.push({ id: "grok-5-beta", label: "Grok 5" });
    const slots = [a, b].map(({ id, generation }) => ({ id, base: "grok", engine: "grok" as const, generation, identity: id, loginKey: id }));
    const bots = new BotAccounts(f.accounts, f.registry, f.store, { captured: () => null, rotation: () => ({
      snapshot: () => slots, login: id => slots.find(slot => slot.id === id), allowed: () => true,
      offers: (id, model) => f.registry.get(id)!.models.options.some(option => option.id === model),
    }) });
    const picks = async () => bots.pickerInstances(await f.registry.describe({ refresh: true }))
      .find(row => row.instanceId === "grok")?.pickerModels?.options.map(option => option.id);
    expect((await f.useDefault(a.id)).status).toBe(200);
    expect(await picks()).not.toContain("grok-5-beta");
    const bot = { modelSelection: { instanceId: "grok", model: "grok-5-beta" } };
    expect(() => bots.resolve(bot)).toThrow("This account does not offer the selected model; choose a model first");
    expect((await f.useDefault(b.id)).status).toBe(200);
    expect(await picks()).toContain("grok-5-beta");
    expect(bots.resolve(bot).instanceId).toBe(b.id);
  });

  it("lets a new Grok bot made under a legacy grok-4.6 config switch Main", async () => {
    const f = await fixture(false, "grok");
    const home = join(f.root, "grok-home");
    mkdirSync(join(home, ".grok"), { recursive: true });
    writeFileSync(join(home, ".grok", "config.toml"), '[models]\ndefault = "grok-4.6"\n\n[model."grok-4.6"]\nname = "Grok 4.6"\n');
    const legacy = readGrokModelCatalog({ HOME: home });
    Object.assign(f.registry.get("grok")!.models, legacy);
    f.registry.get(f.added[0].id)!.models.options.push({ id: "grok-4.7", label: "Grok 4.7" });
    const bot = f.store.createBot({ name: "New Grok", modelSelection: { instanceId: "grok", model: legacy.default, mode: "automatic" } });
    expect(bot.modelSelection.model).toBe("grok-4.7");
    expect((await f.useDefault(f.added[0].id)).status).toBe(200);
  });

  it("does not let a hidden bot block a Main switch or removal, and refuses its send once un-hidden", async () => {
    const f = await fixture();
    const hidden = f.store.createBot({ name: "Momo" });
    f.store.patchBot(hidden.id, { hidden: true, modelSelection: { ...hidden.modelSelection, model: "claudeAgent-retired" } });
    expect((await f.useDefault(f.added[0].id)).status).toBe(200);
    await f.controller.remove(f.added[0].id, f.added[2].id);
    expect(f.accounts.isDefault(f.added[2].id)).toBe(true);
    f.store.patchBot(hidden.id, { hidden: false });
    expect(() => f.controller.bots!.resolve(f.store.bot(hidden.id)!)).toThrow("does not offer the selected model");
  });

  it("validates HTTP model picks against the default catalog and keeps portable ids", async () => {
    const f = await fixture();
    expect((await f.useDefault(f.added[2].id)).status).toBe(200);
    f.registry.get(f.added[2].id)!.models.options.push({ id: "exclusive", label: "Exclusive" });
    expect(await f.patchModel({ instanceId: "claude", model: "exclusive", mode: "automatic" })).toBe(200);
    expect(f.resolve()).toMatchObject({ instanceId: f.added[2].id, model: "exclusive", mode: "automatic" });
    const before = JSON.stringify(f.bot.modelSelection);
    expect(await f.patchModel({ instanceId: "claude", model: "base-only" })).toBe(400);
    expect(await f.patchModel({ instanceId: f.added[0].id, model: "claudeAgent-1" })).toBe(400);
    expect(JSON.stringify(f.bot.modelSelection)).toBe(before);
    expect(await f.patchModel({ instanceId: "custom", model: "custom-1", mode: "pinned" })).toBe(200);
    expect(f.resolve().instanceId).toBe("custom");
  });

  it("applies live effort only to the captured account after the default changes", async () => {
    const f = await fixture();
    expect((await f.useDefault(f.added[0].id)).status).toBe(200);
    f.store.setActivity(f.bot.id, "working", f.bot.threadId);
    f.providers.started(f.bot.threadId, f.resolve().instanceId);
    expect((await f.useDefault(f.added[2].id)).status).toBe(200);
    const selected = vi.fn(async () => true);
    const next = vi.fn(async () => true);
    f.registry.get(f.added[0].id)!.adapter.applyEffort = selected;
    f.registry.get(f.added[2].id)!.adapter.applyEffort = next;
    expect(await f.patchModel({ ...f.bot.modelSelection, effort: "high" })).toBe(200);
    expect(selected).toHaveBeenCalledWith(f.bot.threadId, "high");
    expect(next).not.toHaveBeenCalled();
    f.providers.settled(f.bot.threadId);
  });

  it.each(["GET", "POST"])("removes the per-bot account %s route", async (method) => {
    const f = await fixture();
    expect((await f.request(method, `/api/bots/${f.bot.id}/account`, { accountId: f.added[0].id })).handled).toBe(false);
  });

  it("removes the standalone per-bot move route", async () => {
    const f = await fixture();
    expect((await f.request("POST", `/api/accounts/${f.added[0].id}/move-bots`, { destinationId: f.added[2].id })).handled).toBe(false);
  });

  it.each(["pending", "stopped", "blocked"])("refuses a %s account as the default", async (state) => {
    const f = await fixture();
    const id = state === "pending" ? (await f.accounts.add("claude")).id : f.added[0].id;
    if (state === "stopped") await f.accounts.stop(id);
    if (state === "blocked") f.registry.blockAccount(id, true);
    expect((await f.useDefault(id)).status).toBe(409);
    expect(f.resolve()).toBe(f.bot.modelSelection);
  });

  it("serializes default picks with provider settings and fails before committing", async () => {
    const f = await fixture();
    f.deps.configBusy.mockReturnValue(true);
    expect((await f.useDefault(f.added[0].id)).status).toBe(409);
    expect(f.resolve()).toBe(f.bot.modelSelection);
  });

  it.each(["respond", "interrupt"] as const)("keeps %s on the captured account during a drain after the default changes", async (action) => {
    const f = await fixture();
    expect((await f.useDefault(f.added[0].id)).status).toBe(200);
    f.store.setActivity(f.bot.id, "working", f.bot.threadId);
    f.providers.started(f.bot.threadId, f.added[0].id);
    expect((await f.useDefault(f.added[2].id)).status).toBe(200);
    await f.controller.remove(f.added[0].id, f.added[2].id);
    const respond = vi.fn(async (_threadId: string, _instanceId: string) => "allowed-once" as const);
    const interrupt = vi.spyOn(f.registry.get(f.added[0].id)!.adapter, "interruptTurn");
    const baseInterrupt = vi.spyOn(f.registry.get("claude")!.adapter, "interruptTurn");
    const routes = createBotChatRoutes({ store: f.store, registry: f.registry,
      instanceForBot: (bot: BotRecord, threadId?: string) => f.controller.bots?.instance(bot, threadId) ?? null,
      answerRequest: respond, requestBehavior: () => "allow", resolveAndSendRoutine: () => false,
      routines: { activeRunForBot: () => null }, taskResumes: { forgetThread: () => {} },
      turnStartClaims: new Map(), dispatchedAt: () => undefined,
      bumpTurnEpoch: () => 1, markThreadInterrupted: () => {}, flushInterruptedTask: () => null,
      closeOpenApprovals: () => {}, releaseInterruptedBot: () => {}, broadcast: () => {},
      botHasActiveTurn: () => true,
    } as unknown as Parameters<typeof createBotChatRoutes>[0]);
    const req = Object.assign(Readable.from([JSON.stringify({ requestId: "approval", behavior: "allow" })]), { headers: { "content-type": "application/json" } }) as unknown as IncomingMessage;
    const res = { writeHead: vi.fn(), end: vi.fn() } as unknown as ServerResponse;
    await routes[action](req, res, ["", f.bot.id] as RegExpMatchArray);
    if (action === "respond") expect(respond.mock.calls[0]?.[1]).toBe(f.added[0].id);
    else { expect(interrupt).toHaveBeenCalledWith(f.bot.threadId); expect(baseInterrupt).not.toHaveBeenCalled(); }
    expect(f.logout).not.toHaveBeenCalled();
    f.providers.settled(f.bot.threadId);
  });
});

describe("account removal drain", () => {
  it("pushes Main changes and drain completion with current account metadata", async () => {
    const f = await fixture();
    const source = f.added[0].id;
    const destination = f.added[2].id;
    await f.useDefault(source);
    expect(f.deps.changed).toHaveBeenCalled();
    const rows = () => f.controller.bots!.accountInstances(f.registry.describeSaved());
    await f.registry.describeCached();
    expect(rows().find((row) => row.instanceId === source)).toMatchObject({ accountMain: true, accountState: "ready", accountOf: "claude" });
    f.providers.started("draining", source);
    await f.controller.remove(source, destination);
    expect(rows().find((row) => row.instanceId === source)?.drain).toMatchObject({ destinationId: destination, phase: "draining" });
    f.providers.settled("draining");
    f.deps.changed.mockClear();
    await f.controller.resumeDrains();
    expect(f.deps.changed).toHaveBeenCalled();
    expect(rows().find((row) => row.instanceId === source)).toBeUndefined();
    expect(rows().find((row) => row.instanceId === destination)?.accountMain).toBe(true);
  });

  it.each(["claude", "added", "base destination"])("routes new work to the confirmed destination during a %s drain", async (source) => {
    const f = await fixture();
    const id = source === "claude" ? "claude" : f.added[0].id;
    const destinationId = source === "base destination" ? "claude" : f.added[2].id;
    if (id !== "claude") await f.useDefault(id);
    f.providers.started("in-flight", id);
    await f.controller.remove(id, destinationId);
    expect(f.accounts.drains[id]?.phase).toBe("draining");
    expect(f.resolve().instanceId).toBe(destinationId);
    expect(f.controller.bots?.catalogInstanceId(f.bot.modelSelection)).toBe(destinationId);
    expect(f.controller.bots?.checkSelection(f.bot.modelSelection)).toBe(f.bot.modelSelection);
    expect(f.controller.bots?.noteAccount()).toEqual({ instanceId: destinationId, available: true });
    const candidate = { instanceId: "claude", driverKind: "claudeAgent", available: true, defaultModel: "claudeAgent-1", capabilities: {} };
    const lookup = (instanceId: string): AutomaticCandidate | undefined => f.controller.bots?.automaticCandidate({ ...candidate, instanceId }, lookup);
    expect(f.controller.bots?.automaticCandidate(candidate, lookup)).toMatchObject({ available: true, instanceId: "claude" });
    expect(f.providers.current("in-flight")?.instanceId).toBe(id);
    expect(f.logout).not.toHaveBeenCalled();
    const next = f.store.createBot({ name: "Destination turn" });
    f.providers.started(next.threadId, destinationId);
    f.store.setActivity(next.id, "working", next.threadId);
    f.providers.settled("in-flight");
    await f.controller.resumeDrains();
    expect(f.logout).toHaveBeenCalledExactlyOnceWith(id, undefined);
    expect(f.providers.current(next.threadId)?.instanceId).toBe(destinationId);
    expect(f.resolve().instanceId).toBe(destinationId);
    f.providers.settled(next.threadId);
  });

  it("directs unavailable accounts to the current sign-in and main-account actions", async () => {
    const f = await fixture();
    await f.useDefault(f.added[0].id);
    await f.accounts.stop(f.added[0].id);
    expect(f.resolve).toThrow("Sign in again in Settings > Connections");
    expect(() => f.controller.bots?.checkSelection({ instanceId: f.added[0].id, model: "claudeAgent-1" })).toThrow("Use Set as Main on the Usage page");
    expect((await f.request("POST", `/api/accounts/${f.added[0].id}/default`)).body.error).toContain("Sign in again in Settings > Connections");
  });

  it("routes a pinned chat past a signed-out Main and a full account", async () => {
    const f = await fixture();
    const [a, b, c] = f.added;
    f.bot.modelSelection.mode = "pinned";
    await f.useDefault(a.id);
    await f.registry.describe({ refresh: true });
    await f.controller.signedOut(a.id);
    const configs = instanceConfigs({ instances: f.bases }, f.accounts.snapshot);
    const login = (id: string) => subscriptionLogin(id, configs[id], f.registry, f.accounts, () => false);
    const waits = new LimitWaits({
      file: join(f.root, "waits.json"), deviceId: () => "here",
      current: () => ({ threadId: f.bot.threadId, controlKey: "bot", busy: false }),
      rotation: {
        login, signedOut: id => signedOutLogin(id, f.registry, f.accounts),
        snapshot: (_, source) => f.added.flatMap(({ id }) => source?.id === id ? source : login(id) ?? []),
        allowed: () => true, verify: async () => true, main: base => f.accounts.defaultFor(base) ?? base,
        eligible: slot => f.controller.bots!.canRotate(slot.id, f.bot.modelSelection, () => [], f.bot),
        commit: async (id, guard) => { await f.controller.useForBots(id, guard); },
        current: () => true, control: () => "bot", label: slot => slot.id,
      },
      usage: async row => ({ retryAt: 0, report: { observedAt: new Date().toISOString(), singleWindow: true,
        windows: [{ id: "seven_day", usedPercent: row.selection.instanceId === b.id ? 100 : 11, resetsAt: null }] } }),
      dispatch: async () => { throw new Error("preflight must not dispatch"); },
    });
    const recover = () => recoverAccount(waits, f.controller.bots!, f.registry, f.bot, f.bot.threadId, () => true);
    vi.spyOn(f.registry.logins, "state").mockReturnValueOnce("pending");
    expect(recover()).toBeUndefined();
    f.accounts.signingOut.add(a.id);
    expect(recover()).toBeUndefined();
    f.accounts.signingOut.delete(a.id);
    expect(await recover()).toBe(true);
    expect(f.resolve()).toEqual({ ...f.bot.modelSelection, instanceId: c.id });
    expect(f.accounts.defaultFor("claude")).toBe(c.id);
  });

  it("stops new chats on a Main whose turn just signed out and keeps its sessions, generation and other accounts", async () => {
    const f = await fixture();
    const [main, other] = f.added;
    expect((await f.useDefault(main.id)).status).toBe(200);
    f.store.setResumeCursor(f.bot.id, main.id, "cursor-1");
    f.store.recordNativePrompt(f.bot.id, f.bot.threadId, main.id, { first: 10, last: 20 });
    const commit = vi.spyOn(f.accounts as unknown as { commit(next: unknown): void }, "commit");
    const invalidate = vi.spyOn(f.registry, "invalidateAccount");
    const clear = vi.spyOn(f.store, "clearAccountSessions");
    f.deps.changed.mockClear();
    await f.controller.signedOut?.(main.id);
    expect(f.resolve).toThrow("This account is signed out. Sign in again, then send your message.");
    expect(f.accounts.get(main.id)).toMatchObject({ state: "stopped", generation: main.generation, identity: main.identity });
    expect(f.accounts.defaultFor("claude")).toBe(main.id);
    expect(commit).toHaveBeenCalledOnce();
    expect(invalidate).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
    expect(f.deps.changed).toHaveBeenCalled();
    expect(f.deps.changed.mock.calls.every((call) => call[0] === undefined)).toBe(true);
    expect(f.bot.resumeCursors[main.id]).toBe("cursor-1");
    expect(f.bot.tasks?.[0].resumeCursors[main.id]).toBe("cursor-1");
    expect(f.bot.tasks?.[0].nativePrompt).toMatchObject({ cursor: "cursor-1", first: 10, last: 20 });
    expect(new AccountService(f.root, () => f.bases).get(main.id)).toMatchObject({ state: "stopped", generation: main.generation });
    expect(f.registry.accountAvailable(other.id)).toBe(true);
    expect((await f.useDefault(other.id)).status).toBe(200);
    expect(f.resolve().instanceId).toBe(other.id);
  });

  it("refuses a send to a signed-out base Main with the signed-out line", async () => {
    const f = await fixture();
    const commit = vi.spyOn(f.accounts as unknown as { commit(next: unknown): void }, "commit");
    expect(f.resolve()).toBe(f.bot.modelSelection);
    await f.controller.signedOut?.("claude");
    expect(f.resolve).toThrow("This account is signed out. Sign in again, then send your message.");
    expect(commit).not.toHaveBeenCalled();
    expect(f.registry.accountAvailable(f.added[0].id)).toBe(true);
  });

  it.each(["codex", "grok"])("keeps a confirmed added %s Main when one check gives no answer", async (of) => {
    const f = await fixture(false, of);
    await f.controller.restore();
    const [main] = f.added;
    expect((await f.useDefault(main.id)).status).toBe(200);
    const live = f.registry.get(main.id)!;
    vi.useFakeTimers();
    live.snapshot = async () => ({ state: "available", authenticated: undefined, accountIdentity: undefined });
    await f.registry.recheck(main.id);
    expect(f.resolve().instanceId).toBe(main.id);
    live.snapshot = async () => ({ state: "unavailable", cliMissing: false });
    await f.registry.recheck(main.id);
    expect(f.resolve().instanceId).toBe(main.id);
    live.snapshot = async () => ({ state: "available", authenticated: false });
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.resolve).toThrow(/signed out/);
  });

  it.each([false, undefined])("refuses a line before recording it when the login changed or cannot be read (matches: %s)", async (matches) => {
    const f = await fixture();
    await f.controller.restore();
    const [main] = f.added;
    expect((await f.useDefault(main.id)).status).toBe(200);
    Object.assign(f.registry.get(main.id)!, { matchesLogin: () => matches });
    expect(f.resolve).toThrow(matches === false ? "This account is signed out. Sign in again, then send your message." : "This account's sign-in isn't confirmed yet.");
  });

  it("routes a group turn to a waiting Main only while its login check can be joined", async () => {
    const f = await fixture();
    await f.controller.restore();
    const { main, yes, answer } = await slowMain(f);
    const live = f.registry.get(main.id)!;
    live.matchesLogin = () => undefined;
    live.afterSignInCheck = async work => work(yes);
    const check = f.registry.recheck(main.id);
    expect(f.resolve().instanceId).toBe(main.id);
    await vi.advanceTimersByTimeAsync(3500);
    expect(f.resolve().instanceId).toBe(main.id);
    live.matchesLogin = () => false;
    expect(f.resolve).toThrow(/signed out/);
    answer(yes);
    await check;
  });

  it.each([3500, 12_000])("frees a held Main when its slow check ends in yes after %i ms", async (elapsed) => {
    const f = await fixture();
    const { main, yes, answer } = await slowMain(f);
    await f.controller.observe(main.id, { state: "available" });
    const look = f.registry.retryAccount(main.id);
    await vi.advanceTimersByTimeAsync(elapsed);
    await look;
    expect(f.resolve).toThrow(/isn't confirmed/);
    answer(yes);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.resolve().instanceId).toBe(main.id);
  });

  it.each(["claude", "codex", "grok"])("keeps the confirmed %s Main and its helpers until a late no", async (of) => {
    const f = await fixture(false, of);
    await f.controller.restore();
    const { main, answer } = await slowMain(f);
    const look = f.registry.recheck(main.id);
    await vi.advanceTimersByTimeAsync(12_000);
    await look;
    expect(f.resolve().instanceId).toBe(main.id);
    expect(f.registry.accountSnapshot(main.id)?.accountIdentity).toBe(main.identity);
    expect(await f.registry.get(main.id)!.generateText!("hello")).toBe(main.id);
    expect(f.generators.get(main.id)).toHaveBeenCalledOnce();
    answer({ state: "available", authenticated: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.resolve).toThrow(/signed out/);
  });

  it.each(["codex", "grok"])("keeps a confirmed %s Main authenticated after a slow check times out past 30 s", async (of) => {
    const f = await fixture(false, of);
    await f.controller.restore();
    const { main, answer } = await slowMain(f);
    const look = f.registry.recheck(main.id);
    await vi.advanceTimersByTimeAsync(SIGN_IN_ANSWER_MS + 100);
    await look;
    expect(f.registry.accountAvailable(main.id, true)).toBe(true);
    expect(f.registry.accountSnapshot(main.id)?.authenticated).toBe(true);
    expect(f.registry.accountSnapshot(main.id)?.accountIdentity).toBe(main.identity);
    expect(f.resolve().instanceId).toBe(main.id);
    answer({ state: "available", authenticated: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.resolve).toThrow(/signed out/);
  });

  it.each(["codex", "grok"])("accepts a late signed-in answer while an added %s Main is still checking", async (of) => {
    const f = await fixture(false, of);
    const { main, yes, answer } = await slowMain(f);
    f.registry.checkAccount(main.id);
    const look = f.registry.retryAccount(main.id);
    await vi.advanceTimersByTimeAsync(12_000);
    await look;
    expect(f.registry.accountChecking(main.id) || f.registry.accountBlocked(main.id)).toBe(true);
    answer(yes);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.resolve().instanceId).toBe(main.id);
  });

  it.each(["yes", "no", "changed", "expired"])("waits for the first answer on restart before routing a send: %s", async (outcome) => {
    const f = await fixture();
    const { main, yes, answer } = await slowMain(f);
    const restoring = f.controller.restore();
    await f.controller.sorted;
    const send = vi.fn(f.resolve);
    const sent = f.controller.restoredFor("claude")!.then(send).catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(send).not.toHaveBeenCalled();
    expect(f.registry.accountChecking(main.id)).toBe(true);
    if (outcome === "expired") {
      await vi.advanceTimersByTimeAsync(SIGN_IN_ANSWER_MS - 12_000);
      await restoring;
      await vi.advanceTimersByTimeAsync(0);
      expect(send).not.toHaveBeenCalled();
      answer(yes);
      await vi.advanceTimersByTimeAsync(1000);
    } else if (outcome === "changed") answer({ ...yes, accountIdentity: "another-login" });
    else answer(outcome === "yes" ? yes : { state: "available", authenticated: false });
    await restoring;
    if (outcome === "yes" || outcome === "expired") expect(await sent).toMatchObject({ instanceId: main.id });
    else expect(await sent).toContain("signed out");
    expect(send).toHaveBeenCalledOnce();
  });

  it.each(["yes", "no", "changed"])("keeps a first line over broken restart checks until %s", async (outcome) => {
    const f = await fixture();
    const [main] = f.added;
    expect((await f.useDefault(main.id)).status).toBe(200);
    const live = f.registry.get(main.id)!;
    const yes = await live.snapshot();
    live.snapshot = async () => ({ state: "available" });
    vi.useFakeTimers();
    const restoring = f.controller.restore();
    await f.controller.sorted;
    const send = vi.fn(f.resolve);
    const sent = f.controller.restoredFor("claude")!.then(send).catch((error: Error) => error.message);
    await restoring;
    await vi.advanceTimersByTimeAsync(1000);
    expect(send).not.toHaveBeenCalled();
    live.snapshot = async () => outcome === "yes" ? yes : outcome === "changed" ? { ...yes, accountIdentity: "stranger" } : { state: "available", authenticated: false };
    await f.registry.retryAccount(main.id);
    if (outcome === "yes") expect(await sent).toMatchObject({ instanceId: main.id });
    else expect(await sent).toContain("signed out");
    expect(send).toHaveBeenCalledOnce();
  });

  it("keeps a plan that ended out of rotation during a slow check", async () => {
    const f = await fixture();
    const { main, yes } = await slowMain(f);
    f.registry.recordAccountCheck(main.id, { ...yes, authChecked: true, reason: "inactive_subscription" });
    const look = f.registry.recheck(main.id);
    await vi.advanceTimersByTimeAsync(3000);
    await look;
    expect(signedOutLogin(main.id, f.registry, f.accounts)?.free).toBe(true);
  });

  it.each([false, true])("never switches an idle Main to a different login (late: %s)", async (late) => {
    const f = await fixture();
    await f.controller.restore();
    const { main, yes, answer } = await slowMain(f);
    const look = f.registry.recheck(main.id);
    if (late) await vi.advanceTimersByTimeAsync(3000);
    answer({ ...yes, accountIdentity: "another-login" });
    await look;
    await vi.advanceTimersByTimeAsync(0);
    await f.controller.resumeDrains();
    expect(f.resolve).toThrow(/signed out/);
    expect(f.accounts.get(main.id)?.identity).toBe(main.identity);
  });

  it("keeps a signed-out Main blocked after a late yes", async () => {
    const f = await fixture();
    await f.controller.restore();
    const { main, yes, answer } = await slowMain(f);
    const look = f.registry.recheck(main.id);
    await vi.advanceTimersByTimeAsync(3000);
    await look;
    await f.controller.signedOut(main.id);
    answer(yes);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.resolve).toThrow(/signed out/);
  });

  it.each(["claude", "codex", "grok"])("keeps the confirmed %s Main after a broken check until a real no", async (of) => {
    const f = await fixture(false, of);
    const [main] = f.added;
    expect((await f.useDefault(main.id)).status).toBe(200);
    await f.controller.restore();
    const live = f.registry.get(main.id)!;
    vi.useFakeTimers();
    live.snapshot = async () => { throw new Error("spawn EAGAIN"); };
    await f.registry.recheck(main.id);
    expect(f.resolve().instanceId).toBe(main.id);
    live.snapshot = async () => ({ state: "available", authenticated: false });
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.resolve).toThrow(/signed out/);
  });

  it("holds a Main after a failed check before any confirmation this run", async () => {
    const f = await fixture();
    const [main] = f.added;
    expect((await f.useDefault(main.id)).status).toBe(200);
    await f.controller.observe(main.id, { state: "unavailable", reason: "auth status timed out" });
    expect(signedOutLogin(main.id, f.registry, f.accounts)).toBeUndefined();
    expect(f.accounts.get(main.id)?.state).toBe("ready");
    expect(f.registry.accountBlocked(main.id)).toBe(true);
    expect(f.resolve).toThrow(/^This account's sign-in isn't confirmed yet\.$/);
  });

  it("tells a Main whose Claude CLI is missing that Claude isn't installed, not signed out", async () => {
    const f = await fixture();
    const [main] = f.added;
    expect((await f.useDefault(main.id)).status).toBe(200);
    f.registry.get("claude")!.snapshot = async () => ({ state: "unavailable", reason: "`claude` CLI not found", cliMissing: true });
    await f.registry.describe({ refresh: true });
    await f.controller.observe(main.id, { state: "unavailable", reason: "`claude` CLI not found", cliMissing: true });
    expect(f.registry.accountBlocked(main.id)).toBe(true);
    expect(f.resolve).toThrow(/^Claude isn't installed or isn't answering on this PC\.$/);
  });

  it("names Codex when a Codex Main's CLI is missing", async () => {
    const f = await fixture(false, "codex");
    const [main] = f.added;
    expect((await f.useDefault(main.id)).status).toBe(200);
    f.registry.get("codex")!.snapshot = async () => ({ state: "unavailable", reason: "`codex` CLI not found", cliMissing: true });
    await f.registry.describe({ refresh: true });
    await f.controller.observe(main.id, { state: "unavailable", reason: "`codex` CLI not found", cliMissing: true });
    expect(f.resolve).toThrow(/^Codex isn't installed or isn't answering on this PC\.$/);
  });

  it("names Grok when a Grok Main's CLI is missing", async () => {
    const f = await fixture(false, "grok");
    const [main] = f.added;
    expect((await f.useDefault(main.id)).status).toBe(200);
    f.registry.get("grok")!.snapshot = async () => ({ state: "unavailable", reason: "`grok` CLI not found", cliMissing: true });
    await f.registry.describe({ refresh: true });
    await f.controller.observe(main.id, { state: "unavailable", reason: "`grok` CLI not found", cliMissing: true });
    expect(f.resolve).toThrow(/^Grok isn't installed or isn't answering on this PC\.$/);
  });

  it("keeps last-account sign-out available without changing portable selections", async () => {
    const f = await fixture(true);
    const before = JSON.stringify(f.bot.modelSelection);
    await f.controller.remove("claude");
    expect(JSON.stringify(f.bot.modelSelection)).toBe(before);
    expect(f.logout).toHaveBeenCalledExactlyOnceWith("claude", undefined);
  });

  it("moves the base default and every follower only after successful sign-out", async () => {
    const f = await fixture();
    const sibling = f.store.createBot({ name: "Sibling" });
    const before = JSON.stringify(f.store.bots);
    await f.controller.remove("claude", f.added[2].id);
    for (const bot of [f.bot, sibling]) expect(f.controller.bots?.resolve(bot).instanceId).toBe(f.added[2].id);
    expect(JSON.stringify(f.store.bots)).toBe(before);
    expect(f.registry.get("claude")).not.toBeNull();
    expect(f.registry.accountBlocked("claude")).toBe(true);
    expect(JSON.parse(readFileSync(join(f.root, "accounts.json"), "utf8")).defaults).toEqual({ claude: f.added[2].id });
  });

  it("does not turn a draining base selection into an Auto fallback", async () => {
    const f = await fixture();
    f.active.add(f.bot.id);
    await f.controller.remove("claude", f.added[2].id);
    expect(f.resolve().instanceId).toBe(f.added[2].id);
    expect(f.logout).not.toHaveBeenCalled();
  });

  it("waits for a helper captured on the existing sign-in before a named drain", async () => {
    const f = await fixture();
    let finish!: (value: string) => void;
    const generated = f.generators.get("claude")!;
    generated.mockImplementationOnce(async () => new Promise<string>((resolve) => { finish = resolve; }));
    const work = f.registry.get("claude")!.generateText!("notes");
    expect(generated).toHaveBeenCalledTimes(1);
    await f.controller.remove("claude", f.added[2].id);
    expect(f.logout).not.toHaveBeenCalled();
    await expect(f.registry.get("claude")!.generateText!("again")).rejects.toThrow(/auth/i);
    finish("done");
    await work;
    await f.controller.resumeDrains();
    expect(f.logout).toHaveBeenCalledExactlyOnceWith("claude", undefined);
  });

  it.each(["turn", "claim", "queued", "routine", "helper", "pending"])("waits for a live %s before logout and moves only after success", async (kind) => {
    const f = await fixture();
    expect((await f.useDefault(f.added[0].id)).status).toBe(200);
    if (kind === "pending") {
      f.bot.pendingModelSelection = f.bot.modelSelection;
      f.bot.modelSelection = { instanceId: "custom", model: "custom-1" };
    }
    if (kind === "helper") f.helpers.add(f.added[0].id);
    else if (kind === "routine") f.providers.started("routine-thread", f.added[0].id);
    else {
      f.active.add(f.bot.id);
      if (kind === "turn" || kind === "pending") f.providers.started(f.bot.threadId, f.added[0].id);
    }
    await f.controller.remove(f.added[0].id, f.added[2].id);
    expect(f.accounts.get(f.added[0].id)).toBeDefined();
    expect(f.logout).not.toHaveBeenCalled();
    expect(f.registry.accountBlocked(f.added[0].id)).toBe(true);
    expect((await f.useDefault(f.added[0].id)).status).toBe(409);
    expect(f.providers.started("new-thread", f.added[0].id)).toBeNull();
    f.active.clear(); f.helpers.clear();
    f.providers.settled(f.bot.threadId); f.providers.settled("routine-thread");
    await f.controller.resumeDrains?.();
    if (kind === "pending") { f.bot.modelSelection = f.bot.pendingModelSelection!; delete f.bot.pendingModelSelection; }
    expect(f.logout).toHaveBeenCalledExactlyOnceWith(f.added[0].id, undefined);
    expect(f.accounts.get(f.added[0].id)).toBeUndefined();
    expect(f.resolve().instanceId).toBe(f.added[2].id);
  });

  it("requires one named destination and refuses a draining destination", async () => {
    const f = await fixture();
    expect((await f.useDefault(f.added[0].id)).status).toBe(200);
    expect((await f.request("POST", `/api/accounts/${f.added[0].id}/sign-out`)).status).toBe(400);
    expect(f.logout).not.toHaveBeenCalled();
    f.active.add(f.bot.id);
    await f.controller.remove(f.added[0].id, f.added[2].id);
    expect((await f.useDefault(f.added[0].id)).status).toBe(409);
    await expect(f.controller.remove(f.added[2].id)).rejects.toThrow(/destination/i);
  });

  it.each(["model", "effort"])("refuses a destination with unsupported %s before starting a drain", async (kind) => {
    const f = await fixture();
    expect((await f.useDefault(f.added[0].id)).status).toBe(200);
    if (kind === "model") Object.assign(f.registry.get(f.added[2].id)!.models, { default: "other", options: [] });
    else {
      f.store.patchBot(f.bot.id, { modelSelection: { ...f.bot.modelSelection, effort: "high" } });
      f.registry.get(f.added[2].id)!.adapter.capabilities.effortLevels = ["low"];
    }
    const before = readFileSync(join(f.root, "accounts.json"), "utf8");
    await expect(f.controller.remove(f.added[0].id, f.added[2].id)).rejects.toThrow(/model|effort/i);
    expect(f.logout).not.toHaveBeenCalled();
    expect(readFileSync(join(f.root, "accounts.json"), "utf8")).toBe(before);
  });

  it.each(["model", "effort"])("selects the first compatible sign-out destination for %s", async (kind) => {
    const f = await fixture();
    expect((await f.useDefault(f.added[0].id)).status).toBe(200);
    const candidates = ["claude", f.added[1].id];
    for (const id of candidates) {
      if (kind === "model") Object.assign(f.registry.get(id)!.models, { default: "other", options: [] });
      else f.registry.get(id)!.adapter.capabilities.effortLevels = ["low"];
    }
    if (kind === "effort") f.bot.pendingModelSelection = { ...f.bot.modelSelection, effort: "high" };
    const path = `/api/accounts/${f.added[0].id}/destination`;
    const before = readFileSync(join(f.root, "accounts.json"), "utf8");
    const selected = await f.request("GET", path);
    expect(selected.status).toBe(200);
    expect(selected.body).toEqual({ destinationId: f.added[2].id });
    expect(f.logout).not.toHaveBeenCalled();
    expect(readFileSync(join(f.root, "accounts.json"), "utf8")).toBe(before);
    expect((await f.request("POST", `/api/accounts/${f.added[0].id}/sign-out`, selected.body)).status).toBe(200);
    expect(f.logout).toHaveBeenCalledExactlyOnceWith(f.added[0].id, undefined);
  });

  it.each(["claude", "codex"])("skips unconfirmed %s authentication when selecting a sign-out destination", async (of) => {
    const f = await fixture(false, of);
    expect((await f.useDefault(f.added[0].id)).status).toBe(200);
    vi.spyOn(f.registry.get(of)!, "snapshot").mockResolvedValue({ state: "available" });
    await f.registry.describe({ refresh: true });
    const result = await f.request("GET", `/api/accounts/${f.added[0].id}/destination`);
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ destinationId: f.added[1].id });
    expect(f.logout).not.toHaveBeenCalled();
    expect(f.accounts.isDefault(f.added[0].id)).toBe(true);
  });

  it("refuses automatic destination selection when authentication is unconfirmed everywhere else", async () => {
    const f = await fixture();
    await f.useDefault(f.added[0].id);
    for (const id of ["claude", f.added[1].id, f.added[2].id]) {
      vi.spyOn(f.registry.get(id)!, "snapshot").mockResolvedValue({ state: "available" });
    }
    await f.registry.describe({ refresh: true });
    const result = await f.request("GET", `/api/accounts/${f.added[0].id}/destination`);
    expect(result.status).toBe(400);
    expect(f.logout).not.toHaveBeenCalled();
    expect(f.accounts.isDefault(f.added[0].id)).toBe(true);
  });

  it("refuses automatic destination selection when no compatible account remains", async () => {
    const f = await fixture();
    await f.useDefault(f.added[0].id);
    for (const id of ["claude", f.added[1].id, f.added[2].id]) f.registry.blockAccount(id, true);
    const result = await f.request("GET", `/api/accounts/${f.added[0].id}/destination`);
    expect(result.status).toBe(400);
    expect(result.body).toEqual({ error: "No ready account can take over this profile" });
    expect(f.logout).not.toHaveBeenCalled();
    expect(f.accounts.isDefault(f.added[0].id)).toBe(true);
  });

  it("keeps the default and pending model picks unchanged after failed logout and does not retry on restart", async () => {
    const f = await fixture();
    expect((await f.useDefault(f.added[0].id)).status).toBe(200);
    f.logout.mockResolvedValue(false);
    await expect(f.controller.remove(f.added[0].id, f.added[2].id)).rejects.toThrow(/stopped|finish/i);
    const disk = JSON.parse(readFileSync(join(f.root, "accounts.json"), "utf8"));
    expect(disk.defaults.claude).toBe(f.added[0].id);
    expect(disk.drains[f.added[0].id].phase).toBe("failed");
    await f.controller.resumeDrains?.();
    await f.controller.restore();
    expect(f.logout).toHaveBeenCalledTimes(1);
    expect(f.registry.accountBlocked(f.added[0].id)).toBe(true);
  });

  it("leaves the original account usable if the drain intent cannot be saved", async () => {
    const f = await fixture();
    expect((await f.useDefault(f.added[0].id)).status).toBe(200);
    if (typeof f.accounts.drain === "function") vi.spyOn(f.accounts, "drain").mockRejectedValueOnce(new Error("fixture disk full"));
    await expect(f.controller.remove(f.added[0].id, f.added[2].id)).rejects.toThrow("fixture disk full");
    expect(f.logout).not.toHaveBeenCalled();
    expect(f.registry.accountBlocked(f.added[0].id)).toBe(false);
    expect(f.resolve().instanceId).toBe(f.added[0].id);
  });

  it("resumes the recorded destination after a restart mid-drain", async () => {
    const f = await fixture();
    expect((await f.useDefault(f.added[0].id)).status).toBe(200);
    f.active.add(f.bot.id);
    await f.controller.remove(f.added[0].id, f.added[2].id);
    f.controller.dispose?.();
    const accounts = new AccountService(f.root, () => f.bases);
    const controller = createAccountRuntime({ ...f.deps, accounts });
    controllers.push(controller);
    f.active.clear();
    await controller.restore();
    expect(f.logout).toHaveBeenCalledExactlyOnceWith(f.added[0].id, undefined);
    expect(accounts.get(f.added[0].id)).toBeUndefined();
    expect(controller.bots?.resolve(f.bot).instanceId).toBe(f.added[2].id);
  });

  it("does not repeat an unknown logout outcome after a restart", async () => {
    const f = await fixture();
    expect((await f.useDefault(f.added[0].id)).status).toBe(200);
    let finish!: (value: boolean) => void;
    f.logout.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const removing = f.controller.remove(f.added[0].id, f.added[2].id);
    await vi.waitFor(() => expect(f.logout).toHaveBeenCalledTimes(1));
    const accounts = new AccountService(f.root, () => f.bases);
    const controller = createAccountRuntime({ ...f.deps, accounts });
    controllers.push(controller);
    await controller.restore();
    expect(f.logout).toHaveBeenCalledTimes(1);
    expect(accounts.get(f.added[0].id)?.state).toBe("stopped");
    expect(() => controller.bots?.resolve(f.bot) ?? f.bot.modelSelection).toThrow();
    finish(false);
    await expect(removing).rejects.toThrow();
  });

  it("commits a confirmed logout after restart without logging out twice", async () => {
    const f = await fixture();
    expect((await f.useDefault(f.added[0].id)).status).toBe(200);
    if (typeof f.accounts.finishDrain === "function") vi.spyOn(f.accounts, "finishDrain").mockRejectedValueOnce(new Error("fixture disk busy"));
    await expect(f.controller.remove(f.added[0].id, f.added[2].id)).rejects.toThrow("fixture disk busy");
    expect(f.accounts.drains[f.added[0].id]?.phase).toBe("signed-out");
    f.controller.dispose();
    const accounts = new AccountService(f.root, () => f.bases);
    const controller = createAccountRuntime({ ...f.deps, accounts });
    controllers.push(controller);
    await controller.restore();
    expect(f.logout).toHaveBeenCalledTimes(1);
    expect(controller.bots?.resolve(f.bot).instanceId).toBe(f.added[2].id);
    expect(accounts.get(f.added[0].id)).toBeUndefined();
  });

  it.each(["expired", "unknown"])("keeps booting with a signed-out drain and an %s destination", async (state) => {
    const f = await fixture();
    await f.useDefault(f.added[0].id);
    await f.accounts.drain(f.added[0].id, f.added[2].id, "signed-out");
    f.controller.dispose();
    vi.spyOn(f.registry.get(f.added[2].id)!, "snapshot").mockResolvedValue(state === "expired"
      ? { state: "available", authenticated: false } : { state: "unavailable" });
    const accounts = new AccountService(f.root, () => f.bases);
    const controller = createAccountRuntime({ ...f.deps, accounts });
    controllers.push(controller);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(controller.restore()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith("Account drain recovery failed");
    expect(accounts.drains[f.added[0].id]).toEqual({ destinationId: f.added[2].id, phase: "signed-out" });
    expect(f.registry.accountBlocked(f.added[0].id)).toBe(true);
    expect(f.logout).not.toHaveBeenCalled();
    await accounts.identify(f.added[2].id, "identity-2");
    f.registry.blockAccount(f.added[2].id, false);
    await controller.resumeDrains();
    expect(accounts.get(f.added[0].id)).toBeUndefined();
    expect(f.logout).not.toHaveBeenCalled();
  });

  it.each(["added", "base"])("reauthenticates an expired %s destination after restoring a signed-out drain", async (kind) => {
    const f = await fixture();
    const source = f.added[0].id;
    const destination = kind === "added" ? f.added[2].id : "claude";
    await f.useDefault(source);
    await f.accounts.drain(source, destination, "signed-out");
    f.controller.dispose();
    const snapshot = vi.spyOn(f.registry.get(destination)!, "snapshot").mockResolvedValue({ state: "available", authenticated: false });
    const accounts = new AccountService(f.root, () => f.bases);
    const controller = createAccountRuntime({ ...f.deps, accounts });
    controllers.push(controller);
    vi.spyOn(console, "error").mockImplementation(() => {});
    f.registry.blockAccount(destination, true);
    await controller.restore();
    expect(controller.busy).toBe(true);
    await expect(controller.signIn(source, false, "pc:")).rejects.toThrow("draining");
    const login = vi.spyOn(f.registry, "startSignIn").mockResolvedValue({});
    vi.spyOn(f.registry.logins, "wait").mockResolvedValue();
    vi.spyOn(f.registry.logins, "state").mockReturnValue("complete");
    snapshot.mockResolvedValue({ state: "available", authenticated: true, accountIdentity: "identity-2" });
    await controller.signIn(destination, false, "pc:");
    await controller.settled(destination);
    await controller.resumeDrains();
    expect(login).toHaveBeenCalledExactlyOnceWith(destination, false, "pc:", true);
    expect(accounts.get(source)).toBeUndefined();
    expect(accounts.drains[source]).toBeUndefined();
    expect(controller.bots?.resolve(f.bot).instanceId).toBe(destination);
    expect(controller.busy).toBe(false);
    expect(f.logout).not.toHaveBeenCalled();
  });

  it.each(["added", "base"].flatMap((account) => ["turn", "pane", "offline"].map((kind) => [account, kind])))("keeps the %s destination's %s guard during reauthentication", async (account, kind) => {
    const f = await fixture();
    const destination = account === "added" ? f.added[2].id : "claude";
    await f.accounts.drain(f.added[0].id, destination, "signed-out");
    if (kind === "turn") f.providers.started("destination-work", destination);
    else if (kind === "offline") f.panes.mockRejectedValue(new Error("offline"));
    else f.panes.mockResolvedValue(Response.json({ count: 1, unknown: 0, generations: {} }));
    f.registry.blockAccount(destination, true);
    const login = vi.spyOn(f.registry, "startSignIn");
    await expect(f.controller.signIn(destination, false, "pc:")).rejects.toThrow(kind === "offline" ? /unknown/ : /active work/);
    expect(login).not.toHaveBeenCalled();
    f.providers.settled("destination-work");
  });

  it("allows a signed-out destination to sign in with an unnamed helper", async () => {
    const f = await fixture();
    await f.accounts.drain(f.added[0].id, "claude", "signed-out");
    f.registry.blockAccount("claude", true);
    f.panes.mockImplementation(async () => Response.json({ count: 0, unknown: 1, generations: {} }));
    vi.spyOn(f.registry, "startSignIn").mockResolvedValue({});
    await expect(f.controller.signIn("claude", false, "pc:")).resolves.toEqual({});
    await f.controller.settled("claude");
  });

  it.each(["draining", "logout", "failed", "signed-out"] as const)("refuses destination reauthentication during %s without a recovery need", async (phase) => {
    const f = await fixture();
    const destination = f.added[2].id;
    await f.accounts.drain(f.added[0].id, destination, phase);
    if (phase !== "signed-out") f.registry.blockAccount(destination, true);
    const login = vi.spyOn(f.registry, "startSignIn");
    await expect(f.controller.signIn(destination, false, "pc:")).rejects.toThrow("destination of a pending removal");
    expect(login).not.toHaveBeenCalled();
  });

  it("projects Main readiness without changing account snapshots or single-account rows", async () => {
    const f = await fixture();
    const instances = await f.registry.describeCached();
    const base = instances.find((row) => row.instanceId === "claude")!;
    base.snapshot = { state: "available", authenticated: false };
    const describe = () => f.controller.bots!.pickerInstances(instances);
    expect(describe()).toEqual(instances);
    await f.useDefault(f.added[2].id);
    const main = instances.find((row) => row.instanceId === f.added[2].id)!;
    expect(describe().find((row) => row.instanceId === "claude")).toMatchObject({ snapshot: base.snapshot, pickerSnapshot: main.snapshot });
    expect(base).not.toHaveProperty("pickerSnapshot");
    expect(describe().find((row) => row.instanceId === main.instanceId)).toBe(main);
    f.registry.blockAccount(main.instanceId, true);
    expect(describe().find((row) => row.instanceId === "claude")?.pickerSnapshot?.state).toBe("unavailable");
    base.snapshot = { state: "unavailable", cliMissing: true };
    for (const cliMissing of [true, false]) {
      main.snapshot = { state: "unavailable", cliMissing };
      expect(describe().find((row) => row.instanceId === "claude")?.pickerSnapshot).toEqual({ state: "unavailable", cliMissing });
    }
  });

  it("gives a failed Main account the reason of the latest check, and drops it once the AI works", async () => {
    const f = await fixture();
    const main = f.added[0];
    await f.useDefault(main.id);
    const live = f.registry.get(main.id)!;
    const works = await live.snapshot();
    let answer: ProviderSnapshot = works;
    live.snapshot = async () => answer;
    const look = async () => f.controller.bots!.pickerInstances(await f.registry.describe({ refresh: true })).find((row) => row.instanceId === "claude")?.pickerSnapshot;
    for (const reason of ["Check timed out", "Did not answer"]) {
      answer = { state: "unavailable", reason, cliMissing: false };
      expect(await look()).toEqual(answer);
    }
    answer = works;
    expect(await look()).toMatchObject({ state: "available", authenticated: true });
  });

  it("tells the page that a Main account whose login ended is stopped while its AI still answers", async () => {
    const f = await fixture();
    const main = f.added[0];
    await f.useDefault(main.id);
    f.registry.get(main.id)!.snapshot = async () => ({ state: "available", authenticated: false });
    await f.registry.describe({ refresh: true });
    await vi.waitFor(() => expect(f.accounts.get(main.id)?.state).toBe("stopped"));
    const { bots } = f.controller;
    const rows = bots!.pickerInstances(bots!.accountInstances(await f.registry.describeCached()));
    expect(rows.find((row) => row.instanceId === "claude")).toMatchObject({ snapshot: { state: "available" }, pickerSnapshot: { state: "unavailable", reason: undefined } });
    expect(rows.find((row) => row.instanceId === main.id)).toMatchObject({ accountOf: "claude", accountMain: true, accountState: "stopped" });
  });

  it("projects Checking to the model picker while a saved Main account is blocked for restore", async () => {
    const f = await fixture();
    const main = f.added[0];
    expect((await f.useDefault(main.id)).status).toBe(200);
    f.registry.checkAccount(main.id);
    const instances = await f.registry.describeKnown();
    expect(instances.find((row) => row.instanceId === main.id)?.snapshot.state).toBe("checking");
    expect(f.controller.bots!.pickerInstances(instances).find((row) => row.instanceId === "claude")?.pickerSnapshot).toEqual({ state: "checking" });
    expect(f.registry.accountAvailable(main.id)).toBe(false);
  });

  it("waits for a captured usage refresh and refuses another during drain", async () => {
    const f = await fixture(false, "codex");
    expect((await f.useDefault(f.added[0].id)).status).toBe(200);
    let finish!: (value: JsonValue) => void;
    const rpc = vi.fn(async () => new Promise<JsonValue>((resolve) => { finish = resolve; }));
    f.deps.usage = createUsageRefresh({ rpc, accountBlocked: (id) => Boolean(f.accounts.drains[id]) });
    const options = { instanceId: f.added[0].id, account: f.added[0] };
    const reading = f.deps.usage("codex", options);
    const press = f.controller.remove(f.added[0].id, f.added[2].id);
    await vi.waitFor(() => expect(f.registry.accountBlocked(f.added[0].id)).toBe(true));
    expect(f.logout).not.toHaveBeenCalled();
    await f.deps.usage("codex", options);
    expect(rpc).toHaveBeenCalledTimes(1);
    finish({ account: { type: "chatgpt", email: "fixture@example.test" }, rateLimits: { primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: 2000000000 } } });
    await reading;
    await press;
    expect(f.logout).toHaveBeenCalledExactlyOnceWith(f.added[0].id, undefined);
    expect(f.resolve().instanceId).toBe(f.added[2].id);
  });

  it.each(["probe", "catalog"])("waits for an active %s and prevents another on the draining account", async (kind) => {
    const f = await fixture();
    expect((await f.useDefault(f.added[0].id)).status).toBe(200);
    let finish!: () => void;
    const blocked = new Promise<void>((resolve) => { finish = resolve; });
    const instance = f.registry.get(f.added[0].id)!;
    const work = vi.fn(async () => { await blocked; return { state: "available" as const, authenticated: true, accountIdentity: f.added[0].identity }; });
    if (kind === "probe") instance.snapshot = work;
    else Object.assign(instance, { refreshModels: async () => { await work(); } });
    const probing = f.registry.describe({ refresh: true });
    await vi.waitFor(() => expect(work).toHaveBeenCalledTimes(1));
    const press = f.controller.remove(f.added[0].id, f.added[2].id);
    await vi.waitFor(() => expect(f.registry.accountBlocked(f.added[0].id)).toBe(true));
    expect(f.logout).not.toHaveBeenCalled();
    const polling = f.registry.describe({ refresh: true });
    expect(work).toHaveBeenCalledTimes(1);
    finish();
    await Promise.all([probing, polling, press]);
    expect(f.logout).toHaveBeenCalledExactlyOnceWith(f.added[0].id, undefined);
  });

  it("clears the default when a successful drain moves it to the base sign-in", async () => {
    const f = await fixture();
    expect((await f.useDefault(f.added[0].id)).status).toBe(200);
    await f.controller.remove(f.added[0].id, "claude");
    expect(f.resolve()).toBe(f.bot.modelSelection);
    expect(JSON.parse(readFileSync(join(f.root, "accounts.json"), "utf8")).defaults?.claude).toBeUndefined();
  });

  it("waits for a setup claim after the default changes without replacing the newer choice", async () => {
    const f = await fixture();
    expect((await f.useDefault(f.added[0].id)).status).toBe(200);
    f.active.add(f.bot.id);
    expect((await f.useDefault(f.added[1].id)).status).toBe(200);
    await f.controller.remove(f.added[0].id, f.added[2].id);
    expect(f.logout).not.toHaveBeenCalled();
    f.active.clear();
    await f.controller.resumeDrains();
    expect(f.logout).toHaveBeenCalledExactlyOnceWith(f.added[0].id, undefined);
    expect(f.resolve().instanceId).toBe(f.added[1].id);
  });

  it("retires a stale default entry without writing account ids into bots", async () => {
    const f = await fixture();
    expect((await f.useDefault(f.added[0].id)).status).toBe(200);
    await f.accounts.retire(f.added[0].id);
    expect(f.resolve()).toBe(f.bot.modelSelection);
    expect(JSON.parse(readFileSync(join(f.root, "accounts.json"), "utf8")).defaults?.claude).toBeUndefined();
  });

  it("counts the default as referenced even when there are no bots", async () => {
    const f = await fixture();
    expect((await f.useDefault(f.added[0].id)).status).toBe(200);
    f.store.bots.length = 0;
    await expect(f.controller.remove(f.added[0].id)).rejects.toThrow(/destination|used/i);
    expect(f.logout).not.toHaveBeenCalled();
    await f.controller.remove(f.added[0].id, f.added[2].id);
    const disk = JSON.parse(readFileSync(join(f.root, "accounts.json"), "utf8"));
    expect(disk.defaults).toEqual({ claude: f.added[2].id });
    expect(disk).not.toHaveProperty("bindings");
  });

  it("a phone and a PC get the same helper message for the engine of an added account", async () => {
    const f = await fixture(false, "grok");
    const { id } = f.added[0];
    f.panes.mockImplementation(async (url) => Response.json({ count: 0, unknown: Number(new URL(String(url)).searchParams.get("engine") === "grok"), generations: {} }));
    const login = vi.spyOn(f.registry, "startSignIn").mockResolvedValue({});
    const signIn = (owner: string) => f.request("POST", `/api/instances/${id}/sign-in`, { device: true }, owner);
    for (const owner of ["phone:paired:", "pc:"]) {
      expect(await signIn(owner)).toMatchObject({ status: 409, body: { code: "helper-open" } });
    }
    expect(login).not.toHaveBeenCalled();
    await f.controller.signedOut(id);
    expect((await signIn("phone:paired:")).status).toBe(200);
    await f.controller.settled(id);
    expect(login).toHaveBeenCalledExactlyOnceWith(id, true, "phone:paired:", true);
  });

  it.each(["named", "unnamed"])("names the %s helper when refusing Main removal", async (kind) => {
    const f = await fixture();
    expect((await f.useDefault(f.added[0].id)).status).toBe(200);
    f.panes.mockResolvedValue(Response.json(kind === "named" ? { count: 1, unknown: 0, generations: { [f.added[0].generation]: 1 } } : { count: 0, unknown: 1, generations: {} }));
    await expect(f.controller.remove(f.added[0].id, f.added[2].id)).rejects.toMatchObject({ code: "helper-open" });
    expect(f.logout).not.toHaveBeenCalled();
  });
});

describe("account-aware notes", () => {
  it("runs a Claude bot's notes on the Claude default", async () => {
    const f = await fixture();
    expect((await f.useDefault(f.added[2].id)).status).toBe(200);
    await expect(f.notes()?.("notes", new AbortController().signal)).resolves.toBe(f.added[2].id);
  });

  it("asks no Claude default whose window is spent", async () => {
    const f = await fixture();
    const { id } = f.added[2];
    expect((await f.useDefault(id)).status).toBe(200);
    const spent = (resetsAt: number) => ({ limits: new Map([[id, { windows: [{ id: "seven_day", usedPercent: 100, resetsAt }], observedAt: new Date().toISOString() }]]), save: () => {} });
    expect(f.notes(spent(Date.now() + 60_000))).toBeNull();
    expect(f.notes(spent(Date.now() - 1))).not.toBeNull();
  });

  it("uses a Codex bot's own authenticated account even with Claude Main ready", async () => {
    const f = await fixture(false, "codex");
    const own = f.added[0].id;
    const claude = await f.accounts.add("claude");
    await f.accounts.identify(claude.id, "claude-main");
    await f.providers.reload(instanceConfigs({ instances: f.bases }, f.accounts.snapshot));
    await f.registry.describeCached();
    expect((await f.useDefault(claude.id)).status).toBe(200);
    expect((await f.useDefault(own)).status).toBe(200);
    await expect(f.notes()?.("notes", new AbortController().signal)).resolves.toBe(own);
    expect(f.generators.get(own)).toHaveBeenCalledExactlyOnceWith("notes", {
      signal: expect.any(AbortSignal), timeoutMs: 120_000, ephemeral: true, lean: true, model: "codex-1",
    });
    await f.accounts.stop(own);
    expect(f.notes()).toBeNull();
    expect(f.generators.get(claude.id)).not.toHaveBeenCalled();
    expect(f.generators.get("codex")).not.toHaveBeenCalled();
  });

  it("preserves the first enabled Claude when it is signed out and there is no Main", async () => {
    const f = await fixture(true);
    vi.spyOn(f.registry.get("claude")!, "snapshot").mockResolvedValue({ state: "available", authenticated: false });
    await f.registry.describe({ refresh: true });
    expect(f.registry.accountAvailable("claude")).toBe(false);
    expect(f.registry.accountAvailable("work")).toBe(true);
    await expect(f.notes()?.("notes", new AbortController().signal)).resolves.toBe("claude");
    expect(f.generators.get("work")).not.toHaveBeenCalled();
  });

  it("uses the new Claude default for notes while a bot's old turn remains captured", async () => {
    const f = await fixture();
    expect((await f.useDefault(f.added[0].id)).status).toBe(200);
    f.providers.started(f.bot.threadId, f.resolve().instanceId);
    expect((await f.useDefault(f.added[2].id)).status).toBe(200);
    await expect(f.notes()?.("notes", new AbortController().signal)).resolves.toBe(f.added[2].id);
    expect(f.controller.bots?.instance(f.bot)?.instanceId).toBe(f.added[0].id);
    f.providers.settled(f.bot.threadId);
  });

  it.each(["signed out", "draining"])("skips a %s Claude default without falling back", async (state) => {
    const f = await fixture();
    const first = vi.spyOn(f.registry.get("claude")!, "generateText");
    expect((await f.useDefault(f.added[2].id)).status).toBe(200);
    if (state === "signed out") await f.accounts.stop(f.added[2].id);
    else { f.active.add(f.bot.id); await f.controller.remove(f.added[2].id, f.added[0].id); }
    if (state === "signed out") expect(f.notes()).toBeNull();
    else await expect(f.notes()?.("notes", new AbortController().signal)).resolves.toBe(f.added[0].id);
    expect(first).not.toHaveBeenCalled();
  });

  it.each([false, true])("preserves first-Claude notes with no default (empty %s)", async (empty) => {
    const f = await fixture(empty);
    await expect(f.notes()?.("notes", new AbortController().signal)).resolves.toBe("claude");
  });

  it("does no account file or subprocess work when no accounts.json exists", async () => {
    const f = await fixture(true);
    const before = existsSync(join(f.root, "accounts.json"));
    const instances = await f.registry.describeCached();
    const calls = [
      ...["readFileSync", "writeFileSync", "lstatSync", "statSync", "openSync", "readdirSync", "realpathSync"].map((name) => vi.spyOn(fs, name as "readFileSync")),
      ...["readFile", "writeFile", "lstat", "stat", "open", "readdir", "realpath"].map((name) => vi.spyOn(fsAsync, name as "readFile")),
      ...["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync"].map((name) => vi.spyOn(children, name as "spawn")),
    ];
    syncBuiltinESMExports();
    for (let i = 0; i < 20; i++) {
      expect(f.controller.bots!.pickerInstances(instances)).toEqual(instances);
      expect(f.resolve()).toBe(f.bot.modelSelection);
      expect(resolveAutomaticSelection({ candidates: [{ instanceId: "claude", driverKind: "claudeAgent", available: true, defaultModel: "claudeAgent-1", capabilities: {} }], current: f.bot.modelSelection })?.instanceId).toBe("claude");
      await f.providers.started(f.bot.threadId, f.resolve().instanceId)?.adapter.sendTurn({ threadId: f.bot.threadId, text: "test" });
      f.providers.settled(f.bot.threadId);
      await f.notes()?.("notes", new AbortController().signal);
    }
    for (const call of calls) expect(call).not.toHaveBeenCalled();
    expect(before).toBe(false);
    expect(existsSync(join(f.root, "accounts.json"))).toBe(false);
    expect(f.logout).not.toHaveBeenCalled();
  });
});
