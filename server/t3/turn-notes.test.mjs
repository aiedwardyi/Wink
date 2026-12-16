import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { catalog } from "../../lab/t3/live/models.mjs";
import { threadProjection } from "../../lab/t3/runtime/projection.mjs";
import { KeepGoing, KEEP_GOING_INTERVAL_MS, KEEP_GOING_RULES, keepGoingPrompt } from "../keep-going.ts";
import { RECALL_HEADER } from "../memory-lookup.ts";
import { PaneWakeScheduler, paneNoteWaiting } from "../pane-wake.ts";
import { Store } from "../store.ts";
import { chatMentions } from "../../shared/chat-mentions.ts";
import { TeamReports } from "../team-reports.ts";
import { TEAM_REPORT_RULE } from "../team-report-intent.ts";
import { seedTaskResumePacket } from "../task-state-fold.ts";
import { createApp } from "./app.mjs";
import { createChat } from "./chat.mjs";
import { chatLifecycle } from "./lifecycle.ts";
import { createPickup } from "./pickup.mjs";
import { nativeMessageId } from "./screen-turns.mjs";

function fixture(t, rows = [], withNotes = true, { conversation, report, route, canDispatch } = {}) {
  const root = mkdtempSync(join(tmpdir(), "turn-notes-"));
  const id = "bot", threadId = "thread";
  const bot = { id, threadId, activeThreadId: threadId, name: "Bot", cwd: root, modelSelection: { instanceId: "codex", model: "one" } };
  const task = { mailUnread: rows.filter(row => row.comm?.mailKey).map(row => row.id) };
  const store = {
    bot: key => key === id ? bot : undefined, botByThread: () => bot, taskByThread: () => task, groupByThread() {},
    activePath: () => rows, messagesFor: () => rows, row: (_, key) => rows.find(row => row.id === key),
    patchRow: (_, key, patch) => Object.assign(store.row(threadId, key), patch),
    markPaneNotesDelivered: Store.prototype.markPaneNotesDelivered, holdPaneNotes: Store.prototype.holdPaneNotes,
    saveBotsSoon() {}, flushSaves() {},
    setActivity(_, state) { bot.busy = state !== "idle"; },
    otherChatAsks: () => [], settleTaskPacket() {}, patchBot(_, patch) { Object.assign(bot, patch); }, addTaskUsage() {},
  };
  const turns = [], recall = [], sent = [], published = [], stopped = [];
  let packet = seedTaskResumePacket({ botId: id, threadId, messageId: "goal", text: "Build", now: 1, turnsAtWrite: 0 });
  packet.plan.push({ step: "Test the export", status: "pending" });
  let now = Date.now(), app, finish;
  const wake = Promise.withResolvers();
  const keepGoing = new KeepGoing({
    file: join(root, "switch.json"), now: () => now, deviceId: () => "local", botThreadId: () => threadId,
    busy: () => !!bot.busy || !!app.writer(id), queuedSends: () => false, wakesPaused: () => false, packet: () => packet,
    usage: async () => ({ observedAt: new Date(now).toISOString(), windows: [{ usedPercent: 10 }] }),
    livePanes: async () => 0, changed() {}, paused() {},
    dispatch: async (who, prompt, source) => {
      await app.start(who, prompt, source);
      wake.resolve();
    },
  });
  const notes = {
    report, owner: () => "Owner", sync: () => notes.syncLines?.() ?? [], window: () => 128_000,
    accountNotices: { forTurn: () => ({ text: "", commit() {} }) },
    memoryLookup: { ready() {}, take(...args) { recall.push(args); return ["Remember cobalt"]; },
      accepted() { recall.push("accepted"); }, release() { recall.push("released"); }, async settled() {} },
  };
  const services = ({
    store, keepGoing, notes: withNotes ? notes : undefined, taskPacketForWrite: () => packet, persistTaskPacket: next => packet = next,
    notOwnerChats: () => new Set(), closeMergedAsks: () => ({ ids: [], shown: p => p, notes: () => [] }),
    closing() {}, stampShownAsks() {}, saveLandedCloses() {}, replyStarted() {}, replySettled() {}, tool() {},
    workerTurns: { capture() {}, settled() {} }, routines: { handleRuntimeEvent() {} },
    limitWaits: { held: () => false, canDispatch, track() {}, bind() {}, cancel() {}, settled() {} },
    usageStats: { capturing: () => false, runtime() {}, sent() {} }, usageBoard: { turnStarted() {}, turnSettled() {} },
    instance() {}, clearUnattended() {}, markUnattended() {}, resumePaneWakes() {}, drain() {}, notify() {},
  });
  const hooks = chatLifecycle(services);
  const options = { ...hooks, root, lookup: () => bot, context: () => keepGoing.rules(id, threadId), pin() {}, restoreAccounts() {},
    publish(frame) {
      published.push(frame);
      if (frame.kind === "message") rows.push(frame.message);
    } };
  const pickup = createPickup(root, options);
  const instances = catalog([{ instanceId: "codex", driver: "codex", enabled: true, installed: true, status: "ready",
    auth: { status: "authenticated" }, models: ["one", "two"].map(slug => ({ slug, name: slug, isCustom: false, capabilities: null })) }]);
  app = createApp(options, {
    openTools: () => ({ bind() {}, close() {} }),
    startHost: () => ({ instances, route, providers: route ? ["first", "second"].map(instanceId => ({ ...instances[0], instanceId })) : instances,
      prepareTurn: pickup.prepareTurn, ended: pickup.ended, close() {}, refresh: () => options.refresh?.(),
      openT3: async ({ live, onEvent }) => {
        let scope;
        return { resume: () => scope, scope: () => scope, close() {},
          async stop({ messageId }) { stopped.push(messageId); return []; },
          async send(request) {
            const { messageId, engine } = request;
            const { text } = await live.prepare(request);
            sent.push(text);
            if (!options.deferPickup) turns.push(pickup.resolve(text.slice(6, 42), conversation));
            scope = { threadId, messageId, t3MessageId: messageId, t3ThreadId: "native", projectId: "project",
              runId: "run-" + messageId, attemptId: "attempt-" + messageId, attemptOrdinal: 1 };
            finish = (ok = true) => {
              if (!ok) return onEvent({ threadId, messageId, runId: scope.runId, type: "interrupted" });
              const data = { rootNodeId: "root", providerInstanceId: engine, status: "running" };
              live.onProjection({ run: { ...data, threadId: scope.t3ThreadId, id: scope.runId, activeAttemptId: scope.attemptId, userMessageId: messageId },
                attempt: { ...data, id: scope.attemptId, runId: scope.runId, attemptOrdinal: 1 }, items: [] }, scope);
              onEvent({ ...scope, type: "done", text: "Finished." });
            };
            return { runId: scope.runId, delivery: "started" };
          },
        };
      } }),
  });
  t.after(async () => { await app.close(); pickup.close(); rmSync(root, { recursive: true, force: true }); });
  async function post(action, body, headers = {}) {
    const req = Object.assign(Readable.from([JSON.stringify(body)]), { method: "POST", headers });
    const res = { setHeader() {}, writeHead(status) { this.status = status; }, end(text) { this.body = JSON.parse(text); } };
    await app.handle(req, res, new URL("/api/bots/bot/" + action, "http://localhost"), "desktop");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  }
  return { app, bot, rows, notes, turns, sent, published, recall, keepGoing, wake, options, pickup, instances, post, stopped, services, packet: () => packet,
    send: async (text = "Go", source) => { await app.start(id, text, source); return turns.at(-1); },
    reply: ok => finish(ok), tick() { now += KEEP_GOING_INTERVAL_MS; keepGoing.tick(); } };
}

test("a limit handoff checks the routed login before sending the continuation", async t => {
  let main = "second";
  const f = fixture(t, [], false, {
    route: () => main,
    canDispatch: (id, selection) => id === "wait" && selection.instanceId === "second" && selection.mode === "automatic",
  });
  f.bot.modelSelection.mode = "automatic";
  const resume = () => f.send("continue", { limitWaitId: "wait", cardContinuation: true });
  await resume();
  f.reply();
  main = "first";
  await assert.rejects(resume, /cancelled/);
  assert.equal(f.sent.length, 1);
});

for (const page of [undefined, "waiting"]) test("Stop leaves the next request alone after the " + (page ?? "phone") + " reply finishes", async t => {
  const f = fixture(t);
  await f.post("messages", { sendId: "first", text: "First" }, page ? { "x-trial-page": page } : {});
  const checking = Promise.withResolvers(), ready = Promise.withResolvers();
  f.options.refresh = () => { checking.resolve(); return ready.promise; };
  const next = f.post("messages", { sendId: "next", text: "Next", deliver: "after" }, { "x-trial-page": "other" });
  await checking.promise;
  const stop = f.post("interrupt", {});
  await new Promise(setImmediate);
  f.reply();
  ready.resolve();
  assert.equal((await next).ok, true);
  const result = await stop;
  f.reply();
  assert.deepEqual(f.stopped, []);
  assert.equal(result.stopped, false);
  assert.deepEqual(f.rows.filter(row => row.role === "bot").map(row => row.text), ["Finished.", "Finished."]);
});

test("a delayed Stop from another window applies only to the displayed reply", async t => {
  const f = fixture(t);
  await f.post("messages", { sendId: "first", text: "First" });
  f.reply();
  await f.post("messages", { sendId: "next", text: "Next" });
  assert.equal((await f.post("interrupt", { turnId: "first" })).stopped, false);
  assert.ok(!f.bot.paneWakePaused);
  assert.deepEqual(f.stopped, []);
  assert.equal((await f.post("interrupt", { turnId: "next" })).stopped, true);
  assert.deepEqual(f.stopped, ["next"]);
});

test("Stop holds a finished helper's report for the next user message and later helpers wake normally", async t => {
  const f = fixture(t);
  const { store } = f.services;
  store.activePathBack = () => f.rows.toReversed();
  const wakes = [];
  const scheduler = new PaneWakeScheduler({
    enabled: () => true, busy: () => f.bot.busy, paused: () => f.bot.paneWakePaused,
    hasNotes: thread => paneNoteWaiting(store, "bot", thread), wake: () => wakes.push("wake"),
  });
  f.services.resumePaneWakes = id => {
    if (!f.bot.paneWakePaused) return;
    store.patchBot(id, { paneWakePaused: false });
    scheduler.noteArrived(id, "thread");
  };
  async function report(id) {
    const row = { id, workerSessionId: id, kind: "note", role: "bot", text: "Report " + id, at: Date.now() };
    f.rows.push(row);
    await f.app.launch("thread", row);
    scheduler.settled("bot");
  }
  await f.post("messages", { sendId: "first", text: "Start" });
  f.options.record = { store };
  f.options.paneNote = (...args) => scheduler.noteArrived(...args);
  assert.equal((await f.post("interrupt", {})).stopped, true);
  await report("one");
  assert.deepEqual(wakes, []);
  assert.equal(paneNoteWaiting(store, "bot", "thread"), true);
  assert.equal((await f.send("Continue")).split("Report one").length, 2);
  f.reply();
  scheduler.settled("bot");
  assert.deepEqual(wakes, []);
  assert.equal(paneNoteWaiting(store, "bot", "thread"), false);
  await report("two");
  assert.deepEqual(wakes, ["wake"]);
});

test("page Stop pauses helper wakes only for the running reply", async t => {
  const f = fixture(t);
  await withPageReply(f, async (page, run) => {
    await page.prepare({ type: "run.interrupt", runId: "old" });
    assert.ok(!f.bot.paneWakePaused);
    await page.prepare({ type: "run.interrupt", runId: run.id });
    assert.equal(f.bot.paneWakePaused, true);
    f.bot.paneWakePaused = false;
    const stop = { type: "thread.stop" };
    await page.prepare(stop);
    assert.deepEqual(stop, { type: "run.interrupt", runId: run.id, holdQueue: true });
    assert.equal(f.bot.paneWakePaused, true);
  });
});

for (const retry of ["message", "wake"]) test("a wake that fails before pickup leaves the report and both kinds of mail for the next " + retry, async t => {
  const mail = (id, wake) => ({ id, role: "bot", kind: "activity", at: 2, text: "Reply " + id,
    comm: { withBotId: "other", withName: "Other", mailKey: id, peer: "reply", wake } });
  const f = fixture(t, [{ id: "note", role: "bot", kind: "note", text: "Worker finished", at: 1 },
    mail("folded", true), mail("separate", false)]);
  const { store } = f.services;
  store.holdPaneNotes("bot", "thread", ["note"]);
  const wake = { paneNoteWake: true, cardContinuation: true };
  f.options.deferPickup = true;
  await f.send("Wake", wake);
  f.reply(false);
  const pending = store.taskByThread().paneNotesPendingIds;
  const read = f.rows.filter(row => row.comm?.read).map(row => row.id);
  f.options.deferPickup = false;
  const prompt = retry === "wake" ? await f.send("Wake", wake) : await f.send("Continue");
  f.reply();
  assert.deepEqual(pending, ["note"]);
  assert.deepEqual(read, []);
  for (const line of ["Worker finished", "Reply folded", "Reply separate"]) assert.equal(prompt.split(line).length, 2, line);
  assert.equal(store.taskByThread().paneNotesPendingIds, undefined);
  assert.deepEqual(f.rows.filter(row => row.comm?.read).map(row => row.id), ["folded", "separate"]);
  assert.doesNotMatch(await f.send("Again"), /Worker finished|Reply folded|Reply separate/);
  f.reply();
});

for (const proof of ["pickup", "success"]) test("a wake with " + proof + " delivers its report even without the other signal", async t => {
  const f = fixture(t, [{ id: "note", role: "bot", kind: "note", text: "Worker finished", at: 1 }]);
  f.options.deferPickup = true;
  await f.send("Wake", { paneNoteWake: true, cardContinuation: true });
  assert.equal(f.services.store.taskByThread().paneNotesDeliveredId, undefined);
  if (proof === "pickup") assert.match(f.pickup.resolve(f.sent[0].slice(6, 42)), /Worker finished/);
  f.reply(proof === "success");
  assert.equal(f.services.store.taskByThread().paneNotesDeliveredId, "note");
});

test("a late service reply settles only its own notes, including on retry", async t => {
  const f = fixture(t, [], false, { conversation: "thread" });
  const accepted = [], taken = [];
  const send = id => f.pickup.prepareTurn(f.bot, id, undefined, true, "", () => {
    taken.push(id);
    return "note " + id;
  }, { turnKey: id, accepted: () => accepted.push(id) }).text.slice(6, 42);
  await f.send("first", { sendId: "A" });
  const b = send("B");
  const text = f.pickup.resolve(b, "thread");
  f.reply();
  assert.deepEqual(accepted, []);
  f.pickup.ended("thread", false, "B");
  f.pickup.ended("thread", true, "A");
  assert.equal(f.pickup.resolve(b, "thread"), text);
  f.pickup.ended("thread", true, "B");
  assert.deepEqual(accepted, ["B"]);
  assert.deepEqual(taken, ["B"]);
});

test("service turns commit the brief on success and collect notes even with an empty task block", async t => {
  const f = fixture(t, [], true, { conversation: "session" });
  f.options.tasks.input = () => "";
  const initial = await f.send();
  assert.match(initial, /Remember cobalt/);
  assert.match(initial, /You are Bot/);
  f.reply(false);
  assert.match(await f.send(), /You are Bot/);
  f.reply();
  assert.doesNotMatch(await f.send(), /You are Bot/);
  f.reply();
  f.options.tasks.input = () => undefined;
  assert.doesNotMatch(await f.send(), /Remember cobalt/);
  f.reply();
});

function reporting(t) {
  const f = fixture(t, [], true, { report: text => reports.turnNote(text) });
  const reports = new TeamReports({ dir: f.bot.cwd, owner: "a".repeat(64), enrolled: () => true,
    status: () => ({ state: "connected", reportOwner: "a".repeat(64) }) });
  return f;
}

test("only a person's report request or retry carries the note into private provider input", async t => {
  const f = reporting(t);
  const standing = f.options.context(f.bot);
  for (const text of ["에디에게 보내", "에디 에게 보네줘"]) {
    const turn = await f.send(text);
    assert.equal(turn.split(TEAM_REPORT_RULE).length, 2);
    assert.equal(f.rows.at(-1).text, text);
    assert.equal(f.options.context(f.bot), standing);
    f.reply(false);
  }
  for (const [text, source] of [["Write a document"], ['"에디에게 보내"'], ["에디에게 보내", { automationSource: "schedule" }]]) {
    assert.ok(!(await f.send(text, source)).includes(TEAM_REPORT_RULE));
    f.reply();
  }
  assert.ok(!JSON.stringify([f.sent, f.published, f.rows]).includes(TEAM_REPORT_RULE));
});

async function withPageReply(f, check) {
  const host = { instances: f.instances, providers: f.instances, prepareTurn: f.pickup.prepareTurn,
    openT3: async ({ live }) => ({ resume() {
      const scope = { threadId: "thread", t3ThreadId: "native" };
      live.onThread(scope, projection);
      return scope;
    }, close() {} }) };
  const projection = threadProjection("native");
  const chat = await createChat({ ...f.options, bot: f.bot, host, bind() {}, emit() {} });
  try {
    const page = await chat.screen();
    await page.prepare({ type: "message.dispatch", messageId: "first", text: "Start" });
    const run = { id: "run", userMessageId: "first", threadId: "native", modelSelection: f.bot.modelSelection, status: "running" };
    projection.update([{ kind: "snapshot", snapshotSequence: 1, projection: {
      thread: { id: "native" }, runs: [run], attempts: [], nodes: [], providerTurns: [],
      turnItems: [{ id: "user", threadId: "native", type: "user_message", runId: run.id, messageId: "first", text: "Start", ordinal: 1 }],
    } }]);
    assert.equal(chat.snapshot().bots[0].busy, true);
    await check(page, run);
  } finally { await chat.close(); }
}

test("the page keeps a report note private even when steering a reply", async t => {
  const f = reporting(t);
  await withPageReply(f, async (page, run) => {
    for (const mode of ["queue", "steer"]) {
      const payload = { type: "message.dispatch", messageId: mode, text: "에디에게 보내",
        ...(mode === "steer" && { dispatchMode: { type: "steer_active", targetRunId: run.id } }) };
      await page.prepare(payload);
      assert.equal(payload.text.slice(44), "에디에게 보내");
      assert.ok(f.pickup.resolve(payload.text.slice(6, 42)).includes(TEAM_REPORT_RULE), mode);
    }
  });
});

test("a skill follows only its triggering message into private provider input", async t => {
  const f = fixture(t);
  f.options.skills = text => text.includes("map") ? "private atlas instructions" : "";
  assert.match(await f.send("Draw a map"), /private atlas instructions/);
  f.reply();
  assert.doesNotMatch(await f.send("Thanks"), /private atlas instructions/);
  f.reply();
  assert.doesNotMatch(JSON.stringify([f.sent, f.published, f.rows]), /private atlas instructions/);
});

test("typed questions recall memory, release on failed delivery and accept on a reply", async t => {
  const f = fixture(t);
  let checks = 0;
  f.notes.memoryLookup.ready = () => { checks++; };
  assert.match(await f.send("What color?"), /Remember cobalt/);
  f.reply(false);
  assert.equal(f.recall.at(-1), "released");
  assert.match(await f.send("What color?"), /Remember cobalt/);
  f.reply();
  assert.equal(f.recall.at(-1), "accepted");
  assert.equal(f.recall[0][3], "What color?");
  for (const source of [{ cardContinuation: true, keepGoingWake: true }, { cardContinuation: true, paneNoteWake: true },
    { automationSource: "schedule" }, { commsDepth: 1 }]) {
    assert.doesNotMatch(await f.send("What color?", source), /Remember cobalt/);
    f.reply();
  }
  assert.equal(f.recall.filter(Array.isArray).length, 2);
  assert.equal(checks, 2);
  f.bot.autoApprove = true;
  assert.match(await f.send("What color?", { cardContinuation: true, keepGoingWake: true }), /Remember cobalt/);
  f.reply();
  assert.doesNotMatch(await f.send("What color?", { commsDepth: 1 }), /Remember cobalt/);
  f.reply();
  assert.equal(checks, 3);
});

test("the page sends only tagged text even when its user row is saved before pickup", async t => {
  const f = fixture(t);
  const host = { instances: f.instances, providers: f.instances, prepareTurn: f.pickup.prepareTurn,
    openT3: async () => ({ resume: () => ({ threadId: "thread", t3ThreadId: "native" }), close() {} }) };
  const chat = await createChat({ ...f.options, bot: f.bot, host, bind() {}, emit() {} });
  try {
    const page = await chat.screen();
    const payload = { type: "message.dispatch", messageId: "input", text: "What color?" };
    await page.prepare(payload);
    assert.match(payload.text, /^\[wink:[a-f0-9-]{36}\]\nWhat color\?$/);
    assert.equal(f.recall.length, 0);
    f.rows.push({ id: "report", role: "bot", kind: "note", at: 1, text: "Late report" },
      { id: nativeMessageId({ threadId: "native", messageId: "input" }), role: "user", kind: "text", at: 2, text: "What color?" });
    const prompt = f.pickup.resolve(payload.text.slice(6, 42));
    assert.match(prompt, /Remember cobalt/);
    assert.match(prompt, /Late report/);
    assert.equal(f.recall[0][3], "What color?");
  } finally { await chat.close(); }
});

for (const [messageId, text] of [["picked", "[\u2063@봄 날](./%E2%81%A3@%EB%B4%84%20%EB%82%A0)"], ["typed", "@봄 날"]]) {
test(messageId + " bot names save plain text and give the provider a hint", async t => {
  const f = fixture(t);
  const host = { instances: f.instances, providers: f.instances, prepareTurn: f.pickup.prepareTurn,
    openT3: async () => ({ resume: () => ({ threadId: "thread", t3ThreadId: "native" }), close() {} }) };
  const mentions = chatMentions(() => [f.bot, { id: "rain", name: "봄 날" }, { id: "other", name: "Other", section: "Elsewhere" },
    { id: "hidden", name: "Hidden", hidden: true }]);
  const chat = await createChat({ ...f.options, bot: f.bot, host, mentions, bind() {}, emit() {} });
  try {
    const page = await chat.screen();
    const payload = { type: "message.dispatch", messageId, text: text + " check [a.txt](a.txt) @Other @Hidden" };
    await page.prepare(payload);
    assert.equal(payload.text.slice(44), "@봄 날 check [a.txt](a.txt) @Other @Hidden");
    const prompt = f.pickup.resolve(payload.text.slice(6, 42));
    assert.ok(prompt.includes(" The user tagged @봄 날 (ask_bot bot_id rain) in their message — bring them in with ask_bot and fold their reply into your answer."));
    assert.match(prompt, /Remember cobalt/);
  } finally { await chat.close(); }
});
}

test("group echoes survive an unstarted reply and are taken exactly once", async t => {
  const echo = { id: "echo", role: "bot", kind: "note", at: 1, quiet: true, roomEcho: { groupId: "room" },
    text: "In Planning, Kim said: When?\nYou answered: Friday" };
  const f = fixture(t, [echo]);
  assert.match(await f.send(), /You answered: Friday/);
  f.reply(false);
  assert.ok(!echo.roomEcho.noted);
  assert.equal((await f.send()).split("You answered: Friday").length, 2);
  f.reply();
  assert.equal(echo.roomEcho.noted, true);
  assert.doesNotMatch(await f.send(), /Friday/);
  f.reply();
});

test("a confirmed routine and a result arriving after the last message are heard once", async t => {
  const f = fixture(t, [
    { id: "card", at: 1, kind: "options", role: "bot", card: { title: "Create Morning walk?", answered: "allow",
      routineRequest: { operation: { action: "create" }, appliedAt: 4, resultId: "walk" } } },
    { id: "queued", at: 2, kind: "routine.run", role: "bot",
      routineRun: { routineName: "Daily", status: "completed", runOn: "cloud", summary: "Seventeen orders", finishedAt: 5 } },
    { id: "last", at: 3, kind: "text", role: "user", text: "Last message" },
  ]);
  const input = await f.send();
  assert.match(input, /Morning walk/);
  assert.match(input, /Seventeen orders/);
  f.reply();
  assert.doesNotMatch(await f.send(), /Morning walk|Seventeen orders/);
  f.reply();
});

test("an outstanding routine at the tip can finish between two hidden wakes", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const routineRun = { routineName: "Report", status: "queued", runOn: "cloud" };
  const f = fixture(t, [{ id: "result", at: 1, kind: "routine.run", role: "bot", routineRun }]);
  const wake = { cardContinuation: true };
  assert.doesNotMatch(await f.send("check", wake), /Report fired/);
  f.reply();
  Object.assign(routineRun, { status: "completed", summary: "Six votes", finishedAt: ++now });
  now++;
  assert.match(await f.send("check", wake), /Six votes/);
  f.reply();
  assert.doesNotMatch(await f.send(), /Six votes/);
  f.reply();
});

test("Agentic Mode sends the next approved step after a reply and stops when switched off", async t => {
  const f = fixture(t);
  f.keepGoing.enable("bot", "thread", f.packet());
  assert.equal((await f.send()).split(KEEP_GOING_RULES).length, 2);
  assert.equal(f.bot.busy, true);
  assert.deepEqual(f.keepGoing.fromTool("bot", "thread", true, f.packet()), { ok: true });
  f.reply();
  assert.equal(f.bot.busy, false);
  f.tick();
  await f.wake.promise;
  assert.equal(f.turns.length, 2);
  assert.ok(f.turns[1].includes(keepGoingPrompt("Test the export")));
  assert.equal(f.turns[1].split(KEEP_GOING_RULES).length, 2);
  assert.ok(f.keepGoing.fromTool("bot", "thread", true, f.packet()).error);
  assert.deepEqual(f.keepGoing.fromTool("bot", "thread", true, f.packet(), undefined, true), { ok: true });
  f.keepGoing.disable("bot", true);
  assert.ok(f.keepGoing.fromTool("bot", "thread", true, f.packet(), undefined, true).error);
  f.reply();
  f.tick();
  assert.equal(f.turns.length, 2);
  assert.ok(!(await f.send()).includes(KEEP_GOING_RULES));
  f.reply();
});

for (const taskBlock of [false, true]) test("a peer question leaves worker reports for the following wake, task block " + taskBlock, async t => {
  const f = fixture(t, [{ id: "worker", role: "bot", kind: "note", at: 1, text: "Worker finished" }]);
  if (taskBlock) f.options.tasks.input = () => "Task context";
  const question = await f.send("Question", { commsDepth: 1, peerSender: { botId: "other", name: "Other" } });
  assert.doesNotMatch(question, /Worker finished/);
  f.reply();
  const wake = await f.send("Wake", { paneNoteWake: true, cardContinuation: true });
  assert.equal(wake.split("Worker finished").length, 2);
  f.reply();
  assert.doesNotMatch(await f.send(), /Worker finished/);
  f.reply();
});

test("ordinary turns collect worker reports, peer replies, quick answers, calls, stops, questions, account and sync notes", async t => {
  const f = fixture(t, [
    { id: "q", role: "user", kind: "text", at: 1, text: "Which?", quick: { state: "asked" } },
    { id: "a", role: "bot", kind: "text", at: 2, text: "The north one", quick: { state: "answer", askId: "q" } },
    { id: "voice", role: "bot", kind: "text", at: 3, text: "Voice line", call: { id: "voice" } },
    { id: "stop", role: "bot", kind: "text", at: 4, text: "Partial response", stopped: true },
    { id: "worker", role: "bot", kind: "note", at: 5, text: "Worker finished" },
    { id: "mail", role: "bot", kind: "activity", at: 6, text: "Delivery complete",
      comm: { withBotId: "other", withName: "Sam", mailKey: "key", peer: "reply" } },
    { id: "ask", role: "bot", kind: "options", at: 7, card: { askUser: true, subtitle: "Which color?", options: ["Red"] } },
  ]);
  let pending = true;
  f.notes.accountNotices.forTurn = () => ({ text: pending ? "Account changed" : "", commit() { pending = false; } });
  f.notes.syncLines = () => pending ? ["Other PC caught up"] : [];
  const facts = ["Worker finished", "Delivery complete", "The north one", "Voice line", "Partial response", "Which color?", "Account changed", "Other PC caught up"];
  const first = await f.send();
  for (const fact of facts) assert.equal(first.split(fact).length, 2, fact);
  f.reply();
  assert.equal(f.rows.find(row => row.id === "a").quick.noted, true);
  assert.equal(f.rows.find(row => row.id === "mail").comm.read.state, "read");
  const next = await f.send();
  for (const fact of facts) assert.ok(!next.includes(fact), fact);
  f.reply();
});

test("fresh model and folder sessions restore private context without adding it to a message", async t => {
  const f = fixture(t);
  for (const change of [() => {}, () => { f.bot.modelSelection = { instanceId: "codex", model: "two" }; }, () => { f.bot.cwd = join(f.bot.cwd, "next"); }]) {
    change();
    const prompt = await f.send("What color?");
    assert.match(prompt, /Remember cobalt/);
    assert.match(prompt, /Wink task record/);
    assert.equal(f.recall.at(-1)[2], undefined);
    f.reply();
  }
  f.notes.memoryLookup.take = (...args) => { f.recall.push(args); return []; };
  const next = await f.send("Thanks");
  assert.ok(f.recall.at(-1)[2]);
  assert.doesNotMatch(next, /Remember cobalt|Wink task record/);
  f.reply();
  const page = await f.app.page("thread");
  assert.equal(page.messages.filter(row => row.text === "What color?").length, 3);
  assert.doesNotMatch(JSON.stringify([page, f.sent, f.published, f.rows]), /Remember cobalt/);
});

test("a normal message with no new facts adds zero bytes to the existing private input", async (t) => {
  const control = fixture(t, [], false);
  await control.send();
  control.reply();
  const baseline = Buffer.byteLength(await control.send());
  control.reply();

  const f = fixture(t);
  const hit = RECALL_HEADER + "\n- MEMORY.md, 2026-12-15: The team uses cobalt for charts.";
  let hits = [];
  f.notes.memoryLookup.take = () => hits;
  await f.send();
  f.reply();
  let extra = 0;
  for (let i = 0; i < 10; i++) {
    hits = i === 9 ? [hit] : [];
    const added = Buffer.byteLength(await f.send()) - baseline;
    if (!hits.length) assert.equal(added, 0);
    else assert.equal(added, Buffer.byteLength("\n\n" + hit));
    extra += added;
    f.reply();
  }
  t.diagnostic("Average added bytes over ten ordinary sends with one memory hit = " + extra / 10);
});

test("picked identities survive namesakes and longer names without changing displayed words", async t => {
  const f = fixture(t);
  const host = { instances: f.instances, providers: f.instances, prepareTurn: f.pickup.prepareTurn,
    openT3: async () => ({ resume: () => ({ threadId: "thread", t3ThreadId: "native" }), close() {} }) };
  const second = { id: "second", name: "봄" };
  const peers = [{ id: "first", name: "봄" }, second, { id: "longer", name: "봄 날" }, { id: "sam", name: "Sam" }];
  const mentions = chatMentions(() => [f.bot, ...peers]);
  const chat = await createChat({ ...f.options, bot: f.bot, host, mentions, bind() {}, emit() {} });
  try {
    const page = await chat.screen();
    const picked = "[\u2063@봄](./%E2%81%A3bot/second/%E2%81%A3@%EB%B4%84)";
    for (const [messageId, text, expected, ids] of [
      ["same", picked, "@봄", ["second"]],
      ["prefix", picked + " 날 부탁해 @Sam", "@봄 날 부탁해 @Sam", ["second", "sam"]],
      ["typed", "@봄 날 부탁해", "@봄 날 부탁해", ["longer"]],
      ["mixed", "@봄 " + picked + " " + picked, "@봄 @봄 @봄", ["first", "second"]],
    ]) {
      const payload = { type: "message.dispatch", messageId, text };
      await page.prepare(payload);
      assert.equal(payload.text.slice(44), expected);
      const prompt = f.pickup.resolve(payload.text.slice(6, 42));
      assert.deepEqual([...prompt.matchAll(/ask_bot bot_id ([^)]+)/g)].map(match => match[1]), ids);
    }
    second.section = "Another";
    await assert.rejects(page.prepare({ type: "message.dispatch", messageId: "moved", text: picked }), { status: 409 });
    second.section = "";
    second.hidden = true;
    await assert.rejects(page.prepare({ type: "queued-run.edit", runId: "hidden", text: picked }), { status: 409 });
  } finally { await chat.close(); }
});
