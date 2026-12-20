import { chmodSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";

import { acceptedSendMatch, parsePasted, parseSendId, SendSequencer, sendFingerprint } from "./send-idempotency.ts";
import { createCardAnswers } from "./live-sync/card-claims.ts";
import { steersSend } from "./send-deliver.ts";
import { askStates, isAskUserCard, shownAnswer } from "../shared/open-question.ts";
import { askUserCardPatchSchema, cardIdSchema, cardPrompt, settledAsk } from "./ask-user.ts";
import { sendPostReceipt, startedTurn } from "./send-receipt.ts";
import { parseCallTag } from "./live-call.ts";
import { applyPendingModel, switchHeld } from "./pending-model.ts";
import { askStopped, quickAskRecovery, requeueDroppedCall, routesAck, routesQuick } from "./quick-ask.ts";
import { isOrder } from "./quick-route.ts";
import { coldLoad, coldLoading, coldNewestStamp, sentRow } from "./cold-thread.ts";
import { hasPeerWatch, watchPeerTurn } from "./peer-takeover.ts";
import { _resetPeerUserReplies, beginPeerUserReply, drainPeerUserReplies, peerUserRuntime, persistPeerUserReply, settlePeerUserReplies } from "./peer-user-reply.ts";
import type { ProviderInstance, RuntimeEvent } from "./contracts.ts";
import { CodexDriver } from "./drivers/codex.ts";
import { recordEvents } from "./testing/events.ts";
import * as queue from "./steer-queue.ts";
import { syncHold } from "./sync-hold.ts";
import type { BotRecord, Message } from "./store.ts";
import { sendClock } from "../shared/send-clock.ts";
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
const route = ts.transpileModule(busy + source.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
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
  const store = { bot: () => bot, taskByThread: () => ({ threadId: bot.threadId, title: "", createdAt: 0, resumeCursors: {} }), loaded: () => true, messagesFor: () => messages, activePath: () => messages, appendMessage, patchMessage: vi.fn() };
  const startTurn = vi.fn(async (_bot: string, text: string, opts: { sendId?: string; replyTo?: Message }) => {
    bot.busy = true;
    return startedTurn(appendMessage(bot.threadId, { role: "user", kind: "text", text, sendId: opts.sendId, replyToId: opts.replyTo?.id }));
  });
  const drainRun = vi.fn(() => { bot.busy = true; });
  const drain = () => queue.drainSteeredMessages(store, drainRun);
  const noop = () => {};
  const interruptTurn = vi.fn(async () => {});
  const busyResumeThreads = new Set<string>();
  const scope = {
    ...queue, isAskUserCard, shownAnswer, askUserCardPatchSchema, cardIdSchema, cardPrompt, settledAsk, acceptedSendMatch, parsePasted, parseSendId, sendFingerprint, steersSend, switchHeld, sendPostReceipt, parseCallTag, serverClockCap, serverSendClock,
    store, startTurn, latestStop: new WeakMap(), sendSequencer: new SendSequencer(), cardAnswers: createCardAnswers(), preflights: new WeakSet(), m: ["", bot.id], req: {}, res: {},
    readBody: async () => ({}), json: (_res: unknown, status: number, body: unknown) => ({ status, body }),
    noteTalked: noop, noteSendLocale: noop, threadSyncGate: { enabled: false }, pullSyncedThread: noop, quickAskRecovery, coldLoad, coldLoading, coldNewestStamp, sentRow,
    ensureChatLatency: noop, markChatLatency: noop, resolveReplyTarget: (_thread: string, id?: string) => messages.find((m) => m.id === id),
    botHasActiveTurn: () => false, registry: new Map([["fake", { adapter: { capabilities: { queueing }, steer, interruptTurn } }]]),
    instanceForBot: () => ({ adapter: { capabilities: { queueing }, steer, interruptTurn } }),
    beginPeerUserReply, cfg: {},
    composeUserTurnPrompt: (text: string) => text, promptWithReply: (text: string) => text, closedAskNotes: () => [], ANSWER_NOW: "[answer]", takeLine: vi.fn(), withoutTaker: (message: unknown) => message, queuePressure: undefined,
    userTurnReactionKeys: () => [], hasPeerWatch, beginOwnerSteer: undefined, clearUnattended: noop,
    resumePaneWakes: noop, cancelUsageWait: noop, paneNoteTurnThreads: new Set(), busyResumeThreads, drainQueuedSends: drain, quick: undefined, nextOwnerOrder: undefined, onOwnerMessage: undefined,
    ...extra,
  };
  const hold = (text: string) => {
    const sendId = `send-now-${text.padEnd(16, "0")}`;
    const held = queue.queueSteeredMessage(bot.id, bot.threadId, text, { sendId, after: true });
    return { text, sendId, queueId: held.id, threadId: bot.threadId };
  };
  const post = (body: object) => runPost({ ...scope, readBody: async () => body });
  const deliver = (...args: unknown[]) => deliverIn(scope)(...args);
  return { bot, messages, store, steer, startTurn, drain, drainRun, hold, post, deliver, interruptTurn, busyResumeThreads };
}

describe("queued send through the message POST", () => {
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
    await h.deliver(h.bot, h.bot.threadId, ask.text, { adapter, after: false, ask });
    expect(h.steer.mock.calls[0]![1]).toBe(`${QUEUE_PRESSURE_NOTE}\n\nfix the header too`);
  });

  it("uses the same live steer as Enter and consumes only the selected queue receipt", async () => {
    const h = harness();
    h.hold("first");
    const selected = h.hold("second");
    h.hold("third");
    const receipt = await h.post(selected);
    expect(h.steer).toHaveBeenCalledWith("thread", "second", expect.any(Function), { fromUser: true, peerTurn: false });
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
    const held = queue.queueSteeredMessage(h.bot.id, h.bot.threadId, "later", { sendId, after: true, actedAt: 1_000 });
    const receipt = await h.post({ text: "later", sendId, queueId: held.id, threadId: h.bot.threadId, actedAt: 3_000 });
    expect(receipt.body).toMatchObject({ steered: true, message: { sendId, actedAt: 1_000 } });
  });

  it("keeps the original receipt and FIFO when the engine declines the steer", async () => {
    const h = harness(vi.fn(async () => false));
    const selected = h.hold("first");
    h.hold("second");
    expect((await h.post(selected)).body).toMatchObject({ queued: true, queueId: selected.queueId });
    expect(h.steer).toHaveBeenCalledTimes(1);
    expect(queue.takeQueuedSteers("bot", "thread", 0).map((m) => m.text)).toEqual(["first"]);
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

  it("keeps a failed promotion queued and drains it once after settle", async () => {
    const h = harness();
    const selected = h.hold("failure");
    const append = vi.spyOn(h.store, "appendMessage").mockImplementationOnce(() => { throw new Error("disk unavailable"); });
    await expect(h.post(selected)).rejects.toThrow("disk unavailable");
    append.mockRestore();
    h.bot.busy = false;
    h.drain();
    h.drain();
    expect(h.drainRun).toHaveBeenCalledTimes(1);
    expect(h.messages).toMatchObject([{ text: "failure", sendId: selected.sendId }]);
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

  it("steers into a turn a pane note started in this chat", async () => {
    const h = working("thread");
    expect((await h.post({ text: "tldr pls ?" })).body).toMatchObject({ steered: true });
    expect(h.steer).toHaveBeenCalledWith("thread", "[answer]\n\ntldr pls ?", expect.any(Function), { fromUser: true, peerTurn: false });
    expect(h.startQuick).not.toHaveBeenCalled();
  });

  it("routes a line on a chat Map is still loading only once the load lands", async () => {
    let land!: () => void;
    const coldLoading = vi.fn(() => new Promise<void>((resolve) => { land = resolve; }));
    const h = working("thread", undefined, { coldLoading });
    const read = vi.spyOn(h.store, "activePath");
    const sent = h.post({ text: "tldr pls ?" });
    await vi.waitFor(() => expect(coldLoading.mock.calls.length + read.mock.calls.length).toBeGreaterThan(0), { timeout: 500 });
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
    const held = queue.queueSteeredMessage(h.bot.id, h.bot.threadId, "later", { sendId, after: true, waited: true, actedAt: 1_000 });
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

  async function working(steps: string[]) {
    const cli = fileURLToPath(new URL("./testing/fake-codex-app-server.ts", import.meta.url));
    chmodSync(cli, 0o755);
    codex = await CodexDriver.create({
      instanceId: "codex-person", displayName: "Codex", enabled: true, config: { cli, fullAuto: false },
      environment: { FAKE_CODEX_MODE: "steer", FAKE_CODEX_STEERS: JSON.stringify([steps]) },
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
    await adapter.sendTurn({ threadId: h.bot.threadId, text: "work" });
    await events.until((event) => event.type === "content.delta");
    const ended = async () => { await events.until((event) => event.type === "turn.completed"); h.drain(); h.drain(); };
    return { h, reactions, ended };
  }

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

  it.each([["read", ["accept", "read:0", "work", "done"]], ["unread", ["accept", "done"]]] as const)("keeps one row in the chat and sends nothing again (%s)", async (how, steps) => {
    const { h, reactions, ended } = await working([...steps]);
    expect((await h.post({ text: "use the left one" })).body).toMatchObject({ steered: true });
    await ended();
    expect(h.messages).toMatchObject([{ role: "user", text: "use the left one", steered: true }]);
    expect(h.startTurn).not.toHaveBeenCalled();
    expect(h.drainRun).not.toHaveBeenCalled();
    expect(reactions).toHaveBeenCalledTimes(how === "read" ? 1 : 0);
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
