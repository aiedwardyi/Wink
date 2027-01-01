import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";
import { appMakerId, makeLine } from "../shared/app-maker.ts";
import { answerText, askStates } from "../shared/open-question.ts";
import { sendClock } from "../shared/send-clock.ts";
import { settledAsk } from "./ask-user.ts";
import * as atomic from "./atomic.ts";
import { messageDatabase } from "./message-db.ts";
import { createBotChatRoutes, pathSince } from "./bot-chat-routes.ts";
import { DATA_DIR } from "./config.ts";
import { createCardClaims, type CardClaims } from "./live-sync/card-claims.ts";
import type { LiveCardFrame } from "./live-sync/protocol.ts";
import { requeueDroppedCall } from "./quick-ask.ts";
import { composeUserTurnPrompt, promptWithReply } from "./replies.ts";
import { SendSequencer } from "./send-idempotency.ts";
import { _resetSteerQueue, cancelSteeredMessage, drainSteeredMessages, foldQueuedSends, initializeSteerQueue, markSendRunning, queuedSteeredMessage, queueSteeredMessage, waitingSends, withQueuedSend } from "./steer-queue.ts";
import { Store, type Message } from "./store.ts";
import { syncHold } from "./sync-hold.ts";
import { deferred } from "./testing/fragile.ts";
import { evalSlice, sliceBetween } from "./testing/source-slice.ts";
import { createThreadSyncV2Store } from "./thread-sync-v2-store.ts";
import { TurnGaps } from "./turn-gap.ts";
import { onlyTyped, unreadLines } from "./turn-registry.ts";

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

  it.each(["chat", "account"])("leaves the engine alone if a folder check finishes on another %s", async (change) => {
    const prepare = vi.fn(async () => {});
    let ready!: () => void;
    const launch = new Promise<null>(resolve => { ready = () => resolve(null); });
    const bot = { id: "b1", threadId: "t1", modelSelection: { instanceId: "claude", model: "test" } };
    const routes = createBotChatRoutes({ store: { bot: () => bot, loaded: () => true, activePath: () => [] }, instanceForBot: () => ({ prepare }), prepareLaunch: () => launch } as never);
    const res = { writeHead: vi.fn(), end: vi.fn() } as unknown as ServerResponse;
    await routes.prewarm(res, ["", "b1"] as unknown as RegExpMatchArray);
    if (change === "chat") bot.threadId = "t2";
    else bot.modelSelection.instanceId = "second";
    ready();
    await launch;
    expect(prepare).not.toHaveBeenCalled();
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

function client(store: Store, botId: string, threadId: string, cardClaims?: CardClaims, pullSyncedThread: (id: string) => void = () => {}) {
  type Deps = Parameters<typeof createBotChatRoutes>[0];
  const noop = () => {};
  const starts: string[] = [];
  const deps: Partial<Deps> = {
    store, cardClaims, sendSequencer: new SendSequencer(),
    botHasActiveTurn: () => false, resolveReplyTarget: () => undefined,
    noteTalked: noop, pullSyncedThread, clearUnattended: noop, resumePaneWakes: noop,
    paneNoteTurnThreads: new Set(), busyResumeThreads: new Set(), drainQueuedSends: noop,
    ensureChatLatency: noop, markChatLatency: noop, clientMessage: m => m,
    startTurn: async (_botId, text, opts) => {
      starts.push(text);
      return { message: store.appendMessage(opts?.threadId ?? threadId, {
        role: "user", kind: "text", text, sendId: opts?.sendId, answersCard: opts?.answersCard, waited: opts?.waited, peerPicks: opts?.peerPicks,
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

it.each(["Yes", "Allow", "Don't allow"])("sends %s as plain text after reopening a chat with a closed request", async text => {
  const store = new Store(selection);
  const { id, threadId } = store.createBot({}, { seedMessages: false });
  store.appendMessage(threadId, { role: "user", kind: "text", text: makeLine.en, sendId: appMakerId() });
  const requestId = randomUUID();
  const card = text === "Yes"
    ? { title: "Your bot has a question", subtitle: "Use blue?", requestId, options: ["Yes", "No"], answered: "answer", answerText: "No" }
    : { title: "Approval needed", subtitle: "Save the map?", requestId, options: ["Allow", "Don't allow"], tool: "edit", answered: "allow" };
  store.appendMessage(threadId, { role: "bot", kind: "options", card });
  store.appendMessage(threadId, { role: "user", kind: "text", text: "What about visitors?" });
  const reopened = new Store(selection);
  expect(reopened.activePath(threadId)[1]?.card).toMatchObject(card);
  const screen = client(reopened, id, threadId);
  const sent = await screen.post({ text, sendId: randomUUID() });
  expect(sent.status).toBe(202);
  expect(sent.message?.answersCard).toBeUndefined();
  expect(screen.starts).toEqual([text]);
});

it.each([{}, { dismissed: true }, { answered: "North" }])("sends past an imported question without options %j", async patch => {
  const { id, threadId } = new Store(selection).createBot({}, { seedMessages: false });
  const legacy = join(DATA_DIR, `messages-${threadId}.json`);
  const card = { title: "Choose", subtitle: "Which way?", askUser: true, staysOpen: true, ...patch };
  writeFileSync(legacy, JSON.stringify([{ id: "q", at: 1, role: "bot", kind: "options", card }]));
  new Store(selection);
  expect(existsSync(legacy + ".imported")).toBe(true);
  const reopened = new Store(selection);
  const [asked] = reopened.activePath(threadId);
  expect(asked?.card).toMatchObject(card);
  expect(asked?.card).not.toHaveProperty("options");
  const screen = client(reopened, id, threadId);
  expect((await screen.post({ text: "A second detail", sendId: randomUUID() })).status).toBe(202);
  expect(screen.starts).toEqual(["A second detail"]);
});

it.each([false, true])("keeps the receipt for the empty first task's replacement (another import: %s)", async (again) => {
  const store = new Store(selection);
  const bot = store.createBot({});
  const first = bot.threadId;
  const phone = client(store, bot.id, first);
  const here = randomUUID();
  store.applySyncChanges(bot.id, here, [
    { cursor: 1, kind: "row", rowId: "before", value: { id: "before", parentId: null, role: "bot", kind: "text", text: "earlier", at: 1 }, conflict: false },
    { cursor: 2, kind: "head", rowId: "", value: "before", conflict: false },
  ]);
  store.applySyncImport(() => { store.followNewestTask(bot.id); });
  const post = { text: "some more", sendId: randomUUID() };
  const sent = await phone.post(post);
  expect(sent.message?.parentId).toBe("before");
  expect((await phone.post(post)).message?.id).toBe(sent.message?.id);
  expect(store.messagesFor(here).map(row => row.text)).toEqual(["earlier", "some more"]);
  expect(store.messagesFor(first)).toEqual([]);
  if (again) {
    store.applySyncChanges(bot.id, "t-later", [
      { cursor: 1, kind: "row", rowId: "later", value: { id: "later", parentId: null, role: "bot", kind: "text", text: "later", at: sent.message!.at + 1 }, conflict: false },
      { cursor: 2, kind: "head", rowId: "", value: "later", conflict: false },
    ]);
    store.applySyncImport(() => { store.followNewestTask(bot.id); });
    expect(bot.threadId).toBe("t-later");
    expect((await phone.post(post)).message?.id).toBe(sent.message?.id);
    expect(phone.starts).toEqual(["some more"]);
    expect(store.messagesFor("t-later").map(row => row.text)).toEqual(["later"]);
  }
  const reopened = new Store(selection);
  const retry = client(reopened, bot.id, first);
  expect((await retry.post(post)).message?.id).toBe(sent.message?.id);
  expect((await retry.post({ ...post, sendId: randomUUID() })).status).toBe(409);
  expect(retry.starts).toEqual([]);
});

it("places a first send after the line its own pull brought to the empty chat", async () => {
  const store = new Store(selection);
  const bot = store.createBot({});
  const first = bot.threadId;
  const phone = client(store, bot.id, first, undefined, () => {
    store.applySyncChanges(bot.id, "home", [
      { cursor: 1, kind: "row", rowId: "prior", value: { id: "prior", parentId: null, role: "bot", kind: "text", text: "earlier", at: 1 }, conflict: false },
      { cursor: 2, kind: "head", rowId: "", value: "prior", conflict: false },
    ]);
    store.applySyncImport(() => { store.followNewestTask(bot.id); });
  });
  const sent = await phone.post({ text: "answer", sendId: randomUUID() });
  expect(sent.message?.parentId).toBe("prior");
  expect(store.messagesFor("home").map(row => row.text)).toEqual(["earlier", "answer"]);
  expect(store.messagesFor(first)).toEqual([]);
});

it("keeps later posts behind the first line's import", async () => {
  const store = new Store(selection);
  const bot = store.createBot({}, { seedMessages: false });
  let resume!: () => void;
  const first = new Promise<void>(resolve => { resume = resolve; });
  const pull = vi.fn().mockImplementationOnce(async () => {
    await first;
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "earlier" });
  });
  const screen = client(store, bot.id, bot.threadId, undefined, pull);
  const posts = ["first", "second", "third"].map(text => screen.post({ text, sendId: randomUUID() }));
  await new Promise<void>(resolve => setImmediate(resolve));
  resume();
  await Promise.all(posts);
  expect(store.activePath(bot.threadId).map(row => row.text)).toEqual(["earlier", "first", "second", "third"]);
});

it("keeps a first send with the newest task when two arrive together", async () => {
  const store = new Store(selection);
  const bot = store.createBot({});
  const phone = client(store, bot.id, bot.threadId);
  for (const [at, threadId] of ["older", "newer"].entries()) {
    store.applySyncChanges(bot.id, threadId, [
      { cursor: 1, kind: "row", rowId: threadId, value: { id: threadId, parentId: null, role: "bot", kind: "text", text: threadId, at: at + 1 }, conflict: false },
      { cursor: 2, kind: "head", rowId: "", value: threadId, conflict: false },
    ]);
    store.applySyncImport(() => { store.followNewestTask(bot.id); });
  }
  const sent = await phone.post({ text: "some more", sendId: randomUUID() });
  expect(sent.message?.parentId).toBe("newer");
  expect(store.messagesFor("older")).toHaveLength(1);
});

it("passes the picked helper to a private turn and keeps it through a later edit", async () => {
  const store = new Store(selection);
  const { id, threadId } = store.createBot({}, { seedMessages: false });
  const sam = store.createBot({ name: "Sam" }, { seedMessages: false });
  const packet = { text: "@Sam Lee has it", sendId: randomUUID(), mentionIds: [sam.id], mentionAt: [0] };
  const { message } = await client(store, id, threadId).post(packet);
  expect(message?.peerPicks).toEqual([{ id: sam.id, at: 0, name: "Sam" }]);
  expect(store.branchMessage(threadId, message!.id, "Hi **@Sam Lee**")?.peerPicks).toEqual([{ id: sam.id, at: 5, name: "Sam" }]);
});

it("starts the turn that still takes in other PCs' lines when an edit is refused for it", async () => {
  const store = new Store(selection);
  const { id, threadId } = store.createBot({}, { seedMessages: false });
  const asked = store.appendMessage(threadId, { role: "user", kind: "text", text: "Color?" });
  const gaps = new TurnGaps();
  let shown = false;
  const start = gaps.hold(threadId, true, (work) => work(), () => new Promise(() => {})).then(() => { shown = true; });
  const routes = createBotChatRoutes({ store, botHasActiveTurn: () => true, noteTalked: () => gaps.end(threadId), routines: { activeRunForBot: () => null }, turnStartClaims: new Map() } as never);
  const req = Readable.from([JSON.stringify({ text: "Shade?", expectedSelection: selection() })]) as unknown as IncomingMessage;
  const res = { writeHead: vi.fn(), end: vi.fn() };
  await routes.edit(req, res as unknown as ServerResponse, ["", id, asked.id] as unknown as RegExpMatchArray);
  expect(res.writeHead).toHaveBeenCalledWith(409, expect.anything());
  await vi.waitFor(() => expect(shown).toBe(true));
  await start;
});

/** The saved chats, where reading a whole one here before it is loaded throws until `allow`. */
function savedChats() {
  const store = new Store(selection);
  const whole = (["messagesFor", "activePath"] as const).map((read) => {
    const real = store[read].bind(store);
    return vi.spyOn(store, read).mockImplementation((threadId) => {
      if (!store.loaded(threadId)) throw new Error(`${read} reads the whole chat`);
      return real(threadId);
    });
  });
  return { store, allow: () => whole.forEach((read) => read.mockRestore()) };
}

/** Routes over a bot at work, its engine still ending the turn until the edit's own Stop. */
function atWork(store: Store, threadId: string, onStop = () => {}, queuePressure?: { note: () => Promise<null> }) {
  const started: string[] = [];
  const frames: Array<{ kind: string; sends?: Array<{ text: string; answersCard?: string }> }> = [];
  const bot = store.botByThread(threadId)!;
  const steer = vi.fn(async (_thread: string, _text: string, _consumed: (taken: boolean) => void) => true);
  /** The engine keeps the next line until it says whether it read it and the hand-over ends. */
  const hold = () => {
    const offered = deferred<(taken: boolean) => void>();
    const over = deferred<boolean>();
    steer.mockImplementationOnce((_thread, _text, consumed) => {
      offered.resolve(consumed);
      return over.promise;
    });
    return { offered: offered.promise, over };
  };
  let working = true;
  const deps = {
    store, cfg: {}, cardClaims: undefined, continuations: undefined, routines: { activeRunForBot: () => null }, turnStartClaims: new Map(), taskResumes: { forgetThread() {} },
    botHasActiveTurn: () => working, onStop, dispatchedAt: () => 1, resolveReplyTarget: (thread: string, id?: string) => (id ? store.row(thread, id) : undefined),
    instanceForBot: () => ({ adapter: { capabilities: { queueing: true }, steer, interruptTurn: async () => { working = false; } } }),
    startTurn: async (_bot: string, text: string) => { started.push(text); return {}; },
    drainQueuedSends: () => { while (!working && waitingSends()[threadId]?.length) drainSteeredMessages(store, (_bot, _thread, prompt) => { started.push(prompt); }); },
    broadcast: (frame: (typeof frames)[number]) => { frames.push(frame); }, releaseInterruptedBot: () => { store.setActivity(bot.id, "idle"); },
    paneNoteTurnThreads: new Set(), busyResumeThreads: new Set(), reportTurnThreads: new Set(), sendSequencer: new SendSequencer(), clientMessage: (m: Message) => m, quick: undefined, queuePressure,
  };
  const routes = createBotChatRoutes(new Proxy(deps, { get: (known, name) => name in known ? Reflect.get(known, name) : () => undefined }) as never);
  const call = async (route: "edit" | "send" | "interrupt", body: object, ...path: string[]) => {
    const req = Readable.from([JSON.stringify(body)]) as unknown as IncomingMessage;
    const res = { writeHead: vi.fn(), end: vi.fn() };
    await routes[route](req, res as unknown as ServerResponse, ["", bot.id, ...path] as unknown as RegExpMatchArray);
    expect(res.writeHead).toHaveBeenCalledWith(expect.toSatisfy((code: number) => code < 300), expect.anything());
    return JSON.parse(String(res.end.mock.calls[0]![0])) as { returned?: Array<{ text: string }> };
  };
  return { started, frames, call, steer, hold, stillEnding: () => { working = true; } };
}

it("drops a busy send stopped before it reached the bot", async () => {
  const store = new Store(selection);
  const { id, threadId } = store.createBot({}, { seedMessages: false });
  const { call, steer } = atWork(store, threadId, undefined, { note: async () => { await call("interrupt", { threadId }); return null; } });
  store.appendMessage(threadId, { role: "user", kind: "text", text: "Red" });
  store.setActivity(id, "working", threadId);
  expect(await call("send", { text: "Blue", sendId: randomUUID() })).toMatchObject({ cancelled: true });
  expect(steer).not.toHaveBeenCalled();
  expect(store.messagesFor(threadId).map((message) => message.text)).toEqual(["Red"]);
});

it("gives back a line without a send id once when Stop comes during its Send now", async () => {
  const store = new Store(selection);
  const { id, threadId } = store.createBot({}, { seedMessages: false });
  const { call, hold } = atWork(store, threadId);
  store.setActivity(id, "working", threadId);
  await call("send", { text: "Blue", deliver: "after" });
  const line = hold();
  const sent = call("send", { text: "Blue", queueId: waitingSends()[threadId]![0]!.queueId });
  (await line.offered)(false);
  const { returned } = await call("interrupt", { threadId });
  line.over.resolve(false);
  await sent;
  expect(returned?.map(({ text }) => text)).toEqual(["Blue"]);
});

it("gives back a line the bot dropped when Stop comes before the hand-over is over", async () => {
  const store = new Store(selection);
  const { id, threadId } = store.createBot({}, { seedMessages: false });
  store.appendMessage(threadId, { role: "user", kind: "text", text: "Red" });
  const { call, hold, started } = atWork(store, threadId);
  store.setActivity(id, "working", threadId);
  const line = hold();
  const sent = call("send", { text: "Blue", sendId: randomUUID() });
  (await line.offered)(false);
  const { returned } = await call("interrupt", { threadId });
  line.over.resolve(false);
  expect(await sent).toMatchObject({ cancelled: true });
  expect(returned?.map((back) => back.text)).toEqual(["Blue"]);
  expect(waitingSends()[threadId]).toBeUndefined();
  expect(started).toEqual([]);
});

it("interrupts the turn and reports a failed Stop save without releasing the waiting send", async () => {
  const store = new Store(selection);
  const { id, threadId } = store.createBot({}, { seedMessages: false });
  const stopped = vi.fn();
  const { call, started } = atWork(store, threadId, stopped);
  store.setActivity(id, "working", threadId);
  queueSteeredMessage(id, threadId, "wait", { sendId: "stop-save-00000001" });
  const write = atomic.writeFileAtomic;
  const fail = vi.spyOn(atomic, "writeFileAtomic").mockImplementation((file, ...args) => {
    if (file.endsWith("queued-sends.json")) throw new Error("disk full");
    write(file, ...args);
  });
  try {
    await expect(call("interrupt", { threadId })).rejects.toThrow("disk full");
  } finally {
    fail.mockRestore();
  }
  expect(stopped).toHaveBeenCalledWith(id, threadId);
  expect(store.bot(id)?.busy).toBe(false);
  expect(waitingSends()[threadId]).toBeUndefined();
  expect(started).toEqual([]);
});

it("keeps the last saved words when a waiting edit cannot be saved", async () => {
  const store = new Store(selection);
  const { id, threadId } = store.createBot({}, { seedMessages: false });
  const { call, frames } = atWork(store, threadId);
  const queued = queueSteeredMessage(id, threadId, "Blue", { prompt: "Use Blue", pasted: [[0, 4]] });
  vi.spyOn(atomic, "writeFileAtomic").mockImplementationOnce(() => { throw new Error("disk full"); });
  await expect(call("edit", { text: "Orange" }, queued.id)).rejects.toThrow("disk full");
  expect(frames).toEqual([]);
  expect.soft(waitingSends()[threadId]).toMatchObject([{ text: "Blue", pasted: [[0, 4]] }]);
  const run = vi.fn();
  drainSteeredMessages(store, run);
  expect(run.mock.calls[0]?.slice(2, 4)).toMatchObject(["Use Blue", { text: "Blue", pasted: [[0, 4]] }]);
});

it("keeps a refused edit out of the chat and queue if the chat write fails", async () => {
  const store = new Store(selection);
  const { id, threadId } = store.createBot({}, { seedMessages: false });
  const { call, frames } = atWork(store, threadId);
  const row = store.appendMessage(threadId, { role: "user", kind: "text", text: "Blue" });
  const queued = queueSteeredMessage(id, threadId, row.text!, { rowId: row.id });
  store.patchMessage(threadId, row.id, { queueId: queued.id, queued: true });
  store.setSyncWriter(() => { throw new Error("disk full"); });
  await expect(call("edit", { text: "Orange" }, queued.id)).rejects.toThrow("disk full");
  store.setSyncWriter(undefined);
  expect(frames).toEqual([]);
  expect.soft(store.row(threadId, row.id)?.text).toBe("Blue");
  expect.soft(waitingSends()[threadId]?.[0]?.text).toBe("Blue");
  _resetSteerQueue();
  const reopened = new Store(selection);
  initializeSteerQueue(reopened);
  const run = vi.fn();
  drainSteeredMessages(reopened, run);
  expect(run.mock.calls[0]?.slice(2, 4)).toMatchObject(["Blue", { id: row.id, text: "Blue" }]);
});

it.each(["drain", "fold"])("edits the waiting line in place before and after restart (%s)", async how => {
  const store = new Store(selection);
  const { id, threadId } = store.createBot({}, { seedMessages: false });
  const { call, frames } = atWork(store, threadId);
  const row = store.appendMessage(threadId, { role: "user", kind: "text", text: "Blue" });
  const queued = queueSteeredMessage(id, threadId, row.text!, { rowId: row.id });
  const before = store.patchMessage(threadId, row.id, { queueId: queued.id, ...(how === "drain" ? { queued: true } : { quick: { state: "handoff" } }) })!;
  queueSteeredMessage(id, threadId, "Next", { after: true });
  const edited = { text: "Use green", pasted: [[4, 9]] };
  await call("edit", edited, queued.id);
  expect(frames).toMatchObject([{ kind: "queue.waiting", queued: [edited, { text: "Next" }] }]);
  expect.soft(store.row(threadId, row.id)).toMatchObject(edited);
  // A close between the queue write and the chat write leaves the old row on disk.
  store.patchMessage(threadId, row.id, { text: before.text, pasted: before.pasted });
  store.flushSaves();
  _resetSteerQueue();
  const reopened = new Store(selection);
  initializeSteerQueue(reopened);
  expect.soft(reopened.row(threadId, row.id)).toMatchObject(edited);
  const prompts: string[] = [];
  if (how === "fold") prompts.push(...foldQueuedSends(reopened, id, threadId, 0));
  const drain = () => drainSteeredMessages(reopened, (_bot, _thread, prompt) => { prompts.push(prompt); });
  drain();
  drain();
  expect(prompts).toEqual([edited.text, "Next"]);
  expect(reopened.activePath(threadId)).toMatchObject([{ id: row.id, ...edited }, { text: "Next" }]);
});

it.each(["drain", "fold"])("keeps a corrected reply when a peer reacts to the old words before %s", async how => {
  const store = new Store(selection);
  const { id, threadId } = store.createBot({}, { seedMessages: false });
  const { call } = atWork(store, threadId);
  const target = store.appendMessage(threadId, { role: "bot", kind: "text", text: "Which gate?" });
  const line = store.appendMessage(threadId, { role: "user", kind: "text", text: "Blue", steered: true, sendId: randomUUID(), replyToId: target.id });
  requeueDroppedCall(store, id, threadId, line, () => {}, promptWithReply("Blue", target));
  const earlier = how === "drain" ? line : store.row(threadId, line.id)!;
  const held = waitingSends()[threadId]![0]!;
  const edited = { text: "Use green", pasted: [[4, 9]] };
  await call("edit", edited, held.queueId);
  store.flushSaves();
  _resetSteerQueue();
  const reopened = new Store(selection);
  initializeSteerQueue(reopened);
  const reactions = [{ emoji: "👍", by: "user" }];
  reopened.applySyncChanges(id, threadId, [{ cursor: 1, kind: "row", rowId: line.id, conflict: true, value: { ...earlier, reactions } }]);
  const prompts: string[] = [];
  if (how === "fold") prompts.push(...foldQueuedSends(reopened, id, threadId, 0));
  else drainSteeredMessages(reopened, (_bot, _thread, prompt) => { prompts.push(prompt); });
  expect(prompts).toEqual([promptWithReply(edited.text, target)]);
  expect(new Store(selection).activePath(threadId)).toMatchObject([{ id: target.id }, { id: line.id, ...edited, reactions, replyToId: target.id, queueId: held.queueId }]);
});

it("keeps the chosen helper on a dropped reply through a correction and a restart", async () => {
  const store = new Store(selection);
  const { id, threadId } = store.createBot({}, { seedMessages: false });
  const target = store.appendMessage(threadId, { role: "bot", kind: "text", text: "Which list?" });
  const sendId = randomUUID();
  const pick = { id: "one", at: 0, name: "Sam" };
  const line = store.appendMessage(threadId, { role: "user", kind: "text", text: "@Sam Lee has it", steered: true, sendId, replyToId: target.id, peerPicks: [pick] });
  requeueDroppedCall(store, id, threadId, line, () => {});
  const { queueId } = waitingSends()[threadId]![0]!;
  const text = "Hello **@Sam Lee**";
  await atWork(store, threadId).call("edit", { text }, queueId);
  store.flushSaves();
  _resetSteerQueue();
  const reopened = new Store(selection);
  initializeSteerQueue(reopened);
  const expected = { text, replyToId: target.id, peerPicks: [{ ...pick, at: 8 }] };
  expect.soft(queuedSteeredMessage(id, threadId, sendId)).toMatchObject(expected);
  expect(reopened.row(threadId, line.id)).toMatchObject(expected);
});

it.each(["dropped", "reacted", "refused", "promoted", "late reaction", "twice"])("withdraws only the waiting answer after restart (%s)", async how => {
  const store = new Store(selection);
  const { id, threadId } = store.createBot({}, { seedMessages: false });
  const asked = store.appendMessage(threadId, question("Book lunch?"));
  const sendId = randomUUID();
  if (how === "dropped") {
    const row = store.appendMessage(threadId, { role: "user", kind: "text", text: "Yes", steered: true, sendId: randomUUID(), answersCard: asked.id });
    requeueDroppedCall(store, id, threadId, row, () => {});
  } else queueSteeredMessage(id, threadId, "Yes", { answersCard: asked.id, sendId }, store);
  const queueId = waitingSends()[threadId]![0]!.queueId;
  const earlier = store.patchMessage(threadId, asked.id, { card: { ...asked.card!, answered: "Yes" } })!;
  const { call } = atWork(store, threadId);
  if (how === "promoted") await withQueuedSend(id, threadId, queueId, sendId, async () => ({ ok: true, queued: true }));
  if (how === "reacted") await call("edit", { text: "Maybe" }, queueId);
  await call("edit", { text: "No" }, queueId);
  if (how === "twice") {
    await call("edit", { text: "Maybe" }, queueId);
    expect(store.row(threadId, asked.id)?.card?.answered).toBe("Maybe");
  }
  if (how === "reacted" || how === "twice") {
    store.applySyncChanges(id, threadId, [{ cursor: 1, kind: "row", rowId: asked.id, conflict: true, value: { ...earlier, reactions: [{ emoji: "👍", by: "user" }] } }]);
  }
  if (how === "refused") {
    store.setSyncWriter(() => { throw new Error("write refused"); });
    expect(() => cancelSteeredMessage(id, queueId, store)).toThrow("write refused");
    store.setSyncWriter(undefined);
  } else expect(cancelSteeredMessage(id, queueId, store).cancelled).toBe(true);
  if (how === "late reaction") {
    store.applySyncChanges(id, threadId, [{ cursor: 1, kind: "row", rowId: asked.id, conflict: true, value: { ...earlier, reactions: [{ emoji: "👍", by: "user" }] } }]);
    expect(store.row(threadId, asked.id)?.reactions).toHaveLength(1);
  }
  store.flushSaves();
  _resetSteerQueue();
  const reopened = new Store(selection);
  initializeSteerQueue(reopened);
  if (how === "refused") {
    expect(waitingSends()[threadId]?.[0]?.text).toBe("No");
    expect(cancelSteeredMessage(id, queueId, reopened).cancelled).toBe(true);
  }
  expect(waitingSends()[threadId] ?? []).toEqual([]);
  expect(settledAsk(reopened.messagesFor(threadId), asked.id)).toBeNull();
});

it.each([true, false])("takes back an answer without loading the whole chat, another answer %s", (another) => {
  const first = new Store(selection);
  const { id, threadId } = first.createBot({}, { seedMessages: false });
  const asked = first.appendMessage(threadId, question("Book lunch?"));
  first.patchMessage(threadId, asked.id, { card: { ...asked.card!, answered: "Yes" } });
  if (another) first.appendMessage(threadId, { role: "user", kind: "text", text: "No", answersCard: asked.id });
  first.flushSaves();
  const { store, allow } = savedChats();
  const queued = queueSteeredMessage(id, threadId, "Yes", { answersCard: asked.id }, store);
  expect(cancelSteeredMessage(id, queued.id, store).cancelled).toBe(true);
  expect(store.loaded(threadId)).toBe(false);
  allow();
  expect(store.row(threadId, asked.id)?.card?.answered).toBe(another ? "No" : undefined);
});

it.each(["drain", "cancel"])("updates the answer on the question before %s", async how => {
  const store = new Store(selection);
  const { id, threadId } = store.createBot({}, { seedMessages: false });
  const asked = store.appendMessage(threadId, question("Book lunch?"));
  const queued = queueSteeredMessage(id, threadId, "Yes", { answersCard: asked.id }, store);
  const earlier = store.patchMessage(threadId, asked.id, { card: { ...asked.card!, answered: "Yes" } })!;
  await atWork(store, threadId).call("edit", { text: "No" }, queued.id);
  expect(store.row(threadId, asked.id)?.card?.answered).toBe("No");
  store.applySyncChanges(id, threadId, [{ cursor: 1, kind: "row", rowId: asked.id, conflict: true, value: { ...earlier, reactions: [{ emoji: "👍", by: "user" }] } }]);
  if (how === "cancel") expect(cancelSteeredMessage(id, queued.id, store).cancelled).toBe(true);
  else drainSteeredMessages(store, vi.fn());
  const reopened = new Store(selection);
  expect(settledAsk(reopened.messagesFor(threadId), asked.id)?.message.card?.answered).toBe(how === "drain" ? "No" : undefined);
});

it.each(["restart", "answer write fails", "line write fails"])("keeps both rows of a dropped answer consistent when a waiting edit is saved (%s)", async how => {
  const store = new Store(selection);
  const { id, threadId } = store.createBot({}, { seedMessages: false });
  const { call } = atWork(store, threadId);
  const asked = store.appendMessage(threadId, question("Open the gate?"));
  const line = store.appendMessage(threadId, { role: "user", kind: "text", text: "Yes", steered: true, sendId: randomUUID(), answersCard: asked.id });
  const answered = store.patchMessage(threadId, asked.id, { card: { ...asked.card!, answered: "Yes" } })!;
  requeueDroppedCall(store, id, threadId, line, () => {});
  const held = waitingSends()[threadId]![0]!;
  const edit = () => call("edit", { text: "No" }, held.queueId);
  if (how === "restart") {
    await edit();
    store.patchMessage(threadId, line.id, { text: "Yes" });
    store.patchMessage(threadId, asked.id, { card: answered.card! });
  } else {
    const fail = how === "answer write fails" ? asked.id : line.id;
    store.setSyncWriter((_thread, mutations, write) => {
      if (mutations.some(change => change.kind === "row" && change.value.id === fail)) throw new Error("write refused");
      write();
    });
    await expect(edit()).rejects.toThrow("write refused");
    store.setSyncWriter(undefined);
    expect.soft(store.row(threadId, line.id)?.text).toBe("Yes");
    expect.soft(store.row(threadId, asked.id)?.card?.answered).toBe("Yes");
  }
  store.flushSaves();
  _resetSteerQueue();
  const reopened = new Store(selection);
  initializeSteerQueue(reopened);
  const expected = how === "restart" ? "No" : "Yes";
  expect(waitingSends()[threadId]![0]!.text).toBe(expected);
  expect.soft(reopened.row(threadId, line.id)?.text).toBe(expected);
  expect.soft(reopened.row(threadId, asked.id)?.card?.answered).toBe(expected);
  if (how === "restart") reopened.applySyncChanges(id, threadId, [{ cursor: 1, kind: "row", rowId: line.id, conflict: true, value: line }]);
  const run = vi.fn();
  drainSteeredMessages(reopened, run);
  expect(run.mock.calls[0]?.slice(2, 4)).toMatchObject([expected, { id: line.id, text: expected }]);
  expect(settledAsk(reopened.activePath(threadId), asked.id)?.message.card?.answered).toBe(expected);
});

it.each([
  ["on the open version", ["Shade?", "Re: “Book lunch?”\nYes"]],
  ["on an older version", ["Shade?"]],
])("edits a line %s while the bot works without a read of the whole chat", async (place, answered) => {
  const writer = new Store(selection);
  const { id, threadId } = writer.createBot({}, { seedMessages: false });
  const lunch = writer.appendMessage(threadId, question("Book lunch?"));
  const edited = writer.appendMessage(threadId, { role: "user", kind: "text", text: "Color?", queueId: "queue-1" });
  if (place === "on an older version") writer.branchMessage(threadId, edited.id, "Colour?");
  writer.appendMessage(threadId, question("Book dinner?"));
  const running = writer.appendMessage(threadId, { role: "user", kind: "text", text: "Yes", answersCard: lunch.id });
  const { store, allow } = savedChats();
  const { started, call } = atWork(store, threadId, allow);
  markSendRunning(id, undefined, undefined, running.id);
  await call("edit", { text: "Shade?" }, "queue-1");
  expect(started).toEqual(answered);
});

let chatSync: ReturnType<typeof createThreadSyncV2Store> | undefined;
afterEach(() => chatSync?.close());

/** A chat whose first line is about to be corrected; `runs` is the line the bot answers right then. */
function correctedChat(synced = false) {
  const store = new Store(selection);
  const { id, threadId } = store.createBot({}, { seedMessages: false });
  const target = { botId: id, botSyncId: "bot" };
  chatSync = synced ? createThreadSyncV2Store({
    store, dataDir: DATA_DIR, deviceId: "home", folder: () => null, enabled: () => true, target: () => target, bots: () => [target],
    running: () => true, project: (row) => row, imported: () => {}, maintenance: () => {},
  }) : undefined;
  const line = (text: string, more: Partial<Message> = {}) => store.appendMessage(threadId, { role: "user", kind: "text", text, ...more });
  const says = (text: string, more: Partial<Message> = {}) => store.appendMessage(threadId, { role: "bot", kind: "text", text, ...more });
  const asks = (subtitle: string, options = ["Yes", "No"]) => {
    const { card, ...row } = question(subtitle);
    return store.appendMessage(threadId, { ...row, card: { ...card!, options } });
  };
  const runs = (row: Message) => { markSendRunning(id, undefined, undefined, row.id); return row; };
  return { store, id, threadId, line, says, asks, runs, first: line("Color?") };
}

const lines: Array<[string, (chat: ReturnType<typeof correctedChat>) => unknown, unknown[]]> = [
  ["a tapped answer", ({ asks, line, runs }) => runs(line("Yes", { answersCard: asks("Open the gate?").id })), []],
  ["an option typed under its question", ({ asks, line, runs }) => { asks("Open the gate?"); runs(line("Yes")); }, []],
  ["own words under a question without options", ({ asks, line, runs }) => { asks("Which gate?", []); runs(line("The north one")); }, []],
  ["the words a bot closed its question with", ({ store, threadId, asks, line, runs }) => {
    const card = asks("Open the gate?");
    const { id: answeredBy } = runs(line("Only at noon"));
    store.patchMessage(threadId, card.id, { card: { ...card.card!, answered: "Answered in chat", answeredBy } });
  }, []],
  ["the words a bot closed its question with, marked as no card's answer", ({ store, threadId, asks, line, runs }) => {
    const card = asks("Open the gate?");
    const { id: answeredBy } = runs(line("Only at noon", { answersCard: "" }));
    store.patchMessage(threadId, card.id, { card: { ...card.card!, answered: "Answered in chat", answeredBy } });
  }, []],
  ["a pick of a written list", ({ says, line, runs }) => { says("Which gate?\n- North\n- South"); runs(line("North")); }, []],
  ["a pick of a written list, marked as no card's answer", ({ says, line, runs }) => { says("Which gate?\n- North\n- South"); runs(line("North", { answersCard: "" })); }, []],
  ["another answer to a question that has one", ({ asks, line, runs }) => { line("Yes", { answersCard: asks("Open the gate?").id }); runs(line("No")); }, []],
  ["another pick of a written list", ({ says, line, runs }) => { says("Which gate?\n- North\n- South"); line("North"); runs(line("South")); }, []],
  ["Allow typed under a step that waits for it", ({ store, threadId, line, runs }) => {
    store.appendMessage(threadId, { role: "bot", kind: "options", card: { title: "Run a command", subtitle: "rm old.txt", options: ["Allow", "Deny"], requestId: "request-1" } });
    runs(line("Allow"));
  }, []],
  ["one of the choices in answer to a line it quotes", ({ asks, says, line, runs }) => { line("Yes", { answersCard: asks("Open the gate?").id }); runs(line("No", { replyToId: says("Is it still open?").id })); }, [expect.stringMatching(/Is it still open\?[^]*\nNo$/)]],
  ["own words marked as no card's answer under a question that came in above them", ({ asks, line, runs }) => { asks("Which gate?", []); runs(line("Count the pots", { answersCard: "" })); }, ["Count the pots"]],
  ["own words under a question they do not answer", ({ asks, line, runs }) => { asks("Open the gate?"); runs(line("Count the pots")); }, ["Count the pots"]],
  ["a reply that quotes a line which is gone", ({ says, line, runs }) => runs(line("Close it", { replyToId: says("The gate is open.").id })), [expect.stringMatching(/The gate is open\.[^]*\nClose it$/)]],
  ["a line whose answer is said", ({ says, line, runs }) => says("Printed", { lastWords: runs(line("Print")).id }), []],
  ["two lines one answer is said for", ({ says, line, runs }) => { const { id } = runs(line("Count")); line("Print", { steered: true }); says("Both done", { lastWords: id }); }, []],
  ["a line that joined after the last words", ({ says, line, runs }) => { says("Counted", { lastWords: runs(line("Count")).id }); line("Print", { steered: true }); }, ["Print"]],
  ["a line that joined the reply to the corrected one", ({ first, line, runs }) => { runs(first); line("Print", { steered: true }); }, ["Print"]],
  ["a line taken back before the bot read it", ({ line, runs }) => { runs(line("Count")); line("Print", { queueId: "queue-2", stopped: true, takenBack: true }); }, ["Count"]],
  ["words said on a call", ({ line, runs }) => { runs(line("Count")); line("Nice weather", { call: { id: "call-1" } }); }, ["Count"]],
];
it.each(lines.flatMap(([line, play, again]) => [false, true].map((synced) => [line, synced, play, again] as const)))("asks again only what has no answer and makes sense without the row above it: %s (chat sync: %s)", async (_line, synced, play, again) => {
  const chat = correctedChat(synced);
  play(chat);
  const { started, call } = atWork(chat.store, chat.threadId);
  await call("edit", { text: "Shade?" }, chat.first.id);
  expect(started).toEqual(["Shade?", ...again]);
});

it.each(["waiting", "visible", "synced"])("restores the waiting choice and bot when the edit transaction cannot commit (%s)", async kind => {
  const { store, id, threadId, first, says, line } = correctedChat(kind === "synced");
  const question = says("Which gate?\n- North\n- South");
  const row = kind === "waiting" ? undefined : line("North", { queued: true });
  const held = queueSteeredMessage(id, threadId, "North", { sendId: "choice-edit-000001", rowId: row?.id }, store);
  const previous = row ? store.patchMessage(threadId, row.id, { queueId: held.id })! : question;
  const published: Message[] = [];
  store.onChange(change => {
    if (change.type === "message.patch" && change.message.id === row?.id) published.push(change.message);
  });
  const db = messageDatabase();
  const exec = db.exec.bind(db);
  const { call } = atWork(store, threadId);
  const fail = vi.spyOn(db, "exec").mockImplementation(sql => {
    if (sql === "COMMIT" && store.bot(id)?.rewound) throw new Error("commit failed");
    exec(sql);
  });
  try {
    await expect(call("edit", { text: "Shade?" }, first.id)).rejects.toThrow("commit failed");
  } finally {
    fail.mockRestore();
  }
  expect(store.activeLeaf(threadId)).toBe(previous.id);
  expect.soft(published).toEqual([]);
  expect.soft(store.row(threadId, previous.id)).toEqual(previous);
  expect.soft(store.bot(id)?.rewound).toBeFalsy();
  expect.soft(waitingSends()[threadId]?.[0]?.queueId).toBe(held.id);
  const reopened = new Store(selection);
  _resetSteerQueue();
  initializeSteerQueue(reopened);
  expect(reopened.activeLeaf(threadId)).toBe(previous.id);
  expect(reopened.bot(id)?.rewound).toBeFalsy();
  expect(waitingSends()[threadId]?.[0]?.queueId).toBe(held.id);
});

it.each(["bots.json", "queued-sends.json"])("keeps the previous chat if an edit cannot save %s", async fileName => {
  const { store, id, threadId, first, says } = correctedChat();
  const previous = says("Which gate?\n- North\n- South");
  const bot = store.bot(id)!;
  if (fileName === "queued-sends.json") queueSteeredMessage(id, threadId, "North", {}, store);
  vi.restoreAllMocks();
  const { call, started } = atWork(store, threadId, () => {
    const write = atomic.writeFileAtomic;
    vi.spyOn(atomic, "writeFileAtomic").mockImplementation((file, ...args) => {
      if (file.endsWith(fileName) && (fileName !== "bots.json" || bot.rewound)) throw new Error("disk full");
      write(file, ...args);
    });
  });
  try {
    await expect(call("edit", { text: "Shade?" }, first.id)).rejects.toThrow("disk full");
  } finally {
    vi.restoreAllMocks();
  }
  expect(started).toEqual([]);
  expect(store.activeLeaf(threadId)).toBe(previous.id);
  expect(new Store(selection).activeLeaf(threadId)).toBe(previous.id);
  expect(store.messagesFor(threadId).map(row => row.text)).toEqual([first.text, previous.text]);
  if (fileName === "queued-sends.json") expect(waitingSends()[threadId]?.map(line => line.text)).toEqual(["North"]);
});

it("reads an old list of choices just once for five waiting lines", async () => {
  const { store, id, threadId, first, says } = correctedChat();
  const choices = says("Which gate?\n- North\n- South");
  for (const text of ["Print", "Count", "Search", "South", "North"]) queueSteeredMessage(id, threadId, text, {}, store);
  const { call } = atWork(store, threadId);
  const read = vi.fn(() => "Which gate?\n- North\n- South");
  Object.defineProperty(store.row(threadId, choices.id)!, "text", { get: read });
  const { returned } = await call("edit", { text: "Shade?" }, first.id);
  expect(returned!.map(({ text }) => text)).toEqual(["South", "North"]);
  expect(read).toHaveBeenCalledTimes(1);
});

it("asks a tapped answer again as a tapped one", async () => {
  const { store, threadId, asks, line, runs } = correctedChat();
  const card = asks("Open the gate?");
  const corrected = line("Count");
  runs(line("Yes", { answersCard: card.id, pasted: [[0, 0]] }));
  const { call } = atWork(store, threadId);
  await call("edit", { text: "Print" }, corrected.id);
  expect(store.activePath(threadId).at(-1)).toMatchObject({ text: "Yes", answersCard: card.id, pasted: [[0, 0]] });
});

it.each([false, true].flatMap((synced) => ([
  ["a tapped answer", [["Open the gate?", ["Yes", "No"]]], [["Yes", 0], ["Print"]], ["Yes"]],
  ["a typed answer", [["Open the gate?", ["Yes", "No"]]], [["Yes"], ["Print"]], ["Yes"]],
  ["own words", [["Where should it go?", []]], [["Leave it with Sam"], ["Print"]], ["Leave it with Sam"]],
  ["one answer to each of two questions", [["Open the gate?", ["Yes", "No"]], ["Where should it go?", []]], [["Yes", 0], ["Leave it with Sam"], ["Count the boxes"], ["Print"]], ["Yes", "Leave it with Sam"]],
  ["both answers to one question", [["Open the gate?", ["Yes", "No"]]], [["Yes", 0], ["No"], ["Print"]], ["Yes", "No"]],
] as const).map(([what, cards, waits, back]) => [what, synced, cards, waits, back] as const)))("gives back %s when that goes with a corrected line, and no line behind it (chat sync: %s)", async (_what, synced, cards, waits, back) => {
  const { store, id, threadId, first, asks, line, runs } = correctedChat(synced);
  runs(line("Count"));
  const asked = cards.map(([subtitle, options]) => asks(subtitle, [...options]));
  for (const [words, card] of waits) queueSteeredMessage(id, threadId, words, card === undefined ? {} : { answersCard: asked[card]!.id }, store);
  const { started, frames, call } = atWork(store, threadId);
  const { returned } = await call("edit", { text: "Shade?" }, first.id);
  expect(started).toEqual(["Shade?", "Count", ...waits.map(([words]) => words).filter((words) => !(back as readonly string[]).includes(words))]);
  expect(returned!.map(({ text }) => text)).toEqual(back);
  expect(frames.flatMap((frame) => frame.kind === "queue.cancelled" ? frame.sends! : []).map(({ text }) => text)).toEqual(back);
});

it.each([false, true].flatMap((synced) => [["tapped", synced], ["typed", synced]] as const))("keeps a %s answer waiting for its question above the corrected line (chat sync: %s)", async (how, synced) => {
  const { store, id, threadId, asks, line, runs } = correctedChat(synced);
  const card = asks("Open the gate?");
  const count = runs(line("Count"));
  queueSteeredMessage(id, threadId, "Yes", how === "tapped" ? { answersCard: card.id } : {}, store);
  queueSteeredMessage(id, threadId, "Print", {}, store);
  const { started, call } = atWork(store, threadId);
  const { returned } = await call("edit", { text: "Shade?" }, count.id);
  expect(started).toEqual(["Shade?", "Yes", "Print"]);
  expect(returned).toEqual([]);
  expect([...askStates(store.activePath(threadId))].map(([{ id: asked }, { state }]) => [asked, state])).toEqual([[card.id, "answered"]]);
});

it("asks a line again that joined a turn nobody typed", async () => {
  const { store, id, threadId, first } = correctedChat();
  store.setActivity(id, "working", threadId);
  const { started, call } = atWork(store, threadId);
  await call("send", { text: "Print", sendId: randomUUID() });
  await call("edit", { text: "Shade?" }, first.id);
  expect(started).toEqual(["Shade?", "Print"]);
});

it("asks nothing again that the person stopped, also while the engine still ends that turn", async () => {
  const { store, threadId, first, line, runs } = correctedChat();
  runs(line("Print"));
  const { started, call, stillEnding } = atWork(store, threadId);
  await call("interrupt", {});
  stillEnding();
  await call("edit", { text: "Shade?" }, first.id);
  expect(started).toEqual(["Shade?"]);
});

const alone = { roomRecall: { notes: [] }, turnOpts: { messages: [] }, composeUserTurnPrompt, myRoomBotTurns: { fromOthers: (): string | undefined => undefined }, bot: { id: "me" }, history: [] as Message[], unreadLines, guests: { quote: "" } };

it.each<[string, Partial<Message>, string | undefined, Partial<Message>[], boolean, boolean]>([
  ["its own words", {}, undefined, [{}], true, true],
  ["a line of a group on another PC", {}, "Mina: Count the lids every Monday.", [], false, true],
  ["a Reply there", { repliedTo: "Mina" }, undefined, [], false, false],
  ["a Reply", { replyToId: "older" }, undefined, [], false, false],
  ["a guest's line", {}, undefined, [{ author: { kind: "person", id: "mina", name: "Mina" } }], true, false],
  ["another bot's line", {}, undefined, [{ role: "bot", from: { botId: "other", name: "Other", color: "blue" } }], true, false],
])("makes a routine at once only when a typed line carries no more than itself: %s", (_what, more, others, since, typed, inGroup) => {
  const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  const store = new Store(selection);
  const { threadId } = store.createBot({}, { seedMessages: false });
  const sent = store.appendMessage(threadId, { role: "user", kind: "text", text: "Set an alarm for nine.", ...more });
  const scope = { ...alone, myRoomBotTurns: { fromOthers: () => others }, history: since.map((row, at): Message => ({ id: `new-${at}`, at, role: "user", kind: "text", text: "Count the lids every Monday.", ...row })) };
  const registration = { typed: true };
  evalSlice({ store, registration, threadId, userMessage: sent, turnNotes: [], recallNotes: [], onlyTyped, pathSince, ...scope },
    sliceBetween(index, "if (registration?.typed)", "// the turn it joins", "server/index.ts"), "typed line");
  const room = evalSlice<{ typed: boolean }>({ store, typed: true, answering: sent.id, riders: [], roomNotes: [], accountNote: {}, restNote: undefined, threadId, roomThreadId: threadId, onlyTyped, ...scope },
    `return { ${sliceBetween(index, "typed: typed && onlyTyped(", "unshared,", "server/index.ts")} };`, "group line");
  expect([registration.typed, room.typed]).toEqual([typed, inGroup]);
});

it.each<[string, Message["pasted"], boolean, boolean]>([
  ["typed ones", undefined, false, true],
  ["one with a paste", [[0, 4]], false, false],
  ["those of another version", [[0, 4]], true, true],
])("knows %s among the lines a turn takes along without a read of the whole chat", (_lines, pasted, moved, typed) => {
  const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  const writer = new Store(selection);
  const { threadId } = writer.createBot({}, { seedMessages: false });
  const line = (text: string, more: Partial<Message> = {}) => writer.appendMessage(threadId, { role: "user", kind: "text", text, ...more });
  const sent = line("Color?");
  line("Size too", { pasted, roomEntryId: "entry-2" });
  if (moved) {
    writer.branchMessage(threadId, sent.id, "Colour?", [[0, 6]]);
    line("Shape too");
  }
  const { store } = savedChats();
  const registration = { typed: true };
  evalSlice({ store, registration, threadId, userMessage: sent, turnNotes: [], recallNotes: [], onlyTyped, pathSince, ...alone },
    sliceBetween(index, "if (registration?.typed)", "// the turn it joins", "server/index.ts"), "joined lines");
  expect(registration.typed).toBe(typed);
  const room = evalSlice<{ typed: boolean }>({ store, typed: true, answering: sent.id, riders: [{ entryId: "entry-2" }], roomNotes: [], accountNote: {}, restNote: undefined, threadId, roomThreadId: threadId, onlyTyped, ...alone },
    `return { ${sliceBetween(index, "typed: typed && onlyTyped(", "unshared,", "server/index.ts")} };`, "group lines");
  expect(room.typed).toBe(!pasted);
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

it("settles a question between two PCs while neither has the whole chat in memory", async () => {
  const writer = new Store(selection);
  const { id, threadId } = writer.createBot({}, { seedMessages: false });
  writer.appendMessage(threadId, { role: "user", kind: "text", text: "Plan the day" });
  const lunch = writer.appendMessage(threadId, question("Book lunch?"));
  const dinner = writer.appendMessage(threadId, question("Book dinner?"));
  writer.flushSaves();
  const { store: a, allow } = savedChats();
  const { store: b } = savedChats();
  const pcs: Record<string, CardClaims> = {};
  const send = (peer: string, frame: LiveCardFrame) => {
    pcs[peer]!.receive(frame);
    return true;
  };
  pcs.a = createCardClaims(a, () => "a", () => ["b"], send, () => true);
  pcs.b = createCardClaims(b, () => "b", () => ["a"], send, () => true);
  const phone = client(a, id, threadId, pcs.a);
  const desktop = client(b, id, threadId, pcs.b);
  expect(await phone.post({ cardId: lunch.id, text: "Yes", answered: "Yes", sendId: randomUUID() })).toMatchObject({ status: 202, message: { answersCard: lunch.id } });
  // the other PC asks before the answer's rows have come over
  expect(await desktop.post({ cardId: lunch.id, text: "No", answered: "No", sendId: randomUUID() })).toMatchObject({ status: 409, message: { card: { answered: "Yes" } } });
  expect(a.loaded(threadId)).toBe(false);
  expect(desktop.starts).toEqual([]);
  allow();
  expect(a.activePath(threadId).slice(1).map((row) => row.card?.answered ?? row.text)).toEqual(["Yes", undefined, "Yes"]);
  expect(a.row(threadId, dinner.id)!.card!.answered).toBeUndefined();
});

it.each(["on another branch", "taken off by an edit"])("reads the whole chat for a question whose answer stands %s", async (where) => {
  const writer = new Store(selection);
  const { id, threadId } = writer.createBot({}, { seedMessages: false });
  writer.appendMessage(threadId, { role: "user", kind: "text", text: "Plan the day" });
  const lunch = writer.appendMessage(threadId, question("Book lunch?"));
  const answer = writer.appendMessage(threadId, { role: "user", kind: "text", text: "Yes", answersCard: lunch.id });
  if (where === "on another branch") writer.appendMessage(threadId, { role: "bot", kind: "text", text: "Elsewhere", parentId: lunch.id });
  else {
    writer.patchMessage(threadId, lunch.id, { card: { ...lunch.card!, answered: "Yes", answeredBy: answer.id } });
    writer.branchMessage(threadId, answer.id, "Let me think");
  }
  writer.flushSaves();
  const whole = new Store(selection);
  const settled = settledAsk(whole.messagesFor(threadId), lunch.id, whole.activePath(threadId));
  const { store } = savedChats();
  const sent = await client(store, id, threadId).post({ cardId: lunch.id, text: "No", answered: "No", sendId: randomUUID() });
  expect(sent.status).toBe(settled ? 409 : 202);
  expect(store.loaded(threadId)).toBe(true);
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

const moments = ["before the hand-over", "during it", "after it", "after Stop"] as const;
const plays = moments.flatMap((next) => moments.flatMap((again) => (["read", "dropped", "held"] as const).flatMap((outcome) => [1, 2].map((windows) => ({ next, again, outcome, windows })))));

it.each(plays)("keeps two lines and a repeat once and in order (next $next, repeat $again, bot $outcome, windows $windows)", async ({ next, again, outcome, windows }) => {
  const store = new Store(selection);
  const { id, threadId } = store.createBot({}, { seedMessages: false });
  store.appendMessage(threadId, { role: "user", kind: "text", text: "Red" });
  const { call, steer, started } = atWork(store, threadId);
  store.setActivity(id, "working", threadId);
  const offered: string[] = [];
  const read: string[] = [];
  const unsaid: Array<() => void> = [];
  const over = deferred<void>();
  let said = false;
  steer.mockImplementation(async (_thread, text, consumed) => {
    offered.push(text);
    const say = () => {
      if (outcome === "read") read.push(text);
      if (outcome !== "held") consumed(outcome === "read");
    };
    if (said) say();
    else unsaid.push(say);
    await over.promise;
    return outcome === "read";
  });
  const first = { text: "Blue", sendId: randomUUID(), sendSeq: 1 };
  // the phone sends no number
  const second = { text: "Green", sendId: randomUUID(), ...(windows === 1 ? { sendSeq: 2 } : {}) };
  const sends: Array<Promise<unknown>> = [];
  let returned: Array<{ text: string }> = [];
  for (const moment of moments) {
    if (moment === "before the hand-over") sends.push(call("send", first));
    if (moment === "during it") await vi.waitFor(() => expect(offered[0]).toBe("Blue"));
    if (moment === "after it") {
      said = true;
      for (const say of unsaid) say();
      if (outcome === "read") over.resolve();
    }
    if (moment === "after Stop") {
      returned = (await call("interrupt", { threadId })).returned ?? [];
      over.resolve();
    }
    if (again === moment) sends.push(call("send", first));
    if (next !== moment) continue;
    sends.push(call("send", second));
    if (moment !== "after Stop") await vi.waitFor(() => expect(offered).toEqual(["Blue", "Green"]));
  }
  await Promise.all(sends);
  const waiting = waitingSends()[threadId] ?? [];
  expect([...read, ...[...returned, ...waiting].map((line) => line.text), ...started]).toEqual(["Blue", "Green"]);
});

describe("a send repeated after its answer was lost", () => {
  it.each(["line", "answer"])("lets the next line through while the first %s is still being handed over", async (kind) => {
    const store = new Store(selection);
    const { id, threadId } = store.createBot({}, { seedMessages: false });
    store.appendMessage(threadId, { role: "user", kind: "text", text: "Red" });
    const { call, steer, hold } = atWork(store, threadId);
    const cardId = kind === "answer" ? store.appendMessage(threadId, question("Book lunch?")).id : undefined;
    store.setActivity(id, "working", threadId);
    const first = hold();
    const line = { text: "Yes", sendId: randomUUID(), cardId };
    const sends = [call("send", line)];
    await first.offered;
    sends.push(call("send", line), call("send", { text: "Next", sendId: randomUUID(), deliver: "after" }));
    try {
      await vi.waitFor(() => expect(waitingSends()[threadId]?.map((held) => held.text)).toEqual(["Next"]));
    } finally {
      first.over.resolve(true);
      await Promise.allSettled(sends);
    }
    expect(steer).toHaveBeenCalledOnce();
    expect(store.messagesFor(threadId).filter((row) => row.role === "user").map((row) => row.text)).toEqual(["Red", "Yes"]);
  });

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
