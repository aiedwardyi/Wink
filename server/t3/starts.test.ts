import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { createApp } from "./app.mjs";
import { acceptFacts, pastedParts } from "../memory-pass.ts";
import type { Message } from "../store.ts";

// The lab uses the browser tsconfig. Load its actual queue without importing
// browser-only declarations into the Node server project.
type Send = { threadId: string; messageId: string; mode: string; text: string };
type RunEvent = { runId: string; type: string; text: string; attemptId?: string; attemptOrdinal?: number };
type Chat = {
  snapshot(): { bots: [{ busy: boolean; messages: Message[] }] };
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
    }, "", emit, { editPrompts: true, identity: { botId: bot.id, threadId: bot.threadId } });
    chat.patch({ modelSelection: { instanceId: "codex", model: "gpt-5.5" } });
    sessions.set(bot.threadId, chat);
    return chat;
  },
}));

function setup(extra = {}) {
  const started = vi.fn(), settled = vi.fn();
  const app = createApp({
    lookup: (key: string, byThread: boolean) => {
      if (byThread ? !["home", "other"].includes(key) : key !== "a") return;
      return { id: "a", threadId: byThread ? key : "home", name: "A" };
    },
    restoreAccounts: async () => {}, started, settled, ...extra,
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

it("starts a message only once its engine's update has ended, and Stop takes it back meanwhile", async () => {
  const gate = () => {
    let resolve!: () => void;
    return { promise: new Promise<void>(done => { resolve = done; }), resolve: () => resolve() };
  };
  const updates = new Map([["codex", gate()]]);
  const { app } = setup({ updating: (id: string) => updates.get(id)?.promise });
  const starting = app.start("a", "after the update", {});
  await vi.waitFor(() => expect(app.writer("a")).toBe("home"));
  await new Promise(resolve => setImmediate(resolve));
  expect(sent).toHaveLength(0);
  const first = updates.get("codex")!;
  updates.delete("codex");
  first.resolve();
  await starting;
  expect(sent.map(input => input.text)).toEqual(["after the update"]);
  finish(sent[0]);
  expect(app.writer("a")).toBeUndefined();

  updates.set("codex", gate());
  const onDispatchError = vi.fn();
  const stopped = app.start("a", "taken back", { onDispatchError });
  await vi.waitFor(() => expect(app.writer("a")).toBe("home"));
  expect(await app.interrupt("home", "another turn")).toBe(false);
  expect(app.writer("a")).toBe("home");
  expect(await app.interrupt("home")).toBe(true);
  expect(await stopped).toEqual({ cancelled: true, unsent: true, threadId: "home" });
  expect(onDispatchError).toHaveBeenCalledOnce();
  expect(app.writer("a")).toBeUndefined();

  const asked = app.ask("a", "question", null);
  await vi.waitFor(() => expect(app.writer("a")).toBe("home"));
  await app.interrupt("home");
  expect((await asked).replied).toBe(false);
  const closing = app.start("a", "quit meanwhile", {});
  await vi.waitFor(() => expect(app.writer("a")).toBe("home"));
  await app.close();
  expect(await closing).toMatchObject({ cancelled: true });
  expect(sent).toHaveLength(1);
});

it("answers Stop at once while a second message waits for the same update, and still starts that one", async () => {
  let updated!: () => void;
  let updating: Promise<void> | undefined = new Promise(resolve => { updated = resolve; });
  const { app } = setup({ updating: () => updating });
  const first = app.start("a", "taken back", { sendId: "one" });
  await vi.waitFor(() => expect(app.writer("a")).toBe("home"));
  const second = app.start("a", "stays", {});
  await new Promise(resolve => setImmediate(resolve));
  expect(await app.interrupt("home")).toBe(true);
  expect(await first).toEqual({ cancelled: true, unsent: true, threadId: "home" });
  expect(sent).toHaveLength(0);
  updating = undefined;
  updated();
  await second;
  // The same message once more, because its answer got lost on the way.
  expect(await app.start("a", "taken back", { sendId: "one" })).toEqual(await first);
  expect(sent.map(input => input.text)).toEqual(["stays"]);
  finish(sent[0]);
  expect(rows().map(row => row.text)).not.toContain("Stopped");
  await app.close();
});

async function phone(app: ReturnType<typeof setup>["app"], prefix = "/api") {
  const http = createServer((req, res) => void app.handle(req, res, new URL(req.url!, "http://localhost"), "desktop"));
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const base = "http://127.0.0.1:" + (http.address() as AddressInfo).port + prefix + "/bots/a";
  return {
    async call(method: string, path: string, body: object = {}) {
      const res = await fetch(base + path, { method, body: JSON.stringify(body) });
      return { status: res.status, ...await res.json() as object };
    },
    async close() { http.close(); await app.close(); },
  };
}

it.each(["/api", "/api/t3"])("keeps only validated paste marks on visible sends through %s", async prefix => {
  const { call, close } = await phone(setup().app, prefix);
  const text = "Please remember that I work night shifts";
  const asks = (row: Message) => acceptFacts([], [{ text: row.text!, pasted: pastedParts(row) }], "");
  try {
    const cases = [undefined, [[0, text.length]], [[0, 15]], [[16, text.length]], [[0, text.length + 1]]];
    for (const [index, pasted] of cases.entries()) {
      const res = await call("POST", "/messages", { threadId: "home", sendId: "line-" + index, text, pasted });
      expect(res.status).toBe(200);
      finish(sent[index]);
      const row = rows().find(message => message.id === "line-" + index)!;
      expect(row.pasted).toEqual(index === 4 ? undefined : pasted);
      expect(asks(row)).toHaveLength(index === 1 || index === 2 ? 0 : 1);
    }
  } finally { await close(); }
});

it("keeps copied text marked through queue pickup and editing a saved prompt", async () => {
  const { call, close } = await phone(setup().app);
  const text = "Please remember that I work night shifts";
  try {
    await call("POST", "/messages", { text: "first", sendId: "first" });
    const queued = await call("POST", "/messages", { text, sendId: "later", deliver: "after", pasted: [[0, text.length]] });
    expect(queued).toMatchObject({ queued: true });
    finish(sent[0]);
    finish(sent[1]);
    const original = rows().find(row => row.id === "later")!;
    expect(original.pasted).toEqual([[0, text.length]]);
    const edited = await call("POST", "/messages/later/edit", { text: "Quote: " + text });
    expect(edited.status).toBe(200);
    finish(sent[2]);
    const row = rows().at(-2)!;
    expect(row.pasted).toEqual([[7, 7 + text.length]]);
    expect(pastedParts(row)).toEqual([text]);
    expect(acceptFacts([], [{ text: row.text!, pasted: pastedParts(row) }], "")).toEqual([]);
    expect(original.pasted).toEqual([[0, text.length]]);
  } finally { await close(); }
});

it("answers a repeat of a message the chat already has while the picked engine updates", async () => {
  let updating: Promise<void> | undefined;
  const { app } = setup({ updating: () => updating });
  const { call, close } = await phone(app);
  try {
    await app.start("a", "running", {});
    const press = { text: "next", sendId: "next", actedAt: 1, sendSeq: 1 };
    const queued = await call("POST", "/messages", press);
    expect(queued).toMatchObject({ queued: true, queueId: "next" });
    updating = new Promise(() => {});
    // The phone missed that answer and asks again.
    expect(await call("POST", "/messages", press)).toEqual(queued);
    expect(sent).toHaveLength(2);
  } finally { await close(); }
});

it("gives a stopped message back while another one waits, and starts it on a new press of Send", async () => {
  let updated!: () => void;
  let updating: Promise<void> | undefined = new Promise(resolve => { updated = resolve; });
  const { app } = setup({ updating: () => updating });
  const { call, close } = await phone(app);
  try {
    const press = { text: "first", sendId: "first", actedAt: 1, sendSeq: 1 };
    const first = call("POST", "/messages", press);
    await vi.waitFor(() => expect(app.writer("a")).toBe("home"));
    const second = app.start("a", "second", {});
    expect(await app.interrupt("home")).toBe(true);
    const back = await first;
    expect(back).toMatchObject({ cancelled: true, unsent: true });
    // The phone missed that answer. Its repeat does not wait behind the second message.
    expect(await call("POST", "/messages", press)).toEqual(back);
    expect(sent).toHaveLength(0);
    updating = undefined;
    updated();
    await second;
    finish(sent[0]);
    expect(await call("POST", "/messages", { ...press, actedAt: 2, sendSeq: 3 })).toMatchObject({ message: { text: "first" } });
    expect(sent.map(input => input.text)).toEqual(["second", "first"]);
    finish(sent[1]);
  } finally { await close(); }
});

it("does not turn a read-only borrowed reader into an ordinary tool user", async () => {
  const { app } = setup();
  await expect(app.start("a", "read", { webReader: true })).rejects.toThrow(/read.only/i);
  expect(sent).toHaveLength(0);
});

it("declines a borrowed reader even while another prompt is running", async () => {
  const { app } = setup();
  await app.start("a", "working");
  await expect(app.ask("a", "read", null, { webReader: true })).rejects.toThrow(/read.only/i);
  expect(sent).toHaveLength(1);
  finish(sent[0]);
  expect(rows().map(row => row.text)).not.toContain("read");
  await app.close();
});

it("reserves one writer across private tasks through Stop and releases on settlement", async () => {
  const { app } = setup();
  try {
    await app.start("a", "first", { threadId: "other" });
    await expect(app.start("a", "second")).rejects.toThrow(/working/i);
    expect(app.writer("a")).toBe("other");
    const stop = app.interrupt("other");
    expect(app.writer("a")).toBe("other");
    expect(await stop).toBe(true);
    expect(app.writer("a")).toBeUndefined();
  } finally { await app.close(); }
});

it("shows and updates a posted card once without moving the conversation leaf", async () => {
  const { app } = setup();
  try {
    await app.start("a", "hello");
    const message = { id: "card", at: 1, kind: "options", role: "bot",
      card: { askUser: true, title: "Choose", subtitle: "Which size?", options: ["yes"] } } satisfies Message;
    await app.card("home", message);
    finish(sent[0]);
    await app.card("home", { ...message, card: { ...message.card, answered: "yes" } });
    expect(rows()).toMatchObject([{}, { id: "card", card: { answered: "yes" } }, { text: "visible answer", parentId: "card" }]);
  } finally { await app.close(); }
});

it("refuses a private start when the room is already claiming the writer", async () => {
  const { app } = setup({ occupied: () => true });
  try {
    await expect(app.start("a", "private")).rejects.toThrow(/working/i);
    expect(sent).toHaveLength(0);
  } finally { await app.close(); }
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
  const http = createServer((req, res) => void app.handle(req, res, new URL(req.url!, "http://localhost"), "desktop"));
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

it("keeps both sides of a voice exchange once while a job is running", async () => {
  let notify!: (change: object) => void;
  const { app } = setup({ record: { store: { onChange(fn: typeof notify) { notify = fn; return () => {}; } } } });
  try {
    await app.start("a", "job");
    for (const role of ["user", "bot"]) {
      const message = { id: role, role, text: "spoken " + role, kind: "text", call: { id: "c-0123456789ab" } };
      notify({ type: "message", threadId: "home", message });
      notify({ type: "message", threadId: "home", message });
    }
    await Promise.resolve();
    finish(sent[0]);
    expect(rows().map(row => row.text)).toEqual(["job", "spoken user", "spoken bot", "visible answer"]);
    expect(sent).toHaveLength(1);
  } finally { await app.close(); }
});

it("keeps a spoken job on the ordinary bot turn with its call tag and one answer", async () => {
  const { app, started } = setup();
  const http = createServer((req, res) => void app.handle(req, res, new URL(req.url!, "http://localhost"), "desktop"));
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  try {
    const url = "http://127.0.0.1:" + (http.address() as AddressInfo).port + "/api/bots/a/messages";
    const call = { id: "c-0123456789ab", order: true };
    const res = await fetch(url, { method: "POST", body: JSON.stringify({
      text: "check the menu", call: { ...call, voice: true }, autoApprove: true, commsDepth: 3,
    }) });
    expect(res.ok).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ engine: "codex", model: "gpt-5.5", text: "check the menu" });
    expect(sent[0]).not.toHaveProperty("internal");
    expect(started.mock.calls[0][2]?.commsDepth).toBeFalsy();
    finish(sent[0]);
    expect(rows().map(row => row.text)).toEqual(["check the menu", "visible answer"]);
    expect(rows()[0]).toMatchObject({ role: "user", call });
    expect(rows()[0]).not.toHaveProperty("call.voice");
    const sameBot = { id: "c-0123456789ab", sameBot: true };
    const again = await fetch(url, { method: "POST", body: JSON.stringify({ text: "read it", call: sameBot }) });
    expect(again.ok).toBe(true);
    finish(sent[1]);
    expect(rows().slice(2)).toMatchObject([{ role: "user", call: sameBot }, { role: "bot", call: sameBot }]);
  } finally {
    http.close();
    await app.close();
  }
});

it("rejects guest decisions before looking up native or service requests", async () => {
  const respondCard = vi.fn();
  const { app } = setup({ respondCard });
  const http = createServer((req, res) => void app.handle(req, res, new URL(req.url!, "http://localhost")));
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  try {
    // SAFETY: the loopback TCP server emitted listening above and remains open until finally.
    const base = "http://127.0.0.1:" + (http.address() as AddressInfo).port;
    for (const path of ["/api/t3/bots/a/respond", "/api/bots/a/respond", "/api/threads/home/respond"]) {
      const response = await fetch(base + path, { method: "POST", body: JSON.stringify({ requestId: "r", behavior: "allow" }) });
      expect(response.status).toBe(403);
    }
    expect(respondCard).not.toHaveBeenCalled();
    expect(sessions.size).toBe(0);
  } finally {
    http.close();
    await app.close();
  }
});
