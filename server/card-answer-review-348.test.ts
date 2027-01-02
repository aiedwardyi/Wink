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
import { foldPeerQueuedSends } from "./peer-user-reply.ts";
import { SendSequencer } from "./send-idempotency.ts";
import { _resetSteerQueue, drainSteeredMessages, queueMark, waitingSends } from "./steer-queue.ts";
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

it.each(["text", "another tap"])("names the question when a held answer joins %s on drain", async kind => {
  const store = new Store(selection);
  const { id, threadId } = store.createBot({}, { seedMessages: false });
  const breakfast = kind === "text" ? undefined : store.appendMessage(threadId, question("Book breakfast?"));
  const first = store.appendMessage(threadId, question("Book lunch?"));
  const screen = client(store, id, threadId);
  const head = `threads-v2/bot/${threadId}/peer-writer/head.json`;
  syncHold.feed(DATA_DIR, new Map([[head, [{
    id: "head", name: "head.json", md5Checksum: "a".repeat(32), trashed: false,
    createdTime: "2026-12-20T00:00:00Z", modifiedTime: "2026-12-20T00:00:00Z",
  }]]]), { profileDeviceId: "local", writerId: "local-writer", memoryDeviceId: "a".repeat(12) });
  const preface = breakfast ? answerText(store.messagesFor(threadId), breakfast, "No") : "Use my travel calendar.";
  const earlier = breakfast ? { cardId: breakfast.id, answered: "No" } : {};
  expect((await screen.post({ text: preface, sendId: randomUUID(), ...earlier })).queued).toBe(true);
  const text = answerText(store.messagesFor(threadId), first, "Yes");
  expect(text).toBe("Yes");
  expect((await screen.post({ cardId: first.id, text, answered: "Yes", sendId: randomUUID() })).queued).toBe(true);
  expect(waitingSends()[threadId]?.map(row => row.text)).toEqual([preface, "Yes"]);
  const next = store.appendMessage(threadId, question("Book dinner?"));
  syncHold.release(threadId);
  const prompts: string[] = [];
  drainSteeredMessages(store, (_bot, _thread, prompt, current) => {
    if (!current) throw new Error("Missing queued message");
    expect(current.text).toBe(preface);
    const before = modelInput(store.activePath(threadId), current, prompt);
    if (breakfast) expect(before.notes).toEqual([]);
    expect(before.history.flat().filter(t => t.includes("Book lunch?") || t.includes("Book dinner?"))).toHaveLength(2);
    const folded = foldPeerQueuedSends(store, id, threadId, queueMark(), true);
    const messages = store.activePath(threadId);
    prompts.push([composeUserTurnPrompt(prompt, { messages, userMessage: current }), ...folded].join("\n\n"));
  });
  const rows = store.activePath(threadId);
  expect(rows.at(-1)).toMatchObject({ text: "Yes", steered: true, answersCard: first.id });
  expect(settledAsk(rows, first.id)?.message.card?.answered).toBe("Yes");
  expect(settledAsk(rows, next.id)).toBeNull();
  const named = answerText(rows, rows.find(row => row.id === first.id)!, "Yes");
  expect(named).toContain("Book lunch?");
  expect(replayUnits(rows, new Set(), "User", rows, false).at(-1)?.text).toBe(named);
  expect(prompts).toEqual([preface + "\n\n" + named]);
});
