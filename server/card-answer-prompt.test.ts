import { randomUUID } from "node:crypto";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { answerText } from "../shared/open-question.ts";
import { closedAskNotes, settledAsk } from "./ask-user.ts";
import { createBotChatRoutes } from "./bot-chat-routes.ts";
import { DATA_DIR } from "./config.ts";
import { replayUnits } from "./context-compaction.ts";
import { composeUserTurnPrompt } from "./replies.ts";
import { SendSequencer } from "./send-idempotency.ts";
import { _resetSteerQueue, drainSteeredMessages, waitingSends } from "./steer-queue.ts";
import { Store, type Message } from "./store.ts";
import { syncHold } from "./sync-hold.ts";

afterEach(() => {
  _resetSteerQueue();
  syncHold.reset();
});

const selection = () => ({ instanceId: "claude", model: "opus", effort: "max" as const });
const question = (subtitle: string): Pick<Message, "role" | "kind" | "card"> => ({
  role: "bot", kind: "options",
  card: { title: "Q", subtitle, options: ["Yes", "No"], askUser: true, staysOpen: true },
});

function client(store: Store, botId: string, threadId: string) {
  type Deps = Parameters<typeof createBotChatRoutes>[0];
  const noop = () => {};
  const starts: ReturnType<typeof modelInput>[] = [];
  const deps: Partial<Deps> = {
    store, sendSequencer: new SendSequencer(),
    botHasActiveTurn: () => false, resolveReplyTarget: () => undefined,
    noteTalked: noop, pullSyncedThread: noop, clearUnattended: noop, resumePaneWakes: noop,
    paneNoteTurnThreads: new Set(), busyResumeThreads: new Set(), drainQueuedSends: noop,
    ensureChatLatency: noop, markChatLatency: noop, clientMessage: m => m,
    startTurn: async (_botId, text, opts) => {
      const message = store.appendMessage(threadId, {
        role: "user", kind: "text", text, sendId: opts?.sendId, answersCard: opts?.answersCard, waited: opts?.waited,
        actedAt: opts?.actedAt, sendSeq: opts?.sendSeq, sentAfterId: opts?.sentAfterId,
      });
      // A direct send patches card.answered only after startTurn returns.
      starts.push(modelInput(store.activePath(threadId), message, text));
      return { message };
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

function modelInput(rows: Message[], current: Message, text: string) {
  const history = replayUnits(rows, new Set([current.id]), "User", rows, false).map(({ role, text }) => [role, text]);
  const prompt = composeUserTurnPrompt(text, { messages: rows, userName: "User" });
  return { history, notes: closedAskNotes(rows, text, current.id), prompt };
}

it.each(["Send now", "drain"])("distinguishes a held Yes to lunch from a Yes to dinner in the bot input on %s", async (delivery) => {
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
  let message: Message | undefined;
  if (delivery === "Send now") {
    const sent = await screen.post({ text: held.text, queueId: held.queueId, sendId: held.sendId! });
    expect(sent.status).toBe(202);
    message = sent.message;
  } else {
    syncHold.release(threadId);
    drainSteeredMessages(store, (_bot, _thread, prompt, row) => {
      if (!row) throw new Error("Expected a queued user message");
      screen.starts.push(modelInput(store.activePath(threadId), row, prompt));
      message = row ?? undefined;
    });
  }
  expect(screen.starts).toHaveLength(1);
  const rows = store.activePath(threadId);
  expect(message?.answersCard).toBe(first.id);
  expect(settledAsk(rows, first.id)?.message.card?.answered).toBe("Yes");
  expect(settledAsk(rows, next.id)).toBeNull();

  // Control: actually tap the newer card in another chat with the same questions.
  const control = store.createBot({}, { seedMessages: false });
  const lunch = store.appendMessage(control.threadId, question("Book lunch?"));
  const dinner = store.appendMessage(control.threadId, question("Book dinner?"));
  const direct = client(store, control.id, control.threadId);
  const answer = answerText(store.messagesFor(control.threadId), dinner, "Yes");
  const sent = await direct.post({ cardId: dinner.id, text: answer, answered: "Yes", sendId: randomUUID() });
  expect(sent.message?.answersCard).toBe(dinner.id);
  const other = store.activePath(control.threadId);
  expect(settledAsk(other, lunch.id)).toBeNull();
  expect(settledAsk(other, dinner.id)?.message.card?.answered).toBe("Yes");
  expect(direct.starts).toHaveLength(1);
  expect(screen.starts[0]).not.toEqual(direct.starts[0]);
  const older = answerText(other, lunch, "Yes");
  expect(screen.starts[0]?.prompt).toBe(older);
  expect(screen.starts[0]?.notes).toEqual([]);
  expect(screen.starts[0]?.history).toEqual(direct.starts[0]?.history);
  const replay = replayUnits(rows, new Set(), "User", rows, false);
  expect(replay.filter(unit => unit.role === "user").map(unit => unit.text)).toEqual([older]);
  expect(direct.starts[0]?.prompt).toBe("Yes");

  const fresh = store.createBot({}, { seedMessages: false });
  const original = store.appendMessage(fresh.threadId, question("Book lunch?"));
  store.appendMessage(fresh.threadId, question("Book dinner?"));
  const tapped = client(store, fresh.id, fresh.threadId);
  await tapped.post({ cardId: original.id, text: older, answered: "Yes", sendId: randomUUID() });
  expect(screen.starts).toEqual(tapped.starts);
});

it("uses the linked answer for question notes when the newer card has different choices", () => {
  const store = new Store(selection);
  const { threadId } = store.createBot({}, { seedMessages: false });
  const lunch = store.appendMessage(threadId, question("Book lunch?"));
  const dinner = question("Which dinner?");
  dinner.card!.options = ["Soup", "Salad"];
  const next = store.appendMessage(threadId, dinner);
  const answer = store.appendMessage(threadId, { role: "user", kind: "text", text: "Yes", answersCard: lunch.id });
  const rows = store.activePath(threadId);
  expect(closedAskNotes(rows, "Yes", answer.id)).toEqual([]);
  expect(settledAsk(rows, next.id)).toBeNull();
});
