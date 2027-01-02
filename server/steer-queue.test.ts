// Queue-and-steer for busy 1:1 bots, at two levels:
//
// Unit: the steer-queue module against a fake store — queue bookkeeping,
// the drain-once property, and one follow-up turn per queued 1:1 send.
//
// e2e: the real harness server with the grokAgent driver on the fake ACP
// CLI in echo-gated mode, whose turns stay open until a gate file exists —
// a deterministic busy window. The echo reply carries the FULL prompt
// (system + turn text), which pins both what a drained turn was sent (one
// queued send, not a newline-joined burst) and what it was not (the
// webhook untrusted-data paragraph an attended turn must never get).
import type { ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import {
  bindQueuedInterrupt,
  cancelQueuedRoomParticipations,
  cancelQueuedSends,
  cancelSteeredMessage,
  clearSendRunning,
  continueQueuedDrainIfIdle,
  drainSteeredMessages,
  foldQueuedSends,
  hasQueuedPrivateSends,
  hasQueuedSends,
  initializeSteerQueue,
  isSendCancelled,
  markSendCancelled,
  markSendRunning,
  queuedSteeredMessage,
  queueMark,
  queueRoomParticipation,
  queueSteeredMessage,
  rewordQueuedSend,
  takeQueuedSteers,
  _queuedCount,
  _resetSteerQueue,
  waitingSends,
  withQueuedSend,
  type SteerStore,
} from "./steer-queue.ts";
import { syncHold } from "./sync-hold.ts";
import { foldPeerQueuedSends } from "./peer-user-reply.ts";
import { Store, type BotRecord, type Message } from "./store.ts";
import { startQueuedTurn } from "./chat-error.ts";
import { seedTaskResumePacket } from "./task-state-fold.ts";
import { fragile } from "./testing/fragile.ts";
import { spawnHarness as spawn, harnessFetch as fetch } from "./testing/harness-auth.ts";
import { freePort } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLI = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const FAKE_MSP_CLI = join(SERVER_DIR, "testing", "fake-msp-cli.ts");
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;

// ── unit: the queue module against a fake store ────────────────────────
function fakeBot(id: string, threadId: string, busy: boolean): BotRecord {
  return {
    id,
    threadId,
    name: id,
    title: "",
    description: "",
    notifications: false,
    color: "green",
    unread: false,
    modelSelection: { instanceId: "fake", model: "fake-model" },
    resumeCursors: {},
    busy,
    createdAt: 0,
  };
}

function fakeStore(bots: BotRecord[]): SteerStore & { messages: Message[] } {
  const messages: Message[] = [];
  let nextId = 0;
  return {
    messages,
    bot: (id) => bots.find((b) => b.id === id) ?? null,
    messagesFor: () => messages,
    row: (_threadId, id) => messages.find((message) => message.id === id),
    appendMessage: (threadId, message) => {
      const full: Message = { id: `m${(nextId += 1)}-${threadId}`, at: Date.now(), ...message };
      messages.push(full);
      return full;
    },
    patchMessage: (_threadId, messageId, patch) => {
      const at = messages.findIndex((m) => m.id === messageId);
      if (at === -1) return null;
      messages[at] = { ...messages[at], ...patch };
      return messages[at];
    },
  };
}

describe("steer-queue module", () => {
  afterEach(() => {
    _resetSteerQueue();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  fragile("K15 an old waiting queue loads and writes the same plain array", () => {
    const store = new Store(() => ({ instanceId: "fake", model: "fake-model" }));
    const { id: botId, threadId } = store.createBot();
    const file = join(DATA_DIR, "queued-sends.json");
    const items = [
      { messageId: "waiting-1", seq: 1, text: "First line", prompt: "First line", waited: true },
      { messageId: "waiting-2", seq: 2, text: "Second line", prompt: "Second line", waited: true },
    ];
    const saved = [{ botId, threadId, items }];
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(file, JSON.stringify(saved));
    initializeSteerQueue(store);
    expect(waitingSends()[threadId].map(({ queueId, text }) => ({ queueId, text }))).toEqual(
      items.map(({ messageId, text }) => ({ queueId: messageId, text })),
    );
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(saved);
  });

  it("keeps a retry's account local through a restart and out of a different turn", () => {
    const store = new Store(() => ({ instanceId: "fake", model: "fake-model" }));
    const bot = store.createBot();
    const retryAccount = { id: "red", generation: 7 };
    queueSteeredMessage(bot.id, bot.threadId, "Private line", { selection: bot.modelSelection, retryAccount });
    _resetSteerQueue();
    initializeSteerQueue(store);
    expect(JSON.stringify(waitingSends())).not.toContain('"red"');
    expect(takeQueuedSteers(bot.id, bot.threadId, 0, true, bot.modelSelection)).toEqual([]);
    expect(takeQueuedSteers(bot.id, bot.threadId, 0, true, bot.modelSelection, { id: "red", generation: 8 })).toEqual([]);
    const run = vi.fn();
    drainSteeredMessages(store, run);
    expect(run.mock.calls[0]?.at(-1)).toEqual(retryAccount);
    expect(JSON.stringify(store.messagesFor(bot.threadId))).not.toContain('"red"');
  });

  it.each([["not yet on the task record", 1], ["on the task record", 0]] as const)("a start runs a waiting line already in the chat only while it is %s", (_, left) => {
    const store = new Store(() => ({ instanceId: "fake", model: "fake-model" }));
    const { id: botId, threadId } = store.createBot({}, { seedMessages: false });
    const item = { messageId: "waiting-1", seq: 1, text: "Book the room", prompt: "Book the room", waited: true };
    writeFileSync(join(DATA_DIR, "queued-sends.json"), JSON.stringify([{ botId, threadId, items: [item] }]));
    const row = store.appendMessage(threadId, { role: "user", kind: "text", text: item.text, queueId: item.messageId });
    if (!left) store.writeTaskPacket(seedTaskResumePacket({ botId, threadId, text: item.text, messageId: row.id, now: 1, turnsAtWrite: 0 }));
    initializeSteerQueue(store);
    const run = vi.fn();
    drainSteeredMessages(store, run);
    drainSteeredMessages(store, run);
    expect(run).toHaveBeenCalledTimes(left);
    expect(store.messagesFor(threadId)).toEqual([expect.objectContaining({ id: row.id, text: item.text })]);
    expect(store.row(threadId, row.id)?.queued).toBeUndefined();
  });

  it("a start whose task record does not read goes on, and sends no line twice", () => {
    const store = new Store(() => ({ instanceId: "fake", model: "fake-model" }));
    const { id: botId, threadId } = store.createBot({}, { seedMessages: false });
    const item = { messageId: "waiting-1", seq: 1, text: "Book the room", prompt: "Book the room", waited: true };
    writeFileSync(join(DATA_DIR, "queued-sends.json"), JSON.stringify([{ botId, threadId, items: [item] }]));
    store.appendMessage(threadId, { role: "user", kind: "text", text: item.text, queueId: item.messageId });
    vi.spyOn(store, "taskPacket").mockImplementation(() => { throw new Error("read failed"); });
    initializeSteerQueue(store);
    expect(waitingSends()[threadId]).toBeUndefined();
  });

  it("keeps waiting messages through a start whose bot list does not load", () => {
    const selection = () => ({ instanceId: "fake", model: "fake-model" });
    const { id: botId, threadId } = new Store(selection).createBot();
    const bots = join(DATA_DIR, "bots.json");
    const file = join(DATA_DIR, "queued-sends.json");
    const list = readFileSync(bots, "utf8");
    const saved = [{ botId, threadId, items: [{ messageId: "waiting-1", seq: 1, text: "Book the room", prompt: "Book the room", waited: true }] }];
    writeFileSync(file, JSON.stringify(saved));
    writeFileSync(bots, list.slice(0, -20));
    const start = () => {
      _resetSteerQueue();
      initializeSteerQueue(new Store(selection));
      return waitingSends()[threadId]?.map(({ text }) => text);
    };
    expect(start()).toBeUndefined();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(saved);
    markSendCancelled("send_taken_back_00001");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([...saved, expect.objectContaining({ cancelled: ["send_taken_back_00001"] })]);

    writeFileSync(bots, list);
    expect(start()).toEqual(["Book the room"]);

    writeFileSync(bots, "[]");
    expect(start()).toBeUndefined();
    expect(readFileSync(file, "utf8")).not.toContain("Book the room");
  });

  it("keeps the waiting line of a chat whose old file does not read, and sends every other bot's in the same round", () => {
    const store = new Store(() => ({ instanceId: "fake", model: "fake-model" }));
    const blocked = store.createBot({}, { seedMessages: false });
    const other = store.createBot({}, { seedMessages: false });
    const old = join(DATA_DIR, `messages-${blocked.threadId}.json`);
    const file = join(DATA_DIR, "queued-sends.json");
    const whole = JSON.stringify([{ id: "first", role: "user", kind: "text", text: "Keep me", at: 1 }]);
    writeFileSync(old, whole.slice(0, -5));
    queueSteeredMessage(blocked.id, blocked.threadId, "my waiting line", { after: true });
    queueSteeredMessage(other.id, other.threadId, "the other line", { after: true });
    const run = vi.fn();
    const texts = (threadId: string) => store.messagesFor(threadId).map((message) => message.text);
    const saved = () => JSON.parse(readFileSync(file, "utf8")).flatMap((entry: { items: { text: string }[] }) => entry.items.map((item) => item.text));

    for (let round = 0; round < 2; round++) expect(() => drainSteeredMessages(store, run)).not.toThrow();
    expect(run.mock.calls.map((call) => call[2])).toEqual(["the other line"]);
    expect(texts(other.threadId)).toEqual(["the other line"]);
    expect(waitingSends()[blocked.threadId]?.map(({ text }) => text)).toEqual(["my waiting line"]);
    expect(saved()).toEqual(["my waiting line"]);
    expect(readFileSync(old, "utf8")).toBe(whole.slice(0, -5));

    writeFileSync(old, whole);
    for (let round = 0; round < 2; round++) drainSteeredMessages(store, run);
    expect(texts(blocked.threadId)).toEqual(["Keep me", "my waiting line"]);
    expect(run.mock.calls.map((call) => call[2])).toEqual(["the other line", "my waiting line"]);
    expect(saved()).toEqual([]);
  });

  it("sends every other bot's line when one cannot be written, and tells the caller after the round", () => {
    const bots = [fakeBot("bot-full", "thread-full", false), fakeBot("bot-room", "thread-room", false)];
    const store = fakeStore(bots);
    const append = store.appendMessage;
    store.appendMessage = (threadId, message) => {
      if (threadId === "thread-full") throw new Error("disk full");
      return append(threadId, message);
    };
    for (const bot of bots) queueSteeredMessage(bot.id, bot.threadId, `line of ${bot.id}`, { after: true });
    const run = vi.fn();
    expect(() => drainSteeredMessages(store, run)).toThrow("disk full");
    expect(run.mock.calls.map((call) => call[2])).toEqual(["line of bot-room"]);
    expect(_queuedCount("thread-full")).toBe(1);
    store.appendMessage = append;
    drainSteeredMessages(store, run);
    expect(run.mock.calls.map((call) => call[2])).toEqual(["line of bot-room", "line of bot-full"]);
  });

  it.each([undefined, "send_1234567890123456"])("Stop cancels a drained busy retry with sendId %s", async (sendId) => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const bot = fakeBot("bot-stop-retry", "thread-stop-retry", false);
    const store = fakeStore([bot]);
    queueSteeredMessage(bot.id, bot.threadId, "old message", { sendId });
    const start = vi.fn<(prompt: string) => Promise<void>>().mockRejectedValueOnce(new Error("the bot is already working")).mockResolvedValue(undefined);
    const run = (_botId: string, _threadId: string, prompt: string, message: Message | null) =>
      startQueuedTurn(() => start(prompt), () => isSendCancelled(message?.sendId ?? message?.queueId), null);
    drainSteeredMessages(store, run);
    await vi.advanceTimersByTimeAsync(0);
    expect(_queuedCount(bot.threadId)).toBe(0);
    expect(start).toHaveBeenCalledExactlyOnceWith("old message");
    cancelQueuedSends(bot.id);
    await vi.advanceTimersByTimeAsync(500);
    expect(start).toHaveBeenCalledTimes(1);

    queueSteeredMessage(bot.id, bot.threadId, "new message", { sendId: "send_abcdefghijklmnop" });
    drainSteeredMessages(store, run);
    await vi.advanceTimersByTimeAsync(0);
    expect(start).toHaveBeenCalledTimes(2);
    expect(start).toHaveBeenLastCalledWith("new message");
    cancelQueuedSends(bot.id);
    expect(isSendCancelled("send_abcdefghijklmnop")).toBe(false);
  });

  it("counts a room wait for the whole bot and only live private sends for its own chat", () => {
    queueRoomParticipation("bot", "room", { groupId: "group" });
    expect(hasQueuedSends("bot")).toBe(true);
    expect(hasQueuedPrivateSends("bot")).toBe(false);
    const queued = queueSteeredMessage("bot", "private", "next");
    expect(hasQueuedPrivateSends("bot")).toBe(true);
    cancelSteeredMessage("bot", queued.id);
    expect(hasQueuedPrivateSends("bot")).toBe(false);
    expect(hasQueuedSends("bot")).toBe(true);
  });

  it("keeps the picked helper during a waiting edit until the name changes", () => {
    const sendId = "send_abcdefghijklmnop";
    const peerPicks = [{ id: "one", at: 0, name: "Sam" }];
    const store = new Store(() => ({ instanceId: "fake", model: "fake-model" }));
    const item = queueSteeredMessage("bot", "chat", "@Sam Lee has it", { sendId, peerPicks });
    const edit = (text: string) => {
      rewordQueuedSend(store, "bot", "chat", item.id, text, undefined, () => text);
      return queuedSteeredMessage("bot", "chat", sendId)?.peerPicks;
    };
    expect(edit("Hello **@Sam Lee**")).toEqual([{ ...peerPicks[0], at: 8 }]);
    expect(edit("Hello **@Ed Lee**")).toEqual([]);
    expect(cancelQueuedSends("bot", "chat")[0]).toMatchObject({ text: "Hello **@Ed Lee**", peerPicks: [] });
  });

  it("lists each thread's waiting sends for a window that did not send them", () => {
    const first = queueSteeredMessage("bot-w", "thread-w", "first", { sendId: "send_1234567890123456", pasted: [[0, 5]] });
    const second = queueSteeredMessage("bot-w", "thread-w", "second", { replyToId: "reply-1", syncUntil: 1 });
    queueSteeredMessage("bot-w", "thread-w", "stopped", { sendId: "send_abcdefghijklmnop" });
    markSendCancelled("send_abcdefghijklmnop");
    queueRoomParticipation("bot-w", "thread-room", { groupId: "group-w" });
    expect(waitingSends()).toEqual({
      "thread-w": [
        { queueId: first.id, text: "first", sendId: "send_1234567890123456", pasted: [[0, 5]] },
        { queueId: second.id, text: "second", replyToId: "reply-1", reason: "sync" },
      ],
    });
  });

  it("tells a window when each waiting send was sent and which ones wait for the turn", () => {
    const plain = queueSteeredMessage("bot-w", "thread-w", "plain", { sendId: "send_1234567890123456", actedAt: 1_000, sendSeq: 1 });
    const after = queueSteeredMessage("bot-w", "thread-w", "after", { sendId: "send_abcdefghijklmnop", after: true, waited: true, actedAt: 2_000 });
    expect(waitingSends()["thread-w"]).toEqual([
      { queueId: plain.id, text: "plain", sendId: "send_1234567890123456", at: 1_000, sendSeq: 1 },
      { queueId: after.id, text: "after", sendId: "send_abcdefghijklmnop", at: 2_000, waited: true },
    ]);
    expect(queuedSteeredMessage("bot-w", "thread-w", "send_abcdefghijklmnop")).toMatchObject({ actedAt: 2_000, waited: true });
  });

  it("lands a drained send with when it was sent and that it waited", () => {
    const bot = fakeBot("bot-wd", "thread-wd", false);
    const store = fakeStore([bot]);
    queueSteeredMessage(bot.id, bot.threadId, "after", { after: true, waited: true, actedAt: 1_000, sendSeq: 4 });
    drainSteeredMessages(store, vi.fn());
    expect(store.messages[0]).toMatchObject({ text: "after", actedAt: 1_000, waited: true, sendSeq: 4 });
  });

  it("keeps a line being sent now before the one typed after it", async () => {
    const bot = fakeBot("bot-now", "thread-now", false);
    const sendId = "send_1234567890123456";
    const first = queueSteeredMessage(bot.id, bot.threadId, "Blue", { after: true, sendId, sendSeq: 1 });
    await withQueuedSend(bot.id, bot.threadId, first.id, sendId, async () => {
      queueSteeredMessage(bot.id, bot.threadId, "Actually red", { sendSeq: 2 });
      return { ok: true, queued: true } as const;
    });
    const read: string[] = [];
    for (let turn = 0; turn < 2; turn++) drainSteeredMessages(fakeStore([bot]), (_bot, _thread, prompt) => { read.push(prompt); });
    expect(read.join("\n").split("\n")).toEqual(["Blue", "Actually red"]);
  });

  it("lets a typed line pass only the ones put behind the reply, never an earlier one without a number", () => {
    const bot = fakeBot("bot-n", "thread-n", false);
    const store = fakeStore([bot]);
    queueSteeredMessage(bot.id, bot.threadId, "behind", { after: true });
    queueSteeredMessage(bot.id, bot.threadId, "from the phone");
    queueSteeredMessage(bot.id, bot.threadId, "behind too", { after: true });
    queueSteeredMessage(bot.id, bot.threadId, "typed", { sendSeq: 1 });
    const read: string[] = [];
    for (let turn = 0; turn < 4; turn++) drainSteeredMessages(store, (_bot, _thread, prompt) => { read.push(prompt); });
    expect(read).toEqual(["behind", "from the phone", "typed", "behind too"]);
  });

  it("does not append a queued user message until drain", () => {
    const bot = fakeBot("bot-a", "thread-a", true);
    const store = fakeStore([bot]);
    const queued = queueSteeredMessage(bot.id, bot.threadId, "hold that thought");
    expect(queued).toMatchObject({ id: expect.any(String) });
    expect(store.messages).toHaveLength(0);
    expect(_queuedCount("thread-a")).toBe(1);

    bot.busy = false;
    const run = vi.fn();
    drainSteeredMessages(store, run);
    expect(store.messages).toHaveLength(1);
    expect(store.messages[0]).toMatchObject({
      role: "user",
      kind: "text",
      text: "hold that thought",
      queueId: queued.id,
    });
    expect(store.messages[0]!.queued).toBeUndefined();
    expect(run).toHaveBeenCalledTimes(1);
    expect(_queuedCount("thread-a")).toBe(0);
  });

  it("allows Send now again after compaction only on the original turn", () => {
    const { id } = queueSteeredMessage("bot", "thread", "next");
    expect(bindQueuedInterrupt("bot", "thread", id, 4)).toBe(true);
    expect(bindQueuedInterrupt("bot", "thread", id, 4)).toBe(true);
    expect(bindQueuedInterrupt("bot", "thread", id, 5)).toBe(false);
    expect(bindQueuedInterrupt("bot", "thread", id, 6)).toBe(false);
  });

  it("keeps a stable client receipt while a send waits to drain", () => {
    const bot = fakeBot("bot-receipt", "thread-receipt", true);
    const store = fakeStore([bot]);
    const queued = queueSteeredMessage(bot.id, bot.threadId, "retry safely", {
      replyToId: "reply-1",
      sendId: "send_1234567890123456",
    });

    expect(queuedSteeredMessage(bot.id, bot.threadId, "send_1234567890123456")).toEqual({
      id: queued.id,
      text: "retry safely",
      replyToId: "reply-1",
    });
    expect(queuedSteeredMessage("other-bot", bot.threadId, "send_1234567890123456")).toBeNull();

    bot.busy = false;
    drainSteeredMessages(store, vi.fn());
    expect(store.messages[0]).toMatchObject({
      text: "retry safely",
      sendId: "send_1234567890123456",
      queueId: queued.id,
    });
    expect(queuedSteeredMessage(bot.id, bot.threadId, "send_1234567890123456")).toBeNull();
  });

  it("holds the queue while the bot is busy and drains it once when idle", () => {
    const bot = fakeBot("bot-b", "thread-b", true);
    const store = fakeStore([bot]);
    const first = queueSteeredMessage(bot.id, bot.threadId, "first note");
    const second = queueSteeredMessage(bot.id, bot.threadId, "second note");
    const run = vi.fn();

    drainSteeredMessages(store, run);
    expect(run).not.toHaveBeenCalled();
    expect(store.messages).toHaveLength(0);
    expect(_queuedCount("thread-b")).toBe(2);

    bot.busy = false;
    drainSteeredMessages(store, run);
    expect(run).toHaveBeenCalledTimes(1);
    const [botId, threadId, prompt, userMessage] = run.mock.calls[0];
    expect(botId).toBe("bot-b");
    expect(threadId).toBe("thread-b");
    // One queued send per settle — later lines wait for the next idle.
    expect(prompt).toBe("first note");
    expect(store.messages.map((m) => m.text)).toEqual(["first note"]);
    expect(store.messages.map((m) => m.queueId)).toEqual([first.id]);
    expect(userMessage.text).toBe("first note");
    expect(run.mock.calls[0][4]).toEqual([store.messages[0]!.id]);
    expect(store.messages.every((m) => !m.queued)).toBe(true);
    expect(_queuedCount("thread-b")).toBe(1);

    // Still working on the drained turn — the second line stays queued.
    bot.busy = true;
    drainSteeredMessages(store, run);
    expect(run).toHaveBeenCalledTimes(1);
    expect(_queuedCount("thread-b")).toBe(1);

    bot.busy = false;
    drainSteeredMessages(store, run);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1][2]).toBe("second note");
    expect(store.messages.map((m) => m.text)).toEqual(["first note", "second note"]);
    expect(store.messages.map((m) => m.queueId)).toEqual([first.id, second.id]);
    expect(run.mock.calls[1][3].text).toBe("second note");
    expect(_queuedCount("thread-b")).toBe(0);

    // drain-once: a third settle finds nothing and fires nothing
    drainSteeredMessages(store, run);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("drops a cancelled message so drain does not send it", () => {
    const bot = fakeBot("bot-cancel", "thread-cancel", true);
    const store = fakeStore([bot]);
    const first = queueSteeredMessage(bot.id, bot.threadId, "keep me");
    const second = queueSteeredMessage(bot.id, bot.threadId, "drop me");
    expect(cancelSteeredMessage(bot.id, second.id)).toMatchObject({ cancelled: true });
    expect(cancelSteeredMessage(bot.id, "missing")).toEqual({ cancelled: false, running: false });
    expect(_queuedCount("thread-cancel")).toBe(1);

    bot.busy = false;
    const run = vi.fn();
    drainSteeredMessages(store, run);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][2]).toBe("keep me");
    expect(store.messages.map((m) => m.queueId)).toEqual([first.id]);
    expect(_queuedCount("thread-cancel")).toBe(0);
  });

  it("keeps reply metadata and the provider-facing reply prompt while queued", () => {
    const bot = fakeBot("bot-reply", "thread-reply", true);
    const store = fakeStore([bot]);
    queueSteeredMessage(bot.id, bot.threadId, "That part", {
      replyToId: "original-message",
      prompt: "Reply context\nThat part",
    });
    bot.busy = false;
    const run = vi.fn();
    drainSteeredMessages(store, run);
    expect(store.messages[0]).toMatchObject({ text: "That part", replyToId: "original-message" });
    expect(run.mock.calls[0][2]).toBe("Reply context\nThat part");
  });

  it("cancels a pinned-task queue after the bot switches without crossing bot ownership", () => {
    const bot = fakeBot("bot-switch-cancel", "thread-original-cancel", true);
    const queued = queueSteeredMessage(bot.id, bot.threadId, "cancel on the old task");

    bot.threadId = "thread-new-cancel";
    expect(cancelSteeredMessage("some-other-bot", queued.id)).toEqual({ cancelled: false, running: false });
    expect(_queuedCount("thread-original-cancel")).toBe(1);
    expect(cancelSteeredMessage(bot.id, queued.id)).toMatchObject({ cancelled: true });
    expect(_queuedCount("thread-original-cancel")).toBe(0);
  });

  it("fires nothing when nothing is queued", () => {
    const run = vi.fn();
    drainSteeredMessages(fakeStore([fakeBot("bot-c", "thread-c", false)]), run);
    expect(run).not.toHaveBeenCalled();
  });

  it("drops the queue of a deleted bot without running it", () => {
    const bot = fakeBot("bot-d", "thread-d", true);
    queueSteeredMessage(bot.id, bot.threadId, "orphaned");
    const run = vi.fn();
    drainSteeredMessages(fakeStore([]), run);
    expect(run).not.toHaveBeenCalled();
    expect(_queuedCount("thread-d")).toBe(0);
  });

  it("does not append a room participation until drain, and never as a user line", () => {
    const skye = fakeBot("skye", "skye-1to1", true);
    const store = fakeStore([skye]);
    const queued = queueRoomParticipation(skye.id, "room-thread", { groupId: "room-two-bots" });
    expect(queued).toMatchObject({ id: expect.any(String) });
    expect(store.messages).toHaveLength(0);
    expect(_queuedCount("room-thread")).toBe(1);

    skye.busy = false;
    const run = vi.fn();
    drainSteeredMessages(store, run);
    expect(store.messages).toHaveLength(0);
    expect(run).toHaveBeenCalledTimes(1);
    const [botId, threadId, prompt, userMessage, excludeIds, room] = run.mock.calls[0];
    expect(botId).toBe("skye");
    expect(threadId).toBe("room-thread");
    expect(prompt).toBe("");
    expect(userMessage).toBeNull();
    expect(excludeIds).toEqual([]);
    expect(room).toEqual({ groupId: "room-two-bots", hop: 0 });
    expect(_queuedCount("room-thread")).toBe(0);

    drainSteeredMessages(store, run);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("carries a room instruction id through drain", () => {
    const skye = fakeBot("skye-instr", "skye-instr-1to1", true);
    const store = fakeStore([skye]);
    queueRoomParticipation(skye.id, "room-instr", { groupId: "room-instr", instructionId: "msg-1" });
    skye.busy = false;
    const run = vi.fn();
    drainSteeredMessages(store, run);
    expect(run.mock.calls[0][5]).toEqual({ groupId: "room-instr", hop: 0, instructionId: "msg-1" });
  });

  it("carries a room recheck and answered set through drain, unless a plain participation folds in", async () => {
    const skye = fakeBot("skye-ready", "skye-ready-1to1", true);
    const nova = fakeBot("nova-ready", "nova-ready-1to1", true);
    const store = fakeStore([skye, nova]);
    const ready = async () => false;
    const spoken = new Set(["kai"]);
    queueRoomParticipation(skye.id, "room-ready", { groupId: "room-ready", ready, spoken });
    queueRoomParticipation(skye.id, "room-ready", { groupId: "room-ready", ready: async () => true, spoken });
    queueRoomParticipation(nova.id, "room-plain", { groupId: "room-plain", ready, spoken });
    queueRoomParticipation(nova.id, "room-plain", { groupId: "room-plain" });
    skye.busy = false;
    nova.busy = false;
    const run = vi.fn();
    drainSteeredMessages(store, run);
    const [owed, plain] = run.mock.calls.map((call) => call[5]);
    expect([owed.groupId, await owed.ready(), owed.spoken]).toEqual(["room-ready", true, spoken]);
    expect([plain.groupId, plain.ready, plain.spoken]).toEqual(["room-plain", undefined, undefined]);
  });

  it("keeps chain hops from different asks, or none, in their own room participations", () => {
    const skye = fakeBot("skye-chain", "skye-chain-1to1", true);
    const store = fakeStore([skye]);
    queueRoomParticipation(skye.id, "room-chain", { groupId: "room-chain", hop: 1, chainAsk: "ask-from-sora" });
    queueRoomParticipation(skye.id, "room-chain", { groupId: "room-chain", hop: 1, chainAsk: "ask-from-mina" });
    queueRoomParticipation(skye.id, "room-chain", { groupId: "room-chain", hop: 1, chainAsk: "ask-from-mina" });
    queueRoomParticipation(skye.id, "room-chain", { groupId: "room-chain" });
    expect(_queuedCount("room-chain")).toBe(3);
    skye.busy = false;
    const run = vi.fn();
    for (let i = 0; i < 3; i++) drainSteeredMessages(store, run);
    expect(run.mock.calls.map((call) => call[5].chainAsk)).toEqual(["ask-from-sora", "ask-from-mina", undefined]);
  });

  it("passes a room dispatch-error hook through drain without appending", () => {
    const skye = fakeBot("skye-card", "skye-card-1to1", true);
    const store = fakeStore([skye]);
    const onDispatchError = vi.fn();
    queueRoomParticipation(skye.id, "room-card", { groupId: "room-card", onDispatchError });
    skye.busy = false;
    const run = vi.fn();
    drainSteeredMessages(store, run);
    expect(store.messages).toHaveLength(0);
    expect(run.mock.calls[0][5]).toMatchObject({ groupId: "room-card", hop: 0 });
    expect(run.mock.calls[0][5].onDispatchError).toBe(onDispatchError);
  });

  it("holds a room participation while the bot is busy and drains it once when idle", () => {
    const skye = fakeBot("skye-hold", "skye-hold-1to1", true);
    const store = fakeStore([skye]);
    queueRoomParticipation(skye.id, "room-hold", { groupId: "room-hold", hop: 1 });
    const run = vi.fn();
    drainSteeredMessages(store, run);
    expect(run).not.toHaveBeenCalled();
    expect(store.messages).toHaveLength(0);
    expect(_queuedCount("room-hold")).toBe(1);

    skye.busy = false;
    drainSteeredMessages(store, run);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][5]).toEqual({ groupId: "room-hold", hop: 1 });
    expect(_queuedCount("room-hold")).toBe(0);
  });

  it("coalesces another room queue for the same member so drain cannot double-fire", () => {
    const skye = fakeBot("skye-once", "skye-once-1to1", true);
    const store = fakeStore([skye]);
    const first = queueRoomParticipation(skye.id, "room-once", { groupId: "room-once" });
    const second = queueRoomParticipation(skye.id, "room-once", { groupId: "room-once", hop: 1 });
    expect(second.id).toBe(first.id);
    expect(_queuedCount("room-once")).toBe(1);

    skye.busy = false;
    const run = vi.fn();
    drainSteeredMessages(store, run);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][5]).toEqual({ groupId: "room-once", hop: 0 });
    drainSteeredMessages(store, run);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("lets two busy room members queue on the same thread independently", () => {
    const skye = fakeBot("skye-pair", "skye-pair-1to1", true);
    const nova = fakeBot("nova-pair", "nova-pair-1to1", true);
    const store = fakeStore([skye, nova]);
    queueRoomParticipation(skye.id, "room-pair", { groupId: "room-pair" });
    queueRoomParticipation(nova.id, "room-pair", { groupId: "room-pair" });
    expect(_queuedCount("room-pair")).toBe(2);

    skye.busy = false;
    const run = vi.fn();
    drainSteeredMessages(store, run);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0]).toBe("skye-pair");
    expect(_queuedCount("room-pair")).toBe(1);

    nova.busy = false;
    drainSteeredMessages(store, run);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1][0]).toBe("nova-pair");
    expect(_queuedCount("room-pair")).toBe(0);
  });

  it("drops only the stopped room's queued participations", () => {
    const skye = fakeBot("skye-stop", "skye-stop-1to1", true);
    const store = fakeStore([skye]);
    queueRoomParticipation(skye.id, "room-stop", { groupId: "group-stop" });
    queueSteeredMessage(skye.id, "room-stop", "keep the direct follow-up");
    queueRoomParticipation(skye.id, "room-other", { groupId: "group-other" });

    expect(cancelQueuedRoomParticipations("group-stop", "room-stop")).toBe(1);
    expect(_queuedCount("room-stop")).toBe(1);
    expect(_queuedCount("room-other")).toBe(1);
    expect(store.messages).toHaveLength(0);
  });

  it("wires the failed-start re-drain through continueQueuedDrainIfIdle", () => {
    const index = readFileSync(join(SERVER_DIR, "index.ts"), "utf8");
    expect(index).toContain("continueQueuedDrainIfIdle(store, botId, drainQueuedSends, botHasActiveTurn)");
    expect(index).toMatch(/drainSteeredMessages\(store,[\s\S]*?botHasActiveTurn\)/);
    expect(index).not.toMatch(/if \(!store\.bot\(botId\)\?\.busy\) drainQueuedSends\(\)/);
  });

  it("cancels a waiting send by client sendId as well as queue messageId", () => {
    const bot = fakeBot("bot-sendid-cancel", "thread-sendid-cancel", true);
    const queued = queueSteeredMessage(bot.id, bot.threadId, "hold", { sendId: "send_cancelbyid0001" });
    expect(cancelSteeredMessage(bot.id, "send_cancelbyid0001")).toMatchObject({ cancelled: true });
    expect(_queuedCount("thread-sendid-cancel")).toBe(0);
    expect(queuedSteeredMessage(bot.id, bot.threadId, "send_cancelbyid0001")).toBeNull();
    expect(queued.id).toEqual(expect.any(String));
  });

  it("records a cancel before enqueue so a late queue never drains", () => {
    const bot = fakeBot("bot-precancel", "thread-precancel", true);
    expect(cancelSteeredMessage(bot.id, "send_precancel000001")).toEqual({ cancelled: true });
    expect(isSendCancelled("send_precancel000001")).toBe(true);
    const queued = queueSteeredMessage(bot.id, bot.threadId, "too late", { sendId: "send_precancel000001" });
    expect(queued).toMatchObject({ skipped: true, cancelled: true });
    expect(_queuedCount("thread-precancel")).toBe(0);

    bot.busy = false;
    const run = vi.fn();
    drainSteeredMessages(fakeStore([bot]), run);
    expect(run).not.toHaveBeenCalled();
  });

  it("skips a cancelled sendId on drain and does not start that instruction", () => {
    const bot = fakeBot("bot-drain-skip", "thread-drain-skip", true);
    const store = fakeStore([bot]);
    queueSteeredMessage(bot.id, bot.threadId, "keep", { sendId: "send_keep0000000001" });
    queueSteeredMessage(bot.id, bot.threadId, "drop", { sendId: "send_drop0000000001" });
    markSendCancelled("send_drop0000000001");
    bot.busy = false;
    const run = vi.fn();
    drainSteeredMessages(store, run);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][2]).toBe("keep");
    expect(store.messages.map((message) => message.text)).toEqual(["keep"]);
  });

  it("keeps both identities of a running drained send", () => {
    markSendRunning("bot", "send_running00000001", "queued");
    for (const id of ["send_running00000001", "queued"]) {
      expect(cancelSteeredMessage("bot", id)).toEqual({ cancelled: false, running: true });
    }
    clearSendRunning("bot");
  });

  it("reports running instead of cancelled when that sendId already started", () => {
    const bot = fakeBot("bot-running-cancel", "thread-running-cancel", true);
    markSendRunning(bot.id, "send_running00000001");
    expect(cancelSteeredMessage(bot.id, "send_running00000001")).toEqual({
      cancelled: false,
      running: true,
    });
    clearSendRunning(bot.id);
    expect(cancelSteeredMessage(bot.id, "send_running00000001")).toEqual({ cancelled: true });
  });

  it("does not peel the next send while a startTurn claim is held and the bot is not busy yet", () => {
    const bot = fakeBot("bot-claimed", "thread-claimed", false);
    const store = fakeStore([bot]);
    queueSteeredMessage(bot.id, bot.threadId, "first");
    queueSteeredMessage(bot.id, bot.threadId, "second");
    const claimed = new Set<string>([bot.id]);
    const run = vi.fn();
    drainSteeredMessages(store, run, (id) => claimed.has(id));
    expect(run).not.toHaveBeenCalled();
    expect(_queuedCount("thread-claimed")).toBe(2);
  });

  it("does not re-drain while a startTurn claim is held even if the bot looks idle", () => {
    const bot = fakeBot("bot-claimed-idle", "thread-claimed-idle", false);
    const drain = vi.fn();
    continueQueuedDrainIfIdle(fakeStore([bot]), bot.id, drain, () => true);
    expect(drain).not.toHaveBeenCalled();
  });

  it("re-drains only when the failed start left the bot idle", () => {
    const bot = fakeBot("bot-busy-fail", "thread-busy-fail", false);
    const drain = vi.fn();
    continueQueuedDrainIfIdle(fakeStore([bot]), bot.id, drain);
    expect(drain).toHaveBeenCalledTimes(1);

    bot.busy = true;
    continueQueuedDrainIfIdle(fakeStore([bot]), bot.id, drain);
    expect(drain).toHaveBeenCalledTimes(1);
  });

  it("starts the next queued send after a failed start leaves the bot idle", async () => {
    const bot = fakeBot("bot-fail-next", "thread-fail-next", true);
    const store = fakeStore([bot]);
    queueSteeredMessage(bot.id, bot.threadId, "first");
    queueSteeredMessage(bot.id, bot.threadId, "second");
    bot.busy = false;

    const prompts: string[] = [];
    const drain = () => {
      drainSteeredMessages(store, (_botId, _threadId, prompt) => {
        void Promise.reject(new Error("provider unavailable")).catch(() => {
          prompts.push(prompt);
          continueQueuedDrainIfIdle(store, bot.id, drain);
        });
      });
    };
    drain();
    await vi.waitFor(() => expect(prompts).toEqual(["first", "second"]));
    expect(store.messages.map((message) => message.text)).toEqual(["first", "second"]);
    expect(_queuedCount("thread-fail-next")).toBe(0);
  });

  it("takes waiting sends in order for a dispatching turn so drain cannot run them again", () => {
    const bot = fakeBot("bot-fold", "thread-fold", false);
    const store = fakeStore([bot]);
    const claim = queueMark();
    const first = queueSteeredMessage(bot.id, bot.threadId, "one", { prompt: "prompt one" });
    queueSteeredMessage(bot.id, bot.threadId, "dropped", { sendId: "send_cancelled_12345" });
    const second = queueSteeredMessage(bot.id, bot.threadId, "two", { replyToId: "r1", sendId: "send_kept_1234567890" });
    queueRoomParticipation(bot.id, bot.threadId, { groupId: "g1" });
    markSendCancelled("send_cancelled_12345");

    expect(takeQueuedSteers("other-bot", bot.threadId, claim)).toEqual([]);
    expect(takeQueuedSteers(bot.id, bot.threadId, claim)).toEqual([
      { id: first.id, text: "one", prompt: "prompt one", replyToId: undefined, sendId: undefined },
      { id: second.id, text: "two", prompt: "two", replyToId: "r1", sendId: "send_kept_1234567890" },
    ]);
    expect(queuedSteeredMessage(bot.id, bot.threadId, "send_kept_1234567890")).toBeNull();
    expect(_queuedCount(bot.threadId)).toBe(1);

    const run = vi.fn();
    drainSteeredMessages(store, run);
    expect(store.messages).toHaveLength(0);
    expect(run).toHaveBeenCalledWith(bot.id, bot.threadId, "", null, [], { groupId: "g1", hop: 0 });
  });

  it("folds a prep send for an engine with no queueing or steer", () => {
    const bot = fakeBot("bot-fold-plain", "thread-fold-plain", false);
    const store = fakeStore([bot]);
    const claim = queueMark();
    const queued = queueSteeredMessage(bot.id, bot.threadId, "two", { sendId: "send_plain_1234567890", prompt: "prompt two" });

    expect(foldQueuedSends(store, bot.id, bot.threadId, claim)).toEqual(["prompt two"]);
    expect(store.messages).toMatchObject([
      { role: "user", text: "two", sendId: "send_plain_1234567890", queueId: queued.id, steered: true },
    ]);
    expect(_queuedCount(bot.threadId)).toBe(0);
  });

  it("folds held sends with when they were sent and whether they waited", () => {
    const bot = fakeBot("bot-fold-wait", "thread-fold-wait", false);
    const store = fakeStore([bot]);
    const claim = queueMark();
    queueSteeredMessage(bot.id, bot.threadId, "plain", { sendId: "send_plain_0987654321", prompt: "plain", actedAt: 2_000, sendSeq: 5 });
    queueSteeredMessage(bot.id, bot.threadId, "blind", { sendId: "send_blind_0987654321", prompt: "blind", actedAt: 3_000, waited: true });
    expect(foldQueuedSends(store, bot.id, bot.threadId, claim)).toEqual(["plain", "blind"]);
    expect(store.messages).toMatchObject([{ text: "plain", actedAt: 2_000, sendSeq: 5 }, { text: "blind", actedAt: 3_000, waited: true }]);
    expect(store.messages[0]!.waited).toBeUndefined();
  });

  it("folds sends queued during turn setup into the dispatching turn in send order", () => {
    const bot = fakeBot("bot-fold-setup", "thread-fold-setup", true);
    const store = fakeStore([bot]);
    const claim = queueMark();
    expect(foldQueuedSends(store, bot.id, bot.threadId, claim)).toEqual([]);

    const a = queueSteeredMessage(bot.id, bot.threadId, "a", { sendId: "send_setup_a_1234567", prompt: "prompt a" });
    const b = queueSteeredMessage(bot.id, bot.threadId, "b", { sendId: "send_setup_b_1234567", prompt: "prompt b" });
    const late = foldQueuedSends(store, bot.id, bot.threadId, claim);

    expect(["turn text", ...late].join("\n\n")).toBe("turn text\n\nprompt a\n\nprompt b");
    expect(store.messages.map((m) => [m.text, m.queueId, m.sendId])).toEqual([
      ["a", a.id, "send_setup_a_1234567"],
      ["b", b.id, "send_setup_b_1234567"],
    ]);
    const run = vi.fn();
    drainSteeredMessages(store, run);
    expect(run).not.toHaveBeenCalled();
  });

  it("folds none of the leftover sends into a drain-started turn", () => {
    const bot = fakeBot("bot-fold-drain", "thread-fold-drain", false);
    const store = fakeStore([bot]);
    queueSteeredMessage(bot.id, bot.threadId, "one");
    queueSteeredMessage(bot.id, bot.threadId, "two");
    queueSteeredMessage(bot.id, bot.threadId, "three");

    const folds: string[][] = [];
    drainSteeredMessages(store, (botId, threadId) => {
      const claim = queueMark();
      folds.push(foldQueuedSends(store, botId, threadId, claim));
      queueSteeredMessage(botId, threadId, "during prep");
      folds.push(foldQueuedSends(store, botId, threadId, claim));
    });

    expect(folds).toEqual([[], []]);
    expect(store.messages.map((m) => m.text)).toEqual(["one"]);
    expect(_queuedCount(bot.threadId)).toBe(3);
  });

  it("a steering engine's drain-started turn takes the sends waiting behind its first", () => {
    const bot = fakeBot("bot-fold-steer", "thread-fold-steer", false);
    const store = fakeStore([bot]);
    queueSteeredMessage(bot.id, bot.threadId, "Yes, build it", { answersCard: "card-1" });
    queueSteeredMessage(bot.id, bot.threadId, "typed after the tap", { sendId: "send_typedafterthetap1" });
    queueSteeredMessage(bot.id, bot.threadId, "and one more", { sendId: "send_andonemoreline12" });

    const folds: string[][] = [];
    drainSteeredMessages(store, (botId, threadId) => {
      folds.push(foldPeerQueuedSends(store as never, botId, threadId, queueMark(), true));
    });

    expect(folds).toEqual([["typed after the tap", "and one more"]]);
    expect(store.messages).toMatchObject([
      { text: "Yes, build it", answersCard: "card-1" },
      { text: "typed after the tap", sendId: "send_typedafterthetap1", queueId: expect.any(String), steered: true },
      { text: "and one more", sendId: "send_andonemoreline12", queueId: expect.any(String), steered: true },
    ]);
    expect(_queuedCount(bot.threadId)).toBe(0);
  });

  it.each([{ after: true }, { syncUntil: Date.now() + 60_000 }])("a steering engine's turn leaves sends behind a held one waiting: %o", (hold) => {
    const bot = fakeBot("bot-fold-held", "thread-fold-held", false);
    const store = fakeStore([bot]);
    queueSteeredMessage(bot.id, bot.threadId, "held", hold);
    queueSteeredMessage(bot.id, bot.threadId, "plain");
    expect(foldPeerQueuedSends(store as never, bot.id, bot.threadId, queueMark(), true)).toEqual([]);
    expect(_queuedCount(bot.threadId)).toBe(2);
  });

  it("stops a promotion at a hold with no saved model", () => {
    const bot = fakeBot("bot-held", "thread-held", false);
    const store = fakeStore([bot]);
    queueSteeredMessage(bot.id, bot.threadId, "held", { after: true });
    queueSteeredMessage(bot.id, bot.threadId, "later", { selection: bot.modelSelection, promoted: true });
    expect(foldQueuedSends(store, bot.id, bot.threadId, queueMark(), undefined, true)).toEqual([]);
    expect(_queuedCount(bot.threadId)).toBe(2);
  });

  it("a steering engine's turn takes a held send when sync is off", () => {
    const bot = fakeBot("bot-fold-synced", "thread-fold-synced", false);
    const store = fakeStore([bot]);
    queueSteeredMessage(bot.id, bot.threadId, "line 1", { syncUntil: 1 });
    queueSteeredMessage(bot.id, bot.threadId, "line 2", { syncUntil: 1 });
    syncHold.initialize(() => {}, () => false);
    const folds: string[][] = [];
    drainSteeredMessages(store, (botId, threadId) => {
      folds.push(foldPeerQueuedSends(store as never, botId, threadId, queueMark(), true));
    });
    expect(folds).toEqual([["line 2"]]);
    expect(_queuedCount(bot.threadId)).toBe(0);
  });

  it("a send queued to go after the turn waits, while a plain one sent next joins it", () => {
    const bot = fakeBot("bot-fold-after", "thread-fold-after", false);
    const store = fakeStore([bot]);
    const claim = queueMark();
    queueSteeredMessage(bot.id, bot.threadId, "step 1", { after: true });
    queueSteeredMessage(bot.id, bot.threadId, "step 2");
    expect(foldPeerQueuedSends(store as never, bot.id, bot.threadId, claim, true)).toEqual(["step 2"]);
    expect(_queuedCount(bot.threadId)).toBe(1);
  });

  it("drains only one queue per bot per settle so a 1:1 and a room wait cannot double-fire", () => {
    const skye = fakeBot("skye-both", "skye-both-1to1", true);
    const store = fakeStore([skye]);
    queueSteeredMessage(skye.id, skye.threadId, "1:1 follow-up");
    queueRoomParticipation(skye.id, "room-both", { groupId: "room-both" });
    skye.busy = false;
    const run = vi.fn();
    drainSteeredMessages(store, run);
    expect(run).toHaveBeenCalledTimes(1);

    drainSteeredMessages(store, run);
    expect(run).toHaveBeenCalledTimes(2);
    const kinds = run.mock.calls.map((call) => (call[5] ? "room" : "steer"));
    expect(kinds.sort()).toEqual(["room", "steer"]);
    expect(_queuedCount(skye.threadId)).toBe(0);
    expect(_queuedCount("room-both")).toBe(0);
  });

});

// ── e2e: the real server on the gated fake ACP fleet ───────────────────
describe("steer-queue e2e (fake ACP fleet)", () => {
  let child: ChildProcess;
  let home: string;
  let stderr = "";
  let drainGate: string;
  let stopGate: string;
  let roomBusyGate: string;
  let stopRpcDump: string;
  let prepGate: string;
  let prepRpcDump: string;

  /** the command payloads these tests POST/PATCH */
  type ApiBody = Record<string, unknown>;

  const api = async (method: string, path: string, body?: ApiBody): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };

  const botById = async (id: string) =>
    (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === id);

  const echoes = (bot: any): any[] =>
    bot.messages.filter((m: any) => m.role === "bot" && m.kind === "text" && m.text?.startsWith("echo: "));

  const until = async (probe: () => Promise<boolean>, what: string, timeoutMs = 30_000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await probe()) return;
      if (Date.now() > deadline) throw new Error(`${what} never happened. stderr: ${stderr.slice(-2000)}`);
      await new Promise((r) => setTimeout(r, 200));
    }
  };

  const newBot = async (instanceId: string, name: string, model = "fake-model") => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${bot.id}`, { name, modelSelection: { instanceId, model } });
    return bot;
  };

  beforeAll(async () => {
    chmodSync(FAKE_CLI, 0o755);
    chmodSync(FAKE_MSP_CLI, 0o755);
    home = createFixtureHome("omb-steer-test-");
    mkdirSync(join(home, ".grok"), { recursive: true });
    writeFileSync(join(home, ".grok", "auth.json"), JSON.stringify({ account: { key: "test-key" } }));
    mkdirSync(join(home, ".orbit"), { recursive: true });
    mkdirSync(join(home, "gates"), { recursive: true });
    drainGate = join(home, "gates", "drain.gate");
    stopGate = join(home, "gates", "stop.gate");
    roomBusyGate = join(home, "gates", "room-busy.gate");
    stopRpcDump = join(home, "gates", "stop.rpc");
    prepGate = join(home, "gates", "prep.gate");
    prepRpcDump = join(home, "gates", "prep.rpc");
    writeFileSync(
      join(home, ".orbit", "config.json"),
      JSON.stringify({
        instances: {
          steer: {
            driver: "museAgent",
            environment: { FAKE_MSP_MODE: "echo-gated", FAKE_MSP_GATE_FILE: drainGate, META_API_KEY: "fixture-meta-key" },
            config: { cli: FAKE_MSP_CLI, fullAuto: true },
          },
          grokResultFirst: {
            driver: "grokAgent",
            environment: { FAKE_ACP_MODE: "steer-result-first", FAKE_ACP_RPC_DUMP: join(home, "grokResultFirst.rpc") },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
          grokOriginalFirst: {
            driver: "grokAgent",
            environment: { FAKE_ACP_MODE: "steer-original-first", FAKE_ACP_RPC_DUMP: join(home, "grokOriginalFirst.rpc") },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
          // the RPC dump lets the interrupt test wait for turn/start to
          // be in flight — interrupting earlier would be a no-op on a turn
          // the driver has not registered yet
          steerStop: {
            driver: "museAgent",
            environment: {
              FAKE_MSP_MODE: "echo-gated",
              FAKE_MSP_GATE_FILE: stopGate,
              FAKE_MSP_RPC_DUMP: stopRpcDump,
              META_API_KEY: "fixture-meta-key",
            },
            config: { cli: FAKE_MSP_CLI, fullAuto: true },
          },
          // Immediate echo — the free room member while another bot is gated.
          steerNow: {
            driver: "grokAgent",
            environment: { FAKE_ACP_MODE: "echo-gated", FAKE_ACP_UNTAGGED: "1" },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
          // a steerable engine whose reload can be held pending, parking the
          // next turn in preparation before busy flips
          steerPrep: {
            driver: "grokAgent",
            environment: { FAKE_ACP_MODE: "echo-gated", FAKE_ACP_GATE_FILE: prepGate, FAKE_ACP_RPC_DUMP: prepRpcDump },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
          steerRoomBusy: {
            driver: "grokAgent",
            environment: { FAKE_ACP_MODE: "echo-gated", FAKE_ACP_UNTAGGED: "1", FAKE_ACP_GATE_FILE: roomBusyGate },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
        },
      }),
    );

    const env: NodeJS.ProcessEnv = {
      HOME: home,
      USERPROFILE: home,
      OMB_PORT: String(PORT),
    };
    if (process.env.PATH) env.PATH = process.env.PATH;
    // Without SystemRoot, winsock fails to initialize in the child.
    if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: join(SERVER_DIR, ".."),
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stderr!.on("data", (c) => (stderr += c));

    const deadline = Date.now() + 20_000;
    for (;;) {
      try {
        const res = await fetch(`${BASE}/api/health`);
        if (res.ok) break;
      } catch {
        /* not up yet */
      }
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
      if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
      await new Promise((r) => setTimeout(r, 150));
    }
  }, 30_000);

  afterEach(() => {
    for (const file of [drainGate, stopGate, stopRpcDump]) rmSync(file, { force: true });
  });

  afterAll(async () => {
    child?.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      if (!child || child.exitCode !== null) return resolve();
      child.on("close", () => resolve());
      setTimeout(() => (child.kill("SIGKILL"), resolve()), 5_000).unref?.();
    });
    removeTestData(home);
  });

  it.each(["grokResultFirst", "grokOriginalFirst"])("records a %s steer once, in order, without queue fallback", async (instanceId) => {
    const created = await newBot(instanceId, instanceId);
    const dump = join(home, `${instanceId}.rpc`);
    expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "first" })).status).toBe(202);
    await until(async () => existsSync(dump) && readFileSync(dump, "utf8").includes("session/prompt"), "the original prompt");
    const receipt = await api("POST", `/api/bots/${created.id}/messages`, { text: "extra", sendId: `${instanceId}-extra` });
    expect(receipt.status).toBe(202);
    expect(receipt.body.steered).toBe(true);
    expect(receipt.body.queued).toBeUndefined();
    await until(async () => !(await botById(created.id)).busy, "the follow-up to finish");
    const bot = await botById(created.id);
    const lines = bot.messages
      .filter((m: Message) => m.kind === "text" && /working|extra/.test(m.text ?? ""))
      .map((m: Message) => `${m.role}:${m.text?.includes("extra") ? "extra" : "working"}`);
    expect(lines).toEqual(["bot:working", "user:extra", "bot:extra"]);
  });

  it(
    "queues sends while busy and drains them as separate attended turns",
    async () => {
      const bot = await newBot("steer", "Steerable", "muse-spark-1.3");

      // the first send starts a turn that stays open until the gate exists
      const first = await api("POST", `/api/bots/${bot.id}/messages`, { text: "first task please" });
      expect(first.status).toBe(202);
      expect(first.body.queued).toBeUndefined();
      expect((await botById(bot.id)).busy).toBe(true);

      // sends while busy stay off the transcript so they cannot become the leaf
      const second = await api("POST", `/api/bots/${bot.id}/messages`, { text: "steer two" });
      expect(second.status).toBe(202);
      expect(second.body).toMatchObject({ ok: true, queued: true });
      const third = await api("POST", `/api/bots/${bot.id}/messages`, { text: "steer three" });
      expect(third.body.queued).toBe(true);

      let snapshot = await botById(bot.id);
      expect(snapshot.busy).toBe(true);
      expect(snapshot.messages.filter((m: any) => m.role === "user").map((m: any) => m.text)).toEqual([
        "first task please",
      ]);
      expect(echoes(snapshot)).toHaveLength(0); // nothing has answered yet

      // open the gate: turn 1 settles, then each queued send runs its own turn
      writeFileSync(drainGate, "open");
      await until(async () => {
        snapshot = await botById(bot.id);
        return !snapshot.busy && echoes(snapshot).length >= 3;
      }, "the queued turns");

      const replies = echoes(snapshot);
      // two queued messages → two drained turns — not one joined prompt
      expect(replies).toHaveLength(3);
      expect(replies[0].text).toContain("first task please");
      expect(replies[1].text).toContain("steer two");
      expect(replies[1].text).not.toContain("steer three");
      expect(replies[2].text).toContain("steer three");
      expect(replies[2].text).not.toContain("steer two\nsteer three");
      // ...and each is an ordinary attended turn: no webhook untrusted-data
      // framing, no rewind replay wrapper
      expect(replies[1].text).not.toContain("authenticated external webhook");
      expect(replies[1].text).not.toContain("[The user rewound");
      // drain appends each queued line just before its own turn
      const userTexts = snapshot.messages.filter((m: any) => m.role === "user").map((m: any) => m.text);
      expect(userTexts).toEqual(["first task please", "steer two", "steer three"]);
      expect(snapshot.messages.some((m: any) => m.queued)).toBe(false);

      // an idle send with an empty queue runs one normal turn — the drain
      // adds nothing behind it
      const followUp = await api("POST", `/api/bots/${bot.id}/messages`, { text: "plain follow-up" });
      expect(followUp.body.queued).toBeUndefined();
      await until(async () => {
        snapshot = await botById(bot.id);
        return !snapshot.busy && echoes(snapshot).length >= 4;
      }, "the follow-up turn");
      expect(echoes(snapshot)).toHaveLength(4);
    },
    60_000,
  );

  it(
    "queues after-turn sends while busy and drains them as separate attended turns",
    async () => {
      const bot = await newBot("steer", "Steerable", "muse-spark-1.3");

      // the first send starts a turn that stays open until the gate exists
      const first = await api("POST", `/api/bots/${bot.id}/messages`, { text: "first task please" });
      expect(first.status).toBe(202);
      expect(first.body.queued).toBeUndefined();
      expect((await botById(bot.id)).busy).toBe(true);

      // sends while busy stay off the transcript so they cannot become the leaf
      const second = await api("POST", `/api/bots/${bot.id}/messages`, { text: "steer two", deliver: "after" });
      expect(second.status).toBe(202);
      expect(second.body).toMatchObject({ ok: true, queued: true });
      const third = await api("POST", `/api/bots/${bot.id}/messages`, { text: "steer three", deliver: "after" });
      expect(third.body.queued).toBe(true);

      let snapshot = await botById(bot.id);
      expect(snapshot.busy).toBe(true);
      expect(snapshot.messages.filter((m: any) => m.role === "user").map((m: any) => m.text)).toEqual([
        "first task please",
      ]);
      expect(echoes(snapshot)).toHaveLength(0); // nothing has answered yet

      // open the gate: turn 1 settles, then each queued send runs its own turn
      writeFileSync(drainGate, "open");
      await until(async () => {
        snapshot = await botById(bot.id);
        return !snapshot.busy && echoes(snapshot).length >= 3;
      }, "the queued turns");

      const replies = echoes(snapshot);
      // two queued messages → two drained turns — not one joined prompt
      expect(replies).toHaveLength(3);
      expect(replies[0].text).toContain("first task please");
      expect(replies[1].text).toContain("steer two");
      expect(replies[1].text).not.toContain("steer three");
      expect(replies[2].text).toContain("steer three");
      expect(replies[2].text).not.toContain("steer two\nsteer three");
      // ...and each is an ordinary attended turn: no webhook untrusted-data
      // framing, no rewind replay wrapper
      expect(replies[1].text).not.toContain("authenticated external webhook");
      expect(replies[1].text).not.toContain("[The user rewound");
      // drain appends each queued line just before its own turn
      const userTexts = snapshot.messages.filter((m: any) => m.role === "user").map((m: any) => m.text);
      expect(userTexts).toEqual(["first task please", "steer two", "steer three"]);
      expect(snapshot.messages.some((m: any) => m.queued)).toBe(false);

      // an idle send with an empty queue runs one normal turn — the drain
      // adds nothing behind it
      const followUp = await api("POST", `/api/bots/${bot.id}/messages`, { text: "plain follow-up" });
      expect(followUp.body.queued).toBeUndefined();
      await until(async () => {
        snapshot = await botById(bot.id);
        return !snapshot.busy && echoes(snapshot).length >= 4;
      }, "the follow-up turn");
      expect(echoes(snapshot)).toHaveLength(4);
    },
    60_000,
  );

  const checkStopped = async (bot: { id: string }) => {
    // busy holds through the interrupt grace, so idle means the turn settled
    await until(async () => !(await botById(bot.id)).busy, "the interrupted turn to settle");
    // a drained turn would answer once the gate opens
    writeFileSync(stopGate, "open");
    await new Promise((resolve) => setTimeout(resolve, 500));
    const snapshot = await botById(bot.id);
    expect(snapshot.busy).toBe(false);
    expect(echoes(snapshot)).toHaveLength(0);
    expect(snapshot.messages.some((m: any) => m.text === "after stop please")).toBe(false);
  };

  it(
    "hands a plain send back on an interrupt instead of draining it",
    async () => {
      const bot = await newBot("steerStop", "Stoppable", "muse-spark-1.3");

      const first = await api("POST", `/api/bots/${bot.id}/messages`, { text: "long job" });
      expect(first.status).toBe(202);
      expect((await botById(bot.id)).busy).toBe(true);

      const queued = await api("POST", `/api/bots/${bot.id}/messages`, { text: "after stop please" });
      expect(queued.body.queued).toBe(true);

      // wait for the prompt to be genuinely in flight before stopping it
      await until(async () => {
        try {
          return readFileSync(stopRpcDump, "utf8").includes("turn/start");
        } catch {
          return false;
        }
      }, "the hung prompt");
      const stopped = await api("POST", `/api/bots/${bot.id}/interrupt`);
      expect(stopped.status).toBe(200);
      expect(stopped.body.returned).toEqual([
        { threadId: queued.body.threadId, queueId: queued.body.queueId, text: "after stop please" },
      ]);

      await checkStopped(bot);
    },
    60_000,
  );

  it(
    "hands the queue back on an interrupt instead of draining it",
    async () => {
      const bot = await newBot("steerStop", "Stoppable", "muse-spark-1.3");

      const first = await api("POST", `/api/bots/${bot.id}/messages`, { text: "long job" });
      expect(first.status).toBe(202);
      expect((await botById(bot.id)).busy).toBe(true);

      const queued = await api("POST", `/api/bots/${bot.id}/messages`, { text: "after stop please", deliver: "after" });
      expect(queued.body.queued).toBe(true);

      // wait for the prompt to be genuinely in flight before stopping it
      await until(async () => {
        try {
          return readFileSync(stopRpcDump, "utf8").includes("turn/start");
        } catch {
          return false;
        }
      }, "the hung prompt");
      const stopped = await api("POST", `/api/bots/${bot.id}/interrupt`);
      expect(stopped.status).toBe(200);
      expect(stopped.body.returned).toEqual([
        { threadId: queued.body.threadId, queueId: queued.body.queueId, text: "after stop please" },
      ]);

      await checkStopped(bot);
    },
    60_000,
  );

  it(
    "folds a send made while the turn prepares into that turn, before its reply",
    async () => {
      const holder = await newBot("steerPrep", "Holder");
      const bot = await newBot("steerPrep", "Preparing");

      expect((await api("POST", `/api/bots/${holder.id}/messages`, { text: "hold the engine" })).status).toBe(202);
      await until(async () => {
        try {
          return readFileSync(prepRpcDump, "utf8").includes("session/prompt");
        } catch {
          return false;
        }
      }, "the holding prompt");
      // a config change waits for the holder's turn, and so does the next dispatch
      const configPath = join(home, ".orbit", "config.json");
      const config = JSON.parse(readFileSync(configPath, "utf8"));
      config.instances.steerPrep.config.cli = `${SERVER_DIR}/testing/../testing/fake-acp-cli.ts`;
      writeFileSync(configPath, JSON.stringify(config));
      expect((await api("PUT", "/api/config", { xai: { key: "fixture-reload" } })).status).toBe(200);

      const first = api("POST", `/api/bots/${bot.id}/messages`, { text: "prep first" });
      // the edit of a switch refuses while a turn-start claim is held, before it looks up the message
      await until(
        async () => /is working/.test((await api("POST", `/api/bots/${bot.id}/messages/none/edit`, { text: "probe", expectedSelection: true })).body.error),
        "the preparing turn's claim",
      );
      expect((await botById(bot.id)).busy).toBe(false);
      const go = await api("POST", `/api/bots/${bot.id}/messages`, { text: "prep go" });
      expect(go.body).toMatchObject({ ok: true, queued: true });

      writeFileSync(prepGate, "open");
      expect((await first).status).toBe(202);
      let snapshot: any;
      await until(async () => {
        snapshot = await botById(bot.id);
        return !snapshot.busy && echoes(snapshot).length >= 1;
      }, "the preparing turn");
      await new Promise((resolve) => setTimeout(resolve, 500));
      snapshot = await botById(bot.id);

      const lines = snapshot.messages
        .filter((m: any) => m.kind === "text")
        .map((m: any) => (m.role === "user" ? `user:${m.text}` : "bot:echo"));
      expect(lines).toEqual(["user:prep first", "user:prep go", "bot:echo"]);
      const reply = echoes(snapshot)[0].text as string;
      expect(reply.indexOf("prep first")).toBeLessThan(reply.indexOf("prep go"));
      expect(snapshot.messages.find((m: any) => m.text === "prep go")).toMatchObject({ steered: true, queueId: go.body.queueId });
    },
    60_000,
  );

  const roomWorking = async (id: string) => (await api("GET", "/api/bots")).body.groups.find((group: any) => group.id === id)?.working;
  const holdOtherRoom = async (botId: string) => {
    const room = (await api("POST", "/api/groups", {
      name: "First room", memberIds: [botId], setup: { bulletin: "", defaultResponder: { kind: "member", botId } },
    })).body.group;
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "first room" })).status).toBe(202);
    await until(() => roomWorking(room.id), "the first room to start");
    return room.id;
  };

  it(
    "queues a busy room member and lets the free member answer now",
    async () => {
      const skye = await newBot("steerRoomBusy", "Skye");
      const nova = await newBot("steerNow", "Nova");
      const room = (
        await api("POST", "/api/groups", {
          name: "Two bots",
          memberIds: [skye.id, nova.id],
          setup: { bulletin: "", defaultResponder: { kind: "everyone" } },
        })
      ).body.group;

      const other = await holdOtherRoom(skye.id);

      const sent = await api("POST", `/api/groups/${room.id}/messages`, { text: "안뇽" });
      expect(sent.status).toBe(202);

      let snapshot: any;
      await until(async () => {
        snapshot = (await api("GET", "/api/bots")).body;
        const group = snapshot.groups.find((candidate: any) => candidate.id === room.id);
        const novaReply = group?.messages.some(
          (message: any) => message.role === "bot" && message.kind === "text" && message.from?.botId === nova.id,
        );
        return Boolean(novaReply) && !snapshot.groups.find((candidate: any) => candidate.id === room.id)?.working;
      }, "Nova's room reply while Skye is busy");

      const group = snapshot.groups.find((candidate: any) => candidate.id === room.id);
      expect(
        group.messages.some((message: any) => message.tool?.name?.includes("skipped this round")),
      ).toBe(false);
      expect(
        group.messages.filter(
          (message: any) => message.role === "bot" && message.kind === "text" && message.from?.botId === skye.id,
        ),
      ).toHaveLength(0);
      expect(await roomWorking(other)).toBe(true);

      writeFileSync(roomBusyGate, "open");
      await until(async () => {
        snapshot = (await api("GET", "/api/bots")).body;
        const current = snapshot.groups.find((candidate: any) => candidate.id === room.id);
        const skyeReplies = current?.messages.filter(
          (message: any) => message.role === "bot" && message.kind === "text" && message.from?.botId === skye.id,
        ) ?? [];
        const skyeBusy = snapshot.groups.find((candidate: any) => candidate.id === other)?.working;
        return !skyeBusy && !current?.working && skyeReplies.length >= 1;
      }, "Skye's queued room turn");

      const drained = snapshot.groups.find((candidate: any) => candidate.id === room.id);
      expect(
        drained.messages.some((message: any) => message.tool?.name?.includes("skipped this round")),
      ).toBe(false);
      expect(
        drained.messages.filter(
          (message: any) => message.role === "bot" && message.kind === "text" && message.from?.botId === skye.id,
        ),
      ).toHaveLength(1);
      expect(
        drained.messages.filter(
          (message: any) => message.role === "bot" && message.kind === "text" && message.from?.botId === nova.id,
        ).length,
      ).toBeGreaterThanOrEqual(1);
    },
    60_000,
  );

  it(
    "cancels a queued room member when the room is stopped after another reply",
    async () => {
      rmSync(roomBusyGate, { force: true });
      const skye = await newBot("steerRoomBusy", "Skye");
      const nova = await newBot("steerNow", "Nova");
      const room = (
        await api("POST", "/api/groups", {
          name: "Stopped queued room",
          memberIds: [skye.id, nova.id],
          setup: { bulletin: "", defaultResponder: { kind: "everyone" } },
        })
      ).body.group;

      try {
        const other = await holdOtherRoom(skye.id);
        expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "reply once" })).status).toBe(202);

        let snapshot: any;
        await until(async () => {
          snapshot = (await api("GET", "/api/bots")).body;
          const current = snapshot.groups.find((candidate: any) => candidate.id === room.id);
          return Boolean(current?.messages.some(
            (message: any) => message.role === "bot" && message.kind === "text" && message.from?.botId === nova.id,
          )) && !current?.working && snapshot.groups.find((candidate: any) => candidate.id === other)?.working;
        }, "Nova's reply while Skye is queued");

        expect((await api("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId })).status).toBe(200);
        writeFileSync(roomBusyGate, "open");
        await until(async () => !(await roomWorking(other)), "Skye's first room");
        await new Promise((resolve) => setTimeout(resolve, 250));

        snapshot = (await api("GET", "/api/bots")).body;
        const current = snapshot.groups.find((candidate: any) => candidate.id === room.id);
        expect(current?.working).toBe(false);
        expect(current?.messages.some(
          (message: any) => message.role === "bot" && message.kind === "text" && message.from?.botId === skye.id,
        )).toBe(false);
      } finally {
        await api("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId }).catch(() => undefined);
        await api("DELETE", `/api/groups/${room.id}`);
        await api("POST", `/api/bots/${skye.id}/interrupt`).catch(() => undefined);
        await api("DELETE", `/api/bots/${skye.id}`);
        await api("DELETE", `/api/bots/${nova.id}`);
      }
    },
    60_000,
  );
});
