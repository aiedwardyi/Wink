import { randomUUID } from "node:crypto";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { answerText } from "../shared/open-question.ts";
import { closedAskNotes, settledAsk } from "./ask-user.ts";
import { createBotChatRoutes } from "./bot-chat-routes.ts";
import { watchAskHold } from "./ask-hold.ts";
import { EventBus } from "./harness/bus.ts";
import { modelPickPatch } from "./pending-model.ts";
import { handoffReferences, packHandoff } from "./switch-context.ts";
import { planCompaction } from "./context-compaction.ts";
import { composeUserTurnPrompt } from "./replies.ts";
import { foldPeerQueuedSends } from "./peer-user-reply.ts";
import { SendSequencer } from "./send-idempotency.ts";
import { _resetSteerQueue, drainSteeredMessages, queueMark, waitingSends } from "./steer-queue.ts";
import { Store, type Message } from "./store.ts";

afterEach(() => {
  _resetSteerQueue();
});

const selection = () => ({ instanceId: "codex", model: "gpt-5", effort: "max" as const });
const question = (subtitle: string): Pick<Message, "role" | "kind" | "card"> => ({
  role: "bot", kind: "options",
  card: { title: "Q", subtitle, options: ["Yes", "No"], askUser: true, staysOpen: true },
});

function client(store: Store, botId: string, threadId: string) {
  type Deps = Parameters<typeof createBotChatRoutes>[0];
  const noop = () => {};
  const callbacks: Array<(read: boolean) => void> = [];
  const deps: Partial<Deps> = {
    store, sendSequencer: new SendSequencer(),
    botHasActiveTurn: () => false, resolveReplyTarget: () => undefined,
    noteTalked: noop, pullSyncedThread: noop, clearUnattended: noop, resumePaneWakes: noop,
    paneNoteTurnThreads: new Set(), busyResumeThreads: new Set(), drainQueuedSends: noop,
    ensureChatLatency: noop, markChatLatency: noop, clientMessage: m => m,
  };
  Object.assign(deps, {
    cfg: {}, threadSyncGate: { enabled: false },
    instanceForBot: () => ({ adapter: {
      capabilities: { queueing: true, steerConsumed: true },
      steer: async (_thread: string, _text: string, consumed: (read: boolean) => void) => {
        callbacks.push(consumed);
        return true;
      },
    } }),
  });
  const routes = createBotChatRoutes(deps as Deps);
  async function post(body: { text: string; cardId: string; answered: string; sendId: string }) {
    const req = new IncomingMessage(new Socket());
    req.push(Buffer.from(JSON.stringify({ threadId, actedAt: Date.now(), sendSeq: 1, sentAfterId: body.cardId, ...body })));
    req.push(null);
    const res = new ServerResponse(req);
    const end = vi.spyOn(res, "end").mockReturnValue(res);
    await routes.send(req, res, ["", botId]);
    const data: { message?: Message; steered?: boolean; error?: string } = JSON.parse(String(end.mock.calls[0]![0]));
    return { status: res.statusCode, ...data };
  }
  return { callbacks, post };
}

it.each(["first", "folded"])("names an unread %s answer delivered after another question", async position => {
  const store = new Store(selection);
  const { id, threadId } = store.createBot({}, { seedMessages: false });
  const breakfast = position === "folded" ? store.appendMessage(threadId, question("Book breakfast?")) : undefined;
  const lunch = store.appendMessage(threadId, question("Book lunch?"));
  store.appendMessage(threadId, { role: "user", kind: "text", text: "Check my calendar." });
  store.setActivity(id, "working", threadId);
  const hold = watchAskHold(store, new EventBus());
  hold.whenSettled(id, threadId, () => store.appendMessage(threadId, question("Book dinner?")));
  const screen = client(store, id, threadId);
  const answer = async (card: Message, choice: string) => {
    const text = answerText(store.activePath(threadId), card, choice);
    const receipt = await screen.post({ text, cardId: card.id, answered: choice, sendId: randomUUID() });
    expect(receipt).toMatchObject({ status: 202, steered: true, message: { answersCard: card.id } });
    return text;
  };
  const preface = breakfast ? await answer(breakfast, "No") : undefined;
  expect(await answer(lunch, "Yes")).toBe("Yes");

  // Pick the next provider while Codex is busy. It finishes without reading the steers.
  const next = { instanceId: "claude", model: "opus", effort: "max" as const };
  store.patchBot(id, modelPickPatch(store.bot(id)!, next));
  for (const consumed of screen.callbacks) consumed(false);
  expect(waitingSends()[threadId]?.map(row => row.text)).toEqual(preface ? [preface, "Yes"] : ["Yes"]);
  store.setActivity(id, "idle");
  expect(store.bot(id)?.modelSelection).toEqual(next);
  const dinner = store.activePath(threadId).at(-1)!;
  expect(dinner.card?.subtitle).toBe("Book dinner?");

  const delivered: string[] = [];
  drainSteeredMessages(store, (_bot, _thread, prompt, current, skipped) => {
    if (!current) throw new Error("Missing drained answer");
    // a start takes the line's own model first
    store.patchBot(id, { modelSelection: current.turnModel });
    const messages = store.activePath(threadId).slice();
    const excludeIds = new Set(skipped);
    const plan = planCompaction({
      messages, contextWindow: 128_000, retainUnits: true, ownerHandoff: true, excludeIds,
      referenceMessages: handoffReferences(messages, excludeIds),
    });
    const folded = foldPeerQueuedSends(store, id, threadId, queueMark(), true);
    const activePath = store.activePath(threadId);
    const request = [...closedAskNotes(messages, prompt, current.id),
      composeUserTurnPrompt(prompt, { messages: activePath, userMessage: current }), ...folded].join("\n\n");
    const history = packHandoff({
      messages, activePath, current, plan, excludeIds, userName: "User", window: 128_000, now: Date.now(),
      driverKind: "claudeAgent", model: next.model, request, system: "Instructions",
    }).transcript;
    delivered.push(...history.map(row => row.text), request);
  });
  const rows = store.activePath(threadId);
  expect(settledAsk(rows, lunch.id)?.message.card?.answered).toBe("Yes");
  expect(settledAsk(rows, dinner.id)).toBeNull();
  expect(rows.filter(row => row.answersCard === lunch.id)).toHaveLength(1);
  expect(delivered.slice(0, -1).filter(text => text.includes("Book lunch?") || text.includes("Book dinner?"))).toHaveLength(2);
  expect(delivered.at(-2)).toContain("Book dinner?");
  const named = answerText(rows, rows.find(row => row.id === lunch.id)!, "Yes");
  expect(named).toContain("Book lunch?");
  expect(delivered.at(-1)).toBe(preface ? preface + "\n\n" + named : named);
});
