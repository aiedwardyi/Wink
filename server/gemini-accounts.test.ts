import { ChildProcess, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";

import { createTerminalHost, terminalEnvironment } from "../electron/terminal-host.mjs";
import { hasAccountSelectorAssignment } from "../electron/worker-selector.mjs";
import { AccountLifecycle } from "./account-lifecycle.ts";
import { createAccountNames } from "./account-names.ts";
import { createAccountNotices } from "./account-notice.ts";
import { AccountService } from "./accounts.ts";
import { DATA_DIR, instanceConfigs } from "./config.ts";
import { AntigravityDriver } from "./drivers/antigravity.ts";
import * as homes from "./drivers/antigravity-home.ts";
import { antigravityHelperHome, antigravityMainSignedIn, antigravityQuotaPids, antigravityRpcPids, noteAntigravityWorker, trackAntigravityHome } from "./drivers/antigravity-home.ts";
import * as auth from "./drivers/antigravity-auth.ts";
import { GEMINI_KEY_ENV } from "./gemini-key-mode.ts";
import { EventBus } from "./harness/bus.ts";
import { ProviderReload } from "./harness/provider-reload.ts";
import { ProviderRegistry } from "./harness/registry.ts";
import { subscriptionLogin } from "./limit-handoff.ts";
import { LimitWaits } from "./limit-wait.ts";
import type { Login } from "./limit-rotation.ts";
import { recordEvents } from "./testing/events.ts";
import { createFixtureHome, testHome } from "./testing/test-home.ts";
import { createUsageRefresh } from "./usage-refresh.ts";
import { createWorkerLaunch } from "./worker-launch.ts";
import { createWorkerTurns } from "./worker-turn.ts";
import { liveWorkerRuns } from "./worker-panes.ts";

const cli = fileURLToPath(new URL("./testing/fake-agy-cli.ts", import.meta.url));
const base = { driver: "antigravityAgent", config: { cli } };
const home = join(DATA_DIR, "extra");
const account = { id: "extra", of: "antigravity", generation: 1, home };
const isolated = { HOME: home, USERPROFILE: home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true" };
const dump = join(DATA_DIR, "turn.json");

async function load() {
  mkdirSync(home, { recursive: true });
  vi.spyOn(auth, "readAntigravityKeyring").mockResolvedValue({ found: ["gemini:antigravity-unified"], unknown: false });
  vi.spyOn(auth, "forgetAntigravitySignIn").mockResolvedValue(false);
  const registry = new ProviderRegistry([AntigravityDriver]);
  await registry.load({ antigravity: base, extra: { ...base, account, environment: { FAKE_AGY_DUMP: dump } } });
  return registry;
}

afterEach(() => vi.restoreAllMocks());

it("lists, names, switches and retires Gemini logins through the account store", async () => {
  const service = new AccountService(DATA_DIR, () => ({ antigravity: base }));
  const pending = await service.add("antigravity");
  const extra = await service.identify(pending.id, "second");
  expect(service.list().map(row => row.id)).toEqual(["antigravity", extra.id]);
  const names = createAccountNames(DATA_DIR);
  names.sync(service.list());
  expect(names.nameOf(extra.id, "Gemini")).toBe("Gemini 2");
  names.setNickname(extra.id, "Studio");
  await service.setDefault("antigravity", extra.id);
  expect(service.isDefault(extra.id)).toBe(true);
  await service.retire(extra.id);
  expect(service.isDefault("antigravity")).toBe(true);
  expect(existsSync(extra.home)).toBe(false);
  expect(service.list()).toHaveLength(1);
});

it("uses the extra home for agy login and chat while the first login keeps its proxy", async () => {
  const registry = await load();
  const start = vi.spyOn(registry.logins, "start").mockResolvedValue({});
  try {
    const help = JSON.parse(readFileSync(new URL("../test/fixtures/recorded/antigravity/login-help.json", import.meta.url), "utf8")).reply;
    expect(help.stderr).toContain("--no-browser");
    const first = registry.get("antigravity")!.loginConfig!();
    expect(first.env.USERPROFILE).toBe(testHome());
    expect(first.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined();
    expect(first.env.OMB_AGY_CLI).toBe(cli);
    await registry.startSignIn("extra", false, "owner");
    expect(start).toHaveBeenCalledWith("extra", cli, ["login", "--no-browser"], expect.objectContaining(isolated),
      ["accounts.google.com"], expect.objectContaining({ paste: true, mode: "code" }));
    const live = registry.get("extra")!;
    const events = recordEvents(live.adapter);
    try {
      await live.adapter.sendTurn({ threadId: "extra-chat", text: "hello" });
      await events.until(event => event.type === "turn.completed");
      expect(JSON.parse(readFileSync(dump, "utf8")).env).toMatchObject(isolated);
    } finally { events.stop(); }
  } finally { await registry.disposeAll(); }
});

it("removes only the extra login without invoking logout or the shared credential store", async () => {
  const registry = await load();
  const start = vi.spyOn(registry.logins, "start").mockRejectedValue(new Error("unexpected CLI"));
  try {
    const live = registry.get("extra")!;
    const files = auth.antigravityCredentialStore(isolated);
    const other = auth.antigravityCredentialStore({ HOME: join(DATA_DIR, "other") });
    mkdirSync(dirname(other.paths[0]!), { recursive: true });
    writeFileSync(other.paths[0]!, "other");
    expect((await live.snapshot({ refresh: true })).authenticated).toBe(false);
    const log = join(dirname(files.paths[0]!), "log", "cli-20261119_100000.log");
    mkdirSync(dirname(log), { recursive: true });
    writeFileSync(log, "I1119 10:47:13.5 261 server_oauth.go:221] applyAuthResult: email=second@example.test, authMethod=consumer, quotaProject=\n");
    for (const path of [...files.paths, ...files.markers]) writeFileSync(path, "fixture");
    expect(await live.snapshot({ refresh: true })).toMatchObject({ authenticated: true, account: "second@example.test", accountIdentity: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const copy = auth.antigravityCredentialStore({ HOME: antigravityHelperHome(isolated) });
    expect(copy.hasFile()).toBe(true);
    expect(await registry.signOut("extra")).toBe(true);
    expect([...copy.paths, ...copy.markers].some(path => existsSync(path))).toBe(false);
    expect(start).not.toHaveBeenCalled();
    expect(auth.forgetAntigravitySignIn).not.toHaveBeenCalled();
    expect([...files.paths, ...files.markers].some(path => existsSync(path))).toBe(false);
    expect(other.hasFile()).toBe(true);
    expect((await registry.get("antigravity")!.snapshot({ refresh: true })).authenticated).toBe(true);
  } finally { await registry.disposeAll(); }
});

it("only considers live quota servers in the selected Gemini home", () => {
  const first = { HOME: testHome() };
  const child = (pid: number) => Object.assign(new ChildProcess(), { pid });
  const stopFirst = trackAntigravityHome(first, new Set([child(11)]));
  const stopExtra = trackAntigravityHome(isolated, new Set([child(12), Object.assign(child(13), { exitCode: 0 })]));
  try {
    expect(antigravityQuotaPids(first)).toEqual(new Set(["11"]));
    expect(antigravityQuotaPids(isolated)).toEqual(new Set(["12"]));
    expect(antigravityQuotaPids({ ...isolated, HOME: join(DATA_DIR, "other") })).toEqual(new Set());
  } finally { stopExtra(); stopFirst(); }
  expect(antigravityQuotaPids(first)).toBeUndefined();
});

it("finishes an added Google login before its first chat log and removes its home on sign-out", async () => {
  const dir = join(DATA_DIR, "login");
  mkdirSync(dir, { recursive: true });
  const script = join(dir, "login.cjs");
  const prompt = JSON.parse(readFileSync(new URL("../test/fixtures/recorded/antigravity/login.json", import.meta.url), "utf8")).reply;
  writeFileSync(script, `
    const fs = require("node:fs"), path = require("node:path");
    const args = process.argv.slice(2);
    if (args[0] === "--version") return console.log("1.6.0");
    if (args[0] !== "login" || process.env.HOME !== process.env.USERPROFILE || process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== "true") process.exit(1);
    if (args[1] === "--status") return console.log("Signed in as extra@example.test (consumer).");
    if (args[1] !== "--no-browser") process.exit(1);
    process.stdout.write(${JSON.stringify(prompt.stdout)});
    process.stdin.once("data", () => {
      const folder = path.join(process.env.HOME, ".gemini", "antigravity-cli");
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, "antigravity-oauth-token"), "fixture");
      process.exit(0);
    });
  `);
  const bases = { antigravity: { ...base, config: { cli: `"${process.execPath}" "${script}"` } } };
  const service = new AccountService(dir, () => bases);
  const configs = () => instanceConfigs({ instances: bases }, service.snapshot);
  const registry = new ProviderRegistry([AntigravityDriver]);
  vi.spyOn(auth, "readAntigravityKeyring").mockResolvedValue({ found: ["gemini:antigravity"], unknown: false });
  await registry.load(configs());
  const providers = new ProviderReload(registry, new EventBus(), configs());
  const lifecycle = new AccountLifecycle(service, registry, { reload: () => providers.reload(configs()), referenced: async () => false, invalidate() {} });
  try {
    const added = await lifecycle.add("antigravity", true, "phone");
    expect(registry.logins.submit(added.id, added.inputGeneration!, "fixture")).toBe(true);
    await lifecycle.settled(added.id);
    const saved = service.get(added.id);
    expect(saved?.state).toBe("ready");
    expect((await registry.get(added.id)!.snapshot()).account).toBe("extra@example.test");
    const source: Login = { id: "antigravity", base: "antigravity", engine: "gemini", generation: 0, identity: "first", loginKey: "first" };
    const login = (id: string) => id === source.id ? source : subscriptionLogin(id, configs()[id], registry, service, () => false);
    await registry.describeCached();
    expect(registry.accountSnapshot(added.id)?.accountIdentity).toBe(saved!.identity);
    const sent: string[] = [];
    const waits = new LimitWaits({
      file: join(dir, "waits.json"), deviceId: () => "pc",
      current: () => ({ threadId: "chat", busy: false, controlKey: "choice", requestKey: "request" }),
      rotation: {
        login, snapshot: () => [source.id, added.id].flatMap(id => login(id) ?? []),
        allowed: () => true, eligible: () => true, verify: async () => true,
        main: base => service.defaultFor(base) ?? base, current: () => true,
        commit: (id, guard) => service.setDefault(source.base, id, guard),
        control: () => "choice", label: slot => slot.id,
      },
      usage: vi.fn(), dispatch: async row => { sent.push(row.selection.instanceId); },
    });
    waits.track("bot", "chat", { instanceId: source.id, model: "gemini-4-neon-medium" }, undefined, {}, source);
    waits.failed("chat", undefined, { resetsAt: null, refused: true }, "message", []);
    waits.settled("chat", undefined, false);
    await new Promise<void>(done => setImmediate(done));
    expect(sent).toEqual([added.id]);
    await service.setDefault(source.base, source.id);
    await lifecycle.remove(added.id);
    expect(service.get(added.id)).toBeUndefined();
    expect(existsSync(saved!.home)).toBe(false);
    expect((await registry.get("antigravity")!.snapshot()).authenticated).toBe(true);
  } finally {
    lifecycle.dispose();
    await registry.disposeAll();
  }
});

it("keeps Git includes working on an added Gemini helper via --gemini_dir", async () => {
  const root = createFixtureHome("git-include-");
  const bases = { antigravity: base };
  const accounts = new AccountService(root, () => bases);
  const extra = await accounts.identify((await accounts.add("antigravity")).id, "second");
  const names = createAccountNames(root);
  names.sync(accounts.list());
  names.setNickname(extra.id, "Studio");
  const turns = createWorkerTurns();
  turns.capture("bot", "thread", { instanceId: "codex", driverKind: "codex" });
  const prepare = createWorkerLaunch({
    enabled: () => true, bases: () => bases, resolveWorkerTurn: turns.resolveWorkerTurn,
    accounts: () => accounts.snapshot, nameOf: names.nameOf, available: () => true, usage: vi.fn(async () => ({})),
  });
  try {
    const launch = await prepare({ botId: "bot", command: "$env:AGY_HOME='Studio'; agy -i task", environment: terminalEnvironment(process.env) });
    if (launch?.kind !== "managed") throw new Error("Expected a managed worker");
    expect(launch.args.slice(0, 2)).toEqual(["--gemini_dir", join(extra.home, ".gemini")]);
    writeFileSync(join(testHome(), ".gitconfig.extra"), "[review]\n included = yes\n");
    writeFileSync(join(testHome(), ".gitconfig"), "[include]\n path = ~/.gitconfig.extra\n");
    const out = spawnSync("git", ["config", "--get", "review.included"], { cwd: root, env: launch.environment, windowsHide: true, encoding: "utf8" });
    expect(out.status).toBe(0);
    expect(out.stdout.trim()).toBe("yes");
  } finally {
    await accounts.retire(extra.id);
  }
});

it("refuses links created after startup before sign-in, retry, phone sign-in and helper copy", async () => {
  const root = createFixtureHome("post-boot-link-");
  const bases = { antigravity: base };
  const accounts = new AccountService(root, () => bases);
  const extra = await accounts.identify((await accounts.add("antigravity")).id, "second");
  const neighbor = join(root, "neighbor");
  const neighborCli = join(neighbor, ".gemini", "antigravity-cli");
  mkdirSync(neighborCli, { recursive: true });
  const sentinel = join(neighborCli, "antigravity-oauth-token");
  writeFileSync(sentinel, "sentinel");
  const registry = new ProviderRegistry([AntigravityDriver]);
  await registry.load({ [extra.id]: instanceConfigs({ instances: bases }, accounts.snapshot)[extra.id] });
  const link = join(extra.home, ".gemini");
  symlinkSync(join(neighbor, ".gemini"), link, "junction");
  try {
    await expect(registry.startSignIn(extra.id, true, "phone")).rejects.toThrow(/link or alias/i);
    expect(() => accounts.openHome(extra.id)).toThrow(/link or alias/i);
    expect(readFileSync(sentinel, "utf8")).toBe("sentinel");
  } finally {
    await registry.disposeAll();
    unlinkSync(link);
  }
});

it("refuses unresolved AGY_HOME in terminal host send and unrouted spawn without writing to the PTY", async () => {
  const root = createFixtureHome("host-agy-home-");
  const bases = { antigravity: base };
  const accounts = new AccountService(root, () => bases);
  const extra = await accounts.identify((await accounts.add("antigravity")).id, "second");
  const turns = createWorkerTurns();
  turns.capture("bot", "thread", { instanceId: "codex", driverKind: "codex" });
  const prepare = createWorkerLaunch({
    enabled: () => accounts.snapshot.length > 0, bases: () => bases, resolveWorkerTurn: turns.resolveWorkerTurn,
    accounts: () => accounts.snapshot, available: () => true, usage: vi.fn(async () => ({})),
  });
  const written: string[] = [];
  const owner = { id: 1, isDestroyed: () => false, send() {} };
  const host = createTerminalHost({
    authorize() {}, owner: () => owner, resolveCwd: async () => root, workerLaunch: prepare, workerAccountsEnabled: false,
    setPriority() {}, freeMemory: () => 1024 ** 4,
    loadPty: () => ({ spawn: () => ({ onData() {}, onExit() {}, write(data: string) { written.push(data); }, resize() {}, kill() {} }) }),
  });
  try {
    await accounts.retire(extra.id);
    await expect(host.openForBot("bot", { command: "$env:AGY_HOME='Studio'; agy -i task", label: "Stale" })).rejects.toThrow(/unknown|unavailable/i);
    const pane = await host.openForBot("bot", { label: "Shell" });
    written.length = 0;
    await expect(host.sendBot("bot", { sessionId: pane.sessionId, generation: pane.generation, text: "$env:AGY_HOME='Studio'; agy -i task\r" })).rejects.toThrow(/terminal_spawn/i);
    await expect(host.sendBot("bot", { sessionId: pane.sessionId, generation: pane.generation, text: "$env:AGY_HOME='Studio'\r" })).rejects.toThrow(/direct engine command/i);
    expect(written).toEqual([]);
  } finally {
    await host.dispose();
  }
});

it("propagates Gemini runs through liveWorkerRuns and Main-change notices", async () => {
  const root = createFixtureHome("gemini-notice-");
  const run = { botId: "bot", paneId: "pane-1", label: "Review", engine: "gemini" as const, accountId: "acct_1", accountGeneration: 1, state: "busy" as const };
  const loaded = await liveWorkerRuns({ url: "http://127.0.0.1:9", token: "tok" }, { engine: "gemini" }, 5000, async () => new Response(JSON.stringify({ runs: [run] })));
  expect(loaded).toEqual({ known: true, runs: [run] });
  const names = createAccountNames(root);
  const notices = createAccountNotices({
    names: { get: names.get, nameOf: (id) => id === "acct_1" ? "Studio" : "Gemini 1" },
    sync() {}, runs: async () => loaded, schedule: (fn) => fn(),
  });
  notices.mainChanged({ base: "antigravity", engine: "gemini", from: { id: "acct_1", generation: 1 }, to: { id: "antigravity", generation: 0 }, seq: 1 });
  await Promise.resolve();
  expect(notices.forTurn("bot").text).toContain("Still on Studio: Review.");
});

it("checks the effective Gemini Main for auto key mode and clears key-mode usage on added rows", async () => {
  const root = createFixtureHome("gemini-key-main-");
  const extraHome = join(root, "extra");
  const token = join(extraHome, ".gemini", "antigravity-cli", "antigravity-oauth-token");
  mkdirSync(dirname(token), { recursive: true });
  writeFileSync(token, "fixture");
  vi.spyOn(auth, "readAntigravityKeyring").mockResolvedValue({ found: [], unknown: false });
  expect(await antigravityMainSignedIn(extraHome)).toBe(true);
  const refresh = createUsageRefresh({ antigravity: vi.fn(async () => { throw new Error("unexpected refresh"); }) });
  const cleared = await refresh("antigravityAgent", { instanceId: "extra", account: { id: "extra", of: "antigravity", home: extraHome, generation: 1 }, environment: { [GEMINI_KEY_ENV]: "fake-key" } });
  expect(cleared.cleared).toBe(true);
});

it("refuses stale chat-log identity after reauthentication when login --status is unavailable", async () => {
  const root = createFixtureHome("reauth-no-status-");
  const script = join(root, "reauth.cjs");
  writeFileSync(script, `
    if (process.argv[2] === "--version") return console.log("1.6.0");
    if (process.argv.slice(2).join(" ") === "login --status") process.exit(1);
    if (process.argv.slice(2).join(" ") !== "login --no-browser") process.exit(1);
    require("fs").writeFileSync(require("path").join(process.env.HOME, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "fresh");
  `);
  const bases = { antigravity: { ...base, config: { cli: `"${process.execPath}" "${script}"` } } };
  const accounts = new AccountService(root, () => bases);
  const extra = await accounts.identify((await accounts.add("antigravity")).id, "old");
  await accounts.stop(extra.id);
  const log = join(extra.home, ".gemini", "antigravity-cli", "log", "cli-20261119_100000.log");
  mkdirSync(dirname(log), { recursive: true });
  writeFileSync(log, "I1119 10:47:13.5 261 server_oauth.go:221] applyAuthResult: email=previous@example.test, authMethod=consumer, quotaProject=\n");
  const registry = new ProviderRegistry([AntigravityDriver]);
  await registry.load({ [extra.id]: instanceConfigs({ instances: bases }, accounts.snapshot)[extra.id] });
  const lifecycle = new AccountLifecycle(accounts, registry, { reload: async () => {}, invalidate() {}, referenced: async () => false });
  try {
    await lifecycle.signIn(extra.id, true, "phone");
    await lifecycle.settled(extra.id);
    const snap = await registry.get(extra.id)!.snapshot({ refresh: true });
    expect(snap.authenticated).toBe(true);
    expect(snap.account).toBeUndefined();
    expect(snap.accountIdentity).toBeUndefined();
  } finally {
    lifecycle.dispose();
    await registry.disposeAll();
  }
});

it("keeps geminiCleanup persisted across repeated removal failures until cleanup succeeds", async () => {
  const root = createFixtureHome("cleanup-multi-");
  const bases = { antigravity: base };
  const firstRun = new AccountService(root, () => bases);
  const added = await firstRun.add("antigravity");
  const fail = vi.spyOn(homes, "removeAntigravityHome").mockImplementation(() => { throw new Error("locked"); });
  await firstRun.retire(added.id);
  expect(firstRun.hasPendingCleanup).toBe(true);
  const secondRun = new AccountService(root, () => bases);
  expect(secondRun.hasPendingCleanup).toBe(true);
  await secondRun.cleanupRetiredHomes();
  expect(secondRun.hasPendingCleanup).toBe(true);
  fail.mockRestore();
  const thirdRun = new AccountService(root, () => bases);
  await thirdRun.cleanupRetiredHomes();
  expect(thirdRun.hasPendingCleanup).toBe(false);
  expect(existsSync(added.home)).toBe(false);
});

it("refuses a log identity that conflicts with the confirmed Gemini login even without a cutoff", () => {
  const root = createFixtureHome("confirmed-");
  const logs = join(root, ".gemini", "antigravity-cli", "log");
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, "cli-20261119_100000.log"),
    "I1119 10:47:13.5 261 server_oauth.go:221] applyAuthResult: email=old@example.test, authMethod=consumer, quotaProject=\n");
  expect(homes.antigravityFileStore(root, homes.antigravityIdentity("OLD@example.test")).cachedAccount()).toBe("old@example.test");
  expect(homes.antigravityFileStore(root, homes.antigravityIdentity("current@example.test")).cachedAccount()).toBeUndefined();
});

it("detects real selector assignments across prefixes while ignoring quoted prompt text", async () => {
  for (const command of [
    "$env:AGY_CLI_FORCE_FILE_TOKEN_STORAGE='true'; $env:AGY_HOME='Studio'; agy -i task",
    "$env:HOME='x'; $env:CODEX_HOME='Studio'; codex task",
    "$env:AGY_CLI_FORCE_FILE_TOKEN_STORAGE='true'; $env:GROK_HOME='Studio'; grok task",
    "$env:AGY_CLI_FORCE_FILE_TOKEN_STORAGE='true'; $env:CLAUDE_CONFIG_DIR='Studio'; claude task",
    "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true AGY_HOME=Studio agy -i task",
    "export AGY_HOME='Studio'; agy -i task",
    "Set-Item Env:AGY_HOME 'Studio'; agy -i task",
    "echo ok; $env:AGY_HOME='Studio'",
    "env OTHER=ok env 'GROK_HOME=Studio' grok task",
    "Set-Item ('Env:AGY_' + 'HOME') Studio; agy -i task",
    "env 'CODEX_HOME=Studio",
    'agy -i "${AGY_HOME:=Studio}"',
    "agy -i 'prompt'; export CLAUDE_CONFIG_DIR=Studio",
  ]) {
    expect(hasAccountSelectorAssignment(command), command).toBe(true);
  }
  for (const plain of [
    "agy -i 'Explain AGY_HOME'",
    'agy -i "Explain $env:AGY_HOME=\'Studio\'"',
    "agy -i 'Explain AGY_HOME=Studio'",
    "echo $env:AGY_HOME",
    "$env:AGY_CLI_DISABLE_AUTO_UPDATE='true'; agy -i 'Explain AGY_HOME'",
    ...(process.platform === "win32" ? ['agy -i "Explain `$env:AGY_HOME=Studio"', "agy -i `$env:AGY_HOME"] : []),
  ]) {
    expect(hasAccountSelectorAssignment(plain), plain).toBe(false);
  }
  const root = createFixtureHome("selector-multi-");
  const bases = { antigravity: base, codex: { driver: "codex" }, grok: { driver: "grokAgent" }, claude: { driver: "claudeAgent" } };
  const accounts = new AccountService(root, () => bases);
  await accounts.identify((await accounts.add("antigravity")).id, "second");
  const turns = createWorkerTurns();
  turns.capture("bot", "thread", { instanceId: "codex", driverKind: "codex" });
  const prepare = createWorkerLaunch({
    enabled: () => true, bases: () => bases, resolveWorkerTurn: turns.resolveWorkerTurn,
    accounts: () => accounts.snapshot, available: () => true, usage: vi.fn(async () => ({})),
  });
  for (const command of [
    "$env:AGY_CLI_FORCE_FILE_TOKEN_STORAGE='true'; $env:AGY_HOME='Studio'; agy -i task",
    "$env:HOME='x'; $env:CODEX_HOME='Studio'; codex task",
    "$env:AGY_CLI_FORCE_FILE_TOKEN_STORAGE='true'; $env:GROK_HOME='Studio'; grok task",
    "$env:AGY_CLI_FORCE_FILE_TOKEN_STORAGE='true'; $env:CLAUDE_CONFIG_DIR='Studio'; claude task",
    "AGY_HOME=Studio agy -i task",
  ]) {
    await expect(prepare({ botId: "bot", command, environment: {}, mode: "send" }), command).rejects.toThrow();
  }
});

it("limits legacy RPC discovery to proven first-account PIDs when an added worker exists", () => {
  const first = { HOME: testHome() };
  const child = (pid: number) => Object.assign(new ChildProcess(), { pid });
  const workerHome = createFixtureHome("worker-rpc-");
  const stopFirst = trackAntigravityHome(first, new Set([child(21)]));
  const stopExtra = trackAntigravityHome({ HOME: workerHome, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true" }, new Set());
  noteAntigravityWorker(workerHome);
  try {
    expect(antigravityRpcPids(first)).toEqual(new Set(["21"]));
  } finally {
    stopExtra();
    stopFirst();
  }
  expect(antigravityRpcPids(first)).toBeUndefined();
});
