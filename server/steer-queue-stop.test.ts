import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  cancelQueuedRoomParticipations,
  cancelQueuedSends,
  cancelSteeredMessage,
  drainSteeredMessages,
  isSendCancelled,
  queueRoomParticipation,
  queueSteeredMessage,
  withQueuedSend,
  _queuedCount,
  _resetSteerQueue,
  type SteerStore,
} from "./steer-queue.ts";
import type { BotRecord, Message } from "./store.ts";

function fakeBot(id: string, threadId: string): BotRecord {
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
    busy: true,
    createdAt: 0,
  };
}

function fakeStore(bots: BotRecord[]): SteerStore & { messages: Message[] } {
  const messages: Message[] = [];
  return {
    messages,
    bot: (id) => bots.find((b) => b.id === id) ?? null,
    messagesFor: () => messages,
    row: (_threadId, id) => messages.find((message) => message.id === id),
    appendMessage: (threadId, message) => {
      const full: Message = { id: `m${messages.length + 1}-${threadId}`, at: Date.now(), ...message };
      messages.push(full);
      return full;
    },
    patchMessage: () => null,
  };
}

describe("user stop on queued sends", () => {
  afterEach(() => {
    _resetSteerQueue();
  });

  it("cancels every waiting send instead of draining it and returns them in order", () => {
    const bot = fakeBot("stop-bot", "stop-thread");
    const store = fakeStore([bot]);
    const first = queueSteeredMessage(bot.id, bot.threadId, "first", { sendId: "send_first_0000000000" });
    const second = queueSteeredMessage(bot.id, "stop-side-task", "second");
    const third = queueSteeredMessage(bot.id, bot.threadId, "third", { sendId: "send_third_0000000000", after: true });

    expect(cancelQueuedSends(bot.id)).toEqual([
      { threadId: "stop-thread", queueId: first.id, sendId: "send_first_0000000000", text: "first" },
      { threadId: "stop-side-task", queueId: second.id, sendId: undefined, text: "second" },
      { threadId: "stop-thread", queueId: third.id, sendId: "send_third_0000000000", text: "third" },
    ]);
    bot.busy = false;
    const run = vi.fn();
    drainSteeredMessages(store, run);
    expect(run).not.toHaveBeenCalled();
    expect(store.messages).toEqual([]);
    expect(cancelQueuedSends(bot.id)).toEqual([]);
  });

  it("returns a waiting reply with the message it quotes", () => {
    const { id: queueId } = queueSteeredMessage("quote-bot", "quote-thread", "do the second one", { replyToId: "asked" });
    expect(cancelQueuedSends("quote-bot")).toEqual([{ threadId: "quote-thread", queueId, text: "do the second one", replyToId: "asked" }]);
  });

  it.each(["Stop", "remove"])("keeps a requeued line only in chat on %s", action => {
    const store = fakeStore([]);
    const row = store.appendMessage("main", { role: "user", kind: "text", text: "written", queued: true });
    const queued = queueSteeredMessage("one", "main", "written", { rowId: row.id });
    row.queueId = queued.id;
    store.patchMessage = (_, id, patch) => id === row.id ? Object.assign(row, patch) : null;
    if (action === "Stop") expect(cancelQueuedSends("one", "main", store)).toEqual([]);
    else expect(cancelSteeredMessage("one", queued.id, store)).toEqual({ cancelled: true });
    expect(row).toMatchObject({ text: "written", stopped: true });
    expect(row.takenBack).toBe(action === "Stop" ? undefined : true);
    expect(row.queued).toBeUndefined();
    expect(_queuedCount("main")).toBe(0);
  });

  it("keeps a quick ask handed to the queue in chat once", () => {
    const store = fakeStore([]);
    const row = store.appendMessage("main", { role: "user", kind: "text", text: "check this", quick: { state: "handoff" } });
    row.queueId = queueSteeredMessage("one", "main", "check this", { rowId: row.id }).id;
    store.patchMessage = (_, id, patch) => id === row.id ? Object.assign(row, patch) : null;
    expect(cancelQueuedSends("one", "main", store)).toEqual([]);
    expect(row.stopped).toBe(true);
    expect(row.quick).toBeUndefined();
  });

  it("leaves the same bot's other chat waiting", () => {
    queueSteeredMessage("one", "side", "keep");
    queueSteeredMessage("one", "main", "return");
    expect(cancelQueuedSends("one", "main").map(row => row.text)).toEqual(["return"]);
    expect(_queuedCount("side")).toBe(1);
  });

  it("preserves each distinct posted handoff and its attendance while the target is busy", () => {
    const bot = fakeBot("one", "main");
    const store = fakeStore([bot]);
    const attendance = [false, true, true];
    for (const attended of attendance) {
      queueRoomParticipation(bot.id, "room", { groupId: "crew", hop: 1, post: { attended } });
    }
    bot.busy = false;
    const run = vi.fn();
    for (let i = 0; i < attendance.length; i++) drainSteeredMessages(store, run);
    expect(run.mock.calls.map(call => call[5].post.attended)).toEqual(attendance);
  });

  it("stops all queued handoffs even if one notice fails", () => {
    const notice = vi.fn();
    queueRoomParticipation("one", "room", { groupId: "crew", hop: 1, onDispatchError: () => { throw new Error("write failed"); } });
    queueRoomParticipation("two", "room", { groupId: "crew", hop: 1, onDispatchError: notice });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(cancelQueuedRoomParticipations("crew", "room")).toBe(2);
      expect(warning).toHaveBeenCalledTimes(1);
    } finally {
      warning.mockRestore();
    }
    expect(notice).toHaveBeenCalledExactlyOnceWith("the group was stopped");
    expect(cancelQueuedRoomParticipations("crew", "room")).toBe(0);
  });

  it("keeps a late retry of a returned send from queueing again", () => {
    const bot = fakeBot("late-bot", "late-thread");
    queueSteeredMessage(bot.id, bot.threadId, "late", { sendId: "send_late_00000000000" });
    cancelQueuedSends(bot.id);
    expect(queueSteeredMessage(bot.id, bot.threadId, "late", { sendId: "send_late_00000000000" })).toMatchObject({
      skipped: true,
      cancelled: true,
    });
  });

  it.each([undefined, "question", "other-branch"])("keeps a promoted line in chat once it was stored (%s)", async answersCard => {
    const store = fakeStore([]);
    if (answersCard === "other-branch") store.activePath = () => [];
    const sendId = "send_now_000000000000";
    const releaseCard = vi.fn();
    const queued = queueSteeredMessage("one", "main", "now", { sendId, answersCard, releaseCard });
    const promotion = withQueuedSend("one", "main", queued.id, sendId, async () => {
      store.appendMessage("main", { role: "user", kind: "text", text: "now", sendId, answersCard });
      return { ok: true as const };
    });
    const back = cancelQueuedSends("one", "main", store);
    await promotion;
    expect(back).toEqual([]);
    expect(releaseCard).not.toHaveBeenCalled();
    expect(isSendCancelled(sendId)).toBe(false);
    expect(_queuedCount("main")).toBe(0);
  });

  it("hands back a Send now still in flight so it cannot start after Stop", async () => {
    const bot = fakeBot("now-bot", "now-thread");
    const queued = queueSteeredMessage(bot.id, bot.threadId, "now", { sendId: "send_now_000000000000" });
    let steered!: () => void;
    const steer = new Promise<void>((resolve) => { steered = resolve; });
    const promotion = withQueuedSend(bot.id, bot.threadId, queued.id, "send_now_000000000000", async () => {
      await steer;
      return isSendCancelled("send_now_000000000000")
        ? { ok: true as const, cancelled: true as const }
        : { ok: true as const, started: true as const };
    });
    expect(cancelQueuedSends(bot.id)).toEqual([
      { threadId: bot.threadId, queueId: queued.id, sendId: "send_now_000000000000", text: "now" },
    ]);
    steered();
    await expect(promotion).resolves.toEqual({ ok: true, cancelled: true });
    expect(_queuedCount(bot.threadId)).toBe(0);
  });

  it("leaves other bots and room waits alone", () => {
    const bot = fakeBot("own-bot", "own-thread");
    queueSteeredMessage("other-bot", "other-thread", "theirs");
    queueRoomParticipation(bot.id, "room-thread", { groupId: "room" });
    queueSteeredMessage(bot.id, bot.threadId, "mine");
    expect(cancelQueuedSends(bot.id).map((send) => send.text)).toEqual(["mine"]);
    expect(_queuedCount("other-thread")).toBe(1);
    expect(_queuedCount("room-thread")).toBe(1);
  });

  it("is what the bot Stop route does before it releases the bot", () => {
    const source = readFileSync(new URL("./bot-chat-routes.ts", import.meta.url), "utf8");
    const section = (from: string, to: string) => {
      const start = source.indexOf(from);
      const end = source.indexOf(to, start);
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      return source.slice(start, end);
    };
    const stop = section("  const stopReply = async (", "  const taskFrame = async ");
    const cancel = stop.indexOf("if (!editing) stopPart(() => { returned = cancelQueuedSends(bot.id, threadId, store,");
    expect(cancel).toBeGreaterThan(-1);
    for (const release of ["await routines!.cancelRun(routineRun.id)", "releaseInterruptedBot("]) {
      expect(stop.indexOf(release)).toBeGreaterThan(cancel);
    }
    expect(stop).toContain(", returned } : { returned };");
    const route = section("    interrupt: async (", "    resumeTask: async (");
    for (const call of ["{ routineRun, requireSettled }", "{ requireSettled }"]) {
      expect(route).toContain(`return json(res, 200, { ok: true, ...await stopReply(bot, stoppedThreadId, ${call}) });`);
    }
  });
});
