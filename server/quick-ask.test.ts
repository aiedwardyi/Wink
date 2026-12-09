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
import { watchPeerTurn } from "./peer-takeover.ts";
import { _resetPeerUserReplies, drainPeerUserReplies, persistPeerUserReply, settlePeerUserReplies } from "./peer-user-reply.ts";
import { createQuietTurns } from "./quiet-turn.ts";
import { quickAnswersSinceLastUserTurn, quickAnswersTaken, quickAskThreads, recoverQuickAsks, routesAck, routesQuick, type QuickGate } from "./quick-ask.ts";
import { bootRowsNow } from "./testing/boot-rows.ts";
import { CLAIM_LOG, claimLogIdle } from "./claim-check.ts";
import { coldQuickAsks } from "./cold-thread.ts";
import { createStartupTiming } from "./startup-timing.ts";
import type { QuickResult } from "./side-chat.ts";
import { SendSequencer } from "./send-idempotency.ts";
import { drainSteeredMessages, foldQueuedSends, initializeSteerQueue, queueMark, _queuedCount, _resetSteerQueue } from "./steer-queue.ts";
import { Store, type Message } from "./store.ts";
import { turnAddedMessage } from "./turn-reply.ts";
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
  vi.restoreAllMocks();
});

const NOTE_LINE = "The user's own words decide; if they don't match what you asked (like 'both' for 3 items), take every item or ask one short question.";
const QUESTION = "what port is in the server config?";
const ANSWER: QuickResult = { route: "answer", text: "Port 8787.", usage: { input: 100, output: 10, cachedInput: 90 }, ms: 5 };

const COVERED = /^\[Wink note, automated, not from the person\. A fast reply in your voice answers the message below/;
const OWED = /^\[Wink note, automated, not from the person\. The person got only a holding line[\s\S]*still owed/;

function harness(opts: { busy?: boolean; consumed?: boolean; queueing?: boolean; result?: QuickResult; quick?: boolean; taken?: boolean; restart?: (store: Store, threadId: string) => void } = {}) {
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
  const ask = vi.fn(async () => {
    await gate;
    return opts.result ?? ANSWER;
  });
  const usage = { start: vi.fn(), settle: vi.fn() };
  const startTurn = vi.fn(async () => ({}));
  const noop = () => {};
  const routes = createBotChatRoutes({
    cfg: {}, threadSyncGate: { enabled: false }, store, registry: new Map([["claude", instance]]),
    wireBot: () => ({}), wireTask: () => ({}),
    sendSequencer: new SendSequencer(), startTurn, noteTalked: noop, pullSyncedThread: noop, resolveReplyTarget: () => undefined,
    ensureChatLatency: noop, markChatLatency: noop, broadcast: noop, clearUnattended: noop, resumePaneWakes: noop,
    botHasActiveTurn: () => Boolean(store.bot(bot.id)?.busy), paneNoteTurnThreads: new Set(), busyResumeThreads: new Set(), drainQueuedSends: noop,
    routines: { activeRunForBot: () => null }, taskResumes: { forgetBot: noop }, closeOpenApprovals: noop,
    bumpTurnEpoch: () => 1, markThreadInterrupted: noop, flushInterruptedTask: noop, releaseInterruptedBot: noop,
    ...(opts.quick === false ? {} : { quick: { ask, accountReady: () => true, usage } }),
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
  const settled = async () => {
    release();
    await vi.waitFor(() => expect(ask).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  return { bot, store, steer, ask, usage, startTurn, send, stop, rows, settled, release };
}

// A bot that acks each steered send unless the note with it says a fast reply covers it.
function mainAcks(h: ReturnType<typeof harness>) {
  h.steer.mockImplementation(async (_threadId, text, consumed) => {
    consumed?.(true);
    if (!text.includes("A fast reply in your voice answers") && !text.includes("You already sent the person") && !OWED.test(text)) h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: "Main ack" });
    return true;
  });
}
const botLines = (h: ReturnType<typeof harness>) => h.rows().filter((row) => row.role === "bot" && row.kind === "text").map((row) => row.text);

describe("quick route", () => {
  it("sends to an idle bot exactly as without the router", async () => {
    const withRouter = harness({ busy: false });
    const without = harness({ busy: false, quick: false });
    const a = await withRouter.send({ text: QUESTION });
    const b = await without.send({ text: QUESTION });
    expect({ ...a.data, threadId: undefined }).toEqual({ ...b.data, threadId: undefined });
    expect(a.status).toBe(b.status);
    expect(withRouter.startTurn.mock.calls).toEqual([[withRouter.bot.id, QUESTION, { threadId: withRouter.bot.threadId, replyTo: undefined, sendId: undefined }]]);
    expect(withRouter.ask).not.toHaveBeenCalled();
    expect(withRouter.rows().some((row) => row.quick)).toBe(false);
  });

  it("steers a busy approval as today, with no reply beside it", async () => {
    const h = harness();
    const response = await h.send({ text: "yes go ahead and update the docs" });
    expect(response.data.steered).toBe(true);
    expect(h.steer).toHaveBeenCalledTimes(1);
    expect(h.ask).not.toHaveBeenCalled();
    expect(h.steer.mock.calls[0]![1]).not.toMatch(COVERED);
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
    "switched to the new branch",
    "the header should be blue",
    "i know ur working, but its odd, im testing the sidekick thing but it doesnt seem like our feature works",
    "when u got time read this real quick to see if it'll help us with ci https://example.com/ci-cost",
  ])("steers at once, then posts one short reply under it: %s", async (text) => {
    const h = harness({ consumed: true, result: { route: "answer", text: "Got it, that goes in next.", ms: 4 } });
    const response = await h.send({ text });
    expect(response.data.steered).toBe(true);
    expect(h.steer.mock.calls[0]![1]).toContain(text);
    await h.settled();
    expect(h.ask).toHaveBeenCalledWith(expect.anything(), h.bot.threadId, expect.objectContaining({ text, ack: true }));
    const [sent, reply] = h.rows().slice(-2);
    expect(sent).toMatchObject({ role: "user", text, steered: true });
    expect(sent!.quick).toBeUndefined();
    expect(reply).toMatchObject({ role: "bot", kind: "text", text: "Got it, that goes in next.", quick: { state: "answer", askId: sent!.id } });
    expect(h.steer.mock.calls[1]![1]).toMatch(/^\[Wink note, automated, not from the person\.[\s\S]*A: Got it, that goes in next\.$/);
    expect(h.steer.mock.calls[1]![1]).toContain(NOTE_LINE);
  });

  it.each([
    ["merge both", "Got it, this is next on my list."],
    ["squash both", "Got it, this is next on my list."],
    ["also update the docs when you are done", "Got it, this is next on my list."],
    ["2", "Got it, this is next on my list."],
    ["둘 다 머지해줘", "확인했어요, 다음으로 챙길게요."],
    ["PR 머지해줘", "확인했어요, 다음으로 챙길게요."],
    ["npm install 다시 해볼까?", "확인했어요, 다음으로 챙길게요."],
    ["merge 2번", "Got it, this is next on my list."],
    ["fix the header color", "Got it, this is next on my list."],
  ])("answers an order with the fixed line only: %s", async (text, line) => {
    const h = harness({ consumed: true, result: { route: "answer", text: "Merging PR 12 and PR 14 now.", ms: 4 } });
    await h.send({ text });
    await vi.waitFor(() => expect(botLines(h)).toHaveLength(1));
    expect(h.ask).not.toHaveBeenCalled();
    const [sent, reply] = h.rows().slice(-2);
    expect(sent).toMatchObject({ role: "user", text, steered: true });
    expect(reply).toMatchObject({ role: "bot", kind: "text", text: line, quick: { state: "answer", askId: sent!.id, receipt: true } });
    expect(h.steer).toHaveBeenCalledOnce();
    expect(h.steer.mock.calls[0]![1]).toMatch(OWED);
  });

  it.each(["merge both", "fix the header color", "둘 다 머지해줘", "Can you squash the two commits?"])("opens no reply with the old Got it line: %s", async (text) => {
    const h = harness({ consumed: true });
    mainAcks(h);
    await h.send({ text });
    h.release();
    await vi.waitFor(() => expect(botLines(h)).toHaveLength(1));
    expect(botLines(h)[0]).not.toMatch(/^(Got it|알겠어요)[.!]/);
  });

  it.each([
    ["merge both", "Got it, this is next on my list."],
    ["squash both", "Got it, this is next on my list."],
    ["둘 다 머지해줘", "확인했어요, 다음으로 챙길게요."],
  ])("gives a mid-turn order one reply, even when its send is replayed: %s", async (text, line) => {
    const h = harness({ consumed: true, result: { route: "answer", text: "I take that to mean the first two.", ms: 4 } });
    h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: "PRs 12, 14 and 15 are ready. Which should I merge?" });
    mainAcks(h);
    const body = { text, sendId: "send-quick-0000000021" };
    expect((await h.send(body)).status).toBe(202);
    await h.send(body);
    await vi.waitFor(() => expect(botLines(h)).toHaveLength(2));
    expect(h.steer).toHaveBeenCalledOnce();
    expect(h.ask).not.toHaveBeenCalled();
    expect(h.rows().filter((row) => row.text === text)).toHaveLength(1);
    expect(botLines(h).slice(1)).toEqual([line]);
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

  it("answers a polite order about earlier items with the fixed line, never the helper's guess", async () => {
    const h = harness({ consumed: true, result: { route: "answer", text: "I take that to mean the first two.", ms: 1 } });
    h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: "There are three commits in this PR." });
    mainAcks(h);
    expect((await h.send({ text: "Can you squash the two commits?" })).status).toBe(202);
    h.release();
    await vi.waitFor(() => expect(botLines(h)).toHaveLength(2));
    expect(h.ask).not.toHaveBeenCalled();
    expect(botLines(h).slice(1)).toEqual(["Got it, this is next on my list."]);
  });

  it("leaves the question beside an order owed when the fixed line was the only reply", async () => {
    const h = harness({ consumed: true });
    const text = "Check the release notes. Which reviewer owns the launch checklist?";
    await h.send({ text });
    await vi.waitFor(() => expect(botLines(h)).toHaveLength(1));
    expect(h.ask).not.toHaveBeenCalled();
    expect(botLines(h)).toEqual(["Got it, this is next on my list."]);
    h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: "The notes are ready." });
    expect(turnLeftovers(h.rows())).toEqual([{ ask: "Which reviewer owns the launch checklist?", held: true }]);
  });

  it.each([
    ["plz do disk cleanup for pokkey while ur at it", "Got it, this is next on my list."],
    ["ask me questions now if you have any, and tell me what ambitious goals we changed for tonights eval", "Got it, this is next on my list."],
    ["둘 다 머지해줘", "확인했어요, 다음으로 챙길게요."],
  ])("tells the bot a mid-turn order behind the fixed line is still owed: %s", async (text, line) => {
    const h = harness({ consumed: true });
    await h.send({ text });
    await vi.waitFor(() => expect(botLines(h)).toEqual([line]));
    const prompts = h.steer.mock.calls.map((call) => call[1]);
    expect(prompts.join("\n")).not.toMatch(/A fast reply in your voice answers|You already sent the person/);
    expect(prompts.filter((prompt) => OWED.test(prompt))).toHaveLength(1);
  });

  it("tells the bot a real fast answer covers the question", async () => {
    const h = harness({ consumed: true });
    await h.send({ text: "what port is in the server config, please?" });
    await h.settled();
    expect(botLines(h)).toEqual(["Port 8787."]);
    expect(h.steer.mock.calls[0]![1]).toMatch(COVERED);
    expect(h.steer.mock.calls[1]![1]).toMatch(/^\[Wink note, automated, not from the person\. You already sent the person this reply[\s\S]*A: Port 8787\.$/);
  });

  it("carries no question the helper answered beside the work", async () => {
    const h = harness({ consumed: true, result: { route: "answer", text: "Yes, it supports Windows.", ms: 1 } });
    await h.send({ text: "Can you confirm whether it supports Windows, please?" });
    await h.settled();
    expect(botLines(h)).toEqual(["Yes, it supports Windows."]);
    h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: "Settings page is done." });
    expect(turnLeftovers(h.rows())).toEqual([]);
  });

  it("leaves a steered send alone when the helper has no reply", async () => {
    const h = harness({ result: { route: "handoff", ms: 3 } });
    await h.send({ text: "help me answer ur questions" });
    const count = h.rows().length;
    await h.settled();
    expect(h.steer).toHaveBeenCalledTimes(2);
    expect(h.steer.mock.calls[1]![1]).toMatch(/^\[Wink note, automated, not from the person\. No fast reply reached the person for "help me answer ur questions"; reply to it now in one short visible line/);
    expect(h.rows()).toHaveLength(count);
  });

  it.each(["still busy", "turn finished", "fallback declined", "helper throws", "task switched"])("acks a steered send once when the helper has no reply: %s", async (state) => {
    const missed = /^\[Wink note, automated, not from the person\. No fast reply reached the person for "switched to the new branch"/;
    const h = harness({ result: { route: "handoff", ms: 3 } });
    const own = h.bot.threadId;
    if (state === "helper throws") h.ask.mockRejectedValueOnce(new Error("helper failed"));
    const reply = (threadId: string) => h.store.appendMessage(threadId, { role: "bot", kind: "text", text: "Noted, you're on the new branch." });
    h.steer.mockImplementation(async (threadId, text, consumed) => {
      if (state === "fallback declined" && missed.test(text)) return false;
      consumed?.(true);
      if (missed.test(text)) reply(threadId);
      return true;
    });
    const sent = await h.send({ text: "switched to the new branch" });
    expect(sent.data.steered).toBe(true);
    if (state === "turn finished" || state === "task switched") h.store.setActivity(h.bot.id, "idle");
    if (state === "task switched") h.store.createTask(h.bot.id);
    await h.settled();
    h.store.setActivity(h.bot.id, "idle");
    drainSteeredMessages(h.store, (_botId, threadId, prompt) => {
      if (missed.test(prompt)) reply(threadId);
    });
    const rows = h.store.messagesFor(own);
    expect(rows.filter((row) => row.text === "switched to the new branch")).toHaveLength(1);
    expect(rows.filter((row) => row.role === "bot" && row.kind === "text").map((row) => row.text)).toEqual(["Noted, you're on the new branch."]);
  });

  it("owes no ack for a steered send after a Stop", async () => {
    const h = harness({ result: { route: "handoff", ms: 3 } });
    await h.send({ text: "switched to the new branch" });
    await h.stop();
    await h.settled();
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
    expect(h.steer.mock.calls.map((call) => call[1])).not.toContainEqual(expect.stringMatching(COVERED));
  });

  it("tells the bot the reply beside a steered send covers it", async () => {
    const h = harness({ result: { route: "answer", text: "Got it, that goes in next.", ms: 4 } });
    await h.send({ text: "switched to the new branch" });
    expect(h.steer.mock.calls[0]![1]).toMatch(COVERED);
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
    await vi.waitFor(() => expect(botLines(h)).toHaveLength(1));
    if (stopped) await h.stop();
    drops.forEach((drop) => drop(false));
    drops[0]!(false); // second call verifies requeueDroppedCall is idempotent
    h.store.setActivity(h.bot.id, "idle");
    const run = vi.fn();
    drainSteeredMessages(h.store, run);
    expect(botLines(h).slice(-1)).toEqual(["Got it, this is next on my list."]);
    expect(h.rows().filter((row) => row.text === text)).toHaveLength(1);
    if (stopped) return expect(run).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]![2]).toContain(text);
  });

  it.each([["Yes, Windows is supported.", true], ["Settings page is done.", true], ["Settings page is done.", false]])("asks the bot once, free to stay silent, when its final reply %j stands under the send, read: %s", async (final, read) => {
    const h = harness({ consumed: true, result: { route: "answer", text: "Yes, Windows is supported.", ms: 20 } });
    const drops: Array<(taken: boolean) => void> = [];
    h.steer.mockImplementation(async (_threadId, _text, consumed) => {
      if (consumed) drops.push(consumed);
      return true;
    });
    await h.send({ text: "Does it support Windows, please?" });
    h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: final });
    drops.forEach((drop) => drop(read));
    h.store.setActivity(h.bot.id, "idle");
    await h.settled();
    const run = vi.fn();
    drainSteeredMessages(h.store, run);
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]![2]).toMatch(/No fast reply reached the person for "Does it support Windows, please\?"; if your reply after it already answers it, call no_reply_needed and write nothing; otherwise reply to it now/);
    expect(botLines(h)).toEqual([final]);
  });

  it("lets the bot stay silent when its reply already stands under the send while it still works", async () => {
    const h = harness({ consumed: true, result: { route: "handoff", ms: 20 } });
    await h.send({ text: "Does it support Windows, please?" });
    h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: "Yes, Windows is supported." });
    await h.settled();
    const note = h.steer.mock.calls.map((call) => call[1]).find((text) => text.includes("No fast reply reached the person"));
    expect(note).toMatch(/; if your reply after it already answers it, write nothing for it; otherwise reply to it now/);
  });

  it("lets the bot stay silent when the turn ends with its reply before it takes the note", async () => {
    const h = harness({ consumed: true, result: { route: "handoff", ms: 20 } });
    h.steer.mockImplementation(async (_threadId, text, consumed) => {
      if (text.includes("No fast reply reached the person")) {
        h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: "Yes, Windows is supported." });
        h.store.setActivity(h.bot.id, "idle");
        consumed?.(false);
        return true;
      }
      consumed?.(true);
      return true;
    });
    await h.send({ text: "Does it support Windows, please?" });
    await h.settled();
    const steered = h.steer.mock.calls.map((call) => call[1]).find((text) => text.includes("No fast reply reached the person"));
    expect(steered).not.toMatch(/; if your reply after it already answers it/);
    const run = vi.fn();
    drainSteeredMessages(h.store, run);
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]![2]).toMatch(/; if your reply after it already answers it, call no_reply_needed and write nothing; otherwise reply to it now/);
    expect(botLines(h)).toEqual(["Yes, Windows is supported."]);
  });

  // Replays one turn through the gate index.ts runs on every runtime event; returns the text the person would see.
  const shownIn = (h: ReturnType<typeof harness>, turnId: string, steps: string[]) => {
    const quiet = createQuietTurns((id) => h.store.messagesFor(id));
    // SAFETY: createQuietTurns reads only type, threadId, turnId and the item fields set here.
    const event = (patch: { type: string; itemType?: string; itemId?: string; title?: string; streamKind?: string; delta?: string; text?: string }) => ({ provider: "claude", eventId: crypto.randomUUID(), createdAt: new Date().toISOString(), threadId: h.bot.threadId, turnId, ...patch }) as RuntimeEvent;
    quiet(event({ type: "turn.started" }));
    const shown: string[] = [];
    for (const step of steps) {
      if (step === "no_reply_needed") quiet(event({ type: "item.started", itemType: "tool", itemId: crypto.randomUUID(), title: "mcp__agents__no_reply_needed" }));
      else if (!quiet(event({ type: "content.delta", streamKind: "assistant_text", delta: step })) && !quiet(event({ type: "item.completed", itemType: "assistant_text", text: step }))) shown.push(step);
    }
    return shown;
  };
  const fallbackTurn = async (final?: string) => {
    const h = harness({ consumed: true, result: { route: "handoff", ms: 20 } });
    await h.send({ text: "Does it support Windows, please?" });
    if (final) h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: final });
    h.store.setActivity(h.bot.id, "idle");
    await h.settled();
    const run = vi.fn();
    drainSteeredMessages(h.store, run);
    expect(run).toHaveBeenCalledOnce();
    return { h, prompt: String(run.mock.calls[0]![2]) };
  };

  it("shows nothing the bot writes after no_reply_needed in a fallback turn its own reply already answered", async () => {
    const { h, prompt } = await fallbackTurn("Yes, Windows is supported.");
    expect(prompt).toMatch(/call no_reply_needed and write nothing/);
    expect(shownIn(h, "fallback", ["no_reply_needed", "Yes, Windows is supported."])).toEqual([]);
    expect(botLines(h)).toEqual(["Yes, Windows is supported."]);
  });

  it("shows the fallback turn's answer when nothing answered the send, even after no_reply_needed", async () => {
    const { h, prompt } = await fallbackTurn();
    expect(prompt).not.toMatch(/no_reply_needed/);
    expect(shownIn(h, "fallback", ["no_reply_needed", "Yes, it does."])).toEqual(["Yes, it does."]);
  });

  it("shows a turn's text when it never calls no_reply_needed", async () => {
    const { h } = await fallbackTurn("Yes, Windows is supported.");
    expect(shownIn(h, "fallback", ["Yes, Windows is supported."])).toEqual(["Yes, Windows is supported."]);
    h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "status?" });
    expect(shownIn(h, "typed", ["All green."])).toEqual(["All green."]);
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
    await vi.waitFor(() => expect(botLines(h)).toHaveLength(1));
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
    await vi.waitFor(() => expect(botLines(h)).toHaveLength(1));
    const claim = queueMark();
    drops.forEach((drop) => drop(false));
    expect(foldQueuedSends(h.store, h.bot.id, h.bot.threadId, claim + 1, undefined, true)).toEqual([text]);
    const rows = h.rows().filter((row) => row.text === text);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ steered: true });
    expect(rows[0]!.queued).toBeUndefined();
  });

  it("still asks the bot once for a line when its turn ended with none and the helper had none", async () => {
    const h = harness({ consumed: true, result: { route: "handoff", ms: 20 } });
    await h.send({ text: "Does it support Windows, please?" });
    h.store.setActivity(h.bot.id, "idle");
    await h.settled();
    const run = vi.fn();
    drainSteeredMessages(h.store, run);
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]![2]).toMatch(/No fast reply reached the person for "Does it support Windows, please\?"/);
  });

  it("leaves a send in a peer-watched turn to the bot's own tagged line, with no reply beside it", async () => {
    const h = harness({ result: { route: "answer", text: "Got it, switching.", ms: 4 } });
    const end = watchPeerTurn(h.bot.threadId);
    try {
      expect((await h.send({ text: "switched to the new branch" })).data.steered).toBe(true);
      const prompt = h.steer.mock.calls[0]![1];
      const tag = prompt.match(/<user\d+>/)![0];
      // a bot told a fast reply covers the send writes no line of its own for it
      const text = COVERED.test(prompt) ? "Peer answer." : `${tag}Main ack${tag.replace("<", "</")}\nPeer answer.`;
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

  it("hands off down today's steer, flipping the ask row", async () => {
    const h = harness({ result: { route: "handoff", ms: 3 } });
    await h.send({ text: QUESTION });
    const count = h.rows().length;
    await h.settled();
    expect(h.steer).toHaveBeenCalledTimes(1);
    expect(h.steer.mock.calls[0]![1]).toContain(QUESTION);
    expect(h.steer.mock.calls[0]![1]).not.toMatch(COVERED);
    expect(h.rows()).toHaveLength(count);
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
    expect(run).toHaveBeenCalledExactlyOnceWith(h.bot.id, h.bot.threadId, QUESTION, expect.objectContaining({ id: ask.id }), [ask.id]);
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

  it("shows the failed-send row when the owed ack cannot queue either", async () => {
    const h = harness({ consumed: true, result: { route: "handoff", ms: 12000 } });
    h.steer.mockImplementation(async (threadId, prompt, consumed) => {
      consumed?.(true);
      if (!COVERED.test(prompt)) h.store.appendMessage(threadId, { role: "bot", kind: "text", text: "Main ack" });
      return true;
    });
    expect(await h.send({ text: "switched to the new branch", sendId: "send-quick-0000000009" })).toMatchObject({ status: 202, data: { steered: true } });
    h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: "Finished the original task." });
    h.store.setActivity(h.bot.id, "idle");
    queueFails.on = true;
    await h.settled();
    queueFails.on = false;
    const outcomes = h.rows().filter((row) => row.role === "bot" && (row.text === "Main ack" || row.tool?.ok === false));
    expect(outcomes.map((row) => row.text ?? row.tool?.name)).toEqual(["error: queued message could not start - disk full"]);
    expect(_queuedCount(h.bot.threadId)).toBe(0);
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

  it.each(["merge both", "squash both"])("answers an order sent while the bot works in another chat with the fixed line, then queues it: %s", async (text) => {
    const h = harness({ result: { route: "answer", text: "I take that to mean the first two.", ms: 4 } });
    h.store.setActivity(h.bot.id, "working", "room-thread");
    await h.send({ text });
    h.release();
    await vi.waitFor(() => expect(h.rows().at(-1)).toMatchObject({ role: "bot", kind: "text" }));
    const [sent, reply] = h.rows().slice(-2);
    expect(reply).toMatchObject({ text: "Got it, this is next on my list.", quick: { state: "answer", askId: sent!.id } });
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
  const helperInput = (h: ReturnType<typeof harness>, call: number) => (h.ask.mock.calls[call] as unknown[])[2] as { text: string; ack?: boolean; earlier?: string[] };

  it.each([
    ["a question", GITHUB, false],
    ["a statement", STATEMENT, true],
  ])("two lines in one busy turn both get answered, in one reply, when the second is %s", async (_kind, text, ack) => {
    const h = harness({ consumed: true, result: { route: "answer", text: "Doubles get blocked; the shot needs the file list closed.", ms: 4 } });
    const account = await waitedSend(h, ACCOUNT);
    expect(h.ask).not.toHaveBeenCalled();
    await h.send({ text });
    await h.settled();
    const second = h.rows().find((row) => row.role === "user" && row.text === text)!;
    expect(new Set(replied(h))).toEqual(new Set([account.id, second.id]));
    expect(h.ask).toHaveBeenCalledOnce();
    expect(helperInput(h, 0)).toMatchObject({ text, earlier: [ACCOUNT.replace(/\s+/g, " ")] });
    expect(Boolean(helperInput(h, 0).ack)).toBe(ack);
    expect(botLines(h)).toEqual(["Doubles get blocked; the shot needs the file list closed."]);
    expect(h.rows().at(-1)!.quick).toMatchObject({ state: "answer", askId: second.id, covers: [account.id] });
    // the bot learns every line the reply covered
    const note = h.steer.mock.calls.map((call) => call[1]).find((line) => line.includes("You already sent the person"));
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

  it("leaves a steered line to its own fast reply while that one runs", async () => {
    const h = harness({ consumed: true });
    await h.send({ text: STATEMENT });
    await h.send({ text: GITHUB });
    await h.settled();
    await vi.waitFor(() => expect(botLines(h)).toHaveLength(2));
    expect(h.ask).toHaveBeenCalledTimes(2);
    expect(h.ask.mock.calls.map((call) => ((call as unknown[])[2] as { earlier?: string[] }).earlier)).toEqual([undefined, undefined]);
    const statement = h.rows().find((row) => row.role === "user" && row.text === STATEMENT)!;
    expect(replied(h).filter((id) => id === statement.id)).toHaveLength(1);
  });

  it("leaves a line the bot was told it still owes to the bot", async () => {
    const h = harness({ consumed: true });
    h.ask.mockImplementationOnce(async (): Promise<QuickResult> => ({ route: "answer", text: "", ms: 2 }));
    await h.send({ text: STATEMENT });
    await vi.waitFor(() => expect(h.steer.mock.calls.some((call) => call[1].startsWith("[Wink note, automated, not from the person. No fast reply reached"))).toBe(true));
    await h.send({ text: GITHUB });
    await h.settled();
    await vi.waitFor(() => expect(h.ask).toHaveBeenCalledTimes(2));
    expect(helperInput(h, 1).earlier).toBeUndefined();
  });

  it("covers an ask the helper handed to the bot, which got no reply of its own", async () => {
    const h = harness({ consumed: true });
    h.ask.mockImplementationOnce(async (): Promise<QuickResult> => ({ route: "handoff", ms: 2 }));
    await h.send({ text: "what changed in the last commit?" });
    await vi.waitFor(() => expect(h.rows().at(-1)?.quick?.state).toBe("handoff"));
    const handed = h.rows().at(-1)!;
    await h.send({ text: GITHUB });
    await h.settled();
    expect(helperInput(h, 1).earlier).toEqual(["what changed in the last commit?"]);
    expect(h.rows().at(-1)!.quick).toMatchObject({ covers: [handed.id] });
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

  it("covers nothing under an order's fixed line, and leaves the waited line for the next reply", async () => {
    const h = harness({ consumed: true });
    const account = await waitedSend(h, ACCOUNT);
    await h.send({ text: "merge both" });
    await vi.waitFor(() => expect(botLines(h)).toHaveLength(1));
    expect(h.rows().at(-1)!.quick).toMatchObject({ receipt: true });
    expect(h.rows().at(-1)!.quick?.covers).toBeUndefined();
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
    const sync = readFileSync(new URL("./thread-sync-v2-store.ts", import.meta.url), "utf8");
    expect(index).toMatch(/const human = [^\n]*!message\.steered && !message\.quick/);
    expect(sync).toMatch(/const turns = rows\.filter\(\(row\) => [^\n]*&& !row\.quick\)/);
  });
});

// One voice per mid-turn send: a line the bot takes gets its mark, and only a question the chat settles gets a fast reply.
describe("one voice per mid-turn send", () => {
  const MARKS = ["👍", "🫡", "🔥"];
  const SEEN = /^\[Wink note, automated, not from the person\. The person saw your reaction on the message below/;
  const OWED_LINE = /No fast reply reached the person/;
  const marks = (h: ReturnType<typeof harness>, text: string) => h.rows().find((row) => row.role === "user" && row.text === text)?.reactions ?? [];
  const marked = (h: ReturnType<typeof harness>, text: string) => {
    const [mark, ...rest] = marks(h, text);
    expect(rest).toEqual([]);
    expect(mark?.by).toBe(h.bot.id);
    expect(MARKS).toContain(mark?.emoji);
  };
  const settle = async (h: ReturnType<typeof harness>) => {
    h.release();
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  const prompts = (h: ReturnType<typeof harness>) => h.steer.mock.calls.map((call) => call[1]);

  it.each([
    "the header should be blue",
    "switched to the new branch",
    "i know ur working, but its odd, im testing the sidekick thing but it doesnt seem like our feature works",
  ])("marks a statement the bot took right away, with no fast reply: %s", async (text) => {
    const h = harness({ consumed: true, result: { route: "answer", text: "So the header goes blue.", ms: 4 } });
    expect((await h.send({ text })).data.steered).toBe(true);
    const first = marks(h, text);
    await settle(h);
    expect(botLines(h)).toEqual([]);
    marked(h, text);
    expect(first).toHaveLength(1);
    expect(h.ask).not.toHaveBeenCalled();
    expect(h.steer).toHaveBeenCalledOnce();
    expect(prompts(h)[0]).toMatch(SEEN);
    expect(prompts(h)[0]).toContain(text);
  });

  it.each(["merge both", "fix the header color", "둘 다 머지해줘", "Can you squash the two commits?"])("marks an order the bot took, with no holding line: %s", async (text) => {
    const h = harness({ consumed: true });
    expect((await h.send({ text })).data.steered).toBe(true);
    const first = marks(h, text);
    await settle(h);
    expect(botLines(h)).toEqual([]);
    marked(h, text);
    expect(first).toHaveLength(1);
    expect(h.ask).not.toHaveBeenCalled();
    expect(prompts(h)).toHaveLength(1);
    expect(prompts(h)[0]).toMatch(SEEN);
  });

  it("gives two statements sent back to back two marks and no fast reply", async () => {
    const h = harness({ consumed: true, result: { route: "answer", text: "Blue header, bigger logo.", ms: 4 } });
    await h.send({ text: "the header should be blue" });
    await h.send({ text: "the logo should be bigger" });
    await settle(h);
    expect(botLines(h)).toEqual([]);
    marked(h, "the header should be blue");
    marked(h, "the logo should be bigger");
    expect(h.ask).not.toHaveBeenCalled();
    expect(prompts(h).join("\n")).not.toMatch(OWED_LINE);
  });

  it("answers a question after a marked statement without covering the statement", async () => {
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
    expect((steered.ask.mock.calls[0] as unknown[])[2]).not.toHaveProperty("ack", true);
  });

  it.each([QUESTION, "Does it support Windows, please?"])("marks a question the helper hands off, with no holding line or owed ack: %s", async (text) => {
    const h = harness({ consumed: true, result: { route: "handoff", ms: 3 } });
    await h.send({ text });
    await settle(h);
    expect(botLines(h)).toEqual([]);
    marked(h, text);
    expect(prompts(h).some((prompt) => prompt.includes(text) && SEEN.test(prompt))).toBe(true);
    expect(prompts(h).join("\n")).not.toMatch(OWED_LINE);
  });

  it("queues no owed ack for a marked send after its turn ended", async () => {
    const h = harness({ consumed: true, result: { route: "handoff", ms: 3 } });
    await h.send({ text: "Does it support Windows, please?" });
    h.store.setActivity(h.bot.id, "idle");
    await settle(h);
    expect(_queuedCount(h.bot.threadId)).toBe(0);
  });

  it("marks an order queued while the bot works in another chat, with no holding line", async () => {
    const h = harness({ result: { route: "answer", text: "I take that to mean the first two.", ms: 4 } });
    h.store.setActivity(h.bot.id, "working", "room-thread");
    await h.send({ text: "merge both" });
    await settle(h);
    expect(botLines(h)).toEqual([]);
    marked(h, "merge both");
    h.store.setActivity(h.bot.id, "idle");
    const run = vi.fn();
    drainSteeredMessages(h.store, run);
    expect(run).toHaveBeenCalledExactlyOnceWith(h.bot.id, h.bot.threadId, "merge both", expect.objectContaining({ text: "merge both" }), [expect.any(String)]);
  });

  it("picks the mark in code: thumbs up by default, then the salute and the fire", async () => {
    const { ON_IT_REACTIONS, onItReaction } = await import("./quick-ask.ts");
    expect(ON_IT_REACTIONS.map(([emoji]) => emoji)).toEqual(MARKS);
    expect(onItReaction(0)).toBe("👍");
    expect(onItReaction(0.59)).toBe("👍");
    expect(onItReaction(0.6)).toBe("🫡");
    expect(onItReaction(0.99)).toBe("🔥");
  });
});
