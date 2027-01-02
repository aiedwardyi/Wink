import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";

import { finishedPanesNotice } from "../server/terminal-snapshot.ts";
import { livePanesForAccount } from "../server/worker-panes.ts";
import { createPaneCleanup } from "./pane-cleanup.mjs";
import { createPaneRuns } from "./pane-runs.mjs";
import { createTerminalBridge } from "./terminal-bridge.mjs";
import { createTerminalHost } from "./terminal-host.mjs";
import { adoptWorkers } from "./worker-host-adopt.mjs";
import { createWorkerLaunch } from "../server/worker-launch.ts";
import { workerLaunchResponse } from "../server/worker-panes.ts";
import { removeTempDir } from "../server/testing/cleanup.ts";

const MINUTE = 60_000;
const REST = "\x1b[2J\x1b[H● All done\r\n\r\n❯ \r\n";
const BUSY = "\x1b[2J\x1b[H✽ Working… (3s · esc to interrupt)\r\n❯ \r\n";

// A desk of stub helpers: no program starts, and the clock and the 10 s check move only when a test says so.
function desk(t, overrides = {}) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "finished-"));
  const file = path.join(dir, "pane-runs.json");
  const f = { dir, file, at: Date.now(), table: [], tagged: [], children: [], closed: [], launches: [], kept: [], saved: async () => true };
  const owner = { id: 1, mainFrame: {}, isDestroyed: () => false, send: (name, data) => { if (name === "terminal:closed") f.closed.push(data.id); } };
  const event = { sender: owner, senderFrame: owner.mainFrame };
  const start = () => {
    f.runs = createPaneRuns(file);
    f.host = createTerminalHost({
      authorize() {}, owner: () => owner, resolveCwd: async (_bot, input) => input?.cwd ?? dir, platform: "win32", env: {},
      freeMemory: () => 8 * 1024 ** 3, setPriority() {}, stallCheckMs: 5, now: () => f.at, paneRuns: f.runs, notePane: async () => {},
      sessionBridge: () => "http://127.0.0.1:9", mailbox: async () => ({ url: "http://127.0.0.1:9", token: "fixture", binDir: "C:/bin" }),
      processes: { list: async () => f.table, tagged: async () => f.tagged, stop() {} },
      paneCleanup: { saved: (cwd) => f.saved(cwd), opened() {}, exited() {}, mark() {}, start(panes) { f.panes = panes; }, dispose() {}, closed: async (session, keep) => { f.kept.push([session.id, keep]); } },
      workerLaunch: async (input) => {
        if (input.mode === "pane") return { kind: "pane" };
        const engine = /^\S+/.exec(input.command)[0];
        if (engine === "node") return null;
        f.launches.push(input);
        return { kind: "managed", executable: engine, args: ["--model", "fixture"], account: { id: "account-3", generation: 3 }, environment: {},
          ...(["claude", "codex"].includes(engine) && { session: { engine, launchGeneration: randomUUID(), nativeId: input.resume?.nativeId ?? (engine === "claude" ? randomUUID() : null), model: "fixture", effort: "high", template: { executable: engine, args: ["--model", "fixture", "task"] } } }) };
      },
      loadPty: () => ({ spawn: (_shell, _args, options) => pty(options) }), closesFinished: true, ...overrides,
    });
  };
  const pty = (options) => {
    const child = { pid: 101 + f.children.length, options, writes: [], onData(fn) { this.data = fn; }, onExit(fn) { this.exit = fn; }, write(text) { this.writes.push(text); }, resize() {}, kill() {} };
    f.children.push(child);
    f.table.push({ pid: child.pid, ppid: 1, created: f.at }, { pid: child.pid * 10, ppid: child.pid, created: f.at + 400 }, { pid: child.pid * 10 + 1, ppid: child.pid * 10, created: f.at + 2_000 });
    return child;
  };
  start();
  t.after(async () => { await f.host.dispose(); await removeTempDir(dir); });
  f.pty = pty;
  f.restart = async () => { await f.host.dispose(); start(); };
  f.read = () => JSON.parse(fs.readFileSync(file, "utf8"));
  f.closedFile = path.join(dir, "closed-pane-runs.json");
  f.shelf = () => JSON.parse(fs.readFileSync(f.closedFile, "utf8"));
  f.pane = (id, bot = "bot") => f.host.readBot(bot, { panesOnly: true }).panes.find((pane) => pane.sessionId === id);
  /** Moves the clock and lets one check run to its end. */
  f.pass = async (ms) => {
    f.at += ms;
    t.mock.timers.tick(5);
    for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
  };
  f.ended = async (helper) => {
    fs.appendFileSync(helper.hook.transcript_path, JSON.stringify(helper.engine === "codex"
      ? { timestamp: new Date(f.at).toISOString(), type: "event_msg", payload: { type: "task_complete" } }
      : { timestamp: new Date(f.at).toISOString(), type: "assistant", sessionId: helper.hook.session_id, message: { content: [{ type: "text", text: "done" }], stop_reason: "end_turn" } }) + "\n");
    await t.waitFor(() => assert.deepEqual(f.pane(helper.id, helper.bot).workerActivity, { state: "ended", at: f.at }), { timeout: 10_000 });
  };
  // The AI's own rows, in the shape each of them writes.
  f.wrote = (helper, ...rows) => fs.appendFileSync(helper.hook.transcript_path, rows.map((row) => JSON.stringify({ timestamp: new Date(f.at).toISOString(), sessionId: helper.hook.session_id, ...row }) + "\n").join(""));
  f.calls = (helper, row) => f.wrote(helper, helper.engine === "codex"
    ? { type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: "call-1" }, ...row }
    : { type: "assistant", message: { content: [{ type: "tool_use", id: "call-1", name: "Bash", input: {} }], stop_reason: "tool_use" }, ...row });
  /** A helper that did its work: its session is confirmed, its last turn ended and its screen rests. */
  f.helper = async ({ bot = "bot", engine = "claude", label = "ONE", report = "DONE All good", confirmed = true, cwd, command = engine + " task" } = {}) => {
    const { sessionId: id, generation } = await f.host.openForBot(bot, { label, command, cwd });
    const child = f.children.at(-1);
    const helper = { id, generation, bot, engine, child };
    const run = f.read().find((item) => item.id === id);
    if (confirmed && run.session) {
      const nativeId = run.session.nativeId ?? randomUUID();
      helper.hook = { pane: id, launchGeneration: child.options.env.ORBIT_SESSION_GENERATION, session_id: nativeId, cwd: run.cwd, source: "startup",
        transcript_path: path.join(dir, engine === "codex" ? `rollout-${nativeId}.jsonl` : `${nativeId}.jsonl`) };
      helper.auth = `Bearer ${child.options.env.ORBIT_SESSION_AUTH}`;
      assert.equal(f.host.captureWorkerSession(helper.auth, helper.hook), true);
      await f.ended(helper);
    }
    child.data(REST);
    if (report) f.host.attendBot(bot, id, "report", report);
    return helper;
  };
  f.write = (helper, text) => f.host.write(event, helper.id, text);
  f.watch = (helper) => f.host.watch(event, helper?.id ?? null);
  return f;
}

test("a recorded refusal rules out a nudge even when the helper screen still shows a temporary error", async (t) => {
  const f = desk(t);
  const one = await f.helper({ engine: "claude", report: "" });
  f.at += 1_000;
  say(f, one, { type: "assistant", message: { content: [], stop_reason: "refusal" } });
  await t.waitFor(() => assert.equal(f.pane(one.id).workerActivity.safetyRefusal, "Claude"));
  one.child.data("\x1b[2J\x1b[H● API Error: 503 unavailable\r\n────\r\n❯ ");
  await f.pass(0);
  const before = one.child.writes.slice();
  await f.pass(30_000);
  await f.pass(1_000);
  assert.deepEqual(one.child.writes, before);
});

for (const engine of ["claude", "codex"]) {
  test(`a ${engine} helper identifies a refused reply until its next turn`, async (t) => {
    const f = desk(t);
    const one = await f.helper({ engine, report: "" });
    f.at += 1_000;
    say(f, one, engine === "codex"
      ? { type: "event_msg", payload: { type: "task_complete", last_agent_message: null, error: { codex_error_info: "cyber_policy", message: "private" } } }
      : { type: "assistant", message: { content: [], stop_reason: "refusal" } });
    await t.waitFor(() => assert.equal(f.pane(one.id).workerActivity.at, f.at));
    assert.deepEqual(f.pane(one.id).workerActivity, { state: "ended", at: f.at, safetyRefusal: engine === "codex" ? "ChatGPT" : "Claude" });
    f.at += 1_000;
    await seenWorking(t, f, one);
    assert.equal(f.pane(one.id).workerActivity.safetyRefusal, undefined);
  });

  test(`a finished ${engine} helper keeps its terminal in this version, and the bot is told it is still open`, async (t) => {
    const f = desk(t, { closesFinished: undefined });
    const bridge = createTerminalBridge({ host: f.host });
    t.after(() => bridge.close());
    const access = await bridge.start();
    const one = await f.helper({ engine, report: "" });
    f.at += 1_000;
    asked(f, one);
    await t.waitFor(() => assert.equal(f.pane(one.id).workerActivity.state, "working"));
    f.host.attendBot("bot", one.id, "report", "DONE All good");
    f.at += 1_000;
    answered(f, one);
    // Only the 10 s check reads here; asking for the pane would read by itself.
    one.child.data(`\x1b[2J\x1b[H${one.child.writes[0]}\nWelcome\r\n`);
    one.child.data(REST);
    const working = () => f.host.livePanesForAccount("account-3", engine, { working: true }).count;
    assert.equal(working(), 1);
    await t.waitFor(async () => { await f.pass(0); assert.equal(working(), 0); });
    for (const wait of [31, 34]) {
      await f.pass(wait * MINUTE);
      assert.deepEqual([f.closed, f.kept, fs.existsSync(f.closedFile)], [[], [], false]);
      assert.equal(f.pane(one.id).workerActivity.state, "ended");
      assert.match(await finishedPanesNotice(access, "bot"), /^Finished and still open: ONE\./);
    }
    const sent = await f.host.sendBot("bot", { sessionId: one.id, generation: one.generation, text: "And the docs?\r" });
    assert.equal(sent.sessionId, one.id);
    assert.match(one.child.writes.join(""), /And the docs\?/);
    assert.deepEqual([f.launches.length, f.children.length], [1, 1]);
  });

  test(`a finished ${engine} helper closes by itself 30 minutes after it came to rest, and not before`, async (t) => {
    const f = desk(t);
    const one = await f.helper({ engine });
    await f.pass(0);
    await f.pass(29 * MINUTE);
    assert.deepEqual(f.closed, []);
    await f.pass(MINUTE);
    assert.deepEqual(f.closed, [one.id]);
    assert.deepEqual(f.kept, [[one.id, true]]);
    assert.equal(f.pane(one.id), undefined);
    assert.equal(f.shelf()[0].state, "closed");
  });
}

test("a PC that slept through the 30 minutes closes the helper at its next check", async (t) => {
  const f = desk(t);
  const one = await f.helper();
  await f.pass(0);
  await f.pass(9 * 60 * MINUTE);
  assert.deepEqual(f.closed, [one.id]);
});

// Each stays open for its own reason alone, next to a twin that differs in nothing else and closes.
const job = (f, helper, row) => f.table.push({ pid: 9_000, ppid: helper.child.pid * 10, created: f.at + MINUTE, ...row });
const codexJobs = (line) => ({ with: { engine: "codex" }, act: (_f, one) => one.child.data(`\x1b[2J\x1b[H• The site runs on port 3000.\r\n\r\n› \r\n\r\n  ${line}\r\n  100% context left · ? for shortcuts\r\n`) });
// The AI starts 0.4 s after the terminal, so all of this is within its first 10 s.
const firstCommand = async (f, one, row, call) => {
  f.at += 6_000;
  f.calls(one, call);
  job(f, one, { created: f.at + 300, ...row });
  if (row?.ppid === 1) f.tagged = [{ pane: one.id, pid: 9_000 }];
  f.at += 1_000;
  await f.ended(one);
};
const STAYS = {
  "it gave no report": { with: { report: "" } },
  "it reported FAIL": { with: { report: "FAIL The build is red" } },
  "it reported BLOCKED": { with: { report: "BLOCKED Which key?" } },
  "the bot wrote to it after the report": { act: async (f, one) => { await f.host.sendBot("bot", { sessionId: one.id, generation: one.generation, text: "And the docs?\r" }); one.child.data(REST); await f.ended(one); } },
  "the person typed in it after the report": { act: (f, one) => { f.write(one, "hello"); one.child.data(REST); } },
  "the person typed in it before the report": { with: { report: "" }, act: (f, one) => { f.write(one, "hello\r"); one.child.data(REST); f.host.attendBot("bot", one.id, "report", "DONE All good"); } },
  "the person sent it a line from the chat": { with: { report: "" }, act: async (f, one) => { await f.host.sendBot("bot", { sessionId: one.id, generation: one.generation, text: "hello\r" }, { typed: true }); one.child.data(REST); f.host.attendBot("bot", one.id, "report", "DONE All good"); await f.ended(one); } },
  "it waits for a permission": { act: (f, one) => assert.equal(f.host.captureWorkerSession(one.auth, { ...one.hook, source: "permission_prompt", started: f.at }), true) },
  "it asks a question on its screen": { act: (_f, one) => one.child.data("\x1b[2J\x1b[HWhich one?\r\n❯ 1. Left\r\n  2. Right\r\n") },
  "its screen shows it working": { act: (_f, one) => one.child.data(BUSY) },
  "its screen shows a background command": { act: (_f, one) => one.child.data("\x1b[2J\x1b[H● All done\r\n\r\n❯ \r\n  ⏵⏵ bypass permissions on · 1 shell · ↓ to manage\r\n") },
  "a test or server it started still runs": { act: (f, one) => job(f, one) },
  "something it started lost its parent and still runs": { act: (f, one) => { job(f, one, { ppid: 1 }); f.tagged = [{ pane: one.id, pid: 9_000 }]; } },
  "its screen shows a Codex background command": codexJobs("1 background terminal running · /ps to view"),
  "its screen shows several Codex background commands": codexJobs("2 background terminals running · /ps to view · /stop to close"),
  "the server its first command started still runs": { act: (f, one) => firstCommand(f, one) },
  "the server a Codex helper's first command started still runs": { with: { engine: "codex" }, act: (f, one) => firstCommand(f, one) },
  "the server its first command started lost its parent and still runs": { act: (f, one) => firstCommand(f, one, { ppid: 1 }) },
  "a program nobody can trace started before any tool call": { act: (f, one) => { job(f, one, { ppid: 1, created: f.at + 3_000 }); f.tagged = [{ pane: one.id, pid: 9_000 }]; } },
  "the time of its first tool call is not known": { act: (f, one) => firstCommand(f, one, undefined, { timestamp: undefined }) },
  "its first command is far back in a long record": { act: async (f, one) => {
    f.at += 6_000;
    f.calls(one);
    f.wrote(one, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "call-1", content: "x".repeat(300 * 1024) }] } });
    job(f, one, { created: f.at + 300 });
    await f.ended(one);
  } },
  "something below Codex's own tool host still runs": { with: { engine: "codex" }, act: (f, one) => {
    f.table.push({ pid: 8_000, ppid: one.child.pid * 10, created: f.at + 1_000, name: "codex-code-mode-host.exe" });
    job(f, one, { ppid: 8_000, created: f.at + 2_000, name: "node.exe" });
  } },
  "its program is not in the process list": { act: (f, one) => { f.table = f.table.filter((row) => row.pid !== one.child.pid); } },
  "its folder has unsaved work": { act: (f, one) => { f.saved = async (cwd) => cwd !== one.cwd; }, folder: true },
  "its folder could not be checked": { act: (f, one) => { f.saved = async (cwd) => { if (cwd === one.cwd) throw new Error("git is not here"); return true; }; }, folder: true },
  "its conversation has no confirmed id": { with: { confirmed: false } },
  "it is a Grok helper": { with: { engine: "grok" } },
  "it is a Gemini helper": { with: { engine: "agy" } },
  "it is a Muse helper": { with: { engine: "muse" } },
  "it cannot be opened again, though its program has ended": { with: { engine: "grok" }, act: (_f, one) => one.child.data(`\x1b]133;C;${one.id};${"a".repeat(43)}=\x07\x1b]133;D;${one.id};0\x07`) },
  "it is a script": { script: true },
  "it is a script that has ended": { script: true, act: (f, one) => f.children.at(-1).data(`\x1b]133;C;${one.id};${"a".repeat(43)}=\x07\x1b]133;D;${one.id};0\x07`) },
};
for (const [why, { with: options, act, folder, script }] of Object.entries(STAYS)) {
  test(`a helper stays open when ${why}`, async (t) => {
    const f = desk(t);
    const twin = await f.helper({ label: "TWIN" });
    let one;
    if (script) {
      const { sessionId: id } = await f.host.openForBot("bot", { label: "LOOP", command: "node loop.mjs" });
      f.host.attendBot("bot", id, "report", "DONE one round");
      one = { id };
    } else {
      const cwd = folder ? path.join(f.dir, "work") : undefined;
      if (cwd) fs.mkdirSync(cwd);
      one = await f.helper({ ...options, cwd });
      one.cwd = cwd;
    }
    await act?.(f, one);
    await f.pass(0);
    await f.pass(30 * MINUTE);
    await f.pass(60 * MINUTE);
    assert.deepEqual(f.closed, [twin.id]);
    assert.ok(f.pane(one.id));
  });
}

for (const [what, broken] of [["process list", "list"], ["search for lost programs", "tagged"]]) {
  test(`nothing closes while the ${what} fails, and it closes once that answers`, async (t) => {
    let fails = true;
    const answer = (name, value) => async () => { if (fails && name === broken) throw new Error("no answer"); return value(); };
    const f = desk(t, { processes: { list: answer("list", () => f.table), tagged: answer("tagged", () => []), stop() {} } });
    const one = await f.helper();
    await f.pass(0);
    await f.pass(30 * MINUTE);
    assert.deepEqual(f.closed, []);
    fails = false;
    await f.pass(30 * MINUTE);
    assert.deepEqual(f.closed, [one.id]);
  });
}

test("the main terminal stays open", async (t) => {
  const f = desk(t);
  const twin = await f.helper();
  const main = await f.host.openMainForBot("bot");
  f.host.attendBot("bot", main.sessionId, "report", "DONE All good");
  await f.pass(0);
  await f.pass(60 * MINUTE);
  assert.deepEqual(f.closed, [twin.id]);
  assert.ok(f.pane(main.sessionId));
});

test("a helper at work again a second before the 30 minutes stays open, and closes after its next DONE", async (t) => {
  const f = desk(t);
  const one = await f.helper();
  await f.pass(0);
  await f.pass(30 * MINUTE - 1_000);
  one.child.data(BUSY);
  await f.pass(1_000);
  assert.deepEqual(f.closed, []);
  one.child.data(REST);
  await f.pass(1_000);
  await f.pass(29 * MINUTE);
  assert.deepEqual(f.closed, []);
  await f.pass(MINUTE);
  assert.deepEqual(f.closed, [one.id]);
});

test("a helper that starts working while its folder is being checked stays open", async (t) => {
  const f = desk(t);
  const checking = Promise.withResolvers();
  const checked = Promise.withResolvers();
  f.saved = () => { checking.resolve(); return checked.promise; };
  const one = await f.helper();
  await f.pass(0);
  await f.pass(30 * MINUTE);
  await checking.promise;
  one.child.data(BUSY);
  checked.resolve(true);
  await f.pass(0);
  assert.deepEqual(f.closed, []);
  assert.equal(f.read()[0].state, "reported");
});

test("two bots each keep and lose only their own helpers", async (t) => {
  const f = desk(t);
  const folder = path.join(f.dir, "left");
  fs.mkdirSync(folder);
  f.saved = async (cwd) => cwd !== folder;
  const left = await f.helper({ bot: "bot-a", label: "LEFT", cwd: folder });
  const right = await f.helper({ bot: "bot-b", label: "RIGHT" });
  const finished = (bot) => f.host.readBot(bot, { panesOnly: true }).panes.filter((pane) => pane.finished).map((pane) => pane.label);
  assert.deepEqual([finished("bot-a"), finished("bot-b")], [["LEFT"], ["RIGHT"]]);
  await f.pass(0);
  await f.pass(30 * MINUTE);
  assert.deepEqual(f.closed, [right.id]);
  assert.deepEqual([finished("bot-a"), finished("bot-b")], [["LEFT"], []]);
  assert.throws(() => f.host.readBot("bot-a", { sessionId: right.id }), (error) => error.message === "Unknown terminal" && !error.reopens);
  assert.throws(() => f.host.sendBot("bot-a", { sessionId: right.id, generation: 1, text: "more\r" }), /Unknown terminal|stale/);
  assert.ok(f.pane(left.id, "bot-a"));
});

test("the list names finished helpers only: not one at work, at a question, blocked, a script or one the person typed in", async (t) => {
  const f = desk(t);
  await f.helper({ label: "DONE" });
  await f.helper({ label: "FAILED", report: "FAIL Red" });
  await f.helper({ label: "GROK", engine: "grok" });
  await f.helper({ label: "ASKS", report: "BLOCKED Which key?" });
  await f.helper({ label: "QUIET", report: "" });
  (await f.helper({ label: "BUSY" })).child.data(BUSY);
  (await f.helper({ label: "MENU" })).child.data("\x1b[2J\x1b[H" + QUESTION);
  (await f.helper({ label: "GROK MENU", engine: "grok" })).child.data("\x1b[2J\x1b[H" + QUESTION);
  wantsLeave(f, await f.helper({ label: "LEAVE", engine: "codex" }));
  prompted(f, await f.helper({ label: "PROMPT" }));
  f.write(await f.helper({ label: "THEIRS" }), "hello");
  const { sessionId } = await f.host.openForBot("bot", { label: "LOOP", command: "node loop.mjs" });
  f.host.attendBot("bot", sessionId, "report", "DONE one round");
  assert.deepEqual(f.host.readBot("bot", { panesOnly: true }).panes.filter((pane) => pane.finished).map((pane) => pane.label), ["DONE", "FAILED", "GROK"]);
});

const RULE = "─".repeat(80);
const AGENT_WAIT = `✻ Waiting for 1 background agent to finish\r\n\r\n${RULE}\r\n> \r\n${RULE}\r\n  ⏵⏵ bypass permissions on\r\n  ● main\r\n  ( ) general-purpose   Running checks  1m 55s\r\n`;
const LIMIT = `  ⎿  You've hit your session limit · resets 9:20pm (Asia/Seoul)\r\n${RULE}\r\n> \r\n${RULE}\r\n  ⏵⏵ bypass permissions on\r\n`;
const QUESTION = "● Bash(npm test)\r\n\r\n  Do you want to proceed?\r\n❯ 1. Yes\r\n  2. No, and tell Claude what to do differently (esc)\r\n";
const CODEX_QUESTION = "  Would you like to run the following command?\r\n\r\n  $ npm test\r\n\r\n  1. Yes, proceed (y)\r\n› 2. No, and tell Codex what to do differently (esc)\r\n\r\n  Press enter to confirm or esc to cancel\r\n";
const CODEX_LIMIT = "■ You’ve hit your usage limit. Try again at 10:14 PM.\r\n\r\n  Approaching rate limits\r\n  Switch to gpt-6-luna for lower credit usage?\r\n\r\n› 1. Switch to gpt-6-luna\r\n  2. Keep current model\r\n";
const NUMBERED = "❯ 1. Fix the menu\r\n  2. Fix the list\r\n\r\n● All done\r\n\r\n❯ \r\n";
const boxed = (draft, footer = "  ⏵⏵ bypass permissions on\r\n") => `${RULE}\r\n${draft}\r\n${RULE}\r\n${footer}`;
const DRAFT = `● All done\r\n\r\n${boxed("❯ 1. Check the calendar")}`;
const DRAFT_LIST = `● All done\r\n\r\n${boxed("❯ 1. Fix the menu\r\n  2. Fix the list", "")}`;
const SPACED_DRAFT = DRAFT_LIST.replace("\r\n  2.", "\r\n\r\n  2.");
const NAMED_BOX_DRAFT = DRAFT_LIST.replace(RULE, `${RULE.slice(12)} my helper ─`);
const MANUAL_BOX_DRAFT = DRAFT_LIST.replace(RULE, "──⏸─manual─mode─on──────────");
const NUMBERED_ABOVE_BOX = `❯ 1. Fix the menu\r\n  2. Fix the list\r\n\r\n● All done\r\n\r\n${boxed("> ")}`;
const NUMBERED_ABOVE_MANUAL_BOX = NUMBERED_ABOVE_BOX.replace(RULE, "──⏸─manual─mode─on──────────").replace(/ {2}⏵⏵.*\r\n$/u, "");
const CODEX_BARE_DRAFT = "• All done\r\n\r\n› 1. Fix the form\r\n  2. Press Enter to save the form\r\n";
const CODEX_DRAFT = "• All done\r\n\r\n› 1. Check the calendar\r\n\r\n  gpt-6-astra high · 95% context left\r\n";
const CODEX_DRAFT_LIST = "• All done\r\n\r\n› 1. Fix the menu\r\n  2. Press Enter to save the form\r\n\r\n  gpt-6-astra high · 95% context left\r\n";
const CODEX_CHOOSER = "Select Model and Effort\r\n› 1. GPT-6.1-Sol (current)\r\n  2. GPT-6-Astra\r\n\r\n  enter select · esc back";
// Claude draws this box in place of its input box, with a rule on top. A plan has no line about keys.
const BOXED_QUESTION = `● Bash(npm test)\r\n\r\n${RULE}\r\n Bash command\r\n\r\n   npm test\r\n\r\n Do you want to proceed?\r\n   1. Yes\r\n ❯ 2. Yes, and don't ask again for npm test commands in\r\n   C:\\Users\\alice\\Projects\r\n   3. No\r\n\r\n Esc to cancel · Tab to amend\r\n`;
const PLAN_QUESTION = `${RULE}\r\n Ready to code?\r\n\r\n Would you like to proceed?\r\n\r\n ❯ 1. Yes, and auto-accept edits\r\n   2. Yes, and manually approve edits\r\n   3. Type here to tell Claude what to change\r\n`;
const CHOICE_QUESTION = `${RULE}\r\n ☐ Theme\r\n\r\nWhich theme should I use?\r\n\r\n❯ 1. Dark\r\n${"     Easy on the eyes at night\r\n".repeat(9)}  2. Light\r\n     Clear in a bright room\r\n\r\nEnter to select · ↑/↓ to navigate · Esc to cancel\r\n`;
// Outside Windows a helper has no session record and no permission hook: its screen is all there is.
const MAC = { platform: "darwin", sessionBridge: () => null };
const say = (f, one, row) => fs.appendFileSync(one.hook.transcript_path, JSON.stringify({ timestamp: new Date(f.at).toISOString(), sessionId: one.hook.session_id, ...row }) + "\n");
const asked = (f, one) => say(f, one, one.engine === "codex" ? { type: "event_msg", payload: { type: "task_started" } } : { type: "user", message: { content: "Check it" } });
const answered = (f, one) => say(f, one, one.engine === "codex" ? { type: "event_msg", payload: { type: "task_complete" } } : { type: "assistant", message: { content: [], stop_reason: "end_turn" } });
const seenWorking = async (t, f, one) => { asked(f, one); await t.waitFor(() => assert.equal(f.pane(one.id).workerActivity.state, "working")); };
const prompted = (f, one) => assert.equal(f.host.captureWorkerSession(one.auth, { ...one.hook, source: "permission_prompt", started: f.at }), true);
const wantsLeave = (f, one) => assert.equal(f.host.captureWorkerSession(one.auth, { ...one.hook, source: "PermissionRequest", turn: "turn-1", eventId: "event-1", operation: "a".repeat(64), started: f.at }), true);
const failedOn = (f, one) => say(f, one, { type: "assistant", isApiErrorMessage: true, message: { content: [{ type: "text", text: "API Error: 500" }], stop_reason: "stop_sequence" } });
const compacted = (f, one) => say(f, one, { type: "user", isCompactSummary: true, message: { content: "x".repeat(300 * 1024) } });
// Nobody looks between the error and the question, so the rows of the new turn are read only after it.
const promptedAfterError = async (f, one) => { await f.host.readTurns(); failedOn(f, one); await f.host.readTurns(); f.at += 1_000; asked(f, one); f.calls(one); f.at += 1_000; prompted(f, one); };
for (const [why, held, { engine = "claude", report = "", screen = "● All done\r\n\r\n❯ \r\n", act = () => {}, on }] of [
  ["stands at a question on a Mac", 1, { on: MAC, screen: QUESTION }],
  ["stands at a question on a Mac", 1, { on: MAC, engine: "codex", screen: CODEX_QUESTION }],
  ["reported and then stands at a question on a Mac", 1, { on: MAC, report: "DONE All good", screen: QUESTION }],
  ["is idle on a Mac", 0, { on: MAC }],
  ["finished on a Mac", 0, { on: MAC, report: "DONE All good" }],
  ["is idle on a Mac below a numbered request", 0, { on: MAC, screen: NUMBERED }],
  ["stands at a boxed question on a Mac", 1, { on: MAC, screen: BOXED_QUESTION }],
  ["stands at its plan on a Mac", 1, { on: MAC, screen: PLAN_QUESTION }],
  ["stands at a choice on a Mac", 1, { on: MAC, screen: CHOICE_QUESTION }],
  ["stands at a question below its last box on a Mac", 1, { on: MAC, screen: boxed("❯ ", "") + QUESTION }],
  ["stands at its list of models on a Mac", 1, { on: MAC, engine: "codex", screen: CODEX_CHOOSER }],
  ...[MAC, undefined].flatMap((on) => [
    ["is idle with an unsent draft that starts with a number", 0, { on, screen: DRAFT }],
    ["is idle with an unsent numbered list", 0, { on, screen: DRAFT_LIST }],
    ["is idle with an unsent numbered list with a gap", 0, { on, screen: SPACED_DRAFT }],
    ["is idle with a numbered list in a named box", 0, { on, screen: NAMED_BOX_DRAFT }],
    ["is idle with a numbered list in manual mode", 0, { on, screen: MANUAL_BOX_DRAFT }],
    ["is idle below a numbered request at an older prompt", 0, { on, screen: NUMBERED_ABOVE_BOX }],
    ["is idle below a numbered request in manual mode", 0, { on, screen: NUMBERED_ABOVE_MANUAL_BOX }],
    ["is idle with an unsent draft and no footer", 0, { on, engine: "codex", screen: CODEX_BARE_DRAFT }],
    ["is idle with an unsent draft that starts with a number", 0, { on, engine: "codex", screen: CODEX_DRAFT }],
    ["is idle with an unsent numbered list", 0, { on, engine: "codex", screen: CODEX_DRAFT_LIST }],
  ].map(([why, ...rest]) => [`${why} ${on ? "on a Mac" : "on Windows"}`, ...rest])),
  ["stopped at a usage limit on a Mac", 0, { on: MAC, screen: LIMIT }],
  ["stopped at a usage limit that offers another model", 0, { on: MAC, engine: "codex", screen: CODEX_LIMIT }],
  ["waits for its background agents", 1, { screen: AGENT_WAIT }],
  ["is in a turn by its own record", 1, { act: (_t, f, one) => asked(f, one) }],
  ["is in a turn by its own record", 1, { engine: "codex", act: (_t, f, one) => asked(f, one) }],
  ["works again after its report", 1, { report: "DONE All good", act: (_t, f, one) => asked(f, one) }],
  ["waits for a permission answer", 1, { act: (_t, f, one) => prompted(f, one) }],
  ["waits for a permission answer", 1, { engine: "codex", act: (_t, f, one) => wantsLeave(f, one) }],
  ["is idle at its prompt", 0, {}],
  ["is idle at its prompt", 0, { engine: "codex" }],
  ["finished", 0, { report: "DONE All good" }],
  ["finished since anyone last looked", 0, { act: async (t, f, one) => { await seenWorking(t, f, one); answered(f, one); } }],
  ["is idle after an API error", 0, { act: (_t, f, one) => { asked(f, one); say(f, one, { type: "assistant", isApiErrorMessage: true, message: { content: [{ type: "text", text: "API Error: 500" }], stop_reason: "stop_sequence" } }); } }],
  ["stopped at a usage limit in the middle of a turn", 0, { screen: LIMIT, act: (_t, f, one) => asked(f, one) }],
  ["stopped at a usage limit with agents listed", 0, { screen: LIMIT + "  ● main\r\n  ( ) general-purpose   Running checks  1m 55s\r\n" }],
  ["waits for a permission answer after an API error", 1, { act: (_t, f, one) => promptedAfterError(f, one) }],
  ["got its permission answer after an API error and finished", 0, { act: async (_t, f, one) => { await promptedAfterError(f, one); f.at += 1_000; answered(f, one); } }],
  ["waits for a permission answer while its record is gone", 1, { act: (_t, f, one) => { fs.rmSync(one.hook.transcript_path); prompted(f, one); } }],
  ["waits for a permission answer while its record is written anew", 1, { act: (_t, f, one) => { fs.truncateSync(one.hook.transcript_path); prompted(f, one); } }],
  ["waits for a permission answer behind a row too large to read", 1, { act: (_t, f, one) => { prompted(f, one); compacted(f, one); } }],
  ["finished before its record was emptied", 0, { report: "DONE All good", act: (_t, _f, one) => fs.truncateSync(one.hook.transcript_path) }],
  ["finished before a compaction too large to read", 0, { act: (_t, f, one) => compacted(f, one) }],
  ["began a turn after a compaction too large to read", 1, { act: async (_t, f, one) => { compacted(f, one); await f.host.readTurns(); asked(f, one); } }],
  ["has a record that was never there", 0, { act: (_t, _f, one) => fs.rmSync(one.hook.transcript_path) }],
  ["has a record that can no longer be read", 0, { act: async (t, f, one) => { await seenWorking(t, f, one); fs.rmSync(one.hook.transcript_path); } }],
]) {
  test(`Sign Out ${held ? "waits for" : "goes past"} a ${engine} helper that ${why}`, async (t) => {
    const f = desk(t, on);
    const bridge = createTerminalBridge({ host: f.host });
    t.after(() => bridge.close());
    const access = await bridge.start();
    const one = await f.helper({ engine, report, confirmed: !on });
    one.child.data(`\x1b[2J\x1b[H${one.child.writes[0]}\nWelcome\r\n`);
    one.child.data(`\x1b[2J\x1b[H${screen}`);
    await act(t, f, one);
    const count = async (working) => (await livePanesForAccount(access, "account-3", engine, undefined, working)).count;
    assert.deepEqual([await count(true), await count(false)], [held, 1]);
  });
}

for (const engine of ["claude", "codex"]) {
  test(`Sign Out sees a ${engine} turn that began after a read already running had measured the record`, async (t) => {
    const f = desk(t);
    const bridge = createTerminalBridge({ host: f.host });
    t.after(() => bridge.close());
    const access = await bridge.start();
    const one = await f.helper({ engine, report: "" });
    one.child.data(`\x1b[2J\x1b[H${one.child.writes[0]}\nWelcome\r\n`);
    one.child.data(REST);
    await f.host.readTurns();
    const measured = Promise.withResolvers();
    const release = Promise.withResolvers();
    const { lstat } = fs.promises;
    const stub = t.mock.method(fs.promises, "lstat", async (...args) => {
      const info = await lstat(...args);
      if (args[0] === one.hook.transcript_path) { measured.resolve(); await release.promise; }
      return info;
    });
    t.after(() => { release.resolve(); stub.mock.restore(); syncBuiltinESMExports(); });
    syncBuiltinESMExports();
    f.pane(one.id);
    await measured.promise;
    f.at += 1_000;
    asked(f, one);
    const { readTurns } = f.host;
    t.mock.method(f.host, "readTurns", () => { const read = readTurns(); release.resolve(); return read; });
    assert.equal((await livePanesForAccount(access, "account-3", engine, undefined, true)).count, 1);
  });
}

// The worker host keeps the program; the next start takes the pane back from its record.
async function adopted(f, one, change = {}) {
  const run = { ...f.runs.left().find((item) => item.id === one.id), ...change };
  const child = f.pty({ env: {} });
  const back = await f.host.adoptPane(run, { cols: 80, rows: 24, start: run.spawnedAt, mark: { kind: "C", value: `${run.id};work` } }, { pty: child, replayed: Promise.resolve() });
  assert.equal(back.running, true);
  child.data(REST);
  while (f.pane(one.id).workerActivity.state !== "ended") await new Promise((resolve) => setImmediate(resolve));
}

test("a pane taken back after a restart gets the full record of its checkout again", async (t) => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "record-home-")));
  const main = path.join(home, "repo");
  const cwd = path.join(home, "orbit-wt", "worker");
  const git = (...args) => execFileSync("git", ["-C", main, "-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], { windowsHide: true, stdio: "ignore" });
  fs.mkdirSync(main);
  git("init", "--quiet");
  git("commit", "--quiet", "--allow-empty", "-m", "fixture");
  git("worktree", "add", "--quiet", "-b", "worker", cwd);
  let cleanup;
  const f = desk(t, { get paneCleanup() { return cleanup = createPaneCleanup({ home, tempRoot: home, worktreeRoot: path.join(home, "orbit-wt"), schedule: () => ({ unref() {} }), cancel() {} }); } });
  const one = await f.helper({ cwd });
  await cleanup.flush();
  const ledger = path.join(home, ".orbit", "pane-ledger.json");
  const [{ checkout }] = JSON.parse(fs.readFileSync(ledger, "utf8"));
  await f.restart();
  await adopted(f, one);
  await cleanup.flush();
  const rows = JSON.parse(fs.readFileSync(ledger, "utf8"));
  assert.deepEqual(rows.map((row) => [row.id, row.repo, row.checkout]), Array(2).fill([one.id, path.join(main, ".git"), checkout]));
  assert.equal(Object.keys(checkout).length, 4);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
});

test("a restart between the report and the closing still closes the helper", async (t) => {
  const f = desk(t);
  const one = await f.helper();
  await f.pass(0);
  await f.pass(20 * MINUTE);
  await f.restart();
  await adopted(f, one);
  await f.pass(0);
  await f.pass(29 * MINUTE);
  assert.ok(f.pane(one.id));
  await f.pass(MINUTE);
  assert.equal(f.shelf().find((run) => run.id === one.id).state, "closed");
  assert.equal(f.pane(one.id), undefined);
});

for (const [why, before, change] of [
  ["the person had typed in it", (f, one) => f.write(one, "hello")],
  ["the bot had written to it", (f, one) => f.host.sendBot("bot", { sessionId: one.id, generation: one.generation, text: "And the docs?\r" })],
  ["it runs on another PC", () => {}, { remote: { host: "other-pc" } }],
]) {
  test(`after a restart a helper stays open when ${why}`, async (t) => {
    const f = desk(t);
    const one = await f.helper();
    const twin = await f.helper({ label: "TWIN" });
    await before(f, one);
    await f.restart();
    await adopted(f, one, change);
    await adopted(f, twin);
    await f.pass(0);
    await f.pass(60 * MINUTE);
    assert.equal(f.pane(twin.id), undefined);
    assert.ok(f.pane(one.id));
    assert.notEqual(f.read().find((run) => run.id === one.id).state, "closed");
  });
}

for (const engine of ["claude", "codex"]) for (const restarted of [false, true]) {
  test(`a line sent to a closed ${engine} helper opens its conversation again${restarted ? " after a restart" : ""}`, async (t) => {
    const f = desk(t);
    const one = await f.helper({ engine, label: "ONE" });
    await f.pass(0);
    await f.pass(30 * MINUTE);
    if (restarted) await f.restart();
    assert.deepEqual([...f.runs.restarted().values()].flat(), []);
    assert.throws(() => f.host.readBot("bot", { sessionId: one.id }), (error) => error.reopens === true && /terminal_send a line/.test(error.message));
    assert.deepEqual(await f.host.closeForBot("bot", one.id), { alreadyClosed: true });
    await assert.rejects(async () => f.host.sendBot("bot", { sessionId: one.id, generation: one.generation, text: "docs?", enter: false }), /terminal_send a line/);
    const line = restarted ? { text: "And the\ndocs?", enter: true } : { text: "And the\ndocs?\r" };
    const opened = await f.host.sendBot("bot", { sessionId: one.id, generation: one.generation, ...line });
    const { resume } = f.launches.at(-1);
    assert.deepEqual([resume.engine, resume.nativeId, resume.asked], [engine, one.hook.session_id, "And the docs?"]);
    assert.notEqual(opened.sessionId, one.id);
    assert.equal(f.pane(opened.sessionId).label, "ONE");
    const launches = f.launches.length;
    assert.throws(() => f.host.readBot("bot", { sessionId: one.id }), new RegExp(`opened again as ${opened.sessionId}`));
    await assert.rejects(async () => f.host.sendBot("bot", { sessionId: one.id, generation: one.generation, text: "again\r" }), new RegExp(opened.sessionId));
    assert.equal(f.launches.length, launches);
  });
}

test("a closed helper whose folder is gone says how to bring it back and stays reopenable", async (t) => {
  const f = desk(t);
  const cwd = path.join(f.dir, "work");
  fs.mkdirSync(cwd);
  const one = await f.helper({ cwd });
  await f.pass(0);
  await f.pass(30 * MINUTE);
  fs.rmdirSync(cwd);
  const send = async () => f.host.sendBot("bot", { sessionId: one.id, generation: one.generation, text: "more\r" });
  await assert.rejects(send, /folder of this closed terminal is gone.*git worktree add/);
  fs.mkdirSync(cwd);
  assert.ok((await send()).sessionId);
});

test("the folder of a closed helper is held for it until its conversation opens in a new pane", async (t) => {
  const f = desk(t);
  const cwd = path.join(f.dir, "work");
  fs.mkdirSync(cwd);
  const one = await f.helper({ cwd });
  const held = () => f.panes().map(({ id, cwd: folder, closed }) => [id, folder, !!closed]);
  assert.deepEqual(held(), [[one.id, cwd, false]]);
  await f.pass(0);
  await f.pass(30 * MINUTE);
  assert.deepEqual(held(), [[one.id, cwd, true]]);
  await f.restart();
  assert.deepEqual(held(), [[one.id, cwd, true]]);
  const { sessionId } = await f.host.sendBot("bot", { sessionId: one.id, generation: one.generation, text: "more\r" });
  assert.deepEqual(held(), [[sessionId, cwd, false]]);
});

test("a helper stays open when its record cannot be saved", async (t) => {
  const f = desk(t);
  const one = await f.helper();
  await f.pass(0);
  const rename = t.mock.method(fs, "renameSync", () => { throw new Error("disk full"); });
  await f.pass(30 * MINUTE);
  assert.deepEqual(f.closed, []);
  rename.mock.restore();
  await f.pass(30 * MINUTE);
  assert.deepEqual(f.closed, [one.id]);
});

test("a closed conversation is kept for 30 days and goes with its bot", async (t) => {
  const f = desk(t);
  const one = await f.helper();
  await f.pass(0);
  await f.pass(30 * MINUTE);
  const [run] = f.shelf();
  assert.deepEqual(createPaneRuns(f.file).shelved("bot").map(({ id }) => id), [one.id]);
  fs.writeFileSync(f.closedFile, JSON.stringify([{ ...run, closedAt: Date.now() - 31 * 24 * 60 * MINUTE }]));
  assert.deepEqual(createPaneRuns(f.file).shelved("bot"), []);
  assert.deepEqual(createPaneRuns(f.file).reopenable(), []);
  assert.deepEqual(f.shelf(), []);
  fs.writeFileSync(f.closedFile, JSON.stringify([run, { ...run, id: "other", botId: "bot-2" }]));
  await f.restart();
  await f.host.closeBotPanes("bot");
  assert.deepEqual(f.runs.shelved("bot"), []);
  assert.deepEqual(f.shelf().map(({ id }) => id), ["other"]);
});

// Every way a helper's terminal is on a screen: how it gets there and how the person leaves it.
const SCREENS = {
  "in this PC's window": (f, one) => { f.watch(one); return () => f.watch(null); },
  "in this PC's window, until they pick another terminal": (f, one, other) => { f.watch(one); return () => f.watch(other); },
  "in this PC's window, until its page loads anew": (f, one) => { f.watch(one); return () => f.host.unwatch(); },
  "on another PC": (f, one) => f.host.watchBot("bot", one.id, { send: () => 0, end() {}, drop() {} }).stop,
};
for (const [where, look] of Object.entries(SCREENS)) {
  test(`a helper stays open while it is on screen ${where}, and 30 minutes more once they look away`, async (t) => {
    const f = desk(t);
    const one = await f.helper();
    const twin = await f.helper({ label: "TWIN" });
    const other = await f.helper({ label: "OTHER", report: "" });
    const leave = look(f, one, other);
    await f.pass(0);
    await f.pass(30 * MINUTE);
    await f.pass(60 * MINUTE);
    assert.deepEqual(f.closed, [twin.id]);
    leave();
    await f.pass(10_000);
    await f.pass(10_000);
    await f.pass(29 * MINUTE);
    assert.ok(f.pane(one.id));
    await f.pass(MINUTE);
    assert.deepEqual(f.closed, [twin.id, one.id]);
  });
}

test("a helper stays open while a phone shows it, and 30 minutes more once the phone stops; a bot that reads it does not hold it", async (t) => {
  const f = desk(t);
  const one = await f.helper();
  const twin = await f.helper({ label: "TWIN" });
  await f.pass(0);
  for (let at = 0; at < 31 * MINUTE; at += 10_000) {
    f.host.readBot("bot", { sessionId: one.id, viewed: true });
    if (f.pane(twin.id)) f.host.readBot("bot", { sessionId: twin.id });
    await f.pass(10_000);
  }
  assert.deepEqual(f.closed, [twin.id]);
  await f.pass(10_000);
  await f.pass(29 * MINUTE);
  assert.ok(f.pane(one.id));
  await f.pass(MINUTE);
  assert.deepEqual(f.closed, [twin.id, one.id]);
});

test("a look between two checks starts the 30 minutes again", async (t) => {
  const f = desk(t);
  const one = await f.helper();
  await f.pass(0);
  await f.pass(29 * MINUTE);
  f.watch(one);
  f.at += 2_000;
  f.watch(null);
  await f.pass(8_000);
  await f.pass(10_000);
  await f.pass(29 * MINUTE);
  assert.deepEqual(f.closed, []);
  await f.pass(MINUTE);
  assert.deepEqual(f.closed, [one.id]);
});

test("a helper the person opens while its folder is being checked stays open", async (t) => {
  const f = desk(t);
  const checking = Promise.withResolvers();
  const checked = Promise.withResolvers();
  f.saved = () => { checking.resolve(); return checked.promise; };
  const one = await f.helper();
  await f.pass(0);
  await f.pass(30 * MINUTE);
  await checking.promise;
  f.watch(one);
  checked.resolve(true);
  await f.pass(0);
  assert.deepEqual(f.closed, []);
  assert.equal(f.read()[0].state, "reported");
});

// What a crash leaves: every write to one of the two files fails from here on.
const crash = (t, broken) => {
  const { renameSync } = fs;
  return t.mock.method(fs, "renameSync", (from, to) => { if (to === broken) throw new Error("gone"); return renameSync(from, to); });
};
const shelvedIds = (runs) => runs.shelved("bot").map(({ id }) => id);

test("a normal save writes the same with 2,000 closed helpers as with none, and leaves their file alone", async (t) => {
  const f = desk(t);
  await f.helper();
  await f.pass(0);
  await f.pass(30 * MINUTE);
  const [run] = f.shelf();
  fs.writeFileSync(f.closedFile, JSON.stringify(Array.from({ length: 2_000 }, (_, index) => ({ ...run, id: `closed-${index}` }))));
  await f.restart();
  assert.equal(f.runs.shelved("bot").length, 2_000);
  const written = [];
  const { writeFileSync } = fs;
  t.mock.method(fs, "writeFileSync", (target, ...rest) => { written.push(path.basename(target).split(".json")[0]); return writeFileSync(target, ...rest); });
  const two = await f.helper({ label: "TWO" });
  f.write(two, "hello");
  const saves = () => written.filter((name) => name.endsWith("pane-runs"));
  assert.ok(saves().length > 2);
  assert.deepEqual([...new Set(saves())], ["pane-runs"]);
  assert.deepEqual(f.read().map(({ id }) => id), [two.id]);
  assert.equal(f.shelf().length, 2_000);
  const { sessionId, generation } = await f.host.sendBot("bot", { sessionId: "closed-7", generation: 1, text: "more\r" });
  assert.ok(saves().includes("closed-pane-runs"));
  written.length = 0;
  f.host.attendBot("bot", sessionId, "report", "DONE All good");
  await f.host.sendBot("bot", { sessionId, generation, text: "and more\r" });
  assert.deepEqual([...new Set(saves())], ["pane-runs"]);
});

test("a crash halfway through closing keeps the record once, closed and ready to open again", async (t) => {
  const f = desk(t);
  const one = await f.helper();
  await f.pass(0);
  const broken = crash(t, f.file);
  await f.pass(30 * MINUTE);
  broken.mock.restore();
  assert.deepEqual([f.read()[0].state, f.shelf()[0].state], ["reported", "closed"]);
  await f.restart();
  assert.deepEqual([shelvedIds(f.runs), f.runs.left(), f.read()], [[one.id], [], []]);
  const opened = await f.host.sendBot("bot", { sessionId: one.id, generation: one.generation, text: "more\r" });
  assert.equal(f.launches.at(-1).resume.nativeId, one.hook.session_id);
  assert.ok(f.pane(opened.sessionId));
});

test("a crash before a reopened helper is recorded leaves the closed one ready to open again", async (t) => {
  const f = desk(t);
  const one = await f.helper();
  await f.pass(0);
  await f.pass(30 * MINUTE);
  assert.equal(f.runs.claim(one.id), true);
  assert.ok(f.shelf()[0].recovery);
  await f.restart();
  assert.deepEqual(shelvedIds(f.runs), [one.id]);
  assert.ok((await f.host.sendBot("bot", { sessionId: one.id, generation: one.generation, text: "more\r" })).sessionId);
});

test("a crash right after a reopened helper is recorded leaves one record of the conversation", async (t) => {
  const f = desk(t);
  const one = await f.helper();
  await f.pass(0);
  await f.pass(30 * MINUTE);
  const { runs } = f;
  assert.equal(runs.claim(one.id), true);
  const broken = crash(t, f.closedFile);
  const [closed] = f.shelf();
  runs.started({ ...closed, id: "again", session: { ...closed.session, recoveredFrom: one.id } });
  broken.mock.restore();
  const after = createPaneRuns(f.file);
  assert.deepEqual([[...after.restarted().values()].flat().map(({ id }) => id), shelvedIds(after), f.shelf()], [["again"], [], []]);
});

for (const [when, broken] of [["", null], [", also when the first write fails", "closedFile"], [", also when the second write fails", "file"]]) {
  test(`closed helpers an older version kept with the open ones move to their own file${when}`, async (t) => {
    const f = desk(t);
    const one = await f.helper();
    const two = await f.helper({ label: "TWO", report: "" });
    await f.pass(0);
    await f.pass(30 * MINUTE);
    const old = [...f.shelf(), ...f.read()];
    fs.unlinkSync(f.closedFile);
    fs.writeFileSync(f.file, JSON.stringify(old));
    if (broken) {
      const failing = crash(t, f[broken]);
      const runs = createPaneRuns(f.file);
      assert.deepEqual(shelvedIds(runs), [one.id]);
      runs.blocked(two.id, "Which key?");
      failing.mock.restore();
    }
    const runs = createPaneRuns(f.file);
    assert.deepEqual([shelvedIds(runs), runs.left().map(({ id }) => id)], [[one.id], [two.id]]);
    assert.deepEqual([f.shelf().map(({ id }) => id), f.read().map(({ id }) => id)], [[one.id], [two.id]]);
  });
}

for (const engine of ["claude", "codex"]) {
  test(`the chat hears when a reported ${engine} helper's turn ends or another begins, with nobody looking`, async (t) => {
    const shared = [];
    const f = desk(t, { workerLaunch: async (input) => {
      if (input.mode === "pane") { if (input.activity) shared.push(input.activity); return { kind: "pane" }; }
      return { kind: "managed", executable: engine, args: [], account: { id: "account-3", generation: 3 }, environment: {},
        session: { engine, launchGeneration: randomUUID(), nativeId: engine === "claude" ? randomUUID() : null, model: "fixture", effort: "high", template: { executable: engine, args: [] } } };
    } });
    const one = await f.helper({ engine, report: "" });
    assert.equal(f.pane(one.id).workerRecorded, true);
    await f.pass(0);
    const step = () => fs.appendFileSync(one.hook.transcript_path, JSON.stringify(engine === "codex"
      ? { timestamp: new Date(f.at).toISOString(), type: "event_msg", payload: { type: "task_started" } }
      : { timestamp: new Date(f.at).toISOString(), type: "user", sessionId: one.hook.session_id, message: { content: "more" } }) + "\n");
    const heard = async (state) => {
      shared.length = 0;
      f.at += 1_000;
      // A check skips a record still being read, so a slow disk is heard by a later check.
      await t.waitFor(async () => { await f.pass(0); assert.deepEqual(shared.map((activity) => [activity.state, activity.recorded]), [[state, true]]); }, { timeout: 10_000 });
    };
    one.child.data(BUSY);
    f.host.attendBot("bot", one.id, "report", "DONE First part");
    f.at += 1_000;
    step();
    await heard("working");
    await f.pass(1_000);
    assert.equal(shared.length, 1);
    one.child.data(REST);
    const end = engine === "codex" ? { type: "event_msg", payload: { type: "task_complete" } }
      : { type: "assistant", sessionId: one.hook.session_id, message: { content: [], stop_reason: "end_turn" } };
    fs.appendFileSync(one.hook.transcript_path, JSON.stringify({ timestamp: new Date(f.at).toISOString(), ...end }) + "\n");
    await heard("ended");
  });
}

for (const [how, end] of [["was closed", (f, one) => f.host.closeForBot("bot", one.id)], ["ended by itself", (_, one) => one.child.exit({ exitCode: 0 })]]) test(`the chat hears that a helper's terminal ${how} after its turn had ended, and which ones are open`, async (t) => {
  const shared = [];
  const f = desk(t, { workerLaunch: async (input) => {
    if (input.mode) { shared.push(input); return { kind: "pane" }; }
    return { kind: "managed", executable: "claude", args: [], account: { id: "account-3", generation: 3 }, environment: {},
      session: { engine: "claude", launchGeneration: randomUUID(), nativeId: randomUUID(), model: "fixture", effort: "high", template: { executable: "claude", args: [] } } };
  } });
  const one = await f.helper({ report: "" });
  const two = await f.helper({ label: "TWO", report: "" });
  const heard = () => shared.filter(({ paneId, activity }) => paneId === one.id && activity).map(({ activity }) => [activity.state, activity.open]);
  assert.deepEqual(heard(), [["ended", undefined]]);
  f.at += 1_000;
  await end(f, one);
  assert.deepEqual(heard(), [["ended", undefined], ["ended", false]]);
  await f.host.shareOpen();
  assert.deepEqual(shared.at(-1), { mode: "panes", at: f.at, open: [two.id] });
  await f.restart();
  await f.host.shareOpen();
  assert.deepEqual(shared.at(-1).open, [two.id]);
  assert.deepEqual(shared.at(-1).held, [two.id]);
});

test("a Claude helper closes with the tool servers Claude started for itself still open", async (t) => {
  const f = desk(t);
  const one = await f.helper({ report: "" });
  // As measured: claude.exe starts each server and its console 1 to 3 s after itself, long before any tool call.
  const claude = f.table.find((row) => row.pid === one.child.pid * 10);
  f.table.push({ pid: 9_100, ppid: claude.pid, created: claude.created + 1_000, name: "python.exe" }, { pid: 9_101, ppid: 9_100, created: claude.created + 1_050, name: "conhost.exe" },
    { pid: 9_200, ppid: claude.pid, created: claude.created + 3_000, name: "python.exe" }, { pid: 9_201, ppid: 9_200, created: claude.created + 3_050, name: "conhost.exe" });
  f.tagged = [9_100, 9_101, 9_200, 9_201, claude.pid, one.child.pid].map((pid) => ({ pane: one.id, pid }));
  f.at += 20_000;
  f.calls(one);
  await f.ended(one);
  f.host.attendBot("bot", one.id, "report", "DONE All good");
  await f.pass(0);
  await f.pass(30 * MINUTE);
  assert.deepEqual(f.closed, [one.id]);
});

test("a Codex helper closes although Codex's own tool host started 10.3 s after it", async (t) => {
  const f = desk(t);
  const one = await f.helper({ engine: "codex" });
  const codex = f.table.find((row) => row.pid === one.child.pid * 10);
  f.table.push({ pid: 9_100, ppid: codex.pid, created: codex.created + 10_300, name: "codex-code-mode-host.exe" }, { pid: 9_101, ppid: 9_100, created: codex.created + 10_400, name: "conhost.exe" });
  f.at += 8_000;
  f.calls(one);
  await f.ended(one);
  await f.pass(0);
  await f.pass(30 * MINUTE);
  assert.deepEqual(f.closed, [one.id]);
});

test("a tool call from before this run does not count against the AI's own programs", async (t) => {
  const f = desk(t);
  const one = await f.helper({ report: "" });
  f.calls(one, { timestamp: new Date(f.at - MINUTE).toISOString() });
  f.at += 1_000;
  await f.ended(one);
  f.host.attendBot("bot", one.id, "report", "DONE All good");
  await f.pass(0);
  await f.pass(30 * MINUTE);
  assert.deepEqual(f.closed, [one.id]);
});

test("the list does not name a finished helper whose screen shows a job still running", async (t) => {
  const f = desk(t);
  await f.helper({ label: "DONE" });
  (await f.helper({ label: "SITE" })).child.data("\x1b[2J\x1b[H● The site runs\r\n\r\n❯ \r\n  ⏵⏵ bypass permissions on · 1 shell · ↓ to manage\r\n");
  codexJobs("1 background terminal running · /ps to view").act(f, await f.helper({ label: "CODEX", engine: "codex" }));
  assert.deepEqual(f.host.readBot("bot", { panesOnly: true }).panes.filter((pane) => pane.finished).map((pane) => pane.label), ["DONE"]);
});

// The Git and process checks take seconds; each of these happens to the record meanwhile, and the screen still rests.
const prompt = (engine) => engine === "codex" ? { type: "event_msg", payload: { type: "task_started" } } : { type: "user", message: { content: "The build is ready" } };
const MEANWHILE = {
  "a new Claude turn began": (f, one) => f.wrote(one, prompt("claude")),
  "a new Codex turn began": (f, one) => f.wrote(one, prompt("codex")),
  "a whole turn came and went": (f, one) => { f.wrote(one, prompt("claude"), { type: "assistant", message: { content: [], stop_reason: "end_turn" } }); },
  "a record is half written": (_f, one) => fs.appendFileSync(one.hook.transcript_path, '{"type":"user","mess'),
  "its record can no longer be read": (_f, one) => fs.unlinkSync(one.hook.transcript_path),
};
for (const [what, happens] of Object.entries(MEANWHILE)) {
  test(`a helper stays open when ${what} while its folder is being checked`, async (t) => {
    const f = desk(t);
    const checking = Promise.withResolvers();
    const checked = Promise.withResolvers();
    const folder = path.join(f.dir, "work");
    fs.mkdirSync(folder);
    f.saved = (cwd) => { if (cwd !== folder) return Promise.resolve(true); checking.resolve(); return checked.promise; };
    const one = await f.helper({ engine: what.includes("Codex") ? "codex" : "claude", cwd: folder });
    const twin = await f.helper({ label: "TWIN" });
    await f.pass(0);
    await f.pass(30 * MINUTE);
    await checking.promise;
    happens(f, one);
    checked.resolve(true);
    await t.waitFor(() => assert.deepEqual(f.closed.filter((id) => id === twin.id), [twin.id]));
    await f.pass(0);
    assert.deepEqual(f.closed, [twin.id]);
    assert.ok(f.pane(one.id));
  });
}

for (const [what, text] of [["with two spaces and no Enter", 'inspect "June  report.md"'], ["with two spaces", 'inspect "June  report.md"\r'], ["without Enter", "inspect it"], ["of two lines", "one\ntwo\r"], ["with a space in front", " inspect it\r"]]) {
  test(`a line ${what} the person confirmed for a helper that closed meanwhile is not sent, and the bot can still open it`, async (t) => {
    const f = desk(t);
    const one = await f.helper();
    const { sessionId, generation } = f.host.readBot("bot");
    assert.equal(sessionId, one.id);
    await f.pass(0);
    await f.pass(30 * MINUTE);
    const launches = f.launches.length;
    await assert.rejects(async () => f.host.sendBot("bot", { sessionId, generation, text }, { typed: true }), { message: "Terminal session is stale; take a fresh snapshot" });
    assert.deepEqual([f.launches.length, f.children.length], [launches, 1]);
    assert.ok((await f.host.sendBot("bot", { sessionId, generation, text })).sessionId);
  });
}

test("a helper that a person's line opened again never closes by itself, one that a bot's line opened does", async (t) => {
  const f = desk(t);
  const one = await f.helper();
  const twin = await f.helper({ label: "TWIN" });
  await f.pass(0);
  await f.pass(30 * MINUTE);
  const again = async (helper, options) => {
    const { sessionId: id } = await f.host.sendBot("bot", { sessionId: helper.id, generation: helper.generation, text: "And the docs?\r" }, options);
    assert.equal(f.launches.at(-1).resume.asked, "And the docs?");
    const child = f.children.at(-1);
    const opened = { ...helper, id, child, hook: { ...helper.hook, pane: id, source: "resume", launchGeneration: child.options.env.ORBIT_SESSION_GENERATION } };
    assert.equal(f.host.captureWorkerSession(`Bearer ${child.options.env.ORBIT_SESSION_AUTH}`, opened.hook), true);
    await f.ended(opened);
    child.data(REST);
    f.host.attendBot("bot", id, "report", "DONE That too");
    return opened;
  };
  const theirs = await again(one, { typed: true });
  const bots = await again(twin);
  await f.pass(0);
  await f.pass(30 * MINUTE);
  await f.pass(60 * MINUTE);
  assert.deepEqual(f.closed, [one.id, twin.id, bots.id]);
  assert.ok(f.pane(theirs.id));
  assert.equal(f.read().find((run) => run.id === theirs.id).personTyped, true);
});

test("a helper the person typed into stays theirs after a restart brings it back", async (t) => {
  const f = desk(t);
  const one = await f.helper({ report: "" });
  await f.host.sendBot("bot", { sessionId: one.id, generation: one.generation, text: "And the docs?\r" }, { typed: true });
  await f.restart();
  const [run] = [...f.runs.restarted().values()].flat();
  const { sessionId: id } = await f.host.openForBot("bot", { label: run.label, cwd: run.cwd, command: "claude" }, run);
  const child = f.children.at(-1);
  const back = { ...one, id, child, hook: { ...one.hook, pane: id, source: "resume", launchGeneration: child.options.env.ORBIT_SESSION_GENERATION } };
  assert.equal(f.host.captureWorkerSession(`Bearer ${child.options.env.ORBIT_SESSION_AUTH}`, back.hook), true);
  await f.ended(back);
  child.data(REST);
  f.host.attendBot("bot", id, "report", "DONE That too");
  await f.pass(0);
  await f.pass(30 * MINUTE);
  await f.pass(60 * MINUTE);
  assert.deepEqual(f.closed, []);
  assert.equal(f.read().find((item) => item.id === id).personTyped, true);
});

test("a helper that ended while Wink was closed stays open when the person had typed into it", async (t) => {
  const f = desk(t);
  const theirs = await f.helper({ report: "" });
  const twin = await f.helper({ label: "TWIN", report: "" });
  await f.host.sendBot("bot", { sessionId: theirs.id, generation: theirs.generation, text: "And the docs?\r" }, { typed: true });
  for (const { id } of [theirs, twin]) f.host.attendBot("bot", id, "report", "DONE All good");
  await f.restart();
  const panes = [theirs, twin].map(({ id }) => ({ id, tag: "bot", cols: 80, rows: 24, start: f.at, mark: { kind: "D", value: `${id};1` } }));
  const client = { left: () => "kept", prewarm: async () => true, panes: async () => panes, state: () => ({}), ended: () => new Map(), clearEnded() {}, drop() {}, attach: () => ({ pty: Object.assign(f.pty({ env: {} }), { onError() {} }), replayed: Promise.resolve() }) };
  // The desk's stub programs live in the app, a real one in the worker host.
  const detached = f.runs.left().map((run) => ({ ...run, local: undefined }));
  await adoptWorkers({ client, runs: f.runs, detached, host: f.host, botNames: async () => ({ bot: "Bot" }), recover: async (kept) => { for (const note of kept.values()) note.delivered(); } });
  await t.waitFor(() => assert.equal(f.pane(twin.id), undefined));
  assert.ok(f.pane(theirs.id));
  assert.deepEqual(f.closed, [twin.id]);
});

// The server's own launch service with made-up accounts, so what one side saves the other has to accept.
function served(t, options = {}) {
  let f;
  const prepare = createWorkerLaunch({ enabled: () => false, bases: () => ({ codex: { driver: "codex" }, claude: { driver: "claudeAgent" } }), available: () => true, botAuto: () => true, resolveWorkerTurn: () => undefined,
    usage: async () => ({}), resumeAccount: async (id) => ({ id, of: id, generation: 0, home: f.dir }), ...options });
  const env = {};
  f = desk(t, { env, workerAccountsEnabled: false, workerLaunch: async (input) => {
    if (input.mode === "pane") return { kind: "pane" };
    f.launches.push(input);
    const { status, body } = await workerLaunchResponse({ token: "fixture" }, "fixture", JSON.parse(JSON.stringify(input)), prepare);
    if (status !== 200) throw new Error(body.error);
    return body.launch && JSON.parse(JSON.stringify(body.launch));
  } });
  Object.assign(env, { CODEX_HOME: f.dir, CLAUDE_CONFIG_DIR: f.dir });
  return f;
}

for (const flag of ["--yolo", "--approve-for-me", "--full-auto", "-a never"]) {
  test(`a Codex helper on Auto started with ${flag} closes and opens again`, async (t) => {
    const f = served(t);
    const one = await f.helper({ engine: "codex", command: `codex ${flag} --model fixture task` });
    await f.pass(0);
    await f.pass(30 * MINUTE);
    assert.deepEqual(f.closed, [one.id]);
    assert.deepEqual(f.shelf()[0].session.template.args, ["--model", "fixture", "task"]);
    const opened = await f.host.sendBot("bot", { sessionId: one.id, generation: one.generation, text: "And the docs?\r" });
    assert.ok(f.pane(opened.sessionId));
    assert.match(f.children.at(-1).writes.join(""), /resume.*And the docs\?/s);
  });
}

for (const [engine, command] of [["claude", "claude --chrome task"], ["codex", "codex --oss task"]]) {
  test(`a helper stays open when the server would refuse to open it again: ${command}`, async (t) => {
    const f = served(t);
    const one = await f.helper({ engine, command });
    const twin = await f.helper({ engine, label: "TWIN" });
    await f.pass(0);
    await f.pass(30 * MINUTE);
    await f.pass(60 * MINUTE);
    assert.deepEqual(f.closed, [twin.id]);
    assert.ok(f.pane(one.id));
  });
}

test("a line to a closed helper during an AI update is held at once and never sent later; sent again after the update it opens", async (t) => {
  const update = Promise.withResolvers();
  let updating = false;
  const f = served(t, { pendingUpdate: () => updating ? update.promise : undefined });
  const one = await f.helper({ engine: "codex" });
  await f.pass(0);
  await f.pass(30 * MINUTE);
  const closed = f.shelf();
  updating = true;
  const send = async () => f.host.sendBot("bot", { sessionId: one.id, generation: one.generation, text: "And the docs?\r" });
  await assert.rejects(Promise.race([send(), f.pass(0)]), /^Error: Held: this engine is updating on this PC/);
  assert.deepEqual(f.shelf(), closed);
  updating = false;
  update.resolve();
  await f.pass(0);
  assert.equal(f.children.length, 1);
  assert.ok(f.pane((await send()).sessionId));
});

// A real list of three agents below Claude's box, wrapped as in the narrowest panel.
const agentList = (cols) => `✻ Waiting for 3 background agents to finish\r\n\r\n${"─".repeat(cols)}\r\n> \r\n${"─".repeat(cols)}\r\n  ◆ Opus 5.5 │ site-motion/feat/motion\r\n  ▰▰▰▱▱ 60% │ ↑121.5k ↓41 │ 5h: ▰▰▰▱▱ 63% (3h56m) │ 7d: ▰▰▰▱▱ 69% (4h36m) │ 11h41m\r\n  ctx 121k/300k\r\n  ⏵⏵ bypass permissions on\r\n${" ".repeat(54)}new task? /clear to save 121.5k tokens\r\n${" ".repeat(82)}/rc failed\r\n\r\n  ● main\r\n${"  ( ) general-purpose  Waiting on BUILD.lock for convert.py      1h 22m 4s · ↓ 253.6k tokens\r\n".repeat(3)}`;
for (const [what, engine, screen] of [
  ["Claude question", "claude", () => CHOICE_QUESTION],
  ["Claude permission", "claude", () => BOXED_QUESTION],
  ["Codex question", "codex", () => CODEX_QUESTION],
  ["Codex list of models", "codex", () => CODEX_CHOOSER],
  ["list of running Claude agents", "claude", agentList],
]) {
  test(`no height or width of the screen makes a helper with an open ${what} finished`, async (t) => {
    const f = desk(t);
    const one = await f.helper({ engine });
    const named = [];
    for (const cols of [45, 80, 120]) for (let rows = 1; rows <= 40; rows++) {
      await f.host.resizeBot("bot", { sessionId: one.id, generation: one.generation, cols, rows });
      one.child.data("\x1b[2J\x1b[H" + screen(cols));
      if (f.pane(one.id).finished) named.push(`${cols}x${rows}`);
    }
    assert.deepEqual(named, []);
  });
}

test("a helper at rest is finished on a screen of 24 rows, not on a shorter one", async (t) => {
  const f = desk(t);
  const one = await f.helper();
  const finished = [];
  for (const rows of [30, 23, 24]) {
    await f.host.resizeBot("bot", { sessionId: one.id, generation: one.generation, cols: 120, rows });
    one.child.data(REST);
    finished.push(f.pane(one.id).finished);
  }
  assert.deepEqual(finished, [true, undefined, true]);
});

test("a finished helper somebody looks at, on this PC, over a stream or on a phone, is named only after they left", async (t) => {
  const f = desk(t, { closesFinished: undefined });
  const one = await f.helper();
  const twin = await f.helper({ label: "TWIN" });
  const finished = () => [one, twin].map((helper) => f.pane(helper.id).finished === true);
  const views = {
    desktop: () => { f.watch(one); return () => f.watch(null); },
    stream: () => f.host.watchBot("bot", one.id, { send: () => 0, end() {}, drop() {} }).stop,
    phone: () => { f.host.readBot("bot", { sessionId: one.id, viewed: true }); return () => {}; },
  };
  for (const [where, look] of Object.entries(views)) {
    assert.deepEqual(finished(), [true, true], where);
    const leave = look();
    assert.deepEqual(finished(), [false, true], where);
    leave();
    f.at += 15_000;
  }
  assert.deepEqual(finished(), [true, true]);
});

const noRoom = async (t) => {
  let free = 64 * 1024 ** 3;
  const f = desk(t, { closesFinished: undefined, freeMemory: () => free, botNames: async () => ({ bot: "Nemo", ace: "Ace" }) });
  f.refusal = async (bot) => {
    f.at += 2 * MINUTE;
    free = 0.2 * 1024 ** 3;
    return f.host.openForBot(bot, { label: "NEXT", command: "claude task" }).then(() => null, (error) => error.message);
  };
  return f;
};

test("without room for a new helper the bot reads which of its own finished ones it can close, and only how many others have", async (t) => {
  const f = await noRoom(t);
  const one = await f.helper({ label: "ROW-WAIT | fixture | high" });
  const two = await f.helper({ label: "SCENE", engine: "codex" });
  await f.helper({ label: "WORKS", report: "" });
  f.write(await f.helper({ label: "THEIRS" }), "hello");
  const other = await f.helper({ bot: "ace", label: "SECRET" });
  const short = (helper) => helper.id.slice(0, 8);
  const start = "Not enough free memory for another terminal (0.2 GB free, 0.6 GB needed).";
  const end = "Open: Nemo 4 (2 finished), Ace 1 (1 finished). Close a finished pane with terminal_close or open it on another PC with host.";
  assert.equal(await f.refusal("bot"), `${start} Finished: ROW-WAIT (${short(one)}), SCENE (${short(two)}). ${end}`);
  assert.equal(await f.refusal("ace"), `${start} Finished: SECRET (${short(other)}). ${end}`);
  assert.equal(await f.refusal("third"), `${start} ${end}`);
  await f.host.closeForBot("bot", short(one));
  assert.deepEqual([f.pane(one.id), f.pane(two.id).finished], [undefined, true]);
});

test("without room and with nothing finished the refusal reads as before", async (t) => {
  const f = await noRoom(t);
  await f.helper({ label: "WORKS", report: "" });
  assert.equal(await f.refusal("bot"), "Not enough free memory for another terminal (0.2 GB free, 0.6 GB needed). Open: Nemo 1. Close a finished pane with terminal_close or open it on another PC with host.");
});
