import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";

import { askStates } from "../shared/open-question.ts";
import { createBotChatRoutes } from "./bot-chat-routes.ts";
import { planCompaction } from "./context-compaction.ts";
import { SendSequencer } from "./send-idempotency.ts";
import { cancelSteeredMessage, drainSteeredMessages, foldQueuedSends, initializeSteerQueue, queueMark, _resetSteerQueue } from "./steer-queue.ts";
import { Store } from "./store.ts";

afterEach(() => { _resetSteerQueue(); });

function harness(opts: { activeTurn?: boolean; cold?: boolean } = {}) {
  let store = new Store(() => ({ instanceId: "claude", model: "opus", effort: "max" as const }));
  const bot = store.createBot({}, { seedMessages: false });
  const card = store.appendMessage(bot.threadId, { role: "bot", kind: "options", card: { title: "Q", subtitle: "Dinner?", options: ["Can't tonight", "Sure"], askUser: true, staysOpen: true } });
  if (opts.cold) {
    store.flushSaves();
    store = new Store(() => ({ instanceId: "claude", model: "opus", effort: "max" as const }));
  }
  const steer = vi.fn(async () => true);
  const startTurn = vi.fn(async (..._args: unknown[]) => ({}));
  const noop = () => {};
  const routes = createBotChatRoutes({
    cfg: {}, threadSyncGate: { enabled: false }, store, registry: new Map([["claude", { adapter: { capabilities: { queueing: true }, steer, interruptTurn: async () => {} } }]]),
    wireBot: () => ({}), wireTask: () => ({}), sendSequencer: new SendSequencer(), startTurn, noteTalked: noop, pullSyncedThread: noop,
    resolveReplyTarget: (_: string, id?: string) => store.activePath(bot.threadId).find((row) => row.id === id), ensureChatLatency: noop, markChatLatency: noop, broadcast: noop, clearUnattended: noop, resumePaneWakes: noop,
    botHasActiveTurn: () => Boolean(opts.activeTurn || store.bot(bot.id)?.busy), paneNoteTurnThreads: new Set(), busyResumeThreads: new Set(), drainQueuedSends: noop,
    routines: { activeRunForBot: () => null }, taskResumes: { forgetThread: noop }, closeOpenApprovals: noop, clientMessage: (message: unknown) => message,
  } as unknown as Parameters<typeof createBotChatRoutes>[0]);
  async function call(route: "send" | "patchCard", body: object, ...params: string[]) {
    let status = 0;
    let data: Record<string, any> = {};
    const res = { writeHead: (code: number) => { status = code; }, setHeader: () => {}, end: (raw: string) => { data = JSON.parse(raw); } } as unknown as ServerResponse;
    await routes[route](Readable.from([JSON.stringify(body)]) as IncomingMessage, res, ["", bot.id, ...params] as RegExpMatchArray);
    return { status, data };
  }
  const send = async (body: object) => (await call("send", body)).data;
  const patchCard = async (cardId: string, body: object) => (await call("patchCard", body, cardId)).status;
  const last = () => store.activePath(bot.threadId).at(-1)!;
  return { store, bot, card, steer, startTurn, call, send, patchCard, last, busy: () => store.setActivity(bot.id, "working") };
}

it("an idle tap starts the same turn and marks the line with its card", async () => {
  const h = harness();
  await h.send({ text: "Can't tonight", cardId: h.card.id });
  expect(h.startTurn.mock.calls[0]).toEqual([h.bot.id, "Can't tonight", expect.objectContaining({ answersCard: h.card.id })]);
});

it.each(["", "gone"])("a waiting line cannot answer a different question on delivery: %j", async shownQuestion => {
  const h = harness({ activeTurn: true });
  const body = { text: "Sure", shownQuestion, sendId: "send-waiting-line-01" };
  const { queueId } = await h.send(body);
  expect(queueId).toBeTruthy();
  expect((await h.send(body)).queueId).toBe(queueId);
  drainSteeredMessages(h.store, vi.fn());
  expect(h.last()).toMatchObject({ text: body.text, answersCard: "" });
  expect(askStates(h.store.activePath(h.bot.threadId)).get(h.card)?.state).toBe("waiting");
});

it.each(["Sure", "sure", "2", "일기", "Not now"])("matches %s as before when the question is visible", async text => {
  const h = harness();
  const asked = h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "options", card: { ...h.card.card!, subtitle: "Which?", options: ["일기", "Sure"] } });
  const expected = askStates([asked, { role: "user", kind: "text", text }]).get(asked)?.state;
  h.busy();
  await h.send({ text, shownQuestion: asked.id });
  expect(h.last().answersCard).toBe(expected === "answered" ? asked.id : "");
});

it("keeps a visible question above the loaded tail when a newer one arrives before delivery", async () => {
  const h = harness();
  const { threadId } = h.bot;
  for (let i = 0; i < 220; i++) h.store.appendMessage(threadId, { role: "bot", kind: "text", text: String(i) });
  const next = h.store.appendMessage(threadId, { role: "bot", kind: "options", card: { ...h.card.card!, subtitle: "Lunch?" } });
  h.busy();
  await h.send({ text: "Sure", shownQuestion: h.card.id });
  expect(h.last().answersCard).toBe(h.card.id);
  expect(askStates(h.store.activePath(threadId)).get(next)?.state).toBe("waiting");
});

it.each([
  ["answers the question on screen", "shown", "answered"],
  ["leaves a question swiped away alone", "", "waiting"],
])("a typed answer sent as a reply %s", async (_, shown, state) => {
  const h = harness();
  const said = h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: "I need to book." });
  await h.send({ text: "Sure", shownQuestion: shown && h.card.id, replyToId: said.id });
  const [, text, options] = h.startTurn.mock.calls[0] as [string, string, { answersCard?: string }];
  h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text, answersCard: options.answersCard });
  expect(askStates(h.store.activePath(h.bot.threadId)).get(h.card)?.state).toBe(state);
});

it("refuses an unknown or non-question cardId and saves nothing", async () => {
  const h = harness();
  const plain = h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: "Not a card" });
  const other = h.store.createBot({}, { seedMessages: false });
  const foreign = h.store.appendMessage(other.threadId, { role: "bot", kind: "options", card: { title: "Q", subtitle: "Other?", options: ["Yes"], askUser: true, staysOpen: true } });
  const before = h.store.messagesFor(h.bot.threadId).length;
  for (const [cardId, status] of [["not-a-card", 404], [plain.id, 404], [foreign.id, 404], ["", 400]] as const) {
    const res = await h.call("send", { text: "Can't tonight", cardId, answered: "Can't tonight" });
    expect(res.status).toBe(status);
    expect(res.data.error).toBeTruthy();
  }
  const busy = harness();
  busy.busy();
  const busyRes = await busy.call("send", { text: "Can't tonight", cardId: "not-a-card" });
  expect(busyRes.status).toBe(404);
  expect(busyRes.data.error).toBeTruthy();
  expect(h.startTurn).not.toHaveBeenCalled();
  expect(busy.steer).not.toHaveBeenCalled();
  expect(h.store.messagesFor(h.bot.threadId)).toHaveLength(before);
  expect(busy.store.messagesFor(busy.bot.threadId).filter((row) => row.role === "user")).toEqual([]);
});

it("keeps the click time through idle, steering and queued delivery", async () => {
  const actedAt = Date.now() - 10_000;
  const idle = harness();
  await idle.send({ text: "Sure", cardId: idle.card.id, actedAt });
  expect(idle.startTurn.mock.calls[0]![2]).toMatchObject({ actedAt });
  const busy = harness();
  busy.busy();
  await busy.send({ text: "Sure", cardId: busy.card.id, actedAt });
  expect(busy.last()).toMatchObject({ actedAt });
  await busy.send({ text: "Sure", cardId: busy.card.id, deliver: "after", actedAt });
  busy.store.setActivity(busy.bot.id, "idle");
  drainSteeredMessages(busy.store, vi.fn());
  expect(busy.last()).toMatchObject({ actedAt });
});

it.each([-1, "yesterday", null])("ignores an invalid client action time: %s", async (actedAt) => {
  const h = harness();
  await h.send({ text: "Sure", cardId: h.card.id, actedAt });
  expect(h.startTurn.mock.calls[0]![2]).toMatchObject({ actedAt: undefined });
});

it("records a tap's choice on its card only with the accepted answer", async () => {
  const h = harness();
  h.startTurn.mockImplementationOnce(async () => { throw Object.assign(new Error("engine offline"), { status: 503 }); });
  await h.send({ text: "Sure", cardId: h.card.id, answered: "Sure" }).catch(() => {});
  expect(h.store.activePath(h.bot.threadId).find((row) => row.id === h.card.id)?.card?.answered).toBeUndefined();
  await h.send({ text: "Sure", cardId: h.card.id, answered: "Sure" });
  expect(h.store.activePath(h.bot.threadId).find((row) => row.id === h.card.id)?.card?.answered).toBe("Sure");
});

it("takes one answer when two screens tap the same question at once", async () => {
  const h = harness();
  h.busy();
  let accept!: () => void;
  h.steer.mockImplementationOnce(() => new Promise<boolean>((resolve) => { accept = () => resolve(true); }));
  const first = h.call("send", { text: "Sure", cardId: h.card.id, answered: "Sure" });
  const second = h.call("send", { text: "Can't tonight", cardId: h.card.id, answered: "Can't tonight" });
  await vi.waitFor(() => expect(h.steer).toHaveBeenCalledOnce());
  accept();
  expect((await first).status).toBe(202);
  const refused = await second;
  expect(refused.status).toBe(409);
  expect(refused.data.message.card.answered).toBe("Sure");
  expect(h.steer).toHaveBeenCalledOnce();
});

it("takes the words an older window sends after it marked the card, in a chat not in memory", async () => {
  const h = harness({ cold: true });
  expect(await h.patchCard(h.card.id, { answered: "Sure" })).toBe(200);
  expect((await h.call("send", { text: "Sure", cardId: h.card.id })).status).toBe(202);
  expect(h.startTurn).toHaveBeenCalledOnce();
  expect((await h.call("send", { text: "Can't tonight", cardId: h.card.id })).status).toBe(409);
});

it("shows the answer on the question once its line is stored, and opens it again when the start is stopped", async () => {
  const h = harness();
  const answered = () => h.store.row(h.bot.threadId, h.card.id)?.card?.answered;
  let end!: (started: object) => void;
  h.startTurn.mockImplementationOnce((_bot, text, opts) => {
    const { onStored, answersCard } = opts as { onStored: (message: object) => void; answersCard: string };
    onStored(h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: String(text), answersCard }));
    return new Promise((resolve) => { end = resolve; });
  });
  const sent = h.send({ text: "Sure", cardId: h.card.id, answered: "Sure" });
  await vi.waitFor(() => expect(answered()).toBe("Sure"));
  end({ cancelled: true });
  expect(await sent).toMatchObject({ cancelled: true });
  expect(answered()).toBeUndefined();
});

it("lets a second screen answer once the first answer fails", async () => {
  const h = harness();
  let fail!: () => void;
  h.startTurn.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = () => reject(Object.assign(new Error("engine offline"), { status: 503 })); }));
  const first = h.call("send", { text: "Sure", cardId: h.card.id, answered: "Sure" }).catch((error: Error) => error);
  const second = h.call("send", { text: "Can't tonight", cardId: h.card.id, answered: "Can't tonight" });
  await vi.waitFor(() => expect(h.startTurn).toHaveBeenCalledOnce());
  fail();
  expect(await first).toBeInstanceOf(Error);
  expect((await second).status).toBe(202);
  expect(h.store.activePath(h.bot.threadId).find((row) => row.id === h.card.id)?.card?.answered).toBe("Can't tonight");
});

it("a tap on a settled question is refused with its stored row", async () => {
  const h = harness();
  h.store.patchMessage(h.bot.threadId, h.card.id, { card: { ...h.card.card!, answered: "Answered in chat" } });
  const refused = await h.call("send", { text: "Sure", cardId: h.card.id, answered: "Sure" });
  expect(refused.status).toBe(409);
  expect(refused.data.message.card.answered).toBe("Answered in chat");
  expect(h.startTurn).not.toHaveBeenCalled();
});

it("links an answer and sets answered on a card whose row is off the current path", async () => {
  const idle = harness();
  idle.store.branchMessage(idle.bot.threadId, idle.card.id, "start over");
  expect(idle.store.activePath(idle.bot.threadId).some((row) => row.id === idle.card.id)).toBe(false);
  const idleRes = await idle.call("send", { text: "Can't tonight", cardId: idle.card.id, answered: "Can't tonight" });
  expect(idleRes.status).toBe(202);
  expect(idle.startTurn.mock.calls[0]).toEqual([idle.bot.id, "Can't tonight", expect.objectContaining({ answersCard: idle.card.id })]);
  expect(idle.store.row(idle.bot.threadId, idle.card.id)?.card?.answered).toBe("Can't tonight");
  const reloaded = new Store(() => ({ instanceId: "claude", model: "opus", effort: "max" as const }));
  expect(reloaded.row(idle.bot.threadId, idle.card.id)?.card?.answered).toBe("Can't tonight");
  const repeat = await idle.call("send", { text: "Sure", cardId: idle.card.id, answered: "Sure" });
  expect(repeat.status).toBe(409);
  expect(repeat.data.message.card.answered).toBe("Can't tonight");
  expect(idle.startTurn).toHaveBeenCalledOnce();

  const busy = harness();
  const root = busy.store.appendMessage(busy.bot.threadId, { role: "user", kind: "text", text: "hello" });
  const offPath = busy.store.appendMessage(busy.bot.threadId, { role: "bot", kind: "options", parentId: root.id, card: { title: "Q", subtitle: "Later?", options: ["Yes", "No"], askUser: true, staysOpen: true } });
  busy.store.appendMessage(busy.bot.threadId, { role: "bot", kind: "text", parentId: root.id, text: "current branch" });
  expect(busy.store.activePath(busy.bot.threadId).some((row) => row.id === offPath.id)).toBe(false);
  busy.busy();
  const busyRes = await busy.call("send", { text: "Yes", cardId: offPath.id, answered: "Yes" });
  expect(busyRes.status).toBe(202);
  expect(busy.last()).toMatchObject({ role: "user", kind: "text", text: "Yes", steered: true, answersCard: offPath.id });
  expect((busy.steer.mock.calls[0] as unknown[])[1]).toContain("Re: “Later?”\nYes");
  expect(busy.store.row(busy.bot.threadId, offPath.id)?.card?.answered).toBe("Yes");
  const second = await busy.call("send", { text: "No", cardId: offPath.id, answered: "No" });
  expect(second.status).toBe(409);
  expect(second.data.message.card.answered).toBe("Yes");
  expect(busy.steer).toHaveBeenCalledOnce();
});

it("a tap into a running turn steers the same prompt and marks the row", async () => {
  const h = harness();
  h.busy();
  expect((await h.send({ text: "Can't tonight", cardId: h.card.id })).steered).toBe(true);
  expect(h.last()).toMatchObject({ role: "user", kind: "text", text: "Can't tonight", steered: true, answersCard: h.card.id });
  await h.send({ text: "Can't tonight" });
  expect(h.last().answersCard).toBeUndefined();
  const prompts = h.steer.mock.calls.map((call) => (call as unknown[])[1]);
  expect(prompts[0]).toBe(prompts[1]);
});

it("publishes a queued choice to other screens and reconnects before delivery", async () => {
  const h = harness({ activeTurn: true });
  const { threadId } = h.bot;
  const patches: (string | undefined)[] = [];
  h.store.onChange(change => {
    if (change.type === "message.patch" && change.message.id === h.card.id) patches.push(change.message.card?.answered);
  });
  expect((await h.send({ text: "Sure", cardId: h.card.id, answered: "Sure" })).queued).toBe(true);
  const snapshot = h.store.messagesFor(threadId).find(row => row.id === h.card.id);
  expect({ patches, answered: snapshot?.card?.answered }).toEqual({ patches: ["Sure"], answered: "Sure" });
  expect((await h.call("send", { text: "Can't tonight", cardId: h.card.id, answered: "Can't tonight" })).status).toBe(409);
  const run = vi.fn();
  drainSteeredMessages(h.store, run);
  expect(run).toHaveBeenCalledOnce();
  expect(h.last()).toMatchObject({ text: "Sure", answersCard: h.card.id });
});

it("reopens only the cancelled queued choice after a restart", async () => {
  const h = harness({ activeTurn: true });
  const { threadId } = h.bot;
  const receipt = await h.send({ text: "Sure", cardId: h.card.id, answered: "Sure" });
  const repeat = await h.call("send", { text: "Can't tonight", cardId: h.card.id, answered: "Can't tonight" });
  expect(repeat).toMatchObject({ status: 409, data: { queueId: receipt.queueId, message: { card: { answered: "Sure" } } } });
  _resetSteerQueue();
  const restored = new Store(() => ({ instanceId: "claude", model: "opus", effort: "max" as const }));
  initializeSteerQueue(restored);
  expect(restored.row(threadId, h.card.id)?.card?.answered).toBe("Sure");
  expect(cancelSteeredMessage(h.bot.id, receipt.queueId).cancelled).toBe(true);
  expect(restored.row(threadId, h.card.id)?.card?.answered).toBeUndefined();
});

it("shows the other PC's linked answer when it displaces a queued choice", async () => {
  const h = harness({ activeTurn: true });
  await h.send({ text: "Sure", cardId: h.card.id, answered: "Sure" });
  h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "Can't tonight", answersCard: h.card.id });
  const run = vi.fn();
  drainSteeredMessages(h.store, run);
  expect(run).not.toHaveBeenCalled();
  const repeat = await h.call("send", { text: "Sure", cardId: h.card.id, answered: "Sure" });
  expect(repeat).toMatchObject({ status: 409, data: { message: { card: { answered: "Can't tonight" } } } });
});

it("a queued tap keeps its card through drain and fold", async () => {
  const h = harness();
  h.busy();
  expect((await h.send({ text: "Sure", deliver: "after", cardId: h.card.id })).queued).toBe(true);
  h.store.setActivity(h.bot.id, "idle");
  const run = vi.fn();
  drainSteeredMessages(h.store, run);
  expect(h.last()).toMatchObject({ text: "Sure", answersCard: h.card.id });
  expect(run).toHaveBeenCalledWith(h.bot.id, h.bot.threadId, "Sure", expect.objectContaining({ answersCard: h.card.id }), [h.last().id]);

  const held = harness({ activeTurn: true });
  const mark = queueMark();
  expect((await held.send({ text: "Sure", cardId: held.card.id })).queued).toBe(true);
  expect(foldQueuedSends(held.store, held.bot.id, held.bot.threadId, mark)).toEqual(["Sure"]);
  expect(held.last()).toMatchObject({ text: "Sure", steered: true, answersCard: held.card.id });
});

it("the model still reads a tapped answer on replay", async () => {
  const h = harness();
  h.busy();
  await h.send({ text: "Can't tonight", cardId: h.card.id });
  const plan = planCompaction({ messages: h.store.activePath(h.bot.threadId), contextWindow: 1_000_000 });
  if (plan.needed || plan.status !== "fits") throw new Error("expected the whole transcript");
  expect(plan.transcript).toContainEqual(expect.objectContaining({ role: "user", text: expect.stringContaining("Can't tonight") }));
});

it.each([
  { name: "without choices", card: { options: [], staysOpen: true as const }, text: "Polaris", settles: true },
  { name: "with choices that stays open", card: { options: ["Can't tonight", "Sure"], staysOpen: true as const }, text: "Polaris", settles: false },
  { name: "with choices that closes", card: { options: ["Can't tonight", "Sure"] }, text: "Polaris", settles: true },
  { name: "with choices that stays open, typed as a choice", card: { options: ["Can't tonight", "Sure"], staysOpen: true as const }, text: "Can't tonight", settles: true },
])("a typed line that settles a question $name takes no second answer", async ({ card, text, settles }) => {
  const h = harness();
  const asked = h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "options", card: { title: "Q", subtitle: "Which star?", askUser: true, ...card } });
  h.busy();
  expect((await h.send({ text })).steered).toBe(true);
  expect(await h.patchCard(asked.id, { answered: text })).toBe(settles ? 409 : 200);
});
