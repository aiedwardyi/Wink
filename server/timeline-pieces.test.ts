import type { ServerResponse } from "node:http";
import { afterEach, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { applySyncedRows } from "./message-db.ts";
import { Store, type Message } from "./store.ts";
import { createThreadRoutes } from "./thread-routes.ts";
import { TYPED_VALUES_HEADER } from "./typed-values.ts";

afterEach(() => vi.restoreAllMocks());

it("lets other requests in while a long chat's timeline checks an old summary", async () => {
  const fresh = () => new Store(() => ({ instanceId: "claude", model: "opus" }));
  const { threadId } = fresh().createBot({}, { seedMessages: false });
  const rows = Array.from({ length: 3_001 }, (_, i): Message => ({ id: `r${i}`, parentId: i ? `r${i - 1}` : null, at: i + 1, role: "user", kind: "text", text: `The hall holds ${1_000 + i} guests` }));
  rows.push({ id: "sum", parentId: "r3000", at: 3_002, role: "bot", kind: "compaction", compaction: {
    v: 1, summary: `What was said\n\n${TYPED_VALUES_HEADER}\n- 01-01 The hall holds 1007 guests\n- 01-01 A line of another branch 77`, coveredThroughId: "r3000", firstKeptId: null, contextWindow: 200_000, estimatedTokensBefore: 900, sourceMessageCount: 3_001,
  } });
  applySyncedRows(threadId, rows, "sum");
  const store = fresh();
  const routes = createThreadRoutes({ store, dataDir: DATA_DIR, threadSyncGate: { enabled: false }, pullSyncedThread: () => {} } as unknown as Parameters<typeof createThreadRoutes>[0]);

  // each typed line has its day written once per look
  let atOnce = 0, most = 0, done = false;
  const { getDate } = Date.prototype;
  vi.spyOn(Date.prototype, "getDate").mockImplementation(function (this: Date) {
    most = Math.max(most, ++atOnce);
    return getDate.call(this);
  });
  const turn = () => { atOnce = 0; if (!done) setImmediate(turn); };
  turn();
  let body = "";
  await routes.turns({ writeHead: () => {}, end: (text: string) => { body = text; } } as unknown as ServerResponse, ["", threadId]);
  done = true;
  expect((JSON.parse(body) as { ids: string[] }).ids).toHaveLength(3_001);
  expect(store.activePath(threadId).at(-1)!.compaction).toHaveProperty("summary", `What was said\n\n${TYPED_VALUES_HEADER}\n- 01-01 The hall holds 1007 guests`);
  expect(most).toBeGreaterThan(0);
  expect(most).toBeLessThan(600);
});
