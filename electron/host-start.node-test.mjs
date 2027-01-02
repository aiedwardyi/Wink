import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isMainThread } from "node:worker_threads";
import { defer } from "./node-test-cleanup.mjs";
import { terminalEnvironment } from "./terminal-host.mjs";
import { workerHostRecord } from "./worker-host-identity.mjs";
import { WORKER_HOST_PROTOCOL } from "./worker-host-protocol.mjs";

const require = createRequire(import.meta.url);
const { createWorkerHostClient } = isMainThread ? await import("./worker-host-client.mjs") : {};
const windows = process.platform === "win32" ? { timeout: 120_000 } : { skip: "the worker host ships on Windows first" };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const hold = "while (![IO.File]::Exists($env:TEST_RELEASE)) { Start-Sleep -Milliseconds 25 }";
const others = [
  "$info = New-Object System.Diagnostics.ProcessStartInfo",
  "$info.FileName = $env:TEST_NODE",
  "$info.Arguments = '\"' + $env:TEST_OTHER + '\"'",
  "$info.UseShellExecute = $false",
  "$info.CreateNoWindow = $true",
  "$info.RedirectStandardInput = $true",
  "1..2 | ForEach-Object { $other = [Diagnostics.Process]::Start($info); $other.StandardInput.Close() }",
].join("\n");

// Preload in the launch worker only. The shell, its pipes, all process events and the host are real.
if (!isMainThread && process.env.TEST_START) {
  subscribe("child_process", ({ process: child }) => {
    const spawn = child.spawn;
    child.spawn = function (options) {
      const index = options.args.indexOf("-EncodedCommand");
      if (index >= 0 && /powershell\.exe$/i.test(options.file)) {
        const script = Buffer.from(options.args[index + 1], "base64").toString("utf16le");
        const mode = process.env.TEST_START;
        const before = { slow: hold, stuck: hold + "\nexit 7", failed: "exit 7", others };
        const after = { lingering: hold, bad: hold + "\nexit 7" };
        const mark = "[IO.File]::WriteAllText($env:TEST_SHELL, [string]$PID)";
        options.args[index + 1] = Buffer.from([mark, before[mode], script, after[mode]].join("\n"), "utf16le").toString("base64");
      }
      return spawn.call(this, options);
    };
  });
} else if (isMainThread && process.argv[2] === "launch") {
  const { launchWorkerHost } = await import("./worker-host-runtime.mjs");
  process.once("message", async (input) => {
    try { process.send(await launchWorkerHost(input)); }
    catch (error) { process.send({ error: error.message }); }
    process.disconnect();
  });
} else if (isMainThread) {
  cases();
}

async function within(promise, ms, detail) {
  let timer;
  const expired = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(detail)), ms); });
  try { return await Promise.race([promise, expired]); } finally { clearTimeout(timer); }
}

async function until(check, ms = 30_000) {
  for (const deadline = performance.now() + ms; performance.now() < deadline; await wait(25)) {
    const value = check();
    if (value) return value;
  }
  throw new Error("Timed out waiting for " + check);
}

function fixture(t, mode) {
  const root = fs.mkdtempSync(path.join(process.env.ORBIT_SCRATCH || os.tmpdir(), "wink-start-"));
  const data = path.join(root, "data");
  const slot = path.join(data, `v${WORKER_HOST_PROTOCOL}`);
  const env = { ...terminalEnvironment(process.env), USERPROFILE: root, HOME: root, APPDATA: path.join(root, "AppData", "Roaming"), LOCALAPPDATA: path.join(root, "AppData", "Local"), TEST_RELEASE: path.join(root, "release"), TEST_SHELL: path.join(root, "shell"), TEST_NODE: process.execPath, TEST_OTHER: path.join(root, "other.cjs") };
  for (const folder of [env.APPDATA, env.LOCALAPPDATA]) fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(env.TEST_OTHER, [
    'const fs = require("node:fs");',
    'fs.appendFileSync(__filename + ".pids", process.pid + "\\n");',
    'const timer = setInterval(() => { if (fs.existsSync(process.env.TEST_RELEASE)) clearInterval(timer); }, 25);',
  ].join("\n"));
  const release = () => fs.writeFileSync(env.TEST_RELEASE, "");
  const host = () => workerHostRecord(path.join(slot, "host.json"))?.pid;
  const shell = () => fs.existsSync(env.TEST_SHELL) && Number(fs.readFileSync(env.TEST_SHELL, "utf8"));
  const siblings = () => fs.existsSync(env.TEST_OTHER + ".pids") ? fs.readFileSync(env.TEST_OTHER + ".pids", "utf8").trim().split(/\s+/).map(Number) : [];
  const starts = [];
  const clients = [];
  let app;
  const launch = async (input) => {
    starts.push(input.launch.nonce);
    const { launchWorkerHost } = await import("./worker-host-runtime.mjs");
    if (!mode || starts.length > 1) return launchWorkerHost(input);
    if (mode === "refused") return launchWorkerHost({ ...input, launch: { ...input.launch, install: input.root } });
    if (mode === "misread") {
      await launchWorkerHost(input);
      throw new Error("Worker host start failed: exit 7");
    }
    if (mode === "busy") {
      const delay = path.join(root, "busy.cjs");
      fs.writeFileSync(delay, [
        'if (process.argv[1]?.endsWith("worker-host-entry.mjs")) {',
        '  require("node:fs").writeFileSync(__filename + ".started", String(process.pid));',
        '  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);',
        '}',
      ].join("\n"));
      return launchWorkerHost({ ...input, env: { ...input.env, NODE_OPTIONS: '--require="' + delay.replaceAll("\\", "/") + '"' } });
    }
    app = fork(import.meta.filename, ["launch"], { cwd: root, execArgv: ["--import", import.meta.url], windowsHide: true, env: { ...env, TEST_START: mode }, stdio: ["ignore", "ignore", "inherit", "ipc"] });
    return new Promise((resolve, reject) => {
      app.once("error", reject);
      app.once("exit", (code) => reject(new Error("Launch process exited: " + code)));
      app.once("message", (message) => message.error ? reject(new Error(message.error)) : resolve(message));
      app.send(input);
    });
  };
  defer(t, async () => {
    release();
    if (mode === "bad" && alive(host()) && !clients[0].state().connected) await make({ launch: () => { throw new Error("Host already gone"); } }).prewarm();
    for (const client of clients) client.close();
    await until(() => (!app || app.exitCode !== null) && siblings().every((pid) => !alive(pid)) && !alive(shell()));
    await until(() => !alive(host()), 40_000);
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const make = (options = {}) => {
    const client = createWorkerHostClient({ root: data, install: path.join(root, "app"), ptyModule: () => require.resolve("node-pty"), env, adopt: true, launch, ...options });
    clients.push(client);
    return client;
  };
  const open = async (client, id = "helper", limit = 30_000) => {
    const request = client.open({ id, tag: "bot-1", shell: path.join(process.env.SystemRoot, "System32", "cmd.exe"), args: ["/d", "/q"], options: { cwd: root, env, cols: 80, rows: 24 } });
    const pane = await within(request, limit, "bot still waiting for the host after " + limit + " ms");
    const exit = new Promise((resolve) => pane.onExit(resolve));
    await pane.ready;
    assert.equal(pane.hosted(), true);
    await pane.write("exit 7\r");
    assert.deepEqual(await exit, { exitCode: 7 });
    await pane.exited;
  };
  return { make, open, starts, host, shell, siblings, release, slot, root };
}

function cases() {
  test("two helpers join a cold prewarm while the host is slow to publish", windows, async (t) => {
    const f = fixture(t, "busy");
    const client = f.make();
    const warm = client.prewarm();
    const started = path.join(f.root, "busy.cjs.started");
    await until(() => fs.existsSync(started));
    assert.equal(f.host(), undefined);
    await Promise.all([f.open(client, "first"), f.open(client, "second")]);
    assert.equal(await warm, true, client.state().fault?.detail);
    assert.equal(f.starts.length, 1);
    assert.equal(client.state().host.pid, f.host());
    assert.equal(f.host(), Number(fs.readFileSync(started, "utf8")));
  });

  test("a slow shell can still start the host for a waiting bot", windows, async (t) => {
    const f = fixture(t, "slow");
    const client = f.make();
    const warm = client.prewarm();
    await until(f.shell);
    const panes = Promise.all([warm, f.open(client)]);
    assert.equal(f.host(), undefined);
    f.release();
    assert.equal((await panes)[0], true, client.state().fault?.detail);
    assert.equal(f.starts.length, 1);
  });

  for (const [mode, name] of [["others", "other programs keep the shell pipes open"], ["lingering", "the shell never exits"], ["bad", "the shell exits badly"]]) {
    test("a published host opens a helper even when " + name, windows, async (t) => {
      const f = fixture(t, mode);
      const client = f.make();
      const warm = client.prewarm();
      await until(f.shell);
      const pid = await until(f.host);
      if (mode === "others") await until(() => f.siblings().length === 2 && f.siblings().every(alive) && !alive(f.shell()));
      if (mode === "lingering") assert.ok(alive(f.shell()));
      if (mode === "bad") {
        f.release();
        await until(() => !alive(f.shell()));
      }
      await f.open(client, "helper", 5000);
      assert.equal(await warm, true, client.state().fault?.detail);
      assert.equal(client.state().host.pid, pid);
      assert.equal(f.starts.length, 1);
      if (mode === "others") assert.ok(f.siblings().every(alive));
    });
  }

  test("a published host opens a helper even when the launcher reports a failed start", windows, async (t) => {
    const f = fixture(t, "misread");
    const client = f.make();
    await f.open(client);
    assert.equal(client.state().host.pid, f.host());
    assert.equal(f.starts.length, 1);
  });

  for (const [mode, name] of [["failed", "the launcher fails"], ["refused", "the host exits before publishing"]]) {
    test("the very next helper can start a host after " + name, windows, async (t) => {
      const f = fixture(t, mode);
      const client = f.make({ publishMs: 5000 });
      await assert.rejects(within(f.open(client), 12_000, "no failure reached the bot"), /unavailable/);
      if (mode === "failed") assert.ok(f.shell());
      else assert.match(fs.readFileSync(path.join(f.slot, "host-errors.log"), "utf8"), /inside the app folder/);
      await f.open(client);
      assert.equal(f.starts.length, 2);
    });
  }

  test("a missing launch reports failure within the publish budget", windows, async (t) => {
    const f = fixture(t, "stuck");
    const client = f.make();
    const request = assert.rejects(f.open(client), /unavailable/);
    await until(f.shell);
    await within(request, 23_000, "bot still waiting after the 20s publish budget and 3s slack");
    assert.equal(f.host(), undefined);
    await f.open(client, "retry");
    assert.equal(f.starts.length, 2);
  });

  test("a request ten minutes after a lost prewarm can start a fresh host", windows, async (t) => {
    const f = fixture(t, "stuck");
    const client = f.make({ publishMs: 5000 });
    const warm = client.prewarm();
    await until(f.shell);
    await until(() => client.state().fault);
    const now = Date.now;
    t.mock.method(Date, "now", () => now() + 10 * 60_000);
    const next = f.open(client);
    await within(next, 12_000, "the later bot joined the lost launch");
    assert.equal(await warm, false);
    assert.equal(f.starts.length, 2);
  });

  test("two windows racing a cold start leave one host serving the winner", windows, async (t) => {
    const f = fixture(t);
    const clients = [f.make(), f.make()];
    const results = await Promise.all(clients.map((client) => client.prewarm()));
    assert.ok(results.includes(true));
    assert.equal(f.starts.length, 1);
    const winner = clients.find((client) => client.state().connected);
    assert.equal(winner.state().host.pid, f.host());
    await f.open(winner);
  });
}
