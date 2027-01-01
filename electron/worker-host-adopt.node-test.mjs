import assert from "node:assert/strict";
import { fork } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildGiveWay, stageGiveWay } from "./give-way.mjs";
import { createPaneRuns } from "./pane-runs.mjs";
import { createTerminalHost } from "./terminal-host.mjs";
import { adoptWorkers, createReplayPacer, keptNoteText } from "./worker-host-adopt.mjs";
import { holdWorkerHostLock } from "./worker-host-identity.mjs";
import { createWorkerHostClient } from "./worker-host-client.mjs";
import { sweepWorkerHostRuntime } from "./worker-host-runtime.mjs";
import { WORKER_HOST_PROTOCOL } from "./worker-host-protocol.mjs";
import { hostLockReleased } from "./worker-host.test.fixture.mjs";
import { recoverWorkers } from "./worker-resume.mjs";

const require = createRequire(import.meta.url);
const windows = process.platform === "win32" ? {} : { skip: "the worker host ships on Windows first" };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const remove = (folder) => fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
const LOOP = '$n = 0; while ($true) { $l = Read-Host; $n++; Write-Output "LINE$n=$l" }';
const CLOSED = "Wait-Process -Id $env:TEST_APP_PID -ErrorAction SilentlyContinue";
const SHORT = CLOSED + '; Write-Output ("WORK=" + (6 * 7))';
const GONE = CLOSED + "; exit 3";

async function until(check, timeoutMs = 90_000) {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await wait(25)) {
    const value = await check();
    if (value) return value;
  }
  throw new Error("Timed out waiting for the kept pane");
}

// One run of the app: its own client, pane records and terminal host over a shared data folder.
function app(root, runtimeRoot, { names = null, giveWayFile = null } = {}) {
  const home = path.join(root, "home");
  for (const folder of ["Roaming", "Local"]) fs.mkdirSync(path.join(home, folder), { recursive: true });
  const events = [];
  const spawned = [];
  const notes = [];
  const owner = { id: 7, mainFrame: {}, isDestroyed: () => false, send: (channel, value) => events.push([channel, value]) };
  const client = createWorkerHostClient({ root: path.join(root, "data"), runtimeRoot, ptyModule: () => require.resolve("node-pty"), adopt: true });
  const runs = createPaneRuns(path.join(root, "pane-runs.json"));
  const host = createTerminalHost({
    authorize() {},
    resolveCwd: async () => root,
    owner: () => owner,
    env: { ...process.env, USERPROFILE: home, HOME: home, APPDATA: path.join(home, "Roaming"), LOCALAPPDATA: path.join(home, "Local"), TEST_APP_PID: String(process.pid), POWERSHELL_TELEMETRY_OPTOUT: "1", POWERSHELL_UPDATECHECK: "Off" },
    freeMemory: () => 64 * 1024 ** 3,
    paneRuns: runs,
    priorityHelper: giveWayFile,
    hostPty: (request) => {
      spawned.push(request.id);
      return client.open(request);
    },
  });
  const of = (channel) => events.filter(([name]) => name === channel).map(([, value]) => value);
  const text = (id) => of("terminal:data").filter((value) => value.id === id).map((value) => value.data).join("");
  const recover = (kept) => recoverWorkers({ runs, host, mailbox: async () => ({}), notePane: async (mail, scope, note) => { notes.push({ ...scope, text: note }); }, kept, wait: async () => {}, retryMs: 1, tries: 1 });
  const adopt = (options = {}) => adoptWorkers({ client, runs, host, botNames: async () => names, recover, ...options });
  return { client, runs, host, events, spawned, notes, of, text, adopt };
}

if (process.argv[2] === "app") {
  const { root, runtimeRoot, count, command, typed, reported, giveWayFile } = JSON.parse(process.argv[3]);
  const first = app(root, runtimeRoot, { giveWayFile });
  assert.equal(await first.client.prewarm(), true);
  process.send({ host: first.client.state().host.pid });
  const panes = [];
  for (let index = 0; index < count; index++) {
    const botId = `bot-${index % 2}`;
    panes.push({ botId, label: `KEEP-${index}`, ...await first.host.openForBot(botId, { label: `KEEP-${index}`, command: Array.isArray(command) ? command[index] : command }) });
    // Keep all the shells alive together without starting twenty PowerShell profiles at once.
    if (typed) await until(async () => (await first.client.panes()).some((pane) => pane.id === panes[index].sessionId && pane.mark?.kind === "C"));
  }
  // Typed too early, a line would go to the shell instead of the command.
  const listed = await until(async () => {
    const list = await first.client.panes();
    return list.length === count && list.every((pane) => pane.mark?.kind === "C") && list;
  });
  for (const pane of panes) {
    if (typed) await first.host.inputBot(pane.botId, { sessionId: pane.sessionId, generation: pane.generation, data: `${typed}\r` });
    if (reported?.includes(pane.label)) first.host.attendBot(pane.botId, pane.sessionId, "report");
  }
  if (typed) await until(() => panes.every((pane) => first.host.readBot(pane.botId, { sessionId: pane.sessionId }).screenText.includes(`LINE1=${typed}`)));
  process.on("message", async () => {
    await first.host.dispose();
    process.exit(0);
  });
  process.send({ panes: panes.map((pane) => ({ ...pane, pid: listed.find((item) => item.id === pane.sessionId).pid })) });
  await new Promise(() => {});
}

const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wink-worker-host-"));
test.after(async () => {
  await sweepWorkerHostRuntime(runtimeRoot, []);
  await remove(runtimeRoot);
});

// The first run of the app is a real process, so it can be quit or killed for real.
async function left(t, { count = 1, end = "quit", command = LOOP, typed = "one", reported = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wink-worker-adopt-"));
  const installed = path.join(root, "installed");
  const giveWayFile = process.platform === "win32" ? await stageGiveWay(runtimeRoot, buildGiveWay(installed)) : null;
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const child = fork(fileURLToPath(import.meta.url), ["app", JSON.stringify({ root, runtimeRoot, count, command, typed, reported, giveWayFile })], { env, execArgv: [], windowsHide: true, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const gone = new Promise((resolve) => child.once("exit", resolve));
  const first = {};
  const told = new Promise((resolve) => child.on("message", (message) => {
    Object.assign(first, message);
    if (message.panes) resolve();
  }));
  t.after(async () => {
    child.kill();
    await gone;
    // A kept pane keeps its host alive on purpose; a test must not leave either behind.
    if (first.host && alive(first.host)) await until(() => !alive(first.host), 5_000).catch(() => process.kill(first.host));
    await until(() => !first.host || !alive(first.host), 15_000);
    await remove(root);
  });
  await Promise.race([told, gone.then((code) => { throw new Error(`The first app ended early: ${code}`); })]);
  await remove(installed);
  if (end === "quit") child.send("quit");
  else child.kill();
  await gone;
  return { root, ...first };
}

const sorted = (list) => [...list].sort();
const record = (root) => JSON.parse(fs.readFileSync(path.join(root, "pane-runs.json"), "utf8"));
const closeAll = async (run, panes) => {
  for (const pane of panes) await run.host.closeForBot(pane.botId, pane.sessionId).catch(() => {});
  await until(async () => !(await run.client.panes()).length, 30_000);
  await run.host.dispose();
  run.client.close();
};

async function adopted(t, { count, end }) {
  const before = await left(t, { count, end });
  assert.equal(alive(before.host), true);
  assert.deepEqual(before.panes.map((pane) => alive(pane.pid)), before.panes.map(() => true));
  for (const pane of before.panes) os.setPriority(pane.pid, os.constants.priority.PRIORITY_ABOVE_NORMAL);
  assert.deepEqual(before.panes.map((pane) => os.getPriority(pane.pid)), before.panes.map(() => os.constants.priority.PRIORITY_BELOW_NORMAL));
  assert.deepEqual(record(before.root).map((run) => [run.state, run.kept === true]), before.panes.map(() => ["running", end === "quit"]));

  const second = app(before.root, runtimeRoot);
  await second.adopt();
  assert.equal(second.client.state().host.pid, before.host);
  assert.deepEqual(second.spawned, []);
  const opened = second.of("terminal:opened");
  assert.deepEqual(sorted(opened.map((pane) => `${pane.id} ${pane.botId} ${pane.label}`)), sorted(before.panes.map((pane) => `${pane.sessionId} ${pane.botId} ${pane.label}`)));
  const listed = await second.client.panes();
  assert.deepEqual(sorted(listed.map((pane) => `${pane.id} ${pane.pid}`)), sorted(before.panes.map((pane) => `${pane.sessionId} ${pane.pid}`)));
  assert.equal(second.host.liveWorkerCount(), count);
  assert.equal(second.host.liveWorkerCount({ closing: true }), 0);
  assert.deepEqual(record(before.root).map((run) => [run.state, run.kept === true]), before.panes.map(() => ["running", false]));

  assert.equal(second.notes.length, count);
  for (const note of second.notes) {
    const mine = before.panes.find((pane) => pane.sessionId === note.pane && pane.botId === note.bot);
    assert.equal(note.text, `KEPT RUNNING: ${mine.label} [pane ${mine.sessionId.slice(0, 8)}] (script) still running.`);
  }

  for (const pane of before.panes) {
    const { generation } = opened.find((item) => item.id === pane.sessionId);
    const frames = [];
    const watching = second.host.watchBot(pane.botId, pane.sessionId, { send(frame) { frames.push(frame); return 0; }, drop() {}, end() {} });
    assert.match(watching.snapshot.output, /LINE1=one/);
    second.host.watch({}, pane.sessionId);
    await second.host.inputBot(pane.botId, { sessionId: pane.sessionId, generation, data: "two\r" });
    await until(() => second.text(pane.sessionId).includes("LINE2=two"));
    assert.equal(second.text(pane.sessionId).match(/LINE2=two/g).length, 1);
    assert.equal(second.text(pane.sessionId).includes("LINE1=one"), false);
    assert.equal(frames.map((frame) => frame.data ?? "").join("").match(/LINE2=two/g).length, 1);
  }

  await second.adopt();
  assert.equal(second.of("terminal:opened").length, count);
  assert.equal(second.notes.length, count);
  assert.equal(second.host.adoptPane(record(before.root)[0], listed[0], { pty: null, replayed: Promise.resolve() }), null);
  assert.equal((await second.client.panes()).length, count);
  await closeAll(second, before.panes);
  await until(() => before.panes.every((pane) => !alive(pane.pid)), 30_000);
}

for (const end of ["quit", "kill"]) {
  for (const count of [1, 20]) {
    test(`${count} pane(s) left by a ${end} of the app come back with their screen, input and process`, { ...windows, timeout: 300_000 }, (t) => adopted(t, { count, end }));
  }
}

for (const count of [1, 20]) {
  test(`${count} pane(s) end when the host dies under an open app, and the next start brings none of them back`, { ...windows, timeout: 300_000 }, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wink-worker-adopt-"));
    const first = app(root, runtimeRoot);
    const hosts = [];
    t.after(async () => {
      await first.host.dispose();
      first.client.close();
      await until(() => hosts.every((pid) => !alive(pid)), 15_000).catch(() => { for (const pid of hosts) if (alive(pid)) process.kill(pid); });
      await remove(root);
    });
    assert.equal(await first.client.prewarm(), true);
    hosts.push(first.client.state().host.pid);
    const panes = [];
    for (let index = 0; index < count; index++) panes.push(await first.host.openForBot(`bot-${index % 2}`, { label: `LOST-${index}`, command: LOOP }));
    const listed = await until(async () => {
      const list = await first.client.panes();
      return list.every((pane) => pane.mark?.kind === "C") && list;
    });
    process.kill(hosts[0]);
    await until(() => first.of("terminal:exit").length === count);
    assert.deepEqual(sorted(first.of("terminal:exit").map((pane) => pane.id)), sorted(panes.map((pane) => pane.sessionId)));
    assert.equal(first.host.liveWorkerCount(), 0);
    await until(() => listed.every((pane) => !alive(pane.pid)), 30_000);

    const second = app(root, runtimeRoot);
    await second.adopt();
    if (second.client.state().host) hosts.push(second.client.state().host.pid);
    await second.client.prewarm();
    hosts.push(second.client.state().host.pid);
    assert.deepEqual([second.of("terminal:opened"), second.notes, second.spawned, await second.client.panes()], [[], [], [], []]);
    await second.host.dispose();
    second.client.close();
  });
}

test("a pane that finished while the app was closed is told to its bot once, and closes if it had reported", { ...windows, timeout: 300_000 }, async (t) => {
  const before = await left(t, { count: 3, command: [SHORT, SHORT, GONE], typed: null, reported: ["KEEP-1"] });
  assert.deepEqual(record(before.root).map((run) => [run.label, run.state, run.kept]), [["KEEP-0", "running", true], ["KEEP-1", "reported", true], ["KEEP-2", "running", true]]);
  const second = app(before.root, runtimeRoot);
  // Adoption reads the host's list, so it starts once the host has seen every command end.
  await until(async () => await second.client.prewarm() && (await second.client.panes()).every((pane) => pane.exit !== null || pane.mark?.kind === "D"));
  const warned = [];
  await second.adopt({ warn: (line) => warned.push(String(line)) });
  const [quiet, told, gone] = before.panes;
  // A pane adoption could not take back is held with only a warning, so the warnings show why one is missing from the note.
  assert.deepEqual([sorted(second.notes.map((note) => `${note.bot}: ${note.text}`)), warned, second.events.filter(([channel, value]) => value.id === gone.sessionId && /opened|exit|error/.test(channel)).map(([channel, value]) => [channel, value.exitCode ?? value.message])], [[
    `bot-0: FINISHED WHILE WINK WAS DOWN: KEEP-0 [pane ${quiet.sessionId.slice(0, 8)}] command ended, no report: read it, then close it.`,
    `bot-0: FINISHED WHILE WINK WAS DOWN: KEEP-2 [pane ${gone.sessionId.slice(0, 8)}] exit 3, no report: read it, then close it.`,
    `bot-1: FINISHED WHILE WINK WAS DOWN: KEEP-1 [pane ${told.sessionId.slice(0, 8)}] reported (report above).`,
  ], [], [["terminal:opened", undefined], ["terminal:exit", 3]]]);
  assert.match(second.host.watchBot("bot-0", quiet.sessionId, { send: () => 0, drop() {}, end() {} }).snapshot.output, /WORK=42/);
  await until(async () => (await second.client.panes()).length === 2, 30_000);
  assert.deepEqual(second.of("terminal:closed").map((pane) => pane.id), [told.sessionId]);
  await second.adopt();
  assert.equal(second.notes.length, 3);
  assert.equal(second.host.liveWorkerCount(), 1);
  await closeAll(second, [quiet, gone]);
});

// A report is not the command's end: a crash leaves no kept mark, and a quit inside the idle window keeps the pane.
for (const end of ["kill", "quit"]) {
  test(`a pane that reported and still runs comes back running after a ${end} of the app`, { ...windows, timeout: 300_000 }, async (t) => {
    const before = await left(t, { end, reported: ["KEEP-0"] });
    const [pane] = before.panes;
    assert.deepEqual(record(before.root).map((run) => [run.state, run.kept === true]), [["reported", end === "quit"]]);
    const second = app(before.root, runtimeRoot);
    await second.adopt();
    assert.deepEqual(second.notes.map((note) => note.text), [`KEPT RUNNING: KEEP-0 [pane ${pane.sessionId.slice(0, 8)}] (script) still running.`]);
    const { generation } = second.of("terminal:opened").find((item) => item.id === pane.sessionId);
    second.host.watch({}, pane.sessionId);
    await second.host.inputBot(pane.botId, { sessionId: pane.sessionId, generation, data: "two\r" });
    await until(() => second.text(pane.sessionId).includes("LINE2=two"));
    assert.deepEqual([second.of("terminal:closed"), (await second.client.panes()).map((item) => item.pid), alive(pane.pid)], [[], [pane.pid], true]);
    await closeAll(second, [pane]);
  });
}

async function finishedPane(t, wrongFirst) {
  const before = await left(t, { count: 1, command: [GONE], typed: null });
  const [gone] = before.panes;
  await until(() => !alive(before.host) && hostLockReleased(before.root));
  const second = app(before.root, runtimeRoot);
  const read = t.mock.method(second.client, "left");
  if (wrongFirst) {
    read.mock.mockImplementationOnce(() => wrongFirst);
    t.mock.method(second.client, "prewarm", async () => false);
  }
  const warned = [];
  // An after hook would run behind left()'s, whose remove fails on the new host's lock and skips the rest, leaving this client open.
  try {
    // A host that still looks reachable would retry every 30 s; fail with what adoption saw instead.
    await second.adopt({ warn: (line) => warned.push(String(line)), wait: async (ms) => { throw new Error(`adoption retried: requested ${ms} ms, ${warned.join(" | ")}`); } });
    assert.equal(read.mock.callCount(), 1);
    assert.deepEqual([second.notes.map((note) => `${note.bot}: ${note.text}`), second.spawned, record(before.root)], [
      [`bot-0: FINISHED WHILE WINK WAS DOWN: KEEP-0 [pane ${gone.sessionId.slice(0, 8)}] exit 3, no report: its pane closed with the worker host.`],
      [],
      [],
    ]);
  } finally {
    await second.client.prewarm();
    await second.host.dispose();
    second.client.close();
  }
}

test("a pane that finished while Wink was closed (host exited after its last kept pane ended) reports as finished, not restarted", { ...windows, timeout: 120_000 }, (t) => finishedPane(t));

// Each takes the finished helper's host away in its own way before the app starts again.
const ENDS = {
  "its host died with the shell still open": { command: SHORT, after: (before) => process.kill(before.host) },
  "an older host took the slot over": { command: GONE, taken: (slot) => fs.writeFileSync(path.join(slot, "panes.json"), JSON.stringify({ host: 1, nonce: "older", panes: [] })) },
  "another app of the same slot looked first": { command: GONE, taken: (slot, second) => adoptWorkers({ client: second.client, runs: createPaneRuns(path.join(path.dirname(slot), "other-runs.json")), host: second.host }) },
  "the app crashed once the next host was up": { command: GONE, taken: (slot, second) => second.client.prewarm() },
};
for (const [name, { command, after = () => {}, taken = () => {} }] of Object.entries(ENDS)) {
  test(`a finished helper is not started again when ${name}`, { ...windows, timeout: 120_000 }, async (t) => {
    const before = await left(t, { command, typed: null });
    const [pane] = before.panes;
    const slot = path.join(before.root, "data", `v${WORKER_HOST_PROTOCOL}`);
    if (command === SHORT) {
      const look = createWorkerHostClient({ root: path.join(before.root, "data"), ptyModule: () => require.resolve("node-pty"), adopt: true });
      await until(async () => await look.prewarm() && (await look.panes())[0]?.mark?.kind === "D");
      look.close();
    }
    after(before);
    await until(() => !alive(before.host) && hostLockReleased(before.root));
    // Only a run that can be resumed would start its job again.
    const [run] = record(before.root);
    fs.writeFileSync(path.join(before.root, "pane-runs.json"), JSON.stringify([{ ...run, session: { engine: "codex", nativeId: run.id, source: "startup", lifecycle: "running", template: { executable: "codex", args: [] } } }]));
    const second = app(before.root, runtimeRoot);
    const resume = t.mock.method(second.host, "openForBot", async () => ({}));
    try {
      await taken(slot, second);
      await second.adopt({ wait: async () => { throw new Error("adoption retried"); } });
      assert.deepEqual([resume.mock.callCount(), second.notes.map((note) => note.text), record(before.root)], [0, [
        `FINISHED WHILE WINK WAS DOWN: KEEP-0 [pane ${pane.sessionId.slice(0, 8)}] ${command === GONE ? "exit 3" : "command ended"}, no report: its pane closed with the worker host.`,
      ], []]);
      assert.equal(fs.existsSync(path.join(slot, "ended", pane.sessionId)), false);
    } finally {
      await second.client.prewarm();
      await second.host.dispose();
      second.client.close();
    }
  });
}

test("a finished helper is neither started again nor called over while Windows holds its end, and is told once it can be read", { ...windows, timeout: 120_000 }, async (t) => {
  const before = await left(t, { command: GONE, typed: null });
  const [pane] = before.panes;
  await until(() => !alive(before.host) && hostLockReleased(before.root));
  const [run] = record(before.root);
  fs.writeFileSync(path.join(before.root, "pane-runs.json"), JSON.stringify([{ ...run, session: { engine: "codex", nativeId: run.id, source: "startup", lifecycle: "running", template: { executable: "codex", args: [] } } }]));
  const slot = path.join(before.root, "data", `v${WORKER_HOST_PROTOCOL}`);
  const folder = path.join(slot, "ended");
  const second = app(before.root, runtimeRoot);
  const exit = second.client.ended([pane.sessionId]).get(pane.sessionId);
  assert.equal(exit, 3);
  const save = (filed) => fs.writeFileSync(path.join(slot, "panes.json"), JSON.stringify({ panes: [{ id: pane.sessionId, exit, filed }] }));
  fs.writeFileSync(path.join(folder, pane.sessionId), JSON.stringify({ exit }));
  const locks = [fs.openSync(folder, fs.constants.O_RDONLY | 0x10000000), holdWorkerHostLock(path.join(folder, pane.sessionId))];
  const release = () => { for (const lock of locks.splice(0)) fs.closeSync(lock); };
  const resume = t.mock.method(second.host, "openForBot", async () => ({}));
  const waits = [];
  try {
    assert.throws(() => fs.readFileSync(path.join(folder, pane.sessionId), "utf8"), { code: "EBUSY" });
    // Until the host files the end separately, the saved pane still gives its exit.
    save(false);
    assert.equal(second.client.ended([pane.sessionId]).get(pane.sessionId), 3);
    save(true);
    assert.equal(second.client.ended([pane.sessionId]).get(pane.sessionId), "unknown");
    await second.adopt({ wait: async () => {
      waits.push([resume.mock.callCount(), second.notes.length, record(before.root).map((run) => run.id)]);
      release();
    } });
    assert.deepEqual(waits, [[0, 0, [pane.sessionId]]]);
    assert.deepEqual([resume.mock.callCount(), second.notes.map((note) => note.text), record(before.root)], [0, [
      `FINISHED WHILE WINK WAS DOWN: KEEP-0 [pane ${pane.sessionId.slice(0, 8)}] exit 3, no report: its pane closed with the worker host.`,
    ], []]);
  } finally {
    release();
    await second.client.prewarm();
    await second.host.dispose();
    second.client.close();
  }
});

test("a helper whose end cannot be read waits alone: once known it is offered again, and one its bot closed meanwhile is not told", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wink-worker-adopt-"));
  try {
    const file = path.join(root, "pane-runs.json");
    const [cut, held, closed] = [1, 2, 3].map((n) => `${n}1111111-aaaa-4bbb-8ccc-00000000000${n}`);
    fs.writeFileSync(file, JSON.stringify([cut, held, closed].map((id) => ({ id, botId: "bot-1", teacher: "bot-1", label: "RUN", cwd: root, spawnedAt: 1, state: "running", kept: true }))));
    const runs = createPaneRuns(file);
    const answers = [
      new Map([[held, "unknown"], [closed, "unknown"]]),
      new Map([[held, "unknown"], [closed, "unknown"]]),
      new Map([[closed, 3]]),
    ];
    const asked = [];
    const client = { left: () => "none", ended: (ids) => { asked.push(ids); return answers.shift(); }, clearEnded() {}, prewarm: async () => true, panes: async () => [], state: () => ({}) };
    const told = [];
    let waits = 0;
    await adoptWorkers({ client, runs, host: {}, recover: async (notes) => {
      told.push([[...notes].map(([, note]) => note.text), [...runs.restarted().values()].flat().map((run) => run.id)]);
      runs.forget("bot-1");
    }, wait: async () => { if (++waits === 2) runs.closed(closed); } });
    assert.deepEqual(told, [[[], [cut]], [[], [held]]]);
    assert.deepEqual(asked, [[cut, held, closed], [held, closed], [held, closed]]);
  } finally {
    await remove(root);
  }
});

for (const first of ["unknown", "kept"]) {
  test(`the finished pane check catches a wrong first "${first}" with no reachable host`, { ...windows, timeout: 120_000 }, async (t) => {
    await assert.rejects(finishedPane(t, first), /adoption retried: requested 30000 ms, worker host unreachable/);
  });
}

test("a missing record is not permission to end a live pane or show it to a bot", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wink-worker-adopt-"));
  t.after(() => remove(root));
  const runs = createPaneRuns(path.join(root, "pane-runs.json"));
  const calls = [];
  const client = { left: () => "kept", prewarm: async () => true, panes: async () => [{ id: "missing", tag: "bot-1" }],
    drop: (id) => calls.push(["drop", id]), attach: (id) => calls.push(["attach", id]) };
  await adoptWorkers({ client, runs });
  assert.deepEqual(calls, []);
});

test("a kept pane with a mismatched owner stays hidden and alive", { ...windows, timeout: 300_000 }, async (t) => {
  const before = await left(t, { count: 3, end: "kill" });
  const [stray, orphan, kept] = before.panes;
  fs.writeFileSync(path.join(before.root, "pane-runs.json"), JSON.stringify(record(before.root).filter((run) => run.id !== stray.sessionId).map((run) => run.id === orphan.sessionId ? { ...run, botId: "bot-gone" } : run)));
  const second = app(before.root, runtimeRoot, { names: { "bot-0": "Zero", "bot-1": "One" } });
  await second.adopt();
  assert.deepEqual(second.of("terminal:opened").map((pane) => pane.id), [kept.sessionId]);
  assert.equal(alive(stray.pid), true);
  assert.equal(alive(orphan.pid), true);
  assert.deepEqual([...second.runs.restarted().keys()], []);
  second.client.drop(stray.sessionId);
  second.client.drop(orphan.sessionId);
  await until(() => !alive(orphan.pid), 30_000);
  await until(async () => (await second.client.panes()).length === 1, 30_000);
  assert.deepEqual(second.of("terminal:opened").map((pane) => pane.id), [kept.sessionId]);
  assert.deepEqual(record(before.root).map((run) => run.id), [orphan.sessionId, kept.sessionId]);
  await closeAll(second, [kept]);
});

test("a held pane whose record was closed while the bot list loaded is dropped, not adopted", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wink-worker-adopt-"));
  try {
    const id = "11111111-aaaa-4bbb-8ccc-000000000001";
    const file = path.join(root, "pane-runs.json");
    fs.writeFileSync(file, JSON.stringify([{ id, botId: "bot-1", teacher: "bot-1", label: "HELD-1", cwd: root, spawnedAt: 1, state: "running", kept: true }]));
    const runs = createPaneRuns(file);
    const calls = [];
    const client = { left: () => "kept", ended: () => new Map(), prewarm: async () => true, panes: async () => [{ id }], attach: () => ({ pty: { detach() {} } }), drop: (dropped) => calls.push(["drop", dropped]), state: () => ({}) };
    const loaded = [{}, { "bot-1": "One" }];
    let recheck;
    const rechecked = new Promise((resolve) => { recheck = resolve; });
    await adoptWorkers({ client, runs, host: { adoptPane: (run) => { calls.push(["adopt", run.id]); return null; }, closeForBot: async () => {} }, botNames: async () => loaded.shift(), wait: () => rechecked, pacer: { wrap: (attached) => attached } });
    assert.equal(runs.closed(id), true);
    recheck();
    await until(() => calls.length, 5000);
    assert.deepEqual(calls, [["drop", id]]);
  } finally {
    await remove(root);
  }
});

test("a host the app cannot reach blocks both adoption and restart until it is gone", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wink-worker-adopt-"));
  try {
    const file = path.join(root, "pane-runs.json");
    fs.writeFileSync(file, JSON.stringify([{ id: "11111111-aaaa-4bbb-8ccc-000000000001", botId: "bot-1", teacher: "bot-1", label: "LOST-1", cwd: root, spawnedAt: 1, state: "running", kept: true }]));
    const runs = createPaneRuns(file);
    const calls = [];
    let state = "unknown";
    let tick;
    const client = { left: () => state, ended: () => new Map(), prewarm: async () => { calls.push("prewarm"); return false; }, panes: async () => [], attach: () => { calls.push("attach"); return null; }, drop: () => calls.push("drop"), state: () => ({ fault: { detail: "protocol 9" } }) };
    const kept = [];
    const done = adoptWorkers({ client, runs, host: { adoptPane: () => null, closeForBot: async () => {} }, recover: async (notes) => { kept.push([[...notes].map(([, note]) => `${note.pane.botId}: ${note.text}`), [...runs.restarted().keys()]]); }, wait: () => new Promise((resolve) => { tick = resolve; }) });
    await until(() => kept.length === 1 && tick);
    assert.deepEqual(kept[0], [["bot-1: WORKERS UNAVAILABLE: Wink cannot reach its background worker host, so it cannot tell whether these panes still run: LOST-1 [pane 11111111]. It does not restart them, and checks again every 30 s."], []]);
    const asked = tick;
    tick();
    await until(() => tick !== asked);
    assert.equal(kept.length, 1);
    state = "none";
    tick();
    await done;
    assert.deepEqual(kept[1], [[], ["bot-1"]]);
    assert.deepEqual(calls, ["prewarm"]);
  } finally {
    await remove(root);
  }
});

test("old output is handed on in short slices, in order, and live output goes straight through afterwards", async () => {
  let at = 0;
  const deferred = [];
  const pacer = createReplayPacer({ sliceMs: 8, clock: () => at, defer: (run) => deferred.push(run) });
  const listeners = {};
  let caughtUp;
  const pty = { pid: 42, onData: (listener) => { listeners.data = listener; }, onExit: (listener) => { listeners.exit = listener; }, onError: () => {}, detach: () => true };
  const paced = pacer.wrap({ pty, replayed: new Promise((resolve) => { caughtUp = resolve; }) });
  const seen = [];
  paced.pty.onData((text) => { at += 3; seen.push(text.length); });
  paced.pty.onExit((event) => seen.push(event));
  listeners.data("a".repeat(40 * 1024));
  listeners.data(`${"b".repeat(16 * 1024 - 1)}\u{1f600}`);
  assert.deepEqual([seen, paced.pty.pid, paced.pty.detach()], [[], 42, true]);
  caughtUp();
  await wait(0);
  const slices = [];
  while (deferred.length) {
    const before = seen.length;
    deferred.shift()();
    slices.push(seen.length - before);
  }
  assert.deepEqual(seen, [16384, 16384, 8192, 16383, 2]);
  assert.deepEqual(slices, [3, 2]);
  await paced.replayed;
  listeners.data("live");
  listeners.exit({ exitCode: 0 });
  assert.deepEqual(seen.slice(5), [4, { exitCode: 0 }]);
});

test("the kept note names each pane once by what happened to it", () => {
  const run = (label, engine) => ({ id: `${label.toLowerCase()}0000-0000`, label, engine });
  assert.equal(keptNoteText({ running: [run("FAST", "claude"), run("SCRAPE")], finished: [{ run: run("AUDIT"), reported: true, exitCode: null }, { run: run("SWEEP"), reported: false, exitCode: 0 }] }),
    "KEPT RUNNING: FAST [pane fast0000] (claude) still working; SCRAPE [pane scrape00] (script) still running.\nFINISHED WHILE WINK WAS DOWN: AUDIT [pane audit000] reported (report above); SWEEP [pane sweep000] exit 0, no report: read it, then close it.");
});
