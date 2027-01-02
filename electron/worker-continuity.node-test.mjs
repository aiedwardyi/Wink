import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createPaneRuns, notifyRestartedPanes } from "./pane-runs.mjs";
import { createTerminalBridge, terminalReadGrant } from "./terminal-bridge.mjs";
import { createTerminalHost } from "./terminal-host.mjs";
import { endedPanes } from "./worker-host-identity.mjs";
import { adoptWorkers } from "./worker-host-adopt.mjs";
import { removeTempDir } from "../server/testing/cleanup.ts";

const turn = () => new Promise(setImmediate);
const start = id => "\x1b]133;C;" + id + ";\x07";
const end = id => "\x1b]133;D;" + id + ";1\x07";

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workers-"));
  const file = path.join(root, "pane-runs.json");
  const hosts = [];
  t.after(async () => {
    await Promise.all(hosts.map(host => host.dispose()));
    await removeTempDir(root);
  });
  const panes = new Map();
  const children = [];
  const events = [];
  const owner = { id: 7, mainFrame: {}, isDestroyed: () => false, send: (...args) => events.push(args) };
  const attach = (id) => {
    const pty = { pid: 123, writes: [], onData(cb) { this.data = cb; }, onExit(cb) { this.exit = cb; }, onError(cb) { this.error = cb; }, onDetach(cb) { pty.lost = cb; },
      write(text) { this.writes.push(text); }, resize(cols, rows) { this.writes.push([cols, rows]); },
      kill() { this.killed = true; panes.delete(id); }, hosted: () => true, detach: () => true };
    children.push(pty);
    return pty;
  };
  const client = { left: () => "kept", prewarm: async () => true, panes: async () => [...panes.values()], ended: () => new Map(),
    attach: (id) => ({ pty: attach(id), replayed: Promise.resolve() }), drop: (id) => panes.delete(id) };
  let at = 1000;
  const app = () => {
    const runs = createPaneRuns(file);
    const host = createTerminalHost({ authorize() {}, resolveCwd: () => root, owner: () => owner, env: { SHELL: "/bin/sh" },
      platform: "linux", paneRuns: runs, now: () => at, freeMemory: () => 1024 ** 4, setPriority() {},
      hostPty({ id, tag }) { panes.set(id, { id, tag, start: at, cols: 120, rows: 30, exit: null }); return attach(id); }, ...options });
    hosts.push(host);
    return { host, runs, adopt: (overrides) => adoptWorkers({ host, client, runs, ...overrides }) };
  };
  return { file, children, panes, events, client, app, advance: () => { at += 600_000; } };
}

test("a lost connection leaves the same running record available for adoption", async t => {
  const f = fixture(t);
  const { host } = f.app();
  const pane = await host.openForBot("bot-1", { command: "work" });
  const [child] = f.children;
  child.released = () => true;
  child.error(new Error("pipe lost"));
  child.exit({ exitCode: 1 });
  await turn();
  assert.equal(JSON.parse(fs.readFileSync(f.file))[0].state, "running");
  assert.equal(f.events.some(([name]) => name === "terminal:exit"), false);
  const second = f.app();
  await second.adopt();
  assert.equal(second.host.readBot("bot-1").panes[0].sessionId, pane.sessionId);
});

test("a disconnect during replay takes back both panes once and never reports a later exit as downtime", async t => {
  const f = fixture(t);
  const first = f.app();
  const { sessionId: id } = await first.host.openForBot("bot-1", { command: "work" });
  await first.host.dispose();
  const second = f.app();
  const replay = Promise.withResolvers();
  const started = Promise.withResolvers();
  const back = Promise.withResolvers();
  const attach = f.client.attach;
  let attempts = 0;
  f.client.attach = pane => {
    if (pane !== id) return attach(pane);
    if (++attempts > 2) return null;
    const result = attach(pane);
    if (attempts === 1) {
      started.resolve(result.pty);
      result.replayed = replay.promise;
    }
    return result;
  };
  const notes = [];
  const recover = async kept => {
    for (const note of kept.values()) notes.push(note.text);
    if (second.host.liveWorkerCount() === 2) back.resolve();
  };
  const held = [];
  let checks = 0;
  const wait = ms => ms !== 30_000 ? new Promise(() => {}) : back.promise.then(() => {
    if (++checks === 2) {
      held.push(...second.runs.heldBy("bot-1"));
      f.panes.delete(id);
      f.client.ended = () => new Map([[id, 0]]);
    }
  });
  const startup = second.adopt({ recover, wait });
  const pty = await started.promise;
  const fresh = await second.host.openForBot("bot-2", { command: "fresh" });
  pty.lost();
  f.children.at(-1).lost();
  replay.resolve();
  const detached = second.runs.detached([id, fresh.sessionId]);
  assert.equal(detached.length, 2);
  await Promise.all([startup, second.adopt({ detached, recover, wait })]);
  assert.deepEqual({ held: held.map(run => run.id), finished: notes.filter(text => text.includes("FINISHED WHILE")) }, { held: [], finished: [] });
  assert.equal(attempts, 2);
  assert.equal(second.host.liveWorkerCount(), 2);
  assert.deepEqual(second.runs.detached([id, fresh.sessionId]), []);
  await second.adopt({ detached, wait: async () => { throw new Error("live pane retried"); } });
  assert.equal(attempts, 2);
});

test("a disconnect while reporting waits for that report and joins the same recovery", async t => {
  const f = fixture(t);
  const app = f.app();
  const { sessionId } = await app.host.openForBot("bot-1", { command: "work" });
  const gate = Promise.withResolvers();
  const reporting = Promise.withResolvers();
  let reports = 0;
  const recover = async () => {
    reports++;
    reporting.resolve();
    await gate.promise;
  };
  const startup = app.adopt({ recover });
  await reporting.promise;
  f.children[0].lost();
  const again = app.adopt({ detached: app.runs.detached([sessionId]), recover });
  await turn();
  const during = f.children.length;
  gate.resolve();
  await Promise.all([startup, again]);
  assert.equal(during, 1);
  assert.equal(reports, 2);
  assert.equal(app.host.liveWorkerCount(), 1);
});

test("a missed attach is still eligible for adoption on the next host check", async t => {
  const f = fixture(t);
  const first = f.app();
  await first.host.openForBot("bot-1", { command: "work" });
  const second = f.app();
  t.mock.method(f.client, "attach").mock.mockImplementationOnce(() => null);
  await second.adopt({ wait: ms => ms === 30_000 ? turn() : new Promise(() => {}) });
  assert.equal(second.host.liveWorkerCount(), 1);
});

test("twenty updates keep twenty panes with the same host, bot and id from dispatch through a quiet report", async t => {
  const f = fixture(t);
  let app = f.app();
  const ids = [];
  for (let index = 0; index < 20; index++) {
    const bot = "bot-" + index % 4;
    const { sessionId: id } = await app.host.openForBot(bot, { command: index ? "work" : undefined });
    if (!index) await app.host.inputBot(bot, { sessionId: id, generation: 1, data: "by hand\r" });
    if (index % 2) {
      f.children.at(-1).data(start(id));
      f.panes.get(id).mark = { kind: "C", value: id + ";" };
      app.host.attendBot(bot, id, "report", "BLOCKED question");
    }
    ids.push([id, bot]);
  }
  f.advance();
  for (let round = 0; round < 20; round++) {
    assert.equal(app.host.liveWorkerCount({ closing: true }), 0);
    await app.host.dispose();
    assert.equal(f.panes.size, 20);
    app = f.app();
    await app.adopt();
    assert.equal(app.host.liveWorkerCount(), 20);
    for (const [id, bot] of ids) assert.ok(app.host.readBot(bot).panes.some(pane => pane.sessionId === id));
  }
});

test("hand typing after a command end starts a fresh run", async t => {
  const f = fixture(t);
  const { host } = f.app();
  const pane = await host.openForBot("bot-1", { command: "work" });
  f.children[0].data(start(pane.sessionId) + end(pane.sessionId));
  await host.inputBot("bot-1", { ...pane, data: "next\r" });
  f.children[0].data(start(pane.sessionId));
  assert.equal(JSON.parse(fs.readFileSync(f.file))[0].state, "running");
});

test("a notice delivered after new work starts cannot close that work", async t => {
  const f = fixture(t);
  const first = f.app();
  const { sessionId: id } = await first.host.openForBot("bot-1", { command: "work" });
  first.host.attendBot("bot-1", id, "report");
  f.panes.get(id).mark = { kind: "D", value: id + ";1" };
  const second = f.app();
  await second.adopt({ recover: async notes => {
    f.children.at(-1).data(start(id));
    for (const note of notes.values()) note.delivered();
  } });
  await turn();
  assert.equal(second.host.liveWorkerCount(), 1);
});

test("a shell ending during priority setup cannot publish or receive work", async t => {
  const f = fixture(t, { setPriority() { f.children[0].exit({ exitCode: 0 }); } });
  await assert.rejects(f.app().host.openForBot("bot-1", { command: "work" }), /exited/);
  assert.deepEqual(f.children[0].writes, []);
  assert.equal(f.events.some(([name]) => name === "terminal:opened"), false);
});

test("a late launch check cannot write into a closed pane", async t => {
  const gate = Promise.withResolvers();
  const f = fixture(t, { workerLaunch: async input => input.mode === "send" ? gate.promise : { kind: "unrouted" } });
  const { host } = f.app();
  const pane = await host.openForBot("bot-1");
  const sent = host.sendBot("bot-1", { ...pane, text: "work\r" });
  await host.closeForBot("bot-1", pane.sessionId);
  gate.resolve();
  await assert.rejects(sent, /stale|closed|exited/i);
  assert.deepEqual(f.children[0].writes, []);
});

test("a cleared screen never repeats work that started", async t => {
  const f = fixture(t);
  const { host } = f.app();
  const { sessionId } = await host.openForBot("bot-1", { command: "work" });
  f.children[0].data(start(sessionId) + "done\x1b[2J\x1b[H");
  f.children[0].exit({ exitCode: -1073741502 });
  await turn();
  assert.equal(f.children.length, 1);
});

test("a resize failure does not kill a busy pane", async t => {
  const f = fixture(t);
  const { host } = f.app();
  const pane = await host.openForBot("bot-1", { command: "work" });
  f.children[0].resize = async () => { throw new Error("size refused"); };
  await assert.rejects(host.resizeBot("bot-1", { ...pane, cols: 80, rows: 24 }), /size refused/);
  await turn();
  assert.equal(host.liveWorkerCount(), 1);
});

test("a queued key, paste identical to launch and resize wait for the replacement in order", async t => {
  const gate = Promise.withResolvers();
  const f = fixture(t, { setPriority: () => f.children.length === 2 ? gate.promise : undefined });
  const { host } = f.app();
  const pane = await host.openForBot("bot-1", { command: "work" });
  f.children[0].exit({ exitCode: -1073741502 });
  await turn();
  let sent = false;
  const writes = Promise.all([host.inputBot("bot-1", { ...pane, data: "A" }), host.sendBot("bot-1", { ...pane, text: "work\r" }),
    host.resizeBot("bot-1", { ...pane, cols: 80, rows: 24 })]).then(() => { sent = true; });
  await turn();
  assert.equal(sent, false);
  gate.resolve();
  await writes;
  assert.deepEqual(f.children[1].writes, ["work\r", "A", "work\r", [80, 24]]);
});

test("restart notices use their own pane and reuse their receipt across a lost reply", async t => {
  const f = fixture(t);
  const first = f.app();
  for (const label of ["group", "private"]) await first.host.openForBot("bot-1", { command: "work", label, caller: label });
  const receipts = new Map();
  for (let attempt = 0; attempt < 2; attempt++) {
    await notifyRestartedPanes({ runs: createPaneRuns(f.file), mailbox: () => ({}), tries: 1, notePane: async (_, scope, text, permission, identity) => {
      const previous = receipts.get(scope.pane);
      receipts.set(scope.pane, { text, receipt: identity?.messageId, previous: previous?.receipt });
      if (!attempt) throw new Error("reply lost");
    } });
  }
  assert.equal(receipts.size, 2);
  for (const { receipt, text, previous } of receipts.values()) {
    assert.ok(receipt);
    assert.equal(receipt, previous);
    assert.notEqual(text.includes("private"), text.includes("group"));
  }
});

for (const next of ["different launch", "same launch", "shell exited"]) test("a retry during an abandoned open gets the dispatch result, " + next, async t => {
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const f = fixture(t, { setPriority() { entered.resolve(); return gate.promise; } });
  const { host } = f.app();
  const bridge = createTerminalBridge({ host });
  const access = await bridge.start();
  t.after(() => bridge.close());
  const open = (id, signal) => fetch(access.url + "/v1/bots/bot-1/terminal/open", {
    method: "POST", signal, body: JSON.stringify({ command: "work" }),
    headers: { authorization: "Bearer " + terminalReadGrant(access.token, "bot-1"), "x-orbit-launch": id.repeat(32) },
  });
  const controller = new AbortController();
  const cancelled = open("a", controller.signal);
  await entered.promise;
  controller.abort();
  await assert.rejects(cancelled);
  const original = host.openForBot;
  const arrived = Promise.withResolvers();
  t.mock.method(host, "openForBot", function (...args) {
    arrived.resolve();
    return original.apply(this, args);
  });
  const id = next === "different launch" ? "b" : "a";
  const retry = open(id);
  await arrived.promise;
  if (next === "shell exited") f.children[0].exit({ exitCode: 1 });
  gate.resolve();
  const response = await retry;
  const pane = await response.json();
  if (next === "shell exited") {
    assert.equal(response.ok, false);
    assert.equal(pane.notDispatched, true);
    assert.deepEqual(f.children[0].writes, []);
    return;
  }
  assert.equal(response.status, 200, JSON.stringify(pane));
  assert.ok(pane.sessionId);
  assert.deepEqual(await (await open(id)).json(), pane);
  assert.deepEqual(f.children.map(child => child.writes), id === "b" ? [[], ["work\r"]] : [["work\r"]]);
});

test("a retry after cancellation can start while the abandoned shell retires", async t => {
  const retiring = Promise.withResolvers();
  const gone = Promise.withResolvers();
  const f = fixture(t, { setPriority() {
    if (f.children.length === 1) f.children[0].kill = () => { retiring.resolve(); return gone.promise; };
  } });
  const { host } = f.app();
  const open = cancelled => host.openForBot("bot-1", { command: "work" }, null, undefined, cancelled, "launch");
  const abandoned = assert.rejects(open(() => true), /cancelled/);
  await retiring.promise;
  const retry = open(() => false);
  gone.resolve();
  await abandoned;
  const pane = await retry;
  assert.deepEqual(await open(() => false), pane);
  assert.deepEqual(f.children.map(child => child.writes), [[], ["work\r"]]);
});

test("a failed replacement rejects the person's unsent input", async t => {
  const gate = Promise.withResolvers();
  const f = fixture(t, { setPriority: () => f.children.length === 2 ? gate.promise : undefined });
  const { host } = f.app();
  const pane = await host.openForBot("bot-1", { command: "work" });
  f.children[0].exit({ exitCode: -1073741502 });
  await turn();
  const sent = Promise.resolve(host.sendBot("bot-1", { ...pane, text: "draft" }));
  f.children[1].exit({ exitCode: 7 });
  gate.resolve();
  await assert.rejects(sent, /exited|closed/i);
  assert.deepEqual(f.children[1].writes, []);
});

test("an incomplete directory listing cannot hide the end of a requested worker", t => {
  const { file } = fixture(t);
  const slot = path.dirname(file);
  fs.mkdirSync(path.join(slot, "ended"));
  fs.writeFileSync(path.join(slot, "ended", "worker"), JSON.stringify({ exit: 3 }));
  t.mock.method(fs, "readdirSync").mock.mockImplementationOnce(() => []);
  assert.equal(endedPanes(slot, ["worker"]).get("worker")?.exit, 3);
});

for (const busyReads of [1, 2]) test("busy startup reads preserve the original host and owner, reads=" + busyReads, async t => {
  const f = fixture(t);
  const first = f.app();
  const pane = await first.host.openForBot("bot-1", { command: "work" });
  await first.host.dispose();
  const read = fs.readFileSync;
  let busy = busyReads;
  t.mock.method(fs, "readFileSync", (file, ...args) => {
    if (file === f.file && busy > 0) {
      busy--;
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    }
    return read(file, ...args);
  });
  const second = f.app();
  await second.adopt({ wait: ms => ms === 30_000 ? turn() : new Promise(() => {}) });
  assert.equal(second.host.readBot("bot-1").panes[0].sessionId, pane.sessionId);
  assert.equal(f.panes.size, 1);
  const fresh = await second.host.openForBot("bot-2", { command: "fresh" });
  assert.deepEqual(JSON.parse(read(f.file)).map(run => run.id), [pane.sessionId, fresh.sessionId]);
});

test("a repeated launch after an update returns the adopted pane and a fresh generation", async t => {
  const f = fixture(t);
  const first = f.app();
  const open = host => host.openForBot("bot-1", { command: "work" }, null, undefined, undefined, "request");
  const pane = await open(first.host);
  await first.host.dispose();
  const second = f.app();
  await second.adopt();
  const next = await open(second.host);
  assert.equal(next.sessionId, pane.sessionId);
  assert.notEqual(next.generation, pane.generation);
  assert.equal(f.panes.size, 1);
});

test("a command that made output cannot run twice even when its shell omitted the start mark", async t => {
  const f = fixture(t);
  const { host } = f.app();
  await host.openForBot("bot-1", { command: "work" });
  f.children[0].data("done\x1b[2J\x1b[H");
  f.children[0].exit({ exitCode: -1073741502 });
  await turn();
  assert.equal(f.children.length, 1);
});

for (const kept of [false, true]) test("a lost reply about a finished shell keeps its receipt until delivery, kept=" + kept, async t => {
  const f = fixture(t);
  const first = f.app();
  const { sessionId } = await first.host.openForBot("bot-1", { command: "work" });
  const sent = [];
  if (kept) f.panes.get(sessionId).mark = { kind: "D", value: sessionId + ";1" };
  else {
    f.panes.clear();
    f.client.ended = () => new Map([[sessionId, 0]]);
    f.client.clearEnded = () => {};
  }
  for (let index = 0; index < 2; index++) {
    const app = f.app();
    await app.adopt({ recover: kept => notifyRestartedPanes({ runs: app.runs, kept, mailbox: () => ({}), tries: 1,
      notePane: async (_, scope, text, permission, identity) => {
        sent.push(identity.messageId);
        if (!index) throw new Error("reply lost");
      } }) });
  }
  assert.equal(sent.length, 2);
  assert.equal(sent[0], sent[1]);
  const saved = JSON.parse(fs.readFileSync(f.file));
  if (kept) assert.equal(saved[0].notice, undefined);
  else assert.deepEqual(saved, []);
});

test("a pending hosted close cannot be recovered while the host finishes it", async t => {
  const f = fixture(t);
  const first = f.app();
  const { sessionId } = await first.host.openForBot("bot-1", { command: "work" });
  first.runs.held(sessionId);
  assert.equal(first.runs.requestClose(sessionId), true);
  let gone;
  f.client.drop = (id, closed) => { assert.equal(id, sessionId); gone = closed; };
  const second = f.app();
  await second.adopt();
  assert.equal(second.runs.restarted().size, 0);
  assert.equal(JSON.parse(fs.readFileSync(f.file))[0].closing, true);
  gone();
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file)), []);
});

test("a note about the last command cannot close the new line being typed by a bot", async t => {
  const f = fixture(t);
  const first = f.app();
  const { sessionId: id } = await first.host.openForBot("bot-1", { command: "work" });
  first.host.attendBot("bot-1", id, "report");
  f.panes.get(id).mark = { kind: "D", value: id + ";1" };
  const second = f.app();
  await second.adopt({ recover: async notes => {
    const { generation } = second.host.readBot("bot-1").panes[0];
    await second.host.sendBot("bot-1", { sessionId: id, generation, text: "draft" });
    for (const note of notes.values()) note.delivered();
  } });
  await turn();
  assert.equal(second.host.liveWorkerCount(), 1);
});

test("an automatic write error leaves the live helper open", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t);
  const { host } = f.app();
  await host.openForBot("bot-1", { command: "claude --model opus 'Read card.md'" });
  const child = f.children[0];
  const theme = JSON.parse(fs.readFileSync(new URL("../test/fixtures/recorded/claude/onboarding-theme.json", import.meta.url), "utf8")).reply;
  const write = t.mock.method(child, "write", async () => { throw new Error("input interrupted"); });
  child.data("\x1b[2J\x1b[H" + theme.screen.replaceAll("\n", "\r\n"));
  t.mock.timers.tick(500);
  await turn();
  assert.equal(write.mock.callCount(), 1);
  assert.equal(host.liveWorkerCount(), 1);
  assert.equal(f.events.some(([name]) => name === "terminal:exit"), false);
});
