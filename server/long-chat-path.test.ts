import { afterEach, expect, it, vi } from "vitest";

import { applySyncedRows } from "./message-db.ts";
import { Store, type Message } from "./store.ts";
import { workerEventsByPath } from "./thread-cache.ts";

afterEach(() => vi.restoreAllMocks());

const fresh = () => new Store(() => ({ instanceId: "claude", model: "opus" }));

/** Reads of the lines' links: a walk reads every one. */
function countLinks(rows: readonly Message[]) {
  const count = { reads: 0 };
  for (const row of rows) {
    const { parentId } = row;
    Object.defineProperty(row, "parentId", { enumerable: true, configurable: true, get: () => (count.reads++, parentId) });
  }
  return count;
}

const ids = (rows: readonly Message[]) => rows.map((row) => row.id);

it("keeps a long chat's walked path when one of its lines is written over", () => {
  const { threadId } = fresh().createBot({}, { seedMessages: false });
  const rows = Array.from({ length: 5_000 }, (_, i): Message => ({ id: `m${i}`, at: i, role: "bot", kind: i % 500 ? "text" : "launch", text: `line ${i}`, parentId: i ? `m${i - 1}` : null }));
  applySyncedRows(threadId, [...rows, { ...rows[10]!, id: "side", parentId: "m9" }]);
  const store = fresh();
  store.setActiveLeaf(threadId, "m4999");
  const before = store.activePath(threadId);
  const count = countLinks(store.messagesFor(threadId));
  store.patchMessage(threadId, "m4998", { text: "edited" });
  store.patchMessage(threadId, "m3", { kind: "launch" });
  store.patchMessage(threadId, "side", { text: "off the path" });
  const reads = count.reads;
  const path = store.activePath(threadId);
  expect(count.reads - reads).toBeLessThan(10);
  expect(path).not.toBe(before);
  expect(before[4_998]!.text).toBe("line 4998");
  expect(path[4_998]).toBe(store.row(threadId, "m4998"));
  expect(path[4_998]!.text).toBe("edited");
  expect(ids(path)).toEqual(ids(before));
  expect(ids(workerEventsByPath.get(path)!)).toEqual(["m0", "m3", ...Array.from({ length: 9 }, (_, i) => `m${(i + 1) * 500}`)]);
  const next = store.appendMessage(threadId, { role: "bot", kind: "text", text: "next" });
  expect(store.activePath(threadId).at(-1)).toBe(next);
});

it("switches between two last answers without reading every parent", () => {
  const { threadId } = fresh().createBot({}, { seedMessages: false });
  const rows = Array.from({ length: 1_000 }, (_, i): Message => ({ id: `m${i}`, at: i, role: "bot", kind: "text", text: "line", parentId: i ? `m${i - 1}` : null }));
  applySyncedRows(threadId, [...rows, { ...rows[999]!, id: "other" }], "other");
  const store = fresh();
  store.activePath(threadId);
  const count = countLinks(store.messagesFor(threadId));
  for (const id of ["m999", "other"]) {
    expect(store.setActiveLeaf(threadId, id)).toBe(id);
    expect(store.activePath(threadId).at(-1)?.id).toBe(id);
  }
  expect(count.reads).toBeLessThan(20);
});

it("walks a chat merged from two PCs without an index of every line", () => {
  const { threadId } = fresh().createBot({}, { seedMessages: false });
  // each block's parents are stored after it
  const order = Array.from({ length: 3_000 }, (_, i) => `m${i}`);
  const stored = Array.from({ length: 30 }, (_, block) => order.slice(block * 100, block * 100 + 100)).toReversed().flat();
  applySyncedRows(threadId, stored.map((id): Message => ({ id, at: 1, role: "bot", kind: "text", text: id, parentId: order[order.indexOf(id) - 1] ?? null })));
  const store = fresh();
  store.setActiveLeaf(threadId, "m2999");
  store.messagesFor(threadId);
  let entries = 0;
  const { set } = Map.prototype;
  vi.spyOn(Map.prototype, "set").mockImplementation(function (this: Map<unknown, unknown>, key, value) {
    entries++;
    return set.call(this, key, value);
  });
  const path = store.activePath(threadId);
  vi.restoreAllMocks();
  expect(ids(path)).toEqual(order);
  expect(entries).toBeLessThan(100);
});
