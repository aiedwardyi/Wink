import { rosterChip, workerRuns } from "../src/lib/worker-runs.ts";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import test, { describe } from "node:test";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { createServer } from "node:http";
import v8 from "node:v8";
import vm from "node:vm";
import { createOutputHistory, createTerminalHost, createTerminalOutputParser, paneProcesses, resolveBotSession, terminalEnvironment, terminalReadyTimeoutMs, trustedTerminalSender, workerShellArgs } from "./terminal-host.mjs";
import { createPaneRuns } from "./pane-runs.mjs";
import { createPaneCleanup } from "./pane-cleanup.mjs";
import { createTerminalScreen } from "./terminal-screen.mjs";
import { createTerminalBridge, terminalReadGrant } from "./terminal-bridge.mjs";
import { createRemoteHosts } from "./terminal-remote.mjs";
import { installOrbitMsg, mailboxGrant, postPaneNote } from "./terminal-mailbox.mjs";
import { spawnTerminalPty } from "./terminal-pty.mjs";
import { paneTagged } from "./pane-reap.mjs";
import { paneMailbox, terminalFakes } from "../server/testing/terminal-fakes.ts";
import { removeTempDir } from "../server/testing/cleanup.ts";

function fixture(options = {}) {
  const { defaults, ...f } = terminalFakes();
  const host = createTerminalHost({
    authorize: (caller) => { if (!trustedTerminalSender(caller, f.owner, "http://127.0.0.1:8799")) throw new Error("Untrusted"); },
    ...defaults,
    ...options,
  });
  return { host, ...f };
}

for (const failure of ["missing folder", "oversized prompt"]) {
  test(`registered launch rejects ${failure} before publishing a pane and permits retry`, { skip: process.platform !== "win32" }, async t => {
    let ready = failure !== "missing folder";
    const f = fixture({ platform: "win32", owner: () => f.owner,
      mailbox: () => ({ profile: os.tmpdir(), token: "fixture", url: "http://127.0.0.1:9" }),
      resolveCwd: async () => ready ? os.tmpdir() : path.join(os.tmpdir(), randomUUID()) });
    const bridge = createTerminalBridge({ host: f.host });
    t.after(async () => { await bridge.close(); await f.host.dispose(); });
    const access = await bridge.start();
    const open = (prompt) => fetch(access.url + "/v1/bots/bot-1/terminal/open", {
      method: "POST", headers: { authorization: "Bearer " + terminalReadGrant(access.token, "bot-1") },
      body: JSON.stringify({ label: "Review", command: "codex " + prompt, helperRun: randomUUID() }),
    });
    const rejected = await open(ready ? "a".repeat(9500) : "review");
    assert.equal(rejected.ok, false);
    const body = await rejected.json();
    assert.match(body.error, ready ? /too long/ : /folder is unavailable/);
    assert.equal(f.events.filter(([name]) => name === "terminal:opened").length, 0);
    assert.equal(f.children.length, 0);
    assert.equal(body.notDispatched, true);
    ready = true;
    assert.equal((await open("review")).ok, true);
    assert.equal(f.children.length, 1);
    assert.equal(f.children[0].writes.length, 1);
  });
}

test("a hosted close stays recorded until the shell is gone", async t => {
  const calls = [];
  const gone = Promise.withResolvers();
  const paneRuns = { started() {}, requestClose() { calls.push("closing"); return true; }, closed() { calls.push("closed"); return true; } };
  const f = fixture({ owner: () => f.owner, paneRuns });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { command: "work" });
  Object.assign(f.children[0], { hosted: () => true, exited: gone.promise });
  await f.host.closeForBot("bot-1", pane.sessionId);
  gone.resolve();
  assert.deepEqual(calls, ["closing"]);
  await gone.promise;
  assert.deepEqual(calls, ["closing", "closed"]);
});

test("a possible first write never permits a second launch", { skip: process.platform !== "win32" }, async t => {
  let writes = 0;
  const f = fixture({ platform: "win32", owner: () => f.owner });
  f.owner.send = channel => {
    if (channel === "terminal:opened") f.children[0].write = () => { writes++; throw new Error("write interrupted"); };
  };
  const bridge = createTerminalBridge({ host: f.host });
  t.after(async () => { await bridge.close(); await f.host.dispose(); });
  const access = await bridge.start();
  const response = await fetch(access.url + "/v1/bots/bot-1/terminal/open", {
    method: "POST", headers: { authorization: "Bearer " + terminalReadGrant(access.token, "bot-1") },
    body: JSON.stringify({ label: "Review", command: "codex review", helperRun: randomUUID() }),
  });
  assert.equal(writes, 1);
  assert.equal(response.ok, false);
  assert.equal((await response.json()).notDispatched, undefined);
});

describe("captured worker account projections", () => {
  test("names every managed engine in account runs", async (t) => {
    let owner;
    const f = fixture({ owner: () => owner, workerLaunch: async ({ command }) => ({ kind: "managed", executable: command,
      args: [], account: { id: "claude.fixture", generation: 0 }, environment: {} }) });
    owner = f.owner;
    t.after(() => f.host.dispose());
    for (const command of ["grok", "muse", "agy", "Claude", "CODEX"]) await f.host.openForBot("bot-1", { label: command, command });
    assert.deepEqual(f.host.activeWorkerEngines(), ["grok", "muse", "agy", "claude", "codex"]);
    assert.deepEqual(f.host.liveAccountRuns().map((run) => run.engine), ["grok", "muse", "gemini", "claude", "codex"]);
    assert.deepEqual(f.host.liveAccountRuns({ engine: "muse" }).map((run) => run.label), ["muse"]);
    assert.deepEqual(f.host.liveAccountRuns({ engine: "claude" }).map((run) => run.label), ["Claude"]);
    assert.deepEqual(f.host.liveAccountRuns({ engine: "gemini" }).map((run) => run.label), ["agy"]);
  });

  test("never opens or types a worker the server holds for an engine update", async (t) => {
    let owner;
    const f = fixture({ owner: () => owner, workerAccountsEnabled: false, workerLaunch: async () => ({ kind: "hold", hold: "Held: updating" }) });
    owner = f.owner;
    t.after(() => f.host.dispose());
    for (const command of ["grok", "codex"]) assert.deepEqual(await f.host.openForBot("bot-1", { label: command, command }), { hold: "Held: updating" });
    assert.equal(f.children.length, 0);
    assert.deepEqual(f.host.activeWorkerEngines(), []);
  });

  test("an engine counts as in use while its pane is still opening, once for each open", async (t) => {
    let owner;
    const folders = [];
    const f = fixture({ owner: () => owner, workerAccountsEnabled: false, workerLaunch: async () => ({ kind: "unrouted" }),
      resolveCwd: () => new Promise((resolve, reject) => folders.push({ resolve, reject })) });
    owner = f.owner;
    t.after(() => f.host.dispose());
    const first = f.host.openForBot("bot-1", { label: "one", command: "grok" });
    const second = f.host.openForBot("bot-1", { label: "two", command: "grok" });
    while (folders.length < 2) await wait(5);
    assert.deepEqual(f.host.activeWorkerEngines(), ["grok"]);
    folders[0].reject(new Error("no folder"));
    await assert.rejects(first);
    assert.deepEqual(f.host.activeWorkerEngines(), ["grok"]);
    folders[1].resolve(os.tmpdir());
    await second;
    assert.deepEqual(f.host.activeWorkerEngines(), ["grok"]);
    f.children[0].exit({ exitCode: 0 });
    assert.deepEqual(f.host.activeWorkerEngines(), []);
  });

  test("a worker started in a pane whose last command finished counts as in use until it ends", async (t) => {
    let owner;
    const f = fixture({ owner: () => owner, workerAccountsEnabled: false, workerLaunch: async () => ({ kind: "unrouted" }) });
    owner = f.owner;
    t.after(() => f.host.dispose());
    const pane = await f.host.openForBot("bot-1", { label: "reuse", command: "npm test" });
    f.children[0].data(startedMark(pane, "npm test"));
    f.children[0].data(finishedMark(pane));
    assert.deepEqual(f.host.activeWorkerEngines(), []);
    await f.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: "grok\r" });
    f.children[0].data(startedMark(pane, "grok"));
    assert.deepEqual(f.host.activeWorkerEngines(), ["grok"]);
    f.children[0].data(finishedMark(pane, 2));
    assert.deepEqual(f.host.activeWorkerEngines(), []);
  });

  test("paneLabels leaves scripts and finished commands open without counting them as working", async (t) => {
    let owner;
    const f = fixture({ owner: () => owner, workerAccountsEnabled: false, workerLaunch: async () => ({ kind: "unrouted" }) });
    owner = f.owner;
    t.after(() => f.host.dispose());
    const script = await f.host.openForBot("bot-1", { label: "demo", command: "npm start" });
    const pane = await f.host.openForBot("bot-1", { label: "review", command: "claude" });
    const work = () => {
      const working = {};
      const scripts = {};
      assert.deepEqual(f.host.paneLabels({}, scripts, working), { "bot-1": ["demo", "review"] });
      assert.equal(scripts[script.sessionId], true);
      assert.equal(working[script.sessionId], false);
      return working[pane.sessionId];
    };
    f.children[1].data(startedMark(pane, "claude"));
    assert.equal(work(), true);
    f.children[1].data(finishedMark(pane));
    assert.equal(work(), false);
    await f.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: "grok\r" });
    f.children[1].data(startedMark(pane, "grok"));
    assert.equal(work(), true);
  });

  test("a script replacing a managed helper saves no engine for pane restoration", async (t) => {
    const account = { id: "claude.fixture", generation: 3 };
    let saved;
    const f = fixture({ owner: () => f.owner, paneRuns: { started(run) { saved = run.worker; }, ended() {} },
      workerLaunch: async () => ({ kind: "managed", executable: "claude", args: [], account, environment: {} }) });
    t.after(() => f.host.dispose());
    const pane = await f.host.openForBot("bot-1", { command: "claude" });
    f.children[0].data(startedMark(pane, f.children[0].writes[0]));
    f.children[0].data(finishedMark(pane));
    assert.equal(saved.executable, "claude");
    await f.host.sendBot("bot-1", { ...pane, text: "bash run.sh\r" });
    assert.deepEqual([saved.engine, saved.executable, saved.account], [null, null, account]);
    assert.equal(f.host.readBot("bot-1").panes[0].script, true);
  });

  test("uses captured worker accounts in both account-runs and Panes", async (t) => {
    let main = { id: "claude.fixture", generation: 3 };
    let owner;
    const f = fixture({ owner: () => owner, workerLaunch: async () => ({ kind: "managed", executable: "claude", args: [], account: main, environment: {} }) });
    owner = f.owner;
    t.after(() => f.host.dispose());
    const pane = await f.host.openForBot("bot-1", { label: "builder", command: "claude" });
    main = { id: "claude.other", generation: 4 };
    assert.deepEqual(f.host.readBot("bot-1").panes[0].account, { id: "claude.fixture", generation: 3 });
    assert.deepEqual(f.host.readBot("bot-1", { panesOnly: true }).panes[0].account, { id: "claude.fixture", generation: 3 });
    assert.equal(typeof f.host.liveAccountRuns, "function");
    assert.deepEqual(f.host.liveAccountRuns(), [{ botId: "bot-1", paneId: pane.sessionId, label: "builder", engine: "claude", accountId: "claude.fixture", accountGeneration: 3, state: "starting" }]);
    await f.host.openForBot("bot-1", { label: "next", command: "claude" });
    assert.deepEqual(f.host.liveAccountRuns().map((run) => run.accountId), ["claude.fixture", "claude.other"]);
  });

  test("ordinary commands hold no login and never need a process list", async (t) => {
    let owner;
    let reads = 0;
    const f = fixture({ owner: () => owner, workerLaunch: async () => ({ kind: "unrouted" }), processes: { list: async () => { reads++; throw new Error("unreadable"); }, stop() {} } });
    owner = f.owner;
    t.after(() => f.host.dispose());
    const shell = await f.host.openForBot("bot-1", { label: "shell" });
    await f.host.openForBot("bot-1", { label: "watcher", command: "npm run dev" });
    assert.deepEqual(await f.host.livePanesForAccount("claude"), { count: 0, unknown: 0, generations: {} });
    f.children[0].data(`\x1b]133;D;${shell.sessionId};0\x07`);
    assert.deepEqual(await f.host.livePanesForAccount("claude"), { count: 0, unknown: 0, generations: {} });
    assert.equal(reads, 0);
    f.host.write(f.event, shell.sessionId, "python watch.py\r");
    // The shell's own mark: the user started a command in it.
    f.children[0].data(`\x1b]133;C;${shell.sessionId};${"A".repeat(43)}=\x07`);
    assert.deepEqual(await f.host.livePanesForAccount("claude"), { count: 0, unknown: 0, generations: {} });
  });

  test("an idle shell holds no login when the host can't read its processes", async (t) => {
    let owner;
    const f = fixture({ owner: () => owner, workerLaunch: async () => ({ kind: "unrouted" }) });
    owner = f.owner;
    t.after(() => f.host.dispose());
    const shell = await f.host.openForBot("bot-1", { label: "shell" });
    f.children[0].data(`\x1b]133;D;${shell.sessionId};0\x07`);
    assert.equal((await f.host.livePanesForAccount("claude")).unknown, 0);
  });

  for (const [command, base] of [["grok", "grok"], ["agy", "antigravity"], ["muse", "muse"], ["claude", "claude"]]) {
    test(`an unrouted ${command} holds only its own engine until the prompt returns`, async (t) => {
      let owner;
      const f = fixture({ owner: () => owner, workerLaunch: async () => ({ kind: "unrouted" }) });
      owner = f.owner;
      t.after(() => f.host.dispose());
      const { sessionId } = await f.host.openForBot("bot-1", { label: "worker", command });
      assert.equal((await f.host.livePanesForAccount(base)).unknown, 1);
      assert.equal((await f.host.livePanesForAccount("acct_second", base)).unknown, 1);
      assert.equal((await f.host.livePanesForAccount("codex")).unknown, 0);
      f.children[0].data(`\x1b]133;C;${sessionId};\x07\x1b]133;D;${sessionId};1\x07`);
      assert.equal((await f.host.livePanesForAccount(base)).unknown, 0);
    });
  }

  test("projects busy, idle and limit states without changing the captured account", async (t) => {
    let owner;
    const f = fixture({ owner: () => owner, workerLaunch: async () => ({ kind: "managed", executable: "claude", args: [], account: { id: "claude.fixture", generation: 1 }, environment: {} }) });
    owner = f.owner;
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { label: "builder", command: "claude" });
    assert.equal(typeof f.host.liveAccountRuns, "function");
    for (const [text, state] of [["✽ Working… (1s · esc to interrupt)", "busy"], ["───\r\n❯", "idle"], ["You've hit your limit · resets 3pm (Asia/Seoul)\r\n❯", "limit"]]) {
      f.children[0].data(`\x1b[2J\x1b[H${f.children[0].writes[0]}\n${text}`);
      assert.equal(f.host.liveAccountRuns()[0].state, state);
      assert.equal(f.host.liveAccountRuns()[0].accountId, "claude.fixture");
    }
  });

  for (const [command, base, limit] of [["claude", "claude", "You've hit your limit · resets 3pm (Asia/Seoul)\r\n❯"], ["codex", "codex"], ["grok", "grok"], ["agy", "antigravity"]]) {
    for (const managed of [true, false]) {
      test(`counts ${managed ? "an account's" : "an unnamed"} ${command} helper as working only while it works`, async (t) => {
        let owner;
        const f = fixture({ owner: () => owner, workerLaunch: async () => managed ? { kind: "managed", executable: command, args: [], account: { id: base, generation: 1 }, environment: {} } : { kind: "unrouted" } });
        owner = f.owner;
        t.after(() => f.host.dispose());
        const pane = await f.host.openForBot("bot-1", { label: "builder", command });
        const held = async (filter) => { const { count, unknown } = await f.host.livePanesForAccount(base, base, filter); return count + unknown; };
        for (const [text, working] of [["✽ Working… (1s · esc to interrupt)", 1], ["───\r\n❯", 0], ...(limit ? [[limit, 0]] : [])]) {
          f.children[0].data(`\x1b[2J\x1b[H${f.children[0].writes[0]}\n${text}`);
          const activity = {};
          f.host.paneLabels({}, {}, activity);
          assert.equal(activity[pane.sessionId], Boolean(working));
          assert.equal(await held({ working: true }), working);
          assert.equal(await held(), 1);
        }
      });
    }
  }
});

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("desktop input reclaims its size from a browser on the same PTY without waiting for the resize reply", async (t) => {
  const f = fixture();
  t.after(() => f.host.dispose());
  const { id, generation } = await f.host.open(f.event, f.input);
  await f.host.resize(f.event, id, 85, 34);
  const remote = { sessionId: id, generation, cols: 47, rows: 25 };
  await f.host.resizeBot("bot-1", remote);
  await f.host.inputBot("bot-1", { ...remote, data: "remote" });

  const calls = [];
  let ack;
  f.children[0].resize = (...size) => {
    calls.push(["size", ...size]);
    return new Promise((resolve) => { ack = resolve; });
  };
  f.children[0].write = (data) => calls.push(["input", data]);
  try {
    await f.host.write(f.event, id, "\x1b[?1;2c");
    await f.host.write(f.event, id, "ls\r");
    await f.host.write(f.event, id, "pwd\r");
    assert.deepEqual(calls, [["input", "\x1b[?1;2c"], ["size", 85, 34], ["input", "ls\r"], ["input", "pwd\r"]]);
    assert.equal(f.host.read(f.event, id).cols, 85);
    assert.equal(f.host.read(f.event, id).rows, 34);
  } finally {
    ack?.();
  }
});

test("retired panes leave one owner listener and destruction closes every live pane", async (t) => {
  let owner;
  const f = fixture({ owner: () => owner });
  owner = f.owner;
  t.after(() => f.host.dispose());
  const lifecycle = new EventEmitter();
  f.owner.once = lifecycle.once.bind(lifecycle);
  for (let i = 0; i < 12; i++) {
    const pane = await f.host.openForBot("bot-1");
    await f.host.close(f.event, pane.sessionId);
  }
  assert.ok(lifecycle.listenerCount("destroyed") <= 1);
  for (let i = 0; i < 3; i++) await f.host.openForBot(`live-${i}`);
  lifecycle.emit("destroyed");
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(f.children.every((child) => child.killed));
  assert.equal(lifecycle.listenerCount("destroyed"), 0);
});

test("dispose stops panes one at a time through their shutdown acknowledgements", async () => {
  const f = fixture();
  const stops = [];
  const releases = [];
  for (let i = 0; i < 3; i++) {
    await f.host.open(f.event, { ...f.input, botId: `bot-${i}` });
    f.children[i].kill = () => { stops.push(i); return new Promise((resolve) => { releases[i] = resolve; }); };
  }
  const disposal = f.host.dispose();
  assert.ok(disposal instanceof Promise);
  assert.equal(f.host.dispose(), disposal);
  for (let i = 0; i < 3; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(stops, Array.from({ length: i + 1 }, (_, index) => index));
    releases[i]();
  }
  await disposal;
});

test("dispose waits for worker exit after the shell has already exited", async () => {
  const f = fixture();
  await f.host.open(f.event, f.input);
  let releaseExit;
  f.children[0].exited = new Promise((resolve) => { releaseExit = resolve; });
  f.children[0].exit({ exitCode: 0 });
  let settled = false;
  const disposal = Promise.resolve(f.host.dispose()).then(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  assert.equal(f.children[0].killed, false);
  releaseExit();
  await disposal;
});

test("dispose waits for the worker of a pane closed just before quit", async () => {
  let owner;
  const f = fixture({ owner: () => owner });
  owner = f.owner;
  await f.host.openForBot("bot-1");
  let releaseExit;
  f.children[0].exited = new Promise((resolve) => { releaseExit = resolve; });
  await f.host.closeBotPanes("bot-1");
  assert.equal(f.children[0].killed, true);
  let settled = false;
  const disposal = Promise.resolve(f.host.dispose()).then(() => { settled = true; });
  await wait(50);
  assert.equal(settled, false);
  releaseExit();
  await disposal;
});

test("dispose bounds each pane at one second without terminating its worker", async () => {
  const f = fixture();
  for (let i = 0; i < 2; i++) await f.host.open(f.event, { ...f.input, botId: `bot-${i}` });
  let terminated = false;
  f.children[0].kill = () => new Promise(() => {});
  f.children[0].terminate = () => { terminated = true; };
  const started = Date.now();
  const disposal = f.host.dispose();
  await wait(650);
  assert.equal(terminated, false);
  assert.equal(f.children[1].killed, false);
  await disposal;
  assert.equal(f.children[1].killed, true);
  assert.ok(Date.now() - started >= 950);
  assert.ok(Date.now() - started < 1500);
  assert.equal(terminated, false);
});

test("dispose bounds all worker exits together at one second", async () => {
  const f = fixture();
  for (let i = 0; i < 3; i++) {
    await f.host.open(f.event, { ...f.input, botId: `bot-${i}` });
    f.children[i].exited = new Promise(() => {});
  }
  const started = Date.now();
  await f.host.dispose();
  assert.ok(Date.now() - started >= 950);
  assert.ok(Date.now() - started < 1500);
});

test("dispose waits for a starting pane before requesting its shutdown", async () => {
  let releaseReady;
  const ready = new Promise((resolve) => { releaseReady = resolve; });
  const child = { ready, killed: false, onData() {}, onExit() {}, write() {}, resize() {}, kill() { this.killed = true; } };
  let spawned;
  const spawning = new Promise((resolve) => { spawned = resolve; });
  const f = fixture({ loadPty: () => ({ spawn() { spawned(); return child; } }) });
  const opening = assert.rejects(f.host.open(f.event, f.input), /shutting down|cancelled/);
  await spawning;
  const disposal = f.host.dispose();
  assert.ok(disposal instanceof Promise);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(child.killed, false);
  releaseReady();
  await Promise.all([opening, disposal]);
  assert.equal(child.killed, true);
});

test("closeBotPanes shares serial shutdown with dispose", async () => {
  let owner;
  const f = fixture({ owner: () => owner });
  owner = f.owner;
  await f.host.openForBot("bot-1");
  await f.host.openForBot("bot-1");
  await f.host.openForBot("bot-2");
  let releaseKill;
  f.children[0].kill = () => new Promise((resolve) => { releaseKill = resolve; });
  const closing = f.host.closeBotPanes("bot-1");
  const disposal = f.host.dispose();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.children.slice(1).map((child) => child.killed), [false, false]);
  releaseKill();
  await Promise.all([closing, disposal]);
  assert.deepEqual(f.children.slice(1).map((child) => child.killed), [true, true]);
});

test("pty exited settles on worker exit after the shell exit notification", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quit-pty-"));
  const modulePath = path.join(dir, "pty.cjs");
  fs.writeFileSync(modulePath, 'exports.spawn = () => ({ onData() {}, onExit(listener) { this.exit = listener; }, kill() { setImmediate(() => this.exit({ exitCode: 0 })); } });\n');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pty = spawnTerminalPty(modulePath, "fake", [], {});
  t.after(() => pty.kill().catch(() => {}));
  await pty.ready;
  assert.ok(pty.exited instanceof Promise);
  let workerExited = false;
  let shellExited = false;
  void pty.exited.then(() => { workerExited = true; });
  pty.onExit(() => { shellExited = true; assert.equal(workerExited, false); });
  await pty.kill();
  await pty.exited;
  assert.equal(shellExited, true);
  assert.equal(workerExited, true);
});

test("rejects iframe, foreign window and navigated renderer on every action", async () => {
  const f = fixture();
  const session = await f.host.open(f.event, f.input);
  for (const event of [{ ...f.event, senderFrame: { url: f.owner.mainFrame.url } }, { ...f.event, sender: {} }]) {
    await assert.rejects(f.host.open(event, f.input), /Untrusted/);
    assert.throws(() => f.host.write(event, session.id, "x"), /Untrusted/);
    assert.throws(() => f.host.resize(event, session.id, 80, 24), /Untrusted/);
  }
  f.owner.mainFrame.url = "https://example.com";
  assert.throws(() => f.host.write(f.event, session.id, "x"), /Untrusted/);
  f.children[0].data("secret");
  assert.equal(f.events.length, 0);
});

test("concurrent opens share one shell and reopening replays bounded sequenced output", async () => {
  const f = fixture();
  const [first, second] = await Promise.all([f.host.open(f.event, f.input), f.host.open(f.event, f.input)]);
  assert.equal(first.id, second.id);
  assert.equal(f.children.length, 1);
  f.children[0].data("x".repeat(300000));
  f.children[0].data("tail");
  const replay = await f.host.open(f.event, f.input);
  assert.equal(replay.output.length, 256 * 1024);
  assert.ok(replay.output.endsWith("tail"));
  assert.equal(replay.seq, 2);
  assert.equal(f.events[1][1].seq, 2);
  assert.equal(f.children[0].killed, false);
});

test("streaming bounded history avoids copying the retained output on every chunk", async (t) => {
  const f = fixture();
  t.after(() => f.host.dispose());
  const { id } = await f.host.open(f.event, f.input);
  const limit = 256 * 1024;
  const alternate = "\x1b[?1049h";
  const read = () => {
    const { snapshot, stop } = f.host.watchBot(f.input.botId, id, {});
    stop();
    return snapshot.output;
  };
  const slice = String.prototype.slice;
  let base = "";
  const feed = (chunk) => {
    base = slice.call(base + chunk, -limit);
    f.children[0].data(chunk);
  };
  feed(alternate);
  feed("\x1bP" + "x".repeat(limit - alternate.length - 4) + "\x1b\\");
  assert.equal(read(), base);
  let trims = 0;
  const spy = t.mock.method(String.prototype, "slice", function (start, end) {
    if (start === -limit && this.length > limit) trims += 1;
    return slice.call(this, start, end);
  });
  try {
    for (const chunk of ["", "한🙂", "é", "界".repeat(1024), "끝"]) feed(chunk);
  } finally {
    spy.mock.restore();
  }
  assert.equal(read(), alternate + base);
  assert.equal((await f.host.open(f.event, f.input)).output, alternate + base);
  const exitAlternate = "\x1b[?1049l";
  feed("\x1bP" + "🙂" + "界".repeat(limit - exitAlternate.length - 3) + "\x1b\\" + exitAlternate);
  assert.equal(base.charCodeAt(0), 0xde42);
  assert.equal(read(), base);
  assert.equal(trims, 0);
});

test("replay reads leave no extra history behind", async (t) => {
  const f = fixture();
  t.after(() => f.host.dispose());
  v8.setFlagsFromString("--expose-gc");
  const gc = vm.runInNewContext("gc");
  const heap = () => { gc(); gc(); return process.memoryUsage().heapUsed; };
  const panes = 8;
  const ids = [];
  for (let i = 0; i < panes; i += 1) ids.push((await f.host.open(f.event, { ...f.input, botId: `bot-${i}` })).id);
  const write = (pane, step) => f.children[pane].data(String.fromCharCode(65 + (step % 26)).repeat(4096));
  const readAll = () => ids.forEach((id, i) => {
    const { snapshot, stop } = f.host.watchBot(`bot-${i}`, id, {});
    stop();
    assert.equal(snapshot.output.length, 256 * 1024);
  });
  for (let i = 0; i < panes; i += 1) for (let step = 0; step < 66; step += 1) write(i, step);
  readAll();
  for (let i = 0; i < panes; i += 1) for (let step = 66; step < 129; step += 1) write(i, step);
  const before = heap();
  readAll();
  readAll();
  const kept = heap() - before;
  assert.ok(kept < 512 * 1024, `reads kept ${kept} bytes across ${panes} panes`);
});

for (const [name, big, spinner] of [["short progress writes", 0, 0], ["a large write followed by short ones", 250 * 1024, 0], ["a spinner paused mid-block", 0, 2047]]) {
  test(`${name} keep history near its byte limit`, async (t) => {
    const f = fixture();
    t.after(() => f.host.dispose());
    v8.setFlagsFromString("--expose-gc");
    const gc = vm.runInNewContext("gc");
    const heap = () => { gc(); gc(); return process.memoryUsage().heapUsed; };
    const panes = 8;
    const limit = 256 * 1024;
    for (let i = 0; i < panes; i += 1) await f.host.open(f.event, { ...f.input, botId: `bot-${i}` });
    f.owner.send = () => {};
    const before = heap();
    for (let i = 0; i < panes; i += 1) {
      for (let step = 0; step < limit / 64; step += 1) f.children[i].data(`\rProcessed ${step}`.padEnd(64));
      if (big) f.children[i].data(`big ${i}`.padEnd(big, "z"));
      for (let step = 0; step < limit / 128; step += 1) f.children[i].data(`\rTick ${step}`.padEnd(64));
      for (let step = 0; step < spinner; step += 1) f.children[i].data(`\r${"|/-\\"[step % 4]}`);
    }
    const kept = heap() - before;
    assert.ok(kept < panes * limit * 1.25, `history kept ${kept} bytes across ${panes} panes`);
  });
}

test("terminal history keeps under one block of text beyond its replay", () => {
  const limit = 256 * 1024;
  const wide = "한" + "x".repeat(4093);
  const writes = [
    ["4 KiB writes with wide text, then a pause", [...Array(66).fill(wide), "\r"]],
    ["tiny spinner writes", Array.from({ length: limit + 2047 }, (_, i) => "|/-\\"[i % 4])],
    ["alternating 1 and 4,095 units", Array.from({ length: 4097 }, (_, i) => (i % 2 ? "y".repeat(4095) : "z"))],
    ["a write just over 8 KiB", [..."a".repeat(64).split("").map(() => "b".repeat(4096)), "c".repeat(8193)]],
    ["one write over the limit", ["d".repeat(limit + 1)]],
  ];
  for (const [name, chunks] of writes) {
    const history = createOutputHistory();
    let expected = "";
    for (const chunk of chunks) {
      history.append(chunk);
      expected = (expected + chunk).slice(-limit);
    }
    assert.equal(history.read(), expected, name);
    assert.ok(history.stored() - expected.length < 2048, `${name}: stored ${history.stored()} for ${expected.length}`);
  }
});

test("history names the size each piece was written at, once there was more than one", async (t) => {
  const f = fixture();
  t.after(() => f.host.dispose());
  const { id } = await f.host.open(f.event, f.input);
  const [child] = f.children;
  const again = () => f.host.open(f.event, f.input);
  await f.host.resize(f.event, id, 120, 30);
  child.data("wide");
  await f.host.resize(f.event, id, 120, 30);
  assert.equal("sizes" in await again(), false);
  await f.host.resize(f.event, id, 90, 30);
  await f.host.resize(f.event, id, 48, 30);
  const wide = { at: 0, cols: 120, rows: 30 };
  assert.deepEqual((await again()).sizes, [wide, { at: 4, cols: 48, rows: 30 }]);
  await f.host.resize(f.event, id, 120, 30);
  assert.equal("sizes" in await again(), false);
  await f.host.resize(f.event, id, 48, 30);
  child.data("narrow");
  await f.host.resize(f.event, id, 100, 20);
  const sizes = [wide, { at: 4, cols: 48, rows: 30 }, { at: 10, cols: 100, rows: 20 }];
  assert.deepEqual((await again()).sizes, sizes);
  const watch = f.host.watchBot("bot-1", id, { send: () => 0, end() {}, drop() {} });
  watch.stop();
  assert.deepEqual(watch.snapshot.sizes, sizes);
});

test("trimmed history keeps the size of its first piece, also behind a full-screen switch", async (t) => {
  const f = fixture();
  t.after(() => f.host.dispose());
  const { id } = await f.host.open(f.event, f.input);
  const [child] = f.children;
  await f.host.resize(f.event, id, 120, 30);
  child.data("a".repeat(200_000));
  await f.host.resize(f.event, id, 48, 30);
  child.data("b".repeat(200_000));
  await f.host.resize(f.event, id, 100, 30);
  child.data("c".repeat(100_000));
  const pieces = ({ output, sizes }) => sizes.map(({ at, cols }, n) => [cols, [...new Set(output.slice(at, sizes[n + 1]?.at))].join("")]);
  assert.deepEqual(pieces(await f.host.open(f.event, f.input)), [[48, "b"], [100, "c"]]);
  child.data("\x1b[?1049h");
  child.data("c".repeat(1_000));
  const full = await f.host.open(f.event, f.input);
  assert.equal(full.output.slice(0, 9), "\x1b[?1049hb");
  assert.equal(full.output.slice(full.sizes[1].at - 1, full.sizes[1].at + 1), "bc");
});

test("reads the parsed screen with a stable generation and no side effects", async () => {
  const f = fixture();
  const session = await f.host.open(f.event, f.input);
  f.children[0].data("hello\x1b[2J\x1b[Hworld\r\nnext");
  const before = f.children[0].writes.length;
  const read = f.host.read(f.event, session.id);
  assert.equal(read.sessionId, session.id);
  assert.equal(read.generation, 1);
  assert.equal(read.cwd, os.tmpdir());
  assert.equal(read.seq, 1);
  assert.match(read.screenText, /^world\nnext/u);
  assert.equal(f.children[0].writes.length, before);
  assert.equal(f.events.some(([channel]) => channel === "terminal:attention"), false);
});

test("readBot binds a snapshot to the bot and confirmed sends reject stale sessions", async () => {
  const f = fixture();
  const session = await f.host.open(f.event, f.input);
  const read = f.host.readBot("bot-1");
  assert.equal(read.sessionId, session.id);
  assert.equal(read.generation, 1);
  assert.throws(() => f.host.sendBot("bot-1", { sessionId: session.id, generation: 0, text: "echo stale\r" }), /stale/);
  assert.throws(() => f.host.sendBot("bot-1", { sessionId: session.id, generation: 1, text: "cancel\x03" }), /Ctrl\+C/);
  f.host.sendBot("bot-1", { sessionId: session.id, generation: 1, text: "echo ok\r" });
  assert.deepEqual(f.children[0].writes, ["echo ok\r"]);
  const replaced = await f.host.open(f.event, { ...f.input, restart: true });
  assert.equal(f.host.readBot("bot-1").generation, 2);
  assert.throws(() => f.host.sendBot("bot-1", { sessionId: session.id, generation: 1, text: "old\r" }), /stale/);
  assert.notEqual(replaced.id, session.id);
});

test("validates writes, dimensions, ownership and explicit restart", async () => {
  const f = fixture();
  const first = await f.host.open(f.event, f.input);
  assert.throws(() => f.host.write(f.event, "wrong", "x"), /Unknown/);
  assert.throws(() => f.host.write(f.event, first.id, "x".repeat(65537)), /Invalid/);
  assert.throws(() => f.host.resize(f.event, first.id, Infinity, 24), /Invalid/);
  f.host.write(f.event, first.id, "git status\r");
  assert.deepEqual(f.children[0].writes, ["git status\r"]);
  // Explicit restart replaces a live session (Restart here).
  const replaced = await f.host.open(f.event, { ...f.input, restart: true });
  assert.notEqual(replaced.id, first.id);
  assert.equal(f.children[0].killed, true);
  assert.equal(f.children.length, 2);
  f.children[1].exit({ exitCode: 7 });
  assert.equal((await f.host.open(f.event, f.input)).exitCode, 7);
  assert.throws(() => f.host.write(f.event, replaced.id, "x"), /exited/);
  const next = await f.host.open(f.event, { ...f.input, restart: true });
  assert.notEqual(next.id, replaced.id);
  f.host.dispose();
  assert.equal(f.children[1].killed, false);
  assert.equal(f.children[2].killed, true);
  await assert.rejects(f.host.open(f.event, f.input), /shutting down/);
});

test("needsFolder resolution does not spawn a shell", async () => {
  const events = [];
  const owner = { id: 1, mainFrame: { url: "http://127.0.0.1:8799/" }, getURL: () => "http://127.0.0.1:8799/", isDestroyed: () => false, send: (...args) => events.push(args) };
  const event = { sender: owner, senderFrame: owner.mainFrame };
  const children = [];
  const host = createTerminalHost({
    authorize: (caller) => { if (!trustedTerminalSender(caller, owner, "http://127.0.0.1:8799")) throw new Error("Untrusted"); },
    resolveCwd: async () => ({ needsFolder: true, reason: "explicit-unavailable" }),
    platform: "linux",
    env: { SHELL: "/bin/sh" },
    loadPty: () => ({ spawn: () => { const child = {}; children.push(child); return child; } }),
  });
  const result = await host.open(event, { botId: "bot-1", cols: 80, rows: 24 });
  assert.deepEqual(result, { needsFolder: true, reason: "explicit-unavailable" });
  assert.equal(children.length, 0);
});

test("removes app and provider secrets from the shell environment", () => {
  assert.deepEqual(terminalEnvironment({ PATH: "bin", HOME: "home", OMB_COMMS_TOKEN: "secret", ANTHROPIC_API_KEY: "secret", AWS_SECRET_ACCESS_KEY: "secret", ELECTRON_RUN_AS_NODE: "1", NODE_OPTIONS: "bad", GITHUB_TOKEN: "secret" }), { PATH: "bin", HOME: "home" });
});

test("navigation during folder resolution cannot spawn a shell", async () => {
  const f = fixture();
  const task = f.host.open(f.event, f.input);
  f.owner.mainFrame.url = "https://example.com";
  await assert.rejects(task, /Untrusted/);
  assert.equal(f.children.length, 0);
});

test("cancels an abandoned open before spawning a shell", async () => {
  let releaseFolder;
  const folder = new Promise((resolve) => { releaseFolder = resolve; });
  const f = fixture();
  const host = createTerminalHost({
    authorize: (caller) => { if (!trustedTerminalSender(caller, f.owner, "http://127.0.0.1:8799")) throw new Error("Untrusted"); },
    resolveCwd: async () => { await folder; return os.tmpdir(); },
    platform: "linux",
    env: { SHELL: "/bin/sh" },
    loadPty: () => ({ spawn: () => { throw new Error("spawned after cancel"); } }),
  });
  const opening = host.open(f.event, f.input);
  assert.equal(host.cancelOpen(f.event, f.input.botId), true);
  releaseFolder();
  await assert.rejects(opening, /cancelled/);
  assert.equal(host.cancelOpen(f.event, f.input.botId), false);
});

test("retires a worker when its open is cancelled during readiness", async () => {
  let releaseReady;
  const ready = new Promise((resolve) => { releaseReady = resolve; });
  let spawnedResolve;
  const spawned = new Promise((resolve) => { spawnedResolve = resolve; });
  const events = [];
  const owner = { id: 1, mainFrame: {}, send: (...args) => events.push(args) };
  const event = { sender: owner, senderFrame: owner.mainFrame };
  const child = { onData() {}, onExit() {}, ready, write() {}, resize() {}, killed: false, kill() { this.killed = true; } };
  const host = createTerminalHost({
    authorize() {},
    resolveCwd: async () => os.tmpdir(),
    platform: "linux",
    env: { SHELL: "/bin/sh" },
    loadPty: () => ({ spawn: () => { spawnedResolve(); return child; } }),
  });
  const opening = host.open(event, { botId: "readiness-cancel", cols: 80, rows: 24 });
  const cancelled = assert.rejects(opening, /cancelled/);
  await spawned;
  assert.equal(host.cancelOpen(event, "readiness-cancel"), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(child.killed, false);
  releaseReady();
  await cancelled;
  assert.equal(child.killed, true);
  assert.equal(events.some(([channel]) => channel === "terminal:attention"), false);
});

test("shutdown during folder resolution cannot spawn a shell", async () => {
  const f = fixture();
  const task = f.host.open(f.event, f.input);
  f.host.dispose();
  await assert.rejects(task, /shutting down/);
  assert.equal(f.children.length, 0);
});

test("restart keeps the old session when the new folder is unavailable", async () => {
  const events = [];
  const owner = { id: 1, mainFrame: { url: "http://127.0.0.1:8799/" }, getURL: () => "http://127.0.0.1:8799/", isDestroyed: () => false, send: (...args) => events.push(args) };
  const event = { sender: owner, senderFrame: owner.mainFrame };
  const children = [];
  let resolveCalls = 0;
  const host = createTerminalHost({
    authorize: (caller) => { if (!trustedTerminalSender(caller, owner, "http://127.0.0.1:8799")) throw new Error("Untrusted"); },
    resolveCwd: async () => {
      resolveCalls += 1;
      if (resolveCalls === 1) return os.tmpdir();
      return { needsFolder: true, reason: "explicit-unavailable" };
    },
    platform: "linux",
    env: { SHELL: "/bin/sh" },
    loadPty: () => ({ spawn: () => {
      const child = { writes: [], sizes: [], killed: false, onData(cb) { this.data = cb; }, onExit(cb) { this.exit = cb; }, write(data) { this.writes.push(data); }, resize(...size) { this.sizes.push(size); }, kill() { this.killed = true; } };
      children.push(child);
      return child;
    } }),
  });
  const first = await host.open(event, { botId: "bot-1", cols: 80, rows: 24 });
  const blocked = await host.open(event, { botId: "bot-1", cols: 80, rows: 24, restart: true });
  assert.deepEqual(blocked, { needsFolder: true, reason: "explicit-unavailable" });
  assert.equal(children[0].killed, false);
  const resumed = await host.open(event, { botId: "bot-1", cols: 80, rows: 24 });
  assert.equal(resumed.id, first.id);
  assert.equal(children.length, 1);
});

test("restart keeps the old session when replacement startup fails", async () => {
  const children = [];
  const owner = { id: 1, mainFrame: {}, send() {} };
  const event = { sender: owner, senderFrame: owner.mainFrame };
  const host = createTerminalHost({
    authorize() {}, resolveCwd: async () => os.tmpdir(), platform: "linux", env: { SHELL: "/bin/sh" },
    loadPty: () => ({ spawn: () => {
      if (children.length > 0) throw new Error("spawn failed");
      const child = { killed: false, onData() {}, onExit() {}, ready: Promise.resolve(), write() {}, resize() {}, kill() { this.killed = true; } };
      children.push(child);
      return child;
    } }),
  });
  const first = await host.open(event, { botId: "spawn-failure", cols: 80, rows: 24 });
  await assert.rejects(host.open(event, { botId: "spawn-failure", cols: 80, rows: 24, restart: true }), /spawn failed/);
  assert.equal(children[0].killed, false);
  assert.equal((await host.open(event, { botId: "spawn-failure", cols: 80, rows: 24 })).id, first.id);
  assert.equal(children.length, 1);
});

test("does not expose a session before its worker is ready", async () => {
  let resolveReady;
  const ready = new Promise((resolve) => { resolveReady = resolve; });
  const child = { onData() {}, onExit() {}, ready, write() {}, resize() {}, kill() {} };
  const owner = { id: 1, mainFrame: {}, send() {} };
  const event = { sender: owner, senderFrame: owner.mainFrame };
  const host = createTerminalHost({
    authorize() {}, resolveCwd: async () => os.tmpdir(), platform: "linux", env: { SHELL: "/bin/sh" },
    loadPty: () => ({ spawn: () => child }),
  });
  const opening = host.open(event, { botId: "ready", cols: 80, rows: 24 });
  await new Promise((resolve) => setImmediate(resolve));
  let settled = false;
  void opening.finally(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  resolveReady();
  const session = await opening;
  assert.equal(session.id.length > 0, true);
});

test("gives a cold Windows worker a longer readiness grace period", () => {
  assert.equal(terminalReadyTimeoutMs("win32"), 15_000);
  assert.equal(terminalReadyTimeoutMs("linux"), 5_000);
});

function outputFixture(t) {
  const opened = [];
  const f = fixture({ owner: () => f.owner,
    paneCleanup: { start() {}, opened: pane => opened.push(pane), closed() {}, dispose() {} } });
  t.after(() => f.host.dispose());
  return { ...f, opened };
}

test("an unseen helper keeps its bell private and reports its exit", async t => {
  const f = outputFixture(t);
  const { sessionId } = await f.host.openForBot("bot-1", { command: "codex go" });
  f.host.write(f.event, sessionId, "go\r");
  f.children[0].data("work\x07");
  f.children[0].exit({ exitCode: 0 });
  assert.equal(f.events.some(([name]) => name === "terminal:data"), false);
  assert.equal(f.events.some(([name]) => name === "terminal:attention"), false);
  assert.equal(f.events.find(([name]) => name === "terminal:exit")?.[1].exitCode, 0);
});

test("ordinary worker screens need no styled snapshots on a stall check", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const f = outputFixture(t);
  await f.host.openForBot("bot-1", { command: "codex go" });
  f.children[0].data("codex go\r\n\x1b[31mworking\x1b[0m\r\n› ");
  const snap = t.mock.method(f.opened[0].screen, "snapshot");
  const read = t.mock.method(f.opened[0].screen, "text");
  t.mock.timers.tick(10_000);
  assert.ok(read.mock.callCount() > 0);
  assert.equal(snap.mock.callCount(), 0);
});

for (const pending of [false, true]) test(`a worker reads its screen once per output chunk, pending line=${pending}`, async t => {
  const f = outputFixture(t);
  await f.host.openForBot("bot-1", { command: "claude go" });
  if (pending) f.opened[0].line = Promise.resolve();
  const read = t.mock.method(f.opened[0].screen, "text");
  f.children[0].data("• Working (esc to interrupt)");
  assert.equal(read.mock.callCount(), 1);
});

test("a card receipt shares the worker's screen read", async t => {
  const f = outputFixture(t);
  await f.host.openForBot("bot-1", { command: "codex go" });
  const pane = f.opened[0];
  pane.waits = true;
  await f.host.write(f.event, pane.id, "task\r");
  assert.ok(pane.accept);
  const read = t.mock.method(pane.screen, "text");
  f.children[0].data("› task");
  assert.equal(read.mock.callCount(), 1);
});

test("a mounted terminal keeps even a hidden burst longer than its scrollback", async t => {
  const f = outputFixture(t);
  const { sessionId } = await f.host.openForBot("bot-1", { command: "codex go" });
  f.host.watch(f.event, sessionId);
  await f.host.open(f.event, { ...f.input, sessionId });
  f.host.watch(f.event, null);
  f.children[0].data("wide");
  f.host.resize(f.event, sessionId, 80, 24);
  const gap = "\x1b[31m" + "\x1b[0m".repeat(65536) + "four\r\n";
  f.children[0].data(gap);
  f.host.resize(f.event, sessionId, 80, 22);
  f.children[0].data("end");
  f.children[0].exit({ exitCode: 0 });
  f.host.watch(f.event, sessionId);
  const sent = f.events.flatMap(([channel, event]) => channel === "terminal:data" ? [event] : []);
  const replay = sent.map(e => e.data).join("");
  assert.equal(replay.length, gap.length + 7);
  assert.equal(replay, "wide" + gap + "end");
  assert.deepEqual(sent.map(e => e.sizes), [
    [{ at: 0, cols: 120, rows: 30 }, { at: 4, cols: 80, rows: 24 }],
    [{ at: 0, cols: 80, rows: 22 }],
  ]);
});

test("worker output joins the open snapshot once and keeps reaching other screens", async t => {
  const f = outputFixture(t);
  const { sessionId } = await f.host.openForBot("bot-1", { command: "codex go" });
  const data = text => f.children[0].data(text);
  const other = [];
  const view = f.host.watchBot("bot-1", sessionId, { send: event => other.push(event.data), end() {}, drop() {} });
  const sent = () => f.events.filter(([channel]) => channel === "terminal:data").map(([, event]) => event);
  data("one\r\n");
  assert.deepEqual(sent(), []);
  const opening = f.host.open(f.event, { ...f.input, sessionId });
  data("two\r\n");
  const snap = await opening;
  f.host.resize(f.event, sessionId, 80, 24);
  f.host.watch(f.event, sessionId);
  data("three\r\n");
  f.host.watch(f.event, null);
  const before = sent().length;
  data("four\r\n");
  assert.equal(sent().length, before);
  f.host.watch(f.event, sessionId);
  f.host.resize(f.event, sessionId, 72, 21);
  data("five\r\n");
  view.stop();
  assert.equal(other.join(""), "one\r\ntwo\r\nthree\r\nfour\r\nfive\r\n");
  assert.equal(snap.output + sent().filter(e => e.seq > snap.seq).map(e => e.data).join(""), other.join(""));
  assert.deepEqual(sent()[0].sizes, [{ at: 0, cols: 120, rows: 30 }, { at: 5, cols: 80, rows: 24 }]);
  assert.deepEqual(sent().at(-1).sizes, [{ at: 0, cols: 72, rows: 21 }]);
});

test("emits one terminal attention event for a bell or exit", async () => {
  const f = fixture();
  const session = await f.host.open(f.event, f.input);
  f.host.write(f.event, session.id, "command\r");
  f.children[0].data("\x07");
  f.children[0].exit({ exitCode: 0 });
  const attention = f.events.filter(([channel]) => channel === "terminal:attention");
  assert.deepEqual(attention, [["terminal:attention", { id: session.id, botId: "bot-1", reason: "bell" }]]);
});

test("rearms terminal attention after a new command", async () => {
  const f = fixture();
  const session = await f.host.open(f.event, f.input);
  f.host.write(f.event, session.id, "first\r");
  f.children[0].data("\x07");
  f.host.write(f.event, session.id, "next\r");
  f.children[0].data("\x07");
  assert.deepEqual(
    f.events.filter(([channel]) => channel === "terminal:attention"),
    [
      ["terminal:attention", { id: session.id, botId: "bot-1", reason: "bell" }],
      ["terminal:attention", { id: session.id, botId: "bot-1", reason: "bell" }],
    ],
  );
});

test("a confirmed bot send never arms the user's terminal alert", async () => {
  const f = fixture();
  const session = await f.host.open(f.event, f.input);
  f.host.sendBot("bot-1", { sessionId: session.id, generation: 1, text: "first\r" });
  f.children[0].data("\x07");
  assert.equal(f.events.some(([channel]) => channel === "terminal:attention"), false);
  f.host.write(f.event, session.id, "mine\r");
  f.children[0].data("\x07");
  assert.equal(f.events.filter(([channel]) => channel === "terminal:attention").length, 1);
  f.host.dispose();
});

test("keeps OSC title terminators and split ANSI sequences out of attention", async () => {
  const f = fixture({ activityCoalesceMs: 5 });
  const session = await f.host.open(f.event, f.input);
  f.children[0].data("\x1b]0;Orbit");
  f.children[0].data(" terminal\x07\x1b[31");
  f.children[0].data("m\x1b[?25l");
  await wait(15);
  assert.equal(f.events.some(([channel]) => channel === "terminal:attention"), false);
  f.host.write(f.event, session.id, "claude\r");
  f.children[0].data("response without a bell");
  await wait(15);
  assert.equal(f.events.filter(([channel]) => channel === "terminal:attention").at(-1)?.[1].reason, "activity");
  f.host.dispose();
});

test("does not notify for an initial prompt, replay, or resize before a command", async () => {
  const f = fixture({ activityCoalesceMs: 5 });
  const session = await f.host.open(f.event, f.input);
  f.children[0].data("PS C:\\workspace> \x07");
  await wait(15);
  f.host.resize(f.event, session.id, 100, 30);
  const replay = await f.host.open(f.event, f.input);
  assert.equal(replay.id, session.id);
  await wait(15);
  assert.equal(f.events.some(([channel]) => channel === "terminal:attention"), false);
  f.host.dispose();
});

test("reports delayed ordinary text without requiring a BEL or a new Enter", async () => {
  const f = fixture({ activityCoalesceMs: 5 });
  const session = await f.host.open(f.event, f.input);
  f.host.write(f.event, session.id, "claude\r");
  f.children[0].data("delayed response");
  await wait(15);
  assert.deepEqual(f.events.filter(([channel]) => channel === "terminal:attention").map(([, value]) => value), [
    { id: session.id, botId: "bot-1", reason: "activity" },
  ]);
  f.host.dispose();
});

test("coalesces output, suppresses input echo and rearms after acknowledgement cooldown", async () => {
  let clock = 1_000;
  const f = fixture({ activityCoalesceMs: 5, attentionCooldownMs: 3_000, now: () => clock });
  const session = await f.host.open(f.event, f.input);
  f.host.write(f.event, session.id, "ls\r");
  f.children[0].data("ls\r\n");
  await wait(15);
  assert.equal(f.events.some(([channel]) => channel === "terminal:attention"), false);
  f.children[0].data("first");
  f.children[0].data(" second");
  await wait(15);
  assert.equal(f.events.filter(([channel]) => channel === "terminal:attention").length, 1);
  f.host.acknowledge(f.event, session.id);
  f.children[0].data("during cooldown");
  await wait(15);
  assert.equal(f.events.filter(([channel]) => channel === "terminal:attention").length, 1);
  clock += 3_001;
  f.host.write(f.event, session.id, "next\r");
  f.children[0].data("later output");
  await wait(15);
  assert.equal(f.events.filter(([channel]) => channel === "terminal:attention").length, 2);
  assert.equal(f.events.at(-1)?.[1].reason, "activity");
  f.host.resize(f.event, session.id, 100, 30);
  const replay = await f.host.open(f.event, f.input);
  assert.equal(replay.id, session.id);
  assert.equal(f.events.filter(([channel]) => channel === "terminal:attention").length, 2);
  f.host.dispose();
});

test("waits for a redrawing full-screen app to go quiet before reporting activity", async (t) => {
  const f = fixture({ activityCoalesceMs: 20 });
  const session = await f.host.open(f.event, f.input);
  // Real 10 ms gaps against a 20 ms settle race Windows' ~16 ms timer tick; drive the clock instead.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  f.host.write(f.event, session.id, "\r");
  for (let frame = 0; frame < 5; frame += 1) {
    f.children[0].data(`\x1b[?2026h\x1b[5;1Hworking ${frame}\x1b[?2026l`);
    f.host.write(f.event, session.id, "\x1b[<35;10;5M");
    t.mock.timers.tick(10);
  }
  assert.equal(f.events.some(([channel]) => channel === "terminal:attention"), false);
  t.mock.timers.tick(40);
  assert.deepEqual(f.events.filter(([channel]) => channel === "terminal:attention").map(([, value]) => value.reason), ["activity"]);
  f.host.dispose();
});

test("a later submit still reaches the PTY after a full-screen settle and acknowledgement", async () => {
  let clock = 1_000;
  const f = fixture({ activityCoalesceMs: 5, attentionCooldownMs: 3_000, now: () => clock });
  const session = await f.host.open(f.event, f.input);
  f.host.write(f.event, session.id, "first\r");
  f.children[0].data("\x1b[?1049h\x1b[?2026hdone\x1b[?2026l");
  await wait(15);
  assert.equal(f.events.filter(([channel]) => channel === "terminal:attention").length, 1);
  f.host.acknowledge(f.event, session.id);
  f.host.write(f.event, session.id, "second");
  f.host.write(f.event, session.id, "\r");
  f.host.write(f.event, session.id, "\n");
  assert.deepEqual(f.children[0].writes, ["first\r", "second", "\r", "\n"]);
  f.children[0].data("during cooldown after submit");
  await wait(15);
  assert.equal(f.events.filter(([channel]) => channel === "terminal:attention").length, 2);
  f.host.acknowledge(f.event, session.id);
  f.host.write(f.event, session.id, "\x1b[13u");
  f.children[0].data("kitty submit");
  await wait(15);
  assert.equal(f.events.filter(([channel]) => channel === "terminal:attention").length, 3);
  f.host.dispose();
});

test("reattaching a trimmed full-screen session restores the alt screen and forces a repaint", async () => {
  const f = fixture();
  const session = await f.host.open(f.event, f.input);
  f.children[0].data("\x1b[?1049h");
  f.children[0].data("x".repeat(300000));
  const replay = await f.host.open(f.event, f.input);
  assert.equal(replay.id, session.id);
  assert.ok(replay.output.startsWith("\x1b[?1049h"));
  assert.deepEqual(f.children[0].sizes, [[80, 23], [80, 24]]);
  f.children[0].data("\x1b[?1049l");
  const inline = await f.host.open(f.event, f.input);
  assert.ok(!inline.output.startsWith("\x1b[?1049h"));
  assert.equal(f.children[0].sizes.length, 2);
});

test("snapshots active DEC private modes and clears reset modes", async () => {
  const f = fixture();
  const session = await f.host.open(f.event, f.input);
  f.children[0].data("\x1b[?1049h\x1b[?1000h\x1b[?1006h" + "x".repeat(300000));
  const active = await f.host.open(f.event, f.input);
  assert.equal(active.id, session.id);
  assert.ok(active.output.startsWith("\x1b[?1049h"));
  assert.deepEqual(active.modes, [1000, 1006, 1049]);

  f.children[0].data("\x1b[?1000l");
  const cleared = await f.host.open(f.event, f.input);
  assert.deepEqual(cleared.modes, [1006, 1049]);
  assert.deepEqual(cleared.resetModes, [1000]);
});

test("does not notify for a typed echo before command submission", async () => {
  const f = fixture({ activityCoalesceMs: 5 });
  const session = await f.host.open(f.event, f.input);
  f.host.write(f.event, session.id, "typed");
  f.children[0].data("typed");
  await wait(15);
  assert.equal(f.events.some(([channel]) => channel === "terminal:attention"), false);
  f.host.dispose();
});

test("contains oversized CSI counts without dropping the PTY data event", async () => {
  const f = fixture();
  const session = await f.host.open(f.event, f.input);
  assert.doesNotThrow(() => f.children[0].data("\x1b[200000@safe"));
  assert.equal(f.events.at(-1)?.[0], "terminal:data");
  assert.equal((await f.host.read(f.event, session.id)).seq, 1);
  f.host.dispose();
});

test("exposes the ANSI parser as a stateful split-stream fixture", () => {
  const parser = createTerminalOutputParser();
  assert.deepEqual(parser.consume("\x1b]0;title"), { text: "", bell: false });
  assert.deepEqual(parser.consume("\x07answer"), { text: "answer", bell: false });
  assert.deepEqual(parser.consume("\x07"), { text: "", bell: true });
  assert.deepEqual(parser.consume("\x1b]0;split"), { text: "", bell: false });
  assert.deepEqual(parser.consume("\x1b"), { text: "", bell: false });
  assert.deepEqual(parser.consume("\\response"), { text: "response", bell: false });
});

test("treats pane output forwarded through the owning PTY as provider-neutral activity", async () => {
  const f = fixture({ activityCoalesceMs: 5 });
  const session = await f.host.open(f.event, f.input);
  f.host.write(f.event, session.id, "tmux -CC\r");
  f.children[0].data("%output %1 pane response\r\n");
  await wait(15);
  assert.deepEqual(f.events.filter(([channel]) => channel === "terminal:attention").map(([, value]) => value), [
    { id: session.id, botId: "bot-1", reason: "activity" },
  ]);
  f.host.dispose();
});

test("returns the replacement before the old worker shutdown acknowledgement", async () => {
  let releaseKill;
  const killAck = new Promise((resolve) => { releaseKill = resolve; });
  // open stats the folder on the libuv threadpool before it spawns, so a fixed
  // count of event-loop turns can run out first; wait for the spawn itself
  let secondSpawned;
  const replacementSpawned = new Promise((resolve) => { secondSpawned = resolve; });
  const children = [];
  const makeChild = (kill = () => {}) => ({ onData() {}, onExit() {}, ready: Promise.resolve(), write() {}, resize() {}, kill });
  const owner = { id: 1, mainFrame: {}, send() {} };
  const event = { sender: owner, senderFrame: owner.mainFrame };
  const host = createTerminalHost({
    authorize() {}, resolveCwd: async () => os.tmpdir(), platform: "linux", env: { SHELL: "/bin/sh" },
    loadPty: () => ({ spawn: () => {
      const child = makeChild(children.length === 0 ? () => { children[0].killed = true; return killAck; } : undefined);
      child.killed = false;
      children.push(child);
      if (children.length === 2) secondSpawned();
      return child;
    } }),
  });
  const first = await host.open(event, { botId: "shutdown-ack", cols: 80, rows: 24 });
  let settled = false;
  const replacement = host.open(event, { botId: "shutdown-ack", cols: 80, rows: 24, restart: true }).finally(() => { settled = true; });
  await replacementSpawned;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(children.length, 2);
  assert.equal(children[0].killed, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, true);
  releaseKill();
  const next = await replacement;
  assert.notEqual(next.id, first.id);
});

test("drops delayed output and exit events from a retired session", async () => {
  const f = fixture();
  const first = await f.host.open(f.event, f.input);
  const replacement = await f.host.open(f.event, { ...f.input, restart: true });
  f.events.length = 0;
  f.children[0].data("stale output");
  f.children[0].exit({ exitCode: 7 });
  assert.equal(f.events.some(([channel]) => channel === "terminal:data" || channel === "terminal:exit"), false);
  assert.equal((await f.host.readBot("bot-1")).sessionId, replacement.id);
  assert.notEqual(replacement.id, first.id);
});

test("a restart requested during startup uses its explicit target", async () => {
  let releaseFolder;
  const folder = new Promise((resolve) => { releaseFolder = resolve; });
  const children = [];
  const owner = { id: 1, mainFrame: {}, send() {} };
  const event = { sender: owner, senderFrame: owner.mainFrame };
  const host = createTerminalHost({
    authorize() {},
    resolveCwd: async () => { await folder; return os.tmpdir(); },
    platform: "linux", env: { SHELL: "/bin/sh" },
    loadPty: () => ({ spawn: () => {
      const child = { onData() {}, onExit() {}, ready: Promise.resolve(), write() {}, resize() {}, kill() {} };
      children.push(child);
      return child;
    } }),
  });
  const opening = host.open(event, { botId: "startup-restart", cols: 80, rows: 24 });
  const restart = host.open(event, { botId: "startup-restart", cols: 80, rows: 24, restart: true, cwd: process.cwd(), projectCwd: process.cwd() });
  releaseFolder();
  const session = await restart;
  assert.equal(session.cwd, process.cwd());
  assert.equal(session.launchProject, process.cwd());
  assert.equal((await opening).id, session.id);
  assert.equal(children.length, 1);
});

test("turns a synchronous EBADF write failure into an exited terminal", async () => {
  const events = [];
  const owner = { id: 1, mainFrame: {}, send: (...args) => events.push(args) };
  const event = { sender: owner, senderFrame: owner.mainFrame };
  const child = { onData() {}, onExit() {}, ready: Promise.resolve(), write() { throw Object.assign(new Error("EBADF"), { code: "EBADF" }); }, resize() {}, kill() { this.killed = true; } };
  const host = createTerminalHost({
    authorize() {}, resolveCwd: async () => os.tmpdir(), platform: "linux", env: { SHELL: "/bin/sh" },
    loadPty: () => ({ spawn: () => child }),
  });
  const session = await host.open(event, { botId: "ebadf", cols: 80, rows: 24 });
  assert.throws(() => host.write(event, session.id, "x"), /EBADF/);
  assert.deepEqual(events.map(([channel, value]) => [channel, value.message ?? value.exitCode ?? value.reason]), [
    ["terminal:attention", "error"], ["terminal:error", "EBADF"], ["terminal:exit", 1], ["terminal:closed", undefined],
  ]);
  assert.equal(child.killed, true);
});

test("turns an asynchronous PTY write failure into an exited terminal", async () => {
  const events = [];
  const owner = { id: 1, mainFrame: {}, send: (...args) => events.push(args) };
  const event = { sender: owner, senderFrame: owner.mainFrame };
  const child = { onData() {}, onExit() {}, ready: Promise.resolve(), write: async () => { throw new Error("EBADF"); }, resize() {}, kill() { this.killed = true; } };
  const host = createTerminalHost({
    authorize() {}, resolveCwd: async () => os.tmpdir(), platform: "linux", env: { SHELL: "/bin/sh" },
    loadPty: () => ({ spawn: () => child }),
  });
  const session = await host.open(event, { botId: "async-ebadf", cols: 80, rows: 24 });
  await assert.rejects(host.write(event, session.id, "x"), /EBADF/);
  assert.deepEqual(events.map(([channel, value]) => [channel, value.message ?? value.exitCode ?? value.reason]), [
    ["terminal:attention", "error"], ["terminal:error", "EBADF"], ["terminal:exit", 1], ["terminal:closed", undefined],
  ]);
  assert.equal(child.killed, true);
});

test("writes X10 mouse reports past column 95 as raw bytes", async () => {
  const f = fixture();
  const session = await f.host.open(f.event, f.input);
  const x10 = `\x1b[M ${String.fromCharCode(132, 133)}`;
  f.host.write(f.event, session.id, x10);
  assert.equal(f.children[0].writes.length, 1);
  const payload = f.children[0].writes[0];
  assert.ok(Buffer.isBuffer(payload), "X10 report must reach the PTY as raw bytes, not a UTF-8 string");
  assert.equal(payload.toString("hex"), Buffer.from(x10, "binary").toString("hex"));
  f.host.dispose();
});

test("X10 mouse reports do not cancel a pending activity timer", async () => {
  const f = fixture({ activityCoalesceMs: 20 });
  const session = await f.host.open(f.event, f.input);
  f.host.write(f.event, session.id, "cmd\r");
  f.children[0].data("working");
  f.host.write(f.event, session.id, `\x1b[M ${String.fromCharCode(132, 133)}`);
  await wait(40);
  const reasons = f.events.filter(([channel]) => channel === "terminal:attention").map(([, value]) => value.reason);
  assert.ok(reasons.includes("activity"), "mouse report cancelled the pending activity timer");
  f.host.dispose();
});

test("X10 mouse reports do not pollute the echo buffer", async () => {
  const f = fixture({ activityCoalesceMs: 10 });
  const session = await f.host.open(f.event, f.input);
  f.host.write(f.event, session.id, "\r");
  f.host.write(f.event, session.id, "\x1b[MXYZ");
  f.children[0].data("XYZ");
  await wait(25);
  const reasons = f.events.filter(([channel]) => channel === "terminal:attention").map(([, value]) => value.reason);
  assert.ok(reasons.includes("activity"), "mouse echo suppressed real output");
  f.host.dispose();
});

test("does not kill a pty before it is ready when open is cancelled", async () => {
  let releaseReady;
  const ready = new Promise((resolve) => { releaseReady = resolve; });
  let spawnedResolve;
  const spawned = new Promise((resolve) => { spawnedResolve = resolve; });
  const events = [];
  const owner = { id: 1, mainFrame: {}, send: (...args) => events.push(args) };
  const event = { sender: owner, senderFrame: owner.mainFrame };
  const child = { onData() {}, onExit() {}, ready, write() {}, resize() {}, killed: false, kill() { this.killed = true; } };
  const host = createTerminalHost({
    authorize() {},
    resolveCwd: async () => os.tmpdir(),
    platform: "linux",
    env: { SHELL: "/bin/sh" },
    loadPty: () => ({ spawn: () => { spawnedResolve(); return child; } }),
  });
  const opening = host.open(event, { botId: "readiness-hold", cols: 80, rows: 24 });
  const cancelled = assert.rejects(opening, /cancelled/);
  await spawned;
  assert.equal(host.cancelOpen(event, "readiness-hold"), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(child.killed, false);
  releaseReady();
  await cancelled;
  assert.equal(child.killed, true);
});

test("reopening after a cancelled spawn waits for the first worker to retire", async () => {
  let releaseReady;
  const ready = new Promise((resolve) => { releaseReady = resolve; });
  const children = [];
  const owner = { id: 1, mainFrame: {}, send() {} };
  const event = { sender: owner, senderFrame: owner.mainFrame };
  const host = createTerminalHost({
    authorize() {},
    resolveCwd: async () => os.tmpdir(),
    platform: "linux",
    env: { SHELL: "/bin/sh" },
    loadPty: () => ({ spawn: () => {
      const child = {
        onData() {},
        onExit() {},
        ready: children.length === 0 ? ready : Promise.resolve(),
        write() {},
        resize() {},
        killed: false,
        kill() { this.killed = true; },
      };
      children.push(child);
      return child;
    } }),
  });
  const opening = host.open(event, { botId: "reopen-cancel", cols: 80, rows: 24 });
  const cancelled = assert.rejects(opening, /cancelled/);
  while (children.length === 0) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(host.cancelOpen(event, "reopen-cancel"), true);
  const reopening = host.open(event, { botId: "reopen-cancel", cols: 80, rows: 24 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(children.length, 1);
  assert.equal(children[0].killed, false);
  releaseReady();
  await cancelled;
  const session = await reopening;
  assert.equal(children.length, 2);
  assert.equal(children[0].killed, true);
  assert.equal(children[1].killed, false);
  assert.ok(session.id);
});

test("openForBot spawns a labeled pane in the bot folder and submits its command", async () => {
  let owner;
  const f = fixture({ owner: () => owner });
  owner = f.owner;
  const pane = await f.host.openForBot("bot-1", { label: "Opus 5.5 | high | ORCH", command: "claude" });
  assert.equal(pane.generation, 1);
  assert.equal(f.children.length, 1);
  assert.deepEqual(f.children[0].writes, ["claude\r"]);
  assert.deepEqual(f.events.find(([channel]) => channel === "terminal:opened"), ["terminal:opened", { id: pane.sessionId, botId: "bot-1", label: "Opus 5.5 | high | ORCH", script: false, generation: 1 }]);
  const attached = await f.host.open(f.event, { ...f.input, sessionId: pane.sessionId });
  assert.equal(attached.id, pane.sessionId);
  assert.equal(attached.label, "Opus 5.5 | high | ORCH");
  assert.equal(attached.cwd, os.tmpdir());
});

test("readBot lists every pane and sendBot targets a pane by session id", async () => {
  let owner;
  const f = fixture({ owner: () => owner });
  owner = f.owner;
  const main = await f.host.open(f.event, f.input);
  const pane = await f.host.openForBot("bot-1", { label: "worker" });
  const read = f.host.readBot("bot-1");
  assert.equal(read.sessionId, main.id);
  assert.deepEqual(read.panes.map(({ sessionId, label, main: isMain }) => [sessionId, label, isMain]), [[main.id, null, true], [pane.sessionId, "worker", false]]);
  f.children[1].data("Fermenting…");
  assert.deepEqual(f.host.readBot("bot-1").panes.map((entry) => entry.screenText.trim()), ["", "Fermenting…"]);
  assert.equal(f.host.readBot("bot-1", { sessionId: pane.sessionId }).label, "worker");
  assert.throws(() => f.host.readBot("bot-1", { sessionId: "missing" }), /Unknown terminal/);
  // sendBot keeps its existing "stale" wording for an unresolved id (see the restart case below).
  assert.throws(() => f.host.sendBot("bot-1", { sessionId: "missingmissing", generation: 1, text: "x" }), /stale/);
  f.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: "ls\r" });
  assert.deepEqual(f.children[1].writes, ["ls\r"]);
  assert.deepEqual(f.children[0].writes, []);
});

test("panes-only reads return pane metadata without screen text", async (t) => {
  let owner;
  const f = fixture({ owner: () => owner, now: () => 42 });
  owner = f.owner;
  t.after(() => f.host.dispose());
  await f.host.open(f.event, f.input);
  await f.host.openForBot("bot-1", { label: "worker" });
  f.children[0].data("main output\r\n");
  f.children[1].data("worker output\r\n");
  const full = f.host.readBot("bot-1");
  assert.match(full.screenText, /main output/);
  assert.ok(full.screenRuns.length > 0);
  assert.equal(typeof full.recentText, "string");
  assert.deepEqual(f.host.readBot("bot-1", { panesOnly: true }), {
    botId: "bot-1",
    capturedAt: 42,
    panes: full.panes.map(({ screenText: _screenText, ...pane }) => pane),
    closedPanes: [],
  });
});

test("panes-only reads keep the no-terminal state without screen fields", () => {
  const f = fixture({ now: () => 42 });
  assert.deepEqual(f.host.readBot("bot-1", { panesOnly: true }), {
    botId: "bot-1", state: "no-terminal", capturedAt: 42, panes: [], closedPanes: [],
  });
  assert.equal(f.host.readBot("bot-1").screenText, "");
  assert.equal(f.host.readBot("bot-1").recentText, "");
});

test("paneLabels lists each bot's open worker panes, not main terminals or exited panes", async () => {
  let owner;
  const f = fixture({ owner: () => owner });
  owner = f.owner;
  await f.host.open(f.event, f.input);
  const first = await f.host.openForBot("bot-1", { label: "w1" });
  await f.host.openForBot("bot-1", { label: "w2" });
  await f.host.openForBot("bot-2", { label: "other" });
  assert.deepEqual(f.host.paneLabels(), { "bot-1": ["w1", "w2"], "bot-2": ["other"] });
  f.children[3].exit({ exitCode: 0 });
  assert.deepEqual(f.host.paneLabels(), { "bot-1": ["w1", "w2"] });
  await f.host.close(f.event, first.sessionId);
  assert.deepEqual(f.host.paneLabels(), { "bot-1": ["w2"] });
});

test("liveWorkerCount counts open worker panes, not main terminals or exited panes", async () => {
  let owner;
  const f = fixture({ owner: () => owner });
  owner = f.owner;
  assert.equal(f.host.liveWorkerCount(), 0);
  await f.host.open(f.event, f.input);
  assert.equal(f.host.liveWorkerCount(), 0);
  const first = await f.host.openForBot("bot-1", { label: "w1" });
  await f.host.openForBot("bot-2", { label: "w2" });
  assert.equal(f.host.liveWorkerCount(), 2);
  f.children[2].exit({ exitCode: 0 });
  assert.equal(f.host.liveWorkerCount(), 1);
  await f.host.close(f.event, first.sessionId);
  assert.equal(f.host.liveWorkerCount(), 0);
});

test("only bot-spawned panes turn off Claude prompt suggestions", async () => {
  let owner;
  const f = fixture({ owner: () => owner });
  owner = f.owner;
  await f.host.open(f.event, f.input);
  await f.host.openForBot("bot-1", { label: "worker" });
  assert.equal(f.children[0].options.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION, undefined);
  assert.equal(f.children[1].options.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION, "false");
});

test("bot-spawned panes turn Code Mode on only with its caveats saved in the pane's Claude config", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wink-code-mode-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = (name, text) => {
    fs.mkdirSync(path.join(root, name));
    if (text !== undefined) fs.writeFileSync(path.join(root, name, ".claude.json"), text);
    return path.join(root, name, ".claude.json");
  };
  const asked = config("asked", JSON.stringify({ numStartups: 3, codeModeCaveatsAcceptedV1: false }));
  const saved = config("saved", JSON.stringify({ codeModeCaveatsAcceptedV1: true, codeModeAutoModeCaveatAcceptedV1: true }));
  const broken = config("broken", "{ not json");
  const own = config("own", JSON.stringify({ numStartups: 1 }));
  const missing = config("missing");
  let owner;
  let environment;
  const f = fixture({ owner: () => owner, workerLaunch: async () => ({ kind: "managed", executable: "claude", args: [], account: { id: "claude.fixture", generation: 0 }, environment }) });
  owner = f.owner;
  t.after(() => f.host.dispose());
  await f.host.open(f.event, f.input);
  const seen = [];
  for (const [file, extra] of [[asked], [saved], [broken], [missing], [own, { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "0" }]]) {
    environment = { CLAUDE_CONFIG_DIR: path.dirname(file), ...extra };
    const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    await f.host.openForBot("bot-1", { label: path.basename(path.dirname(file)), command: "claude" });
    seen.push([f.children.at(-1).options.env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE, file === asked ? null : (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null) === before]);
  }
  assert.equal(f.children[0].options.env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE, undefined);
  assert.deepEqual(seen, [["1", null], ["1", true], [undefined, true], [undefined, true], ["0", true]]);
  assert.deepEqual(JSON.parse(fs.readFileSync(asked, "utf8")), { numStartups: 3, codeModeCaveatsAcceptedV1: true, codeModeAutoModeCaveatAcceptedV1: true });
  assert.deepEqual(fs.readdirSync(path.dirname(asked)), [".claude.json"]);
});

test("openForBot opens a bot's 129th pane and rejects bad input", async () => {
  let owner;
  const f = fixture({ owner: () => owner });
  await assert.rejects(f.host.openForBot("bot-1", { label: "x" }), /window is not available/);
  owner = f.owner;
  for (let i = 0; i < 129; i += 1) await f.host.openForBot("bot-1", { label: `w${i}` });
  await f.host.openForBot("bot-2", { label: "other" });
  await assert.rejects(f.host.openForBot("bot/1", { label: "x" }), /Invalid bot/);
  await assert.rejects(f.host.openForBot("bot-2", { command: "stop\x03" }), /Invalid terminal command/);
  await assert.rejects(f.host.openForBot("bot-2", { label: 7 }), /Invalid terminal label/);
  await assert.rejects(f.host.openForBot("bot-2", { cwd: "relative/dir" }), /unavailable/);
});

test("a pane is reachable only from its own bot and closes on request", async () => {
  let owner;
  const f = fixture({ owner: () => owner });
  owner = f.owner;
  const pane = await f.host.openForBot("bot-1", { label: "worker" });
  await assert.rejects(f.host.open(f.event, { botId: "bot-2", cols: 80, rows: 24, sessionId: pane.sessionId }), /Unknown terminal/);
  assert.throws(() => f.host.sendBot("bot-2", { sessionId: pane.sessionId, generation: 1, text: "x" }), /No active terminal/);
  assert.equal(f.host.readBot("bot-1").label, "worker");
  await f.host.close(f.event, pane.sessionId);
  assert.equal(f.children[0].killed, true);
  assert.equal(f.host.readBot("bot-1").state, "no-terminal");
  const main = await f.host.open(f.event, f.input);
  assert.throws(() => f.host.close(f.event, main.id), /Only bot terminals/);
});

test("attaching a pane ignores restart and preserves its command, label and output", async () => {
  let owner;
  const f = fixture({ owner: () => owner });
  owner = f.owner;
  const pane = await f.host.openForBot("bot-1", { label: "worker", command: "worker-cli" });
  f.children[0].data("working");
  for (const exitCode of [null, 0]) {
    if (exitCode !== null) f.children[0].exit({ exitCode });
    const attached = await f.host.open(f.event, { ...f.input, sessionId: pane.sessionId, restart: true });
    assert.equal(attached.id, pane.sessionId);
    assert.equal(attached.label, "worker");
    assert.equal(attached.output, "working");
    assert.equal(attached.exitCode, exitCode);
    assert.equal(f.children.length, 1);
    assert.equal(f.children[0].killed, false);
    assert.deepEqual(f.children[0].writes, ["worker-cli\r"]);
  }
});

test("closing a pane emits one removal and ignores subsequent output and exit", async () => {
  let owner;
  const f = fixture({ owner: () => owner });
  owner = f.owner;
  const pane = await f.host.openForBot("bot-1", { label: "worker" });
  f.children[0].data("working");
  await f.host.close(f.event, pane.sessionId);
  const before = f.events.length;
  f.children[0].data("late");
  f.children[0].exit({ exitCode: 0 });
  assert.equal(f.events.length, before);
  assert.deepEqual(f.events.filter(([channel]) => channel === "terminal:closed"), [["terminal:closed", { id: pane.sessionId, botId: "bot-1" }]]);
  assert.deepEqual(f.host.readBot("bot-1").panes, []);
});

test("closeForBot retires a bot pane, frees its slot and refuses main or foreign panes", async () => {
  let owner;
  const f = fixture({ owner: () => owner });
  owner = f.owner;
  const main = await f.host.open(f.event, f.input);
  const panes = [];
  for (let i = 0; i < 8; i += 1) panes.push(await f.host.openForBot("bot-1", { label: `w${i}` }));
  const other = await f.host.openForBot("bot-2", { label: "other" });
  assert.throws(() => f.host.closeForBot("bot-1", other.sessionId), /Unknown terminal/);
  assert.throws(() => f.host.closeForBot("bot-1", main.id), /Only bot terminals/);
  const closed = await f.host.closeForBot("bot-1", panes[0].sessionId);
  assert.deepEqual(closed, { alreadyClosed: false });
  assert.deepEqual(f.events.find(([channel, value]) => channel === "terminal:closed" && value.id === panes[0].sessionId), ["terminal:closed", { id: panes[0].sessionId, botId: "bot-1" }]);
  assert.equal(f.children[1].killed, true);
  await f.host.openForBot("bot-1", { label: "w8" });
});

test("a nicked bot pane gets its own scratch folder as temp", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-home-"));
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "scratch-root-")));
  t.after(() => { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(root, "POKKEY-1"));
  let owner;
  const paneCleanup = createPaneCleanup({ home, tempRoot: root, worktreeRoot: path.join(home, "orbit-wt") });
  const f = fixture({ owner: () => owner, scratchRoot: root, paneCleanup, env: { SHELL: "/bin/sh", TEMP: "/orig", tmp: "/orig" } });
  owner = f.owner;
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "ANIM-3 | anim" });
  const scratch = path.join(root, "wink-ANIM-3");
  const { env } = f.children[0].options;
  assert.deepEqual([env.ORBIT_SCRATCH, env.TEMP, env.TMP, env.TMPDIR, env.tmp], [scratch, scratch, scratch, scratch, undefined]);
  assert.equal(fs.statSync(scratch).isDirectory(), true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, ".orbit", "pane-ledger.json"), "utf8"))[0].tempRoot, root);
  await f.host.closeForBot("bot-1", pane.sessionId);
  await paneCleanup.closed({ id: pane.sessionId, reportAt: 1 });
  assert.deepEqual([fs.existsSync(scratch), fs.existsSync(path.join(root, "POKKEY-1"))], [false, true]);
  await f.host.openForBot("bot-1", { label: "builder" });
  await f.host.open(f.event, f.input);
  for (const child of f.children.slice(1)) assert.deepEqual([child.options.env.ORBIT_SCRATCH, child.options.env.TEMP], [undefined, "/orig"]);
});

test("every engine's pane gets the full record of its checkout", async (t) => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "record-home-")));
  const main = path.join(home, "repo");
  const cwd = path.join(home, "orbit-wt", "worker");
  const git = (...args) => execFileSync("git", ["-C", main, "-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], { windowsHide: true, stdio: "ignore" });
  fs.mkdirSync(main);
  git("init", "--quiet");
  git("commit", "--quiet", "--allow-empty", "-m", "fixture");
  git("worktree", "add", "--quiet", "-b", "worker", cwd);
  let owner;
  const paneCleanup = createPaneCleanup({ home, tempRoot: home, worktreeRoot: path.join(home, "orbit-wt") });
  const f = fixture({ owner: () => owner, resolveCwd: async () => cwd, paneCleanup });
  owner = f.owner;
  t.after(async () => { await f.host.dispose(); await paneCleanup.flush(); fs.rmSync(home, { recursive: true, force: true }); });
  const engines = ["claude", "codex", "agy", "grok", "muse"];
  for (const command of engines) await f.host.openForBot("bot-1", { label: command, command });
  await paneCleanup.flush();
  const rows = JSON.parse(fs.readFileSync(path.join(home, ".orbit", "pane-ledger.json"), "utf8"));
  assert.deepEqual(rows.map((row) => [row.label, row.repo, Object.keys(row.checkout ?? {}).length]), engines.map((name) => [name, path.join(main, ".git"), 4]));
});

test("closing a bot pane stops only processes it started", async (t) => {
  const listed = [];
  const stopped = [];
  const table = [
    { pid: 9001, ppid: 101, created: 999_000 },
    { pid: 9002, ppid: 101, created: 1_000_500 },
    { pid: 9003, ppid: 9002, created: 1_000_600 },
    { pid: 9004, ppid: 9001, created: 1_000_700 },
    { pid: 9005, ppid: 1, created: 1_000_800 },
    { pid: 9006, ppid: 101, created: 1_003_000 },
  ];
  let owner;
  let time = 1_000_000;
  const f = fixture({ owner: () => owner, now: () => time, processes: { list: async () => { listed.push(f.children[0].killed); return table; }, stop: (pid) => stopped.push(pid) } });
  owner = f.owner;
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "LEFT-1" });
  time = 1_002_000;
  await f.host.closeForBot("bot-1", pane.sessionId);
  assert.deepEqual(listed, [false]);
  table[1] = { ...table[1], created: 1_000_900 };
  await new Promise((resolve) => setTimeout(resolve, 3_300));
  assert.deepEqual(listed, [false, true]);
  assert.deepEqual(stopped, [9003]);
});

test("closing a bot pane on Windows stops what its CLI started, though the kill takes the CLI first", { skip: process.platform !== "win32" }, async (t) => {
  const stopped = [];
  const server = { pid: 9002, ppid: 9001, created: 1_000_600 };
  let owner;
  let time = 1_000_000;
  // The list is read some time after it is asked for, as PowerShell does; the CLI (9001) dies with the shell (101).
  const list = async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    return f.children[0].killed ? [server] : [{ pid: 9001, ppid: 101, created: 1_000_500 }, server];
  };
  const f = fixture({ owner: () => owner, platform: "win32", now: () => time, processes: { list, stop: (pid) => stopped.push(pid) } });
  owner = f.owner;
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "LEFT-2" });
  time = 1_002_000;
  await f.host.closeForBot("bot-1", pane.sessionId);
  assert.equal(f.children[0].killed, true);
  await new Promise((resolve) => setTimeout(resolve, 3_300));
  assert.deepEqual(stopped, [9002]);
});

// Drives the leftover pass's 3 s wait: every list, scan and stop it makes has landed when this resolves.
const recheckWait = async (t) => {
  await new Promise(setImmediate);
  t.mock.timers.tick(3_000);
  await new Promise(setImmediate);
};
// A Windows host for fake panes on any platform: its shell is only looked up, never run.
const windowsEnv = (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wink-windows-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const shell = path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  fs.mkdirSync(path.dirname(shell), { recursive: true });
  fs.writeFileSync(shell, "");
  return { SystemRoot: root, ProgramFiles: root };
};

test("a Windows bot pane whose shell exits by itself stops nothing it left; closing it later stops its traced and tagged leftovers", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stopped = [];
  const scans = [];
  const table = [{ pid: 101, ppid: 1, created: 999_000 }, { pid: 9001, ppid: 101, created: 1_000_500 }, { pid: 9002, ppid: 1, created: 1_000_600 }];
  let owner;
  let time = 1_000_000;
  const f = fixture({ owner: () => owner, platform: "win32", env: windowsEnv(t), now: () => time, processes: { list: async () => table, tagged: async (panes) => { scans.push(panes); return panes.map((pane) => ({ pane, pid: 9002 })); }, stop: (pid) => stopped.push(pid) } });
  owner = f.owner;
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "EXIT-1" });
  await f.host.write(f.event, pane.sessionId, "node server.js\r");
  time = 1_002_000;
  f.children[0].exit({ exitCode: 0 });
  await recheckWait(t);
  assert.deepEqual({ stopped, scans }, { stopped: [], scans: [] });
  await f.host.close(f.event, pane.sessionId);
  await recheckWait(t);
  assert.deepEqual(scans, [[pane.sessionId]]);
  assert.deepEqual(stopped.sort((a, b) => a - b), [9001, 9002]);
});

test("closing a Windows bot pane stops a tagged pid only while the process that held it at close still does, and never the shell", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stopped = [];
  let table = [{ pid: 101, ppid: 1, created: 999_000 }, { pid: 9100, ppid: 1, created: 1_000_500 }, { pid: 9101, ppid: 1, created: 1_000_600 }, { pid: 9102, ppid: 1, created: 1_000_700 }];
  let owner;
  let time = 1_000_000;
  const tagged = async ([pane]) => [...[101, 9100, 9101, 9103].map((pid) => ({ pane, pid })), { pane: "another-pane", pid: 9102 }];
  const f = fixture({ owner: () => owner, platform: "win32", env: windowsEnv(t), now: () => time, processes: { list: async () => table, tagged, stop: (pid, created) => stopped.push([pid, created]) } });
  owner = f.owner;
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "PID-1" });
  await f.host.write(f.event, pane.sessionId, "node server.js\r");
  time = 1_002_000;
  await f.host.closeForBot("bot-1", pane.sessionId);
  // 9100 ended and its pid went to a newer process; 9103 started after the close.
  table = [table[0], { pid: 9100, ppid: 1, created: 1_002_500 }, table[2], table[3], { pid: 9103, ppid: 1, created: 1_002_600 }];
  await recheckWait(t);
  assert.deepEqual(stopped, [[9101, 1_000_600]]);
});

test("a pane whose worker host connection went is released: closing it stops nothing, even when the loss lands during the wait", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stopped = [];
  let listed = 0;
  const table = [{ pid: 101, ppid: 1, created: 999_000 }, { pid: 102, ppid: 1, created: 999_000 }, { pid: 9001, ppid: 101, created: 1_000_500 }, { pid: 9002, ppid: 102, created: 1_000_500 }];
  let owner;
  let time = 1_000_000;
  const f = fixture({ owner: () => owner, platform: "win32", env: windowsEnv(t), now: () => time, processes: { list: async () => { listed += 1; return table; }, tagged: async (panes) => panes.map((pane, index) => ({ pane, pid: 101 + index })), stop: (pid) => stopped.push(pid) } });
  owner = f.owner;
  t.after(() => f.host.dispose());
  const lost = await f.host.openForBot("bot-1", { label: "LOST-1" });
  const late = await f.host.openForBot("bot-1", { label: "LOST-2" });
  for (const pane of [lost, late]) await f.host.write(f.event, pane.sessionId, "node server.js\r");
  time = 1_002_000;
  f.children[0].released = () => true;
  await f.host.closeForBot("bot-1", lost.sessionId);
  assert.equal(listed, 0);
  let released = false;
  f.children[1].released = () => released;
  await f.host.closeForBot("bot-1", late.sessionId);
  released = true;
  await recheckWait(t);
  assert.deepEqual(stopped, []);
});

test("closing many Windows bot panes scans for tags one at a time, only for panes that ran something", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const scans = [];
  const replies = [];
  let running = 0;
  let most = 0;
  // A scan holds until the test answers it, so the next one could overlap it only by starting early.
  const tagged = (panes) => {
    scans.push(panes);
    most = Math.max(most, ++running);
    return new Promise((resolve) => replies.push(() => { running -= 1; resolve([]); }));
  };
  let owner;
  const f = fixture({ owner: () => owner, platform: "win32", env: windowsEnv(t), processes: { list: async () => [], tagged, stop() {} } });
  owner = f.owner;
  t.after(() => f.host.dispose());
  for (let index = 0; index < 8; index++) await f.host.openForBot("bot-1", { label: `IDLE-${index}` });
  await f.host.closeBotPanes("bot-1");
  await recheckWait(t);
  assert.deepEqual(scans, []);
  const used = [];
  for (let index = 0; index < 8; index++) {
    const { sessionId } = await f.host.openForBot("bot-2", { label: `USED-${index}` });
    await f.host.write(f.event, sessionId, "npm test\r");
    used.push(sessionId);
  }
  const close = (panes) => Promise.all(panes.map((pane) => f.host.closeForBot("bot-2", pane)));
  // Panes whose wait ends together share one scan; panes that wait on a scan still running share the next.
  await close(used.slice(0, 4));
  await recheckWait(t);
  await close(used.slice(4));
  await recheckWait(t);
  assert.deepEqual(scans, [used.slice(0, 4)]);
  replies.shift()();
  await new Promise(setImmediate);
  assert.deepEqual(scans, [used.slice(0, 4), used.slice(4)]);
  replies.shift()();
  assert.equal(most, 1);
});

test("on Linux and macOS closing a used pane with no descendants reads the table once and scans no tags, as before the sweep", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const platform of ["linux", "darwin"]) {
    const counts = { listed: 0, tagged: 0, stopped: 0 };
    let owner;
    let time = 1_000_000;
    const f = fixture({ owner: () => owner, platform, now: () => time, processes: { list: async () => { counts.listed += 1; return [{ pid: 101, ppid: 1, created: 999_000 }]; }, tagged: async () => { counts.tagged += 1; return []; }, stop: () => { counts.stopped += 1; } } });
    owner = f.owner;
    t.after(() => f.host.dispose());
    const pane = await f.host.openForBot("bot-1", { label: "POSIX-1" });
    await f.host.write(f.event, pane.sessionId, "npm test\r");
    time = 1_002_000;
    await f.host.closeForBot("bot-1", pane.sessionId);
    await recheckWait(t);
    assert.deepEqual({ platform, ...counts }, { platform, listed: 1, tagged: 0, stopped: 0 });
  }
});

test("on macOS no process counts as tagged, since ps -E cannot tell a whole ORBIT_PANE entry from text inside another", async () => {
  const runs = [];
  // 700002 has the tag only inside another value; 811111 appended an argument between the two reads.
  const plain = ["  700002 node idle.js", "  700003 node server.js", "  811111 node watch.js"].join("\n");
  const full = ["  700002 node idle.js NOTE= ORBIT_PANE=p-1 HOME=/u", "  700003 node server.js ORBIT_PANE=p-1 HOME=/u", "  811111 node watch.js ORBIT_PANE=p-1 HOME=/u"].join("\n");
  const run = async (file, args) => { runs.push(args); return args.includes("-E") ? full : plain; };
  assert.deepEqual({ found: await paneTagged(["p-1"], "darwin", {}, run), runs }, { found: [], runs: [] });
});

test("closeForBot on an already-closed pane succeeds instead of erroring", async () => {
  let owner;
  const f = fixture({ owner: () => owner });
  owner = f.owner;
  const pane = await f.host.openForBot("bot-1", { label: "worker" });
  await f.host.closeForBot("bot-1", pane.sessionId);
  const again = await f.host.closeForBot("bot-1", pane.sessionId);
  assert.deepEqual(again, { alreadyClosed: true });
  // A foreign bot's id is never in this bot's closed history, so it still refuses.
  assert.throws(() => f.host.closeForBot("bot-2", pane.sessionId), /Unknown terminal/);
  // A prefix of an already-closed pane also reports already closed.
  const alsoAgain = await f.host.closeForBot("bot-1", pane.sessionId.slice(0, 8));
  assert.deepEqual(alsoAgain, { alreadyClosed: true });
});

test("readBot lists panes the bot closed itself, never ones the user closed", async () => {
  let owner;
  const f = fixture({ owner: () => owner });
  owner = f.owner;
  const byBot = await f.host.openForBot("bot-1", { label: "w1" });
  const byUser = await f.host.openForBot("bot-1", { label: "w2" });
  const open = await f.host.openForBot("bot-1", { label: "w3" });
  await f.host.closeForBot("bot-1", byBot.sessionId);
  await f.host.close(f.event, byUser.sessionId);
  assert.deepEqual(f.host.readBot("bot-1").closedPanes, [byBot.sessionId]);
  await f.host.closeForBot("bot-1", open.sessionId);
  assert.equal(f.host.readBot("bot-1").state, "no-terminal");
  assert.deepEqual(f.host.readBot("bot-1").closedPanes, [byBot.sessionId, open.sessionId]);
  assert.deepEqual(f.host.readBot("bot-2").closedPanes, []);
});

test("terminal_read, terminal_send and terminal_close accept a unique pane id prefix", async () => {
  let owner;
  const f = fixture({ owner: () => owner });
  owner = f.owner;
  const one = await f.host.openForBot("bot-1", { label: "one" });
  const prefix = one.sessionId.slice(0, 8);
  assert.equal(f.host.readBot("bot-1", { sessionId: prefix }).sessionId, one.sessionId);
  f.host.sendBot("bot-1", { sessionId: prefix, generation: one.generation, text: "ls\r" });
  assert.deepEqual(f.children[0].writes, ["ls\r"]);
  await f.host.closeForBot("bot-1", prefix);
  assert.equal(f.children[0].killed, true);
});

test("resolveBotSession matches a unique prefix, refuses ambiguous or too-short prefixes", () => {
  const live = [{ id: "abcdef123456" }, { id: "abcdef129999" }, { id: "112233445566" }];
  assert.equal(resolveBotSession(live, "112233445566").session, live[2]);
  assert.equal(resolveBotSession(live, "1122334455").session, live[2]);
  assert.equal(resolveBotSession(live, "abcdef123456").session, live[0]);
  assert.deepEqual(resolveBotSession(live, "abcdef12"), { ambiguous: true });
  assert.deepEqual(resolveBotSession(live, "abcdef1"), {});
  assert.deepEqual(resolveBotSession(live, "zzzzzzzz"), {});
});

test("a pane id prefix never matches another bot's pane", async () => {
  let owner;
  const f = fixture({ owner: () => owner });
  owner = f.owner;
  const one = await f.host.openForBot("bot-1", { label: "one" });
  await f.host.openForBot("bot-2", { label: "foreign" });
  assert.throws(() => f.host.readBot("bot-2", { sessionId: one.sessionId.slice(0, 8) }), /Unknown terminal/);
  assert.throws(() => f.host.closeForBot("bot-2", one.sessionId.slice(0, 8)), /Unknown terminal/);
  // sendBot never resolves another bot's pane either; it just keeps its own not-found wording.
  assert.throws(() => f.host.sendBot("bot-2", { sessionId: one.sessionId.slice(0, 8), generation: 1, text: "x" }), /stale/);
});

test("readBot's waitFor returns as soon as the text appears on screen", async () => {
  let owner;
  const f = fixture({ owner: () => owner });
  owner = f.owner;
  const pane = await f.host.openForBot("bot-1", { label: "worker" });
  const waiting = f.host.readBot("bot-1", { sessionId: pane.sessionId, waitFor: "ready>", timeoutMs: 5000 });
  assert.ok(waiting instanceof Promise);
  await wait(20);
  f.children[0].data("booting\r\nready> ");
  const result = await waiting;
  assert.equal(result.waited, "hit");
  assert.match(result.screenText, /ready>/);
});

test("readBot's waitFor times out with the current screen when the text never appears", async () => {
  let owner;
  const f = fixture({ owner: () => owner });
  owner = f.owner;
  const pane = await f.host.openForBot("bot-1", { label: "worker" });
  f.children[0].data("still booting");
  const result = await f.host.readBot("bot-1", { sessionId: pane.sessionId, waitFor: "ready>", timeoutMs: 150 });
  assert.equal(result.waited, "timeout");
  assert.match(result.screenText, /still booting/);
});

test("readBot without waitFor returns a plain snapshot, not a promise", async () => {
  let owner;
  const f = fixture({ owner: () => owner });
  owner = f.owner;
  const pane = await f.host.openForBot("bot-1", { label: "worker" });
  const result = f.host.readBot("bot-1", { sessionId: pane.sessionId });
  assert.ok(!(result instanceof Promise));
  assert.equal(result.sessionId, pane.sessionId);
});

test("openForBot reserves pane slots before resolving the folder", async () => {
  let owner;
  let release;
  const held = new Promise((resolve) => { release = () => resolve(os.tmpdir()); });
  const f = fixture({ owner: () => owner, resolveCwd: () => held });
  owner = f.owner;
  const one = Promise.allSettled(Array.from({ length: 136 }, (_, i) => f.host.openForBot("bot-1", { label: `w${i}` })));
  release();
  const perBot = await one;
  assert.ok(perBot.every((result) => result.status === "fulfilled"));
  assert.equal(f.children.length, 136);
});

test("40 bot panes across 3 bots and the user's terminals all open with 64 GB free", async () => {
  let owner;
  const f = fixture({ owner: () => owner, freeMemory: () => 64 * 1024 ** 3 });
  owner = f.owner;
  await f.host.open(f.event, f.input);
  for (const [botId, count] of [["bot-1", 14], ["bot-2", 13], ["bot-3", 13]]) {
    for (let i = 0; i < count; i += 1) await f.host.openForBot(botId, { label: `w${i}` });
  }
  await f.host.open(f.event, { ...f.input, botId: "bot-4" });
  assert.equal(f.host.liveWorkerCount(), 40);
  assert.equal(f.children.length, 42);
});

test("openForBot refuses a pane under its engine floor, but main terminals stay ungated", async () => {
  let owner;
  let free = 100 * 1024 ** 2 - 1;
  const f = fixture({ owner: () => owner, freeMemory: () => free });
  owner = f.owner;
  await assert.rejects(f.host.openForBot("bot-1", { label: "w" }), /Not enough free memory for another terminal \(0\.1 GB free, 0\.1 GB needed\)\. Close a finished pane with terminal_close or open it on another PC with host\./);
  await f.host.open(f.event, f.input);
  await assert.rejects(f.host.openForBot("bot-1", { label: "w" }), /needed\)\. Open: main 1\. Close a finished pane/);
  free = 100 * 1024 ** 2;
  await f.host.openForBot("bot-1", { label: "w" });
});

test("a refused pane names each bot holding terminals, then the main ones", async () => {
  let owner;
  let free = 8 * 1024 ** 3;
  let names = { "bot-1": "Pokkey", "bot-2": "Wink" };
  let lookups = 0;
  let clock = 0;
  const f = fixture({ owner: () => owner, now: () => (clock += 60_000), freeMemory: () => free, botNames: async () => { lookups += 1; if (!names) throw new Error("server down"); return names; } });
  owner = f.owner;
  await f.host.open(f.event, f.input);
  for (const [botId, label] of [["bot-2", "w1"], ["bot-1", "w1"], ["bot-1", "w2"], ["bot-3", "w1"], ["bot-2", "done"]]) await f.host.openForBot(botId, { label });
  f.children.at(-1).exit({ exitCode: 0 });
  assert.equal(lookups, 0);
  free = 0.5 * 1024 ** 3;
  const claude = { label: "w2", command: "claude --model opus 'hi'" };
  await assert.rejects(f.host.openForBot("bot-2", claude), /\(0\.5 GB free, 0\.6 GB needed\)\. Open: Pokkey 2, Wink 1, bot-3 1, main 1\. Close a finished pane with terminal_close or open it on another PC with host\./);
  names = null;
  await assert.rejects(f.host.openForBot("bot-2", claude), /Open: bot-1 2, bot-2 1, bot-3 1, main 1\./);
  assert.equal(lookups, 2);
});

test("worker panes drop to below-normal priority for good, main terminals stay normal, and a refusal never fails the spawn", async () => {
  let owner;
  const calls = [];
  const held = [];
  let refuse = false;
  const f = fixture({ owner: () => owner, setPriority: (...args) => { calls.push(args); held.push([args[0], f.children.at(-1).writes.length]); if (refuse) throw new Error("EACCES"); } });
  owner = f.owner;
  await f.host.open(f.event, f.input);
  await f.host.openForBot("bot-1", { label: "w1" });
  refuse = true;
  await f.host.openForBot("bot-1", { label: "w2", command: "codex go" });
  assert.deepEqual(calls, [[102, os.constants.priority.PRIORITY_BELOW_NORMAL], [103, os.constants.priority.PRIORITY_BELOW_NORMAL]]);
  assert.deepEqual(held, [[102, 0], [103, 0]]);
  assert.deepEqual(f.children[2].writes, ["codex go\r"]);
});

test("a pane opens exactly when free memory covers its own floor, as in 1.0.208", async () => {
  let owner;
  let free = 0;
  let clock = 0;
  const f = fixture({ owner: () => owner, now: () => (clock += 60_000), freeMemory: () => free });
  owner = f.owner;
  let cases = 0;
  for (const [command, floor] of [["claude --model opus 'hi'", 600], ["codex --model gpt-5 'hi'", 150], ["muse 'hi'", 150], ["grok -m g1 'hi'", 300], [undefined, 100]]) {
    for (let tenths = 1; tenths <= 30; tenths += 1) {
      free = tenths / 10 * 1024 ** 3;
      const open = f.host.openForBot(`bot-${cases}`, { label: "w", command });
      cases += 1;
      if (free >= floor * 1024 ** 2) assert.ok((await open).sessionId, `${command} at ${tenths / 10} GB`);
      else await assert.rejects(open, /Not enough free memory/, `${command} at ${tenths / 10} GB`);
    }
  }
  assert.equal(cases, 150);
});

test("a claude pane opens with 0.7 GB free on an 8 GB PC", async () => {
  let owner;
  const f = fixture({ owner: () => owner, freeMemory: () => 0.7 * 1024 ** 3 });
  owner = f.owner;
  assert.ok((await f.host.openForBot("bot-1", { label: "worker", command: "claude --model opus 'hi'" })).sessionId);
});

test("the gate reads the engine past $env prefixes, paths and extensions", async () => {
  let owner;
  let free = 0.35 * 1024 ** 3;
  let clock = 0;
  const f = fixture({ owner: () => owner, now: () => (clock += 60_000), freeMemory: () => free });
  owner = f.owner;
  const agy = await f.host.openForBot("bot-1", { label: "a", command: "$env:AGY_CLI_DISABLE_AUTO_UPDATE='true'; agy --model gemini-4-argon-high -i 'hi'" });
  assert.ok(agy.sessionId);
  await assert.rejects(f.host.openForBot("bot-1", { label: "c", command: "C:\\tools\\Claude.EXE --model opus 'hi'" }), /0\.6 GB needed/);
  free = 0.2 * 1024 ** 3;
  await assert.rejects(f.host.openForBot("bot-1", { label: "g", command: "grok -m g1 --effort high 'hi'" }), /0\.3 GB needed/);
  await assert.rejects(f.host.openForBot("bot-1", { label: "e", command: "echo ok" }), /0\.3 GB needed/);
});

test("the gate reads a quoted engine path with spaces", async () => {
  let owner;
  const f = fixture({ owner: () => owner, freeMemory: () => 0.35 * 1024 ** 3 });
  owner = f.owner;
  await assert.rejects(f.host.openForBot("bot-1", { label: "c", command: "& \"C:\\Program Files\\Claude\\claude.exe\" --model opus 'hi'" }), /0\.6 GB needed/);
  await assert.rejects(f.host.openForBot("bot-1", { label: "s", command: "'C:\\My Tools\\claude.cmd' --model opus 'hi'" }), /0\.6 GB needed/);
});

test("a burst of claude panes with memory to spare opens every pane", async () => {
  let owner;
  const f = fixture({ owner: () => owner });
  owner = f.owner;
  const results = await Promise.allSettled(Array.from({ length: 130 }, (_, i) => f.host.openForBot("bot-1", { label: `w${i}`, command: "claude --model opus 'hi'" })));
  assert.ok(results.every((result) => result.status === "fulfilled"));
});

test("a bot opens a 17th, a 100th and a 129th pane while memory is free", async () => {
  let owner;
  const f = fixture({ owner: () => owner, freeMemory: () => 64 * 1024 ** 3 });
  owner = f.owner;
  for (let i = 0; i < 100; i += 1) assert.ok((await f.host.openForBot("bot-1", { label: `w${i}`, command: "claude --model opus 'hi'" })).sessionId);
  for (let i = 100; i < 129; i += 1) assert.ok((await f.host.openForBot("bot-1", { label: `w${i}` })).sessionId);
});

test("an 8 GB PC stops at the same pane as before: memory runs out first", async () => {
  let owner;
  const GB = 1024 ** 3;
  // 8 GB PC with 5 GB free; each claude worker takes about 0.4 GB and has loaded before the next opens.
  let clock = 0;
  const f = fixture({ owner: () => owner, now: () => (clock += 60_000), freeMemory: () => 5 * GB - f.children.length * 0.4 * GB });
  owner = f.owner;
  const claude = (i) => f.host.openForBot("bot-1", { label: `w${i}`, command: "claude --model opus 'hi'" });
  for (let i = 0; i < 12; i += 1) await claude(i);
  await assert.rejects(claude(12), /Not enough free memory for another terminal \(0\.2 GB free, 0\.6 GB needed\)\. Open: bot-1 12\. Close a finished pane with terminal_close or open it on another PC with host\./);
  assert.equal(f.children.length, 12);
});

test("a burst of 40 claude panes against a lagging 6 GB reading opens only the panes that fit", async () => {
  let owner;
  const GB = 1024 ** 3;
  let clock = 1_000_000;
  let free = 6 * GB;
  const f = fixture({ owner: () => owner, now: () => clock, freeMemory: () => free });
  owner = f.owner;
  const claude = (i) => f.host.openForBot("bot-1", { label: `w${i}`, command: "claude --model opus 'hi'" });
  const results = await Promise.allSettled(Array.from({ length: 40 }, (_, i) => claude(i)));
  assert.deepEqual(results.map((result) => result.status), [...Array(10).fill("fulfilled"), ...Array(30).fill("rejected")]);
  for (const result of results.slice(10)) assert.match(result.reason.message, /^Not enough free memory for another terminal \(6\.0 GB free, 6\.4 GB needed\)\.(?: Open: bot-1 \d+\.)? Close a finished pane with terminal_close or open it on another PC with host\.$/);
  assert.equal(f.children.length, 10);
  clock += 59_999;
  await assert.rejects(claude(40), /6\.0 GB free, 6\.4 GB needed/);
  clock += 1;
  free = 0.5 * GB;
  await assert.rejects(claude(41), /\(0\.5 GB free, 0\.6 GB needed\)\. Open: bot-1 10\. Close a finished pane/);
  free = 0.6 * GB;
  assert.ok((await claude(42)).sessionId);
});

test("a pane closed or exited while still loading gives its share back", async () => {
  let owner;
  const f = fixture({ owner: () => owner, now: () => 42, freeMemory: () => 0.7 * 1024 ** 3 });
  owner = f.owner;
  const claude = () => f.host.openForBot("bot-1", { label: "w", command: "claude --model opus 'hi'" });
  const first = await claude();
  await assert.rejects(claude(), /\(0\.7 GB free, 1\.2 GB needed\)/);
  await f.host.closeForBot("bot-1", first.sessionId);
  assert.ok((await claude()).sessionId);
  f.children.at(-1).exit({ exitCode: 0 });
  assert.ok((await claude()).sessionId);
});

test("a shell pane still loading adds its own smaller share, and a failed open adds none", async () => {
  let owner;
  let free = 8 * 1024 ** 3;
  const f = fixture({ owner: () => owner, now: () => 42, freeMemory: () => free });
  owner = f.owner;
  await f.host.openForBot("bot-1", { label: "s1" });
  await f.host.openForBot("bot-2", { label: "s2" });
  await assert.rejects(f.host.openForBot("bot-1", { label: "gone", command: "claude", cwd: path.join(os.tmpdir(), "wink-missing-folder") }), /Terminal folder is unavailable/);
  free = 0.7 * 1024 ** 3;
  await assert.rejects(f.host.openForBot("bot-1", { label: "c", command: "claude --model opus 'hi'" }), /\(0\.7 GB free, 0\.8 GB needed\)/);
  free = 0.8 * 1024 ** 3;
  assert.ok((await f.host.openForBot("bot-1", { label: "c", command: "claude --model opus 'hi'" })).sessionId);
});

test("openForBot submits a command with exactly one Enter", async () => {
  let owner;
  const f = fixture({ owner: () => owner });
  owner = f.owner;
  for (const command of ["echo ok", "echo ok\n", "echo ok\r\n", "echo ok\r"]) await f.host.openForBot("bot-1", { command });
  assert.deepEqual(f.children.map((child) => child.writes), [["echo ok\r"], ["echo ok\r"], ["echo ok\r"], ["echo ok\r"]]);
});

test("a pane the bot spawned never raises the user's terminal alert", async () => {
  let owner;
  const f = fixture({ owner: () => owner, activityCoalesceMs: 5, attentionCooldownMs: 0 });
  owner = f.owner;
  const pane = await f.host.openForBot("bot-1", { label: "worker", command: "claude" });
  f.children[0].data("working\x07");
  await wait(15);
  assert.equal(f.host.attendBot("bot-1", pane.sessionId), false);
  f.children[0].exit({ exitCode: 1 });
  assert.equal(f.events.some(([channel]) => channel === "terminal:attention"), false);
  f.host.dispose();
});

test("a mailbox note still raises the alert on the user's own terminal", async () => {
  let owner;
  const f = fixture({ owner: () => owner, attentionCooldownMs: 0 });
  owner = f.owner;
  const main = await f.host.open(f.event, f.input);
  const attention = () => f.events.filter(([channel]) => channel === "terminal:attention").map(([, value]) => value);
  assert.equal(f.host.attendBot("bot-2", main.id), false);
  assert.equal(f.host.attendBot("bot-1", main.id), true);
  assert.deepEqual(attention(), [{ id: main.id, botId: "bot-1", reason: "activity" }]);
  f.host.acknowledge(f.event, main.id);
  f.children[0].exit({ exitCode: 0 });
  f.host.acknowledge(f.event, main.id);
  assert.equal(f.host.attendBot("bot-1", main.id), false);
  assert.equal(attention().length, 2);
  f.host.dispose();
});

test("exited panes do not hold global slots and reclaiming them emits terminal:closed", async () => {
  let owner;
  const f = fixture({ owner: () => owner });
  owner = f.owner;
  const exited = [];
  for (let i = 0; i < 32; i += 1) {
    exited.push((await f.host.openForBot("bot-1", {})).sessionId);
    f.children[i].exit({ exitCode: 0 });
  }
  const next = await f.host.openForBot("bot-1", {});
  assert.ok(next.sessionId);
  const closed = f.events.filter(([channel]) => channel === "terminal:closed").map(([, value]) => value);
  assert.deepEqual(closed, exited.map((id) => ({ id, botId: "bot-1" })));
  await assert.rejects(f.host.open(f.event, { ...f.input, sessionId: exited[0] }), /Unknown terminal/);
});

function stallFixture({ failures = 0, commandEcho = true, shellIntegration = false, ...options } = {}) {
  let owner;
  let clock = Date.UTC(2026, 9, 4);
  const { notes, ...mail } = paneMailbox(failures);
  const f = fixture({
    owner: () => owner,
    ...mail,
    stallCheckMs: 5,
    now: () => clock,
    ...options,
  });
  owner = f.owner;
  const openForBot = f.host.openForBot.bind(f.host);
  f.host.openForBot = async (botId, input = {}) => {
    const pane = await openForBot(botId, input);
    if (shellIntegration) {
      const child = f.children.find((child) => child.options.env.ORBIT_PANE === pane.sessionId);
      child.data(finishedMark(pane, 0));
      if (input.command) child.data(startedMark(pane, input.command.split(/\r?\n|\r/)[0]));
    }
    if (commandEcho && input.command) {
      f.children.find((child) => child.options.env.ORBIT_PANE === pane.sessionId).data(`${input.command}\r\n`);
    }
    return pane;
  };
  // Lets the stall check sample the screen before the clock moves.
  const settle = () => wait(25);
  const advance = async (ms) => { clock += ms; await settle(); };
  return { ...f, notes, settle, advance };
}

for (const [wrap, split] of [["unwrapped", null], ["key", 1], ["secret", 30]]) for (const kind of ["STALLED", "FINISHED", "EXITED", "snag"]) {
  test(`${kind} tails mask mailbox grants and preserve other screen text (${wrap})`, async (t) => {
    const snags = [];
    const f = stallFixture({ shellIntegration: kind === "FINISHED", failures: kind === "snag" ? 99 : 0, snag: (snag) => snags.push(snag) });
    t.after(() => f.host.dispose());
    const pane = await f.host.openForBot("bot-1", { label: "W", command: "codex go" });
    const prefix = "command-line listing: codex -c shell_environment_policy.set.ORBIT_MSG_AUTH='";
    f.host.resize(f.event, pane.sessionId, split === null ? 240 : prefix.length + split, 30);
    const grant = mailboxGrant("test-token", pane.sessionId, "bot-1", "bot-1");
    const legacy = mailboxGrant("test-token", "legacy", "bot-1", "bot-1");
    const text = `${prefix}${grant}'\nORBIT_MSG_TOKEN='${legacy}'\n한글  sqlite_home=acct_fixture  forced_login_method=chatgpt\nunchanged 12345678.short`;
    f.children[0].data(`\x1b[2J\x1b[H${text.replaceAll("\n", "\r\n")}\r\n`);
    const screen = f.host.readBot("bot-1", { sessionId: pane.sessionId }).screenText.split("\n").map((line) => line.trimEnd()).filter(Boolean).join("\n");
    const wrapped = split === null ? grant : `${grant.slice(0, split)}\n${grant.slice(split)}`;
    assert.ok(screen.includes(wrapped));
    await f.settle();
    if (kind === "FINISHED") f.children[0].data(finishedMark(pane));
    if (kind === "EXITED") f.children[0].exit({ exitCode: 1 });
    await f.advance(kind === "FINISHED" || kind === "EXITED" ? 10_000 : 121_000);
    if (kind === "snag") for (let i = 0; i < 4; i++) await f.advance(61_000);
    const output = kind === "snag" ? snags[0]?.tail.trimEnd() : f.notes[0]?.text.split("Last lines:\n")[1];
    assert.ok(output);
    for (const part of wrapped.slice(wrapped.indexOf(".") + 1).split("\n")) assert.ok(!output.includes(part));
    assert.ok(!output.includes(legacy.split(".")[1]));
    const key = grant.split(".")[0];
    const masked = split === null ? `${key}.***` : split < key.length ? `${key.slice(0, split)}\n${key.slice(split)}.***` : `${key}.***\n`;
    assert.equal(output, screen.replace(wrapped, masked).replace(legacy, `${legacy.split(".")[0]}.***`));
  });
}

// Recorded from Claude Code 2.1.306 in a fresh folder; No is selected.
const CLAUDE_FOLDER_TRUST = "\x1b[1t\x1b[c\x1b[?1004h\x1b[?9001h\x1b]0;claude\x1b\\\x1b7\x1b[r\x1b8\x1b[?25h\x1b[?25l\x1b[?2004h\x1b[?2031h\x1b[?1004h\x1b[?9001l\x1b[?9001h\r\n────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────\r\n\x1b[2GAccessing\x1b[12Gworkspace:\r\n\r\n\x1b[2GC:\\Users\\tester\\AppData\\Local\\Temp\\wink-WORKER-TRUST-MENU\\fresh-iieFbG\r\n\r\n\x1b[2GQuick\x1b[8Gsafety\x1b[15Gcheck:\x1b[22GIs\x1b[25Gthis\x1b[30Ga\x1b[32Gproject\x1b[40Gyou\x1b[44Gcreated\x1b[52Gor\x1b[55Gone\x1b[59Gyou\x1b[63Gtrust?\x1b[70G(Like\x1b[76Gyour\x1b[81Gown\x1b[85Gcode,\x1b[91Ga\x1b[93Gwell-known\x1b[104Gopen\x1b[109Gsource\r\n\x1b[2Gproject,\x1b[11Gor\x1b[14Gwork\x1b[19Gfrom\x1b[24Gyour\x1b[29Gteam).\x1b[36GIf\x1b[39Gnot,\x1b[44Gtake\x1b[49Ga\x1b[51Gmoment\x1b[58Gto\x1b[61Greview\x1b[68Gwhat's\x1b[75Gin\x1b[78Gthis\x1b[83Gfolder\x1b[90Gfirst.\r\n\r\n\x1b[2GClaude\x1b[9GCode'll\x1b[17Gbe\x1b[20Gable\x1b[25Gto\x1b[28Gread,\x1b[34Gedit,\x1b[40Gand\x1b[44Gexecute\x1b[52Gfiles\x1b[58Ghere.\r\n\r\n\x1b[2GSecurity\x1b[11Gguide\r\n\r\n\x1b[2G>\x1b[4GNo,\x1b[8Gexit\r\n\x1b[4GYes,\x1b[9GI\x1b[11Gtrust\x1b[17Gthis\x1b[22Gfolder\r\n\r\n\x1b[2GEnter\x1b[8Gto\x1b[11Gconfirm\x1b[19G·\x1b[21GEsc\x1b[25Gto\x1b[28Gcancel\r\n\x1b[1C\x1b[4A\x1b[>0q\x1b[?u\x1b]7501;?\x07\x1b[c";
const CLAUDE_FOLDER_TRUST_YES = "\n────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────\n Accessing workspace:\n\n C:\\Users\\tester\\AppData\\Local\\Temp\\wink-WORKER-TRUST-MENU\\fresh-iieFbG\n\n Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source\n project, or work from your team). If not, take a moment to review what's in this folder first.\n\n Claude Code'll be able to read, edit, and execute files here.\n\n Security guide\n\n   No, exit\n > Yes, I trust this folder\n\n Enter to confirm · Esc to cancel";
const CLAUDE_TRUST_COMMAND = "claude --model opus --dangerously-skip-permissions 'Read card.md and do it.'";

function trustFixture(t, options = {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.UTC(2026, 9, 24) });
  const f = stallFixture({ stallCheckMs: 10_000, now: () => Date.now(), ...options });
  const advance = async (ms) => { t.mock.timers.tick(ms); await Promise.resolve(); };
  return { ...f, settle: () => advance(500), advance };
}

const CLAUDE_THEME = JSON.parse(fs.readFileSync(new URL("../test/fixtures/recorded/claude/onboarding-theme.json", import.meta.url), "utf8")).reply;
const CLAUDE_NOTES = JSON.parse(fs.readFileSync(new URL("../test/fixtures/recorded/claude/onboarding-notes.json", import.meta.url), "utf8")).reply;
const CLAUDE_THEME_2_1_341 = JSON.parse(fs.readFileSync(new URL("../test/fixtures/recorded/claude/onboarding-theme-2.1.341.json", import.meta.url), "utf8")).reply;
const CLAUDE_NOTES_2_1_341 = JSON.parse(fs.readFileSync(new URL("../test/fixtures/recorded/claude/onboarding-notes-2.1.341.json", import.meta.url), "utf8")).reply;
const CLAUDE_THEME_2_1_358 = JSON.parse(fs.readFileSync(new URL("../test/fixtures/recorded/claude/onboarding-theme-2.1.358.json", import.meta.url), "utf8")).reply;
const onboardingScreen = (recorded) => "\x1b[2J\x1b[H" + recorded.screen.replaceAll("\n", "\r\n");

for (const [name, recorded] of [
  ["theme", CLAUDE_THEME],
  ["security notes", CLAUDE_NOTES],
  ["2.1.341 theme", CLAUDE_THEME_2_1_341],
  ["2.1.341 security notes", CLAUDE_NOTES_2_1_341],
  ["2.1.358 theme", CLAUDE_THEME_2_1_358],
]) {
  test(`answers Claude's ${name} screen once on a worker pane`, async (t) => {
    const f = trustFixture(t, { commandEcho: false });
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { command: CLAUDE_TRUST_COMMAND });
    const child = f.children[0];
    for (const { data } of recorded.chunks) child.data(data);
    await f.advance(499);
    assert.equal(child.writes.length, 1);
    await f.advance(1);
    assert.deepEqual(child.writes, [CLAUDE_TRUST_COMMAND + "\r", "\r"]);
    child.data(onboardingScreen(recorded));
    await f.advance(1_000);
    assert.equal(child.writes.length, 2);
  });
}

test("answers onboarding screens without the bypass flag", async (t) => {
  const f = trustFixture(t, { commandEcho: false });
  t.after(() => f.host.dispose());
  const command = "claude --model opus 'Read card.md'";
  await f.host.openForBot("bot-1", { command });
  for (const recorded of [CLAUDE_THEME, CLAUDE_NOTES]) {
    f.children[0].data(onboardingScreen(recorded));
    await f.settle();
  }
  assert.deepEqual(f.children[0].writes, [command + "\r", "\r", "\r"]);
});

test("answers theme, notes, then folder trust in order on a fresh account dir", async (t) => {
  const f = trustFixture(t, { commandEcho: false });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { command: CLAUDE_TRUST_COMMAND });
  const child = f.children[0];
  for (const recorded of [CLAUDE_THEME, CLAUDE_NOTES]) {
    child.data(onboardingScreen(recorded));
    await f.settle();
  }
  child.data("\x1b[2J\x1b[H" + CLAUDE_FOLDER_TRUST);
  await f.settle();
  child.data("\x1b[2J\x1b[H" + CLAUDE_FOLDER_TRUST_YES.replaceAll("\n", "\r\n"));
  await f.settle();
  assert.deepEqual(child.writes, [CLAUDE_TRUST_COMMAND + "\r", "\r", "\r", "\x1b[B", "\r"]);
});

test("answers 2.1.341 theme, notes, then folder trust in order on a fresh account dir", async (t) => {
  const f = trustFixture(t, { commandEcho: false });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { command: CLAUDE_TRUST_COMMAND });
  const child = f.children[0];
  for (const recorded of [CLAUDE_THEME_2_1_341, CLAUDE_NOTES_2_1_341]) {
    child.data(onboardingScreen(recorded));
    await f.settle();
  }
  child.data("\x1b[2J\x1b[H");
  for (const entry of CLAUDE_TRUST_FRESH_2_1_341.redraw) child.data(entry.data);
  await f.settle();
  child.data(CLAUDE_TRUST_FRESH_2_1_341.afterDown);
  await f.settle();
  assert.deepEqual(child.writes, [CLAUDE_TRUST_COMMAND + "\r", "\r", "\r", "\x1b[B", "\r"]);
});

test("answers 2.1.358 folder trust before its theme and notes", async (t) => {
  const f = trustFixture(t, { commandEcho: false });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { command: CLAUDE_TRUST_COMMAND });
  const child = f.children[0];
  for (const entry of CLAUDE_TRUST_FRESH_2_1_358.redraw) child.data(entry.data);
  await f.settle();
  child.data(CLAUDE_TRUST_FRESH_2_1_358.afterDown);
  await f.settle();
  for (const recorded of [CLAUDE_THEME_2_1_358, CLAUDE_NOTES_2_1_341]) {
    child.data(onboardingScreen(recorded));
    await f.settle();
  }
  assert.deepEqual(child.writes, [CLAUDE_TRUST_COMMAND + "\r", "\x1b[B", "\r", "\r", "\r"]);
});

for (const [name, screen] of [
  ["unicode Auto selection", CLAUDE_THEME_2_1_341.screen.replace("> √   Auto", "❯ ✔ Auto")],
  ["Light mode with GitHub preview", CLAUDE_THEME_2_1_341.screen
    .replace("░▓▓███▓▓░", "██▒▒██")
    .replace("> √   Auto (match terminal)", "      Auto (match terminal)")
    .replace("      Light mode", "❯ ✔ Light mode")
    .replace("Monokai Extended", "GitHub")],
  ["ANSI mode selection", CLAUDE_THEME_2_1_341.screen
    .replace("> √   Auto (match terminal)", "      Auto (match terminal)")
    .replace("      Dark mode (ANSI colors only)", "> √   Dark mode (ANSI colors only)")
    .replace("Monokai Extended", "ansi")],
]) {
  test(`answers Claude's theme screen with ${name}`, async (t) => {
    const f = trustFixture(t, { commandEcho: false });
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { command: CLAUDE_TRUST_COMMAND });
    f.children[0].data(onboardingScreen({ screen }));
    await f.settle();
    assert.deepEqual(f.children[0].writes, [CLAUDE_TRUST_COMMAND + "\r", "\r"]);
  });
}

test("answers onboarding screens on a resumed pane", async (t) => {
  const nativeId = "00000000-0000-4000-8000-000000000001";
  const f = trustFixture(t, { commandEcho: false, workerAccountsEnabled: true,
    paneRuns: { claim: () => true, started() {}, ended() {} },
    workerLaunch: async () => ({ kind: "managed", executable: "claude", args: ["--resume", nativeId, "--dangerously-skip-permissions"],
      account: { id: "fixture", generation: 1 }, environment: {},
      session: { engine: "claude", nativeId, launchGeneration: "fixture-resume" } }),
  });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { command: "claude" }, { id: "old-pane", session: { engine: "claude", nativeId } });
  const child = f.children[0];
  for (const recorded of [CLAUDE_THEME, CLAUDE_NOTES]) {
    child.data(onboardingScreen(recorded));
    assert.equal(f.host.workerResumeStatus(pane.sessionId), "pending");
    await f.settle();
  }
  child.data("\x1b[2J\x1b[H" + CLAUDE_FOLDER_TRUST);
  assert.equal(f.host.workerResumeStatus(pane.sessionId), "pending");
  await f.settle();
  child.data("\x1b[2J\x1b[H" + CLAUDE_FOLDER_TRUST_YES.replaceAll("\n", "\r\n"));
  assert.equal(f.host.workerResumeStatus(pane.sessionId), "pending");
  await f.settle();
  assert.deepEqual(child.writes.slice(1), ["\r", "\r", "\x1b[B", "\r"]);
});

test("does not answer a stale onboarding timer after redraw or close", async (t) => {
  const f = trustFixture(t, { commandEcho: false });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { command: CLAUDE_TRUST_COMMAND });
  const child = f.children[0];
  child.data(onboardingScreen(CLAUDE_THEME));
  await f.advance(499);
  child.data("\x1b[?25l");
  await f.advance(499);
  assert.equal(child.writes.length, 1);
  await f.advance(1);
  assert.equal(child.writes.length, 2);
  child.data(onboardingScreen(CLAUDE_NOTES));
  await f.host.closeBotPanes("bot-1");
  await f.settle();
  assert.equal(child.writes.length, 2);
});

test("does not answer onboarding text after the first working prompt", async (t) => {
  const f = trustFixture(t, { commandEcho: false });
  t.after(() => f.host.dispose());
  const rule = "─".repeat(40);
  for (const prompt of ["❯ \r\n? for shortcuts", `${rule}\r\n❯ Read card.md\r\n${rule}`, "✻ Reading card… (3s · esc to interrupt)"]) {
    await f.host.openForBot("bot-1", { command: CLAUDE_TRUST_COMMAND });
    const child = f.children.at(-1);
    child.data("\x1b[2J\x1b[H" + prompt);
    for (const recorded of [CLAUDE_THEME, CLAUDE_NOTES]) {
      child.data(onboardingScreen(recorded));
      await f.settle();
    }
    assert.deepEqual(child.writes, [CLAUDE_TRUST_COMMAND + "\r"]);
  }
});

test("answers onboarding screens after a two-line shell prompt", async (t) => {
  const f = trustFixture(t, { commandEcho: false });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { command: CLAUDE_TRUST_COMMAND });
  const child = f.children[0];
  child.data("C:\\repo\r\n❯ " + CLAUDE_TRUST_COMMAND + "\r\n");
  for (const recorded of [CLAUDE_THEME_2_1_341, CLAUDE_NOTES_2_1_341]) {
    child.data(onboardingScreen(recorded));
    await f.settle();
  }
  assert.deepEqual(child.writes, [CLAUDE_TRUST_COMMAND + "\r", "\r", "\r"]);
});

for (const [name, recorded] of [
  ["theme", CLAUDE_THEME],
  ["notes", CLAUDE_NOTES],
  ["2.1.341 theme", CLAUDE_THEME_2_1_341],
  ["2.1.341 notes", CLAUDE_NOTES_2_1_341],
  ["2.1.358 theme", CLAUDE_THEME_2_1_358],
]) {
  test(`waits for the complete onboarding ${name} screen and footer`, async (t) => {
    const f = trustFixture(t, { commandEcho: false });
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { command: CLAUDE_TRUST_COMMAND });
    const child = f.children[0];
    const text = recorded.screen.trimEnd();
    for (const invalid of [text.slice(0, text.lastIndexOf("\n")), text.replace("Claude", "Other"), text + "\n> quoted output"]) {
      child.data(onboardingScreen({ screen: invalid }));
      await f.settle();
      assert.equal(child.writes.length, 1);
    }
    child.data(onboardingScreen(recorded));
    await f.settle();
    assert.equal(child.writes.length, 2);
  });
}

for (const [name, screen] of [
  ["no selected theme option", CLAUDE_THEME_2_1_341.screen.replace("> √   Auto", "      Auto")],
  ["two selected theme options", CLAUDE_THEME_2_1_341.screen.replace("      Dark mode", "> √   Dark mode")],
  ["unmarked cursor on theme option", CLAUDE_THEME_2_1_341.screen.replace("> √   Auto", ">     Auto")],
  ["unknown theme option", CLAUDE_THEME_2_1_341.screen.replace("Light mode", "Solar mode")],
  ["unknown syntax theme", CLAUDE_THEME_2_1_341.screen.replace("Monokai Extended", "Solarized")],
  ["unknown 2.1.358 footer", CLAUDE_THEME_2_1_358.screen.replace("enter to continue", "enter to buy")],
  ["three-dot security notes footer", CLAUDE_NOTES_2_1_341.screen.replace("Press Enter to continue", "Press Enter to continue...")],
  ["extra words on security notes footer", CLAUDE_NOTES_2_1_341.screen.replace("Press Enter to continue", "Press Enter to continue now")],
]) {
  test(`ignores look-alike onboarding screen: ${name}`, async (t) => {
    const f = trustFixture(t, { commandEcho: false });
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { command: CLAUDE_TRUST_COMMAND });
    f.children[0].data(onboardingScreen({ screen }));
    await f.settle();
    assert.deepEqual(f.children[0].writes, [CLAUDE_TRUST_COMMAND + "\r"]);
  });
}

for (const action of ["PTY replacement", "launch generation", "same-engine relaunch", "queued redraw", "exit"]) {
  test(`drops pending onboarding keys on ${action}`, async (t) => {
    let session;
    const f = trustFixture(t, { commandEcho: false,
      paneCleanup: { start() {}, opened(value) { session = value; }, closed() {}, dispose() {} },
    });
    t.after(() => f.host.dispose());
    const pane = await f.host.openForBot("bot-1", { command: CLAUDE_TRUST_COMMAND });
    const child = f.children[0];
    child.data(onboardingScreen(CLAUDE_THEME));
    if (action === "PTY replacement") session.pty = { ...child };
    if (action === "launch generation") session.workerSession = { run: { launchGeneration: "replacement" } };
    if (action === "same-engine relaunch") f.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: CLAUDE_TRUST_COMMAND + "\r" });
    if (action === "exit") child.exit({ exitCode: 0 });
    if (action === "queued redraw") { t.mock.timers.tick(500); child.data("\x1b[?25l"); }
    await f.advance(action === "queued redraw" ? 499 : 500);
    assert.equal(child.writes.length, action === "same-engine relaunch" ? 2 : 1);
  });
}

for (const [name, text] of [["typed text", "x"], ["arrow key", "\x1b[A"], ["Enter", "\r"]]) {
  test(`cancels pending onboarding keys on user ${name}`, async (t) => {
    const f = trustFixture(t, { commandEcho: false });
    t.after(() => f.host.dispose());
    const pane = await f.host.openForBot("bot-1", { command: CLAUDE_TRUST_COMMAND });
    const child = f.children[0];
    child.data(onboardingScreen(CLAUDE_THEME));
    t.mock.timers.tick(500);
    f.host.write(f.event, pane.sessionId, text);
    await Promise.resolve();
    assert.deepEqual(child.writes, [CLAUDE_TRUST_COMMAND + "\r", text]);
  });
}

test("keeps a pending onboarding answer through a terminal reply", async (t) => {
  const f = trustFixture(t, { commandEcho: false });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { command: CLAUDE_TRUST_COMMAND });
  const child = f.children[0];
  const da = "\x1b[?1;2c";
  const version = "\x1bP>|XTerm(390)\x1b\\";
  child.data(onboardingScreen(CLAUDE_THEME));
  await f.advance(200);
  f.host.write(f.event, pane.sessionId, da);
  await f.advance(100);
  f.host.write(f.event, pane.sessionId, version);
  await f.advance(199);
  assert.deepEqual(child.writes, [CLAUDE_TRUST_COMMAND + "\r", da, version]);
  await f.advance(1);
  assert.deepEqual(child.writes, [CLAUDE_TRUST_COMMAND + "\r", da, version, "\r"]);
  await f.advance(1_000);
  assert.equal(child.writes.length, 4);
});

test("keeps onboarding armed through supported terminal reply shapes", async (t) => {
  const f = trustFixture(t, { commandEcho: false });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { command: CLAUDE_TRUST_COMMAND });
  const child = f.children[0];
  const replies = ["\x1b[?1;2c", "\x1b[>0;276;0c", "\x1b[0n", "\x1b[?0n", "\x1b[12;34R", "\x1b[?12;34R",
    "\x1b[?2004;1$y", "\x1b[4;640;480t", "\x1b[?1u", "\x1b]10;rgb:0000/0000/0000\x07", "\x1b]11;rgb:ffff/ffff/ffff\x1b\\",
    "\x1bP>|XTerm(390)\x1b\\", "\x1b[?1;2c\x1b[?1u"];
  child.data(onboardingScreen(CLAUDE_THEME));
  await f.advance(200);
  for (const reply of replies) f.host.write(f.event, pane.sessionId, reply);
  await f.advance(300);
  assert.deepEqual(child.writes, [CLAUDE_TRUST_COMMAND + "\r", ...replies, "\r"]);
});

for (const text of ["\x1b[A", "\x1b[?1;2cx", "x\x1b[?1;2c", "\x1b[?1;2c\x1b[A", "\x1b[?1;2c\n", "\x1b]11;rgb:ffff/ffff/ffff", "\x1bP>|XTerm(390)"]) {
  test(`cancels onboarding for input outside whole terminal replies: ${JSON.stringify(text)}`, async (t) => {
    const f = trustFixture(t, { commandEcho: false });
    t.after(() => f.host.dispose());
    const pane = await f.host.openForBot("bot-1", { command: CLAUDE_TRUST_COMMAND });
    const child = f.children[0];
    child.data(onboardingScreen(CLAUDE_THEME));
    await f.advance(200);
    f.host.write(f.event, pane.sessionId, text);
    await f.advance(300);
    assert.deepEqual(child.writes, [CLAUDE_TRUST_COMMAND + "\r", text]);
  });
}

test("ignores onboarding text on user panes and non-Claude panes", async (t) => {
  const f = trustFixture(t, { commandEcho: false });
  t.after(() => f.host.dispose());
  const pane = await f.host.open(f.event, f.input);
  f.host.write(f.event, pane.id, CLAUDE_TRUST_COMMAND + "\r");
  await f.host.openForBot("bot-1", { command: "codex" });
  for (const recorded of [CLAUDE_THEME, CLAUDE_NOTES]) {
    for (const child of f.children) child.data(onboardingScreen(recorded));
    await f.settle();
  }
  assert.deepEqual(f.children.map((child) => child.writes.length), [1, 1]);
});

test("ignores onboarding text quoted inside worker output", async (t) => {
  const f = trustFixture(t, { commandEcho: false });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { command: CLAUDE_TRUST_COMMAND });
  for (const recorded of [CLAUDE_THEME, CLAUDE_NOTES]) {
    f.children[0].data("\x1b[2J\x1b[HThe fixture contains:\r\n" + recorded.screen.replaceAll("\n", "\r\n") + "\r\nEnd of fixture.");
    await f.settle();
  }
  assert.equal(f.children[0].writes.length, 1);
});

const AGY_TRUST = JSON.parse(fs.readFileSync(new URL("./terminal-host.agy-trust-shell.fixture.json", import.meta.url), "utf8"));
const AGY_TRUST_SIGNIN = JSON.parse(fs.readFileSync(new URL("./terminal-host.agy-trust.fixture.json", import.meta.url), "utf8"));
const AGY_TRUST_COMMAND = "$env:AGY_CLI_DISABLE_AUTO_UPDATE='true'; agy --model gemini-3.8-flash-low --dangerously-skip-permissions";
const AGY_TRUST_MENU = "\x1b[2J\x1b[H" + AGY_TRUST.redraw.at(-1).data;
const AGY_TRUST_BLOCK = AGY_TRUST_MENU.slice(0, AGY_TRUST_MENU.indexOf("enter Confirm") + "enter Confirm".length);
const AGY_TRUST_NO = AGY_TRUST_MENU.replace("> Yes, I trust this folder", "  Yes, I trust this folder").replace("  No, exit", "> No, exit");

for (const [name, recorded] of [["below a PowerShell prompt", AGY_TRUST], ["after signing in", AGY_TRUST_SIGNIN]]) {
  test(`Antigravity folder trust answers the recorded menu once ${name}`, async (t) => {
    const f = trustFixture(t, { commandEcho: false });
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { command: AGY_TRUST_COMMAND });
    const child = f.children[0];
    let elapsed = 0;
    for (const entry of recorded.redraw) {
      await f.advance(entry.t - elapsed);
      elapsed = entry.t;
      child.data(entry.data);
      assert.deepEqual(child.writes, [AGY_TRUST_COMMAND + "\r"]);
    }
    await f.advance(499);
    assert.equal(child.writes.length, 1);
    await f.advance(1);
    assert.deepEqual(child.writes, [AGY_TRUST_COMMAND + "\r", "\r"]);
    child.data(AGY_TRUST_MENU);
    await f.advance(1_000);
    assert.equal(child.writes.length, 2);
  });
}

for (const [name, command, menu] of [
  ["no bypass flag", AGY_TRUST_COMMAND.replace(" --dangerously-skip-permissions", ""), AGY_TRUST_MENU],
  ["quoted bypass text", "agy -i '--dangerously-skip-permissions'", AGY_TRUST_MENU],
  ["another engine", "gemini --dangerously-skip-permissions", AGY_TRUST_MENU],
  ["Claude pane", CLAUDE_TRUST_COMMAND, AGY_TRUST_MENU],
  ["No selected", AGY_TRUST_COMMAND, AGY_TRUST_NO],
  ["no selection", AGY_TRUST_COMMAND, AGY_TRUST_MENU.replace("> Yes,", "  Yes,")],
  ["wrong workspace title", AGY_TRUST_COMMAND, AGY_TRUST_MENU.replace("Accessing workspace:", "Workspace contents:")],
  ["wrong title", AGY_TRUST_COMMAND, AGY_TRUST_MENU.replace("Do you trust the contents of this project?", "Allow this action?")],
  ["wrong permission", AGY_TRUST_COMMAND, AGY_TRUST_MENU.replace("Antigravity CLI", "Another CLI")],
  ["wrong footer", AGY_TRUST_COMMAND, AGY_TRUST_MENU.replace("enter Confirm", "enter Delete")],
  ["earlier menu followed by output", AGY_TRUST_COMMAND, AGY_TRUST_BLOCK + "\r\nOther output follows."],
  ["output after status lines", AGY_TRUST_COMMAND, AGY_TRUST_BLOCK + "\r\n◆ Gemini 3.8 Flash │ flash\r\nOther output follows."],
  ["later No selection", AGY_TRUST_COMMAND, AGY_TRUST_BLOCK + "\r\n" + AGY_TRUST_BLOCK.replace("\x1b[2J\x1b[H", "").replace("> Yes, I trust this folder", "  Yes, I trust this folder").replace("  No, exit", "> No, exit")],
]) {
  test(`Antigravity folder trust ignores ${name}`, async (t) => {
    const f = trustFixture(t, { commandEcho: false });
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { command });
    f.children[0].data(menu);
    await f.advance(1_000);
    assert.deepEqual(f.children[0].writes, [command + "\r"]);
  });
}

for (const [name, menu] of [
  ["no status lines", AGY_TRUST_BLOCK],
  ["model status", AGY_TRUST_BLOCK + "\r\n◆ Gemini 3.8 Flash │ flash"],
  ["model and usage status", AGY_TRUST_BLOCK + "\r\n◆ Gemini 3.8 Flash │ flash\r\n▰▰▰▰▰ 98% │ ↑15.9k ↓4.8k"],
  ["wrapped path", AGY_TRUST_BLOCK.replace("Do you trust", "another\\path\\segment\r\nand\\one\\more\r\nDo you trust")],
  ["no path lines", AGY_TRUST_BLOCK.replace(/C:\\[^\r\n]+\r\n/u, "")],
  ["later Yes selection", AGY_TRUST_BLOCK.replace("> Yes, I trust this folder", "  Yes, I trust this folder").replace("  No, exit", "> No, exit") + "\r\n" + AGY_TRUST_BLOCK.replace("\x1b[2J\x1b[H", "")],
]) {
  test(`Antigravity folder trust accepts the last menu with ${name}`, async (t) => {
    const f = trustFixture(t, { commandEcho: false });
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { command: AGY_TRUST_COMMAND });
    f.children[0].data(menu.replace("\x1b[2J\x1b[H", "\x1b[2J\x1b[HPS C:\\repo> agy\r\n"));
    await f.settle();
    assert.deepEqual(f.children[0].writes, [AGY_TRUST_COMMAND + "\r", "\r"]);
  });
}

test("Antigravity folder trust never confirms a transient Yes selection", async (t) => {
  const f = trustFixture(t, { commandEcho: false });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { command: AGY_TRUST_COMMAND });
  const child = f.children[0];
  child.data(AGY_TRUST_MENU);
  await f.advance(499);
  child.data(AGY_TRUST_NO);
  await f.advance(1_000);
  assert.deepEqual(child.writes, [AGY_TRUST_COMMAND + "\r"]);
  child.data(AGY_TRUST_MENU);
  await f.settle();
  assert.deepEqual(child.writes, [AGY_TRUST_COMMAND + "\r", "\r"]);
});

test("Antigravity folder trust waits for a split redraw to finish", async (t) => {
  const f = trustFixture(t, { commandEcho: false });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { command: AGY_TRUST_COMMAND });
  const child = f.children[0];
  const split = AGY_TRUST_MENU.indexOf("  No, exit");
  child.data(AGY_TRUST_MENU.slice(0, split));
  await f.settle();
  assert.equal(child.writes.length, 1);
  child.data(AGY_TRUST_MENU.slice(split));
  await f.settle();
  assert.deepEqual(child.writes, [AGY_TRUST_COMMAND + "\r", "\r"]);
});

for (const action of ["busy", "output", "exit", "close", "relaunch", "input"]) {
  test(`Antigravity folder trust drops pending Enter on ${action}`, async (t) => {
    const f = trustFixture(t, { commandEcho: false });
    t.after(() => f.host.dispose());
    const pane = await f.host.openForBot("bot-1", { command: AGY_TRUST_COMMAND });
    const child = f.children[0];
    child.data(AGY_TRUST_MENU);
    if (action === "busy") child.data("\x1b[2J\x1b[H  ⣽  Reading file...\r\n");
    if (action === "output") child.data("\r\nOther output follows.");
    if (action === "exit") child.exit({ exitCode: 0 });
    if (action === "close") await f.host.closeBotPanes("bot-1");
    if (action === "relaunch") f.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: "codex\r" });
    if (action === "input") f.host.write(f.event, pane.sessionId, "\x1b[B");
    await f.advance(1_000);
    const extra = action === "relaunch" ? ["codex\r"] : action === "input" ? ["\x1b[B"] : [];
    assert.deepEqual(child.writes, [AGY_TRUST_COMMAND + "\r", ...extra]);
  });
}

test("Antigravity folder trust stops scanning once agy is working and re-arms on relaunch", async (t) => {
  const f = trustFixture(t, { commandEcho: false });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { command: AGY_TRUST_COMMAND });
  const child = f.children[0];
  await f.advance(2_000);
  child.data("\x1b[2J\x1b[H  ⣽  Reading file...\r\n");
  child.data(AGY_TRUST_MENU);
  await f.settle();
  assert.deepEqual(child.writes, [AGY_TRUST_COMMAND + "\r"]);
  child.data("\x1b[2J\x1b[HPS C:\\repo> ");
  f.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: AGY_TRUST_COMMAND + "\r" });
  child.data(AGY_TRUST_MENU);
  await f.settle();
  assert.deepEqual(child.writes, [AGY_TRUST_COMMAND + "\r", AGY_TRUST_COMMAND + "\r", "\r"]);
});

function agyScreen(said, job, count, cols = 120) {
  const rule = "─".repeat(cols);
  return ["\x1b[2J\x1b[H" + said, rule, ">", rule, job, rule, "? for shortcuts" + `auto · Gemini Neon · high · ${count}`.padStart(cols - 15)].join("\r\n");
}
const AGY_COMMAND = ["  ● [11:31:28] node scripts/sample.mjs running", "1 task(s) · /tasks"];
const agyHelper = (clock) => [`  ● Agent(self: Sample) · Gemini Neon  Waiting for 1 background task · ${clock}`, "1 subagent · /agents"];

test("Antigravity folder trust reads its question in any capitals", async (t) => {
  const f = trustFixture(t, { commandEcho: false });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { command: AGY_TRUST_COMMAND });
  f.children[0].data(AGY_TRUST_BLOCK.replace("Accessing workspace", "Accessing Workspace").replace("Do you trust", "Do You Trust").replace("requires permission", "requires Permission").replace("I trust this folder", "I trust this Folder").replace("No, exit", "No, Exit").replace("enter Confirm", "Enter confirm"));
  await f.settle();
  assert.deepEqual(f.children[0].writes, [AGY_TRUST_COMMAND + "\r", "\r"]);
});

test("Antigravity folder trust is never answered once the input box was seen", async (t) => {
  const f = trustFixture(t, { commandEcho: false });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { command: AGY_TRUST_COMMAND });
  f.children[0].data(agyScreen("  Waiting.", ...AGY_COMMAND));
  await f.settle();
  f.children[0].data(AGY_TRUST_MENU);
  await f.advance(1_000);
  assert.deepEqual(f.children[0].writes, [AGY_TRUST_COMMAND + "\r"]);
});

for (const [name, screen, minutes, cols = 120] of [
  ["a command", () => agyScreen("  Waiting.", ...AGY_COMMAND), 20],
  ["a command in 80 columns", () => agyScreen("  Waiting.", ...AGY_COMMAND, 80), 20, 80],
  ["a timer", () => agyScreen("  Waiting.", "  ● [12:43:37] 4m timer running", "1 task(s) · /tasks"), 20],
  ["a sub-helper", () => agyScreen("  Waiting.", ...agyHelper("11m0s")), 20],
  ["a finished reply over a command", () => agyScreen("  All done.", ...AGY_COMMAND), 20],
  ["an indented chooser", () => agyScreen("  Choose a file\r\n  > blue\r\n    green\r\n  ↑/↓ navigate · enter confirm", ...AGY_COMMAND), 2],
  ["its limit line, indented", () => agyScreen("  You've reached your quota limit. Resets 3:00 PM.", ...AGY_COMMAND), 2],
  ["its limit line in other capitals", () => agyScreen("  You've Reached your Quota Limit.", ...AGY_COMMAND), 2],
  ["an indented warning", () => agyScreen("  ⚠ The model is overloaded.", ...AGY_COMMAND), 2],
  ["a question with a line after it", () => agyScreen("  Blue or green?\r\n  I wait for your word.", ...AGY_COMMAND), 2],
  ["an older question above newer work", () => agyScreen("  Blue or green?\r\n● Ran (sample)\r\n  Waiting for the sample.", ...AGY_COMMAND), 20],
  ["a sub-helper beside a command", () => agyScreen("  Waiting.", AGY_COMMAND[0], "1 task(s) · 1 subagent · /tasks"), 20],
  ["a sub-helper whose clock ticks", (s) => agyScreen("  Waiting.", ...agyHelper(`${Math.floor(s / 60)}m${s % 60}s`)), 20],
]) {
  test(`Gemini with ${name} is told after ${minutes} min`, async (t) => {
    const f = trustFixture(t);
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { label: "W", command: "agy go", cols, rows: 30 });
    const look = async (s) => {
      f.children[0].data(screen(s));
      await f.advance(10_000);
      await new Promise((resolve) => setImmediate(resolve));
    };
    for (let s = 0; s < minutes * 60; s += 10) await look(s);
    assert.deepEqual(f.notes, []);
    await look(minutes * 60);
    assert.equal(f.notes.length, 1);
  });
}

test("a relaunch sent as its line then Enter re-arms folder trust", async (t) => {
  const f = trustFixture(t, { commandEcho: false });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { command: AGY_TRUST_COMMAND });
  const child = f.children[0];
  await f.advance(2_000);
  child.data("\x1b[2J\x1b[H  ⣽  Reading file...\r\n");
  child.data("\x1b[2J\x1b[HPS C:\\repo> ");
  f.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: AGY_TRUST_COMMAND });
  f.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: "\r" });
  child.data(AGY_TRUST_MENU);
  await f.settle();
  assert.deepEqual(child.writes, [AGY_TRUST_COMMAND + "\r", AGY_TRUST_COMMAND, "\r", "\r"]);
});

test("keeps folder trust gated on bypass mode", async (t) => {
  const f = trustFixture(t, { commandEcho: false });
  t.after(() => f.host.dispose());
  const command = "claude --model opus 'Read card.md'";
  await f.host.openForBot("bot-1", { command });
  f.children[0].data(CLAUDE_FOLDER_TRUST);
  await f.settle();
  assert.deepEqual(f.children[0].writes, [command + "\r"]);
});

test("Claude folder trust waits for the recorded startup redraw to settle", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.UTC(2026, 9, 24) });
  const recorded = JSON.parse(fs.readFileSync(new URL("./terminal-host.trust.fixture.json", import.meta.url), "utf8"));
  const f = stallFixture({ commandEcho: false, stallCheckMs: 10_000, now: () => Date.now() });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { command: CLAUDE_TRUST_COMMAND });
  const child = f.children[0];
  let elapsed = 0;
  for (const entry of recorded.redraw) {
    t.mock.timers.tick(entry.t - elapsed);
    elapsed = entry.t;
    child.data(entry.data);
    await Promise.resolve();
    assert.deepEqual(child.writes, [CLAUDE_TRUST_COMMAND + "\r"]);
  }
  t.mock.timers.tick(499);
  await Promise.resolve();
  assert.equal(child.writes.length, 1);
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.deepEqual(child.writes, [CLAUDE_TRUST_COMMAND + "\r", "\x1b[B"]);
  child.data(recorded.redraw.find((entry) => entry.data.includes("1B>")).data);
  await Promise.resolve();
  assert.equal(child.writes.length, 2);
  t.mock.timers.tick(500);
  await Promise.resolve();
  assert.deepEqual(child.writes, [CLAUDE_TRUST_COMMAND + "\r", "\x1b[B", "\r"]);
  for (const entry of recorded.redraw) child.data(entry.data);
  t.mock.timers.tick(1_000);
  await Promise.resolve();
  assert.equal(child.writes.length, 3);
});

const CLAUDE_TRUST_FRESH_2_1_341 = JSON.parse(fs.readFileSync(new URL("./terminal-host.claude-trust.fixture.json", import.meta.url), "utf8"));
const CLAUDE_TRUST_WORKTREE_2_1_341 = JSON.parse(fs.readFileSync(new URL("./terminal-host.claude-trust-worktree.fixture.json", import.meta.url), "utf8"));
const CLAUDE_TRUST_FRESH_2_1_358 = JSON.parse(fs.readFileSync(new URL("../test/fixtures/recorded/claude/folder-trust-2.1.358.json", import.meta.url), "utf8")).reply;
const CLAUDE_TRUST_WORKTREE_2_1_358 = JSON.parse(fs.readFileSync(new URL("../test/fixtures/recorded/claude/folder-trust-worktree-2.1.358.json", import.meta.url), "utf8")).reply;

for (const [name, recorded] of [
  ["2.1.341 fresh folder", CLAUDE_TRUST_FRESH_2_1_341],
  ["2.1.341 bare-repo worktree", CLAUDE_TRUST_WORKTREE_2_1_341],
  ["2.1.358 fresh folder", CLAUDE_TRUST_FRESH_2_1_358],
  ["2.1.358 worktree", CLAUDE_TRUST_WORKTREE_2_1_358],
]) {
  test(`Claude folder trust answers the recorded ${name} menu once`, async (t) => {
    const f = trustFixture(t, { commandEcho: false });
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { command: CLAUDE_TRUST_COMMAND });
    const child = f.children[0];
    let elapsed = 0;
    for (const entry of recorded.redraw) {
      await f.advance(entry.t - elapsed);
      elapsed = entry.t;
      child.data(entry.data);
      assert.deepEqual(child.writes, [CLAUDE_TRUST_COMMAND + "\r"]);
    }
    await f.advance(499);
    assert.equal(child.writes.length, 1);
    await f.advance(1);
    assert.deepEqual(child.writes, [CLAUDE_TRUST_COMMAND + "\r", "\x1b[B"]);
    child.data(recorded.afterDown);
    await f.advance(499);
    assert.equal(child.writes.length, 2);
    await f.advance(1);
    assert.deepEqual(child.writes, [CLAUDE_TRUST_COMMAND + "\r", "\x1b[B", "\r"]);
    for (const entry of recorded.redraw) child.data(entry.data);
    await f.advance(1_000);
    assert.equal(child.writes.length, 3);
  });
}

test("Claude folder trust answers the 2.1.341 worktree menu with unicode arrow", async (t) => {
  const f = trustFixture(t, { commandEcho: false });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { command: CLAUDE_TRUST_COMMAND });
  const child = f.children[0];
  for (const entry of CLAUDE_TRUST_WORKTREE_2_1_341.redraw) child.data(entry.data.replace("\x1b[2G>\x1b[4GNo,", "\x1b[2G❯\x1b[4GNo,"));
  await f.settle();
  assert.deepEqual(child.writes, [CLAUDE_TRUST_COMMAND + "\r", "\x1b[B"]);
  child.data(CLAUDE_TRUST_WORKTREE_2_1_341.afterDown.replace(">", "❯"));
  await f.settle();
  assert.deepEqual(child.writes, [CLAUDE_TRUST_COMMAND + "\r", "\x1b[B", "\r"]);
});

test("Claude folder trust never confirms a transient Yes selection", async (t) => {
  const recorded = JSON.parse(fs.readFileSync(new URL("./terminal-host.trust.fixture.json", import.meta.url), "utf8"));
  const f = trustFixture(t, { commandEcho: false });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { command: CLAUDE_TRUST_COMMAND });
  const child = f.children[0];
  child.data(recorded.redraw[0].data);
  await f.settle();
  child.data(recorded.redraw.find((entry) => entry.data.includes("1B>")).data);
  await f.advance(165);
  child.data(recorded.redraw.at(-1).data);
  await f.advance(1_000);
  assert.deepEqual(child.writes, [CLAUDE_TRUST_COMMAND + "\r", "\x1b[B"]);
});

for (const action of ["busy", "exit", "close", "relaunch"]) {
  test(`Claude folder trust drops pending keys on ${action}`, async (t) => {
    const f = trustFixture(t, { commandEcho: false });
    t.after(() => f.host.dispose());
    const pane = await f.host.openForBot("bot-1", { command: CLAUDE_TRUST_COMMAND });
    const child = f.children[0];
    child.data(CLAUDE_FOLDER_TRUST);
    if (action === "busy") child.data("✻ Reading card… (3s · esc to interrupt)\r\n");
    if (action === "exit") child.exit({ exitCode: 0 });
    if (action === "close") await f.host.closeBotPanes("bot-1");
    if (action === "relaunch") f.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: "codex\r" });
    await f.advance(1_000);
    assert.deepEqual(child.writes, action === "relaunch" ? [CLAUDE_TRUST_COMMAND + "\r", "codex\r"] : [CLAUDE_TRUST_COMMAND + "\r"]);
  });
}

test("Claude folder trust answers screen updates within 1.5 seconds without a stall tick", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.UTC(2026, 9, 21) });
  const f = stallFixture({ commandEcho: false, stallCheckMs: 10_000, now: () => Date.now() });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { command: CLAUDE_TRUST_COMMAND });
  const child = f.children[0];
  const started = Date.now();
  child.data(CLAUDE_FOLDER_TRUST);
  t.mock.timers.tick(500);
  await Promise.resolve();
  assert.deepEqual(child.writes, [CLAUDE_TRUST_COMMAND + "\r", "\x1b[B"]);
  t.mock.timers.tick(200);
  child.data("\x1b[?u\x1b[c");
  await Promise.resolve();
  assert.equal(child.writes.length, 2);
  const redraw = "\x1b[1D\x1b[4B\r\x1b[1C\x1b[4A \x1b[4GNo, exit\r\x1b[1C\x1b[1B>\x1b[4GYes, I trust this folder\r\n\n\n\x1b[1C\x1b[3A";
  const split = redraw.indexOf(">");
  child.data(redraw.slice(0, split));
  await Promise.resolve();
  assert.equal(child.writes.length, 2);
  t.mock.timers.tick(50);
  child.data(redraw.slice(split));
  t.mock.timers.tick(500);
  await Promise.resolve();
  assert.deepEqual(child.writes, [CLAUDE_TRUST_COMMAND + "\r", "\x1b[B", "\r"]);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1_500);
  t.diagnostic(`menu to Enter ${elapsed}ms fixture`);
  child.data("\x1b[2J\x1b[H" + CLAUDE_FOLDER_TRUST);
  t.mock.timers.tick(30_000);
  await Promise.resolve();
  assert.equal(child.writes.length, 3);
});

test("Claude folder trust stops scanning once Claude is working", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.UTC(2026, 9, 21) });
  const f = stallFixture({ commandEcho: false, stallCheckMs: 10_000, now: () => Date.now() });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { command: CLAUDE_TRUST_COMMAND });
  const child = f.children[0];
  t.mock.timers.tick(1_000);
  child.data("✻ Reading card… (3s · esc to interrupt)\r\n");
  await Promise.resolve();
  child.data("\x1b[2J\x1b[H" + CLAUDE_FOLDER_TRUST);
  t.mock.timers.tick(500);
  await Promise.resolve();
  assert.deepEqual(child.writes, [CLAUDE_TRUST_COMMAND + "\r"]);
});

const quotedWorktreeTrust = (selectYes) => {
  const screen = createTerminalScreen({ cols: CLAUDE_TRUST_WORKTREE_2_1_341.cols, rows: CLAUDE_TRUST_WORKTREE_2_1_341.rows });
  for (const entry of CLAUDE_TRUST_WORKTREE_2_1_341.redraw) screen.consume(entry.data);
  if (selectYes) screen.consume(CLAUDE_TRUST_WORKTREE_2_1_341.afterDown);
  return "\x1b[2J\x1b[HQuoted trust prompt:\r\n" + screen.text().trim().replaceAll("\n", "\r\n");
};

for (const [name, selectYes] of [["No selected", false], ["Yes selected", true]]) {
  test(`Claude folder trust ignores a quoted 2.1.341 worktree menu after the working prompt (${name})`, async (t) => {
    const f = trustFixture(t, { commandEcho: false });
    t.after(() => f.host.dispose());
    const rule = "─".repeat(40);
    for (const prompt of [
      "❯ \r\n? for shortcuts",
      `${rule}\r\n❯ Read card.md\r\n${rule}`,
      `${rule}\r\n❯\u00a0Read card.md\r\n${rule}`,
      `${rule}\r\n> \r\n${rule}\r\n  ⏵⏵ bypass permissions on (shift+tab to cycle)`,
    ]) {
      await f.host.openForBot("bot-1", { command: CLAUDE_TRUST_COMMAND });
      const child = f.children.at(-1);
      child.data("\x1b[2J\x1b[H" + prompt);
      child.data(quotedWorktreeTrust(selectYes));
      await f.settle();
      assert.deepEqual(child.writes, [CLAUDE_TRUST_COMMAND + "\r"]);
    }
  });
}

for (const [name, redraw, afterDown] of [
  ["2.1.306 menu", [{ data: CLAUDE_FOLDER_TRUST }], "\x1b[2J\x1b[H" + CLAUDE_FOLDER_TRUST_YES.replaceAll("\n", "\r\n")],
  ["2.1.341 fresh folder", CLAUDE_TRUST_FRESH_2_1_341.redraw, CLAUDE_TRUST_FRESH_2_1_341.afterDown],
  ["2.1.341 bare-repo worktree", CLAUDE_TRUST_WORKTREE_2_1_341.redraw, CLAUDE_TRUST_WORKTREE_2_1_341.afterDown],
]) {
  test(`Claude folder trust answers ${name} after a two-line shell prompt`, async (t) => {
    const f = trustFixture(t, { commandEcho: false });
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { command: CLAUDE_TRUST_COMMAND });
    const child = f.children[0];
    child.data("C:\\repo\r\n❯ " + CLAUDE_TRUST_COMMAND + "\r\n");
    for (const entry of redraw) child.data(entry.data);
    await f.settle();
    assert.deepEqual(child.writes, [CLAUDE_TRUST_COMMAND + "\r", "\x1b[B"]);
    child.data(afterDown);
    await f.settle();
    assert.deepEqual(child.writes, [CLAUDE_TRUST_COMMAND + "\r", "\x1b[B", "\r"]);
  });

  test(`Claude folder trust answers ${name} when unicode selection splits after arrow`, async (t) => {
    const f = trustFixture(t, { commandEcho: false });
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { command: CLAUDE_TRUST_COMMAND });
    const child = f.children[0];
    let splitRedraw = false;
    for (const entry of redraw) {
      if (entry.data.includes("\x1b[2G>\x1b[4GNo,")) {
        const unicode = entry.data.replace("\x1b[2G>\x1b[4GNo,", "\x1b[2G❯\x1b[4GNo,");
        const split = unicode.indexOf("❯") + 1;
        child.data(unicode.slice(0, split));
        await f.advance(5);
        child.data(unicode.slice(split));
        splitRedraw = true;
      } else {
        child.data(entry.data);
      }
    }
    assert.equal(splitRedraw, true);
    await f.settle();
    assert.deepEqual(child.writes, [CLAUDE_TRUST_COMMAND + "\r", "\x1b[B"]);
    const unicodeYes = afterDown.replace(">", "❯");
    const splitYes = unicodeYes.indexOf("❯") + 1;
    assert.ok(splitYes > 0);
    child.data(unicodeYes.slice(0, splitYes));
    await f.advance(5);
    child.data(unicodeYes.slice(splitYes));
    await f.settle();
    assert.deepEqual(child.writes, [CLAUDE_TRUST_COMMAND + "\r", "\x1b[B", "\r"]);
  });
}

test("Claude folder trust re-arms when the pane launches Claude again", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.UTC(2026, 9, 21) });
  const f = stallFixture({ commandEcho: false, stallCheckMs: 10_000, now: () => Date.now() });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { command: CLAUDE_TRUST_COMMAND });
  const child = f.children[0];
  t.mock.timers.tick(1_000);
  child.data("✻ Reading card… (3s · esc to interrupt)\r\n");
  await Promise.resolve();
  child.data("\x1b[2J\x1b[HPS C:\repo> ");
  f.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: CLAUDE_TRUST_COMMAND + "\r" });
  child.data("\x1b[2J\x1b[H" + CLAUDE_FOLDER_TRUST);
  t.mock.timers.tick(500);
  await Promise.resolve();
  assert.deepEqual(child.writes.slice(-1), ["\x1b[B"]);
});

for (const [name, prompt] of [
  ["PS prompt", "PS C:\\repo> "],
  ["oh-my-posh prompt", "\x1b[32m repo \x1b[0m ❯ "],
  ["bare > prompt", "> "],
  ["Korean Windows", "Windows PowerShell\r\n모든 권리 보유.\r\nPS C:\\Users\\사용자\\작업> "],
]) {
  test(`Claude folder trust selects Yes once after a ${name}`, async (t) => {
    const f = trustFixture(t, { platform: "win32", commandEcho: false });
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { label: "A | Opus5.5 | high", command: CLAUDE_TRUST_COMMAND });
    const child = f.children[0];
    child.data(prompt + CLAUDE_TRUST_COMMAND + "\r\n");
    child.data(CLAUDE_FOLDER_TRUST);
    await f.settle();
    assert.deepEqual(child.writes, [CLAUDE_TRUST_COMMAND + "\r", "\x1b[B"]);
    await f.advance(10_000);
    assert.equal(child.writes.length, 2);
    child.data("\x1b[2J\x1b[H" + CLAUDE_FOLDER_TRUST_YES.replaceAll("\n", "\r\n"));
    await f.settle();
    assert.deepEqual(child.writes, [CLAUDE_TRUST_COMMAND + "\r", "\x1b[B", "\r"]);
    child.data("\x1b[2J\x1b[H" + CLAUDE_FOLDER_TRUST);
    await f.advance(30_000);
    assert.equal(child.writes.length, 3);
    assert.equal(f.notes.length, 0);
  });
}

test("Claude folder trust keeps Yes selected and answers each pane independently", async (t) => {
  const f = trustFixture(t);
  t.after(() => f.host.dispose());
  for (let i = 0; i < 2; i++) {
    await f.host.openForBot("bot-1", { label: "A", command: CLAUDE_TRUST_COMMAND });
    f.children[i].data(CLAUDE_FOLDER_TRUST_YES.replaceAll("\n", "\r\n"));
  }
  await f.settle();
  for (const child of f.children) assert.deepEqual(child.writes, [CLAUDE_TRUST_COMMAND + "\r", "\r"]);
});

for (const [name, command] of [
  ["Claude without the permission flag", "claude --model opus 'Read card.md'"],
  ["flag inside the task text", "claude 'Explain --dangerously-skip-permissions please'"],
  ["a similar flag", "claude --dangerously-skip-permissions-extra"],
  ["another engine", "codex --dangerously-skip-permissions"],
  ["a script", "echo claude --dangerously-skip-permissions"],
]) {
  test(`Claude folder trust never answers ${name}`, async (t) => {
    const f = trustFixture(t);
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { label: "A", command });
    f.children[0].data(CLAUDE_FOLDER_TRUST);
    await f.settle();
    assert.deepEqual(f.children[0].writes, [command + "\r"]);
  });
}

test("Claude folder trust never answers the user's main terminal", async (t) => {
  const f = trustFixture(t);
  t.after(() => f.host.dispose());
  const pane = await f.host.open(f.event, f.input);
  f.host.write(f.event, pane.id, CLAUDE_TRUST_COMMAND + "\r");
  f.children[0].data(CLAUDE_FOLDER_TRUST);
  await f.settle();
  assert.deepEqual(f.children[0].writes, [CLAUDE_TRUST_COMMAND + "\r"]);
});

for (const [name, screen] of [
  ["a shell prompt", "PS C:\\repo> "],
  ["a bare prompt", "> "],
  ["a permission menu", "Allow Bash?\r\n > No, exit\r\n   Yes, I trust this folder\r\n Enter to confirm · Esc to cancel"],
  ["a repository permission menu", "Allow Bash?\r\n > No, exit\r\n   Yes, I trust this folder and its repository\r\n enter to confirm · esc to cancel"],
  ["a different heading", CLAUDE_FOLDER_TRUST.replace("Accessing", "Inspecting")],
  ["a different option", CLAUDE_FOLDER_TRUST_YES.replace("Yes, I trust this folder", "Yes, I trust this project")],
  ["a different 2.1.358 question", CLAUDE_TRUST_FRESH_2_1_358.redraw.map((entry) => entry.data).join("").replace("folder?", "plugin?")],
  ["a different 2.1.358 warning", CLAUDE_TRUST_FRESH_2_1_358.redraw.map((entry) => entry.data).join("").replace("asking.", "looking.")],
  ["a different repository option", CLAUDE_FOLDER_TRUST_YES.replace("Yes, I trust this folder", "Yes, I trust this folder and everything").replace("Enter to confirm · Esc to cancel", "enter to confirm · esc to cancel")],
  ["a different lowercase footer", CLAUDE_FOLDER_TRUST_YES.replace("Enter to confirm · Esc to cancel", "enter to confirm · esc to exit")],
  ["a menu followed by an input prompt", CLAUDE_FOLDER_TRUST_YES + "\r\n> "],
  ["a menu followed by extra output", CLAUDE_FOLDER_TRUST_YES.replace("Enter to confirm · Esc to cancel", "enter to confirm · esc to cancel") + "\r\nExtra output"],
]) {
  test(`Claude folder trust ignores ${name} and still handles the real menu`, async (t) => {
    const f = trustFixture(t, { commandEcho: false });
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { label: "A", command: CLAUDE_TRUST_COMMAND });
    f.children[0].data(screen);
    await f.settle();
    assert.deepEqual(f.children[0].writes, [CLAUDE_TRUST_COMMAND + "\r"]);
    f.children[0].data("\x1b[2J\x1b[H" + CLAUDE_FOLDER_TRUST);
    await f.settle();
    assert.deepEqual(f.children[0].writes, [CLAUDE_TRUST_COMMAND + "\r", "\x1b[B"]);
  });
}

test("Claude folder trust waits for the complete menu", async (t) => {
  const f = trustFixture(t, { commandEcho: false });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "A", command: CLAUDE_TRUST_COMMAND });
  const split = CLAUDE_FOLDER_TRUST.indexOf("Enter");
  f.children[0].data(CLAUDE_FOLDER_TRUST.slice(0, split));
  await f.settle();
  assert.equal(f.children[0].writes.length, 1);
  f.children[0].data(CLAUDE_FOLDER_TRUST.slice(split));
  await f.settle();
  assert.deepEqual(f.children[0].writes, [CLAUDE_TRUST_COMMAND + "\r", "\x1b[B"]);
});

const finishedMark = (pane, historyId = 1) => `\x1b]133;D;${pane.sessionId};${historyId}\x07`;
const startedMark = (pane, command) => `\x1b]133;C;${pane.sessionId};${createHash("sha256").update(command.trim()).digest("base64")}\x07`;

test("shell integration only wraps the worker PowerShell", { skip: process.platform !== "win32" }, async (t) => {
  const f = stallFixture({ platform: "win32" });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "SCRIPT" });
  const child = f.children[0];
  assert.ok(child.args.includes("-NoExit"));
  const script = Buffer.from(child.args[child.args.indexOf("-EncodedCommand") + 1], "base64").toString("utf16le");
  assert.ok(script.includes(`133;D;${pane.sessionId}`));
  assert.ok(script.includes("Get-History -Count 1"));
  assert.match(script, /Set-PSReadLineOption -PredictionSource None/);
  assert.match(script, /Set-PSReadLineOption -HistorySaveStyle SaveNothing/);
  await f.host.open(f.event, f.input);
  assert.deepEqual(f.children[1].args, ["-NoLogo"]);
});

test("plain panes start a login shell on darwin only", async (t) => {
  for (const [platform, args] of [["darwin", ["-l"]], ["linux", []]]) {
    const f = fixture({ platform, env: { SHELL: "/bin/zsh" } });
    t.after(() => f.host.dispose());
    await f.host.open(f.event, f.input);
    assert.equal(f.children[0].shell, "/bin/zsh");
    assert.deepEqual(f.children[0].args, args);
  }
  let owner;
  const f = fixture({ platform: "darwin", env: { SHELL: "/bin/zsh" }, owner: () => owner, workerLaunch: async () => ({ kind: "managed", executable: "claude", args: [], account: { id: "claude.fixture", generation: 0 }, environment: {} }) });
  owner = f.owner;
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "builder", command: "claude" });
  assert.equal(f.children[0].shell, "/bin/sh");
  assert.deepEqual(f.children[0].args, []);
});

test("a Mac pane and its helper keep the letters locale, and get no language", async (t) => {
  let owner;
  const f = fixture({ platform: "darwin", env: { SHELL: "/bin/zsh", LC_CTYPE: "en_US.UTF-8" }, owner: () => owner,
    workerLaunch: async ({ command, environment }) => ({ kind: "managed", executable: command, args: [], account: { id: "claude.fixture", generation: 0 }, environment }) });
  owner = f.owner;
  t.after(() => f.host.dispose());
  await f.host.open(f.event, f.input);
  await f.host.openForBot("bot-1", { label: "builder", command: "claude" });
  assert.deepEqual(f.children.map(({ options: { env } }) => [env.LANG, env.LC_ALL, env.LC_CTYPE]), [[undefined, undefined, "en_US.UTF-8"], [undefined, undefined, "en_US.UTF-8"]]);
});

for (const [name, shell] of [
  ["PowerShell 5.1", path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")],
  ["PowerShell 7", path.join(process.env.ProgramFiles || "C:\\Program Files", "PowerShell", "7", "pwsh.exe")],
]) {
  test(`shell markers preserve the existing reader and prompt in ${name}`, { skip: process.platform !== "win32" || !fs.existsSync(shell) }, async () => {
    const args = workerShellArgs("test-pane");
    const hook = Buffer.from(args.at(-1), "base64").toString("utf16le");
    const script = `function global:prompt { "PROMPT:$?" }
function global:PSConsoleHostReadLine { 'echo ok' }
function global:Get-History { [pscustomobject]@{ Id = 7 } }
${hook}
prompt
PSConsoleHostReadLine
Write-Error '' -ErrorAction Ignore
prompt
prompt`;
    const stdout = await new Promise((resolve, reject) => execFile(shell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true }, (error, stdout) => error ? reject(error) : resolve(stdout)));
    assert.equal(stdout.split(finishedMark({ sessionId: "test-pane" }, 7)).length - 1, 3);
    assert.ok(stdout.includes(startedMark({ sessionId: "test-pane" }, "echo ok")));
    assert.match(stdout, /echo ok\r?\n/);
    assert.doesNotMatch(stdout, /PSReadLine/);
    assert.match(stdout, /PROMPT:False/);
    assert.equal(stdout.match(/PROMPT:True/g).length, 2);
  });
}

test("the roster distinguishes a script from a starting engine without reading their screens", async (t) => {
  const f = stallFixture({ commandEcho: false });
  t.after(() => f.host.dispose());
  const script = await f.host.openForBot("bot-1", { label: "CHECK", command: "npm test" });
  await f.host.openForBot("bot-1", { label: "BUILD", command: "claude go" });
  const read = () => f.host.readBot("bot-1").panes;
  assert.deepEqual(read().map(pane => [pane.label, pane.script]), [["CHECK", true], ["BUILD", false]]);
  assert.equal(f.host.closingScript(), true);
  await f.host.closeForBot("bot-1", script.sessionId);
  assert.equal(f.host.closingScript(), false);
  assert.deepEqual(read().map(pane => pane.label), ["BUILD"]);
});

for (const engine of ["claude", "codex", "muse", "grok", "gemini", "agy"]) {
  test(`the roster recognizes quoted ${engine} paths with spaces`, async (t) => {
    const f = fixture({ platform: "win32", owner: () => f.owner });
    t.after(() => f.host.dispose());
    for (const prefix of ["", "& "]) for (const quote of ['"', "'"]) for (const ext of ["", ".exe", ".cmd", ".ps1"]) {
      const command = `${prefix}${quote}C:\\Program Files\\Tools\\${engine}${ext}${quote} --model test`;
      const { sessionId } = await f.host.openForBot("bot-1", { label: "CHECK", command });
      const opened = f.events.find(([channel, pane]) => channel === "terminal:opened" && pane.id === sessionId);
      assert.equal(opened[1].script, false, command);
      assert.deepEqual(f.host.activeWorkerEngines(), [engine], command);
      await f.host.closeForBot("bot-1", sessionId);
    }
  });
}

test("the roster keeps scripts hidden even with engine names in folders or arguments", async (t) => {
  const f = fixture({ platform: "win32", owner: () => f.owner });
  t.after(() => f.host.dispose());
  for (const command of ["Write-Output 'ready'", "npm test", "git status", '& "C:\\Program Files\\Tools\\other.exe"',
    "'C:\\Program Files\\claude\\run.cmd'", '"C:\\Tools\\codex helper.exe"', 'git status "C:\\Program Files\\agy.exe"']) {
    await f.host.openForBot("bot-1", { label: "CHECK", command });
  }
  assert.ok(f.host.readBot("bot-1").panes.every(pane => pane.script));
  assert.deepEqual(f.host.activeWorkerEngines(), []);
});

test("a later submission distinguishes a quoted search from the helper it names", async (t) => {
  const f = fixture({ platform: "win32", owner: () => f.owner });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "CHECK", command: "git status" });
  const send = text => f.host.sendBot("bot-1", { ...pane, text });
  await send(String.raw`git grep -F 'x; & "C:\Program Files\Claude\claude.exe" | codex'` + "\r");
  assert.deepEqual(f.host.activeWorkerEngines(), []);
  assert.equal(f.host.readBot("bot-1").panes[0].script, true);
  await send(String.raw`&"C:\Users\O'Neil\claude.cmd" --model opus`);
  await send("\r");
  assert.deepEqual(f.host.activeWorkerEngines(), ["claude"]);
  assert.equal(f.host.readBot("bot-1").panes[0].script, false);
});

test("a quoted Codex path still requires checked arguments before opening or sending", async (t) => {
  const command = String.raw`&"C:\Program Files\nodejs\codex.cmd" task`;
  const f = fixture({ platform: "win32", owner: () => f.owner, workerAccountsEnabled: false,
    workerLaunch: async input => {
      if (input.mode === "send") throw new Error("terminal_spawn");
      return null;
    } });
  t.after(() => f.host.dispose());
  await assert.rejects(f.host.openForBot("bot-1", { command }), /Worker launch service is unavailable/);
  assert.equal(f.children.length, 0);
  const pane = await f.host.openForBot("bot-1", {});
  await assert.rejects(f.host.sendBot("bot-1", { ...pane, text: command + "\r" }), /terminal_spawn/);
  assert.deepEqual(f.children[0].writes, []);
});

test("the second command ends the resumed row in the same open shell", async (t) => {
  let at = 100;
  const f = stallFixture({ shellIntegration: true, now: () => at });
  t.after(() => f.host.dispose());
  const label = "CHECK | script | loop";
  const pane = await f.host.openForBot("bot-1", { label, command: "echo one" });
  const launch = (id, at, verb) => ({ id, at, role: "bot", kind: "launch", text: `${verb} ${label}\nLabel: ${label}\nWorking folder: ${os.tmpdir()}\nSession: ${pane.sessionId}` });
  const rows = [launch("first", at, "Launched")];
  const read = () => f.host.readBot("bot-1", { panesOnly: true }).panes;
  const state = () => rosterChip(workerRuns(rows), read()).runs[0].state;
  at = 200;
  f.children[0].data(finishedMark(pane));
  const first = state();
  at = 300;
  await f.host.sendBot("bot-1", { ...pane, text: "echo two\r" });
  rows.push(launch("second", at, "Resumed"));
  f.children[0].data(startedMark(pane, "echo two"));
  const running = state();
  const start = read()[0].workerActivity;
  at = 400;
  f.children[0].data(finishedMark(pane, 2));
  assert.equal(state(), "ended");
  assert.deepEqual([first, running], ["ended", "working"]);
  assert.deepEqual(start, { state: "working", at: 300 });
  assert.deepEqual(read()[0].workerActivity, { state: "ended", at });
});

test("FINISHED fires once per command with the last screen lines", async (t) => {
  const f = stallFixture({ shellIntegration: true, commandEcho: false });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "SCRIPT", command: "pnpm build" });
  await f.advance(10_000);
  assert.equal(f.notes.length, 0);
  f.children[0].data("Tests passed\r\n");
  f.host.attendBot("bot-1", pane.sessionId, "auto", "command done");
  f.children[0].data(finishedMark(pane));
  await f.advance(10_000);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].text, /^FINISHED: command ended without a report\./);
  assert.match(f.notes[0].text, /Last lines:\nTests passed$/);
  await f.advance(600_000);
  assert.equal(f.notes.length, 1);
  f.children[0].data(finishedMark(pane));
  await f.advance(10_000);
  assert.equal(f.notes.length, 1);
  f.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: "pnpm build\r" });
  f.children[0].data(startedMark(pane, "pnpm build"));
  f.children[0].data(finishedMark(pane, 2));
  await f.advance(10_000);
  assert.equal(f.notes.length, 2);
});

test("FINISHED tracks each command in a multi-line bot submission", async (t) => {
  const f = stallFixture({ shellIntegration: true });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "SCRIPT", command: "echo setup\npnpm test" });
  f.children[0].data(finishedMark(pane));
  await f.advance(10_000);
  assert.equal(f.notes.length, 1);
  f.children[0].data(startedMark(pane, "pnpm test"));
  f.children[0].data(finishedMark(pane, 2));
  await f.advance(10_000);
  assert.equal(f.notes.length, 2);
});

for (const input of ["\r", " \t\r"]) {
  test(`FINISHED keeps a bot command after empty user input ${JSON.stringify(input)}`, async (t) => {
    const f = stallFixture({ shellIntegration: true });
    t.after(() => f.host.dispose());
    const pane = await f.host.openForBot("bot-1", { label: "SCRIPT" });
    f.host.write(f.event, pane.sessionId, input);
    f.children[0].data(finishedMark(pane, 0));
    f.host.sendBot("bot-1", { ...pane, text: "pnpm build\r" });
    f.children[0].data(startedMark(pane, "pnpm build"));
    f.children[0].data(finishedMark(pane));
    await f.advance(10_000);
    assert.equal(f.notes.length, 1);
  });
}

test("FINISHED keeps a bot command queued before a reported command completes", async (t) => {
  const f = stallFixture({ shellIntegration: true });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "SCRIPT", command: "pnpm build" });
  f.host.attendBot("bot-1", pane.sessionId, "report");
  f.host.sendBot("bot-1", { ...pane, text: "pnpm test\r" });
  f.children[0].data(finishedMark(pane));
  await f.advance(10_000);
  assert.equal(f.notes.length, 0);
  f.children[0].data(startedMark(pane, "pnpm test"));
  f.children[0].data(finishedMark(pane, 2));
  await f.advance(10_000);
  assert.equal(f.notes.length, 1);
});

test("FINISHED is suppressed by a report only for that command", async (t) => {
  const f = stallFixture({ shellIntegration: true });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "SCRIPT", command: "pnpm build" });
  f.host.attendBot("bot-1", pane.sessionId, "report");
  f.children[0].data(finishedMark(pane));
  await f.advance(10_000);
  assert.equal(f.notes.length, 0);
  f.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: "pnpm build\r" });
  f.children[0].data(startedMark(pane, "pnpm build"));
  f.children[0].data(finishedMark(pane, 2));
  await f.advance(10_000);
  assert.equal(f.notes.length, 1);
});

test("FINISHED is cleared by a report that lands before delivery", async (t) => {
  const f = stallFixture({ shellIntegration: true });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "SCRIPT", command: "pnpm build" });
  f.children[0].data(finishedMark(pane));
  f.host.attendBot("bot-1", pane.sessionId, "report");
  await f.advance(10_000);
  assert.equal(f.notes.length, 0);
  f.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: "pnpm build\r" });
  f.children[0].data(startedMark(pane, "pnpm build"));
  f.children[0].data(finishedMark(pane, 2));
  await f.advance(10_000);
  assert.equal(f.notes.length, 1);
});

test("FINISHED skips a hand-typed command after a bot command reports DONE", async (t) => {
  const f = stallFixture({ shellIntegration: true });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "SCRIPT", command: "pnpm build" });
  f.host.attendBot("bot-1", pane.sessionId, "report");
  f.children[0].data(finishedMark(pane));
  await f.advance(10_000);
  assert.equal(f.notes.length, 0);
  f.host.write(f.event, pane.sessionId, "claude\r");
  f.host.write(f.event, pane.sessionId, "/logout\r");
  f.children[0].data(startedMark(pane, "claude"));
  f.children[0].data(finishedMark(pane, 2));
  await f.advance(10_000);
  assert.equal(f.notes.length, 0);
  f.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: "pnpm build\r" });
  f.children[0].data(startedMark(pane, "pnpm build"));
  f.children[0].data(finishedMark(pane, 3));
  await f.advance(10_000);
  assert.equal(f.notes.length, 1);
});

test("FINISHED skips hand-typed commands in an empty bot pane", async (t) => {
  const f = stallFixture({ shellIntegration: true });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "SCRIPT" });
  f.host.write(f.event, pane.sessionId, "claude\r");
  f.children[0].data(startedMark(pane, "claude"));
  f.children[0].data(finishedMark(pane));
  await f.advance(10_000);
  assert.equal(f.notes.length, 0);
});

test("FINISHED keeps a bot command when a person answers its prompt", async (t) => {
  const f = stallFixture({ shellIntegration: true });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "SCRIPT", command: "script.ps1" });
  f.host.write(f.event, pane.sessionId, "yes\r");
  f.children[0].data(finishedMark(pane));
  await f.advance(10_000);
  assert.equal(f.notes.length, 1);
});

for (const reported of [false, true]) {
  test(`FINISHED skips a hand-typed command after a bot answers a running program, reported ${reported}`, async (t) => {
    const f = stallFixture({ shellIntegration: true });
    t.after(() => f.host.dispose());
    const pane = await f.host.openForBot("bot-1", { label: "SCRIPT", command: "script.ps1" });
    f.host.sendBot("bot-1", { ...pane, text: "yes\r" });
    if (reported) f.host.attendBot("bot-1", pane.sessionId, "report");
    f.children[0].data(finishedMark(pane));
    await f.advance(10_000);
    assert.equal(f.notes.length, reported ? 0 : 1);
    f.host.write(f.event, pane.sessionId, "yes\r");
    f.children[0].data(startedMark(pane, "yes"));
    f.children[0].data(finishedMark(pane, 2));
    await f.advance(10_000);
    assert.equal(f.notes.length, reported ? 0 : 1);
    f.host.sendBot("bot-1", { ...pane, text: "pnpm test\r" });
    f.children[0].data(startedMark(pane, "pnpm test"));
    f.children[0].data(finishedMark(pane, 3));
    await f.advance(10_000);
    assert.equal(f.notes.length, reported ? 1 : 2);
  });
}

test("FINISHED keeps a bot command after a person cancels an unsubmitted line", async (t) => {
  const f = stallFixture({ shellIntegration: true });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "SCRIPT" });
  f.host.write(f.event, pane.sessionId, "oops");
  f.host.write(f.event, pane.sessionId, "\x03");
  f.children[0].data(finishedMark(pane, 0));
  f.host.sendBot("bot-1", { ...pane, text: "pnpm test\r" });
  f.children[0].data(startedMark(pane, "pnpm test"));
  f.children[0].data(finishedMark(pane));
  await f.advance(10_000);
  assert.equal(f.notes.length, 1);
});

test("FINISHED never fires for the main terminal", async (t) => {
  const f = stallFixture({ shellIntegration: true });
  t.after(() => f.host.dispose());
  const main = await f.host.open(f.event, f.input);
  f.children[0].data(finishedMark({ sessionId: main.id }));
  await f.advance(10_000);
  assert.equal(f.notes.length, 0);
  const pane = await f.host.openForBot("bot-1", { label: "SCRIPT", command: "pnpm build" });
  f.children[1].data(finishedMark(pane));
  await f.advance(10_000);
  assert.equal(f.notes.length, 1);
});

test("FINISHED skips an explicit read after completion, not background reads", async (t) => {
  const f = stallFixture({ shellIntegration: true });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "SCRIPT", command: "pnpm build" });
  f.children[0].data(finishedMark(pane));
  f.host.readBot("bot-1", { sessionId: pane.sessionId, observe: true });
  await f.advance(10_000);
  assert.equal(f.notes.length, 0);
  f.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: "pnpm build\r" });
  f.children[0].data(startedMark(pane, "pnpm build"));
  f.children[0].data(finishedMark(pane, 2));
  f.host.readBot("bot-1", { sessionId: pane.sessionId });
  await f.advance(10_000);
  assert.equal(f.notes.length, 1);
});

test("FINISHED accepts split markers but ignores prompt text and foreign markers", async (t) => {
  const f = stallFixture({ shellIntegration: true });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "SCRIPT", command: "pnpm build" });
  f.children[0].data(`PS C:\\> \r\n\x1b]133;D;foreign\x07\x1b]133;A;${pane.sessionId}\x07`);
  await f.advance(10_000);
  assert.equal(f.notes.length, 0);
  const marker = finishedMark(pane);
  for (const byte of marker) f.children[0].data(byte);
  await f.advance(10_000);
  assert.equal(f.notes.length, 1);
});

for (const engine of ["codex", "claude", "grok", "agy", "muse"]) {
  test(`a ${engine} helper ending cleanly without a report wakes each owner once`, async t => {
    const f = stallFixture();
    t.after(() => f.host.dispose());
    for (const bot of ["bot-1", "bot-2"]) {
      await f.host.openForBot(bot, { label: "CHECK", command: engine + " go" });
      f.children.at(-1).exit({ exitCode: 0 });
      await f.advance(180_000);
      assert.equal(f.notes.filter(note => note.scope.bot === bot).length, 1);
    }
  });
}

for (const status of ["DONE", "FAIL"]) test(`a ${status} report survives an idle-to-busy repaint and delayed hook`, async t => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "CHECK", command: "codex go" });
  f.host.attendBot("bot-1", pane.sessionId, "report", status + " CHECK branch=x sha=y dirty=no");
  await f.advance(60_000);
  f.children[0].data("\x1b[2J\x1b[H• Working (61s • esc to interrupt)\r\n");
  await f.settle();
  f.children[0].data("\x1b[2J\x1b[HFinished\r\n");
  f.host.attendBot("bot-1", pane.sessionId, "auto", "Finished", { messageId: randomUUID(), sentAt: Date.now() });
  await f.advance(90_000);
  await f.advance(180_000);
  assert.deepEqual(f.notes.map(note => note.text), []);
});

test("a delivered Codex completion stays finished after restart", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pane-finished-"));
  t.after(() => removeTempDir(dir));
  const file = path.join(dir, "runs.json");
  const f = stallFixture({ paneRuns: createPaneRuns(file) });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "CHECK", command: "codex go" });
  f.host.attendBot("bot-1", pane.sessionId, "auto", "Finished", { messageId: randomUUID(), sentAt: Date.now() });
  await f.advance(90_000);
  assert.equal(f.notes.length, 1);
  assert.equal(createPaneRuns(file).restarted().size, 0);
});

test("turn-end watcher preserves the original mailbox identity", async (t) => {
  const identity = { messageId: "123e4567-e89b-12d3-a456-426614174000", sentAt: Date.now(), queued: true };
  const posts = [];
  const f = stallFixture({ notePane: (mail, scope, text, _fetch, original) => postPaneNote(mail, scope, text, async (_url, init) => {
    posts.push(JSON.parse(init.body));
    return new Response("{}");
  }, original) });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "AGENT", command: "codex go" });
  f.host.attendBot("bot-1", pane.sessionId, "auto", "all green", identity);
  await f.advance(90_000);
  assert.deepEqual(posts, [{ text: "all green", ...identity, turnEnded: true }]);
});

test("turn-end note waits 90 seconds and is delivered once", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "AGENT", command: "codex go" });
  f.children[0].data("Done\r\n");
  assert.equal(f.host.attendBot("bot-1", pane.sessionId, "auto", "all green"), true);
  await f.advance(89_999);
  assert.equal(f.notes.length, 0);
  await f.advance(1);
  assert.deepEqual(f.notes.map((note) => note.text), ["all green"]);
  await f.advance(600_000);
  assert.equal(f.notes.length, 1);
  f.children[0].data("✻ Working… (1s · esc to interrupt)\r\n");
  f.children[0].data("\x1b[2J\x1b[HDone again\r\n");
  f.host.attendBot("bot-1", pane.sessionId, "auto", "next turn done");
  await f.advance(90_000);
  assert.deepEqual(f.notes.map((note) => note.text), ["all green", "next turn done"]);
});

test("turn-end note is dropped on submitted input and the next idle note works", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "AGENT", command: "codex go" });
  f.host.attendBot("bot-1", pane.sessionId, "auto", "still running");
  await f.advance(30_000);
  f.host.write(f.event, pane.sessionId, "continue\r");
  await f.advance(90_000);
  assert.equal(f.notes.length, 0);
  f.host.attendBot("bot-1", pane.sessionId, "auto", "done now");
  await f.advance(90_000);
  assert.deepEqual(f.notes.map((note) => note.text), ["done now"]);
});

test("turn-end note is dropped on a report and the next command can notify", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "AGENT", command: "codex go" });
  f.host.attendBot("bot-1", pane.sessionId, "auto", "still running");
  await f.advance(30_000);
  f.host.attendBot("bot-1", pane.sessionId, "report");
  await f.advance(90_000);
  assert.equal(f.notes.length, 0);
  f.host.sendBot("bot-1", { ...pane, text: "next\r" });
  f.host.attendBot("bot-1", pane.sessionId, "auto", "done now");
  await f.advance(90_000);
  assert.deepEqual(f.notes.map((note) => note.text), ["done now"]);
});

test("a worker busy again after its report delivers its next turn-end note", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "AGENT", command: "claude go" });
  f.host.attendBot("bot-1", pane.sessionId, "auto", "first turn done");
  await f.advance(90_000);
  f.children[0].data("\x1b[2J\x1b[H✻ Working… (1s · esc to interrupt)\r\n");
  await f.settle();
  f.host.attendBot("bot-1", pane.sessionId, "report");
  f.children[0].data("\x1b[2J\x1b[HWaiting for an answer file\r\n");
  await f.settle();
  await f.advance(1_000);
  f.children[0].data("\x1b[2J\x1b[H✻ Working… (2s · esc to interrupt)\r\n");
  await f.settle();
  f.children[0].data("\x1b[2J\x1b[HWhich branch should I use?\r\n");
  f.host.attendBot("bot-1", pane.sessionId, "auto", "Which branch should I use?");
  await f.advance(90_000);
  assert.deepEqual(f.notes.map((note) => note.text), ["first turn done", "Which branch should I use?"]);
  assert.deepEqual(f.children[0].writes, ["claude go\r"]);
});

test("a worker busy again after its report stalls after two idle minutes", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "AGENT", command: "codex go" });
  f.children[0].data("\x1b[2J\x1b[H• Working (1s • esc to interrupt)\r\n");
  await f.settle();
  f.host.attendBot("bot-1", pane.sessionId, "report");
  await f.advance(60_000);
  f.children[0].data("\x1b[2J\x1b[H• Working (61s • esc to interrupt)\r\n");
  await f.settle();
  f.children[0].data("\x1b[2J\x1b[HWhich branch should I use?\r\n");
  await f.settle();
  await f.advance(119_000);
  assert.equal(f.notes.length, 0);
  await f.advance(2_000);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].text, /^STALLED: no screen change for 2 min and no report\./);
  assert.match(f.notes[0].text, /Which branch should I use\?$/);
  assert.deepEqual(f.children[0].writes, ["codex go\r"]);
});

for (const sender of ["bot", "person"]) test(`a busy repaint after DONE stays quiet until new work from the ${sender}`, async t => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "W", command: "codex go" });
  const repaint = text => f.children[0].data("\x1b[2J\x1b[H" + text + "\r\n");
  repaint("• Working (1s • esc to interrupt)");
  await f.settle();
  f.host.attendBot("bot-1", pane.sessionId, "report", "DONE CHECK branch=work sha=123 dirty=0\nPlain: Checked.");
  await f.advance(60_000);
  repaint("• Working (61s • esc to interrupt)");
  repaint("Done");
  await f.settle();
  await f.advance(14 * 60_000);
  assert.deepEqual(f.notes, []);
  if (sender === "bot") await f.host.sendBot("bot-1", { ...pane, text: "next task\r" });
  else f.host.write(f.event, pane.sessionId, "next task\r");
  repaint("Which branch should I use?");
  await f.settle();
  await f.advance(121_000);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].text, /^STALLED: /);
});

test("a worker idle after its final report stays quiet", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "AGENT", command: "claude go" });
  f.children[0].data("\x1b[2J\x1b[H✻ Working… (1s · esc to interrupt)\r\n");
  await f.settle();
  f.host.attendBot("bot-1", pane.sessionId, "report");
  await f.advance(1_000);
  f.children[0].data("\x1b[2J\x1b[HDone\r\n");
  f.host.attendBot("bot-1", pane.sessionId, "auto", "Done");
  await f.advance(90_000);
  assert.equal(f.notes.length, 0);
  await f.advance(24 * 60 * 60_000);
  assert.equal(f.notes.length, 0);
  assert.deepEqual(f.children[0].writes, ["claude go\r"]);
});

test("a worker wrapping up its final report stays quiet", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "AGENT", command: "claude go" });
  f.children[0].data("\x1b[2J\x1b[H✻ Working… (1s · esc to interrupt)\r\n");
  await f.settle();
  f.host.attendBot("bot-1", pane.sessionId, "report");
  for (let seconds = 1; seconds <= 5; seconds++) {
    await f.advance(1_000);
    f.children[0].data(`\x1b[2J\x1b[H✻ Working… (${seconds + 1}s · esc to interrupt)\r\n`);
    await f.settle();
  }
  f.children[0].data("\x1b[2J\x1b[HDone\r\n");
  f.host.attendBot("bot-1", pane.sessionId, "auto", "Done");
  await f.advance(90_000);
  assert.equal(f.notes.length, 0);
  await f.advance(24 * 60 * 60_000);
  assert.equal(f.notes.length, 0);
  assert.deepEqual(f.children[0].writes, ["claude go\r"]);
});

for (const busy of ["✻ Working… (1s · esc to interrupt)", "• Working (1s • esc to interrupt)"]) {
  test(`turn-end note is dropped when the agent resumes: ${busy}`, async (t) => {
    const f = stallFixture();
    t.after(() => f.host.dispose());
    const pane = await f.host.openForBot("bot-1", { label: "AGENT", command: "codex go" });
    f.host.attendBot("bot-1", pane.sessionId, "auto", "still running");
    f.children[0].data(busy + "\r\n");
    f.children[0].data("\x1b[2J\x1b[HDone\r\n");
    await f.advance(90_000);
    assert.equal(f.notes.length, 0);
    f.host.attendBot("bot-1", pane.sessionId, "auto", "done now");
    await f.advance(90_000);
    assert.deepEqual(f.notes.map((note) => note.text), ["done now"]);
  });
}

const claudeIdle = (jobs) => `\x1b[2J\x1b[H✻ Brewed for 21s · done 6:26 PM${jobs ? ` · ${jobs} still running` : ""}\r\n${"─".repeat(40)}\r\n> \r\n${"─".repeat(40)}\r\n⏵⏵ bypass permissions on${jobs ? ` · ${jobs}` : ""} · ← for agents\r\n`;
const AGENT_ROWS = [
  "( ) general-purpose  Polling m2-S-lock.txt for lock handoff   1h 18m 55s · ↓ 253.2k tokens",
  "( ) general-purpose  Waiting on BUILD.lock for convert.py      1h 22m 4s · ↓ 253.6k tokens",
];
const claudeAgentWait = (rows = AGENT_ROWS.slice(0, 1)) => `\x1b[2J\x1b[H● Waiting on the measure agent now. It will notify when it's done; then I'll write the\r\n  numbers, clean up and send the report.\r\n\r\n✻ Waiting for 1 background agent to finish\r\n\r\n${"─".repeat(94)}\r\n> \r\n${"─".repeat(94)}\r\n  ◆ Opus 5.5 │ site-motion-3/feat/motion-3\r\n  ▰▰▰▱▱ 60% │ ↑121.5k ↓41 │ 5h: ▰▰▰▱▱ 63% (3h56m) │ 7d: ▰▰▰▱▱ 69% (4h36m) │ 11h41m\r\n  ctx 121k/300k\r\n  ⏵⏵ bypass permissions on · 3 shells\r\n${" ".repeat(54)}new task? /clear to save 121.5k tokens\r\n${" ".repeat(82)}/rc failed\r\n\r\n${rows.length ? "  ● main\r\n" : ""}${rows.map((row) => `  ${row}\r\n`).join("")}`;

for (const jobs of ["1 shell", "2 shells, 1 monitor", "3 monitors", "1 local agent", "2 local agents"]) {
  test(`turn-end note is held while background jobs run, then delivered once: ${jobs}`, async (t) => {
    const f = stallFixture();
    t.after(() => f.host.dispose());
    const pane = await f.host.openForBot("bot-1", { label: "AGENT", command: "claude go" });
    f.children[0].data(claudeIdle(jobs));
    await f.settle();
    f.host.attendBot("bot-1", pane.sessionId, "auto", "waiting on build");
    await f.advance(90_000);
    assert.equal(f.notes.length, 0);
    await f.advance(600_000);
    assert.equal(f.notes.length, 0);
    f.children[0].data(claudeIdle());
    await f.advance(29_999);
    assert.equal(f.notes.length, 0);
    await f.advance(1);
    assert.deepEqual(f.notes.map((note) => note.text), ["waiting on build"]);
    await f.advance(600_000);
    assert.equal(f.notes.length, 1);
  });
}

test("a held turn-end note is dropped when the agent resumes after its jobs finish", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "AGENT", command: "claude go" });
  f.children[0].data(claudeIdle("1 shell, 1 monitor"));
  await f.settle();
  f.host.attendBot("bot-1", pane.sessionId, "auto", "waiting on build");
  await f.advance(90_000);
  assert.equal(f.notes.length, 0);
  f.children[0].data(claudeIdle());
  await f.advance(10_000);
  f.children[0].data("✻ Working… (1s · esc to interrupt)\r\n");
  f.children[0].data(claudeIdle());
  await f.advance(90_000);
  assert.equal(f.notes.length, 0);
  f.host.attendBot("bot-1", pane.sessionId, "auto", "build checked");
  await f.advance(90_000);
  assert.deepEqual(f.notes.map((note) => note.text), ["build checked"]);
});

test("a turn-end note held on background jobs goes out once after 30 minutes", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "AGENT", command: "claude go" });
  f.children[0].data(claudeIdle("1 shell"));
  await f.settle();
  f.host.attendBot("bot-1", pane.sessionId, "auto", "dev server up");
  await f.advance(90_000);
  assert.equal(f.notes.length, 0);
  await f.advance(30 * 60_000 - 90_000 - 1);
  assert.equal(f.notes.length, 0);
  await f.advance(1);
  assert.deepEqual(f.notes.map((note) => note.text), ["dev server up"]);
  await f.advance(600_000);
  assert.equal(f.notes.length, 1);
});

test("a turn-end note is held while Claude waits on its background agent", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "AGENT", command: "claude go" });
  f.children[0].data(claudeAgentWait());
  await f.settle();
  f.host.attendBot("bot-1", pane.sessionId, "auto", "waiting on the measure agent");
  await f.advance(600_000);
  assert.equal(f.notes.length, 0);
  f.children[0].data(claudeIdle());
  await f.advance(30_000);
  assert.deepEqual(f.notes.map((note) => note.text), ["waiting on the measure agent"]);
});

test("background job words in output above the footer do not hold a turn-end note", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "AGENT", command: "claude go" });
  f.children[0].data("\x1b[2J\x1b[H⏵⏵ bypass permissions on · 1 shell, 1 monitor · ← for agents\r\nstarted 2 shells\r\n");
  f.children[0].data(claudeIdle().replace("\x1b[2J\x1b[H", ""));
  f.host.attendBot("bot-1", pane.sessionId, "auto", "all green");
  await f.advance(90_000);
  assert.deepEqual(f.notes.map((note) => note.text), ["all green"]);
});

test("a report clears a turn-end note held on background jobs", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "AGENT", command: "claude go" });
  f.children[0].data(claudeIdle("1 shell"));
  await f.settle();
  f.host.attendBot("bot-1", pane.sessionId, "auto", "waiting on build");
  await f.advance(90_000);
  f.host.attendBot("bot-1", pane.sessionId, "report");
  await f.advance(600_000);
  f.children[0].data(claudeIdle());
  await f.advance(30 * 60_000);
  assert.equal(f.notes.length, 0);
});

test("a Codex idle screen never holds a turn-end note", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "AGENT", command: "codex go" });
  f.children[0].data("\x1b[2J\x1b[H• Ran pnpm dev\r\n  └ 1 shell, 1 monitor\r\n\r\n› Explain this codebase\r\n\r\n  1 background terminal running · /ps to view\r\n  100% context left · ? for shortcuts\r\n");
  f.host.attendBot("bot-1", pane.sessionId, "auto", "all green");
  await f.advance(90_000);
  assert.deepEqual(f.notes.map((note) => note.text), ["all green"]);
});

test("a turn-end note that fails to post goes out on a later check", async (t) => {
  const f = stallFixture({ failures: 1 });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "AGENT", command: "codex go" });
  f.host.attendBot("bot-1", pane.sessionId, "auto", "all green");
  await f.advance(90_000);
  assert.equal(f.notes.length, 0);
  await f.advance(60_000);
  assert.deepEqual(f.notes.map((note) => note.text), ["all green"]);
  await f.advance(600_000);
  assert.equal(f.notes.length, 1);
});

test("a turn-end note that never posts stops after five tries", async (t) => {
  let tries = 0;
  const f = stallFixture({ notePane: async (mail, scope, text) => { if (text === "all green") tries += 1; throw new Error("connect ECONNREFUSED 127.0.0.1:9"); } });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "AGENT", command: "codex go" });
  f.host.attendBot("bot-1", pane.sessionId, "auto", "all green");
  await f.advance(90_000);
  for (let check = 0; check < 10; check += 1) await f.advance(61_000);
  assert.equal(tries, 5);
});

test("a report drops a turn-end note waiting to retry", async (t) => {
  const f = stallFixture({ failures: 1 });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "AGENT", command: "codex go" });
  f.host.attendBot("bot-1", pane.sessionId, "auto", "all green");
  await f.advance(90_000);
  f.host.attendBot("bot-1", pane.sessionId, "report");
  await f.advance(600_000);
  assert.equal(f.notes.length, 0);
});

test("a turn-end note in flight never posts twice, even on a duplicate", async (t) => {
  const posts = [];
  const f = stallFixture({ notePane: (mail, scope, text) => new Promise((resolve) => { posts.push({ text, resolve }); }) });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "AGENT", command: "codex go" });
  f.host.attendBot("bot-1", pane.sessionId, "auto", "all green");
  await f.advance(90_000);
  assert.equal(posts.length, 1);
  f.host.attendBot("bot-1", pane.sessionId, "auto", "all green");
  await f.advance(600_000);
  assert.equal(posts.length, 1);
  posts[0].resolve();
  await f.settle();
  f.host.attendBot("bot-1", pane.sessionId, "auto", "all green");
  await f.advance(600_000);
  assert.equal(posts.length, 1);
});

test("a turn-end note held on background jobs goes out as soon as the pane exits", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "AGENT", command: "claude go" });
  f.children[0].data(claudeIdle("1 shell"));
  await f.settle();
  f.host.attendBot("bot-1", pane.sessionId, "auto", "dev server up");
  await f.advance(90_000);
  assert.equal(f.notes.length, 0);
  f.children[0].exit({ exitCode: 0 });
  await f.settle();
  assert.deepEqual(f.notes.map((note) => note.text), ["dev server up"]);
  await f.advance(30 * 60_000);
  assert.equal(f.notes.length, 1);
});

test("a held turn-end note survives its exited pane being reclaimed", async (t) => {
  const f = stallFixture({ failures: 1 });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "AGENT", command: "claude go" });
  f.children[0].data(claudeIdle("1 shell"));
  await f.settle();
  f.host.attendBot("bot-1", pane.sessionId, "auto", "dev server up");
  await f.advance(90_000);
  for (let i = 1; i < 32; i += 1) {
    await f.host.openForBot("bot-1", {});
    f.children[i].exit({ exitCode: 0 });
  }
  f.children[0].exit({ exitCode: 0 });
  await f.settle();
  assert.equal(f.notes.length, 0);
  await f.host.openForBot("bot-1", {});
  assert.ok(f.events.some(([channel, value]) => channel === "terminal:closed" && value.id === pane.sessionId));
  await f.advance(60_000);
  assert.deepEqual(f.notes.map((note) => note.text), ["dev server up"]);
});

test("a closed pane drops a held turn-end note and one waiting to retry after its exit", async (t) => {
  const f = stallFixture({ failures: 1 });
  t.after(() => f.host.dispose());
  const held = await f.host.openForBot("bot-1", { label: "HELD", command: "claude go" });
  const exited = await f.host.openForBot("bot-1", { label: "EXITED", command: "claude go" });
  f.children[0].data(claudeIdle("1 shell"));
  f.children[1].data(claudeIdle("1 shell"));
  await f.settle();
  f.host.attendBot("bot-1", held.sessionId, "auto", "held");
  f.host.attendBot("bot-1", exited.sessionId, "auto", "exited");
  await f.advance(90_000);
  f.children[1].exit({ exitCode: 0 });
  await f.settle();
  await f.host.closeForBot("bot-1", held.sessionId);
  await f.host.closeForBot("bot-1", exited.sessionId);
  f.children[0].exit({ exitCode: 1 });
  await f.advance(30 * 60_000);
  assert.equal(f.notes.length, 0);
});

for (const kind of ["FINISHED", "STALLED"]) test(`an open terminal retries ${kind} on the new mailbox port`, async (t) => {
  const posts = [];
  const listen = async status => {
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      posts.push({ status, ...JSON.parse(body) });
      res.writeHead(status).end();
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    return `http://127.0.0.1:${server.address().port}`;
  };
  let url = await listen(503);
  let reads = 0;
  const finished = kind === "FINISHED";
  const f = stallFixture({ shellIntegration: finished, mailbox: async () => { reads++; return { url, token: "fixture" }; }, notePane: postPaneNote });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { command: finished ? "build" : "codex task" });
  url = await listen(200);
  f.children[0].data(finished ? finishedMark(pane) : "■ Conversation interrupted. Tell the model what to do differently.\r\n");
  await f.settle();
  for (let n = 1; n <= 2; n++) {
    await f.advance(!finished && n === 1 ? 121_000 : 60_000);
    for (let i = 0; posts.length < n && i < 80; i++) await f.settle();
    await f.settle();
  }
  await f.advance(60_000);
  assert.deepEqual(posts.map(p => p.status), [503, 200]);
  assert.ok(posts[1].text.startsWith(kind + ":"));
  assert.equal(posts[0].messageId, posts[1].messageId);
  assert.equal(reads, 2);
});

test("FINISHED that fails to post goes out once on a later check", async (t) => {
  const f = stallFixture({ shellIntegration: true, failures: 1, commandEcho: false });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "SCRIPT", command: "pnpm build" });
  f.children[0].data("Tests passed\r\n");
  f.children[0].data(finishedMark(pane));
  await f.advance(10_000);
  assert.equal(f.notes.length, 0);
  await f.advance(60_000);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].text, /Last lines:\nTests passed$/);
  await f.advance(600_000);
  assert.equal(f.notes.length, 1);
});

test("FINISHED pending when the pane exits is still delivered", async (t) => {
  const f = stallFixture({ shellIntegration: true });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "SCRIPT", command: "pnpm build" });
  f.children[0].data("Tests passed\r\n");
  f.children[0].data(finishedMark(pane));
  f.children[0].exit({ exitCode: 0 });
  await f.settle();
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].text, /^FINISHED: /);
  await f.advance(600_000);
  assert.equal(f.notes.length, 1);
});

for (const [platform, shell] of [["darwin", "zsh"], ["linux", "bash"]]) for (const exitCode of [9, 0]) {
  test(`${shell} reports one result when the second line of a paste exits with code ${exitCode}`, async (t) => {
    const f = stallFixture({ platform, env: { SHELL: `/bin/${shell}` }, commandEcho: false });
    t.after(() => f.host.dispose());
    const pane = await f.host.openForBot("bot-1", { label: "SCRIPT", command: "echo ready\nexec ./build" });
    const start = `\x1b]133;C;${pane.sessionId};\x07`;
    const child = f.children[0];
    child.data(finishedMark(pane, 0) + start + "ready\r\n" + finishedMark(pane) + start);
    child.exit({ exitCode });
    await f.advance(10_000);
    assert.equal(f.notes.length, 1);
    assert.match(f.notes[0].text, exitCode ? /^EXITED: pane shell ended with code 9 / : /^FINISHED: /);
  });
}

const DLL_INIT_FAILED = -1073741502;

test("a bot pane whose shell exits nonzero before a report sends one EXITED note", async (t) => {
  const f = stallFixture({ commandEcho: false });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "SCRIPT", command: "pnpm build" });
  f.children[0].data("boom\r\n");
  f.children[0].exit({ exitCode: 1 });
  await f.settle();
  assert.deepEqual(f.notes.map((note) => note.text), ["EXITED: pane shell ended with code 1 (0x1) before a report. terminal_read the pane list, then respawn or tell the user. Last lines:\nboom"]);
  await f.advance(600_000);
  assert.equal(f.notes.length, 1);
});

test("EXITED skips the main terminal, a clean exit, a reported pane and a closed pane", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  await f.host.open(f.event, f.input);
  f.children[0].exit({ exitCode: 1 });
  await f.host.openForBot("bot-1", { label: "CLEAN" });
  f.children[1].exit({ exitCode: 0 });
  const reported = await f.host.openForBot("bot-1", { label: "REPORTED" });
  f.host.attendBot("bot-1", reported.sessionId, "report");
  f.children[2].exit({ exitCode: 1 });
  const closed = await f.host.openForBot("bot-1", { label: "CLOSED" });
  await f.host.closeForBot("bot-1", closed.sessionId);
  f.children[3].exit({ exitCode: 1 });
  await f.advance(600_000);
  assert.equal(f.notes.length, 0);
});

test("EXITED that fails to post goes out once on a later check", async (t) => {
  const f = stallFixture({ failures: 1 });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "SCRIPT" });
  f.children[0].exit({ exitCode: 2 });
  await f.settle();
  assert.equal(f.notes.length, 0);
  await f.advance(60_000);
  assert.deepEqual(f.notes.map((note) => note.text), ["EXITED: pane shell ended with code 2 (0x2) before a report. terminal_read the pane list, then respawn or tell the user."]);
  await f.advance(600_000);
  assert.equal(f.notes.length, 1);
});

test("a shell that dies in DLL init respawns once in the same pane with its command", async (t) => {
  const f = stallFixture({ commandEcho: false });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "AGENT", command: "codex go" });
  await f.advance(1_000);
  f.children[0].exit({ exitCode: DLL_INIT_FAILED });
  await f.settle();
  assert.equal(f.children.length, 2);
  assert.deepEqual(f.children[1].writes, ["codex go\r"]);
  assert.equal(f.notes.length, 0);
  f.children[1].data("codex ready\r\n");
  const read = f.host.readBot("bot-1", { sessionId: pane.sessionId });
  assert.equal(read.exited, false);
  assert.match(read.screenText, /codex ready/);
  f.children[1].exit({ exitCode: DLL_INIT_FAILED });
  await f.settle();
  assert.equal(f.children.length, 2);
  assert.match(f.notes[0].text, /^EXITED: pane shell ended with code -1073741502 \(0xC0000142\) before a report\./);
  assert.equal(f.notes.length, 1);
});

test("a respawned shell that dies in DLL init again sends EXITED", async (t) => {
  const f = stallFixture({ commandEcho: false });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "AGENT", command: "codex go" });
  f.children[0].exit({ exitCode: DLL_INIT_FAILED });
  await f.settle();
  f.children[1].exit({ exitCode: DLL_INIT_FAILED });
  await f.settle();
  assert.equal(f.children.length, 2);
  assert.deepEqual(f.notes.map((note) => note.text), ["EXITED: pane shell ended with code -1073741502 (0xC0000142) before a report. terminal_read the pane list, then respawn or tell the user."]);
});

test("a DLL init exit after output, after five seconds, or another code never respawns", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "OUTPUT" });
  f.children[0].data("PS C:\\> ");
  f.children[0].exit({ exitCode: DLL_INIT_FAILED });
  await f.host.openForBot("bot-1", { label: "LATE" });
  await f.advance(5_000);
  f.children[1].exit({ exitCode: DLL_INIT_FAILED });
  await f.host.openForBot("bot-1", { label: "OTHER" });
  f.children[2].exit({ exitCode: -1073741819 });
  await f.settle();
  assert.equal(f.children.length, 3);
  assert.equal(f.notes.length, 3);
  assert.ok(f.notes.every((note) => note.text.startsWith("EXITED: ")));
});

function slowRespawnFixture({ slow = (index) => index > 0, ...options } = {}) {
  const children = [];
  let releaseReady;
  let failReady;
  const f = stallFixture({ commandEcho: false, ...options, loadPty: () => ({ spawn: () => {
    const child = { pid: 101 + children.length, writes: [], killed: false, exit() {}, onData(cb) { this.data = cb; }, onExit(cb) { this.exit = cb; }, write(data) { this.writes.push(data); }, resize() {}, kill() { this.killed = true; } };
    if (slow(children.length)) child.ready = new Promise((resolve, reject) => { releaseReady = resolve; failReady = reject; });
    children.push(child);
    return child;
  } }) });
  return { ...f, children, release: () => releaseReady(), fail: () => failReady(new Error("not ready")) };
}

test("a bot send mid-respawn waits for the new shell", async (t) => {
  const f = slowRespawnFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "AGENT", command: "codex go" });
  f.children[0].exit({ exitCode: DLL_INIT_FAILED });
  await f.settle();
  f.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: "y\r" });
  assert.deepEqual(f.children[0].writes, ["codex go\r"]);
  f.release();
  await f.settle();
  assert.deepEqual(f.children[1].writes, ["codex go\r", "y\r"]);
});

test("a line sent mid-respawn is typed into the new shell", async (t) => {
  const f = slowRespawnFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "AGENT", command: "codex go" });
  f.children[0].exit({ exitCode: DLL_INIT_FAILED });
  await f.settle();
  const sent = f.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: "ls", enter: true });
  assert.deepEqual(f.children[0].writes, ["codex go\r"]);
  f.release();
  await f.settle();
  assert.deepEqual(f.children[1].writes, ["codex go\r", "ls"]);
  f.children[1].data("ls");
  await f.settle();
  assert.deepEqual(f.children[1].writes, ["codex go\r", "ls", "\r"]);
  f.children[1].data("\r\nnotes.txt\r\n");
  assert.equal((await sent).undrawn, undefined);
});

test("a respawned shell gives way before its command, and one that ends meanwhile reports its own exit code", async (t) => {
  for (const ends of [false, true]) {
    let release;
    const held = [];
    const f = slowRespawnFixture({ slow: () => false, setPriority: (pid) => { held.push(pid); return held.length === 1 ? Promise.resolve() : new Promise((resolve) => { release = resolve; }); } });
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { label: "AGENT", command: "codex go" });
    f.children[0].exit({ exitCode: DLL_INIT_FAILED });
    await f.settle();
    assert.deepEqual(held, [101, 102]);
    assert.deepEqual(f.children[1].writes, []);
    if (ends) f.children[1].exit({ exitCode: 7 });
    release();
    await f.settle();
    assert.deepEqual(f.children[1].writes, ends ? [] : ["codex go\r"]);
    assert.deepEqual(f.notes.map((note) => note.text.slice(0, 37)), ends ? ["EXITED: pane shell ended with code 7 "] : []);
  }
});

test("a pane closed mid-respawn kills the new shell and sends no note", async (t) => {
  const f = slowRespawnFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "AGENT", command: "codex go" });
  f.children[0].exit({ exitCode: DLL_INIT_FAILED });
  await f.settle();
  assert.equal(f.children.length, 2);
  await f.host.closeForBot("bot-1", pane.sessionId);
  f.release();
  await f.settle();
  assert.equal(f.children[1].killed, true);
  assert.deepEqual(f.children[1].writes, []);
  await f.advance(600_000);
  assert.equal(f.notes.length, 0);
});

test("a pane closed mid-respawn marks its run ended", async (t) => {
  const runs = [];
  const f = slowRespawnFixture({ paneRuns: { started() {}, reported() {}, ended: (id) => runs.push(["ended", id]), closed: (id) => runs.push(["closed", id]) } });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "AGENT", command: "codex go" });
  f.children[0].exit({ exitCode: DLL_INIT_FAILED });
  await f.settle();
  await f.host.closeForBot("bot-1", pane.sessionId);
  f.release();
  await f.settle();
  assert.deepEqual(runs, [["closed", pane.sessionId], ["ended", pane.sessionId]]);
});

test("a pane closed mid-respawn whose new shell never acks its kill still lets other panes stop", async () => {
  const f = slowRespawnFixture({ slow: (index) => index === 2 });
  const pane = await f.host.openForBot("bot-1", { label: "AGENT", command: "codex go" });
  const other = await f.host.openForBot("bot-1", { label: "OTHER" });
  f.children[0].exit({ exitCode: DLL_INIT_FAILED });
  await f.settle();
  f.children[2].kill = () => new Promise(() => {});
  await f.host.closeForBot("bot-1", pane.sessionId);
  f.release();
  await f.settle();
  const closed = await Promise.race([f.host.closeForBot("bot-1", other.sessionId).then(() => true), wait(1_500).then(() => false)]);
  assert.equal(closed, true);
  assert.equal(f.children[1].killed, true);
  await f.host.dispose();
});

test("a respawned shell that never gets ready is killed and reports its own exit code", async (t) => {
  const f = slowRespawnFixture();
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "AGENT", command: "codex go" });
  f.children[0].exit({ exitCode: DLL_INIT_FAILED });
  await f.settle();
  f.children[1].exit({ exitCode: 5 });
  f.fail();
  await f.settle();
  assert.equal(f.children[1].killed, true);
  assert.deepEqual(f.notes.map((note) => note.text), ["EXITED: pane shell ended with code 5 (0x5) before a report. terminal_read the pane list, then respawn or tell the user."]);
});

test("a respawned shell that fails ready without exiting reports the first exit code", async (t) => {
  const f = slowRespawnFixture();
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "AGENT", command: "codex go" });
  f.children[0].exit({ exitCode: DLL_INIT_FAILED });
  await f.settle();
  f.fail();
  await f.settle();
  assert.equal(f.children[1].killed, true);
  assert.match(f.notes[0].text, /^EXITED: pane shell ended with code -1073741502 \(0xC0000142\)/);
});

test("a renderer write mid-respawn waits for the new shell", async (t) => {
  const f = slowRespawnFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "AGENT", command: "codex go" });
  f.children[0].exit({ exitCode: DLL_INIT_FAILED });
  await f.settle();
  f.host.write(f.event, pane.sessionId, "y\r");
  assert.deepEqual(f.children[0].writes, ["codex go\r"]);
  f.release();
  await f.settle();
  assert.deepEqual(f.children[1].writes, ["codex go\r", "y\r"]);
});

test("a reused pane that exits before reporting its new task sends EXITED", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "AGENT", command: "codex go" });
  f.host.attendBot("bot-1", pane.sessionId, "report");
  await f.advance(1_000);
  f.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: "next task\r" });
  f.children[0].exit({ exitCode: 1 });
  await f.settle();
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].text, /^EXITED: pane shell ended with code 1 /);
});

test("what runs in a pane comes from its prompt, never from the words of a line", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "W", command: "codex go" });
  const [child] = f.children;
  const enter = async (line) => {
    for (const text of [line, "\r"]) await f.host.sendBot("bot-1", { ...pane, text });
    return child.writes.at(-1);
  };
  const runs = () => f.host.readBot("bot-1", { sessionId: pane.sessionId }).engine;
  await enter("Claude comes before the shell is up");
  assert.equal(runs(), null);
  child.data(finishedMark(pane, 0) + startedMark(pane, "codex go"));
  assert.deepEqual([await enter("go on"), await enter("Claude wrote this. Check it."), await enter("go on")], Array(3).fill("\x1b[1;2F\r"));
  assert.equal(runs(), "codex");
  child.data(finishedMark(pane));
  assert.equal(runs(), null);
  await enter("node ask.mjs");
  child.data(startedMark(pane, "node ask.mjs"));
  assert.equal(runs(), null);
  assert.deepEqual([await enter("codex is the topic"), await enter("continue")], ["\r", "\r"]);
  // Typed ahead: the shell reads it once the script has ended.
  await enter("muse");
  child.data(finishedMark(pane, 2) + startedMark(pane, "muse"));
  assert.equal(await enter("go on"), "\x1b[1;2F\r");
  assert.equal(runs(), "muse");
});

const CODEX_CAPACITY = "■ Selected model is at capacity. Please try a different model.";
// Screens of the real Codex 0.180.0: a ruled box with a dim hint in it, its own notices above and below.
const CODEX_180 = JSON.parse(fs.readFileSync(new URL("./terminal-host.codex-180.fixture.json", import.meta.url), "utf8"));
const codexCapacityScreen = (output = CODEX_CAPACITY, input = "") => `\x1b[2J\x1b[H${output}\r\n\r\n› ${input}\r\n\r\n  100% context left · ? for shortcuts\x1b[3;${3 + input.length}H`;

test("Codex capacity waits a minute, continues once without a note and leaves other screens alone", async (t) => {
  const f = stallFixture({ shellIntegration: true });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "codex go" });
  const child = f.children[0];
  child.data(codexCapacityScreen());
  await f.settle();
  await f.advance(59_999);
  assert.deepEqual(child.writes, ["codex go\r"]);
  assert.equal(f.notes.length, 0);
  await f.advance(1);
  assert.deepEqual(child.writes, ["codex go\r", "continue\x1b[1;2F\r"]);
  await f.advance(120_000);
  assert.deepEqual(child.writes, ["codex go\r", "continue\x1b[1;2F\r"]);
  assert.equal(f.notes.length, 0);

  for (const [command, screen] of [
    ["claude go", codexCapacityScreen()],
    ["codex go", codexCapacityScreen("■ You've hit your usage limit. Try again later.")],
    ["codex go", codexCapacityScreen(`${CODEX_CAPACITY}\r\nNewer output`)],
    ["codex go", codexCapacityScreen(CODEX_CAPACITY, "unsent text")],
    ["codex go", `${codexCapacityScreen(CODEX_CAPACITY, "delete all files")}\x1b[3;3H`],
    ["codex go", codexCapacityScreen(`${CODEX_CAPACITY}\r\n• Working (esc to interrupt)`)],
    ["codex go", `${CODEX_CAPACITY}\r\n› 1. Switch model\r\n  2. Keep current model\r\n  enter select · esc back`],
    ["codex go", `${codexCapacityScreen()}\x1b[6;1H  enter select · esc back\x1b[3;3H`],
  ]) {
    const other = stallFixture();
    t.after(() => other.host.dispose());
    await other.host.openForBot("bot-1", { label: "W", command });
    other.children[0].data(screen);
    await other.settle();
    await other.advance(60_000);
    assert.deepEqual(other.children[0].writes, [`${command}\r`]);
    assert.equal(other.notes.length, 0);
  }
});

test("Codex 0.180 at capacity continues after a minute, but not into a draft", async (t) => {
  for (const [screen, typed] of [["capacity", ["continue\r"]], ["capacity, draft", []]]) {
    const f = stallFixture();
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { label: "W", command: "codex go", cols: CODEX_180.cols, rows: CODEX_180.rows });
    f.children[0].data(CODEX_180.screens[screen]);
    await f.settle();
    await f.advance(60_000);
    assert.deepEqual(f.children[0].writes, ["codex go\r", ...typed], screen);
    assert.equal(f.notes.length, 0);
  }
});

test("Codex capacity leaves input typed before the screen echoes it alone", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "W", command: "codex go" });
  const child = f.children[0];
  child.data(codexCapacityScreen());
  await f.settle();
  await f.advance(59_999);
  f.host.write(f.event, pane.sessionId, "please wait");
  await f.advance(60_001);
  assert.deepEqual(child.writes, ["codex go\r", "please wait"]);
});

test("Codex capacity adds nothing to a line that is being typed", async (t) => {
  const f = stallFixture({ shellIntegration: true });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "W", command: "codex go" });
  const child = f.children[0];
  child.data(codexCapacityScreen());
  await f.settle();
  await f.advance(59_999);
  const sent = f.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: "go on", enter: true });
  await f.advance(60_001);
  assert.deepEqual(child.writes, ["codex go\r", "go on"]);
  child.data(codexCapacityScreen(CODEX_CAPACITY, "go on"));
  await f.settle();
  assert.deepEqual(child.writes, ["codex go\r", "go on", "\x1b[1;2F\r"]);
  child.data("\x1b[2J\x1b[H› go on\r\n\r\n• Working (esc to interrupt)\r\n\r\n› ");
  assert.equal((await sent).undrawn, undefined);
});

test("Codex capacity still continues when the error wraps onto two rows", async (t) => {
  for (const wrapped of [
    "■ Selected model is at capacity. Please\r\n  try a different model.",
    "■ Selected model is at capacity. Please t\r\nry a different model.",
    "■ Selected model is at capacity. Please try a diff\r\nerent model.",
  ]) {
    const f = stallFixture();
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { label: "W", command: "codex go" });
    f.children[0].data(`\x1b[2J\x1b[H${wrapped}\r\n\r\n› \r\n\x1b[4;3H`);
    await f.settle();
    await f.advance(60_000);
    assert.deepEqual(f.children[0].writes, ["codex go\r", "continue\r"]);
  }
});

test("Codex capacity ignores a menu footer printed before the latest output and prompt", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "codex go" });
  f.children[0].data(`${codexCapacityScreen(`enter select · esc back\r\n\r\n${CODEX_CAPACITY}`)}\x1b[5;3H`);
  await f.settle();
  await f.advance(60_000);
  assert.deepEqual(f.children[0].writes, ["codex go\r", "continue\r"]);
  assert.equal(f.notes.length, 0);
});

test("an identical Codex capacity screen returning before the next stall check posts STALLED", async (t) => {
  const f = trustFixture(t);
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "codex go" });
  const child = f.children[0];
  child.data(codexCapacityScreen());
  await f.advance(10_000);
  await f.advance(60_000);
  assert.deepEqual(child.writes, ["codex go\r", "continue\r"]);
  assert.equal(f.notes.length, 0);
  child.data("\x1b[2J\x1b[H• Working (esc to interrupt)");
  child.data(codexCapacityScreen());
  await f.advance(10_000);
  await f.advance(60_000);
  assert.deepEqual(child.writes, ["codex go\r", "continue\r"]);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].text, /^STALLED: /);
  assert.match(f.notes[0].text, /Selected model is at capacity\./);
  await f.advance(600_000);
  assert.equal(f.notes.length, 1);
});

test("a second Codex capacity hit within ten minutes posts STALLED, then the cooldown expires", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "codex go" });
  const child = f.children[0];
  child.data(codexCapacityScreen());
  await f.settle();
  await f.advance(60_000);
  assert.deepEqual(child.writes, ["codex go\r", "continue\r"]);
  assert.equal(f.notes.length, 0);
  child.data("\x1b[2J\x1b[H• Working (esc to interrupt)");
  await f.advance(599_999);
  child.data(codexCapacityScreen());
  await f.settle();
  await f.advance(60_000);
  assert.deepEqual(child.writes, ["codex go\r", "continue\r"]);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].text, /^STALLED: /);
  assert.match(f.notes[0].text, /Selected model is at capacity\./);
  await f.advance(600_000);
  assert.deepEqual(child.writes, ["codex go\r", "continue\r"]);
  assert.equal(f.notes.length, 1);
  child.data("\x1b[2J\x1b[H• Working (esc to interrupt)");
  await f.advance(1_000);
  child.data(codexCapacityScreen());
  await f.settle();
  await f.advance(60_000);
  assert.deepEqual(child.writes, ["codex go\r", "continue\r", "continue\r"]);
  assert.equal(f.notes.length, 1);
});

test("the chat hears that a stuck helper waits, once per note", async (t) => {
  const shared = [];
  const f = stallFixture({ workerLaunch: async (input) => {
    if (input.activity) shared.push(input.activity.state);
    return input.mode ? { kind: "pane" } : { kind: "unrouted" };
  } });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "codex go" });
  f.children[0].data("Stuck here\r\n");
  await f.settle();
  assert.deepEqual(shared, []);
  await f.advance(121_000);
  assert.equal(f.notes.length, 1);
  assert.deepEqual(shared, ["waiting"]);
  await f.advance(60_000);
  assert.deepEqual(shared, ["waiting"]);
});

test("a worker pane that goes quiet without a report sends one stall note with its last lines", async () => {
  const f = stallFixture();
  const pane = await f.host.openForBot("bot-1", { label: "TAP-AUDIT | Astra | high", command: "codex --model gpt-6-astra 'Read card.md and do it.'" });
  f.children[0].data("■ Conversation interrupted. Tell the model what to do differently.\r\n\r\n  Approaching rate limits\r\n  1. Switch to gpt-6-luna\r\n  2. Keep current model\r\n");
  await f.settle();
  await f.advance(119_000);
  assert.equal(f.notes.length, 0);
  await f.advance(2_000);
  assert.equal(f.notes.length, 1);
  assert.deepEqual(f.notes[0].scope, { pane: pane.sessionId, bot: "bot-1", teacher: "bot-1" });
  assert.deepEqual(f.notes[0].mail, { url: "http://127.0.0.1:9", token: "secret" });
  assert.match(f.notes[0].text, /^STALLED: no screen change for 2 min and no report\./);
  assert.match(f.notes[0].text, /differently\.\n {2}Approaching rate limits\n {2}1\. Switch to gpt-6-luna\n {2}2\. Keep current model$/);
  await f.advance(600_000);
  assert.equal(f.notes.length, 1);
});

for (const echo of ["none", "whole", "split"]) {
  test(`a silent wait loop uses the 30-minute stall backstop: echo ${echo}`, async (t) => {
    const f = stallFixture({ commandEcho: false });
    t.after(() => f.host.dispose());
    const command = "$t=(Get-Date).AddMinutes(20); while((Get-Date) -lt $t){Start-Sleep 30}; codex go";
    await f.host.openForBot("bot-1", { label: "WAIT", command });
    if (echo === "whole") f.children[0].data(`PS C:\\work> ${command}\r\n`);
    if (echo === "split") {
      f.children[0].data("PS C:\\work");
      await f.settle();
      f.children[0].data(`> ${command.slice(0, 30)}`);
      await f.settle();
      f.children[0].data(`${command.slice(30)}\r\n`);
    }
    await f.settle();
    await f.advance(120_000);
    assert.deepEqual(f.notes, []);
    await f.advance(28 * 60_000 - 1);
    assert.deepEqual(f.notes, []);
    await f.advance(1);
    assert.equal(f.notes.length, 1);
    assert.match(f.notes[0].text, /^STALLED: no screen change for 30 min/);
    await f.advance(30 * 60_000);
    assert.equal(f.notes.length, 1);
  });
}

for (const [name, prompt, wrapped] of [
  ["posh whole", " demo-folder ›  split  ", false],
  ["posh wrapped", " demo-folder ›  split  ", true],
  ["bare >", "> ", false],
]) {
  test(`a wait loop ignores the prompt before its command echo: ${name}`, async (t) => {
    const f = stallFixture({ commandEcho: false });
    t.after(() => f.host.dispose());
    const command = "$t=[datetime]'2026-10-21 01:53'; while((Get-Date) -lt $t){Start-Sleep 30}; codex --model gpt-6.1-sol -c model_reasoning_effort=max";
    await f.host.openForBot("bot-1", { label: "WAIT", command });
    f.children[0].data(`${prompt}${wrapped ? command.replace("gpt-6.1", "gpt-6\r\n.1") : command}\r\n`);
    await f.settle();
    await f.advance(120_000);
    assert.deepEqual(f.notes, []);
    await f.advance(28 * 60_000);
    assert.equal(f.notes.length, 1);
    assert.match(f.notes[0].text, /^STALLED: no screen change for 30 min/);
    f.children[0].data("OpenAI Codex\r\n› Explain this codebase\r\n");
    await f.settle();
    await f.advance(120_000);
    assert.equal(f.notes.length, 2);
    assert.match(f.notes[1].text, /^STALLED: no screen change for 2 min/);
  });
}

for (const prompt of [" demo-folder ›  split  ", "> "]) {
  test(`a wait loop ignores prompt text and a partial command echo: ${prompt.trim()}`, async (t) => {
    const f = stallFixture({ commandEcho: false });
    t.after(() => f.host.dispose());
    const command = "$t=[datetime]'2026-10-21 01:53'; while((Get-Date) -lt $t){Start-Sleep 30}; codex --model gpt-6.1-sol";
    await f.host.openForBot("bot-1", { label: "WAIT", command });
    f.children[0].data(prompt);
    await f.settle();
    await f.advance(120_000);
    assert.deepEqual(f.notes, []);
    f.children[0].data(command.slice(0, 70));
    await f.settle();
    await f.advance(120_000);
    assert.deepEqual(f.notes, []);
    f.children[0].data(`${command.slice(70)}\r\n`);
    await f.settle();
    await f.advance(120_000);
    assert.deepEqual(f.notes, []);
    f.children[0].data("\x1b[2J\x1b[HOpenAI Codex\r\n› Explain this codebase\r\n");
    await f.settle();
    await f.advance(120_000);
    assert.equal(f.notes.length, 1);
    assert.match(f.notes[0].text, /^STALLED: no screen change for 2 min/);
  });
}

test("a command echo cleared by its first UI in the same chunk keeps the 2-minute stall", async (t) => {
  const f = stallFixture({ commandEcho: false });
  t.after(() => f.host.dispose());
  const command = "Start-Sleep 300; codex go";
  await f.host.openForBot("bot-1", { label: "WAIT", command });
  f.children[0].data(` demo-folder › split ${command}\r\n\x1b[2J\x1b[HOpenAI Codex\r\n› Explain this codebase\r\n`);
  await f.settle();
  await f.advance(120_000);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].text, /^STALLED: no screen change for 2 min/);
});

for (const [engine, screen] of [
  ["claude", "Claude Code\r\n❯ \r\n"],
  ["codex", "OpenAI Codex\r\n› Explain this codebase\r\n"],
  ["grok", "grok-4.5 · 32K / 256K\r\n"],
  ["agy", "  ⣽  Reading file...\r\n"],
  ["muse", "muse-2 · ready\r\n"],
]) {
  test(`${engine} keeps the 2-minute stall threshold after its UI appears`, async (t) => {
    const f = stallFixture();
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { label: "WAIT", command: `Start-Sleep 300; ${engine} go` });
    await f.advance(120_000);
    assert.deepEqual(f.notes, []);
    f.children[0].data(screen);
    await f.settle();
    f.children[0].data("\x1b[2J\x1b[H");
    await f.settle();
    await f.advance(119_999);
    assert.deepEqual(f.notes, []);
    await f.advance(1);
    assert.equal(f.notes.length, 1);
    assert.match(f.notes[0].text, /^STALLED: no screen change for 2 min/);
  });
}

for (const [engine, ellipsis] of [["agy", "..."], ["gemini", "…"]]) {
  test(`${engine} braille busy tails avoid false stalls and still detect a frozen screen`, async (t) => {
    const f = stallFixture();
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { label: "W", command: `${engine} go` });
    for (let tick = 0; tick < 8; tick += 1) {
      f.children[0].data(`\r\x1b[2K  ${["⣽", "⣻", "⢿", "⡿"][tick % 4]}  Reading file${ellipsis}`);
      await f.settle();
      await f.advance(30_000);
      assert.equal(f.notes.length, 0);
    }
    await f.advance(89_999);
    assert.equal(f.notes.length, 0);
    await f.advance(1);
    assert.equal(f.notes.length, 1);
    assert.match(f.notes[0].text, /^STALLED: no screen change for 2 min/);
    await f.advance(600_000);
    assert.equal(f.notes.length, 1);
  });
}

test("an idle Claude pane with a running shell sends no STALLED before Claude's 2-hour shell cap", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
  f.children[0].data(claudeIdle("1 shell"));
  await f.settle();
  for (const minutes of [31, 30, 60]) {
    await f.advance(minutes * 60_000);
    assert.equal(f.notes.length, 0);
  }
  await f.advance(5 * 60_000);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].text, /^STALLED: no screen change for 125 min/);
});

test("a Claude idle shell footer repeats STALLED twice on a 30/60-minute backoff", async (t) => {
  const f = stallFixture({ notePane: (mail, scope, text) => postPaneNote(mail, scope, text, async (url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(body.kind, "stall");
    f.host.attendBot(scope.bot, scope.pane, body.kind);
    f.notes.push({ text: body.text });
    return new Response("{}");
  }) });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
  f.children[0].data(claudeIdle("1 shell").replace("Brewed for 21s · done 6:26 PM", "Churned for 3m 5s · done 오전 7:30"));
  await f.settle();
  await f.advance(125 * 60_000);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].text, /^STALLED: /);
  await f.advance(61 * 60_000);
  assert.equal(f.notes.length, 2);
  assert.match(f.notes[1].text, /^STALLED: no screen change for 186 min/);
  await f.advance(61 * 60_000);
  assert.equal(f.notes.length, 3);
  assert.match(f.notes[2].text, /^STALLED: no screen change for 247 min/);
  await f.advance(240 * 60_000);
  assert.equal(f.notes.length, 3);
  f.children[0].data(claudeIdle("1 shell").replace("Brewed", "Checked"));
  await f.settle();
  await f.advance(125 * 60_000);
  assert.equal(f.notes.length, 4);
  await f.advance(31 * 60_000);
  assert.equal(f.notes.length, 5);
  await f.advance(61 * 60_000);
  assert.equal(f.notes.length, 6);
  await f.advance(240 * 60_000);
  assert.equal(f.notes.length, 6);
});

test("a recorded Claude idle pane with a background shell repeats STALLED", async (t) => {
  const recorded = JSON.parse(fs.readFileSync(new URL("../test/fixtures/recorded/claude/idle-background-shell.json", import.meta.url), "utf8"));
  const f = stallFixture();
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
  f.children[0].data(`\x1b[2J\x1b[H${recorded.reply.screen.join("\r\n")}\r\n`);
  await f.settle();
  await f.advance(125 * 60_000);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].text, /^STALLED: /);
  await f.advance(31 * 60_000);
  assert.equal(f.notes.length, 2);
});

const IDLE_COMPACTION = JSON.parse(fs.readFileSync(new URL("../test/fixtures/recorded/claude/idle-compaction.json", import.meta.url), "utf8")).reply;
const flatScreen = (data) => data.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g, "").replace(/\s+/g, "");
const replayIdleCompaction = async (f, { report = false } = {}) => {
  const pane = await f.host.openForBot("bot-1", { label: "W", command: "claude go", cols: IDLE_COMPACTION.cols, rows: IDLE_COMPACTION.rows });
  let at = 0;
  for (const { t, data } of IDLE_COMPACTION.chunks) {
    if (t - at >= 1_000) {
      while (t - at > 60_000) { await f.advance(60_000); at += 60_000; }
      await f.advance(t - at);
      at = t;
    }
    if (report && flatScreen(data).includes("●DONE")) f.host.attendBot("bot-1", pane.sessionId, "report");
    f.children[0].data(data);
  }
  await f.settle();
  return pane;
};
const advanceMinutes = async (f, minutes) => { for (let minute = 0; minute < minutes; minute++) await f.advance(60_000); };

test("a recorded Claude pane that reported stays quiet through its idle compaction", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  await replayIdleCompaction(f, { report: true });
  await advanceMinutes(f, 120);
  assert.equal(f.notes.length, 0);
});

test("a recorded Claude idle compaction does not restart a stalled pane's notes", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  await replayIdleCompaction(f);
  assert.equal(f.notes.length, 2);
  await advanceMinutes(f, 5);
  assert.equal(f.notes.length, 2);
  await advanceMinutes(f, 60);
  assert.equal(f.notes.length, 3);
  assert.match(f.notes[2].text, /^STALLED: no screen change for [3-9]\d min and no report\./);
  assert.match(f.notes[2].text, /Compacted while idle, before the prompt cache expired/);
});

test("a new task after a recorded idle compaction re-arms STALLED", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  const pane = await replayIdleCompaction(f, { report: true });
  const before = f.notes.length;
  f.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: "next task\r" });
  f.children[0].data("next task\r\n");
  await f.settle();
  await f.advance(119_000);
  assert.equal(f.notes.length, before);
  await f.advance(2_000);
  assert.equal(f.notes.length, before + 1);
  assert.match(f.notes[before].text, /^STALLED: no screen change for 2 min and no report\./);
});

test("a stall receipt counts as delivered when the mailbox response is lost", async (t) => {
  const f = stallFixture({ notePane: async (mail, scope, text) => {
    f.notes.push({ text });
    f.host.attendBot(scope.bot, scope.pane, "stall");
    throw new Error("Mailbox post failed: timeout");
  } });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
  f.children[0].data(claudeIdle("1 shell"));
  await f.settle();
  await f.advance(125 * 60_000);
  assert.equal(f.notes.length, 1);
  await f.advance(5 * 60_000);
  assert.equal(f.notes.length, 1);
  await f.advance(26 * 60_000);
  assert.equal(f.notes.length, 2);
});

test("a stall receipt leaves the watcher armed and a plain note stops its repeats", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
  f.children[0].data(claudeIdle("1 shell"));
  await f.settle();
  await f.advance(125 * 60_000);
  assert.equal(f.notes.length, 1);
  await f.advance(1_000);
  f.host.attendBot("bot-1", pane.sessionId, "stall");
  await f.advance(30 * 60_000);
  assert.equal(f.notes.length, 2);
  await f.advance(1_000);
  f.host.attendBot("bot-1", pane.sessionId);
  await f.advance(240 * 60_000);
  assert.equal(f.notes.length, 2);
});

for (const event of ["EXITED", "FINISHED"]) test(`${event} wakes once if the mailbox stores it but loses the reply`, async t => {
  const { createMailboxReceipts } = await import("../server/mailbox-receipts.ts");
  const receipts = createMailboxReceipts(Promise.resolve([]));
  const arrivals = [];
  let attempts = 0;
  const f = stallFixture({ shellIntegration: event === "FINISHED", async notePane(mail, scope, text, fetch, identity) {
    await receipts.accept(scope, identity?.messageId, async () => {
      arrivals.push(text);
      return { ok: true };
    });
    if (++attempts === 1) throw Error("reply lost");
  } });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "W", command: "codex go" });
  if (event === "FINISHED") f.children[0].data(finishedMark(pane, 1));
  else f.children[0].exit({ exitCode: 1 });
  await f.settle();
  await f.advance(61000);
  assert.equal(attempts, 2);
  assert.equal(arrivals.length, 1);
  assert.ok(arrivals[0].startsWith(event));
});

test("one stuck screen wakes once across repeated stall checks until the screen changes", async t => {
  const { createMailboxReceipts } = await import("../server/mailbox-receipts.ts");
  const receipts = createMailboxReceipts(Promise.resolve([]));
  const arrivals = [];
  const f = stallFixture({ notePane: (mail, scope, text, fetch, identity) =>
    receipts.accept(scope, identity?.messageId, async () => {
      arrivals.push(text);
      return { ok: true };
    }) });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "codex go" });
  for (const line of ["Which branch?", "Which monitor?"]) {
    f.children[0].data("\x1b[2J\x1b[H" + line + "\r\n");
    await f.settle();
    for (const minutes of [3, 31, 61]) await f.advance(minutes * 60_000);
    assert.equal(arrivals.filter(text => text.includes(line)).length, 1);
  }
});

test("STALLED reminders wait 30 minutes and then 60 minutes", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
  f.children[0].data(claudeIdle("1 shell"));
  await f.settle();
  await f.advance(125 * 60_000);
  assert.equal(f.notes.length, 1);
  for (const [minutes, count] of [[30, 1], [60, 2]]) {
    await f.advance(minutes * 60_000);
    assert.equal(f.notes.length, count);
    await f.advance(1);
    assert.equal(f.notes.length, count + 1);
  }
});

const AHEAD = "The user asks: fix the header. Folder D:/site, read src/header.ts. Only read for now: change no file, no commit, no push, no message. Your card comes next.";
const aheadFixture = (options) => {
  let threadId;
  const workerLaunch = async (input) => {
    if (input.caller) threadId = "chat";
    return input.mode === "pane" ? { kind: "pane", threadId } : { kind: "unrouted" };
  };
  return { ...stallFixture({ workerLaunch, ...options }), settled: () => { threadId = undefined; } };
};

for (const [engine, line] of [["Claude", "claude --model x"], ["Codex", "codex --model x"], ["Muse", "muse --model x --yolo"], ["Grok", "grok -m x"], ["Gemini", "agy --model x -i"]]) {
  test(`a ${engine} helper that waits for its card is quiet until the turn that opened it ends, then told once`, async (t) => {
    const f = aheadFixture();
    t.after(() => f.host.dispose());
    const pane = await f.host.openForBot("bot-1", { label: "W", command: `${line} '${AHEAD}'`, caller: "turn" });
    f.children[0].data("I have read the header.\r\n");
    await f.settle();
    assert.equal(f.host.attendBot("bot-1", pane.sessionId, "auto", "I have read the header."), true);
    await f.advance(5 * 60 * 60_000);
    assert.deepEqual(f.notes, []);
    f.settled();
    await f.settle();
    assert.equal(f.notes.length, 1);
    assert.match(f.notes[0].text, /^STALLED: no screen change for \d+ min and no report\. It waits for its card: [^]*I have read the header\.$/);
    await f.advance(5 * 60 * 60_000);
    assert.equal(f.notes.length, 1);
  });

  test(`a ${engine} helper that got its card later is watched like any other`, async (t) => {
    const f = aheadFixture();
    t.after(() => f.host.dispose());
    const pane = await f.host.openForBot("bot-1", { label: "W", command: `${line} '${AHEAD}'`, caller: "turn" });
    f.children[0].data("I have read the header.\r\n");
    for (const text of ["\x1b[200~Read D:/cards/W.md and do it.\x1b[201~", "\r"]) await f.host.sendBot("bot-1", { ...pane, text, caller: "turn" });
    f.children[0].data("Read D:/cards/W.md and do it.\r\nWhich header?\r\n");
    await f.settle();
    await f.advance(121_000);
    assert.equal(f.notes.length, 1);
    assert.match(f.notes[0].text, /^STALLED: [^]*It may be stuck/);
    assert.doesNotMatch(f.notes[0].text, /waits for its card/);
    f.children[0].data("Done, see above.\r\n");
    f.host.attendBot("bot-1", pane.sessionId, "auto", "Done, see above.");
    await f.advance(90_000);
    assert.equal(f.notes.at(-1).text, "Done, see above.");
  });
}

test("a helper on another PC has its card once the card's own text came on one line", async (t) => {
  const f = aheadFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "W", command: `claude --model x '${AHEAD}'`, caller: "turn" });
  const card = "# W | OPUS 5.6 | HIGH | FRESH ## Purpose Fix the header. ## Acceptance - It is blue.";
  for (const text of [card, "\r"]) await f.host.sendBot("bot-1", { ...pane, text, caller: "turn" });
  f.children[0].data(`${card}\r\nWhich header?\r\n`);
  await f.settle();
  await f.advance(121_000);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].text, /^STALLED: [^]*It may be stuck/);
});

test("a shared job's helper waits for its card as any other", async (t) => {
  const f = aheadFixture({ platform: "win32" });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "W", command: `claude --model x '${AHEAD}'`, helperRun: "a".repeat(36), caller: "turn" });
  assert.doesNotMatch(f.children[0].writes[0], /card comes next/);
  f.children[0].data("I have read the header.\r\n");
  await f.settle();
  await f.advance(60 * 60_000);
  assert.deepEqual(f.notes, []);
  f.settled();
  await f.settle();
  assert.match(f.notes[0].text, /It waits for its card/);
});

test("a waiting helper opened outside a turn keeps its reminder across a redraw", async (t) => {
  const f = aheadFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "W", command: `claude --model x '${AHEAD}'` });
  f.children[0].data("I have read the header.\r\n");
  await f.settle();
  await f.advance(121_000);
  assert.equal(f.notes.length, 1);
  await f.host.sendBot("bot-1", { ...pane, text: "Read src/footer.ts too.", caller: "next turn" });
  f.children[0].data("New version available.\r\n");
  await f.settle();
  await f.advance(60 * 60_000);
  assert.equal(f.notes.length, 1);
  f.settled();
  await f.settle();
  assert.equal(f.notes.length, 1);
});

test("a report stops pending STALLED repeats", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
  f.children[0].data(claudeIdle("1 shell"));
  await f.settle();
  await f.advance(125 * 60_000);
  assert.equal(f.notes.length, 1);
  f.host.attendBot("bot-1", pane.sessionId, "report");
  await f.advance(240 * 60_000);
  assert.equal(f.notes.length, 1);
});

const stallThrice = async (f) => {
  await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
  f.children[0].data(claudeIdle("1 shell"));
  await f.settle();
  for (const minutes of [125, 31, 61]) await f.advance(minutes * 60_000);
  assert.equal(f.notes.length, 3);
};

test("a worker still stuck 10 minutes after its third STALLED note sends one stalled snag", async (t) => {
  const snags = [];
  const f = stallFixture({ snag: (snag) => snags.push(snag) });
  t.after(() => f.host.dispose());
  await stallThrice(f);
  await f.advance(10 * 60_000 - 1);
  assert.equal(snags.length, 0);
  await f.advance(1);
  assert.equal(snags.length, 1);
  const { tail, ...rest } = snags[0];
  assert.deepEqual(rest, {
    event: "stalled", key: f.children[0].options.env.ORBIT_PANE, bot: "bot-1", worker: "claude", pane: f.children[0].options.env.ORBIT_PANE, label: "W",
    detail: "3 STALLED notes, no screen change or report since", minutes: 227, notes: [["stalled", 102], ["stalled", 71], ["stalled", 10]],
  });
  assert.match(tail, /bypass permissions on/);
  await f.advance(240 * 60_000);
  assert.equal(snags.length, 1);
});

test("a report or a screen change after the third STALLED note sends no snag", async (t) => {
  for (const settle of ["report", "screen"]) {
    const snags = [];
    const f = stallFixture({ snag: (snag) => snags.push(snag) });
    t.after(() => f.host.dispose());
    await stallThrice(f);
    if (settle === "report") f.host.attendBot("bot-1", f.children[0].options.env.ORBIT_PANE, "report");
    else f.children[0].data(claudeIdle("1 shell").replace("Brewed", "Checked"));
    await f.advance(20 * 60_000);
    assert.deepEqual(snags, [], settle);
  }
});

test("a STALLED note that fails five times sends a note-lost snag", async (t) => {
  const snags = [];
  const f = stallFixture({ failures: 99, snag: (snag) => snags.push(snag) });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "codex --model gpt-6-astra 'go'" });
  f.children[0].data("■ You've hit your usage limit. Try again at 10:14 PM.\r\n");
  await f.settle();
  await f.advance(121_000);
  for (let i = 0; i < 3; i++) await f.advance(61_000);
  assert.equal(snags.length, 0);
  await f.advance(61_000);
  assert.deepEqual(snags.map((snag) => [snag.event, snag.detail, snag.worker]), [["note-lost", "a STALLED note failed 5 times", "codex"]]);
  assert.match(snags[0].tail, /usage limit/);
});

test("a successful retry before signal polling does not send a false note-lost snag", async (t) => {
  const snags = [];
  const f = stallFixture({ snag: (snag) => snags.push(snag) });
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
  f.children[0].data("\x1b[2J\x1b[H✻ Working… (5s · esc to interrupt)\r\n");
  const signal = f.children[0].options.env.ORBIT_REPORT_SIGNAL;
  fs.writeFileSync(signal, "failed before retry");
  fs.utimesSync(signal, new Date(Date.UTC(2026, 9, 4)), new Date(Date.UTC(2026, 9, 4)));
  f.host.attendBot("bot-1", pane.sessionId, "report");
  await f.advance(1000);
  await f.advance(10 * 60_000);
  assert.deepEqual(snags, []);
});

test("repeated report failures retain the earliest pending deadline", async (t) => {
  const snags = [];
  const f = stallFixture({ snag: (snag) => snags.push(snag) });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
  f.children[0].data("\x1b[2J\x1b[H✻ Working… (5s · esc to interrupt)\r\n");
  const signal = f.children[0].options.env.ORBIT_REPORT_SIGNAL;
  fs.writeFileSync(signal, "first failure");
  await f.settle();
  await f.advance(9 * 60_000);
  fs.writeFileSync(signal, "second failure");
  await f.settle();
  await f.advance(60_000);
  assert.deepEqual(snags.map((s) => [s.event, s.detail]), [["note-lost", "first failure"]]);
});

test("a delayed signal uses the failure time instead of the polling time", async (t) => {
  const snags = [];
  const f = stallFixture({ snag: (snag) => snags.push(snag) });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
  f.children[0].data("\x1b[2J\x1b[H✻ Working… (5s · esc to interrupt)\r\n");
  const signal = f.children[0].options.env.ORBIT_REPORT_SIGNAL;
  fs.writeFileSync(signal, "delayed failure");
  const failedAt = new Date(Date.UTC(2026, 9, 4) - 9 * 60_000);
  fs.utimesSync(signal, failedAt, failedAt);
  await f.settle();
  await f.advance(60_000);
  assert.deepEqual(snags.map((s) => [s.event, s.detail]), [["note-lost", "delayed failure"]]);
});

test("a failed report with no later report sends a note-lost snag after 10 minutes", async (t) => {
  for (const reported of [false, true]) {
    const snags = [];
    const f = stallFixture({ snag: (snag) => snags.push(snag) });
    t.after(() => f.host.dispose());
    const pane = await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
    const signal = f.children[0].options.env.ORBIT_REPORT_SIGNAL;
    assert.equal(signal, path.join(os.tmpdir(), `orbit-report-${pane.sessionId}`));
    f.children[0].data("\x1b[2J\x1b[H✻ Working… (5s · esc to interrupt)\r\n");
    fs.writeFileSync(signal, "orbit-msg: Wink did not answer in 10s");
    await f.settle();
    assert.equal(fs.existsSync(signal), false);
    if (reported) f.host.attendBot("bot-1", pane.sessionId, "report");
    await f.advance(10 * 60_000);
    assert.deepEqual(snags.map((snag) => [snag.event, snag.detail]), reported ? [] : [["note-lost", "orbit-msg: Wink did not answer in 10s"]]);
  }
});

for (const jobs of ["1 shell", "2 shells, 1 monitor", "1 monitor", "3 monitors"]) {
  test(`a Claude running shell or monitor footer stalls after 125 minutes despite status ticks: ${jobs}`, async (t) => {
    const f = stallFixture();
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
    f.children[0].data(`${claudeIdle(jobs)}  96% context left · 12:01 PM\r\n`);
    await f.settle();
    await f.advance(120_000);
    assert.equal(f.notes.length, 0);
    await f.advance(13 * 60_000);
    f.children[0].data(`${claudeIdle(jobs)}  95% context left · 12:16 PM\r\n`);
    await f.settle();
    await f.advance(110 * 60_000 - 1);
    assert.equal(f.notes.length, 0);
    await f.advance(1);
    assert.equal(f.notes.length, 1);
    assert.match(f.notes[0].text, /^STALLED: no screen change for 125 min/);
    f.children[0].data(`${claudeIdle(jobs)}  94% context left · 12:31 PM\r\n`);
    await f.settle();
    await f.advance(30 * 60_000);
    assert.equal(f.notes.length, 1);
    f.children[0].data(claudeIdle().replace("done 6:26 PM", `done 6:26 PM · ${jobs} still running`));
    await f.settle();
    await f.advance(119_999);
    assert.equal(f.notes.length, 1);
    await f.advance(1);
    assert.equal(f.notes.length, 2);
    assert.match(f.notes[1].text, /^STALLED: no screen change for 2 min/);
  });
}

test("an idle Claude pane waiting on one monitor stalls after 125 minutes", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
  const rule = "─".repeat(120);
  f.children[0].data([
    "\x1b[2J\x1b[H● Monitor(wait until 05:00 KST for timing legs)",
    "  ⎿  Monitor started · task bzeizogyg · timeout 1800s",
    "",
    "● While waiting, I'm precreating the empty leg directories. That's not a timing leg.",
    "",
    "✻ Cogitated for 31m 44s · done 4:28 AM · 1 monitor still running",
    "",
    rule,
    ">",
    rule,
    "  ctx 136k/300k",
    "  ⏵⏵ bypass permissions on · 1 monitor",
    "",
  ].join("\r\n"));
  await f.settle();
  let waited = 0;
  for (const minutes of [2, 31, 61, 124]) {
    await f.advance((minutes - waited) * 60_000);
    waited = minutes;
    assert.equal(f.notes.length, 0, `${minutes} min`);
  }
  await f.advance(60_000);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].text, /^STALLED: no screen change for 125 min/);
});

test("a Claude agent row that keeps changing holds the stall note until the screen freezes", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
  for (let step = 0; step < 12; step += 1) {
    f.children[0].data(claudeAgentWait([AGENT_ROWS[step % 2]]));
    await f.settle();
    await f.advance(5 * 60_000);
    assert.equal(f.notes.length, 0);
  }
  await f.advance(25 * 60_000 - 1);
  assert.equal(f.notes.length, 0);
  await f.advance(1);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].text, /^STALLED: no screen change for 30 min/);
});

for (const [name, screen, minutes] of [
  ["a long agent list", claudeAgentWait(Array(6).fill(AGENT_ROWS[0])).replace("Waiting for 1 background agent to finish", "Brewed for 21s · done 10:41 PM"), 30],
  ["its background agent wait", claudeAgentWait([]).replace(" · 3 shells", ""), 30],
  ["an old background agent wait above a finished turn", claudeIdle().replace("✻ Brewed", "✻ Waiting for 1 background agent to finish\r\n\r\n● The measure agent finished; report sent.\r\n\r\n✻ Brewed"), 2],
  ["an old agent list above its input box", claudeAgentWait().replace("Waiting for 1 background agent to finish", "Brewed for 21s · done 10:41 PM") + claudeIdle().replace("\x1b[2J\x1b[H", ""), 2],
  ["an old background agent wait above its input box", claudeAgentWait() + claudeIdle().replace("\x1b[2J\x1b[H", ""), 2],
]) {
  test(`a Claude pane idle on ${name} stalls after ${minutes} min`, async (t) => {
    const f = stallFixture();
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
    f.children[0].data(screen);
    await f.settle();
    await f.advance(minutes * 60_000 - 1);
    assert.equal(f.notes.length, 0);
    await f.advance(1);
    assert.equal(f.notes.length, 1);
    assert.match(f.notes[0].text, new RegExp(`^STALLED: no screen change for ${minutes} min`));
    await f.advance(30 * 60_000);
    assert.equal(f.notes.length, 1);
  });
}

const CLAUDE_LIMIT = "  ⎿  You've hit your session limit · resets 3am (Asia/Seoul)\r\n\r\n  What do you want to do?\r\n  ❯ 1. Stop and wait for limit to reset\r\n    2. Upgrade your plan\r\n";
const CODEX_LIMIT = "■ You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/\r\ncodex/settings/usage to purchase more credits or try again at 10:14 PM.\r\n\r\n\r\n  Approaching rate limits\r\n  Switch to gpt-6-luna for lower credit usage?\r\n\r\n\r\n› 1. Switch to gpt-6-luna                   Fast and affordable model for easier tasks.\r\n  2. Keep current model\r\n";
const limitNote = (engine, reset, next = 'Send "continue" after the reset, or move the job to another engine') => new RegExp(`^LIMIT: ${engine} hit its usage limit \\(resets ${reset}\\)\\. Its work so far stays in .+\\. ${next}\\.$`);

for (const [name, command, screen, attended, count] of [
  ["a busy worker", "claude go", "✻ Working… (1s · esc to interrupt)", false, 1],
  ["a WAITING menu", "claude go", "Do you want to proceed?\r\n❯ 1. Yes\r\n  2. No", true, 0],
  ["a usage limit", "claude go", CLAUDE_LIMIT, false, 1],
  ["Codex capacity", "codex go", codexCapacityScreen(), false, 0],
]) {
  test(`STALLED reminders leave ${name} alone`, async (t) => {
    const f = stallFixture();
    t.after(() => f.host.dispose());
    const pane = await f.host.openForBot("bot-1", { label: "W", command });
    f.children[0].data(screen);
    await f.settle();
    if (attended) f.host.attendBot("bot-1", pane.sessionId);
    await f.advance(121_000);
    assert.equal(f.notes.length, count);
    const writes = [...f.children[0].writes];
    await f.advance(240 * 60_000);
    assert.equal(f.notes.length, count);
    assert.deepEqual(f.children[0].writes, writes);
  });
}

test("ordinary Markdown ellipses do not discard a completion note", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "W", command: "codex go" });
  f.children[0].data("  * Waiting for input...\r\n");
  f.host.attendBot("bot-1", pane.sessionId, "auto", "all green");
  await f.advance(90_000);
  assert.equal(f.notes.length, 1);
  assert.equal(f.notes[0].text, "all green");
});

test("percentage-only shell progress keeps the worker moving", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "codex go" });
  for (const percent of [12, 13, 14, 15]) {
    f.children[0].data(`\r\x1b[2KDownloading archive ${percent}%`);
    await f.settle();
    await f.advance(70_000);
    assert.equal(f.notes.length, 0);
  }
  await f.advance(50_000);
  assert.equal(f.notes.length, 1);
});

test("a Claude reset excludes an adjacent menu without a blank row", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
  f.children[0].data(CLAUDE_LIMIT.replace("\r\n\r\n", "\r\n"));
  await f.settle();
  await f.advance(120_000);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].text, limitNote("Claude", "3am \\(Asia/Seoul\\)"));
  assertLimitWaiting(f.notes[0]);
});

const CLAUDE_MODEL_LIMIT = "  ⎿  You've reached your Fable limit. Switch to another model, or manage usage credits at\r\n     https://claude.ai/settings/usage?from=cc_cli_limit_message, to continue.\r\n";

test("a Claude model cap posts LIMIT, not STALLED, and its run reads limit", async (t) => {
  const f = stallFixture({ workerLaunch: async () => ({ kind: "managed", executable: "claude", args: [], account: { id: "claude.fixture", generation: 0 }, environment: {} }) });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "claude" });
  f.children[0].data(CLAUDE_MODEL_LIMIT);
  await f.settle();
  assert.equal(f.host.liveAccountRuns()[0].state, "limit");
  await f.advance(120_000);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].text, /^LIMIT: Claude hit its Fable limit\. Its work so far stays in .+\. Switch it to another model, or move the job to another engine\.$/);
  assertLimitWaiting(f.notes[0]);
  await f.advance(30 * 60_000);
  assert.equal(f.notes.length, 1);
});

test("a Claude model cap met again on the next task posts LIMIT again", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
  f.children[0].data(CLAUDE_MODEL_LIMIT);
  await f.settle();
  await f.advance(120_000);
  assert.equal(f.notes.length, 1);
  f.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: "next task\r" });
  f.children[0].data(`● On it.\r\n${CLAUDE_MODEL_LIMIT}`);
  await f.settle();
  await f.advance(120_000);
  assert.equal(f.notes.length, 2);
  assert.match(f.notes[1].text, /^LIMIT: Claude hit its Fable limit\./);
  await f.advance(30 * 60_000);
  assert.equal(f.notes.length, 2);
});

test("output below an old Claude model cap is not a limit", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
  f.children[0].data(`${CLAUDE_MODEL_LIMIT}● Switched to Opus. Running the tests again.\r\n`);
  await f.settle();
  await f.advance(120_000);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].text, /^STALLED: /);
});

for (const [engine, screen, reset, nextReset] of [
  ["claude", CLAUDE_LIMIT, "3am (Asia/Seoul)", "4am (Asia/Seoul)"],
  ["codex", CODEX_LIMIT, "10:14 PM", "11:14 PM"],
]) {
  test(`${engine} selects the newest visible reset`, async (t) => {
    const f = stallFixture();
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { label: "W", command: `${engine} go` });
    f.children[0].data(screen);
    await f.settle();
    await f.advance(120_000);
    assert.equal(f.notes.length, 1);
    f.children[0].data(screen.replace(reset, nextReset));
    await f.settle();
    await f.advance(120_000);
    assert.equal(f.notes.length, 2);
    assert.ok(f.notes[1].text.includes(`resets ${nextReset}`));
  });
}

test("a limit screen bypasses the live-shell hold", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
  f.children[0].data(`${CLAUDE_LIMIT}\r\n⏵⏵ bypass permissions on · 1 shell · ← for agents\r\n`);
  await f.settle();
  await f.advance(120_000);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].text, /^LIMIT: /);
});

test("resumed output below an old limit stays live and later stalls normally", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
  f.children[0].data(CLAUDE_LIMIT);
  await f.settle();
  for (let step = 0; step < 4; step += 1) {
    await f.advance(60_000);
    assert.equal(f.notes.length, 0);
    f.children[0].data(`● Edited file ${step}\r\n`);
    await f.settle();
  }
  await f.advance(120_000);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].text, /^STALLED: /);
});

test("a Claude usage limit sends one LIMIT note with the reset time as shown", async () => {
  const f = stallFixture();
  const pane = await f.host.openForBot("bot-1", { label: "W", command: "claude --model claude-opus-5-5 'go'" });
  f.children[0].data(CLAUDE_LIMIT);
  await f.settle();
  await f.advance(121_000);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].text, limitNote("Claude", "3am \\(Asia/Seoul\\)"));
  assert.ok(f.notes[0].text.includes(os.tmpdir()));
  assert.equal(f.notes[0].scope.pane, pane.sessionId);
  await f.advance(600_000);
  assert.equal(f.notes.length, 1);
});

for (const [engine, refusal] of [
  ["codex", "■ The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account."],
  ["codex", "■ The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT\r\n  account."],
  ["claude", "  ⎿  This model is not available on your current plan."],
  ["grok", "│ This model is not available on your current plan."],
  ["agy", "PERMISSION_DENIED (code 403): This model is not available on your current plan."],
  ["muse", "♦ This model is not available on your current plan."],
  ["codex", "■ Usage not included"],
  ["codex", "■ The model does not exist or you do not have access to it."],
  ["codex", "■ Model not found"],
  ["codex", "■ Your subscription is paused."],
  ["codex", "■ To use Codex with your ChatGPT plan, upgrade to Plus: https://chatgpt.com/explore/plus."],
  ["claude", "  ⎿  Your Pro trial has expired."],
  ["claude", "  ⎿  Payment required"],
  ["claude", "  ⎿  Claude Code can't use your Claude subscription, usually because your plan has ended or a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly)"],
  ["agy", "Permission 'aiplatform.endpoints.predict' denied on resource '/publishers/google/models/gemini-4-neon-medium' (or it may not exist)."],
  ["muse", "model_not_found"],
]) test(engine + " leaves one actionable LIMIT note for " + refusal, async () => {
  const f = stallFixture();
  await f.host.openForBot("bot-1", { label: "W", command: engine + " go" });
  f.children[0].data(refusal + "\r\n");
  await f.settle();
  await f.advance(121_000);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].text, /^LIMIT: .*plan.*model/);
  assertLimitWaiting(f.notes[0]);
  await f.advance(600_000);
  assert.equal(f.notes.length, 1);
});

test("a Codex usage limit that wraps sends one LIMIT note with the reset time as shown", async () => {
  const f = stallFixture();
  await f.host.openForBot("bot-1", { label: "W", command: "codex --model gpt-6-astra 'go'" });
  f.children[0].data(CODEX_LIMIT);
  await f.settle();
  await f.advance(121_000);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].text, limitNote("Codex", "10:14 PM"));
  assertLimitWaiting(f.notes[0]);
  await f.advance(600_000);
  assert.equal(f.notes.length, 1);
});

test("a Codex usage limit with its reset on a later line sends a LIMIT note", async () => {
  const f = stallFixture();
  await f.host.openForBot("bot-1", { label: "W", command: "codex --model gpt-6-astra 'go'" });
  f.children[0].data("■ You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit\r\nhttps://chatgpt.com/codex/settings/usage to purchase more credits or try again at 5:49 AM.\r\n");
  await f.settle();
  await f.advance(121_000);
  assert.match(f.notes[0].text, limitNote("Codex", "5:49 AM"));
});

const CODEX_SOL_LIMIT = "\x1b[2J\x1b[H• Added word-text-validation.py (+65 -0)\r\n     1 +import json, re\r\n    + Show details\r\n■ You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/\r\nusage to purchase more credits or try again at 1:01 PM.\r\n\r\n";
const CODEX_SOL_MENU = `${CODEX_SOL_LIMIT}  Approaching rate limits\r\n  Switch to gpt-6-luna for lower credit usage?\r\n\r\n› 1. Switch to gpt-6-luna                   Fast and affordable model for easier tasks.\r\n  2. Keep current model\r\n  3. Keep current model (never show again)  Hide future rate limit reminders about switching models\r\n\r\n  enter select · esc back\r\n`;
const codexSolIdle = (footer = "") => `${CODEX_SOL_LIMIT}${footer}› Ask Codex to do anything\r\n\r\n  GPT-6.1-Sol max · ~\\AppData\\Local\\Temp\\wink-SMOKE-TEST-ONE · Complete SMOKE-TEST-ONE.md\r\n  ? for shortcuts${" ".repeat(77)}⚠ 7 warnings · f2 to view\r\n`;
const codexSolPane = async (f) => {
  const pane = await f.host.openForBot("bot-1", { label: "W", command: "codex --model gpt-6.1-sol 'go'" });
  f.host.resize(f.event, pane.sessionId, 120, 40);
  await f.advance(5_000);
  return pane;
};

for (const [name, screen] of [
  ["the model switch menu", CODEX_SOL_MENU],
  ["an idle prompt", codexSolIdle()],
  ["another placeholder", codexSolIdle().replace("Ask Codex to do anything", "Explain this codebase")],
  ["a typed draft", codexSolIdle().replace("Ask Codex to do anything", "check the render log first")],
  ["a background terminal", codexSolIdle("  1 background terminal running · /ps to view · /stop to close\r\n")],
  ["background terminals", codexSolIdle("  2 background terminals running · /ps to view\r\n")],
]) {
  test(`a Codex usage limit under ${name} sends one LIMIT note`, async (t) => {
    const f = stallFixture();
    t.after(() => f.host.dispose());
    await codexSolPane(f);
    f.children[0].data(screen);
    await f.settle();
    await f.advance(121_000);
    assert.equal(f.notes.length, 1);
    assert.match(f.notes[0].text, limitNote("Codex", "1:01 PM"));
    await f.advance(600_000);
    assert.equal(f.notes.length, 1);
  });
}

test("a Codex usage limit stays one LIMIT note while its background terminal footer comes and goes", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  await codexSolPane(f);
  for (const screen of [CODEX_SOL_MENU, codexSolIdle("  1 background terminal running · /ps to view · /stop to close\r\n"), codexSolIdle(), codexSolIdle("  1 background terminal running · /ps to view\r\n")]) {
    f.children[0].data(screen);
    await f.settle();
    await f.advance(600_000);
  }
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].text, limitNote("Codex", "1:01 PM"));
});

test("a stuck Codex pane with a background terminal footer and no limit sends STALLED", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  await codexSolPane(f);
  f.children[0].data(codexSolIdle("  1 background terminal running · /ps to view · /stop to close\r\n").replace(/■[^]*1:01 PM\.\r\n/, "■ stream disconnected before completion\r\n"));
  await f.settle();
  await f.advance(121_000);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].text, /^STALLED: .*1 background terminal running/s);
});

// Real panes at 120 columns: Grok's weekly and free usage limits, and Muse Code 1.4.25's limit. The rest are each CLI's own strings.
const GROK_LIMIT = "  Help improve Grok                                                                                 [Opt out] [Opt in]\r\n  Off by default. Opt-in to allow SpaceXSI to retain coding data, e.g., prompts, traces, & metrics,\r\n  for training and debugging purposes. Change anytime via settings.\r\n  Read Terms and Privacy Policy.\r\n  │\r\n  │  You hit your weekly limit.\r\n  │\r\n  │\r\n  │  1 (○) Upgrade tier      Upgrade to a higher tier for more usage\r\n  │  2 (○) Buy more credits  Purchase credits to keep using Grok Build\r\n  │  3 (○) Try Again         Resubmit the last prompt once you have usage again\r\n  │\r\n  │  ↑/↓ navigate · y copy                                                                            Enter:submit\r\n  │\r\n  Tab:next answer  │  Esc:scrollback  │  Shift+x:dismiss  │  Ctrl+e:expand thinking\r\n";
const GROK_FREE_LIMIT = "    ♦ Create TASK.progress.md +5/-3\r\n    ♦ Thought for 1.1s\r\n    ♦ Ran fetch Langfuse, Phoenix, Opik, MLflow, Weave, TruLens\r\n [Click here to Upgrade] or use Ctrl+O\r\n │\r\n │  You hit your free usage limit.\r\n │\r\n │\r\n │  1 (○) Upgrade to SuperGrok        For everyday coding and productivity tasks\r\n │  2 (○) Upgrade to SuperGrok Plus   Significantly higher usage and rate limits\r\n │  3 (○) Upgrade to SuperGrok Heavy  Get the most out of Grok Build. Highest usage limits.\r\n │\r\n │  ↑/↓ navigate · y copy                                                                              Enter:submit\r\n │\r\n Tab:next answer  │  Esc:scrollback  │  Shift+x:dismiss  │  Ctrl+e:expand thinking\r\n";
const MUSE_LIMIT = "  Muse Code 1.4.25\r\n> Read C:\\work\\cards\\TASK.md and do it.\r\n♦ Usage limit reached · /upgrade (https://accountscenter.meta.com/muse_code/?ep=xgrade) for increased limits, or wait\r\n  for usage to reset at 4:15 PM\r\n  This turn stopped because your usage limit was reached.\r\n  Check /usage for details.\r\n  Send a message to continue when usage is available.\r\n! Usage exhausted (last reported) · 5h: 0% left · resets 4:15 PM · as of 3:10 PM · /usage\r\nThis task may stop before it finishes.\r\n── Voice input (Alt+V to start) ────────────────────────────────────────────────────────────────────────────────────────\r\n>\r\n────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────\r\n  muse-spark-1.3 · high · ~/work/cards · YOLO\r\n";

for (const [name, command, screen] of [
  ["a diff line quoting the Claude sentence", "claude go", "+// Claude example: You've hit your session limit · resets 3pm (Asia/Seoul)\r\n"],
  ["a grep hit quoting the Codex sentence", "claude go", "tests/limits.ts:12: ■ You've hit your usage limit. Upgrade your plan or try again at 5:49 AM.\r\n"],
  ["a chat log line quoting the Claude sentence", "claude go", "User: Yesterday the CLI said You've hit your session limit · resets 3pm (Asia/Seoul)\r\n"],
  ["the Codex limit screen on a Claude pane", "claude go", CODEX_LIMIT],
  ["the Claude limit screen on a Codex pane", "codex go", CLAUDE_LIMIT],
  ["the Claude limit screen on another engine's pane", "gemini go", CLAUDE_LIMIT],
  ["a diff line quoting Grok's sentence", "grok go", "+You hit your weekly limit.\r\n"],
  ["a grep hit quoting Grok's sentence", "grok go", "src/limits.ts:12:You hit your weekly limit.\r\n"],
  ["a log line quoting Grok's sentence", "grok go", "2026-12-18 23:38:02 WARN You hit your free usage limit.\r\n"],
  ["a chat line quoting Grok's sentence", "grok go", "User: the CLI said You hit your weekly limit.\r\n"],
  ["Grok's sentence with output after it", "grok go", "You hit your weekly limit.\r\nRunning the tests again.\r\n"],
  ["Grok's box quoting its sentence with output under it", "grok go", "  │\r\n  │  You hit your weekly limit.\r\n  │  Running the tests again.\r\n"],
  ["Grok at capacity", "grok go", " │  Retry failed: resource-exhausted: The model is currently at capacity due to high demand. Please try again in a\r\n"],
  ["Gemini's old try again later", "agy go", "⚠ Resource exhausted. Please try again later.\r\nPlease refer to https://cloud.google.com/vertex-\r\nai/generative-ai/docs/error-code-429 for more\r\ndetails.\r\n"],
  ["Muse's sentence with output after it", "muse go", "♦ Usage limit reached · /upgrade (https://example.com) for increased limits, or wait\r\n  for usage to reset at 4:15 PM\r\nRunning the tests again.\r\n"],
  ["Grok's rate limit", "grok go", "You’ve hit the rate limit for your plan. Upgrade your account or try again later.\r\n"],
  ["a diff line quoting Gemini's sentence", "agy go", "-You've reached your quota limit. Resets 3:00 PM.\r\n"],
  ["a grep hit quoting Muse's sentence", "muse go", "src/errors.rs:40:Usage limit reached\r\n"],
  ["the Grok limit screen on a Claude pane", "claude go", GROK_LIMIT],
]) {
  test(`${name} sends a STALLED note, not LIMIT`, async () => {
    const f = stallFixture();
    await f.host.openForBot("bot-1", { label: "W", command, cols: 120, rows: 30 });
    f.children[0].data(screen);
    await f.settle();
    await f.advance(121_000);
    assert.equal(f.notes.length, 1);
    assert.match(f.notes[0].text, /^STALLED: /);
  });
}

function assertLimitWaiting({ scope, text }) {
  const [run] = workerRuns([{ id: "limit", role: "bot", kind: "note", at: 1,
    text: `[pane ${scope.pane.slice(0, 8)}] [W] from Bot (bot-1): ${text}` }]);
  assert.equal(run.state, "waiting", text);
}

const plainLimitNote = (engine) => new RegExp(`^LIMIT: ${engine} hit its usage limit\\. Its work so far stays in .+\\. Send "continue" after the reset, or move the job to another engine\\.$`);
for (const [name, command, screen, note] of [
  ["Grok's weekly limit", "grok go", GROK_LIMIT, plainLimitNote("Grok")],
  ["Grok's free usage limit", "grok go", GROK_FREE_LIMIT, plainLimitNote("Grok")],
  ["Grok's free Grok Build limit", "grok go", "You’ve reached your free Grok Build usage limit for now. Get SuperGrok for much higher limits, or try again later: https://grok.com/supergrok?referrer=grok-build\r\n", plainLimitNote("Grok")],
  ["Grok's credit limit", "grok go", "You've hit the credit limit for your plan.\r\n", plainLimitNote("Grok")],
  ["Gemini's quota with its reset", "agy go", "You've reached your quota limit. Resets 3:00 PM.\r\n", limitNote("Gemini", "3:00 PM")],
  ["Gemini's quota on a model", "agy go", "You have exhausted your quota on this model.\r\n  Select another model\r\n", plainLimitNote("Gemini")],
  ["Gemini's 5-hour limit", "agy go", "5-hour usage limit reached\r\n", plainLimitNote("Gemini")],
  ["Muse's usage limit", "muse go", MUSE_LIMIT, limitNote("Muse", "4:15 PM")],
  ["Codex 0.180's usage limit", "codex go", CODEX_180.screens["usage limit"], limitNote("Codex", "9:18 PM")],
  ["Codex 0.180's free plan limit", "codex go", CODEX_180.screens["usage limit, free plan"], limitNote("Codex", "9:06 PM")],
  ["Codex 0.180's limit without a reset", "codex go", CODEX_180.screens["usage limit, no reset"], plainLimitNote("Codex")],
]) {
  test(`${name} sends one LIMIT note, not STALLED`, async () => {
    const f = stallFixture();
    await f.host.openForBot("bot-1", { label: "W", command, cols: 120, rows: 30 });
    f.children[0].data(screen);
    await f.settle();
    await f.advance(121_000);
    assert.equal(f.notes.length, 1);
    assert.match(f.notes[0].text, note);
    assertLimitWaiting(f.notes[0]);
    await f.advance(240 * 60_000);
    assert.equal(f.notes.length, 1);
  });
}

test("a limit screen that only redraws a clock, wraps differently or gets keys sends no second note", async () => {
  const f = stallFixture();
  const pane = await f.host.openForBot("bot-1", { label: "W", command: "codex --model gpt-6-astra 'go'" });
  f.children[0].data(`${CODEX_LIMIT}\r\n  gpt-6-astra high · 12:01 PM\r\n`);
  await f.settle();
  await f.advance(121_000);
  assert.equal(f.notes.length, 1);
  f.children[0].data(`\x1b[2J\x1b[H${CODEX_LIMIT}\r\n  gpt-6-astra high · 12:03 PM\r\n`);
  await f.settle();
  await f.advance(130_000);
  f.host.resize(f.event, pane.sessionId, 50, 24);
  await f.advance(5_000);
  f.children[0].data("\x1b[2J\x1b[H■ You’ve hit your usage limit. Upgrade to Pro\r\n(https://chatgpt.com/explore/pro), visit\r\nhttps://chatgpt.com/codex/settings/usage to\r\npurchase more credits or try again at 10:14 PM.\r\n\r\n\r\n  Approaching rate limits\r\n  Switch to gpt-6-luna for lower credit usage?\r\n\r\n\r\n› 1. Switch to gpt-6-luna\r\n  Fast and affordable model for easier tasks.\r\n  2. Keep current model\r\n\r\n  gpt-6-astra high · 12:05 PM\r\n");
  await f.settle();
  await f.advance(130_000);
  f.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: "\r" });
  await f.advance(600_000);
  assert.equal(f.notes.length, 1);
});

for (const [engine, screen, reset, nextReset] of [
  ["claude", CLAUDE_LIMIT, "3am (Asia/Seoul)", "4am (Asia/Seoul)"],
  ["codex", CODEX_LIMIT, "10:14 PM", "11:14 PM"],
]) {
  test(`${engine} LIMIT notes stay once per reset across ticks, resizes and resumed turns`, async (t) => {
    const f = stallFixture();
    t.after(() => f.host.dispose());
    const pane = await f.host.openForBot("bot-1", { label: "W", command: `${engine} go` });
    f.children[0].data(`${screen}\r\n  96% context left\r\n`);
    await f.settle();
    await f.advance(120_000);
    assert.equal(f.notes.length, 1);
    assert.match(f.notes[0].text, /^LIMIT: /);
    f.children[0].data(`\x1b[2J\x1b[H${screen}\r\n  95% context left\r\n`);
    await f.settle();
    await f.advance(120_000);
    assert.equal(f.notes.length, 1);
    for (const cols of [50, 100]) {
      f.host.resize(f.event, pane.sessionId, cols, 24);
      await f.advance(5_000);
      f.children[0].data(`\x1b[2J\x1b[H${screen}\r\n  94% context left\r\n`);
      await f.settle();
      await f.advance(120_000);
      assert.equal(f.notes.length, 1);
    }
    f.host.sendBot("bot-1", { ...pane, text: "continue\r" });
    f.children[0].data("\x1b[2J\x1b[HWorking again\r\n");
    await f.settle();
    await f.advance(10_000);
    f.children[0].data(`\x1b[2J\x1b[H${screen}`);
    await f.settle();
    await f.advance(120_000);
    assert.equal(f.notes.length, 1);
    f.children[0].data(`\x1b[2J\x1b[H${screen.replace(reset, nextReset)}`);
    await f.settle();
    await f.advance(119_999);
    assert.equal(f.notes.length, 1);
    await f.advance(1);
    assert.equal(f.notes.length, 2);
    assert.ok(f.notes[1].text.includes(`resets ${nextReset}`));
    f.children[0].data(`\x1b[2J\x1b[H${screen}`);
    await f.settle();
    await f.advance(120_000);
    assert.equal(f.notes.length, 2);
    await f.host.openForBot("bot-1", { label: "W2", command: `${engine} go` });
    f.children[1].data(screen);
    await f.settle();
    await f.advance(120_000);
    assert.equal(f.notes.length, 3);
    assert.notEqual(f.notes[2].scope.pane, pane.sessionId);
  });
}

test("a limit pane that resumes after continue and stalls again sends a new note", async () => {
  const f = stallFixture();
  const pane = await f.host.openForBot("bot-1", { label: "W", command: "claude --model claude-opus-5-5 'go'" });
  f.children[0].data(CLAUDE_LIMIT);
  await f.settle();
  await f.advance(121_000);
  assert.equal(f.notes.length, 1);
  f.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: "continue\r" });
  f.children[0].data("\x1b[2J\x1b[H● Editing src/app.ts\r\n● API Error: 529 overloaded\r\n");
  await f.settle();
  await f.advance(121_000);
  assert.equal(f.notes.length, 2);
  assert.match(f.notes[1].text, /^STALLED: .*API Error: 529 overloaded$/s);
  await f.advance(600_000);
  assert.equal(f.notes.length, 2);
});

const claudeAutoLimit = (usage = "2% (1h12m) │ 7d: ▰▰▰▰▱ 78% (6h52m) │ 2h26m") => `\x1b[2J\x1b[H● Bash(bash /c/Users/alice/AppData/Local/Temp/wink-BUILD-CHECK/wait-lock.sh 0)\r\n  ⎿  Error: Exit code 1\r\n     NOT YET 20:07:31: lock TASK-RUNNING 20:07\r\n  ⎿  You've hit your session limit · resets 9:20pm (Asia/Seoul)\r\n● Usage limit reached · continuing automatically at 9:20pm · esc to cancel\r\n✻ Brewed for 48m 48s · done 8:07 PM\r\n${"─".repeat(120)}\r\n> \r\n${"─".repeat(120)}\r\n  ⚠ Usage limit reached · limit resets 9:20pm\r\n    Continuing automatically at 9:20pm · esc to cancel · /usage-credits to continue now\r\n  ◆ Opus 5.5 │ usage-hover/fix/usage-hover${" ".repeat(66)}/rc failed\r\n  ▰▰▰▱▱ 53% │ ↑139.6k ↓163 │ 5h: ▱▱▱▱▱ ${usage}\r\n  ctx 140k/300k\r\n  ⏵⏵ bypass permissions on (shift+tab to cycle)\r\n`;
const CLAUDE_MANUAL_LIMIT = `\x1b[2J\x1b[Hlimit · resets 9:20pm (Asia/Seoul) (error type rate_limit, HTTP 429, request id req_011CTEST0000000000000001, model sent\r\nto the API: claude-opus-5-5)\r\n● Agent "Part C1: check the readme" failed: Agent terminated early due to an API error: You've hit your session limit ·\r\nresets 9:20pm (Asia/Seoul) (error type rate_limit, HTTP 429, request id req_011CTEST0000000000000002, model sent to the\r\nAPI: claude-sonnet-5-5)\r\n  ⎿  You've hit your session limit · resets 9:20pm (Asia/Seoul)\r\n     /usage-credits to finish what you’re working on.\r\n✻ Cogitated for 23m 39s · done 8:14 PM · 1 shell still running\r\n${"─".repeat(120)}\r\n> \r\n${"─".repeat(120)}\r\n  ◆ Fable 5.1 │ my-folder/HEAD${" ".repeat(85)}/rc\r\n  ▰▰▱▱▱ 39% │ ↑181.6k ↓3.4k │ 5h: ▱▱▱▱▱ 0% (1h4m) │ 7d: ▰▰▰▰▱ 77% (6h44m) │ 23m42s\r\n  ctx 182k/300k\r\n  ⏵⏵ bypass permissions on · 1 shell\r\n`;

for (const [name, screen, next] of [
  ["a Claude limit pause that continues by itself", claudeAutoLimit(), "It resumes by itself at 9:20pm"],
  ["the same pause later in its wait", claudeAutoLimit("0% (20m) │ 7d: ▰▰▰▰▱ 77% (6h) │ 3h18m"), "It resumes by itself at 9:20pm"],
  ["a Claude limit pause that waits for the user", CLAUDE_MANUAL_LIMIT, undefined],
  ["a Claude limit pause over three background agents", `${claudeAutoLimit()}\r\n  ● main\r\n${[...AGENT_ROWS, AGENT_ROWS[0]].map((row) => `  ${row}\r\n`).join("")}`, "It resumes by itself at 9:20pm"],
]) {
  test(`${name} sends one LIMIT note`, async (t) => {
    const f = stallFixture();
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
    f.children[0].data(screen);
    await f.settle();
    await f.advance(120_000);
    assert.equal(f.notes.length, 1);
    assert.match(f.notes[0].text, limitNote("Claude", "9:20pm \\(Asia/Seoul\\)", next));
    await f.advance(30 * 60_000);
    assert.equal(f.notes.length, 1);
  });
}

test("a Claude limit pause sends nothing more when its status line changes", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
  f.children[0].data(claudeAutoLimit());
  await f.settle();
  await f.advance(120_000);
  assert.equal(f.notes.length, 1);
  f.children[0].data(claudeAutoLimit("0% (20m) │ 7d: ▰▰▰▰▱ 77% (6h) │ 3h18m"));
  await f.settle();
  await f.advance(30 * 60_000);
  assert.equal(f.notes.length, 1);
});

test("readBot gives each pane its last screen change as the stall watcher saw it", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "codex --model gpt-6-astra 'go'" });
  f.children[0].data(`${CODEX_LIMIT}\r\n  gpt-6-astra high · 12:01 PM\r\n`);
  await f.settle();
  const limited = f.host.readBot("bot-1");
  assert.equal(limited.panes[0].changedAt, limited.capturedAt);
  await f.advance(121_000);
  assert.equal(f.notes.length, 1);
  f.children[0].data(`\x1b[2J\x1b[H${CODEX_LIMIT}\r\n  gpt-6-astra high · 12:03 PM\r\n`);
  await f.advance(10_000);
  assert.equal(f.host.readBot("bot-1").panes[0].changedAt, limited.capturedAt);
  f.children[0].data("\x1b[2J\x1b[H• Editing src/app.ts\r\n");
  await f.advance(10_000);
  const moved = f.host.readBot("bot-1");
  assert.equal(moved.panes[0].changedAt, moved.capturedAt);
  assert.equal(moved.capturedAt - limited.capturedAt, 141_000);
  assert.equal(f.notes.length, 1);
});

test("a bot input into a limit pause keeps its last screen change and still restarts the stall clock", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
  const send = (text) => f.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text });
  f.children[0].data(claudeAutoLimit());
  await f.settle();
  const limited = f.host.readBot("bot-1");
  assert.equal(limited.panes[0].changedAt, limited.capturedAt);
  await f.advance(120_000);
  assert.equal(f.notes.length, 1);
  send("continue\r");
  await f.advance(10_000);
  assert.equal(f.host.readBot("bot-1").panes[0].changedAt, limited.capturedAt);
  f.children[0].data("\x1b[2J\x1b[H● Editing src/app.ts\r\n");
  await f.advance(10_000);
  const moved = f.host.readBot("bot-1");
  assert.equal(moved.panes[0].changedAt, moved.capturedAt);
  await f.advance(60_000);
  send("go on\r");
  await f.advance(120_000 - 1);
  assert.equal(f.host.readBot("bot-1").panes[0].changedAt, moved.capturedAt);
  assert.equal(f.notes.length, 1);
  await f.advance(1);
  assert.equal(f.notes.length, 2);
  assert.match(f.notes[1].text, /^STALLED: /);
});

test("a turn resumed under an old limit box moves its screen and later stalls as STALLED", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
  f.children[0].data(claudeAutoLimit());
  await f.settle();
  await f.advance(120_000);
  assert.equal(f.notes.length, 1);
  f.children[0].data(`● Editing src/app.ts\r\n${"─".repeat(120)}\r\n> \r\n${"─".repeat(120)}\r\n  ⏵⏵ bypass permissions on (shift+tab to cycle)\r\n`);
  await f.advance(10_000);
  const moved = f.host.readBot("bot-1");
  assert.equal(moved.panes[0].changedAt, moved.capturedAt);
  await f.advance(120_000);
  assert.equal(f.notes.length, 2);
  assert.match(f.notes[1].text, /^STALLED: /);
});

test("a worker whose screen keeps changing sends no stall note", async () => {
  const f = stallFixture();
  await f.host.openForBot("bot-1", { label: "W", command: "$env:ORBIT_PANE=$null; & 'C:\\Tools\\claude.cmd' --model claude-sonnet-5-5 'go'" });
  for (let second = 0; second < 600; second += 10) {
    f.children[0].data(`\r✻ Running… (${second}s · esc to interrupt)`);
    await f.settle();
    await f.advance(10_000);
  }
  assert.equal(f.notes.length, 0);
});

test("script panes and engine names inside other commands never send a stall note", async () => {
  const f = stallFixture();
  await f.host.openForBot("bot-1", { label: "VERIFY", command: "pnpm exec vitest run src/claude-launch.test.ts" });
  await f.host.openForBot("bot-1", { label: "LOG", command: "git log --oneline | Select-String codex" });
  f.children[0].data("Tests 12 passed\r\n");
  f.children[1].data("abc1234 fix codex\r\n");
  await f.settle();
  await f.advance(600_000);
  assert.equal(f.notes.length, 0);
});

test("a report or a hook note as the screen settles holds the stall note until the next stop", async () => {
  const f = stallFixture();
  const pane = await f.host.openForBot("bot-1", { label: "W", command: "claude --model claude-opus-5-5 'go'" });
  f.children[0].data("● DONE\r\n");
  await f.settle();
  f.host.attendBot("bot-1", pane.sessionId, "report");
  await f.advance(600_000);
  assert.equal(f.notes.length, 0);
  f.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: "Read follow-up.md and do it.\r" });
  f.children[0].data("● Which branch should I use?\r\n");
  await f.settle();
  f.host.attendBot("bot-1", pane.sessionId, "auto");
  await f.advance(600_000);
  assert.equal(f.notes.length, 0);
  f.children[0].data("● API Error: 529 overloaded\r\n");
  await f.settle();
  await f.advance(121_000);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].text, /API Error: 529 overloaded$/);
});

test("a hook note from before the teacher's answer does not hold the next task's stall note", async () => {
  const f = stallFixture();
  const pane = await f.host.openForBot("bot-1", { label: "W", command: "claude --model claude-opus-5-5 'go'" });
  f.children[0].data("Do you want to proceed with this command?\r\n❯ 1. Yes\r\n  2. No\r\n");
  await f.settle();
  f.host.attendBot("bot-1", pane.sessionId);
  await f.advance(10_000);
  f.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: "1\r" });
  f.children[0].data("\x1b[2J\x1b[H● Bash(pnpm build)\r\n  ⎿  Running…\r\n");
  await f.settle();
  await f.advance(121_000);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].text, /Running…$/);
});

test("a stall note that fails to post goes out on a later check", async () => {
  const f = stallFixture({ failures: 2 });
  await f.host.openForBot("bot-1", { label: "W", command: "codex --model gpt-6-astra 'go'" });
  f.children[0].data("■ You've hit your usage limit. Try again at 10:14 PM.\r\n");
  await f.settle();
  await f.advance(121_000);
  await f.advance(61_000);
  assert.equal(f.notes.length, 0);
  await f.advance(61_000);
  assert.equal(f.notes.length, 1);
  await f.advance(600_000);
  assert.equal(f.notes.length, 1);
});

test("a prompt redrawn after a resize does not send a stall note after its waiting note", async () => {
  const f = stallFixture();
  const pane = await f.host.openForBot("bot-1", { label: "W", command: "claude --model claude-opus-5-5 'go'" });
  f.children[0].data("Do you want to proceed with this command?\r\n❯ 1. Yes\r\n  2. No\r\n");
  await f.settle();
  f.host.attendBot("bot-1", pane.sessionId);
  await f.advance(40_000);
  f.host.resize(f.event, pane.sessionId, 40, 24);
  f.children[0].data("\x1b[2J\x1b[HDo you want to proceed with\r\nthis command?\r\n❯ 1. Yes\r\n  2. No\r\n");
  await f.settle();
  await f.advance(600_000);
  assert.equal(f.notes.length, 0);
});

test("opening the panel attaches to the pre-started main shell instead of spawning a second", async () => {
  const f = fixture();
  assert.equal(await f.host.prestart(f.event, { botId: "bot-1", cols: 100, rows: 30, projectCwd: null }), true);
  assert.equal(f.children.length, 1);
  assert.deepEqual([f.children[0].options.cols, f.children[0].options.rows], [100, 30]);
  f.children[0].data("PS> ");
  const shown = await f.host.open(f.event, { ...f.input, projectCwd: null });
  assert.equal(f.children.length, 1);
  assert.equal(shown.output, "PS> ");
  f.host.resize(f.event, shown.id, 80, 24);
  assert.deepEqual(f.children[0].sizes, [[80, 24]]);
});

test("an open during a pre-start joins it and claims the shell", async () => {
  const f = fixture({ prestartIdleMs: 20 });
  const [started, shown] = await Promise.all([f.host.prestart(f.event, { botId: "bot-1", cols: 100, rows: 30 }), f.host.open(f.event, f.input)]);
  assert.equal(started, true);
  assert.equal(f.children.length, 1);
  await wait(40);
  assert.equal(f.children[0].killed, false);
  assert.equal(f.host.readBot("bot-1").sessionId, shown.id);
});

test("pre-start skips a bot that already has a main shell, live or exited", async () => {
  const f = fixture();
  await f.host.open(f.event, f.input);
  assert.equal(await f.host.prestart(f.event, { botId: "bot-1", cols: 80, rows: 24 }), false);
  f.children[0].exit({ exitCode: 0 });
  assert.equal(await f.host.prestart(f.event, { botId: "bot-1", cols: 80, rows: 24 }), false);
  assert.equal(f.children.length, 1);
});

test("keeps at most three never-shown pre-starts, retiring the oldest", async () => {
  let clock = 0;
  const f = fixture({ now: () => clock });
  for (const botId of ["bot-1", "bot-2", "bot-3"]) {
    clock += 1;
    await f.host.prestart(f.event, { botId, cols: 80, rows: 24 });
  }
  await f.host.open(f.event, { ...f.input, botId: "bot-2" });
  clock += 1;
  await f.host.prestart(f.event, { botId: "bot-4", cols: 80, rows: 24 });
  assert.deepEqual(f.children.map((child) => child.killed), [false, false, false, false]);
  clock += 1;
  await f.host.prestart(f.event, { botId: "bot-5", cols: 80, rows: 24 });
  assert.deepEqual(f.children.map((child) => child.killed), [true, false, false, false, false]);
  assert.equal(f.host.readBot("bot-1").state, "no-terminal");
  assert.equal(f.host.readBot("bot-2").state, undefined);
});

test("retires a pre-started shell nobody showed in time", async () => {
  const f = fixture({ prestartIdleMs: 20 });
  await f.host.prestart(f.event, { botId: "bot-1", cols: 80, rows: 24 });
  await f.host.prestart(f.event, { botId: "bot-2", cols: 80, rows: 24 });
  await f.host.open(f.event, { ...f.input, botId: "bot-2" });
  await wait(40);
  assert.deepEqual(f.children.map((child) => child.killed), [true, false]);
  assert.equal(f.host.readBot("bot-1").state, "no-terminal");
});

test("keeps the newest pre-started shell past the idle drop while its chat stays on screen", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const f = fixture({ now: () => Date.now() });
  await f.host.prestart(f.event, { botId: "bot-1", cols: 80, rows: 24 });
  f.children[0].data("PS> ");
  t.mock.timers.tick(11 * 60_000);
  assert.equal(f.children[0].killed, false);
  const shown = await f.host.open(f.event, f.input);
  assert.equal(f.children.length, 1);
  assert.equal(shown.output, "PS> ");
  assert.equal(shown.start, "held");
});

test("a newer pre-start lets the kept shell go once it is past the idle drop", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const f = fixture({ now: () => Date.now() });
  await f.host.prestart(f.event, { botId: "bot-1", cols: 80, rows: 24 });
  t.mock.timers.tick(11 * 60_000);
  await f.host.prestart(f.event, { botId: "bot-2", cols: 80, rows: 24 });
  assert.deepEqual(f.children.map((child) => child.killed), [true, false]);
  assert.equal(f.host.readBot("bot-1").state, "no-terminal");
});

test("a repeat pre-start restarts the idle drop of a never-shown shell", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const f = fixture({ now: () => Date.now() });
  await f.host.prestart(f.event, { botId: "bot-1", cols: 80, rows: 24 });
  t.mock.timers.tick(6 * 60_000);
  assert.equal(await f.host.prestart(f.event, { botId: "bot-1", cols: 80, rows: 24 }), false);
  await f.host.prestart(f.event, { botId: "bot-2", cols: 80, rows: 24 });
  t.mock.timers.tick(5 * 60_000);
  assert.deepEqual(f.children.map((child) => child.killed), [false, false]);
  t.mock.timers.tick(5 * 60_000);
  assert.deepEqual(f.children.map((child) => child.killed), [true, false]);
});

test("a repeat pre-start leaves a shown shell alone", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const f = fixture({ now: () => Date.now() });
  await f.host.open(f.event, f.input);
  assert.equal(await f.host.prestart(f.event, { botId: "bot-1", cols: 80, rows: 24 }), false);
  await f.host.prestart(f.event, { botId: "bot-2", cols: 80, rows: 24 });
  t.mock.timers.tick(11 * 60_000);
  assert.equal(f.children[0].killed, false);
  assert.equal((await f.host.open(f.event, f.input)).start, "reopen");
});

test("an open says whether it started a shell or joined a pre-start", async () => {
  const f = fixture();
  assert.equal((await f.host.open(f.event, f.input)).start, "cold");
  const [, joined] = await Promise.all([f.host.prestart(f.event, { botId: "bot-2", cols: 80, rows: 24 }), f.host.open(f.event, { ...f.input, botId: "bot-2" })]);
  assert.equal(joined.start, "starting");
});

test("a never-shown pre-start raises no alert and a panel unmount cannot cancel it", async () => {
  let releaseFolder;
  const folder = new Promise((resolve) => { releaseFolder = resolve; });
  const f = fixture({ resolveCwd: async () => { await folder; return os.tmpdir(); } });
  const starting = f.host.prestart(f.event, { botId: "bot-1", cols: 80, rows: 24 });
  assert.equal(f.host.cancelOpen(f.event, "bot-1"), false);
  releaseFolder();
  assert.equal(await starting, true);
  f.children[0].data("\x07");
  f.children[0].exit({ exitCode: 1 });
  assert.equal(f.events.some(([channel]) => channel === "terminal:attention"), false);
});

test("pre-start validates its caller and input", async () => {
  const f = fixture();
  await assert.rejects(f.host.prestart({ ...f.event, sender: {} }, { botId: "bot-1", cols: 80, rows: 24 }), /Untrusted/);
  await assert.rejects(f.host.prestart(f.event, { botId: "../x", cols: 80, rows: 24 }), /Invalid bot/);
  await assert.rejects(f.host.prestart(f.event, { botId: "bot-1", cols: 0, rows: 24 }), /Invalid terminal dimensions/);
  assert.equal(f.children.length, 0);
});

test("pre-start never spawns when the folder needs a pick", async () => {
  const f = fixture({ resolveCwd: async () => ({ needsFolder: true }) });
  assert.equal(await f.host.prestart(f.event, { botId: "bot-1", cols: 80, rows: 24 }), false);
  assert.equal(f.children.length, 0);
});

test("a remote open starts the same main shell the host panel attaches to", async () => {
  let owner;
  const f = fixture({ owner: () => owner, prestartIdleMs: 20 });
  owner = f.owner;
  const started = await f.host.openMainForBot("bot-1");
  assert.equal(f.host.readBot("bot-1").sessionId, started.sessionId);
  assert.equal(f.host.readBot("bot-1").panes[0].main, true);
  const shown = await f.host.open(f.event, f.input);
  assert.equal(shown.id, started.sessionId);
  assert.equal(f.children.length, 1);
  assert.equal((await f.host.openMainForBot("bot-1")).sessionId, started.sessionId);
  await wait(40);
  assert.equal(f.children[0].killed, false);
});

test("a remote open attaches to a pre-started shell and keeps it", async () => {
  let owner;
  const f = fixture({ owner: () => owner, prestartIdleMs: 20 });
  owner = f.owner;
  await f.host.prestart(f.event, { botId: "bot-1", cols: 80, rows: 24 });
  await f.host.openMainForBot("bot-1");
  await wait(40);
  assert.equal(f.children.length, 1);
  assert.equal(f.children[0].killed, false);
});

test("a remote open refuses a bad bot, a folder pick or a missing window", async () => {
  let owner = null;
  const f = fixture({ owner: () => owner, resolveCwd: async () => ({ needsFolder: true }) });
  await assert.rejects(f.host.openMainForBot("bot-1"), /not available/);
  owner = f.owner;
  await assert.rejects(f.host.openMainForBot("../x"), /Invalid bot/);
  await assert.rejects(f.host.openMainForBot("bot-1"), /folder is unavailable/);
  assert.equal(f.children.length, 0);
});

const contextScreen = (footer) => `\x1b[2J\x1b[H✻ Worked for 54m 33s · done 12:11 AM\r\n${"─".repeat(40)}\r\n> \r\n${"─".repeat(40)}\r\n${footer}\r\n`;
const contextNotes = (f) => f.notes.map((note) => note.text).filter((text) => text.startsWith("CONTEXT:"));
const NO_SAVE = "It could not get the save line; terminal_read the pane.";
const SAVE_LINE = "Context is getting full. Update your progress file now (done, in flight, left), then continue.";
const busyScreen = (footer, typed = "") => `\x1b[2J\x1b[H✻ Working… (5s · esc to interrupt)\r\n${"─".repeat(40)}\r\n> ${typed}\r\n${"─".repeat(40)}\r\n${footer}\r\n${typed ? `\x1b[${3 + Math.floor((typed.length + 2) / 120)};${(typed.length + 2) % 120 + 1}H` : ""}`;
const idleSaveScreen = (footer, typed = SAVE_LINE) => busyScreen(footer, typed).replace("✻ Working… (5s · esc to interrupt)", "✻ Worked for 5s");

for (const [name, engine, footer, context] of [
  ["Claude near its 500k compact window", "claude", "  ⏵⏵ bypass permissions on · 3% until auto-compact", { left: 3 }],
  ["Claude near a 300k compact window", "claude", "  ⏵⏵ bypass permissions on · 7% until auto-compact", { left: 7 }],
  ["Claude worker status line", "claude", "  ▰▱▱▱▱ 20% │ ↑241.2k\r\n  ctx 241k/300k\r\n  ⏵⏵ bypass permissions on · 5% until auto-compact", { tokens: 241_000, window: 300_000, left: 20 }],
  ["Claude with compaction off", "claude","  Context low (8% remaining) · Run /compact to compact & continue", { left: 8 }],
  ["Claude below its warning, custom status line", "claude", "  ▰▰▰▱▱ 59% │ ↑409.3k ↓444 │ 5h: ▱▱▱▱▱ 0% (1h47m)\r\n  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents", undefined],
  ["Codex footer", "codex", "  100% context left · ? for shortcuts", { left: 100 }],
  ["Codex status line", "codex", "  gpt-6 high · Context 45% left · ~/work", { left: 45 }],
  ["Grok", "grok", "  grok-4.5 · 32K / 256K", { tokens: 32_000, left: 88 }],
  ["Grok's numbers on a Codex screen", "codex", "  grok-4.5 · 32K / 256K", undefined],
  ["Muse", "muse", "  muse-2 · ready", undefined],
]) {
  test(`the pane list carries the context the screen shows: ${name}`, async (t) => {
    const f = stallFixture();
    t.after(() => f.host.dispose());
    await f.host.openMainForBot("bot-1");
    await f.host.openForBot("bot-1", { label: "W", command: `${engine} go` });
    f.children[0].data(contextScreen("  10% context left"));
    f.children[1].data(contextScreen(footer));
    const panes = f.host.readBot("bot-1").panes;
    assert.equal("context" in panes[0], false);
    assert.deepEqual(panes[1].context, context);
  });
}

test("a CONTEXT note goes once per crossing and again after a compaction", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "PIXEL | gpt-6 | high", command: "codex go" });
  for (const left of [60, 51]) {
    f.children[0].data(contextScreen(`  ${left}% context left · ? for shortcuts`));
    await f.advance(10_000);
  }
  assert.deepEqual(contextNotes(f), []);
  f.children[0].data(contextScreen("  45% context left · ? for shortcuts"));
  await f.advance(10_000);
  assert.deepEqual(contextNotes(f), [`CONTEXT: PIXEL is at 55% of its window. ${NO_SAVE}`]);
  assert.equal(f.notes.at(-1).scope.pane, pane.sessionId);
  for (const left of [30, 12]) {
    f.children[0].data(contextScreen(`  ${left}% context left · ? for shortcuts`));
    await f.advance(10_000);
  }
  assert.equal(contextNotes(f).length, 1);
  f.children[0].data(contextScreen("  95% context left · ? for shortcuts"));
  await f.advance(10_000);
  f.children[0].data(contextScreen("  48% context left · ? for shortcuts"));
  await f.advance(10_000);
  await f.advance(10_000);
  assert.deepEqual(contextNotes(f).slice(1), [`CONTEXT: PIXEL is at 52% of its window. ${NO_SAVE}`]);
  assert.equal(f.children[0].writes.join(""), "codex go\r");
});

test("a Grok CONTEXT note goes at 200k tokens, not at half its window", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "GROKKER | grok-4.5 | high", command: "grok go" });
  f.children[0].data(contextScreen("  grok-4.5 · 199K / 256K"));
  await f.advance(10_000);
  assert.deepEqual(contextNotes(f), []);
  f.children[0].data(contextScreen("  grok-4.5 · 213K / 256K"));
  await f.advance(10_000);
  assert.deepEqual(contextNotes(f), [`CONTEXT: GROKKER is at 213k context (83% of its window). ${NO_SAVE}`]);
});

for (const output of ["213K / 256K", "Downloaded 213K / 256K", "Example: grok-4.5 · 213K / 256K"]) {
  test(`a Grok CONTEXT note ignores ordinary output: ${output}`, async (t) => {
    const f = stallFixture();
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { label: "GROKKER", command: "grok go" });
    f.children[0].data(contextScreen(`  ${output}`));
    await f.advance(10_000);
    assert.deepEqual(contextNotes(f), []);
    assert.equal("context" in f.host.readBot("bot-1").panes[0], false);
  });
}

test("a Claude CONTEXT note waits for its own footer and stays once when it clears", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "SHOP | claude-opus-5-5 | high", command: "claude go" });
  f.children[0].data(contextScreen("  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents"));
  await f.advance(10_000);
  assert.deepEqual(contextNotes(f), []);
  f.children[0].data(contextScreen("  ⏵⏵ bypass permissions on · 7% until auto-compact"));
  await f.advance(10_000);
  assert.deepEqual(contextNotes(f), [`CONTEXT: SHOP is at 93% of its window. ${NO_SAVE}`]);
  f.children[0].data(contextScreen("  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents"));
  await f.advance(10_000);
  f.children[0].data(contextScreen("  ⏵⏵ bypass permissions on · 6% until auto-compact"));
  await f.advance(10_000);
  assert.equal(contextNotes(f).length, 1);
});

test("a Claude CONTEXT note re-arms after a compact signal", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "SHOP", command: "claude go" });
  const signal = path.join(os.tmpdir(), `orbit-compact-${pane.sessionId}`);
  t.after(() => fs.rmSync(signal, { force: true }));
  f.children[0].data(contextScreen("  ⏵⏵ bypass permissions on · 7% until auto-compact"));
  await f.advance(10_000);
  assert.deepEqual(contextNotes(f), [`CONTEXT: SHOP is at 93% of its window. ${NO_SAVE}`]);
  fs.writeFileSync(signal, "");
  f.children[0].data(contextScreen("  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents"));
  await f.advance(10_000);
  assert.equal(contextNotes(f).length, 1);
  f.children[0].data(contextScreen("  ⏵⏵ bypass permissions on · 6% until auto-compact"));
  await f.advance(10_000);
  await f.advance(10_000);
  assert.deepEqual(contextNotes(f).slice(1), [`CONTEXT: SHOP is at 94% of its window. ${NO_SAVE}`]);
  assert.equal(f.children[0].options.env.ORBIT_COMPACT_SIGNAL, signal);
  assert.equal(fs.existsSync(signal), false);
});

test("a Claude CONTEXT note waits for the low footer to clear after a compact signal", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "SHOP", command: "claude go" });
  const signal = path.join(os.tmpdir(), `orbit-compact-${pane.sessionId}`);
  t.after(() => fs.rmSync(signal, { force: true }));
  f.children[0].data(contextScreen("  ⏵⏵ bypass permissions on · 7% until auto-compact"));
  await f.advance(10_000);
  assert.equal(contextNotes(f).length, 1);
  fs.writeFileSync(signal, "");
  await f.advance(10_000);
  await f.advance(10_000);
  f.children[0].data("\x1b[HReinjecting the card\r\n");
  await f.advance(10_000);
  assert.equal(contextNotes(f).length, 1);
  f.children[0].data(contextScreen("  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents"));
  await f.advance(10_000);
  f.children[0].data(contextScreen("  ⏵⏵ bypass permissions on · 6% until auto-compact"));
  await f.advance(10_000);
  await f.advance(10_000);
  assert.deepEqual(contextNotes(f), [
    `CONTEXT: SHOP is at 93% of its window. ${NO_SAVE}`,
    `CONTEXT: SHOP is at 94% of its window. ${NO_SAVE}`,
  ]);
});

test("a fresh worker command gets its own CONTEXT note in the same pane", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "SHOP", command: "claude go" });
  f.children[0].data(contextScreen("  ⏵⏵ bypass permissions on · 7% until auto-compact"));
  await f.advance(10_000);
  f.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: "continue\r" });
  await f.advance(10_000);
  assert.equal(contextNotes(f).length, 1);
  f.children[0].data(finishedMark(pane));
  f.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: "claude next\r" });
  f.children[0].data(contextScreen("  ⏵⏵ bypass permissions on · 6% until auto-compact"));
  await f.advance(10_000);
  await f.advance(10_000);
  assert.deepEqual(contextNotes(f), [
    `CONTEXT: SHOP is at 93% of its window. ${NO_SAVE}`,
    `CONTEXT: SHOP is at 94% of its window. ${NO_SAVE}`,
  ]);
  assert.equal(f.children.length, 1);
});

test("a Claude CONTEXT note waits for 80% of its compact window", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "SHOP", command: "claude go" });
  f.children[0].data(contextScreen("  ctx 210k/300k"));
  await f.advance(10_000);
  assert.deepEqual(contextNotes(f), []);
  f.children[0].data(contextScreen("  ctx 240k/300k"));
  await f.advance(10_000);
  assert.deepEqual(contextNotes(f), [`CONTEXT: SHOP is at 240k of 300k. ${NO_SAVE}`]);
});

test("a busy worker gets the save line once per compaction cycle and the chief no note", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "SHOP", command: "claude go" });
  f.children[0].data(busyScreen("  ctx 245k/300k"));
  await f.advance(10_000);
  assert.deepEqual(f.children[0].writes.slice(1), [SAVE_LINE]);
  f.children[0].data(busyScreen("  ctx 246k/300k", SAVE_LINE));
  await f.advance(10_000);
  await f.advance(10_000);
  f.children[0].data(busyScreen("  ctx 262k/300k"));
  await f.advance(10_000);
  assert.deepEqual(f.children[0].writes.slice(1), [SAVE_LINE, "\r"]);
  f.children[0].data(busyScreen("  ctx 31k/300k"));
  await f.advance(10_000);
  f.children[0].data(busyScreen("  ctx 250k/300k"));
  await f.advance(10_000);
  assert.deepEqual(f.children[0].writes.slice(1), [SAVE_LINE, "\r", SAVE_LINE]);
  assert.deepEqual(contextNotes(f), []);
});

// Recorded from Claude Code 2.1.309 busy at 120x30, ctx raised to 245k; its live prompt is ">" plus a no-break space.
const CLAUDE_BUSY = "\x1b]0;claude\x1b\\\x1b7\x1b[r\x1b8\x1b[?25h\x1b[?25l\x1b[?2004h\x1b[?2031h\x1b[?1004h\x1b[?9001l\x1b[?9001h\x1b[>0q\x1b[?u\x1b]7501;?\x07\x1b[c\x1b[>4m\x1b[<u\x1b[?1004l\x1b[?1004h\x1b[?2031l\x1b[?2004l\x1b[?2004h\x1b[?2031h\x1b[?1004h\x1b[?9001l\x1b[?9001h\x1b]0;✳ Claude Code\x1b\\\x1b[91m ▐\x1b[40m▛███▛█\x1b[12G\x1b[39m\x1b[49m\x1b[1mClaude\x1b[19GCode\x1b[24G\x1b[22m\x1b[37m\x1b[2mv2.1.309\x1b[22m\x1b[39m\r\n\x1b[91m▝▜\x1b[40m█████\x1b[49m█▀\x1b[12G\x1b[37m\x1b[2mHaiku\x1b[18G5.5\x1b[22G·\x1b[24GClaude\x1b[31GMax\x1b[22m\x1b[39m\r\n\x1b[91m ▝▝\x1b[7G▝▝\x1b[12G\x1b[37m\x1b[2m~\\AppData\\Local\\Temp\\wink-SAVE-LINE\\probe\x1b[22m\x1b[39m\r\n\r\n\r\n\x1b[100m\x1b[37m> \x1b[97mUse the Write tool once to create notes.txt with 1000 lines. Line N reads: line N of 1000, the quick brown fox jumps \x1b[39m \x1b[49m\r\n\x1b[100m  \x1b[97mover the lazy dog. Write every line out in full, no code or scripts. Then reply DONE.\x1b[39m                                 \x1b[49m\r\n\r\n\x1b[91m✢\x1b[3GBoondoggling…\x1b[39m\r\n\r\n\x1b[37m────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────\x1b[39m\r\n>\u00a0\r\n\x1b[37m────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────\x1b[39m\r\n\x1b[3G\x1b[91m⏵⏵\x1b[6Gbypass\x1b[13Gpermissions\x1b[25Gon\x1b[37m\x1b[2m (shift+tab\x1b[39Gto\x1b[42Gcycle)\x1b[49G·\x1b[51G←\x1b[53Gfor\x1b[57Gagents\x1b[101G◐\x1b[103Gmedium\x1b[110G·\x1b[112G/effort\x1b[22m\x1b[39m\r\n\x1b[104G\x1b[93m/rc\x1b[108Gconnecting…\x1b[39m\r\n\x1b[2C\x1b[4A\x1b[?25h\x1b]0;◐ Claude Code\x1b\\\x1b[?25l\x1b[2D\x1b[4B\r\x1b[7A\x1b[91m*\x1b[17G\x1b[37m\x1b[2m(running SessionStart hooks… 0/4 · 0s)\r\x1b[3B>\u00a0\x1b[22m\x1b[39m\r\n\n\n\n\x1b[2C\x1b[4A\x1b[?25h\x1b[>0q\x1b[?u\x1b]7501;?\x07\x1b[c\x1b[?25l\x1b[2D\x1b[4B\r\x1b[7A\x1b[91m✽\x1b[46G\x1b[37m\x1b[2m1\x1b[22m\x1b[39m\r\n\n\n\n\n\n\n\x1b[2C\x1b[4A\x1b[?25h\x1b[?25l\x1b[2D\x1b[4B\r\x1b[16C\x1b[7A\x1b[K\r\n\n\n\n\n\n\n\x1b[2C\x1b[4A\x1b[?25h\x1b[?25l\x1b[2D\x1b[4B\r\x1b[7A\x1b[91m✻\x1b[39m\r\n\n\n\n\n\n\n\x1b[2C\x1b[4A\x1b[?25h\x1b[?25l\x1b[2D\x1b[4B\r\x1b[7A\x1b[91m✶\x1b[39m\r\n\n\n\n\n\n\n\x1b[2C\x1b[4A\x1b[?25h\x1b[?25l\x1b[2D\x1b[4B\r\x1b[2C\x1b[2A\x1b[36m◆ Haiku 5.5\x1b[37m\x1b[2m │ probe\x1b[22m\x1b[39m                                         \r\x1b[2C\x1b[1B\x1b[32m▰▰▰▰▰\x1b[37m\x1b[2m 100% │ 5h: \x1b[22m\x1b[32m▰▰▰▰▱\x1b[37m\x1b[2m \x1b[22m\x1b[32m80%\x1b[37m\x1b[2m (48m) │ 7d: \x1b[22m\x1b[32m▰▰▰▰▱\x1b[37m\x1b[2m \x1b[22m\x1b[32m89%\x1b[37m\x1b[2m (6d5h) │ 1s\x1b[22m\x1b[39m\r\n\x1b[3G\x1b[37m\x1b[2mctx\x1b[7G245k/300k\x1b[22m\x1b[39m\r\n\x1b[3G\x1b[91m⏵⏵\x1b[6Gbypass\x1b[13Gpermissions\x1b[25Gon\x1b[37m\x1b[2m (shift+tab\x1b[39Gto\x1b[42Gcycle)\x1b[49G·\x1b[51G←\x1b[53Gfor\x1b[57Gagents\x1b[22m\x1b[39m\r\n\x1b[2C\x1b[6A\x1b[?25h\x1b[?25l\x1b[2D\x1b[6B\r\x1b[9A\x1b[91m*\r\x1b[103C\x1b[6B\x1b[39m            \x1b[92m/rc\x1b[39m\r\n\n\n\x1b[2C\x1b[6A\x1b[?25h\x1b]0;◑ Claude Code\x1b\\\x1b[?25l\x1b[2D\x1b[6B\r\x1b[9A\x1b[91m✢\x1b[39m\r\n\n\n\n\n\n\n\n\n\x1b[2C\x1b[6A\x1b[?25h\x1b]0;◑ Notes.txt file creation\x1b\\\x1b[?25l\x1b[2D\x1b[6B\r\x1b[9A\x1b[91m·\x1b[39m\r\n\n\n\n\n\n\n\n\n\x1b[2C\x1b[6A\x1b[?25h\x1b[?25l\x1b[2D\x1b[6B\r\x1b[14C\x1b[9A\x1b[93m…\x1b[39m\r\n\n\n\n\n\n\n\n\n\x1b[2C\x1b[6A\x1b[?25h\x1b[?25l\x1b[2D\x1b[6B\r\x1b[9A\x1b[91m✢\x1b[14G\x1b[93mg\x1b[39m\r\n\n\n\n\n\n\n\n\n\x1b[2C\x1b[6A\x1b[?25h\x1b[?25l\x1b[2D\x1b[6B\r\x1b[9A\x1b[91m*\x1b[13G\x1b[93mn\x1b[39m\r\n\n\n\n\n\n\n\n\n\x1b[2C\x1b[6A\x1b[?25h\x1b[?25l\x1b[2D\x1b[6B\r\x1b[9A\x1b[91m✶\x1b[39m\r\n\n\n\n\n\n\n\n\n\x1b[2C\x1b[6A\x1b[?25h\x1b]0;◐ Notes.txt file creation\x1b\\\x1b[?25l\x1b[2D\x1b[6B\r\x1b[9A\x1b[91m✻\x1b[12G\x1b[93mi\x1b[15G\x1b[91m…\x1b[39m\r\n\n\n\n\n\n\n\n\n\x1b[2C\x1b[6A\x1b[?25h\x1b[?25l\x1b[2D\x1b[6B\r\x1b[9A\x1b[91m✽\x1b[11G\x1b[93ml\x1b[14G\x1b[91mg\x1b[39m\r\n\n\n\n\n\n\n\n\n\x1b[2C\x1b[6A\x1b[?25h\x1b[?25l\x1b[2D\x1b[6B\r\x1b[2C\x1b[9A\x1b[91mManifes\x1b[93mtin\x1b[91mg… \x1b[37m\x1b[2m(2s · \x1b[22m\x1b[38;2;153;153;153mthinking\x1b[37m\x1b[2m)\x1b[22m\x1b[39m\r\n\n\n\n\n\n\n\n\n\x1b[2C\x1b[6A\x1b[?25h\x1b[?25l\x1b[2D\x1b[6B\r\x1b[8C\x1b[9A\x1b[93ms\x1b[12G\x1b[91mn\x1b[22G\x1b[38;2;169;169;169mthinking\x1b[39m\r\n\n\n\n\n\n\n\n\n\x1b[2C\x1b[6A\x1b[?25h\x1b[?25l\x1b[2D\x1b[6B\r\x1b[21C\x1b[9A\x1b[38;2;177;177;177mthinking\x1b[39m\r\n\n\n\n\n\n\n\n\n\x1b[2C\x1b[6A\x1b[?25h\x1b[?25l\x1b[2D\x1b[6B\r\x1b[9A\x1b[91m✻\x1b[8G\x1b[93me\x1b[11G\x1b[91mi\x1b[22G\x1b[38;2;181;181;181mthinking\x1b[39m\r\n\n\n\n\n\n\n\n\n\x1b[2C\x1b[6A\x1b[?25h\x1b[?25l\x1b[2D\x1b[6B\r\x1b[21C\x1b[9A\x1b[38;2;185;185;185mthinking\x1b[39m\r\n\n\n\n\n\n\n\n\n\x1b[2C\x1b[6A\x1b[?25h\x1b[?25l\x1b[2D\x1b[6B\r\x1b[9A\x1b[91m✶\x1b[7G\x1b[93mf\x1b[10G\x1b[91mt\x1b[39m\r\n\n\n\n\n\n\n\n\n\x1b[2C\x1b[6A\x1b[?25h\x1b[?25l\x1b[2D\x1b[6B\r\x1b[9A\x1b[91m*\x1b[17G\x1b[37m\x1b[2m3\x1b[22m\x1b[39m\r\n\n\n\n\n\n\n\n\n\x1b[2C\x1b[6A\x1b[?25h\x1b]0;◑ Notes.txt file creation\x1b\\\x1b[?25l\x1b[2D\x1b[6B\r\x1b[9A\x1b[91m✢\x1b[6G\x1b[93mi\x1b[9G\x1b[91ms\x1b[22G\x1b[38;2;181;181;181mthinking\x1b[39m\r\n\n\n\n\n\n\n\n\n\x1b[2C\x1b[6A\x1b[?25h\x1b[?25l\x1b[2D\x1b[6B\r\x1b[9A\x1b[91m·\x1b[5G\x1b[93mn\x1b[8G\x1b[91me\x1b[22G\x1b[38;2;177;177;177mthinking\x1b[39m\r\n\n\n\n\n\n\n\n\n\x1b[2C\x1b[6A\x1b[?25h\x1b[?25l\x1b[2D\x1b[6B\r\x1b[21C\x1b[9A\x1b[38;2;173;173;173mthinking\x1b[39m\r\n\n\n\n\n\n\n\n\n\x1b[2C\x1b[6A\x1b[?25h\x1b[?25l\x1b[2D\x1b[6B\r\x1b[3C\x1b[9A\x1b[93ma\x1b[7G\x1b[91mf\x1b[22G\x1b[38;2;169;169;169mthinking\x1b[39m\r\n\n\n\n\n\n\n\n\n\x1b[2C\x1b[6A\x1b[?25h\x1b[?25l\x1b[2D\x1b[6B\r\x1b[21C\x1b[9A\x1b[38;2;161;161;161mthinking\x1b[39m\r\n\n\n\n\n\n\n\n\n\x1b[2C\x1b[6A\x1b[?25h\x1b[?25l\x1b[2D\x1b[6B\r\x1b[9A\x1b[91m✢\x1b[3G\x1b[93mM\x1b[6G\x1b[91mi\x1b[22G\x1b[37m\x1b[2m↓\x1b[22m\x1b[39m \x1b[37m\x1b[2m25 tokens · \x1b[22m\x1b[38;2;157;157;157mthinking\x1b[37m\x1b[2m)\x1b[22m\x1b[39m\r\n\n\n\n\n\n\n\n\n\x1b[2C\x1b[6A\x1b[?25h\x1b[?25l\x1b[2D\x1b[6B\r\x1b[23C\x1b[9A\x1b[37m\x1b[2m50\x1b[36G\x1b[22m\x1b[38;2;153;153;153mthinking\x1b[39m\r\n\n\n\n\n\n\n\n\n\x1b[2C\x1b[6A\x1b[?25h";
const CLAUDE_SAVE_ECHO = "\x1b[?25l\x1b[2D\x1b[6B\r\x1b[2C\x1b[6AContext\x1b[11Gis\x1b[14Ggetting\x1b[22Gfull.\x1b[28GUpdate\x1b[35Gyour\x1b[40Gprogress\x1b[49Gfile\x1b[54Gnow\x1b[58G(done,\x1b[65Gin\x1b[68Gflight,\x1b[76Gleft),\x1b[83Gthen\x1b[88Gcontinue.\r\x1b[47C\x1b[5B\x1b[K\r\n\x1b[96C\x1b[6A\x1b[?25h";

test("a recorded busy Claude Code pane gets the save line and its Enter and the chief no note", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
  f.children[0].data(CLAUDE_BUSY);
  await f.advance(10_000);
  const paste = `\x1b[200~${SAVE_LINE}\x1b[201~`;
  assert.deepEqual(f.children[0].writes.slice(1), [paste]);
  f.children[0].data(CLAUDE_SAVE_ECHO);
  await f.advance(10_000);
  assert.deepEqual(f.children[0].writes.slice(1), [paste, "\r"]);
  assert.deepEqual(contextNotes(f), []);
});

for (const typed of [false, true]) {
  test(`Claude compacting on its own gets no CONTEXT note: save line typed ${typed}`, async (t) => {
    const f = stallFixture();
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
    if (typed) {
      f.children[0].data(busyScreen("ctx 245k/300k"));
      await f.advance(10_000);
    }
    for (const used of [246, 247, 248]) {
      f.children[0].data(busyScreen(`ctx ${used}k/300k`).replace("✻ Working… (5s", "* Compacting conversation… (30s"));
      await f.advance(10_000);
    }
    f.children[0].data(busyScreen("ctx 31k/300k"));
    await f.advance(10_000);
    assert.deepEqual(f.children[0].writes.slice(1), typed ? [SAVE_LINE] : []);
    assert.deepEqual(contextNotes(f), []);
  });
}

test("a save line left in the input after a compaction gets an Enter, not a second copy", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
  f.children[0].data(busyScreen("ctx 245k/300k"));
  await f.advance(10_000);
  f.children[0].data(busyScreen("ctx 246k/300k", SAVE_LINE));
  await f.advance(10_000);
  f.children[0].data(busyScreen("ctx 31k/300k", SAVE_LINE));
  await f.advance(10_000);
  f.children[0].data(busyScreen("ctx 250k/300k", SAVE_LINE));
  await f.advance(10_000);
  await f.advance(10_000);
  assert.deepEqual(f.children[0].writes.slice(1), [SAVE_LINE, "\r", "\r"]);
  assert.deepEqual(contextNotes(f), []);
});

for (const [engine, enter] of [["claude", "\r"], ["codex", "\x1b[1;2F\r"]]) {
  test(`${engine} submits a queued save line once when the pane goes idle`, async (t) => {
    const f = stallFixture({ shellIntegration: true });
    t.after(() => f.host.dispose());
    const footer = engine === "claude" ? "ctx 245k/300k" : "Context 40% left";
    await f.host.openForBot("bot-1", { label: "W", command: `${engine} go` });
    f.children[0].data(busyScreen(footer));
    await f.advance(10_000);
    f.children[0].data(idleSaveScreen(footer));
    await f.advance(10_000);
    assert.deepEqual(f.children[0].writes.slice(1), [SAVE_LINE, enter]);
    for (let tick = 0; tick < 3; tick += 1) {
      f.children[0].data(idleSaveScreen(footer));
      await f.advance(10_000);
    }
    assert.deepEqual(f.children[0].writes.slice(1), [SAVE_LINE, enter]);
    assert.deepEqual(contextNotes(f), []);
  });
}

test("a save line still queued after a busy Enter gets one idle Enter", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
  f.children[0].data(busyScreen("ctx 245k/300k"));
  await f.advance(10_000);
  f.children[0].data(busyScreen("ctx 245k/300k", SAVE_LINE));
  await f.advance(10_000);
  assert.deepEqual(f.children[0].writes.slice(1), [SAVE_LINE, "\r"]);
  f.children[0].data(idleSaveScreen("ctx 245k/300k"));
  await f.advance(10_000);
  await f.advance(10_000);
  assert.deepEqual(f.children[0].writes.slice(1), [SAVE_LINE, "\r", "\r"]);
  assert.deepEqual(contextNotes(f), []);
});

test("a refused save-line Enter leaves the context warning for the teacher", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
  const [child] = f.children;
  child.data(busyScreen("ctx 245k/300k"));
  await f.advance(10_000);
  child.data(idleSaveScreen("ctx 245k/300k"));
  child.write = async () => { throw new Error("refused"); };
  await f.advance(10_000);
  await f.advance(10_000);
  assert.deepEqual(contextNotes(f), [`CONTEXT: W is at 245k of 300k. ${NO_SAVE}`]);
});

test("an idle save-line Enter rechecks a menu that appears before the write", async (t) => {
  let clock = Date.UTC(2026, 9, 4);
  let onCheck = () => {};
  const f = stallFixture({ now: () => { onCheck(); return clock; } });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
  f.children[0].data(busyScreen("ctx 245k/300k"));
  clock += 10_000;
  await f.settle();
  f.children[0].data(idleSaveScreen("ctx 245k/300k"));
  onCheck = () => {
    onCheck = () => {};
    queueMicrotask(() => f.children[0].data(idleSaveScreen("❯ 1. Yes\r\n  2. No\r\nctx 245k/300k")));
  };
  clock += 10_000;
  await f.settle();
  assert.deepEqual(f.children[0].writes.slice(1), [SAVE_LINE]);
  clock += 10_000;
  await f.settle();
  assert.deepEqual(f.children[0].writes.slice(1), [SAVE_LINE]);
  assert.equal(contextNotes(f).length, 1);
  f.children[0].data(idleSaveScreen("ctx 245k/300k"));
  clock += 10_000;
  await f.settle();
  assert.deepEqual(f.children[0].writes.slice(1), [SAVE_LINE, "\r"]);
  assert.equal(contextNotes(f).length, 1);
});

for (const compact of [false, true]) {
  test(`a queued save line sends one acknowledged CONTEXT note per crossing: compact ${compact}`, async (t) => {
    const posted = [];
    const f = stallFixture({ notePane: async (mail, scope, text) => {
      if (!text.startsWith("CONTEXT:")) return;
      posted.push(text);
      f.host.attendBot(scope.bot, scope.pane, "note");
      throw new Error("response lost after delivery");
    } });
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
    for (let cycle = 0; cycle < (compact ? 2 : 1); cycle += 1) {
      if (cycle) {
        f.children[0].data(contextScreen("ctx 30k/300k"));
        await f.advance(10_000);
      }
      f.children[0].data(busyScreen("ctx 245k/300k"));
      await f.advance(10_000);
      await f.advance(10_000);
      for (const used of [246, 247, 248, 249, 250]) {
        f.children[0].data(busyScreen(`ctx ${used}k/300k`, SAVE_LINE));
        await f.advance(61_000);
      }
    }
    assert.equal(posted.length, compact ? 2 : 1);
    assert.deepEqual(f.children[0].writes.slice(1), compact ? [SAVE_LINE, SAVE_LINE] : [SAVE_LINE]);
  });
}

test("an undelivered CONTEXT note retries until it reaches the teacher", async (t) => {
  const f = stallFixture({ failures: 2 });
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
  f.children[0].data(contextScreen("ctx 245k/300k"));
  await f.advance(10_000);
  await f.advance(61_000);
  assert.deepEqual(contextNotes(f), []);
  await f.advance(61_000);
  assert.equal(contextNotes(f).length, 1);
  await f.advance(61_000);
  assert.equal(contextNotes(f).length, 1);
});

for (const [name, command, screen, note] of [
  ["an idle prompt", "claude go", contextScreen("  ctx 245k/300k"), "CONTEXT: W is at 245k of 300k."],
  ["a menu", "claude go", busyScreen("  ❯ 1. Yes\r\n    2. No\r\n  ctx 245k/300k"), "CONTEXT: W is at 245k of 300k."],
  ["a Grok pane", "grok go", busyScreen("  grok-4.5 · 213K / 256K"), "CONTEXT: W is at 213k context (83% of its window)."],
]) {
  test(`the save line stays out of ${name} and the chief gets the note`, async (t) => {
    const f = stallFixture();
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { label: "W", command });
    f.children[0].data(screen);
    await f.advance(10_000);
    await f.advance(10_000);
    assert.deepEqual(f.children[0].writes, [`${command}\r`]);
    assert.deepEqual(contextNotes(f), [`${note} ${NO_SAVE}`]);
  });
}

test("a save line that never shows gets no Enter and the chief gets the note", async (t) => {
  const f = trustFixture(t);
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "codex go" });
  f.children[0].data(busyScreen("  Context 40% left"));
  await f.advance(10_000);
  await f.advance(10_000);
  await f.advance(10_000);
  assert.deepEqual(f.children[0].writes, ["codex go\r", SAVE_LINE]);
  assert.deepEqual(contextNotes(f), [`CONTEXT: W is at 60% of its window. ${NO_SAVE}`]);
});

for (const [name, screen] of [
  ["menu-appears-before-enter", `> ${SAVE_LINE}\r\nAllow this command?\r\n❯ 1. Yes\r\n  2. No\r\nctx 245k/300k\r\n`],
  ["menu over the active input", busyScreen("❯ 1. Yes\r\n  2. No\r\nctx 245k/300k", SAVE_LINE)],
  ["permission prompt over the active input", busyScreen("Allow this command? (y/n)\r\nctx 245k/300k", SAVE_LINE)],
  ["save line in old output", `${SAVE_LINE}\r\n${busyScreen("ctx 245k/300k").replace(/\x1b\[2J\x1b\[H/, "")}\x1b[4;3H`],
  ["only the save-line suffix in input", busyScreen("ctx 245k/300k", SAVE_LINE.replace(/\s+/g, "").slice(-16))],
]) {
  test(`a delayed save-line Enter refuses ${name}`, async (t) => {
    const f = stallFixture();
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
    f.children[0].data(busyScreen("ctx 245k/300k"));
    await f.advance(10_000);
    assert.deepEqual(f.children[0].writes.slice(1), [SAVE_LINE]);
    f.children[0].data(`\x1b[2J\x1b[H${screen}`);
    await f.advance(10_000);
    await f.advance(10_000);
    assert.deepEqual(f.children[0].writes.slice(1), [SAVE_LINE]);
    assert.deepEqual(contextNotes(f), [`CONTEXT: W is at 245k of 300k. ${NO_SAVE}`]);
  });
}

test("the worker status line prints its tokens of the compact window after the user's own line", { skip: process.platform !== "win32", timeout: 30_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-status-line-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = await installOrbitMsg(path.join(dir, "bin"), "win32");
  const script = path.join(bin, "orbit-status.ps1");
  assert.equal(JSON.parse(fs.readFileSync(path.join(bin, "claude-worker.json"), "utf8")).statusLine.command,
    `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${script.replace(/\\/g, "/")}" 300000`);
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ statusLine: { type: "command", command: "cat" } }));
  const status = { model: { display_name: "Opus" }, context_window: { total_input_tokens: 241_234, context_window_size: 1_000_000, used_percentage: 24, remaining_percentage: 76 } };
  const out = await new Promise((resolve, reject) => {
    const child = execFile("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "300000"],
      { windowsHide: true, env: { ...process.env, CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_GIT_BASH_PATH: "" } },
      (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin.end(JSON.stringify(status));
  });
  const [user, ctx] = out.split("\n");
  assert.deepEqual(JSON.parse(user).context_window, { total_input_tokens: 241_234, context_window_size: 300_000, used_percentage: 80, remaining_percentage: 20 });
  assert.equal(ctx, "ctx 241k/300k");
});

test("the compact hook signals only a confirmed compact SessionStart",{ skip: process.platform !== "win32", timeout: 30_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-compact-signal-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = await installOrbitMsg(path.join(dir, "bin"), "win32");
  const signal = path.join(dir, "signal");
  for (const [part, hook] of [
    ["card", { hook_event_name: "SessionStart", source: "startup" }],
    ["card", { hook_event_name: "Stop", source: "compact" }],
    ["progress", { hook_event_name: "SessionStart", source: "compact" }],
    ["card", { hook_event_name: "SessionStart", source: "compact" }],
  ]) {
    await new Promise((resolve, reject) => {
      const child = execFile("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(bin, "orbit-compact.ps1"), part],
        { windowsHide: true, env: { ...process.env, ORBIT_COMPACT_SIGNAL: signal } },
        (error) => error ? reject(error) : resolve());
      child.stdin.end(JSON.stringify(hook));
    });
    assert.equal(fs.existsSync(signal), part === "card" && hook.hook_event_name === "SessionStart" && hook.source === "compact");
  }
});

test("a pane opened after Git is installed finds it without a restart; an open pane keeps its PATH", async (t) => {
  const programFiles = fs.mkdtempSync(path.join(os.tmpdir(), "wink-pane-path-"));
  fs.mkdirSync(path.join(programFiles, "PowerShell", "7"), { recursive: true });
  fs.writeFileSync(path.join(programFiles, "PowerShell", "7", "pwsh.exe"), "");
  t.after(() => fs.rmSync(programFiles, { recursive: true, force: true }));
  const f = fixture({ platform: "win32", env: { Path: "C:/fixture/bin", ProgramFiles: programFiles } });
  t.after(() => f.host.dispose());
  const git = path.join(programFiles, "Git", "cmd");
  await f.host.open(f.event, f.input);
  fs.mkdirSync(git, { recursive: true });
  await f.host.open(f.event, { ...f.input, botId: "bot-2" });
  const [before, after] = f.children.map((child) => child.options.env.Path.split(";"));
  assert.equal(before.includes(git), false);
  assert.equal(after[0], "C:/fixture/bin");
  assert.ok(after.includes(git));
});

describe("ConPTY start", () => {
  function winFixture(t) {
    const programFiles = fs.mkdtempSync(path.join(os.tmpdir(), "wink-conpty-pwsh-"));
    fs.mkdirSync(path.join(programFiles, "PowerShell", "7"), { recursive: true });
    fs.writeFileSync(path.join(programFiles, "PowerShell", "7", "pwsh.exe"), "");
    t.after(() => fs.rmSync(programFiles, { recursive: true, force: true }));
    const f = fixture({ platform: "win32", env: { ProgramFiles: programFiles } });
    t.after(() => f.host.dispose());
    return f;
  }

  test("answers the shell's startup device query before any panel is attached", async (t) => {
    const f = winFixture(t);
    await f.host.open(f.event, f.input);
    f.children[0].data("\x1b[1t");
    f.children[0].data("\x1b[c\x1b[?1004h\x1b[?9001h");
    assert.deepEqual(f.children[0].writes, ["\x1b[?1;2c"]);
  });

  test("answers a pre-started shell with no panel at all", async (t) => {
    const f = winFixture(t);
    assert.equal(await f.host.prestart(f.event, f.input), true);
    f.children[0].data("\x1b[c");
    assert.deepEqual(f.children[0].writes, ["\x1b[?1;2c"]);
  });

  test("answers a device query split across two chunks", async (t) => {
    const f = winFixture(t);
    await f.host.open(f.event, f.input);
    f.children[0].data("\x1b[");
    f.children[0].data("c\x1b[?1004h");
    assert.deepEqual(f.children[0].writes, ["\x1b[?1;2c"]);
  });

  test("leaves device queries after the prompt to the panel", async (t) => {
    const f = winFixture(t);
    await f.host.open(f.event, f.input);
    f.children[0].data("\x1b[c");
    f.children[0].data("PS C:\\> ");
    f.children[0].data("\x1b[c");
    assert.deepEqual(f.children[0].writes, ["\x1b[?1;2c"]);
    const late = winFixture(t);
    await late.host.open(late.event, late.input);
    late.children[0].data("PS C:\\> ");
    late.children[0].data("\x1b[c");
    assert.deepEqual(late.children[0].writes, []);
  });

  test("keeps the device query it answered from the panel, whole or split", async (t) => {
    const shown = (f) => f.events.filter(([channel]) => channel === "terminal:data").map(([, event]) => event.data).join("");
    const f = winFixture(t);
    await f.host.open(f.event, f.input);
    f.children[0].data("\x1b[1t");
    f.children[0].data("\x1b[c\x1b[?1004h");
    assert.equal(shown(f), "\x1b[1t\x1b[?1004h");
    const split = winFixture(t);
    await split.host.open(split.event, split.input);
    split.children[0].data("\x1b[1t\x1b[");
    split.children[0].data("c\x1b[?1004h");
    assert.equal(shown(split), "\x1b[1t\x1b[?1004h");
  });

  test("answers a replacement shell's device query sent before it is ready", async (t) => {
    const programFiles = fs.mkdtempSync(path.join(os.tmpdir(), "wink-conpty-pwsh-"));
    fs.mkdirSync(path.join(programFiles, "PowerShell", "7"), { recursive: true });
    fs.writeFileSync(path.join(programFiles, "PowerShell", "7", "pwsh.exe"), "");
    t.after(() => fs.rmSync(programFiles, { recursive: true, force: true }));
    const f = slowRespawnFixture({ platform: "win32", env: { ProgramFiles: programFiles } });
    t.after(() => f.host.dispose());
    const pane = await f.host.openForBot("bot-1", { label: "AGENT", command: "codex go" });
    f.children[0].exit({ exitCode: DLL_INIT_FAILED });
    await f.settle();
    f.children[1].data("\x1b[c");
    f.release();
    await f.settle();
    assert.deepEqual(f.children[1].writes, ["\x1b[?1;2c", "codex go\r"]);
    assert.equal(f.host.readBot("bot-1", { sessionId: pane.sessionId }).exited, false);
  });
});

describe("remote panes", () => {
  const GB = 1024 ** 3;
  const HOSTS = { work: { ssh: "work", root: "D:/wink-remote", account: "me@example.com", enabled: true }, far: { ssh: "far", root: "D:/wink-remote", account: "me@example.com", enabled: true }, dad: { ssh: "dad", root: "D:/wink-remote", account: "me@example.com", enabled: false } };

  function remoteFixture(t, { free = 8 * GB, signedIn, own, ...options } = {}) {
    const programFiles = fs.mkdtempSync(path.join(os.tmpdir(), "wink-remote-pwsh-"));
    fs.mkdirSync(path.join(programFiles, "PowerShell", "7"), { recursive: true });
    fs.writeFileSync(path.join(programFiles, "PowerShell", "7", "pwsh.exe"), "");
    t.after(() => fs.rmSync(programFiles, { recursive: true, force: true }));
    const probes = [];
    const remote = createRemoteHosts({ hosts: async () => HOSTS, owner: signedIn, own, ssh: async (host) => {
      probes.push(host.ssh);
      return JSON.stringify({ free, hash: "", account: "me@example.com", program: ["C:\\tools\\codex.exe"] });
    } });
    const f = stallFixture({ platform: "win32", env: { ProgramFiles: programFiles }, remote, ...options });
    t.after(() => f.host.dispose());
    return { ...f, probes };
  }
  const typedScript = (child) => Buffer.from(/-EncodedCommand (\S+)"/.exec(child.writes.find((text) => text.includes("ssh -t")))[1], "base64").toString("utf16le");
  const ticketOf = (child) => /'Bearer ([\w-]{32})'/.exec(typedScript(child))[1];

  test("types the ssh line without the card, keeps the grant in the pane env only and lists the host", async (t) => {
    const f = remoteFixture(t, { commandEcho: false });
    const pane = await f.host.openForBot("bot-1", { label: "far", host: "work", cwd: "D:\\wink-remote\\wt\\far", command: "claude --dangerously-skip-permissions 'Read card.md'" });
    const child = f.children[0];
    assert.equal(child.writes.length, 1);
    assert.match(child.writes[0], /^ssh -t .* work "powershell -NoProfile -EncodedCommand .*"\r$/);
    assert.match(child.options.env.ORBIT_MSG_AUTH, /^[0-9a-f]{8}\./);
    for (const kept of [child.options.env.ORBIT_MSG_AUTH, "card.md"]) assert.ok(!child.writes[0].includes(kept) && !typedScript(child).includes(kept));
    assert.equal(child.options.cwd, os.homedir());
    assert.deepEqual(f.probes, ["work"]);
    assert.equal(f.host.readBot("bot-1").panes.find((listed) => listed.sessionId === pane.sessionId).host, "work");
  });

  test("takes the engine from the bot's claude command, not the typed ssh line", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.UTC(2026, 9, 24) });
    const f = remoteFixture(t, { commandEcho: false, stallCheckMs: 10_000, now: () => Date.now() });
    await f.host.openForBot("bot-1", { host: "work", command: CLAUDE_TRUST_COMMAND });
    const child = f.children[0];
    child.data("\x1b[2J\x1b[H" + CLAUDE_FOLDER_TRUST);
    t.mock.timers.tick(500);
    await Promise.resolve();
    child.data("\x1b[2J\x1b[H" + CLAUDE_FOLDER_TRUST_YES.replaceAll("\n", "\r\n"));
    t.mock.timers.tick(500);
    await Promise.resolve();
    assert.deepEqual(child.writes.slice(1), ["\x1b[?1;2c", "\x1b[B", "\r"]);
  });

  test("needs only a shell's memory at home", async (t) => {
    const f = remoteFixture(t);
    await f.host.openForBot("bot-1", { host: "work", command: "claude" });
    const low = remoteFixture(t, { freeMemory: () => 300 * 1024 ** 2 });
    await assert.rejects(low.host.openForBot("bot-1", { command: "claude" }), /Not enough free memory for another terminal/);
    await low.host.openForBot("bot-1", { host: "work", command: "claude" });
  });

  test("gates a host on its free memory plus the panes still starting there", async (t) => {
    const f = remoteFixture(t, { free: 2.6 * GB });
    await f.host.openForBot("bot-1", { host: "work", command: "claude" });
    await assert.rejects(f.host.openForBot("bot-2", { host: "work", command: "claude" }), /Not enough free memory on work \(2\.6 GB free, 2\.7 GB needed\)/);
    await f.advance(60_000);
    await f.host.openForBot("bot-2", { host: "work", command: "claude" });
  });

  test("a bot opens 129 home panes, 65 on one host and more on another while memory allows", async (t) => {
    const f = remoteFixture(t, { free: 1000 * GB });
    for (let index = 0; index < 129; index += 1) await f.host.openForBot("bot-1", { command: "claude" });
    for (let index = 0; index < 65; index += 1) await f.host.openForBot(index % 2 ? "bot-1" : "bot-2", { host: "work", command: "claude" });
    assert.ok((await f.host.openForBot("bot-1", { host: "far", command: "claude" })).sessionId);
  });

  test("opens a registered Codex job on the selected PC without exposing its grant", async (t) => {
    const f = remoteFixture(t, { commandEcho: false });
    const pane = await f.host.openForBot("bot-1", { host: "work", command: "codex 'Read the card'", helperRun: "a".repeat(36) });
    assert.equal(f.host.readBot("bot-1").panes.find(row => row.sessionId === pane.sessionId).host, "work");
    const child = f.children[0];
    assert.ok(!typedScript(child).includes(child.options.env.ORBIT_MSG_AUTH));
    const { script } = await f.host.takeHostStart(ticketOf(child));
    assert.match(script, /codex\.exe/);
    assert.match(script, /Send-HelperReceipt 'exit'/);
  });

  test("a pane's start goes to its own ticket alone, once, and to nobody after its line or the pane has ended", async (t) => {
    const f = remoteFixture(t, { commandEcho: false, shellIntegration: true });
    const bridge = createTerminalBridge({ host: f.host });
    t.after(() => bridge.close());
    const { url } = await bridge.start();
    const fetched = async (key) => {
      const answer = await fetch(`${url}/v1/terminal/host-start`, { headers: key ? { authorization: `Bearer ${key}` } : {} });
      return answer.ok ? (await answer.json()).script : answer.status;
    };
    const open = async () => {
      const pane = await f.host.openForBot("bot-1", { host: "work", command: "claude 'Read card.md'" });
      const child = f.children.at(-1);
      return { pane, child, grant: child.options.env.ORBIT_MSG_AUTH, ticket: ticketOf(child) };
    };
    const one = await open();
    for (const key of [undefined, one.grant, one.pane.sessionId]) assert.equal(await fetched(key), 404);
    const script = await fetched(one.ticket);
    for (const part of [one.grant, "Read card.md"]) assert.ok(script.includes(part), part);
    assert.equal(await fetched(one.ticket), 404);
    for (const [how, end] of Object.entries({
      "a PC that said no": ({ pane, child }) => child.data(finishedMark(pane)),
      "a shell that ended": ({ child }) => child.exit({ exitCode: 1 }),
      "a closed pane": ({ pane }) => f.host.closeForBot("bot-1", pane.sessionId),
    })) {
      const next = await open();
      await end(next);
      assert.equal(await fetched(next.ticket), 404, how);
    }
  });

  test("a start line longer than the screen gets its start although the shell draws its prompt again under it", async (t) => {
    const f = remoteFixture(t, { commandEcho: false });
    const pane = await f.host.openForBot("bot-1", { host: "work", command: "claude 'Read card.md'" });
    const child = f.children[0];
    for (let row = 0; row < 3; row += 1) child.data(finishedMark(pane, 0));
    child.data(startedMark(pane, child.writes[0]));
    assert.match((await f.host.takeHostStart(ticketOf(child)))?.script ?? "none", /Read card\.md/);
  });

  test("a start opened while signed in stays with that person through collection", async (t) => {
    let owner = "me";
    const own = () => ({ den: { enabled: true, device: "pc-1", root: "D:/work" } });
    const f = remoteFixture(t, { own, signedIn: async () => owner });
    const open = async (host) => {
      await f.host.openForBot("bot-1", { host, command: "claude 'private card'" });
      return ticketOf(f.children.at(-1));
    };
    for (const host of ["work", "den"]) {
      for (const changed of [null, "someone else"]) {
        const ticket = await open(host);
        owner = changed;
        assert.deepEqual(await f.host.takeHostStart(ticket), { error: "Owner changed" });
        owner = "me";
        assert.equal(await f.host.takeHostStart(ticket), null);
      }
      assert.match((await f.host.takeHostStart(await open(host))).script, /private card/);
    }
    owner = null;
    const legacy = await open("work");
    owner = "me";
    assert.match((await f.host.takeHostStart(legacy)).script, /private card/);

    const registering = remoteFixture(t, { signedIn: () => owner, workerLaunch: async ({ opening }) => {
      if (opening) owner = null;
    } });
    await registering.host.openForBot("bot-1", { host: "work", caller: "test", command: "claude hi" });
    assert.deepEqual(await registering.host.takeHostStart(ticketOf(registering.children[0])), { error: "Owner changed" });
  });

  test("a refusal ends the ticket before the shell reports completion", async (t) => {
    for (const collecting of [false, true]) {
      const owner = Promise.withResolvers();
      let signedIn = "me";
      const f = remoteFixture(t, { commandEcho: false, shellIntegration: true, signedIn: () => signedIn });
      await f.host.openForBot("bot-1", { host: "work", command: "claude hi" });
      const child = f.children[0];
      const ticket = ticketOf(child);
      signedIn = owner.promise;
      const pending = collecting && f.host.takeHostStart(ticket);
      child.data("\r\nWi");
      child.data("nk: another PC answers to this name\r\n");
      owner.resolve("me");
      if (collecting) assert.equal(await pending, null);
      assert.equal(await f.host.takeHostStart(ticket), null);
    }
  });

  test("a returning prompt ends the ticket even without a command start signal", async (t) => {
    const f = remoteFixture(t, { commandEcho: false });
    for (const returned of [true, false]) {
      const pane = await f.host.openForBot("bot-1", { host: "work", command: "claude hi" });
      const child = f.children.at(-1);
      child.data(finishedMark(pane, 0));
      if (returned) child.data(finishedMark(pane, 1));
      assert.equal(Boolean(await f.host.takeHostStart(ticketOf(child))), !returned);
    }
  });

  test("rejects unknown hosts and other launches before spawning a pane", async (t) => {
    const f = remoteFixture(t);
    await assert.rejects(f.host.openForBot("bot-1", { host: "dad", command: "claude" }), /Unknown terminal host: dad/);
    await assert.rejects(f.host.openForBot("bot-1", { host: "work", command: "codex test; echo bad" }), /single worker command/);
    await assert.rejects(f.host.openForBot("bot-1", { host: "work" }), /one-line claude command/);
    await assert.rejects(f.host.openForBot("bot-1", { host: 7, command: "claude" }), /Invalid terminal host/);
    assert.equal(f.children.length, 0);
    const local = stallFixture({ platform: "win32" });
    t.after(() => local.host.dispose());
    await assert.rejects(local.host.openForBot("bot-1", { host: "work", command: "claude" }), /Invalid terminal host/);
    const linux = stallFixture({ remote: createRemoteHosts({ hosts: async () => HOSTS, ssh: async () => "" }) });
    t.after(() => linux.host.dispose());
    await assert.rejects(linux.host.openForBot("bot-1", { host: "work", command: "claude" }), /Remote terminals need Windows/);
  });
});

const CLAUDE_BLIP = "● Please run /login · API Error: 403 Attention Required! | Cloudflare";
const claudeBlipScreen = (output, input = "") => `\x1b[2J\x1b[H${output}\r\n✻ Baked for 5s · done 6:48 PM\r\n${"─".repeat(40)}\r\n> ${input}\r\n${"─".repeat(40)}\r\n  ctx 40k/200k`;

test("a Claude blip gets three nudges with backoff, then STALLED", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
  const child = f.children[0];
  const nudges = () => child.writes.filter((write) => write === "Continue from where you were.").length;
  for (const [index, wait] of [30_000, 60_000, 120_000].entries()) {
    child.data(claudeBlipScreen(Array(index + 1).fill(CLAUDE_BLIP).join("\r\n")));
    await f.settle();
    await f.advance(wait - 1);
    assert.equal(nudges(), index);
    await f.advance(1);
    assert.equal(nudges(), index + 1);
    assert.equal(child.writes.at(-1), "Continue from where you were.");
    child.data(claudeBlipScreen(Array(index + 1).fill(CLAUDE_BLIP).join("\r\n"), "Continue from where you were."));
    await f.settle();
    await f.advance(1_000);
    assert.equal(child.writes.at(-1), "\r");
    child.data("\x1b[2J\x1b[H✻ Working… (1s · esc to interrupt)");
    await f.settle();
  }
  assert.equal(f.notes.length, 0);
  child.data(claudeBlipScreen(Array(4).fill(CLAUDE_BLIP).join("\r\n")));
  await f.settle();
  await f.advance(121_000);
  assert.equal(nudges(), 3);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].text, /^STALLED: /);
});

for (const [name, screen, nudged] of [
  ["a 5xx", claudeBlipScreen('● API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}'), true],
  ["overload", claudeBlipScreen("● API Error: Repeated 529 Overloaded errors. Try again in a moment."), true],
  ["a usage limit", CLAUDE_LIMIT, false],
  ["a permission prompt", `${CLAUDE_BLIP}\r\n\r\nDo you want to proceed?\r\n❯ 1. Yes\r\n  2. No`, false],
  ["a /login need without an API error", claudeBlipScreen("● Not logged in · Please run /login"), false],
  ["a real auth error", claudeBlipScreen('● Please run /login · API Error: 401 {"type":"error","error":{"type":"authentication_error"}}'), false],
  ["unsent input", claudeBlipScreen(CLAUDE_BLIP, "my draft"), false],
  ["newer output", claudeBlipScreen(`${CLAUDE_BLIP}\r\n● Bash(ls)\r\n  ⎿  done`), false],
]) {
  test(`the blip nudge ${nudged ? "fires on" : "leaves alone"} ${name}`, async (t) => {
    const f = stallFixture();
    t.after(() => f.host.dispose());
    await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
    f.children[0].data(screen);
    await f.settle();
    await f.advance(31_000);
    assert.equal(f.children[0].writes.includes("Continue from where you were."), nudged);
  });
}

for (const [name, act] of [
  ["the user edits it", (f, pane, child) => {
    child.data(claudeBlipScreen(CLAUDE_BLIP, "Continue from where you were."));
    f.host.write(f.event, pane.sessionId, "x");
  }],
  ["it never reaches the prompt", () => {}],
  ["a question opened below an older one", (_f, _pane, child) => { child.data(`\x1b[2J\x1b[H> Continue from where you were.\r\n${CLAUDE_BLIP}\r\n\r\nDo you want to proceed?\r\n❯ 1. Yes\r\n  2. No`); }],
]) {
  test(`the blip nudge is not submitted when ${name}`, async (t) => {
    const f = stallFixture();
    t.after(() => f.host.dispose());
    const pane = await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
    const child = f.children[0];
    child.data(claudeBlipScreen(CLAUDE_BLIP));
    await f.settle();
    await f.advance(30_000);
    const typed = child.writes.lastIndexOf("Continue from where you were.");
    assert.ok(typed >= 0);
    act(f, pane, child);
    await f.settle();
    await f.advance(1_000);
    assert.equal(child.writes.slice(typed).includes("\r"), false);
  });
}

test("a user typing at a blip leaves the pane to the STALLED note", async (t) => {
  const f = stallFixture();
  t.after(() => f.host.dispose());
  const pane = await f.host.openForBot("bot-1", { label: "W", command: "claude go" });
  const child = f.children[0];
  child.data(claudeBlipScreen(CLAUDE_BLIP));
  await f.settle();
  f.host.write(f.event, pane.sessionId, "x");
  await f.advance(121_000);
  assert.equal(child.writes.includes("Continue from where you were."), false);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].text, /^STALLED: /);
});

for (const shell of ["zsh", "bash"]) {
  test(`a new ${shell} pane gets its startup files back after the Mac clears them`, async (t) => {
    const f = fixture({ owner: () => f.owner, platform: "darwin", env: { SHELL: "/bin/" + shell, HOME: os.tmpdir() } });
    t.after(() => f.host.dispose());
    const open = async () => {
      await f.host.openForBot("bot-1", { label: "shell" });
      const { args, options } = f.children.at(-1);
      return shell === "zsh" ? path.dirname(options.env.ZDOTDIR) : path.dirname(args[1]);
    };
    const dir = await open();
    assert.equal(path.dirname(dir), os.tmpdir());
    assert.match(path.basename(dir), /^orbit-shell-/);
    const files = shell === "zsh" ? [".zshenv", ".zprofile", ".zshrc", ".zlogin"].map(name => path.join("zsh", name)) : ["orbit.bash"];
    const read = root => files.map(file => fs.readFileSync(path.join(root, file), "utf8"));
    const original = read(dir);
    assert.equal(await open(), dir);
    fs.rmSync(dir, { recursive: true });
    const restored = await open();
    assert.deepEqual(read(restored), original);
    fs.unlinkSync(path.join(restored, files[0]));
    assert.deepEqual(read(await open()), original);
  });
}

const UNIX_SHELLS = [["bash", process.platform === "win32" ? path.join(process.env.ProgramFiles || "C:\\Program Files", "Git", "bin", "bash.exe") : "/bin/bash"], ["zsh", "/bin/zsh"]];
for (const [name, shell] of UNIX_SHELLS) for (const platform of ["linux", "darwin"]) {
  // The pane's own shell, args and env, read over pipes: it loads the user's file, then marks each prompt and command.
  const marked = async (t, input) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-unix-home-"));
    const rc = name === "zsh" ? ".zshrc" : platform === "darwin" ? ".bash_profile" : ".bashrc";
    fs.writeFileSync(path.join(home, rc), "PS1='user-rc$ '\n");
    let owner;
    let ended = 0;
    const f = fixture({ paneRuns: { ended() { ended++; } }, platform, env: { SHELL: shell, HOME: home, PATH: process.env.PATH, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) }, owner: () => owner, workerLaunch: async () => ({ kind: "unrouted" }), processes: { list: async () => [], stop() {} } });
    owner = f.owner;
    t.after(async () => { await f.host.dispose(); fs.rmSync(home, { recursive: true, force: true }); });
    await f.host.openForBot("bot-1", { label: "shell" });
    const child = f.children[0];
    const output = await new Promise((resolve, reject) => {
      const run = spawn(child.shell, [...child.args, "-i"], { cwd: home, env: child.options.env, windowsHide: true });
      let text = "";
      run.stdout.on("data", (chunk) => { text += chunk; });
      run.stderr.on("data", (chunk) => { text += chunk; });
      run.on("error", reject);
      run.on("close", () => resolve(text));
      run.stdin.end(input);
    });
    assert.match(output, /user-rc\$ /);
    // Bash writes the prompt mark to stdout and PS0 to stderr, so only each kind's own order is fixed.
    const marks = output.match(/\x1b\]133;[CD];[^\x07]*\x07/g) ?? [];
    const [prompts, starts] = ["D", "C"].map((kind) => marks.filter((mark) => mark[6] === kind));
    return { child, prompts, starts, output, ended: () => ended, unknown: async () => (await f.host.livePanesForAccount("claude")).unknown };
  };

  test(`a ${platform} ${name} pane ends a command at its own prompt without holding a login`, { skip: !fs.existsSync(shell) }, async (t) => {
    const { child, prompts, starts, output, ended, unknown } = await marked(t, "true\nexit\n");
    assert.ok(prompts.length >= 2 && starts.length >= 1, JSON.stringify(output.slice(-300)));
    assert.equal(await unknown(), 0);
    child.data(prompts[0]);
    assert.equal(await unknown(), 0);
    child.data(starts[0]);
    assert.equal(ended(), 0);
    assert.equal(await unknown(), 0);
    child.data(prompts[1]);
    assert.equal(ended(), 1);
    assert.equal(await unknown(), 0);
  });

  test(`a ${platform} ${name} pane holds no login during or after a background job`, { skip: !fs.existsSync(shell), timeout: 60_000 }, async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-unix-home-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const real = process.platform === "win32" && name === "bash" ? path.join(path.dirname(path.dirname(shell)), "usr", "bin", "bash.exe") : shell;
    const pane = await livePane(t, { platform, env: { SHELL: real, HOME: home, PATH: [path.dirname(real), process.env.PATH].join(path.delimiter), ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) } });
    await until(() => pane.marks("D") >= 1);
    assert.equal(await pane.unknown(), 0);
    await pane.write(`(sleep 2; : > '${path.join(home, "job-done").replaceAll("\\", "/")}') &\r`);
    await until(() => pane.marks("D") >= 2);
    assert.equal(pane.ended(), 1);
    assert.equal(await pane.unknown(), 0);
    await until(() => fs.existsSync(path.join(home, "job-done")));
    assert.equal(await pane.unknown(), 0);
    assert.equal(pane.marks("D"), 2);
    await pane.write("exit\r");
    await pane.exited;
  });
}

const until = async (check, ms = 30_000) => {
  for (const end = Date.now() + ms; !(await check());) {
    if (Date.now() > end) throw new Error("Timed out");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};

// A real shell in a real PTY, as the host launches it; the raw output keeps the marks the host reads.
async function livePane(t, options) {
  let output = "";
  let owner;
  let ended = 0;
  let exited;
  const f = fixture({ ...options, owner: () => owner, workerLaunch: async () => ({ kind: "unrouted" }), paneRuns: { ended() { ended++; } },
    loadPty: () => ({ spawn: (shell, args, ptyOptions) => {
      const pty = spawnTerminalPty(createRequire(import.meta.url).resolve("node-pty"), shell, args, ptyOptions);
      exited = pty.exited;
      pty.onData((data) => { output += data; });
      return pty;
    } }) });
  owner = f.owner;
  t.after(() => f.host.dispose());
  const { sessionId } = await f.host.openForBot("bot-1", { label: "shell" });
  return {
    exited, ended: () => ended,
    marks: (kind) => output.split(`\x1b]133;${kind};${sessionId};`).length - 1,
    unknown: async () => (await f.host.livePanesForAccount("claude")).unknown,
    write: (text) => f.host.write(f.event, sessionId, text),
  };
}

test("a PowerShell pane marks foreground and background commands without holding a login", { skip: process.platform !== "win32", timeout: 90_000 }, async (t) => {
  const pane = await livePane(t, { platform: "win32", env: { ...process.env } });
  await until(() => pane.marks("D") >= 1);
  assert.equal(await pane.unknown(), 0);
  await pane.write("$job = Start-Job { Start-Sleep 3 }\r");
  await until(() => pane.marks("D") >= 2);
  assert.equal(pane.ended(), 1);
  assert.equal(await pane.unknown(), 0);
  assert.equal(pane.marks("D"), 2);
  await pane.write("Wait-Job $job\r");
  await until(() => pane.marks("C") >= 2);
  assert.equal(pane.ended(), 1);
  assert.equal(await pane.unknown(), 0);
  await until(() => pane.marks("D") >= 3);
  assert.equal(pane.ended(), 2);
  assert.equal(await pane.unknown(), 0);
  await pane.write("exit\r");
  await pane.exited;
});

// Real panes on this platform's shell, each tagged with its own ORBIT_PANE; every process a test starts is stopped after it.
const realPanes = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wink-reap-"));
  const started = [];
  t.after(() => {
    for (const pid of started) { try { process.kill(pid); } catch {} }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const output = new Map();
  const stopped = [];
  let owner;
  const f = fixture({ platform: process.platform, env: { ...process.env }, owner: () => owner, workerLaunch: async () => ({ kind: "unrouted" }), processes: { ...paneProcesses, stop: (pid, created) => { stopped.push(pid); return paneProcesses.stop(pid, created); } },
    loadPty: () => ({ spawn: (shell, args, options) => {
      const pty = spawnTerminalPty(createRequire(import.meta.url).resolve("node-pty"), shell, args, options);
      pty.onData((data) => { output.set(options.env.ORBIT_PANE, (output.get(options.env.ORBIT_PANE) ?? "") + data); });
      return pty;
    } }) });
  owner = f.owner;
  t.after(() => f.host.dispose());
  const prompts = (sessionId) => (output.get(sessionId) ?? "").split(`\x1b]133;D;${sessionId};`).length - 1;
  // The pid file appears once the launcher wrote it; the prompt after it means the launcher has exited.
  const launched = async (sessionId, file, count) => {
    await until(() => prompts(sessionId) >= count && fs.existsSync(file) && fs.readFileSync(file, "utf8").trim());
    const pid = Number(fs.readFileSync(file, "utf8").trim());
    started.push(pid);
    assert.equal(alive(pid), true);
    return pid;
  };
  return { f, dir, prompts, launched, stopped };
};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("closing a Windows bot pane stops a detached grandchild whose parent already exited, leaves a sibling pane's, and a shell that exits by itself stops nothing", { skip: process.platform !== "win32", timeout: 120_000 }, async (t) => {
  const { f, dir, prompts, launched } = realPanes(t);
  const starter = path.join(dir, "orphan.cjs");
  fs.writeFileSync(starter, 'const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore", windowsHide: true });\nchild.unref();\nrequire("node:fs").writeFileSync(process.argv[2], String(child.pid));\n');
  const orphan = async (label) => {
    const { sessionId } = await f.host.openForBot("bot-1", { label });
    const file = path.join(dir, `${label}.pid`);
    await until(() => prompts(sessionId) >= 1);
    await f.host.write(f.event, sessionId, `${process.platform === "win32" ? "& " : ""}"${process.execPath}" "${starter}" "${file}"\r`);
    return { sessionId, pid: await launched(sessionId, file, 2) };
  };
  const [closed, tab, ended] = [await orphan("REAP-A"), await orphan("REAP-B"), await orphan("REAP-C")];
  await f.host.closeForBot("bot-1", closed.sessionId);
  await until(() => !alive(closed.pid), 20_000);
  assert.equal(alive(tab.pid), true);
  assert.equal(alive(ended.pid), true);
  await f.host.close(f.event, tab.sessionId);
  await until(() => !alive(tab.pid), 20_000);
  assert.equal(alive(ended.pid), true);
  await f.host.write(f.event, ended.sessionId, "exit\r");
  await until(() => f.events.some(([channel, value]) => channel === "terminal:exit" && value.id === ended.sessionId));
  // A shell that exits by itself starts no leftover pass (the fixture test above drives its clock); only the close stops the orphan.
  assert.equal(alive(ended.pid), true);
  await f.host.close(f.event, ended.sessionId);
  await until(() => !alive(ended.pid), 20_000);
});

test("closing a bot pane stops a bare Start-Process its launcher left, and keeps one whose launcher dropped ORBIT_PANE", { skip: process.platform !== "win32", timeout: 120_000 }, async (t) => {
  const { f, dir, prompts, launched, stopped } = realPanes(t);
  const keeper = path.join(dir, "keeper.cjs");
  const launcher = path.join(dir, "launch.ps1");
  fs.writeFileSync(keeper, "setInterval(() => {}, 1000);\n");
  fs.writeFileSync(launcher, "param($Node, $Keeper, $Out, [switch]$Clear)\nif ($Clear) { $env:ORBIT_PANE = $null }\n(Start-Process -PassThru -WindowStyle Hidden -FilePath $Node -ArgumentList ('\"' + $Keeper + '\"')).Id | Set-Content -Path $Out\n");
  const { sessionId } = await f.host.openForBot("bot-1", { label: "HANDOFF" });
  await until(() => prompts(sessionId) >= 1);
  const launch = async (name, count, clear = "") => {
    const file = path.join(dir, name);
    await f.host.write(f.event, sessionId, `& powershell -NoProfile -ExecutionPolicy Bypass -File "${launcher}" -Node "${process.execPath}" -Keeper "${keeper}" -Out "${file}"${clear}\r`);
    return launched(sessionId, file, count);
  };
  const bare = await launch("bare.pid", 2);
  const kept = await launch("kept.pid", 3, " -Clear");
  await f.host.closeForBot("bot-1", sessionId);
  await until(() => !alive(bare), 20_000);
  // One pass stops every pid it holds in a single loop, so once bare is gone the pass is over.
  assert.equal(stopped.includes(kept), false);
  assert.equal(alive(kept), true);
});

test("a process that drops ORBIT_PANE after it starts, as Wink does, is not found by the Windows scan", { skip: process.platform !== "win32", timeout: 60_000 }, async (t) => {
  const pane = randomUUID();
  const start = (code) => spawn(process.execPath, ["-e", `${code}setInterval(() => {}, 1000); console.log("up");`], { env: { ...process.env, ORBIT_PANE: pane }, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  const kept = start("");
  const dropped = start("delete process.env.ORBIT_PANE; ");
  t.after(() => { kept.kill(); dropped.kill(); });
  await Promise.all([kept, dropped].map((child) => new Promise((resolve) => child.stdout.once("data", resolve))));
  // Each console child also has a conhost.exe, which keeps the environment it started with.
  const found = (await paneTagged([pane])).map(({ pid }) => pid);
  assert.equal(found.includes(kept.pid), true);
  assert.equal(found.includes(dropped.pid), false);
});

test("the Windows scan skips a 32-bit process that cleared its tag", { skip: process.platform !== "win32", timeout: 60_000 }, async (t) => {
  const pane = randomUUID();
  const env = { ...process.env, ORBIT_PANE: pane };
  // The 64-bit view of a 32-bit process keeps the environment it started with, so the scan reads its own 32-bit one.
  const shell = path.join(process.env.SystemRoot ?? "C:\\Windows", "SysWOW64", "WindowsPowerShell", "v1.0", "powershell.exe");
  const dropped = spawn(shell, ["-NoProfile", "-NonInteractive", "-Command", "$env:ORBIT_PANE = $null; 'up'; Start-Sleep 60"], { env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  const kept = spawn(process.execPath, ["-e", 'setInterval(() => {}, 1000); console.log("up");'], { env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  t.after(() => { dropped.kill(); kept.kill(); });
  await Promise.all([dropped, kept].map((child) => new Promise((resolve) => child.stdout.once("data", resolve))));
  const found = (await paneTagged([pane])).map(({ pid }) => pid);
  assert.equal(found.includes(kept.pid), true);
  assert.equal(found.includes(dropped.pid), false);
});

test("closing a bot pane stops a 32-bit helper still tagged with the pane after its launcher exited", { skip: process.platform !== "win32", timeout: 120_000 }, async (t) => {
  const { f, dir, prompts, launched, stopped } = realPanes(t);
  const { sessionId } = await f.host.openForBot("bot-1", { label: "WOW64" });
  await until(() => prompts(sessionId) >= 1);
  const shell32 = path.join(process.env.SystemRoot ?? "C:\\Windows", "SysWOW64", "WindowsPowerShell", "v1.0", "powershell.exe");
  const ready = path.join(dir, "ready.txt");
  const helper = `[IO.File]::WriteAllText('${ready}', [IntPtr]::Size.ToString() + ' ' + $env:ORBIT_PANE); Start-Sleep 120`;
  const [launcher, out32, out64] = ["launch.ps1", "x86.pid", "x64.pid"].map((name) => path.join(dir, name));
  fs.writeFileSync(launcher, [
    `(Start-Process -PassThru -WindowStyle Hidden -FilePath '${shell32}' -ArgumentList '-NoProfile -NonInteractive -EncodedCommand ${Buffer.from(helper, "utf16le").toString("base64")}').Id | Set-Content -Path '${out32}'`,
    `(Start-Process -PassThru -WindowStyle Hidden -FilePath '${process.execPath}' -ArgumentList '-e "setInterval(() => {}, 1000)"').Id | Set-Content -Path '${out64}'`,
  ].join("\n"));
  await f.host.write(f.event, sessionId, `& powershell -NoProfile -ExecutionPolicy Bypass -File "${launcher}"\r`);
  const [x86, x64] = [await launched(sessionId, out32, 2), await launched(sessionId, out64, 2)];
  // A 32-bit helper that kept the pane's tag, with no parent left to trace it back to the pane.
  await until(() => fs.existsSync(ready) && fs.readFileSync(ready, "utf8") === `4 ${sessionId}`);
  const table = await paneProcesses.list();
  assert.equal(table.some(({ pid }) => pid === table.find((row) => row.pid === x86).ppid), false);
  await f.host.closeForBot("bot-1", sessionId);
  await until(() => !alive(x64), 20_000);
  // One pass stops every pid it holds in a single loop, so once the 64-bit helper is gone the pass is over.
  assert.equal(stopped.includes(x86), true);
  await until(() => !alive(x86), 20_000);
});

test("Mac pane start time must still match before stopping a program", async () => {
  const killed = [];
  const started = "Sun Dec 27 23:59:59 2026";
  const at = Date.parse(started);
  let current = started;
  const stop = vm.runInNewContext(`(${paneProcesses.stop})`, {
    process: { platform: "darwin", env: {}, kill: pid => killed.push(pid) },
    execText: async (file, args, { env }) => {
      assert.equal(file, "ps");
      assert.equal(args.includes("4242"), true);
      assert.equal(env.LC_ALL, "C");
      return current;
    },
  });
  for (current of ["Mon Dec 28 00:00:00 2026", "Sun Dec 27 23:59:58 2026", "", "unknown"]) await stop(4242, at);
  current = `  ${started}\n`;
  for (const missing of [undefined, NaN, at + 1]) await stop(4242, missing);
  assert.deepEqual(killed, []);
  await stop(4242, at);
  assert.deepEqual(killed, [4242]);
});

test("the process list names each program on Windows", { skip: process.platform !== "win32" }, async () => {
  const table = await paneProcesses.list();
  const own = table.find(({ pid }) => pid === process.pid);
  assert.equal(own.name.toLowerCase(), path.basename(process.execPath).toLowerCase());
  assert.equal(own.ppid, process.ppid);
  assert.ok(Math.abs(own.created - (Date.now() - process.uptime() * 1_000)) < 5_000);
});

// The real close path over this machine's processes; stops are only recorded, and every process a test starts is stopped after it.
const handoffPane = async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wink-handoff-"));
  const started = [];
  t.after(async () => {
    for (const pid of started) { try { process.kill(pid); } catch {} }
    await until(() => !started.some(alive));
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const stopped = [];
  let owner;
  const f = fixture({ platform: process.platform, env: { ...process.env }, owner: () => owner, workerLaunch: async () => ({ kind: "unrouted" }), processes: { ...paneProcesses, stop: (pid) => stopped.push(pid) } });
  owner = f.owner;
  t.after(() => f.host.dispose());
  const { sessionId } = await f.host.openForBot("bot-1", { label: "HANDOFF" });
  await f.host.write(f.event, sessionId, "pnpm dev:desktop\r");
  // Not detached: a launcher without a console opens a window on the desktop for every program it starts.
  const start = (args, env = {}) => {
    const child = spawn(process.execPath, args, { cwd: dir, env: { ...process.env, ...env, ORBIT_PANE: sessionId }, stdio: "ignore", windowsHide: true });
    started.push(child.pid);
    child.unref();
    return child.pid;
  };
  const pids = async (name) => {
    const file = path.join(dir, name);
    await until(() => fs.existsSync(file) && fs.readFileSync(file, "utf8").endsWith("\n"));
    const pid = Number(fs.readFileSync(file, "utf8"));
    started.push(pid);
    return pid;
  };
  // A bare tagged orphan is the pane's own work, so the sweep that skips the handoff still stops it.
  const close = async () => {
    const work = start(["-e", "setInterval(() => {}, 1000)"]);
    await f.host.closeForBot("bot-1", sessionId);
    await until(() => stopped.includes(work));
    return stopped;
  };
  return { dir, start, pids, close };
};
const copyInto = (dir, ...files) => {
  for (const name of files) {
    fs.mkdirSync(path.join(dir, path.dirname(name)), { recursive: true });
    fs.copyFileSync(new URL(`../${name}`, import.meta.url), path.join(dir, name));
  }
};
const writeInto = (dir, files) => {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.join(dir, path.dirname(name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
};
const freePort = () => new Promise((resolve) => {
  const server = net.createServer().listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); });
});

test("closing a pane keeps a Wink started from it, the process that left the pane and what it starts", { skip: process.platform !== "win32", timeout: 60_000 }, async (t) => {
  const { dir, start, pids, close } = await handoffPane(t);
  copyInto(dir, "electron/entry.mjs", "electron/pane-reap.mjs");
  writeInto(dir, { "package.json": '{ "type": "module" }\n', "electron/main.mjs": 'import { spawn } from "node:child_process";\nimport fs from "node:fs";\nconst child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore", windowsHide: true });\nfs.writeFileSync(new URL("../child.pid", import.meta.url), `${child.pid}\\n`);\nfs.writeFileSync(new URL("../main.pid", import.meta.url), `${process.pid}\\n`);\nsetInterval(() => {}, 1000);\n' });
  const wink = start(["electron/entry.mjs"]);
  const [main, child] = [await pids("main.pid"), await pids("child.pid")];
  assert.equal(main, wink);
  const stopped = await close();
  assert.deepEqual([main, child].filter((pid) => stopped.includes(pid)), []);
});

test("closing a pane keeps a development desktop started from it, with its launcher, server and Vite", { skip: process.platform !== "win32", timeout: 90_000 }, async (t) => {
  const { dir, start, pids, close } = await handoffPane(t);
  copyInto(dir, "scripts/dev.mjs", "electron/local-api-auth.mjs", "electron/pane-reap.mjs", "electron/give-way.mjs", "electron/resources/give-way.cs");
  const stand = (name, listen) => `import fs from "node:fs";\nimport http from "node:http";\nhttp.createServer((request, response) => response.end(JSON.stringify({ pid: process.pid }))).listen(${listen}, "127.0.0.1", () => {\n  fs.writeFileSync("${name}.pid", \`\${process.pid}\\n\`);\n  process.send?.({ type: "orbit:api-token", token: "a".repeat(48) });\n});\n`;
  writeInto(dir, {
    "package.json": '{ "type": "module", "main": "desktop.mjs" }\n',
    "server/index.ts": stand("server", "Number(process.env.OMB_PORT)"),
    "node_modules/vite/bin/vite.js": stand("vite", "Number(process.env.OMB_UI_PORT)"),
    "node_modules/electron/package.json": '{ "main": "index.js" }\n',
    "node_modules/electron/index.js": "module.exports = process.execPath;\n",
    "desktop.mjs": 'import fs from "node:fs";\nfs.writeFileSync("desktop.pid", `${process.pid}\\n`);\nsetInterval(() => {}, 1000);\n',
  });
  const launcher = start(["scripts/dev.mjs", "--desktop"], { OMB_PORT: String(await freePort()), OMB_UI_PORT: String(await freePort()), OMB_USER_DATA: dir, ELECTRON_START_URL: "" });
  const desktop = [launcher, await pids("server.pid"), await pids("vite.pid"), await pids("desktop.pid")];
  const stopped = await close();
  assert.deepEqual(desktop.filter((pid) => stopped.includes(pid)), []);
});
