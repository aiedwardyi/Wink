import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createUsageStats } from "../usage-stats.ts";
import { saveAnalyticsConsent } from "../analytics-consent.ts";
import { turnCompletionDisposition } from "../task-recovery-flush.ts";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { catalog } from "../../lab/t3/live/models.mjs";
import { threadProjection } from "../../lab/t3/runtime/projection.mjs";
import { chatUsageLimit } from "../drivers/rate-limits.ts";
import { LimitWaits } from "../limit-wait.ts";
import { Store } from "../store.ts";
import { createInternalRoutes } from "../internal-routes.ts";
import { seedTaskResumePacket } from "../task-state-fold.ts";
import { TASK_STATE_GUIDANCE } from "../task-asks.ts";
import { createPickup } from "./pickup.mjs";
import { createApp } from "./app.mjs";
import { createChat } from "./chat.mjs";
import { savedPage } from "./history.ts";
import { chatLifecycle } from "./lifecycle.ts";
import { threadStarts } from "./starts.mjs";

const scope = { threadId: "thread", t3ThreadId: "native" };
const run = { id: "run", threadId: "native", userMessageId: "input", rootNodeId: "root", activeAttemptId: "attempt",
  providerInstanceId: "second", modelSelection: { instanceId: "claudeAgent", model: "sonnet" }, status: "running" };
const attempt = { id: "attempt", runId: "run", providerInstanceId: "second", rootNodeId: "root", providerTurnId: "turn", attemptOrdinal: 1, status: "running" };
const turn = { id: "turn", runAttemptId: "attempt", nodeId: "root" };
const item = { threadId: "native", runId: "run", nodeId: "root", providerTurnId: "turn", ordinal: 2 };
const input = { ...item, id: "user", messageId: "input", ordinal: 1, type: "user_message", text: "Hello", status: "completed" };
const answer = { ...item, id: "reply", messageId: "answer", type: "assistant_message", text: "Here", status: "interrupted" };

async function typed(t, start = true, tasks, driver = "claudeAgent", stats) {
  const root = mkdtempSync(join(tmpdir(), "typed-"));
  const bot = { id: "bot", name: "Bot", threadId: scope.threadId, activeThreadId: scope.threadId, cwd: root, modelSelection: run.modelSelection };
  const activities = [], alerts = [], task = {};
  const limitWaits = new LimitWaits({ file: join(root, "waits.json"), deviceId: () => "device",
    current: () => ({ threadId: bot.threadId, controlKey: "key" }) });
  const tools = [], finishes = [], joins = [];
  const hooks = chatLifecycle({
    ...tasks,
    replyStarted() {}, replySettled(turn) { finishes.push(turn); }, tool(event) { tools.push(event); },
    store: { bot: () => bot, patchBot() {}, setActivity(_, state) { activities.push(state); }, groupByThread() {},
      ...tasks?.store,
      taskByThread: () => task, addTaskUsage: Store.prototype.addTaskUsage, saveBotsSoon() {}, emit() {} },
    workerTurns: { capture() {}, settled() {} }, keepGoing: { turnStarted() {}, rules() {} }, limitWaits,
    usageStats: { capturing: () => false, runtime() {}, sent() {} }, ...stats, usageBoard: { turnStarted() {}, turnSettled() {} },
    instance() {}, clearUnattended() {}, resumePaneWakes() {}, drain() {}, notify(note) { alerts.push(note.kind); },
  });
  hooks.screenJoined = chat => joins.push(chat);
  const starts = threadStarts(bot, hooks, { emit() {} });
  const projection = threadProjection("native");
  const instances = catalog(["claudeAgent", "second"].map(instanceId => ({ instanceId, driver, enabled: true, installed: true,
    status: "ready", auth: { status: "authenticated" }, models: [{ slug: "sonnet", name: "Sonnet", isCustom: false, capabilities: null }] })));
  const resetsAt = Date.now() + 5 * 60 * 60 * 1000;
  const host = { instances, providers: instances, control: tasks?.control, prepareTurn: (_, text) => ({ text }),
    usageLimit(account, message) {
      assert.equal(account, "second");
      return chatUsageLimit("claude", message, [{ name: "five_hour", usedPercent: 100, resetsAt }])?.usageLimit;
    },
    openT3: async ({ live }) => ({
      resume() { live.onThread(scope, projection); return scope; }, close() {},
    }) };
  const pending = new Map();
  const pickup = tasks && createPickup(root, { lookup: () => bot, context: () => "" }, pending);
  if (pickup) Object.assign(host, { prepareTurn: pickup.prepareTurn, ended: pickup.ended, cancelled: pickup.cancelled });
  const chat = await createChat({ screenSent: hooks.screenSent, screenJoined: starts.joined, tasks: tasks && hooks.tasks, root, bot, host, lookup: () => bot, pin() {}, bind() {}, context: () => "", emit: starts.emit });
  t.after(async () => { await chat.close(); pickup?.close(); rmSync(root, { recursive: true, force: true }); });
  const screen = await chat.screen();
  async function prepare(messageId, text, extra, page = screen) {
    const payload = { type: "message.dispatch", messageId, text, ...extra };
    await page.prepare(payload, { host: "127.0.0.1", "user-agent": "Electron" });
    return { text: payload.text, read: conversation => pickup.resolve(payload.text.slice(6, 42), conversation) };
  }
  const first = await prepare(input.messageId, input.text);
  let sequence = 0;
  function snapshot(items = [], status = "running", usage) {
    projection.update([{ kind: "snapshot", snapshotSequence: ++sequence, projection: { thread: { id: "native" },
      runs: [{ ...run, status }], attempts: [{ ...attempt, status: status === "waiting" ? "running" : status }],
      providerTurns: [{ ...turn, turnTokenUsage: usage }], nodes: [], turnItems: [{ ...input, text: first.text }, ...items] } }]);
  }
  function update(type, payload) {
    projection.update([{ kind: "event", sequence: ++sequence, event: { type, threadId: "native", payload } }]);
  }
  if (start) snapshot();
  return { starts, pending, tools, finishes, joins, bot, chat, screen, activities, alerts, task, limitWaits, resetsAt, snapshot, update, first, prepare, saved: () => savedPage(root, bot.threadId)?.messages ?? [] };
}

for (const way of ["refused", "queued", "confirmed", "restarted"]) {
  test("a " + way + " service follow-up only releases the teammate on pickup", async t => {
    const { starts, joins } = await typed(t, false);
    const replies = [];
    const sends = [];
    const event = (type, extra) => starts.emit({ kind: "runtime", model: run.modelSelection, event: { turnId: "peer", type, ...extra } });
    const line = { role: "user", kind: "text", id: "private", text: "mine", trialContinuesStream: true };
    const chat = {
      snapshot: () => ({ bots: [{}] }),
      async send(body, page) {
        sends.push({ body, page });
        if (body.sendId === "peer") event("turn.started");
        else if (way === "refused") throw new Error("Rejected");
        else if (way === "queued") return { queued: true };
        else starts.emit({ kind: "message", message: line });
        return {};
      },
    };
    await starts.send(chat, { sendId: "peer", text: "question" }, undefined, { commsDepth: 1 }, reply => replies.push(reply));
    event("content.delta", { streamKind: "assistant_text", delta: "shared part" });
    const send = starts.send(chat, { sendId: "private", text: "mine" }, "local");
    if (way === "refused") await assert.rejects(send, /Rejected/);
    else await send;
    assert.equal(sends[1].body.deliver, undefined);
    assert.equal(sends[1].page, sends[0].page);
    assert.deepEqual(replies, []);
    if (way === "confirmed") starts.emit({ kind: "message.patch", message: { ...line, steered: true } });
    if (way === "restarted") {
      starts.emit({ kind: "runtime", event: { type: "turn.completed", turnId: "peer", ok: false }, retrying: true });
      event("turn.started");
    }
    const joined = way === "confirmed" || way === "restarted";
    assert.equal(joins.length, joined ? 1 : 0);
    starts.emit({ kind: "message", message: { role: "bot", kind: "text", text: joined ? "private" : "final" } });
    event("turn.completed", { ok: true });
    assert.deepEqual(replies, [{ replied: true, text: joined ? "shared part" : "final" }]);
  });
}

const ask = (id, ask, status = "open") => ({ id, ask, status, at: Date.now(), changedAt: Date.now() });
function taskServices(asks) {
  let packet = asks ? { ...seedTaskResumePacket({ botId: "bot", threadId: "thread", text: "Ship", messageId: "old", now: 1, turnsAtWrite: 0 }), asks } : null;
  const shown = [], landed = [], settled = [], closing = [];
  return {
    shown, landed, settled, closes: closing, notOwnerChats: () => new Set(), limitWaits: { held: () => false },
    store: { bot: () => ({ id: "bot", threadId: "thread" }), taskByThread: () => ({}), conversationForBot: () => ({}),
      otherChatAsks: () => [ask("A8", "Export calendar reminders")],
      settleTaskPacket: (_, staged) => settled.push(staged) },
    taskPacketForWrite: () => packet,
    persistTaskPacket: next => packet = next,
    closeMergedAsks: () => ({ ids: ["A9"], shown: value => value && { ...value, asks: value.asks?.filter(row => row.id !== "A9") },
      notes: () => ["A9 merged"] }),
    closing: (...args) => closing.push(args),
    stampShownAsks: (...args) => shown.push(args),
    saveLandedCloses: (...args) => landed.push(args),
  };
}

test("the first page turn accepts update_task_state and later requests preserve its asks", async t => {
  const tasks = taskServices();
  const grants = [];
  tasks.grantSearch = (...args) => grants.push(args);
  const { first, saved, prepare } = await typed(t, true, tasks);
  assert.deepEqual(grants, []);
  first.read();
  assert.deepEqual(grants, [["bot", "thread", true, saved()[0].id]]);
  const req = new EventEmitter();
  const res = { writeHead(code) { this.status = code; }, end(body) { this.body = body; } };
  const pending = createInternalRoutes({ ...tasks, readOnlyTurn: () => false }).taskState(req, res);
  req.emit("data", JSON.stringify({ fromBotId: "bot", fromThreadId: "thread", asks: [{ ask: "Restore drafts", status: "building" }] }));
  req.emit("end");
  await pending;
  assert.equal(res.status, 200, res.body);
  assert.equal(tasks.settled[0].instructionId, saved()[0].id);
  assert.equal(tasks.settled[0].goal, "Hello");
  (await prepare("later", "Make it smaller")).read();
  assert.equal(tasks.taskPacketForWrite().goal, "Make it smaller");
  assert.equal(tasks.taskPacketForWrite().asks[0].ask, "Restore drafts");
});

test("service sends record the displayed request, continuations keep it and peers get no list", async t => {
  const root = mkdtempSync(join(tmpdir(), "requests-"));
  const bot = { id: "bot", name: "Bot", threadId: "thread", cwd: root, modelSelection: run.modelSelection };
  const tasks = taskServices();
  const instances = catalog([{ instanceId: "claudeAgent", driver: "claudeAgent", enabled: true, installed: true,
    status: "ready", auth: { status: "authenticated" }, models: [{ slug: "sonnet", name: "Sonnet", isCustom: false, capabilities: null }] }]);
  const options = { root, lookup: () => bot, context: () => "", pin() {}, restoreAccounts() {},
    ...chatLifecycle(tasks), started() {}, settled() {} };
  const pickup = createPickup(root, options);
  let instructions;
  const app = createApp(options, {
    openTools: () => ({ bind() {}, close() {} }),
    startHost: () => ({ instances, providers: instances, prepareTurn: pickup.prepareTurn, close() {},
      openT3: async ({ live, onEvent }) => ({
        resume: () => scope, close() {},
        async send(request) {
          const { text } = await live.prepare(request);
          instructions = pickup.resolve(text.slice(6, 42));
          onEvent({ ...request, type: "interrupted", runId: request.messageId });
          return { runId: request.messageId, delivery: "started" };
        },
      }) }),
  });
  t.after(async () => { await app.close(); pickup.close(); rmSync(root, { recursive: true, force: true }); });
  await app.start("bot", "wrapped request", { transcriptText: "Draw a map", sendId: "original" });
  assert.equal(tasks.taskPacketForWrite()?.goal, "Draw a map");
  tasks.taskPacketForWrite().asks = [ask("A1", "Map legend")];
  await app.start("bot", "status", { cardContinuation: true, keepGoingWake: true });
  assert.match(instructions, /Map legend/);
  assert.equal(tasks.taskPacketForWrite().instructionId, "original");
  await app.start("bot", "status", { commsDepth: 1, cardContinuation: true });
  assert.doesNotMatch(instructions, /Map legend|update_task_state/);
  assert.equal(tasks.settled.length, 1);
  for (const source of [{ guest: true }, { groupReply: true }]) assert.equal(app.owns("bot", source), false);
});

test("a failed page turn restores the brief and a clear renews the task in the same folder", async t => {
  const { first, prepare, snapshot, update } = await typed(t, true, taskServices([ask("A1", "Restore drafts")]));
  assert.match(first.read("current"), /You are Bot/);
  snapshot([], "interrupted");
  const retry = (await prepare("again", "Try again")).read("current");
  assert.match(retry, /You are Bot/);
  assert.match(retry, /Wink task record/);
  update("run.created", { ...run, id: "retried", userMessageId: "again", activeAttemptId: null, status: "completed" });
  assert.doesNotMatch((await prepare("later", "More")).read("current"), /You are Bot|Wink task record/);
  const clear = (await prepare("clear", "/clear", { freshContext: true })).read("current");
  assert.match(clear, /You are Bot/);
  assert.match(clear, /Wink task record/);
});

test("pickup gives fresh sessions the record and queued messages the latest matching asks", async t => {
  const tasks = taskServices([ask("A1", "Restore drafts"), ask("A2", "Print invoices")]);
  const { chat, bot, first, prepare } = await typed(t, false, tasks);
  const fresh = first.read();
  assert.match(fresh, /Wink task record/);
  assert.match(fresh, /Restore drafts/);
  const ordinary = await prepare("later", "calendar reminders");
  const status = await prepare("next", "check timeline now");
  tasks.taskPacketForWrite().asks.push(ask("A3", "Resize cards", "building"));
  const current = ordinary.read();
  assert.match(current, /Export calendar reminders/);
  assert.match(current, /Resize cards/);
  assert.doesNotMatch(current, /Wink task record|Print invoices/);
  const all = status.read();
  for (const title of ["Restore drafts", "Print invoices", "Resize cards", "Export calendar reminders"]) assert.ok(all.includes(title));
  // Both public messages still have a durable route once their extra context is consumed.
  assert.ok(ordinary.read().includes(bot.name));
  assert.ok(status.read().includes(bot.name));
  bot.cwd = join(bot.cwd, "next");
  const moved = (await prepare("moved", "Hello", {}, await chat.screen())).read();
  assert.match(moved, /Wink task record/);
  assert.equal(moved.split("Resize cards").length, 2);
});

test("only a landed reply rests shown asks and saves the merged closes shown to the bot", async t => {
  for (const ok of [true, false]) {
    const tasks = taskServices([ask("A1", "Choose theme", "waiting-for-user"), ask("A9", "Old branch", "building")]);
    const { first, snapshot } = await typed(t, false, tasks);
    const text = first.read();
    assert.ok(!text.includes(TASK_STATE_GUIDANCE)); // This fixture supplies no standing context.
    assert.match(text, /A9 merged/);
    assert.doesNotMatch(text, /Old branch/);
    snapshot();
    snapshot([], ok ? "completed" : "interrupted");
    assert.equal(tasks.shown.length, 1);
    const [[thread, sent, key]] = tasks.shown;
    assert.match(sent, /Choose theme/);
    assert.ok(!sent.includes(TASK_STATE_GUIDANCE));
    assert.deepEqual(tasks.closes, [[thread, key, ["A9"]]]);
    assert.deepEqual(tasks.landed, [[thread, key, ok]]);
  }
});

test("a fresh chat keeps interruption context private when a new request replaces the previous one", async t => {
  const tasks = taskServices([]);
  tasks.taskPacketForWrite().flushReason = "stop";
  const { first, saved } = await typed(t, true, tasks);
  assert.match(first.read(), /previous turn was interrupted/);
  assert.deepEqual(saved().map(row => row.text), ["Hello"]);
});

test("a page restart settles the original notes and leaves a later pickup intact", async t => {
  const tasks = taskServices();
  const { first, prepare, update } = await typed(t, true, tasks);
  first.read("session");
  const steer = await prepare("replacement", "change", { deliveryIntent: "steer" });
  assert.doesNotMatch(steer.read("session"), /You are Bot/);
  const replacement = { ...run, userMessageId: "replacement" };
  update("run.updated", replacement);
  const next = await prepare("next", "Next question");
  const text = next.read("session");
  update("run.updated", { ...replacement, status: "completed" });
  update("run-attempt.updated", { ...attempt, status: "completed" });
  assert.equal(tasks.landed[0][1], tasks.shown[0][2]);
  assert.equal(next.read("session"), text);
  assert.match(text, /You are Bot/);
});

test("the sprint stays out of the page, saved rows and steers into an active reply", async t => {
  const tasks = taskServices([ask("A1", "Private sprint item", "building")]);
  const { chat, screen, first, joins, saved, prepare, update } = await typed(t, true, tasks);
  assert.deepEqual(joins, []);
  assert.match(first.read(), /Private sprint item/);
  assert.equal(first.text.slice(44), "Hello");
  assert.deepEqual(saved().map(row => row.text), ["Hello"]);
  assert.doesNotMatch(JSON.stringify(chat.snapshot()), /Private sprint item|update_task_state/);
  const steer = await prepare("extra", "check timeline", { deliveryIntent: "steer" });
  assert.doesNotMatch(steer.read(), /Private sprint item|update_task_state/);
  function confirm(messageId) {
    const row = { ...input, id: messageId, messageId, inputIntent: "steer", text: "check timeline" };
    update("turn-item.updated", { ...row, status: "pending" });
    update("turn-item.updated", row);
  }
  assert.deepEqual(joins, []);
  confirm("extra");
  assert.deepEqual(joins, [{ id: "bot", threadId: "thread" }]);
  const queued = await prepare("waiting", "check timeline", { deliveryIntent: "queue" });
  update("run.created", { ...run, id: "later", userMessageId: "waiting", status: "queued" });
  assert.equal(joins.length, 1);
  await screen.prepare({ type: "queued-message.promote-to-steer", queuedRunId: "later", targetRunId: run.id });
  assert.equal(joins.length, 1);
  confirm("waiting");
  assert.equal(joins.length, 2);
  assert.doesNotMatch(queued.read(), /Private sprint item|update_task_state/);
  assert.equal(tasks.settled.length, 1);
});

// Project only the tool fields from the saved Claude trace, scripted Codex
// approval run and the ACP fixture's permission-edits session/update.
const claude = JSON.parse(readFileSync(new URL("../../test/fixtures/recorded/claude/tool-detail.json", import.meta.url)));
const edit = claude.reply.messages.flatMap(row => row.message?.content ?? []).find(part => part.name === "Edit");
const acp = { kind: "edit", title: "Edit src/app.ts", rawInput: { path: "src/app.ts", oldText: "x", newText: "a" } };
for (const [driver, recorded, paths] of [
  ["claudeAgent", { type: "dynamic_tool", toolName: edit.name, input: edit.input }, [edit.input.file_path]],
  ["claudeAgent", { type: "file_change", fileName: edit.input.file_path }, [edit.input.file_path]],
  ["codex", { type: "file_change", fileName: "page.html", changes: [{ operation: "update", path: "page.html" },
    { operation: "add", path: "style.css" }, { operation: "delete", path: "old.css" }] }, ["page.html", "style.css"]],
  ["acpRegistry", { type: "dynamic_tool", toolName: acp.title, input: acp.rawInput }, [acp.rawInput.path]],
  ["codex", { type: "command_execution", input: "scripted-check" }, undefined],
]) test(driver + " forwards " + recorded.type + " once for automatic checks", async t => {
  const { tools, finishes, snapshot } = await typed(t, true, undefined, driver);
  const tool = { ...item, ...recorded, id: "write", updatedAt: "2026-12-15T00:00:00Z", status: "running" };
  snapshot([tool]);
  snapshot([tool]);
  const rows = [{ ...tool, status: "completed" }, { ...tool, id: "failed", status: "failed" },
    { ...tool, id: "previous", providerTurnId: "discarded", status: "completed" }];
  snapshot(rows, "completed");
  snapshot(rows, "completed");
  assert.equal(finishes.length, 1);
  assert.deepEqual(tools.map(e => [e.type, e.ok, e.writes]), [
    ["item.started", undefined, undefined], ["item.completed", true, paths],
    ["item.started", undefined, undefined], ["item.completed", false, undefined],
  ]);
  assert.ok(tools.every(e => e.provider === driver && e.turnId === finishes[0].turnId && e.threadId === scope.threadId));
  assert.ok(tools.every(e => !("input" in e) && !("output" in e)));
});

test("only a steer keeps the running reply's account, model and effort", async t => {
  const { screen, update } = await typed(t);
  const selection = { instanceId: "second", model: "sonnet", options: [{ id: "effort", value: "high" }] };
  update("run.updated", { ...run, modelSelection: selection });
  async function send(deliveryIntent, dispatchMode = { type: "start_immediately" }) {
    const payload = { type: "message.dispatch", messageId: "more", text: "More", deliveryIntent, dispatchMode, modelSelection: run.modelSelection };
    await screen.prepare(payload);
    return payload.modelSelection;
  }
  assert.deepEqual(await send("steer"), selection);
  assert.deepEqual(await send(undefined, { type: "steer_active", targetRunId: run.id }), selection);
  assert.deepEqual(await send(undefined, { type: "queue_after_active" }), run.modelSelection);
  assert.deepEqual(await send("restart"), run.modelSelection);
  const edit = { type: "queued-run.edit", runId: "queued", text: "Changed", modelSelection: selection };
  await screen.prepare(edit);
  assert.deepEqual(edit.modelSelection, run.modelSelection);
  update("run.updated", { ...run, modelSelection: selection, status: "completed" });
  assert.deepEqual(await send("steer"), run.modelSelection);
  update("run.created", { ...run, id: "other", userMessageId: "wake", modelSelection: selection });
  assert.deepEqual(await send("steer"), selection);
});

for (const kind of ["question", "approval"]) test("typed chat alerts once for each " + kind + " and resumes on answer", async t => {
  const { activities, alerts, update, snapshot } = await typed(t);
  const prompt = { ...item, id: "ask", requestId: "request", status: "waiting", ...(kind === "question"
    ? { type: "user_input_request", questions: [{ id: "q", question: "Which one?" }] }
    : { type: "approval_request", requestKind: "command", prompt: "Run it?" }) };
  if (kind === "question") update("turn-item.updated", prompt);
  else snapshot([prompt], "waiting");
  assert.deepEqual(activities, ["working", "waiting-on-you"]);
  assert.deepEqual(alerts, [kind]);
  snapshot([prompt], "waiting");
  const resolved = { ...prompt, status: "completed" };
  update("turn-item.updated", resolved);
  assert.equal(activities.at(-1), "working");
  snapshot([prompt], "waiting");
  snapshot([resolved]);
  snapshot([resolved], "completed");
  assert.deepEqual(activities, ["working", "waiting-on-you", "working", "idle"]);
  assert.deepEqual(alerts, [kind]);
});

test("typed chat stays waiting until both open questions have answers", async t => {
  const { activities, alerts, snapshot } = await typed(t);
  const first = { ...item, id: "one", requestId: "first", type: "user_input_request", status: "waiting",
    questions: [{ id: "q", question: "Which folder?" }] };
  const second = { ...first, id: "two", requestId: "second" };
  snapshot([first, second], "waiting");
  snapshot([second], "waiting");
  assert.deepEqual(alerts, ["question", "question"]);
  assert.equal(activities.at(-1), "waiting-on-you");
  snapshot();
  assert.equal(activities.at(-1), "working");
  snapshot([], "completed");
});

test("a report joins the page's running model without a user row or a second pickup", async t => {
  const tasks = taskServices();
  const rows = [], delivered = [], commands = [];
  tasks.notes = { owner: () => "Owner", sync: () => [], window: () => 128000,
    memoryLookup: { ready() {}, take: () => [], settled() {} },
    accountNotices: { forTurn: () => ({ text: "", commit() {} }) } };
  Object.assign(tasks.store, { activePath: () => rows, messagesFor: () => rows, botByThread: tasks.store.bot,
    row: (_, id) => rows.find(row => row.id === id),
    markPaneNotesDelivered(_id, _thread, key) { delivered.push(key); }, flushSaves() {} });
  tasks.control = use => {
    const socket = { close() {}, send(data) {
      const { id, payload } = JSON.parse(data);
      commands.push(payload);
      socket.onmessage({ data: JSON.stringify({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value: { sequence: 1 } } }) });
    } };
    queueMicrotask(() => socket.onopen());
    return use(socket);
  };
  const f = await typed(t, true, tasks);
  const before = { id: "before", role: "bot", kind: "note", workerSessionId: "worker", text: "Before pickup" };
  rows.push(before);
  f.task.paneNotesPendingIds = [before.id];
  assert.match(f.first.read(), /Before pickup/);
  await f.chat.steerNote(before);
  assert.equal(commands.length, 0);
  const during = { ...before, id: "during", text: "After pickup" };
  rows.push(during);
  f.task.paneNotesPendingIds.push(during.id);
  await f.chat.steerNote(during);
  assert.equal(commands.length, 1);
  const [command] = commands;
  assert.deepEqual(command.modelSelection, run.modelSelection);
  assert.deepEqual(command.dispatchMode, { type: "steer_active", targetRunId: run.id });
  assert.match(command.text, /^\[wink:[a-f0-9-]{36}\]\n$/);
  const steer = { ...input, id: "hidden", messageId: command.messageId, text: command.text, inputIntent: "steer" };
  f.update("turn-item.updated", { ...steer, status: "pending" });
  assert.deepEqual(delivered, []);
  f.update("turn-item.updated", steer);
  assert.deepEqual(delivered, [during.id]);
  f.snapshot([steer], "completed");
  assert.deepEqual(delivered, [during.id, before.id]);
  assert.deepEqual(f.saved().filter(row => row.role === "user").map(row => row.text), ["Hello"]);
  assert.deepEqual(f.joins, []);
});

test("a late attempt keeps both answers, notices, notes and usage with their own turns", async t => {
  const commits = [];
  let number = 0;
  const tasks = { ...taskServices(), notes: {
    owner: () => "Owner", sync: () => [], window: () => 128000,
    memoryLookup: { ready() {}, take: () => [], settled() {} },
    accountNotices: { forTurn() { const id = ++number; return { text: "", commit: () => commits.push(id) }; } },
  } };
  Object.assign(tasks.store, { activePath: () => [], messagesFor: () => [], botByThread: tasks.store.bot,
    bot: () => ({ id: "bot", threadId: "thread", activeThreadId: "thread" }) });
  const f = await typed(t, true, tasks);
  f.first.read();
  const second = await f.prepare("next", "Next");
  f.update("run.updated", { ...run, status: "completed" });
  const later = { ...run, id: "later", userMessageId: "next", activeAttemptId: "second" };
  f.update("run.created", { ...later, status: "queued" });
  f.update("turn-item.updated", { ...input, id: "next", runId: "later", messageId: "next", text: second.text });
  second.read();
  f.update("run.updated", later);
  f.update("run-attempt.created", { ...attempt, id: "second", runId: "later", providerTurnId: "t2" });
  f.update("turn-item.updated", { ...answer, status: "completed" });
  f.update("provider-turn.updated", { ...turn, turnTokenUsage: { inputTokens: 5, outputTokens: 2 } });
  f.update("run-attempt.updated", { ...attempt, status: "completed" });
  assert.deepEqual(commits, [1]);
  assert.equal(f.activities.at(-1), "working");
  f.update("turn-item.updated", { ...answer, id: "reply2", runId: "later", messageId: "a2", text: "Next answer", status: "completed" });
  f.update("provider-turn.updated", { ...turn, id: "t2", runAttemptId: "second", turnTokenUsage: { inputTokens: 9, outputTokens: 3 } });
  f.update("run-attempt.updated", { ...attempt, id: "second", runId: "later", providerTurnId: "t2", status: "completed" });
  f.update("run.updated", { ...later, status: "completed" });
  assert.deepEqual(f.finishes.map(end => [end.reply, end.superseded]), [["Here", false], ["Next answer", false]]);
  assert.deepEqual(f.activities, ["working", "working", "idle"]);
  assert.deepEqual(commits, [1, 2]);
  assert.deepEqual(f.alerts, ["done", "done"]);
  assert.deepEqual(f.task.usage, { turns: 2, input: 14, lastInput: 9, output: 5, costUsd: null });
});

test("typed chat counts a turn that finished before the first snapshot once", async t => {
  const { task, snapshot } = await typed(t, false);
  const usage = { inputTokens: 5, outputTokens: 3 };
  snapshot([], "completed", usage);
  snapshot([], "completed", usage);
  assert.deepEqual(task.usage, { turns: 1, input: 5, lastInput: 5, output: 3, costUsd: null });
});

test("typed chat counts measured tokens once when the attempt finishes after the run", async t => {
  const { task, update, snapshot } = await typed(t);
  const usage = { inputTokens: 31, outputTokens: 7, cachedInputTokens: 9 };
  update("run.updated", { ...run, status: "completed" });
  update("provider-turn.updated", { ...turn, turnTokenUsage: usage });
  update("run-attempt.updated", { ...attempt, status: "completed" });
  assert.deepEqual(task.usage, { turns: 1, input: 31, lastInput: 31, output: 7, cachedInput: 9, costUsd: null });
  snapshot([], "completed", usage);
  assert.equal(task.usage.turns, 1);
});

for (const limited of [true, false]) test("typed chat " + (limited ? "starts one five-hour wait" : "reports ordinary failure without waiting"), async t => {
  const { bot, limitWaits, resetsAt, snapshot, saved } = await typed(t, false);
  bot.modelSelection = { instanceId: "claude", model: "sonnet", mode: "automatic" };
  snapshot();
  const message = limited ? "Usage limit reached" : "Could not open the folder";
  const error = { ...item, id: "error", type: "error", failure: { message } };
  snapshot([answer, error], "failed");
  snapshot([answer, error], "failed");
  const restored = new LimitWaits({ file: limitWaits.store.file });
  assert.deepEqual(restored.store.all().map(wait => [wait.state, wait.resetsAt, wait.selection]), limited
    ? [["waiting", resetsAt, { instanceId: "second", model: "sonnet", mode: "automatic" }]] : []);
  assert.deepEqual(saved().filter(row => row.tool).map(row => row.tool.name), ["error: " + message]);
  assert.equal(saved().find(row => row.tool).tool.usageProvider, limited ? "claudeAgent" : undefined);
});

test("typed chat keeps an earlier reply beside the final answer across reconnect", async t => {
  const { snapshot, saved } = await typed(t);
  const first = { ...answer, id: "first", messageId: "first", status: "completed", phase: "commentary", text: "The check passed." };
  const final = { ...answer, ordinal: 3, status: "completed", phase: "final_answer", text: "The check passed. Saved." };
  snapshot([first]);
  snapshot([first, final], "completed");
  snapshot([first, final], "completed");
  assert.deepEqual(saved().map(row => row.text), ["Hello", first.text, final.text]);
});

for (const status of ["interrupted", "failed", "completed"]) test("typed chat saves only the " + status + " answer across reconnect", async t => {
  const { snapshot, saved } = await typed(t);
  snapshot([{ ...answer, status: "running" }]);
  assert.equal(saved().some(row => row.text === answer.text), false);
  const rows = [{ ...answer, status: status === "completed" ? "completed" : "interrupted" },
    { ...answer, id: "note", messageId: "comment", phase: "commentary", text: "Thinking" },
    { ...answer, id: "retry", messageId: "retry", status: "cancelled", text: "Discarded" }];
  snapshot(rows, status);
  snapshot(rows, status);
  assert.deepEqual(saved().filter(row => row.role === "bot" && row.kind === "text").map(row => [row.text, row.stopped]),
    [["Here", status === "completed" ? undefined : true]]);
});

test("a new folder waits for a turn typed in the page, and opens when it ends", async t => {
  const { bot, chat, snapshot, saved } = await typed(t);
  bot.cwd = join(bot.cwd, "next");
  await assert.rejects(chat.screen(), /Chat changed/);
  let opened = false;
  const ready = chat.waitForProject().then(() => { opened = true; });
  snapshot([{ ...answer, status: "running" }]);
  await Promise.resolve();
  assert.equal(opened, false);
  snapshot([{ ...answer, status: "completed" }], "completed");
  await ready;
  assert.deepEqual(saved().map(row => row.text), ["Hello", "Here"]);
  assert.equal((await chat.screen()).cwd, bot.cwd);
});

test("a waiting message is saved when its turn begins, with the text it has then", async t => {
  const { activities, update, snapshot, saved } = await typed(t, false);
  snapshot([], "queued");
  update("turn-item.updated", { ...input, text: "Changed" });
  assert.deepEqual(saved(), []);
  update("run.updated", run);
  assert.deepEqual(saved().map(row => row.text), ["Changed"]);
  assert.deepEqual(activities, ["working"]);
});

test("a cancelled waiting message drops only its private input and alias", async t => {
  const { first, prepare, pending, snapshot, update } = await typed(t, false, taskServices());
  snapshot();
  // Equal-length messages share a public route but have separate pending instructions.
  const waiting = await prepare("later", "Other", { deliveryIntent: "queue" });
  const queued = { ...run, id: "queued", userMessageId: "later", startedAt: null, status: "queued" };
  update("run.created", queued);
  assert.equal(pending.size, 2);
  update("run.updated", { ...queued, status: "cancelled" });
  assert.equal(pending.size, 1);
  assert.equal(waiting.read(), undefined);
  assert.match(first.read(), /Wink task record/);
});

test("a waiting message that is taken back is never saved or counted", async t => {
  const { activities, task, update, snapshot, saved } = await typed(t, false);
  snapshot([], "queued");
  update("run.updated", { ...run, status: "cancelled", startedAt: null });
  snapshot([], "cancelled");
  assert.deepEqual([saved(), activities, task.usage], [[], [], undefined]);
});

test("only a compact command the person typed appears in saved chat", async t => {
  for (const idleCompaction of ["onReturn", "beforeCacheExpires", undefined]) {
    const { update, saved } = await typed(t, false);
    update("run.created", run);
    update("turn-item.updated", { ...input, text: "/compact", idleCompaction });
    assert.deepEqual(saved().map(row => row.text), idleCompaction ? [] : ["/compact"]);
  }
});

test("a message typed into a turn that Wink started adds only itself", async t => {
  const { activities, task, update, snapshot, saved } = await typed(t, false);
  const own = { ...run, userMessageId: "wake" };
  snapshot([], "queued");
  update("run.updated", own);
  update("turn-item.updated", { ...answer, status: "completed" });
  update("run.updated", { ...own, status: "completed" });
  assert.deepEqual([saved().map(row => row.text), activities, task.usage], [["Hello"], [], undefined]);
});

async function measuredChat(t) {
  const dataDir = mkdtempSync(join(tmpdir(), "chat-stats-"));
  const statsTurns = new Map();
  saveAnalyticsConsent(dataDir, true, 1);
  const usageStats = createUsageStats({
    dataDir, url: "http://127.0.0.1:1/", app: "1.0.338", busy: () => true,
    fetch: () => assert.fail("unexpected upload"),
    turn(event) {
      const facts = statsTurns.get(event.threadId);
      if (!facts || event.type !== "turn.completed") return facts;
      statsTurns.delete(event.threadId);
      const end = turnCompletionDisposition({ eventTurnId: event.turnId, interruptedTurnIds: new Set(),
        interruptedAt: 0, dispatchedAt: 0, stopReason: event.stopReason });
      return { ...facts, stop: end.interrupted ? "interrupted" : undefined };
    },
  });
  t.after(() => { usageStats.stop(); rmSync(dataDir, { recursive: true, force: true }); });
  usageStats.start();
  const fixture = await typed(t, false, undefined, undefined, { statsTurns, usageStats });
  return { ...fixture, async events() {
    await usageStats.flush();
    return readFileSync(join(dataDir, "stats-queue.ndjson"), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  } };
}

test("a page stop before the first reply counts as one interruption across replay", async t => {
  const { snapshot, events } = await measuredChat(t);
  snapshot();
  snapshot([], "interrupted");
  snapshot([], "interrupted");
  const turns = (await events()).filter(row => row.e === "turn");
  assert.deepEqual(turns.map(row => row.stop), ["interrupted"]);
});

test("a typed page message and its reply count once across duplicate commands and replay", async t => {
  const { snapshot, screen, events } = await measuredChat(t);
  await screen.prepare({ type: "message.dispatch", messageId: input.messageId, text: input.text });
  const rows = [{ ...answer, status: "completed" }];
  snapshot(rows, "completed");
  snapshot(rows, "completed");
  const counts = await events();
  assert.deepEqual(counts.filter(row => row.e === "turn").map(row => [row.c, row.stop]), [["desktop", "done"]]);
  assert.deepEqual(counts.filter(row => row.e === "send").map(row => [row.c, row.input]), [["desktop", "typed"]]);
});

test("a Gemini effort switch keeps the new effort on a live follow-up", async t => {
  const { screen, update } = await typed(t);
  const model = "gemini-4-neon";
  const capabilities = { optionDescriptors: [{ id: "thinking_level", type: "select", options: [{ id: "low" }, { id: "high" }] }] };
  screen.host.instances = screen.host.providers = catalog([{ instanceId: "gemini", driver: "gemini", installed: true,
    enabled: true, status: "ready", auth: { status: "authenticated" }, models: [{ slug: model, name: "Neon", isCustom: false, capabilities }] }]);
  const selection = value => ({ instanceId: "gemini", model, options: [{ id: "thinking_level", value }] });
  update("run.updated", { ...run, modelSelection: selection("low") });
  async function send(messageId, effort, mode) {
    const payload = { type: "message.dispatch", messageId, text: "Next", ...mode,
      headerSelection: { instanceId: "antigravity", model: model + "-" + effort } };
    await screen.prepare(payload);
    return payload;
  }
  const queued = { type: "queue_after_active" };
  assert.deepEqual((await send("queued", "high", { dispatchMode: queued })).modelSelection, selection("high"));
  for (const mode of [{ deliveryIntent: "steer" }, { dispatchMode: { type: "steer_active", targetRunId: run.id } }]) {
    const next = await send(mode.deliveryIntent ?? "targeted", "high", mode);
    assert.deepEqual(next.modelSelection, selection("high"));
    assert.deepEqual(next.dispatchMode, queued);
    assert.equal(next.deliveryIntent, undefined);
  }
  assert.equal((await send("same", "low", { deliveryIntent: "steer" })).deliveryIntent, "steer");
  update("run.created", { ...run, id: "waiting", userMessageId: "queued", status: "queued", modelSelection: selection("high") });
  assert.deepEqual((await send("after", "low", { deliveryIntent: "steer" })).dispatchMode, queued);
});

test("a switch cannot be steered into the previous answer", async t => {
  const { screen, update, joins } = await typed(t);
  const modelSelection = { instanceId: "second", model: "opus" };
  update("run.updated", { ...run, modelSelection });
  for (const dispatchMode of [{ type: "steer_active", targetRunId: run.id }, { type: "start_immediately" }]) {
    const payload = { type: "message.dispatch", text: "More", messageId: dispatchMode.type, dispatchMode,
      ...(dispatchMode.type === "start_immediately" && { deliveryIntent: "steer" }) };
    await screen.prepare(payload);
    assert.deepEqual(payload.modelSelection, run.modelSelection);
    assert.equal(payload.deliveryIntent, undefined);
    assert.deepEqual(payload.dispatchMode, { type: "queue_after_active" });
  }
  assert.equal(joins.length, 0);
});

test("an ordinary waiting message still allows a steer but a waiting switch keeps its place", async t => {
  const { prepare, screen, update } = await typed(t);
  await prepare("later", "Another", { dispatchMode: { type: "queue_after_active" } });
  const queued = { ...run, id: "queued", userMessageId: "later", startedAt: null, status: "queued" };
  update("run.created", queued);
  async function send(messageId) {
    const payload = { type: "message.dispatch", text: "More", messageId, deliveryIntent: "steer", dispatchMode: { type: "start_immediately" } };
    await screen.prepare(payload);
    return payload;
  }
  assert.equal((await send("same")).deliveryIntent, "steer");
  update("run.updated", { ...queued, modelSelection: { ...run.modelSelection, model: "opus" } });
  assert.deepEqual((await send("after")).dispatchMode, { type: "queue_after_active" });
});
