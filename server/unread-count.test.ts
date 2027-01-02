import { afterEach, expect, it, vi } from "vitest";

import { applySyncedRows, messageDatabase, unreadPathBackOn } from "./message-db.ts";
import { earlierRepliesOn } from "./room-page.ts";
import { Store, type Message } from "./store.ts";
import { countRows } from "./testing/count-rows.ts";

afterEach(() => vi.restoreAllMocks());

const chat = () => new Store(() => ({ instanceId: "claude", model: "opus" })).createBot({}, { seedMessages: false }).threadId;
const row = (id: string, parentId: string | null, at: number, kind: "text" | "activity" = "text"): Message => ({
  id, parentId, at, role: "bot", ...(kind === "text" ? { kind, text: id } : { kind, tool: { name: "Read" } }),
});

/** `old` lines were read, 300 came since; one of those has a second version nobody sees. */
function countUnread(old: number) {
  const threadId = chat();
  const rows = Array.from({ length: old + 300 }, (_, i) => row(`m${i}`, i ? `m${i - 1}` : null, i + 1, i % 10 ? "activity" : "text"));
  applySyncedRows(threadId, [...rows, row("second", `m${old}`, old + 20)], rows.at(-1)!.id);
  const page = rows.slice(-100);
  const count = countRows();
  const found = earlierRepliesOn(messageDatabase(), threadId, {
    before: page[0]!.id, readAt: old, seen: page.filter((line) => line.kind === "text").length, turns: [], pageSize: 100, page: { ids: page.map((line) => line.id) },
  });
  vi.restoreAllMocks();
  return { replies: found.count, rows: count.rows };
}

it("counts what is new in an unread chat without reading the lines read long ago", () => {
  const short = countUnread(2_000);
  const long = countUnread(20_000);
  expect(short.replies).toBe(20);
  expect(long.replies).toBe(20);
  expect(long.rows).toBeLessThan(short.rows + 100);
});

it("counts a line on the page that hangs above a step which is not on it", () => {
  const threadId = chat();
  const rows = [row("top", null, 11), row("page", "top", 12), row("step", "page", 13, "activity"), row("end", "step", 14)];
  applySyncedRows(threadId, rows, "end");
  expect(earlierRepliesOn(messageDatabase(), threadId, { before: "page", readAt: 10, seen: 1, turns: [], pageSize: 2, page: { ids: ["page", "end"] } }))
    .toEqual({ before: "end", readAt: 10, count: 2 });
});

it("goes on past a line deleted while it counts", () => {
  const threadId = chat();
  const rows = Array.from({ length: 12 }, (_, i) => row(`m${i}`, i ? `m${i - 1}` : null, i + 1));
  applySyncedRows(threadId, rows, "m11");
  const found: string[] = [];
  for (const { id } of unreadPathBackOn(messageDatabase(), threadId, new Set(["m11"]), 6)) {
    found.push(id);
    if (id === "m9") messageDatabase().prepare("DELETE FROM messages WHERE thread_id = ? AND id = 'm8'").run(threadId);
  }
  expect(found).toEqual(["m11", "m10", "m9", "m7", "m6"]);
});
