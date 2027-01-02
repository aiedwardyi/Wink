import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import ts from "typescript";
import { afterEach, expect, it, vi } from "vitest";

import { takenBack } from "../shared/open-question.ts";
import { createBotChatRoutes } from "./bot-chat-routes.ts";
import { contextWindowFor } from "./context-compaction.ts";
import { holdOtherNotes, webhookWork } from "./webhook-work.ts";
import { finalPaneDelivery, PaneDeliveries, planPaneDelivery } from "./pane-delivery.ts";
import { bootPaneWakes, paneNoteWaiting, paneWakeChats } from "./pane-wake.ts";
import { createRoomLanes, laneKey } from "./room-lane.ts";
import { SendSequencer } from "./send-idempotency.ts";
import { skipOutside } from "./prompt-chat.ts";
import { startedTurn, type StartedTurn } from "./send-receipt.ts";
import { _resetSteerQueue, isSendCancelled, markSendCancelled } from "./steer-queue.ts";
import { Store } from "./store.ts";
import { turnAudience } from "./turn-audience.ts";
import { turnStartedByUser } from "./turn-context.ts";
import { deferred } from "./testing/fragile.ts";
import { loadsWhole } from "./testing/whole-chat.ts";

const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
function section(from: string, to: string, start = source.indexOf("async function startClaimedTurn(")) {
  const i = source.indexOf(from, start);
  const j = source.indexOf(to, i + 1);
  if (i < 0 || j <= i) throw Error(from);
  return source.slice(i, j);
}

// Run the send and Stop paths against a real store without starting the server.
const body = [
  section("function currentTurnEpoch(", "function markThreadInterrupted(", 0),
  "return { bumpTurnEpoch, async send(botId, text, opts, lane = false) {",
  section("  const turnKey = lane ? laneKey(botId) : botId;", "  // Sends queued before this claim"),
  section("  const bot = store.bot(botId);", "  await engineReady("),
  section("  const turnModel = botAccounts.messageModel(", "  let rootId = rootForStart"),
  section("  if (!opts?.cardContinuation) leaf =", "  const priorTaskPacket ="),
  section("  let summaryWait: SummaryWait", "  // a teammate's turn leaves"),
  section("  const pendingAtStart = task.paneNotesPendingIds;", "  const reactions = { delivered:"),
  "plans.push(notesBeforeSummary); return startedTurn(userMessage); } };",
].join("\n");
const js = ts.transpileModule("function create(scope) { with (scope) {\n" + body + "\n} }", {
  compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.None },
}).outputText;
const create = new Function(js + "\nreturn create;")() as (scope: object) => {
  bumpTurnEpoch(id: string): number;
  send(id: string, text: string, opts: object): Promise<StartedTurn>;
};

afterEach(() => _resetSteerQueue());

const request = "PERMISSION: Review the request in the worker. Leave any required approval to the user. Never send keys to approve.";
const select = () => ({ instanceId: "codex", model: "test" });

function branches() {
  const initial = new Store(select);
  const { id, threadId } = initial.createBot();
  const root = initial.appendMessage(threadId, { role: "user", kind: "text", text: "Original" });
  const other = initial.branchMessage(threadId, root.id, "Alternate")!;
  initial.setActiveLeaf(threadId, root.id);
  return { initial, id, threadId, other };
}

function openChat(id: string, threadId: string) {
  const store = new Store(select);
  const task = store.taskByThread(id, threadId)!;
  const gate = deferred<void>();
  const entered = deferred<void>();
  const plans: ReturnType<typeof planPaneDelivery>[] = [];
  const turnStartClaims = new Map();
  let start: Promise<StartedTurn>;
  const talked = vi.fn();
  const noop = () => {};
  const identity = (row: unknown) => row;
  const load = () => { entered.resolve(); return gate.promise; };
  const turn = create({
    webhook: false, recovering: false, hostShutdownStarted: false, holdOtherNotes, webhookWork, joinedRoomThreads: new Set(), turnAudience, roomBotIds: () => new Set(), ownTools: false,
    store, task, threadId, bot: store.bot(id), turnEpochByBot: new Map(),
    startHeldTurn: noop, startedTurn, isSendCancelled, takenBack, roomTaskThreads: () => new Set(), laneKey, roomLanes: createRoomLanes(),
    instance: { models: { options: [] } }, instanceId: "codex", model: "test", effort: undefined, contextWindowFor, modelContextWindow: 8192,
    botAccounts: { messageModel: identity }, turnStartedByUser, startupTiming: { starting: () => false },
    plans, planPaneDelivery, workStarts: new Map(), get messagesBeforeSummary() { return store.activePath(threadId); },
    coldLoad: load, promptChat: loadsWhole(load), skipOutside,
  });
  const routes = createBotChatRoutes({
    store, cfg: {}, threadSyncGate: { enabled: false }, sendSequencer: new SendSequencer(), busyResumeThreads: new Set(),
    async startTurn(botId: string, text: string, opts: object) {
      turnStartClaims.set(botId, threadId);
      try {
        return await (start = turn.send(botId, text, opts));
      } finally {
        turnStartClaims.delete(botId);
      }
    },
    botHasActiveTurn: () => turnStartClaims.has(id), turnStartClaims, bumpTurnEpoch: turn.bumpTurnEpoch, dispatchedAt: () => undefined,
    instanceForBot: () => ({ adapter: { capabilities: {}, async interruptTurn() {} } }), clearUnattended: noop, clientMessage: identity,
    noteTalked: talked, pullSyncedThread: noop, resolveReplyTarget: noop, ensureChatLatency: noop, markChatLatency: noop,
    markThreadInterrupted: noop, flushInterruptedTask: noop, closeOpenApprovals: noop, releaseInterruptedBot: noop,
    taskResumes: { forgetThread: noop }, cancelPeerUserReplies: noop, broadcast: noop, routines: { activeRunForBot: noop }, drainQueuedSends: noop,
  } as never);
  async function post(body: object, op: "send" | "interrupt" | "activeBranch" = "send") {
    let status = 0;
    let receipt: StartedTurn = {};
    const res = { writeHead(code: number) { status = code; }, end(data: string) { receipt = JSON.parse(data); } };
    await routes[op](Readable.from([JSON.stringify(body)]) as IncomingMessage, res as unknown as ServerResponse, ["", id] as RegExpMatchArray);
    expect(status).toBe(op === "send" ? 202 : 200);
    return receipt;
  }
  const wakes = () => bootPaneWakes(paneWakeChats(store).filter(chat => chat.threadId === threadId),
    () => store.activePath(threadId).toReversed(), "local");
  return { store, task, plans, post, wakes, gate, entered, turn, talked, turnStartClaims, ended: () => start };
}

async function interrupt(id: string, threadId: string) {
  const chat = openChat(id, threadId);
  const { post, store, entered, gate, plans } = chat;
  const first = post({ text: "Continue" });
  await Promise.race([entered.promise, first.then(() => { throw Error("missed initial load"); })]);
  expect(store.loaded(threadId)).toBe(false);
  await post({ threadId }, "interrupt");
  async function finish() {
    gate.resolve();
    expect((await first).message).toMatchObject({ text: "Continue" });
    const stopped = await chat.ended();
    expect(stopped).toMatchObject({ cancelled: true, message: { text: "Continue" } });
    expect(plans).toHaveLength(0);
    expect(store.bot(id)?.paneWakePaused).toBe(true);
    return stopped.message!.id;
  }
  return { ...chat, finish };
}

it("tells a turn that started by itself about a send that was already on its way", async () => {
  const { id, threadId } = branches();
  const { post, talked, turnStartClaims } = openChat(id, threadId);
  talked.mockImplementationOnce(() => turnStartClaims.set(id, threadId));
  expect(await post({ text: "Continue" })).toMatchObject({ queued: true });
  expect(talked).toHaveBeenCalledTimes(2);
});

it.each(["sendId", "queueId"] as const)("retains a pending report when the drained %s is cancelled during loading", async (key) => {
  const { initial, id, threadId } = branches();
  const report = initial.appendMessage(threadId, {
    role: "bot", kind: "note", origin: "local", text: "[pane abc00002] DONE check branch=x sha=y dirty=no\nCompleted checks",
  });
  const userMessage = initial.appendMessage(threadId, { role: "user", kind: "text", text: "Continue", sendId: "send", queueId: "queue" });
  const { turn, entered, gate, plans } = openChat(id, threadId);
  const sending = turn.send(id, "Continue", { threadId, userMessage });
  await Promise.race([entered.promise, sending.then(() => { throw Error("missed drained load"); })]);
  markSendCancelled(userMessage[key]!);
  gate.resolve();
  expect(await sending).toMatchObject({ cancelled: true, message: userMessage });
  expect(plans).toEqual([]);
  expect(new Store(select).taskByThread(id, threadId)?.paneNotesPendingIds).toEqual([report.id]);
});

it.each(["during load", "after load", "closed", "delivered", "prior send"])("keeps only the stopped branch's pending permission (%s)", async (mode) => {
  const { initial, id, threadId, other } = branches();
  const wait = initial.appendMessage(threadId, {
    role: "bot", kind: "note", origin: "local", text: "[pane abc00001] " + request, workerPermission: "open",
  });
  if (mode === "prior send") initial.appendMessage(threadId, { role: "user", kind: "text", text: "Previous" });
  if (mode === "delivered") initial.markPaneNotesDelivered(id, threadId, wait.id);
  const { store, task, post, plans, wakes, finish } = await interrupt(id, threadId);
  if (mode === "closed") store.appendMessage(threadId, {
    role: "bot", kind: "note", workerPermission: "closed", quiet: true,
    text: "[pane abc00001] PERMISSION CLOSED: The worker has moved on.",
  });
  if (mode !== "after load") await post({ messageId: other.id }, "activeBranch");
  const stopped = await finish();
  if (mode === "after load") await post({ messageId: other.id }, "activeBranch");
  expect(wakes()).toEqual([]);
  expect(planPaneDelivery(store.activePath(threadId), new Set(), task, 8192).notes).toEqual([]);
  await post({ messageId: stopped }, "activeBranch");
  const pending = mode === "during load" || mode === "after load";
  expect(new Store(select).taskByThread(id, threadId)?.paneNotesPendingIds).toEqual(pending ? [wait.id] : undefined);
  expect(wakes()).toHaveLength(pending ? 1 : 0);
  await post({ text: "Back" });
  const plan = plans[0]!;
  expect(plan.notes.filter(note => note.includes(request))).toHaveLength(pending ? 1 : 0);
  const deliveries = new PaneDeliveries(store);
  await deliveries.dispatch(id, threadId, plan.ids, async () => ({ turnId: "accepted" }));
  deliveries.complete(threadId, "accepted", true);
  expect(paneNoteWaiting(store, id, threadId)).toBe(false);
  await post({ text: "Next" });
  expect(plans[1]?.notes).toEqual([]);
});

it.each(["ordinary", "mixed", "closed", "switched", "already delivered"])("keeps a pending completion through Stop and restart (%s)", async (mode) => {
  const { initial, id, threadId, other } = branches();
  const report = initial.appendMessage(threadId, {
    role: "bot", kind: "note", origin: "local", text: "[pane abc00002] DONE check branch=x sha=y dirty=no\nCompleted checks",
  });
  const wait = mode === "mixed" || mode === "closed" ? initial.appendMessage(threadId, {
    role: "bot", kind: "note", origin: "local", text: "[pane abc00001] " + request, workerPermission: "open",
  }) : undefined;
  if (mode === "already delivered") initial.markPaneNotesDelivered(id, threadId, report.id);
  const chat = await interrupt(id, threadId);
  const close = mode === "closed" ? chat.store.appendMessage(threadId, {
    role: "bot", kind: "note", workerPermission: "closed", quiet: true,
    text: "[pane abc00001] PERMISSION CLOSED: The worker has moved on.",
  }) : undefined;
  if (mode === "switched") await chat.post({ messageId: other.id }, "activeBranch");
  const stopped = await chat.finish();
  const { store, task, plans, post, wakes, gate } = openChat(id, threadId);
  gate.resolve();
  if (mode === "switched") {
    expect(wakes()).toEqual([]);
    expect(paneNoteWaiting(store, id, threadId)).toBe(false);
    expect(planPaneDelivery(store.activePath(threadId), new Set(), task, 8192).ids).toEqual([]);
    await post({ messageId: stopped }, "activeBranch");
  }
  const pending = mode !== "already delivered";
  const ids = pending ? [report.id] : [];
  if (mode === "mixed") ids.push(wait!.id);
  expect(task.paneNotesPendingIds ?? []).toEqual(ids);
  expect(wakes()).toHaveLength(pending ? 1 : 0);
  expect(paneNoteWaiting(store, id, threadId)).toBe(pending);
  await post({ text: "Back" });
  const plan = plans[0]!;
  const prompt = [...plan.notes, "Current message:", "Back"].join("\n\n");
  const sent = finalPaneDelivery(plan, { text: prompt, prompt, window: 8192, system: "", systemUpdate: "" });
  expect(sent.text.match(/Completed checks/g) ?? []).toHaveLength(pending ? 1 : 0);
  expect(sent.text.includes(request)).toBe(mode === "mixed");
  expect(sent.ids).toEqual(close ? [...ids, close.id] : ids);
  const deliveries = new PaneDeliveries(store);
  await deliveries.dispatch(id, threadId, sent.ids, async () => ({ turnId: "accepted" }));
  deliveries.complete(threadId, "accepted", true);
  expect(wakes()).toEqual([]);
  expect(new Store(select).taskByThread(id, threadId)?.paneNotesPendingIds).toBeUndefined();
  await post({ text: "Next" });
  expect(plans[1]?.ids).toEqual([]);
});
