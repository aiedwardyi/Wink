import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { Worker } from "node:worker_threads";
import { afterEach, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { createLiveCallRoutes } from "./live-call.ts";
import { OneCall } from "./one-call.ts";
import { Store } from "./store.ts";
import { pc, temp } from "./testing/thread-sync-v2-store-pcs.ts";
import { createThreadSyncV2Store } from "./thread-sync-v2-store.ts";

const { postMessage } = Worker.prototype;
const held: Array<() => void> = [];
const release = () => held.splice(0).forEach((send) => send());

afterEach(() => {
  vi.restoreAllMocks();
  release();
});

const fresh = (threadCacheChars?: number) => new Store(() => ({ instanceId: "test", model: "test" }), threadCacheChars ? { threadCacheChars } : undefined);

/** Says one line to the bot's open chat; what the chat's own read and `also` ask of a worker is held back. */
function speak(store: Store, id: string, threadId: string, text: string, also = (_request: { method?: string }) => false) {
  const answer = { status: 0, ids: [] as string[] };
  const routes = createLiveCallRoutes({ store, dataDir: DATA_DIR, calls: new OneCall(() => {}), cfg: {}, taskPacket: () => null });
  const say = () => {
    const req = Readable.from([JSON.stringify({ callId: "c-0123456789ab", lines: [{ id: "voice-1", who: "user", text }], threadId })]) as IncomingMessage;
    const res = { writeHead: (code: number) => { answer.status = code; }, end: (body: string) => { answer.ids = JSON.parse(body).ids; }, setHeader() {} } as unknown as ServerResponse;
    return routes(req, res, ["", id, "lines"] as unknown as RegExpMatchArray);
  };
  vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, request) {
    const send = () => postMessage.call(this, request);
    if ("after" in request || also(request)) held.push(send);
    else send();
  });
  /** Until so many requests stand held back or answered. */
  const stand = (count: number) => vi.waitFor(() => expect(held.length + Number(answer.status > 0)).toBe(count), { timeout: 5_000 });
  return { answer, say, stand };
}

/** The line a spoken "Yes, that city." is saved under when another PC's edit comes at the same moment. */
async function spokenUnder(comes: "before the edit" | "while the edit waits for a worker") {
  const folder = temp();
  let store = fresh();
  const { id, threadId } = store.createBot({}, { seedMessages: false });
  const target = { botId: id, botSyncId: "bot" };
  const open = () => createThreadSyncV2Store({
    store, dataDir: DATA_DIR, deviceId: "a", folder: () => folder, enabled: () => true,
    target: (key) => store.taskByThread(id, key) ? target : null, bots: () => [target],
    running: () => false, project: (message) => message, imported: () => {}, maintenance: () => {},
  })!;
  let sync = open();
  try {
    const asked = store.appendMessage(threadId, { role: "user", kind: "text", text: "Book Seoul" });
    await sync.flush(threadId);
    const other = pc(folder, "b");
    for (const method of ["poll", "open", "pull"]) await other.call(method, { threadId });
    await sync.close();
    store.flushSaves();
    store = fresh();
    sync = open();
    await other.call("branch", { threadId, id: asked.id, text: "Book Busan" });
    // a question still open has the page ask a worker before it lands
    await other.call("append", { threadId, patch: { role: "bot", kind: "options", card: { title: "Trip", subtitle: "Which day?", askUser: true, options: ["Friday", "Saturday"] } } });
    await other.call("flush", { threadId });
    expect(store.loaded(threadId)).toBe(false);

    const receive = async () => {
      await sync.pull(threadId);
      await sync.settle(threadId);
    };
    const waits = comes === "while the edit waits for a worker";
    const { answer, say, stand } = speak(store, id, threadId, "Yes, that city.", ({ method }) => waits && method === "settledQuestions");
    const edit = waits ? receive() : undefined;
    if (edit) await stand(1);
    const line = say();
    await stand(edit ? 2 : 1);
    vi.restoreAllMocks();
    if (!edit) await receive();
    release();
    await Promise.all([line, edit]);
    expect(answer.status).toBe(200);
    await sync.settle(threadId);
    const rows = fresh().messagesFor(threadId);
    expect(rows.some((row) => row.text === "Book Busan")).toBe(true);
    return rows.filter((row) => row.call?.line === "voice-1").map((row) => rows.find(({ id }) => id === row.parentId)?.text ?? row.parentId);
  } finally {
    vi.restoreAllMocks();
    release();
    await sync.close();
  }
}

it("saves a spoken line under what it answered when another PC's edit comes at the same moment", async () => {
  expect(await spokenUnder("before the edit")).toEqual(["Book Seoul"]);
}, 20_000);

it("saves a spoken line that comes while the edit waits for a worker under what it answered", async () => {
  expect(await spokenUnder("while the edit waits for a worker")).toEqual(["Book Seoul"]);
}, 20_000);

it("keeps the first line said in an empty chat when a newer chat comes from another PC at the same moment", async () => {
  const folder = temp();
  const store = fresh(600);
  const { id, threadId } = store.createBot({}, { seedMessages: false });
  expect(store.messagesFor(threadId)).toEqual([]);
  // two other chats push the empty one out of memory
  for (let i = 0; i < 2; i++) store.appendMessage(store.createBot({}, { seedMessages: false }).threadId, { role: "bot", kind: "text", text: "x".repeat(300) });
  expect(store.loaded(threadId)).toBe(false);
  const target = { botId: id, botSyncId: "bot" };
  const sync = createThreadSyncV2Store({
    store, dataDir: DATA_DIR, deviceId: "a", folder: () => folder, enabled: () => true,
    target: (key) => store.taskByThread(id, key) ? target : null, bots: () => [target],
    running: () => false, project: (message) => message, maintenance: () => {},
    imported: (botId, newer) => { if (newer) store.followNewestTask(botId); },
  })!;
  try {
    const other = pc(folder, "b");
    await other.call("append", { text: "New subject" });
    await other.call("flush");
    const { answer, say, stand } = speak(store, id, threadId, "Buy the tickets tomorrow.");
    const line = say();
    await stand(1);
    vi.restoreAllMocks();
    await sync.poll();
    release();
    await line;
    expect(answer.ids).toHaveLength(1);
    store.flushSaves();
    expect(fresh().messagesFor(threadId).map(({ text }) => text)).toEqual(["Buy the tickets tomorrow."]);
  } finally {
    vi.restoreAllMocks();
    release();
    await sync.close();
  }
}, 20_000);
