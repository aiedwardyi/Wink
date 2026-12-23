import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, unlinkSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";

import { installOrbitMsg, terminalPaneEnv } from "../electron/terminal-mailbox.mjs";
import { createTerminalHost, terminalEnvironment } from "../electron/terminal-host.mjs";
import { AccountService } from "./accounts.ts";
import { BotAccounts } from "./bot-accounts.ts";
import { savedKeyChatAuth, GEMINI_KEY_ENV, GEMINI_KEY_MODEL } from "./gemini-key-mode.ts";
import { instanceConfigs } from "./config.ts";
import { createAccountNames } from "./account-names.ts";
import { createWorkerLaunch } from "./worker-launch.ts";
import { createFixtureHome, testHome } from "./testing/test-home.ts";
import { createWorkerTurns } from "./worker-turn.ts";
import { AntigravityDriver } from "./drivers/antigravity.ts";
import * as auth from "./drivers/antigravity-auth.ts";
import { ProviderRegistry } from "./harness/registry.ts";
import { recordEvents } from "./testing/events.ts";
import { AGENTS_IDENTITY, listAgentsTools } from "./testing/agents-tools.ts";
import { AccountLifecycle } from "./account-lifecycle.ts";
import * as homes from "./drivers/antigravity-home.ts";
import { createResumeAccount } from "./worker-resume.ts";
import { createUsageRefresh, readAntigravityQuota } from "./usage-refresh.ts";
import { loadRateLimits, saveRateLimits, type RateLimitsMap } from "./rate-limits-store.ts";
import { createUsageBoard } from "./usage-board.ts";
import { createUsageHistory } from "./usage-history.ts";
import { emailNames } from "../src/lib/account-email-names.ts";
import { Store } from "./store.ts";

const cli = fileURLToPath(new URL("./testing/fake-agy-cli.ts", import.meta.url));
const driver = "antigravityAgent";
const first = "antigravity";
afterEach(() => vi.restoreAllMocks());

async function fixture(environment: Record<string, string> = {}, nickname = "Studio") {
  const root = createFixtureHome("review-");
  const bases = { antigravity: { driver, config: { cli }, environment } };
  const accounts = new AccountService(root, () => bases);
  const extra = await accounts.identify((await accounts.add(first)).id, "fixture");
  const names = createAccountNames(root);
  names.sync(accounts.list());
  names.setNickname(extra.id, nickname);
  const turns = createWorkerTurns();
  turns.capture("bot", "thread", { instanceId: "codex", driverKind: "codex" });
  const prepare = createWorkerLaunch({ enabled: () => accounts.snapshot.length > 0, bases: () => bases,
    resolveWorkerTurn: turns.resolveWorkerTurn, accounts: () => accounts.snapshot,
    mainAccount: of => accounts.get(accounts.defaultFor(of) ?? ""), nameOf: names.nameOf,
    available: () => true, usage: vi.fn(async () => ({})) });
  const launch = (command: string, mode?: "send") => prepare({ command, mode, botId: "bot", environment: terminalEnvironment(process.env) });
  const worker = async (selector?: string) => {
    const result = await launch((selector ? "$env:AGY_HOME='" + selector.replaceAll("'", "''") + "'; " : "") +
      "$env:AGY_CLI_DISABLE_AUTO_UPDATE='true'; agy -i task");
    if (result?.kind !== "managed") throw Error("Expected a managed worker");
    return result;
  };
  return { accounts, root, bases, turns, extra, launch, worker, names, prepare, configs: () => instanceConfigs({ instances: bases }, accounts.snapshot) };
}

it("preserves the first managed worker's Cloud and storage settings", async () => {
  const settings = { AGY_ADC_AUTH: "1", GOOGLE_CLOUD_PROJECT: "review", AGY_ENABLE_SHARED_SERVER: "1",
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true", OPENAI_BASE_URL: "https://example.invalid", XDG_CONFIG_HOME: join(testHome(), "xdg") };
  const { worker } = await fixture(settings);
  const base = await worker();
  expect(base.account.generation).toBe(0);
  expect(base.args).toEqual(["-i", "task"]);
  expect(Object.entries(settings).filter(([key, value]) => base.environment[key] !== value).map(([key]) => key)).toEqual([]);
});

function run(env: NodeJS.ProcessEnv, cwd: string, program: string, ...args: string[]) {
  return spawnSync(program, args, { cwd, env, windowsHide: true, timeout: 8000, encoding: "utf8" });
}

it("commits with the same global Git identity in a linked worktree", async () => {
  const { root, worker } = await fixture();
  const base = (await worker()).environment;
  const second = (await worker("Studio")).environment;
  const tree = join(root, "tree");
  writeFileSync(join(testHome(), ".gitconfig"), "[user]\n name = Fixture\n email = git@example.test\n[review]\n setting = on\n");
  const git = (env: NodeJS.ProcessEnv, cwd: string, ...args: string[]) => run(env, cwd, "git", ...args);
  expect(git(base, root, "init", "-q").status).toBe(0);
  expect(git(base, root, "commit", "--allow-empty", "-m", "initial").status).toBe(0);
  expect(git(base, root, "worktree", "add", "--detach", tree).status).toBe(0);
  expect(git(base, tree, "commit", "--allow-empty", "-m", "first").status).toBe(0);
  expect(git(base, tree, "config", "--get", "review.setting").stdout.trim()).toBe("on");
  const commit = git(second, tree, "commit", "--allow-empty", "-m", "second");
  const message = commit.stderr.split(/\r?\n/)[0];
  expect({ status: commit.status, message, setting: git(second, tree, "config", "--get", "review.setting").stdout.trim() })
    .toEqual({ status: 0, message: "", setting: "on" });
  expect(git(second, tree, "log", "-1", "--format=%ae").stdout.trim()).toBe("git@example.test");
});

it("delivers an extra pane report with a fresh grant to a loopback mailbox", async () => {
  const { worker, root } = await fixture();
  const received: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      if (req.url === "/api/mailbox" && req.headers.authorization === "Bearer " + env.ORBIT_MSG_AUTH &&
        req.headers["x-orbit-pane"] === "pane" && req.headers["x-orbit-teacher"] === "teacher") received.push(JSON.parse(body).text);
      res.writeHead(200).end("{}");
    });
  });
  const binDir = await installOrbitMsg(join(root, "bin"), "win32", root);
  const extra = await worker("Studio");
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Node Server.address() returns string | AddressInfo | null.
  const port = address && typeof address === "object" ? address.port : 0;
  const env = terminalPaneEnv(extra.environment, { bot: "bot", teacher: "teacher", pane: "pane",
    mailbox: { token: "fixture", url: "http://127.0.0.1:" + port, binDir } });
  try {
    await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
      "orbit-msg --report DONE LOCAL-PROBE --plain 'Test arrived.' 'fixture'"], { cwd: root, env, windowsHide: true, timeout: 12000 });
    expect(received).toEqual([expect.stringContaining("DONE LOCAL-PROBE")]);
    expect(received[0]).toContain("Test arrived.");
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

it("finds the user's file via Node os.homedir on both workers", async () => {
  const { worker, root } = await fixture();
  writeFileSync(join(testHome(), "review.txt"), "present");
  const script = "console.log(require('fs').existsSync(require('path').join(require('os').homedir(),'review.txt')))";
  const find = async (name?: string) => run((await worker(name)).environment, root, process.execPath, "-e", script).stdout.trim();
  expect(await find()).toBe("true");
  expect(await find("Studio")).toBe("true");
});

const pnpm = join(dirname(process.execPath), "node_modules", "pnpm", "pnpm.exe");
const hasPnpm = existsSync(pnpm);
it(`checks Git SSH, gh${hasPnpm ? " and pnpm" : ""} using only local configuration${hasPnpm ? "" : " (no pnpm.exe beside node: that part is left out)"}`, async () => {
  const APPDATA = join(testHome(), "AppData", "Roaming");
  const LOCALAPPDATA = join(testHome(), "AppData", "Local");
  const { root, worker } = await fixture({ APPDATA, LOCALAPPDATA });
  const ssh = join(process.env.ProgramFiles!, "Git", "usr", "bin", "ssh.exe");
  mkdirSync(join(testHome(), ".ssh"), { recursive: true });
  writeFileSync(join(testHome(), ".ssh", "config"), "Host review.invalid\n  User fixture-user\n");
  mkdirSync(join(APPDATA, "GitHub CLI"), { recursive: true });
  writeFileSync(join(APPDATA, "GitHub CLI", "config.yml"), "git_protocol: ssh\n");
  const pnConfig = join(LOCALAPPDATA, "pnpm", "config", "config.yaml");
  mkdirSync(dirname(pnConfig), { recursive: true });
  writeFileSync(pnConfig, "registry: https://review.invalid/\n");
  const check = async (name?: string) => {
    const env = { ...(await worker(name)).environment, GH_NO_UPDATE_NOTIFIER: "1", npm_config_offline: "true" };
    const gh = run(env, root, "gh", "config", "get", "git_protocol");
    const g = run(env, root, ssh, "-G", "review.invalid");
    expect([gh.status, g.status]).toEqual([0, 0]);
    const found = { gh: gh.stdout.trim(), gitSsh: /^user fixture-user\s*$/m.test(g.stdout) };
    if (!hasPnpm) return found;
    const pn = run(env, root, pnpm, "config", "get", "registry");
    expect(pn.status).toBe(0);
    return { ...found, pnpm: pn.stdout.trim() };
  };
  const base = await check();
  const extra = await check("Studio");
  expect(base).toEqual({ gh: "ssh", gitSsh: true, ...(hasPnpm && { pnpm: "https://review.invalid/" }) });
  expect(extra).toEqual(base);
});

it("passes Wink terminal and agents grants to an extra chat and lists Wink tools", async () => {
  const { root, extra, configs } = await fixture();
  const dump = join(root, "dump.json"), mcp = join(root, "mcp.json");
  const registry = new ProviderRegistry([AntigravityDriver]);
  const entry = configs()[extra.id];
  await registry.load({ [extra.id]: { ...entry, environment: { FAKE_AGY_DUMP: dump, FAKE_AGY_MCP_DUMP: mcp } } });
  const live = registry.get(extra.id)!;
  const events = recordEvents(live.adapter);
  const terminal = { OMB_TERMINAL_URL: "http://127.0.0.1:1", OMB_TERMINAL_TOKEN: "fixture", OMB_BOT_ID: "b1" };
  try {
    await live.adapter.sendTurn({ threadId: "t-agents-budget", text: "test", integrations: {
      agents: { command: process.execPath, args: [], env: AGENTS_IDENTITY },
      terminal: { command: process.execPath, args: [], env: terminal },
    } });
    await events.until(event => event.type === "turn.completed");
    const env = JSON.parse(readFileSync(dump, "utf8")).env;
    expect(env).toMatchObject({ ...terminal, HOME: extra.home, USERPROFILE: extra.home });
    expect(Object.keys(JSON.parse(readFileSync(mcp, "utf8")).mcpServers)).toContain("openmausbot-terminal");
    expect((await listAgentsTools(env)).map(tool => tool.name)).toContain("find_wink_tool");
  } finally { events.stop(); await registry.disposeAll(); }
});

function fakeStore(profile: string, name = "sentinel") {
  const store = auth.antigravityCredentialStore({ HOME: profile });
  mkdirSync(dirname(store.paths[0]), { recursive: true });
  for (const path of [...store.paths, ...store.markers]) writeFileSync(path, name);
  return store;
}

function guardStore() {
  vi.spyOn(auth, "readAntigravityKeyring").mockRejectedValue(Error("unexpected shared store read"));
  vi.spyOn(auth, "forgetAntigravitySignIn").mockRejectedValue(Error("unexpected shared store write"));
}

it("refuses sign-out through junctions and unlinks a nested junction without touching the target", async () => {
  guardStore();
  const { extra, configs, accounts, root } = await fixture();
  const neighbor = fakeStore(join(root, "other"));
  const registry = new ProviderRegistry([AntigravityDriver]);
  await registry.load({ [extra.id]: configs()[extra.id] });
  const link = join(extra.home, ".gemini");
  symlinkSync(dirname(neighbor.markers[0]), link, "junction");
  try {
    expect(await registry.signOut(extra.id)).toBe(false);
    expect(neighbor.hasFile()).toBe(true);
    expect(auth.readAntigravityKeyring).not.toHaveBeenCalled();
    expect(auth.forgetAntigravitySignIn).not.toHaveBeenCalled();
  } finally {
    await registry.disposeAll();
    unlinkSync(link);
  }
  const other = await accounts.add(first);
  const files = fakeStore(other.home);
  symlinkSync(other.home, join(extra.home, "other-link"), "junction");
  await accounts.retire(extra.id);
  expect(existsSync(extra.home)).toBe(false);
  expect(files.hasFile()).toBe(true);
  expect(neighbor.hasFile()).toBe(true);
});

it("handles a missing home and blocks removal while a pane holds the account", async () => {
  guardStore();
  const { accounts, extra, configs } = await fixture();
  const registry = new ProviderRegistry([AntigravityDriver]);
  const lifecycle = new AccountLifecycle(accounts, registry, { reload: async () => {}, invalidate() {}, referenced: async () => "1 live pane" });
  await registry.load({ [extra.id]: configs()[extra.id] });
  try {
    const files = fakeStore(extra.home);
    await expect(lifecycle.remove(extra.id)).rejects.toThrow(/pane/);
    expect(files.hasFile()).toBe(true);
    expect(await registry.signOut(extra.id)).toBe(true);
    expect(files.hasFile()).toBe(false);
    await accounts.retire(extra.id);
    expect(existsSync(extra.home)).toBe(false);
    expect(await homes.antigravityFileStore(extra.home).clear()).toBe(true);
    expect(existsSync(extra.home)).toBe(false);
  } finally { lifecycle.dispose(); await registry.disposeAll(); }
});

it("does not follow a nested .gemini junction on a phone sign-in retry", async () => {
  guardStore();
  const { extra, root, bases, accounts } = await fixture();
  const neighbor = fakeStore(join(root, "profile"));
  const link = join(extra.home, ".gemini");
  const script = join(root, "fake-login.cjs");
  writeFileSync(script, `
    if (process.argv[2] === "--version") return console.log("1.6.0");
    if (process.argv.slice(2).join(" ") !== "login --no-browser") process.exit(1);
    if (process.env.USERPROFILE !== ${JSON.stringify(extra.home)} || process.env.HOME !== process.env.USERPROFILE ||
      process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== "true") process.exit(2);
    require("fs").writeFileSync(require("path").join(process.env.USERPROFILE, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "changed by fake login");
  `);
  bases.antigravity.config.cli = '"' + process.execPath + '" "' + script + '"';
  await accounts.stop(extra.id);
  symlinkSync(dirname(neighbor.markers[0]), link, "junction");
  const restored = new AccountService(root, () => bases);
  const registry = new ProviderRegistry([AntigravityDriver]);
  const lifecycle = new AccountLifecycle(restored, registry, { reload: async () => {}, invalidate() {}, referenced: async () => false });
  try {
    if (!restored.error) {
      await registry.load({ [extra.id]: instanceConfigs({ instances: bases }, restored.snapshot)[extra.id] });
      await lifecycle.signIn(extra.id, true, "phone").catch(() => {});
      await lifecycle.settled(extra.id);
    }
    expect(readFileSync(neighbor.paths[0], "utf8")).toBe("sentinel");
  } finally {
    lifecycle.dispose();
    await registry.disposeAll();
    unlinkSync(link);
  }
});

it("retries an interrupted retirement of a pending account on restart", async () => {
  const root = createFixtureHome("retry-");
  const bases = { antigravity: { driver, config: { cli } } };
  const initial = new AccountService(root, () => bases);
  const pending = await initial.add(first);
  const files = fakeStore(pending.home);
  const registry = new ProviderRegistry([AntigravityDriver]);
  const hooks = { reload: async () => {}, invalidate() {}, referenced: async () => false };
  const lifecycle = new AccountLifecycle(initial, registry, hooks);
  const failure = vi.spyOn(homes, "removeAntigravityHome").mockImplementationOnce(() => { throw Error("busy"); });
  try { await lifecycle.restore(); } finally { lifecycle.dispose(); }
  expect(failure).toHaveBeenCalledOnce();
  failure.mockRestore();
  const next = new AccountService(root, () => bases);
  const restart = new AccountLifecycle(next, registry, hooks);
  try {
    await restart.restore();
    expect(next.snapshot).toHaveLength(0);
    expect({ retiredHome: existsSync(pending.home), token: files.hasFile() }).toEqual({ retiredHome: false, token: false });
  } finally { restart.dispose(); await registry.disposeAll(); }
});

const quota = () => JSON.parse(readFileSync(new URL("./testing/fixtures/agy-usage-live.jsonl", import.meta.url), "utf8").split("\n")[0]).command.data;

it("keeps first-account fallback available when an idle extra is loaded", async () => {
  const env = { HOME: testHome(), USERPROFILE: testHome() };
  const rpc = vi.fn(async () => quota());
  const deps = { usage: async () => { throw Error("refresh"); }, rpc };
  const read = async () => readAntigravityQuota("agy", env, deps).then(() => "reading", () => "unavailable");
  const end = homes.trackAntigravityHome(env, new Set());
  const before = await read();
  const stopExtra = homes.trackAntigravityHome({ HOME: createFixtureHome("idle-"), AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true" }, new Set());
  try { expect({ before, after: await read() }).toEqual({ before: "reading", after: "reading" }); }
  finally { stopExtra(); end(); }
});

async function boardFixture(secondAddress: string, nick = "Studio", environment: Record<string, string> = {}) {
  const f = await fixture(environment, nick);
  const { accounts, extra, root, configs, names } = f;
  const windows: RateLimitsMap = new Map();
  const refresh = createUsageRefresh({ antigravity: async (_, env) => {
    const data = quota();
    if (env.HOME === extra.home) data.groups[0].buckets.find((b: { id: string }) => b.id === "gemini-5h").remaining_fraction = 0.15;
    return data;
  } });
  const rows = accounts.list().map(row => ({ ...row, status: { state: "available" as const, authenticated: true,
    account: row.id === first ? "initial@example.test" : secondAddress } }));
  for (const { id } of rows) {
    const result = await refresh(driver, { instanceId: id, account: configs()[id].account });
    windows.set(id, result.report!);
  }
  saveRateLimits(windows, root);
  const rateLimits = loadRateLimits(root);
  await accounts.setDefault(first, extra.id);
  const board = createUsageBoard({ accounts: { list: () => rows, drains: {}, defaultFor: of => accounts.defaultFor(of) },
    names, rateLimits, history: createUsageHistory(root, { schedule: vi.fn() }), bots: () => [], runs: async () => ({ known: true, runs: [] }) });
  const engine = (await board.read()).engines[0];
  return { ...f, engine, rows };
}

it("retains separate pools and Main after usage persistence", async () => {
  const { engine, extra } = await boardFixture("second@example.test");
  expect(engine.mainId).toEqual(extra.id);
  expect(engine.accounts.map(a => [a.id, a.windows[0].usedPercent, a.poolWindows?.length]))
    .toEqual([[first, 30, 4], [extra.id, 85, 4]]);
});

it("keeps every pool ID on the first row when an email starts with gemini@", async () => {
  const { engine } = await boardFixture("gemini@example.test");
  expect(engine.accounts[0].poolWindows?.map(w => w.id))
    .toEqual(["gemini:five_hour", "gemini:seven_day", "3p:five_hour", "3p:seven_day"]);
});

it("routes quoted names, rejects unknown or conflicting selectors and preserves identity on restart", async () => {
  const { accounts, bases, root, extra, launch, worker } = await fixture({}, "Studio ; 2");
  expect((await worker("Studio ; 2")).account.id).toBe(extra.id);
  expect((await worker("Gemini 1")).account.id).toBe(first);
  expect((await worker(extra.home)).account.id).toBe(extra.id);
  await expect(worker("unknown-login")).rejects.toThrow("Unknown or unavailable");
  await expect(launch("$env:AGY_HOME='Studio'; agy -i hello; more")).rejects.toThrow("Ambiguous");
  await expect(launch("$env:AGY_HOME='Studio'; $env:USERPROFILE='other'; agy -i task")).rejects.toThrow("Conflicting");
  await accounts.setDefault(first, extra.id);
  const fresh = new AccountService(root, () => bases);
  const resume = createResumeAccount({
    describeCached: async () => fresh.list().map(row => ({ instanceId: row.id, snapshot: { state: "available", authenticated: true } })),
    get: id => ({ enabled: true, driverKind: driver, account: fresh.get(id) }), accountAvailable: () => true,
  }, fresh, () => bases);
  expect(fresh.defaultFor(first)).toBe(extra.id);
  expect((await resume(extra.id, extra.generation))?.home).toBe(extra.home);
  expect(await resume(extra.id, extra.generation - 1)).toBeUndefined();
  expect((await resume(first, 0))?.home).toBe(testHome());
});

it("resolves the extra row's visible Usage name instead of the first profile folder", async () => {
  const profile = join(testHome(), "alex");
  const { engine, extra, rows, worker } = await boardFixture("alex@example.test", "", { HOME: profile, USERPROFILE: profile });
  const display = emailNames(engine, rows.map(row => ({ instanceId: row.id, snapshot: row.status })));
  const requested = display.get(extra.id)!;
  expect(requested).toBe("alex");
  const launched = await worker(requested);
  expect(launched.account.id === extra.id ? "requested" : launched.account.id).toBe("requested");
});

it("refuses to send an unresolved Gemini selector straight to an existing shell", async () => {
  const { launch } = await fixture();
  const command = "$env:AGY_HOME='Studio'; agy -i task";
  await expect(launch(command, "send")).rejects.toThrow("terminal_spawn");
});

it("reports a busy Gemini pane on its original account after Main changes", async () => {
  const { root, accounts, extra, prepare } = await fixture();
  const owner = { id: 1, isDestroyed: () => false, send() {} };
  const host = createTerminalHost({
    authorize() {}, owner: () => owner, resolveCwd: async () => root, workerLaunch: prepare, setPriority() {},
    loadPty: () => ({ spawn: () => ({ onData() {}, onExit() {}, write() {}, resize() {}, kill() {} }) }),
    freeMemory: () => 1024 ** 4,
  });
  try {
    await accounts.setDefault(first, extra.id);
    await host.openForBot("bot", { command: "agy -i task", label: "Review" });
    await accounts.setDefault(first, first);
    expect(host.livePanesForAccount(extra.id, first).count).toBe(1);
    expect(host.liveAccountRuns().map((run: { engine: string }) => run.engine)).toEqual(["gemini"]);
  } finally { await host.dispose(); }
});

it("keeps Settings chat auth consistent with the actual Gemini Main when a key is saved", async () => {
  guardStore();
  const { accounts, bases, extra } = await fixture();
  await accounts.setDefault(first, extra.id);
  fakeStore(extra.home);
  const apiKey = "fake-key";
  const chatAuth = await savedKeyChatAuth({ apiKey }, async () => false);
  const configs = instanceConfigs({ instances: bases, gemini: { apiKey, chatAuth } }, accounts.snapshot);
  const registry = new ProviderRegistry([AntigravityDriver]);
  await registry.load(configs);
  vi.spyOn(registry, "accountAvailable").mockImplementation(id => id === extra.id);
  try {
    const bots = new BotAccounts(accounts, registry, new Store(() => ({ instanceId: first, model: GEMINI_KEY_MODEL })), { captured: () => null });
    const selection = bots.resolve({ modelSelection: { instanceId: first, model: GEMINI_KEY_MODEL } });
    const mode = (id: string) => registry.get(id)!.loginConfig!().env[GEMINI_KEY_ENV] === apiKey ? "key" : "login";
    expect(mode(first)).toEqual(chatAuth ?? "login");
    expect({ settings: chatAuth ?? "login", chat: mode(selection.instanceId) })
      .toEqual({ settings: chatAuth ?? "login", chat: chatAuth ?? "login" });
  } finally { await registry.disposeAll(); }
});

it("uses current login status when a reauthenticated account has an old chat log", async () => {
  guardStore();
  const { extra, root, bases, configs, accounts } = await fixture();
  await accounts.stop(extra.id);
  const script = join(root, "status.cjs");
  writeFileSync(script, `
    if (process.argv[2] === "--version") return console.log("1.6.0");
    if (process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== "true" || process.env.HOME !== ${JSON.stringify(extra.home)}) process.exit(1);
    if (process.argv.slice(2).join(" ") === "login --status") return console.log("Signed in as current@example.test (consumer).");
    if (process.argv.slice(2).join(" ") !== "login --no-browser") process.exit(1);
    require("fs").writeFileSync(require("path").join(process.env.HOME, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "fresh login");
  `);
  bases.antigravity.config.cli = '"' + process.execPath + '" "' + script + '"';
  const log = join(extra.home, ".gemini", "antigravity-cli", "log", "cli-20261119_100000.log");
  mkdirSync(dirname(log), { recursive: true });
  writeFileSync(log, "I1119 10:47:13.5 261 server_oauth.go:221] applyAuthResult: email=previous@example.test, authMethod=consumer, quotaProject=\n");
  const registry = new ProviderRegistry([AntigravityDriver]);
  await registry.load({ [extra.id]: configs()[extra.id] });
  const lifecycle = new AccountLifecycle(accounts, registry, { reload: async () => {}, invalidate() {}, referenced: async () => false });
  try {
    await lifecycle.signIn(extra.id, true, "phone");
    await lifecycle.settled(extra.id);
    expect(accounts.get(extra.id)?.state).toBe("ready");
    const live = registry.get(extra.id)!;
    const { cli, env } = live.loginConfig!();
    const current = await homes.antigravityFileStore(extra.home).status(cli, env);
    expect(current).toBe("current@example.test");
    const snapshot = await live.snapshot({ refresh: true });
    expect(snapshot.authenticated).toBe(true);
    expect(snapshot.account).toBe(current);
  } finally { lifecycle.dispose(); await registry.disposeAll(); }
});

it("rejects a stale Gemini selector after the last extra login is removed", async () => {
  const { accounts, extra, prepare } = await fixture();
  await accounts.retire(extra.id);
  const command = "$env:AGY_HOME='Studio'; agy -i task";
  await expect(prepare({ botId: "bot", command, environment: {}, unrouted: true })).rejects.toThrow(/unknown|unavailable/i);
});


it("keeps a separate HOME and filters unconfigured inherited setup on the first worker", async () => {
  const HOME = join(testHome(), "shell-home"), USERPROFILE = join(testHome(), "profile");
  const { prepare } = await fixture({ HOME, USERPROFILE });
  const inherited = { MUSE_AUTH_PATH: "inherited", XDG_CONFIG_HOME: "inherited", XDG_DATA_HOME: "inherited" };
  const firstWorker = await prepare({ botId: "bot", command: "agy -i task", environment: terminalEnvironment({ ...process.env, ...inherited }) });
  if (firstWorker?.kind !== "managed") throw Error("Expected a managed worker");
  const env = firstWorker.environment;
  expect({ HOME: env.HOME === HOME, USERPROFILE: env.USERPROFILE === USERPROFILE, kept: Object.keys(inherited).filter(k => env[k]) })
    .toEqual({ HOME: true, USERPROFILE: true, kept: [] });
});

it("preserves a prompt that happens to look like another provider's switch", async () => {
  const { launch } = await fixture();
  await expect(launch("agy -i '--profile'")).resolves.toMatchObject({ args: ["-i", "--profile"] });
});

it("does not accept a caller-supplied home from persisted account data", async () => {
  const { root, bases, extra } = await fixture();
  const path = join(root, "accounts.json");
  const saved = JSON.parse(readFileSync(path, "utf8"));
  const other = join(root, "stand-in-profile");
  const sentinel = fakeStore(other);
  for (const home of ["", other]) {
    saved.accounts[0].home = home;
    writeFileSync(path, JSON.stringify(saved));
    const reloaded = new AccountService(root, () => bases);
    if (!reloaded.error) {
      expect(reloaded.get(extra.id)?.home).toBe(extra.home);
      await reloaded.retire(extra.id);
    }
    expect(sentinel.hasFile()).toBe(true);
  }
});


it("does not overwrite another profile through a junction when preparing the note helper", () => {
  const data = createFixtureHome("helper-review-");
  const source = join(data, "accounts", "disposable");
  const env = { HOME: source, USERPROFILE: source, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true" };
  const helper = homes.antigravityHelperHome(env, data);
  const target = fakeStore(join(data, "other-profile"));
  const link = join(helper, ".gemini", "antigravity-cli");
  fakeStore(source, "private token");
  symlinkSync(dirname(target.paths[0]), link, "junction");
  try {
    try { homes.antigravityHelperHome(env, data); } catch { /* Refusal would be safe. */ }
    expect(readFileSync(target.paths[0], "utf8")).toBe("sentinel");
  } finally { if (existsSync(link)) unlinkSync(link); }
});

