import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { createBotChatRoutes } from "./bot-chat-routes.ts";
import { DATA_DIR } from "./config.ts";
import { prepareModelContext, routineCardsSinceLastUserTurn } from "./context-compaction.ts";
import type { ProviderInstance, RuntimeEvent } from "./contracts.ts";
import { CodexDriver } from "./drivers/codex.ts";
import { endsNoteWindow } from "./pane-wake.ts";
import { watchPeerTurn } from "./peer-takeover.ts";
import { _resetPeerUserReplies, drainPeerUserReplies, persistPeerUserReply, settlePeerUserReplies } from "./peer-user-reply.ts";
import { answerQuick, quickAnswersSinceLastUserTurn, quickAnswersTaken, quickAskThreads, recoverQuickAsks, routesAck, routesQuick, type QuickAsk, type QuickGate } from "./quick-ask.ts";
import { bootRowsNow } from "./testing/boot-rows.ts";
import { recordEvents } from "./testing/events.ts";
import { deferred } from "./testing/fragile.ts";
import { CLAIM_LOG, claimLogIdle } from "./claim-check.ts";
import { coldQuickAsks } from "./cold-thread.ts";
import { createStartupTiming } from "./startup-timing.ts";
import type { QuickResult } from "./side-chat.ts";
import { SendSequencer } from "./send-idempotency.ts";
import { drainSteeredMessages, foldQueuedSends, initializeSteerQueue, queueMark, waitingSends, _queuedCount, _resetSteerQueue } from "./steer-queue.ts";
import { Store, type Message } from "./store.ts";
import { turnRegistry } from "./turn-registry.ts";
import { turnAddedMessage, turnSummaries } from "./turn-reply.ts";
import { turnLeftovers } from "./turn-leftovers.ts";

const queueFails = vi.hoisted(() => ({ on: false }));
vi.mock("./steer-queue.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("./steer-queue.ts")>();
  return {
    ...real,
    queueSteeredMessage: (...args: Parameters<typeof real.queueSteeredMessage>) => {
      if (queueFails.on) throw new Error("disk full");
      return real.queueSteeredMessage(...args);
    },
  };
});

afterEach(() => {
  queueFails.on = false;
  _resetSteerQueue();
  _resetPeerUserReplies();
  vi.restoreAllMocks();
});

const NOTE_LINE = "The user's own words decide; if they don't match what you asked (like 'both' for 3 items), take every item or ask one short question.";
const QUESTION = "what port is in the server config?";
const ANSWER: QuickResult = { route: "answer", text: "Port 8787.", usage: { input: 100, output: 10, cachedInput: 90 }, ms: 5 };

const REPORT_Q = "the build is broken on windows, it crashes at start. did you change the config?";
const SEEN = /^\[Wink note, automated, not from the person\. The person is waiting on the message below\. Answer it now in one short line/;

// lets the turn's fake work run out after release: the file's one wait
const releaseAndSettle = async (release: () => void, ready?: () => void) => {
  release();
  if (ready) await vi.waitFor(ready);
  await new Promise((resolve) => setTimeout(resolve, 20));
};

function harness(opts: { instance?: ProviderInstance; botCaller?: boolean; busy?: boolean; consumed?: boolean; queueing?: boolean; result?: QuickResult; quick?: boolean; taken?: boolean; restart?: (store: Store, threadId: string) => void } = {}) {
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
    consumed?.(opts.taken ?? true);
    return true;
  });
  const adapter = { capabilities: { queueing: opts.queueing !== false, steerConsumed: opts.consumed === true }, steer, interruptTurn: vi.fn(async () => {}) };
  const instance = { instanceId: "claude", driverKind: "claudeAgent", adapter, generateText: vi.fn(async () => "") };
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const ask = vi.fn<QuickAsk>(async () => {
    await gate;
    return opts.result ?? ANSWER;
  });
  const usage = { start: vi.fn(), settle: vi.fn() };
  const startTurn = vi.fn(async () => ({}));
  const noop = () => {};
  const routes = createBotChatRoutes({
    cfg: {}, threadSyncGate: { enabled: false }, store, registry: new Map([["claude", opts.instance ?? instance]]),
    botCaller: () => opts.botCaller,
    wireBot: () => ({}), wireTask: () => ({}),
    sendSequencer: new SendSequencer(), startTurn, noteTalked: noop, pullSyncedThread: noop, resolveReplyTarget: () => undefined,
    ensureChatLatency: noop, markChatLatency: noop, broadcast: noop, clearUnattended: noop, resumePaneWakes: noop,
    botHasActiveTurn: () => Boolean(store.bot(bot.id)?.busy), paneNoteTurnThreads: new Set(), busyResumeThreads: new Set(), drainQueuedSends: noop,
    routines: { activeRunForBot: () => null }, taskResumes: { forgetThread: noop }, closeOpenApprovals: noop,
    turnStartClaims: new Map(), dispatchedAt: () => undefined,
    bumpTurnEpoch: () => 1, markThreadInterrupted: noop, flushInterruptedTask: noop, releaseInterruptedBot: noop,
    ...(opts.quick === false ? {} : { quick: { ask, accountReady: () => true, usage } }),
  } as unknown as Parameters<typeof createBotChatRoutes>[0]);
  const respond = () => {
    const out = { status: 0, data: {} as Record<string, unknown> };
    const res = { writeHead: (code: number) => { out.status = code; }, end: (raw: string) => { out.data = JSON.parse(raw); } } as unknown as ServerResponse;
    return { out, res };
  };
  async function send(body: object, onTheWay?: () => Promise<unknown>) {
    const { out, res } = respond();
    const arriving = async function* () {
      await onTheWay?.();
      yield JSON.stringify(body);
    };
    await routes.send(Readable.from(arriving()) as IncomingMessage, res, ["", bot.id] as RegExpMatchArray);
    return out;
  }
  async function stop() {
    const { out, res } = respond();
    await routes.interrupt(Readable.from(["{}"]) as IncomingMessage, res, ["", bot.id] as RegExpMatchArray);
    store.setActivity(bot.id, "idle");
    return out;
  }
  const rows = () => store.messagesFor(bot.threadId);
  const settled = () => releaseAndSettle(release, () => expect(ask).toHaveBeenCalled());
  return { bot, store, steer, ask, usage, startTurn, send, stop, rows, settled, release };
}

// A bot that acks each steered send unless the note with it says to answer in its reply or a fast reply covers it.
function mainAcks(h: ReturnType<typeof harness>) {
  h.steer.mockImplementation(async (_threadId, text, consumed) => {
    consumed?.(true);
    if (!SEEN.test(text) && !text.includes("You already posted")) h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: "Main ack" });
    return true;
  });
}
// lets a send that never reaches the helper settle
const quiet = (h: ReturnType<typeof harness>) => releaseAndSettle(h.release);
const botLines = (h: ReturnType<typeof harness>) => h.rows().filter((row) => row.role === "bot" && row.kind === "text").map((row) => row.text);
const marks = (h: ReturnType<typeof harness>, text: string) => h.rows().find((row) => row.role === "user" && row.text === text)?.reactions ?? [];
const unmarked = (h: ReturnType<typeof harness>, text: string) => expect(marks(h, text)).toEqual([]);

describe("quick route", () => {
  it("sends to an idle bot exactly as without the router", async () => {
    const withRouter = harness({ busy: false });
    const without = harness({ busy: false, quick: false });
    const a = await withRouter.send({ text: QUESTION });
    const b = await without.send({ text: QUESTION });
    expect({ ...a.data, threadId: undefined }).toEqual({ ...b.data, threadId: undefined });
    expect(a.status).toBe(b.status);
    expect(withRouter.startTurn.mock.calls).toEqual([[withRouter.bot.id, QUESTION, { threadId: withRouter.bot.threadId, replyTo: undefined, sendId: undefined, onStored: expect.any(Function) }]]);
    expect(withRouter.ask).not.toHaveBeenCalled();
    expect(withRouter.rows().some((row) => row.quick)).toBe(false);
  });

  it("steers a busy approval as today, with no reply beside it", async () => {
    const h = harness();
    const response = await h.send({ text: "yes go ahead and update the docs" });
    expect(response.data.steered).toBe(true);
    expect(h.steer).toHaveBeenCalledTimes(1);
    expect(h.ask).not.toHaveBeenCalled();
    expect(h.steer.mock.calls[0]![1]).not.toMatch(SEEN);
    expect(h.rows().at(-1)).toMatchObject({ steered: true, text: "yes go ahead and update the docs" });
    expect(h.rows().at(-1)?.quick).toBeUndefined();
  });

  it.each([
    "what port is in the server config, please?",
    "Does it support Windows, please?",
    "성능은 어때?",
    "Can it support Windows, please?",
    "Do both builds support Windows, please?",
    "성능 어때?",
  ])("gives a polite or Korean question to the helper first, then notes its answer to the bot: %s", async (text) => {
    const h = harness({ consumed: true, result: { route: "answer", text: "Port 8787 in both.", ms: 4 } });
    const response = await h.send({ text });
    expect(response.data.quick).toBe(true);
    expect(h.steer).not.toHaveBeenCalled();
    await h.settled();
    expect(h.ask).toHaveBeenCalledWith(expect.anything(), h.bot.threadId, expect.objectContaining({ text }));
    const [sent, reply] = h.rows().slice(-2);
    expect(sent).toMatchObject({ role: "user", text });
    expect(marks(h, text)).toEqual([]);
    expect(reply).toMatchObject({ role: "bot", kind: "text", text: "Port 8787 in both.", quick: { state: "answer", askId: sent!.id } });
    expect(h.steer).toHaveBeenCalledOnce();
    expect(h.steer.mock.calls[0]![1]).toMatch(/^\[Wink note, automated, not from the person\.[\s\S]*A: Port 8787 in both\.$/);
    expect(h.steer.mock.calls[0]![1]).toContain(NOTE_LINE);
  });

  it.each(["merge both", "squash both", "also update the docs when you are done", "2", "둘 다 머지해줘", "PR 머지해줘", "npm install 다시 해볼까?", "merge 2번", "fix the header color"])("steers an order with no line beside it: %s", async (text) => {
    const h = harness({ consumed: true, result: { route: "answer", text: "Merging PR 12 and PR 14 now.", ms: 4 } });
    await h.send({ text });
    await quiet(h);
    expect(h.ask).not.toHaveBeenCalled();
    expect(h.rows().at(-1)).toMatchObject({ role: "user", text, steered: true });
    unmarked(h, text);
    expect(botLines(h)).toEqual([]);
    expect(h.steer).toHaveBeenCalledOnce();
    expect(h.steer.mock.calls[0]![1]).toMatch(SEEN);
  });



  it.each(["merge both", "squash both", "둘 다 머지해줘"])("steers a mid-turn order once, even when its send is replayed: %s", async (text) => {
    const h = harness({ consumed: true, result: { route: "answer", text: "I take that to mean the first two.", ms: 4 } });
    h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: "PRs 12, 14 and 15 are ready. Which should I merge?" });
    mainAcks(h);
    const body = { text, sendId: "send-quick-0000000021" };
    expect((await h.send(body)).status).toBe(202);
    await h.send(body);
    await quiet(h);
    expect(h.steer).toHaveBeenCalledOnce();
    expect(h.ask).not.toHaveBeenCalled();
    expect(h.rows().filter((row) => row.text === text)).toHaveLength(1);
    unmarked(h, text);
    expect(botLines(h)).toEqual(["PRs 12, 14 and 15 are ready. Which should I merge?"]);
  });

  it.each([
    ["Do these work, please?", "Yes, both work."],
    ["Could you explain why it failed, please?", "The config was missing."],
    ["Can you confirm whether it supports Windows, please?", "Yes, it supports Windows."],
  ])("answers a polite factual question once, from the helper: %s", async (text, answer) => {
    const h = harness({ consumed: true, result: { route: "answer", text: answer, ms: 1 } });
    mainAcks(h);
    expect((await h.send({ text })).status).toBe(202);
    await h.settled();
    expect(h.ask).toHaveBeenCalledTimes(1);
    expect(botLines(h)).toEqual([answer]);
  });

  it("steers a polite order about earlier items, never posting the helper's guess", async () => {
    const h = harness({ consumed: true, result: { route: "answer", text: "I take that to mean the first two.", ms: 1 } });
    h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: "There are three commits in this PR." });
    mainAcks(h);
    expect((await h.send({ text: "Can you squash the two commits?" })).status).toBe(202);
    await quiet(h);
    expect(h.ask).not.toHaveBeenCalled();
    unmarked(h, "Can you squash the two commits?");
    expect(botLines(h)).toEqual(["There are three commits in this PR."]);
  });

  it("leaves the question beside a steered order owed", async () => {
    const h = harness({ consumed: true });
    const text = "Check the release notes. Which reviewer owns the launch checklist?";
    await h.send({ text });
    expect(h.ask).not.toHaveBeenCalled();
    unmarked(h, text);
    expect(botLines(h)).toEqual([]);
    h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: "The notes are ready." });
    expect(turnLeftovers(h.rows())).toEqual([{ ask: "Which reviewer owns the launch checklist?", held: true }]);
  });

  it.each([
    "plz do disk cleanup for pokkey while ur at it",
    "ask me questions now if you have any, and tell me what ambitious goals we changed for tonights eval",
    "둘 다 머지해줘",
  ])("tells the bot once that its reply answers a mid-turn order: %s", async (text) => {
    const h = harness({ consumed: true });
    await h.send({ text });
    unmarked(h, text);
    const prompts = h.steer.mock.calls.map((call) => call[1]);
    expect(prompts.join("\n")).not.toMatch(/You already posted|No fast reply reached/);
    expect(prompts.filter((prompt) => SEEN.test(prompt))).toHaveLength(1);
    expect(prompts[0]).toMatch(/In your final reply say only what is new\.\]/);
  });

  it("tells the bot a real fast answer covers the question", async () => {
    const h = harness({ consumed: true });
    await h.send({ text: "what port is in the server config, please?" });
    await h.settled();
    expect(botLines(h)).toEqual(["Port 8787."]);
    expect(h.steer).toHaveBeenCalledOnce();
    expect(h.steer.mock.calls[0]![1]).toMatch(/^\[Wink note, automated, not from the person\. You already posted this reply[\s\S]*A: Port 8787\.$/);
  });

  it("carries no question the helper answered beside the work", async () => {
    const h = harness({ consumed: true, result: { route: "answer", text: "Yes, it supports Windows.", ms: 1 } });
    await h.send({ text: "Can you confirm whether it supports Windows, please?" });
    await h.settled();
    expect(botLines(h)).toEqual(["Yes, it supports Windows."]);
    h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: "Settings page is done." });
    expect(turnLeftovers(h.rows())).toEqual([]);
  });

  it("hands a question to the bot alone when the helper has no reply", async () => {
    const h = harness({ result: { route: "handoff", ms: 3 } });
    await h.send({ text: "Does it support Windows, please?" });
    const count = h.rows().length;
    await h.settled();
    expect(h.steer).toHaveBeenCalledOnce();
    expect(h.rows()).toHaveLength(count);
    unmarked(h, "Does it support Windows, please?");
  });

  it.each(["still busy", "turn finished", "task switched"])("owes no ack line for a steered report with a question: %s", async (state) => {
    const text = REPORT_Q;
    const h = harness();
    const own = h.bot.threadId;
    const sent = await h.send({ text });
    expect(sent.data.steered).toBe(true);
    if (state === "turn finished" || state === "task switched") h.store.setActivity(h.bot.id, "idle");
    if (state === "task switched") h.store.createTask(h.bot.id);
    await quiet(h);
    expect(h.ask).not.toHaveBeenCalled();
    expect(h.steer).toHaveBeenCalledOnce();
    expect(_queuedCount(own)).toBe(0);
    const rows = h.store.messagesFor(own);
    expect(rows.filter((row) => row.text === text)).toHaveLength(1);
    expect(rows.filter((row) => row.role === "bot" && row.kind === "text")).toEqual([]);
    // the sent row in its own chat, which a task switch leaves behind
    const line = rows.find((row) => row.id === (sent.data.message as Message).id);
    expect(line).toMatchObject({ text, steered: true });
    expect(line!.reactions ?? []).toEqual([]);
  });

  it("owes no ack for a steered send after a Stop", async () => {
    const h = harness();
    await h.send({ text: REPORT_Q });
    await h.stop();
    await quiet(h);
    expect(h.steer).toHaveBeenCalledTimes(1);
    expect(_queuedCount(h.bot.threadId)).toBe(0);
    expect(h.startTurn).not.toHaveBeenCalled();
  });

  it("posts no reply beside a card tap or a stop", async () => {
    const h = harness();
    const card = h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "options", card: { title: "?", subtitle: "Drop them all, or pick?", options: ["Drop all", "Let me pick"], askUser: true } });
    await h.send({ text: "Let me pick", cardId: card.id });
    await h.send({ text: "no stop" });
    expect(h.ask).not.toHaveBeenCalled();
    expect(h.steer).toHaveBeenCalledTimes(2);
    expect(h.steer.mock.calls.map((call) => call[1])).not.toContainEqual(expect.stringMatching(SEEN));
  });

  it("tells the bot to answer a steered send in its reply", async () => {
    const h = harness({ result: { route: "answer", text: "Got it, that goes in next.", ms: 4 } });
    await h.send({ text: "switched to the new branch" });
    expect(h.steer.mock.calls[0]![1]).toMatch(SEEN);
    expect(h.steer.mock.calls[0]![1]).toContain("switched to the new branch");
  });

  it.each([false, true])("queues a promised order once when its steer comes back unread, stopped: %s", async (stopped) => {
    const h = harness({ consumed: true });
    const drops: Array<(taken: boolean) => void> = [];
    h.steer.mockImplementation(async (_threadId, _text, consumed) => {
      if (consumed) drops.push(consumed);
      return true;
    });
    const text = "also update the docs when you are done";
    expect((await h.send({ text })).data.steered).toBe(true);
    if (stopped) await h.stop();
    drops.forEach((drop) => drop(false));
    drops[0]!(false); // second call verifies requeueDroppedCall is idempotent
    h.store.setActivity(h.bot.id, "idle");
    const run = vi.fn();
    drainSteeredMessages(h.store, run);
    expect(botLines(h)).toEqual([]);
    expect(h.rows().filter((row) => row.text === text)).toHaveLength(1);
    if (stopped) return expect(run).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]![2]).toContain(text);
  });

  it.each([["Yes, Windows is supported.", true], ["Settings page is done.", true], ["Settings page is done.", false]])("asks nothing more of the bot for a steered send under its final reply %j, and runs it once if unread, read: %s", async (final, read) => {
    const text = REPORT_Q;
    const h = harness({ consumed: true });
    const drops: Array<(taken: boolean) => void> = [];
    h.steer.mockImplementation(async (_threadId, _text, consumed) => {
      if (consumed) drops.push(consumed);
      return true;
    });
    await h.send({ text });
    h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: final });
    drops.forEach((drop) => drop(read));
    h.store.setActivity(h.bot.id, "idle");
    await quiet(h);
    const run = vi.fn();
    drainSteeredMessages(h.store, run);
    if (read) expect(run).not.toHaveBeenCalled();
    else {
      expect(run).toHaveBeenCalledOnce();
      expect(run.mock.calls[0]![2]).toContain(text);
      expect(run.mock.calls[0]![2]).not.toMatch(/No fast reply reached/);
    }
    expect(h.rows().filter((row) => row.text === text)).toHaveLength(1);
    expect(botLines(h)).toEqual([final]);
  });

  it.each([["send-288-restart-0001"], [undefined]])("runs a promised order requeued at quit once after a restart, sendId: %s", async (sendId) => {
    const h = harness({ consumed: true });
    const drops: Array<(taken: boolean) => void> = [];
    h.steer.mockImplementation(async (_threadId, _text, consumed) => {
      if (consumed) drops.push(consumed);
      return true;
    });
    const text = "also update the docs when you are done";
    await h.send({ text, sendId });
    drops.forEach((drop) => drop(false));
    initializeSteerQueue(h.store);
    h.store.setActivity(h.bot.id, "idle");
    const run = vi.fn();
    drainSteeredMessages(h.store, run);
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]![2]).toContain(text);
    expect(h.rows().filter((row) => row.text === text)).toHaveLength(1);
    initializeSteerQueue(h.store);
    expect(_queuedCount(h.bot.threadId)).toBe(0);
  });

  it("clears the queued flag when a requeued promised order folds into the next turn", async () => {
    const h = harness({ consumed: true });
    const drops: Array<(taken: boolean) => void> = [];
    h.steer.mockImplementation(async (_threadId, _text, consumed) => {
      if (consumed) drops.push(consumed);
      return true;
    });
    const text = "also update the docs when you are done";
    await h.send({ text });
    const claim = queueMark();
    drops.forEach((drop) => drop(false));
    expect(foldQueuedSends(h.store, h.bot.id, h.bot.threadId, claim + 1, undefined, true, { id: "blue", generation: 0 })).toEqual([]);
    expect(foldQueuedSends(h.store, h.bot.id, h.bot.threadId, claim + 1, undefined, true, { id: "claude", generation: 0 })).toEqual([text]);
    const rows = h.rows().filter((row) => row.text === text);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ steered: true });
    expect(rows[0]!.queued).toBeUndefined();
  });

  it.each(["alarm", "helper", "other PC", "call", "peer", "ordinary"])("answers a line taken in a %s turn that ends with only tools", async kind => {
    const h = harness({ consumed: true, quick: false });
    const { threadId } = h.bot;
    const end = kind === "peer" ? watchPeerTurn(threadId) : undefined;
    try {
      h.store.appendMessage(threadId, { role: "bot", kind: "note", text: kind });
      const call = kind === "call" ? { id: "c-0123456789ab", ask: true } : undefined;
      const text = "Move the second take";
      expect((await h.send({ text, call })).data).toMatchObject({ steered: true });
      h.store.appendMessage(threadId, { role: "bot", kind: "activity", tool: { name: kind === "ordinary" ? "Edit" : "no_reply_needed", ok: true } });
      settlePeerUserReplies(threadId);
      h.store.setActivity(h.bot.id, "idle");
      const reply = vi.fn(async () => {});
      drainPeerUserReplies(h.store, h.startTurn, () => false, null, reply);
      expect(h.steer).toHaveBeenCalledOnce();
      expect(h.startTurn).not.toHaveBeenCalled();
      expect(reply).toHaveBeenCalledExactlyOnceWith(h.bot.id, expect.stringContaining(text), expect.objectContaining({ threadId }));
    } finally { end?.(); }
  });

  it("leaves a send in a peer-watched turn to the bot's own tagged line, with no reply beside it", async () => {
    const h = harness({ result: { route: "answer", text: "Got it, switching.", ms: 4 } });
    const end = watchPeerTurn(h.bot.threadId);
    try {
      expect((await h.send({ text: "switched to the new branch" })).data.steered).toBe(true);
      const prompt = h.steer.mock.calls[0]![1];
      const tag = prompt.match(/<user\d+>/)![0];
      // a bot told a fast reply covers the send writes no line of its own for it
      const text = SEEN.test(prompt) ? "Peer answer." : `${tag}Main ack${tag.replace("<", "</")}\nPeer answer.`;
      persistPeerUserReply(h.store, { provider: "claude", eventId: "reply", createdAt: new Date().toISOString(), threadId: h.bot.threadId, type: "item.completed", itemType: "assistant_text", text } as RuntimeEvent);
      settlePeerUserReplies(h.bot.threadId);
      const follow = vi.fn(async () => {});
      drainPeerUserReplies(h.store, follow, () => false);
      expect(follow).not.toHaveBeenCalled();
      expect(h.ask).not.toHaveBeenCalled();
      expect(h.rows().filter((row) => row.role === "bot" && row.kind === "text").map((row) => row.text)).toEqual(["Main ack"]);
    } finally {
      end();
      _resetPeerUserReplies();
    }
  });

  it("answers a nominated ask in two rows without a steer", async () => {
    const h = harness();
    const response = await h.send({ text: QUESTION, sendId: "send-quick-0000000001" });
    expect(response.status).toBe(202);
    expect(response.data).toMatchObject({ ok: true, quick: true });
    await h.settled();
    const [ask, answer] = h.rows().slice(-2);
    expect(ask).toMatchObject({ role: "user", kind: "text", text: QUESTION, quick: { state: "asked" } });
    expect(answer).toMatchObject({ role: "bot", kind: "text", text: "Port 8787.", engine: "claudeAgent", quick: { state: "answer", askId: ask!.id } });
    expect(h.steer).not.toHaveBeenCalled();
    const retry = await h.send({ text: QUESTION, sendId: "send-quick-0000000001" });
    expect(retry.data).toMatchObject({ quick: true, message: { id: ask!.id } });
  });

  it("hands a question over once when saving its read mark fails", async () => {
    const h = harness({ consumed: true, result: { route: "handoff", ms: 3 } });
    const patch = h.store.patchMessage.bind(h.store);
    let failed = false;
    vi.spyOn(h.store, "patchMessage").mockImplementation((threadId, id, change) => {
      if (change.steered && !failed) {
        failed = true;
        throw new Error("disk full");
      }
      return patch(threadId, id, change);
    });
    await h.send({ text: QUESTION });
    await h.settled();
    expect(failed).toBe(true);
    expect(h.steer).toHaveBeenCalledTimes(1);
    expect(h.startTurn).not.toHaveBeenCalled();
  });

  it("hands off down today's steer, flipping the ask row", async () => {
    const h = harness({ result: { route: "handoff", ms: 3 } });
    await h.send({ text: QUESTION });
    const count = h.rows().length;
    await h.settled();
    expect(h.steer).toHaveBeenCalledTimes(1);
    expect(h.steer.mock.calls[0]![1]).toContain(QUESTION);
    expect(h.steer.mock.calls[0]![1]).toMatch(SEEN);
    expect(h.rows()).toHaveLength(count);
    unmarked(h, QUESTION);
    expect(h.rows().at(-1)).toMatchObject({ steered: true, quick: { state: "handoff" } });
  });

  it("queues a handoff an engine cannot steer, marking the ask row", async () => {
    const h = harness({ queueing: false, result: { route: "handoff", ms: 3 } });
    await h.send({ text: QUESTION });
    await h.settled();
    expect(_queuedCount(h.bot.threadId)).toBe(1);
    expect(h.rows().at(-1)).toMatchObject({ quick: { state: "handoff" } });
    expect(h.rows().at(-1)?.queueId).toBeTruthy();
  });

  it("drains a queued handoff on its ask row, so the ask shows once", async () => {
    const h = harness({ queueing: false, result: { route: "handoff", ms: 3 } });
    await h.send({ text: QUESTION });
    await h.settled();
    const ask = h.rows().at(-1)!;
    h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: "Settings page is done." });
    h.store.setActivity(h.bot.id, "idle");
    const run = vi.fn();
    drainSteeredMessages(h.store, run);
    expect(h.rows().filter((row) => row.text === QUESTION)).toHaveLength(1);
    expect(h.rows().find((row) => row.id === ask.id)?.quick).toBeUndefined();
    expect(run).toHaveBeenCalledExactlyOnceWith(h.bot.id, h.bot.threadId, QUESTION, expect.objectContaining({ id: ask.id }), [ask.id]);
    expect(_queuedCount(h.bot.threadId)).toBe(0);
  });

  it("folds a handoff queued after a claim on its ask row, so the ask shows once", async () => {
    const h = harness({ queueing: false, result: { route: "handoff", ms: 3 } });
    await h.send({ text: QUESTION });
    const claim = queueMark();
    await h.settled();
    const ask = h.rows().at(-1)!;
    expect(foldQueuedSends(h.store, h.bot.id, h.bot.threadId, claim)).toEqual([QUESTION]);
    expect(h.rows().filter((row) => row.text === QUESTION)).toHaveLength(1);
    expect(h.rows().find((row) => row.id === ask.id)).toMatchObject({ steered: true });
    expect(h.rows().find((row) => row.id === ask.id)?.quick).toBeUndefined();
  });

  it("starts an ordinary turn on the ask when the bot finished first", async () => {
    const h = harness({ result: { route: "handoff", ms: 3 } });
    await h.send({ text: QUESTION });
    h.store.setActivity(h.bot.id, "idle");
    await h.settled();
    const ask = h.rows().at(-1)!;
    expect(ask.quick).toBeUndefined();
    expect(h.startTurn).toHaveBeenCalledWith(h.bot.id, QUESTION, expect.objectContaining({ userMessage: expect.objectContaining({ id: ask.id }) }));
  });

  it("never replays a handoff steer the engine took after the turn ended", async () => {
    const h = harness({ result: { route: "handoff", ms: 3 } });
    await h.send({ text: QUESTION });
    h.steer.mockImplementationOnce(async () => {
      h.store.setActivity(h.bot.id, "idle");
      return true;
    });
    await h.settled();
    expect(h.steer).toHaveBeenCalledTimes(1);
    expect(h.startTurn).not.toHaveBeenCalled();
    expect(_queuedCount(h.bot.threadId)).toBe(0);
    expect(h.rows().at(-1)).toMatchObject({ text: QUESTION, steered: true, quick: { state: "handoff" } });
  });

  it("starts an ordinary turn once on a steer the engine dropped", async () => {
    const h = harness({ consumed: true, result: { route: "handoff", ms: 3 } });
    await h.send({ text: QUESTION });
    h.steer.mockImplementationOnce(async (_threadId, _text, consumed) => {
      h.store.setActivity(h.bot.id, "idle");
      consumed?.(false);
      return true;
    });
    await h.settled();
    const ask = h.rows().at(-1)!;
    expect(ask.steered).toBeUndefined();
    expect(h.startTurn).toHaveBeenCalledExactlyOnceWith(h.bot.id, QUESTION, expect.objectContaining({ userMessage: expect.objectContaining({ id: ask.id }) }));
  });

  it.each([false, true])("queues an ask once when its recorded steer is dropped late, rewound: %s", async (rewound) => {
    const h = harness({ consumed: true, result: { route: "handoff", ms: 3 } });
    await h.send({ text: QUESTION });
    let drop: (taken: boolean) => void = () => {};
    h.steer.mockImplementationOnce(async (_threadId, _text, consumed) => {
      drop = consumed!;
      return true;
    });
    await h.settled();
    const ask = h.rows().at(-1)!;
    expect(ask).toMatchObject({ steered: true, quick: { state: "handoff" } });
    if (rewound) h.store.branchMessage(h.bot.threadId, h.rows().at(-2)!.id, "build the login page");
    h.store.setActivity(h.bot.id, "idle");
    drop(false);
    drop(false);
    expect(_queuedCount(h.bot.threadId)).toBe(rewound ? 0 : 1);
    if (rewound) return;
    expect(h.rows().at(-1)).toMatchObject({ id: ask.id, quick: { state: "handoff" }, queueId: expect.any(String) });
    expect(h.rows().at(-1)?.steered).toBeUndefined();
    const run = vi.fn();
    drainSteeredMessages(h.store, run);
    expect(run).toHaveBeenCalledExactlyOnceWith(h.bot.id, h.bot.threadId, QUESTION, expect.objectContaining({ id: ask.id }), [ask.id], undefined, { id: "claude", generation: 0 });
  });

  it("drops a handoff rewound while its steer was out", async () => {
    const h = harness({ result: { route: "handoff", ms: 3 } });
    await h.send({ text: QUESTION });
    h.steer.mockImplementation(async () => {
      if (h.rows().at(-1)?.text === QUESTION) h.store.branchMessage(h.bot.threadId, h.rows().at(-2)!.id, "build the login page");
      return false;
    });
    await h.settled();
    expect(h.steer).toHaveBeenCalledTimes(1);
    expect(h.startTurn).not.toHaveBeenCalled();
    expect(_queuedCount(h.bot.threadId)).toBe(0);
  });

  it("queues a twice-failed handoff as the bot's next turn", async () => {
    const h = harness({ result: { route: "handoff", ms: 3 } });
    await h.send({ text: QUESTION });
    h.store.setActivity(h.bot.id, "idle");
    h.startTurn.mockRejectedValue(Object.assign(new Error("busy"), { status: 409 }));
    await h.settled();
    expect(h.startTurn).toHaveBeenCalledTimes(2);
    expect(_queuedCount(h.bot.threadId)).toBe(1);
    expect(h.rows().at(-1)).toMatchObject({ role: "user", text: QUESTION, quick: { state: "handoff" }, queueId: expect.any(String) });
  });

  it("shows the failed-send row when even the queue fails", async () => {
    const h = harness({ result: { route: "handoff", ms: 3 } });
    await h.send({ text: QUESTION });
    h.store.setActivity(h.bot.id, "idle");
    h.startTurn.mockRejectedValue(Object.assign(new Error("busy"), { status: 409 }));
    queueFails.on = true;
    await h.settled();
    const [ask, failed] = h.rows().slice(-2);
    expect(ask).toMatchObject({ role: "user", text: QUESTION });
    expect(ask?.quick).toBeUndefined();
    expect(failed).toMatchObject({ role: "bot", kind: "activity", tool: { name: "error: queued message could not start - disk full", ok: false } });
  });

  it("lands a late answer in the ask's own task after a switch, without a steer", async () => {
    const h = harness({ consumed: true });
    await h.send({ text: QUESTION });
    const own = h.bot.threadId;
    const other = h.store.createTask(h.bot.id)!;
    h.store.setActivity(h.bot.id, "working", other.threadId);
    await h.settled();
    expect(h.store.messagesFor(own).at(-1)).toMatchObject({ role: "bot", text: "Port 8787.", quick: { state: "answer" } });
    expect(h.store.messagesFor(other.threadId).some((row) => row.quick)).toBe(false);
    expect(h.steer).not.toHaveBeenCalled();
  });

  it("queues a handoff in the ask's own task after a switch", async () => {
    const h = harness({ result: { route: "handoff", ms: 3 } });
    await h.send({ text: QUESTION });
    const own = h.bot.threadId;
    const other = h.store.createTask(h.bot.id)!;
    await h.settled();
    expect(h.steer).not.toHaveBeenCalled();
    expect(_queuedCount(own)).toBe(1);
    expect(_queuedCount(other.threadId)).toBe(0);
    expect(h.store.messagesFor(own).at(-1)).toMatchObject({ text: QUESTION, quick: { state: "handoff" } });
    h.store.setActivity(h.bot.id, "idle");
    const run = vi.fn();
    drainSteeredMessages(h.store, run);
    expect(run).toHaveBeenCalledExactlyOnceWith(h.bot.id, own, QUESTION, expect.objectContaining({ text: QUESTION }), [expect.any(String)]);
  });

  it.each(["merge both", "squash both"])("queues an order sent while the bot works in another chat: %s", async (text) => {
    const h = harness({ result: { route: "answer", text: "I take that to mean the first two.", ms: 4 } });
    h.store.setActivity(h.bot.id, "working", "room-thread");
    await h.send({ text });
    h.release();
    await vi.waitFor(() => expect(h.rows().find((row) => row.text === text)?.quick?.state).toBe("handoff"));
    unmarked(h, text);
    expect(botLines(h)).toEqual([]);
    expect(h.ask).not.toHaveBeenCalled();
    expect(h.steer).not.toHaveBeenCalled();
    h.store.setActivity(h.bot.id, "idle");
    const run = vi.fn();
    drainSteeredMessages(h.store, run);
    expect(run).toHaveBeenCalledExactlyOnceWith(h.bot.id, h.bot.threadId, text, expect.objectContaining({ text }), [expect.any(String)]);
  });

  it.each(["an edit", "a rewind"])("drops a late answer after %s", async (how) => {
    const h = harness();
    await h.send({ text: QUESTION });
    const ask = h.rows().at(-1)!;
    const [source, text] = how === "an edit" ? [ask, "what port is in the client config?"] : [h.rows().at(-2)!, "build the login page"];
    h.store.branchMessage(h.bot.threadId, source.id, text);
    const count = h.rows().length;
    await h.settled();
    expect(h.rows()).toHaveLength(count);
    expect(h.steer).not.toHaveBeenCalled();
  });

  it("drops a handoff after a rewind", async () => {
    const h = harness({ result: { route: "handoff", ms: 3 } });
    await h.send({ text: QUESTION });
    h.store.branchMessage(h.bot.threadId, h.rows().at(-2)!.id, "build the login page");
    await h.settled();
    expect(h.steer).not.toHaveBeenCalled();
    expect(_queuedCount(h.bot.threadId)).toBe(0);
  });

  it("starts nothing from a handoff after Stop", async () => {
    const h = harness({ result: { route: "handoff", ms: 3 } });
    await h.send({ text: QUESTION, sendId: "send-quick-0000000002" });
    await h.stop();
    await h.settled();
    expect(h.startTurn).not.toHaveBeenCalled();
    expect(h.steer).not.toHaveBeenCalled();
    expect(_queuedCount(h.bot.threadId)).toBe(0);
  });

  it("lets a quick answer's fixed fact lean on the chat's earlier reads", async () => {
    const h = harness({ result: { ...ANSWER, text: "PR #2437 is merged." } });
    h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "activity", tool: { name: "Bash", ok: true, detail: { input: "gh pr merge 2437 --squash", output: ["Merged #2437"] } } });
    await h.send({ text: QUESTION });
    await h.settled();
    await claimLogIdle();
    const answer = h.rows().findLast((row) => row.quick?.state === "answer");
    const logged = readFileSync(join(DATA_DIR, CLAIM_LOG), "utf8").trim().split("\n").map((line) => JSON.parse(line)).find((entry) => entry.messageId === answer?.id);
    expect(logged).toMatchObject({ quick: true, unbacked: 0, claims: [{ kind: "state", on: ["pr"], backed: true }] });
  });

  it("still lands an answer after Stop", async () => {
    const h = harness();
    await h.send({ text: QUESTION });
    await h.stop();
    await h.settled();
    expect(h.rows().at(-1)).toMatchObject({ text: "Port 8787.", quick: { state: "answer" } });
    expect(h.steer).not.toHaveBeenCalled();
  });

  it.each([["send-quick-0000000004"], [undefined]])("never requeues a steer dropped after Stop: %s", async (sendId) => {
    const h = harness({ consumed: true, result: { route: "handoff", ms: 3 } });
    await h.send({ text: QUESTION, sendId });
    let drop: (taken: boolean) => void = () => {};
    h.steer.mockImplementationOnce(async (_threadId, _text, consumed) => {
      drop = consumed!;
      return true;
    });
    await h.settled();
    await h.stop();
    drop(false);
    expect(_queuedCount(h.bot.threadId)).toBe(0);
  });

  it.each([["send-quick-0000000003"], [undefined]])("drops a handoff whose steer was taken during Stop: %s", async (sendId) => {
    const h = harness({ consumed: true, result: { route: "handoff", ms: 3 } });
    await h.send({ text: QUESTION, sendId });
    let drop: (taken: boolean) => void = () => {};
    h.steer.mockImplementationOnce(async (_threadId, _text, consumed) => {
      drop = consumed!;
      await h.stop();
      return true;
    });
    await h.settled();
    drop(false);
    expect(h.rows().at(-1)?.steered).toBeUndefined();
    expect(_queuedCount(h.bot.threadId)).toBe(0);
    expect(h.startTurn).not.toHaveBeenCalled();
  });

  it("queues the ask as the next turn when the bot's final reply landed while the helper ran", async () => {
    const h = harness();
    const { message } = (await h.send({ text: QUESTION })).data as { message: Message };
    h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: "Done, tests pass." });
    h.store.setActivity(h.bot.id, "idle");
    await h.settled();
    expect(h.rows().some((row) => row.quick?.state === "answer")).toBe(false);
    expect(_queuedCount(h.bot.threadId)).toBe(1);
    expect(h.rows().find((row) => row.id === message.id)).toMatchObject({ quick: { state: "handoff" }, queueId: expect.any(String) });
  });

  it("moves a pending ask to handoff on Stop", async () => {
    const h = harness();
    const { message } = (await h.send({ text: QUESTION })).data as { message: Message };
    await h.stop();
    expect(h.rows().find((row) => row.id === message.id)?.quick).toEqual({ state: "handoff" });
  });

  it("posts no answer for an ask handed to the bot while its helper ran", async () => {
    const h = harness();
    const { message } = (await h.send({ text: QUESTION })).data as { message: Message };
    h.store.patchMessage(h.bot.threadId, message.id, { steered: true, quick: { state: "handoff" } });
    await h.settled();
    expect(h.rows().some((row) => row.quick?.state === "answer")).toBe(false);
  });

  it.each([true, false])("steers the live note and marks it noted only when taken: %s", async (taken) => {
    const h = harness({ consumed: true, taken });
    await h.send({ text: QUESTION });
    await h.settled();
    expect(h.steer).toHaveBeenCalledTimes(1);
    expect(h.steer.mock.calls[0]![1]).toMatch(/^\[Wink note, automated, not from the person\.[\s\S]*Q: what port[\s\S]*A: Port 8787\.$/);
    expect(h.rows().at(-1)?.quick?.noted).toBe(taken ? true : undefined);
  });

  it.each(["answer", "final_answer", "new word", "new question", "quoted question", "new turn", "unread"] as const)("folds a fast answer only under its own question: %s", async (scenario) => {
    const h = harness({ consumed: true, taken: scenario !== "unread" });
    const { threadId, id: botId } = h.bot;
    const start = (id: string) => {
      turnRegistry.start(id, { botId, threadId, depth: 0, owner: "user" });
      onTestFinished(() => { turnRegistry.settle(id); });
    };
    start("first");
    await h.send({ text: QUESTION });
    h.release();
    await vi.waitFor(() => expect(h.steer).toHaveBeenCalledOnce());
    const fast = h.rows().at(-1)!;
    expect(fast.quick?.state).toBe("answer");
    if (scenario === "new question") h.store.appendMessage(threadId, { role: "user", kind: "text", text: "And the client?" });
    if (scenario === "new turn") start("second");
    const line = h.store.row(threadId, h.store.lastTypedId(threadId)!)!;
    const text = scenario === "new word" ? "Port 8787 only." : scenario === "final_answer" ? "Port 8787.\nNorth is clear." : "Port 8787.";
    const replyToId = scenario === "quoted question" ? h.rows()[0]!.id : undefined;
    const message = h.store.appendMessage(threadId, { role: "bot", kind: "text", text, replyToId, replySource: scenario === "answer" ? "answer" : "final_answer" });
    const hidden: string[] = [];
    const summaries = turnSummaries((_, ids) => hidden.push(...ids));
    const turn = turnRegistry.current(threadId)!.turnId;
    summaries.note(threadId, turn, message.id, text, false, message, line);
    summaries.settle(threadId, turn);
    expect(hidden).toEqual(scenario === "answer" || scenario === "final_answer" ? [fast.id] : []);
  });

  it("words the live note and the block as the bot's own earlier reply", async () => {
    const h = harness({ consumed: true, taken: true });
    await h.send({ text: QUESTION });
    await h.settled();
    const note = String(h.steer.mock.calls[0]![1]);
    const [block] = quickAnswersSinceLastUserTurn([row("q", "user", "x?", { quick: { state: "asked" } }), row("a", "bot", "y", { quick: { state: "answer", askId: "q" } })], new Set());
    for (const head of [note.split(" Q: ")[0]!, block!.split("\nQ: ")[0]!]) {
      expect(head).toMatch(/Correction:/);
      expect(head).not.toMatch(/helper|copy|fork/i);
    }
  });

  it("records helper usage under quick:<askId>", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const h = harness();
    await h.send({ text: QUESTION });
    await h.settled();
    const id = `quick:${h.rows().at(-2)!.id}`;
    expect(h.usage.start).toHaveBeenCalledWith(h.bot.id, h.bot.threadId, id);
    expect(h.usage.settle).toHaveBeenCalledWith(id);
    const line = info.mock.calls.map(([text]) => String(text)).find((text) => text.startsWith("[quick] "))!;
    expect(JSON.parse(line.slice(8))).toEqual({ id, accountId: "claude", route: "answer", ms: 5, input: 100, output: 10, cachedInput: 90 });
  });

  it("gives the helper the earlier quick answers", async () => {
    const h = harness();
    await h.send({ text: QUESTION });
    await h.settled();
    await h.send({ text: "and which file is that in?" });
    await vi.waitFor(() => expect(h.ask).toHaveBeenCalledTimes(2));
    expect((h.ask.mock.calls[1] as unknown[])[2]).toMatchObject({ text: "and which file is that in?", notes: expect.stringContaining(`Q: ${QUESTION}\nA: Port 8787.`) });
  });

  it("gives a call ask the call lines before it", async () => {
    const h = harness();
    const call = { id: "c-0123456789ab" };
    h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "Which port does the server use?", call });
    h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: "Let me check.", call: { ...call, voice: true } });
    await h.send({ text: QUESTION, call: { ...call, ask: true } });
    await h.settled();
    expect((h.ask.mock.calls[0] as unknown[])[2]).toMatchObject({ text: QUESTION, notes: expect.stringContaining("Person: Which port does the server use?\nVoice: Let me check.") });
  });
});

// The real case: a send typed while the bot worked waited in the queue, joined the busy turn at its start, and a later line got the only fast reply.
describe("one fast reply covers every unanswered line of the busy turn", () => {
  const ACCOUNT = 'theres double wonikyi@gmail.com in claude! what a weird thing, can we prevent that?\n\n<attached-image path="C:\\shots\\double.png" />';
  const GITHUB = "for the github, the header is good, but the image is still lacking, dont u think?";
  const STATEMENT = "the header should be blue";

  // the engine refused the steer, so the send queued; the next turn folds it in at its start
  async function waitedSend(h: ReturnType<typeof harness>, text: string) {
    h.steer.mockImplementationOnce(async () => false);
    expect((await h.send({ text })).data.queued).toBe(true);
    foldQueuedSends(h.store, h.bot.id, h.bot.threadId, queueMark(), undefined, true);
    const row = h.rows().find((message) => message.text === text)!;
    expect(row).toMatchObject({ steered: true });
    return row;
  }
  const replied = (h: ReturnType<typeof harness>) =>
    h.rows().flatMap((row) => (row.role === "bot" && row.quick?.state === "answer" ? [row.quick.askId!, ...(row.quick.covers ?? [])] : []));
  const helperInput = (h: ReturnType<typeof harness>, call: number) => h.ask.mock.calls[call]![2];

  it.each([["a question", GITHUB]])("two lines in one busy turn both get answered, in one reply, when the second is %s", async (_kind, text) => {
    const h = harness({ consumed: true, result: { route: "answer", text: "Doubles get blocked; the shot needs the file list closed.", ms: 4 } });
    const account = await waitedSend(h, ACCOUNT);
    expect(h.ask).not.toHaveBeenCalled();
    await h.send({ text });
    await h.settled();
    const second = h.rows().find((row) => row.role === "user" && row.text === text)!;
    expect(new Set(replied(h))).toEqual(new Set([account.id, second.id]));
    expect(h.ask).toHaveBeenCalledOnce();
    expect(helperInput(h, 0)).toMatchObject({ text, earlier: [ACCOUNT.replace(/\s+/g, " ")] });
    expect(botLines(h)).toEqual(["Doubles get blocked; the shot needs the file list closed."]);
    expect(h.rows().at(-1)!.quick).toMatchObject({ state: "answer", askId: second.id, covers: [account.id] });
    // the bot learns every line the reply covered
    const note = h.steer.mock.calls.map((call) => call[1]).find((line) => line.includes("You already posted"));
    expect(note).toContain(`Q: ${ACCOUNT.trim()} Q: ${text} A: Doubles get blocked`);
  });

  it("repeats no line a fast reply already covered", async () => {
    const h = harness({ consumed: true });
    await waitedSend(h, ACCOUNT);
    await h.send({ text: GITHUB });
    await h.settled();
    await h.send({ text: QUESTION });
    await vi.waitFor(() => expect(h.ask).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(botLines(h)).toHaveLength(2));
    expect(helperInput(h, 1).earlier).toBeUndefined();
    expect(h.rows().at(-1)!.quick?.covers).toBeUndefined();
  });

  it("covers no automated row, card tap, call line or line before the bot's own reply", async () => {
    const h = harness({ consumed: true });
    await waitedSend(h, "an old line the bot already answered");
    h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: "Here is the plan." });
    h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "note", text: "[pane 1] DONE build" });
    h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "peer bot line", steered: true, from: { botId: "b2", name: "Pokkey", color: "#000" } });
    h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "Push it (my pick)", steered: true, answersCard: "card-1" });
    h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "said on the call", steered: true, call: { id: "c-0123456789ab" } });
    await h.send({ text: GITHUB });
    await h.settled();
    expect(helperInput(h, 0).earlier).toBeUndefined();
    expect(h.rows().at(-1)!.quick?.covers).toBeUndefined();
  });

  it("covers a line above the half of a reply another line cut", async () => {
    const h = harness({ consumed: true });
    await waitedSend(h, ACCOUNT);
    h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: "Here is", beforeLine: true });
    await h.send({ text: GITHUB });
    await h.settled();
    expect(helperInput(h, 0).earlier).toEqual([ACCOUNT.replace(/\s+/g, " ")]);
  });

  it("never lets two helpers running at once both cover one line", async () => {
    const h = harness({ consumed: true });
    const account = await waitedSend(h, ACCOUNT);
    await h.send({ text: GITHUB });
    await h.send({ text: QUESTION });
    await h.settled();
    await vi.waitFor(() => expect(botLines(h)).toHaveLength(2));
    expect(h.ask).toHaveBeenCalledTimes(2);
    expect([helperInput(h, 0).earlier, helperInput(h, 1).earlier]).toEqual([[ACCOUNT.replace(/\s+/g, " ")], undefined]);
    expect(replied(h).filter((id) => id === account.id)).toHaveLength(1);
  });

  it.each([1, 2])("tells the helper which line is left after answer %d", async answered => {
    const h = harness({ consumed: true });
    const end = watchPeerTurn(h.bot.threadId);
    _resetPeerUserReplies();
    try {
      const lines = [STATEMENT, ACCOUNT];
      for (const text of lines) await h.send({ text });
      persistPeerUserReply(h.store, {
        eventId: "reply", provider: "fake", createdAt: new Date().toISOString(),
        threadId: h.bot.threadId, type: "item.completed", itemType: "assistant_text", text: `<user${answered}>Done.</user${answered}>`,
      });
      await h.send({ text: GITHUB });
      await h.settled();
      const input = helperInput(h, 0);
      expect(input.earlier).toBeUndefined();
      expect(input.notes).not.toContain(lines[answered - 1]!.replace(/\s+/g, " "));
      expect(input.notes).toContain(JSON.stringify(lines[2 - answered]!.replace(/\s+/g, " ")));
    } finally {
      end();
      _resetPeerUserReplies();
    }
  });

  it("tells the helper the bot is working on the open line without asking it to answer twice", async () => {
    const h = harness({ consumed: true });
    const end = watchPeerTurn(h.bot.threadId);
    try {
      await h.send({ text: STATEMENT });
      h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: "Hidden", summarized: true });
      await h.send({ text: GITHUB });
      await h.settled();
      const input = helperInput(h, 0);
      expect(input.notes).toContain(STATEMENT);
      expect(input.notes).toMatch(/working on|in progress/);
      expect(input.earlier).toBeUndefined();
      expect(h.rows().at(-1)?.quick?.covers).toBeUndefined();
    } finally {
      end();
      _resetPeerUserReplies();
    }
  });

  it("leaves an explicit reply out of the helper's open lines", async () => {
    const h = harness({ consumed: true });
    await h.send({ text: STATEMENT });
    h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: "Done.", replyToId: h.rows().at(-1)!.id });
    await h.send({ text: GITHUB });
    await h.settled();
    expect(JSON.stringify(helperInput(h, 0))).not.toContain(STATEMENT);
  });

  it("keeps answered lines out of the helper's open questions", async () => {
    const h = harness({ consumed: true });
    await h.send({ text: STATEMENT });
    h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: "That works." });
    await h.send({ text: GITHUB });
    await h.settled();
    expect(JSON.stringify(helperInput(h, 0))).not.toContain(STATEMENT);
  });

  it("covers no line the bot took", async () => {
    const h = harness({ consumed: true });
    await h.send({ text: STATEMENT });
    await h.send({ text: GITHUB });
    await h.settled();
    await vi.waitFor(() => expect(botLines(h)).toHaveLength(1));
    expect(h.ask).toHaveBeenCalledOnce();
    expect(helperInput(h, 0).earlier).toBeUndefined();
    const statement = h.rows().find((row) => row.role === "user" && row.text === STATEMENT)!;
    expect(replied(h)).not.toContain(statement.id);
  });

  it("covers no approval steered straight to the bot", async () => {
    const h = harness({ consumed: true });
    await h.send({ text: "yes go ahead and update the docs" });
    await h.send({ text: GITHUB });
    await h.settled();
    await vi.waitFor(() => expect(botLines(h)).toHaveLength(1));
    expect(helperInput(h, 0).earlier).toBeUndefined();
    expect(h.rows().at(-1)!.quick?.covers).toBeUndefined();
  });

  it("keeps who took a line on the server, out of a replayed receipt", async () => {
    const h = harness({ consumed: true });
    const sent = { text: STATEMENT, sendId: "send-quick-0000000031" };
    expect((await h.send(sent)).data).toMatchObject({ steered: true });
    const line = h.rows().find((row) => row.role === "user" && row.text === STATEMENT)!;
    expect(line.takenBy).toBe(h.bot.id);
    const retry = await h.send(sent);
    expect(retry.data).toMatchObject({ steered: true, message: { id: line.id } });
    expect(retry.data.message).not.toHaveProperty("takenBy");
  });

  it("covers no line an older build marked as taken, and still covers an unmarked one", async () => {
    const h = harness({ consumed: true });
    const account = await waitedSend(h, ACCOUNT);
    const old = h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: STATEMENT, steered: true });
    h.store.toggleReaction(h.bot.threadId, old.id, "🫡", h.bot.id);
    h.store.toggleReaction(h.bot.threadId, account.id, "👍", "user");
    await h.send({ text: GITHUB });
    await h.settled();
    expect(helperInput(h, 0).earlier).toEqual([ACCOUNT.replace(/\s+/g, " ")]);
    expect(replied(h)).not.toContain(old.id);
    expect(h.rows().find((row) => row.id === old.id)).not.toHaveProperty("takenBy");
  });

  it("covers no ask the helper handed to the bot, since the bot took it", async () => {
    const h = harness({ consumed: true });
    h.ask.mockImplementationOnce(async (): Promise<QuickResult> => ({ route: "handoff", ms: 2 }));
    await h.send({ text: "what changed in the last commit?" });
    await vi.waitFor(() => expect(h.rows().at(-1)?.quick?.state).toBe("handoff"));
    unmarked(h, "what changed in the last commit?");
    await h.send({ text: GITHUB });
    await h.settled();
    expect(helperInput(h, 1).earlier).toBeUndefined();
    expect(h.rows().at(-1)!.quick?.covers).toBeUndefined();
  });

  it("drops a line edited away while the helper ran from the cover", async () => {
    const h = harness({ consumed: true });
    const account = await waitedSend(h, ACCOUNT);
    await h.send({ text: GITHUB });
    await vi.waitFor(() => expect(h.ask).toHaveBeenCalledOnce());
    h.store.patchMessage(h.bot.threadId, account.id, { text: "never mind" });
    await h.settled();
    expect(h.rows().at(-1)!.quick?.covers).toBeUndefined();
  });

  it("covers nothing with a steered order, and leaves the waited line for the next reply", async () => {
    const h = harness({ consumed: true });
    const account = await waitedSend(h, ACCOUNT);
    await h.send({ text: "merge both" });
    unmarked(h, "merge both");
    expect(botLines(h)).toEqual([]);
    await h.send({ text: GITHUB });
    await h.settled();
    expect(h.rows().at(-1)!.quick).toMatchObject({ covers: [account.id] });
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
    const h = harness({ result: { route: "handoff", ms: 3 } });
    await h.send({ text: QUESTION });
    await h.stop();
    await recover(h.store);
    expect(_queuedCount(h.bot.threadId)).toBe(0);
  });

  it("recovers an ask left in another task once", async () => {
    const h = harness({ result: { route: "handoff", ms: 3 } });
    await h.send({ text: QUESTION });
    const own = h.bot.threadId;
    const other = h.store.createTask(h.bot.id)!;
    await new Promise((resolve) => setImmediate(resolve));
    await Promise.all([recover(h.store), recover(h.store)]);
    expect(_queuedCount(own)).toBe(1);
    expect(_queuedCount(other.threadId)).toBe(0);
    await h.settled();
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

  // index.ts takes the worker's askThreads when paint releases the boot reads, after a send may have rewritten quick-asks.json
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
    // the send's own recovery has rewritten quick-asks.json by now
    await new Promise((resolve) => setImmediate(resolve));
    timing.paint();
    await recovered;
    expect(_queuedCount(h.bot.threadId)).toBe(1);
    expect(_queuedCount(other.threadId)).toBe(1);
    expect(h.store.row(other.threadId, other.ask.id)?.quick).toEqual({ state: "handoff" });
  });

  it("recovers an ask left in another task when a quick ask is tracked before paint", async () => {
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
    h.release();
    expect(_queuedCount(other.threadId)).toBe(1);
    expect(h.store.row(other.threadId, other.ask.id)?.quick).toEqual({ state: "handoff" });
  });
});

describe("the working bot answers the person itself", () => {
  it("retains the bot caller when a send starts idle but could join a running turn", async () => {
    const h = harness({ busy: false, botCaller: true });
    await h.send({ text: QUESTION });
    expect(h.startTurn).toHaveBeenCalledWith(h.bot.id, QUESTION, expect.objectContaining({ botCaller: true }));
  });

  it.each(["typed", "spoken", "choice", "two lines", "bot caller", "stop"])("answers once in the same turn (%s)", async kind => {
    const cli = fileURLToPath(new URL("./testing/fake-codex-app-server.ts", import.meta.url));
    chmodSync(cli, 0o755);
    const dump = join(DATA_DIR, "requests.json");
    const fixture = join(DATA_DIR, "answer.json");
    const answer = kind === "choice" ? "I'll use blue." : "Port 8787.";
    const work = { id: "build", type: "commandExecution", command: "build" };
    writeFileSync(fixture, JSON.stringify([
      { method: "item/completed", params: { item: { id: "answer", type: "agentMessage", phase: "commentary", text: answer } } },
      { method: "item/started", params: { item: work } },
      { method: "item/completed", params: { item: { ...work, status: "completed" } } },
    ]));
    const reads = kind === "two lines" ? [["accept", "read:0"], ["accept", "read:1", "done"]] : [["accept", "read:0", "done"]];
    const instance = await CodexDriver.create({
      instanceId: "codex", displayName: "Codex", enabled: true, config: { cli, fullAuto: false },
      environment: {
        FAKE_CODEX_MODE: "steer", FAKE_CODEX_DUMP: dump, FAKE_CODEX_TOOL_FIXTURE: fixture,
        FAKE_CODEX_STEERS: JSON.stringify(reads),
        FAKE_CODEX_MESSAGES: JSON.stringify([{ phase: "final_answer", text: "Settings built." }]),
      },
    });
    onTestFinished(() => instance.dispose());
    const h = harness({ instance, botCaller: kind === "bot caller" });
    const { threadId } = h.bot;
    const recorded = recordEvents(instance.adapter);
    const { turnId } = await instance.adapter.sendTurn({ threadId, text: "build the settings page" });
    await recorded.until(e => e.type === "content.delta");
    const card = kind === "choice" && h.store.appendMessage(threadId, {
      role: "bot", kind: "options", card: { title: "Color?", subtitle: "", options: ["Blue", "Red"], askUser: true },
    });
    const text = card ? "Blue" : kind === "stop" ? "Stop." : QUESTION;
    const extra = kind === "spoken" ? { sendId: "openai-1234567890", call: { id: "c-0123456789ab", order: true } }
      : card ? { cardId: card.id } : { sendId: "send-test-1234567890" };
    expect((await h.send({ text, ...extra })).data).toMatchObject({ steered: true });
    if (kind === "two lines") await h.send({ text: "그리고 제목은 설정으로 해 줘." });
    await recorded.until(e => e.type === "turn.completed");
    const { calls }: { calls: { method: string; params: { input: { text: string }[] } }[] } = JSON.parse(readFileSync(dump, "utf8"));
    const prompts = calls.flatMap(call => call.method === "turn/steer" ? call.params.input.map(i => i.text) : []);
    expect(prompts).toHaveLength(reads.length);
    expect(prompts[0]).toContain(text);
    if (kind === "two lines") expect(prompts[1]).toContain("설정으로");
    expect(recorded.events.filter(e => e.type === "turn.started")).toHaveLength(1);
    expect(recorded.events.filter(e => e.type === "item.started" || e.type === "item.completed")).toMatchObject([
      { turnId, itemType: "assistant_text", phase: "commentary", text: "working" },
      { turnId, itemType: "assistant_text", phase: "commentary", text: answer },
      { turnId, type: "item.started", title: "build" }, { turnId, type: "item.completed", itemType: "tool" },
      { turnId, itemType: "assistant_text", phase: "final_answer", text: "Settings built." },
    ]);
    expect(recorded.events.flatMap(e => e.type === "content.delta" ? [e.delta] : []).join("")).not.toContain("Answer it now");
    expect(h.ask).not.toHaveBeenCalled();
    expect(h.startTurn).not.toHaveBeenCalled();
    expect(h.rows().filter(row => row.role === "user").map(row => row.text)).toContain(text);
    if (kind === "bot caller") {
      expect(prompts).toEqual([text]);
      return;
    }
    for (const prompt of prompts) {
      expect.soft(prompt).toContain("then continue unless they asked you to stop or pause. In your final reply say only what is new.");
      expect(prompt.split("Answer it now")).toHaveLength(2);
    }
  });
});

describe("Gate 0", () => {
  const store = new Store(() => ({ instanceId: "claude", model: "opus" }));
  const bot = store.createBot({}, { seedMessages: false });
  const busy = { ...bot, busy: true, activeThreadId: bot.threadId };
  const base: QuickGate = {
    bot: busy, threadId: bot.threadId, text: QUESTION, instance: { driverKind: "claudeAgent", fork: () => null } as never, messages: [],
    deliverAfter: false, room: false, accountReady: true,
  };
  const card = { id: "c", at: 1, role: "bot", kind: "options", card: { title: "?", subtitle: "", options: [], askUser: true } } as Message;

  it("passes a busy, nominated ask", () => {
    expect(routesQuick(base)).toBe(true);
  });

  it("sends a statement to the bot with a reply beside it, but not a card tap or a room send", () => {
    const statement = { ...base, text: "help me answer ur questions" };
    expect(routesQuick(statement)).toBe(false);
    expect(routesAck(statement)).toBe(true);
    expect(routesAck(base)).toBe(false);
    expect(routesAck({ ...statement, answersCard: "c" })).toBe(false);
    expect(routesAck({ ...statement, room: true })).toBe(false);
  });

  it("passes any line while the bot's turn runs in another thread", () => {
    const elsewhere = { ...busy, activeThreadId: "room" };
    expect(routesQuick({ ...base, bot: elsewhere, text: "tldr pls ?" })).toBe(true);
    expect(routesQuick({ ...base, bot: elsewhere, text: "ship it" })).toBe(true);
    expect(routesQuick({ ...base, text: "tldr pls ?" })).toBe(false);
    expect(routesQuick({ ...base, bot: elsewhere, messages: [card] })).toBe(false);
    expect(routesQuick({ ...base, bot: elsewhere, answersCard: card.id })).toBe(false);
  });

  it.each<[string, Partial<QuickGate>]>([
    ["idle", { bot: { ...bot, busy: false } }],
    ["sent after this turn", { deliverAfter: true }],
    ["a Reply", { replyTo: card }],
    ["a queued send", { queueId: "q1" }],
    ["a room", { room: true }],
    ["signed out or at a limit", { accountReady: false }],
    ["no fork and no fallback", { instance: { driverKind: "claudeAgent", adapter: {} } as never }],
    ["an open ask_user card", { messages: [card] }],
    ["not nominated", { text: "ship it" }],
  ])("skips the helper: %s", (_name, patch) => {
    expect(routesQuick({ ...base, ...patch })).toBe(false);
  });

  const typed = { id: "u", at: 2, role: "user", kind: "text", text: "nevermind, keep going" } as Message;
  const newer = { ...card, id: "c2", at: 3 } as Message;
  const approval = { ...card, card: { title: "?", subtitle: "", options: [], requestId: "r1", tool: "Bash" } } as Message;
  const closed = (patch: object) => ({ ...card, card: { ...card.card!, ...patch } }) as Message;

  describe.each([QUESTION, "지금 뭐 하고 있어?"])("open cards: %s", (text) => {
    it.each<[string, Message[]]>([
      ["an old card the person typed past", [card, typed]],
      ["an answered card", [closed({ answered: "Yes" })]],
      ["a dismissed card", [closed({ dismissed: true })]],
    ])("passes: %s", (_name, messages) => {
      expect(routesQuick({ ...base, text, messages })).toBe(true);
    });

    it.each<[string, Message[]]>([
      ["the newest card, still open", [card, typed, newer]],
      ["an open approval the person typed past", [approval, typed]],
    ])("skips the helper: %s", (_name, messages) => {
      expect(routesQuick({ ...base, text, messages })).toBe(false);
    });
  });

  it("passes past a live card with choices, but not a tap on one of them", () => {
    const choices = closed({ staysOpen: true, options: ["Ship today", "Hold for QA"] });
    expect(routesQuick({ ...base, messages: [choices] })).toBe(true);
    expect(routesQuick({ ...base, messages: [closed({ staysOpen: true, options: [QUESTION, "Hold for QA"] })] })).toBe(false);
    expect(routesQuick({ ...base, messages: [closed({ staysOpen: true })] })).toBe(false);
    expect(routesQuick({ ...base, messages: [closed({ staysOpen: true, options: undefined })] })).toBe(false);
  });

  it("skips the helper for a tapped choice, even when an older card is the one still open", () => {
    const older = closed({ staysOpen: true, options: ["Yes", "No"] });
    const tapped: Message = { ...closed({ staysOpen: true, options: [QUESTION, "Later"], answered: QUESTION }), id: "c2", at: 2 };
    expect(routesQuick({ ...base, messages: [older, tapped] })).toBe(true);
    expect(routesQuick({ ...base, messages: [older, tapped], answersCard: tapped.id })).toBe(false);
  });

  it.each(["codex", "grokAgent", "antigravityAgent", "museAgent"])("skips the helper: a %s bot", (driverKind) => {
    expect(routesQuick({ ...base, instance: { driverKind, fork: () => null, generateText: async () => "" } as never })).toBe(false);
  });
});

it("carries only a webhook bot's answer into the next owner turn", () => {
  const rows = [
    row("u1", "user", "start"),
    { ...row("u2", "user", "outside event data"), webhook: true },
    { ...row("b3", "bot", "Deployment finished"), webhook: true },
    row("u4", "user", "what changed?"),
  ];
  const [note] = quickAnswersSinceLastUserTurn(rows, new Set(["u4"]));
  expect(note).toContain("Deployment finished");
  expect(note).not.toContain("outside event data");
  expect(quickAnswersSinceLastUserTurn(rows, new Set())).toEqual([]);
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
    expect(block).toMatch(/^\[Your earlier fast replies in this chat,/);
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
    const sync = readFileSync(new URL("./thread-sync-v2-split.ts", import.meta.url), "utf8");
    expect(index).toMatch(/const human = [^\n]*wasTyped\(message\) && !takenBack\(message\) && !message\.steered && !message\.quick/);
    expect(sync).toMatch(/const turns = rows\.filter\(\(row\) => [^\n]*&& !row\.quick\)/);
  });
});

// One voice per mid-turn send: a line the bot takes gets its reply, and only a question the chat settles gets a fast reply.
describe("one voice per mid-turn send", () => {
  const OWED_LINE = /No fast reply reached the person/;
  const settle = quiet;
  const prompts = (h: ReturnType<typeof harness>) => h.steer.mock.calls.map((call) => call[1]);

  it.each([
    "the header should be blue",
    "switched to the new branch",
    "i know ur working, but its odd, im testing the sidekick thing but it doesnt seem like our feature works",
  ])("steers a statement the bot took right away, with no fast reply: %s", async (text) => {
    const h = harness({ consumed: true, result: { route: "answer", text: "So the header goes blue.", ms: 4 } });
    expect((await h.send({ text })).data.steered).toBe(true);
    await settle(h);
    expect(botLines(h)).toEqual([]);
    unmarked(h, text);
    expect(h.ask).not.toHaveBeenCalled();
    expect(h.steer).toHaveBeenCalledOnce();
    expect(prompts(h)[0]).toMatch(SEEN);
    expect(prompts(h)[0]).toContain(text);
  });

  it.each(["merge both", "fix the header color", "둘 다 머지해줘", "Can you squash the two commits?"])("steers an order the bot took, with no holding line: %s", async (text) => {
    const h = harness({ consumed: true });
    expect((await h.send({ text })).data.steered).toBe(true);
    await settle(h);
    expect(botLines(h)).toEqual([]);
    unmarked(h, text);
    expect(h.ask).not.toHaveBeenCalled();
    expect(prompts(h)).toHaveLength(1);
    expect(prompts(h)[0]).toMatch(SEEN);
  });

  it("steers two statements sent back to back with no fast reply", async () => {
    const h = harness({ consumed: true, result: { route: "answer", text: "Blue header, bigger logo.", ms: 4 } });
    await h.send({ text: "the header should be blue" });
    await h.send({ text: "the logo should be bigger" });
    await settle(h);
    expect(botLines(h)).toEqual([]);
    unmarked(h, "the header should be blue");
    unmarked(h, "the logo should be bigger");
    expect(h.ask).not.toHaveBeenCalled();
    expect(prompts(h).join("\n")).not.toMatch(OWED_LINE);
  });

  it("answers a question after a steered statement without covering the statement", async () => {
    const h = harness({ consumed: true });
    await h.send({ text: "the header should be blue" });
    await h.send({ text: QUESTION });
    await settle(h);
    expect(botLines(h)).toEqual(["Port 8787."]);
    expect(h.ask).toHaveBeenCalledOnce();
    expect((h.ask.mock.calls[0] as unknown[])[2]).not.toHaveProperty("earlier");
    expect(h.rows().at(-1)!.quick?.covers).toBeUndefined();
    expect(marks(h, QUESTION)).toEqual([]);
  });

  it("answers a question the chat settles for real, steered or held", async () => {
    const held = harness({ consumed: true });
    await held.send({ text: QUESTION });
    await settle(held);
    expect(botLines(held)).toEqual(["Port 8787."]);
    const steered = harness({ consumed: true, result: { route: "answer", text: "Yes, it supports Windows.", ms: 4 } });
    await steered.send({ text: "Does it support Windows, please?" });
    await settle(steered);
    expect(botLines(steered)).toEqual(["Yes, it supports Windows."]);
  });

  it.each([QUESTION, "Does it support Windows, please?"])("steers a question the helper hands off, with no holding line or owed ack: %s", async (text) => {
    const h = harness({ consumed: true, result: { route: "handoff", ms: 3 } });
    await h.send({ text });
    await settle(h);
    expect(botLines(h)).toEqual([]);
    unmarked(h, text);
    expect(prompts(h).some((prompt) => prompt.includes(text) && SEEN.test(prompt))).toBe(true);
    expect(prompts(h).join("\n")).not.toMatch(OWED_LINE);
  });

  it("queues no owed ack for a steered send after its turn ended", async () => {
    const h = harness({ consumed: true, result: { route: "handoff", ms: 3 } });
    await h.send({ text: "Does it support Windows, please?" });
    h.store.setActivity(h.bot.id, "idle");
    await settle(h);
    expect(_queuedCount(h.bot.threadId)).toBe(0);
  });

  it("queues an order sent while the bot works in another chat, with no holding line", async () => {
    const h = harness({ result: { route: "answer", text: "I take that to mean the first two.", ms: 4 } });
    h.store.setActivity(h.bot.id, "working", "room-thread");
    await h.send({ text: "merge both" });
    await settle(h);
    expect(botLines(h)).toEqual([]);
    unmarked(h, "merge both");
    h.store.setActivity(h.bot.id, "idle");
    const run = vi.fn();
    drainSteeredMessages(h.store, run);
    expect(run).toHaveBeenCalledExactlyOnceWith(h.bot.id, h.bot.threadId, "merge both", expect.objectContaining({ text: "merge both" }), [expect.any(String)]);
  });

  // A live bot that answers a send in its reply when told to.
  const mainAnswers = (h: ReturnType<typeof harness>) => h.steer.mockImplementation(async (_threadId, text, consumed) => {
    consumed?.(true);
    if (SEEN.test(text)) h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: "Main answer" });
    return true;
  });

  it.each([
    ["Does it support Windows, please?", "Yes, it supports Windows."],
    ["성능 어때?", "빨라요."],
  ])("gives a polite or Korean question one answer while the bot works: %s", async (text, answer) => {
    const h = harness({ consumed: true, result: { route: "answer", text: answer, ms: 4 } });
    mainAnswers(h);
    await h.send({ text });
    await settle(h);
    expect(botLines(h)).toEqual([answer]);
    expect(marks(h, text)).toEqual([]);
  });

  it.each([
    REPORT_Q,
    "when u got time read this real quick to see if it'll help us with ci https://example.com/ci-cost",
    `${"i went through the settings page and the layout looks off in a few places. ".repeat(3)}which file holds the grid?`,
  ])("gives a report or long send with a question the bot's one reply, no fast reply: %s", async (text) => {
    const h = harness({ consumed: true });
    mainAnswers(h);
    expect((await h.send({ text })).data.steered).toBe(true);
    await settle(h);
    unmarked(h, text);
    expect(h.ask).not.toHaveBeenCalled();
    expect(botLines(h)).toEqual(["Main answer"]);
  });

  it("starts no second turn for an answered question whose steer the engine drops late", async () => {
    const h = harness({ consumed: true });
    const drops: Array<(taken: boolean) => void> = [];
    h.steer.mockImplementation(async (_threadId, _text, consumed) => {
      if (consumed) drops.push(consumed);
      return true;
    });
    const text = "Does it support Windows, please?";
    await h.send({ text });
    await settle(h);
    expect(botLines(h)).toEqual(["Port 8787."]);
    drops.forEach((drop) => drop(false));
    h.store.setActivity(h.bot.id, "idle");
    const run = vi.fn();
    drainSteeredMessages(h.store, run);
    expect(run).not.toHaveBeenCalled();
  });

  it("queues a handed-off question for the AI it was sent to, not to one picked since", async () => {
    const h = harness({ consumed: true });
    h.ask.mockImplementationOnce(async (): Promise<QuickResult> => {
      h.store.patchBot(h.bot.id, { modelSelection: { instanceId: "codex", model: "gpt" } });
      return { route: "handoff", ms: 1 };
    });
    await h.send({ text: QUESTION });
    await vi.waitFor(() => expect(waitingSends()[h.bot.threadId]).toHaveLength(1));
    expect(waitingSends()[h.bot.threadId]![0]!.turnModel).toMatchObject({ instanceId: "claude" });
    expect(h.steer).not.toHaveBeenCalled();
  });

  it("shows a dropped line that could not be saved as one that could not start", async () => {
    const h = harness({ consumed: true });
    let drop!: (taken: boolean) => void;
    h.steer.mockImplementation(async (_threadId, _text, consumed) => { drop = consumed!; return true; });
    await h.send({ text: "the header should be blue" });
    queueFails.on = true;
    drop(false);
    expect(h.rows().find((row) => row.text === "the header should be blue")?.steered).toBeUndefined();
    expect(h.rows().at(-1)?.tool).toEqual({ name: "error: queued message could not start - disk full", ok: false });
  });

  it("starts no line whose text arrives after a Stop", async () => {
    const h = harness({ consumed: true });
    const { data } = await h.send({ text: "the header should be blue" }, () => h.stop());
    expect(data.cancelled).toBe(true);
    expect(h.startTurn).not.toHaveBeenCalled();
    expect(h.steer).not.toHaveBeenCalled();
  });

  it("never requeues a dropped steer a fast reply already answered", async () => {
    const { requeueDroppedCall } = await import("./quick-ask.ts");
    const h = harness({ consumed: true });
    const row = h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "Does it support Windows, please?", steered: true });
    h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: "Yes.", quick: { state: "answer", askId: row.id } });
    const drain = vi.fn();
    requeueDroppedCall(h.store, h.bot.id, h.bot.threadId, row, drain);
    expect(drain).not.toHaveBeenCalled();
    expect(_queuedCount(h.bot.threadId)).toBe(0);
  });

  it.each([
    ["a statement", "the header should be blue"],
    ["an order", "merge both"],
    ["a report", REPORT_Q],
    ["a question the helper hands off", QUESTION],
  ])("puts no reaction of its own on %s sent while the bot works", async (_kind, text) => {
    const h = harness({ consumed: true, result: { route: "handoff", ms: 3 } });
    await h.send({ text });
    await settle(h);
    expect(h.rows().filter((row) => row.role === "user" && row.text === text)).toHaveLength(1);
    expect(marks(h, text)).toEqual([]);
  });
});

it("does not mark a quick answer as seen when the client left before it landed", async () => {
  const store = new Store(() => ({ instanceId: "claude", model: "fiction" }));
  const bot = store.createBot({ name: "Lark" }, { seedMessages: false });
  const { threadId } = bot;
  store.appendMessage(threadId, { role: "user", kind: "text", text: "Write the report" });
  store.setActivity(bot.id, "working", threadId);
  const notes: string[] = [];
  const instance = {
    driverKind: "claudeAgent", instanceId: "claude", generateText: vi.fn(),
    adapter: {
      capabilities: { queueing: true, steerConsumed: true },
      async steer(_: string, text: string, consumed: (ok: boolean) => void) {
        notes.push(text);
        consumed(false);
        return true;
      },
    },
  } as unknown as ProviderInstance;
  const text = "Where is the draft?";
  expect(routesQuick({ bot, threadId, instance, text, room: false, deliverAfter: false, accountReady: true, messages: store.activePath(threadId) })).toBe(true);
  const ask = store.appendMessage(threadId, { role: "user", kind: "text", text, quick: { state: "asked" } });
  store.patchBot(bot.id, { unread: false });
  await answerQuick({
    store, instance: () => instance, userName: "Lou", ask: async () => ({ route: "answer", text: "In draft.txt.", ms: 1 }),
    handoff: async () => { throw new Error("unexpected handoff"); }, drain: vi.fn(),
  }, bot.id, threadId, ask);
  const rows = store.activePath(threadId);
  expect(rows.at(-1)?.text).toBe("In draft.txt.");
  expect(store.bot(bot.id)?.readThrough).toBe(ask.id);
  const replay = quickAnswersSinceLastUserTurn(rows, new Set());
  expect(notes).toHaveLength(1);
  expect(replay).toHaveLength(1);
  for (const prompt of [...notes, ...replay]) {
    expect(prompt).toContain("In draft.txt.");
    expect.soft(prompt).not.toMatch(/\b(?:has|have) seen (?:it|them)\b/);
  }
});

it.each([true, false])("posts a fast answer after the person leaves, note consumed = %s", async (consumed) => {
  const { store, bot } = harness();
  const { threadId } = bot;
  const start = store.appendMessage(threadId, { role: "user", kind: "text", text: "Prepare a long report." });
  turnRegistry.start(bot.id, { botId: bot.id, threadId, depth: 0, owner: "user", typed: true, turnLineId: start.id });
  onTestFinished(() => { turnRegistry.settle(bot.id); });
  const text = "What is two plus two?";
  const live: string[] = [];
  const instance = {
    instanceId: "claude", driverKind: "claudeAgent", generateText: vi.fn(),
    adapter: {
      capabilities: { queueing: true, steerConsumed: true },
      steer: async (_: string, body: string, taken: (yes: boolean) => void) => { live.push(body); taken(consumed); return true; },
    },
  } as unknown as ProviderInstance;
  expect(routesQuick({ bot, threadId, text, instance, messages: store.activePath(threadId), deliverAfter: false, room: false, accountReady: true })).toBe(true);
  const ask = store.appendMessage(threadId, { role: "user", kind: "text", text, quick: { state: "asked" } });
  const client = store.activePath(threadId).map(row => row.text);
  const requested = deferred<void>();
  const left = deferred<void>();
  const work = answerQuick({
    store, instance: () => instance, userName: "Owner",
    ask: async () => {
      requested.resolve();
      await left.promise;
      return { route: "answer", text: "Four.", ms: 5 };
    },
    handoff: async () => { throw new Error("unexpected handoff"); }, drain: vi.fn(),
  }, bot.id, threadId, ask);
  await requested.promise;
  left.resolve();
  await work;
  turnRegistry.settle(bot.id);
  const saved = store.activePath(threadId);
  const resumed = quickAnswersSinceLastUserTurn(saved, new Set(), start.id, threadId);
  expect(client).not.toContain("Four.");
  expect(saved.at(-1)?.text).toBe("Four.");
  expect(resumed).toHaveLength(consumed ? 0 : 1);
  const instruction = (consumed ? live : resumed).join("\n");
  expect(instruction).toMatch(/Four\./);
  expect(instruction).not.toMatch(/(?:has|have) seen/i);
});
