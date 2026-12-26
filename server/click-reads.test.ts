import type { IncomingMessage, ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import ts from "typescript";
import { afterEach, expect, it, vi } from "vitest";

import { createBotChatRoutes } from "./bot-chat-routes.ts";
import { DATA_DIR } from "./config.ts";
import { applySyncedRows } from "./message-db.ts";
import { Store, type Message } from "./store.ts";
import { countRows } from "./testing/count-rows.ts";
import { evalSlice, sliceBetween } from "./testing/source-slice.ts";
import { createThreadRoutes } from "./thread-routes.ts";

afterEach(() => vi.restoreAllMocks());

const fresh = () => new Store(() => ({ instanceId: "claude", model: "opus" }));

/** A chat of `count` lines, one of them asked twice: `old` and its answer sit beside the shown version. */
function longChat(count: number) {
  const bot = fresh().createBot({}, { seedMessages: false });
  const line = (id: string, parentId: string | null, at: number): Message => ({ id, at, role: "bot", kind: "text", text: id, parentId });
  const rows = Array.from({ length: count }, (_, i) => line(`m${i}`, i ? `m${i - 1}` : null, i + 1));
  rows[5] = { ...rows[5]!, kind: "screen", png: "AAAA" };
  rows[6] = { ...rows[6]!, kind: "options", card: { title: "Reminder", subtitle: "Later", options: [] } };
  applySyncedRows(bot.threadId, [...rows, line("old", "m9", 10), line("old answer", "old", 11)]);
  const store = fresh();
  store.setActiveLeaf(bot.threadId, "m10");
  return { store: fresh(), botId: bot.id, threadId: bot.threadId };
}

function response() {
  const answer = { status: 0, body: undefined as unknown };
  const res = { writeHead: (code: number) => { answer.status = code; }, setHeader: () => {}, end: (body: unknown) => { answer.body = body; } } as unknown as ServerResponse;
  return { answer, res };
}

function botRoutes(store: Store, preparing = () => false) {
  const noop = () => {};
  return createBotChatRoutes({ cfg: {}, threadSyncGate: { enabled: false }, store, registry: new Map(), closeOpenApprovals: noop, broadcast: noop, clientMessage: (message: unknown) => message, routines: { activeRunForBot: () => null }, preparing } as unknown as Parameters<typeof createBotChatRoutes>[0]);
}

const post = (body: object) => Readable.from([JSON.stringify(body)]) as IncomingMessage;

it("finds a group's last typed line by one question", () => {
  const { store, threadId } = longChat(3_000);
  applySyncedRows(threadId, [
    { id: "typed", at: 4_000, role: "user", kind: "text", text: "go", parentId: "m2999" },
    { id: "passed on", at: 4_001, role: "user", kind: "text", text: "go", from: { botId: "b2", name: "Pip", color: "blue" }, parentId: "typed" },
    ...Array.from({ length: 1_000 }, (_, i): Message => ({ id: `a${i}`, at: 5_000 + i, role: "bot", kind: "text", text: "ok", parentId: i ? `a${i - 1}` : "passed on" })),
  ]);
  const source = sliceBetween(readFileSync(new URL("./index.ts", import.meta.url), "utf8"), "function groupDispatchKey(", "function publicGroupState(", "server/index.ts");
  const key = evalSlice<(group: object) => string | null>({ store }, `${ts.transpile(source, { target: ts.ScriptTarget.ESNext })}; return groupDispatchKey;`, "group key");
  const count = countRows();
  expect(key({ threadId })).toBe("typed");
  expect(count).toEqual({ rows: 1, statements: 1 });
  store.messagesFor(threadId);
  expect(key({ threadId })).toBe("typed");
  expect(key({ threadId: "nobody typed here" })).toBeNull();
});

it("shows a search hit in a loaded chat without a look at every line", async () => {
  const { store, threadId } = longChat(3_000);
  store.activePath(threadId);
  let looks = 0;
  for (const row of store.messagesFor(threadId)) {
    const { id } = row;
    Object.defineProperty(row, "id", { enumerable: true, get: () => { looks++; return id; } });
  }
  const routes = createThreadRoutes({ dataDir: DATA_DIR, store, threadSyncGate: { enabled: false }, clientMessage: (message: unknown) => message } as unknown as Parameters<typeof createThreadRoutes>[0]);
  const { answer, res } = response();
  await routes.search(res, new URL(`http://localhost/search?q=m2990&threadId=${threadId}`));
  expect(JSON.parse(String(answer.body)).hits).toEqual([expect.objectContaining({ messageId: "m2990", onActivePath: true })]);
  expect(looks).toBeLessThan(200);
});

it("opens a picture by its own row", async () => {
  const { store, threadId } = longChat(3_000);
  const routes = createThreadRoutes({ dataDir: DATA_DIR, store, threadSyncGate: { enabled: false } } as unknown as Parameters<typeof createThreadRoutes>[0]);
  const { answer, res } = response();
  const count = countRows();
  await routes.messageImage({} as IncomingMessage, res, ["", threadId, "m5"] as RegExpMatchArray);
  expect(answer).toEqual({ status: 200, body: Buffer.from("AAAA", "base64") });
  expect(count.rows).toBeLessThan(10);
  expect(store.loaded(threadId)).toBe(false);
});

it.each([
  ["a version", (routes: ReturnType<typeof botRoutes>, res: ServerResponse, botId: string) => routes.activeBranch(post({ messageId: "old" }), res, ["", botId] as RegExpMatchArray)],
  ["a card", (routes: ReturnType<typeof botRoutes>, res: ServerResponse, botId: string) => routes.patchCard(post({ dismissed: true }), res, ["", botId, "m6"] as RegExpMatchArray)],
])("a click on %s reads a long chat off the serving thread", async (_, click) => {
  const { store, botId, threadId } = longChat(3_000);
  const { answer, res } = response();
  const count = countRows();
  await click(botRoutes(store), res, botId);
  expect(answer.status).toBe(200);
  expect(count.rows).toBeLessThan(50);
  expect(store.loaded(threadId)).toBe(true);
});

it.each([["before the click", [true]], ["while the click reads the chat", [false, true]]])("keeps the shown version for a saved send that gets ready %s", async (_, answers) => {
  const { store, botId, threadId } = longChat(100);
  const { answer, res } = response();
  const leaf = store.activeLeaf(threadId);
  await botRoutes(store, () => answers.shift() ?? true).activeBranch(post({ messageId: "old" }), res, ["", botId] as RegExpMatchArray);
  expect(answer).toEqual({ status: 409, body: JSON.stringify({ error: "the bot is working - stop it before switching versions" }) });
  expect(store.activeLeaf(threadId)).toBe(leaf);
});

it("finds the newest line under a version in a few passes over the chat", () => {
  const { store, threadId } = longChat(1_000);
  let reads = 0;
  for (const row of store.messagesFor(threadId)) {
    const { parentId } = row;
    Object.defineProperty(row, "parentId", { enumerable: true, configurable: true, get: () => (reads++, parentId) });
  }
  expect(store.setActiveLeaf(threadId, "old")).toBe("old answer");
  expect(store.setActiveLeaf(threadId, "m10")).toBe("m999");
  expect(store.setActiveLeaf(threadId, "m9")).toBe("m999");
  expect(store.setActiveLeaf(threadId, "gone")).toBeNull();
  expect(reads).toBeLessThan(20_000);
});
