import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { afterEach, expect, it, vi } from "vitest";

import { createBotChatRoutes } from "./bot-chat-routes.ts";
import { answerText } from "../shared/open-question.ts";
import { SendSequencer } from "./send-idempotency.ts";
import { cancelQueuedSends, drainSteeredMessages, _resetSteerQueue } from "./steer-queue.ts";
import { Store, type Message } from "./store.ts";

type CardRequest = { text?: string; answered?: string; cardId?: string };
type CardReceipt = { message?: Message; answer?: Message; queued?: boolean; queueId?: string };

afterEach(() => { _resetSteerQueue(); });

function harness(opts: { activeTurn?: boolean } = {}) {
  const store = new Store(() => ({ instanceId: "claude", model: "opus", effort: "max" as const }));
  const bot = store.createBot({}, { seedMessages: false });
  const card = store.appendMessage(bot.threadId, { role: "bot", kind: "options", card: { title: "Q", subtitle: "Dinner?", options: ["Can't tonight", "Sure"], askUser: true, staysOpen: true } });
  const steer = vi.fn(async (_threadId: string, _prompt: string) => true);
  const startTurn = vi.fn(async (..._args: unknown[]) => ({}));
  const noop = () => {};
  const deps: Partial<Parameters<typeof createBotChatRoutes>[0]> = {
    store, sendSequencer: new SendSequencer(), startTurn, noteTalked: noop, pullSyncedThread: noop,
    resolveReplyTarget: () => undefined, ensureChatLatency: noop, markChatLatency: noop, broadcast: noop, clearUnattended: noop, resumePaneWakes: noop,
    botHasActiveTurn: () => Boolean(opts.activeTurn || store.bot(bot.id)?.busy), paneNoteTurnThreads: new Set(), busyResumeThreads: new Set(), drainQueuedSends: noop,
    clientMessage: message => message,
  };
  Object.assign(deps, {
    cfg: {}, threadSyncGate: { enabled: false },
    registry: new Map([["claude", { adapter: { capabilities: { queueing: true }, steer, interruptTurn: async () => {} } }]]),
  });
  // SAFETY: only the send and card patch routes run against this partial provider.
  const routes = createBotChatRoutes(deps as Parameters<typeof createBotChatRoutes>[0]);
  async function call(route: "send" | "patchCard", body: CardRequest, ...params: string[]) {
    const req = new IncomingMessage(new Socket());
    req.push(Buffer.from(JSON.stringify(body)));
    req.push(null);
    const res = new ServerResponse(req);
    const end = vi.spyOn(res, "end").mockReturnValue(res);
    await routes[route](req, res, ["", bot.id, ...params]);
    const data: CardReceipt = JSON.parse(String(end.mock.calls[0]![0]));
    return { status: res.statusCode, data };
  }
  const send = async (body: CardRequest) => (await call("send", body)).data;
  const patchCard = async (cardId: string, body: CardRequest) => (await call("patchCard", body, cardId)).status;
  const last = () => store.activePath(bot.threadId).at(-1)!;
  return { store, bot, card, steer, startTurn, call, send, patchCard, last, busy: () => store.setActivity(bot.id, "working") };
}

it("does not treat a reply on a different branch as the answer to an off-path card", async () => {
  const h = harness();
  const root = await h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "start" });
  const ask = h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "options", card: { ...h.card.card!, subtitle: "Use new plan?" } });
  h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", parentId: root.id, text: "Add another note?" });
  h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "Sure" });
  expect(h.store.activePath(h.bot.threadId).some((m) => m.id === ask.id)).toBe(false);
  const res = await h.call("send", { text: "Can't tonight", answered: "Can't tonight", cardId: ask.id });
  expect({ status: res.status, answer: res.data.message?.card?.answered }).toEqual({ status: 202, answer: undefined });
});

it("does not steer twice when an older window retries with cardId and text alone", async () => {
  const h = harness();
  h.busy();
  const old = { text: "Sure", cardId: h.card.id };
  await h.call("send", { ...old, answered: "Sure" });
  expect(h.store.row(h.bot.threadId, h.card.id)?.card?.answered).toBe("Sure");
  await h.call("send", old);
  expect(h.steer).toHaveBeenCalledOnce();
});

it("takes one delivery after an older window patches the choice first", async () => {
  const h = harness();
  h.busy();
  expect(await h.patchCard(h.card.id, { answered: "Sure" })).toBe(200);
  const tap = () => h.call("send", { text: "Sure", cardId: h.card.id });
  const replies = await Promise.all([tap(), tap()]);
  expect(replies.map((res) => res.status).sort()).toEqual([202, 409]);
  expect(h.steer).toHaveBeenCalledOnce();
  expect(h.last().answersCard).toBe(h.card.id);
});

it("releases an older window's preflight when its turn fails", async () => {
  const h = harness();
  expect(await h.patchCard(h.card.id, { answered: "Sure" })).toBe(200);
  h.startTurn.mockRejectedValueOnce(new Error("offline"));
  await expect(h.send({ text: "Sure", cardId: h.card.id })).rejects.toThrow("offline");
  expect(h.store.row(h.bot.threadId, h.card.id)?.card?.answered).toBeUndefined();
  expect((await h.call("send", { text: "Sure", cardId: h.card.id })).status).toBe(202);
});

it("reserves a queued card until its linked answer lands", async () => {
  const h = harness({ activeTurn: true });
  const tap = () => h.call("send", { text: "Sure", cardId: h.card.id });
  expect((await tap()).data.queued).toBe(true);
  expect((await tap()).status).toBe(409);
  drainSteeredMessages(h.store, vi.fn());
  expect(h.last().answersCard).toBe(h.card.id);
  expect(h.store.row(h.bot.threadId, h.card.id)?.card?.answered).toBe("Sure");
  expect((await tap()).status).toBe(409);
});

it("keeps a typed answer with the question stored before an inserted parent", async () => {
  const h = harness();
  const thread = h.bot.threadId;
  const reply = h.store.appendMessage(thread, { role: "user", kind: "text", text: "Sure" });
  const later = h.store.appendMessage(thread, { role: "bot", kind: "options", parentId: h.card.id, card: { ...h.card.card!, subtitle: "Continue?" } });
  h.store.patchMessage(thread, reply.id, { parentId: later.id });
  h.store.setActiveLeaf(thread, reply.id);
  expect((await h.call("send", { text: "Sure", cardId: h.card.id, answered: "Sure" })).status).toBe(409);
  expect((await h.call("send", { text: "Sure", cardId: later.id, answered: "Sure" })).status).toBe(202);
});

it("allows a fresh answer when Stop removed the queued choice before delivery", async () => {
  const h = harness({ activeTurn: true });
  const receipt = await h.send({ text: "Sure", cardId: h.card.id, answered: "Sure" });
  expect(receipt.queued).toBe(true);
  expect(cancelQueuedSends(h.bot.id)).toHaveLength(1);
  expect(h.store.messagesFor(h.bot.threadId).filter((m) => m.answersCard)).toHaveLength(0);
  const retry = await h.call("send", { text: "Can't tonight", cardId: h.card.id, answered: "Can't tonight" });
  expect(retry.status).toBe(202);
});

it("returns the queued question with the cancelled choice from an older window", async () => {
  const h = harness({ activeTurn: true });
  expect(await h.patchCard(h.card.id, { answered: "Sure" })).toBe(200);
  const receipt = await h.send({ text: "Sure", cardId: h.card.id });
  expect(cancelQueuedSends(h.bot.id)[0]).toMatchObject({ answersCard: h.card.id, queueId: receipt.queueId });
  expect(h.store.row(h.bot.threadId, h.card.id)?.card?.answered).toBeUndefined();
});

it("tells the active turn which off-path question the person answered", async () => {
  const h = harness();
  const ask = h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "options", card: { ...h.card.card!, subtitle: "Use new plan?" } });
  h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", parentId: h.card.id, text: "waiting" });
  h.busy();
  const text = answerText(h.store.messagesFor(h.bot.threadId), ask, "Sure");
  const res = await h.call("send", { text, cardId: ask.id, answered: "Sure" });
  expect(res.status).toBe(202);
  expect(h.last().answersCard).toBe(ask.id);
  expect(h.steer.mock.calls[0]![1]).toContain("Use new plan?");
});

it("returns the newer linked side answer with 409 while keeping the chosen branch on the server", async () => {
  const h = harness();
  const threadId = h.bot.threadId;
  const root = h.store.appendMessage(threadId, { role: "user", kind: "text", text: "start" });
  const ask = h.store.appendMessage(threadId, { role: "bot", kind: "options", card: { ...h.card.card!, subtitle: "Question?", options: ["Yes", "No"] } });
  const active = h.store.appendMessage(threadId, { role: "bot", kind: "text", text: "working", parentId: root.id });
  const answer = h.store.appendMessage(threadId, { role: "user", kind: "text", text: "Yes", answersCard: ask.id, parentId: ask.id, at: active.at + 1 });
  h.store.patchMessage(threadId, ask.id, { card: { ...ask.card!, answered: "Yes" } });
  expect(h.store.setActiveLeaf(threadId, active.id)).toBe(active.id);
  const res = await h.call("send", { text: "No", cardId: ask.id, answered: "No" });
  expect(res.status).toBe(409);
  expect(res.data.answer?.id).toBe(answer.id);
  expect(res.data.message?.card?.answered).toBe("Yes");
  expect(h.last().id).toBe(active.id);
});
