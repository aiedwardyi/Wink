import type { ServerResponse } from "node:http";
import { afterEach, expect, it, vi } from "vitest";

import { coldEarlierRequests } from "./cold-thread.ts";
import { DATA_DIR } from "./config.ts";
import { applySyncedRows, setActiveLeaf } from "./message-db.ts";
import { Store, type Message } from "./store.ts";
import { countRows } from "./testing/count-rows.ts";
import { createThreadRoutes } from "./thread-routes.ts";

afterEach(() => vi.restoreAllMocks());

const fresh = () => new Store(() => ({ instanceId: "claude", model: "opus" }));
const ask = (i: number, answered: boolean): Partial<Message> => ({
  kind: "options", card: { title: "npm test", subtitle: "npm test", options: ["Allow", "Deny"], requestId: `request${i}`, tool: "Bash", ...(answered && { answered: "allow" }) },
});

/** One approval still waits above `closed` answered ones. */
function openChat(closed: number) {
  const { threadId } = fresh().createBot({}, { seedMessages: false });
  const rows = Array.from({ length: closed + 1 }, (_, i): Message => ({ id: `ask${i}`, parentId: i ? `ask${i - 1}` : null, at: i + 1, role: "bot", kind: "options", ...ask(i, i > 0) }));
  applySyncedRows(threadId, rows, rows.at(-1)!.id);
  const store = fresh();
  const count = countRows();
  const found = store.earlierRequests(threadId, rows.slice(-1), (row) => row.id);
  vi.restoreAllMocks();
  expect(found).toEqual(["ask0"]);
  return count.rows - closed;
}

it("looks for the branch of the waiting approval, not of every one answered long ago", () => {
  expect(openChat(1_000)).toBeLessThan(openChat(10) + 50);
});

/** The approval is the first line, and every second line above the page is a branch left behind. */
async function openBranched(size: number) {
  const { threadId } = fresh().createBot({}, { seedMessages: false });
  const rows = Array.from({ length: size }, (_, i): Message => ({ id: `r${i}`, parentId: i ? `r${Math.max(0, i - (i % 2 ? 1 : 2))}` : null, at: i + 1, role: "bot", kind: "text", text: "a line", ...(!i && ask(0, false)) }));
  applySyncedRows(threadId, rows, rows.at(-1)!.id);
  const routes = createThreadRoutes({
    store: fresh(), dataDir: DATA_DIR, threadSyncGate: { enabled: false }, pullSyncedThread: () => {}, DEFAULT_PAGE: 50, pageSize: Number, slimChatRow: () => (row: Message) => row, openRecord: () => ({ cursor: "s:1", chat: {} }),
  } as unknown as Parameters<typeof createThreadRoutes>[0]);
  let body = "";
  const res = { writeHead: () => {}, end: (text: string) => { body = text; } } as unknown as ServerResponse;
  const count = countRows();
  await routes.listMessages(res, ["", threadId], new URL("http://localhost/messages?limit=50"));
  vi.restoreAllMocks();
  const { chat } = JSON.parse(body) as { chat: { earlierRequests?: Message[] } };
  expect(chat.earlierRequests?.map((row) => row.id)).toEqual(["r0"]);
  return count.rows;
}

it("walks up to a waiting approval off the server thread when a long chat opens", async () => {
  expect(await openBranched(3_000)).toBeLessThan(await openBranched(300) + 50);
});

it("answers for the branch of the page when the chat moves to another during the walk", async () => {
  const { threadId } = fresh().createBot({}, { seedMessages: false });
  const row = (id: string, parentId: string | null, extra: Partial<Message> = {}): Message => ({ id, parentId, at: Number(id.slice(1)) + 1, role: "bot", kind: "text", text: id, ...extra });
  const alarm = ask(0, false);
  Object.assign(alarm.card!, { routineRequest: { version: 1, requestId: "a", botId: "b", threadId, createdAt: 1, operation: { action: "pause", routineId: "r", expectedUpdatedAt: 1 } } });
  const rows = [row("r0", null, alarm), row("r1", "r0", ask(1, false)), row("r2", "r1", { role: "user" }), row("r3", "r2"), row("r4", "r0")];
  applySyncedRows(threadId, rows, "r3");
  const store = fresh();
  const page = [rows[3]!];
  const id = (line: Message) => line.id;
  expect(store.earlierRequests(threadId, page, id)).toEqual(["r1"]);
  let moved = false;
  const moving: Parameters<typeof coldEarlierRequests>[0] = {
    earlierRequests: store.earlierRequests.bind(store) as Store["earlierRequests"],
    pathHead: (chat, head) => {
      const found = store.pathHead(chat, head);
      if (!moved) queueMicrotask(() => setActiveLeaf(threadId, "r4"));
      moved = true;
      return found;
    },
  };
  const found = await coldEarlierRequests(moving, threadId, page, id);
  expect(store.earlierRequests(threadId, page, id)).toEqual(["r0"]);
  expect(found).toEqual(["r1"]);
});

it("says a chat deleted during the walk is gone", async () => {
  const bot = fresh().createBot({}, { seedMessages: false });
  const row = (id: string, parentId: string | null, extra: Partial<Message> = {}): Message => ({ id, parentId, at: 1, role: "bot", kind: "text", text: id, ...extra });
  applySyncedRows(bot.threadId, [row("r0", null, ask(0, false)), row("r1", "r0"), row("r2", "r1")], "r2");
  const store = fresh();
  const head = store.pathHead.bind(store);
  store.pathHead = (...asked) => {
    queueMicrotask(() => store.deleteBot(bot.id));
    return head(...asked);
  };
  const routes = createThreadRoutes({
    store, dataDir: DATA_DIR, threadSyncGate: { enabled: false }, pullSyncedThread: () => {}, DEFAULT_PAGE: 50, pageSize: Number, slimChatRow: () => (line: Message) => line, openRecord: () => ({ cursor: "s:1", chat: {} }),
  } as unknown as Parameters<typeof createThreadRoutes>[0]);
  const res = { writeHead: vi.fn(), end: () => {} };
  await routes.listMessages(res as unknown as ServerResponse, ["", bot.threadId], new URL("http://localhost/messages?limit=1"));
  expect(res.writeHead.mock.calls[0]![0]).toBe(404);
});
