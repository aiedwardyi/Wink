import { mkdirSync } from "node:fs";
import { StatementSync } from "node:sqlite";
import { expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { closeMessageDb, messageDatabase, storedHead, updateMessage } from "./message-db.ts";
import { createPaneOwners } from "./pane-owners.ts";
import type { Message } from "./store.ts";
import { workerPermissions } from "./worker-permissions.ts";

const LINES = 73_000;
const sessionOf = (i: number) => `${i.toString(16).padStart(8, "0")}-0000-4000-a000-000000000000`;
const old = Array.from({ length: 12 }, (_, i) => 100 + i * 10);

/** The rows the database hands out while `run` goes on. */
async function rowsRead(run: () => unknown) {
  let rows = 0;
  const { all, get } = StatementSync.prototype;
  const spies = [
    vi.spyOn(StatementSync.prototype, "all").mockImplementation(function (this: StatementSync, ...args) {
      const result = all.apply(this, args);
      rows += result.length;
      return result;
    }),
    vi.spyOn(StatementSync.prototype, "get").mockImplementation(function (this: StatementSync, ...args) {
      rows++;
      return get.apply(this, args);
    }),
  ];
  try { await run(); } finally { for (const spy of spies) spy.mockRestore(); }
  return rows;
}

it("ends the old rows of a chat of 73,000 lines, and opens its list, without reading the chat", async () => {
  mkdirSync(DATA_DIR, { recursive: true });
  const db = messageDatabase();
  const insert = db.prepare("INSERT INTO messages (thread_id, id, at, role, kind, text, json) VALUES ('large', ?, ?, ?, ?, ?, ?)");
  const rows = new Map<string, Message>();
  let parentId: string | null = null;
  db.exec("BEGIN");
  for (let i = 0; i < LINES; i++) {
    const started = old.includes(i) || i === 5;
    const row: Message = { id: `row${i}`, parentId, at: 10 + i, role: started ? "bot" : "user", kind: started ? "launch" : "text", text: started ? `Launched Job${i}\nSession: ${sessionOf(i)}` : `line ${i}` };
    insert.run(row.id, row.at, row.role, row.kind, row.text!, JSON.stringify(row));
    if (started) rows.set(row.id, row);
    parentId = row.id;
  }
  db.prepare("INSERT INTO thread_state (thread_id, active_leaf_id) VALUES ('large', ?)").run(parentId);
  db.exec("COMMIT");

  const patched: Array<[string, boolean | undefined]> = [];
  const panes = createPaneOwners({
    store: { activeLeaf: () => parentId, patchRow: (threadId, id, patch) => {
      const row = { ...rows.get(id)!, ...patch };
      updateMessage(threadId, row);
      patched.push([id, row.workerActivity?.open]);
      return row;
    } },
    caller: () => undefined, resolve: () => ({ instanceId: "test", driverKind: "test" }), room: (slot) => slot, launchedHere: () => () => true,
  });
  expect(await rowsRead(() => panes.started({ mode: "panes", at: LINES * 2, open: [sessionOf(5)] }))).toBeLessThan(200);
  expect(patched).toEqual([["row5", true], ...old.map((i) => [`row${i}`, false])]);

  closeMessageDb();
  messageDatabase();
  let list: Message[] = [];
  expect(await rowsRead(() => { list = workerPermissions("large", storedHead("large") ?? null); })).toBeLessThan(100);
  expect(list.map((row) => row.id)).toEqual(["row5"]);
});
