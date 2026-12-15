import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { createApp } from "./app.mjs";

// The lab uses the browser tsconfig. Load its actual queue without importing
// browser-only declarations into the Node server project.
type Send = { threadId: string; messageId: string; mode: string; text: string };
type RunEvent = { runId: string; type: string; text: string; attemptId?: string; attemptOrdinal?: number };
type Chat = {
  snapshot(): { bots: [{ busy: boolean; messages: { text?: string }[] }] };
  stop(id: string, body: object, queued: boolean, page: string): Promise<unknown>;
};
const sessions = new Map<string, Chat>();
const sent: Send[] = [];
const events = new Map<string, (event: RunEvent) => void>();
vi.mock("./tools.mjs", () => ({ openTools: async () => ({ close() {} }) }));
vi.mock("./host.mjs", () => ({ startHost: async () => ({ close() {} }) }));
vi.mock("./chat.mjs", () => ({
  createChat: async ({ bot, emit }: any) => {
    const { openChat } = await vi.importActual<{ openChat: (...args: unknown[]) => Promise<Chat & { patch(body: object): unknown }> }>("../../lab/t3/chat/chat.ts");
    const chat = await openChat(async ({ onEvent }: { onEvent: (event: RunEvent) => void }) => {
      events.set(bot.threadId, onEvent);
      return {
        async send(input: Send) {
          sent.push(input);
          return { runId: input.messageId, delivery: sessions.get(input.threadId)?.snapshot().bots[0].busy ? "queued" : "started" };
        },
        async stop(target: { pending: Send[] }) { return target.pending.map(row => row.messageId); },
        async close() {},
      };
    }, "", emit, { identity: { botId: bot.id, threadId: bot.threadId } });
    chat.patch({ modelSelection: { instanceId: "codex", model: "gpt-5.5" } });
    sessions.set(bot.threadId, chat);
    return chat;
  },
}));

function setup() {
  const started = vi.fn(), settled = vi.fn();
  const app = createApp({
    lookup: (key: string, byThread: boolean) => {
      if (byThread ? !["home", "other"].includes(key) : key !== "a") return;
      return { id: "a", threadId: byThread ? key : "home", name: "A" };
    },
    restoreAccounts: async () => {}, started, settled,
  } as any);
  return { app, started, settled };
}
function finish(input: Send) {
  events.get(input.threadId)!({ ...input, runId: input.messageId, type: "done", text: "visible answer" });
}
const rows = (id = "home") => sessions.get(id)!.snapshot().bots[0].messages;
afterEach(() => { sessions.clear(); sent.length = 0; events.clear(); });

const sources = [
  ["routine", { automationSource: "schedule", threadId: "other" }],
  ["webhook", { automationSource: "webhook" }],
  ["wake_me", { automationSource: "schedule", cardContinuation: true, wakeChatRunId: "run" }],
  ["helper", { paneNoteWake: true, cardContinuation: true }],
  ["late mail", { paneNoteWake: true, commsRoot: "mail", cardContinuation: true }],
  ["keep going", { keepGoingWake: true, unattended: true, cardContinuation: true }],
  ["limit resume", { limitWaitId: "wait", cardContinuation: true }],
  ["task resume", { cardContinuation: true }],
  ["connector", { cardContinuation: true, onDispatchError: vi.fn() }],
  ["credential", { cardContinuation: true, onDispatchError: vi.fn() }],
  ["verify", { cardContinuation: true, onDispatchError: vi.fn() }],
  ["reaction", { cardContinuation: true, reactionTrigger: "reaction" }],
  ["queue", { userMessage: { id: "queued", text: "clean", sendId: "queued" } }],
  ["peer user drain", { transcriptText: "clean" }],
] as const;

it.each(sources)("dispatches %s on the selected chat model with its original authority and visible transcript", async (_, source) => {
  const { app, started, settled } = setup();
  const threadId = "threadId" in source ? source.threadId : "home";
  await app.start("a", "raw prompt", source as Parameters<typeof app.start>[2]);
  expect(sent).toMatchObject([{ threadId, text: "raw prompt", model: "gpt-5.5" }]);
  expect(started.mock.calls[0][2]).toMatchObject(source);
  finish(sent[0]);
  const visible = "cardContinuation" in source ? [] : ["userMessage" in source || "transcriptText" in source ? "clean" : "raw prompt"];
  expect(rows(threadId).map(m => m.text)).toEqual([...visible, "visible answer"]);
  expect(settled).toHaveBeenCalledOnce();
  expect(settled.mock.calls[0][2]).toBe(true);
  await app.close();
});

it("refuses old starts on own tasks but preserves room, guest and detached cloud execution", () => {
  const { app } = setup();
  expect(() => app.assertLegacy("a", { threadId: "other" })).toThrow(/chat/i);
  for (const source of [{ threadId: "room" }, { groupReply: true }, { guest: true }, { runOn: "cloud" as const }]) {
    expect(app.owns("a", source)).toBe(false);
    expect(() => app.assertLegacy("a", source)).not.toThrow();
  }
});

it("keeps internal wakes off the visible queue and reports a cancelled dispatch", async () => {
  const { app, started } = setup();
  await app.start("a", "first", {});
  const onDispatchError = vi.fn();
  await app.start("a", "private wake", { cardContinuation: true, onDispatchError });
  const chat = sessions.get("home")!;
  expect(sent[1].mode).toBe("queue");
  expect(started).toHaveBeenCalledOnce();
  expect(JSON.stringify(chat.snapshot())).not.toContain("private wake");
  await chat.stop(sent[0].messageId, { threadId: "home" }, false, "phone");
  expect(onDispatchError).toHaveBeenCalledOnce();
  await app.close();
});

it("does not turn a read-only borrowed reader into an ordinary tool user", async () => {
  const { app } = setup();
  await expect(app.start("a", "read", { webReader: true })).rejects.toThrow(/read.only/i);
  expect(sent).toHaveLength(0);
});

it("keeps a peer's authority and waiter through a provider retry and displays the sender", async () => {
  const { app, started, settled } = setup();
  const result = app.ask("a", "private peer envelope", "root", {
    peerSender: { botId: "b", name: "Helper", color: "blue" },
    commsDepth: 2, transcriptText: "question", unattended: true,
  });
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  const input = sent[0];
  const send = events.get("home")!;
  send({ ...input, runId: input.messageId, type: "delta", attemptId: "first", attemptOrdinal: 1, text: "partial" });
  send({ ...input, runId: input.messageId, type: "done", attemptId: "second", attemptOrdinal: 2, text: "answer" });
  expect(await result).toEqual({ text: "answer", replied: true });
  expect(started).toHaveBeenCalledOnce();
  expect(started.mock.calls[0][2]).toMatchObject({ commsDepth: 2, unattended: true, commsRoot: "root" });
  expect(settled).toHaveBeenCalledOnce();
  expect(rows()[0].text).toBe("@Helper\n\nquestion");
  expect(JSON.stringify(rows())).not.toContain("private peer envelope");
  await app.close();
});

it("attributes a queued wake only on pickup and keeps the old chat's history separate", async () => {
  const { app, started } = setup();
  await app.start("a", "typed");
  await app.start("a", "wake", { cardContinuation: true, unattended: true });
  expect(started).toHaveBeenCalledOnce();
  finish(sent[0]);
  finish(sent[1]);
  expect(started.mock.calls[1][2]).toMatchObject({ cardContinuation: true, unattended: true });
  expect((await app.page("home", 2))?.messages.map(row => row.text)).toEqual(["visible answer", "visible answer"]);
  await app.close();
});

it("accepts a phone POST without generated ids and ignores attempts to set internal authority", async () => {
  const { app, started } = setup();
  const http = createServer((req, res) => void app.handle(req, res, new URL(req.url!, "http://localhost")));
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  try {
    const url = "http://127.0.0.1:" + (http.address() as AddressInfo).port + "/api/bots/a/messages";
    const res = await fetch(url, { method: "POST", body: JSON.stringify({ text: "phone", cardContinuation: true, commsDepth: 3 }) });
    expect(res.ok).toBe(true);
    expect(await res.json()).toMatchObject({ threadId: "home", message: { text: "phone" } });
    expect(started.mock.calls[0][2]?.commsDepth).toBeFalsy();
    finish(sent[0]);
    expect(rows().map(m => m.text)).toEqual(["phone", "visible answer"]);
  } finally {
    http.close();
    await app.close();
  }
});
