import { afterEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeMessageDb } from "../message-db.ts";
import { redactSecretsInText } from "../redact.ts";
import { Store } from "../store.ts";
import { removeTestData } from "../testing/test-home.ts";
import type { createApp as productionApp } from "./app.mjs";

type NativeSend = { threadId: string; messageId: string; text: string };
type NativeEvent = NativeSend & { type: string; runId: string };
type EventSink = { onEvent(event: NativeEvent): void };
type Frame = { event?: { delta?: string } };

// Load the actual browser-side chat and its catalog without adding the lab browser project to the server build.
const { createApp } = await vi.importActual<{
  createApp(options: Parameters<typeof productionApp>[0], adapters: typeof services): ReturnType<typeof productionApp>;
}>("./app.mjs");
const { catalog } = await vi.importActual<{ catalog(profiles: object[]): object[] }>("../../lab/t3/live/models.mjs");

const prompts: string[] = [];
const frames: Frame[] = [];
const secret = "sk-" + "x".repeat(44);
let application: ReturnType<typeof productionApp> | undefined;

async function openT3({ live, onEvent }: EventSink & { live: { prepare(input: NativeSend): Promise<void>; onProject(id: string): void } }) {
  live.onProject("fixture");
  return {
    async resume() {}, async close() {}, scope() {},
    async send(input: NativeSend) {
      await live.prepare(input);
      const runId = input.messageId;
      onEvent({ ...input, type: "error", text: "failed " + secret, runId });
      return { delivery: "started", runId };
    },
  };
}

const services = {
  openTools: async () => ({ close() {} }),
  startHost: async () => {
    const instances = catalog([{ enabled: true, installed: true, driver: "codex", instanceId: "codex",
      status: "ready", auth: { status: "authenticated" }, models: [{ slug: "test", name: "Test", isCustom: false, capabilities: null }] }]);
    return { instances, providers: instances, openT3, async prepare(instructions: string, text: string) {
      prompts.push(instructions + text);
      return { text };
    }, close() {} };
  },
};

afterEach(async () => {
  await application?.close();
  application = undefined;
  closeMessageDb();
  removeTestData(DATA_DIR);
  prompts.length = 0;
  frames.length = 0;
});

function fixture(folder = () => DATA_DIR) {
  const store = new Store(() => ({ instanceId: "codex", model: "test" }));
  const bot = store.createBot({ name: "Example" }, { seedMessages: false });
  const pull = vi.fn(async () => {});
  const settle = vi.fn(async () => {});
  const app = application = createApp({
    root: DATA_DIR, record: { store, pull, settle },
    restoreAccounts: async () => {}, context: () => "", pin() {}, lookup: () => ({ ...bot, cwd: folder() }),
    started() {}, settled() {}, request() {}, prepare() { return undefined; },
    claudeAccounts: vi.fn(), codexAccounts: vi.fn(), pick: vi.fn(),
    answerCard: vi.fn(), respondCard: vi.fn(),
    integrations: vi.fn(), sent() {}, hosted: () => false, clientMessage: m => m,
    publish: frame => frames.push(structuredClone(frame)),
  }, services);
  return { store, bot, app, pull, settle };
}

it("1 reuses a prewritten user row and sends once when its send id differs from its stable id", async () => {
  const { app, store, bot } = fixture();
  const userMessage = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "queued", sendId: "receipt", image: "chart.png" });
  await app.start(bot.id, "queued", { userMessage, sendId: "receipt" });
  expect(prompts).toHaveLength(1);
  const rows = store.activePath(bot.threadId);
  expect(rows).toHaveLength(2);
  expect(rows[0]).toEqual(userMessage);
  expect(rows[1].parentId).toBe(userMessage.id);
  const page = (await app.page(bot.threadId))!;
  expect(page.messages.map(row => row.id)).toEqual(rows.map(row => row.id));
  expect(page.messages[0]).toMatchObject(userMessage);
});

it("hands a peer message to a changed project exactly once", async () => {
  let cwd = DATA_DIR;
  const { app, store, bot } = fixture(() => cwd);
  await app.start(bot.id, "first");
  store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "bring the apricot notes" });
  cwd += "/other";
  await app.start(bot.id, "continue");
  await app.start(bot.id, "next");
  expect(prompts[1].match(/bring the apricot notes/g)).toHaveLength(1);
  expect(prompts[2]).not.toContain("bring the apricot notes");
});

it("4 pulls and waits for conflicting peer heads before dispatch to an already open chat", async () => {
  const { app, store, bot, pull, settle } = fixture();
  await app.start(bot.id, "first");
  const threadId = bot.threadId;
  const last = store.activeLeaf(threadId);
  const peer = { role: "user", kind: "text", id: "remote", text: "choose apricot", parentId: last, at: Date.now() };
  settle.mockImplementationOnce(async () => {
    expect(prompts).toHaveLength(1);
    store.applySyncChanges(bot.id, threadId, [
      { kind: "row", value: peer, rowId: peer.id, cursor: 1, conflict: false },
      { kind: "head", value: peer.id, rowId: "", cursor: 2, conflict: false },
    ]);
  });
  await app.start(bot.id, "which fruit?");
  expect(pull).toHaveBeenCalledWith(threadId);
  expect(settle).toHaveBeenCalledWith(threadId);
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain("choose apricot");
  const messages = (await app.page(threadId))!.messages;
  expect(messages.filter(m => m.id === peer.id)).toHaveLength(1);
  expect(messages.find(m => m.text === "which fruit?")?.parentId).toBe("remote");
  expect(store.activePath(threadId).map(m => m.id)).toEqual(messages.map(m => m.id));
});

it("4 brings a peer edit of a known id into the next turn without duplicating it", async () => {
  const { app, store, bot } = fixture();
  await app.start(bot.id, "first");
  const threadId = bot.threadId;
  const last = store.activePath(threadId).at(-1)!;
  const edit = { ...last, kind: "text", text: "pick a pear", tool: undefined };
  store.applySyncChanges(bot.id, threadId, [
    { kind: "row", value: edit, rowId: last.id, cursor: 1, conflict: false },
  ]);
  await app.start(bot.id, "which fruit?");
  expect(prompts[1]).toContain("pick a pear");
  expect((await app.page(threadId))!.messages.filter(row => row.id === last.id)).toEqual([edit]);
});

it("6 masks native errors before the two feeds, snapshot and original store", async () => {
  const { app, bot, store } = fixture();
  await app.start(bot.id, "first");
  expect(JSON.stringify(frames)).not.toContain(secret);
  const messages = (await app.page(bot.threadId))!.messages;
  expect(messages.at(-1)?.tool?.name).toBe("error: failed " + redactSecretsInText(secret));
  expect(store.activePath(bot.threadId)).toEqual(messages);
});

it("6 split native output is safe in the live stream, replay, stopped row and final answer", async () => {
  const { openChat } = await vi.importActual<any>("../../lab/t3/chat/chat.ts");
  let event!: EventSink["onEvent"];
  const chat = await openChat(async ({ onEvent }: EventSink) => {
    event = onEvent;
    return { async send({ messageId }: NativeSend) { return { runId: messageId, delivery: "started" }; }, async close() {} };
  }, "", (frame: Frame) => frames.push(structuredClone(frame)), { protectOutput: true, identity: { threadId: "t", botId: "b" } });
  try {
    for (const type of ["done", "interrupted"]) {
      const ids = { threadId: "t", messageId: type, runId: type };
      await chat.send({ threadId: "t", sendId: type, text: "hello" }, "page");
      const text = "result " + secret;
      event({ ...ids, type: "delta", text: text.slice(0, 17) });
      event({ ...ids, type: "delta", text: text.slice(17) });
      const replay: Frame[] = [];
      chat.replay((frame: Frame) => replay.push(frame), "page");
      expect.soft(JSON.stringify(replay)).not.toContain(secret);
      event({ ...ids, type, text });
      expect.soft(chat.snapshot().bots[0].messages.at(-1).text).toBe(redactSecretsInText(text));
    }
    const stream = frames.map(f => f.event?.delta ?? "").join("");
    expect(stream).not.toContain(secret);
    expect(stream).toContain(redactSecretsInText(secret));
  } finally { await chat.close(); }
});
