import assert from "node:assert/strict";
import proc, { spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, linkSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, it, test, vi } from "vitest";
import { z } from "zod";

import { createTerminalHost, terminalEnvironment } from "../electron/terminal-host.mjs";
import { AccountLifecycle } from "./account-lifecycle.ts";
import { createAccountNames } from "./account-names.ts";
import { AccountService } from "./accounts.ts";
import { BotAccounts } from "./bot-accounts.ts";
import { instanceConfigs } from "./config.ts";
import { AntigravityDriver } from "./drivers/antigravity.ts";
import * as homes from "./drivers/antigravity-home.ts";
import { GEMINI_KEY_ENV, GEMINI_KEY_MODEL } from "./gemini-key-mode.ts";
import { ProviderRegistry } from "./harness/registry.ts";
import { Store } from "./store.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { harnessFetch, spawnHarness } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { createFixtureHome, removeTestData, testHome } from "./testing/test-home.ts";
import { createUsageBoard } from "./usage-board.ts";
import { createUsageHistory } from "./usage-history.ts";
import { createUsageRefresh, readAntigravityQuota } from "./usage-refresh.ts";
import { createWorkerLaunch } from "./worker-launch.ts";
import { createWorkerTurns } from "./worker-turn.ts";

const driver = "antigravityAgent";
const cli = fileURLToPath(new URL("./testing/fake-agy-cli.ts", import.meta.url));
const inside = (path: string) => {
  const rel = relative(testHome(), path);
  return !isAbsolute(rel) && !rel.startsWith("..");
};
const put = (path: string, data: string) => {
  assert.ok(inside(path));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
};
const token = (home: string) => join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
const usage = () => JSON.parse(readFileSync(new URL("./testing/fixtures/agy-usage-live.jsonl", import.meta.url), "utf8").split("\n")[0]!).command.data;

afterEach(() => vi.restoreAllMocks());

async function fixture(added = true) {
  const data = createFixtureHome("review2-");
  const bases = { antigravity: { driver, config: { cli }, environment: {} } };
  const accounts = new AccountService(data, () => bases);
  const names = createAccountNames(data);
  const extra = added ? await accounts.identify((await accounts.add("antigravity")).id, "studio") : null;
  names.sync(accounts.list());
  if (extra) names.setNickname(extra.id, "Studio");
  const turns = createWorkerTurns();
  turns.capture("bot", "thread", { instanceId: "codex", driverKind: "codex" });
  const prepare = createWorkerLaunch({
    enabled: () => accounts.snapshot.length > 0,
    bases: () => bases,
    resolveWorkerTurn: turns.resolveWorkerTurn,
    accounts: () => accounts.snapshot,
    nameOf: names.nameOf,
    available: () => true,
    usage: async () => ({}),
  });
  const launch = (command = "$env:AGY_HOME='Studio'; agy -i task", mode?: "send") =>
    prepare({ command, mode, botId: "bot", environment: terminalEnvironment(process.env) });
  return { data, accounts, extra, bases, prepare, launch };
}

it("worker launch uses private CLI root and force-file setting with the normal tool profile", async () => {
  const { extra, launch } = await fixture();
  const start = await launch();
  assert.ok(extra && start?.kind === "managed");
  assert.deepEqual(start.args, ["--gemini_dir", join(extra.home, ".gemini"), "-i", "task"]);
  assert.equal(start.environment.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "true");
  assert.equal(start.environment.USERPROFILE, testHome());
  assert.equal(start.environment.HOME, testHome());
  await assert.rejects(launch("$env:AGY_HOME='Studio'; agy --gemini_dir=other -i task"), /Conflicting/);
});

it("refresh receives the isolated home even though the worker keeps the tool profile", async () => {
  const { extra } = await fixture();
  assert.ok(extra);
  let actual: NodeJS.ProcessEnv = {};
  const refresh = createUsageRefresh({ antigravity: async (_, env) => { actual = env; return usage(); } });
  const result = await refresh(driver, { instanceId: extra.id, account: extra });
  assert.ok(result.report);
  assert.deepEqual([actual.HOME, actual.USERPROFILE, actual.AGY_CLI_FORCE_FILE_TOKEN_STORAGE], [extra.home, extra.home, "true"]);
});

describe("worker child profile", () => {
  type Observation = { read: string; first: string; extra: string };
  let observed: Observation;
  beforeAll(async () => {
    const { extra, launch, data } = await fixture();
    const root = testHome();
    const start = await launch();
    assert.ok(extra && start?.kind === "managed");
    put(token(root), "first-sentinel");
    put(token(extra.home), "extra-sentinel");
    const { managedWorkerCommand } = await import(new URL("../electron/terminal-worker.mjs", import.meta.url).href);
    const standIn = join(data, "isolated worker's CLI.cjs");
    const childCode = `
      const {homedir}=require("node:os"),fs=require("node:fs"),path=require("node:path");
      if(homedir()!==process.argv[1])process.exit(9);
      const file=path.join(homedir(),".gemini","antigravity-cli","antigravity-oauth-token");
      const seen=fs.readFileSync(file,"utf8");
      fs.writeFileSync(file,"updated");
      console.log(seen);
    `;
    put(standIn, `
      const fs=require("node:fs"),path=require("node:path"),cp=require("node:child_process");
      if(process.argv[2]!=="--gemini_dir" || process.argv[3]!==${JSON.stringify(join(extra.home,".gemini"))}
         || process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE!=="true")process.exit(3);
      const mainRead=fs.readFileSync(path.join(process.argv[3],"antigravity-cli","antigravity-oauth-token"),"utf8");
      const probe=cp.spawnSync(process.execPath,["-e",${JSON.stringify(childCode)},${JSON.stringify(root)}],{windowsHide:true,encoding:"utf8",timeout:30000});
      if(probe.status!==0)process.exit(4);
      console.log(JSON.stringify({mainRead,read:probe.stdout.trim()}));
    `);
    const line = managedWorkerCommand({ ...start, executable: process.execPath, args: [standIn, ...start.args] }, start.environment, "win32");
    const child = spawnSync("powershell.exe", ["-NonInteractive", "-NoProfile", "-Command", line], {
      cwd: data, env: start.environment, windowsHide: true, encoding: "utf8", timeout: 60_000,
    });
    assert.equal(child.status, 0, child.stderr);
    const { mainRead, read } = JSON.parse(child.stdout);
    assert.equal(mainRead, "extra-sentinel");
    observed = { read, first: readFileSync(token(root), "utf8"), extra: readFileSync(token(extra.home), "utf8") };
  }, 90_000);

  // Finding A is accepted because helper tools need the user's home.
  test.fails("a child resolving ~/.gemini from the worker environment leaves the first profile untouched", () => {
    assert.deepEqual(observed, { read: "extra-sentinel", first: "first-sentinel", extra: "updated" });
  });
});

it("helper child uses the same Windows user and a simulated shared store sees both key names", async () => {
  const { launch, data } = await fixture();
  const start = await launch();
  assert.ok(start?.kind === "managed");
  const mockHome = createFixtureHome("empty-");
  const repo = new URL("../", import.meta.url);
  const code = `
    import os from "node:os";
    const guard=await import("${new URL("server/drivers/os-keyring.ts",repo)}");
    guard.replaceKeyringTool(guard.refusingKeyringTool);
    if(guard.usesOsKeyringTool()) process.exit(2);
    const auth=await import("${new URL("server/drivers/antigravity-auth.ts",repo)}");
    const items=new Set(auth.ANTIGRAVITY_KEYRINGS);
    const touches=[];
    const store=auth.antigravityCredentialStore({HOME:process.argv[1]},{
      read: async()=>({found:[...items],unknown:false}),
      forget: async key=>{touches.push(key);return items.delete(key);}
    });
    const found=await store.has();
    await store.clear();
    console.log(JSON.stringify({user:os.userInfo().username,found,touches}));
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", code, mockHome], {
    cwd: data, env: start.environment, windowsHide: true, encoding: "utf8", timeout: 6000,
  });
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout);
  assert.ok(result.user === (await import("node:os")).userInfo().username);
  assert.ok(result.found);
  assert.deepEqual(result.touches.sort(), ["gemini:antigravity", "gemini:antigravity-unified"]);
});

it("normal first-account prompts may refer to AGY_HOME as text", async () => {
  const { prepare, data } = await fixture(false);
  const owner = { id: 1, isDestroyed: () => false, send() {} };
  const host = createTerminalHost({
    authorize() {}, owner: () => owner, resolveCwd: async () => data, workerLaunch: prepare, workerAccountsEnabled: false,
    setPriority() {}, freeMemory: () => 1024 ** 4,
    loadPty: () => ({ spawn: () => ({ onData() {}, onExit() {}, write() {}, resize() {}, kill() {} }) }),
  });
  try {
    await host.openForBot("bot", { command: "agy -i 'Explain the setting'", label: "Control" });
    await host.openForBot("bot", { command: "agy -i 'Explain AGY_HOME'", label: "Prompt" });
  } finally {
    await host.dispose();
  }
});

it("a refresh must not read the first user's Gemini files through a post-startup junction", async () => {
  const { extra } = await fixture();
  const isolatedFirst = createFixtureHome("other-");
  put(token(isolatedFirst), "first-sentinel");
  const link = join(extra!.home, ".gemini");
  symlinkSync(join(isolatedFirst, ".gemini"), link, "junction");
  try {
    const script = join(isolatedFirst, "usage.cjs");
    const capture = join(isolatedFirst, "capture");
    put(script, `
      const fs=require("node:fs"), path=require("node:path");
      if(process.argv.slice(2).join(" ")!=="-p /usage --output-format stream-json")process.exit(1);
      const home=process.env.USERPROFILE;
      if(home!==process.env.HOME || home!==${JSON.stringify(extra!.home)} || process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE!=="true")process.exit(2);
      const file=path.join(home,".gemini","antigravity-cli","antigravity-oauth-token");
      fs.writeFileSync(${JSON.stringify(capture)}, fs.readFileSync(file));
      console.log(${JSON.stringify(JSON.stringify({ event: "command_result", command: { name: "usage", data: usage() } }))});
    `);
    const refresh = createUsageRefresh({});
    const result = await refresh(driver, { cli: '"' + process.execPath + '" "' + script + '"', instanceId: extra!.id, account: extra! });
    const crossRead = existsSync(capture) && readFileSync(capture, "utf8") === "first-sentinel";
    assert.deepEqual({ crossRead, reported: !!result.report }, { crossRead: false, reported: false });
  } finally {
    unlinkSync(link);
  }
});

it("a hard-linked note-helper token cannot overwrite another profile", async () => {
  const { extra, data } = await fixture();
  const first = createFixtureHome("first-");
  put(token(first), "first-sentinel");
  const env = { HOME: extra!.home, USERPROFILE: extra!.home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true" };
  const mirror = homes.antigravityHelperHome(env, data);
  put(token(extra!.home), "studio");
  mkdirSync(dirname(token(mirror)), { recursive: true });
  linkSync(token(first), token(mirror));
  try { homes.antigravityHelperHome(env, data); } catch {}
  assert.equal(readFileSync(token(first), "utf8"), "first-sentinel");
});

it("a CLI status failure after restart must not restore the pre-retry address", async () => {
  const { extra, data, bases, accounts } = await fixture();
  const log = join(dirname(token(extra!.home)), "log", "cli-20261119_100000.log");
  put(log, "I1119 10:47:13.5 261 server_oauth.go:221] applyAuthResult: email=old@example.test, authMethod=consumer, quotaProject=\n");
  const exe = join(data, "status.cjs");
  const available = join(data, "ok");
  put(available, "yes");
  put(exe, `
    const fs=require("node:fs");
    if(process.argv[2]==="--version")return console.log("1.6.0");
    if(process.env.HOME!==${JSON.stringify(extra!.home)}||process.env.USERPROFILE!==process.env.HOME||process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE!=="true")process.exit(3);
    const args=process.argv.slice(2).join(" ");
    if(args==="login --no-browser")return fs.writeFileSync(${JSON.stringify(token(extra!.home))},"fresh-login");
    if(args!=="login --status")process.exit(2);
    if(!fs.existsSync(${JSON.stringify(available)}))process.exit(1);
    console.log("Signed in as current@example.test (consumer).");
  `);
  bases.antigravity.config.cli = '"' + process.execPath + '" "' + exe + '"';
  await accounts.stop(extra!.id);
  const open = async (service: AccountService) => {
    const registry = new ProviderRegistry([AntigravityDriver]);
    await registry.load({ [extra!.id]: instanceConfigs({ instances: bases }, service.snapshot)[extra!.id]! });
    const lifecycle = new AccountLifecycle(service, registry, { reload: async () => {}, invalidate() {}, referenced: async () => false });
    return {
      lifecycle,
      read: () => registry.get(extra!.id)!.snapshot({ refresh: true }),
      dispose: async () => { lifecycle.dispose(); await registry.disposeAll(); },
    };
  };
  const before = await open(accounts);
  try {
    await before.lifecycle.signIn(extra!.id, true, "phone");
    await before.lifecycle.settled(extra!.id);
    assert.equal(accounts.get(extra!.id)?.state, "ready");
    assert.equal((await before.read()).account, "current@example.test");
  } finally {
    await before.dispose();
  }
  unlinkSync(available);
  const reloaded = new AccountService(data, () => bases);
  const restart = await open(reloaded);
  try {
    await restart.lifecycle.restore();
    assert.notEqual((await restart.read()).account, "old@example.test");
  } finally {
    await restart.dispose();
  }
});

it("a prompt with a real AGY_HOME selector after a file-mode prefix cannot be sent straight to the first shell", async () => {
  const { prepare, data } = await fixture();
  const writes: string[] = [];
  const owner = { id: 1, isDestroyed: () => false, send() {} };
  const host = createTerminalHost({
    authorize() {}, owner: () => owner, resolveCwd: async () => data, workerLaunch: prepare, workerAccountsEnabled: true,
    setPriority() {}, freeMemory: () => 1024 ** 4,
    loadPty: () => ({ spawn: () => ({ onData() {}, onExit() {}, write(x: string) { writes.push(x); }, resize() {}, kill() {} }) }),
  });
  try {
    const pane = await host.openForBot("bot", { label: "Shell" });
    const send = (text: string) => host.sendBot("bot", { sessionId: pane.sessionId, generation: pane.generation, text: text + "\r" });
    await assert.rejects(send("$env:AGY_HOME='Studio'; agy -i task"), /terminal_spawn/);
    writes.length = 0;
    try { await send("$env:AGY_CLI_FORCE_FILE_TOKEN_STORAGE='true'; $env:AGY_HOME='Studio'; agy -i task"); } catch {}
    assert.deepEqual(writes, []);
  } finally {
    await host.dispose();
  }
});

it("the first account may not accept an added terminal worker's old-style quota reply", async () => {
  const { extra, launch } = await fixture();
  const first = { HOME: testHome(), USERPROFILE: testHome() };
  const start = await launch();
  assert.equal(start?.kind === "managed" ? start.account.id : undefined, extra!.id);
  const stop = homes.trackAntigravityHome({ HOME: extra!.home, USERPROFILE: extra!.home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true" }, new Set());
  const reply = usage();
  reply.groups[0].buckets.find((b: { id: string }) => b.id === "gemini-5h").remaining_fraction = 0.15;
  let hits = 0;
  const listener = createServer((_req, res) => {
    hits++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(reply));
  });
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Node Server.address() returns string | AddressInfo | null.
  const port = address && typeof address === "object" ? address.port : 0;
  const original = proc.execFile;
  try {
    // SAFETY: Test double for Node's overloaded execFile signature; readAntigravityQuotaRpc only calls the 4-argument form.
    proc.execFile = ((file: string, _args: readonly string[] | null | undefined, _opts: proc.ExecFileOptions | null | undefined, done: (error: Error | null, stdout: string) => void) => {
      if (file === "tasklist") return done(null, '"agy.exe","999001","Console","1","100 K"');
      if (file === "netstat") return done(null, " TCP  127.0.0.1:" + port + "  0.0.0.0:0  LISTENING  999001");
      throw Error("unexpected command");
    }) as typeof proc.execFile;
    syncBuiltinESMExports();
    assert.equal((await import("node:child_process")).execFile, proc.execFile);
    const refresh = createUsageRefresh({ antigravity: async (c, env) => readAntigravityQuota(c, env, { usage: async () => { throw Error("refresh"); } }) });
    const result = await refresh(driver, { instanceId: "antigravity", cli: "agy", environment: first });
    assert.deepEqual({ used: result.report?.windows[0].usedPercent, hits }, { used: undefined, hits: 0 });
  } finally {
    proc.execFile = original;
    syncBuiltinESMExports();
    stop();
    listener.closeAllConnections();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
});

it("Main and idle bot assignment in Usage agree with the next chat after Use in key mode", async () => {
  const { extra, data, bases, accounts } = await fixture();
  const key = "synthetic";
  const exe = join(data, "status.cjs");
  put(exe, `
    if(process.argv[2]==="--version")return console.log("1.6.0");
    if(process.argv.slice(2).join(" ")==="login --status")return console.log("Signed in as studio@example.test (consumer).");
    process.exit(1);
  `);
  bases.antigravity.config.cli = '"' + process.execPath + '" "' + exe + '"';
  put(token(extra!.home), "studio");
  const cfg = { instances: bases, gemini: { chatAuth: "key" as const, apiKey: key } };
  const registry = new ProviderRegistry([AntigravityDriver]);
  await registry.load(instanceConfigs(cfg, accounts.snapshot));
  const store = new Store(() => ({ instanceId: "antigravity", model: GEMINI_KEY_MODEL }));
  const bot = store.createBot({ name: "Review" });
  const bots = new BotAccounts(accounts, registry, store, { captured: () => null });
  const lifecycle = new AccountLifecycle(accounts, registry, { reload: async () => {}, invalidate() {}, referenced: async () => false }, bots);
  const names = createAccountNames(data);
  names.sync(accounts.list());
  names.setNickname(extra!.id, "Studio");
  try {
    const rows = await Promise.all(accounts.list().map(async (r) => ({ ...r, status: await registry.get(r.id)!.snapshot({ refresh: true }) })));
    assert.ok(rows.every((row) => row.status.authenticated === true));
    await lifecycle.useForBots(extra!.id);
    const board = createUsageBoard({
      accounts: { list: () => rows, defaultFor: (of) => accounts.defaultFor(of), drains: {} },
      names,
      rateLimits: new Map(),
      history: createUsageHistory(data, { schedule() {} }),
      bots: () => [{ id: bot.id, name: bot.name, base: "antigravity" }],
      runs: async () => ({ known: true, runs: [] }),
    });
    const selected = bots.resolve(bot).instanceId;
    const group = (await board.read()).engines[0]!;
    const assigned = group.accounts.find((row) => row.bots.some((b) => b.botId === bot.id))?.name;
    const next = registry.get(selected)!.loginConfig!().env[GEMINI_KEY_ENV] === key ? "API key" : "Studio";
    const shown = group.mainId === extra!.id ? "Studio" : "API key";
    assert.deepEqual({ shown, assigned, next }, { shown: next, assigned: next === "API key" ? names.get("antigravity")!.name : next, next });
    assert.deepEqual({ shown, assigned, next }, { shown: "Studio", assigned: "Studio", next: "Studio" });
  } finally {
    lifecycle.dispose();
    await registry.disposeAll();
  }
});

it("an added Gemini account carries no GEMINI_API_KEY and keeps its Usage meters", async () => {
  const { extra, data, bases, accounts } = await fixture();
  const key = "synthetic";
  const script = join(data, "usage-no-key.cjs");
  put(script, `
    if (process.argv.slice(2).join(" ") !== "-p /usage --output-format stream-json") process.exit(1);
    if (process.env.GEMINI_API_KEY) process.exit(2);
    console.log(${JSON.stringify(JSON.stringify({ event: "command_result", command: { name: "usage", data: usage() } }))});
  `);
  bases.antigravity.config.cli = '"' + process.execPath + '" "' + script + '"';
  put(token(extra!.home), "studio");
  const keyConfigs = instanceConfigs({ instances: bases, gemini: { chatAuth: "key", apiKey: key } }, accounts.snapshot);
  assert.equal(keyConfigs.antigravity?.environment?.[GEMINI_KEY_ENV], key);
  assert.equal(keyConfigs[extra!.id]?.environment?.[GEMINI_KEY_ENV], undefined);
  const loginConfigs = instanceConfigs({ instances: bases, gemini: { chatAuth: "login", apiKey: key } }, accounts.snapshot);
  assert.equal(loginConfigs.antigravity?.environment?.[GEMINI_KEY_ENV], undefined);
  assert.equal(loginConfigs[extra!.id]?.environment?.[GEMINI_KEY_ENV], undefined);
  const refresh = createUsageRefresh({});
  const result = await refresh(driver, {
    cli: bases.antigravity.config.cli,
    instanceId: extra!.id,
    account: extra!,
    environment: keyConfigs[extra!.id]?.environment,
  });
  assert.equal(result.cleared, undefined);
  assert.deepEqual(result.report?.windows.map((window) => window.id), ["five_hour", "seven_day"]);
});

it("Use for bots and key mode mirror each other, keep the saved key, and preserve added account usage", { timeout: 60_000 }, async () => {
  const port = await freePortBlock([0, 1]);
  const home = createFixtureHome("review2-key-mirror-");
  const orbitDir = join(home, ".orbit");
  mkdirSync(orbitDir, { recursive: true });
  const key = "fake-studio-key";
  const logFile = join(home, "calls.jsonl");
  const stubCli = join(home, "stub-agy.mjs");
  put(stubCli, `
    import { appendFileSync } from "node:fs";
    const argv = process.argv.slice(2);
    if (argv.includes("--version")) { console.log("1.6.0"); process.exit(0); }
    if (argv[0] === "models") { process.exit(1); }
    if (argv.join(" ") === "login --status") { console.log("Signed in as studio@example.test (consumer)."); process.exit(0); }
    if (argv.includes("-p") && argv[argv.indexOf("-p") + 1] === "/usage") {
      if (process.env.GEMINI_API_KEY) { process.stderr.write("/usage is not available with a Gemini API key\\n"); process.exit(2); }
      console.log(${JSON.stringify(JSON.stringify({ event: "command_result", command: { name: "usage", data: usage() } }))});
      process.exit(0);
    }
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    const first = Buffer.concat(chunks).toString("utf8").trim().split(/\\r?\\n/).find((line) => line.trim());
    const prompt = first ? JSON.parse(first).message?.content ?? "" : "";
    if (!prompt) process.exit(0);
    appendFileSync(process.env.STUB_AGY_LOG, JSON.stringify({ home: process.env.HOME ?? "", key: process.env.GEMINI_API_KEY ?? "", prompt }) + "\\n");
    const conv = "conv-" + process.pid;
    const out = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
    out({ event: "init", conversation_id: conv, init: { cwd: process.cwd(), tools: [] } });
    const tokenUsage = { input_tokens: 10, output_tokens: 5, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 15 };
    out({ event: "step_update", conversation_id: conv, step_update: { conversation_id: conv, step_index: 0, state: "DONE", step_type: "agent_response", text_delta: "ok:" + prompt, usage: tokenUsage } });
    out({ event: "result", conversation_id: conv, result: { conversation_id: conv, status: "SUCCESS", response: "ok:" + prompt, duration_seconds: 0.1, num_turns: 1, usage: tokenUsage } });
    process.exit(0);
  `);
  const cliCmd = `"${process.execPath}" "${stubCli}"`;
  const bases = {
    antigravity: {
      driver,
      displayName: "Gemini",
      config: { cli: cliCmd, fullAuto: true },
      environment: { STUB_AGY_LOG: logFile },
    },
  };
  const accounts = new AccountService(orbitDir, () => bases);
  const identity = createHash("sha256").update("studio@example.test").digest("hex");
  const extra = await accounts.identify((await accounts.add("antigravity")).id, identity);
  put(token(extra.home), "studio");
  const names = createAccountNames(orbitDir);
  names.sync(accounts.list());
  names.setNickname(extra.id, "Studio");
  const defaultName = names.get("antigravity")!.name;
  put(join(orbitDir, "config.json"), JSON.stringify({
    gemini: { apiKey: key, chatAuth: "key" },
    features: { memoryNotes: false },
    instances: bases,
  }));

  const serverDir = dirname(fileURLToPath(import.meta.url));
  const root = join(serverDir, "..");
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, TEMP: home, TMP: home, OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1) };
  if (process.env.PATH) env.PATH = process.env.PATH;
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  let stderr = "";
  const child: ChildProcess = spawnHarness(process.execPath, [join(serverDir, "index.ts")], { cwd: root, env, windowsHide: true });
  child.stderr?.on("data", (chunk) => { stderr += chunk; });

  const origin = `http://127.0.0.1:${port}`;
  const configSchema = z.object({ gemini: z.object({ configured: z.boolean(), chatAuth: z.enum(["login", "key"]) }) });
  const boardSchema = z.object({
    engines: z.array(z.object({
      engine: z.string(),
      mainId: z.string(),
      accounts: z.array(z.object({
        id: z.string(),
        name: z.string(),
        windows: z.array(z.object({ id: z.string() })),
        bots: z.array(z.object({ botId: z.string() })),
      })),
    })),
  });
  const botSchema = z.object({ id: z.string(), threadId: z.string(), busy: z.boolean().optional() });
  const callSchema = z.object({ home: z.string(), key: z.string(), prompt: z.string() });
  const diskSchema = z.object({ gemini: z.object({ apiKey: z.string().optional(), chatAuth: z.string().optional() }).optional() });

  const readCalls = () => existsSync(logFile)
    ? readFileSync(logFile, "utf8").trim().split(/\r?\n/).filter(Boolean).map((line) => callSchema.parse(JSON.parse(line)))
    : [];
  const readBoard = async () => boardSchema.parse(await (await harnessFetch(`${origin}/api/usage/board`)).json()).engines.find((e) => e.engine === "gemini")!;
  const readConfig = async () => configSchema.parse(await (await harnessFetch(`${origin}/api/config`)).json()).gemini;
  const readDiskGemini = () => diskSchema.parse(JSON.parse(readFileSync(join(orbitDir, "config.json"), "utf8"))).gemini;
  const sendTurn = async (botId: string, threadId: string, prompt: string) => {
    const before = readCalls().length;
    const res = await harnessFetch(`${origin}/api/bots/${botId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: prompt, threadId, actedAt: Date.now() }),
    });
    assert.ok(res.status < 300, `message post failed: ${res.status}`);
    await vi.waitFor(async () => {
      const bots = z.object({ bots: z.array(botSchema) }).parse(await (await harnessFetch(`${origin}/api/bots?messages=0`)).json()).bots;
      const current = bots.find((b) => b.id === botId);
      assert.ok(current && !current.busy);
      assert.ok(readCalls().length > before);
    }, { timeout: 25_000, interval: 150 });
    return readCalls().at(-1)!;
  };

  try {
    await vi.waitFor(async () => {
      if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
      const res = await harnessFetch(`${origin}/api/health`);
      assert.equal(res.status, 200);
    }, { timeout: 25_000, interval: 150 });

    assert.equal((await harnessFetch(`${origin}/api/instances?refresh=1`)).status, 200);
    const created = z.object({ bot: botSchema }).parse(await (await harnessFetch(`${origin}/api/bots`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Review" }),
    })).json()).bot;
    assert.equal((await harnessFetch(`${origin}/api/bots/${created.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ modelSelection: { instanceId: "antigravity", model: GEMINI_KEY_MODEL, mode: "pinned" } }),
    })).status, 200);

    // Initial key mode: Studio keeps its Usage meters even while the default row runs on the API key.
    assert.deepEqual(await readConfig(), { configured: true, chatAuth: "key" });
    const initialRefresh = z.object({ report: z.object({ windows: z.array(z.object({ id: z.string() })) }).optional() })
      .parse(await (await harnessFetch(`${origin}/api/usage/refresh/${extra.id}?fresh=1`, { method: "POST" })).json());
    assert.deepEqual(initialRefresh.report?.windows.map((w) => w.id), ["five_hour", "seven_day"]);

    // Step 1: "Use for bots" on Studio while chatAuth is "key" flips chatAuth to "login" and keeps the saved key.
    const useRes = await harnessFetch(`${origin}/api/accounts/${extra.id}/default`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(useRes.status, 200);
    assert.deepEqual(await readConfig(), { configured: true, chatAuth: "login" });
    assert.deepEqual(readDiskGemini(), { apiKey: key, chatAuth: "login" });
    const afterUseBoard = await readBoard();
    const afterUseShown = afterUseBoard.mainId === extra.id ? "Studio" : defaultName;
    const afterUseAssigned = afterUseBoard.accounts.find((row) => row.bots.some((b) => b.botId === created.id))?.name;
    const afterUseMeters = afterUseBoard.accounts.find((row) => row.id === extra.id)?.windows.map((w) => w.id);
    assert.deepEqual(afterUseMeters, ["five_hour", "seven_day"]);
    const studioRefresh = z.object({ report: z.object({ windows: z.array(z.object({ id: z.string() })) }).optional() })
      .parse(await (await harnessFetch(`${origin}/api/usage/refresh/${extra.id}?fresh=1`, { method: "POST" })).json());
    assert.deepEqual(studioRefresh.report?.windows.map((w) => w.id), ["five_hour", "seven_day"]);
    const studioCall = await sendTurn(created.id, created.threadId, "step1-studio");
    assert.equal(studioCall.key, "");
    assert.equal(studioCall.home.toLowerCase(), extra.home.toLowerCase());
    assert.deepEqual({ shown: afterUseShown, assigned: afterUseAssigned, next: "Studio" }, { shown: "Studio", assigned: "Studio", next: "Studio" });

    // Mirror (Step 2): switching Gemini chat onto the key while Studio is Main puts Main back on the default row.
    const keyRes = await harnessFetch(`${origin}/api/config`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ gemini: { chatAuth: "key" } }),
    });
    assert.equal(keyRes.status, 200);
    assert.deepEqual(configSchema.parse(await keyRes.json()).gemini, { configured: true, chatAuth: "key" });
    assert.deepEqual(readDiskGemini(), { apiKey: key, chatAuth: "key" });
    const afterKeyBoard = await readBoard();
    const afterKeyShown = afterKeyBoard.mainId === "antigravity" ? defaultName : "Studio";
    const afterKeyAssigned = afterKeyBoard.accounts.find((row) => row.bots.some((b) => b.botId === created.id))?.name;
    const afterKeyStudioMeters = afterKeyBoard.accounts.find((row) => row.id === extra.id)?.windows.map((w) => w.id);
    assert.deepEqual(afterKeyStudioMeters, ["five_hour", "seven_day"]);
    const keyCall = await sendTurn(created.id, created.threadId, "step2-key");
    const afterKeyNext = keyCall.key === key ? defaultName : "Studio";
    assert.deepEqual({ shown: afterKeyShown, assigned: afterKeyAssigned, next: afterKeyNext }, { shown: defaultName, assigned: defaultName, next: defaultName });
  } finally {
    if (child.connected) child.send("shutdown");
    await waitForExit(child, { signal: "SIGTERM" });
    removeTestData(home);
  }
});
