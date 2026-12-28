import { renameSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

// Every reader counts its database opens and rows returned by all().
const reads = new Int32Array(new SharedArrayBuffer(4));
const handles: { opens: number; closed: Promise<void> }[] = [];
const counted = `data:text/javascript,${encodeURIComponent(`
import sqlite from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
const reads = new Int32Array(workerData.reads);
const all = sqlite.StatementSync.prototype.all;
sqlite.StatementSync.prototype.all = function (...args) {
  const rows = all.apply(this, args);
  Atomics.add(reads, 0, rows.length);
  return rows;
};
export * from "node:sqlite";
export class DatabaseSync extends sqlite.DatabaseSync {
  constructor(...args) { super(...args); parentPort.postMessage("db-open"); }
  close() { super.close(); parentPort.postMessage("db-close"); }
}
`)}`;
const counter = `data:text/javascript,${encodeURIComponent(`
import { registerHooks } from "node:module";
registerHooks({ resolve: (specifier, context, next) => specifier === "node:sqlite" && !context.parentURL?.startsWith("data:") ? { url: ${JSON.stringify(counted)}, shortCircuit: true } : next(specifier, context) });
`)}`;
vi.mock("node:worker_threads", async (actual) => {
  const threads = await actual<typeof import("node:worker_threads")>();
  class Counted extends threads.Worker {
    constructor(entry: string | URL, options: import("node:worker_threads").WorkerOptions = {}) {
      super(entry, { ...options, execArgv: [...(options.execArgv ?? []), "--import", counter], workerData: { reads: reads.buffer } });
      const handle = { opens: 0, closed: Promise.resolve() };
      let release: () => void;
      this.on("message", (event: unknown) => {
        if (event === "db-open") {
          handle.opens++;
          handle.closed = new Promise<void>(resolve => { release = resolve; });
        } else if (event === "db-close") release();
      });
      handles.push(handle);
    }
  }
  return { ...threads, Worker: Counted };
});

const { chatListPage, coldLoad, coldMessagePage } = await import("./cold-thread.ts");
const { applySyncedRows, closeMessageDb, messageDbFile } = await import("./message-db.ts");
const { Store } = await import("./store.ts");
type Message = import("./store.ts").Message;

afterEach(() => vi.restoreAllMocks());

const fresh = () => new Store(() => ({ instanceId: "claude", model: "opus" }));

it.each([false, "room"] as const)("skips old questions when the page cannot need their answers (flat %s)", async (flat) => {
  const threadId = fresh().createBot({}, { seedMessages: false }).threadId;
  const rows = Array.from({ length: 500 }, (_, n): Message => ({
    id: `m${n}`, at: n, parentId: n ? `m${n - 1}` : null, role: "bot", kind: "options",
    card: { title: "Pick", subtitle: `Which pier ${n}?`, options: ["Yes"], askUser: true, answered: "Yes" },
  }));
  applySyncedRows(threadId, rows, "m499");
  const read = async (offscreen: boolean) => {
    const before = Atomics.load(reads, 0);
    const page = await chatListPage(fresh(), threadId, 50, offscreen ? {} : undefined, undefined, flat);
    expect(page?.messages).toEqual(rows.slice(offscreen ? -30 : -50));
    expect.soft(Atomics.load(reads, 0) - before).toBeLessThan(60);
  };
  await read(true);
  delete rows[499]!.card!.answered;
  applySyncedRows(threadId, [rows[499]!]);
  await read(false);
});

// two full 1,024-row pages, then the empty page that ends the load
function longChat(): string {
  const bot = fresh().createBot({}, { seedMessages: false });
  applySyncedRows(bot.threadId, Array.from({ length: 2048 }, (_, n): Message => ({ id: `row-${n}`, at: n, role: "user", kind: "text", text: `row ${n}` })));
  return bot.threadId;
}

it("reads a page of old rows without fetching the same rows again for their parents", async () => {
  const threadId = longChat();
  for (const page of [() => chatListPage(fresh(), threadId, 200), () => coldMessagePage(fresh(), threadId, null, 200, true)]) {
    const before = Atomics.load(reads, 0);
    const result = await page();
    expect(result && result !== "missing" && result.messages.map((row) => row.parentId)).toEqual(Array.from({ length: 200 }, (_, i) => `row-${1847 + i}`));
    expect.soft(Atomics.load(reads, 0) - before).toBe(201);
  }
});

// only the reader may hold the file: the store's own handle closes first
function expectFileFree() {
  closeMessageDb();
  const file = messageDbFile();
  renameSync(file, `${file}.moved`);
  renameSync(`${file}.moved`, file);
}

describe("a cold load's database handle", () => {
  it("opens once per worker when reading a chat page alongside a load of many pages", async () => {
    const threadId = longChat();
    await chatListPage(fresh(), threadId, 1);
    // The worker replies with the page before its idle close.
    await Promise.all(handles.map(handle => handle.closed));
    const before = handles.map(handle => handle.opens);
    const store = fresh();
    const [, page] = await Promise.all([coldLoad(store, threadId), chatListPage(fresh(), threadId, 50)]);
    await Promise.all(handles.map(handle => handle.closed));
    const opened = handles.map((handle, i) => handle.opens - (before[i] ?? 0));
    expect(opened.filter(Boolean)).toEqual([1, 1]);
    expect(page?.messages.at(-1)?.id).toBe("row-2047");
    expect(store.messagesFor(threadId)).toEqual(fresh().messagesFor(threadId));
    expectFileFree();
  });

  it("frees the file once a load stops early", async () => {
    const threadId = longChat();
    const store = fresh();
    const load = coldLoad(store, threadId);
    store.messagesFor(threadId);
    await load;
    expectFileFree();
  });
});
