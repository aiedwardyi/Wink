import { renameSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

// every reader the cold thread spawns counts its database opens into one shared slot
const opens = new Int32Array(new SharedArrayBuffer(4));
const counted = `data:text/javascript,${encodeURIComponent(`
import sqlite from "node:sqlite";
import { workerData } from "node:worker_threads";
const opens = new Int32Array(workerData.opens);
export * from "node:sqlite";
export class DatabaseSync extends sqlite.DatabaseSync { constructor(...args) { super(...args); Atomics.add(opens, 0, 1); } }
`)}`;
const counter = `data:text/javascript,${encodeURIComponent(`
import { registerHooks } from "node:module";
registerHooks({ resolve: (specifier, context, next) => specifier === "node:sqlite" && !context.parentURL?.startsWith("data:") ? { url: ${JSON.stringify(counted)}, shortCircuit: true } : next(specifier, context) });
`)}`;
vi.mock("node:worker_threads", async (actual) => {
  const threads = await actual<typeof import("node:worker_threads")>();
  class Counted extends threads.Worker {
    constructor(entry: string | URL, options: import("node:worker_threads").WorkerOptions = {}) {
      super(entry, { ...options, execArgv: [...(options.execArgv ?? []), "--import", counter], workerData: { opens: opens.buffer } });
    }
  }
  return { ...threads, Worker: Counted };
});

const { chatListPage, coldLoad } = await import("./cold-thread.ts");
const { applySyncedRows, closeMessageDb, messageDbFile } = await import("./message-db.ts");
const { Store } = await import("./store.ts");
type Message = import("./store.ts").Message;

afterEach(() => vi.restoreAllMocks());

const fresh = () => new Store(() => ({ instanceId: "claude", model: "opus" }));

// two full 1,024-row pages, then the empty page that ends the load
function longChat(): string {
  const bot = fresh().createBot({}, { seedMessages: false });
  applySyncedRows(bot.threadId, Array.from({ length: 2048 }, (_, n): Message => ({ id: `row-${n}`, at: n, role: "user", kind: "text", text: `row ${n}` })));
  return bot.threadId;
}

// only the reader may hold the file: the store's own handle closes first
function expectFileFree() {
  closeMessageDb();
  const file = messageDbFile();
  renameSync(file, `${file}.moved`);
  renameSync(`${file}.moved`, file);
}

describe("a cold load's database handle", () => {
  it("opens the database once for a load of many pages, with a chat page read between them", async () => {
    const threadId = longChat();
    await chatListPage(fresh(), threadId, 1);
    await new Promise((resolve) => setImmediate(resolve));
    const before = Atomics.load(opens, 0);
    const store = fresh();
    const [, page] = await Promise.all([coldLoad(store, threadId), chatListPage(fresh(), threadId, 50)]);
    expect(Atomics.load(opens, 0) - before).toBe(1);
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
