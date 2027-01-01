import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createPaneRuns } from "./pane-runs.mjs";
import { adoptWorkers, createReplayPacer } from "./worker-host-adopt.mjs";
import { createTerminalHost, terminalEnvironment } from "./terminal-host.mjs";
import { createWorkerHostClient } from "./worker-host-client.mjs";
import { holdWorkerHostLock, workerHostLock, workerHostRecord, writeWorkerHostRecord } from "./worker-host-identity.mjs";
import { WORKER_HOST_PROTOCOL, keepRing, workerHostPeer, workerHostProof } from "./worker-host-protocol.mjs";

const require = createRequire(import.meta.url);
const windows = process.platform === "win32" ? {} : { skip: "the worker host ships on Windows first" };
const entry = fileURLToPath(new URL("./worker-host-entry.mjs", import.meta.url));
const shell = [path.join(process.env.ProgramFiles || "C:\\Program Files", "PowerShell", "7", "pwsh.exe"), path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")].find((file) => fs.existsSync(file));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
// Windows lets go of an ended host's files a moment after its pid is gone, and only the async remove retries.
const remove = (folder) => fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
const noLocal = () => { throw new Error("The pane fell back to a local terminal"); };

async function until(check, timeoutMs = 60_000) {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await wait(25)) {
    const value = await check();
    if (value) return value;
  }
  throw new Error("Timed out waiting for the worker host");
}

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wink-worker-host-"));
  const slot = path.join(root, `v${WORKER_HOST_PROTOCOL}`);
  const home = path.join(root, "home");
  for (const folder of ["Roaming", "Local"]) fs.mkdirSync(path.join(home, folder), { recursive: true });
  const hosts = [];
  const lines = [];
  const clients = [];
  const sockets = [];
  const undo = [];
  const launch = async ({ ptyModule, slot: folder, launch: record, env }) => {
    writeWorkerHostRecord(path.join(folder, "launch.json"), { ...record, ptyModule });
    const child = spawn(process.execPath, [entry, folder], { detached: true, windowsHide: true, stdio: "ignore", env });
    child.unref();
    hosts.push(child.pid);
    return { pid: child.pid, staged: { bin: false, js: false } };
  };
  const make = (extra = {}) => {
    const client = createWorkerHostClient({ root, ptyModule: () => require.resolve("node-pty"), install: path.join(root, "app"), launch, log: (line) => lines.push(line), ...options, ...extra });
    clients.push(client);
    return client;
  };
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    for (const client of clients) client.close();
    for (const step of undo) step();
    // A host that kept panes for an adopting app ends them for one that cannot adopt.
    const sweeper = createWorkerHostClient({ root, ptyModule: () => "", install: path.join(root, "app"), answerMs: 500, launch: async () => { throw new Error("No host left to sweep"); } });
    if (await sweeper.prewarm()) sweeper.close();
    await until(() => hosts.every((pid) => !alive(pid)), 15_000).catch(() => {});
    const left = hosts.filter(alive);
    if (left.length && workerHostLock(path.join(slot, "host.lock")) === "alive") for (const pid of left) process.kill(pid);
    await remove(root);
    assert.deepEqual(left, [], "every host ends by itself");
  });
  const env = { ...terminalEnvironment(process.env), USERPROFILE: home, HOME: home, APPDATA: path.join(home, "Roaming"), LOCALAPPDATA: path.join(home, "Local"), POWERSHELL_TELEMETRY_OPTOUT: "1", POWERSHELL_UPDATECHECK: "Off", WINK_TEST_CANARY: "canary-value" };
  const pane = (id, extra = {}) => ({ id, tag: "bot-1", shell, args: ["-NoLogo", "-NoProfile"], options: { cwd: root, env, cols: 80, rows: 24 }, ...extra });
  const hold = (file) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lock = holdWorkerHostLock(file);
    undo.push(() => fs.closeSync(lock));
  };
  return { root, slot, hosts, lines, sockets, undo, make, pane, hold };
}

function watch(pty) {
  const seen = { text: "" };
  pty.onData((text) => { seen.text += text; });
  return seen;
}

function localPty() {
  const listeners = new Set();
  const writes = [];
  return { pid: 4242, writes, emit: (text) => { for (const listener of listeners) listener(text); }, onData: (listener) => listeners.add(listener), onExit() {}, onError() {}, ready: Promise.resolve(), exited: new Promise(() => {}), write: async (input) => { writes.push(input); }, resize: async () => {}, kill: async () => {}, terminate() {} };
}

async function greet(f, { capabilities = [], event = () => {}, data = () => {} } = {}) {
  const record = workerHostRecord(path.join(f.slot, "host.json"));
  const socket = net.createConnection(record.pipe);
  f.sockets.push(socket);
  await once(socket, "connect");
  const peer = workerHostPeer(socket, { event, data });
  const nonce = randomUUID();
  const hello = await peer.request("hello", [{ protocol: WORKER_HOST_PROTOCOL, nonce }]);
  assert.equal(hello.proof, workerHostProof(record.secret, "host", nonce, hello.nonce));
  const welcome = await peer.request("auth", [{ proof: workerHostProof(record.secret, "client", nonce, hello.nonce), capabilities }]);
  return { peer, welcome, closed: once(socket, "close") };
}

async function fakeHost(f, commands = {}) {
  f.hold(path.join(f.slot, "host.lock"));
  const secret = "5".repeat(64);
  const pipe = `\\\\.\\pipe\\wink-worker-test-${randomUUID()}`;
  const seen = [];
  const open = new Set();
  const server = net.createServer((socket) => {
    open.add(socket);
    let challenge;
    const answers = {
      hello: (input) => ({ nonce: challenge = randomUUID(), proof: workerHostProof(secret, "host", input.nonce, challenge) }),
      auth: () => ({ epoch: 1, host: process.pid, capabilities: ["adopt"], panes: [] }),
      ...commands,
    };
    const peer = workerHostPeer(socket, { request(method, [input]) {
      seen.push([method, input?.id]);
      return Object.hasOwn(answers, method) ? answers[method](input, peer) : new Promise(() => {});
    } });
  });
  await new Promise((resolve) => server.listen(pipe, resolve));
  writeWorkerHostRecord(path.join(f.slot, "host.json"), { protocol: WORKER_HOST_PROTOCOL, pid: process.pid, nonce: "fake", secret, pipe });
  f.undo.push(() => {
    for (const socket of open) socket.destroy();
    server.close();
  });
  return { seen };
}

const control = (message) => {
  const body = Buffer.from(JSON.stringify(message));
  const head = Buffer.alloc(5);
  head.writeUInt32LE(body.length + 1);
  head[4] = 1;
  return Buffer.concat([head, body]);
};

function raw(f, pipe) {
  const socket = net.createConnection(pipe);
  f.sockets.push(socket);
  const caller = { socket, bytes: 0, frames: [], closed: once(socket, "close") };
  let buffered = Buffer.alloc(0);
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    caller.bytes += chunk.length;
    buffered = Buffer.concat([buffered, chunk]);
    while (buffered.length >= 4 && buffered.length >= 4 + buffered.readUInt32LE(0)) {
      const end = 4 + buffered.readUInt32LE(0);
      caller.frames.push(JSON.parse(buffered.toString("utf8", 5, end)));
      buffered = buffered.subarray(end);
    }
  });
  return caller;
}

const HASH = `${"A".repeat(43)}=`;
const marked = (id, kind, value) => `[Console]::Write("$([char]27)]133;${kind};${id};${value}$([char]7)")`;
const ended = (client) => [...client.ended()];

// A pane an app left behind; `act` types into it before the app goes.
async function leftPane(f, id, act, leaving = act === exits) {
  const app = f.make({ adopt: true });
  assert.equal(await app.prewarm(), true);
  const { pid } = app.state().host;
  const pane = app.spawn(f.pane(id), noLocal);
  await pane.ready;
  const sent = act(pane, app);
  // Let go first, so the app never hears of an end that follows.
  if (leaving) pane.detach();
  await sent;
  pane.detach();
  app.close();
  return { pid, gone: () => until(() => !alive(pid) && workerHostLock(path.join(f.slot, "host.lock")) === "dead") };
}
const exits = (pane) => pane.write("exit 3\r");
const types = (pane, app, id, kind, value) => pane.write(`${marked(id, kind, value)}\r`).then(() => until(async () => (await app.panes())[0]?.mark?.value === `${id};${value}`));
// What a host of an earlier version does to the slot: it saves its own panes and knows no other record.
const olderHost = (f, panes = []) => writeWorkerHostRecord(path.join(f.slot, "panes.json"), { host: 1, nonce: "older", panes });

test("an ended pane stays ended when an older host takes the slot over", { ...windows, timeout: 60_000 }, async (t) => {
  const f = fixture(t);
  await (await leftPane(f, "one", exits)).gone();
  assert.deepEqual(ended(f.make()), [["one", 3]]);
  olderHost(f, [{ id: "two", exit: null }]);
  assert.deepEqual(ended(f.make()), [["one", 3]]);
});

test("an end an older host saved outlives the next host of the slot", { ...windows, timeout: 60_000 }, async (t) => {
  const f = fixture(t);
  fs.mkdirSync(f.slot, { recursive: true });
  olderHost(f, [{ id: "one", exit: 3 }, { id: "two", exit: null }]);
  const app = f.make();
  assert.equal(await app.prewarm(), true);
  const pane = app.spawn(f.pane("later"), noLocal);
  await pane.ready;
  assert.deepEqual(ended(app), [["one", 3]]);
});

test("an ended pane stays ended when Windows holds the pane record", { ...windows, timeout: 60_000 }, async (t) => {
  const f = fixture(t);
  const held = await leftPane(f, "one", async () => {});
  f.hold(path.join(f.slot, "panes.json"));
  const app = await greet(f, { capabilities: ["adopt"] });
  await app.peer.write("one", "exit 3\r");
  await app.peer.request("detach");
  await held.gone();
  for (const step of f.undo.splice(0)) step();
  assert.deepEqual(ended(f.make()), [["one", 3]]);
});

test("a command that ended in an open shell stays ended when its host dies", { ...windows, timeout: 60_000 }, async (t) => {
  const f = fixture(t);
  const held = await leftPane(f, "one", async (pane, app) => {
    // The first prompt ends nothing.
    await types(pane, app, "one", "D", "0");
    assert.deepEqual(ended(app), []);
    await types(pane, app, "one", "C", HASH);
    await types(pane, app, "one", "D", "1");
  });
  process.kill(held.pid);
  await held.gone();
  assert.deepEqual(ended(f.make()), [["one", null]]);
  // An app before this record reads only the exit in panes.json.
  assert.equal(workerHostRecord(path.join(f.slot, "panes.json")).panes[0].exit, 0);
});

test("a pane at work when its host dies has not ended, whatever ran in it before", { ...windows, timeout: 60_000 }, async (t) => {
  const f = fixture(t);
  const held = await leftPane(f, "one", async (pane, app) => {
    await types(pane, app, "one", "C", HASH);
    await types(pane, app, "one", "D", "1");
    // The save that takes the end back may be refused.
    f.hold(path.join(f.slot, "panes.json"));
    const seen = watch(pane);
    await pane.write(marked("other", "C", HASH) + "\r");
    await until(() => seen.text.includes("]133;C;other;"));
    assert.equal((await app.panes())[0].mark.value, "one;1");
    await types(pane, app, "one", "C", HASH);
    await pane.write(marked("other", "D", "2") + "\r");
    await until(() => seen.text.includes("]133;D;other;"));
    assert.equal((await app.panes())[0].mark.value, "one;" + HASH);
  });
  process.kill(held.pid);
  await held.gone();
  for (const step of f.undo.splice(0)) step();
  assert.deepEqual(ended(f.make()), []);
});

const release = (f) => { for (const step of f.undo.splice(0)) step(); };
const endFile = (f, id) => path.join(f.slot, "ended", id);

// Windows may hold the file of an end while its pane goes back to work.
const AGAIN = {
  "runs a second command": async (f, pane, app) => {
    await types(pane, app, "one", "C", HASH);
    await types(pane, app, "one", "D", "1");
    f.hold(endFile(f, "one"));
    await types(pane, app, "one", "C", HASH);
  },
  "starts again under its id": async (f, pane, app) => {
    const sent = exits(pane);
    pane.detach();
    await sent;
    await until(async () => (await app.panes())[0]?.exit === 3);
    f.hold(endFile(f, "one"));
    app.drop("one");
    await until(async () => !(await app.panes()).length);
    const second = app.spawn(f.pane("one"), noLocal);
    await second.ready;
    await types(second, app, "one", "C", HASH);
    second.detach();
  },
};
for (const [name, act] of Object.entries(AGAIN)) {
  test(`a pane that ${name} has not ended when the file of its first end could not be removed`, { ...windows, timeout: 60_000 }, async (t) => {
    const f = fixture(t);
    const held = await leftPane(f, "one", (pane, app) => act(f, pane, app));
    process.kill(held.pid);
    await held.gone();
    release(f);
    assert.deepEqual(ended(f.make()), []);
    // The next host replaces the pane record that tells the old end from a new one.
    const app = f.make();
    assert.equal(await app.prewarm(), true);
    await app.spawn(f.pane("later"), noLocal).ready;
    assert.deepEqual(ended(app), []);
  });
}

// An exclusive handle on the folder: nobody can list it, but a file in it still opens by its name.
const holdFolder = (f) => {
  const folder = path.join(f.slot, "ended");
  const lock = fs.openSync(folder, fs.constants.O_RDONLY | 0x10000000);
  f.undo.push(() => fs.closeSync(lock));
  assert.throws(() => fs.readdirSync(folder), { code: "EBUSY" });
};

test("an end is found by its name, or is not known, while Windows holds the folder of ends", { ...windows, timeout: 60_000 }, async (t) => {
  const f = fixture(t);
  await (await leftPane(f, "one", exits)).gone();
  const app = f.make();
  const asked = () => [...app.ended(["one", "cut-off"])];
  olderHost(f);
  holdFolder(f);
  assert.deepEqual(asked(), [["one", 3]]);
  f.hold(endFile(f, "one"));
  assert.deepEqual(asked(), [["one", "unknown"]]);
  release(f);
  assert.deepEqual(asked(), [["one", 3]]);
});

test("a pane back at work has not ended when a new host starts while Windows holds the file of its first end", { ...windows, timeout: 60_000 }, async (t) => {
  const f = fixture(t);
  const held = await leftPane(f, "one", (pane, app) => AGAIN["runs a second command"](f, pane, app));
  process.kill(held.pid);
  await held.gone();
  const app = f.make();
  assert.deepEqual(ended(app), [["one", "unknown"]]);
  assert.equal(await app.prewarm(), true);
  await app.spawn(f.pane("later"), noLocal).ready;
  assert.deepEqual(ended(app), [["one", "unknown"]]);
  release(f);
  assert.deepEqual(ended(app), []);
});

// An app before the end files reads only the exit in panes.json.
const savedExit = (f) => workerHostRecord(path.join(f.slot, "panes.json")).panes[0].exit;
for (const [name, next] of [
  ["the app asks for anything", (pane, app) => app.panes()],
  ["the pane prints", (pane) => pane.write("\r")],
  ["the app leaves", () => {}],
]) {
  test(`a pane record Windows refused is saved with the newest state once ${name}`, { ...windows, timeout: 60_000 }, async (t) => {
    const f = fixture(t);
    const held = await leftPane(f, "one", async (pane, app) => {
      await types(pane, app, "one", "C", HASH);
      await types(pane, app, "one", "D", "1");
      f.hold(path.join(f.slot, "panes.json"));
      await types(pane, app, "one", "C", HASH);
      release(f);
      assert.equal(savedExit(f), 0);
      await next(pane, app);
      if (name !== "the app leaves") await until(() => savedExit(f) === null, 5_000);
    });
    await until(() => savedExit(f) === null, 5_000);
    process.kill(held.pid);
    await held.gone();
  });
}

for (const [name, act, exit] of [
  ["a shell that exited", exits, 3],
  ["a command that ended in an open shell", (pane, app) => types(pane, app, "one", "C", HASH).then(() => types(pane, app, "one", "D", "1")), null],
]) {
  test(`${name} stays ended when only the pane record could be written`, { ...windows, timeout: 60_000 }, async (t) => {
    const f = fixture(t);
    const block = () => {
      fs.rmSync(path.join(f.slot, "ended"), { recursive: true, force: true });
      fs.writeFileSync(path.join(f.slot, "ended"), "");
    };
    const held = await leftPane(f, "one", (pane, app) => { block(); return act(pane, app); }, act === exits);
    if (act !== exits) process.kill(held.pid);
    await held.gone();
    assert.deepEqual(ended(f.make()), [["one", exit]]);
  });
}

test("an app clears the end it is done with and no other", { ...windows, timeout: 60_000 }, async (t) => {
  const f = fixture(t);
  await (await leftPane(f, "one", exits)).gone();
  fs.writeFileSync(endFile(f, "two"), JSON.stringify({ exit: "bad" }));
  const app = f.make();
  assert.deepEqual(ended(app), [["one", 3], ["two", null]]);
  app.clearEnded("one");
  assert.deepEqual(ended(app), [["two", null]]);
});

test("a host that starts drops the ends nobody asked about for 30 days", { ...windows, timeout: 60_000 }, async (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.slot, "ended"), { recursive: true });
  for (const [id, days] of [["old", 31], ["new", 29]]) {
    fs.writeFileSync(endFile(f, id), JSON.stringify({ exit: 3 }));
    const at = new Date(Date.now() - days * 24 * 60 * 60_000);
    fs.utimesSync(endFile(f, id), at, at);
  }
  const app = f.make();
  assert.equal(await app.prewarm(), true);
  assert.deepEqual(ended(app), [["new", 3]]);
});

test("an end file that is gone when a host starts does not keep the others", { ...windows, timeout: 60_000 }, async (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.slot, "ended"), { recursive: true });
  // Listed first, but there is nothing behind it.
  fs.symlinkSync(path.join(f.root, "no", "thing"), endFile(f, "a"), "junction");
  fs.writeFileSync(endFile(f, "old"), JSON.stringify({ exit: 3 }));
  const at = new Date(Date.now() - 31 * 24 * 60 * 60_000);
  fs.utimesSync(endFile(f, "old"), at, at);
  const app = f.make();
  assert.equal(await app.prewarm(), true);
  assert.equal(fs.existsSync(endFile(f, "old")), false);
});

test("a pane's ring holds only the output it still counts", () => {
  const pane = { seq: 0, ring: [], head: 0, bytes: 0 };
  for (let index = 0; index < 1024; index++) keepRing(pane, Buffer.alloc(64 * 1024), 256 * 1024);
  const held = pane.ring.reduce((sum, item) => sum + (item?.bytes.length ?? 0), 0);
  assert.deepEqual([pane.seq, pane.bytes, held, pane.ring[pane.head].seq], [1024, 256 * 1024, 256 * 1024, 1021]);
});

test("a real shell runs in the host: output, input once, resize, mark and exit code", { ...windows, timeout: 120_000 }, async (t) => {
  const f = fixture(t);
  const client = f.make();
  assert.equal(await client.prewarm(), true);
  assert.match(f.lines[0], /^worker host ready pid=\d+ launch=\d+ms staged=none$/);
  assert.deepEqual(client.state().host.pid, f.hosts[0]);
  const pane = client.spawn(f.pane("pane-1"), noLocal);
  const seen = watch(pane);
  const exit = new Promise((resolve) => pane.onExit(resolve));
  await pane.ready;
  assert.equal(alive(pane.pid), true);
  assert.equal(client.state().panes, 1);
  const saved = workerHostRecord(path.join(f.slot, "panes.json"));
  assert.deepEqual(Object.keys(saved.panes[0]), ["id", "pid", "start", "ready", "exit", "open", "turn", "filed", "tag"]);
  assert.deepEqual([saved.host, saved.panes[0].id, saved.panes[0].pid, saved.panes[0].exit, saved.panes[0].tag], [f.hosts[0], "pane-1", pane.pid, null, "bot-1"]);
  assert.ok(!fs.readFileSync(path.join(f.slot, "panes.json"), "utf8").includes("canary-value"));
  await pane.resize(123, 30);
  await pane.write('Write-Output ("WIDE=" + $Host.UI.RawUI.WindowSize.Width)\r');
  await until(() => seen.text.includes("WIDE=123"));
  await pane.write('Write-Output ("SUM=" + (40 + 2) + "; canary " + $env:WINK_TEST_CANARY)\r');
  await until(() => seen.text.includes("SUM=42; canary canary-value"));
  await pane.write('[Console]::Write("$([char]27)]133;C;pane-1;$([char]7)$([char]27)]133;D;abc;7$([char]7)"); Write-Output ("DONE=" + (1 + 1))\r');
  await until(() => seen.text.includes("DONE=2"));
  assert.equal(seen.text.match(/SUM=42/g).length, 1);
  const [listed] = await until(async () => {
    const panes = await client.panes();
    return panes[0]?.mark ? panes : null;
  });
  assert.deepEqual([listed.id, listed.pid, listed.cols, listed.rows, listed.tag, listed.exit], ["pane-1", pane.pid, 123, 30, "bot-1", null]);
  assert.deepEqual([listed.mark.kind, listed.mark.value], ["C", "pane-1;"]);
  assert.ok(listed.input >= listed.start && listed.output >= listed.start && listed.seq > 0);
  await pane.write("exit 7\r");
  assert.deepEqual(await exit, { exitCode: 7 });
  await pane.exited;
  assert.equal(alive(pane.pid), false);
  assert.equal(client.state().panes, 0);
  await until(async () => !(await client.panes()).length);
  assert.deepEqual(workerHostRecord(path.join(f.slot, "panes.json")).panes, []);
  const closedAt = Date.now();
  client.close();
  await until(() => !alive(f.hosts[0]), 5_000);
  assert.ok(Date.now() - closedAt < 2_000, `empty host left after ${Date.now() - closedAt} ms`);
});

test("kill stops a hosted shell, and an app that cannot adopt takes its panes with it", { ...windows, timeout: 120_000 }, async (t) => {
  const f = fixture(t);
  const client = f.make();
  assert.equal(await client.prewarm(), true);
  const first = client.spawn(f.pane("kill-me"), noLocal);
  const second = client.spawn(f.pane("left-behind"), noLocal);
  assert.equal(client.spawn(f.pane("kill-me"), noLocal), null);
  await Promise.all([first.ready, second.ready]);
  const exit = new Promise((resolve) => first.onExit(resolve));
  await first.kill();
  assert.ok(Number.isInteger((await exit).exitCode));
  await first.exited;
  assert.equal(alive(first.pid), false);
  assert.equal(alive(second.pid), true);
  const errors = [];
  second.onError((error) => errors.push(error.message));
  const left = new Promise((resolve) => second.onExit(resolve));
  client.close();
  assert.deepEqual(await left, { exitCode: 1 });
  assert.match(errors[0], /^Worker host lost/);
  assert.equal(second.released(), true);
  assert.equal(first.released(), false);
  await assert.rejects(second.write("x"), /Terminal has exited/);
  await until(() => !alive(second.pid) && workerHostRecord(path.join(f.slot, "panes.json")).panes.length === 0);
  const goneAt = Date.now();
  await until(() => !alive(f.hosts[0]), 5_000);
  assert.ok(Date.now() - goneAt < 2_000, `host left ${Date.now() - goneAt} ms after its last pane`);
  assert.equal(f.lines.length, 1);
});

test("a shell that cannot start in the host opens locally", { ...windows, timeout: 60_000 }, async (t) => {
  const f = fixture(t);
  const client = f.make();
  assert.equal(await client.prewarm(), true);
  const local = localPty();
  const pane = client.spawn(f.pane("no-shell", { shell: path.join(f.root, "missing.exe") }), () => local);
  await pane.ready;
  assert.equal(pane.pid, local.pid);
  assert.equal(pane.detach(), false);
  assert.match(f.lines[1], /^worker host failed to start a pane \(.+\): panes open locally$/);
  await until(async () => !(await client.panes()).length);
  assert.equal(client.state().panes, 0);
});

test("an adopting app finds its pane again and replays the ring from a seq", { ...windows, timeout: 180_000 }, async (t) => {
  const f = fixture(t);
  const before = f.make({ adopt: true });
  assert.equal(await before.prewarm(), true);
  const pane = before.spawn(f.pane("kept"), noLocal);
  const seen = watch(pane);
  await pane.ready;
  await pane.write('Write-Output ("ONE=" + (1 + 1))\r');
  await until(() => seen.text.includes("ONE=2"));
  const [{ seq }] = await before.panes();
  assert.equal(pane.detach(), true);
  before.close();
  assert.equal(alive(pane.pid), true);

  const after = f.make({ adopt: true });
  assert.equal(await after.prewarm(), true);
  assert.equal(f.hosts.length, 1);
  assert.match(f.lines.at(-1), /^worker host ready pid=\d+ already running$/);
  assert.deepEqual((await after.panes()).map((listed) => listed.id), ["kept"]);
  const tail = after.attach("kept", seq);
  const later = watch(tail.pty);
  assert.equal((await tail.replay).truncated, false);
  assert.equal(tail.pty.pid, pane.pid);
  await tail.pty.write('Write-Output ("TWO=" + (2 + 2))\r');
  await until(() => later.text.includes("TWO=4"));
  assert.ok(!later.text.includes("ONE=2"));
  assert.equal(tail.pty.detach(), true);

  const whole = after.attach("kept");
  const all = watch(whole.pty);
  assert.equal((await whole.replay).truncated, false);
  await until(() => all.text.includes("TWO=4"));
  assert.ok(all.text.includes("ONE=2") && all.text.indexOf("ONE=2") < all.text.indexOf("TWO=4"));
  await whole.pty.write('Write-Output ("x" * 300000)\r');
  await until(() => all.text.length > 300_000, 90_000);
  assert.equal(whole.pty.detach(), true);

  const cut = after.attach("kept");
  const rest = watch(cut.pty);
  const reply = await cut.replay;
  assert.equal(reply.truncated, true);
  assert.ok(reply.first > 1);
  await until(() => rest.text.length > 200_000);
  assert.ok(!rest.text.includes("ONE=2"));
  assert.ok((await after.panes())[0].bytes <= 256 * 1024);
  after.close();

  const plain = f.make();
  assert.equal(await plain.prewarm(), true);
  assert.deepEqual(await plain.panes(), []);
  await until(() => !alive(pane.pid));
});

test("a kept pane's old output comes back with the size each piece was written at", { ...windows, timeout: 120_000 }, async (t) => {
  const f = fixture(t);
  const before = f.make({ adopt: true });
  assert.equal(await before.prewarm(), true);
  const script = "'WIDE=1'; while ([Console]::WindowWidth -ne 48) { [Threading.Thread]::Sleep(20) }; 'NARROW=1'; while (1) { [Threading.Thread]::Sleep(200) }";
  const pane = before.spawn(f.pane("kept", { args: ["-NoLogo", "-NoProfile", "-Command", script] }), noLocal);
  const seen = watch(pane);
  await until(() => seen.text.includes("WIDE=1"));
  await pane.resize(48, 24);
  await until(() => seen.text.includes("NARROW=1"));
  assert.equal(pane.detach(), true);
  before.close();
  const after = f.make({ adopt: true });
  assert.equal(await after.prewarm(), true);
  const { pty, replayed } = after.attach("kept");
  let size;
  const at = {};
  pty.onSize((next) => { size = next.cols; });
  pty.onData((text) => { for (const word of ["WIDE=1", "NARROW=1"]) if (text.includes(word)) at[word] = size; });
  await replayed;
  assert.deepEqual(at, { "WIDE=1": 80, "NARROW=1": 48 });
  await pty.terminate();
});

test("a bot reads a pane taken back at the width each line was written at", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wink-worker-host-"));
  const file = path.join(root, "pane-runs.json");
  const run = { id: "wider", botId: "bot", cwd: root, spawnedAt: Date.now(), worker: { shell: "pwsh" } };
  createPaneRuns(file).started(run);
  const runs = createPaneRuns(file);
  const host = createTerminalHost({ owner: () => ({ id: 7, send() {} }), paneRuns: runs });
  t.after(async () => { await host.dispose(); await remove(root); });
  const on = {};
  const pty = { pid: 4242, hosted: () => true, released: () => false, detach: () => true, endSaved() {}, resize: async () => {}, write: async () => {}, kill: async () => {}, terminate: async () => {} };
  for (const name of ["Data", "Size", "Exit", "Error", "Detach"]) pty[`on${name}`] = (listener) => { on[name] = listener; };
  const adopted = host.adoptPane(runs.left()[0], { start: run.spawnedAt, cols: 48, rows: 24 }, { pty, replayed: Promise.resolve() });
  const wide = `left${"-".repeat(65)}right`;
  on.Size({ cols: 120, rows: 24 });
  on.Data(`${wide}\r\n`.repeat(30));
  on.Size({ cols: 48, rows: 24 });
  on.Data(wide);
  await adopted;
  const read = host.readBot("bot", { sessionId: run.id });
  assert.equal(read.recentText.split("\n")[0], wide);
  assert.deepEqual(read.screenText.split("\n").slice(-2), [wide.slice(0, 48), wide.slice(48)]);
  assert.equal(read.cols, 48);
});

for (const older of [false, true]) test(`a pane taken back names its sizes (host of an older version: ${older})`, windows, async (t) => {
  const f = fixture(t);
  const run = { id: "sized", botId: "bot", cwd: f.root, spawnedAt: Date.now(), worker: { shell: "pwsh" } };
  const file = path.join(f.root, "pane-runs.json");
  createPaneRuns(file).started(run);
  const runs = createPaneRuns(file);
  const pane = { pid: 4242, seq: 3, exit: null, start: run.spawnedAt, cols: 100, rows: 24 };
  await fakeHost(f, {
    list: () => [],
    attach({ id }, peer) {
      setImmediate(() => ["wide", "narrow", "er"].forEach((text, n) => peer.data(id, n + 1, Buffer.from(text))));
      return older ? pane : { ...pane, sizes: [{ seq: 1, cols: 120, rows: 24 }, { seq: 2, cols: 48, rows: 24 }] };
    },
  });
  const client = f.make({ adopt: true });
  assert.equal(await client.prewarm(), true);
  const host = createTerminalHost({ owner: () => ({ id: 7, send() {} }), paneRuns: runs });
  await host.adoptPane(runs.left()[0], pane, createReplayPacer().wrap(client.attach(run.id)));
  const { snapshot, stop } = host.watchBot("bot", run.id, { send: () => 0, end() {}, drop() {} });
  stop();
  assert.equal(snapshot.output, "widenarrower");
  assert.deepEqual(snapshot.sizes, older ? undefined : [{ at: 0, cols: 120, rows: 24 }, { at: 4, cols: 48, rows: 24 }, { at: 12, cols: 100, rows: 24 }]);
  await host.dispose();
});

test("a pane that ended is told as gone to a controller, and an attach hands on its old output before its end", { ...windows, timeout: 120_000 }, async (t) => {
  const f = fixture(t);
  const before = f.make({ adopt: true });
  assert.equal(await before.prewarm(), true);
  const pane = before.spawn(f.pane("ending"), noLocal);
  const seen = watch(pane);
  await pane.ready;
  await pane.write('Write-Output ("END=" + (5 + 5))\r');
  await until(() => seen.text.includes("END=10"));
  assert.equal(pane.detach(), true);
  before.close();

  const order = [];
  let output = "";
  const after = await greet(f, {
    capabilities: ["adopt"],
    event: (name, value) => { if (value?.id === "ending") order.push(name); },
    data: (_id, _seq, text) => {
      output += text;
      if (order.at(-1) !== "data") order.push("data");
    },
  });
  await after.peer.write("ending", "exit 3\r");
  // A dropped pane is forgotten on this gone, so it reaches a controller that never attached.
  await until(() => order.at(-1) === "gone");
  assert.deepEqual(order.splice(0), ["exit", "gone"]);
  await after.peer.request("attach", [{ id: "ending" }]);
  await until(() => order.at(-1) === "gone");
  assert.deepEqual(order, ["data", "exit", "gone"]);
  assert.ok(output.includes("END=10"));
});

test("a second controller fences the first", { ...windows, timeout: 120_000 }, async (t) => {
  const f = fixture(t);
  const starter = f.make({ adopt: true });
  assert.equal(await starter.prewarm(), true);
  const pane = starter.spawn(f.pane("shared"), noLocal);
  await pane.ready;
  pane.detach();
  starter.close();

  const fenced = [];
  const first = await greet(f, { capabilities: ["adopt"], event: (name, value) => fenced.push([name, value]) });
  assert.deepEqual(first.welcome.panes.map((listed) => listed.id), ["shared"]);
  await first.peer.request("attach", [{ id: "shared" }]);
  let output = "";
  const second = await greet(f, { capabilities: ["adopt"], data: (_id, _seq, text) => { output += text; } });
  assert.equal(second.welcome.epoch, first.welcome.epoch + 1);
  await until(() => fenced.length);
  assert.deepEqual(fenced[0], ["fenced", { epoch: second.welcome.epoch }]);
  await assert.rejects(first.peer.write("shared", "x"), /fenced/);
  await assert.rejects(first.peer.request("list"), /fenced/);
  await first.closed;
  await second.peer.request("attach", [{ id: "shared" }]);
  await second.peer.write("shared", 'Write-Output ("B=" + (3 + 4))\r');
  await until(() => output.includes("B=7"));
  assert.equal(await second.peer.request("detach"), true);
  await assert.rejects(second.peer.request("list"), /fenced/);
  assert.equal(alive(pane.pid), true);

  const app = f.make({ adopt: true });
  assert.equal(await app.prewarm(), true);
  const held = app.attach("shared");
  await held.replay;
  const errors = [];
  held.pty.onError((error) => errors.push(error.message));
  const detach = new Promise((resolve) => held.pty.onDetach(resolve));
  const last = await greet(f);
  assert.deepEqual(last.welcome.panes, []);
  assert.match((await detach).message, /another Wink took over/);
  assert.deepEqual(errors, []);
  assert.equal(held.pty.released(), true);
  assert.equal(app.state().connected, false);
  assert.equal(await app.prewarm(), false);
  assert.equal(app.spawn(f.pane("late"), noLocal), null);
  assert.equal(f.lines.filter((line) => line === "worker host missing (another Wink took over the worker host): hosted panes unavailable").length, 1);
  await until(() => !alive(pane.pid));
});

for (const gone of [true, false]) {
  test(`a busy host lock ${gone ? "does not keep a dead host's panes running" : "keeps a live host's panes for adoption"}`, windows, async t => {
    const f = fixture(t, { adopt: true });
    let pid = process.pid;
    if (gone) {
      const child = spawn(process.execPath, ["--version"], { windowsHide: true, stdio: "ignore" });
      await once(child, "exit");
      pid = child.pid;
    }
    let disconnect;
    await fakeHost(f, {
      auth: () => ({ epoch: 1, host: pid, capabilities: ["adopt"], panes: [] }),
      spawn({ id }, peer) {
        disconnect = () => peer.close();
        queueMicrotask(() => peer.emit("ready", { id, pid: 4242 }));
        return true;
      },
    });
    const client = f.make();
    const pane = await client.open(f.pane("work"));
    await pane.ready;
    const events = [];
    pane.onExit(({ exitCode }) => events.push(exitCode));
    pane.onDetach(() => events.push("detached"));
    client.onDisconnect((ids) => events.push(ids));
    disconnect();
    await pane.exited;
    assert.deepEqual(events, gone ? [1] : ["detached", ["work"]]);
  });
}

test("a durable launch connects before spawning and never substitutes an in-app shell", windows, async t => {
  const f = fixture(t, { adopt: true });
  const fake = await fakeHost(f, {
    spawn({ id }, peer) {
      if (id === "full") throw new Error("Worker host is full");
      queueMicrotask(() => peer.emit("ready", { id, pid: 4242 }));
      return true;
    },
    kill: () => true,
  });
  const client = f.make();
  const pane = await client.open(f.pane("early"));
  await pane.ready;
  assert.equal(pane.hosted(), true);
  assert.ok(fake.seen.some(([method, id]) => method === "spawn" && id === "early"));
  const refused = await client.open(f.pane("full"));
  await assert.rejects(refused.ready, /unavailable|full/);
});

test("a host that cannot start leaves panes local and says so once", windows, async (t) => {
  const f = fixture(t, { retryMs: 0, launch: async () => { throw new Error("runtime copy failed"); } });
  const client = f.make();
  assert.equal(client.spawn(f.pane("early"), noLocal), null);
  assert.equal(await client.prewarm(), false);
  assert.equal(client.spawn(f.pane("later"), noLocal), null);
  assert.equal(await client.prewarm(), false);
  assert.deepEqual(f.lines, ["worker host missing (runtime copy failed): panes open locally"]);
  assert.deepEqual(client.state(), { connected: false, stalled: false, fault: { reason: "missing", detail: "runtime copy failed" }, host: null, panes: 0 });
  assert.equal(f.make({ platform: "linux" }).spawn(f.pane("elsewhere"), noLocal), null);
  assert.equal(await f.make({ platform: "darwin" }).prewarm(), false);
  assert.equal(f.lines.length, 1);
});

test("the host refuses to run from inside the app folder", { ...windows, timeout: 60_000 }, async (t) => {
  const f = fixture(t, { install: path.dirname(process.execPath), publishMs: 3_000 });
  const client = f.make();
  assert.equal(await client.prewarm(), false);
  assert.deepEqual(f.lines, ["worker host missing (host did not start): panes open locally"]);
  assert.match(fs.readFileSync(path.join(f.slot, "host-errors.log"), "utf8"), /Worker host runtime is inside the app folder/);
  assert.equal(alive(f.hosts[0]), false);
});

test("a host that died leaves its record, and the next host is still found while that record is being read", { ...windows, timeout: 60_000 }, async (t) => {
  const f = fixture(t, { publishMs: 5_000 });
  const dead = path.join(f.slot, "host.json");
  fs.mkdirSync(f.slot, { recursive: true });
  writeWorkerHostRecord(dead, { protocol: WORKER_HOST_PROTOCOL, pid: 1, nonce: "dead", secret: "5".repeat(64), pipe: `\\\\.\\pipe\\wink-worker-test-${randomUUID()}` });
  // The app's own wait reads this file while the new host publishes; a busy app keeps it open across that.
  const reading = fs.openSync(dead, "r");
  f.undo.push(() => fs.closeSync(reading));
  const client = f.make();
  assert.equal(await client.prewarm(), true);
  assert.equal(workerHostRecord(dead).pid, f.hosts[0]);
  const pane = client.spawn(f.pane("pane-1"), noLocal);
  await pane.ready;
  assert.equal(pane.hosted(), true);
});

// An app before this fix launched over a dead host's record without clearing it, and the host could not rename its own over it.
async function strandedHost(f) {
  const dead = path.join(f.slot, "host.json");
  fs.mkdirSync(f.slot, { recursive: true });
  writeWorkerHostRecord(dead, { protocol: WORKER_HOST_PROTOCOL, pid: 1, nonce: "dead", secret: "5".repeat(64), pipe: `\\\\.\\pipe\\wink-worker-test-${randomUUID()}` });
  const reading = fs.openSync(dead, "r");
  f.undo.push(() => fs.closeSync(reading));
  const nonce = randomUUID();
  const launch = { nonce, secret: "6".repeat(64), pipe: `\\\\.\\pipe\\wink-worker-test-${nonce}`, install: path.join(f.root, "app"), ptyModule: require.resolve("node-pty") };
  writeWorkerHostRecord(path.join(f.slot, "launch.json"), launch);
  const orphan = spawn(process.execPath, [entry, f.slot], { detached: true, windowsHide: true, stdio: "ignore" });
  orphan.unref();
  f.hosts.push(orphan.pid);
  await until(() => fs.existsSync(path.join(f.slot, "host-errors.log")));
  assert.match(fs.readFileSync(path.join(f.slot, "host-errors.log"), "utf8"), /EPERM: operation not permitted, rename/);
  assert.equal(workerHostLock(path.join(f.slot, "host.lock")), "alive");
  return orphan.pid;
}

// A host an earlier app launched and then gave up on: it read its launch record in time but takes the slot only now.
async function lateHost(f) {
  const nonce = randomUUID();
  writeWorkerHostRecord(path.join(f.slot, "launch.json"), { nonce, secret: "7".repeat(64), pipe: `\\\\.\\pipe\\wink-worker-test-${nonce}`, install: path.join(f.root, "app"), ptyModule: require.resolve("node-pty") });
  const late = spawn(process.execPath, [entry, f.slot], { detached: true, windowsHide: true, stdio: "ignore" });
  late.unref();
  f.hosts.push(late.pid);
  await until(() => workerHostRecord(path.join(f.slot, "host.json"))?.pid === late.pid && !fs.existsSync(path.join(f.slot, "launch.json")));
  return late.pid;
}

test("a host whose record never landed is reached on the pipe it was launched with", { ...windows, timeout: 60_000 }, async (t) => {
  const f = fixture(t);
  const orphan = await strandedHost(f);
  const client = f.make({ adopt: true });
  assert.equal(await client.prewarm(), true);
  assert.equal(client.state().host.pid, orphan);
  const pane = client.spawn(f.pane("pane-1"), noLocal);
  await pane.ready;
  assert.equal(pane.hosted(), true);
  assert.deepEqual(f.lines, [`worker host ready pid=${orphan} already running`]);
});

test("another install sharing the profile does not take over a host it did not launch", { ...windows, timeout: 60_000 }, async (t) => {
  const f = fixture(t);
  const orphan = await strandedHost(f);
  const stranger = f.make({ adopt: true, install: path.join(f.root, "other-app") });
  assert.equal(await stranger.prewarm(), false);
  assert.equal(stranger.state().host, null);
  assert.equal(workerHostLock(path.join(f.slot, "host.lock")), "alive");
  assert.ok(fs.existsSync(path.join(f.slot, "launch.json")));
  const own = f.make({ adopt: true });
  assert.equal(await own.prewarm(), true);
  assert.equal(own.state().host.pid, orphan);
});

test("a late host that takes the slot while the next app clears a dead record keeps its own", { ...windows, timeout: 60_000 }, async (t) => {
  const f = fixture(t, { publishMs: 3_000 });
  const record = path.join(f.slot, "host.json");
  fs.mkdirSync(f.slot, { recursive: true });
  writeWorkerHostRecord(record, { protocol: WORKER_HOST_PROTOCOL, pid: 1, nonce: "dead", secret: "5".repeat(64), pipe: `\\\\.\\pipe\\wink-worker-test-${randomUUID()}` });
  // The late host publishes after the app found host.lock free and before it launches its own.
  const readdir = fs.promises.readdir;
  let late = null;
  fs.promises.readdir = async (folder, ...rest) => {
    if (folder === f.root && !late) late = await lateHost(f);
    return readdir(folder, ...rest);
  };
  f.undo.push(() => { fs.promises.readdir = readdir; });
  const next = f.make();
  assert.equal(await next.prewarm(), false);
  fs.promises.readdir = readdir;
  assert.equal(workerHostRecord(record)?.pid, late);
  const after = f.make();
  assert.equal(await after.prewarm(), true);
  assert.equal(after.state().host.pid, late);
});

test("a launch refused by a late host does not hide that host from the next app", { ...windows, timeout: 60_000 }, async (t) => {
  const f = fixture(t, { publishMs: 3_000 });
  let late = null;
  const launches = [];
  const contender = f.make({ launch: async (input) => {
    late = await lateHost(f);
    // This app's own host then finds host.lock taken and leaves; its launch record stays behind.
    writeWorkerHostRecord(path.join(input.slot, "launch.json"), { ...input.launch, ptyModule: input.ptyModule });
    const child = spawn(process.execPath, [entry, input.slot], { detached: true, windowsHide: true, stdio: "ignore" });
    launches.push(once(child, "exit"));
    f.hosts.push(child.pid);
    return { pid: child.pid, staged: {} };
  } });
  assert.equal(await contender.prewarm(), false);
  assert.deepEqual((await launches[0]).slice(0, 1), [1]);
  assert.ok(fs.existsSync(path.join(f.slot, "launch.json")));
  assert.equal(workerHostRecord(path.join(f.slot, "host.json"))?.pid, late);
  const next = f.make();
  assert.equal(await next.prewarm(), true);
  assert.equal(next.state().host.pid, late);
  const pane = next.spawn(f.pane("pane-1"), noLocal);
  await pane.ready;
  assert.equal(pane.hosted(), true);
});

test("a host of an unknown version is left alone", windows, async (t) => {
  let launched = 0;
  const f = fixture(t, { launch: async () => { launched++; throw new Error("Launched over a live host"); } });
  f.hold(path.join(f.slot, "host.lock"));
  assert.equal(await f.make().prewarm(), false);
  writeWorkerHostRecord(path.join(f.slot, "host.json"), { protocol: 99, pipe: "\\\\.\\pipe\\wink-worker-test-none", secret: "5".repeat(64) });
  const client = f.make();
  assert.equal(await client.prewarm(), false);
  assert.equal(client.spawn(f.pane("pane-1"), noLocal), null);
  assert.deepEqual(f.lines, ["worker host unknown version (no host record): panes open locally", "worker host unknown version (protocol 99): panes open locally"]);
  assert.equal(launched, 0);
});

test("two older hosts still running are the cap", windows, async (t) => {
  let launched = 0;
  const f = fixture(t, { launch: async () => { launched++; throw new Error("Launched a third host"); } });
  for (const name of ["v2", "v3"]) f.hold(path.join(f.root, name, "host.lock"));
  const client = f.make();
  assert.equal(await client.prewarm(), false);
  assert.equal(client.spawn(f.pane("pane-1"), noLocal), null);
  assert.deepEqual(f.lines, ["worker host at cap (2 older hosts still run): panes open locally"]);
  assert.equal(launched, 0);
});

test("a host that never says hello is not answering", windows, async (t) => {
  const f = fixture(t, { answerMs: 200 });
  await fakeHost(f, { hello: () => new Promise(() => {}) });
  const client = f.make();
  assert.equal(await client.prewarm(), false);
  assert.equal(client.spawn(f.pane("pane-1"), noLocal), null);
  assert.deepEqual(f.lines, ["worker host not answering (Worker host unavailable): panes open locally"]);
});

test("a host that stops answering hands the pane to a local terminal", windows, async (t) => {
  const f = fixture(t, { answerMs: 500, retryMs: 1_000 });
  const fake = await fakeHost(f, { kill: () => true });
  const client = f.make();
  assert.equal(await client.prewarm(), true);
  const local = localPty();
  let opened = 0;
  const pane = client.spawn(f.pane("slow"), () => { opened++; return local; });
  const seen = watch(pane);
  await pane.ready;
  assert.equal(opened, 1);
  assert.equal(pane.pid, local.pid);
  await pane.write("typed");
  assert.deepEqual(local.writes, ["typed"]);
  local.emit("from the local shell");
  assert.equal(seen.text, "from the local shell");
  assert.equal(pane.detach(), false);
  assert.deepEqual(f.lines.slice(1), ["worker host not answering (no answer in 500 ms): panes open locally"]);
  await until(() => fake.seen.some(([method, id]) => method === "kill" && id === "slow"));
  assert.equal(client.state().stalled, true);
  assert.equal(client.spawn(f.pane("next"), noLocal), null);
  await until(() => !client.state().connected);
  assert.equal(opened, 1);
});

test("the pane cap and a failed start both open the pane locally", windows, async (t) => {
  const f = fixture(t);
  await fakeHost(f, {
    kill: () => true,
    spawn({ id }, peer) {
      if (id === "full") throw new Error("Worker host is full");
      if (id === "broken") queueMicrotask(() => peer.emit("exit", { id, exitCode: 1, error: "File not found" }));
      return true;
    },
  });
  const client = f.make();
  assert.equal(await client.prewarm(), true);
  const full = client.spawn(f.pane("full"), localPty);
  const broken = client.spawn(f.pane("broken"), localPty);
  await Promise.all([full.ready, broken.ready]);
  assert.deepEqual([full.pid, broken.pid], [4242, 4242]);
  assert.deepEqual(f.lines.slice(1).sort(), ["worker host at cap (Worker host is full): panes open locally", "worker host failed to start a pane (File not found): panes open locally"]);
  assert.equal(client.state().panes, 0);
  for (let index = 0; index < 64; index++) assert.ok(client.spawn(f.pane(`pane-${index}`), noLocal));
  assert.equal(client.spawn(f.pane("pane-64"), noLocal), null);
  assert.equal(client.state().panes, 64);
  assert.equal(f.lines.length, 3);
});

for (const locked of [false, true]) {
  test(`a finished helper stays with the host until its replay and end are saved (locked: ${locked})`, windows, async (t) => {
    const f = fixture(t);
    const file = path.join(f.root, "pane-runs.json");
    const run = { id: "finished", botId: "bot", cwd: f.root, spawnedAt: Date.now(), worker: { shell: "pwsh" } };
    createPaneRuns(file).started(run);
    const runs = createPaneRuns(file);
    const [prior] = runs.left();
    const pane = { pid: 4242, seq: 1, exit: 0, start: run.spawnedAt, cols: 80, rows: 24 };
    const { seen } = await fakeHost(f, {
      list: () => [],
      attach({ id }, peer) {
        setImmediate(() => {
          peer.data(id, 1, Buffer.from("X".repeat(48_000)));
          peer.emit("exit", { id, exitCode: 0 });
          peer.emit("gone", { id });
        });
        return pane;
      },
      forget: () => true,
    });
    const client = f.make({ adopt: true });
    assert.equal(await client.prewarm(), true);
    const owner = { id: 7, send() {} };
    const host = createTerminalHost({ owner: () => owner, paneRuns: runs });
    const queued = [];
    const pacer = createReplayPacer({ defer: (run) => queued.push(run) });
    const attached = client.attach(run.id);
    const adopted = host.adoptPane(prior, pane, pacer.wrap(attached));
    await attached.pty.exited;
    await client.panes();
    const forgotten = () => seen.filter(([method]) => method === "forget");
    assert.deepEqual(forgotten(), []);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8"))[0].state, "running");
    if (locked) f.hold(file);
    while (queued.length) queued.shift()();
    assert.equal((await adopted).exitCode, 0);
    await client.panes();
    assert.deepEqual(forgotten(), locked ? [] : [["forget", run.id]]);
    if (!locked) assert.equal(JSON.parse(fs.readFileSync(file, "utf8"))[0].state, "ended");
    await host.dispose();
  });
}

test("a silent pane that already exited hands on its end before replay completes", windows, async (t) => {
  const f = fixture(t);
  await fakeHost(f, {
    attach({ id }, peer) {
      setImmediate(() => {
        peer.emit("exit", { id, exitCode: 1 });
        peer.emit("gone", { id });
      });
      return { pid: 4242, seq: 0, first: 1, exit: 1, cols: 80, rows: 24 };
    },
  });
  const client = f.make({ adopt: true });
  assert.equal(await client.prewarm(), true);
  const { pty, replayed } = client.attach("silent");
  const exits = [];
  pty.onExit(({ exitCode }) => exits.push(exitCode));
  await replayed;
  assert.deepEqual(exits, [1]);
});

test("a timed out replay lets the next attach take the pane back", windows, async (t) => {
  const f = fixture(t);
  const file = path.join(f.root, "pane-runs.json");
  const pane = { id: "late", pid: 42, seq: 1, exit: null, start: Date.now(), cols: 80, rows: 24 };
  createPaneRuns(file).started({ id: pane.id, botId: "bot", cwd: f.root, spawnedAt: pane.start, worker: { shell: "pwsh" } });
  const runs = createPaneRuns(file);
  let attempts = 0;
  await fakeHost(f, {
    list: () => [pane],
    attach({ id }, peer) {
      if (++attempts === 2) setImmediate(() => peer.data(id, 1, Buffer.from("ready")));
      return pane;
    },
  });
  const client = f.make({ adopt: true });
  const owner = { id: 7, send() {} };
  const host = createTerminalHost({ owner: () => owner, paneRuns: runs });
  const notes = [];
  let retries = 0;
  await adoptWorkers({ client, runs, host, recover: async kept => notes.push(...kept.values()),
    wait: async ms => {
      if (ms === 60_000) return retries ? new Promise(() => {}) : client.panes();
      assert.equal(++retries, 1);
      assert.equal(client.state().panes, 0);
    },
  });
  assert.equal(attempts, 2);
  assert.equal(notes.length, 1);
  assert.match(notes[0].text, /KEPT RUNNING/);
  await host.dispose();
});

test("an end the host told before an attach does not cut off that attach's replay", windows, async (t) => {
  const f = fixture(t);
  await fakeHost(f, {
    list: () => [],
    // A pane that ended as the app came back: its end crosses the attach on the wire, then follows the ring again, as the real host sends it.
    attach({ id }, peer) {
      peer.emit("exit", { id, exitCode: 3 });
      peer.emit("gone", { id });
      setImmediate(() => {
        peer.data(id, 1, Buffer.from("A"));
        peer.data(id, 2, Buffer.from("B"));
        peer.emit("exit", { id, exitCode: 3 });
        peer.emit("gone", { id });
      });
      return { pid: 4242, seq: 2, first: 1, truncated: false, exit: 3, cols: 80, rows: 24 };
    },
    forget: () => true,
  });
  const client = f.make({ adopt: true });
  assert.equal(await client.prewarm(), true);
  const { pty, replayed } = client.attach("ended", 0);
  const order = [];
  let caughtUp = false;
  void replayed.then(() => { caughtUp = true; });
  pty.onData((text) => order.push(text));
  pty.onExit(({ exitCode }) => order.push(`exit ${exitCode}`));
  await pty.exited;
  // The list reply comes after every frame the host sent before it.
  await client.panes();
  assert.deepEqual([order, caughtUp], [["A", "B", "exit 3"], true]);
});

test("a caller without the secret gets nothing", { ...windows, timeout: 60_000 }, async (t) => {
  const f = fixture(t);
  assert.equal(await f.make().prewarm(), true);
  const record = workerHostRecord(path.join(f.slot, "host.json"));
  const hello = (nonce) => control({ id: 1, method: "hello", args: [{ protocol: WORKER_HOST_PROTOCOL, nonce }] });
  const auth = (proof) => control({ id: 2, method: "auth", args: [{ proof, capabilities: ["adopt"] }] });
  const nonce = randomUUID();

  const wrong = raw(f, record.pipe);
  wrong.socket.write(hello(nonce));
  await until(() => wrong.frames.length);
  wrong.socket.write(auth(workerHostProof("0".repeat(64), "client", nonce, wrong.frames[0].value.nonce)));
  await wrong.closed;
  assert.equal(wrong.frames.length, 1);

  const real = raw(f, record.pipe);
  real.socket.write(hello(nonce));
  await until(() => real.frames.length);
  const proof = workerHostProof(record.secret, "client", nonce, real.frames[0].value.nonce);
  real.socket.write(auth(proof));
  await until(() => real.frames.length === 2);
  assert.equal(real.frames[1].value.host, f.hosts[0]);

  const replay = raw(f, record.pipe);
  replay.socket.write(hello(nonce));
  await until(() => replay.frames.length);
  replay.socket.write(auth(proof));
  await replay.closed;
  assert.equal(replay.frames.length, 1);

  for (const first of [control({ id: 1, method: "list", args: [] }), control({ id: 1, method: "hello", args: [{ protocol: 99, nonce }] }), Buffer.from([8, 0, 0, 0, 3, 1, 0x61, 1, 0, 0, 0, 0x78]), Buffer.from([1, 0, 4, 0])]) {
    const caller = raw(f, record.pipe);
    caller.socket.write(first);
    await caller.closed;
    assert.equal(caller.bytes, 0);
  }

  const began = Date.now();
  const reader = await fs.promises.open(record.pipe, "r");
  f.undo.push(() => reader.close().catch(() => {}));
  const read = reader.read(Buffer.alloc(64), 0, 64, null).then(({ bytesRead }) => bytesRead, () => 0);
  // A hello answered means the host has counted that caller, and the reader that connected before it.
  const idle = [raw(f, record.pipe), raw(f, record.pipe), raw(f, record.pipe)];
  for (const caller of idle) caller.socket.write(hello(nonce));
  await until(() => idle.every((caller) => caller.frames.length));
  const fifth = raw(f, record.pipe);
  await fifth.closed;
  assert.equal(fifth.bytes, 0);
  assert.ok(Date.now() - began < 4_000, "a fifth unauthenticated caller is refused at once");
  await Promise.all(idle.map((caller) => caller.closed));
  assert.ok(Date.now() - began >= 4_500, "idle callers are held until the deadline");
  assert.deepEqual(idle.map((caller) => caller.frames.length), [1, 1, 1]);
  assert.equal(await read, 0);

  real.socket.write(control({ id: 3, method: "list", args: [] }));
  await until(() => real.frames.length === 3);
  assert.deepEqual(real.frames[2], { reply: 3, value: [] });
  real.socket.write(Buffer.from([1, 0, 4, 0]));
  await real.closed;
});
