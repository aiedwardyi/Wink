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

const { chatListPage, coldLoad, coldMessagePage, findInChat, hitKey } = await import("./cold-thread.ts");
const { applySyncedRows, closeMessageDb, messageDatabase, messageDbFile } = await import("./message-db.ts");
const { BLOCK_ROWS } = await import("./search-index.ts");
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

it("marks Find hits across branches without reading the whole chat after each new line", async () => {
  const threadId = fresh().createBot({}, { seedMessages: false }).threadId;
  const row = (id: string, parentId: string | null, at: number, text = "lantern"): Message => ({ id, parentId, at, role: "user", kind: "text", text });
  const rows = Array.from({ length: BLOCK_ROWS }, (_, n) => row(`m${n}`, n ? `m${n - 1}` : null, n, n ? "ok" : "lantern"));
  const end = rows.length;
  applySyncedRows(threadId, [...rows, row("left", "m0", end), row("right", rows.at(-1)!.id, end)], "right");
  const store = fresh();
  await chatListPage(store, threadId, 50);
  const opened = handles.length;
  const find = async (expected: string[]) => {
    const before = Atomics.load(reads, 0);
    const { hits, shown } = await findInChat(threadId, "lantern", 5, { store, skip: new Set() });
    expect(hits.map(hit => shown.has(hitKey(hit)) ? hit.messageId : "-" + hit.messageId)).toEqual(expected);
    expect(store.loaded(threadId)).toBe(false);
    expect.soft(Atomics.load(reads, 0) - before).toBeLessThan(BLOCK_ROWS);
  };
  await find(["right", "-left", "m0"]);
  await chatListPage(store, threadId, 50);
  expect(handles).toHaveLength(opened);
  applySyncedRows(threadId, [row("m1", "m0", 1)]);
  await find(["right", "-left", "m1", "m0"]);
  applySyncedRows(threadId, [row("new", "left", end + 1)], "new");
  await find(["new", "-right", "left", "-m1", "m0"]);
  applySyncedRows(threadId, [row("left", "missing", end)]);
  await find(["new", "-right", "left", "-m1", "-m0"]);
});

it("reuses the branch between Find keystrokes while the chat's jumps are still missing", async () => {
  const { threadId } = fresh().createBot({}, { seedMessages: false });
  const rows = Array.from({ length: 2_000 }, (_, i): Message => ({
    id: `m${i}`, parentId: i ? `m${i - 1}` : null, at: 1000 + i, role: "bot", kind: "text",
    text: i === 5 ? "lantern alpha" : i === 10 ? "quartz beta" : `plain ${i}`,
  }));
  applySyncedRows(threadId, rows, rows.at(-1)!.id);
  messageDatabase().prepare("INSERT OR IGNORE INTO jumps_unread VALUES (?)").run(threadId);
  const store = fresh();
  const find = async (query: string) => (await findInChat(threadId, query, 10, { store, skip: new Set() })).hits.map(hit => hit.messageId);
  expect(await find("lantern")).toEqual(["m5"]);
  const before = Atomics.load(reads, 0);
  expect(await find("quartz")).toEqual(["m10"]);
  expect(Atomics.load(reads, 0) - before).toBeLessThan(rows.length);
});

it("serves another chat while the first Find is still reading", async () => {
  const { Worker } = await import("node:worker_threads");
  const store = fresh();
  const threadId = longChat();
  const other = longChat();
  await chatListPage(store, threadId, 50);
  let release!: () => void;
  let scanning: unknown, paging: unknown;
  const post = Worker.prototype.postMessage;
  const started = new Promise<void>(resolve => {
    vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: import("node:worker_threads").Worker, request, transfer) {
      if (request.threadId === other) paging = this;
      if (!request.find) return post.call(this, request, transfer);
      scanning = this;
      release = () => post.call(this, request, transfer);
      resolve();
    });
  });
  const find = findInChat(threadId, "row", 1, { store, skip: new Set() });
  await started;
  try {
    expect((await chatListPage(store, other, 50))?.messages.at(-1)?.id).toBe("row-2047");
    expect(paging).not.toBe(scanning);
  } finally {
    release();
  }
  expect((await find).hits[0].messageId).toBe("row-2047");
});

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
