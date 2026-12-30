import { readFileSync } from "node:fs";
import ts from "typescript";
import { afterEach, expect, it, vi } from "vitest";
import { isVoiceLine } from "../shared/live-call.ts";
import { _resetCommsRoots, adoptHumanRoot, callerSnapshot, rootForStart, type RootStart } from "./comms-root.ts";
import { webhookWake } from "./webhook-work.ts";
import { PANE_WAKE_PROMPT, paneWakeStart } from "./pane-wake.ts";
import { createPaneOwners } from "./pane-owners.ts";
import { roomWorkerDelivery } from "./room-worker.ts";
import { Store } from "./store.ts";
import { _resetSteerQueue, foldQueuedSends, queueMark, queueSteeredMessage } from "./steer-queue.ts";
import { beforeBroadcast } from "./testing/source-slice.ts";
import { turnStartedByUser } from "./turn-context.ts";
import { turnRegistry } from "./turn-registry.ts";

const source = ts.createSourceFile("index.ts", readFileSync(new URL("./index.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const compact = (text: string) => text.replace(/\s+/g, " ").trim();
const nodes = <T extends ts.Node>(guard: (node: ts.Node) => node is T): T[] => {
  const found: T[] = [];
  const visit = (node: ts.Node) => {
    if (guard(node)) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
};

/** startClaimedTurn's own rootId expression, run outside index.ts. */
function acceptedRoot() {
  const root = nodes(ts.isVariableDeclaration).find((node) => node.name.getText(source) === "rootId" && node.initializer?.getText(source).includes("turnStartedByUser(opts)"))!;
  const unnamed = nodes(ts.isFunctionDeclaration).find((node) => node.name?.text === "unnamedRootStart")!;
  const script = ts.transpileModule(`${unnamed.getText(source)}\nreturn ${root.initializer!.getText(source)};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function("turnStartedByUser", "rootForStart", "threadId", "opts", "commsDepth", "userMessage", script).bind(null, turnStartedByUser);
}

afterEach(() => {
  const turn = turnRegistry.current("root-index-thread");
  if (turn) turnRegistry.settle(turn.turnId);
  _resetCommsRoots();
  _resetSteerQueue();
});

it("adopts direct human steers without adopting control or imported messages", () => {
  const threadId = "root-index-thread";
  const botId = "direct-bot";
  const rootId = rootForStart(threadId, { kind: "human", messageKey: "original" });
  turnRegistry.prepare({ botId, threadId, owner: "user", depth: 0, rootId });
  turnRegistry.started("direct-turn", threadId);
  const captured = callerSnapshot(botId, threadId);
  const onChange = new Function("change", "store", "limitWaits", "console", "adoptHumanRoot", "isVoiceLine", "liveSync", beforeBroadcast(source.text));
  const error = vi.fn();
  const liveSync = { imported: vi.fn() };
  const message = { id: "steered", sendId: "direct-send", role: "user", kind: "text", steered: true };
  const change = (patch = {}, imported = false) => onChange({ type: "message", threadId, message: { ...message, ...patch }, imported }, { botByThread: () => null, groupByThread: () => undefined }, {}, { error }, adoptHumanRoot, isVoiceLine, liveSync);
  change();
  const adopted = callerSnapshot(botId, threadId)?.rootId;
  expect(adopted).not.toBe(rootId);
  expect(adopted).toBe(rootForStart(threadId, { kind: "human", messageKey: message.sendId }));
  expect(captured?.rootId).toBe(rootId);
  change();
  expect(callerSnapshot(botId, threadId)?.rootId).toBe(adopted);
  for (const patch of [{ role: "bot", kind: "note" }, { origin: "routine" }, { from: { botId: "peer" } }, { steered: false }]) change({ ...patch, sendId: "control" });
  change({ sendId: "imported" }, true);
  expect(liveSync.imported).toHaveBeenCalledExactlyOnceWith(threadId, { ...message, sendId: "imported" });
  expect(callerSnapshot(botId, threadId)?.rootId).toBe(adopted);
  expect(error).not.toHaveBeenCalled();
});

it("inherits the thread root on provider continuation without minting one", () => {
  const threadId = "root-index-thread";
  const rootId = rootForStart(threadId, { kind: "human", messageKey: "original" });
  const starts = nodes(ts.isCallExpression).filter((node) => node.expression.getText(source) === "turnRegistry.start");
  expect(starts).toHaveLength(1);
  const options = new Function("canReport", "botId", "threadId", "rootForStart", "isUnattended", `return ${starts[0].arguments[1].getText(source)};`).bind(null, false);
  turnRegistry.start("continued", options("bot", threadId, rootForStart, () => false));
  expect(callerSnapshot("bot", threadId)?.rootId).toBe(rootId);
  expect(options("bot", "detached", rootForStart, () => false).rootId).toBeNull();
});

it("lists every startTurn caller with its RootStart kind", () => {
  const starts: Array<{ call: string; kind: RootStart["kind"]; marker: string }> = [
    { call: "targetBotId, message", kind: "inherit", marker: "commsRoot: peer?.commsRoot ?? null" },
    { call: "botId, prompt", kind: "inherit-thread", marker: "...options" },
    { call: "row.botId, prompt", kind: "inherit-thread", marker: "limitWaitId: row.id" },
    { call: "pendingMove.botId, pendingMove.text", kind: "inherit", marker: "pendingMove.opts" },
    { call: "toBotId, text", kind: "inherit", marker: "commsRoot: root ?? null" },
    { call: "botId, report ? REPORT_WAKE_PROMPT : PANE_WAKE_PROMPT", kind: "scheduled", marker: "admission.reply ? { commsRoot: admission.rootId } : { rootStart: paneWakeStart(store.activePathBack(threadId, {})) }" },
    { call: "botId, prompt", kind: "inherit-thread", marker: "answerPending" },
    { call: "botId, joined?.prompt ?? prompt", kind: "human", marker: "userMessage: userMessage ?? undefined" },
    { call: "bot.id, TASK_RESUME_PROMPT", kind: "inherit-thread", marker: "cardContinuation: true" },
    { call: "botId, prompt", kind: "scheduled", marker: 'rootStart: { kind: "scheduled", fireKey: runId }' },
    { call: "source.bot.id, line", kind: "scheduled", marker: 'rootStart: { kind: "scheduled", fireKey: run.id }' },
    { call: "botId, PANE_WAKE_PROMPT", kind: "scheduled", marker: "guest, groupReply: true" },
    // a job that goes on with the next plan stays under its person's root
    { call: "botId, next ? `${prompt}\\n\\n${next.prompt}` : prompt", kind: "inherit-thread", marker: '...(next && { ...next.row.origin, limitWaitId: next.row.id, cardContinuation: true, rootStart: { kind: "inherit-thread" } })' },
    { call: "entry.botId, prompt", kind: "inherit-thread", marker: "onDispatchError: failed" },
    { call: "botId, prompt", kind: "inherit-thread", marker: "onDispatchError: failed" },
    { call: "bot.id, TASK_RESUME_PROMPT", kind: "inherit-thread", marker: "afterRefusal: true" },
    { call: "botId, text", kind: "human", marker: "asOwner: true" },
    { call: "botId, REACTION_WAKE_PROMPT", kind: "inherit-thread", marker: "cardContinuation: true" },
  ];
  const named = (text: string) => text.includes("rootStart: paneWakeStart(") ? "scheduled" : /rootStart: \{ kind: "([a-z-]+)"/.exec(text)?.[1];
  const calls = nodes(ts.isCallExpression).filter((node) => node.expression.getText(source) === "startTurn");
  expect(calls.map((node) => node.arguments.slice(0, 2).map((arg) => compact(arg.getText(source))).join(", "))).toEqual(starts.map((row) => row.call));
  for (const [index, row] of starts.entries()) {
    let options = compact(calls[index].arguments[2].getText(source));
    if (row.marker === "answerPending") {
      expect(options).toBe("opts");
      expect(compact(source.text)).toContain("async (botId, prompt, { groupId, ...opts }) => { if (!groupId) return startTurn(botId, prompt, opts)");
      const owed = readFileSync(new URL("./owed-reply.ts", import.meta.url), "utf8");
      options = compact(owed.slice(owed.indexOf("const opts: Parameters<AnswerStart>"), owed.indexOf("return { prompt: head")));
      expect(options).toContain("cardContinuation: true");
    }
    if (row.call === "botId, joined?.prompt ?? prompt") {
      expect(options).toBe("opts");
      const queue = compact(source.text.slice(source.text.indexOf("const queued: StartTurnOptions"), calls[index].getStart(source)));
      expect(queue).toContain("const opts = joined ? { ...queued, ...joined.opts,");
      expect(queue).toContain("} : queued;");
      options = queue.slice(0, queue.indexOf("const joined ="));
    }
    expect(options, row.kind).toContain(row.marker);
    expect(named(options), row.call).toBe(row.kind === "scheduled" || row.kind === "inherit-thread" ? row.kind : undefined);
  }
  const resumes = nodes(ts.isCallExpression).filter((node) => node.expression.getText(source) === "startCardReply");
  expect(resumes.map((node) => node.arguments[0].getText(source))).toEqual(["pendingConnectorResumes", "pendingSecretResumes"]);
  expect(resumes[0].arguments[4].getText(source)).toContain("markConnectorResumeFailed");
  expect(resumes[1].arguments[4].getText(source)).toContain("markSecretResumeFailed");
  expect(source.text).toContain("startTurn,");
});

it("lists every runGroupMemberTurn caller with its RootStart kind", () => {
  const starts: Array<{ call: string; kind: RootStart["kind"]; root: string; tail?: string[] }> = [
    { call: "group.id, threadId, botId", kind: "inherit-thread", root: 'rootForStart(threadId, { kind: "inherit-thread" }, botId)' },
    { call: "source.group.id, source.threadId, source.bot.id", kind: "scheduled", root: 'run.guest ? null : rootForStart(source.threadId, { kind: "scheduled", fireKey: run.id }, source.bot.id)', tail: ["undefined", "undefined", "undefined", "webhook"] },
    { call: "room.groupId, threadId, botId", kind: "inherit", root: "room.rootId ?? null", tail: ["room.askId", "room.chainAsk", "undefined", "room.webhook", "room.post", "room.unshared"] },
    { call: "groupId, threadId, next.id", kind: "inherit", root: "rootId", tail: ["undefined", "asked", "undefined", "webhook", "undefined", "unshared"] },
    { call: "groupId, threadId, responder.id", kind: "human", root: "rootId", tail: ["undefined", "undefined", "member"] },
    { call: "groupId, entry.threadId, entry.botId", kind: "inherit-thread", root: 'rootForStart(entry.threadId, { kind: "inherit-thread" }, entry.botId)', tail: ["undefined", "undefined", "undefined", "undefined", "undefined", "entry.unshared"] },
    { call: "groupId, entry.threadId, entry.botId", kind: "inherit-thread", root: 'rootForStart(entry.threadId, { kind: "inherit-thread" }, entry.botId)', tail: ["undefined", "undefined", "undefined", "undefined", "undefined", "entry.unshared"] },
  ];
  const calls = nodes(ts.isCallExpression).filter((node) => node.expression.getText(source) === "runGroupMemberTurn");
  expect(calls.map((node) => node.arguments.slice(0, 3).map((arg) => compact(arg.getText(source))).join(", "))).toEqual(starts.map((row) => row.call));
  for (const [index, row] of starts.entries()) {
    expect(calls[index].arguments.slice(11).map((arg) => arg.getText(source)), row.kind).toEqual(row.tail ?? []);
    expect(compact(calls[index].arguments[10].getText(source)), row.kind).toBe(row.root);
  }
  // whose job the card was goes along
  expect(calls.slice(-2).map((call) => call.arguments[4].getText(source))).toEqual(["cardChain(entry)", "cardChain(entry)"]);
  const post = nodes(ts.isFunctionDeclaration).find((node) => node.name?.text === "startGroupTurn")!.getText(source);
  expect(post.indexOf('rootForStart(threadId, { kind: "human", messageKey: message.sendId ?? message.id })')).toBeLessThan(post.indexOf("startGroupRound(groupId"));
  // the wait for the group's earlier work is in the round, after the request has its root
  const round = nodes(ts.isFunctionDeclaration).find((node) => node.name?.text === "startGroupRound")!.getText(source);
  expect(round).toContain("const before = Promise.all([after, groupLines.before(groupId)]);");
  expect(round).toContain("answer(group, question) : before.then(async ([ended]) => {");
  expect(post).toContain('rootForStart(threadId, { kind: "human", messageKey: message.sendId ?? message.id })');
});

it("keeps a group report turn's request through a retry, and gives each later report its own", () => {
  const store = new Store(() => ({ instanceId: "claude", model: "fake" }));
  const bot = store.createBot();
  const { threadId } = store.createGroup("Crew", [bot.id]);
  const panes = createPaneOwners({ caller: () => ({ botId: bot.id, threadId }), resolve: () => ({ instanceId: "claude", driverKind: "claude" }), room: (slot) => slot, asked: () => true });
  const pane = "7f1d3c52-0c43-4a7e-9a53-1d1c0f6a2b11";
  panes.claim({ mode: "pane", botId: bot.id, paneId: pane, caller: "host", opening: true });
  const prepare = nodes(ts.isCallExpression).find((node) => node.expression.getText(source) === "turnRegistry.prepare" && node.arguments[0].getText(source).includes('owner: "room"'))!;
  const root = (prepare.arguments[0] as ts.ObjectLiteralExpression).properties.find((item) => item.name?.getText(source) === "rootId") as ts.PropertyAssignment;
  const start = new Function("scope", `with (scope) { return ${root.initializer.getText(source)}; }`);
  const report = () => store.appendMessage(threadId, { role: "bot", kind: "note", text: "DONE", workerSessionId: pane, roomWorker: { botId: bot.id } });
  /** One attempt at the waiting reports, as the group turn that delivers them starts. */
  const attempt = () => {
    const workers = roomWorkerDelivery(store, threadId, store.activePath(threadId), bot.id);
    const rootId: string | null = start({ rootForStart, bot, roomThreadId: threadId, rootId: null, deliverWake: workers.delivered, workers, guestChain: false, webhook: false });
    return { rootId, delivered: workers.delivered };
  };
  report();
  const failed = attempt();
  const retried = attempt();
  expect(failed.rootId).toBeTruthy();
  expect(retried.rootId).toBe(failed.rootId);
  retried.delivered();
  const roots = [failed.rootId];
  for (let wake = 2; wake <= 10; wake++) {
    report();
    const next = attempt();
    roots.push(next.rootId);
    next.delivered();
  }
  expect(new Set(roots).size).toBe(10);
});

it("classifies accepted starts using server options and the accepted message key", () => {
  const run = acceptedRoot();
  const message = { id: "accepted", sendId: "send" };
  const human = run(rootForStart, "root-index-thread", {}, 0, message);
  expect(human).toBe(rootForStart("root-index-thread", { kind: "human", messageKey: "send" }));
  expect(run(rootForStart, "root-index-thread", {}, 0, message)).toBe(human);
  const fallback = run(rootForStart, "fallback", {}, 0, { id: "without-send" });
  expect(fallback).toBe(rootForStart("fallback", { kind: "human", messageKey: "without-send" }));
  const thread = { kind: "inherit-thread" };
  for (const opts of [{ cardContinuation: true, rootStart: thread }, { cardContinuation: true, keepGoingWake: true, rootStart: thread }, { cardContinuation: true, limitWaitId: "wait", rootStart: thread }]) {
    expect(run(rootForStart, "root-index-thread", opts, 0, { id: "control" })).toBe(human);
    expect(run(rootForStart, "detached", opts, 0, { id: "control" })).toBeNull();
  }
  for (const opts of [{ automationSource: "schedule" }, { cardContinuation: true, paneNoteWake: true }]) {
    expect(() => run(rootForStart, "root-index-thread", opts, 0, { id: "control" })).toThrow(/needs rootStart/);
    const scheduled = { ...opts, rootStart: { kind: "scheduled", fireKey: JSON.stringify(opts) } };
    const fired = run(rootForStart, "detached", scheduled, 0, { id: "control" });
    expect(fired).toBeTruthy();
    expect(fired).not.toBe(human);
    expect(run(rootForStart, "detached", scheduled, 0, { id: "control" })).toBe(fired);
  }
  expect(run(rootForStart, "peer", { commsDepth: 1, commsRoot: human }, 1, message)).toBe(human);
  expect(run(rootForStart, "peer", { commsDepth: 1 }, 1, message)).toBeNull();
});

it("lets a reply wake inherit the reply's root instead of minting its own", () => {
  const threadId = "root-index-thread";
  const rootId = rootForStart(threadId, { kind: "human", messageKey: "original" })!;
  const wake = nodes(ts.isPropertyAssignment).find((node) => node.name.getText(source) === "wake" && node.initializer.getText(source).includes("PANE_WAKE_PROMPT"))!;
  const script = ts.transpileModule(`return (${wake.initializer.getText(source)});`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const startTurn = vi.fn(async (..._args: unknown[]) => {});
  const dispatch = new Function("startTurn", "PANE_WAKE_PROMPT", "paneWakeStart", "store", "joinedRoomThreads", "webhookWake", "reportWake", script)(startTurn, PANE_WAKE_PROMPT, paneWakeStart, { activePathBack: () => [], taskByThread: () => undefined, groupByThread: () => undefined }, new Set(), webhookWake, () => false);
  dispatch("bot", threadId, { rootId, reply: true });
  dispatch("bot", threadId, { rootId: null });
  const [reply, note] = startTurn.mock.calls.map((call) => call[2]);
  const run = acceptedRoot();
  expect(run(rootForStart, "detached", reply, 0, { id: "control" })).toBe(rootId);
  expect(run(rootForStart, "detached", note, 0, { id: "control" })).not.toBe(rootId);
});

it.each([["folded", "store.pathTail(threadId, folded.length)"], ["queued", "store.pathTail(threadId, queued.length)"]])("adopts every human at the production %s fold and keeps captured roots", (_name, expression) => {
  const store = new Store(() => ({ instanceId: "claude", model: "fake" }));
  const bot = store.createBot();
  const threadId = bot.threadId;
  const rootId = rootForStart(threadId, { kind: "human", messageKey: "original" });
  turnRegistry.prepare({ botId: bot.id, threadId, owner: "user", depth: 0, rootId });
  turnRegistry.started("fold-turn", threadId);
  const snapshot = callerSnapshot(bot.id, threadId);
  const mark = queueMark();
  queueSteeredMessage(bot.id, threadId, "first", { sendId: "fold-first-00001" });
  queueSteeredMessage(bot.id, threadId, "last", { sendId: "fold-last-000001" });
  const folded = foldQueuedSends(store, bot.id, threadId, mark);
  const loop = nodes(ts.isForOfStatement).find((node) => node.expression.getText(source) === expression)!;
  expect(loop).toBeTruthy();
  const script = ts.transpileModule(loop.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const run = new Function("scope", `with (scope) { ${script}; return rootId; }`);
  const adopted = run({ store, bot, threadId, rootId, folded, queued: folded, adoptHumanRoot, turnMessageOrder: undefined, deliveredPauseSeq: 0, crossChatPause: { orderOf: () => undefined } });
  expect(adopted).toBe(rootForStart(threadId, { kind: "human", messageKey: "fold-last-000001" }));
  expect(callerSnapshot(bot.id, threadId)?.rootId).toBe(adopted);
  expect(snapshot?.rootId).toBe(rootId);
  expect(adopted).not.toBe(rootId);
  turnRegistry.settle("fold-turn");
});

it("keeps the comms depth cap and wires captured roots into every busy room path", () => {
  expect(source.text).toContain("const MAX_COMMS_DEPTH = 4;");
  const busy = nodes(ts.isCallExpression).filter((node) => node.expression.getText(source) === "queueBusyRoomMember");
  const busyPath = ["rootId", "authority", "chainAsk", "turnRootId", "webhook", "post", "unshared"];
  expect(busy.map((call) => call.arguments.slice(8).map((arg) => arg.getText(source)))).toEqual([busyPath, busyPath]);
  const prepares = nodes(ts.isCallExpression).filter((node) => node.expression.getText(source) === "turnRegistry.prepare");
  expect(prepares).toHaveLength(2);
  for (const call of prepares) expect(call.arguments[0].getText(source)).toContain("rootId");
});
