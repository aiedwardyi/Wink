// A line the bot took stays the bot's after a restart or another device's synced copy: the server's modules load fresh, as in a new process.
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";

import type { QuickResult } from "./side-chat.ts";
import type { Message } from "./store.ts";

const ORDER = "merge both";
const STATEMENT = "the header should be blue";
const HANDOFF = "what changed in the last commit?";
const QUESTION = "what port is in the server config?";
const selection = { instanceId: "claude", model: "opus", effort: "max" as const };
// what the release before takenBy saved on a line the bot took: the bot's own reaction
const OLD_MARKS = ["👍", "🫡", "🔥"];

let close: Array<() => void> = [];
afterEach(() => {
  for (const shut of close) shut();
  close = [];
});

// One server lifetime: every module this path keeps state in is loaded anew, over the same data folder.
async function boot() {
  vi.resetModules();
  const [{ createBotChatRoutes }, { Store }, queue, { foldPeerQueuedSends }, { recoverQuickAsks }, { SendSequencer }, { closeMessageDb }, { claimLogIdle }] = await Promise.all([
    import("./bot-chat-routes.ts"),
    import("./store.ts"),
    import("./steer-queue.ts"),
    import("./peer-user-reply.ts"),
    import("./quick-ask.ts"),
    import("./send-idempotency.ts"),
    import("./message-db.ts"),
    import("./claim-check.ts"),
  ]);
  const store = new Store(() => selection);
  queue.initializeSteerQueue(store);
  const inputs: Array<{ text: string; earlier?: string[] }> = [];
  const dispatched: Array<{ threadId: string; prompt: string; id?: string; folded: string[] }> = [];
  const steer = vi.fn(async (threadId: string, _text: string, consumed?: (taken: boolean) => void) => {
    if (!store.bots.some((bot) => bot.busy && bot.activeThreadId === threadId)) return false;
    consumed?.(true);
    return true;
  });
  const adapter = { capabilities: { queueing: true, steerConsumed: true }, steer, interruptTurn: vi.fn(async () => {}) };
  const instance = { instanceId: "claude", driverKind: "claudeAgent", adapter, generateText: vi.fn(async () => "") };
  const ask = vi.fn(async (_bot: unknown, _threadId: string, input: { text: string; earlier?: string[] }): Promise<QuickResult> => {
    inputs.push(input);
    return input.text === HANDOFF ? { route: "handoff", ms: 1 } : { route: "answer", text: "Port 8787.", ms: 1 };
  });
  const noop = () => {};
  const routes = createBotChatRoutes({
    cfg: {}, threadSyncGate: { enabled: false }, store, registry: new Map([["claude", instance]]),
    wireBot: () => ({}), wireTask: () => ({}),
    sendSequencer: new SendSequencer(), startTurn: vi.fn(async () => ({})), noteTalked: noop, pullSyncedThread: noop, resolveReplyTarget: () => undefined,
    ensureChatLatency: noop, markChatLatency: noop, broadcast: noop, clearUnattended: noop, resumePaneWakes: noop,
    botHasActiveTurn: (id: string) => Boolean(store.bot(id)?.busy), paneNoteTurnThreads: new Set(), busyResumeThreads: new Set(), drainQueuedSends: noop,
    routines: { activeRunForBot: () => null }, taskResumes: { forgetThread: noop }, closeOpenApprovals: noop,
    turnStartClaims: new Map(), dispatchedAt: () => undefined,
    bumpTurnEpoch: () => 1, markThreadInterrupted: noop, flushInterruptedTask: noop, releaseInterruptedBot: noop,
    quick: { ask, accountReady: () => true, usage: { start: vi.fn(), settle: vi.fn() } },
  } as unknown as Parameters<typeof createBotChatRoutes>[0]);
  async function send(botId: string, body: object) {
    const out = { status: 0, data: {} as Record<string, unknown> };
    const res = { writeHead: (code: number) => { out.status = code; }, end: (raw: string) => { out.data = JSON.parse(raw); } } as unknown as ServerResponse;
    await routes.send(Readable.from([JSON.stringify(body)]) as IncomingMessage, res, ["", botId] as RegExpMatchArray);
    return out;
  }
  // the bot's next queued turn starts and folds what may join it
  const drain = () => queue.drainSteeredMessages(store, (botId: string, threadId: string, prompt: string, userMessage: Message | null) => {
    const folded = foldPeerQueuedSends(store, botId, threadId, queue.queueMark(), true);
    dispatched.push({ threadId, prompt, id: userMessage?.id, folded });
    store.setActivity(botId, "working", threadId);
  });
  const row = (threadId: string, text: string) => store.activePath(threadId).find((message) => message.role === "user" && message.text === text);
  let open = true;
  const shut = () => {
    if (!open) return;
    open = false;
    store.flushSaves();
    closeMessageDb();
  };
  close.push(shut);
  // the process ends: every row and queued send is on disk
  async function end() {
    await new Promise((resolve) => setImmediate(resolve));
    await claimLogIdle();
    shut();
  }
  return { store, queue, send, drain, row, ask, inputs, dispatched, steer, end, recoverQuickAsks };
}

type Life = Awaited<ReturnType<typeof boot>>;
const settle = (life: Life, threadId: string, text: string, state: "handoff" | "answer") =>
  vi.waitFor(() => (state === "handoff" ? expect(life.row(threadId, text)?.quick?.state).toBe("handoff") : expect(life.store.activePath(threadId).findLast((m) => m.quick?.state === "answer")).toBeTruthy()));

it("stops every pending question even if marking the first one fails", async () => {
  const before = await boot();
  const { cancelQuickAsks } = await import("./quick-ask.ts");
  const { id, threadId } = before.store.createBot({ name: "restart-stop" }, { seedMessages: false });
  const asks = [QUESTION, HANDOFF].map(text => before.store.appendMessage(threadId, { role: "user", kind: "text", text, quick: { state: "asked" } }));
  const patch = vi.spyOn(before.store, "patchMessage").mockImplementationOnce(() => { throw new Error("disk full"); });
  expect(() => cancelQuickAsks(before.store, id, [threadId])).toThrow("disk full");
  expect.soft(patch).toHaveBeenCalledTimes(2);
  await before.end();
  const after = await boot();
  await after.recoverQuickAsks(after.store, Promise.resolve(asks.map(({ id, at }) => ({ id, at, threadId }))));
  expect(after.queue.waitingSends()[threadId]).toBeUndefined();
});

it("keeps a dropped line whose app closed between saving it to wait and marking its row", async () => {
  const before = await boot();
  const bot = before.store.createBot({ name: "restart-dropped" }, { seedMessages: false });
  const row = before.store.appendMessage(bot.threadId, { role: "user", kind: "text", text: STATEMENT, sendId: "send-restart-dropped-01", steered: true });
  before.queue.queueSteeredMessage(bot.id, bot.threadId, STATEMENT, { sendId: row.sendId, rowId: row.id });
  await before.end();

  const after = await boot();
  after.drain();
  expect(after.dispatched).toEqual([expect.objectContaining({ prompt: STATEMENT, id: row.id })]);
  expect(after.store.messagesFor(bot.threadId).filter((message) => message.text === STATEMENT)).toHaveLength(1);
  await after.end();

  const again = await boot();
  again.drain();
  expect(again.dispatched).toEqual([]);
});

it("queues a question cut off by a restart for the AI it was sent to, not to one picked since", async () => {
  const before = await boot();
  const bot = before.store.createBot({ name: "restart-pick" }, { seedMessages: false });
  before.store.setActivity(bot.id, "working", bot.threadId);
  before.ask.mockImplementationOnce(() => new Promise<QuickResult>(() => {}));
  expect((await before.send(bot.id, { text: QUESTION })).data.quick).toBe(true);
  before.store.patchBot(bot.id, { modelSelection: { instanceId: "codex", model: "gpt" } });
  const { id, at } = before.row(bot.threadId, QUESTION)!;
  await before.end();

  const after = await boot();
  await after.recoverQuickAsks(after.store, Promise.resolve([{ id, at, threadId: bot.threadId }]));
  expect(after.queue.waitingSends()[bot.threadId]).toEqual([expect.objectContaining({ text: QUESTION, turnModel: selection })]);
});

const CASES = [
  ["a statement and a question the helper handed off, taken by the bot in its chat", "direct"],
  ["the bot's own reply after the lines it took", "reply"],
  ["a handed-off question folded into the first turn after the restart", "fold"],
  ["a handed-off question still queued, dispatched later as its own turn", "waiting"],
] as const;

it.each([
  ...CASES.map(([label, kind]) => [label, kind, false] as const),
  ...CASES.map(([label, kind]) => [`${label}, in a store saved by the release that marked them with a reaction`, kind, true] as const),
])("answers once after a restart: %s", async (_label, kind, upgraded) => {
  const before = await boot();
  const bot = before.store.createBot({ name: `restart-${kind}` }, { seedMessages: false });
  const threadId = bot.threadId;
  before.store.appendMessage(threadId, { role: "user", kind: "text", text: "build the settings page" });
  const direct = kind === "direct" || kind === "reply";
  before.store.setActivity(bot.id, "working", direct ? threadId : `room-${kind}`);
  if (direct) expect((await before.send(bot.id, { text: STATEMENT })).data.steered).toBe(true);
  else expect((await before.send(bot.id, { text: ORDER })).data.quick).toBe(true);
  expect((await before.send(bot.id, { text: HANDOFF })).data.quick).toBe(true);
  await settle(before, threadId, HANDOFF, "handoff");
  if (direct) expect(before.row(threadId, HANDOFF)).toMatchObject({ steered: true });
  if (kind === "reply") before.store.appendMessage(threadId, { role: "bot", kind: "text", text: "The parser changed." });
  if (kind === "waiting") expect((await before.send(bot.id, { text: "save the summary", deliver: "after" })).data.queued).toBe(true);
  const owned = before.store.activePath(threadId).filter((m) => m.takenBy === bot.id);
  expect(owned).toHaveLength(2);
  const oldMarks = upgraded ? owned.map((_m, at) => ({ emoji: OLD_MARKS[at]!, by: bot.id })) : [];
  if (upgraded) owned.forEach((m, at) => {
    before.store.patchRow(threadId, m.id, { takenBy: undefined });
    before.store.toggleReaction(threadId, m.id, oldMarks[at]!.emoji, bot.id);
  });
  await before.end();

  const after = await boot();
  const back = after.store.bot(bot.id)!;
  expect(back.busy).toBe(false);
  after.drain();
  await after.recoverQuickAsks(after.store, Promise.resolve([]));
  after.drain();
  // a new turn makes the bot busy again with no reply of its own in this chat yet
  if (direct) after.store.setActivity(bot.id, "working", "next-room");
  else expect(after.dispatched.filter((turn) => turn.threadId === threadId).map((turn) => [turn.prompt, turn.folded])).toEqual([[ORDER, kind === "fold" ? [HANDOFF] : []]]);
  const taken = after.row(threadId, HANDOFF)!;
  expect(taken).toBeDefined();
  expect(taken.takenBy).toBe(upgraded ? undefined : bot.id);
  expect(taken.reactions ?? []).toEqual(upgraded ? [oldMarks[1]] : []);

  expect((await after.send(bot.id, { text: QUESTION })).data.quick).toBe(true);
  await settle(after, threadId, QUESTION, "answer");
  expect(after.inputs).toHaveLength(1);
  expect(after.inputs[0]).toMatchObject({ text: QUESTION });
  // the fast reply covers no line the bot took before the restart
  expect(after.inputs[0]!.earlier ?? []).toEqual([]);
  const answer = after.store.activePath(threadId).findLast((m) => m.quick?.state === "answer")!;
  expect(answer.quick?.covers ?? []).toEqual([]);
  if (kind === "waiting") {
    after.store.setActivity(bot.id, "idle");
    after.drain();
    const later = after.dispatched.filter((turn) => turn.threadId === threadId);
    expect(later.map((turn) => turn.prompt)).toEqual([ORDER, HANDOFF]);
    expect(later[1]!.id).toBe(taken.id);
  }
  expect(after.store.activePath(threadId).flatMap((m) => m.reactions ?? [])).toEqual(oldMarks);
  await after.end();
});

it.each(["v1", "v2"] as const)("answers a handed-off question once after chat sync %s brings in another device's copy", async (sync) => {
  const life = await boot();
  const bot = life.store.createBot({ name: `sync-${sync}` }, { seedMessages: false });
  const threadId = bot.threadId;
  const first = life.store.appendMessage(threadId, { role: "user", kind: "text", text: "build the settings page" });
  life.store.setActivity(bot.id, "working", `room-${sync}`);
  expect((await life.send(bot.id, { text: ORDER })).data.quick).toBe(true);
  expect((await life.send(bot.id, { text: HANDOFF })).data.quick).toBe(true);
  await settle(life, threadId, HANDOFF, "handoff");
  expect((await life.send(bot.id, { text: "save the summary", deliver: "after" })).data.queued).toBe(true);
  const handed = life.row(threadId, HANDOFF)!;
  expect(handed.takenBy).toBe(bot.id);
  // what another device holds: no copy carries who took a line
  const copies = life.store.messagesFor(threadId).map(({ takenBy: _takenBy, ...row }) => row);
  const liked = (row: Message): Message => ({ ...row, reactions: [...(row.reactions ?? []), { emoji: "👍", by: "user" }] });
  const likedId = sync === "v1" ? first.id : handed.id;
  if (sync === "v1") {
    const task = life.store.taskByThread(bot.id, threadId)!;
    life.store.adoptSyncedTask(bot.id, task, copies.map((row) => row.id === likedId ? liked(row) : row), life.store.activeLeaf(threadId));
  } else {
    life.store.applySyncChanges(bot.id, threadId, [{ cursor: 1, kind: "row", rowId: likedId, value: liked(copies.find((row) => row.id === likedId)!), conflict: false }]);
  }
  expect(life.store.row(threadId, likedId)?.reactions).toEqual([{ emoji: "👍", by: "user" }]);

  expect((await life.send(bot.id, { text: QUESTION })).data.quick).toBe(true);
  await settle(life, threadId, QUESTION, "answer");
  const asked = life.inputs.find((input) => input.text === QUESTION)!;
  expect(asked.earlier ?? []).toEqual([]);
  const answer = life.store.activePath(threadId).findLast((m) => m.quick?.state === "answer")!;
  expect(answer.quick?.covers ?? []).toEqual([]);
  for (let turn = 0; turn < 2; turn++) {
    life.store.setActivity(bot.id, "idle");
    life.drain();
  }
  const turns = life.dispatched.filter((turn) => turn.threadId === threadId);
  expect(turns.map((turn) => turn.prompt)).toEqual([ORDER, HANDOFF]);
  expect(turns[1]!.id).toBe(handed.id);
  expect(life.row(threadId, HANDOFF)?.takenBy).toBe(bot.id);
  await life.end();
});
