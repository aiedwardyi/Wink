import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import type { Message } from "./store.ts";
import { countRows } from "./testing/count-rows.ts";
import { testHome } from "./testing/test-home.ts";
import { createSyncEngine } from "./thread-sync-v2-engine.ts";

afterEach(() => vi.restoreAllMocks());

it("names the PC that wrote a line from one small read, and the leading version's when two PCs did", () => {
  const folder = join(testHome(), "synced");
  const scope = { botSyncId: "bot-1", threadId: "origin-thread" };
  const version = (seq: number, id: string, writer: string) => ({ seq, seen: {}, kind: "row", rowId: id, baseStamp: null, origin: writer,
    value: { id, role: "bot", kind: "launch", text: `Launched by ${writer}`, at: seq, parentId: null } });
  for (const writer of ["laptop", "desk"]) {
    const dir = join(folder, "threads-v2", scope.botSyncId, scope.threadId, writer);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "head.json"), JSON.stringify({ v: 2, threadId: scope.threadId, writerId: writer, generation: 1, sealedThrough: 0, firstSeq: 1, lastSeq: 2, seen: {},
      versions: [version(1, "both", writer), version(2, `only-${writer}`, writer)] }));
  }
  mkdirSync(DATA_DIR, { recursive: true });
  const engine = createSyncEngine({ dataDir: DATA_DIR, folder, deviceId: "here" });
  engine.pull(scope);
  expect(engine.variants(scope, "row", "both")).toHaveLength(2);
  for (const id of ["both", "only-laptop", "only-desk"]) expect(engine.rowOrigin(scope, id), id).toBe(engine.variants(scope, "row", id)[0]!.version.origin);
  expect(engine.rowOrigin(scope, "gone")).toBeNull();
  const count = countRows();
  expect(engine.rowOrigin(scope, "only-desk")).toBe("desk");
  expect(count).toEqual({ rows: 1, statements: 1 });
});

it("a mark on an open approval keeps the PC that can answer it", () => {
  const folder = join(testHome(), "approvals");
  const scope = { botSyncId: "bot", threadId: "approval" };
  const engine = createSyncEngine({ dataDir: DATA_DIR, folder, deviceId: "here" });
  const value: Message = { id: "ask", at: 1, role: "bot", kind: "options", card: { requestId: "r", tool: "Bash", title: "Allow?", subtitle: "", options: ["Allow", "Deny"] } };
  engine.commit(scope, [{ kind: "row", value, origin: "laptop" }]);
  engine.commit(scope, [{ kind: "row", value: { ...value, summarized: true } }]);
  expect(engine.rowOrigin(scope, value.id)).toBe("laptop");
});
