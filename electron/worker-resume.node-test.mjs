import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createPaneRuns, restartNoteText } from "./pane-runs.mjs";
import { createTerminalHost } from "./terminal-host.mjs";
import { adoptWorkers } from "./worker-host-adopt.mjs";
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

for (const engine of ["claude", "codex"]) {
  test(`two ${engine} panes in one cwd resume their own ids in stagger order and notify their teacher separately`, async (t) => {
    assert.ok(recovery);
    const rows = [record(engine, { label: "ONE" }), record(engine, { label: "TWO" })];
    const f = fixture(t, rows);
    await recovery.recoverWorkers(f.options);
    assert.deepEqual(f.launched.map((run) => run.session.nativeId), rows.map((run) => run.session.nativeId));
    assert.equal(f.waits.filter((ms) => ms === 2000).length, 1);
    assert.equal(f.notes.length, 2);
    assert.equal(f.notes[0].scope.teacher, "teacher");
    assert.deepEqual(f.notes.map(note => note.text), [`RESUMED: ONE (${engine}).`, `RESUMED: TWO (${engine}).`]);
    assert.doesNotMatch(f.notes[0].text, /FRESH/);
    assert.equal(RESUME_NUDGE, NUDGE);
  });
}

test("a helper the person typed into comes back with its conversation after a restart", async (t) => {
  const row = record("codex", { personTyped: true });
  const f = fixture(t, [row]);
  await recovery.recoverWorkers(f.options);
  assert.deepEqual(f.launched.map((run) => run.session.nativeId), [row.session.nativeId]);
  assert.deepEqual(f.notes.map((note) => note.text), ["RESUMED: codex (codex)."]);
});

for (const [engine, screen, input, mail] of [
  ["claude", "  ⎿  You've reached your Fable limit. Switch to another model, or manage usage credits at\r\n     https://claude.ai/settings/usage?from=cc_cli_limit_message, to continue.\r\n", /^LIMIT: Claude hit its Fable limit/, {}],
  ["claude", "  ⎿  You've hit your session limit · resets 3am (Asia/Seoul)\r\n\r\n  What do you want to do?\r\n  ❯ 1. Stop and wait for limit to reset\r\n    2. Upgrade your plan\r\n", /^LIMIT:/, {}],
  ["claude", "\x1b[2J\x1b[H✻ Working… (5s · esc to interrupt)\r\n───────────────────\r\n> \r\n───────────────────\r\n  ⏵⏵ bypass permissions on · 3% until auto-compact\r\n", /^Context is getting full/],
  ["codex", "\x1b[2J\x1b[H■ Selected model is at capacity. Please try a different model.\r\n\r\n› \r\n\r\n  100% context left · ? for shortcuts\x1b[3;3H", /^continue\S+\r$/],
]) {
  test(`taking back the same ${engine} screen does not repeat ${input}`, async (t) => {
    const row = record(engine, { engine });
    const f = fixture(t, [row]);
    const actions = [];
    let now = Date.now();
    t.mock.timers.enable({ apis: ["setInterval"] });
    for (let start = 0; start < 2; start++) {
      const paneRuns = start ? createPaneRuns(f.file) : f.runs;
      const owner = { id: 7, send() {} };
      const host = createTerminalHost({ owner: () => owner, paneRuns, now: () => now, stallCheckMs: 1000, notePane: async (_mail, _scope, text) => actions.push(text) });
      const pty = { onData(fn) { this.data = fn; }, onExit() {}, onDetach(fn) { this.detach = fn; }, write(text) { actions.push(text); } };
      const adopted = host.adoptPane(paneRuns.left()[0], { start: now, cols: 120, rows: 30 }, { pty, replayed: Promise.resolve() }, mail);
      pty.data(screen);
      await adopted;
      now += 121_000;
      t.mock.timers.tick(1000);
      await new Promise(resolve => setImmediate(resolve));
      pty.detach();
      await host.dispose();
      assert.equal(actions.length, 1);
      assert.match(actions[0], input);
    }
  });
}

for (const waits of [true, false]) {
  test(`a kept helper that ${waits ? "waits for" : "got"} its card is told as such after a restart`, async (t) => {
    const f = fixture(t, [record("claude", { engine: "claude", waits })]);
    const notes = [];
    let now = Date.now();
    t.mock.timers.enable({ apis: ["setInterval"] });
    const host = createTerminalHost({ owner: () => ({ id: 7, send() {} }), paneRuns: f.runs, now: () => now, stallCheckMs: 1000, notePane: async (_mail, _scope, text) => notes.push(text) });
    t.after(() => host.dispose());
    const pty = { onData(fn) { this.data = fn; }, onExit() {}, onDetach() {}, detach() {}, write() {}, kill() {} };
    const adopted = host.adoptPane(f.runs.left()[0], { start: now, cols: 120, rows: 30 }, { pty, replayed: Promise.resolve() }, {});
    pty.data("I have read the header.\r\n");
    await adopted;
    now += 121_000;
    t.mock.timers.tick(1000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(notes.length, 1);
    assert.equal(notes[0].includes("It waits for its card"), waits);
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
  assert.match(f.notes.map(note => note.text).join(" "), /RESTARTED:.*no launch template.*no confirmed id.*no id.*FRESH/s);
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

test("a failed resume stops retries after submission and keeps fallback guidance", async (t) => {
  assert.ok(recovery);
  const f = fixture(t);
  f.host.workerResumeStatus = () => "resume failed";
  await recovery.recoverWorkers(f.options);
  assert.equal(f.launched.length, 1);
  assert.match(f.notes[0].text, /RESTARTED:.*resume failed/s);
  assert.match(f.notes[0].text, /FRESH/);
});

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
  const [resumed, restarted] = f.notes.map(note => note.text);
  assert.match(resumed, /^RESUMED: claude \(claude\)/);
  assert.doesNotMatch(resumed, /codex|FRESH/);
  assert.match(restarted, /codex \(account signed out or unavailable\)/);
  assert.doesNotMatch(restarted, /claude/);
});

for (const status of ["pending", "unexpected menu"]) test("a live resume without a confirming hook stays open: " + status, async t => {
  const f = fixture(t);
  f.host.workerResumeStatus = () => status;
  await recovery.recoverWorkers(f.options);
  assert.deepEqual(f.closed, []);
  assert.match(f.notes[0].text, /unconfirmed/i);
  assert.doesNotMatch(f.notes[0].text, /FRESH/);
});

test("a failed resume closes only its replacement before FRESH guidance", async (t) => {
  const rows = [record("claude"), record("codex")];
  const f = fixture(t, rows);
  f.host.workerResumeStatus = (id) => id === `new-${rows[0].id}` ? "resume failed" : "resumed";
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
  assert.match(f.notes[1].text, /^RESUMED: codex/);
});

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
  f.host.workerResumeStatus = () => "resume failed";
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

// Opening a pane first files it under a chat; the launch is the second call.
const filed = (launch, filings = []) => (input) => input.mode === "pane" ? (filings.push(input), { kind: "pane" }) : launch(input);

for (const failure of ["launch", "start", "hold"]) {
  test(`${failure} releases a claimed recovery durably before retry`, async (t) => {
    const row = record();
    const f = fixture(t, [row]);
    const owner = { id: 1, isDestroyed: () => false, send() {} };
    let launches = 0;
    const host = createTerminalHost({ authorize() {}, owner: () => owner, resolveCwd: async () => ROOT,
      paneRuns: f.runs, platform: "linux", env: { SHELL: "/bin/sh" }, freeMemory: () => 8 * 1024 ** 3,
      workerLaunch: filed(async () => {
        launches++;
        assert.ok(JSON.parse(fs.readFileSync(f.file, "utf8"))[0].recovery?.claimedAt);
        if (failure === "launch") throw new Error("launch failed");
        if (failure === "hold") return { kind: "hold", hold: "usage low" };
        return { kind: "managed", executable: "codex", args: [], environment: {}, account: { id: "codex", generation: 0 } };
      }),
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
    workerLaunch: filed(async (input) => {
      inputs.push(input);
      return { kind: "unrouted", executable: "claude", args: ["--model", "fixture", "-r", row.session.nativeId, NUDGE], workerSettings: true, account: { id: "claude", generation: 0 },
        session: { engine: "claude", nativeId: row.session.nativeId, launchGeneration: randomUUID(), template: row.session.template } };
    }),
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
  const filings = [];
  const owner = { id: 1, isDestroyed: () => false, send() {} };
  const host = createTerminalHost({ authorize() {}, owner: () => owner, resolveCwd: async () => ROOT,
    paneRuns: f.runs, platform: "linux", env: { SHELL: "/bin/sh" }, freeMemory: () => 8 * 1024 ** 3, setPriority() {},
    mailbox: async () => ({ url: "http://127.0.0.1:9", token: "fresh" }),
    workerLaunch: filed(async (input) => {
      assert.equal(input.resume.nativeId, row.session.nativeId);
      return { kind: "managed", executable: "claude", args: ["-r", row.session.nativeId, NUDGE], environment: {}, account: { id: "claude", generation: 0 },
        session: { engine: "claude", nativeId: row.session.nativeId, launchGeneration: randomUUID(), template: row.session.template } };
    }, filings),
    loadPty: () => ({ spawn(_shell, _args, options) {
      const child = { options, onData(fn) { this.data = fn; }, onExit(fn) { this.exit = fn; }, write() {}, resize() {}, kill() {} };
      children.push(child);
      return child;
    } }),
  });
  t.after(() => host.dispose());
  const pane = await host.openForBot(row.botId, { label: row.label, cwd: ROOT, command: "claude" }, row);
  assert.notEqual(pane.sessionId, row.id);
  assert.deepEqual(filings.map((pane) => [pane.paneId, pane.recoveredFrom]), [[pane.sessionId, row.id]]);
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
    workerLaunch: filed(async (input) => {
      inputs.push(input);
      return { kind: "managed", executable: "claude", args: ["-r", row.session.nativeId, NUDGE], environment: {}, account: { id: "claude", generation: 0 },
        session: { engine: "claude", nativeId: row.session.nativeId, launchGeneration: randomUUID(), template: row.session.template } };
    }),
    loadPty: () => ({ spawn() { return { onData() {}, onExit() {}, write() {}, resize() {}, kill() {} }; } }),
  });
  t.after(() => host.dispose());
  const pane = await host.openForBot(row.botId, { label: row.label, cwd: ROOT, command: "claude" }, row);
  assert.equal(inputs[0].resume.blocked, "FIX-B which key?");
  assert.equal(JSON.parse(fs.readFileSync(f.file, "utf8")).find((run) => run.id === pane.sessionId).blocked, "FIX-B which key?");
});

for (const cancel of [false, true]) {
  test(`a recovery asked for while its AI updates waits for the update, then resumes (cancelled: ${cancel})`, async (t) => {
    const row = record("codex");
    const f = fixture(t, [row]);
    const owner = { id: 1, isDestroyed: () => false, send() {} };
    const children = [];
    const inputs = [];
    let finish;
    const update = new Promise((resolve) => { finish = resolve; });
    const host = createTerminalHost({ authorize() {}, owner: () => owner, resolveCwd: async () => ROOT,
      paneRuns: f.runs, platform: "linux", env: { SHELL: "/bin/sh" }, freeMemory: () => 8 * 1024 ** 3, setPriority() {},
      mailbox: async () => ({ url: "http://127.0.0.1:9", token: "fresh" }),
      workerLaunch: filed(async (input) => {
        inputs.push(input);
        if (!input.wait) return { kind: "updating" };
        await update;
        return { kind: "managed", executable: "codex", args: ["resume", row.session.nativeId, NUDGE], environment: {}, account: { id: "codex", generation: 0 },
          session: { engine: "codex", nativeId: row.session.nativeId, launchGeneration: randomUUID(), template: row.session.template } };
      }),
      loadPty: () => ({ spawn() {
        const child = { onData() {}, onExit() {}, write() {}, resize() {}, kill() {} };
        children.push(child);
        return child;
      } }),
    });
    t.after(() => host.dispose());
    const opening = host.openForBot(row.botId, { label: row.label, cwd: ROOT, command: "codex" }, row);
    while (inputs.length < 2) await Promise.race([opening, new Promise((resolve) => setImmediate(resolve))]);
    assert.deepEqual(inputs.map((input) => [input.resume.nativeId, input.wait]), [[row.session.nativeId, undefined], [row.session.nativeId, true]]);
    if (cancel) host.dispose();
    finish();
    if (cancel) {
      await assert.rejects(opening, /shutting down/);
      assert.equal(children.length, 0);
      assert.equal(f.runs.claim(row.id), true);
    } else {
      assert.ok((await opening).sessionId);
      assert.equal(children.length, 1);
    }
  });
}

function gatedRecovery(t, count, freeMemory) {
  const rows = Array.from({ length: count }, (_, index) => record("claude", { label: `W${index + 1}` }));
  const f = fixture(t, rows);
  const g = { ...f, rows, children: [], clock: 0, opens: 0 };
  const owner = { id: 1, isDestroyed: () => false, send() {} };
  const host = createTerminalHost({ authorize() {}, owner: () => owner, resolveCwd: async () => ROOT, now: () => g.clock,
    paneRuns: f.runs, platform: "linux", env: { SHELL: "/bin/sh" }, freeMemory: () => freeMemory(g), setPriority() {},
    mailbox: async () => ({ url: "http://127.0.0.1:9", token: "fresh" }),
    workerLaunch: filed(async (input) => ({ kind: "managed", executable: "claude", args: ["-r", input.resume.nativeId, NUDGE], environment: {}, account: { id: "claude", generation: 0 },
      session: { engine: "claude", nativeId: input.resume.nativeId, launchGeneration: randomUUID(), template: input.resume.template } })),
    loadPty: () => ({ spawn() {
      const child = { onData(fn) { this.data = fn; }, onExit(fn) { this.exit = fn; }, write() {}, resize() {}, kill() {} };
      g.children.push(child);
      return child;
    } }),
  });
  t.after(() => host.dispose());
  g.options = { ...f.options, wait: async (ms) => { f.waits.push(ms); g.clock += ms; },
    host: { openForBot: (...args) => { g.opens += 1; return host.openForBot(...args); }, workerResumeStatus: () => "resumed", closeForBot: (...args) => host.closeForBot(...args) } };
  return g;
}

test("recovered workers refused only while earlier ones load wait for them, and all 16 resume", async (t) => {
  assert.ok(recovery);
  // The reading lags: no resumed worker has loaded yet, so it stays at 6 GB.
  const g = gatedRecovery(t, 16, () => 6 * 1024 ** 3);
  await recovery.recoverWorkers(g.options);
  assert.equal(g.children.length, 16);
  assert.equal(g.opens, 16 + 20);
  assert.equal(g.clock, 70_000);
  assert.deepEqual(g.notes.map(note => note.text), g.rows.map(row => `RESUMED: ${row.label} (claude).`));
});

test("a recovered worker that still does not fit once the others have loaded is listed with the memory reason", async (t) => {
  assert.ok(recovery);
  const g = gatedRecovery(t, 3, (run) => (1.5 - run.children.length * 0.6) * 1024 ** 3);
  await recovery.recoverWorkers(g.options);
  assert.equal(g.children.length, 2);
  assert.equal(g.clock, 124_000);
  const [heading, listed, guidance] = g.notes[2].text.split("\n");
  assert.deepEqual(g.notes.slice(0, 2).map(note => note.text), ["RESUMED: W1 (claude).", "RESUMED: W2 (claude)."]);
  assert.match(heading, /^RESTARTED: /);
  assert.match(listed, /^- W3 \(resume failed: not enough free memory\) \[pane /);
  assert.match(guidance, /Spawn a FRESH worker to continue, or tell the user\.$/);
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
  assert.throws(() => start.app.host.closeForBot("bot", closed.slice(0, 8)), /closure pending/);
  // The host comes back still running the closed pane; LIVE is gone from it.
  Object.assign(start.client, { reach: "kept", listed: [{ id: closed }] });
  await until(() => start.tick);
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
