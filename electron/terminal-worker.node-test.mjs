import assert from "node:assert/strict";
import test, { after } from "node:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

import { createPaneRuns } from "./pane-runs.mjs";
import { createTerminalBridge, terminalPaneCountsGrant } from "./terminal-bridge.mjs";
import { createTerminalHost } from "./terminal-host.mjs";
import { mailboxGrant, paneWebGrant } from "./terminal-mailbox.mjs";
import { codexSessionArgs } from "./worker-session.mjs";
import { removeTempDir } from "../server/testing/cleanup.ts";

// The server modules pick their data folder on load: a new one, never the one of the Wink on this PC.
const inheritedData = process.env.OMB_DATA_DIR;
const scratch = mkdtempSync(path.join(os.tmpdir(), "terminal-worker-data-"));
process.env.OMB_DATA_DIR = path.join(scratch, "data");
mkdirSync(process.env.OMB_DATA_DIR);
const { closeMessageDb } = await import("../server/message-db.ts");
if (inheritedData === undefined) delete process.env.OMB_DATA_DIR;
else process.env.OMB_DATA_DIR = inheritedData;
after(() => { closeMessageDb(); return removeTempDir(scratch); });

const workers = await import("./terminal-worker.mjs").catch(() => null);
const policy = await import("../server/worker-launch.ts").catch(() => null);
const captures = await import("../server/worker-turn.ts").catch(() => null);

const THIRD = { id: "acct_third", generation: 3 };
const HOME = path.join(os.tmpdir(), "wink-ACCT-PANES", "account-3");

function launch(account = THIRD, engine = "codex", home = HOME) {
  return {
    kind: "managed", account, executable: engine, args: ["--model", "fixture"],
    environment: engine === "codex" ? { CODEX_HOME: home } : { CLAUDE_CONFIG_DIR: home },
  };
}

function fixture(workerLaunch, options = {}) {
  const children = [];
  const owner = { id: 1, isDestroyed: () => false, send() {} };
  const host = createTerminalHost({
    authorize() {}, owner: () => owner, resolveCwd: async () => os.tmpdir(),
    workerLaunch, env: { SHELL: "/bin/sh", CODEX_HOME: "inherited-wrong", CLAUDE_CONFIG_DIR: "inherited-wrong" },
    platform: "linux", freeMemory: () => 8 * 1024 ** 3, setPriority() {},
    loadPty: () => ({ spawn(shell, args, spawnOptions) {
      const child = { shell, args, options: spawnOptions, writes: [], onData(fn) { this.data = fn; }, onExit(fn) { this.exit = fn; }, write(text) { this.writes.push(text); }, resize() {}, kill() {} };
      children.push(child);
      return child;
    } }),
    ...options,
  });
  return { host, children };
}

test("same-engine worker captures account 3 home at the trusted host boundary", async (t) => {
  const calls = [];
  const f = fixture(async (input) => { calls.push(input); return launch(); });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "worker", command: "codex 'task'", account: { id: "model-account" } });
  assert.equal(f.children[0].options.env.CODEX_HOME, HOME);
  assert.equal(calls[0].botId, "bot-1");
  assert.equal(calls[0].account, undefined);
});

test("model home overrides on managed launches are refused before a PTY starts", async (t) => {
  const f = fixture(async () => { throw new Error("Conflicting worker home override"); });
  t.after(() => f.host.dispose());
  await assert.rejects(f.host.openForBot("bot-1", { label: "worker", command: "$env:CODEX_HOME='wrong'; codex 'task'" }), /Conflicting worker home/);
  assert.equal(f.children.length, 0);
});

for (const platform of ["linux", "win32"]) {
  test(`managed Claude trust survives command serialization on ${platform}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.UTC(2026, 9, 24) });
    const worker = { ...launch(THIRD, "claude"), args: ["--dangerously-skip-permissions", "task"] };
    const f = fixture(async () => worker, { platform, now: () => Date.now() });
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { command: "claude --dangerously-skip-permissions 'task'" });
    const child = f.children[0];
    const recorded = JSON.parse(readFileSync(new URL("./terminal-host.trust.fixture.json", import.meta.url), "utf8"));
    let elapsed = 0;
    for (const entry of recorded.redraw) {
      t.mock.timers.tick(entry.t - elapsed);
      elapsed = entry.t;
      child.data(entry.data);
      await Promise.resolve();
    }
    t.mock.timers.tick(500);
    await Promise.resolve();
    assert.equal(child.writes.at(-1), "\x1b[B");
    child.data(recorded.redraw.find((entry) => entry.data.includes("1B>")).data);
    t.mock.timers.tick(500);
    await Promise.resolve();
    assert.equal(child.writes.at(-1), "\r");
  });
}

for (const mode of ["terminal_spawn", "terminal_send"]) {
  test(`${mode} lets a signed-out Gemini sign in without starting a worker`, async (t) => {
    const command = "agy login --no-browser";
    const prepare = policy.createWorkerLaunch({ enabled: () => true, bases: () => ({ antigravity: { driver: "antigravityAgent" } }),
      resolveWorkerTurn: () => ({ instanceId: "antigravity", driverKind: "antigravityAgent" }), available: () => false, usage: assert.fail });
    const runs = [];
    const f = fixture(prepare, { paneRuns: { started: run => runs.push(run), ended() {} } });
    t.after(() => f.host.dispose());
    await assert.rejects(f.host.openForBot("bot-1", { command: "agy -i task" }), /Worker account is unavailable/);
    const pane = await f.host.openForBot("bot-1", mode === "terminal_spawn" ? { command } : {});
    if (mode === "terminal_send") await f.host.sendBot("bot-1", { ...pane, text: command + "\r" });
    assert.deepEqual(f.children[0].writes, [command + "\r"]);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].session, undefined);
    assert.ok(!runs[0].worker.engine && !runs[0].worker.account);
    assert.deepEqual(f.host.activeWorkerEngines(), []);
    assert.deepEqual(f.host.liveAccountRuns(), []);
    await assert.rejects(f.host.sendBot("bot-1", { ...pane, text: "agy -i task\r" }), /Managed worker launches/);
  });
}

test("Codex login runs as typed with account routing off", async t => {
  const prepare = policy.createWorkerLaunch({ enabled: () => false, resolveWorkerTurn: () => assert.fail("unexpected worker") });
  const f = fixture(prepare, { workerAccountsEnabled: false });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { command: "codex login" });
  assert.deepEqual(f.children[0].writes, ["codex login\r"]);
});

test("split engine input on a plain shell is still refused before submission", async (t) => {
  const f = fixture(async (input) => {
    if (input.mode === "send" && /^codex\b/.test(input.command)) throw new Error("Managed worker launches require terminal_spawn");
    return { kind: "shell" };
  });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", {});
  await f.host.sendBot("bot-1", { ...pane, text: "co" });
  await assert.rejects(f.host.sendBot("bot-1", { ...pane, text: "dex 'task'\n" }), /terminal_spawn/);
  assert.deepEqual(f.children[0].writes, ["co"]);
});

for (const engine of ["codex", "claude"]) {
  test(`${engine} managed workers skip profiles that export a conflicting home`, async (t) => {
    const f = fixture(async () => launch(THIRD, engine), { platform: "win32" });
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { label: "worker", command: `${engine} 'task'` });
    assert.ok(f.children[0].args.includes("-NoProfile"));
    assert.equal(f.children[0].options.env[engine === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"], HOME);
  });
}

test("other-engine worker explicitly captures the base account", async (t) => {
  const baseHome = path.join(os.tmpdir(), "wink-ACCT-PANES", "base-claude");
  const f = fixture(async () => launch({ id: "claude", generation: 0 }, "claude", baseHome));
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "worker", command: "claude 'task'" });
  assert.equal(f.children[0].options.env.CLAUDE_CONFIG_DIR, baseHome);
});

test("ambiguous workers are refused rather than launched on account 1", async (t) => {
  const f = fixture(async () => { throw new Error("Ambiguous worker launch"); });
  t.after(() => f.host.dispose());
  await assert.rejects(f.host.openForBot("bot-1", { label: "worker", command: "& codex 'task'" }), /Ambiguous worker/);
  assert.equal(f.children.length, 0);
});

test("existing panes retain their captured id and generation across a bot account change", async (t) => {
  let selected = launch();
  const f = fixture(async () => selected);
  t.after(() => f.host.dispose());
  const first = await f.host.openForBot("bot-1", { label: "first", command: "codex 'task'" });
  selected = launch({ id: "acct_fourth", generation: 4 });
  await f.host.openForBot("bot-1", { label: "second", command: "codex 'task'" });
  assert.deepEqual(await f.host.livePanesForAccount?.(THIRD.id), { count: 1, unknown: 0, generations: { "3": 1 } });
  assert.deepEqual(await f.host.livePanesForAccount?.("acct_fourth"), { count: 1, unknown: 0, generations: { "4": 1 } });
  f.children[0].exit({ exitCode: 0 });
  assert.equal((await f.host.livePanesForAccount(THIRD.id)).count, 0);
  assert.equal(f.host.readBot("bot-1", { sessionId: first.sessionId }).exited, true);
});

test("pane counts notice a helper that finished without a report", async (t) => {
  const dir = mkdtempSync(path.join(scratch, "worker-"));
  const sessionId = randomUUID();
  const transcript = path.join(dir, sessionId + ".jsonl");
  let now = Date.parse("2026-10-12T22:00:00Z");
  const { host, children } = fixture(async () => ({
    ...launch(THIRD, "claude", dir),
    session: {
      engine: "claude", launchGeneration: randomUUID(), nativeId: sessionId, model: "fixture", effort: "high",
      template: { executable: "claude", args: ["--model", "fixture", "task"] },
    },
  }), {
    now: () => now, workerAccountsEnabled: true, resolveCwd: async () => dir, paneRuns: createPaneRuns(path.join(dir, "runs.json")),
    sessionBridge: () => "http://127.0.0.1:9", mailbox: async () => ({ url: "http://127.0.0.1:9", token: "fixture", binDir: dir }),
  });
  const bridge = createTerminalBridge({ host });
  t.after(async () => { await bridge.close(); await host.dispose(); });
  const { url, token } = await bridge.start();
  const headers = { authorization: `Bearer ${terminalPaneCountsGrant(token)}` };
  const counts = async () => (await fetch(`${url}/v1/terminal/pane-counts`, { headers })).json();
  const pane = await host.openForBot("bot-1", { label: "worker", command: "claude task" });
  const [child] = children;
  const { ORBIT_SESSION_GENERATION: launchGeneration, ORBIT_SESSION_AUTH: auth } = child.options.env;
  const line = (type, message) => JSON.stringify({ type, sessionId, timestamp: new Date(now).toISOString(), message }) + "\n";
  writeFileSync(transcript, line("user", { content: "Do step 1" }));
  assert.equal(host.captureWorkerSession("Bearer " + auth, {
    pane: pane.sessionId, launchGeneration, session_id: sessionId, cwd: dir, source: "startup", transcript_path: transcript,
  }), true);
  child.data(`\x1b[2J\x1b[H${child.writes[0]}\n───\r\n❯ `);
  await host.readTurns();
  assert.equal((await counts()).working[pane.sessionId], true);
  now += 60_000;
  appendFileSync(transcript, line("assistant", { stop_reason: "end_turn", content: [{ type: "text", text: "Finished." }] }));
  assert.equal((await counts()).working[pane.sessionId], false);
});

test("a trusted usage hold creates no shell", async (t) => {
  const f = fixture(async () => ({ kind: "hold", hold: "Held: selected account" }));
  t.after(() => f.host.dispose());
  assert.deepEqual(await f.host.openForBot("bot-1", { label: "worker", command: "codex 'task'" }), { hold: "Held: selected account" });
  assert.equal(f.children.length, 0);
});

test("a refused unrouted Codex worker never falls back to the raw command", async t => {
  const f = fixture(async input => {
    if (input.command === "codex task") return null;
    throw new Error("Worker launch was refused");
  }, { workerAccountsEnabled: false });
  t.after(() => f.host.dispose());
  await assert.rejects(f.host.openForBot("bot-1", { command: "codex -a never task" }), /refused/);
  await assert.rejects(f.host.openForBot("bot-1", { command: "codex task" }), /unavailable/);
  assert.equal(f.children.length, 0);
});

test("no-accounts shell launch preserves environment and command", async (t) => {
  const calls = [];
  const f = fixture(async (input) => { calls.push(input); throw new Error("launch service unavailable"); }, { workerAccountsEnabled: false });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "worker", command: "echo 'task'" });
  assert.equal(f.children[0].shell, "/bin/sh");
  assert.deepEqual(f.children[0].args, []);
  assert.equal(f.children[0].options.env.CODEX_HOME, "inherited-wrong");
  assert.equal(f.children[0].options.env.CLAUDE_CONFIG_DIR, "inherited-wrong");
  assert.deepEqual(f.children[0].writes, ["echo 'task'\r"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].unrouted, true);
});

for (const [platform, flag, replacement] of [
  ["win32", "--model 'gpt-6-astra'", "--model 'gpt-6.2-astra'"],
  ["win32", '-m "gpt-6-astra"', '-m "gpt-6.2-astra"'],
  ["linux", "--model=gpt-6-astra", "--model=gpt-6.2-astra"],
]) {
  test(`no-accounts ${platform} pane renders the checked Codex argv: ${flag}`, async (t) => {
    assert.ok(policy, "trusted worker policy exists");
    const unused = () => { throw new Error("unexpected account lookup"); };
    const prepare = policy.createWorkerLaunch({ enabled: () => false, resolveWorkerTurn: () => undefined, bases: unused, available: unused, usage: unused });
    const f = fixture(prepare, { platform, workerAccountsEnabled: false });
    t.after(() => f.host.dispose());
    const prompt = "'keep --model gpt-6-astra in this prompt'";
    await assert.rejects(f.host.openForBot("bot-1", { command: "codex --ask-for-approval=never task" }), /permissions/);
    await f.host.openForBot("bot-1", { command: `codex ${flag} -c model_reasoning_effort=high --dangerously-bypass-approvals-and-sandbox ${prompt}` });
    const [line] = f.children[0].writes;
    assert.ok(line.includes(replacement.split(" ").at(-1).replaceAll('"', "'")));
    assert.ok(line.includes(prompt));
    assert.match(line, /approval_policy=.*on-request/);
    assert.match(line, /sandbox_mode=.*read-only/);
    assert.match(line, /approvals_reviewer=.*user/);
    assert.doesNotMatch(line, /bypass/);
    assert.equal(f.children[0].options.env.CODEX_HOME, "inherited-wrong");
  });
}

test("Auto installs only the original session start hook and sends no permission notes", () => {
  const args = codexSessionArgs(HOME, "win32", false);
  assert.match(args.join(" "), /hooks\.SessionStart=/);
  assert.doesNotMatch(args.join(" "), /PermissionRequest|PreModelRequest|Stop|Interrupt/);
});

for (const approval of ["auto", "ask"]) test(`PowerShell launches ${approval} with permission hooks only for Ask`, { skip: process.platform !== "win32" }, async t => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { randomUUID } = await import("node:crypto");
  const { createPaneRuns } = await import("./pane-runs.mjs");
  const { WORKER_SESSION_PS1 } = await import("./worker-session.mjs");
  const dir = mkdtempSync(path.join(os.tmpdir(), "worker-permission-"));
  const file = path.join(dir, "runs.json");
  const turns = captures.createWorkerTurns();
  turns.capture("bot", "thread", { instanceId: "codex", driverKind: "codex" }, { approval }, () => true);
  const note = Promise.withResolvers();
  const prepare = policy.createWorkerLaunch({ enabled: () => false, resolveWorkerTurn: turns.resolveWorkerTurn });
  const f = fixture(prepare, {
    platform: "win32", workerAccountsEnabled: false, env: { CODEX_HOME: dir }, resolveCwd: async () => dir,
    paneRuns: createPaneRuns(file), sessionBridge: () => "http://127.0.0.1:9",
    mailbox: async () => ({ url: "http://127.0.0.1:9", token: "fixture", binDir: dir }),
    notePane: async (_, scope, text) => note.resolve({ scope, text }),
  });
  t.after(async () => { await f.host.dispose(); rmSync(dir, { recursive: true, force: true }); });
  await f.host.openForBot("bot", { command: "codex --model fixture 'inspect sibling files and git status'" });
  const [child] = f.children;
  const { ORBIT_PANE: pane, ORBIT_SESSION_GENERATION: launchGeneration, ORBIT_SESSION_AUTH: auth } = child.options.env;
  const start = { pane, launchGeneration, session_id: randomUUID(), cwd: dir, transcript_path: null, source: "startup" };
  const authorization = "Bearer " + auth;
  assert.equal(f.host.captureWorkerSession(authorization, start), true);
  const writes = child.writes.slice();
  assert.match(writes[0], /hooks.SessionStart=/);
  if (approval === "auto") {
    assert.match(writes[0], /approval_policy=''never''/);
    assert.match(writes[0], /sandbox_mode=''danger-full-access''/);
    assert.doesNotMatch(writes[0], /approvals_reviewer|auto_review|workspace-write|hooks\.(PermissionRequest|PreModelRequest|Stop|Interrupt)=/);
    return;
  }
  assert.match(writes[0], /approvals_reviewer=''user''/);
  assert.match(writes[0], /hooks.PermissionRequest=/);
  const command = "Get-Content -LiteralPath '../sibling project/card.md'; Get-ChildItem -Name '../sibling project'; git -C '../sibling project' status --short";
  const hook = { ...start, hook_event_name: "PermissionRequest", turn_id: randomUUID(), tool_name: "shell_command", tool_input: { command } };
  // Capture the hook body in memory instead of opening a bridge socket.
  const script = "function Invoke-RestMethod { [Console]::Out.WriteLine($body) }\n" + WORKER_SESSION_PS1;
  const output = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
    encoding: "utf8", windowsHide: true, cwd: dir, input: JSON.stringify(hook),
    env: { SystemRoot: process.env.SystemRoot, USERPROFILE: dir, HOME: dir, TEMP: dir, TMP: dir, ORBIT_PANE: pane,
      ORBIT_SESSION_GENERATION: launchGeneration, ORBIT_SESSION_AUTH: auth, ORBIT_SESSION_URL: "http://127.0.0.1:9/v1/terminal/session" },
  });
  const request = JSON.parse(output);
  assert.equal(f.host.captureWorkerSession(authorization, { ...request, launchGeneration: "stale" }), false);
  assert.equal(f.host.captureWorkerSession(authorization, request), true);
  assert.equal(JSON.parse(readFileSync(file, "utf8"))[0].session.permissions.pending.length, 1);
  const { scope, text } = await note.promise;
  assert.equal(scope.bot, "bot");
  assert.match(text, /^PERMISSION: /);
  assert.deepEqual(child.writes, writes);
});

test("later managed engine input on a plain shell is refused before submission", async (t) => {
  const f = fixture(async (input) => {
    if (input.mode === "send" && /codex/.test(input.command)) throw new Error("Managed worker launches require terminal_spawn");
    return { kind: "shell" };
  });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "shell" });
  await assert.rejects(async () => f.host.sendBot("bot-1", { ...pane, text: "codex 'task'\n" }), /terminal_spawn/);
  assert.deepEqual(f.children[0].writes, []);
});

test("pending shells hold no login and pending helpers hold only their own engine", async (t) => {
  let release;
  const f = fixture(() => new Promise((resolve) => { release = resolve; }));
  t.after(() => f.host.dispose());
  const opening = f.host.openForBot("bot-1", { label: "shell" });
  try {
    assert.equal((await f.host.livePanesForAccount(THIRD.id, "codex")).unknown, 0);
  } finally {
    release?.({ kind: "shell" });
    await opening;
  }
  assert.deepEqual(await f.host.livePanesForAccount(THIRD.id), { count: 0, unknown: 0, generations: {} });
  const helper = f.host.openForBot("bot-1", { label: "helper", command: "codex" });
  try {
    assert.equal((await f.host.livePanesForAccount(THIRD.id, "codex")).unknown, 1);
    assert.equal((await f.host.livePanesForAccount("claude")).unknown, 0);
  } finally {
    release(launch());
    await helper;
  }
});

test("managed command serialization preserves prompt text and expands only pane grants", () => {
  assert.ok(workers, "managed command serialization exists");
  const worker = { executable: "codex", args: ["task'; echo wrong", "value=\u0000ORBIT_PANE\u0000"] };
  assert.equal(workers.managedWorkerCommand(worker, { ORBIT_PANE: "trusted-pane" }, "win32"), "& 'codex' 'task''; echo wrong' 'value=trusted-pane'");
});

for (const platform of ["win32", "linux"]) {
  test(`managed ${platform} commands defer secret placeholders to the pane shell`, () => {
    const environment = { ORBIT_MSG_AUTH: mailboxGrant("test-token", "pane", "bot", "bot"), ORBIT_MSG_TOKEN: mailboxGrant("test-token", "legacy", "bot", "bot"),
      ORBIT_WEB_AUTH: paneWebGrant("test-token", "pane", "bot", "bot"), ORBIT_PANE: "pane", ORBIT_BOT: "bot", ORBIT_TEACHER: "teacher", ORBIT_URL: "http://127.0.0.1:9" };
    const args = Object.keys(environment).map((name) => `${name}=\u0000${name}\u0000`);
    const command = workers.managedWorkerCommand({ executable: "codex", args }, environment, platform);
    for (const name of ["ORBIT_MSG_AUTH", "ORBIT_MSG_TOKEN", "ORBIT_WEB_AUTH"]) {
      assert.ok(!command.includes(environment[name]));
      assert.ok(command.includes(platform === "win32" ? `$env:${name}` : `"$${name}"`));
    }
    for (const name of ["ORBIT_PANE", "ORBIT_BOT", "ORBIT_TEACHER", "ORBIT_URL"]) assert.ok(command.includes(`${name}=${environment[name]}`));
    assert.ok(!command.includes("\u0000"));
  });

  test(`managed ${platform} commands pass real secret values to the launched process`, { skip: platform === "win32" && process.platform !== "win32" }, (t) => {
    const shell = platform === "win32" ? "powershell.exe" : process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "/bin/sh";
    const environment = { ORBIT_MSG_AUTH: mailboxGrant("test-token", "pane", "bot", "bot"), ORBIT_MSG_TOKEN: mailboxGrant("test-token", "legacy", "bot", "bot"),
      ORBIT_PANE: "pane", ORBIT_BOT: "bot", ORBIT_TEACHER: "teacher", ORBIT_URL: "http://127.0.0.1:9" };
    const args = ["shell_environment_policy.set.ORBIT_MSG_AUTH='\u0000ORBIT_MSG_AUTH\u0000'", "\u0000ORBIT_MSG_TOKEN\u0000", "before'\u0000ORBIT_MSG_AUTH\u0000'$`;after",
      "\u0000ORBIT_MSG_AUTH\u0000/\u0000ORBIT_MSG_TOKEN\u0000", ...["ORBIT_PANE", "ORBIT_BOT", "ORBIT_TEACHER", "ORBIT_URL"].map((name) => `\u0000${name}\u0000`)];
    const command = workers.managedWorkerCommand({ executable: process.execPath, args: ["-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", ...args] }, environment, platform);
    assert.ok(!command.includes(environment.ORBIT_MSG_AUTH));
    assert.ok(!command.includes(environment.ORBIT_MSG_TOKEN));
    const script = "$ProgressPreference = 'SilentlyContinue'; $command = [Console]::In.ReadToEnd(); Invoke-Expression $command";
    let output;
    try {
      output = execFileSync(shell, platform === "win32" ? ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")] : [], {
        input: command, encoding: "utf8", windowsHide: true, timeout: 10_000, env: { ...process.env, ...environment, MSYS2_ARG_CONV_EXCL: "*" },
      });
    } catch (error) {
      if (platform !== "win32" && error.code === "ENOENT") return t.skip("POSIX shell is unavailable");
      throw error;
    }
    assert.deepEqual(JSON.parse(output), args.map((arg) => arg.replace(/\u0000(ORBIT_[A-Z_]+)\u0000/g, (_, name) => environment[name])));
  });
}

test("a POSIX credit launch clears the key after Ctrl+C and a failing exit", async (t) => {
  const key = "sk-proj-WINKFAKECTRLC-0001";
  const name = "WINK_OPENAI_CREDIT_KEY";
  const shell = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "/bin/sh";
  for (const body of ["kill -INT 0", "exit 3", `test -n "$${name}" && echo seen`]) {
    const line = workers.managedWorkerCommand({ executable: "sh", args: ["-c", body], clearEnv: [name] }, {}, "linux");
    // A detached shell leads its own process group, so kill 0 stands in for Ctrl+C without reaching the test runner.
    const child = spawn(shell, ["-i"], { detached: process.platform !== "win32", windowsHide: true, timeout: 20_000, killSignal: "SIGKILL", env: { ...process.env, [name]: key } });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    const closed = new Promise((resolve) => child.on("close", resolve));
    const started = await new Promise((resolve) => { child.on("spawn", () => resolve(true)); child.on("error", () => resolve(false)); });
    if (!started) return t.skip("POSIX shell is unavailable");
    child.stdin.end(`${line}\nprintenv ${name}; echo done\n`);
    await closed;
    assert.match(output, /done/);
    assert.ok(!output.includes(key), body);
    if (body.includes("seen")) assert.match(output, /seen/);
  }
  assert.equal(workers.managedWorkerCommand({ executable: "sh", args: ["-c", "kill -INT 0"], clearEnv: [name] }, {}, "linux"),
    `(trap : INT; 'sh' '-c' 'kill -INT 0'; exit); unset ${name}`);
});

test("managed Windows commands preserve smart quotes as one literal argument", () => {
  for (const prompt of ["don\u2019t", "x\u2019; calc; \u2019y", "a\u2018b", "a\u201ab", "a\u201bb"]) {
    const command = workers.managedWorkerCommand({ executable: "codex", args: [prompt] }, {}, "win32");
    assert.equal(command, `& 'codex' '${prompt.replace(/['\u2018\u2019\u201a\u201b]/g, (mark) => mark + mark)}'`);
  }
});

test("PowerShell parses smart-quoted prompts without extra commands", { skip: process.platform !== "win32" }, () => {
  const prompts = ["don\u2019t", "x\u2019; calc; \u2019y", "a\u2018b", "a\u201ab", "a\u201bb"];
  const commands = prompts.map((prompt) => workers.managedWorkerCommand({ executable: "codex", args: [prompt] }, {}, "win32"));
  const script = `[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $commands = [Console]::In.ReadToEnd() | ConvertFrom-Json
    $values = foreach ($command in $commands) {
      $tokens = $null; $errors = $null
      $ast = [Management.Automation.Language.Parser]::ParseInput($command, [ref]$tokens, [ref]$errors)
      if ($errors.Count -or $ast.EndBlock.Statements.Count -ne 1 -or $ast.EndBlock.Statements[0].PipelineElements.Count -ne 1) { throw 'Unexpected command structure' }
      $ast.EndBlock.Statements[0].PipelineElements[0].CommandElements[1].Value
    }
    ConvertTo-Json -Compress -InputObject @($values)`;
  const parsed = execFileSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
    input: JSON.stringify(commands), encoding: "utf8", windowsHide: true,
  });
  assert.deepEqual(JSON.parse(parsed), prompts);
});

const PROFILE = "C:/Users/O'Neil Smith\u2019s";
const BIN = `${PROFILE}/.orbit/bin`;
const ECHO = ["-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", "--"];

async function workerLaunchCommands() {
  const { accountLaunch } = await import("../server/account-policy.ts");
  const { CODEX_CREDIT_ID } = await import("../server/codex-credit.ts");
  const { workerReportText } = await import("../server/drivers/terminal-proxy.ts");
  const account = (id, of) => ({ id, of, home: `${PROFILE}/.orbit/accounts/${id}`, generation: 2 });
  const managed = (engine, args, extra = {}) => workers.managedWorkerCommand({ executable: process.execPath, args: [...ECHO, ...args], session: { engine }, ...extra }, {}, "win32", BIN);
  const node = `& ${[process.execPath, ...ECHO].map(workers.quoteWindows).join(" ")}`;
  const report = workerReportText("win32", true);
  const prepare = policy.createWorkerLaunch({ enabled: () => false, resolveWorkerTurn: () => undefined });
  const owner = policy.createWorkerLaunch({ enabled: () => false, resolveWorkerTurn: () => ({ approval: "auto", ownerAuto: () => true }) });
  const auto = await owner({ botId: "bot", command: "codex 'read sibling files and git status'", environment: { CODEX_HOME: HOME }, unrouted: true });
  const ask = await prepare({ botId: "bot", command: "codex --dangerously-bypass-approvals-and-sandbox 'explain -a never'", environment: { CODEX_HOME: HOME }, unrouted: true });
  return {
    "claude, no settings": managed("claude", accountLaunch(account("a", "claude"), "claudeAgent", ["-p", "task"], {}, true).args),
    "claude, worker settings": managed("claude", ["task"], { workerSettings: true }),
    "codex": managed("codex", accountLaunch(account("b", "codex"), "codex", ["task"], {}, true).args),
    "codex credit": managed("codex", accountLaunch(account(CODEX_CREDIT_ID, "codex"), "codex", ["task"], {}, true, "fixture-key").args),
    "unrouted claude": workers.unroutedWorkerCommand({ kind: "unrouted", args: [], session: { engine: "claude" } }, node, BIN),
    "unrouted codex": workers.unroutedWorkerCommand({ kind: "unrouted", args: [], session: { engine: "codex" } }, node, BIN),
    "bot report flags": `${node} ${report.claude}${report.env}${report.notify}'task'`,
    "unrouted Auto": managed("codex", auto.args),
    "unrouted Ask": managed("codex", ask.args),
  };
}

for (const shell of ["powershell.exe", path.join(process.env.ProgramFiles ?? "C:/Program Files", "PowerShell", "7", "pwsh.exe")]) {
  const name = path.basename(shell);
  test(`${name} passes every worker launch argument unchanged`, { skip: process.platform !== "win32" || (name === "pwsh.exe" && !existsSync(shell)) }, async () => {
    const commands = await workerLaunchCommands();
    const script = `$ProgressPreference = 'SilentlyContinue'
      [Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
      $commands = [Console]::In.ReadToEnd() | ConvertFrom-Json
      $results = foreach ($command in $commands) {
        $tokens = $null; $errors = $null
        $ast = [Management.Automation.Language.Parser]::ParseInput($command, [ref]$tokens, [ref]$errors)
        if ($errors.Count) { throw "Unparsed: $command" }
        $elements = $ast.FindAll({ $args[0] -is [Management.Automation.Language.CommandAst] }, $true)[0].CommandElements | Select-Object -Skip 1
        $sent = @($elements | ForEach-Object {
          if ($_ -is [Management.Automation.Language.CommandParameterAst]) { $_.Extent.Text }
          elseif ($_ -is [Management.Automation.Language.ExpandableStringExpressionAst]) { $ExecutionContext.InvokeCommand.ExpandString($_.Value) }
          else { $_.SafeGetValue() } })
        @{ sent = ConvertTo-Json -Compress -InputObject $sent; received = [string](Invoke-Expression $command) }
      }
      ConvertTo-Json -Compress -InputObject @($results)`;
    const output = execFileSync(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
      input: JSON.stringify(Object.values(commands)), encoding: "utf8", windowsHide: true, timeout: 30_000,
    });
    const results = JSON.parse(output).map(({ sent, received }) => ({ sent: JSON.parse(sent), received: JSON.parse(received) }));
    Object.keys(commands).forEach((label, i) => assert.deepEqual(results[i].received, results[i].sent.slice(ECHO.length), label));
    assert.ok(results[0].received.includes(path.join(BIN, "claude-session.json")));
    const auto = results.at(-2).received;
    assert.deepEqual(auto.slice(0, 6), ["read sibling files and git status", "-c", "approval_policy='never'", "-c", "sandbox_mode='danger-full-access'", "--no-daemon"]);
    assert.doesNotMatch(auto.join(" "), /approvals_reviewer|auto_review|workspace-write|hooks\.PermissionRequest/);
    assert.deepEqual(results.at(-1).received.slice(0, 8), ["explain -a never", "-c", "approval_policy='on-request'", "-c", "approvals_reviewer='user'", "-c", "sandbox_mode='read-only'", "--no-daemon"]);
  });
}

test("codex -c values parse as TOML with no double quote for PowerShell 5.1 to strip", async (t) => {
  const python = ["python3", "python"].find((bin) => spawnSync(bin, ["-c", "import tomllib"], { windowsHide: true }).status === 0);
  if (!python) {
    assert.ok(!process.env.CI, "Python 3.11+ is needed for tomllib");
    return t.skip("no Python with tomllib");
  }
  const { accountLaunch } = await import("../server/account-policy.ts");
  const { CODEX_CREDIT_ID } = await import("../server/codex-credit.ts");
  const { workerReportText } = await import("../server/drivers/terminal-proxy.ts");
  const home = (id) => `${PROFILE}/.orbit/accounts/${id}`;
  const unquote = (text) => text.slice(1, -1).replace(/(['\u2018\u2019\u201a\u201b])\1/g, "$1");
  const notify = /^-c ('.*') $/s.exec(workerReportText("win32", true).notify)[1];
  const args = [...codexSessionArgs(BIN, "win32"), "-c", unquote(notify),
    ...accountLaunch({ id: "b", of: "codex", home: home("b"), generation: 2 }, "codex", [], {}).args,
    ...accountLaunch({ id: CODEX_CREDIT_ID, of: "codex", home: home(CODEX_CREDIT_ID), generation: 2 }, "codex", [], {}, true, "fixture-key").args];
  const values = args.filter((_, i) => args[i - 1] === "-c");
  for (const value of values) assert.doesNotMatch(value, /"/, value);
  const parse = String.raw`import json, sys, tomllib
print(json.dumps([[k, tomllib.loads("v = " + v)["v"]] for k, v in (a.split("=", 1) for a in json.load(sys.stdin))]))`;
  const parsed = Object.fromEntries(JSON.parse(execFileSync(python, ["-c", parse], { input: JSON.stringify(values), encoding: "utf8", windowsHide: true, env: { ...process.env, PYTHONUTF8: "1" } })).map(([key, value], i) => [`${i}:${key}`, value]));
  const [hooks, permission, post, stop, interrupt, state, sessionAuth, ...other] = Object.values(parsed);
  assert.equal(sessionAuth, "");
  assert.ok(values.includes("shell_environment_policy.set.ORBIT_SESSION_AUTH=''"));
  assert.equal(Object.keys(state).length, 5);
  for (const group of [permission, post, stop, interrupt]) assert.equal(group[0].hooks[0].command, hooks[0].hooks[0].command);
  const hook = hooks[0].hooks[0];
  assert.equal(hook.command, `powershell.exe -NoProfile -ExecutionPolicy Bypass -File ${workers.quoteWindows(`${BIN}/orbit-session.ps1`)}`);
  const identity = JSON.stringify({ event_name: "session_start", hooks: [{ async: false, command: hook.command, timeout: 15, type: "command" }], matcher: hooks[0].matcher });
  assert.deepEqual(Object.values(state)[0], { enabled: true, trusted_hash: `sha256:${createHash("sha256").update(identity).digest("hex")}` });
  const [notifyArgv] = other;
  assert.match(notifyArgv[5], /\/\.orbit\/bin\/orbit-msg\.ps1$/);
  assert.deepEqual(other, [
    ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", notifyArgv[5], "--notify", "last-assistant-message"],
    path.join(home("b"), "state"), "chatgpt", "openai",
    path.join(home(CODEX_CREDIT_ID), "state"), "OpenAI credit", "https://api.openai.com/v1", "WINK_OPENAI_CREDIT_KEY", "responses", "openai_credit", ["WINK_OPENAI_CREDIT_KEY"],
  ]);
});

test("PowerShell reads the codex hook path with any apostrophe", { skip: process.platform !== "win32" }, () => {
  const command = /command='''(.*)''',timeout/.exec(codexSessionArgs(BIN, "win32")[1])[1];
  const script = `[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $tokens = $null; $errors = $null
    $ast = [Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(), [ref]$tokens, [ref]$errors)
    if ($errors.Count) { throw 'Unparsed hook command' }
    $ast.EndBlock.Statements[0].PipelineElements[0].CommandElements[-1].Value`;
  const file = execFileSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
    input: command, encoding: "utf8", windowsHide: true, timeout: 10_000,
  });
  assert.equal(file.trim(), `${BIN}/orbit-session.ps1`);
});

test("the terminal test command includes worker account regressions", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.ok(manifest.scripts["test:terminal"].includes("electron/terminal-worker.node-test.mjs"));
});

test("private worker policy requests fail closed and never return an inherited launch", async () => {
  assert.ok(workers, "private worker launch client exists");
  const input = { botId: "bot-1", command: "codex", environment: {} };
  const calls = [];
  const request = async (...args) => { calls.push(args); return Response.json({ launch: launch() }); };
  const result = await workers.resolveWorkerLaunch({ url: "http://fixture", token: "server" }, { token: "host" }, input, request);
  assert.equal(result.account.id, THIRD.id);
  assert.equal(calls[0][1].headers["x-orbit-terminal-host"], "host");
  await assert.rejects(workers.resolveWorkerLaunch({ url: "http://fixture", token: "server" }, { token: "host" }, input, async () => { throw new Error("offline"); }), /offline/);
});

test("the captured-turn resolver and core policy reach the final fake PTY environment", async (t) => {
  assert.ok(policy, "trusted worker policy exists");
  assert.ok(captures, "active-turn account resolver exists");
  const turns = captures.createWorkerTurns();
  turns.capture("bot-1", "thread", { instanceId: THIRD.id, driverKind: "codex", account: { ...THIRD, of: "codex", home: HOME } });
  const usageCalls = [];
  const usage = async (...args) => { usageCalls.push(args); return { line: "Captured usage." }; };
  const prepare = policy.createWorkerLaunch({ enabled: () => true, resolveWorkerTurn: turns.resolveWorkerTurn,
    bases: () => ({ codex: { driver: "codex" } }), available: () => true, usage });
  const f = fixture(prepare, { platform: "win32", env: { CODEX_HOME: "profile-home", OpenAI_Api_Key: "profile-key", BASH_ENV: "profile" } });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "worker", command: "codex --model fixture 'task'" });
  assert.equal(f.children[0].options.env.CODEX_HOME, HOME);
  assert.equal(f.children[0].options.env.OpenAI_Api_Key, undefined);
  assert.equal(f.children[0].options.env.BASH_ENV, undefined);
  assert.ok(f.children[0].args.includes("-NoProfile"));
  assert.match(f.children[0].writes[0], /'--no-daemon'/);
  assert.deepEqual(usageCalls[0][1], { ...THIRD, name: "Codex" });
  assert.equal(pane.line, "Captured usage.");
  assert.equal((await f.host.livePanesForAccount(THIRD.id)).count, 1);
});

for (const platform of ["linux", "win32"]) {
  test(`default Claude config stays unset in the final fake PTY on ${platform}`, async (t) => {
    const inherited = process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CLAUDE_CONFIG_DIR;
    t.after(() => {
      if (inherited === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = inherited;
    });
    const turns = captures.createWorkerTurns();
    turns.capture("bot-1", "thread", { instanceId: "claude", driverKind: "claudeAgent" });
    const usageCalls = [];
    const usage = async (...args) => { usageCalls.push(args); return {}; };
    const prepare = policy.createWorkerLaunch({ enabled: () => true, resolveWorkerTurn: turns.resolveWorkerTurn,
      bases: () => ({ claude: { driver: "claudeAgent" } }), available: () => true, usage });
    const f = fixture(prepare, { platform });
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { label: "worker", command: "claude 'task'" });
    assert.equal(f.children[0].options.env.CLAUDE_CONFIG_DIR, undefined);
    assert.deepEqual(usageCalls[0][1], { id: "claude", generation: 0, name: "Claude" });
    assert.deepEqual(await f.host.livePanesForAccount("claude"), { count: 1, unknown: 0, generations: { "0": 1 } });
  });
}

test("another chat can read a pane but cannot write or close it", async (t) => {
  const turns = captures.createWorkerTurns();
  const { createPaneOwners } = await import("../server/pane-owners.ts");
  const panes = createPaneOwners({
    caller: threadId => ({ botId: "bot-1", threadId }),
    room: id => id,
    resolve: turns.resolveWorkerTurn,
  });
  for (const id of ["private", "room"]) turns.capture("bot-1", id, { instanceId: id, driverKind: "codex" });
  const { host, children } = fixture(async input => input.mode === "pane" ? { threadId: panes.claim(input) } : null);
  t.after(() => host.dispose());
  const pane = await host.openForBot("bot-1", { caller: "room" });
  const input = { ...pane, sessionId: pane.sessionId.slice(0, 12), text: "check", caller: "private" };
  assert.equal(host.readBot("bot-1", { sessionId: input.sessionId }).sessionId, pane.sessionId);
  await assert.rejects(host.sendBot("bot-1", input), /only read/);
  await assert.rejects(host.closeForBot("bot-1", input.sessionId, false, "private"), /only read/);
  assert.equal(children[0].writes.length, 0);
  panes.settled("room");
  await host.sendBot("bot-1", input);
  assert.deepEqual(children[0].writes, ["check"]);
});
