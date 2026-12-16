import { readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createBotChatRoutes } from "./bot-chat-routes.ts";
import { DATA_DIR } from "./config.ts";
import { prepareModelContext, routineCardsSinceLastUserTurn } from "./context-compaction.ts";
import type { RuntimeEvent } from "./contracts.ts";
import { endsNoteWindow } from "./pane-wake.ts";
import { quickAnswersSinceLastUserTurn, quickAnswersTaken, quickAskThreads, recoverQuickAsks } from "./quick-ask.ts";
import { bootRowsNow } from "./testing/boot-rows.ts";
import { coldQuickAsks } from "./cold-thread.ts";
import { createStartupTiming } from "./startup-timing.ts";
import { SendSequencer } from "./send-idempotency.ts";
import { drainSteeredMessages, _queuedCount, _resetSteerQueue } from "./steer-queue.ts";
import { Store, type Message } from "./store.ts";
import { turnAddedMessage } from "./turn-reply.ts";

afterEach(() => {
  _resetSteerQueue();
  vi.restoreAllMocks();
});

const QUESTION = "what port is in the server config?";

function harness(opts: { busy?: boolean; consumed?: boolean; queueing?: boolean; restart?: (store: Store, threadId: string) => void } = {}) {
  const selection = { instanceId: "claude", model: "opus", effort: "max" as const };
  let store = new Store(() => selection);
  const bot = store.createBot({}, { seedMessages: false });
  store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "build the settings page" });
  // the rows the last run left, read by a fresh store as after a restart
  if (opts.restart) {
    opts.restart(store, bot.threadId);
    store = new Store(() => selection);
  }
  if (opts.busy !== false) store.setActivity(bot.id, "working", bot.threadId);
  const steer = vi.fn(async (_threadId: string, _text: string, consumed?: (taken: boolean) => void) => {
    consumed?.(true);
    return true;
  });
  const adapter = { capabilities: { queueing: opts.queueing !== false, steerConsumed: opts.consumed === true }, steer, interruptTurn: vi.fn(async () => {}) };
  const instance = { instanceId: "claude", driverKind: "claudeAgent", adapter, generateText: vi.fn(async () => "") };
  const startTurn = vi.fn(async () => ({}));
  const noop = () => {};
  const routes = createBotChatRoutes({
    cfg: {}, threadSyncGate: { enabled: false }, store, registry: new Map([["claude", instance]]),
    wireBot: () => ({}), wireTask: () => ({}),
    sendSequencer: new SendSequencer(), startTurn, noteTalked: noop, pullSyncedThread: noop, resolveReplyTarget: () => undefined,
    ensureChatLatency: noop, markChatLatency: noop, broadcast: noop, clearUnattended: noop, resumePaneWakes: noop,
    botHasActiveTurn: () => Boolean(store.bot(bot.id)?.busy), paneNoteTurnThreads: new Set(), busyResumeThreads: new Set(), drainQueuedSends: noop,
    routines: { activeRunForBot: () => null }, taskResumes: { forgetBot: noop }, closeOpenApprovals: noop,
    turnStartClaims: new Map(), dispatchedAt: () => undefined,
    bumpTurnEpoch: () => 1, markThreadInterrupted: noop, flushInterruptedTask: noop, releaseInterruptedBot: noop,
  } as unknown as Parameters<typeof createBotChatRoutes>[0]);
  const respond = () => {
    const out = { status: 0, data: {} as Record<string, unknown> };
    const res = { writeHead: (code: number) => { out.status = code; }, end: (raw: string) => { out.data = JSON.parse(raw); } } as unknown as ServerResponse;
    return { out, res };
  };
  async function send(body: object) {
    const { out, res } = respond();
    await routes.send(Readable.from([JSON.stringify(body)]) as IncomingMessage, res, ["", bot.id] as RegExpMatchArray);
    return out;
  }
  async function stop() {
    const { out, res } = respond();
    await routes.interrupt(Readable.from(["{}"]) as IncomingMessage, res, ["", bot.id] as RegExpMatchArray);
    store.setActivity(bot.id, "idle");
    return out;
  }
  const rows = () => store.messagesFor(bot.threadId);
  return { bot, store, steer, startTurn, send, stop, rows, generateText: instance.generateText };
}

const botLines = (h: ReturnType<typeof harness>) => h.rows().filter((row) => row.role === "bot" && row.kind === "text").map((row) => row.text);

describe("busy conversation", () => {
  it("delivers two rapid questions to the working bot in order, with just its own answer to each", async () => {
    const h = harness({ consumed: true });
    const questions = [QUESTION, "Which branch is checked out?"];
    const inputs = questions.map((text, i) => ({ text, sendId: "busy-question-0000" + i }));
    const answers: string[] = [];
    h.steer.mockImplementation(async (_threadId, text, taken) => {
      taken?.(true);
      answers.push("Main: " + text);
      return true;
    });
    const replies = await Promise.all(inputs.map(h.send));
    await h.send(inputs[0]!);
    expect(h.generateText).not.toHaveBeenCalled();
    expect(replies.map(r => r.data.steered)).toEqual([true, true]);
    expect(h.steer.mock.calls.map(call => call[1])).toEqual(questions);
    for (const text of answers) h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text });
    expect(h.rows().map(row => row.text)).toEqual(["build the settings page", ...questions, ...questions.map(text => "Main: " + text)]);
    expect(h.rows().some(row => row.quick)).toBe(false);
    expect(h.startTurn).not.toHaveBeenCalled();
    expect(_queuedCount(h.bot.threadId)).toBe(0);
  });

  it("holds two rapid questions for an engine without live input and drains each exactly once", async () => {
    const h = harness({ queueing: false });
    const questions = [QUESTION, "Which branch is checked out?"];
    const receipts = await Promise.all(questions.map(text => h.send({ text })));
    expect(receipts.map(r => r.data.queued)).toEqual([true, true]);
    const run = vi.fn();
    h.store.setActivity(h.bot.id, "idle");
    for (let i = 0; i < 3; i++) drainSteeredMessages(h.store, run);
    expect(run.mock.calls.map(call => call[2])).toEqual(questions);
    expect(h.rows().slice(1).map(row => row.text)).toEqual(questions);
    expect(h.rows().some(row => row.quick)).toBe(false);
  });

  it("retries a dropped busy question once on its original row", async () => {
    const h = harness({ consumed: true });
    let consumed!: (taken: boolean) => void;
    h.steer.mockImplementation(async (_threadId, _text, taken) => { consumed = taken!; return true; });
    const { data } = await h.send({ text: QUESTION });
    expect(data.steered).toBe(true);
    consumed(false);
    consumed(false);
    expect(_queuedCount(h.bot.threadId)).toBe(1);
    h.store.setActivity(h.bot.id, "idle");
    const run = vi.fn();
    drainSteeredMessages(h.store, run);
    expect(run).toHaveBeenCalledOnce();
    expect(h.rows().filter(row => row.text === QUESTION)).toHaveLength(1);
  });

  it.each(["taken", "synced"])("does not retry an already answered steer (%s)", async (reason) => {
    const h = harness({ consumed: true });
    let consumed!: (taken: boolean) => void;
    h.steer.mockImplementation(async (_threadId, _text, taken) => { consumed = taken!; return true; });
    await h.send({ text: QUESTION });
    if (reason === "taken") consumed(true);
    else {
      const id = h.rows().at(-1)!.id;
      h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: "Port 8787.", quick: { state: "answer", askId: id } });
    }
    consumed(false);
    expect(_queuedCount(h.bot.threadId)).toBe(0);
  });

  it("does not let a late answer or drop restart a stopped conversation", async () => {
    const h = harness({ consumed: true });
    let consumed: ((taken: boolean) => void) | undefined;
    h.steer.mockImplementation(async (_threadId, _text, taken) => { consumed = taken; return true; });
    await h.send({ text: QUESTION });
    await h.stop();
    consumed?.(false);
    expect(botLines(h)).toEqual([]);
    expect(_queuedCount(h.bot.threadId)).toBe(0);
  });
});

describe("next-turn block with covered lines", () => {
  it("names every line one fast reply covered", () => {
    const store = new Store(() => ({ instanceId: "claude", model: "opus" }));
    const bot = store.createBot({}, { seedMessages: false });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "build it" });
    const first = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "double account?", steered: true });
    const second = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "picture ok?", steered: true });
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "Doubles get blocked; the picture needs work.", quick: { state: "answer", askId: second.id, covers: [first.id] } });
    const [block] = quickAnswersSinceLastUserTurn(store.activePath(bot.threadId), new Set());
    expect(block).toContain("Q: double account?\nQ: picture ok?\nA: Doubles get blocked; the picture needs work.");
  });
});

const recover = (store: Store) => recoverQuickAsks(store, Promise.resolve(bootRowsNow([...quickAskThreads(store).keys()]).asks));

describe("boot recovery", () => {
  it("hands an orphaned ask to its bot once, as an ordinary turn", async () => {
    const store = new Store(() => ({ instanceId: "claude", model: "opus" }));
    const bot = store.createBot({}, { seedMessages: false });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "build it" });
    const answered = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "which branch?", quick: { state: "asked" } });
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "main", quick: { state: "answer", askId: answered.id } });
    const ask = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: QUESTION, quick: { state: "asked" } });
    await Promise.all([recover(store), recover(store)]);
    expect(_queuedCount(bot.threadId)).toBe(1);
    const run = vi.fn();
    drainSteeredMessages(store, run);
    expect(run.mock.calls.filter(([botId]) => botId === bot.id)).toEqual([[bot.id, bot.threadId, QUESTION, expect.objectContaining({ id: ask.id }), [ask.id]]]);
    expect(store.messagesFor(bot.threadId).filter((row) => row.text === QUESTION)).toHaveLength(1);
  });

  it("recovers an ask in an old, long thread after a restart, reading only that thread", async () => {
    const before = new Store(() => ({ instanceId: "claude", model: "opus" }));
    const bot = before.createBot({}, { seedMessages: false });
    const quiet = before.createBot({}, { seedMessages: false });
    const old = before.appendMessage(bot.threadId, { role: "user", kind: "text", text: "which branch?", quick: { state: "asked" } });
    before.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "main", quick: { state: "answer", askId: old.id } });
    const ask = before.appendMessage(bot.threadId, { role: "user", kind: "text", text: QUESTION, quick: { state: "asked" } });
    for (let i = 0; i < 400; i++) {
      before.appendMessage(bot.threadId, { role: "bot", kind: "activity", tool: { name: "Bash", ok: true, detail: { input: `step ${i}`, output: ["ok"] } } });
      before.appendMessage(quiet.threadId, { role: i % 2 ? "bot" : "user", kind: "text", text: `line ${i}` });
    }
    const after = new Store(() => ({ instanceId: "claude", model: "opus" }));
    const read = vi.spyOn(Store.prototype, "messagesFor");
    const path = vi.spyOn(Store.prototype, "activePath");
    await recover(after);
    expect([...read.mock.calls, ...path.mock.calls].filter(([threadId]) => threadId === quiet.threadId)).toEqual([]);
    expect(_queuedCount(bot.threadId)).toBe(1);
    expect(after.messagesFor(bot.threadId).find((row) => row.id === ask.id)?.quick).toEqual({ state: "handoff" });
    expect(after.messagesFor(bot.threadId).find((row) => row.id === old.id)?.quick).toEqual({ state: "asked" });
  });

  it("leaves an ask on a branch the chat moved off", async () => {
    const store = new Store(() => ({ instanceId: "claude", model: "opus" }));
    const bot = store.createBot({}, { seedMessages: false });
    const start = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "build it" });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: QUESTION, quick: { state: "asked" } });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "never mind", parentId: start.id });
    expect(bootRowsNow([bot.threadId]).asks).toEqual([]);
    await recover(store);
    expect(_queuedCount(bot.threadId)).toBe(0);
  });

  it("leaves an ask whose answer lands after the boot read", async () => {
    const store = new Store(() => ({ instanceId: "claude", model: "opus" }));
    const bot = store.createBot({}, { seedMessages: false });
    const ask = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: QUESTION, quick: { state: "asked" } });
    const asks = bootRowsNow([bot.threadId]).asks;
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "main", quick: { state: "answer", askId: ask.id } });
    await recoverQuickAsks(store, Promise.resolve(asks));
    expect(_queuedCount(bot.threadId)).toBe(0);
  });

  it("recovers an ask from a thread that is still a legacy file", async () => {
    const store = new Store(() => ({ instanceId: "claude", model: "opus" }));
    const bot = store.createBot({}, { seedMessages: false });
    const legacy = [
      { id: "m1", at: 1, role: "user", kind: "text", text: "build it" },
      { id: "m2", at: 2, role: "user", kind: "text", text: QUESTION, quick: { state: "asked" } },
    ];
    writeFileSync(join(DATA_DIR, `messages-${bot.threadId}.json`), JSON.stringify(legacy));
    await recover(new Store(() => ({ instanceId: "claude", model: "opus" })));
    expect(_queuedCount(bot.threadId)).toBe(1);
  });

  it("moves an orphaned ask to handoff", async () => {
    const store = new Store(() => ({ instanceId: "claude", model: "opus" }));
    const bot = store.createBot({}, { seedMessages: false });
    const ask = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: QUESTION, quick: { state: "asked" } });
    await recover(store);
    expect(store.messagesFor(bot.threadId).find((row) => row.id === ask.id)?.quick).toEqual({ state: "handoff" });
  });

  it("leaves chats with no pending ask unread", async () => {
    const store = new Store(() => ({ instanceId: "claude", model: "opus" }));
    const bot = store.createBot({}, { seedMessages: false });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "build it" });
    const asked = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: QUESTION, quick: { state: "asked" } });
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "main", quick: { state: "answer", askId: asked.id } });
    const messages = vi.spyOn(store, "messagesFor");
    const path = vi.spyOn(store, "activePath");
    await recover(store);
    expect(messages).not.toHaveBeenCalledWith(bot.threadId);
    expect(path).not.toHaveBeenCalledWith(bot.threadId);
    expect(_queuedCount(bot.threadId)).toBe(0);
  });

  it("leaves an ask stopped before a restart", async () => {
    const h = harness();
    h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: QUESTION, quick: { state: "asked" } });
    await h.stop();
    await recover(h.store);
    expect(_queuedCount(h.bot.threadId)).toBe(0);
  });

  it("recovers an ask left in another task once", async () => {
    const h = harness();
    h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: QUESTION, quick: { state: "asked" } });
    const own = h.bot.threadId;
    const other = h.store.createTask(h.bot.id)!;
    writeFileSync(join(DATA_DIR, "quick-asks.json"), JSON.stringify([{ botId: h.bot.id, threadId: own }]));
    await Promise.all([recover(h.store), recover(h.store)]);
    expect(_queuedCount(own)).toBe(1);
    expect(_queuedCount(other.threadId)).toBe(0);
    await recover(h.store);
    expect(_queuedCount(own)).toBe(1);
  });

  it.each([false, true])("starts a send before paint at once, recovering its own chat once (loaded: %s)", async (loaded) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let ask!: Message;
      const h = harness({ busy: false, restart: (store, threadId) => { ask = store.appendMessage(threadId, { role: "user", kind: "text", text: QUESTION, quick: { state: "asked" } }); } });
      if (loaded) h.store.messagesFor(h.bot.threadId);
      expect(h.store.loaded(h.bot.threadId)).toBe(loaded);
      // the boot worker read the ask before the send, and replies only once the 5 s paint fallback lets it start
      const found = bootRowsNow([...quickAskThreads(h.store).keys()]);
      const timing = createStartupTiming({ write: () => {} });
      const boot = new Promise<typeof found>((resolve) => timing.afterPaint("bootReads", async () => resolve(found)));
      const read = vi.fn(coldQuickAsks);
      const drain = vi.fn();
      const walks = vi.spyOn(h.store, "activePathBack");
      const recovered = recoverQuickAsks(h.store, boot.then((rows) => rows.asks), { read, drain });
      timing.serving();
      let sent = false;
      void h.send({ text: "hello" }).then(() => { sent = true; });
      for (const until = performance.now() + 2_000; !sent && performance.now() < until;) await new Promise((resolve) => setImmediate(resolve));
      expect(sent).toBe(true);
      expect(read).toHaveBeenCalledTimes(loaded ? 0 : 1);
      expect(_queuedCount(h.bot.threadId)).toBe(1);
      expect(h.store.row(h.bot.threadId, ask.id)?.quick).toEqual({ state: "handoff" });
      // the recovered ask is handed to the queue before the send starts its turn
      expect(drain.mock.invocationCallOrder[0]).toBeLessThan(h.startTurn.mock.invocationCallOrder[0]!);
      await vi.advanceTimersByTimeAsync(5_000);
      await recovered;
      expect(_queuedCount(h.bot.threadId)).toBe(1);
      expect(walks.mock.calls.filter(([threadId]) => threadId === h.bot.threadId)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  const bootAtPaint = (store: Store) => {
    const timing = createStartupTiming({ write: () => {} });
    const boot = new Promise<ReturnType<typeof bootRowsNow>>((resolve) => timing.afterPaint("bootReads", async () => resolve(bootRowsNow([...quickAskThreads(store).keys()]))));
    return { timing, asks: boot.then((rows) => rows.asks) };
  };
  const ticks = async (done: () => boolean) => { for (const until = performance.now() + 2_000; !done() && performance.now() < until;) await new Promise((resolve) => setImmediate(resolve)); };
  // a crash left this ask running in a task the bot has since switched away from
  const leftInOtherTask = (store: Store) => {
    const second = store.createBot({}, { seedMessages: false });
    const threadId = second.threadId;
    store.appendMessage(threadId, { role: "user", kind: "text", text: "build it" });
    const ask = store.appendMessage(threadId, { role: "user", kind: "text", text: "which branch?", quick: { state: "asked" } });
    store.createTask(second.id);
    writeFileSync(join(DATA_DIR, "quick-asks.json"), JSON.stringify([{ botId: second.id, threadId }]));
    return { threadId, ask };
  };

  it("recovers an ask left in another task when a send before paint recovers its own chat", async () => {
    await new Promise((resolve) => setImmediate(resolve));
    let other!: ReturnType<typeof leftInOtherTask>;
    const h = harness({ busy: false, restart: (store, threadId) => {
      store.appendMessage(threadId, { role: "user", kind: "text", text: QUESTION, quick: { state: "asked" } });
      other = leftInOtherTask(store);
    } });
    const { timing, asks } = bootAtPaint(h.store);
    const recovered = recoverQuickAsks(h.store, asks, { read: coldQuickAsks, drain: vi.fn() });
    timing.serving();
    let sent = false;
    void h.send({ text: "hello" }).then(() => { sent = true; });
    await ticks(() => sent);
    expect(sent).toBe(true);
    timing.paint();
    await recovered;
    expect(_queuedCount(h.bot.threadId)).toBe(1);
    expect(_queuedCount(other.threadId)).toBe(1);
    expect(h.store.row(other.threadId, other.ask.id)?.quick).toEqual({ state: "handoff" });
  });

  it("recovers an ask left in another task when a new question arrives before paint", async () => {
    await new Promise((resolve) => setImmediate(resolve));
    let other!: ReturnType<typeof leftInOtherTask>;
    const h = harness({ restart: (store) => { other = leftInOtherTask(store); } });
    const { timing, asks } = bootAtPaint(h.store);
    const recovered = recoverQuickAsks(h.store, asks, { read: coldQuickAsks, drain: vi.fn() });
    timing.serving();
    let sent = false;
    void h.send({ text: QUESTION }).then(() => { sent = true; });
    await ticks(() => sent);
    expect(sent).toBe(true);
    await new Promise((resolve) => setImmediate(resolve));
    timing.paint();
    await recovered;
    expect(_queuedCount(other.threadId)).toBe(1);
    expect(h.store.row(other.threadId, other.ask.id)?.quick).toEqual({ state: "handoff" });
  });
});

const row = (id: string, role: Message["role"], text: string, extra: Partial<Message> = {}): Message => ({ id, at: Number(id.slice(1)), role, kind: "text", text, ...extra });
const pair = (n: number, extra: Partial<NonNullable<Message["quick"]>> = {}) => [
  row(`q${n}`, "user", `question ${n}?`, { quick: { state: "asked" } }),
  row(`a${n}`, "bot", `answer ${n}`, { quick: { state: "answer", askId: `q${n}`, ...extra } }),
];

describe("next-turn block", () => {
  it("keeps the newest 6 un-noted pairs since the last real user turn", () => {
    const messages = [row("u1", "user", "old ask"), ...pair(0), row("u2", "user", "build it"), ...[1, 2, 3, 4, 5, 6, 7].flatMap((n) => pair(n)), ...pair(8, { noted: true }), row("u3", "user", "now")];
    const [block] = quickAnswersSinceLastUserTurn(messages, new Set(["u3"]));
    expect(block).toContain("Earlier replies already shown in this chat.");
    expect(block!.match(/^Q: /gm)).toHaveLength(6);
    expect(block).toContain("Q: question 2?\nA: answer 2");
    expect(block).not.toContain("question 1?");
    expect(block).not.toContain("question 8?");
    expect(block).not.toContain("question 0?");
  });

  it("drops the oldest pairs past ~1.5k tokens", () => {
    const long = (n: number) => [row(`q${n}`, "user", `q${n}?`, { quick: { state: "asked" } }), row(`a${n}`, "bot", "x".repeat(1_500), { quick: { state: "answer", askId: `q${n}` } })];
    const [block] = quickAnswersSinceLastUserTurn([row("u1", "user", "go"), ...long(1), ...long(2), ...long(3), ...long(4)], new Set());
    expect(block!.match(/^Q: /gm)).toHaveLength(2);
    expect(block).toContain("Q: q4?");
  });

  it("is empty without answers and stops at the bound row", () => {
    expect(quickAnswersSinceLastUserTurn([row("u1", "user", "go")], new Set())).toEqual([]);
    expect(quickAnswersSinceLastUserTurn([row("u1", "user", "go"), ...pair(1), row("b1", "bot", "ok"), ...pair(2)], new Set(), "b1")[0]).not.toContain("question 1?");
  });

  const carried = () => {
    const store = new Store(() => ({ instanceId: "claude", model: "opus" }));
    const bot = store.createBot({}, { seedMessages: false });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "build it" });
    const ask = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: QUESTION, quick: { state: "asked" } });
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "Port 8787.", quick: { state: "answer", askId: ask.id } });
    const turn = () => quickAnswersSinceLastUserTurn(store.activePath(bot.threadId), new Set(), undefined, bot.threadId);
    const event = (type: "content.delta" | "turn.completed") => quickAnswersTaken(store, { threadId: bot.threadId, type } as RuntimeEvent);
    return { turn, event };
  };

  it("carries an answer into one automated turn only", () => {
    const { turn, event } = carried();
    expect(turn()).toHaveLength(1);
    event("content.delta");
    event("turn.completed");
    expect(turn()).toEqual([]);
  });

  it("carries an answer again after a turn that died before its first model event", () => {
    const { turn, event } = carried();
    expect(turn()).toHaveLength(1);
    event("turn.completed");
    event("content.delta");
    expect(turn()).toHaveLength(1);
  });

  it("holds each turn's block and marks it from the event fold", () => {
    const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    expect(index.match(/quickAnswersSinceLastUserTurn\([^()]*, threadId\)/g)).toHaveLength(2);
    expect(index).toMatch(/quickAnswersTaken\(store, event\)/);
  });

  it("tags quick answers in a replayed transcript and drops a queued handoff's ask", async () => {
    const messages = [row("u1", "user", "go"), ...pair(1), row("q2", "user", "queued ask?", { quick: { state: "handoff" }, queueId: "qq" }), row("u3", "user", "queued ask?", { queueId: "qq" })];
    const prepared = await prepareModelContext({ messages, contextWindow: 200_000, taskRecordText: "" });
    expect(prepared.status).toBe("ready");
    const texts = prepared.status === "ready" ? prepared.transcript.map((line) => line.text) : [];
    expect(texts).toContain("[your fast reply] answer 1");
    expect(texts.filter((text) => text === "queued ask?")).toHaveLength(1);
  });
});

describe("predicates skip quick rows", () => {
  const [ask, answer] = pair(1);

  it("endsNoteWindow", () => {
    expect(endsNoteWindow(ask!)).toBe(false);
    expect(endsNoteWindow(row("u1", "user", "go"))).toBe(true);
  });

  it("routine cards since the last user turn", () => {
    const card = { id: "r1", at: 1, role: "bot", kind: "routine.run", routineRun: { routineName: "Daily", status: "missed", instruction: "check" } } as unknown as Message;
    expect(routineCardsSinceLastUserTurn([row("u1", "user", "go"), card, ask!, answer!], new Set())).toEqual(["[Routine card] Daily missed: check"]);
  });

  it("turnAddedMessage", () => {
    expect(turnAddedMessage([answer!], 0)).toBe(false);
    expect(turnAddedMessage([row("b1", "bot", "done")], 0)).toBe(true);
  });

  it("verify human and the sync join's user turns", () => {
    const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const sync = readFileSync(new URL("./thread-sync-v2-store.ts", import.meta.url), "utf8");
    expect(index).toMatch(/const human = [^\n]*!message\.steered && !message\.quick/);
    expect(sync).toMatch(/const turns = rows\.filter\(\(row\) => [^\n]*&& !row\.quick\)/);
  });
});
