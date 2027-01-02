import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createPaneRuns, notifyRestartedPanes } from "./pane-runs.mjs";
import { createTerminalHost, trustedTerminalSender } from "./terminal-host.mjs";
import { adoptWorkers } from "./worker-host-adopt.mjs";

const MAIL = { url: "http://127.0.0.1:9", token: "t" };

function runFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pane-runs-"));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  return path.join(dir, "pane-runs.json");
}

test("a turn of adoptions saves every generation before the caller resumes", async t => {
  const file = runFile(t);
  const rows = Array.from({ length: 30 }, (_, i) => ({ id: `pane-${i}`, botId: "bot", state: "running", kept: true }));
  fs.writeFileSync(file, JSON.stringify(rows));
  const runs = createPaneRuns(file);
  const writes = t.mock.method(fs, "renameSync");
  await Promise.all(rows.map(({ id }) => runs.adopted(id, 2)));
  assert.equal(writes.mock.calls.filter(call => call.arguments[1] === file).length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), rows.map(({ kept, ...row }) => ({ ...row, generation: 2 })));
  runs.written(rows[0].id, true);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8"))[0].personTyped, true);
});

test("an already ended pane confirms its record on adoption", async t => {
  const file = runFile(t);
  fs.writeFileSync(file, JSON.stringify([{ id: "p", botId: "bot", state: "ended", kept: true }]));
  const runs = createPaneRuns(file);
  const saved = runs.adopted("p", 2);
  assert.equal(runs.ended("p"), true);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8"))[0].generation, 2);
  await saved;
});

function launch(file) {
  const owner = { id: 1, mainFrame: { url: "http://127.0.0.1:8799/" }, getURL: () => "http://127.0.0.1:8799/", isDestroyed: () => false, send() {} };
  const children = [];
  const host = createTerminalHost({
    authorize: (caller) => { if (!trustedTerminalSender(caller, owner, "http://127.0.0.1:8799")) throw new Error("Untrusted"); },
    resolveCwd: async () => os.tmpdir(),
    owner: () => owner,
    platform: "linux",
    env: { SHELL: "/bin/sh" },
    freeMemory: () => 64 * 1024 ** 3,
    stallCheckMs: 60_000,
    loadPty: () => ({ spawn: () => {
      const child = { onData(cb) { this.data = cb; }, onExit(cb) { this.exit = cb; }, write() {}, resize() {}, kill() {} };
      children.push(child);
      return child;
    } }),
    paneRuns: createPaneRuns(file),
  });
  return { host, children, event: { sender: owner, senderFrame: owner.mainFrame } };
}

function lock(t, file) {
  const read = fs.readFileSync;
  return t.mock.method(fs, "readFileSync", (target, ...rest) => {
    if (target === file) throw Object.assign(new Error("locked"), { code: "EBUSY" });
    return read(target, ...rest);
  });
}

async function restart(file) {
  const notes = [];
  const runs = createPaneRuns(file);
  await notifyRestartedPanes({ runs, mailbox: async () => MAIL, notePane: async (mail, scope, text) => { notes.push({ scope, text }); }, retryMs: 1 });
  return notes;
}

test("an unreadable live or closed list never rewrites or stops a kept pane", async (t) => {
  for (const closed of [false, true]) {
    const file = runFile(t);
    strand(file);
    const damaged = closed ? path.join(path.dirname(file), "closed-pane-runs.json") : file;
    fs.writeFileSync(damaged, "[");
    const before = fs.readFileSync(file, "utf8");
    const locked = lock(t, damaged);
    const dropped = [];
    const client = { left: () => "kept", prewarm: async () => true, panes: async () => [{ id: "pane-1" }], drop: (id) => dropped.push(id) };
    const runs = createPaneRuns(file);
    const waiting = Promise.withResolvers();
    const retry = Promise.withResolvers();
    const done = adoptWorkers({ client, runs, host: {}, wait: () => { waiting.resolve(); return retry.promise; } });
    await waiting.promise;
    assert.deepEqual(dropped, []);
    assert.throws(() => runs.started({ id: "new", botId: "bot" }), /save/);
    assert.equal(runs.has("new"), false);
    locked.mock.restore();
    assert.equal(fs.readFileSync(file, "utf8"), before);
    assert.equal(fs.readFileSync(damaged, "utf8"), "[");
    runs.fence();
    retry.resolve();
    await done;
  }
});

test("an open can read the lists before the next host check, unless another app took over", t => {
  const file = runFile(t);
  const closed = path.join(path.dirname(file), "closed-pane-runs.json");
  const kept = { id: "kept", botId: "bot", state: "running" };
  fs.writeFileSync(file, JSON.stringify([kept]));
  fs.writeFileSync(closed, "[]");
  const locked = lock(t, closed);
  const older = createPaneRuns(file);
  const runs = createPaneRuns(file);
  older.fence();
  locked.mock.restore();
  assert.equal(older.load(), false);
  assert.throws(() => older.started({ id: "late", botId: "bot" }), /save/);
  runs.started({ id: "new", botId: "bot" });
  assert.deepEqual(runs.left(), [kept]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).map(run => run.id), ["kept", "new"]);
});

const BROKEN = { "zero bytes": "\0\0", "an empty file": "", "half a list": '[{"id":"kept","bo', "the wrong shape": '{"panes":[]}' };
const KEPT = { id: "kept", botId: "bot", teacher: "bot", label: "KEPT-1", cwd: "/tmp", spawnedAt: 1, state: "running", kept: true };
const shut = () => ({ id: "shut", botId: "bot", state: "closed", closedAt: Date.now(), session: { engine: "codex", nativeId: "shut", source: "startup", template: { executable: "codex", args: [] } } });
const closedOf = (file) => path.join(path.dirname(file), "closed-pane-runs.json");
const asides = (file) => fs.readdirSync(path.dirname(file)).filter((name) => name.includes(".bad-"));

for (const [what, content] of Object.entries(BROKEN)) for (const part of ["live", "closed"]) {
  test(`${what} in the ${part} list is set aside, the other list counts and terminals open again`, async (t) => {
    const file = runFile(t);
    fs.writeFileSync(file, part === "live" ? content : JSON.stringify([KEPT]));
    fs.writeFileSync(closedOf(file), part === "closed" ? content : JSON.stringify([shut()]));
    const { host } = launch(file);
    t.after(() => host.dispose());
    const { sessionId } = await host.openForBot("bot", { command: "go", operation: "first" });
    const [aside, ...more] = asides(file);
    assert.deepEqual(more, []);
    assert.match(aside, part === "live" ? /^pane-runs\.bad-\d+\.json$/ : /^closed-pane-runs\.bad-\d+\.json$/);
    assert.equal(fs.readFileSync(path.join(path.dirname(file), aside), "utf8"), content);
    const next = createPaneRuns(file);
    assert.deepEqual(next.left().map((run) => run.id), part === "live" ? [sessionId] : ["kept", sessionId]);
    assert.deepEqual(next.shelved("bot").map((run) => run.id), part === "live" ? ["shut"] : []);
    assert.equal(asides(file).length, 1);
  });
}

test("one wrong row leaves the good rows of a list", (t) => {
  const file = runFile(t);
  fs.writeFileSync(file, JSON.stringify([KEPT, null, { id: "nobody" }]));
  assert.deepEqual(createPaneRuns(file).left(), [KEPT]);
  assert.equal(asides(file).length, 1);
});

test("a pane the worker host still runs is neither ended nor started again when its list broke", async (t) => {
  const file = runFile(t);
  fs.writeFileSync(file, "\0\0");
  const calls = [];
  const client = { left: () => "kept", ended: () => new Map(), prewarm: async () => true, panes: async () => [{ id: "kept", tag: "bot" }], drop: (id) => calls.push(["drop", id]), attach: (id) => calls.push(["attach", id]), state: () => ({}) };
  const runs = createPaneRuns(file);
  await adoptWorkers({ client, runs, host: {}, recover: async () => { calls.push(["restart", [...runs.restarted().keys()]]); }, wait: async () => runs.fence() });
  assert.deepEqual(calls.filter(([call, bots]) => call !== "restart" || bots.length), []);
});

test("a broken list that cannot be set aside yet is not saved over", (t) => {
  const file = runFile(t);
  fs.writeFileSync(file, "\0\0");
  const copy = t.mock.method(fs, "copyFileSync", () => { throw Object.assign(new Error("busy"), { code: "EBUSY" }); });
  const runs = createPaneRuns(file);
  assert.throws(() => runs.started({ id: "new", botId: "bot" }), /save/);
  assert.equal(fs.readFileSync(file, "utf8"), "\0\0");
  copy.mock.restore();
  runs.started({ id: "new", botId: "bot" });
  assert.deepEqual(createPaneRuns(file).left().map((run) => run.id), ["new"]);
});

test("a Windows crash right after a save leaves the list before it or the new one", async (t) => {
  const file = runFile(t);
  const flushed = async (id) => {
    for (let tries = 0; tries < 500; tries++) {
      if (fs.existsSync(`${file}.flushed`) && fs.readFileSync(`${file}.flushed`, "utf8").includes(id)) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail(`${id} never reached the disk`);
  };
  const runs = createPaneRuns(file);
  runs.started({ ...KEPT, id: "old" });
  await flushed('"old"');
  runs.started({ ...KEPT, id: "new" });
  fs.writeFileSync(file, "\0\0");
  const found = createPaneRuns(file).left().map((run) => run.id);
  assert.ok(["old", "old,new"].includes(found.join()), found.join());
});

test("a command and a close both require a saved record", async (t) => {
  const file = runFile(t);
  const { host, children } = launch(file);
  t.after(() => host.dispose());
  const { sessionId } = await host.openForBot("bot-1", { command: "first" });
  const kill = t.mock.method(children[0], "kill");
  t.mock.method(fs, "renameSync", () => { throw new Error("locked"); });
  await assert.rejects(host.openForBot("bot-1", { command: "second" }), /save/);
  await assert.rejects(async () => host.closeForBot("bot-1", sessionId), /save/);
  assert.equal(kill.mock.callCount(), 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).map((run) => run.id), [sessionId]);
});

test("a failed retirement write preserves the prior worker in memory and on disk", (t) => {
  const file = runFile(t);
  const run = { id: "pane", botId: "bot", teacher: "bot", state: "running" };
  fs.writeFileSync(file, JSON.stringify([run]));
  const runs = createPaneRuns(file);
  const rename = t.mock.method(fs, "renameSync", () => { throw new Error("locked"); });
  assert.equal(runs.closed("pane"), false);
  assert.deepEqual(runs.restarted().get("bot"), [run]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), [run]);
  rename.mock.restore();
  assert.equal(runs.closed("pane"), true);
  assert.equal(createPaneRuns(file).restarted().size, 0);
});

test("a restart uses each interrupted pane’s own mailbox", async (t) => {
  const file = runFile(t);
  const app = launch(file);
  await app.host.open(app.event, { botId: "bot-1", cols: 80, rows: 24 });
  const first = await app.host.openForBot("bot-1", { label: "FIX-A", command: "claude" });
  const second = await app.host.openForBot("bot-1", { label: "FIX-B", command: "codex" });
  const reported = await app.host.openForBot("bot-1", { label: "FIX-C", command: "claude" });
  app.host.attendBot("bot-1", reported.sessionId, "report");
  app.host.dispose();
  const notes = await restart(file);
  assert.equal(notes.length, 2);
  assert.deepEqual(notes[0].scope, { pane: first.sessionId, bot: "bot-1", teacher: "bot-1" });
  const lines = notes[0].text.split("\n");
  assert.equal(lines[0], "RESTARTED: Wink restarted, so these panes you spawned closed mid-run:");
  assert.match(lines[1], new RegExp(`^- FIX-A \\[pane ${first.sessionId.slice(0, 8)}\\] in .+, spawned \\d{4}-\\d\\d-\\d\\dT`));
  assert.match(notes[1].text.split("\n")[1], new RegExp(`^- FIX-B \\[pane ${second.sessionId.slice(0, 8)}\\] in `));
  assert.equal(lines[2], "Edits in their folders are still there. Spawn a FRESH worker to continue, or tell the user.");
  assert.equal(lines.length, 3);
});

test("a worker waiting on BLOCKED is still named after a restart", async (t) => {
  const file = runFile(t);
  const app = launch(file);
  const done = await app.host.openForBot("bot-1", { label: "FIX-A", command: "claude" });
  const blocked = await app.host.openForBot("bot-1", { label: "FIX-B", command: "claude" });
  app.host.attendBot("bot-1", done.sessionId, "report", "DONE FIX-A PR 1");
  app.host.attendBot("bot-1", blocked.sessionId, "report", "BLOCKED FIX-B which key?");
  app.host.dispose();
  const notes = await restart(file);
  assert.equal(notes.length, 1);
  assert.match(notes[0].text, /FIX-B/);
  assert.doesNotMatch(notes[0].text, /FIX-A/);
});

test("a BLOCKED report keeps its question for the resume, and an answer clears it", async (t) => {
  const file = runFile(t);
  const app = launch(file);
  const blocked = await app.host.openForBot("bot-1", { label: "FIX-B", command: "claude" });
  const answered = await app.host.openForBot("bot-1", { label: "FIX-C", command: "claude" });
  app.host.attendBot("bot-1", blocked.sessionId, "report", "BLOCKED FIX-B which key?");
  app.host.attendBot("bot-1", answered.sessionId, "report", "BLOCKED FIX-C which branch?");
  app.host.sendBot("bot-1", { sessionId: answered.sessionId, generation: answered.generation, text: "use main\r" });
  app.host.dispose();
  const runs = [...createPaneRuns(file).restarted().values()].flat();
  assert.equal(runs.find((run) => run.id === blocked.sessionId).blocked, "FIX-B which key?");
  assert.equal(runs.find((run) => run.id === answered.sessionId).blocked, undefined);
});

test("a crash with no clean quit still leaves the record", async (t) => {
  const file = runFile(t);
  const app = launch(file);
  const pane = await app.host.openForBot("bot-1", { label: "FIX-A", command: "claude" });
  const notes = await restart(file);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].scope.pane, pane.sessionId);
  assert.match(notes[0].text, /^- FIX-A \[pane /m);
});

test("closed panes and panes whose command ended get no note", async (t) => {
  const file = runFile(t);
  const app = launch(file);
  const closed = await app.host.openForBot("bot-1", { label: "CLOSED", command: "claude" });
  await app.host.closeForBot("bot-1", closed.sessionId);
  const ended = await app.host.openForBot("bot-1", { label: "ENDED", command: "npm test" });
  const hash = createHash("sha256").update("npm test").digest("base64");
  app.children.at(-1).data(`\x1b]133;D;${ended.sessionId};0\x07\x1b]133;C;${ended.sessionId};${hash}\x07\x1b]133;D;${ended.sessionId};1\x07`);
  await app.host.openForBot("bot-1", { label: "EXITED", command: "claude" });
  app.children.at(-1).exit({ exitCode: 0 });
  await app.host.openForBot("bot-1", { label: "IDLE" });
  assert.deepEqual(await restart(file), []);
});

test("a pane given new work after its report counts as mid-run again", async (t) => {
  const file = runFile(t);
  const app = launch(file);
  const pane = await app.host.openForBot("bot-1", { label: "AGAIN", command: "claude" });
  app.host.attendBot("bot-1", pane.sessionId, "report");
  app.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: "next task\r" });
  const notes = await restart(file);
  assert.equal(notes.length, 1);
  assert.match(notes[0].text, /^- AGAIN \[pane /m);
});

test("no panes means no note", async (t) => {
  const file = runFile(t);
  const app = launch(file);
  await app.host.open(app.event, { botId: "bot-1", cols: 80, rows: 24 });
  assert.deepEqual(await restart(file), []);
  assert.deepEqual(await restart(runFile(t)), []);
});

test("a second restart does not repeat the note", async (t) => {
  const file = runFile(t);
  const app = launch(file);
  await app.host.openForBot("bot-1", { label: "FIX-A", command: "claude" });
  assert.equal((await restart(file)).length, 1);
  assert.deepEqual(await restart(file), []);
});

test("each pane reports to the bot that opened it", async (t) => {
  const file = runFile(t);
  const app = launch(file);
  await app.host.openForBot("bot-1", { label: "ONE-A", command: "claude" });
  await app.host.openForBot("bot-1", { label: "ONE-B", command: "claude" });
  await app.host.openForBot("bot-2", { label: "TWO-A", command: "claude" });
  const notes = await restart(file);
  assert.deepEqual(notes.map((note) => note.scope.bot).sort(), ["bot-1", "bot-1", "bot-2"]);
  assert.match(notes[0].text, /ONE-A/);
  assert.match(notes[1].text, /ONE-B/);
  assert.doesNotMatch(notes.find((note) => note.scope.bot === "bot-2").text, /ONE-/);
});

test("a failed post retries, and an undelivered note survives a restart in between", async (t) => {
  const file = runFile(t);
  const app = launch(file);
  await app.host.openForBot("bot-1", { label: "FIX-A", command: "claude" });
  // a second launch before the first one's note lands keeps the record
  createPaneRuns(file);
  let tries = 0;
  const runs = createPaneRuns(file);
  await notifyRestartedPanes({ runs, mailbox: async () => MAIL, notePane: async () => { if (++tries < 3) throw new Error("ECONNREFUSED"); }, retryMs: 1 });
  assert.equal(tries, 3);
  assert.deepEqual(await restart(file), []);
});

test("a running pane's repeat send writes nothing, and new work after a report still saves", async (t) => {
  const file = runFile(t);
  const app = launch(file);
  const pane = await app.host.openForBot("bot-1", { label: "BUSY", command: "claude" });
  const writes = t.mock.method(fs, "writeFileSync");
  app.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: "more\r" });
  assert.equal(writes.mock.callCount(), 0);
  app.host.attendBot("bot-1", pane.sessionId, "report");
  writes.mock.resetCalls();
  app.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: "next task\r" });
  assert.equal(writes.mock.callCount(), 1);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8"))[0].state, "running");
});

function strand(file) {
  createPaneRuns(file).started({ id: "pane-1", botId: "bot-1", teacher: "bot-1", label: "LOST", cwd: os.tmpdir(), spawnedAt: 0 });
}

async function miss(file, notify) {
  const warnings = [];
  await notifyRestartedPanes({ runs: createPaneRuns(file), retryMs: 1, tries: 2, warn: (text) => warnings.push(text), ...notify });
  return warnings;
}

test("an undelivered note keeps its records until the third launch", async (t) => {
  const file = runFile(t);
  strand(file);
  assert.match((await miss(file, { mailbox: async () => null, notePane: async () => {} }))[0], /bot-1 not delivered: no mailbox/);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8"))[0].missed, 1);
  assert.match((await miss(file, { mailbox: async () => MAIL, notePane: async () => { throw new Error("ECONNREFUSED"); } }))[0], /ECONNREFUSED/);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8"))[0].missed, 2);
  const warnings = await miss(file, { mailbox: async () => null, notePane: async () => {} });
  assert.match(warnings[1], /dropped 1 pane\(s\) after 3 launches/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), []);
});

test("a note delivered after a miss forgets the records", async (t) => {
  const file = runFile(t);
  strand(file);
  await miss(file, { mailbox: async () => null, notePane: async () => {} });
  const notes = await restart(file);
  assert.equal(notes.length, 1);
  assert.match(notes[0].text, /^- LOST \[pane /m);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), []);
  assert.deepEqual(await restart(file), []);
});
