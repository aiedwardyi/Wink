import { randomUUID } from "node:crypto";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { Readable } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";
import { answerText } from "../shared/open-question.ts";
import { sendClock } from "../shared/send-clock.ts";
import { settledAsk } from "./ask-user.ts";
import { createBotChatRoutes } from "./bot-chat-routes.ts";
import { DATA_DIR } from "./config.ts";
import { createCardClaims, type CardClaims } from "./live-sync/card-claims.ts";
import type { LiveCardFrame } from "./live-sync/protocol.ts";
import { SendSequencer } from "./send-idempotency.ts";
import { _resetSteerQueue, drainSteeredMessages, queuedSteeredMessage, waitingSends } from "./steer-queue.ts";
import { Store, type Message } from "./store.ts";
import { syncHold } from "./sync-hold.ts";
import { TurnGaps } from "./turn-gap.ts";

describe("prewarm route", () => {
  it("prepares the bot's thread with its model, effort and approval", async () => {
    const prepare = vi.fn(async () => {});
    const bot = { id: "b1", threadId: "t1", autoApprove: false, modelSelection: { instanceId: "claude", mode: "pinned", model: "claude-opus-5-5", effort: "medium" } };
    const routes = createBotChatRoutes({ store: { bot: () => bot, loaded: () => true, activePath: () => [] }, instanceForBot: () => ({ prepare }) } as never);
    const res = { writeHead: vi.fn(), end: vi.fn() } as unknown as ServerResponse;

    await routes.prewarm(res, ["", "b1"] as unknown as RegExpMatchArray);
    expect(prepare).toHaveBeenCalledWith(undefined, { threadId: "t1", model: "claude-opus-5-5", effort: "medium", approval: "ask" });
  });

  it("answers prepared:false with a reason for a driver it can't prewarm", async () => {
    const bot = { id: "b1", threadId: "t1", autoApprove: false, modelSelection: { instanceId: "codex", mode: "pinned", model: "gpt-5", effort: "medium" } };
    const prepareLaunch = vi.fn();
    const routes = createBotChatRoutes({ store: { bot: () => bot, loaded: () => true, activePath: () => [] }, instanceForBot: () => ({}), prepareLaunch } as never);
    const res = { writeHead: vi.fn(), end: vi.fn() } as unknown as ServerResponse;

    await routes.prewarm(res, ["", "b1"] as unknown as RegExpMatchArray);
    expect(res.writeHead).toHaveBeenCalledWith(200, expect.anything());
    expect(res.end).toHaveBeenCalledWith(JSON.stringify({ ok: true, prepared: false, reason: "driver has no prepare" }));
    expect(prepareLaunch).not.toHaveBeenCalled();
  });

  it("prepares nothing until the bot's engine is ready", async () => {
    const prepare = vi.fn(async () => {});
    let ready!: () => void;
    const engineReady = () => new Promise<void>((resolve) => { ready = resolve; });
    const bot = { id: "b1", threadId: "t1", autoApprove: false, modelSelection: { instanceId: "claude", mode: "pinned", model: "claude-opus-5-5", effort: "medium" } };
    const routes = createBotChatRoutes({ store: { bot: () => bot, loaded: () => true, activePath: () => [] }, instanceForBot: () => ({ prepare }), engineReady } as never);
    const res = { writeHead: vi.fn(), end: vi.fn() } as unknown as ServerResponse;

    await routes.prewarm(res, ["", "b1"] as unknown as RegExpMatchArray);
    expect(prepare).not.toHaveBeenCalled();
    ready();
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledWith(undefined, { threadId: "t1", model: "claude-opus-5-5", effort: "medium", approval: "ask" }));
  });

  it("re-opens a stored session only after the after-paint jobs", async () => {
    const prepare = vi.fn(async () => {});
    let settle!: () => void;
    const afterStartup = vi.fn(() => new Promise<void>((resolve) => { settle = resolve; }));
    const bot = { id: "b1", threadId: "t1", autoApprove: true, modelSelection: { instanceId: "claude", mode: "pinned", model: "claude-opus-5-5", effort: "high" } };
    const resume = { resumeCursor: "sess-1", cwd: "C:/work", integrations: {} };
    const routes = createBotChatRoutes({ store: { bot: () => bot, loaded: () => true, activePath: () => [] }, instanceForBot: () => ({ prepare }), prepareLaunch: () => ({ resume }), afterStartup } as never);
    const res = { writeHead: vi.fn(), end: vi.fn() } as unknown as ServerResponse;

    await routes.prewarm(res, ["", "b1"] as unknown as RegExpMatchArray);
    expect(prepare).not.toHaveBeenCalled();
    settle();
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledWith(undefined, { threadId: "t1", model: "claude-opus-5-5", effort: "high", approval: "auto", resume }));
  });
});

describe("the chat a prewarm opens", () => {
  it.each([true, false])("is in memory before a send (engine can prepare: %s)", async (prepares) => {
    const selection = () => ({ instanceId: "claude", model: "claude-sonnet-5" });
    const writer = new Store(selection);
    const { id, threadId } = writer.createBot({ name: "Long" }, { seedMessages: false });
    for (let i = 0; i < 300; i++) writer.appendMessage(threadId, { role: "user", kind: "text", text: `line ${i}` });
    const store = new Store(selection);
    let settle = () => {};
    const afterStartup = () => new Promise<void>((resolve) => { settle = resolve; });
    const routes = createBotChatRoutes({ store, instanceForBot: () => prepares ? { prepare: async () => {} } : {}, afterStartup } as never);

    await routes.prewarm({ writeHead: vi.fn(), end: vi.fn() } as unknown as ServerResponse, ["", id] as unknown as RegExpMatchArray);
    expect(store.loaded(threadId)).toBe(false);
    settle();
    await vi.waitFor(() => expect(store.loaded(threadId)).toBe(true), 10_000);
    expect(store.messagesFor(threadId)).toEqual(writer.messagesFor(threadId));
    let steps = 0;
    for (const row of store.messagesFor(threadId)) {
      const { parentId } = row;
      Object.defineProperty(row, "parentId", { enumerable: true, get: () => { steps++; return parentId; } });
    }
    expect(store.activePath(threadId)).toHaveLength(300);
    expect(steps).toBe(0);
  });
});

describe("send to an unloaded chat", () => {
  const now = 1_800_000_000_000;
  const fresh = () => new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));

  afterEach(() => vi.restoreAllMocks());

  async function sentAt(store: Store, botId: string, actedAt: number) {
    vi.spyOn(Date, "now").mockReturnValue(now);
    vi.spyOn(performance, "now").mockReturnValue(0);
    const startTurn = vi.fn(async (_botId: string, _text: string, _opts?: { actedAt?: number }) => ({}));
    const routes = createBotChatRoutes({
      store, cfg: {}, threadSyncGate: { enabled: false }, pullSyncedThread: () => {}, noteTalked: () => {}, resolveReplyTarget: () => undefined,
      sendSequencer: { run: (_key: unknown, _print: unknown, send: () => unknown) => send() }, instanceForBot: () => null, botHasActiveTurn: () => false,
      startTurn, ensureChatLatency: () => {}, markChatLatency: () => {}, drainQueuedSends: () => {},
    } as never);
    const req = Readable.from([JSON.stringify({ text: "hi", actedAt, sendId: "send-unloaded-0001" })]) as unknown as IncomingMessage;
    await routes.send(req, { writeHead: vi.fn(), end: vi.fn() } as unknown as ServerResponse, ["", botId] as unknown as RegExpMatchArray);
    vi.restoreAllMocks();
    return startTurn.mock.calls[0]![2]!.actedAt;
  }

  it("starts the turn before the chat loads, and caps the send by the same clock", async () => {
    const writer = fresh();
    const bot = writer.createBot({ name: "Long" }, { seedMessages: false });
    for (let i = 0; i < 300; i++) writer.appendMessage(bot.threadId, { role: i % 3 ? "bot" : "user", kind: "text", text: `line ${i}`, at: now - 1_000_000 + i });
    writer.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "stamped ahead", at: now + 60_000 });
    writer.appendMessage(bot.threadId, { role: "user", kind: "text", text: "acted ahead", at: now - 10, actedAt: now + 70_000 });
    writer.appendMessage(bot.threadId, { role: "user", kind: "text", text: "waited", at: now - 5, actedAt: now + 90_000, waited: true });

    for (const actedAt of [now - 5, now + 80_000]) {
      const cold = fresh();
      const reads: boolean[] = [];
      // SAFETY: thread() is Store's whole read of a chat into its cache; the test only watches it.
      const whole = cold as unknown as { thread(threadId: string): unknown };
      const thread = whole.thread.bind(cold);
      whole.thread = (threadId) => { reads.push(cold.loaded(threadId)); return thread(threadId); };
      const stamped = await sentAt(cold, bot.id, actedAt);
      expect(reads.filter((loaded) => !loaded)).toEqual([]);
      expect(cold.loaded(bot.threadId)).toBe(false);
      expect(stamped).toBe(await sentAt(writer, bot.id, actedAt));
    }
    expect(await sentAt(fresh(), bot.id, now + 80_000)).toBe(now + 70_001);
  });

  it("reads the stamps of the lines written since the last send alone", async () => {
    const store = fresh();
    const bot = store.createBot({ name: "Long" }, { seedMessages: false });
    for (let i = 0; i < 300; i++) store.appendMessage(bot.threadId, { role: i % 3 ? "bot" : "user", kind: "text", text: `line ${i}`, at: now - 1_000_000 + i });
    store.messagesFor(bot.threadId);
    await sentAt(store, bot.id, now + 80_000);
    let reads = 0;
    for (const row of store.messagesFor(bot.threadId)) {
      const { at } = row;
      Object.defineProperty(row, "at", { enumerable: true, get: () => { reads++; return at; } });
    }
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "stamped ahead", at: now + 60_000 });
    expect(await sentAt(store, bot.id, now + 80_000)).toBe(now + 60_001);
    expect(reads).toBe(0);
  });

  it("stamps an empty chat by the clock alone", async () => {
    const writer = fresh();
    const bot = writer.createBot({ name: "Empty" }, { seedMessages: false });
    expect(await sentAt(fresh(), bot.id, now + 5)).toBe(now);
    expect(await sentAt(writer, bot.id, now + 5)).toBe(now);
  });
});

afterEach(() => {
  _resetSteerQueue();
  syncHold.reset();
});

const selection = () => ({ instanceId: "claude", model: "opus", effort: "max" as const });
const question = (subtitle: string): Pick<Message, "role" | "kind" | "card"> => ({
  role: "bot", kind: "options",
  card: { title: "Q", subtitle, options: ["Yes", "No"], askUser: true, staysOpen: true },
});

function client(store: Store, botId: string, threadId: string, cardClaims?: CardClaims) {
  type Deps = Parameters<typeof createBotChatRoutes>[0];
  const noop = () => {};
  const starts: string[] = [];
  const deps: Partial<Deps> = {
    store, cardClaims, sendSequencer: new SendSequencer(),
    botHasActiveTurn: () => false, resolveReplyTarget: () => undefined,
    noteTalked: noop, pullSyncedThread: noop, clearUnattended: noop, resumePaneWakes: noop,
    paneNoteTurnThreads: new Set(), busyResumeThreads: new Set(), drainQueuedSends: noop,
    ensureChatLatency: noop, markChatLatency: noop, clientMessage: m => m,
    startTurn: async (_botId, text, opts) => {
      starts.push(text);
      return { message: store.appendMessage(threadId, {
        role: "user", kind: "text", text, sendId: opts?.sendId, answersCard: opts?.answersCard, waited: opts?.waited,
        actedAt: opts?.actedAt, sendSeq: opts?.sendSeq, sentAfterId: opts?.sentAfterId,
      }) };
    },
  };
  Object.assign(deps, {
    cfg: {}, threadSyncGate: { enabled: true },
    instanceForBot: () => ({ adapter: { capabilities: { queueing: true } } }),
  });
  // Only the message route runs. Substitute the transcript write for a live engine.
  const routes = createBotChatRoutes(deps as Deps);
  async function post(body: { text: string; cardId?: string; answered?: string; queueId?: string; sendId: string }) {
    const req = new IncomingMessage(new Socket());
    req.push(Buffer.from(JSON.stringify({ threadId, actedAt: Date.now(), sendSeq: 1, sentAfterId: body.cardId, ...body })));
    req.push(null);
    const res = new ServerResponse(req);
    const end = vi.spyOn(res, "end").mockReturnValue(res);
    await routes.send(req, res, ["", botId]);
    const data: { message?: Message; queued?: boolean; queueId?: string; error?: string } = JSON.parse(String(end.mock.calls[0]![0]));
    return { status: res.statusCode, ...data };
  }
  return { starts, post };
}

it("starts the turn that still takes in other PCs' lines when an edit is refused for it", async () => {
  const store = new Store(selection);
  const { id, threadId } = store.createBot({}, { seedMessages: false });
  const asked = store.appendMessage(threadId, { role: "user", kind: "text", text: "Color?" });
  const gaps = new TurnGaps();
  let shown = false;
  const start = gaps.hold(threadId, true, (work) => work(), () => new Promise(() => {})).then(() => { shown = true; });
  const routes = createBotChatRoutes({ store, botHasActiveTurn: () => true, noteTalked: () => gaps.end(threadId) } as never);
  const req = Readable.from([JSON.stringify({ text: "Shade?" })]) as unknown as IncomingMessage;
  const res = { writeHead: vi.fn(), end: vi.fn() };
  await routes.edit(req, res as unknown as ServerResponse, ["", id, asked.id] as unknown as RegExpMatchArray);
  expect(res.writeHead).toHaveBeenCalledWith(409, expect.anything());
  await vi.waitFor(() => expect(shown).toBe(true));
  await start;
});

it("allows the current PC's answer if the peer that wins the claim rejects its stale phone POST", async () => {
  const a = new Store(selection);
  const { id, threadId } = a.createBot({}, { seedMessages: false });
  const card = a.appendMessage(threadId, question("Book lunch?"));
  // Load two snapshots of the same task before A switches. The task stays synced.
  const b = new Store(selection);
  expect(b.messagesFor(threadId).at(-1)?.id).toBe(card.id);
  a.createTask(id, "Another task");
  expect(a.bot(id)?.threadId).not.toBe(threadId);
  expect(a.botByThread(threadId)?.id).toBe(id);
  expect(b.bot(id)?.threadId).toBe(threadId);

  const pcs: Record<string, CardClaims> = {};
  const inFlight: Array<() => void> = [];
  const send = (peer: string, frame: LiveCardFrame) => {
    const deliver = () => pcs[peer]!.receive(frame);
    // Two taps in one network round trip. No dropped frames or timeouts.
    if (frame.kind === "card.claim") {
      inFlight.push(deliver);
      if (inFlight.length === 2) inFlight.splice(0).forEach(fn => queueMicrotask(fn));
    } else queueMicrotask(deliver);
    return true;
  };
  pcs.a = createCardClaims(a, () => "a", () => ["b"], send, t => !!a.taskByThread(id, t));
  pcs.b = createCardClaims(b, () => "b", () => ["a"], send, t => !!b.taskByThread(id, t));
  const phone = client(a, id, threadId, pcs.a);
  const desktop = client(b, id, threadId, pcs.b);
  const answer = { cardId: card.id, text: "Yes", answered: "Yes" };
  const [stale, fresh] = await Promise.all([
    phone.post({ ...answer, sendId: randomUUID() }).catch((err: Error) => err.message),
    desktop.post({ ...answer, sendId: randomUUID() }),
  ]);
  expect(stale).toMatch(/switched tasks/);
  expect(inFlight).toHaveLength(0);
  expect({
    status: fresh.status, error: fresh.error, projected: fresh.message?.card?.answered,
    phoneStarts: phone.starts, desktopStarts: desktop.starts,
  }).toEqual({ status: 202, error: undefined, projected: undefined, phoneStarts: [], desktopStarts: ["Yes"] });
});

it.each([
  ["accepted", "a", "b", 0], ["rejected", "a", "b", 0],
  ["accepted", "b", "a", 100], ["rejected", "b", "a", 100],
] as const)("waits for a competing send to be %s on %s before resolving a later pick on %s", async (outcome, sender, peer, prior) => {
  const sending = new Store(selection);
  const { threadId } = sending.createBot({}, { seedMessages: false });
  const card = sending.appendMessage(threadId, question("Book lunch?"));
  const waiting = new Store(selection);
  waiting.messagesFor(threadId);
  const pcs: Record<string, CardClaims> = {};
  const send = (peer: string, frame: LiveCardFrame) => {
    pcs[peer]!.receive(frame);
    return true;
  };
  pcs[sender] = createCardClaims(sending, () => sender, () => [], send, () => true);
  pcs[peer] = createCardClaims(waiting, () => peer, () => [sender], send, () => true);
  const firstPC = pcs[sender];
  const secondPC = pcs[peer];
  for (let i = 0; i < prior; i++) await firstPC.run(threadId, card.id, async () => {});
  let resume!: () => void;
  const paused = new Promise<void>(resolve => { resume = resolve; });
  const first = firstPC.run(threadId, card.id, async () => {
    await paused;
    if (outcome === "rejected") throw new Error("send refused");
    sending.appendMessage(threadId, { role: "user", kind: "text", text: "Yes", answersCard: card.id });
  }, "Yes");
  const next = vi.fn(async (remote?: Message) => remote?.card?.answered);
  vi.useFakeTimers();
  try {
    const second = secondPC.run(threadId, card.id, next, "No");
    await vi.runOnlyPendingTimersAsync();
    expect(next).not.toHaveBeenCalled();
    resume();
    if (outcome === "rejected") await expect(first).rejects.toThrow("send refused");
    else await first;
    expect(await second).toBe(outcome === "accepted" ? "Yes" : undefined);
    expect(next).toHaveBeenCalledOnce();
  } finally {
    resume();
    await first.catch(() => {});
    vi.useRealTimers();
  }
});

it.each(["Send now", "drain"])("keeps a sync-held answer on its original card through %s when another question arrives", async (delivery) => {
  const store = new Store(selection);
  const { id, threadId } = store.createBot({}, { seedMessages: false });
  const first = store.appendMessage(threadId, question("Book lunch?"));
  const screen = client(store, id, threadId);
  const head = `threads-v2/bot/${threadId}/peer-writer/head.json`;
  syncHold.feed(DATA_DIR, new Map([[head, [{
    id: "head", name: "head.json", md5Checksum: "a".repeat(32), trashed: false,
    createdTime: "2026-12-20T00:00:00Z", modifiedTime: "2026-12-20T00:00:00Z",
  }]]]), { profileDeviceId: "local", writerId: "local-writer", memoryDeviceId: "a".repeat(12) });
  const text = answerText(store.messagesFor(threadId), first, "Yes");
  const receipt = await screen.post({ cardId: first.id, text, answered: "Yes", sendId: randomUUID() });
  expect(receipt.queued).toBe(true);
  expect(screen.starts).toEqual([]);
  // A second card lands before the outstanding peer head is fully applied.
  const next = store.appendMessage(threadId, question("Book dinner?"));
  const held = waitingSends()[threadId]![0]!;
  expect(held).toMatchObject({ reason: "sync", queueId: receipt.queueId, text: "Yes", sendId: expect.any(String) });
  expect(held.answersCard).toBe(first.id);
  expect(queuedSteeredMessage(id, threadId, held.sendId!)?.answersCard).toBe(first.id);
  let message: Message | undefined;
  if (delivery === "Send now") {
    const sent = await screen.post({ text: held.text, queueId: held.queueId, sendId: held.sendId! });
    expect(sent.status).toBe(202);
    message = sent.message;
  } else {
    syncHold.release(threadId);
    drainSteeredMessages(store, (_bot, _thread, prompt, row) => {
      screen.starts.push(prompt);
      message = row ?? undefined;
    });
  }
  expect(screen.starts).toEqual(["Yes"]);
  expect(waitingSends()[threadId]).toBeUndefined();
  const rows = store.messagesFor(threadId);
  expect({
    linked: message?.answersCard === first.id,
    lunch: settledAsk(rows, first.id)?.message.card?.answered,
    dinner: settledAsk(rows, next.id)?.message.card?.answered,
  }).toEqual({ linked: true, lunch: "Yes", dinner: undefined });
});

describe("a send repeated after its answer was lost", () => {
  it.each([-60_000, 60_000])("is saved and started once below a line stamped %i ms from this clock", async (offset) => {
    const writer = new Store(selection);
    const { id, threadId } = writer.createBot({}, { seedMessages: false });
    const above = writer.appendMessage(threadId, { role: "bot", kind: "text", text: "From the laptop", at: Date.now() + offset });
    const packet = { text: "Make a list", sendId: randomUUID(), sentAfterId: above.id, actedAt: sendClock([above]) };
    const first = client(new Store(selection), id, threadId);
    const sent = await first.post(packet);
    const later = writer.appendMessage(threadId, { role: "bot", kind: "text", text: "Also from the laptop", at: Date.now() + 2 * Math.abs(offset) });

    // a line that waited for the link goes again under what came meanwhile
    for (const again of [packet, { ...packet, sentAfterId: later.id, actedAt: sendClock([later]) }]) {
      const store = new Store(selection);
      const retry = client(store, id, threadId);
      expect((await retry.post(again)).message?.id).toBe(sent.message!.id);
      expect(retry.starts).toEqual([]);
      expect(store.loaded(threadId)).toBe(false);
    }
    expect(first.starts).toHaveLength(1);
    expect(new Store(selection).messagesFor(threadId).filter((row) => row.sendId === packet.sendId)).toHaveLength(1);
  });
});
