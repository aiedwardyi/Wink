import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { freshModules } from "./fresh-modules.ts";
import { removeTestData, testHome } from "./test-home.ts";

const threads: Worker[] = [];
const copies: WeakRef<object>[] = [];
process.on("worker", (worker) => threads.push(worker));

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(testHome(), "fresh-modules-"));
  vi.stubEnv("OMB_DATA_DIR", root);
});
afterEach(() => {
  vi.unstubAllEnvs();
  removeTestData(root);
});

async function boot() {
  freshModules();
  const { closeMessageDb, replaceThread } = await import("../message-db.ts");
  const { chatListPage } = await import("../cold-thread.ts");
  replaceThread("thread", [{ id: "line", at: 1, role: "user", kind: "text", text: "Hello", parentId: null }], "line");
  const read = vi.fn(() => chatListPage({ loaded: () => false }, "thread", 1));
  expect((await read())?.messages.map(row => row.id)).toEqual(["line"]);
  closeMessageDb();
  copies.push(new WeakRef(chatListPage));
}

describe("server copies a test loads", () => {
  it("each start a thread", async () => {
    await boot();
    await boot();
    expect(threads.map((thread) => thread.threadId > 0)).toEqual([true, true]);
  });

  it("leave no thread and no copy to the next test", async () => {
    expect(threads.map((thread) => thread.threadId)).toEqual([-1, -1]);
    freshModules();
    setFlagsFromString("--expose-gc");
    // SAFETY: the flag above gives every new context V8's gc function.
    const gc = runInNewContext("gc") as () => void;
    await new Promise((resolve) => setImmediate(resolve));
    gc();
    expect(copies.map((copy) => copy.deref())).toEqual([undefined, undefined]);
  });
});
