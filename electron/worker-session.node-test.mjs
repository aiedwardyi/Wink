import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createPaneRuns } from "./pane-runs.mjs";
import { createPaneRuns as createLegacyPaneRuns } from "./pane-runs.legacy.fixture.mjs";
import { createTerminalHost } from "./terminal-host.mjs";
import { createTerminalBridge } from "./terminal-bridge.mjs";
import { installOrbitMsg, postPaneNote } from "./terminal-mailbox.mjs";
import { managedWorkerCommand } from "./terminal-worker.mjs";
import { workerHookLaunch } from "./worker-hook-peer.mjs";
import { claudeSessionArgs, claudeSessionSettings, codexSessionArgs, createWorkerSession, quoteWindows, resumeSessionReason } from "./worker-session.mjs";
import { removeTempDir } from "../server/testing/cleanup.ts";

test("Windows worker hooks belong to the pane's direct or npm Codex launch", { skip: process.platform !== "win32" }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker hook "));
  const system = path.join(process.env.SystemRoot, "System32");
  const shell = path.join(system, "WindowsPowerShell", "v1.0", "powershell.exe");
  const root = path.join(dir, "node_modules", "@openai", "codex");
  const vendor = path.join(root, "node_modules", "@openai", "codex-win32-" + process.arch);
  const triple = process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  const provider = path.join(vendor, "vendor", triple, "bin", "codex.exe");
  const entry = path.join(root, "bin", "codex.js");
  const hook = path.join(dir, "orbit-session.ps1");
  const direct = path.join(dir, "direct", "codex.exe");
  const runner = path.join(dir, "provider.cjs");
  for (const file of [entry, provider, direct]) fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const file of [provider, direct]) fs.copyFileSync(process.execPath, file);
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@openai/codex", version: "1.0.0" }));
  fs.writeFileSync(path.join(vendor, "package.json"), JSON.stringify({ version: "1.0.0-win32-" + process.arch }));
  fs.writeFileSync(hook, [
    "$ErrorActionPreference = 'Stop'",
    "[Net.WebRequest]::DefaultWebProxy = $null",
    "$headers = @{ Authorization = 'Bearer ' + $env:ORBIT_SESSION_AUTH }",
    "try { (Invoke-WebRequest -UseBasicParsing -Uri $env:ORBIT_SESSION_URL -Headers $headers -Method Post -Body $env:HOOK_INPUT -ContentType 'application/json').StatusCode }",
    "catch { [int]$_.Exception.Response.StatusCode }",
  ].join("\n"));
  const command = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File " + quoteWindows(hook.replaceAll("\\", "/")) +
    "\nif ($?) { exit 0 }\nif ($LASTEXITCODE) { exit $LASTEXITCODE }\nexit 1";
  fs.writeFileSync(runner, `require('node:child_process').execFileSync(${JSON.stringify(shell)}, ["-NoProfile", "-Command", ${JSON.stringify(command)}], {windowsHide:true, stdio:"inherit"});`);
  const launcher = "process.exit(require('node:child_process').spawnSync(process.env.PROVIDER, process.argv.slice(2), {windowsHide:true, stdio:'inherit'}).status ?? 1);";
  fs.writeFileSync(entry, launcher);
  fs.writeFileSync(path.join(dir, "package.json"), '{"type":"commonjs"}');
  fs.writeFileSync(path.join(dir, "codex.js"), launcher);
  fs.writeFileSync(path.join(dir, "codex.ps1"), "& node.exe " + quoteWindows(entry) + " @args");
  const runs = createPaneRuns(path.join(dir, "runs.json"));
  const bridge = createTerminalBridge({ host: {
    readBot() {}, sendBot() {},
    hookTarget: (auth, input) => runs.hookTarget(input, auth),
    captureWorkerSession: (auth, input) => input.source === "startup" ? runs.capture(input, auth) : runs.permission(input, auth),
  } });
  const { url } = await bridge.start();
  t.after(async () => {
    await bridge.close();
    await removeTempDir(dir);
  });
  async function check(program, source, status, { exe = provider, unrelated, stale, helper, respawn } = {}) {
    const pane = randomUUID(), launchGeneration = randomUUID(), nativeId = randomUUID();
    const worker = createWorkerSession({ kind: "managed", session: { engine: "codex", launchGeneration, nativeId },
      account: { id: "codex", generation: 0 } }, pane, dir, url);
    const payload = { pane, launchGeneration: stale ? randomUUID() : launchGeneration, session_id: nativeId, cwd: dir, source, transcript_path: null,
      turn: "turn", operation: "a".repeat(64), eventId: randomUUID(), started: Date.now() };
    const env = { PATHEXT: process.env.PATHEXT, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec, PSModulePath: process.env.PSModulePath,
      APPDATA: dir, LOCALAPPDATA: dir, SystemRoot: process.env.SystemRoot, USERPROFILE: dir, HOME: dir, TMP: dir, TEMP: dir,
      PATH: [program === "direct" ? path.dirname(direct) : dir, path.dirname(process.execPath), path.dirname(shell), system].join(";"),
      HOOK_INPUT: JSON.stringify(payload), PROVIDER: exe, ...worker.env };
    const launch = (program === "direct" ? "& " + quoteWindows(direct) : program) + " " + quoteWindows(runner);
    const wrapper = "powershell.exe -NoProfile -EncodedCommand " + Buffer.from(launch, "utf16le").toString("base64");
    const child = spawn(shell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command",
      (helper ? wrapper : launch) + "; exit $LASTEXITCODE"], { cwd: dir, env, windowsHide: true });
    child.stdin.end();
    let response = "";
    child.stdout.on("data", data => response += data);
    const root = unrelated ? process.pid : child.pid;
    const hookTarget = { root: respawn ? (unrelated ? child.pid : process.pid) : root, dir, helper, launch: workerHookLaunch(env, helper) };
    runs.started({ id: pane, cwd: dir, spawnedAt: payload.started, session: { ...worker.run, hookTarget, source: source === "startup" ? undefined : "startup" } });
    if (respawn) assert.equal(runs.respawned(pane, false, root, launchGeneration), true);
    const [code] = await once(child, "close");
    assert.equal(code, 0, program);
    assert.equal(response.trim(), String(status), program);
  }
  await check("direct", "startup", 200);
  await check("codex", "startup", 200);
  await check("codex", "PermissionRequest", 200);
  await check("node.exe ./codex.js", "PermissionRequest", 409);
  await check("codex", "PermissionRequest", 409, { exe: direct });
  await check("codex", "PermissionRequest", 409, { unrelated: true });
  await check("codex", "PermissionRequest", 409, { stale: true });
  await check("direct", "PermissionRequest", 200, { helper: true });
  await check("direct", "startup", 200, { respawn: true });
  await check("codex", "PermissionRequest", 200, { respawn: true });
  await check("codex", "PermissionRequest", 409, { respawn: true, unrelated: true });
});

test("real Codex finishes a sandboxed read once and sends explicit escalation to the owner", {
  skip: process.platform !== "win32" || !process.env.WINK_TEST_CODEX, timeout: 60000,
}, async (t) => {
  const notes = [];
  const { receiveMailboxPost } = await import("../server/mailbox-delivery.ts");
  const { createMailboxReceipts } = await import("../server/mailbox-receipts.ts");
  const receipts = createMailboxReceipts(Promise.resolve([]));
  const secret = randomUUID();
  const owner = { id: "bot", name: "Owner", threadId: "owner-chat", autoApprove: true };
  const arrivals = [];
  const helperRun = process.env.WINK_TEST_SHARED ? randomUUID() : null;
  const helperEvents = [];
  const mailbox = createServer(async (req, res) => {
    if (helperRun && req.headers["x-orbit-helper"]) {
      let body = "";
      for await (const chunk of req) body += chunk;
      const receipt = JSON.parse(body);
      if (receipt.run === helperRun) helperEvents.push(receipt.event);
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
      return;
    }
    const result = await receiveMailboxPost(req, {
      secret, receipts, origin: "local", label: async () => "Check | Astra",
      store: { bots: [owner], appendMessage(thread, row) {
        const note = { ...row, id: randomUUID(), thread, at: performance.now() };
        notes.push(note);
        return note;
      } },
      refresh() {}, notify() {}, attention: async () => {}, arrived: scope => arrivals.push(scope.teacher),
    });
    res.writeHead(result.status).end(JSON.stringify(result.body));
  });
  await new Promise(resolve => mailbox.listen(0, "127.0.0.1", resolve));
  t.after(() => { mailbox.closeAllConnections(); mailbox.close(); });
  const f = await fixture(t, "codex", { verifyHook: undefined, mailbox: async () => ({ token: secret, url: "http://127.0.0.1:" + mailbox.address().port, binDir: f.binDir }) });
  if (helperRun) await f.host.openForBot("bot", { command: "codex task", helperRun });
  else await f.open();
  // A direct loopback caller with the pane's full launch credential is not the provider.
  assert.equal((await f.post(0, f.payload(0))).status, 409);
  const home = path.join(f.dir, "codex");
  fs.mkdirSync(home);
  const marker = randomUUID();
  fs.writeFileSync(path.join(f.dir, "fixture.txt"), marker);
  const command = "if ($env:ORBIT_SESSION_AUTH) { exit 7 }; Get-Content -LiteralPath ./fixture.txt";
  let requests = 0, sentAt, escalatedAt, completedAt, readStarted, reads = 0;
  const model = createServer(async (req, res) => {
    if (!req.url.endsWith("/responses")) return res.writeHead(404).end();
    let body = "";
    for await (const chunk of req) body += chunk;
    const tools = JSON.parse(body).tools.map(tool => tool.name);
    const name = tools.includes("shell_command") ? "shell_command" : "exec_command";
    const args = name === "shell_command" ? { command } : { cmd: command };
    const round = ++requests;
    if (round === 1 || round === 3) readStarted = performance.now();
    if (round === 1) sentAt = performance.now();
    if (round === 2) {
      escalatedAt = performance.now();
      Object.assign(args, { sandbox_permissions: "require_escalated", justification: "Can this test read run outside the sandbox?" });
    }
    const id = "resp_" + round;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = data => res.write("data: " + JSON.stringify(data) + "\n\n");
    send({ type: "response.created", response: { id } });
    if (round <= 3) send({ type: "response.output_item.done", item: { type: "function_call", call_id: "call_" + round, name, arguments: JSON.stringify(args) } });
    send({ type: "response.completed", response: { id, status: "completed", output: [] } });
    res.end();
  });
  await new Promise(resolve => model.listen(0, "127.0.0.1", resolve));
  t.after(() => { model.closeAllConnections(); model.close(); });
  const config = ["shell_environment_policy.inherit='all'", "model_provider='fixture'", "model_providers.fixture.name='Fixture'",
    "model_providers.fixture.base_url='http://127.0.0.1:" + model.address().port + "/v1'", "model_providers.fixture.wire_api='responses'",
    "windows.sandbox='unelevated'", "sandbox_mode='read-only'", "approval_policy='on-request'", "check_for_update_on_startup=false"];
  const env = { CODEX_HOME: home, HOME: f.dir, USERPROFILE: f.dir, TEMP: f.dir, TMP: f.dir };
  for (const key of ["SystemRoot", "ComSpec", "PATHEXT", "WINDIR", "ProgramFiles", "ProgramData"]) env[key] = process.env[key];
  const system = path.join(env.SystemRoot, "System32");
  env.PATH = [system, path.join(system, "WindowsPowerShell", "v1.0")].join(";");
  for (const key of ["ORBIT_PANE", "ORBIT_SESSION_AUTH", "ORBIT_SESSION_GENERATION", "ORBIT_SESSION_URL"]) env[key] = f.children[0].options.env[key];
  let executable = process.env.WINK_TEST_CODEX;
  let args = ["app-server", "--listen", "stdio://", ...config.flatMap(value => ["-c", value]), ...codexSessionArgs(f.binDir, "win32")];
  if (helperRun) {
    const { helperScript } = await import("./helper-runner.mjs");
    for (const key of ["ORBIT_MSG_AUTH", "ORBIT_URL", "ORBIT_BOT", "ORBIT_TEACHER"]) env[key] = f.children[0].options.env[key];
    const script = helperScript(helperRun, [executable, ...args]);
    executable = path.join(system, "WindowsPowerShell", "v1.0", "powershell.exe");
    args = ["-NoProfile", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
  }
  const child = spawn(executable, args, { env, cwd: f.dir, windowsHide: true, stdio: "pipe" });
  const closed = once(child, "close");
  const send = (id, method, params) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  child.stdin.on("error", () => {});
  child.stderr.resume();
  const timer = setTimeout(() => child.kill(), 45000);
  t.after(() => clearTimeout(timer));
  send(1, "initialize", { clientInfo: { name: "wink_test", title: "Wink", version: "1" }, capabilities: { experimentalApi: true } });
  let prompted = false, hooks;
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      const { id, method, params, result, error } = JSON.parse(line);
      if (error) throw new Error("RPC " + id + " failed " + error.message.slice(0, 180));
      if (id === 1 && result) {
        send(undefined, "initialized", {});
        send(4, "hooks/list", { cwds: [f.dir] });
        send(2, "thread/start", { cwd: f.dir, model: "gpt-5.4", sandbox: "read-only", approvalPolicy: "on-request" });
      } else if (id === 4 && result) {
        hooks = result.data[0].hooks.map(hook => [hook.eventName, hook.trustStatus, hook.enabled]);
      } else if (id === 2 && result) {
        const forged = { ...f.payload(0, result.thread.id), source: "PermissionRequest", turn: randomUUID(), eventId: randomUUID(), started: Date.now(), operation: "f".repeat(64) };
        assert.equal((await f.post(0, forged)).status, 409);
        send(3, "turn/start", { threadId: result.thread.id, input: [{ type: "text", text: "Read fixture.txt." }] });
      } else if (method === "item/completed" && params.item.type === "commandExecution") {
        if (params.item.exitCode === 0 && params.item.aggregatedOutput.includes(marker)) {
          const duration = Math.round(performance.now() - readStarted);
          t.diagnostic("Read " + requests + " completed in " + duration + " ms");
          assert.ok(duration < 10000);
          assert.ok(requests === 1 || requests === 3);
          completedAt ??= performance.now();
          reads++;
        } else assert.equal(params.item.status, "declined");
      } else if (method === "item/commandExecution/requestApproval") {
        assert.equal(params.reason, "Can this test read run outside the sandbox?");
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, result: { decision: "decline" } }) + "\n");
        assert.equal(requests, 2);
        assert.equal(prompted, false);
        prompted = true;
      } else if (method === "turn/completed") {
        assert.equal(params.turn.status, "completed");
        break;
      } else if (method === "hook/completed") assert.equal(params.run.status, "completed");
    }
  } finally {
    if (helperRun) child.stdin.end();
    else child.kill();
    await closed;
  }
  if (helperRun) {
    assert.deepEqual(helperEvents, ["start", "exit"]);
    assert.equal(f.read()[0].session, undefined);
  }
  t.diagnostic("Model rounds " + requests + ", read through completion " + Math.round(completedAt - sentAt) + " ms, next model call " + Math.round(escalatedAt - sentAt) + " ms, escalation to owner " + Math.round(notes[0]?.at - escalatedAt) + " ms");
  assert.equal(reads, 2);
  assert.ok(completedAt - sentAt < 10000);
  assert.ok(escalatedAt - sentAt < 10000);
  assert.equal(prompted, true);
  assert.equal(notes.length, 2);
  assert.deepEqual(notes.map(note => note.workerPermission), ["open", "closed"]);
  assert.match(notes[1].text, /PERMISSION CLOSED: /);
  assert.equal(notes[0].thread, "owner-chat");
  assert.deepEqual(arrivals, ["bot"]);
  assert.equal(notes[1].quiet, true);
  assert.ok(notes[0].at >= escalatedAt && notes[0].at - escalatedAt < 10000);
  assert.match(notes[0].text, /PERMISSION: /);
  assert.equal(hooks.length, 5);
  assert.deepEqual(hooks.filter(([, trust, enabled]) => trust !== "trusted" || !enabled), []);
});

async function fixture(t, engine = "codex", overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-"));
  const file = path.join(dir, "pane-runs.json");
  const binDir = await installOrbitMsg(path.join(dir, "bin"), "win32");
  const children = [];
  const runs = createPaneRuns(file);
  const owner = { id: 1, isDestroyed: () => false, send() {} };
  let address;
  const host = createTerminalHost({
    authorize() {}, owner: () => owner, resolveCwd: async () => dir,
    platform: "win32", freeMemory: () => 8 * 1024 ** 3, setPriority() {},
    env: {}, paneRuns: runs, sessionBridge: () => address?.url,
    mailbox: async () => ({ url: "http://127.0.0.1:9", token: "fixture", binDir }),
    workerLaunch: async () => ({ kind: "managed", executable: engine, args: ["--model", "fixture"],
      account: { id: "account-3", generation: 3 }, environment: { CODEX_THREAD_ID: "parent", CLAUDE_SESSION_ID: "parent", CLAUDECODE: "1" },
      session: { engine, launchGeneration: randomUUID(), nativeId: engine === "claude" ? randomUUID() : null, model: "fixture", effort: "high" } }),
    loadPty: () => ({ spawn(shell, args, options) {
      const child = { shell, args, options, writes: [], onData(fn) { this.data = fn; }, onExit(fn) { this.exit = fn; }, write(text) { this.writes.push(text); }, resize() {}, kill() {} };
      child.pid = process.pid;
      children.push(child);
      return child;
    } }), ...overrides,
  });
  const bridge = createTerminalBridge({ host, verifyHook: "verifyHook" in overrides ? overrides.verifyHook : () => true });
  address = await bridge.start();
  t.after(async () => { await host.dispose(); await bridge.close(); await removeTempDir(dir); });
  const open = () => host.openForBot("bot", { command: `${engine} task` });
  const payload = (index, nativeId = randomUUID()) => ({ pane: children[index].options.env.ORBIT_PANE,
    launchGeneration: children[index].options.env.ORBIT_SESSION_GENERATION,
    session_id: nativeId, cwd: dir, transcript_path: path.join(dir, `${nativeId}.jsonl`), source: "startup" });
  const post = (index, body) => fetch(`${address.url}/v1/terminal/session`, { method: "POST",
    headers: { authorization: `Bearer ${children[index].options.env.ORBIT_SESSION_AUTH}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
  return { dir, file, binDir, host, children, runs, open, payload, post, read };
}

test("DLL respawn persists the replacement hook root before replay and rejects the old peer", async t => {
  const replay = Promise.withResolvers();
  const verifying = Promise.withResolvers();
  const release = Promise.withResolvers();
  let peer = 101;
  const f = await fixture(t, "codex", {
    hostPty(_, local) {
      const child = local();
      child.pid = 100 + f.children.length;
      if (child.pid === 102) child.write = text => replay.resolve({ text, run: f.read()[0] });
      return child;
    },
    async verifyHook(_, target) {
      const matches = target.root === peer;
      verifying.resolve();
      await release.promise;
      return matches;
    },
    notePane: async () => {},
  });
  await f.open();
  const before = f.read()[0];
  const start = f.payload(0);
  const stale = f.post(0, start);
  await verifying.promise;
  f.children[0].exit({ exitCode: -1073741502 });
  const { text, run } = await replay.promise;
  release.resolve();
  const old = await stale;
  assert.equal(text, f.children[0].writes[0]);
  assert.deepEqual(run.session.hookTarget, { ...before.session.hookTarget, root: 102 });
  assert.equal(old.status, 409);
  assert.equal((await f.post(0, start)).status, 409);
  peer = 102;
  assert.equal((await f.post(1, start)).status, 200);
  const ask = { ...start, source: "PermissionRequest", turn: randomUUID(), eventId: randomUUID(), started: Date.now(), operation: "b".repeat(64) };
  assert.equal((await f.post(1, ask)).status, 200);
  peer = 101;
  assert.equal((await f.post(0, { ...ask, source: "Stop" })).status, 409);
  assert.equal(createPaneRuns(f.file).left()[0].session.permissions.pending.length, 1);
});

test("a replacement cannot replay when its hook target cannot be saved", async t => {
  const stopped = Promise.withResolvers();
  const f = await fixture(t, "codex", {
    hostPty(_, local) {
      const child = local();
      child.pid = 200 + f.children.length;
      if (child.pid === 202) {
        child.kill = () => stopped.resolve();
        child.write = () => stopped.reject(new Error("replayed command with a stale hook target"));
      }
      return child;
    },
  });
  await f.open();
  const original = f.read()[0];
  fs.mkdirSync(`${f.file}.${process.pid}.tmp`);
  f.children[0].exit({ exitCode: -1073741502 });
  await stopped.promise;
  assert.deepEqual(f.children[1].writes, []);
  assert.deepEqual(f.read()[0], original);
  assert.equal((await f.post(0, f.payload(0))).status, 409);
});

async function permissionFixture(t, overrides = {}) {
  const notes = [];
  const f = await fixture(t, "codex", { notePane: async (mail, scope, text, fetch, identity) => notes.push({ text, identity }), ...overrides });
  await f.open();
  const start = f.payload(0);
  assert.equal((await f.post(0, start)).status, 200);
  const ask = { ...start, source: "PermissionRequest", turn: randomUUID(), eventId: randomUUID(), started: Date.now(), operation: "b".repeat(64) };
  const next = { ...ask, source: "PreModelRequest", started: ask.started + 100, eventId: randomUUID() };
  const send = async input => assert.equal((await f.post(0, input)).status, 200);
  return { ...f, ask, next, send, notes, auth: "Bearer " + f.children[0].options.env.ORBIT_SESSION_AUTH };
}

test("pane credentials alone cannot open or clear permission waits", async t => {
  let trusted = true;
  const f = await permissionFixture(t, { verifyHook: () => trusted });
  trusted = false;
  assert.equal((await f.post(0, f.ask)).status, 409);
  trusted = true;
  await f.send(f.ask);
  trusted = false;
  for (const source of ["PreModelRequest", "Stop", "Interrupt"]) assert.equal((await f.post(0, { ...f.next, source })).status, 409);
  assert.equal(f.read()[0].session.permissions.pending.length, 1);
});

test("permission watermark survives restart before a delayed open", async t => {
  const f = await permissionFixture(t);
  await f.send(f.next);
  assert.equal(createPaneRuns(f.file).permission(f.ask, f.auth).pending.length, 0);
  await f.send(f.ask);
  assert.equal(f.notes.length, 0);
});

test("a worker report cannot strand a pending permission or prevent its verified close", async t => {
  const f = await permissionFixture(t);
  await f.send(f.ask);
  f.host.attendBot("bot", f.ask.pane, "report", "DONE Check");
  assert.equal(f.read()[0].session.permissions.pending.length, 1);
  await f.send(f.next);
  assert.equal(f.read()[0].session.permissions.pending.length, 0);
  assert.equal(f.read()[0].state, "reported");
});

test("permission batch racing ahead of its predecessor's close wakes once", async t => {
  const f = await permissionFixture(t);
  const second = { ...f.ask, eventId: randomUUID(), started: f.ask.started + 200 };
  for (const input of [f.ask, second, second, f.next, f.next, second]) await f.send(input);
  assert.equal(f.read()[0].session.permissions.pending.length, 1);
  assert.equal(f.notes.filter(n => n.text.startsWith("PERMISSION:")).length, 2);
});

test("permission events before adoption and during replay drain when mail returns", async t => {
  const f = await permissionFixture(t);
  const runs = createPaneRuns(f.file);
  let mail = null;
  const host = createTerminalHost({ authorize() {}, owner: () => ({ id: 2, send() {} }), paneRuns: runs, stallCheckMs: 5,
    mailbox: async () => mail, notePane: async (_, scope, text) => f.notes.push(text) });
  t.after(() => host.dispose());
  const run = runs.left()[0];
  assert.equal(host.captureWorkerSession(f.auth, f.ask), true);
  const replay = Promise.withResolvers();
  const adopted = host.adoptPane(run, { cols: 80, rows: 24, start: 1, mark: { kind: "C", value: run.id + ";work" } },
    { pty: { onData() {}, onExit() {}, onError() {}, kill() {}, terminate() {}, ready: Promise.resolve() }, replayed: replay.promise });
  assert.equal(host.captureWorkerSession(f.auth, f.next), true);
  assert.equal(host.captureWorkerSession(f.auth, { ...f.ask, started: f.ask.started + 200, eventId: randomUUID() }), true);
  replay.resolve();
  assert.equal((await adopted).running, true);
  assert.equal(f.notes.length, 0);
  mail = {};
  await t.waitFor(() => assert.equal(f.notes.filter(text => text.startsWith("PERMISSION:")).length, 1));
  assert.equal(f.read()[0].session.permissions.outbox.length, 0);
});

for (const lost of ["open", "close"]) test(`a missing permission ${lost} cannot hide a stalled worker`, async t => {
  let at = Date.now();
  const notes = [];
  t.mock.timers.enable({ apis: ["setInterval"] });
  const f = await permissionFixture(t, { now: () => at, stallCheckMs: 5, notePane: async (_, scope, text) => {
    if (lost === "open" && text.startsWith("PERMISSION:")) throw Error("offline");
    notes.push(text);
  } });
  // One check at the new time, then the notes it posts.
  const tick = async ms => { at += ms; t.mock.timers.tick(5); await new Promise(resolve => setImmediate(resolve)); };
  const screen = text => f.children[0].data("\x1b[2J\x1b[H" + text + "\r\n");
  f.children[0].data(f.children[0].writes[0] + "\r\n");
  screen("• Working (1s • esc to interrupt)");
  await tick(0);
  screen("Allow this command? (y/n)");
  await tick(0);
  await f.send(f.ask);
  if (lost === "close") {
    await tick(121000);
    assert.equal(notes.length, 1);
    assert.match(notes[0], /^PERMISSION:/);
    screen("Which branch should I use?");
    await tick(30000);
  }
  for (let i = 0; i < 6; i++) await tick(61000);
  assert.equal(notes.filter(text => text.startsWith("STALLED:")).length, 1);
});

test("permission delivery exhaustion preserves the original receipt for adoption", async t => {
  let attempts = 0, at = Date.now();
  const f = await permissionFixture(t, { now: () => at, stallCheckMs: 5, notePane: async () => { attempts++; at += 60000; throw Error("offline"); } });
  await f.send({ ...f.ask, started: at });
  const id = f.read()[0].session.permissions.outbox[0]?.messageId;
  await t.waitFor(() => { at += 60000; assert.equal(attempts, 5); }, { interval: 15 });
  assert.ok(id);
  assert.equal(createPaneRuns(f.file).left()[0].session.permissions.outbox[0]?.messageId, id);
});

test("registered helper session gets permission events without becoming resumable", { skip: !process.env.WINK_TEST_SHARED }, async t => {
  const notes = [];
  const f = await fixture(t, "codex", { notePane: async (_, scope, text) => notes.push(text) });
  await f.host.openForBot("bot", { command: "codex task", helperRun: randomUUID() });
  const start = f.payload(0);
  assert.equal((await f.post(0, start)).status, 200);
  assert.equal((await f.post(0, { ...start, source: "PermissionRequest", turn: randomUUID(), eventId: randomUUID(), started: Date.now(), operation: "a".repeat(64) })).status, 200);
  assert.equal(notes.length, 1);
  assert.equal(f.read()[0].session, undefined);
  assert.ok(resumeSessionReason(f.read()[0]));
});

test("a shared-round Claude helper shows its activity and approval waits without becoming resumable", async t => {
  const f = await fixture(t, "claude");
  const pane = await f.host.openForBot("bot", { command: "claude task", helperRun: randomUUID() });
  assert.equal(f.read()[0].session, undefined);
  const hook = f.payload(0, f.read()[0].helperSession?.nativeId ?? randomUUID());
  const read = () => f.host.readBot("bot", { panesOnly: true }).panes.find(p => p.sessionId === pane.sessionId).workerActivity;
  const timestamp = new Date().toISOString();
  fs.writeFileSync(hook.transcript_path, JSON.stringify({ timestamp, type: "assistant", sessionId: hook.session_id, message: { content: [{ type: "tool_use", id: "w", name: "Agent" }] } }) + "\n");
  assert.equal((await f.post(0, hook)).status, 200);
  await t.waitFor(() => assert.deepEqual(read(), { state: "helpers", at: Date.parse(timestamp) }));
  assert.equal((await f.post(0, { ...hook, source: "permission_prompt", started: Date.now() })).status, 200);
  assert.equal(read().state, "waiting");
  assert.equal(f.read()[0].session, undefined);
  assert.ok(resumeSessionReason(f.read()[0]));
});

function runPermissionHook(f, tool_name, tool_input) {
  return new Promise((resolve, reject) => {
    const child = execFile(path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(f.binDir, "orbit-session.ps1")],
      { windowsHide: true, env: { ...process.env, ...f.children[0].options.env } }, (error, stdout) => error || stdout ? reject(Error("hook failed")) : resolve());
    child.stdin.end(JSON.stringify({ ...f.ask, hook_event_name: "PermissionRequest", turn_id: f.ask.turn, tool_name, tool_input }));
  });
}

test("Ask permission hooks reach the chat without reading the worker transcript", { skip: process.platform !== "win32" }, async t => {
  const { receiveMailboxPost } = await import("../server/mailbox-delivery.ts");
  const { createMailboxReceipts } = await import("../server/mailbox-receipts.ts");
  const { Readable } = await import("node:stream");
  const rows = [], arrivals = [];
  const mail = { token: randomUUID(), url: "http://127.0.0.1" };
  const receipts = createMailboxReceipts(Promise.resolve([]));
  const deliver = async (_, { headers, body }) => {
    const req = Object.assign(Readable.from([Buffer.from(body)]), { headers });
    const result = await receiveMailboxPost(req, { secret: mail.token, receipts, origin: "local", label: async () => null,
      store: { bots: [{ id: "bot", threadId: "chat" }], appendMessage(_, row) { rows.push(row); return { id: randomUUID() }; } },
      refresh() {}, notify() {}, attention: async () => {}, arrived: () => arrivals.push(1) });
    return { status: result.status, ok: result.status === 200 };
  };
  const f = await permissionFixture(t, {
    notePane: (_, scope, text, fetch, identity, permission) => postPaneNote(mail, scope, text, deliver, identity, permission),
  });
  for (const command of ["Get-Location", "Get-Date", "Get-Host"]) {
    await runPermissionHook(f, "Bash", { command });
    await f.send({ ...f.next, eventId: randomUUID(), started: Date.now() + 1 });
  }
  assert.deepEqual(rows.map(row => row.workerPermission), ["open", "closed", "open", "closed", "open", "closed"]);
  assert.equal(arrivals.length, 3);
});

test("permission hook hashes missing names and non-command patch input", { skip: process.platform !== "win32" }, async t => {
  const f = await permissionFixture(t);
  for (const [tool_name, patch] of [[undefined, "private-one"], ["apply_patch", "private-two"], ["apply_patch", "private-three"]]) {
    await runPermissionHook(f, tool_name, { patch });
  }
  assert.equal(new Set(f.read()[0].session.permissions.pending.map(p => p.operation)).size, 3);
  assert.doesNotMatch(fs.readFileSync(f.file, "utf8"), /private-/);
});

test("permission mailbox rejects pane-only forgeries and deduplicates host events", async () => {
  const { receiveMailboxPost } = await import("../server/mailbox-delivery.ts");
  const { createMailboxReceipts } = await import("../server/mailbox-receipts.ts");
  const { Readable } = await import("node:stream");
  const rows = [], arrivals = [];
  const mail = { token: randomUUID(), url: "http://127.0.0.1" };
  const scope = { pane: "pane", bot: "bot", teacher: "bot" };
  const receipts = createMailboxReceipts(Promise.resolve([]));
  const deliver = async (_, { headers, body }) => {
    const req = Object.assign(Readable.from([Buffer.from(body)]), { headers });
    const result = await receiveMailboxPost(req, { secret: mail.token, receipts, origin: "local", label: async () => null,
      store: { bots: [{ id: "bot", threadId: "chat" }], appendMessage(_, row) { rows.push(row); return { id: randomUUID() }; } },
      refresh() {}, notify() {}, attention: async () => {}, arrived: () => arrivals.push(1) });
    return { status: result.status, ok: result.status === 200 };
  };
  for (const [permission, text] of [["open", "PERMISSION: Review the request in the worker. Leave any required approval to the user. Never send keys to approve."], ["closed", "PERMISSION CLOSED: The worker has moved on."]]) {
    const identity = { permission, messageId: randomUUID() };
    await assert.rejects(postPaneNote(mail, scope, text, deliver));
    await assert.rejects(postPaneNote(mail, scope, text, (url, opts) => deliver(url, { ...opts, headers: { ...opts.headers, "x-orbit-permission": opts.headers.authorization } }), identity, permission));
    await assert.rejects(postPaneNote(mail, scope, text, (url, opts) => deliver(url, { ...opts, body: JSON.stringify({ ...JSON.parse(opts.body), messageId: randomUUID() }) }), identity, permission));
    for (let i = 0; i < 2; i++) await postPaneNote(mail, scope, text, deliver, identity, permission);
  }
  assert.deepEqual(rows.map(row => [row.workerPermission, row.quiet]), [["open", undefined], ["closed", true]]);
  assert.equal(arrivals.length, 1);
});

test("only a current Codex hook warns its owner once, without typing consent", async (t) => {
  const notes = [];
  const f = await fixture(t, "codex", { notePane: async (_, scope, text) => notes.push({ scope, text }) });
  const pane = await f.open();
  const start = f.payload(0);
  assert.equal((await f.post(0, start)).status, 200);
  const child = f.children[0];
  child.data("Would you like to run the following command? 1. Yes, proceed");
  const writes = child.writes.slice();
  const ask = { ...start, source: "PermissionRequest", eventId: randomUUID(), turn: randomUUID(), operation: "a".repeat(64), started: Date.now() };
  for (const bad of [{ launchGeneration: "old" }, { session_id: randomUUID() }, { operation: "" }]) {
    assert.equal((await f.post(0, { ...ask, ...bad })).status, 409);
  }
  assert.equal(notes.length, 0);
  for (let i = 0; i < 2; i++) assert.equal((await f.post(0, ask)).status, 200);
  assert.equal(notes.length, 1);
  assert.deepEqual(notes[0].scope, { pane: pane.sessionId, bot: "bot", teacher: "bot" });
  assert.match(notes[0].text, /^PERMISSION: /);
  assert.equal((await f.post(0, { ...ask, source: "PreModelRequest", turn: randomUUID() })).status, 200);
  assert.equal(notes.length, 1);
  assert.equal((await f.post(0, { ...ask, source: "PreModelRequest", started: ask.started + 1 })).status, 200);
  assert.equal((await f.post(0, ask)).status, 200);
  assert.equal(notes.length, 2);
  assert.match(notes[1].text, /^PERMISSION CLOSED: /);
  assert.deepEqual(child.writes, writes);
});

test("same command, different requests survive reconnect, cancellation and restart", async (t) => {
  const notes = [];
  const f = await fixture(t, "codex", { notePane: async (_, scope, text, fetch, identity) => notes.push({ scope, text, identity }) });
  await f.open();
  const start = f.payload(0);
  await f.post(0, start);
  const ask = { ...start, source: "PermissionRequest", operation: "a".repeat(64), turn: randomUUID(), eventId: randomUUID(), started: Date.now() };
  const other = { ...ask, eventId: randomUUID(), started: ask.started + 2 };
  const third = { ...ask, eventId: randomUUID(), turn: randomUUID() };
  for (const input of [ask, other, third, ask]) assert.equal((await f.post(0, input)).status, 200);
  assert.equal(f.read()[0].session.permissions.pending.length, 3);
  assert.equal(notes.length, 1);
  const next = { ...ask, source: "PreModelRequest", eventId: randomUUID(), started: ask.started + 1 };
  await f.post(0, next);
  await f.post(0, next);
  assert.equal(f.read()[0].session.permissions.pending.length, 2);
  await f.post(0, { ...other, source: "Interrupt" });
  await f.post(0, { ...other, eventId: randomUUID() });
  assert.equal(f.read()[0].session.permissions.pending.length, 1);
  assert.equal(notes.length, 1);
  const auth = "Bearer " + f.children[0].options.env.ORBIT_SESSION_AUTH;
  const restarted = createPaneRuns(f.file);
  assert.equal(restarted.permission(third, "Bearer wrong"), null);
  assert.equal(restarted.permission(third, auth).outbox.length, 0);
  const closed = restarted.permission({ ...third, source: "Stop" }, auth);
  assert.equal(closed.pending.length, 0);
  assert.equal(closed.outbox.length, 1);
  const replay = createPaneRuns(f.file).permission(third, auth);
  assert.deepEqual(replay.outbox, closed.outbox);
  assert.equal(replay.pending.length, 0);
  assert.notEqual(replay.outbox[0].messageId, notes[0].identity.messageId);
});

for (const engine of ["claude", "codex"]) {
  test(`${engine} reports a helper wait through the verified session and pane roster`, async t => {
    const f = await fixture(t, engine);
    const pane = await f.open();
    const hook = f.payload(0, f.read()[0].session.nativeId ?? randomUUID());
    if (engine === "codex") hook.transcript_path = path.join(f.dir, `rollout-test-${hook.session_id}.jsonl`);
    const read = () => f.host.readBot("bot", { panesOnly: true }).panes.find(p => p.sessionId === pane.sessionId).workerActivity;
    const timestamp = new Date().toISOString();
    const event = engine === "codex"
      ? { type: "response_item", payload: { type: "function_call", call_id: "w", name: "wait_agent" } }
      : { type: "assistant", sessionId: hook.session_id, message: { content: [{ type: "tool_use", id: "w", name: "Agent" }] } };
    fs.writeFileSync(hook.transcript_path, JSON.stringify({ timestamp, ...event }) + "\n");
    assert.equal(read().state, "working");
    assert.equal((await f.post(0, { ...hook, launchGeneration: randomUUID() })).status, 409);
    assert.equal(read().state, "working");
    assert.equal((await f.post(0, hook)).status, 200);
    await t.waitFor(() => assert.deepEqual(read(), { state: "helpers", at: Date.parse(timestamp) }));
  });

  test(`${engine} captures its hook id and launch metadata through the bridge`, async (t) => {
    const f = await fixture(t, engine);
    const pane = await f.open();
    const pending = f.read()[0].session;
    assert.equal(pending.engine, engine);
    const hook = f.payload(0, pending.nativeId ?? randomUUID());
    assert.equal((await f.post(0, hook)).status, 200);
    assert.deepEqual(f.read()[0].session, { ...pending, nativeId: hook.session_id,
      transcriptPath: hook.transcript_path, source: "startup" });
    assert.equal(pending.pane, pane.sessionId);
    assert.equal(pending.generation, pane.generation);
    assert.equal(pending.accountId, "account-3");
    assert.equal(pending.accountGeneration, 3);
    assert.equal(pending.cwd, f.dir);
    assert.equal(pending.model, "fixture");
    assert.equal(pending.effort, "high");
    assert.equal(pending.lifecycle, "running");
    assert.equal((await f.post(0, { ...hook, source: "resume" })).status, 200);
    assert.equal(f.read()[0].session.source, "resume");
    const prior = createPaneRuns(f.file).restarted().get("bot")[0];
    assert.deepEqual(prior.session, f.read()[0].session);
    assert.doesNotMatch(fs.readFileSync(f.file, "utf8"), /fixture-token|ORBIT_SESSION_AUTH|environment/);
    assert.equal(f.children[0].options.env.CODEX_THREAD_ID, undefined);
    assert.equal(f.children[0].options.env.CLAUDE_SESSION_ID, undefined);
    assert.equal(f.children[0].options.env.CLAUDECODE, undefined);
  });
}

// Shaped like the server's reply to an unrouted request.
const unroutedLaunch = (engine, calls = []) => async (input) => {
  calls.push(input);
  if (!input.unrouted) return null;
  const nativeId = engine === "claude" ? randomUUID() : null;
  return { kind: "unrouted", account: { id: engine, generation: 0 }, executable: engine === "codex" ? engine : undefined,
    args: nativeId ? ["--session-id", nativeId] : ["--model", "fixture", "task"], workerSettings: false,
    session: { engine, launchGeneration: randomUUID(), nativeId, model: "fixture", effort: "high", template: { executable: engine, args: ["--model", "fixture", "task"] } } };
};

for (const engine of ["claude", "codex"]) {
  test(`zero-account ${engine} panes record their session without account routing`, async (t) => {
    const calls = [];
    const f = await fixture(t, engine, { workerAccountsEnabled: false, workerLaunch: unroutedLaunch(engine, calls) });
    await f.open();
    assert.deepEqual(calls.map((input) => input.unrouted), [true]);
    const pending = f.read()[0].session;
    assert.deepEqual([pending.unrouted, pending.accountId, pending.accountGeneration], [true, engine, 0]);
    const hook = f.payload(0, pending.nativeId ?? randomUUID());
    assert.equal((await f.post(0, hook)).status, 200);
    const captured = createPaneRuns(f.file).restarted().get("bot")[0];
    assert.deepEqual(captured.session, { ...pending, nativeId: hook.session_id, transcriptPath: hook.transcript_path, source: "startup" });
    assert.equal(resumeSessionReason(captured), null);
    assert.deepEqual(createLegacyPaneRuns(f.file).restarted().get("bot")[0], captured);
  });

  test(`zero-account ${engine} launches change only the session capture`, async (t) => {
    let capture = false;
    const f = await fixture(t, engine, { workerAccountsEnabled: false, workerLaunch: async (input) => {
      const launch = await unroutedLaunch(engine)(input);
      return capture ? launch : engine === "codex" ? { ...launch, session: undefined } : null;
    },
      env: { PATH: "C:/fixture/bin", CLAUDE_CONFIG_DIR: "C:/fixture/claude", CODEX_HOME: "C:/fixture/codex", OPENAI_API_KEY: "fixture-key", CLAUDECODE: "1" } });
    const command = engine === "codex" ? "codex --model fixture task" : "claude --model fixture --dangerously-skip-permissions 'task'";
    await f.host.openForBot("bot", { command });
    capture = true;
    await f.host.openForBot("bot", { command });
    const [before, after] = f.children.map((child) => {
      const swap = (value) => value.replaceAll(child.options.env.ORBIT_PANE, "<pane>").replaceAll(child.options.env.ORBIT_MSG_AUTH, "<grant>").replaceAll(child.options.env.ORBIT_WEB_AUTH, "<web grant>");
      const args = child.args.map((arg, index) => swap(child.args[index - 1] === "-EncodedCommand" ? Buffer.from(arg, "base64").toString("utf16le") : arg));
      return { shell: child.shell, args, cwd: child.options.cwd, typed: child.writes[0],
        env: Object.fromEntries(Object.entries(child.options.env).map(([key, value]) => [key, swap(value)])) };
    });
    const added = ["ORBIT_SESSION_AUTH", "ORBIT_SESSION_GENERATION", "ORBIT_SESSION_URL"];
    assert.deepEqual(Object.keys(after.env).filter((key) => !(key in before.env)).sort(), added);
    for (const key of added) delete after.env[key];
    const flags = engine === "claude" ? claudeSessionArgs(["--session-id", f.read()[1].session.nativeId], f.binDir) : codexSessionArgs(f.binDir, "win32");
    const rendered = engine === "codex" ? "& 'codex' '--model' 'fixture' 'task'" : command;
    assert.equal(before.typed, `${rendered}\r`);
    assert.equal(after.typed, `${[rendered, ...flags.map((flag) => `'${flag.replaceAll("'", "''")}'`)].join(" ")}\r`);
    assert.deepEqual({ ...after, typed: null }, { ...before, typed: null });
    assert.equal(f.read()[0].session, undefined);
  });
}

test("a Claude permission prompt waits until the worker receives its tool result", async t => {
  const f = await fixture(t, "claude");
  await f.open();
  const hook = f.payload(0, f.read()[0].session.nativeId);
  fs.writeFileSync(hook.transcript_path, "");
  assert.equal((await f.post(0, hook)).status, 200);
  const read = () => f.host.readBot("bot", { panesOnly: true }).panes[0].workerActivity.state;
  const prompt = { ...hook, source: "permission_prompt", started: Date.now() };
  assert.equal((await f.post(0, { ...prompt, session_id: randomUUID() })).status, 409);
  assert.equal(read(), "working");
  assert.equal((await f.post(0, prompt)).status, 200);
  assert.equal(read(), "waiting");
  const result = { type: "user", sessionId: hook.session_id, timestamp: new Date().toISOString(), message: { content: [{ type: "tool_result", tool_use_id: "build" }] } };
  fs.appendFileSync(hook.transcript_path, JSON.stringify(result) + "\n");
  await t.waitFor(() => assert.equal(read(), "working"));
});

test("callbacks reject the wrong pane, generation, id, cwd and grant", async (t) => {
  const f = await fixture(t, "claude");
  await f.open();
  const hook = f.payload(0, f.read()[0].session.nativeId);
  for (const change of [{ pane: randomUUID() }, { launchGeneration: randomUUID() }, { session_id: randomUUID() }, { cwd: os.tmpdir() }, { source: "compact" }]) {
    assert.equal((await f.post(0, { ...hook, ...change })).status, 409);
  }
  assert.equal((await fetch(`${f.children[0].options.env.ORBIT_SESSION_URL}`, { method: "POST", body: JSON.stringify(hook) })).status, 409);
  assert.equal(f.read()[0].session.source, undefined);
});

test("the ledger persists argv placeholders without fresh pane grants or environment values", async (t) => {
  const args = ["-c", "shell_environment_policy.set.ORBIT_MSG_AUTH='\u0000ORBIT_MSG_AUTH\u0000'", "task"];
  const template = { executable: "codex", args };
  const f = await fixture(t, "codex", { workerLaunch: async () => ({ kind: "managed", executable: "codex", args,
    account: { id: "codex", generation: 0 }, environment: { PRIVATE_VALUE: "private-environment-value" },
    session: { engine: "codex", nativeId: null, launchGeneration: randomUUID(), model: null, effort: null, template } }) });
  await f.open();
  assert.deepEqual(f.read()[0].session.template, template);
  const persisted = fs.readFileSync(f.file, "utf8");
  assert.ok(!persisted.includes(f.children[0].options.env.ORBIT_SESSION_AUTH));
  assert.doesNotMatch(persisted, /private-environment-value/);
  assert.ok(!f.children[0].writes[0].includes("\u0000ORBIT_MSG_AUTH\u0000"));
});

test("two panes in one cwd retain their ids and reject a stale callback after relaunch", async (t) => {
  const f = await fixture(t);
  const first = await f.open();
  await f.open();
  const hooks = [f.payload(0), f.payload(1)];
  for (let i = 0; i < 2; i++) assert.equal((await f.post(i, hooks[i])).status, 200);
  assert.deepEqual(f.read().map((run) => run.session.nativeId), hooks.map((hook) => hook.session_id));
  assert.equal((await f.post(0, { ...hooks[0], session_id: randomUUID() })).status, 409);
  await f.host.closeForBot("bot", first.sessionId);
  await f.open();
  assert.equal((await f.post(0, hooks[0])).status, 409);
  assert.equal(f.read().at(-1).session.nativeId, null);
});

test("reported and ended runs keep lifecycle and reject late captures", async (t) => {
  const f = await fixture(t);
  const first = await f.open();
  f.host.attendBot("bot", first.sessionId, "report");
  assert.equal(f.read()[0].session.lifecycle, "reported");
  assert.equal((await f.post(0, f.payload(0))).status, 409);
  await f.open();
  f.children[1].exit({ exitCode: 0 });
  assert.equal(f.read()[1].session.lifecycle, "ended");
  assert.equal((await f.post(1, f.payload(1))).status, 409);
});

test("following up keeps the captured session, and a later shell command clears it", async (t) => {
  const f = await fixture(t);
  const pane = await f.open();
  const hook = f.payload(0);
  assert.equal((await f.post(0, hook)).status, 200);
  f.host.attendBot("bot", pane.sessionId, "report");
  await f.host.sendBot("bot", { ...pane, text: "next task\r" });
  assert.equal(f.read()[0].session.nativeId, hook.session_id);
  assert.equal(f.read()[0].session.lifecycle, "running");
  f.children[0].data(`\x1b]133;C;${pane.sessionId};${"a".repeat(43)}=\x07\x1b]133;D;${pane.sessionId};1\x07`);
  await f.host.sendBot("bot", { ...pane, text: "git status\r" });
  assert.equal(f.read()[0].session, undefined);
  assert.equal((await f.post(0, hook)).status, 409);
});

test("Claude inline permissions survive startup hook injection", () => {
  for (const args of [["--settings", '{"permissions":{"allow":["Read"]}}'], ['--settings={"permissions":{"allow":["Read"]}}']]) {
    const command = managedWorkerCommand({ executable: "claude", args, session: { engine: "claude" } }, {}, "win32", "C:/bin");
    assert.match(command, /"allow":\["Read"\]/);
    assert.match(command, /"matcher":"startup\|resume"/);
    assert.equal(command.split("--settings").length, 2);
  }
});

for (const inline of [false, true]) {
  const settingsArgs = (value) => inline ? [`--settings=${value}`] : ["--settings", value];

  test(`Claude file settings pass through without a session record (${inline ? "equals" : "separate"})`, async (t) => {
    const args = ["--model", "fixture", ...settingsArgs("C:/custom/settings.json")];
    const original = [...args];
    assert.deepEqual(claudeSessionArgs(args, "C:/bin"), original);
    const f = await fixture(t, "claude", { workerLaunch: async () => ({ kind: "managed", executable: "claude", args,
      account: { id: "account-3", generation: 3 }, environment: {},
      session: { engine: "claude", launchGeneration: randomUUID(), nativeId: randomUUID(), model: "fixture", effort: "high" } }) });
    await f.open();
    assert.equal(f.read()[0].session, undefined);
    assert.equal(f.children[0].options.env.ORBIT_SESSION_AUTH, undefined);
    assert.equal(f.children[0].writes[0], `${managedWorkerCommand({ executable: "claude", args: original }, {}, "win32")}\r`);
    assert.equal((await f.post(0, f.payload(0))).status, 409);
  });

  test(`Claude inline settings preserve every existing hook (${inline ? "equals" : "separate"})`, () => {
    const startup = { matcher: "startup", hooks: [{ type: "command", command: "custom-start" }] };
    const stop = [{ hooks: [{ type: "command", command: "custom-stop" }] }];
    const value = { permissions: { allow: ["Read"] }, model: "custom", hooks: { SessionStart: [startup], Stop: stop } };
    const args = claudeSessionArgs(settingsArgs(JSON.stringify(value)), "C:/bin");
    const merged = JSON.parse(inline ? args[0].slice(11) : args[1]);
    assert.deepEqual(merged, { ...value, hooks: { ...value.hooks, SessionStart: [startup, merged.hooks.SessionStart.at(-1)], Notification: JSON.parse(claudeSessionSettings("C:/bin")).hooks.Notification } });
    assert.equal(merged.hooks.SessionStart.length, 2);
    assert.equal(merged.hooks.SessionStart[1].matcher, "startup|resume");
    assert.match(merged.hooks.SessionStart[1].hooks[0].command, /orbit-session\.ps1/);
  });
}

test("Claude without settings gets session and prompt hooks", () => {
  const args = ["--model", "fixture", "task"];
  const updated = claudeSessionArgs(args, "C:/bin");
  assert.deepEqual(updated.slice(0, -2), args);
  assert.equal(updated.at(-2), "--settings");
  assert.equal(updated.at(-1), path.join("C:/bin", "claude-session.json"));
  const settings = JSON.parse(claudeSessionSettings("C:/bin"));
  assert.deepEqual(Object.keys(settings), ["hooks"]);
  assert.deepEqual(Object.keys(settings.hooks), ["SessionStart", "Notification"]);
  assert.equal(settings.hooks.Notification[0].matcher, "permission_prompt");
  assert.equal(settings.hooks.SessionStart.length, 1);
  assert.equal(settings.hooks.SessionStart[0].matcher, "startup|resume");
});

test("a new launch generation on the same pane rejects its previous callback", async (t) => {
  const f = await fixture(t);
  await f.open();
  const old = f.payload(0);
  const run = f.read()[0];
  const launchGeneration = randomUUID();
  f.runs.started({ ...run, session: { ...run.session, launchGeneration } });
  assert.equal(f.runs.capture(old), false);
  assert.equal(f.runs.capture({ ...old, launchGeneration }), true);
  assert.equal(f.read()[0].session.nativeId, old.session_id);
});

test("a failed atomic capture preserves the previous file and in-memory id", async (t) => {
  const f = await fixture(t);
  await f.open();
  const previous = fs.readFileSync(f.file, "utf8");
  const rename = t.mock.method(fs, "renameSync", () => { throw new Error("locked"); });
  assert.equal(f.runs.capture(f.payload(0)), false);
  assert.equal(fs.readFileSync(f.file, "utf8"), previous);
  rename.mock.restore();
  const next = f.payload(0);
  assert.equal(f.runs.capture(next), true);
  assert.equal(f.read()[0].session.nativeId, next.session_id);
  assert.deepEqual(fs.readdirSync(f.dir).filter((name) => name.endsWith(".tmp")), []);
});

test("old-format runs remain readable and old builds tolerate new fields", async (t) => {
  const f = await fixture(t);
  const legacy = { id: "old", botId: "bot", cwd: f.dir, spawnedAt: 1, state: "running" };
  fs.writeFileSync(f.file, JSON.stringify([legacy]));
  assert.deepEqual(createPaneRuns(f.file).restarted().get("bot"), [legacy]);
  await f.open();
  const current = f.read()[0];
  assert.ok(current.session);
  assert.deepEqual(createLegacyPaneRuns(f.file).restarted().get("bot")[0], current);
  assert.deepEqual(f.read()[0], current);
});

test("other engines and unmanaged commands do not record native sessions", async (t) => {
  const grok = await fixture(t, "grok");
  await grok.open();
  assert.deepEqual([grok.read()[0].session.engine, grok.read()[0].session.nativeId], ["grok", null]);
  for (const engine of ["muse", "agy"]) {
    const f = await fixture(t, engine);
    await f.open();
    assert.equal(f.read()[0].session, undefined);
    assert.equal(f.children[0].options.env.ORBIT_SESSION_AUTH, undefined);
  }
  const f = await fixture(t, "codex", { workerLaunch: async () => ({ kind: "shell" }) });
  await f.open();
  assert.equal(f.read()[0].session, undefined);
});

test("installed startup hooks post only the native session fields", { skip: process.platform !== "win32" }, async (t) => {
  const f = await fixture(t);
  await f.open();
  const settings = JSON.parse(fs.readFileSync(path.join(f.binDir, "claude-worker.json"), "utf8"));
  assert.ok(settings.hooks.SessionStart.some((group) => group.matcher === "compact"));
  const group = settings.hooks.SessionStart.find((group) => group.matcher === "startup|resume");
  assert.ok(group);
  const hook = f.payload(0);
  await new Promise((resolve, reject) => {
    const child = execFile(path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(f.binDir, "orbit-session.ps1")],
      { windowsHide: true, env: { ...process.env, ...f.children[0].options.env } }, (error, stdout, stderr) => {
        if (error) reject(new Error(`${error.message} ${stderr}`));
        else { assert.equal(stdout, ""); resolve(); }
      });
    child.stdin.end(JSON.stringify({ ...hook, hook_event_name: "SessionStart", secret: "must-not-persist" }));
  });
  assert.equal(f.read()[0].session.nativeId, hook.session_id);
  assert.doesNotMatch(fs.readFileSync(f.file, "utf8"), /must-not-persist/);
  assert.match(f.children[0].writes[0], /hooks.SessionStart=/);
  assert.match(f.children[0].writes[0], /trusted_hash/);
  assert.doesNotMatch(f.children[0].writes[0], /dangerously-bypass-hook-trust/);
});
