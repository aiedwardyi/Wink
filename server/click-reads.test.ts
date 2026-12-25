import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";

import { createBotChatRoutes } from "./bot-chat-routes.ts";
import { DATA_DIR } from "./config.ts";
import { applySyncedRows } from "./message-db.ts";
import { Store, type Message } from "./store.ts";
import { countRows } from "./testing/count-rows.ts";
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

function botRoutes(store: Store) {
  const noop = () => {};
  return createBotChatRoutes({ cfg: {}, threadSyncGate: { enabled: false }, store, registry: new Map(), closeOpenApprovals: noop, broadcast: noop, clientMessage: (message: unknown) => message, routines: { activeRunForBot: () => null } } as unknown as Parameters<typeof createBotChatRoutes>[0]);
}

const post = (body: object) => Readable.from([JSON.stringify(body)]) as IncomingMessage;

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
