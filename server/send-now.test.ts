import { chmodSync, readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createBotChatRoutes } from "./bot-chat-routes.ts";
import * as atomic from "./atomic.ts";
import { acceptedSendMatch, parsePasted, parseSendId, SendSequencer, sendFingerprint } from "./send-idempotency.ts";
import { createCardAnswers } from "./live-sync/card-claims.ts";
import { steersSend } from "./send-deliver.ts";
import { mentionPlaces, placedMentions } from "../shared/mention-picks.ts";
import { askStates, isAskUserCard, shownAnswer } from "../shared/open-question.ts";
import { askCard, askUserCardPatchSchema, cardIdSchema, cardPrompt, choiceLabel, settledAsk } from "./ask-user.ts";
import { onceStored, sendPostReceipt, startedTurn } from "./send-receipt.ts";
import { parseCallTag } from "./live-call.ts";
import { applyPendingModel, modelPickPatch, switchHeld } from "./pending-model.ts";
import { askStopped, quickAskRecovery, requeueDroppedCall, routesAck, routesQuick } from "./quick-ask.ts";
import { isOrder } from "./quick-route.ts";
import { coldLoad, coldLoading, coldNewestStamp, sentRow } from "./cold-thread.ts";
import { hasPeerWatch, watchPeerTurn } from "./peer-takeover.ts";
import { answering } from "./owed-reply.ts";
import { isSpokenRequest } from "./voice-outcome.ts";
import { _resetPeerUserReplies, beginPeerUserReply, drainPeerUserReplies, foldPeerQueuedSends, peerUserRuntime, persistPeerUserReply, settlePeerUserReplies } from "./peer-user-reply.ts";
import { newId, type ProviderInstance, type RuntimeEvent } from "./contracts.ts";
import { CodexDriver } from "./drivers/codex.ts";
import { recordEvents } from "./testing/events.ts";
import { deferred } from "./testing/fragile.ts";
import { sliceBetween } from "./testing/source-slice.ts";
import { rideAlong } from "./reaction-note.ts";
import * as queue from "./steer-queue.ts";
import { stoppedReplies } from "./stopped-reply.ts";
import { syncHold } from "./sync-hold.ts";
import { type BotRecord, type Message, Store } from "./store.ts";
import { turnRegistry } from "./turn-registry.ts";
import { sendClock } from "../shared/send-clock.ts";
import { isStartLine, startOrder, startQuestion } from "./start-lines.ts";
import { layUniverse } from "./universe.ts";
import { ensureWorkspace, supportsWorkspaceFiles } from "./workspace.ts";
import { appMakerId, makeLine, typedPick } from "../shared/app-maker.ts";
import { createQueuePressure, QUEUE_PRESSURE_NOTE } from "./queue-pressure.ts";
import { serverClockCap, serverSendClock } from "./send-clock.ts";

// a Windows checkout has CRLF, and the end marker spans two lines
const source = readFileSync(new URL("./bot-chat-routes.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const send = source.indexOf("    send: async (");
const start = source.indexOf("\n", send) + 1;
const tail = "        return json(res, 202, receipt);\n      });";
const end = source.indexOf(tail, start) + tail.length;
const busyStart = source.indexOf("  const deliverBusy = async (");
const busyEnd = source.indexOf("  const startQuick = ", busyStart);
if (send < 0 || start < send || end - tail.length <= start || busyStart < 0 || busyEnd <= busyStart) throw new Error("Missing send route");
const busy = source.slice(busyStart, busyEnd);
const receipt = sliceBetween(source, "function sendReceipt(", "\n\n", "server/bot-chat-routes.ts");
// a helper the route takes and no test supplies is undefined, as for a server without it
const helpers = Object.fromEntries([...sliceBetween(source, "  const {\n    cfg,", "  } = deps;", "server/bot-chat-routes.ts").matchAll(/^    (\w+)/gm)].map((match) => [match[1], undefined]));
const route = ts.transpileModule(receipt + busy + source.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
// Run only the POST body; importing the server would boot its listeners.
const runPost = new Function("scope", `return (async () => { with (scope) { ${route} } })();`) as (scope: object) => Promise<{ status: number; body: any }>;
const deliverIn = new Function("scope", `with (scope) { ${ts.transpileModule(busy, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText} return deliverBusy; }`) as (scope: object) => (...args: unknown[]) => Promise<unknown>;

afterEach(() => { queue._resetSteerQueue(); _resetPeerUserReplies(); vi.restoreAllMocks(); });

function harness(steer = vi.fn(async (..._args: unknown[]) => true), queueing = true, extra: Record<string, unknown> = {}) {
  const bot = { id: "bot", threadId: "thread", busy: true, modelSelection: { instanceId: "fake", model: "fake" } } as BotRecord;
  const messages: Message[] = [];
  const appendMessage = (_thread: string, message: Omit<Message, "id" | "at">) => {
    const saved = { ...message, id: `m${messages.length}`, at: messages.length };
    messages.push(saved);
    return saved;
  };
  const store = { bot: () => bot, followedThread: (_bot: BotRecord, id: string) => id, taskByThread: () => ({ threadId: bot.threadId, title: "", createdAt: 0, resumeCursors: {} }), loaded: () => true, messagesFor: () => messages, row: (_thread: string, id: string) => messages.find((message) => message.id === id), rowsFrom: () => messages, newestStamp: () => sendClock(messages, 0) - 1, activePath: () => messages, activePathBack: () => [...messages].reverse(), activeLeaf: () => null, openCards: () => [], appendMessage, patchMessage: vi.fn() };
  const startTurn = vi.fn(async (_bot: string, text: string, opts: { sendId?: string; replyTo?: Message }) => {
    bot.busy = true;
    return startedTurn(appendMessage(bot.threadId, { role: "user", kind: "text", text, sendId: opts.sendId, replyToId: opts.replyTo?.id }));
  });
  const drainRun = vi.fn((_bot: string, _thread: string, _text: string) => { bot.busy = true; });
  const drain = (): void => queue.drainSteeredMessages(store, drainRun, scope.botHasActiveTurn);
  const noop = () => {};
  const interruptTurn = vi.fn(async () => {});
  const busyResumeThreads = new Set<string>();
  const scope = {
    ...helpers, ...queue, mentionPlaces, placedMentions, isStartLine, startOrder, startQuestion, typedPick, askCard, isAskUserCard, shownAnswer, askUserCardPatchSchema, cardIdSchema, cardPrompt, choiceLabel, settledAsk, acceptedSendMatch, parsePasted, parseSendId, sendFingerprint, steersSend, switchHeld, newId, layUniverse, ensureWorkspace, supportsWorkspaceFiles, onceStored, sendPostReceipt, parseCallTag, serverClockCap, serverSendClock,
    store, startTurn, deps: { dispatchedAt: () => 1 }, latestStop: new WeakMap(), turn: { enter: noop, leave: noop }, sendSequencer: new SendSequencer(), cardAnswers: createCardAnswers(), preflights: new WeakSet(), landing: new Set<string>(), m: ["", bot.id], req: {}, res: {},
    readBody: async () => ({}), json: (_res: unknown, status: number, body: unknown) => ({ status, body }),
    noteTalked: noop, noteSendLocale: noop, threadSyncGate: { enabled: false }, pullSyncedThread: noop, quickAskRecovery, storedCard: async (_thread: string, id: string) => messages.find((message) => message.id === id), settledCard: async (_thread: string, id: string) => settledAsk(messages, id, messages), coldLoad, coldLoading, coldNewestStamp, sentRow,
    ensureChatLatency: noop, markChatLatency: noop, resolveReplyTarget: (_thread: string, id?: string) => messages.find((m) => m.id === id),
    botHasActiveTurn: () => false, registry: new Map([["fake", { adapter: { capabilities: { queueing }, steer, interruptTurn } }]]),
    instanceForBot: () => ({ adapter: { capabilities: { queueing }, steer, interruptTurn } }),
    beginPeerUserReply, answering, turnRegistry, cfg: {},
    isSpokenRequest,
    composeUserTurnPrompt: (text: string) => text, promptWithReply: (text: string) => text, closedAskNotes: () => [], ANSWER_NOW: "[answer]", takeLine: vi.fn(), withoutTaker: (message: unknown) => message, queuePressure: undefined, callLinesSinceLastUserTurn: () => [], callLinesTaken: noop,
    userTurnReactionKeys: () => [], rideAlong, hasPeerWatch, beginOwnerSteer: undefined, clearUnattended: noop,
    resumePaneWakes: noop, cancelUsageWait: noop, paneNoteTurnThreads: new Set(), busyResumeThreads, drainQueuedSends: drain, quick: undefined, nextOwnerOrder: undefined, onOwnerMessage: undefined, personJoined: undefined,
    ...extra,
  };
  const hold = (text: string) => {
    const sendId = `send-now-${text.padEnd(16, "0")}`;
    const held = queue.queueSteeredMessage(bot.id, bot.threadId, text, { sendId, after: true, selection: bot.modelSelection, interruptDispatch: scope.deps.dispatchedAt() });
    return { text, sendId, queueId: held.id, threadId: bot.threadId };
  };
  const post = (body: object) => runPost({ ...scope, readBody: async () => body });
  const deliver = (...args: unknown[]) => deliverIn(scope)(...args);
  return { bot, messages, store, steer, startTurn, drain, drainRun, hold, post, deliver, interruptTurn, busyResumeThreads };
}

describe("an idea picked while the bot works", () => {
  const offered = (options: string[], extra = {}) => {
    const h = harness(undefined, true, extra);
    h.store.appendMessage("thread", { role: "user", kind: "text", text: makeLine.en, sendId: appMakerId("scan-") });
    const ideas = h.store.appendMessage("thread", { role: "bot", kind: "options", card: { title: "Your bot has a question", subtitle: "Which one?", options, askUser: true, staysOpen: true } });
    return { ...h, pick: (text: string) => h.post({ text, cardId: ideas.id, sendId: "send-pick-idea-0001" }) };
  };

  it.each([["A universe", "Who should be a star in it?"], ["나만의 우주", "누구를 별로 띄울까요?"]])("shows %s at once, with its link and the question", async (label, asks) => {
    const h = offered([label, "Timer"]);
    expect((await h.pick(label)).body).toMatchObject({ ok: true, message: { text: label } });
    const [link, who] = h.messages.slice(-2);
    expect(link).toMatchObject({ role: "bot", text: expect.stringMatching(/universe-[0-9a-f]{8}\.html>\)$/) });
    expect(who!.card).toMatchObject({ subtitle: asks, options: [], askUser: true });
    expect([h.steer, h.startTurn].map((call) => call.mock.calls.length)).toEqual([0, 0]);
  });

  it.each(["A universe", "Timer"])("takes a label typed on a screen without the start card as the tap, once: %s", async (label) => {
    const h = offered(["A universe", "Timer"]);
    h.bot.busy = false;
    const ideas = h.messages.at(-1)!;
    await h.post({ text: label, sendId: "send-typed-idea-001" });
    if (label === "Timer") expect(h.startTurn).toHaveBeenCalledWith("bot", label, expect.objectContaining({ answersCard: ideas.id }));
    else expect(h.messages.at(-3)).toMatchObject({ text: label, answersCard: ideas.id });
  });

  it("takes it also after a question of their own", async () => {
    const h = offered(["A universe", "Timer"]);
    h.bot.busy = false;
    const ideas = h.messages.at(-1)!;
    h.store.appendMessage("thread", { role: "user", kind: "text", text: "What is a universe?" });
    await h.post({ text: "Timer", sendId: "send-typed-aside-01" });
    expect(h.startTurn).toHaveBeenCalledWith("bot", "Timer", expect.objectContaining({ answersCard: ideas.id }));
  });

  it.each([["other words", "Timers", {}], ["a quote", "Timer", { replyToId: "m0" }], ["a label typed once more", "Timer", {}]])("takes %s as a line of their own", async (what, text, extra) => {
    const h = offered(["A universe", "Timer"]);
    h.bot.busy = false;
    if (what.includes("once more")) h.store.appendMessage("thread", { role: "user", kind: "text", text });
    await h.post({ text, sendId: "send-typed-line-001", ...extra });
    expect(h.startTurn).toHaveBeenCalledWith("bot", text, expect.objectContaining({ answersCard: undefined }));
  });

  it("is idle after it only when nothing else runs", async () => {
    const h = offered(["A universe"]);
    expect((await h.pick("A universe")).body.idle).toBeUndefined();
    const free = offered(["A universe"]);
    free.bot.busy = false;
    expect((await free.pick("A universe")).body.idle).toBe(true);
    expect(free.startTurn).not.toHaveBeenCalled();
  });

  it("leaves the universe to a bot without a folder here", async () => {
    const h = offered(["A universe"], { instanceForBot: () => ({ driverKind: "boxAgent", adapter: { capabilities: { queueing: true } } }) });
    h.bot.busy = false;
    await h.pick("A universe");
    expect(h.startTurn).toHaveBeenCalledOnce();
  });

  it.each(["Pitch page: your coffee", "make me a pitch tuner"])("waits for a turn of its own, where the bot reads how it is built: %s", async (text) => {
    const h = offered(["Pitch page: your coffee", "Timer"]);
    expect((await h.pick(text)).body).toMatchObject({ ok: true, queued: true });
    expect(h.steer).not.toHaveBeenCalled();
  });
});

describe("queued send through the message POST", () => {
  it("delivers a held helper pick with the line on drain", async () => {
    const h = harness();
    const text = "@Sam Lee has it";
    await h.post({ text, sendId: "send-picked-peer-01", deliver: "after", mentionIds: ["sam"], mentionAt: [0] });
    h.bot.busy = false;
    h.drain();
    expect(h.messages[0]).toMatchObject({ text, peerPicks: [{ id: "sam", at: 0 }] });
  });

  it("delivers identical bytes for typed, pasted and mixed text across a retry", async () => {
    const text = "see 🗺️\n지도 한 장\r\nnext";
    for (const pasted of [undefined, [[0, text.length]], [[text.indexOf("지도"), text.indexOf("\r")]]]) {
      const h = harness();
      const body = { text, pasted, sendId: "send-paste-retry-0001" };
      await h.post(body);
      await h.post(body);
      expect(h.steer).toHaveBeenCalledTimes(1);
      expect(h.steer.mock.calls[0]).toContain(text);
      expect(h.messages[0]!.pasted).toEqual(pasted);
      expect(Buffer.from(h.messages[0]!.text!)).toEqual(Buffer.from(text));
    }
  });

  it("keeps the model at send time when a pick arrives during preparation", async () => {
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const h = harness(undefined, true, { threadSyncGate: { enabled: true }, syncHold: { until: () => undefined }, pullSyncedThread: () => wait });
    h.bot.busy = false;
    const queuedModel = h.bot.modelSelection;
    const send = h.post({ text: "first" });
    await Promise.resolve();
    h.bot.modelSelection = { ...queuedModel, model: "later" };
    release();
    await send;
    expect(h.startTurn.mock.calls[0]?.[2]).toMatchObject({ queuedModel });
  });
  it("persists a plain send's insertion point through its queue and drain", async () => {
    const h = harness(vi.fn(async () => false));
    const sendId = "send-now-anchor-00000";
    h.messages.push({ id: "peer", role: "bot", kind: "text", at: Date.now() + 300 });
    const receipt = await h.post({ text: "one", sendId, pasted: [[0, 3]], sendSeq: 1, sentAfterId: "peer", actedAt: sendClock(h.messages) });
    expect(receipt.body).toMatchObject({ queued: true, sentAfterId: "peer" });
    queue._resetSteerQueue();
    queue.initializeSteerQueue({ ...h.store, onChange: () => () => {} });
    expect(queue.waitingSends()[h.bot.threadId]?.[0]).toMatchObject({ sentAfterId: "peer" });
    h.bot.busy = false;
    h.drain();
    expect(h.messages.at(-1)).toMatchObject({ sendId, sentAfterId: "peer", pasted: [[0, 3]] });
  });
  it.each(["claude", "untold", "dropped"])("does not replay plain answers from a seven-message handoff (%s)", async mode => {
    const callbacks: Array<(taken: boolean) => void> = [];
    const steer = vi.fn(async (...args: unknown[]) => {
      callbacks.push(args[2] as (taken: boolean) => void);
      return true;
    });
    const adapter = { capabilities: { queueing: true, steerConsumed: mode !== "untold" }, steer };
    const h = harness(steer, true, { instanceForBot: () => ({ adapter }) });
    Object.assign(h.store, { addReactionsDelivered: vi.fn() });
    const end = watchPeerTurn(h.bot.threadId);
    const lines = ["Which monitor?", "Use the left one", "Go", "Check tests", "Check status", "Check docs", "Summarize"];
    try {
      for (const text of lines) await h.post({ text });
      expect(callbacks).toHaveLength(7);
      if (mode !== "untold") callbacks.forEach((ack, index) => ack(mode !== "dropped" || index !== 2));
      const tagged = steer.mock.calls.flatMap(([, prompt], index) => {
        if (index === 0 || index === 2) return [];
        const tag = (prompt as string).match(/<user\d+>/)![0];
        return [tag + "Confirmed " + index + tag.replace("<", "</")];
      });
      const reply = { provider: mode, eventId: "reply", createdAt: new Date().toISOString(), threadId: h.bot.threadId,
        type: "item.completed", itemType: "assistant_text",
        text: ["The left monitor.", ...(mode === "dropped" ? [] : ["Going ahead."]), ...tagged].join("\n") } as RuntimeEvent;
      peerUserRuntime(reply);
      persistPeerUserReply(h.store, reply);
      end();
      h.bot.busy = false;
      const follow = vi.fn(async (_bot: string, prompt: string) => prompt);
      for (let i = 0; i < 3; i++) {
        drainPeerUserReplies(h.store, follow, () => false);
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      expect(follow.mock.calls.map(([, prompt]) => prompt)).toEqual(mode === "dropped" ? ["Go"] : []);
      expect(h.messages.filter(row => row.role === "user").map(row => row.text)).toEqual(lines);
    } finally { end(); }
  });

  it.each([true, false])("does not retry an accepted steer with or without a tagged answer (marked: %s)", async (marked) => {
    const h = harness();
    const end = watchPeerTurn(h.bot.threadId);
    try {
      const receipt = await h.post({ text: "User question" });
      expect(receipt.body.message).toMatchObject({ role: "user", text: "User question", steered: true });
      expect(h.steer.mock.calls[0]![1]).toContain("one short line");
      const prompt = h.steer.mock.calls[0]![1] as string;
      const tag = prompt.match(/<user\d+>/)![0];
      const event = { provider: "claude", eventId: "reply", createdAt: new Date().toISOString(), threadId: h.bot.threadId, type: "item.completed", itemType: "assistant_text", text: marked ? `${tag}Short answer.${tag.replace("<", "</")}` : "Peer answer." } as RuntimeEvent;
      peerUserRuntime(event);
      persistPeerUserReply(h.store, event);
      expect(hasPeerWatch(h.bot.threadId)).toBe(true);
      settlePeerUserReplies(h.bot.threadId);
      h.bot.busy = false;
      const follow = vi.fn(async () => {});
      drainPeerUserReplies(h.store, follow, () => false);
      if (marked) {
        expect(h.messages.map((message) => message.text)).toEqual(["User question", "Short answer."]);
        expect(follow).not.toHaveBeenCalled();
      } else {
        expect(follow).not.toHaveBeenCalled();
        expect(h.messages.map((message) => message.text)).toEqual(["User question"]);
      }
    } finally { end(); }
  });

  it("gives a line typed during a report's read-only turn its own turn", async () => {
    const h = harness(undefined, true, { deps: { dispatchedAt: () => 1, reportTurnThreads: new Set(["thread"]) } });
    expect((await h.post({ text: "Fix it now" })).body).toMatchObject({ queued: true });
    expect(h.steer).not.toHaveBeenCalled();
    h.bot.busy = false;
    h.drain();
    expect(h.drainRun).toHaveBeenCalledOnce();
    expect(h.messages.map((message) => message.text)).toEqual(["Fix it now"]);
  });

  it("holds a peer-turn user send for an engine without mid-turn input", async () => {
    const h = harness(undefined, false);
    const end = watchPeerTurn(h.bot.threadId);
    try {
      expect((await h.post({ text: "User question" })).body).toMatchObject({ queued: true });
      expect(h.steer).not.toHaveBeenCalled();
      expect(h.messages).toEqual([]);
      h.bot.busy = false;
      h.drain();
      expect(h.drainRun).toHaveBeenCalledOnce();
      expect(h.messages.map((message) => message.text)).toEqual(["User question"]);
    } finally { end(); }
  });

  it.each([false, true])("steers the queue-pressure line once a turn, again after a dropped steer (engine tells: %s)", async (consumable) => {
    const taken = [true, false, true, true];
    const steer = vi.fn(async (...args: unknown[]) => {
      const ok = taken[steer.mock.calls.length - 1]!;
      // SAFETY: deliverBusy passes the engine's taken callback third.
      const consumed = args[2] as (taken: boolean) => void;
      if (consumable) consumed(ok);
      return consumable || ok;
    });
    const adapter = { capabilities: { queueing: true, steerConsumed: consumable }, steer, interruptTurn: vi.fn() };
    let rows: Message[] = [];
    const queuePressure = createQueuePressure({
      turn: () => ({ turnId: "t1", botId: "bot", helperHint: true }),
      startedAt: () => -1,
      room: () => false,
      workerReady: () => true,
      livePanes: async () => 0,
      messages: () => rows,
      waiting: (threadId) => queue.waitingSends()[threadId] ?? [],
      now: () => 0,
    });
    const h = harness(steer, true, { queuePressure, instanceForBot: () => ({ adapter }) });
    rows = h.messages;
    for (const text of ["replace the logo", "move the avatar", "swap the icons", "and the banner"]) await h.post({ text });
    const prompts = steer.mock.calls.map((call) => call[1]);
    expect(prompts).toEqual(["replace the logo", `${QUEUE_PRESSURE_NOTE}\n\nmove the avatar`, `${QUEUE_PRESSURE_NOTE}\n\nswap the icons`, "and the banner"]);
  });

  it("queues a line for the new model when a switch is held while the pressure note is written", async () => {
    const settle = vi.fn();
    let bot!: BotRecord;
    const queuePressure = { note: async () => { bot.pendingModelSelection = { instanceId: "other", model: "other" }; return { text: "[pressure]", settle }; } };
    const h = harness(undefined, true, { queuePressure });
    bot = h.bot;
    expect((await h.post({ text: "swap the logo" })).body).toMatchObject({ queued: true });
    expect(h.steer).not.toHaveBeenCalled();
    expect(settle).toHaveBeenCalledWith(false);
    expect(queue.waitingSends()[bot.threadId]?.map((item) => item.text)).toEqual(["swap the logo"]);
  });

  it("counts a quick ask handed to the bot as it arrives", async () => {
    let rows: Message[] = [];
    const queuePressure = createQueuePressure({
      turn: () => ({ turnId: "t1", botId: "bot", helperHint: true }),
      startedAt: () => -1,
      room: () => false,
      workerReady: () => true,
      livePanes: async () => 0,
      messages: () => rows,
      waiting: () => [],
      now: () => 2,
    });
    const h = harness(undefined, true, { queuePressure, askStopped });
    rows = h.messages;
    const ask: Message = { id: "ask", role: "user", kind: "text", text: "fix the header too", at: 1, quick: { state: "asked" } };
    h.messages.push({ id: "order", role: "user", kind: "text", text: "swap the logo", at: 0, steered: true }, ask);
    const adapter = { capabilities: { queueing: true }, steer: h.steer, interruptTurn: h.interruptTurn };
    await h.deliver(h.bot, h.bot.threadId, ask.text, { instance: { adapter }, after: false, ask });
    expect(h.steer.mock.calls[0]![1]).toBe(`${QUEUE_PRESSURE_NOTE}\n\nfix the header too`);
  });

  it("uses the same live steer as Enter and consumes only the selected queue receipt", async () => {
    const h = harness();
    h.hold("first");
    const selected = h.hold("second");
    h.hold("third");
    const receipt = await h.post(selected);
    expect(h.steer).toHaveBeenCalledWith("thread", "second", expect.any(Function), { fromUser: true, peerTurn: false, typed: true, approval: "ask" });
    expect(receipt.body).toMatchObject({ steered: true, message: { sendId: selected.sendId, text: "second" } });
    h.bot.busy = false;
    h.drain();
    h.bot.busy = false;
    h.drain();
    expect(h.messages.map((m) => m.text)).toEqual(["second", "first", "third"]);
    expect(h.startTurn).not.toHaveBeenCalled();
  });

  it("keeps the time the user queued a send when Send now promotes it", async () => {
    const h = harness();
    const sendId = "send-now-acted000000000";
    const held = queue.queueSteeredMessage(h.bot.id, h.bot.threadId, "later", { sendId, after: true, interruptDispatch: 1, actedAt: 1_000 });
    const receipt = await h.post({ text: "later", sendId, queueId: held.id, threadId: h.bot.threadId, actedAt: 3_000 });
    expect(receipt.body).toMatchObject({ steered: true, message: { sendId, actedAt: 1_000 } });
  });

  it("keeps the original receipt and FIFO when the engine declines the steer", async () => {
    const h = harness(vi.fn(async () => false));
    const selected = h.hold("first");
    h.hold("second");
    expect((await h.post(selected)).body).toMatchObject({ queued: true, queueId: selected.queueId });
    expect(h.steer).toHaveBeenCalledTimes(1);
    expect(queue.takeQueuedSteers("bot", "thread", 0, false, h.bot.modelSelection).map((m) => m.text)).toEqual(["first"]);
  });

  it("interrupts only this chat when the engine declines an explicit promotion", async () => {
    const h = harness(vi.fn(async () => false));
    h.bot.activeThreadId = "room";
    await h.post(h.hold("later"));
    expect(h.interruptTurn).not.toHaveBeenCalled();
    h.bot.activeThreadId = h.bot.threadId;
    await h.post(h.hold("now"));
    expect(h.interruptTurn).toHaveBeenCalledOnce();
  });

  it("keeps the hold when the read callback reports a drop before steer returns", async () => {
    const h = harness(vi.fn(async (...args: unknown[]) => {
      (args[2] as (read: boolean) => void)(false);
      return true;
    }));
    const held = h.hold("next");
    expect((await h.post(held)).body).toMatchObject({ queued: true, queueId: held.queueId });
    expect(h.interruptTurn).toHaveBeenCalledOnce();
    h.bot.busy = false;
    h.drain();
    expect(h.messages.map(m => m.text)).toEqual(["next"]);
  });

  it("cancels a busy-provider wait so a queued message runs at once", async () => {
    const h = harness(vi.fn(async () => false));
    h.busyResumeThreads.add("thread");
    expect((await h.post({ text: "do this instead" })).body).toMatchObject({ queued: true });
    expect(h.interruptTurn).toHaveBeenCalledWith("thread");
  });

  it("leaves a running turn alone when a message queues", async () => {
    const h = harness(vi.fn(async () => false));
    expect((await h.post({ text: "after this" })).body).toMatchObject({ queued: true });
    expect(h.interruptTurn).not.toHaveBeenCalled();
  });

  it("coalesces simultaneous clicks and later retries onto the original send", async () => {
    const h = harness();
    const selected = h.hold("one");
    const receipts = await Promise.all([h.post(selected), h.post(selected)]);
    expect(receipts.map((r) => r.body.message?.sendId)).toEqual([selected.sendId, selected.sendId]);
    expect((await h.post(selected)).body.message?.sendId).toBe(selected.sendId);
    expect(h.steer).toHaveBeenCalledTimes(1);
    expect(h.messages).toHaveLength(1);
  });

  it("starts once if the turn ends during the awaited steer", async () => {
    let finish!: (taken: boolean) => void;
    const h = harness(vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; })));
    const selected = h.hold("race");
    const pending = h.post(selected);
    await vi.waitFor(() => expect(h.steer).toHaveBeenCalledTimes(1), { timeout: 500 });
    h.bot.busy = false;
    h.drain();
    expect(h.drainRun).not.toHaveBeenCalled();
    finish(false);
    const receipt = await pending;
    expect(receipt.body.message?.sendId).toBe(selected.sendId);
    h.drain();
    await h.post(selected);
    expect(h.startTurn).toHaveBeenCalledTimes(1);
    expect(h.messages).toHaveLength(1);
  });

  it("never drains a promotion the engine took before the chat write failed", async () => {
    const h = harness();
    const selected = h.hold("failure");
    const append = vi.spyOn(h.store, "appendMessage").mockImplementationOnce(() => { throw new Error("disk unavailable"); });
    await expect(h.post(selected)).rejects.toThrow("disk unavailable");
    append.mockRestore();
    h.bot.busy = false;
    h.drain();
    h.drain();
    expect(h.steer.mock.calls.length + h.drainRun.mock.calls.length).toBe(1);
    await h.post(selected);
    expect(h.startTurn).not.toHaveBeenCalled();
  });
});

describe("a line sent as the turn ends", () => {
  type Consumed = (taken: boolean) => void;
  function ending(extra: Record<string, unknown> = {}, consumable = true, account?: () => { id: string; generation: number }) {
    const finish = deferred<boolean>();
    const steer = vi.fn((..._args: unknown[]) => finish.promise);
    const adapter = { capabilities: { queueing: true, ...(consumable ? { steerConsumed: true } : {}) }, steer, interruptTurn: vi.fn(async () => {}) };
    const h = harness(steer as never, true, { instanceForBot: () => ({ adapter, instanceId: account?.().id, account: account?.() }), requeueDroppedCall, callLinesSinceLastUserTurn: () => [], ...extra });
    Object.assign(h.store, {
      addReactionsDelivered: vi.fn(),
      patchMessage: (_thread: string, id: string, patch: Partial<Message>) => Object.assign(h.messages.find((row) => row.id === id)!, patch),
    });
    const consumed = (taken: boolean) => (steer.mock.calls[0]![2] as Consumed)(taken);
    const steering = () => vi.waitFor(() => expect(steer).toHaveBeenCalledOnce());
    return { ...h, steer, finish, consumed, steering };
  }
  const line = { text: "one more thing", sendId: "send-turn-end-000001" };

  it.each([[true, true], [true, false], [false, true], [false, false]])("replays an unconfirmed handoff after reopening only if the engine reports reads (Send now: %s, reports: %s)", async (promote, reports) => {
    const h = ending({}, reports);
    const body = promote ? h.hold("uncertain") : line;
    void h.post(body);
    await h.steering();
    queue._resetSteerQueue();
    const reopened = harness();
    queue.initializeSteerQueue({ ...reopened.store, onChange: () => () => {} });
    reopened.bot.busy = false;
    reopened.drain();
    await reopened.post({ text: body.text, sendId: body.sendId });
    expect(reopened.drainRun).toHaveBeenCalledTimes(reports ? 1 : 0);
    expect(reopened.startTurn).not.toHaveBeenCalled();
    expect(reopened.messages.map(({ text, stopped }) => ({ text, stopped }))).toEqual([{ text: body.text, stopped: reports ? undefined : true }]);
  });

  it.each([true, false])("stays off the engine if the handoff cannot be saved (Send now: %s)", async (promote) => {
    const h = harness();
    const body = promote ? h.hold("earlier") : line;
    vi.spyOn(atomic, "writeFileAtomic").mockImplementationOnce(() => { throw new Error("disk full"); });
    await expect(h.post(body)).rejects.toThrow("disk full");
    expect(h.steer).not.toHaveBeenCalled();
    expect(queue._queuedCount(h.bot.threadId)).toBe(promote ? 1 : 0);
  });

  it("keeps the accepted send when saving the changed promotion fails", async () => {
    const h = harness(vi.fn(async () => false));
    const body = h.hold("earlier");
    const before = queue.waitingSends();
    const save = atomic.writeFileAtomic;
    vi.spyOn(atomic, "writeFileAtomic").mockImplementation((file, data, options) => {
      if (String(data).includes('"promoted":true')) throw new Error("disk full");
      save(file, data, options);
    });
    await expect(h.post(body)).rejects.toThrow("disk full");
    expect(queue.waitingSends()).toEqual(before);
  });

  it.each([true, false])("keeps an acknowledged line out of the engine after every chat write fails (Send now: %s)", async (promote) => {
    const h = ending();
    const body = promote ? h.hold("failure") : line;
    const append = vi.spyOn(h.store, "appendMessage").mockImplementation(() => { throw new Error("disk unavailable"); });
    const sent = h.post(body);
    await h.steering();
    h.consumed(true);
    h.finish.resolve(true);
    await expect(sent).rejects.toThrow("disk unavailable");
    append.mockRestore();
    h.bot.busy = false;
    h.drain();
    expect(h.messages.map(row => row.text)).toEqual([body.text]);
    await h.post(body);
    expect(h.steer.mock.calls.length + h.drainRun.mock.calls.length + h.startTurn.mock.calls.length).toBe(1);
    expect(h.messages.map(row => row.text)).toEqual([body.text]);
  });

  it.each([true, false])("reopens a line taken before its chat write exactly once (Send now: %s)", async (promote) => {
    const h = ending();
    const body = promote ? h.hold("taken") : line;
    const append = vi.spyOn(h.store, "appendMessage").mockImplementation(() => { throw new Error("disk unavailable"); });
    const sent = h.post(body);
    await h.steering();
    h.consumed(true);
    h.finish.resolve(true);
    await expect(sent).rejects.toThrow("disk unavailable");
    append.mockRestore();
    queue._resetSteerQueue();
    queue.initializeSteerQueue({ ...h.store, onChange: () => () => {} });
    h.bot.busy = false;
    h.drain();
    await h.post({ text: body.text, sendId: body.sendId });
    expect(h.steer.mock.calls.length + h.drainRun.mock.calls.length + h.startTurn.mock.calls.length).toBe(1);
    expect(h.messages.map(row => row.text)).toEqual([body.text]);
  });

  it.each(["restart", "same words", "live"])("keeps a promoted line on the corrected branch after the chat write fails (%s)", async mode => {
    const h = ending();
    const body = h.hold("changed");
    const older = h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: mode === "same words" ? body.text : "original", sendId: body.sendId });
    h.store.activePath = () => h.messages.filter(row => row !== older);
    const append = vi.spyOn(h.store, "appendMessage").mockImplementation(() => { throw new Error("disk full"); });
    const sent = h.post(body);
    await h.steering();
    h.consumed(true);
    h.finish.resolve(true);
    await expect(sent).rejects.toThrow("disk full");
    append.mockRestore();
    if (mode !== "live") {
      queue._resetSteerQueue();
      queue.initializeSteerQueue({ ...h.store, onChange: () => () => {} });
    }
    h.bot.busy = false;
    const result = await h.post(body);
    expect(result.body.message?.text).toBe(body.text);
    expect(result.body.message?.id).toBe(h.store.activePath()[0]?.id);
    expect(h.store.activePath().map(row => row.text)).toEqual([body.text]);
    expect(h.startTurn).not.toHaveBeenCalled();
  });

  it.each([true, false])("does not copy a recorded line to the next branch after failed cleanup (Send now: %s)", async promote => {
    const h = ending();
    const body = promote ? h.hold("previous") : line;
    const sent = h.post(body);
    await h.steering();
    const save = vi.spyOn(atomic, "writeFileAtomic").mockImplementation(() => { throw new Error("disk full"); });
    h.consumed(true);
    h.finish.resolve(true);
    await sent;
    save.mockRestore();
    h.store.activePath = () => [];
    queue._resetSteerQueue();
    queue.initializeSteerQueue({ ...h.store, onChange: () => () => {} });
    expect(h.messages.map(row => row.text)).toEqual([body.text]);
  });

  it.each([[true, true], [true, false], [false, true], [false, false]])("records one line after a late read notice (Send now: %s, taken: %s)", async (promote, taken) => {
    const h = ending();
    const body = promote ? h.hold("late") : line;
    const append = vi.spyOn(h.store, "appendMessage").mockImplementationOnce(() => { throw new Error("disk full"); });
    const sent = h.post(body);
    await h.steering();
    h.finish.resolve(true);
    await expect(sent).rejects.toThrow("disk full");
    append.mockRestore();
    if (taken) await h.post(body);
    h.consumed(taken);
    h.bot.busy = false;
    h.drain();
    await h.post(body);
    expect(h.drainRun).toHaveBeenCalledTimes(taken ? 0 : 1);
    expect(h.messages.map(row => row.text)).toEqual([body.text]);
    expect(h.startTurn).not.toHaveBeenCalled();
  });

  it.each([[true, true], [true, false], [false, true], [false, false]])("gives an accepted line to the engine once when it is sent again before the read (Send now: %s, read: %s)", async (promote, read) => {
    const h = ending();
    const body = promote ? h.hold("again") : line;
    const append = vi.spyOn(h.store, "appendMessage").mockImplementationOnce(() => { throw new Error("disk full"); });
    const sent = h.post(body);
    await h.steering();
    h.finish.resolve(true);
    await expect(sent).rejects.toThrow("disk full");
    append.mockRestore();
    expect((await h.post(body)).body).toMatchObject({ steered: true });
    h.consumed(read);
    for (let turn = 0; turn < 3; turn++) {
      h.bot.busy = false;
      h.drain();
    }
    expect(h.steer).toHaveBeenCalledOnce();
    expect(h.drainRun).toHaveBeenCalledTimes(read ? 0 : 1);
    expect(h.messages.map(row => row.text)).toEqual([body.text]);
  });

  it.each([true, false])("queues an accepted line once when its save failed and the engine drops it (Send now: %s)", async promote => {
    const h = ending();
    const body = promote ? h.hold("dropped") : line;
    const append = vi.spyOn(h.store, "appendMessage").mockImplementationOnce(() => { throw new Error("disk full"); });
    const sent = h.post(body);
    await h.steering();
    h.finish.resolve(true);
    await expect(sent).rejects.toThrow("disk full");
    append.mockRestore();
    h.consumed(false);
    expect(queue._queuedCount(h.bot.threadId)).toBe(1);
  });

  it.each([true, false])("sends an accepted line once after a restart when it was sent again before the read (Send now: %s)", async promote => {
    const h = ending();
    const body = promote ? h.hold("restart") : line;
    const append = vi.spyOn(h.store, "appendMessage").mockImplementationOnce(() => { throw new Error("disk full"); });
    const sent = h.post(body);
    await h.steering();
    h.finish.resolve(true);
    await expect(sent).rejects.toThrow("disk full");
    append.mockRestore();
    await h.post(body);
    queue._resetSteerQueue();
    queue.initializeSteerQueue({ ...h.store, onChange: () => () => {} });
    for (let turn = 0; turn < 2; turn++) {
      h.bot.busy = false;
      h.drain();
    }
    expect(h.drainRun).toHaveBeenCalledOnce();
    expect(h.messages.map(row => row.text)).toEqual([body.text]);
  });

  it.each([true, false])("gives the words back when an accepted line whose save failed is cancelled (Send now: %s)", async promote => {
    const h = ending();
    const body = promote ? h.hold("cancelled") : line;
    const append = vi.spyOn(h.store, "appendMessage").mockImplementationOnce(() => { throw new Error("disk full"); });
    const sent = h.post(body);
    await h.steering();
    h.finish.resolve(true);
    await expect(sent).rejects.toThrow("disk full");
    append.mockRestore();
    expect(queue.cancelSteeredMessage(h.bot.id, body.sendId, h.store)).toMatchObject({ cancelled: true, send: { text: body.text } });
    h.consumed(false);
    h.bot.busy = false;
    h.drain();
    expect(h.drainRun).not.toHaveBeenCalled();
  });

  it.each([true, false])("preserves an unread line even when the chat is still full at the drop (Send now: %s)", async promote => {
    const h = ending();
    const body = promote ? h.hold("unread") : line;
    const append = vi.spyOn(h.store, "appendMessage").mockImplementation(() => { throw new Error("disk full"); });
    const sent = h.post(body);
    await h.steering();
    h.finish.resolve(true);
    await expect(sent).rejects.toThrow("disk full");
    expect(() => h.consumed(false)).not.toThrow();
    append.mockRestore();
    h.bot.busy = false;
    h.drain();
    h.drain();
    await h.post(body);
    expect(h.drainRun).toHaveBeenCalledTimes(1);
    expect(h.messages.map(row => row.text)).toEqual([body.text]);
    expect(h.startTurn).not.toHaveBeenCalled();
  });

  it.each([true, false])("does not take back a line the engine read if its chat write failed (Send now: %s)", async promote => {
    const h = ending();
    const body = promote ? h.hold("taken") : line;
    const append = vi.spyOn(h.store, "appendMessage").mockImplementationOnce(() => { throw new Error("disk full"); });
    const sent = h.post(body);
    await h.steering();
    h.consumed(true);
    h.finish.resolve(true);
    await expect(sent).rejects.toThrow("disk full");
    append.mockRestore();
    expect(queue.cancelSteeredMessage(h.bot.id, body.sendId, h.store)).toMatchObject({ cancelled: false, running: true });
    queue._resetSteerQueue();
    queue.initializeSteerQueue({ ...h.store, onChange: () => () => {} });
    expect(h.messages.map(row => row.text)).toEqual([body.text]);
  });

  it("keeps a promoted send on the account that dropped it before acknowledgement", async () => {
    const first = { id: "red", generation: 7 };
    const h = ending({}, true, () => first);
    const sent = h.post(h.hold("private"));
    await h.steering();
    h.consumed(false);
    h.finish.resolve(true);
    await sent;
    h.bot.busy = false;
    h.drain();
    expect(h.drainRun.mock.calls[0]?.at(-1)).toEqual(first);
  });

  it.each([true, false])("keeps the original account when Main changes before a drop, late: %s", async (late) => {
    const first = { id: "red", generation: 7 };
    let main = first;
    const h = ending({}, true, () => main);
    const sent = h.post(line);
    await h.steering();
    main = { id: "blue", generation: 1 };
    if (!late) h.consumed(false);
    h.finish.resolve(true);
    await sent;
    if (late) h.consumed(false);
    h.bot.busy = false;
    h.drain();
    expect(h.drainRun.mock.calls[0]?.at(-1)).toEqual(first);
    expect(JSON.stringify(h.messages)).not.toContain('"red"');
  });

  it("stands once, before its answer, when the bot took it and finished first", async () => {
    const h = ending();
    const status = (sent: ReturnType<typeof h.post>) => sent.then((reply) => reply.status, (error) => error.status);
    const sent = status(h.post(line));
    await h.steering();
    h.consumed(true);
    h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: "done, both" });
    h.bot.busy = false;
    h.finish.resolve(true);
    const first = await sent;
    const again = await status(h.post(line));
    h.drain();
    expect({ first, again, toTheBot: h.steer.mock.calls.length + h.startTurn.mock.calls.length + h.drainRun.mock.calls.length, chat: h.messages.map((row) => row.text) })
      .toEqual({ first: 202, again: 202, toTheBot: 1, chat: [line.text, "done, both"] });
    expect(h.messages[0]).toMatchObject({ role: "user", sendId: line.sendId, steered: true });
  });

  it("goes out once as the next turn when the bot finished without it", async () => {
    const h = ending();
    const sent = h.post(line);
    await h.steering();
    h.consumed(false);
    h.bot.busy = false;
    h.finish.resolve(true);
    expect((await sent).status).toBe(202);
    await h.post(line);
    expect(h.startTurn).toHaveBeenCalledOnce();
    expect(h.steer).toHaveBeenCalledOnce();
    expect(h.messages.map((row) => row.text)).toEqual([line.text]);
    expect(h.messages[0]!.steered).toBeUndefined();
  });

  it("waits once in the queue when the bot dropped it and works on", async () => {
    const h = ending();
    const sent = h.post(line);
    await h.steering();
    h.consumed(false);
    h.finish.resolve(true);
    expect((await sent).body).toMatchObject({ queued: true });
    await h.post(line);
    h.bot.busy = false;
    h.drain();
    h.drain();
    expect(h.drainRun).toHaveBeenCalledOnce();
    expect(h.steer).toHaveBeenCalledOnce();
    expect(h.messages.map((row) => row.text)).toEqual([line.text]);
  });

  it.each(["dropped", "restarted", "restarted twice"])("goes before the lines put behind the reply when it was not read (%s)", async (how) => {
    const h = ending();
    for (const text of ["export", "archive"]) h.hold(text);
    h.finish.resolve(true);
    await h.post(line);
    await h.post({ text: "and this", sendId: "send-turn-end-000002" });
    if (how === "dropped") for (const call of h.steer.mock.calls) (call[2] as Consumed)(false);
    else for (let start = 0; start < (how === "restarted" ? 1 : 2); start++) {
      queue._resetSteerQueue();
      queue.initializeSteerQueue({ ...h.store, onChange: () => () => {} });
    }
    for (let turn = 0; turn < 5; turn++) {
      h.bot.busy = false;
      h.drain();
    }
    const order = [line.text, "and this", "export", "archive"];
    expect(h.drainRun.mock.calls.map((call) => call[2])).toEqual(order);
    expect(h.messages.map((row) => row.text)).toEqual(order);
  });

  it("keeps the order of the chat through a restart when Send now followed a typed line", async () => {
    const h = ending();
    const first = h.hold("export");
    h.finish.resolve(true);
    await h.post(line);
    await h.post(first);
    expect(h.messages.map((row) => row.text)).toEqual([line.text, "export"]);
    queue._resetSteerQueue();
    queue.initializeSteerQueue({ ...h.store, onChange: () => () => {} });
    for (let turn = 0; turn < 3; turn++) {
      h.bot.busy = false;
      h.drain();
    }
    expect(h.drainRun.mock.calls.map((call) => call[2])).toEqual([line.text, "export"]);
  });

  function reopen(h: ReturnType<typeof ending>) {
    queue._resetSteerQueue();
    queue.initializeSteerQueue({ ...h.store, findLastOnPath: (_thread, matches) => h.messages.findLast(matches), onChange: () => () => {} });
  }

  it("keeps two typed lines in order through a restart when only the second came back", async () => {
    const h = ending();
    h.finish.resolve(true);
    await h.post(line);
    await h.post({ text: "and this", sendId: "send-turn-end-000002" });
    (h.steer.mock.calls[1]![2] as Consumed)(false);
    reopen(h);
    for (let turn = 0; turn < 3; turn++) {
      h.bot.busy = false;
      h.drain();
    }
    expect(h.drainRun.mock.calls.map((call) => call[2])).toEqual([line.text, "and this"]);
  });

  it.each([[false, false], [false, true], [true, true]])("puts a line the engine declined before the ones put behind the reply (unread line above: %s, restarted: %s)", async (above, restarted) => {
    const h = ending();
    h.hold("export");
    h.finish.resolve(true);
    if (above) await h.post(line);
    h.steer.mockResolvedValueOnce(false);
    expect((await h.post({ text: "and this", sendId: "send-turn-end-000002", sendSeq: 3 })).body.queued).toBe(true);
    if (restarted) reopen(h);
    for (let turn = 0; turn < 4; turn++) {
      h.bot.busy = false;
      h.drain();
    }
    expect(h.drainRun.mock.calls.map((call) => call[2])).toEqual([...(above ? [line.text] : []), "and this", "export"]);
  });

  it("takes the unread line above along when Send now is pressed on one behind the reply", async () => {
    const h = ending();
    const first = h.hold("export");
    h.hold("archive");
    h.finish.resolve(true);
    await h.post(line);
    h.consumed(false);
    h.steer.mockResolvedValueOnce(false);
    await h.post(first);
    expect(queue.foldQueuedSends(h.store, h.bot.id, h.bot.threadId, 0, undefined, true)).toEqual([line.text, "export"]);
  });

  it.each([true, false])("keeps its row when the bot tells only after the turn is over, taken: %s", async (taken) => {
    const h = ending({ promptWithReply: (text: string, quoted?: Message) => (quoted ? `re ${quoted.text}: ${text}` : text) });
    h.messages.push({ id: "quoted", role: "bot", kind: "text", text: "earlier", at: 0 });
    const sent = h.post({ ...line, replyToId: "quoted" });
    await h.steering();
    h.bot.busy = false;
    h.finish.resolve(true);
    const { status, body } = await sent;
    expect(status).toBe(202);
    h.consumed(taken);
    h.drain();
    await h.post({ ...line, replyToId: "quoted" });
    expect(h.steer).toHaveBeenCalledOnce();
    expect(h.messages.filter((row) => row.role === "user").map((row) => row.id)).toEqual([body.message.id]);
    if (taken) expect(h.drainRun).not.toHaveBeenCalled();
    else expect(h.drainRun).toHaveBeenCalledExactlyOnceWith(h.bot.id, h.bot.threadId, `re earlier: ${line.text}`, expect.objectContaining({ id: body.message.id }), [body.message.id]);
  });

  it.each([true, false])("keeps a late acknowledgment after Stop out of a second turn (Send now: %s)", async promote => {
    const latestStop = new WeakMap();
    const h = ending({ latestStop });
    const body = promote ? h.hold("late") : line;
    const sent = h.post(body);
    await h.steering();
    latestStop.set(h.bot, {});
    const returned = queue.cancelQueuedSends(h.bot.id, h.bot.threadId, h.store);
    h.bot.busy = false;
    h.consumed(true);
    h.finish.resolve(true);
    expect((await sent).body).toMatchObject({ cancelled: true });
    queue._resetSteerQueue();
    queue.initializeSteerQueue({ ...h.store, onChange: () => () => {} });
    await h.post({ text: body.text, sendId: body.sendId });
    expect(h.startTurn).not.toHaveBeenCalled();
    expect(returned.map(send => send.text)).toEqual([body.text]);
  });

  it("stays unsent when a Stop comes before the bot drops it", async () => {
    const latestStop = new WeakMap();
    const h = ending({ latestStop });
    const sent = h.post(line);
    await h.steering();
    h.finish.resolve(true);
    expect((await sent).body).toMatchObject({ steered: true });
    latestStop.set(h.bot, {});
    h.consumed(false);
    h.bot.busy = false;
    h.drain();
    expect(h.drainRun).not.toHaveBeenCalled();
    expect(h.messages.map((row) => row.text)).toEqual([line.text]);
  });

  it.each([["call order", "another chat"], ["call order", "this chat"], ["typed line", "another chat"], ["typed line", "this chat"]])("runs an unread %s once after Stop in %s only if that is not its own chat", async (kind, where) => {
    const latestStop = new WeakMap();
    const h = ending({ latestStop });
    const call = kind === "call order" ? { id: "c-0123456789ab", order: true } : undefined;
    const sent = h.post({ ...line, call });
    await h.steering();
    h.finish.resolve(true);
    const { body } = await sent;
    const stopped = where === "this chat" ? h.bot.threadId : "other";
    latestStop.set(h.bot, { stopped });
    queue.cancelQueuedSends(h.bot.id, stopped, h.store);
    h.consumed(false);
    for (let turn = 0; turn < 2; turn++) {
      h.bot.busy = false;
      h.drain();
    }
    expect(h.drainRun).toHaveBeenCalledTimes(where === "this chat" ? 0 : 1);
    expect(h.messages.map(({ id, text, call }) => ({ id, text, call }))).toEqual([{ id: body.message.id, text: line.text, call }]);
    expect(h.messages[0]!.stopped).toBe(where === "this chat" ? true : undefined);
  });

  it("goes nowhere when Stop comes while the turn's end is still being saved", async () => {
    const latestStop = new WeakMap();
    const h = ending({ latestStop });
    const sent = h.post(line);
    await h.steering();
    latestStop.set(h.bot, {});
    h.consumed(false);
    h.finish.resolve(true);
    expect((await sent).body).toMatchObject({ cancelled: true });
    h.bot.busy = false;
    h.drain();
    expect(h.startTurn.mock.calls.length + h.drainRun.mock.calls.length).toBe(0);
    expect(h.messages).toEqual([]);
  });

  it.each([true, false])("goes out once when Wink restarts at that moment and the line is sent again, taken: %s", async (taken) => {
    const before = ending();
    void before.post(line);
    await before.steering();
    if (taken) before.consumed(true);
    const after = ending();
    after.messages.push(...before.messages);
    after.bot.busy = false;
    expect((await after.post(line)).status).toBe(202);
    await after.post(line);
    expect(after.steer).not.toHaveBeenCalled();
    expect(after.startTurn).toHaveBeenCalledTimes(taken ? 0 : 1);
    expect(after.messages.map((row) => row.text)).toEqual([line.text]);
  });

  it("stands once for an engine that only says it took the line", async () => {
    const h = ending({}, false);
    const sent = h.post(line);
    await h.steering();
    h.bot.busy = false;
    h.finish.resolve(true);
    expect((await sent).body).toMatchObject({ steered: true });
    await h.post(line);
    h.drain();
    expect(h.steer).toHaveBeenCalledOnce();
    expect(h.startTurn).not.toHaveBeenCalled();
    expect(h.messages.map((row) => row.text)).toEqual([line.text]);
  });

  it("keeps the row of a line the bot took before a Stop or a task switch", async () => {
    for (const leave of ["stop", "switch"]) {
      const latestStop = new WeakMap();
      const h = ending({ latestStop });
      const sent = h.post(line);
      await h.steering();
      h.consumed(true);
      if (leave === "stop") latestStop.set(h.bot, {});
      else h.bot.threadId = "other";
      h.finish.resolve(true);
      expect((await sent).body).toMatchObject({ steered: true, threadId: "thread" });
      expect(h.messages).toHaveLength(1);
    }
  });

  it("keeps a line the bot took in the task the bot left just before", async () => {
    const h = ending();
    const sent = h.post(line);
    await h.steering();
    h.bot.threadId = "other";
    h.consumed(true);
    h.finish.resolve(true);
    expect((await sent).body).toMatchObject({ steered: true, threadId: "thread" });
    expect(h.messages.map((row) => row.text)).toEqual([line.text]);
  });
});

describe("Send now across model switches", () => {
  const claude = { instanceId: "claude", model: "opus" };
  const gemini = { instanceId: "gemini", model: "gemini-3-pro" };
  const other = { ...gemini, instanceId: "gemini-second" };

  function chat(extra?: Record<string, unknown>) {
    const h = harness(undefined, true, extra);
    const { bot, store, messages } = h;
    const send = async (text: string, selection: BotRecord["modelSelection"], after = false) => {
      bot.pendingModelSelection = selection;
      const line = { text, sendId: `send-switch-line-${text}` };
      const { body } = await h.post({ ...line, deliver: after ? "after" : undefined });
      expect(body).toMatchObject({ queued: true, queueId: expect.any(String) });
      return { ...line, queueId: body.queueId };
    };
    const drain = () => {
      bot.busy = false;
      applyPendingModel(bot);
      const prompts: string[] = [];
      queue.drainSteeredMessages(store, (id, thread, prompt, row) => {
        if (row?.turnModel) {
          bot.pendingModelSelection = bot.modelSelection;
          bot.modelSelection = row.turnModel;
        }
        bot.busy = true;
        const mark = queue.queueMark();
        const fold = () => queue.foldQueuedSends(store, id, thread, mark, undefined, true);
        prompts.push(prompt, ...fold(), ...fold());
      });
      return { selection: bot.modelSelection, prompts };
    };
    const finish = (expected: string[]) => {
      expect(drain().prompts).toEqual([]);
      expect(bot.busy).toBe(false);
      expect(queue.waitingSends()).toEqual({});
      expect(messages.map(row => row.text)).toEqual(expected);
    };
    return { ...h, send, drain, finish };
  }

  it.each([true, false])("keeps promoted Gemini out of Claude's prompt, later hold=%s", async later => {
    const h = chat();
    await h.send("Claude", claude);
    const target = await h.send("Gemini", gemini);
    if (later) await h.send("Later", gemini, true);
    expect((await h.post(target)).body).toMatchObject({ queued: true, queueId: target.queueId });
    expect(h.interruptTurn).not.toHaveBeenCalled();
    expect(h.drain()).toEqual({ selection: claude, prompts: ["Claude"] });
    expect(queue.waitingSends().thread.map(row => row.text)).toEqual(later ? ["Gemini", "Later"] : ["Gemini"]);
    expect(h.drain()).toEqual({ selection: gemini, prompts: ["Gemini"] });
    if (later) expect(h.drain().prompts).toEqual(["Later"]);
    expect((await h.post(target)).body.message).toMatchObject(target);
    h.finish(later ? ["Claude", "Gemini", "Later"] : ["Claude", "Gemini"]);
  });

  it.each([other, { ...gemini, model: "gemini-3-flash" }])("keeps the chosen model between two other picks through a promotion retry, first=%o", async first => {
    const h = chat();
    await h.send("First", first);
    const target = await h.send("Target", gemini);
    await h.send("Last", claude);
    await h.post(target);
    expect(h.drain()).toEqual({ selection: first, prompts: ["First"] });
    h.bot.pendingModelSelection = undefined;
    expect((await h.post(target)).body).toMatchObject({ queued: true, queueId: target.queueId });
    expect(h.steer).not.toHaveBeenCalled();
    expect(h.drain()).toEqual({ selection: gemini, prompts: ["Target"] });
    expect(h.drain()).toEqual({ selection: claude, prompts: ["Last"] });
    h.finish(["First", "Target", "Last"]);
  });

  it("keeps the earlier switch first when Send now arrives between turns", async () => {
    const h = chat();
    await h.send("First", claude);
    const target = await h.send("Target", gemini);
    h.bot.busy = false;
    applyPendingModel(h.bot);
    expect((await h.post(target)).body).toMatchObject({ queued: true, queueId: target.queueId });
    expect(h.startTurn).not.toHaveBeenCalled();
    expect(h.messages).toMatchObject([{ text: "First", turnModel: claude }]);
    expect(h.drain()).toEqual({ selection: gemini, prompts: ["Target"] });
    h.finish(["First", "Target"]);
  });

  it("cancels only the promoted switch and ignores its retry", async () => {
    const h = chat();
    await h.send("First", claude);
    const target = await h.send("Target", gemini);
    await h.post(target);
    await h.send("Last", other);
    expect(queue.cancelSteeredMessage(h.bot.id, target.queueId).cancelled).toBe(true);
    expect((await h.post(target)).body).toMatchObject({ cancelled: true });
    expect(h.drain()).toEqual({ selection: claude, prompts: ["First"] });
    expect(h.drain()).toEqual({ selection: other, prompts: ["Last"] });
    h.finish(["First", "Last"]);
  });

  it.each([true, false])("keeps a switch arriving during preparation out of both folds, steering=%s", async steering => {
    const h = chat();
    const mark = queue.queueMark();
    const target = await h.send("Target", gemini);
    await h.post(target);
    h.bot.pendingModelSelection = other;
    const fold = () => queue.foldQueuedSends(h.store, h.bot.id, h.bot.threadId, mark, undefined, steering);
    expect(fold()).toEqual([]);
    expect(fold()).toEqual([]);
    expect(h.drain()).toEqual({ selection: gemini, prompts: ["Target"] });
    h.finish(["Target"]);
  });

  it("keeps a return to the active model behind a promoted switch", async () => {
    const h = chat();
    const running = h.bot.modelSelection;
    const target = await h.send("Target", gemini);
    await h.post(target);
    h.bot.pendingModelSelection = undefined;
    expect((await h.post(target)).body).toMatchObject({ queued: true, queueId: target.queueId });
    await h.send("Return", running);
    expect(h.steer).not.toHaveBeenCalled();
    expect(h.drain()).toEqual({ selection: gemini, prompts: ["Target"] });
    expect(h.drain()).toEqual({ selection: running, prompts: ["Return"] });
    h.finish(["Target", "Return"]);
  });

  it("folds a matching prefix only through its promotion before another promoted model", async () => {
    const h = chat();
    await h.send("First", claude);
    await h.send("Second", claude, true);
    const third = await h.send("Third", claude);
    await h.post(third);
    const fourth = await h.send("Fourth", gemini);
    await h.post(fourth);
    await h.send("Last", gemini, true);
    expect(h.drain()).toEqual({ selection: claude, prompts: ["First", "Second", "Third"] });
    expect(h.drain()).toEqual({ selection: gemini, prompts: ["Fourth"] });
    expect(h.drain().prompts).toEqual(["Last"]);
    h.finish(["First", "Second", "Third", "Fourth", "Last"]);
  });

  it.each([true, false])("gives the new model every line typed during the switch in its first turn, reload=%s", async reload => {
    const h = chat();
    for (const text of ["One", "Two", "Three"]) await h.send(text, claude);
    expect(queue.waitingSends().thread).toMatchObject([{ waited: true }, { waited: true }, { waited: true }]);
    if (reload) {
      queue._resetSteerQueue();
      queue.initializeSteerQueue({ ...h.store, onChange: () => () => {} });
    }
    expect(h.drain()).toEqual({ selection: claude, prompts: ["One", "Two", "Three"] });
    expect((await h.post({ text: "Four" })).body).toMatchObject({ steered: true });
    h.finish(["One", "Two", "Three", "Four"]);
  });

  it("gives Claude every line typed while Gemini works, and Gemini one line a turn", async () => {
    const capabilities = { queueing: true, interruptOnSend: false };
    const h = chat({
      instanceForBot: () => ({ adapter: { capabilities, steer: vi.fn(async () => true) } }),
      deps: { dispatchedAt: () => 1, registry: new Map([["gemini", { adapter: { capabilities: { interruptOnSend: true } } }]]) },
    });
    for (const text of ["One", "Two"]) await h.send(text, gemini);
    expect(h.drain()).toEqual({ selection: gemini, prompts: ["One"] });
    expect(h.drain().prompts).toEqual(["Two"]);
    Object.assign(capabilities, { queueing: false, interruptOnSend: true });
    for (const text of ["Three", "Four"]) await h.send(text, claude);
    expect(h.drain()).toEqual({ selection: claude, prompts: ["Three", "Four"] });
    h.finish(["One", "Two", "Three", "Four"]);
  });

  it("keeps a send-after typed during the switch out of the first turn, and later lines behind the one it holds", async () => {
    const h = chat();
    await h.send("One", claude);
    await h.send("After", claude, true);
    await h.send("Two", claude);
    expect(h.drain()).toEqual({ selection: claude, prompts: ["One"] });
    await h.send("Three", claude);
    expect(h.steer).not.toHaveBeenCalled();
    expect(h.drain().prompts).toEqual(["After", "Two", "Three"]);
    h.finish(["One", "After", "Two", "Three"]);
  });

  it("lets a plain line join the new model's turn while only a send-after waits", async () => {
    const h = chat();
    await h.send("One", claude);
    await h.send("After", claude, true);
    expect(h.drain()).toEqual({ selection: claude, prompts: ["One"] });
    expect((await h.post({ text: "Two" })).body).toMatchObject({ steered: true });
    expect(h.drain().prompts).toEqual(["After"]);
    h.finish(["One", "Two", "After"]);
  });

  it("gives a request said during the switch its own turn", async () => {
    const h = chat();
    await h.send("One", claude);
    await h.post({ text: "Said", sendId: "openai-switch-said-0001", call: { id: "c-0123456789ab", order: true } });
    expect(h.drain()).toEqual({ selection: claude, prompts: ["One"] });
    expect(h.drain().prompts).toEqual(["Said"]);
    h.finish(["One", "Said"]);
  });

  it("sends the new model edited words and leaves out a line taken back during the switch", async () => {
    const h = chat();
    await h.send("One", claude);
    const edited = await h.send("Two", claude);
    const gone = await h.send("Three", claude);
    expect(queue.rewordQueuedSend({ ...h.store, patchTogether: vi.fn() }, "bot", "thread", edited.queueId, "Second", undefined, () => "Second")).toBe(true);
    expect(queue.cancelSteeredMessage("bot", gone.queueId).cancelled).toBe(true);
    expect(h.drain()).toEqual({ selection: claude, prompts: ["One", "Second"] });
    h.finish(["One", "Second"]);
  });

  it("hands every line typed during the switch back on Stop", async () => {
    const h = chat();
    for (const text of ["One", "Two", "Three"]) await h.send(text, claude);
    expect(queue.cancelQueuedSends("bot", "thread").map(line => line.text)).toEqual(["One", "Two", "Three"]);
    h.finish([]);
  });

  it("leaves a sync hold ahead of the promotion and drains after cancellation", async () => {
    const h = chat();
    await h.send("First", claude);
    const held = queue.queueSteeredMessage("bot", "thread", "Sync", { syncUntil: Date.now() + 10_000 });
    const target = await h.send("Target", gemini);
    await h.post(target);
    expect(h.drain().prompts).toEqual(["First"]);
    expect(h.drain().prompts).toEqual([]);
    expect(queue.cancelSteeredMessage("bot", held.id).cancelled).toBe(true);
    expect(h.drain()).toEqual({ selection: gemini, prompts: ["Target"] });
    h.finish(["First", "Target"]);
  });

  it("starts an idle sync promotion with its saved selection after a new pick", async () => {
    const h = chat();
    const line = { text: "Held", sendId: "send-switch-sync-001" };
    const { id } = queue.queueSteeredMessage("bot", "thread", line.text, {
      sendId: line.sendId, selection: gemini, syncUntil: Date.now() + 10_000,
    });
    h.bot.modelSelection = other;
    h.bot.busy = false;
    await h.post({ ...line, queueId: id });
    expect(h.startTurn.mock.calls[0]?.[2]).toMatchObject({ queuedModel: gemini });
    h.finish(["Held"]);
  });
});

describe.each([["gemini", "antigravityAgent", "gemini-3-pro"], ["muse", "museAgent", "muse-spark-1.3"]])("%s pending POST", (instanceId, provider, model) => {
  function working() {
    let dispatch = 1;
    let claiming = false;
    const interruptTurn = vi.fn(async () => {});
    const adapter = { provider, capabilities: { queueing: false, interruptOnSend: true }, interruptTurn };
    const steer = vi.fn(async () => true);
    const claude = { provider: "claude", capabilities: { queueing: true }, steer, interruptTurn };
    const instanceForBot = (bot: BotRecord) => ({ adapter: bot.modelSelection.instanceId === "claude" ? claude : adapter });
    const h = harness(steer, false, { instanceForBot, botHasActiveTurn: () => claiming, deps: { dispatchedAt: () => dispatch, dispatchKey: () => String(dispatch) } });
    h.bot.modelSelection = { instanceId, model };
    const enqueue = async (text: string) => {
      const line = { text, sendId: `send-now-queued-${text.replaceAll(" ", "-")}` };
      const { body } = await h.post({ ...line, deliver: "after" });
      return { ...line, queueId: body.queueId };
    };
    const prepare = () => { claiming = true; h.bot.busy = false; };
    const advance = () => { claiming = false; h.bot.busy = true; dispatch++; };
    return { ...h, enqueue, interruptTurn, prepare, advance };
  }

  it.each([undefined, "after"])("queues twice and interrupts only on promotion of the second line, deliver=%s", async deliver => {
    const h = working();
    const { interruptTurn } = h;
    const earlier = { text: "A", sendId: "send-now-earlier-001", deliver };
    const line = { text: "B", sendId: "send-now-follow-001" };
    await h.post(earlier);
    expect(interruptTurn).not.toHaveBeenCalled();
    const { body } = await h.post({ ...line, deliver });
    expect(body).toMatchObject({ queued: true, queueId: expect.any(String), waited: true });
    expect((await h.post(line)).body).toMatchObject({ queued: true, queueId: body.queueId });
    expect(queue.waitingSends().thread.map(row => row.text)).toEqual(["A", "B"]);
    expect(interruptTurn).not.toHaveBeenCalled();
    const request = { ...line, queueId: body.queueId };
    const clicks = await Promise.all([h.post(request), h.post(request)]);
    for (const click of clicks) expect(click.body).toMatchObject({ queued: true, queueId: body.queueId });
    expect(interruptTurn).toHaveBeenCalledExactlyOnceWith("thread", undefined, "sendNow");
    h.bot.busy = false;
    h.drain();
    h.advance();
    expect(h.messages.map(row => row.text)).toEqual(["A"]);
    expect((await h.post(request)).body).toMatchObject({ queued: true, queueId: body.queueId });
    expect(interruptTurn).toHaveBeenCalledOnce();
    h.bot.busy = false;
    h.drain();
    expect((await h.post(request)).body.message).toMatchObject(request);
    expect(interruptTurn).toHaveBeenCalledOnce();
    expect(h.messages.map(row => row.text)).toEqual(["A", "B"]);
    expect(queue.waitingSends()).toEqual({});
    h.bot.busy = false;
    h.drain();
    expect(h.drainRun).toHaveBeenCalledTimes(2);
    expect(h.bot.busy).toBe(false);
  });

  it.each(["same model", "switch", "switch during preparation"])("keeps a delayed promotion and its retry off the next turn (%s)", async mode => {
    const claiming = mode === "switch during preparation";
    const h = working();
    if (mode !== "same model") h.bot.pendingModelSelection = { instanceId: "claude", model: "opus" };
    const first = await h.enqueue("first");
    const next = await h.enqueue("next");
    const body = deferred<typeof next>();
    const pending = h.post(body.promise);
    h.bot.busy = false;
    applyPendingModel(h.bot);
    h.drain();
    if (claiming) h.prepare();
    else h.advance();
    body.resolve(next);
    expect((await pending).body).toMatchObject({ queued: true, queueId: next.queueId });
    if (claiming) h.advance();
    expect((await h.post(next)).body).toMatchObject({ queued: true, queueId: next.queueId });
    expect(h.interruptTurn).not.toHaveBeenCalled();
    expect(h.steer).not.toHaveBeenCalled();
    expect(h.messages.map(row => row.queueId)).toEqual([first.queueId]);
    expect(queue.foldQueuedSends(h.store, "bot", "thread", queue.queueMark(), undefined, true)).toEqual([]);
    h.bot.busy = false;
    h.drain();
    expect((await h.post(next)).body.message).toMatchObject(next);
    expect(h.messages.map(row => row.text)).toEqual(["first", "next"]);
  });

  it("interrupts the new turn when the first click arrives during it", async () => {
    const h = working();
    await h.enqueue("first");
    const next = await h.enqueue("next");
    h.bot.busy = false;
    h.drain();
    h.advance();
    await h.post({ ...next, dispatchKey: "2" });
    expect(h.interruptTurn).toHaveBeenCalledExactlyOnceWith("thread", undefined, "sendNow");
    expect(queue.cancelSteeredMessage(h.bot.id, next.queueId).cancelled).toBe(true);
    expect((await h.post(next)).body.cancelled).toBe(true);
    expect(h.interruptTurn).toHaveBeenCalledOnce();
  });

  it("drains each line separately when queue pressure reaches a promoted line", async () => {
    const h = working();
    const lines = ["Check spelling", "Add a heading", "Review footnotes"];
    const held = [];
    for (const text of lines) held.push(await h.enqueue(text));
    await h.post(held[1]);
    expect(h.interruptTurn).toHaveBeenCalledOnce();
    const pressure = createQueuePressure({
      turn: () => undefined, startedAt: () => undefined, room: () => false, workerReady: () => true,
      livePanes: async () => 1, messages: () => h.messages, waiting: () => queue.waitingSends().thread ?? [],
    });
    const fold = vi.fn(() => queue.foldQueuedSends(h.store, "bot", "thread", queue.queueMark(), undefined, true).length);
    for (const line of held) {
      h.bot.busy = false;
      h.drain();
      h.advance();
      expect(h.messages.at(-1)).toMatchObject(line);
      expect(await pressure.drained("bot", "thread", fold)).toBe("");
    }
    expect(fold).toHaveBeenCalledTimes(2);
    expect(h.drainRun.mock.calls.map(call => call[2])).toEqual(lines);
    expect(h.messages.map(row => row.text)).toEqual(lines);
    expect(queue.waitingSends()).toEqual({});
  });

  it("keeps both sends out of preparation and leaves a provider retry running", async () => {
    const h = working();
    const mark = queue.queueMark();
    h.busyResumeThreads.add("thread");
    await h.post({ text: "First", deliver: "after" });
    await h.post({ text: "Second" });
    expect(h.interruptTurn).not.toHaveBeenCalled();
    expect(queue.foldQueuedSends(h.store, "bot", "thread", mark)).toEqual([]);
    expect(queue.waitingSends().thread.map(row => row.text)).toEqual(["First", "Second"]);
  });

  it.each([undefined, "after"])("keeps the held model through another pick and promotion, deliver=%s", async deliver => {
    const h = working();
    const next = { instanceId: "claude", model: "claude-opus" };
    h.bot.pendingModelSelection = next;
    const line = { text: "For Claude", sendId: "send-switch-target-001" };
    const { body } = await h.post({ ...line, deliver });
    expect(h.interruptTurn).not.toHaveBeenCalled();
    h.bot.pendingModelSelection = { instanceId: "grok", model: "grok-4.7" };
    await h.post({ text: "For Grok" });
    const request = { ...line, queueId: body.queueId };
    expect((await h.post(request)).body).toMatchObject({ queued: true, queueId: body.queueId });
    expect(h.interruptTurn).toHaveBeenCalledExactlyOnceWith("thread", undefined, "sendNow");
    expect(h.bot.modelSelection).toEqual({ instanceId, model });
    expect(h.messages).toEqual([]);
    for (const selection of [next, h.bot.pendingModelSelection]) {
      h.bot.busy = false;
      h.drain();
      expect(h.messages.at(-1)?.turnModel).toEqual(selection);
    }
    expect(h.messages.map(row => row.text)).toEqual(["For Claude", "For Grok"]);
  });

  it.each([false, true])("keeps a promotion retry out of the next engine while the earlier line starts, reload=%s", async reload => {
    const h = working();
    h.bot.pendingModelSelection = { instanceId: "claude", model: "opus" };
    await h.post({ text: "First" });
    const line = { text: "Second", sendId: "send-switch-second" };
    const { body } = await h.post(line);
    const request = { ...line, queueId: body.queueId };
    await h.post(request);
    expect(h.interruptTurn).toHaveBeenCalledOnce();
    if (reload) {
      queue._resetSteerQueue();
      queue.initializeSteerQueue({ ...h.store, onChange: () => () => {} });
    }
    h.bot.busy = false;
    applyPendingModel(h.bot);
    h.drain();
    h.advance();
    expect((await h.post(request)).body).toMatchObject({ queued: true, queueId: body.queueId });
    expect(h.steer).not.toHaveBeenCalled();
    expect(h.interruptTurn).toHaveBeenCalledOnce();
    expect(queue.foldQueuedSends(h.store, "bot", "thread", queue.queueMark(), undefined, true)).toEqual(["Second"]);
    expect(h.messages.map(row => row.text)).toEqual(["First", "Second"]);
  });

  it("ignores stale, mismatched and other-thread promotions", async () => {
    const h = working();
    const held = h.hold("target");
    expect((await h.post({ ...held, sendId: "missing-send-0001" })).body.cancelled).toBe(true);
    expect((await h.post({ ...held, queueId: "missing-queue-001" })).body.queueId).toBe(held.queueId);
    h.bot.activeThreadId = "room";
    expect((await h.post(held)).body.queued).toBe(true);
    h.bot.activeThreadId = "thread";
    expect((await h.post(held)).body.queued).toBe(true);
    expect(h.interruptTurn).not.toHaveBeenCalled();
    expect(queue.waitingSends().thread).toMatchObject([{ queueId: held.queueId }]);
  });
});

describe("a line typed while the bot works", () => {
  const working = (activeThreadId: string, steer = vi.fn(async () => activeThreadId === "thread"), extra: Record<string, unknown> = {}) => {
    const startQuick = vi.fn();
    const h = harness(steer, true, {
      routesQuick, routesAck, isOrder, startQuick, quick: { accountReady: () => true },
      instanceForBot: () => ({ driverKind: "claudeAgent", fork: vi.fn(), adapter: { capabilities: { queueing: true }, steer, interruptTurn: vi.fn() } }),
      ...extra,
    });
    Object.assign(h.store, { groupByThread: () => undefined });
    h.bot.activeThreadId = activeThreadId;
    return { ...h, startQuick };
  };

  it("goes to the quick helper when the turn runs in a room, not Sends next", async () => {
    const h = working("room");
    expect((await h.post({ text: "tldr pls ?" })).body).toMatchObject({ quick: true, message: { text: "tldr pls ?", quick: { state: "asked" } } });
    expect(h.startQuick).toHaveBeenCalledOnce();
    expect(h.steer).not.toHaveBeenCalled();
  });

  it.each([
    ["Wink's own screen", { sendId: "send-screen-00001" }, false, true],
    ["an outside tool", {}, false, false],
    ["a recognised bot", { sendId: "send-bot-0000001" }, true, false],
  ])("lets only the person's own line move a running command (%s)", async (_who, body, bot, typed) => {
    const h = working("thread", undefined, { deps: { dispatchedAt: () => 1, botCaller: () => bot } });
    h.bot.autoApprove = true;
    await h.post({ text: "swap the logo too", ...body });
    expect(h.steer.mock.calls.map((call: unknown[]) => call[3])).toEqual([{ fromUser: true, peerTurn: false, typed, approval: "auto" }]);
  });

  it("steers into a turn a pane note started in this chat", async () => {
    const h = working("thread");
    expect((await h.post({ text: "tldr pls ?" })).body).toMatchObject({ steered: true });
    expect(h.steer).toHaveBeenCalledWith("thread", "[answer]\n\ntldr pls ?", expect.any(Function), { fromUser: true, peerTurn: false, typed: false, approval: "ask" });
    expect(h.startQuick).not.toHaveBeenCalled();
  });

  it("routes a line on a chat Map is still loading only once the load lands", async () => {
    let land!: () => void;
    const coldLoad = vi.fn(() => new Promise<void>((resolve) => { land = resolve; }));
    const h = working("thread", undefined, { coldLoad, botHasActiveTurn: () => true });
    vi.spyOn(h.store, "loaded").mockReturnValue(false);
    const read = vi.spyOn(h.store, "activePath");
    const sent = h.post({ text: "tldr pls ?" });
    await vi.waitFor(() => expect(coldLoad.mock.calls.length + read.mock.calls.length).toBeGreaterThan(0), { timeout: 500 });
    expect(read).not.toHaveBeenCalled();
    land();
    expect((await sent).body).toMatchObject({ steered: true });
  });

  it("holds a card answer for the bot, the same as a typed answer, while the turn runs in a room", async () => {
    const h = working("room");
    h.messages.push({ id: "card", at: 0, role: "bot", kind: "options", card: { title: "?", subtitle: "", options: ["Yes", "No"], askUser: true } });
    expect((await h.post({ text: "Yes", cardId: "card" })).body).toMatchObject({ queued: true });
    expect((await h.post({ text: "Yes" })).body).toMatchObject({ queued: true });
    expect(h.startQuick).not.toHaveBeenCalled();
  });
});

describe("a model switch during a busy turn", () => {
  const grok = { instanceId: "grok", model: "grok-4.7", mode: "pinned" as const };

  it("queues every later send for the new model in order and never steers or stops the old turn", async () => {
    const h = harness();
    h.bot.pendingModelSelection = grok;
    for (const text of ["one", "two", "three"]) expect((await h.post({ text })).body).toMatchObject({ queued: true });
    expect(h.steer).not.toHaveBeenCalled();
    expect(h.interruptTurn).not.toHaveBeenCalled();
    const models: string[] = [];
    h.drainRun.mockImplementation(() => { models.push(h.bot.modelSelection.model); h.bot.busy = true; });
    for (let turn = 0; turn < 3; turn++) {
      h.bot.busy = false;
      applyPendingModel(h.bot);
      h.drain();
    }
    expect(h.messages.map((m) => m.text)).toEqual(["one", "two", "three"]);
    expect(models).toEqual(["grok-4.7", "grok-4.7", "grok-4.7"]);
  });

  it("keeps a Send now on a held send queued for the new model", async () => {
    const h = harness();
    const selected = h.hold("first");
    h.bot.pendingModelSelection = grok;
    expect((await h.post(selected)).body).toMatchObject({ queued: true, queueId: selected.queueId });
    expect(h.steer).not.toHaveBeenCalled();
    expect(h.interruptTurn).not.toHaveBeenCalled();
  });

  it("still steers when only the effort changed", async () => {
    const h = harness();
    h.bot.pendingModelSelection = { ...h.bot.modelSelection, effort: "low" };
    expect((await h.post({ text: "keep going" })).body).toMatchObject({ steered: true });
    expect(h.steer).toHaveBeenCalledTimes(1);
  });

  it("does not fork the old Claude turn for a quick answer once the bot switched away from Claude", async () => {
    const startQuick = vi.fn();
    const fork = vi.fn();
    const h = harness(undefined, true, {
      routesQuick, startQuick, quick: { accountReady: () => true },
      instanceForBot: () => ({ driverKind: "claudeAgent", fork, adapter: { capabilities: { queueing: true }, steer: vi.fn(async () => true), interruptTurn: vi.fn() } }),
    });
    Object.assign(h.store, { groupByThread: () => undefined });
    h.bot.modelSelection = { instanceId: "claude", model: "claude-haiku-5-5" };
    expect((await h.post({ text: "what model r u?" })).body).toMatchObject({ quick: true });
    h.bot.pendingModelSelection = grok;
    expect((await h.post({ text: "what model r u now?" })).body).toMatchObject({ queued: true });
    expect(startQuick).toHaveBeenCalledTimes(1);
  });
});

describe("a send the server holds", () => {
  it.each([
    ["a plain line the steering engine could not take", true, undefined, undefined],
    ["a line sent after this turn", true, "after", true],
    ["a line for an engine that cannot steer", false, undefined, true],
  ])("marks whether %s waits for the turn", async (_name, queueing, deliver, waited) => {
    const h = harness(vi.fn(async () => false), queueing);
    const sendId = `send-now-${"held".padEnd(16, "0")}`;
    expect((await h.post({ text: "held", sendId, threadId: h.bot.threadId, deliver, actedAt: 1_000 })).body).toMatchObject({ queued: true });
    expect(queue.queuedSteeredMessage(h.bot.id, h.bot.threadId, sendId)).toMatchObject({ actedAt: 1_000 });
    expect(queue.queuedSteeredMessage(h.bot.id, h.bot.threadId, sendId)?.waited).toBe(waited);
  });

  it("answers with the sent time it keeps, not the sender's clock", async () => {
    const h = harness(vi.fn(async () => false));
    const sendId = `send-now-${"fast".padEnd(16, "0")}`;
    // this sender's clock runs a minute ahead
    const receipt = await h.post({ text: "held", sendId, threadId: h.bot.threadId, actedAt: Date.now() + 60_000 });
    const kept = queue.waitingSends()[h.bot.threadId]?.[0]?.at;
    expect(kept).toBeLessThanOrEqual(Date.now());
    expect(receipt.body).toMatchObject({ queued: true, actedAt: kept });
  });

  it("keeps a promoted after-turn send marked as waited", async () => {
    const h = harness();
    const sendId = "send-now-waited000000000";
    const held = queue.queueSteeredMessage(h.bot.id, h.bot.threadId, "later", { sendId, after: true, interruptDispatch: 1, waited: true, actedAt: 1_000 });
    const receipt = await h.post({ text: "later", sendId, queueId: held.id, threadId: h.bot.threadId, actedAt: 3_000 });
    expect(receipt.body).toMatchObject({ steered: true, message: { sendId, actedAt: 1_000, waited: true } });
  });
});

describe("a send while a row stamped ahead of this clock is newest", () => {
  it.each([["held", false], ["steered", true]])("keeps the sent time the window drew it at (%s)", async (_name, steers) => {
    const h = harness(vi.fn(async () => steers));
    // a synced row from a PC whose clock runs a minute ahead
    const peer = { id: "peer", role: "user", kind: "text", text: "peer", at: Date.now() + 60_000 } as Message;
    h.messages.push(peer);
    const actedAt = sendClock(h.messages);
    const sendId = `send-now-${"skew".padEnd(16, "0")}`;
    const receipt = await h.post({ text: "answer", sendId, replyToId: peer.id, threadId: h.bot.threadId, actedAt });
    const sent = steers ? receipt.body.message?.actedAt : queue.waitingSends()[h.bot.threadId]?.[0]?.at;
    expect(sent).toBe(actedAt);
    expect(sent).toBeGreaterThan(peer.at);
  });

  it.each([["held", false], ["steered", true]])("keeps two lines it stamps alike in the order sent when the second POST lands first (%s)", async (_name, steers) => {
    const h = harness(vi.fn(async () => steers));
    h.messages.push({ id: "peer", role: "bot", kind: "text", text: "peer", at: Date.now() + 60_000 } as Message);
    const actedAt = sendClock(h.messages);
    for (const [text, sendSeq] of [["second", 2], ["first", 1]] as const) {
      await h.post({ text, sendId: `send-now-${text.padEnd(16, "0")}`, threadId: h.bot.threadId, actedAt, sendSeq });
    }
    const kept = steers ? h.messages.slice(1).map((message) => ({ text: message.text, at: message.actedAt, sendSeq: message.sendSeq })) : queue.waitingSends()[h.bot.threadId];
    expect(kept).toMatchObject([{ text: "second", at: actedAt, sendSeq: 2 }, { text: "first", at: actedAt, sendSeq: 1 }]);
  });
});

it("keeps overlapping sends in order when the server clock steps back between their POSTs", async () => {
  const before = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(before);
  let finish!: (taken: boolean) => void;
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const steer = vi.fn(async () => true).mockImplementationOnce(() => new Promise<boolean>((resolve) => {
    finish = resolve;
    enter();
  }));
  const h = harness(steer);
  const first = h.post({ text: "first", sendId: "send-now-clock-first", actedAt: before, sendSeq: 1 });
  await entered;
  clock.mockReturnValue(before - 2_000);
  const second = h.post({ text: "second", sendId: "send-now-clock-second", actedAt: before, sendSeq: 2 });
  try {
    expect((await second).body.message).toMatchObject({ actedAt: before, sendSeq: 2 });
  } finally {
    finish(true);
    await first;
  }
  expect((await first).body.message).toMatchObject({ actedAt: before, sendSeq: 1 });
});

function question(): Message {
  return { id: "card", role: "bot", kind: "options", at: 1, card: { title: "Q", subtitle: "Ship?", options: ["Yes", "No"], askUser: true } };
}

it.each(["askedAgain", "superseded", "dismissed"])("delivers a held pick when its card is %s", (state) => {
  const h = harness();
  const card = question();
  if (state === "askedAgain") card.card!.staysOpen = true;
  h.messages.push(card);
  queue.queueSteeredMessage(h.bot.id, h.bot.threadId, "No", { answersCard: card.id });
  if (state === "dismissed") card.card!.dismissed = true;
  else h.messages.push({ ...question(), id: "next", parentId: card.id, at: 2 });
  expect(askStates(h.messages).get(card)?.state).toBe(state);
  h.bot.busy = false;
  h.drain();
  expect(h.drainRun).toHaveBeenCalledExactlyOnceWith(h.bot.id, h.bot.threadId, "No", expect.objectContaining({ answersCard: card.id }), expect.any(Array));
});

it("requeues an unread call order dropped after Stop", async () => {
  const latestStop = new WeakMap();
  const h = harness(undefined, true, { latestStop, requeueDroppedCall, callLinesSinceLastUserTurn: () => [] });
  Object.assign(h.store, {
    patchMessage: (_thread: string, id: string, patch: Partial<Message>) => Object.assign(h.messages.find(row => row.id === id)!, patch),
  });
  const call = { id: "c-0123456789ab", order: true };
  const { body } = await h.post({ text: "ship it", sendId: "send-now-call-stop", call });
  expect(body.steered).toBe(true);
  latestStop.set(h.bot, {});
  // SAFETY: the adapter's third argument reports consumption.
  const consumed = h.steer.mock.calls[0]![2] as (read: boolean) => void;
  consumed(false);
  h.bot.busy = false;
  h.drain();
  expect(h.drainRun).toHaveBeenCalledExactlyOnceWith(h.bot.id, h.bot.threadId, "ship it", expect.objectContaining({ id: body.message.id, call }), [body.message.id]);
});

it.each(["drain", "fold"])("drops a held pick after importing another PC's linked answer before %s", (how) => {
  const h = harness();
  h.bot.busy = false;
  h.messages.push(question());
  queue.queueSteeredMessage(h.bot.id, h.bot.threadId, "No", { answersCard: "card", syncUntil: Date.now() + 10_000 });
  h.drain();
  expect(h.drainRun).not.toHaveBeenCalled();
  h.messages.push({ id: "remote", parentId: "card", role: "user", kind: "text", at: 2, text: "Yes", answersCard: "card" });
  syncHold.initialize(() => {}, () => false);
  try {
    const prompts = how === "fold" ? queue.foldQueuedSends(h.store, h.bot.id, h.bot.threadId, 0) : [];
    h.drain();
    h.drain();
    expect({ prompts, starts: h.drainRun.mock.calls.length, answers: h.messages.filter(row => row.answersCard).map(row => row.id) })
      .toEqual({ prompts: [], starts: 0, answers: ["remote"] });
    expect(queue.waitingSends()).toEqual({});
  } finally {
    syncHold.reset();
  }
});

describe("the person's line into a working Codex bot (fake app-server)", () => {
  let codex: ProviderInstance | undefined;
  afterEach(async () => { await codex?.dispose(); codex = undefined; });

  async function working(steps: string[], mode = "steer") {
    const cli = fileURLToPath(new URL("./testing/fake-codex-app-server.ts", import.meta.url));
    chmodSync(cli, 0o755);
    codex = await CodexDriver.create({
      instanceId: "codex-person", displayName: "Codex", enabled: true, config: { cli, fullAuto: false },
      environment: { FAKE_CODEX_MODE: mode, FAKE_CODEX_STEERS: JSON.stringify([steps]) },
    });
    const { adapter } = codex;
    const events = recordEvents(adapter);
    const h = harness(undefined, true, {
      instanceForBot: () => ({ adapter }), userTurnReactionKeys: () => ["answer:+1"], callLinesSinceLastUserTurn: () => [], requeueDroppedCall,
    });
    const reactions = vi.fn();
    Object.assign(h.store, {
      addReactionsDelivered: reactions,
      patchMessage: (_thread: string, id: string, patch: Partial<Message>) => Object.assign(h.messages.find((row) => row.id === id)!, patch),
    });
    adapter.onEvent((event) => { if (event.type === "turn.completed") h.bot.busy = false; });
    await adapter.sendTurn({ threadId: h.bot.threadId, text: "work", cwd: process.cwd() });
    await events.until((event) => event.type === "content.delta");
    const ended = async () => { await events.until((event) => event.type === "turn.completed"); h.drain(); h.drain(); };
    return { h, reactions, ended, events, adapter };
  }

  it("Send now interrupts quiet Codex and drains once between the partial text and the next reply", async () => {
    const { h, adapter, events } = await working(["accept"], "steer-resume");
    const partial = stoppedReplies((thread, row) => h.store.appendMessage(thread, { ...row, role: "bot", kind: "text", stopped: true }));
    for (const event of events.events) partial.observe(event, () => undefined);
    adapter.onEvent(event => partial.observe(event, () => "cancelled"));
    const selected = h.hold("now");
    const other = h.hold("later");
    const cancel = h.hold("cancel");
    await Promise.all([h.post(selected), h.post(selected)]);
    await events.until(e => e.type === "turn.completed", 2000);
    expect(adapter.hasSession(h.bot.threadId)).toBe(false);
    h.drain();
    h.drain();
    await h.post(selected);
    expect(h.drainRun).toHaveBeenCalledExactlyOnceWith(h.bot.id, h.bot.threadId, "now",
      expect.objectContaining({ sendId: selected.sendId }), [h.messages[1].id]);
    expect(h.startTurn).not.toHaveBeenCalled();
    expect(queue.cancelSteeredMessage(h.bot.id, cancel.queueId).cancelled).toBe(true);
    expect(queue.waitingSends()[h.bot.threadId]).toMatchObject([{ queueId: other.queueId }]);
    const session = events.events.find(e => e.type === "session.started");
    const [, threadId, text] = h.drainRun.mock.calls[0];
    const next = await adapter.sendTurn({ threadId, text, cwd: process.cwd(), resumeCursor: session?.sessionId ?? undefined });
    await events.until(e => e.type === "turn.completed" && e.turnId === next.turnId);
    for (const event of events.events) {
      if (event.type === "item.completed" && event.itemType === "assistant_text") {
        h.store.appendMessage(threadId, { role: "bot", kind: "text", text: event.text });
      }
    }
    expect(h.messages.map(m => m.text)).toEqual(["working", "now", "reply to now"]);
  });

  it("includes earlier holds in order through the promoted line and leaves later holds alone", async () => {
    const { h, ended } = await working(["accept"]);
    h.hold("first");
    h.hold("second");
    const selected = h.hold("third");
    h.hold("fourth");
    await h.post(selected);
    await ended();
    expect(queue.foldQueuedSends(h.store, h.bot.id, h.bot.threadId, queue.queueMark(), undefined, true)).toEqual(["second", "third"]);
    expect(h.messages.map(m => m.text)).toEqual(["first", "second", "third"]);
    expect(queue.waitingSends()[h.bot.threadId]).toMatchObject([{ text: "fourth" }]);
  });

  it("Send now stays waiting and cancellable during Codex compaction", async () => {
    const { h, adapter } = await working(["accept"], "steer-compacting");
    const selected = h.hold("now");
    expect((await h.post(selected)).body).toMatchObject({ queued: true, queueId: selected.queueId });
    expect(adapter.hasSession(h.bot.threadId)).toBe(true);
    expect(queue.cancelSteeredMessage(h.bot.id, selected.queueId).cancelled).toBe(true);
    await adapter.interruptTurn(h.bot.threadId);
    expect(h.messages).toEqual([]);
  });

  it("delivers an accepted but unread card answer once using its linked row", async () => {
    for (const action of ["stop", "cancel", "read"]) {
      const latestStop = new WeakMap();
      const turn = harness(undefined, true, { latestStop, requeueDroppedCall });
      Object.assign(turn.store, { addReactionsDelivered: vi.fn() });
      turn.messages.push(question());
      const sendId = `card-steer-test-${action}`;
      await turn.post({ text: "Yes", cardId: "card", answered: "Yes", sendId });
      if (action === "stop") latestStop.set(turn.bot, {});
      if (action === "cancel") queue.cancelSteeredMessage(turn.bot.id, sendId);
      // SAFETY: the steer adapter receives its consumption callback third.
      const consumed = turn.steer.mock.calls[0]![2] as (read: boolean) => void;
      consumed(action === "read");
      turn.bot.busy = false;
      turn.drain();
      expect(turn.drainRun).not.toHaveBeenCalled();
    }
    const { h, ended } = await working(["accept", "done"]);
    h.messages.push(question());
    const { body } = await h.post({ text: "Yes", cardId: "card", answered: "Yes" });
    expect(body.steered).toBe(true);
    await ended();
    expect(h.messages.filter(row => row.answersCard)).toEqual([body.message]);
    expect(h.drainRun).toHaveBeenCalledExactlyOnceWith(h.bot.id, h.bot.threadId, "Yes", expect.objectContaining({ id: body.message.id, answersCard: "card" }), [body.message.id]);
  });

  it.each([["read", ["accept", "read:0", "work", "done"], 0], ["unread", ["accept", "done"], 1]] as const)("keeps one row in the chat and sends it again only when it was not read (%s)", async (_how, steps, again) => {
    const { h, reactions, ended } = await working([...steps]);
    expect((await h.post({ text: "use the left one" })).body).toMatchObject({ steered: true });
    await ended();
    expect(h.messages).toMatchObject([{ role: "user", text: "use the left one", steered: again ? undefined : true }]);
    expect(h.startTurn).not.toHaveBeenCalled();
    expect(h.drainRun).toHaveBeenCalledTimes(again);
    expect(reactions).toHaveBeenCalledTimes(1 - again);
  });

  it.each([["read", ["accept", "read:0", "work", "done"], 0], ["unread", ["accept", "done"], 1]] as const)("sends a call's order again only when it was not read (%s)", async (_how, steps, again) => {
    const { h, reactions, ended } = await working([...steps]);
    await h.post({ text: "ship it", sendId: "send-now-call-order", call: { id: "c-0123456789ab", order: true } });
    await ended();
    expect(h.messages.filter((row) => row.text === "ship it")).toHaveLength(1);
    expect(h.drainRun).toHaveBeenCalledTimes(again);
    expect(reactions).toHaveBeenCalledTimes(1 - again);
  });

  it.each([["read", ["accept", "read:0", "work", "done"], []], ["unread", ["accept", "done"], ["use the left one"]]] as const)("answers a line sent during a teammate's turn after it only when it was not read (%s)", async (_how, steps, follows) => {
    const { h, reactions, ended } = await working([...steps]);
    const end = watchPeerTurn(h.bot.threadId);
    try {
      await h.post({ text: "use the left one" });
      await ended();
      settlePeerUserReplies(h.bot.threadId);
      end();
      const follow = vi.fn(async (_bot: string, prompt: string) => prompt);
      for (let i = 0; i < 3; i++) {
        drainPeerUserReplies(h.store, follow, () => false);
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      expect(follow.mock.calls.map(([, prompt]) => prompt.split("\n")[0])).toEqual(follows);
      expect(h.messages.filter((row) => row.role === "user")).toHaveLength(1);
      expect(reactions).toHaveBeenCalledTimes(1 - follows.length);
    } finally { end(); }
  });
});

function busyPost(store: Store, id: string, adapter: { provider: string }, dispatchedAt = () => 1) {
  const noop = () => {};
  // SAFETY: the busy route uses only the in-memory store and the adapter under test.
  const route = createBotChatRoutes({
    store, cfg: {}, instanceForBot: () => ({ adapter }), threadSyncGate: { enabled: false },
    sendSequencer: new SendSequencer(), noteTalked: noop, pullSyncedThread: noop, resolveReplyTarget: noop,
    markChatLatency: noop, ensureChatLatency: noop, busyResumeThreads: new Set(), drainQueuedSends: noop,
    botHasActiveTurn: () => true, dispatchedAt, dispatchKey: () => String(dispatchedAt()),
  } as never);
  return async (json: string, bodyGate?: Promise<void>) => {
    const req = Readable.from((async function* () { await bodyGate; yield json; })());
    const end = vi.fn((_data: string) => {});
    const writeHead = vi.fn();
    // SAFETY: readBody consumes the stream and the JSON reply uses writeHead/end.
    await route.send(req as IncomingMessage, { writeHead, end } as never, ["", id] as RegExpMatchArray);
    expect(writeHead.mock.calls[0][0]).toBe(202);
    return JSON.parse(end.mock.calls[0][0]);
  };
}

it.each(["enter", "after"])("keeps the middle message for Gemini when promoting the last Claude message (%s)", async key => {
  const store = new Store(() => ({ instanceId: "codex", model: "gpt-6.3-astra" }));
  const bot = store.createBot({}, { seedMessages: false });
  const { id, threadId } = bot;
  const claude = { instanceId: "claude", model: "claude-opus-5-5" };
  const gemini = { instanceId: "gemini", model: "gemini-4-carbon-high" };
  const pick = (selection: typeof claude) => store.patchBot(id, modelPickPatch(bot, selection));
  store.setActivity(id, "working", threadId);
  const adapter = { provider: "codex", capabilities: { queueing: true }, steer: vi.fn(), interruptTurn: vi.fn(async () => {}) };
  const send = busyPost(store, id, adapter);
  const post = async (text: string, sendId: string, deliver?: string, queueId?: string) => {
    const reply = await send(JSON.stringify({ text, sendId, threadId, deliver, queueId }));
    expect(reply.queued).toBe(true);
    return reply.queueId;
  };
  pick(claude);
  await post("First for Claude", "send-claude-0001");
  pick(gemini);
  await post("Only for Gemini", "send-gemini-0002", key === "after" ? "after" : undefined);
  pick(claude);
  const last = await post("Last for Claude", "send-claude-0003");
  await post("Last for Claude", "send-claude-0003", undefined, last);
  pick(gemini);
  expect(adapter.interruptTurn).not.toHaveBeenCalled();
  store.setActivity(id, "idle");
  expect(bot.modelSelection).toEqual(gemini);
  const inputs: string[] = [];
  queue.drainSteeredMessages(store, (_bot, _thread, prompt, row) => {
    expect(row?.turnModel).toEqual(claude);
    store.patchBot(id, { modelSelection: claude, pendingModelSelection: gemini });
    inputs.push(prompt, ...foldPeerQueuedSends(store, id, threadId, queue.queueMark(), true));
  });
  expect.soft(inputs).toEqual(["First for Claude"]);
  expect(queue.waitingSends()[threadId]?.map(row => row.text)).toEqual(["Only for Gemini", "Last for Claude"]);
  for (const [selection, text] of [[gemini, "Only for Gemini"], [claude, "Last for Claude"]] as const) {
    store.setActivity(id, "idle");
    queue.drainSteeredMessages(store, (_bot, _thread, prompt, row) => {
      expect(row?.turnModel).toEqual(selection);
      store.patchBot(id, { modelSelection: selection });
      inputs.push(prompt, ...foldPeerQueuedSends(store, id, threadId, queue.queueMark(), true));
    });
    expect(inputs.at(-1)).toBe(text);
  }
  expect(inputs).toEqual(["First for Claude", "Only for Gemini", "Last for Claude"]);
  expect(queue.waitingSends()).toEqual({});
});

for (const engine of ["codex", "gemini", "muse"] as const) {
  it.each(["prompt", "body delayed", "request delayed"].flatMap(delay =>
    [true, false].map(keyed => ({ delay, keyed })),
  ))("$delay Send now on " + engine + " targets only the turn visible at the click, keyed=$keyed", async ({ delay, keyed }) => {
    const models = { codex: "gpt-6.3-astra", gemini: "gemini-4-carbon-high", muse: "muse-ember-1.1" };
    const store = new Store(() => ({ instanceId: engine, model: models[engine] }));
    const { id, threadId } = store.createBot({}, { seedMessages: false });
    const interrupted: string[] = [];
    let dispatch = 1;
    let current = "Draft a list";
    store.setActivity(id, "working", threadId);
    const adapter = {
      provider: engine === "codex" ? "codex" : engine === "muse" ? "museAgent" : "antigravityAgent",
      capabilities: { queueing: engine === "codex", interruptOnSend: engine !== "codex" },
      steer: vi.fn(async () => true),
      interruptTurn: async (thread: string) => {
        expect(thread).toBe(threadId);
        interrupted.push(current);
      },
    };
    const post = busyPost(store, id, adapter, () => dispatch);
    const deliver = engine === "codex" ? "after" : undefined;
    const first = { threadId, text: "Check spelling", sendId: "send-spelling-001" };
    const second = { threadId, text: "Use bullets", sendId: "send-bullets-001" };
    await post(JSON.stringify({ ...first, deliver }));
    const held = await post(JSON.stringify({ ...second, deliver }));
    expect(held).toMatchObject({ queued: true, queueId: expect.any(String) });
    expect(interrupted).toEqual([]);
    const promote = () => JSON.stringify({ ...second, queueId: held.queueId, dispatchKey: String(dispatch) });
    const click = keyed ? promote() : JSON.stringify({ ...second, queueId: held.queueId });
    const gate = deferred<void>();
    const response = delay === "request delayed" ? gate.promise.then(() => post(click)) : post(click, gate.promise);
    if (delay !== "prompt") {
      store.setActivity(id, "idle");
      queue.drainSteeredMessages(store, (_bot, _thread, prompt) => {
        current = prompt;
        dispatch++;
        store.setActivity(id, "working", threadId);
        expect(queue.foldQueuedSends(store, id, threadId, queue.queueMark(), undefined, engine === "codex")).toEqual([]);
      });
      expect(current).toBe(first.text);
    }
    gate.resolve();
    expect(await response).toMatchObject({ queued: true, queueId: held.queueId });
    expect(queue.waitingSends()[threadId].at(-1)?.text).toBe(second.text);
    expect(adapter.steer).not.toHaveBeenCalled();
    expect(interrupted).toEqual(delay === "prompt" ? ["Draft a list"] : []);
    if (delay === "prompt") return;
    expect(await post(click)).toMatchObject({ queued: true, queueId: held.queueId });
    expect(interrupted).toEqual([]);
    expect(queue.foldQueuedSends(store, id, threadId, queue.queueMark(), undefined, true)).toEqual([]);
    expect(await post(promote())).toMatchObject({ queued: true, queueId: held.queueId });
    expect(interrupted).toEqual([first.text]);
    store.setActivity(id, "idle");
    const delivered: string[] = [];
    const drain = () => queue.drainSteeredMessages(store, (_bot, _thread, prompt) => { delivered.push(prompt); });
    drain();
    drain();
    expect(delivered).toEqual([second.text]);
    expect(await post(click)).toMatchObject({ message: { sendId: second.sendId } });
    expect(queue.waitingSends()).toEqual({});
  });
}
