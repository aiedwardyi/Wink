import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { createPaneRuns, restartNoteText } from "./pane-runs.mjs";
import { createTerminalHost } from "./terminal-host.mjs";
import { adoptWorkers } from "./worker-host-adopt.mjs";
import { helperJobs } from "../server/helper-jobs.ts";
import { helperRecoveryGrant, mailboxScope } from "../server/mailbox.ts";
import { RESUME_NUDGE } from "../server/worker-resume.ts";

const recovery = await import("./worker-resume.mjs").catch(() => null);
const ROOT = path.join(os.tmpdir(), "wink-SURVIVE-2");
const NUDGE = "Wink restarted and resumed this conversation. Your last step may not have finished. Check the real state first (git status, git log, remote branch, test output) and skip anything already done. Never redo a push, merge or release unless you confirm it did not happen; if unsure, report BLOCKED with what you found. Then continue the card.";

function record(engine = "codex", changes = {}) {
  const id = randomUUID();
  return { id, botId: "bot", teacher: "teacher", label: engine, cwd: ROOT, spawnedAt: 0, state: "running",
    session: { pane: id, launchGeneration: randomUUID(), engine, nativeId: randomUUID(), cwd: ROOT,
      accountId: engine, accountGeneration: 0, model: "fixture", effort: "high", lifecycle: "running", source: "startup",
      template: { executable: engine, args: ["--model", "fixture", "original task"] } }, ...changes };
}

function fixture(t, rows = [record()]) {
  const dir = path.join(ROOT, randomUUID());
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "pane-runs.json");
  fs.writeFileSync(file, JSON.stringify(rows));
  const runs = createPaneRuns(file);
  const launched = [];
  const notes = [];
  const waits = [];
  const closed = [];
  const host = {
    async openForBot(bot, input, run) {
      assert.equal(bot, run.botId);
      assert.equal(input.cwd, run.cwd);
      assert.equal(input.label, run.label);
      if (!runs.claim(run.id)) throw new Error("Recovery already claimed");
      launched.push(run);
      return { sessionId: `new-${run.id}` };
    },
    workerResumeStatus: () => "resumed",
    async closeForBot(bot, id) { closed.push({ bot, id }); },
  };
  const options = { runs, host, mailbox: async () => ({ token: "fake" }), notePane: async (_mail, scope, text) => notes.push({ scope, text }),
    wait: async (ms) => { waits.push(ms); }, polls: 2, settleMs: 0, retryMs: 0 };
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { file, runs, host, launched, notes, waits, closed, options };
}

function groupFixture(t, engine, failure) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const owner = { roomId: "local:group", personId: "host", botId: "bot" };
  const access = { member: () => true, owns: () => true };
  const initial = helperJobs(db, access);
  const { run } = initial.reserveRun(owner, "first", "Home");
  const row = record(engine, { helperRun: run });
  if (failure === "no id") row.session.nativeId = null;
  initial.receipt("bot", row.id, run, "start");
  initial.reserve(owner, "next", "Home", "first");
  const jobs = helperJobs(db, access);
  const f = fixture(t, [row]);
  const events = [], writes = [];
  const mailbox = async () => ({ url: "http://fixture", token: "fixture", binDir: ROOT });
  t.mock.method(globalThis, "fetch", async (_url, { headers, body }) => {
    const scope = mailboxScope(headers, "fixture", helperRecoveryGrant);
    assert.equal(scope.ok, true);
    assert.equal(mailboxScope(headers, "fixture").ok, false);
    const { run, event, code, replacement } = JSON.parse(body);
    const room = jobs.receipt(scope.bot, scope.pane, run, event, code, undefined, replacement);
    events.push(event);
    if (failure === "lost reply" && event === "resume") throw Error("offline");
    return new Response(null, { status: room ? 200 : 403 });
  });
  const sender = { id: 1, send() {} };
  const host = createTerminalHost({ authorize() {}, owner: () => sender, resolveCwd: async () => ROOT,
    paneRuns: f.runs, platform: "win32", env: {}, mailbox, freeMemory: () => 8 * 1024 ** 3, setPriority() {},
    workerLaunch: async ({ resume }) => {
      if (failure === "refused") throw Error("Worker account is unavailable or signed out");
      return { kind: "managed", executable: engine, args: [resume.nativeId, NUDGE], environment: {},
        account: { id: engine, generation: 0 }, session: { ...resume, launchGeneration: randomUUID() } };
    },
    loadPty: () => ({ spawn(_shell, _args, { env }) {
      return { onData() {}, onExit() {}, resize() {}, kill() {}, write(text) {
        const pane = env.ORBIT_PANE;
        const script = Buffer.from(text.split("-EncodedCommand ")[1], "base64").toString("utf16le");
        assert.ok(script.includes(run) && script.includes(row.session.nativeId));
        assert.equal(jobs.receipt("bot", row.id, run, "exit", 0), undefined);
        assert.equal(jobs.receipt("bot", pane, run, "start"), owner.roomId);
        writes.push(pane);
        if (failure !== "unconfirmed") host.captureWorkerSession(`Bearer ${env.ORBIT_SESSION_AUTH}`, { pane, launchGeneration: env.ORBIT_SESSION_GENERATION,
          session_id: row.session.nativeId, cwd: ROOT, transcript_path: null, source: "resume" });
      } };
    } }),
  });
  t.after(() => host.dispose());
  return { ...f, jobs, row, owner, sender, events, writes, options: { ...f.options, host, mailbox } };
}

for (const [status, state] of [["DONE", "done"], ["FAIL", "failed"]]) {
  test(`a running pane forwards its ${status} report but keeps the next helper queued`, async t => {
    const f = groupFixture(t, "codex");
    await recovery.recoverWorkers(f.options);
    const [pane] = f.writes;
    const report = word => f.options.host.attendBot("bot", pane, "report", word + " task branch=none");
    report("BLOCKED");
    f.options.host.attendBot("bot", pane, "report", "FAIL BUILD");
    assert.deepEqual(f.events, ["resume"]);
    report(status);
    assert.deepEqual(f.events, ["resume", "report"]);
    assert.equal(f.jobs.localView(f.owner.roomId, f.jobs.read(f.owner, "first"))[0].state, state);
    assert.equal(f.jobs.take(f.owner, "next"), false);
  });
}

for (const done of [true, false]) {
  test(`closing a group helper ${done ? "after DONE" : "without a report"} settles its job`, async t => {
    const f = groupFixture(t, "codex");
    await recovery.recoverWorkers(f.options);
    const [pane] = f.writes;
    if (done) f.jobs.localReport("bot", pane, "done");
    assert.equal(f.jobs.take(f.owner, "next"), false);
    if (done) await f.options.host.close({ sender: f.sender }, pane);
    else await f.options.host.closeForBot("bot", pane);
    assert.equal(f.jobs.read(f.owner, "first")[0].state, done ? "done" : "failed");
    assert.equal(f.jobs.take(f.owner, "next"), done);
  });

  test(`a missing group helper ${done ? "after DONE" : "with a saved exit"} settles on restart`, async t => {
    const f = groupFixture(t, "codex");
    if (done) {
      Object.assign(f.runs.left()[0], { state: "reported", doneReported: true });
    }
    const client = { left: () => "none", ended: () => done ? new Map() : new Map([[f.row.id, 1]]), prewarm() {} };
    await adoptWorkers({ ...f.options, client, recover: kept => recovery.recoverWorkers({ ...f.options, kept }) });
    assert.equal(f.jobs.read(f.owner, "first")[0].state, done ? "done" : "failed");
    assert.equal(f.jobs.take(f.owner, "next"), done);
    assert.deepEqual(f.writes, []);
  });
}

test("a missed restart note cannot fail a group helper that already resumed", async t => {
  const f = groupFixture(t, "codex");
  await recovery.recoverWorkers({ ...f.options, tries: 1, notePane: async () => { throw Error("offline"); } });
  await recovery.recoverWorkers(f.options);
  assert.equal(f.writes.length, 1);
  assert.deepEqual(f.events, ["resume"]);
  assert.equal(f.jobs.read(f.owner, "first")[0].state, "working");
  assert.equal(f.notes[0].text, "RESUMED: codex (codex).");
});

test("a live group helper reattaches without changing its job or starting another command", async t => {
  const f = groupFixture(t, "codex");
  const { id, helperRun } = f.row;
  const client = { left: () => "kept", prewarm: async () => true,
    panes: async () => [{ id, cols: 80, rows: 24, start: 1, mark: { kind: "C", value: id + ";work" } }],
    attach: () => ({ pty: { onData() {}, onExit() {}, onError() {}, kill() {} }, replayed: Promise.resolve() }) };
  await adoptWorkers({ client, runs: f.runs, host: f.options.host, mailbox: f.options.mailbox, wait: () => new Promise(() => {}),
    recover: kept => recovery.recoverWorkers({ ...f.options, kept }) });
  assert.match(f.notes[0].text, /^KEPT RUNNING:/);
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.writes, []);
  assert.equal(f.jobs.receipt("bot", id, helperRun, "exit", 0), f.owner.roomId);
});

test("a kept helper without a shell mark is not known to have exited", async t => {
  const f = groupFixture(t, "codex");
  const { id, helperRun } = f.row;
  const client = { left: () => "kept", prewarm: async () => true,
    panes: async () => [{ id, cols: 80, rows: 24, start: 1 }],
    attach: () => ({ pty: { onData() {}, onExit() {}, onError() {}, kill() {} }, replayed: Promise.resolve() }) };
  await adoptWorkers({ ...f.options, client, wait: () => new Promise(() => {}) });
  assert.deepEqual(f.events, []);
  assert.equal(f.jobs.receipt("bot", id, helperRun, "pulse"), f.owner.roomId);
  assert.equal(f.jobs.read(f.owner, "first")[0].state, "working");
});

for (const failure of ["no id", "refused", "lost reply", "unconfirmed"]) {
  test(`group helper recovery with ${failure} ends the job and keeps restart guidance`, async t => {
    const f = groupFixture(t, "codex", failure);
    await recovery.recoverWorkers(f.options);
    assert.equal(f.jobs.read(f.owner, "first")[0].state, "failed");
    assert.equal(f.jobs.take(f.owner, "next"), false);
    assert.equal(f.writes.length, failure === "unconfirmed" ? 1 : 0);
    assert.equal(f.events.at(-1), "failed");
    assert.match(f.notes[0].text, /^RESTARTED:.*FRESH/s);
  });
}

for (const engine of ["claude", "codex"]) {
  test(`a resumed ${engine} helper's job accepts only its new pane's receipts`, async t => {
    const f = groupFixture(t, engine);
    await recovery.recoverWorkers(f.options);
    await recovery.recoverWorkers(f.options);
    assert.deepEqual(f.events, ["resume"]);
    assert.equal(f.writes.length, 1);
    const [pane] = f.writes;
    const { helperRun } = f.row;
    const [saved] = createPaneRuns(f.file).left();
    assert.equal(saved.id, pane);
    assert.equal(saved.helperRun, helperRun);
    assert.equal(saved.session.source, "resume");
    assert.equal(f.jobs.receipt("bot", f.row.id, helperRun, "exit", 1), undefined);
    assert.equal(f.jobs.read(f.owner, "first")[0].state, "working");
    assert.equal(f.jobs.receipt("bot", pane, helperRun, "exit", 0), f.owner.roomId);
    assert.equal(f.jobs.take(f.owner, "next"), true);
    assert.deepEqual(f.notes.map(note => note.text), [`RESUMED: ${engine} (${engine}).`]);
  });

  test(`a group ${engine} helper resumes once after losing its host`, async t => {
    const f = fixture(t, []);
    const nativeId = randomUUID();
    const helperRun = randomUUID();
    const row = record(engine);
    let env;
    const host = createTerminalHost({ owner: () => ({ id: 1, send() {} }), resolveCwd: async () => ROOT,
      paneRuns: f.runs, platform: "win32", env: {}, freeMemory: () => 8 * 1024 ** 3, setPriority() {},
      mailbox: async () => ({ token: "fixture", binDir: ROOT }),
      workerLaunch: async () => ({ kind: "managed", executable: engine, args: ["task"], environment: {},
        account: { id: engine, generation: 0 }, session: { engine, launchGeneration: randomUUID(), nativeId: null, template: row.session.template } }),
      loadPty: () => ({ spawn(_shell, _args, options) {
        env = options.env;
        return { onData() {}, onExit() {}, write() {}, resize() {}, kill() {} };
      } }),
    });
    t.after(() => host.dispose());
    const { sessionId } = await host.openForBot("bot", { command: engine + " task", label: engine, helperRun });
    const captured = host.captureWorkerSession(`Bearer ${env.ORBIT_SESSION_AUTH}`, { pane: sessionId, launchGeneration: env.ORBIT_SESSION_GENERATION,
      session_id: nativeId, cwd: ROOT, transcript_path: null, source: "startup" });
    const runs = createPaneRuns(f.file);
    const launched = [];
    const options = { ...f.options, runs, host: { ...f.host, async openForBot(_bot, input, run) {
      if (!runs.claim(run.id)) throw Error("already claimed");
      launched.push(run.session.nativeId);
      return { sessionId: randomUUID() };
    } } };
    await recovery.recoverWorkers(options);
    await recovery.recoverWorkers(options);
    assert.deepEqual(launched, [nativeId], f.notes[0]?.text);
    assert.equal(captured, true);
    assert.deepEqual(f.notes.map(note => note.text), [`RESUMED: ${engine} (${engine}).`]);
  });

  test(`two ${engine} panes in one cwd resume their own ids in stagger order and notify their teacher once`, async (t) => {
    assert.ok(recovery);
    const rows = [record(engine, { label: "ONE" }), record(engine, { label: "TWO" })];
    const f = fixture(t, rows);
    await recovery.recoverWorkers(f.options);
    assert.deepEqual(f.launched.map((run) => run.session.nativeId), rows.map((run) => run.session.nativeId));
    assert.equal(f.waits.filter((ms) => ms === 2000).length, 1);
    assert.equal(f.notes.length, 1);
    assert.equal(f.notes[0].scope.teacher, "teacher");
    assert.match(f.notes[0].text, new RegExp(`^RESUMED:.*ONE \\(${engine}\\).*TWO \\(${engine}\\)`, "s"));
    assert.doesNotMatch(f.notes[0].text, /FRESH/);
    assert.equal(RESUME_NUDGE, NUDGE);
  });
}

test("claims survive a crash before spawn and cannot be consumed twice", (t) => {
  const row = record();
  const f = fixture(t, [row]);
  assert.equal(f.runs.claim(row.id), true);
  assert.equal(f.runs.claim(row.id), false);
  assert.equal(createPaneRuns(f.file).claim(row.id), false);
});

test("a failed atomic claim rolls back memory and never authorizes a spawn", (t) => {
  const row = record();
  const f = fixture(t, [row]);
  const before = fs.readFileSync(f.file, "utf8");
  const rename = t.mock.method(fs, "renameSync", () => { throw new Error("disk unavailable"); });
  assert.equal(f.runs.claim(row.id), false);
  assert.equal(fs.readFileSync(f.file, "utf8"), before);
  rename.mock.restore();
  assert.equal(f.runs.claim(row.id), true);
});

test("legacy templates, unconfirmed ids and missing ids keep RESTARTED guidance", async (t) => {
  assert.ok(recovery);
  const rows = [record(), record(), record(), record("grok")];
  delete rows[0].session.template;
  delete rows[1].session.source;
  rows[2].session.nativeId = null;
  const f = fixture(t, rows);
  await recovery.recoverWorkers(f.options);
  assert.equal(f.launched.length, 0);
  assert.match(f.notes[0].text, /RESTARTED:.*no launch template.*no confirmed id.*no id.*FRESH/s);
  assert.doesNotMatch(f.notes[0].text, /RESUMED:/);
});

test("malformed template metadata does not prevent recovery of another pane", async (t) => {
  assert.ok(recovery);
  const rows = [record(), record()];
  rows[0].session.template.executable = {};
  const f = fixture(t, rows);
  await recovery.recoverWorkers(f.options);
  assert.deepEqual(f.launched.map((run) => run.id), [rows[1].id]);
  assert.match(f.notes[0].text, /no launch template/);
});

test("other engines keep the existing RESTARTED note verbatim", async (t) => {
  assert.ok(recovery);
  const row = record("grok", { label: null });
  const f = fixture(t, [row]);
  await recovery.recoverWorkers(f.options);
  assert.equal(f.notes[0].text, restartNoteText([row]));
});

test("reported, ended and closed records never return", async (t) => {
  assert.ok(recovery);
  const f = fixture(t, [record("claude", { state: "reported" }), record("codex", { state: "ended" }), record("codex", { state: "closed" })]);
  await recovery.recoverWorkers(f.options);
  assert.equal(f.launched.length, 0);
  assert.equal(f.notes.length, 0);
});

test("prior-process callbacks cannot confirm a recovery claim", (t) => {
  const row = record();
  const f = fixture(t, [row]);
  assert.equal(f.runs.claim(row.id), true);
  assert.equal(f.runs.capture({ pane: row.id, launchGeneration: row.session.launchGeneration,
    session_id: row.session.nativeId, cwd: ROOT, transcript_path: null, source: "resume" }), false);
});

for (const reason of ["resume failed", "unexpected menu"]) {
  test(`${reason} stops retries after submission and keeps fallback guidance`, async (t) => {
    assert.ok(recovery);
    const f = fixture(t);
    f.host.workerResumeStatus = () => reason;
    await recovery.recoverWorkers(f.options);
    assert.equal(f.launched.length, 1);
    assert.match(f.notes[0].text, /RESTARTED:.*resume failed|RESTARTED:.*unexpected menu/s);
    assert.match(f.notes[0].text, /FRESH/);
  });
}

test("prelaunch failures retry finitely and a claim prevents retry after an uncertain spawn", async (t) => {
  assert.ok(recovery);
  const f = fixture(t, [record(), record()]);
  let calls = 0;
  f.host.openForBot = async (_bot, _input, run) => {
    calls++;
    if (run.id === f.runs.restarted().get("bot")[0].id) throw new Error("service unavailable");
    f.runs.claim(run.id);
    throw new Error("spawn acknowledgement lost");
  };
  await recovery.recoverWorkers(f.options);
  assert.equal(calls, 4);
  assert.match(f.notes[0].text, /resume failed/);
});

test("a usage hold never gets retried into an automatic policy bypass", async (t) => {
  assert.ok(recovery);
  const f = fixture(t);
  let calls = 0;
  f.host.openForBot = async () => { calls++; return { hold: "usage low" }; };
  await recovery.recoverWorkers(f.options);
  assert.equal(calls, 1);
  assert.match(f.notes[0].text, /resume held by usage policy/);
});

test("a previous claim never spawns again on a later boot", async (t) => {
  assert.ok(recovery);
  const row = record();
  const f = fixture(t, [row]);
  f.runs.claim(row.id);
  await recovery.recoverWorkers({ ...f.options, runs: createPaneRuns(f.file) });
  assert.equal(f.launched.length, 0);
  assert.match(f.notes[0].text, /RESTARTED:.*resume interrupted/s);
});

test("a crash after replacement or its report never revives the original pane", (t) => {
  const row = record();
  const f = fixture(t, [row]);
  assert.equal(f.runs.claim(row.id), true);
  const replacement = { ...row, id: randomUUID(), session: { ...row.session, recoveredFrom: row.id } };
  f.runs.started(replacement);
  assert.equal(f.runs.restarted().get("bot").length, 1);
  assert.deepEqual(createPaneRuns(f.file).restarted().get("bot").map((run) => run.id), [replacement.id]);
  f.runs.reported(replacement.id);
  assert.equal(createPaneRuns(f.file).restarted().size, 0);
});

test("mixed recovery notes keep FRESH guidance confined to failed panes", async (t) => {
  assert.ok(recovery);
  const rows = [record("claude"), record("codex")];
  const f = fixture(t, rows);
  const open = f.host.openForBot;
  f.host.openForBot = async (...args) => {
    if (args[2].session.engine === "codex") throw new Error("Worker account is unavailable or signed out");
    return open(...args);
  };
  await recovery.recoverWorkers(f.options);
  const [resumed, restarted] = f.notes[0].text.split("\nRESTARTED:");
  assert.match(resumed, /^RESUMED: claude \(claude\)/);
  assert.doesNotMatch(resumed, /codex|FRESH/);
  assert.match(restarted, /codex \(account signed out or unavailable\)/);
  assert.doesNotMatch(restarted, /claude/);
});

for (const status of ["pending", "resume failed", "unexpected menu"]) {
  test(`${status} closes only its replacement before FRESH guidance`, async (t) => {
    const rows = [record("claude"), record("codex")];
    const f = fixture(t, rows);
    f.host.workerResumeStatus = (id) => id === `new-${rows[0].id}` ? status : "resumed";
    let finishClose;
    const closing = new Promise((resolve) => { finishClose = resolve; });
    f.host.closeForBot = async (bot, id) => { f.closed.push({ bot, id }); await closing; };
    const recovering = recovery.recoverWorkers(f.options);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.notes.length, 0);
    assert.deepEqual(f.closed, [{ bot: "bot", id: `new-${rows[0].id}` }]);
    finishClose();
    await recovering;
    assert.match(f.notes[0].text, /FRESH/);
    assert.match(f.notes[0].text, /^RESUMED: codex/);
  });
}

test("old chat that reads like a menu does not close a worker the start hook then confirms", async (t) => {
  const f = fixture(t);
  const seen = ["unexpected menu", "resumed"];
  f.host.workerResumeStatus = () => seen.shift() ?? "resumed";
  await recovery.recoverWorkers(f.options);
  assert.deepEqual(f.closed, []);
  assert.match(f.notes[0].text, /^RESUMED: codex/);
});

test("a resume the start hook confirms during the last poll wait is kept", async (t) => {
  const f = fixture(t);
  const seen = ["pending", "pending", "resumed"];
  f.host.workerResumeStatus = () => seen.shift() ?? "resumed";
  await recovery.recoverWorkers(f.options);
  assert.deepEqual(f.closed, []);
  assert.match(f.notes[0].text, /^RESUMED: codex/);
});

test("a failed replacement close never sends FRESH guidance", async (t) => {
  const f = fixture(t);
  f.host.workerResumeStatus = () => "pending";
  f.host.closeForBot = async () => { throw new Error("close failed"); };
  await assert.rejects(recovery.recoverWorkers(f.options), /close failed/);
  assert.equal(f.notes.length, 0);
});

for (const text of ["The test failed to load configuration. I will fix it now.", "Error resuming the upload; retrying.", "No conversation found in the test fixture."]) {
  test(`ordinary output does not fail recovery: ${text}`, () => {
    const session = { exitCode: null, screen: { text: () => text }, workerSession: {} };
    assert.equal(recovery.workerResumeStatus(session), "pending");
    session.workerSession.confirmed = "resume";
    assert.equal(recovery.workerResumeStatus(session), "resumed");
  });
}

test("confirmed recovery cannot be downgraded by screen diagnostics or menus", () => {
  const session = { exitCode: null, screen: { text: () => "No conversation found with session ID: 00000000-0000-4000-8000-000000000001\nSign in to continue" }, workerSession: { confirmed: "resume" } };
  assert.equal(recovery.workerResumeStatus(session), "resumed");
});

test("does not fail a resume on a screen Wink answers", () => {
  const text = "Accessing workspace:\nYes, I trust this folder\nEnter to confirm · Esc to cancel";
  const session = { exitCode: null, worker: true, botPane: true, engine: "claude", screen: { text: () => text }, claudeStartupScreen: text };
  assert.equal(recovery.workerResumeStatus(session), "pending");
  session.claudeStartupScreen = null;
  assert.equal(recovery.workerResumeStatus(session), "unexpected menu");
  session.claudeStartupScreen = text;
  session.workerSession = { confirmed: "resume" };
  assert.equal(recovery.workerResumeStatus(session), "resumed");
});

for (const text of [
  "No conversation found with session ID: 00000000-0000-4000-8000-000000000001",
  "Error: No saved session found with ID 00000000-0000-4000-8000-000000000001. Run `codex resume` without an ID to choose from existing sessions.",
  "Failed to resume session from C:\\scratch\\rollout.jsonl: invalid session",
]) {
  test(`CLI resume diagnostic fails an unconfirmed recovery: ${text}`, () => {
    assert.equal(recovery.workerResumeStatus({ exitCode: null, screen: { text: () => text } }), "resume failed");
    assert.equal(recovery.workerResumeStatus({ exitCode: null, screen: { text: () => `The fixture printed: ${text}` } }), "pending");
  });
}

test("a failed claim release stays claimed in memory and on disk", (t) => {
  const row = record();
  const f = fixture(t, [row]);
  assert.equal(f.runs.claim(row.id), true);
  const rename = t.mock.method(fs, "renameSync", () => { throw new Error("disk unavailable"); });
  assert.equal(f.runs.releaseClaim(row.id), false);
  assert.equal(f.runs.claim(row.id), false);
  rename.mock.restore();
  assert.equal(createPaneRuns(f.file).claim(row.id), false);
  assert.equal(f.runs.releaseClaim(row.id), true);
  assert.equal(createPaneRuns(f.file).claim(row.id), true);
});

test("a successful replacement keeps its claim", (t) => {
  const row = record();
  const f = fixture(t, [row]);
  assert.equal(f.runs.claim(row.id), true);
  f.runs.started({ ...row, id: randomUUID(), session: { ...row.session, recoveredFrom: row.id } });
  assert.equal(f.runs.releaseClaim(row.id), false);
  assert.equal(f.runs.claim(row.id), false);
});

for (const failure of ["launch", "start", "hold"]) {
  test(`${failure} releases a claimed recovery durably before retry`, async (t) => {
    const row = record();
    const f = fixture(t, [row]);
    const owner = { id: 1, isDestroyed: () => false, send() {} };
    let launches = 0;
    const host = createTerminalHost({ authorize() {}, owner: () => owner, resolveCwd: async () => ROOT,
      paneRuns: f.runs, platform: "linux", env: { SHELL: "/bin/sh" }, freeMemory: () => 8 * 1024 ** 3,
      workerLaunch: async () => {
        launches++;
        assert.ok(JSON.parse(fs.readFileSync(f.file, "utf8"))[0].recovery?.claimedAt);
        if (failure === "launch") throw new Error("launch failed");
        if (failure === "hold") return { kind: "hold", hold: "usage low" };
        return { kind: "managed", executable: "codex", args: [], environment: {}, account: { id: "codex", generation: 0 } };
      },
      loadPty: () => ({ spawn() { throw new Error("start failed"); } }),
    });
    t.after(() => host.dispose());
    for (let attempt = 0; attempt < 2; attempt++) {
      const opening = host.openForBot("bot", { cwd: ROOT, command: "codex" }, row);
      if (failure === "hold") assert.deepEqual(await opening, { hold: "usage low" });
      else await assert.rejects(opening, new RegExp(`${failure} failed`));
      assert.equal(f.runs.restarted().get("bot")[0].recovery, undefined);
      assert.equal(createPaneRuns(f.file).restarted().get("bot")[0].recovery, undefined);
    }
    assert.equal(launches, 2);
  });
}

test("a rejected claim never calls worker launch or releases another claim", async (t) => {
  const row = record();
  const f = fixture(t, [row]);
  assert.equal(f.runs.claim(row.id), true);
  const owner = { id: 1, isDestroyed: () => false, send() {} };
  let launches = 0;
  const host = createTerminalHost({ authorize() {}, owner: () => owner, resolveCwd: async () => ROOT,
    paneRuns: f.runs, platform: "linux", env: { SHELL: "/bin/sh" }, freeMemory: () => 8 * 1024 ** 3,
    workerLaunch: async () => { launches++; throw new Error("must not launch"); },
  });
  t.after(() => host.dispose());
  await assert.rejects(host.openForBot("bot", { cwd: ROOT, command: "codex" }, row), /claimed/);
  assert.equal(launches, 0);
  assert.ok(f.runs.restarted().get("bot")[0].recovery);
});

test("zero-account recovery claims its run and resumes it in the same unrouted pane", async (t) => {
  assert.ok(recovery);
  const row = record("claude");
  row.session.unrouted = true;
  const f = fixture(t, [row]);
  const children = [];
  const inputs = [];
  const owner = { id: 1, isDestroyed: () => false, send() {} };
  const host = createTerminalHost({ authorize() {}, owner: () => owner, resolveCwd: async () => ROOT, workerAccountsEnabled: false,
    paneRuns: f.runs, platform: "win32", env: { PATH: "C:/fixture/bin", CLAUDE_CONFIG_DIR: "C:/fixture/claude" }, freeMemory: () => 8 * 1024 ** 3, setPriority() {},
    mailbox: async () => ({ url: "http://127.0.0.1:9", token: "fresh", binDir: "C:/bin" }),
    workerLaunch: async (input) => {
      inputs.push(input);
      return { kind: "unrouted", executable: "claude", args: ["--model", "fixture", "-r", row.session.nativeId, NUDGE], workerSettings: true, account: { id: "claude", generation: 0 },
        session: { engine: "claude", nativeId: row.session.nativeId, launchGeneration: randomUUID(), template: row.session.template } };
    },
    loadPty: () => ({ spawn(_shell, args, options) {
      const child = { args, options, writes: [], onData(fn) { this.data = fn; }, onExit(fn) { this.exit = fn; }, write(text) { this.writes.push(text); }, resize() {}, kill() {} };
      children.push(child);
      return child;
    } }),
  });
  t.after(() => host.dispose());
  const pane = await host.openForBot(row.botId, { label: row.label, cwd: ROOT, command: "claude" }, row);
  assert.equal(inputs[0].resume.unrouted, true);
  assert.equal(JSON.parse(fs.readFileSync(f.file, "utf8")).find((run) => run.id === row.id).recovery.replacement, pane.sessionId);
  assert.equal(children[0].args.includes("-NoProfile"), false);
  assert.equal(children[0].options.env.CLAUDE_CONFIG_DIR, "C:/fixture/claude");
  assert.equal(children[0].writes[0], `& 'claude' '--model' 'fixture' '-r' '${row.session.nativeId}' '${NUDGE}' '--settings' '${path.join("C:/bin", "claude-worker.json")}'\r`);
  const env = children[0].options.env;
  assert.equal(host.captureWorkerSession(`Bearer ${env.ORBIT_SESSION_AUTH}`, { pane: pane.sessionId, launchGeneration: env.ORBIT_SESSION_GENERATION,
    session_id: row.session.nativeId, cwd: ROOT, transcript_path: null, source: "resume" }), true);
  assert.equal(host.workerResumeStatus(pane.sessionId), "resumed");
  const resumed = JSON.parse(fs.readFileSync(f.file, "utf8")).find((run) => run.id === pane.sessionId);
  assert.deepEqual([resumed.session.unrouted, resumed.session.recoveredFrom, resumed.session.source], [true, row.id, "resume"]);
  await assert.rejects(host.openForBot(row.botId, { cwd: ROOT, command: "claude" }, row), /claimed/);
  assert.equal(children.length, 1);
});

test("managed recovery preserves teacher and binds a new pane, generation and fresh grant", async (t) => {
  assert.ok(recovery);
  const row = record("claude");
  const f = fixture(t, [row]);
  const children = [];
  const owner = { id: 1, isDestroyed: () => false, send() {} };
  const host = createTerminalHost({ authorize() {}, owner: () => owner, resolveCwd: async () => ROOT,
    paneRuns: f.runs, platform: "linux", env: { SHELL: "/bin/sh" }, freeMemory: () => 8 * 1024 ** 3, setPriority() {},
    mailbox: async () => ({ url: "http://127.0.0.1:9", token: "fresh" }),
    workerLaunch: async (input) => {
      assert.equal(input.resume.nativeId, row.session.nativeId);
      return { kind: "managed", executable: "claude", args: ["-r", row.session.nativeId, NUDGE], environment: {}, account: { id: "claude", generation: 0 },
        session: { engine: "claude", nativeId: row.session.nativeId, launchGeneration: randomUUID(), template: row.session.template } };
    },
    loadPty: () => ({ spawn(_shell, _args, options) {
      const child = { options, onData(fn) { this.data = fn; }, onExit(fn) { this.exit = fn; }, write() {}, resize() {}, kill() {} };
      children.push(child);
      return child;
    } }),
  });
  t.after(() => host.dispose());
  const pane = await host.openForBot(row.botId, { label: row.label, cwd: ROOT, command: "claude" }, row);
  assert.notEqual(pane.sessionId, row.id);
  assert.equal(children[0].options.env.ORBIT_TEACHER, "teacher");
  assert.equal(host.workerResumeStatus(pane.sessionId), "pending");
  const env = children[0].options.env;
  assert.equal(host.captureWorkerSession(`Bearer ${env.ORBIT_SESSION_AUTH}`, { pane: pane.sessionId, launchGeneration: env.ORBIT_SESSION_GENERATION,
    session_id: row.session.nativeId, cwd: ROOT, transcript_path: null, source: "resume" }), true);
  assert.equal(host.workerResumeStatus(pane.sessionId), "resumed");
  children[0].data("Error: No conversation found with session ID");
  assert.equal(host.workerResumeStatus(pane.sessionId), "resumed");
  await assert.rejects(host.openForBot(row.botId, { cwd: ROOT, command: "claude" }, row), /claimed/);
  assert.equal(children.length, 1);
});

test("a recovered BLOCKED worker launches with its question", async (t) => {
  const row = record("claude", { blocked: "FIX-B which key?" });
  const f = fixture(t, [row]);
  const owner = { id: 1, isDestroyed: () => false, send() {} };
  const inputs = [];
  const host = createTerminalHost({ authorize() {}, owner: () => owner, resolveCwd: async () => ROOT,
    paneRuns: f.runs, platform: "linux", env: { SHELL: "/bin/sh" }, freeMemory: () => 8 * 1024 ** 3, setPriority() {},
    mailbox: async () => ({ url: "http://127.0.0.1:9", token: "fresh" }),
    workerLaunch: async (input) => {
      inputs.push(input);
      return { kind: "managed", executable: "claude", args: ["-r", row.session.nativeId, NUDGE], environment: {}, account: { id: "claude", generation: 0 },
        session: { engine: "claude", nativeId: row.session.nativeId, launchGeneration: randomUUID(), template: row.session.template } };
    },
    loadPty: () => ({ spawn() { return { onData() {}, onExit() {}, write() {}, resize() {}, kill() {} }; } }),
  });
  t.after(() => host.dispose());
  const pane = await host.openForBot(row.botId, { label: row.label, cwd: ROOT, command: "claude" }, row);
  assert.equal(inputs[0].resume.blocked, "FIX-B which key?");
  assert.equal(JSON.parse(fs.readFileSync(f.file, "utf8")).find((run) => run.id === pane.sessionId).blocked, "FIX-B which key?");
});

function gatedRecovery(t, count, freeMemory) {
  const rows = Array.from({ length: count }, (_, index) => record("claude", { label: `W${index + 1}` }));
  const f = fixture(t, rows);
  const g = { ...f, rows, children: [], warnings: [], clock: 0, opens: 0 };
  const owner = { id: 1, isDestroyed: () => false, send() {} };
  const host = createTerminalHost({ authorize() {}, owner: () => owner, resolveCwd: async () => ROOT, now: () => g.clock,
    paneRuns: f.runs, platform: "linux", env: { SHELL: "/bin/sh" }, freeMemory: () => freeMemory(g), setPriority() {},
    mailbox: async () => ({ url: "http://127.0.0.1:9", token: "fresh" }),
    workerLaunch: async (input) => ({ kind: "managed", executable: "claude", args: ["-r", input.resume.nativeId, NUDGE], environment: {}, account: { id: "claude", generation: 0 },
      session: { engine: "claude", nativeId: input.resume.nativeId, launchGeneration: randomUUID(), template: input.resume.template } }),
    loadPty: () => ({ spawn() {
      const child = { onData(fn) { this.data = fn; }, onExit(fn) { this.exit = fn; }, write() {}, resize() {}, kill() {} };
      g.children.push(child);
      return child;
    } }),
  });
  t.after(() => host.dispose());
  g.options = { ...f.options, wait: async (ms) => { f.waits.push(ms); g.clock += ms; },
    host: {
      async openForBot(...args) {
        g.opens += 1;
        const pane = await host.openForBot(...args);
        if (pane.warning) g.warnings.push(pane.warning);
        return pane;
      },
      workerResumeStatus: () => "resumed", closeForBot: (...args) => host.closeForBot(...args),
    } };
  return g;
}

test("all 16 workers resume on the first attempt even when memory readings lag", async (t) => {
  assert.ok(recovery);
  // The reading lags: no resumed worker has loaded yet, so it stays at 6 GB.
  const g = gatedRecovery(t, 16, () => 6 * 1024 ** 3);
  await recovery.recoverWorkers(g.options);
  assert.equal(g.children.length, 16);
  assert.equal(g.opens, 16);
  assert.equal(g.clock, 30_000);
  assert.match(g.warnings.at(-1), /Low memory/);
  assert.equal(g.notes.length, 1);
  assert.equal(g.notes[0].text, `RESUMED: ${g.rows.map((row) => `${row.label} (claude)`).join(", ")}.`);
});

test("a low-memory warning does not prevent the last worker from resuming", async (t) => {
  assert.ok(recovery);
  const g = gatedRecovery(t, 3, (run) => (1.5 - run.children.length * 0.6) * 1024 ** 3);
  await recovery.recoverWorkers(g.options);
  assert.equal(g.children.length, 3);
  assert.equal(g.opens, 3);
  assert.equal(g.clock, 4_000);
  assert.match(g.warnings.at(-1), /Low memory \(0\.3 GB free/);
  assert.equal(g.notes[0].text, "RESUMED: W1 (claude), W2 (claude), W3 (claude).");
  assert.equal(g.runs.restarted().size, 0);
});

function appStart(file) {
  const owner = { id: 1, isDestroyed: () => false, send() {} };
  const runs = createPaneRuns(file);
  const host = createTerminalHost({ authorize() {}, owner: () => owner, resolveCwd: async () => ROOT, paneRuns: runs, platform: "linux", env: { SHELL: "/bin/sh" }, freeMemory: () => 8 * 1024 ** 3,
    loadPty: () => ({ spawn: () => ({ onData() {}, onExit() {}, write() {}, resize() {}, kill() {} }) }) });
  return { runs, host };
}

async function until(check) {
  for (let i = 0; i < 400 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(check());
}

// One app start against a worker host that is "unknown" (unreachable), "kept" (reachable) or "none"; `resumed` is what the restart path brings back.
async function boot(file, reach, listed = []) {
  const b = { app: appStart(file), resumed: [], reports: 0, tick: null };
  b.client = { reach, listed, dropped: [], left: () => b.client.reach, ended: () => new Map(), prewarm: async () => b.client.reach === "kept", panes: async () => b.client.listed,
    attach: () => null, drop: (id) => b.client.dropped.push(id), state: () => ({ fault: { detail: "fixture" } }) };
  void adoptWorkers({ client: b.client, runs: b.app.runs, host: b.app.host, wait: () => new Promise((resolve) => { b.tick = resolve; }), recover: async () => {
    // The note lands, so every record it named is done.
    for (const [botId, panes] of b.app.runs.restarted()) {
      b.resumed.push(...panes.map((run) => run.label));
      b.app.runs.forget(botId);
    }
    b.reports++;
  } });
  await until(() => b.reports === 1);
  return b;
}

test("a pane that ran in the app while the worker host was down resumes at the next start and never comes back once closed", async (t) => {
  const file = path.join(ROOT, randomUUID(), "pane-runs.json");
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  // Start 1: the host cannot be reached, so the pane runs in the app, and an update quits it mid-run.
  const first = appStart(file);
  await first.host.openForBot("bot", { label: "GHOST", cwd: ROOT, command: "codex" });
  await first.host.dispose();
  // Start 2: the host is still out of reach, but it never had the pane. Its resume is closed after its report; LIVE is mid-run at the next quit.
  const second = await boot(file, "unknown");
  const resumed = await second.app.host.openForBot("bot", { label: "GHOST", cwd: ROOT, command: "codex" });
  assert.deepEqual(await second.app.host.closeForBot("bot", resumed.sessionId), { alreadyClosed: false });
  await second.app.host.openForBot("bot", { label: "LIVE", cwd: ROOT, command: "codex" });
  await second.app.host.dispose();
  // Start 3: the host is back with nothing in it.
  const third = await boot(file, "kept");
  assert.deepEqual([second.resumed, third.resumed], [["GHOST"], ["LIVE"]]);
});

test("a pane closed while the worker host was down is neither taken back nor resumed when the host returns", async (t) => {
  const file = path.join(ROOT, randomUUID(), "pane-runs.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const [closed, live] = [randomUUID(), randomUUID()];
  // The last quit left both panes running in the host.
  fs.writeFileSync(file, JSON.stringify([["CLOSED", closed], ["LIVE", live]].map(([label, id]) => ({ id, botId: "bot", teacher: "bot", label, cwd: ROOT, spawnedAt: 0, state: "running", kept: true }))));
  const start = await boot(file, "unknown");
  assert.deepEqual(await start.app.host.closeForBot("bot", closed.slice(0, 8)), { alreadyClosed: true });
  // The host comes back still running the closed pane; LIVE is gone from it.
  Object.assign(start.client, { reach: "kept", listed: [{ id: closed }] });
  start.tick();
  await until(() => start.reports === 2);
  assert.deepEqual([start.resumed, start.client.dropped], [["LIVE"], [closed]]);
  assert.equal(createPaneRuns(file).restarted().size, 0);
});

test("a worker host back while the panes that ran in the app still resume never tells the bot to redo them", async (t) => {
  assert.ok(recovery);
  const f = fixture(t, [record("claude", { label: "HOSTED", kept: true }), record("claude", { label: "LOCAL", local: true })]);
  let ready = false;
  let loaded;
  const loading = new Promise((resolve) => { loaded = resolve; });
  f.host.workerResumeStatus = () => ready ? "resumed" : "pending";
  let tick = null;
  const next = () => { const resolve = tick; tick = null; resolve(); };
  const client = { reach: "unknown", left: () => client.reach, ended: () => new Map(), prewarm: async () => client.reach === "kept", panes: async () => [],
    attach: () => null, drop() {}, state: () => ({ fault: { detail: "fixture" } }) };
  const done = adoptWorkers({ client, runs: f.runs, host: f.host, wait: () => new Promise((resolve) => { tick = resolve; }),
    recover: (kept) => recovery.recoverWorkers({ ...f.options, kept, wait: (ms) => ms === 500 ? loading : Promise.resolve() }) });
  await until(() => f.launched.length === 1);
  // The host answers the next pass, gone with HOSTED, while LOCAL still loads.
  client.reach = "kept";
  if (tick) {
    next();
    await until(() => f.launched.length === 2);
  }
  ready = true;
  loaded();
  await until(() => tick || f.notes.length === 2);
  if (tick) next();
  await done;
  assert.deepEqual(f.launched.map((run) => run.label), ["LOCAL", "HOSTED"]);
  const notes = f.notes.map((note) => note.text).join("\n");
  assert.match(notes, /RESUMED: LOCAL \(claude\)/);
  assert.match(notes, /RESUMED: HOSTED \(claude\)/);
  assert.doesNotMatch(notes, /RESTARTED|FRESH/);
});

test("a pane the DLL-init retry moves from the app into the worker host is no longer marked as run in the app", async (t) => {
  const file = path.join(ROOT, randomUUID(), "pane-runs.json");
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const owner = { id: 1, isDestroyed: () => false, send() {} };
  const children = [];
  let hostUp = false;
  const host = createTerminalHost({ authorize() {}, owner: () => owner, resolveCwd: async () => ROOT, paneRuns: createPaneRuns(file), platform: "linux", env: { SHELL: "/bin/sh" }, freeMemory: () => 8 * 1024 ** 3, setPriority() {},
    loadPty: () => ({ spawn: () => { const child = { onData() {}, onExit(fn) { child.exit = fn; }, write() {}, resize() {}, kill() {} }; children.push(child); return child; } }),
    hostPty: () => hostUp ? { pid: 1, ready: Promise.resolve(), onData() {}, onExit() {}, onError() {}, write() {}, resize() {}, kill() {}, hosted: () => true } : null });
  t.after(() => host.dispose());
  const pane = await host.openForBot("bot", { label: "MOVED", cwd: ROOT, command: "codex" });
  const row = () => JSON.parse(fs.readFileSync(file, "utf8")).find((run) => run.id === pane.sessionId);
  assert.equal(row().local, true);
  hostUp = true;
  children[0].exit({ exitCode: 0xC0000142 });
  await until(() => !row().local);
});
