import { afterEach, describe, expect, it } from "vitest";

import { createQueuePressure, QUEUE_PRESSURE_NOTE, QUEUE_PRESSURE_WAIT_MS, QUEUE_PRESSURE_WORKER_NOTE, queuePressure, waitingAsks, type QueuePressureDeps, type WaitingAsk } from "./queue-pressure.ts";
import { _resetSteerQueue, drainSteeredMessages, foldQueuedSends, queueMark, queueSteeredMessage, waitingSends } from "./steer-queue.ts";
import type { BotRecord, Message } from "./store.ts";

const SEC = 1_000;
const START = Date.parse("2026-12-09T16:40:40Z");
let rows = 0;
const user = (text: string, at: number, extra: Partial<Message> = {}): Message => ({ id: `u${rows++}`, role: "user", kind: "text", text, at, ...extra });
const reply = (text: string, at: number, extra: Partial<Message> = {}): Message => ({ id: `b${rows++}`, role: "bot", kind: "text", text, at, ...extra });

function gate(over: Partial<QueuePressureDeps> = {}) {
  const messages: Message[] = [user("build the landing page", START)];
  const waiting: WaitingAsk[] = [];
  let now = START;
  const deps: QueuePressureDeps = {
    turn: () => ({ turnId: "t1", botId: "bot", helperHint: true }),
    startedAt: () => START,
    room: () => false,
    workerReady: () => true,
    livePanes: async () => 0,
    messages: () => messages,
    waiting: () => waiting,
    now: () => now,
    ...over,
  };
  return { pressure: createQueuePressure(deps), messages, waiting, at: (ms: number) => (now = START + ms) };
}

afterEach(() => _resetSteerQueue());

describe("queue pressure rule", () => {
  it("fires on two waiting asks or one waiting a minute", () => {
    expect(queuePressure([{ text: "swap the logo", at: START }], START + 59 * SEC)).toBe(false);
    expect(queuePressure([{ text: "swap the logo", at: START }], START + QUEUE_PRESSURE_WAIT_MS)).toBe(true);
    expect(queuePressure([{ text: "swap the logo", at: START }, { text: "move the avatar", at: START }], START)).toBe(true);
  });

  it("never counts a yes, no or stop alone", () => {
    const steers = ["stop", "yes", "no", "ok go ahead", "멈춰", "응"].map((text) => ({ text, at: START }));
    expect(queuePressure(steers, START + 10 * 60 * SEC)).toBe(false);
    expect(queuePressure([...steers, { text: "swap the icons too", at: START }], START + 30 * SEC)).toBe(false);
  });

  it.each(["ok", "okay", "yeah", "thanks", "ok thanks", "lol", "wait", "got it", "hmm"])("never counts a filler line alone: %s", (text) => {
    expect(queuePressure([{ text, at: START }], START + 10 * 60 * SEC)).toBe(false);
  });

  it("still counts an ask behind the filler", () => {
    expect(queuePressure([{ text: "ok also swap the footer icon", at: START }], START + QUEUE_PRESSURE_WAIT_MS)).toBe(true);
  });

  it.each(["yes, also add a footer", "no, make the header red", "instead use Inter for the font", "네, 푸터도 추가해줘", "빨간색 말고 파란색으로 해줘"])("counts an ask behind a steer word: %s", (text) => {
    expect(queuePressure([{ text, at: START }], START + QUEUE_PRESSURE_WAIT_MS)).toBe(true);
  });

  it.each(["no thanks", "yes please", "sure, go ahead", "yes, ship it", "네", "아니요", "그거 하지 마"])("never counts a bare steer: %s", (text) => {
    expect(queuePressure([{ text, at: START }], START + 10 * 60 * SEC)).toBe(false);
  });

  it.each([{ summarized: true }, { replySource: "summary" }, { beforeLine: true }] as const)("keeps the window open past a summary row or a half: %o", (mark) => {
    const path = [
      user("build the landing page", START),
      user("swap the logo", START + 10 * SEC, { steered: true }),
      reply("Checking the header styles first.", START + 20 * SEC, mark),
      user("and the icons", START + 30 * SEC, { steered: true }),
    ];
    expect(waitingAsks(path, [], START).map((ask) => ask.text)).toEqual(["swap the logo", "and the icons"]);
  });

  it("counts the owner's lines since the last visible reply, after the turn started, plus queued sends", () => {
    const asked = user("fix the header", START + 10 * SEC, { quick: { state: "handoff" }, queueId: "q1" });
    const path = [
      user("build it", START),
      reply("On it.", START + 5 * SEC),
      user("old line", START + 6 * SEC),
      reply("Got it, this is next on my list.", START + 7 * SEC, { quick: { state: "answer", receipt: true } }),
      user("teammate", START + 8 * SEC, { from: { botId: "x", name: "X", color: "c" } }),
      asked,
    ];
    const asks = waitingAsks(path, [{ queueId: "q1", text: "fix the header" }, { queueId: "q2", text: "and the footer", at: START + 11 * SEC }], START + 9 * SEC);
    expect(asks.map((ask) => ask.text)).toEqual(["fix the header", "and the footer"]);
    expect(waitingAsks([...path, reply("Done, both fixed.", START + 12 * SEC)], [], 0)).toEqual([]);
  });

  it("counts no line said on a call, and no voice answer as the bot's reply", () => {
    const call = { id: "c-0123456789ab" };
    const path = [user("build it", START), user("swap the logo", START + SEC, { steered: true }), user("and the icons?", START + 2 * SEC, { call }), reply("On it.", START + 3 * SEC, { call })];
    expect(waitingAsks(path, [], START).map((ask) => ask.text)).toEqual(["swap the logo"]);
  });

  it("keeps an order waiting past a quick helper answer", () => {
    const order = user("swap the logo", START + 10 * SEC, { steered: true });
    const asked = user("which branch are we on?", START + 20 * SEC, { quick: { state: "asked" } });
    const path = [
      user("build the landing page", START),
      order,
      reply("Got it, this is next on my list.", START + 11 * SEC, { quick: { state: "answer", askId: order.id, receipt: true } }),
      asked,
      reply("main", START + 22 * SEC, { quick: { state: "answer", askId: asked.id } }),
    ];
    expect(queuePressure(waitingAsks(path, [], START), START + 80 * SEC)).toBe(true);
  });

  it("counts reports the quick helper acked", () => {
    const first = user("the logo looks blurry", START + 10 * SEC, { steered: true });
    const second = user("the avatar is off-center", START + 20 * SEC, { steered: true });
    const path = [
      user("build the landing page", START),
      first,
      reply("Noted on the blurry logo.", START + 12 * SEC, { quick: { state: "answer", askId: first.id } }),
      second,
      reply("Noted on the avatar alignment.", START + 22 * SEC, { quick: { state: "answer", askId: second.id } }),
    ];
    expect(waitingAsks(path, [], START).map((ask) => ask.text)).toEqual(["the logo looks blurry", "the avatar is off-center"]);
  });

  it("never counts a question the quick helper owns", () => {
    const path = [
      user("build the landing page", START),
      user("which branch are we on?", START + 10 * SEC, { quick: { state: "asked" } }),
      user("what port is dev on?", START + 11 * SEC, { quick: { state: "asked" } }),
    ];
    expect(waitingAsks(path, [], START)).toEqual([]);
  });
});

describe("queue pressure latch", () => {
  it("sends one note on a busy turn, at the first check it holds", async () => {
    const g = gate();
    const asks = new Map([[180, "replace the logo with the new one"], [330, "move the avatar to the top left"], [360, "swap the icons too"]]);
    const sent: number[] = [];
    let first: number | undefined;
    for (let second = 0; second <= 480; second += 10) {
      g.at(second * SEC);
      const text = asks.get(second);
      const arriving = text ? { text, at: START + second * SEC } : undefined;
      const open = waitingAsks(g.messages, g.waiting, START);
      if (first === undefined && queuePressure(arriving ? [...open, arriving] : open, START + second * SEC)) first = second;
      const note = await g.pressure.note("bot", "thread", arriving);
      note?.settle(true);
      if (note) sent.push(second);
      if (text) g.messages.push(user(text, START + second * SEC, { steered: true }));
    }
    expect(first).toBe(240);
    expect(sent).toEqual([240]);
  });

  it("fires for a lone ask once it has waited a minute", async () => {
    const g = gate();
    g.messages.push(user("change the avatar", START + 10 * SEC, { steered: true }));
    g.at(69 * SEC);
    expect(await g.pressure.note("bot", "thread")).toBeNull();
    g.at(70 * SEC);
    expect((await g.pressure.note("bot", "thread"))?.text).toBe(QUEUE_PRESSURE_NOTE);
  });

  it("never fires for a yes or a stop alone", async () => {
    const g = gate();
    g.messages.push(user("stop", START + 10 * SEC, { steered: true }), user("yes", START + 20 * SEC, { steered: true }));
    for (let second = 30; second <= 600; second += 30) {
      g.at(second * SEC);
      expect(await g.pressure.note("bot", "thread", second === 300 ? { text: "no", at: START + second * SEC } : undefined)).toBeNull();
    }
  });

  it("keeps the note for a later check when the engine dropped it", async () => {
    const g = gate();
    g.messages.push(user("swap the logo", START + 10 * SEC), user("and the icons", START + 20 * SEC));
    g.at(30 * SEC);
    const dropped = await g.pressure.note("bot", "thread");
    expect(dropped).not.toBeNull();
    expect(await g.pressure.note("bot", "thread")).toBeNull();
    dropped!.settle(false);
    const taken = await g.pressure.note("bot", "thread");
    expect(taken).not.toBeNull();
    taken!.settle(true);
    dropped!.settle(false);
    expect(await g.pressure.note("bot", "thread")).toBeNull();
  });

  it("asks a bot with a live pane to send it to its worker", async () => {
    const g = gate({ livePanes: async () => 2 });
    g.messages.push(user("swap the logo", START + 10 * SEC), user("and the icons", START + 20 * SEC));
    expect((await g.pressure.note("bot", "thread"))?.text).toBe(QUEUE_PRESSURE_WORKER_NOTE);
  });

  it.each([
    ["a room turn", { room: () => true }],
    ["no worker engine", { workerReady: () => false }],
    ["a turn nobody typed", { turn: () => ({ turnId: "t1", botId: "bot" }) }],
    ["another bot's turn", { turn: () => ({ turnId: "t1", botId: "other", helperHint: true }) }],
  ] as const)("stays quiet for %s", async (_name, over) => {
    const g = gate(over);
    g.messages.push(user("swap the logo", START + 10 * SEC), user("and the icons", START + 20 * SEC));
    expect(await g.pressure.note("bot", "thread")).toBeNull();
  });

  it("starts fresh on the next turn", async () => {
    let turnId = "t1";
    const g = gate({ turn: () => ({ turnId, botId: "bot", helperHint: true }) });
    g.messages.push(user("swap the logo", START + 10 * SEC), user("and the icons", START + 20 * SEC));
    (await g.pressure.note("bot", "thread"))!.settle(true);
    expect(await g.pressure.note("bot", "thread")).toBeNull();
    turnId = "t2";
    expect(await g.pressure.note("bot", "thread")).not.toBeNull();
  });

  it("drops a note whose turn ended while it was being written", async () => {
    let turn = { turnId: "t1", botId: "bot", helperHint: true };
    let panes!: (count: number) => void;
    const g = gate({ turn: () => turn, livePanes: () => new Promise((resolve) => (panes = resolve)) });
    g.messages.push(user("swap the logo", START + 10 * SEC), user("and the icons", START + 20 * SEC));
    const pending = g.pressure.note("bot", "thread");
    turn = { turnId: "t2", botId: "bot", helperHint: true };
    panes(0);
    expect(await pending).toBeNull();
    const next = g.pressure.note("bot", "thread");
    panes(0);
    expect(await next).not.toBeNull();
  });

  it("stays about 25 tokens", () => {
    for (const note of [QUEUE_PRESSURE_NOTE, QUEUE_PRESSURE_WORKER_NOTE]) expect(Math.ceil(note.length / 4)).toBeLessThan(25);
  });

  it("says unanswered, not queued, since lines already in the turn count too", () => {
    for (const note of [QUEUE_PRESSURE_NOTE, QUEUE_PRESSURE_WORKER_NOTE]) {
      expect(note).toContain("unanswered");
      expect(note).not.toMatch(/queued/i);
    }
  });
});

describe("queue pressure on a drained turn (Gemini, Muse)", () => {
  const drainOnce = (texts: string[], over: Partial<QueuePressureDeps> = {}) => {
    // SAFETY: the drain reads only a bot's id, thread and busy flag.
    const bot = { id: "gem", threadId: "thread", busy: false } as BotRecord;
    const messages: Message[] = [reply("Done.", START)];
    const store = {
      bot: () => bot,
      messagesFor: () => messages,
      row: (_threadId: string, id: string) => messages.find((message) => message.id === id),
      patchMessage: () => null,
      appendMessage: (_thread: string, row: Omit<Message, "id" | "at">) => {
        const saved: Message = { ...row, id: `d${messages.length}`, at: START + 70 * SEC };
        messages.push(saved);
        return saved;
      },
    };
    texts.forEach((text, index) => queueSteeredMessage(bot.id, bot.threadId, text, { actedAt: START + (index + 1) * SEC }));
    const prompts: string[] = [];
    // SAFETY: the drain of one idle bot's 1:1 lines touches only these four store methods.
    drainSteeredMessages(store as never, (_bot, _thread, prompt) => { prompts.push(prompt); bot.busy = true; });
    const claim = queueMark();
    const late: string[] = [];
    const fold = () => {
      const folded = foldQueuedSends(store, bot.id, bot.threadId, claim, undefined, true);
      late.push(...folded);
      return folded.length;
    };
    const pressure = createQueuePressure({
      turn: () => undefined,
      startedAt: () => undefined,
      room: () => false,
      workerReady: () => true,
      livePanes: async () => 0,
      messages: () => messages,
      waiting: (threadId) => waitingSends()[threadId] ?? [],
      now: () => START + 70 * SEC,
      ...over,
    });
    return { prompts, late, drained: () => pressure.drained(bot.id, bot.threadId, fold) };
  };

  it("leaves waiting lines queued while looking up live panes", async () => {
    let release!: (count: number) => void;
    const panes = new Promise<number>(resolve => { release = resolve; });
    const run = drainOnce(["replace the logo", "move the avatar", "swap the icons"], { livePanes: () => panes });
    const result = run.drained();
    expect.soft(run.late).toEqual([]);
    release(0);
    await result;
    expect(run.late).toHaveLength(2);
  });

  it("puts the note and the lines waiting behind it on the drained turn", async () => {
    const run = drainOnce(["replace the logo", "move the avatar", "swap the icons"]);
    expect(run.prompts).toEqual(["replace the logo"]);
    expect(waitingSends().thread?.map((item) => item.text)).toEqual(["move the avatar", "swap the icons"]);
    expect(await run.drained()).toBe(QUEUE_PRESSURE_NOTE);
    expect(run.late).toEqual(["move the avatar", "swap the icons"]);
    expect(waitingSends().thread).toBeUndefined();
  });

  it("stays quiet when nothing waits behind it, or only a stop", async () => {
    expect(await drainOnce(["replace the logo"]).drained()).toBe("");
    _resetSteerQueue();
    expect(await drainOnce(["stop", "yes"]).drained()).toBe("");
  });

  it.each([["a room", { room: () => true }], ["no worker engine", { workerReady: () => false }]] as const)("stays quiet in %s", async (_name, over) => {
    expect(await drainOnce(["replace the logo", "move the avatar"], over).drained()).toBe("");
  });
});
