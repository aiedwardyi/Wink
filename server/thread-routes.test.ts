import { readFileSync, statSync, writeFileSync } from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BotTrash } from "./bot-trash.ts";
import { chatListPage, coldPageBefore, coldSummarySection, indexChats, openedOn } from "./cold-thread.ts";
import { DATA_DIR } from "./config.ts";
import { lateWorkerStatus } from "./late-worker-status.ts";
import { withoutTaker } from "./line-taker.ts";
import { appendMessage, applySyncedRows, closeMessageDb, deleteThread, messageDbFile, replaceThread, searchMessages, setActiveLeaf, withMessageTransaction } from "./message-db.ts";
import { RoutineManager } from "./routines.ts";
import { appendRoomEntry, closeRoomsDb, createRoom } from "./rooms/db.ts";
import { closeJoinedDb, myRoomBotThreads, saveMyRoomBot, setMyRoomBotTurn } from "./rooms/joined.ts";
import { windowRow, writeRoomEntry } from "./rooms/mirror.ts";
import { searchIndexFile } from "./search-index.ts";
import { redactBotAuthored, Store, usesRoomOrder, type GroupRecord, type Message } from "./store.ts";
import { evalSlice, sliceBetween } from "./testing/source-slice.ts";
import { createThreadRoutes } from "./thread-routes.ts";
import { removeTestData } from "./testing/test-home.ts";
import { removeRows } from "./testing/remove-rows.ts";
import { workerRows } from "./thread-sync.ts";
import { createThreadSyncV2Gate } from "./thread-sync-v2-gate.ts";
import type { SyncChange } from "./thread-sync-v2.ts";
import { clientUsageNote, usagePc } from "./usage-pc.ts";
import { unreadWorkerPage, workerPage } from "./worker-permissions.ts";

function pager(openRecord?: (threadId: string) => { cursor: string; chat: object }) {
  vi.useFakeTimers();
  const messagePage = vi.fn(() => ({ messages: [], hasMore: true }));
  const route = createThreadRoutes({
    dataDir: DATA_DIR, store: { botByThread: () => ({}), groupByThread: () => undefined, loaded: () => true, messagesFor: () => [{ id: "cursor" }], oldFileWaits: () => false },
    threadSyncGate: { enabled: false }, pullSyncedThread: vi.fn(), DEFAULT_PAGE: 50,
    pageSize: (raw: string | null) => raw === null ? undefined : Math.min(Number(raw), 200), messagePage, messageWindow: vi.fn(() => ({ messages: [], hasMore: false })), openRecord,
  } as unknown as Parameters<typeof createThreadRoutes>[0]);
  let body = "";
  const request = async (query: string) => {
    let status = 0;
    const res = { writeHead: (code: number) => { status = code; }, end: (text: string) => { body = text; } } as unknown as ServerResponse;
    await route.listMessages(res, ["", "thread"] as RegExpMatchArray, new URL(`http://localhost/messages?${query}`));
    return status;
  };
  return { request, messagePage, body: () => JSON.parse(body), error: () => JSON.parse(body).error as string };
}

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

it("names the chat and the last frame before its newest page, and only there", async () => {
  const seen: string[] = [];
  const { request, messagePage, body } = pager((threadId) => { seen.push("record"); return { cursor: "s:7", chat: { threadId, activeLeafId: "end" } }; });
  messagePage.mockImplementation(() => { seen.push("page"); return { messages: [], hasMore: true }; });
  await request("limit=200");
  expect(body()).toEqual({ messages: [], hasMore: true, cursor: "s:7", chat: { threadId: "thread", activeLeafId: "end" } });
  await request("limit=200&before=cursor");
  expect(body()).toEqual({ messages: [], hasMore: true });
  expect(seen).toEqual(["record", "page", "page"]);
});

describe("older message batches", () => {
  it("returns five bounded pages in one request", async () => {
    const { request, messagePage } = pager();
    expect(await request("limit=200&before=cursor&pages=5")).toBe(200);
    expect(messagePage).toHaveBeenCalledExactlyOnceWith("thread", 1000, "cursor", null);
  });

  it("reaches as far up from the end for a chat that was read further back", async () => {
    const { request, messagePage } = pager();
    expect(await request("limit=200&pages=2")).toBe(200);
    expect(messagePage).toHaveBeenCalledExactlyOnceWith("thread", 400, null, null);
  });

  it("keeps ordinary pages bounded", async () => {
    const { request, messagePage } = pager();
    expect(await request("limit=1000&before=cursor")).toBe(200);
    expect(messagePage).toHaveBeenCalledExactlyOnceWith("thread", 200, "cursor", null);
  });

  it.each(["pages=0&before=cursor", "pages=6&before=cursor", "pages=1.5&before=cursor", "pages=no&before=cursor", "around=cursor&pages=5"])("rejects an invalid batch: %s", async (query) => {
    const { request, messagePage } = pager();
    expect(await request(query)).toBe(400);
    expect(messagePage).not.toHaveBeenCalled();
  });

  it.each(["before=cursor&around=cursor", "before=cursor&around=cursor&pages=5", "before=cursor&around=cursor&pages=9"])("names the before and around clash first: %s", async (query) => {
    const { request, error } = pager();
    expect(await request(query)).toBe(400);
    expect(error()).toBe("before and around cannot be combined");
  });
});

describe("pages of an unloaded chat", () => {
  const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  const body = sliceBetween(source, "const MESSAGE_PAGE_MAX =", "// ── SSE fan-out", "server/index.ts");
  const js = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;

  function savedChat(pullSyncedThread = vi.fn(async (_id: string) => {}), v2 = true) {
    const fresh = () => new Store(() => ({ instanceId: "claude", model: "opus" }));
    const writer = fresh();
    const { threadId } = writer.createBot({ name: "Saved" }, { seedMessages: false });
    const rows = Array.from({ length: 401 }, (_, i): Message => ({
      id: `r${i}`, parentId: i ? `r${i - 1}` : null, role: "bot", kind: "text", text: `line ${i}`, at: i,
    }));
    Object.assign(rows[400]!, { kind: "screen", png: "pixels", mime: "image/png", mailbox: { key: "private" }, pasted: [[0, 1]] });
    replaceThread(threadId, rows, "r400");
    const store = fresh();
    const threadSyncGate = createThreadSyncV2Gate(DATA_DIR, v2 ? "1" : "0");
    const pages = evalSlice<Partial<Parameters<typeof createThreadRoutes>[0]>>({
      store, threadSyncGate, DATA_DIR, profileSyncSettings: { deviceId: "here" }, threadSyncV2: undefined,
      clientUsageNote, usagePc, withoutTaker, redactBotAuthored, windowRow, workerRows, workerPage, openedOn, syncedDevices: () => [{ deviceId: "there", name: "Home PC" }],
    }, js + "return { DEFAULT_PAGE, pageSize, messagePage, messageWindow, clientMessage, slimChatRow: id => chatRow(id, slimMessage) };", "message pages");
    // SAFETY: The slice supplies the page handlers and projection used by listMessages.
    const route = createThreadRoutes({ ...pages, store, dataDir: DATA_DIR, threadSyncGate, pullSyncedThread } as Parameters<typeof createThreadRoutes>[0]);
    const ended: string[] = [];
    async function request(query: string, id = threadId) {
      const res = new ServerResponse(new IncomingMessage(new Socket()));
      const end = vi.spyOn(res, "end");
      await route.listMessages(res, ["", id], new URL(`http://localhost/messages?${query}`));
      const page: { messages?: Message[]; lines?: Message[]; hasMore?: boolean } = JSON.parse(String(end.mock.calls[0]![0]));
      ended.push(query);
      return { status: res.statusCode, ...page, ids: page.messages?.map(row => row.id) };
    }
    const list = sliceBetween(source, "const open = req.headers[OPEN_CHAT_HEADER]", 'if (typeof open === "string")', "server/index.ts");
    const openChat = (open?: string, limit = 50) => evalSlice<Promise<{ messages: Message[]; hasMore: boolean; earlierRequests?: Message[] }>>({
      store, threadId, limit, req: { headers: { open } }, OPEN_CHAT_HEADER: "open", chatListPage, lateWorkerStatus, clientMessage: undefined, messagePage: pages.messagePage,
      chatRow: pages.slimChatRow, slimMessage: undefined, unreadWorkerPage, usesRoomOrder,
    }, ts.transpileModule(list, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText + 'return page({ id: "chat", threadId }, store.activeLeaf(threadId));', "chat list");
    return { store, threadId, rows, request, ended, route, pullSyncedThread, openChat };
  }

  it("brings waiting approvals with a clipped page without moving them into the transcript", async () => {
    const { store, threadId, openChat, rows } = savedChat();
    const card = { title: "Allow?", subtitle: "Read", options: ["Allow", "Deny"], tool: "Read", requestId: "read" };
    applySyncedRows(threadId, [{ ...rows[1]!, kind: "options", card }, { ...rows[2]!, kind: "options", card: { ...card, answered: "deny" } }]);
    for (const loaded of [false, true]) {
      if (loaded) {
        const tail = store.messagesFor(threadId).slice(-50);
        const path = vi.spyOn(store, "activePath");
        expect(store.earlierRequests(threadId, tail, row => row.id)).toEqual(["r1"]);
        expect(path).not.toHaveBeenCalled();
        path.mockRestore();
      }
      const page = await openChat("chat");
      expect(page.messages).toHaveLength(50);
      expect(page.earlierRequests?.map(row => row.id)).toEqual(["r1"]);
      expect(store.loaded(threadId)).toBe(loaded);
    }
  });

  it("leaves a passed alarm above the opening page when the typed line is up there too", async () => {
    const { store, threadId, openChat, rows } = savedChat();
    const card: Message["card"] = { title: "Pause Brief?", subtitle: "Brief", options: ["Confirm", "Cancel"], tool: "manage_routine", requestId: "a",
      routineRequest: { version: 1, requestId: "a", botId: "b", threadId, createdAt: 1, operation: { action: "pause", routineId: "r", expectedUpdatedAt: 1 } } };
    applySyncedRows(threadId, [{ ...rows[1]!, kind: "options", card }, { ...rows[2]!, role: "user", text: "Next" }]);
    expect((await openChat("chat")).earlierRequests ?? []).toEqual([]);
    store.messagesFor(threadId);
    expect((await openChat("chat")).earlierRequests ?? []).toEqual([]);
  });

  it("leaves a passed alarm of a room alone when every answer below it was written side by side", async () => {
    const { store, threadId, rows } = savedChat();
    const card: Message["card"] = { title: "Pause Brief?", subtitle: "Brief", options: ["Confirm", "Cancel"], tool: "manage_routine", requestId: "a",
      routineRequest: { version: 1, requestId: "a", botId: "b", threadId, createdAt: 1, operation: { action: "pause", routineId: "r", expectedUpdatedAt: 1 } } };
    applySyncedRows(threadId, [{ ...rows[1]!, kind: "options", card }, { ...rows[2]!, role: "user", text: "Next" }, ...rows.slice(3, 400).map(row => ({ ...row, parentId: "r1" })), { ...rows[400]!, parentId: "r1" }]);
    vi.spyOn(store, "groupByThread").mockReturnValue({ id: "room", threadId } as GroupRecord);
    expect(store.earlierRequests(threadId, rows.slice(-50), row => row.id) ?? []).toEqual([]);
    store.messagesFor(threadId);
    expect(store.earlierRequests(threadId, rows.slice(-50), row => row.id) ?? []).toEqual([]);
  });

  it("keeps an older pause when the newer proposal belongs to a different branch", async () => {
    const { threadId, openChat, rows } = savedChat();
    const pause = (index: number, parentId: string): Message => ({
      ...rows[index]!, parentId, kind: "options", card: {
        title: "Pause Brief?", subtitle: "Brief", options: ["Confirm", "Cancel"], tool: "manage_routine", requestId: String(index),
        routineRequest: { version: 1, requestId: String(index), botId: "b", threadId, createdAt: index, operation: { action: "pause", routineId: "r", expectedUpdatedAt: 1 } },
      },
    });
    applySyncedRows(threadId, [pause(1, "r0"), pause(2, "r1"), { ...rows[3]!, parentId: "r1" }]);
    expect((await openChat("chat")).earlierRequests?.map(row => row.id)).toEqual(["r1"]);
  });

  it("answers a list refresh with messages=0 without requesting a saved chat's page", async () => {
    const { store, threadId, openChat } = savedChat();
    const reads = vi.spyOn(Worker.prototype, "postMessage");
    try {
      expect(await openChat(undefined, 0)).toEqual({ messages: [], hasMore: true });
      expect(store.loaded(threadId)).toBe(false);
      expect(reads.mock.calls.filter(([request]) => request.threadId === threadId)).toHaveLength(0);
    } finally {
      reads.mockRestore();
    }
  });

  it("puts the first chat back on top when the person returns before its fetch finishes", async () => {
    const { store, threadId, request, pullSyncedThread } = savedChat();
    const other = store.createBot({}, { seedMessages: false });
    let release!: () => void;
    const pending = new Promise<void>(done => { release = done; });
    pullSyncedThread.mockImplementation(() => pending);
    try {
      for (const id of [threadId, other.threadId, threadId]) await request("limit=0", id);
      expect(pullSyncedThread.mock.calls.map(([id]) => id)).toEqual([threadId, other.threadId, threadId]);
    } finally { release(); }
  });

  it("waits for the latest pull when opening a line after switching away and back", async () => {
    const { store, threadId, request, pullSyncedThread } = savedChat();
    const other = store.createBot({}, { seedMessages: false });
    let finish!: () => void, receive!: () => void;
    const first = new Promise<void>(done => { finish = done; });
    const latest = new Promise<void>(done => { receive = done; });
    pullSyncedThread.mockImplementationOnce(() => first).mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
      await latest;
      store.applySyncChanges(store.botByThread(threadId)!.id, threadId, [
        { cursor: 1, kind: "row", rowId: "incoming", value: { id: "incoming", parentId: "r400", role: "bot", kind: "text", text: "from home", at: 401 }, conflict: false },
        { cursor: 2, kind: "head", rowId: "", value: "incoming", conflict: false },
      ]);
    });
    const earlier = request("around=r399");
    await request("limit=0", other.threadId);
    await request("limit=0");
    finish();
    await earlier;
    const link = store.appendMessage(other.threadId, { role: "user", kind: "text", text: "look here" });
    const page = request("around=incoming");
    await request(`around=${link.id}`, other.threadId);
    receive();
    expect(await page).toMatchObject({ status: 200, ids: expect.arrayContaining(["incoming"]) });
  });

  it("opens an empty chat before its pull ends, and shows what the pull brings", async () => {
    const { store, threadId, request, pullSyncedThread } = savedChat();
    const bot = store.createBot({}, { seedMessages: false });
    const empty = bot.threadId;
    let receive!: () => void;
    const latest = new Promise<void>(done => { receive = done; });
    pullSyncedThread.mockImplementation(async (id) => {
      await latest;
      store.applySyncChanges(bot.id, id, [
        { cursor: 1, kind: "row", rowId: "incoming", value: { id: "incoming", parentId: null, role: "bot", kind: "text", text: "from home", at: 401 }, conflict: false },
        { cursor: 2, kind: "head", rowId: "", value: "incoming", conflict: false },
      ]);
    });
    expect(await request("limit=50", empty)).toMatchObject({ status: 200, ids: [], hasMore: false });
    const shown: string[] = [];
    store.onChange((change) => { if (change.type === "message" && change.imported) shown.push(change.message.id); });
    // no frame carries the rows of a chat that is not its bot's open one
    vi.spyOn(store, "botByThread").mockReturnValue({ ...bot, threadId });
    const older = request("limit=50", empty);
    receive();
    expect((await older).ids).toEqual(["incoming"]);
    expect(shown).toEqual(["incoming"]);
  });

  it("searches the chat after its incoming lines land, leaving global search alone", async () => {
    const { store, threadId, route, pullSyncedThread } = savedChat();
    pullSyncedThread.mockImplementation(async (id) => {
      store.appendMessage(id, { role: "bot", kind: "text", text: "blueberry" });
    });
    const res = new ServerResponse(new IncomingMessage(new Socket()));
    const end = vi.spyOn(res, "end");
    await route.search(res, new URL(`http://localhost/search?q=blueberry&threadId=${threadId}`));
    expect(pullSyncedThread).toHaveBeenCalledExactlyOnceWith(threadId);
    expect(JSON.parse(String(end.mock.calls[0]![0])).hits).toHaveLength(1);
    await route.search(new ServerResponse(new IncomingMessage(new Socket())), new URL("http://localhost/search?q=blueberry"));
    expect(pullSyncedThread).toHaveBeenCalledTimes(1);
  });

  it("looks for an older page's first line from the newest line back", async () => {
    const { store, threadId, request } = savedChat();
    let looks = 0;
    for (const row of store.messagesFor(threadId)) {
      const { id } = row;
      Object.defineProperty(row, "id", { enumerable: true, get: () => { looks++; return id; } });
    }
    expect((await request("limit=10&before=r390")).ids).toEqual(Array.from({ length: 10 }, (_, i) => `r${380 + i}`));
    expect(looks).toBeLessThan(200);
  });

  it.each(["edit", "join"])("pages back on a phone that only prepends unknown rows (%s)", async (kind) => {
    const { store, threadId, rows, request, openChat } = savedChat();
    const saved = rows.slice(0, 150);
    saved[100]!.parentId = "r49";
    if (kind === "join") saved[50]!.parentId = "r149";
    replaceThread(threadId, saved, "r99");
    for (const loaded of [false, true]) {
      if (loaded) store.messagesFor(threadId);
      expect((await openChat("chat")).messages.some((row) => row.id === "r99")).toBe(true);
      let held = (await openChat()).messages.map((row) => row.id);
      for (const before of ["r100", "r50"]) {
        expect(held[0]).toBe(before);
        const page = await request(`limit=50&before=${held[0]}`);
        held = [...page.ids!.filter((id) => !held.includes(id)), ...held];
        expect(page.hasMore).toBe(before === "r100");
      }
      expect(held).toEqual(saved.map((row) => row.id));
      expect(store.loaded(threadId)).toBe(loaded);
    }
  });

  it("serves a committed cold page and earlier rows while a different pull is blocked", async () => {
    vi.useRealTimers();
    let release!: () => void;
    const other = new Promise<void>(resolve => { release = resolve; });
    const { store, threadId, rows, request, ended, pullSyncedThread } = savedChat(vi.fn(() => other.then(() => {})));
    const all = vi.spyOn(store, "messagesFor");
    const ids = rows.map(row => row.id);
    const queries = ["limit=200", "limit=200&before=r201", "limit=200&before=missing"];
    const replies = Promise.all(queries.map(query => request(query)));
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      expect((await chatListPage(store, threadId, 200))?.messages.map(row => row.id)).toEqual(ids.slice(201));
      expect((await coldPageBefore(store, threadId, "r201", 200))?.messages.map(row => row.id)).toEqual(ids.slice(1, 201));
      await Promise.race([replies, new Promise(resolve => { watchdog = setTimeout(() => resolve("blocked"), 3000); })]);
      expect([...ended].sort(), "responses before release").toEqual([...queries].sort());
      const [latest, earlier, missing] = await replies;
      expect(latest).toMatchObject({ status: 200, ids: ids.slice(201), hasMore: true });
      expect(latest!.messages!.at(-1)).toEqual({ id: "r400", at: 400, parentId: "r399", text: "line 400", role: "bot", kind: "screen", hasImage: true });
      expect(earlier).toMatchObject({ status: 200, ids: ids.slice(1, 201), hasMore: true });
      expect(missing?.status).toBe(404);
      expect(store.loaded(threadId)).toBe(false);
      expect(all).not.toHaveBeenCalled();
      expect(pullSyncedThread).toHaveBeenCalledExactlyOnceWith(threadId);
    } finally {
      clearTimeout(watchdog);
      release();
      await replies;
    }
  });

  it("reads the newest page off disk while chat sync v2 is off, the same as from the loaded chat", async () => {
    const { store, threadId, rows, request } = savedChat(undefined, false);
    const all = vi.spyOn(store, "messagesFor");
    const cold = await request("limit=200");
    expect(cold).toMatchObject({ status: 200, ids: rows.slice(201).map(row => row.id), hasMore: true });
    expect(all).not.toHaveBeenCalled();
    expect(store.loaded(threadId)).toBe(false);
    store.messagesFor(threadId);
    expect(await request("limit=200")).toEqual(cold);
  });

  it("keeps the physical cursor through the final page, batches and jumps", async () => {
    const { request, store, threadId } = savedChat();
    expect(await request("limit=200&before=r1")).toMatchObject({ status: 200, ids: ["r0"], hasMore: false });
    expect(await request("before=r0")).toMatchObject({ status: 200, ids: [], hasMore: false });
    expect(await request("limit=0")).toMatchObject({ status: 200, ids: [], hasMore: true });
    expect(await request("limit=0&before=r1")).toMatchObject({ status: 200, ids: [], hasMore: true });
    expect(await request("limit=2&before=r5&pages=2")).toMatchObject({ ids: ["r1", "r2", "r3", "r4"], hasMore: true });
    expect(await request("limit=3&around=r2")).toMatchObject({ ids: ["r1", "r2", "r3"] });
    expect(await request("before=r1&around=r2")).toMatchObject({ status: 400 });
    expect(await request("limit=-1")).toMatchObject({ status: 400 });
    expect(await request("limit=2&pages=2")).toMatchObject({ ids: ["r397", "r398", "r399", "r400"], hasMore: true });
    expect(store.loaded(threadId)).toBe(false);
  });

  it("imports a legacy transcript and keeps warm reads available after a failed refresh", async () => {
    const { threadId, request, store, rows, pullSyncedThread } = savedChat();
    deleteThread(threadId);
    writeFileSync(join(DATA_DIR, `messages-${threadId}.json`), JSON.stringify(rows.slice(0, 3)));
    expect(await request("before=r2")).toMatchObject({ ids: ["r0", "r1"] });
    expect(store.loaded(threadId)).toBe(true);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failure = new Error("offline");
    pullSyncedThread.mockRejectedValueOnce(failure);
    expect(await request("limit=1")).toMatchObject({ ids: ["r2"], hasMore: true });
    expect(warn).toHaveBeenCalledWith("chat sync v2: pull failed", failure);
    expect(await request("before=missing")).toMatchObject({ status: 404 });
    expect(pullSyncedThread).toHaveBeenCalledTimes(3);
  });

  describe("with lines a join put far from where they are saved", () => {
    const ids = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `r${from + i}`);

    function joined(...order: string[][]) {
      const chat = savedChat();
      const shown = order.flat();
      replaceThread(chat.threadId, chat.rows.map((row) => ({ ...row, parentId: shown[shown.indexOf(row.id) - 1] ?? null })), shown.at(-1)!);
      const scroll = async () => {
        const first = await chat.request("limit=150");
        const missing = shown.findLast((id) => !first.ids!.includes(id));
        const next = await chat.request(`limit=150&before=${first.ids![0]}&from=${missing}`);
        return { first: first.ids, next: next.ids, lines: next.lines?.map((row) => row.id) };
      };
      return { ...chat, scroll };
    }

    it.each([
      ["saved early and shown last", [ids(0, 50), ids(100, 401), ids(50, 100)], { first: [...ids(251, 252), ...ids(50, 100), ...ids(252, 401)], next: ids(101, 251), lines: undefined }],
      ["saved last and shown first", [ids(351, 401), ids(0, 351)], { first: [...ids(251, 252), ...ids(201, 251), ...ids(252, 401)], next: ids(101, 251), lines: ids(51, 101) }],
    ])("sends those %s with the page that shows them, loaded or not", async (_, order, pages) => {
      const { store, threadId, scroll } = joined(...order);
      expect(await scroll()).toEqual(pages);
      expect(store.loaded(threadId)).toBe(false);
      store.messagesFor(threadId);
      expect(await scroll()).toEqual(pages);
    });

    it("sends a team room, and a window that names no line, the saved rows alone", async () => {
      const { store, threadId, request } = joined(ids(351, 401), ids(0, 351));
      const sent = async (query: string) => {
        const page = await request(query);
        return { ids: page.ids, lines: page.lines };
      };
      const group = vi.spyOn(store, "groupByThread");
      for (const loaded of [false, true]) {
        if (loaded) store.messagesFor(threadId);
        expect(store.loaded(threadId)).toBe(loaded);
        // SAFETY: The page only checks the host and its active thread.
        group.mockReturnValue({ threadId, hosted: { roomId: "r1" } } as ReturnType<Store["groupByThread"]>);
        expect(await sent("limit=150")).toEqual({ ids: ids(251, 401) });
        expect(await sent("limit=150&before=r251&from=r200")).toEqual({ ids: ids(101, 251) });
        group.mockReturnValue(undefined);
        expect(await sent("limit=150&before=r251")).toEqual({ ids: ids(101, 251) });
      }
    });
  });

  it("answers with an error while an old chat file does not read", async () => {
    const { threadId, request, rows } = savedChat();
    deleteThread(threadId);
    const file = join(DATA_DIR, `messages-${threadId}.json`);
    writeFileSync(file, "[{");
    expect(await request("limit=50")).toMatchObject({ status: 500, error: "Could not read chat history." });
    writeFileSync(file, JSON.stringify(rows.slice(0, 3)));
    expect(await request("limit=50")).toMatchObject({ status: 200, ids: ["r0", "r1", "r2"], hasMore: false });
  });

  function duringPage(write: () => void) {
    const emit = Worker.prototype.emit;
    const spy = vi.spyOn(Worker.prototype, "emit").mockImplementation(function (this: Worker, event: string | symbol, ...args: unknown[]) {
      // SAFETY: The reader's message replies carry the page in value.
      const value = (args[0] as { value?: { messages?: Message[] } } | undefined)?.value;
      if (event === "message" && value?.messages) {
        spy.mockRestore();
        write();
      }
      return emit.call(this, event, ...args);
    });
  }
  afterEach(() => vi.restoreAllMocks());

  it("uses the committed rows and permission state when sync changes a page in flight", async () => {
    const { store, threadId, rows, request } = savedChat();
    const close: Message = { ...rows[1]!, at: 401, kind: "note", workerSessionId: "abc00001-first", workerPermission: "closed", text: "[pane abc00001] [Check] PERMISSION CLOSED: Done" };
    const ask: Message = { ...rows[399]!, kind: "note", workerPermission: "open", text: "[pane abc00001] [Check] PERMISSION: Review", mailbox: { key: "private" }, workerSessionId: "abc00001-first", origin: "there" };
    duringPage(() => applySyncedRows(threadId, [close, ask]));
    const page = await request("limit=2");
    expect(page.messages?.[0]).toMatchObject({ id: "r399", workerPermissionSettled: true, remoteWorker: true, workerPc: "Home PC" });
    expect(page.messages![0]).not.toHaveProperty("mailbox");
    expect(store.loaded(threadId)).toBe(false);
  });

  it("keeps a rolled back edit out of a cold page", async () => {
    const { threadId, request, rows, store } = savedChat();
    duringPage(() => {
      expect(() => withMessageTransaction(db => {
        applySyncedRows(threadId, [{ ...rows[1]!, text: "pending" }], "r1", db);
        throw new Error("rollback");
      })).toThrow("rollback");
    });
    expect((await request("limit=1&before=r2")).messages).toMatchObject([{ id: "r1", text: "line 1" }]);
    expect(store.loaded(threadId)).toBe(false);
  });

  it("rejects a cursor deleted while the reader was paging", async () => {
    const { store, threadId, request } = savedChat();
    duringPage(() => withMessageTransaction(db => db.prepare("DELETE FROM messages WHERE thread_id = ? AND id = ?").run(threadId, "r201")));
    expect(await request("before=r201")).toMatchObject({ status: 404, ids: undefined });
    expect(store.loaded(threadId)).toBe(false);
  });

  it("uses a newly loaded chat if it changed before the worker replied", async () => {
    const { store, threadId, request } = savedChat();
    duringPage(() => {
      store.messagesFor(threadId);
      store.appendMessage(threadId, { role: "user", kind: "text", text: "newest" });
    });
    expect((await request("limit=1")).messages).toMatchObject([{ text: "newest", parentId: "r400" }]);
    expect(store.loaded(threadId)).toBe(true);
  });

  it("drops a deleted conversation before sending the worker reply", async () => {
    const { store, threadId, request } = savedChat();
    const bot = store.botByThread(threadId)!;
    duringPage(() => store.deleteBot(bot.id));
    expect(await request("limit=2")).toMatchObject({ status: 404, ids: undefined });
    expect(store.loaded(threadId)).toBe(false);
  });

  it("includes a new active branch in the tail of the chat still open", async () => {
    const { store, threadId, request } = savedChat();
    duringPage(() => setActiveLeaf(threadId, "r10"));
    const tail = await request("limit=200");
    expect(tail.ids).toHaveLength(211);
    expect(tail.ids).toContain("r10");
    expect(tail.ids?.at(-1)).toBe("r400");
    expect(store.loaded(threadId)).toBe(false);
  });

  it("keeps a late physical tail separate from the selected chat and its active path", async () => {
    const { store, threadId, request, route } = savedChat();
    const next = store.createBot({ name: "Next" }, { seedMessages: false });
    const row = store.appendMessage(next.threadId, { role: "user", kind: "text", text: "new" });
    let selected: ReturnType<typeof request> | undefined;
    duringPage(() => {
      setActiveLeaf(threadId, "r10");
      selected = request("limit=1", next.threadId);
    });
    const tail = await request("limit=200");
    expect(await selected).toMatchObject({ ids: [row.id] });
    expect(route.openThread()).toBe(next.threadId);
    expect(tail.ids?.at(-1)).toBe("r400");
    expect(tail.hasMore).toBe(true);
    expect(store.findHead(threadId)).toBe("r10");
    expect(tail.ids).not.toContain("r10");
    expect(store.loaded(threadId)).toBe(false);
  });

  it("pages off disk without loading the whole chat", async () => {
    const writer = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const bot = writer.createBot({ name: "Long" }, { seedMessages: false });
    for (let i = 0; i < 300; i++) writer.appendMessage(bot.threadId, { role: i % 30 ? "bot" : "user", kind: "text", text: `line ${i}`, at: i });
    const ids = writer.messagesFor(bot.threadId).map((message) => message.id);
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const messagePage = (threadId: string, limit: number, before: string) => {
      const all = store.messagesFor(threadId);
      const stop = all.findIndex((message) => message.id === before);
      return { messages: all.slice(Math.max(0, stop - limit), stop), hasMore: stop > limit };
    };
    const slimChatRow = vi.fn((threadId: string) => {
      expect(threadId).toBe(bot.threadId);
      return (message: Message) => ({ ...message, projected: true });
    });
    const route = createThreadRoutes({
      dataDir: DATA_DIR, store, threadSyncGate: { enabled: false }, pullSyncedThread: vi.fn(), DEFAULT_PAGE: 50,
      pageSize: (raw: string | null) => raw === null ? undefined : Math.min(Number(raw), 200), slimChatRow, messagePage,
    } as unknown as Parameters<typeof createThreadRoutes>[0]);
    let body = "";
    const res = { writeHead: () => {}, end: (text: string) => { body = text; } } as unknown as ServerResponse;

    await route.listMessages(res, ["", bot.threadId] as RegExpMatchArray, new URL(`http://localhost/messages?limit=50&before=${ids[250]}&pages=2`));

    expect(store.loaded(bot.threadId)).toBe(false);
    const page = JSON.parse(body);
    expect(page.messages.map((message: { id: string }) => message.id)).toEqual(ids.slice(150, 250));
    expect(page.hasMore).toBe(true);
    expect(page.messages.every((row: { projected: boolean }) => row.projected)).toBe(true);
    expect(slimChatRow).toHaveBeenCalledTimes(1);
    await route.listMessages(res, ["", bot.threadId] as RegExpMatchArray, new URL("http://localhost/messages?limit=50&before=" + ids[150]));
    expect(slimChatRow).toHaveBeenCalledTimes(2);
    expect(JSON.parse(body).messages.map((row: Message) => row.id)).toEqual(ids.slice(100, 150));
    expect(store.loaded(bot.threadId)).toBe(false);
  });
});

describe("turn index of an unloaded chat", () => {
  async function turnsOf(store: Store, threadId: string) {
    const route = createThreadRoutes({ dataDir: DATA_DIR, store, threadSyncGate: { enabled: false }, pullSyncedThread: vi.fn() } as unknown as Parameters<typeof createThreadRoutes>[0]);
    let body = "";
    let status = 0;
    const res = { writeHead: (code: number) => { status = code; }, end: (text: string) => { body = text; } } as unknown as ServerResponse;
    const answered = route.turns(res, ["", threadId] as RegExpMatchArray);
    const loadedAtOnce = store.loaded(threadId);
    await answered;
    return { loadedAtOnce, status, turns: JSON.parse(body) };
  }

  it.each(["edit", "branch", "delete"])("answers from the current chat after a mid-rail %s", async (change) => {
    const fresh = () => new Store(() => ({ instanceId: "claude", model: "opus" }));
    const { id, threadId } = fresh().createBot({}, { seedMessages: false });
    const rows = Array.from({ length: 600 }, (_, i): Message => ({
      id: `r${i}`, parentId: i ? `r${i - 1}` : null, role: "user", kind: "text", text: `Order ${i}`, at: i * 1000,
    }));
    applySyncedRows(threadId, rows, "r599");
    const store = fresh();
    store.activePath(threadId);
    let tick = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => tick += 10);
    try {
      setImmediate(() => {
        if (change === "delete") store.deleteBot(id);
        else if (change === "branch") store.branchMessage(threadId, "r11", "Other order");
        else store.patchMessage(threadId, "r3", { text: "Revised order" });
      });
      const { status, turns } = await turnsOf(store, threadId);
      if (change === "delete") {
        expect(status).toBe(404);
        expect(turns.ids).toBeUndefined();
      } else {
        expect(turns.ids).toHaveLength(change === "branch" ? 12 : 600);
        expect(turns.words[change === "branch" ? 11 : 3]).toBe(change === "branch" ? "Other order" : "Revised order");
      }
    } finally {
      clock.mockRestore();
    }
  });

  it("lets other requests through while building the rail of a loaded chat", async () => {
    const fresh = () => new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const { threadId } = fresh().createBot({}, { seedMessages: false });
    const messages = Array.from({ length: 40_000 }, (_, i): Message => ({
      id: `m${i}`, parentId: i ? `m${i - 1}` : null, at: i * 1000, role: "user", kind: "text", text: `Order ${i}`,
    }));
    const store = fresh();
    store.adopt(threadId, { messages, activeLeafId: messages.at(-1)!.id, chars: 4_000_000 });
    let answered = false;
    setImmediate(() => { answered = true; });
    const { turns } = await turnsOf(store, threadId);
    expect(turns.ids).toHaveLength(messages.length);
    expect(answered).toBe(true);
  });

  it("loads the chat without holding other requests", async () => {
    const writer = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const bot = writer.createBot({ name: "Long" }, { seedMessages: false });
    for (let i = 0; i < 300; i++) writer.appendMessage(bot.threadId, { role: i % 3 ? "bot" : "user", kind: "text", text: `line ${i}`, at: i * 1000 });
    const loaded = await turnsOf(writer, bot.threadId);

    const cold = await turnsOf(new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" })), bot.threadId);

    expect(cold.loadedAtOnce).toBe(false);
    expect(loaded.turns.ids).toHaveLength(100);
    expect(cold.turns).toEqual(loaded.turns);
  });
});

describe("media of an unloaded chat", () => {
  afterEach(closeRoomsDb);

  async function mediaOf(store: Store, threadId: string) {
    const route = createThreadRoutes({ dataDir: DATA_DIR, store, threadSyncGate: { enabled: false }, pullSyncedThread: vi.fn() } as unknown as Parameters<typeof createThreadRoutes>[0]);
    let body = "";
    const res = { writeHead: () => {}, end: (text: string) => { body = text; } } as unknown as ServerResponse;
    const answered = route.media(res, ["", threadId] as RegExpMatchArray, new URL("http://localhost/media"));
    const loadedAtOnce = store.loaded(threadId);
    await answered;
    const { v: _v, ...list } = JSON.parse(body);
    return { loadedAtOnce, list };
  }

  it("loads the chat without holding other requests", async () => {
    removeTestData(DATA_DIR);
    const writer = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const bot = writer.createBot({ name: "Long" }, { seedMessages: false });
    for (let i = 0; i < 300; i++) writer.appendMessage(bot.threadId, { role: i % 3 ? "bot" : "user", kind: "text", text: i % 7 ? `line ${i}` : `[shot-${i}.png](C:\\w\\shot-${i}.png)`, at: i * 1000 });
    const loaded = await mediaOf(writer, bot.threadId);

    const cold = await mediaOf(new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" })), bot.threadId);

    expect(cold.loadedAtOnce).toBe(false);
    expect(loaded.list.ids.length).toBeGreaterThan(20);
    expect(cold.list).toEqual(loaded.list);
  });

  const fresh = () => new Store(() => ({ instanceId: "test", model: "test" }));
  const plainRows = () => Array.from({ length: 5_200 }, (_, i): Message => ({
    id: `m${i}`, parentId: i ? `m${i - 1}` : null, at: 1000 + i, role: "bot", kind: "text", text: `plain ${i}`,
  }));

  it("includes a guest's upload and a teammate's bare file path before the group loads", async () => {
    removeTestData(DATA_DIR);
    const writer = fresh();
    const bot = writer.createBot({}, { seedMessages: false });
    const room = createRoom("HostedRoom");
    const { threadId } = writer.createGroup("HostedGroup", [bot.id], false, undefined, undefined, { roomId: room.id });
    const entry = appendRoomEntry(room.id, {
      author: { kind: "person", id: "visitor-1", name: "Guest" },
      text: "Guest picture",
      files: [{ id: "vf-1", name: "guest.png", type: "image/png", bytes: 42, sha256: "abc" }],
    });
    const rows = plainRows();
    rows[10] = { id: "m10", parentId: "m9", at: 1010, role: "bot", kind: "note", noteType: "visitor", quiet: true, roomEntryId: entry.id };
    rows[20] = {
      ...rows[20]!, text: "See C:\\repo\\plan.md",
      author: { kind: "bot", id: "peer-1", name: "Peer", owner: "teammate-1" },
      roomLinks: { "C:\\repo\\plan.md": { id: "rl-1", name: "plan.md", type: "text/markdown", bytes: 88, sha256: "def" } },
    };
    applySyncedRows(threadId, rows, "m5199");
    await indexChats();

    const { list } = await mediaOf(fresh(), threadId);
    const loaded = fresh();
    loaded.activePath(threadId);
    const full = await mediaOf(loaded, threadId);
    expect(full.list.ids).toEqual(["m20", "m10"]);
    expect(list).toEqual(full.list);
  });

  it("skips empty media pages after a helper adds a plain note", async () => {
    removeTestData(DATA_DIR);
    const { threadId } = fresh().createBot({}, { seedMessages: false });
    applySyncedRows(threadId, plainRows(), "m5199");
    await indexChats();
    appendMessage(threadId, { id: "m5200", parentId: "m5199", at: 9999, role: "bot", kind: "note", text: "[pane 00000001] plain step" });

    const requests = vi.spyOn(Worker.prototype, "postMessage");
    try {
      expect((await mediaOf(fresh(), threadId)).list.ids).toEqual([]);
      expect(requests.mock.calls.filter(([request]) => request && "media" in request)).toHaveLength(0);
    } finally {
      requests.mockRestore();
    }
  });

  it("skips empty media pages after indexing and finds a picture added to an old line", async () => {
    removeTestData(DATA_DIR);
    const store = new Store(() => ({ instanceId: "test", model: "test" }));
    const { threadId } = store.createBot({}, { seedMessages: false });
    const rows = Array.from({ length: 8_200 }, (_, i): Message => ({
      id: `m${i}`, parentId: i ? `m${i - 1}` : null, at: i, role: "bot", kind: "text", text: "plain",
    }));
    rows[1] = { ...rows[1]!, kind: "note", text: "[pane abcd1234] [Files] Read the folder." };
    rows[2] = { ...rows[2]!, role: "user", text: "[todo] Read the files." };
    applySyncedRows(threadId, rows, rows.at(-1)!.id);
    const cold = new Store(() => ({ instanceId: "test", model: "test" }));
    expect((await mediaOf(cold, threadId)).list.ids).toEqual([]);
    const requests = vi.spyOn(Worker.prototype, "postMessage");
    try {
      await indexChats();
      await coldSummarySection(["body"], 10);
      const worker = (key: string) => requests.mock.contexts[requests.mock.calls.findIndex(([request]) => key in request)];
      expect(worker("emptyMedia")).toBeDefined();
      expect(worker("emptyMedia")).not.toBe(worker("section"));
      expect((await mediaOf(cold, threadId)).list.ids).toEqual([]);
      expect(requests.mock.calls.filter(([request]) => request.media)).toHaveLength(0);
    } finally {
      requests.mockRestore();
    }
    applySyncedRows(threadId, [{ ...rows[0]!, kind: "screen", image: "example.png" }]);
    expect((await mediaOf(cold, threadId)).list.ids).toEqual(["m0"]);
    await indexChats();
    expect((await mediaOf(cold, threadId)).list.ids).toEqual(["m0"]);
    expect(cold.loaded(threadId)).toBe(false);
  });

  it("returns only media candidates from a long cold chat", async () => {
    removeTestData(DATA_DIR);
    const selection = () => ({ instanceId: "test", model: "test" });
    const { threadId } = new Store(selection).createBot({}, { seedMessages: false });
    const rows: Message[] = Array.from({ length: 16_385 }, (_, i) => ({
      id: `m${i}`, parentId: i ? `m${i - 1}` : null, at: i * 1000, role: "bot", kind: "text",
      text: i % 8192 ? "plain" : `[shot](C:/shots/${i}.png)`,
    }));
    applySyncedRows(threadId, rows, rows.at(-1)!.id);
    const store = new Store(selection);
    const look = vi.spyOn(store, "look");
    const requests = vi.spyOn(Worker.prototype, "postMessage");
    try {
      const [first, second] = await Promise.all([mediaOf(store, threadId), mediaOf(store, threadId)]);
      expect(first.list.ids).toEqual(["m16384", "m8192", "m0"]);
      expect(second.list).toEqual(first.list);
      expect(look).not.toHaveBeenCalled();
      expect(store.loaded(threadId)).toBe(false);
      expect(requests.mock.calls.filter(([request]) => request.threadId === threadId && request.release)).toHaveLength(1);
    } finally {
      requests.mockRestore();
    }
  });

  it.each(["private", "group", "hosted"])("matches the full %s path across legacy rows and branches", async (chat) => {
    removeTestData(DATA_DIR);
    const fresh = () => new Store(() => ({ instanceId: "test", model: "test" }));
    const writer = fresh();
    const bot = writer.createBot({}, { seedMessages: false });
    const room = chat === "hosted" ? { roomId: "room" } : undefined;
    const threadId = chat === "private" ? bot.threadId : writer.createGroup("Group", [bot.id], false, undefined, undefined, room).threadId;
    const rows = Array.from({ length: 8200 }, (_, n): Message => ({ id: `m${n}`, at: n * 1000, role: "bot", kind: "text", text: "plain" }));
    rows[0]!.text = "![old][p]\n\n[p]: https://example.test/old.png";
    rows[1]!.text = "[linked]`code`(C:/files/linked.png)";
    rows[2] = { ...rows[2]!, kind: "screen", image: "C:/att/screen.webp" };
    rows[3] = { ...rows[3]!, role: "user", text: '<attached-image path="C:/att/up.png" /><attached-file path="C:/files/a.txt" name="a.txt" size="17" />' };
    rows[4] = { ...rows[4]!, text: "![plot](/plot.png)", pictures: { "/plot.png": "saved.png" } };
    rows[5] = { ...rows[5]!, text: "[hidden](C:/hidden.png)", summarized: true };
    rows[6] = { ...rows[6]!, text: "[echo](C:/echo.png)", roomEcho: { groupId: "elsewhere" } };
    rows[7]!.roomFiles = [
      { id: "photo", name: "photo.png", type: "image/png", bytes: 20, sha256: "x" },
      { id: "clip", name: "clip.bin", type: "video/mp4", bytes: 40, sha256: "x" },
      { id: "gone", name: "gone.pdf", type: "application/pdf", bytes: 10, sha256: "x", deleted: true },
    ];
    rows[8198]!.text = "[inactive](C:/inactive.png)";
    rows[8199] = { ...rows[8199]!, parentId: "m8197", text: "[again](C:/files/linked.png)" };
    applySyncedRows(threadId, rows, "m8199");
    await indexChats();
    const cold = fresh();
    const { list } = await mediaOf(cold, threadId);
    const full = fresh();
    full.activePath(threadId);
    expect(list).toEqual((await mediaOf(full, threadId)).list);
    expect(list.kind).toBe(room ? "lursafau" : "lsafau");
    expect(cold.loaded(threadId)).toBe(false);
  });

  it("drops partial media when a branch changes during the read", async () => {
    removeTestData(DATA_DIR);
    const fresh = () => new Store(() => ({ instanceId: "test", model: "test" }));
    const { threadId } = fresh().createBot({}, { seedMessages: false });
    const rows = Array.from({ length: 9000 }, (_, n): Message => ({ id: `m${n}`, at: n, role: "bot", kind: "text", text: "plain" }));
    rows[0]!.text = "[root](C:/root.png)";
    rows[8999]!.text = "[old](C:/old.png)";
    applySyncedRows(threadId, rows, "m8999");
    const emit = Worker.prototype.emit;
    const spy = vi.spyOn(Worker.prototype, "emit").mockImplementation(function (this: Worker, event: string | symbol, ...args: unknown[]) {
      // SAFETY: The reader's message replies carry the page in value.
      const value = (args[0] as { value?: { messages?: Message[] } } | undefined)?.value;
      if (event === "message" && value?.messages?.[0]?.id === "m8999") {
        spy.mockRestore();
        applySyncedRows(threadId, [], "m0");
      }
      return emit.call(this, event, ...args);
    });
    try {
      expect((await mediaOf(fresh(), threadId)).list.name).toEqual(["root.png"]);
    } finally {
      spy.mockRestore();
    }
  });

  function threeChats() {
    removeTestData(DATA_DIR);
    const writer = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const threads = ["A", "B", "C"].map((name) => writer.createBot({ name }, { seedMessages: false }).threadId);
    for (const threadId of threads) for (let i = 0; i < 100; i++) writer.appendMessage(threadId, { role: i % 3 ? "bot" : "user", kind: "text", text: i % 7 ? `line ${i}` : `[shot-${i}.png](C:\\w\\shot-${i}.png)`, at: i * 1000 });
    // a cache with room for no chat beyond the two newest
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }), { threadCacheChars: 1 });
    const route = createThreadRoutes({ dataDir: DATA_DIR, store, threadSyncGate: { enabled: false }, pullSyncedThread: vi.fn() } as unknown as Parameters<typeof createThreadRoutes>[0]);
    const ask = async (threadId: string, v?: string) => {
      let body = "";
      const res = { writeHead: () => {}, end: (text: string) => { body = text; } } as unknown as ServerResponse;
      await route.media(res, ["", threadId] as RegExpMatchArray, new URL(`http://localhost/media${v ? `?v=${v}` : ""}`));
      return JSON.parse(body);
    };
    return { store, threads, ask };
  }

  it("keeps the chats in use when a look ahead finds no room", async () => {
    const { store, threads: [a, b, c], ask } = threeChats();
    store.messagesFor(a!);
    store.messagesFor(b!);

    expect((await ask(c!)).ids.length).toBeGreaterThan(5);

    expect([a, b, c].map((threadId) => store.loaded(threadId!))).toEqual([true, true, false]);
  });

  it("answers a held list without reading a chat that was pushed out", async () => {
    const { store, threads: [a, b, c], ask } = threeChats();
    const { v } = await ask(c!);
    store.messagesFor(a!);
    store.messagesFor(b!);

    expect(await ask(c!, v)).toEqual({ v });

    expect(store.loaded(c!)).toBe(false);
  });
});

describe("search", () => {
  it("returns live hits past a trashed bot's", async () => {
    removeTestData(DATA_DIR);
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const routines = new RoutineManager({
      file: join(DATA_DIR, "routines.json"),
      botState: () => "ready",
      createTask: () => null,
      startTurn: async () => {},
      startChatTurn: async () => {},
    });
    const live = store.createBot({ name: "Live" }, { seedMessages: false });
    const trashed = store.createBot({ name: "Trashed" }, { seedMessages: false });
    for (let i = 0; i < 3; i++) store.appendMessage(live.threadId, { role: "user", kind: "text", text: `kiwi live ${i}`, at: 1_000 + i });
    for (let i = 0; i < 50; i++) store.appendMessage(trashed.threadId, { role: "user", kind: "text", text: `kiwi trashed ${i}`, at: 2_000 + i });
    new BotTrash(store, routines).trash(trashed.id);
    const route = createThreadRoutes({ dataDir: DATA_DIR, store, clientMessage: (message: unknown) => message } as unknown as Parameters<typeof createThreadRoutes>[0]);
    let body = "";
    const res = { writeHead: () => {}, end: (text: string) => { body = text; } } as unknown as ServerResponse;

    await route.search(res, new URL("http://localhost/search?q=kiwi"));

    expect(JSON.parse(body).hits.map((hit: { botId: string }) => hit.botId)).toEqual([live.id, live.id, live.id]);
  });

  it("quotes a sent file by its name, over all chats and in one", async () => {
    removeTestData(DATA_DIR);
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const bot = store.createBot({ name: "Live" }, { seedMessages: false });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: 'Picnic basket\n\n<attached-file path="C:\\Temp\\attachments\\b290883e.txt" name="cups.txt" size="20" type="text/plain" />' });
    const route = createThreadRoutes({ dataDir: DATA_DIR, store, clientMessage: (message: unknown) => message } as unknown as Parameters<typeof createThreadRoutes>[0]);
    const search = async (query: string) => {
      let body = "";
      const res = { writeHead: () => {}, end: (text: string) => { body = text; } } as unknown as ServerResponse;
      await route.search(res, new URL(`http://localhost/search?${query}`));
      return JSON.parse(body).hits;
    };

    for (const where of ["", `&threadId=${bot.threadId}&view=chips`]) {
      expect(await search(`q=cups${where}`)).toMatchObject([{ snippet: "Picnic basket cups.txt", matchStart: 14, matchLength: 4, matches: 1 }]);
      expect(await search(`q=b290883e${where}`)).toEqual([]);
    }
  });

  it("keeps room work out of search but includes routines, hidden bots and the visible answer", async () => {
    removeTestData(DATA_DIR);
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const bot = store.createBot({ name: "Live" }, { seedMessages: false });
    const hidden = store.createBot({ name: "Hidden" }, { seedMessages: false });
    store.patchBot(hidden.id, { hidden: true });
    const routine = store.createTask(bot.id, "Routine", false)!;
    const room = store.createTask(bot.id, "Room work", false)!;
    const group = store.createGroup("Team", [bot.id]);
    const threadRoutes = createThreadRoutes({ dataDir: DATA_DIR, store, clientMessage: (message: unknown) => message } as unknown as Parameters<typeof createThreadRoutes>[0]);
    const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const call = sliceBetween(source, "threadRoutes.search(", ");", "search route");
    const search = async (query: string) => {
      let body = "";
      const res = { writeHead: () => {}, end: (text: string) => { body = text; } };
      const url = new URL(`http://localhost/api/search?${query}`);
      await evalSlice({ threadRoutes, res, url, myRoomBotThreads, store, routineThreadIds: () => new Set([routine.threadId]) },
        `return ${call});`, "search route");
      return JSON.parse(body).hits;
    };
    try {
      saveMyRoomBot("team", "seat", bot.id);
      setMyRoomBotTurn("team", "seat", room.threadId, 1);
      for (const [i, threadId] of [hidden.threadId, routine.threadId, room.threadId].entries()) {
        store.appendMessage(threadId, { role: "user", kind: "text", text: "kiwi", at: 1_000 + i });
      }
      store.appendMessage(group.threadId, { role: "user", kind: "text", text: "Re: “Private orchard?”\nPlant lavender", answersCard: "card" });
      expect(await search("q=kiwi&limit=2")).toMatchObject([{ threadId: routine.threadId }, { threadId: hidden.threadId }]);
      expect(await search(`q=kiwi&threadId=${room.threadId}`)).toEqual([]);
      expect(await search("q=orchard")).toEqual([]);
      expect(await search("q=lavender")).toMatchObject([{ threadId: group.threadId, snippet: "Plant lavender", matchStart: 6 }]);
    } finally { closeJoinedDb(); }
  });

  it.each([
    ["lighthouse permit", "Opening context about the budget, invites and travel plans before the point itself. ".repeat(3) + "The Lighthouse access permit needs renewal.", "Lighthouse"],
    ["등대 수리", "회의 안건과 주간 일정, 예산 검토 내용을 모두 확인한 뒤에 공유드립니다. ".repeat(4) + "등대 조명 수리 일정을 내일로 옮겼습니다.", "등대"],
    ["permit renewal", "permit without any renewal", "renewal"],
  ])("shows and marks a word of %s in a line that holds them apart", async (query, text, marked) => {
    removeTestData(DATA_DIR);
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const bot = store.createBot({ name: "Live" }, { seedMessages: false });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text, at: 1_000 });
    const route = createThreadRoutes({ dataDir: DATA_DIR, store, clientMessage: (message: unknown) => message } as unknown as Parameters<typeof createThreadRoutes>[0]);
    let body = "";
    const res = { writeHead: () => {}, end: (reply: string) => { body = reply; } } as unknown as ServerResponse;

    await route.search(res, new URL(`http://localhost/search?q=${encodeURIComponent(query)}`));

    const [hit] = JSON.parse(body).hits as Array<{ snippet: string; matchStart: number; matchLength: number; matches: number }>;
    expect(hit!.snippet.slice(hit!.matchStart, hit!.matchStart + hit!.matchLength)).toBe(marked);
    expect(hit!.matches).toBe(0);
  });

  it("leaves out the threads it is told to hide", async () => {
    removeTestData(DATA_DIR);
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const bot = store.createBot({ name: "Live" }, { seedMessages: false });
    const room = store.createGroup("Team", [bot.id], false, undefined, undefined, { roomId: "r1" });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "kiwi here", at: 1_000 });
    store.appendMessage(room.threadId, { role: "user", kind: "text", text: "kiwi in the room", at: 2_000 });
    const route = createThreadRoutes({ dataDir: DATA_DIR, store, clientMessage: (message: unknown) => message } as unknown as Parameters<typeof createThreadRoutes>[0]);
    let body = "";
    const res = { writeHead: () => {}, end: (text: string) => { body = text; } } as unknown as ServerResponse;

    await route.search(res, new URL("http://localhost/search?q=kiwi"), [room.threadId]);

    expect(JSON.parse(body).hits.map((hit: { threadId: string }) => hit.threadId)).toEqual([bot.threadId]);
  });
});

describe("find in a chat not in memory", () => {
  it("pages the newest hit, then the rest, the same as one page", async () => {
    removeTestData(DATA_DIR);
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const bot = store.createBot({ name: "Pages" }, { seedMessages: false });
    for (let i = 0; i < 130; i++) store.appendMessage(bot.threadId, { role: i % 2 ? "bot" : "user", kind: "text", text: i % 3 ? `kiwi ${i} kiwi` : `row ${i}`, at: 1_000 + Math.floor(i / 4) });
    const route = createThreadRoutes({ dataDir: DATA_DIR, store, clientMessage: (message: unknown) => message } as unknown as Parameters<typeof createThreadRoutes>[0]);
    const page = async (query: string) => {
      let body = "";
      const res = { writeHead: () => {}, end: (text: string) => { body = text; } } as unknown as ServerResponse;
      await route.search(res, new URL(`http://localhost/search?q=kiwi&threadId=${bot.threadId}&view=chips&${query}`));
      return JSON.parse(body) as { hits: Array<{ messageId: string }>; more: boolean };
    };
    const whole = await page("limit=60");
    const first = await page("limit=1");
    const rest = await page(`limit=59&before=${first.hits[0]!.messageId}`);
    expect(whole.hits).toHaveLength(60);
    expect(first.more).toBe(true);
    expect({ hits: [...first.hits, ...rest.hits], more: rest.more }).toEqual(whole);
  });

  it("answers without loading the chat, and still marks the version an edit replaced", async () => {
    removeTestData(DATA_DIR);
    const selection = () => ({ instanceId: "claude", model: "claude-sonnet-5" });
    const writer = new Store(selection);
    const bot = writer.createBot({ name: "Long" }, { seedMessages: false });
    const first = writer.appendMessage(bot.threadId, { role: "user", kind: "text", text: "kiwi first", at: 1_000 });
    writer.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "kiwi reply", at: 1_001 });
    writer.branchMessage(bot.threadId, first.id, "kiwi edited");
    for (let i = 0; i < 300; i++) writer.appendMessage(bot.threadId, { role: i % 2 ? "bot" : "user", kind: "text", text: `row ${i}` });
    writer.appendMessage(bot.threadId, { role: "user", kind: "text", text: "kiwi newest" });
    closeMessageDb();
    const store = new Store(selection);
    const route = createThreadRoutes({ dataDir: DATA_DIR, store, clientMessage: (message: unknown) => message } as unknown as Parameters<typeof createThreadRoutes>[0]);
    const find = async (q = "kiwi") => {
      let body = "";
      const res = { writeHead: () => {}, end: (text: string) => { body = text; } } as unknown as ServerResponse;
      await route.search(res, new URL(`http://localhost/search?q=${q}&threadId=${bot.threadId}&view=chips`));
      return Object.fromEntries(JSON.parse(body).hits.map((hit: { snippet: string; onActivePath: boolean }) => [hit.snippet, hit.onActivePath]));
    };
    const shown = { "kiwi newest": true, "kiwi edited": true, "kiwi reply": false, "kiwi first": false };

    expect(await find("plum")).toEqual({});
    expect(await find()).toEqual(shown);
    // the old route read and parsed every row of the chat to answer this
    expect(store.loaded(bot.threadId)).toBe(false);
    store.messagesFor(bot.threadId);
    expect(await find()).toEqual(shown);
  });

  describe("after sync, marks the version a loaded chat would", () => {
    const selection = () => ({ instanceId: "claude", model: "claude-sonnet-5" });
    const row = (id: string, parentId?: string | null): Message => ({ id, ...(parentId === undefined ? {} : { parentId }), at: 1_000, role: "user", kind: "text", text: `kiwi ${id}` });
    const rows = (...messages: Message[]): SyncChange[] => messages.map((value) => ({ cursor: 0, kind: "row", rowId: value.id, value, conflict: false }));
    const head = (value: string | null): SyncChange => ({ cursor: 0, kind: "head", rowId: "", value, conflict: false });
    function synced() {
      removeTestData(DATA_DIR);
      const store = new Store(selection);
      const bot = store.createBot({ name: "Synced" }, { seedMessages: false });
      const threadId = "synced-task";
      const route = createThreadRoutes({ dataDir: DATA_DIR, store, clientMessage: (message: unknown) => message } as unknown as Parameters<typeof createThreadRoutes>[0]);
      const find = async () => {
        let body = "";
        const res = { writeHead: () => {}, end: (text: string) => { body = text; } } as unknown as ServerResponse;
        await route.search(res, new URL(`http://localhost/search?q=kiwi&threadId=${threadId}`));
        return Object.fromEntries(JSON.parse(body).hits.map((hit: { messageId: string; onActivePath: boolean }) => [hit.messageId, hit.onActivePath]));
      };
      return { store, threadId, sync: (changes: SyncChange[]) => store.applySyncChanges(bot.id, threadId, changes), find };
    }

    it("a task deleted and re-created with the same ids and row count", async () => {
      const { sync, find } = synced();
      sync([...rows(row("left", null), row("right", null), row("tip", "left")), head("tip")]);
      expect(await find()).toEqual({ left: true, right: false, tip: true });
      sync([{ cursor: 0, kind: "delete", rowId: "", value: { deletedAt: 2_000 }, conflict: false }]);
      sync([...rows(row("left", null), row("right", null), row("tip", "right")), head("tip")]);
      expect(await find()).toEqual({ left: false, right: true, tip: true });
    });

    it("a legacy row without a parent made the tip", async () => {
      const { sync, find } = synced();
      sync([...rows(row("old", null)), head("old")]);
      expect(await find()).toEqual({ old: true });
      sync([...rows(row("flat")), head("flat")]);
      expect(await find()).toEqual({ old: false, flat: true });
    });

    it("a null head", async () => {
      const { sync, find } = synced();
      sync([...rows(row("root", null), row("child", "root")), head("child")]);
      expect(await find()).toEqual({ root: true, child: true });
      sync([head(null)]);
      expect(await find()).toEqual({ root: false, child: false });
    });

    it("rows synced a page at a time before their head", async () => {
      const { sync, find } = synced();
      sync(rows(row("page-0", null), row("page-127", "page-0")));
      expect(await find()).toEqual({ "page-0": true, "page-127": true });
      // the loaded chat kept the newest row it saw as its head until a head came
      sync(rows(row("page-128", "page-127"), row("page-255", "page-128")));
      expect(await find()).toEqual({ "page-0": true, "page-127": true, "page-128": false, "page-255": false });
      sync([head("page-255")]);
      expect(await find()).toEqual({ "page-0": true, "page-127": true, "page-128": true, "page-255": true });
    });

    it("a legacy chat with a saved null head, then a row with a parent and no head", async () => {
      const { sync, find } = synced();
      sync([...rows(row("legacy-root"), row("legacy-flat")), head(null)]);
      expect(await find()).toEqual({ "legacy-root": true, "legacy-flat": true });
      sync(rows(row("legacy-appended", "legacy-flat")));
      expect(await find()).toEqual({ "legacy-root": true, "legacy-flat": true, "legacy-appended": false });
    });

    it("a jump read from disk, then a null head", async () => {
      const { store, threadId, sync, find } = synced();
      sync([...rows(row("jump-root", null), row("jump-child", "jump-root")), head("jump-child")]);
      expect(store.storedWindow(threadId, "jump-root", 200)?.messages.map((message) => message.id)).toEqual(["jump-root", "jump-child"]);
      expect(store.loaded(threadId)).toBe(false);
      sync([head(null)]);
      expect(await find()).toEqual({ "jump-root": false, "jump-child": false });
    });
  });

  describe("a write between the scan and the answer", () => {
    const selection = () => ({ instanceId: "claude", model: "claude-sonnet-5" });
    const row = (id: string, parentId: string | null, at: number, text = `kiwi ${id}`): Message => ({ id, parentId, at, role: "user", kind: "text", text });
    const rows = (...messages: Message[]): SyncChange[] => messages.map((value) => ({ cursor: 0, kind: "row", rowId: value.id, value, conflict: false }));
    const head = (value: string | null): SyncChange => ({ cursor: 0, kind: "head", rowId: "", value, conflict: false });
    type Page = { hits: Array<{ messageId: string; at: number; row: number; matches: number; onActivePath: boolean }>; more: boolean };
    const marks = (page: Page) => Object.fromEntries(page.hits.map((hit) => [hit.messageId, hit.onActivePath]));
    function synced() {
      removeTestData(DATA_DIR);
      const store = new Store(selection);
      const bot = store.createBot({ name: "Synced" }, { seedMessages: false });
      const threadId = "pending-task";
      const route = createThreadRoutes({ dataDir: DATA_DIR, store, clientMessage: (message: unknown) => message } as unknown as Parameters<typeof createThreadRoutes>[0]);
      const search = async (query = "") => {
        let body = "";
        const res = { writeHead: () => {}, end: (text: string) => { body = text; } } as unknown as ServerResponse;
        await route.search(res, new URL(`http://localhost/search?q=kiwi&threadId=${threadId}&${query}`));
        return JSON.parse(body) as Page;
      };
      return { store, threadId, sync: (changes: SyncChange[]) => store.applySyncChanges(bot.id, threadId, changes), search };
    }
    // runs `write` once the scan worker has answered for this chat, before the route builds its answer
    function afterScan(threadId: string, write: () => void) {
      const wrote = { done: false };
      const emit = Worker.prototype.emit;
      const spy = vi.spyOn(Worker.prototype, "emit").mockImplementation(function (this: Worker, event: string | symbol, ...args: unknown[]) {
        const value = (args[0] as { value?: unknown } | undefined)?.value;
        if (event === "message" && Array.isArray(value) && value.some((hit: { threadId?: string }) => hit?.threadId === threadId)) {
          spy.mockRestore();
          write();
          wrote.done = true;
        }
        return emit.call(this, event, ...args);
      });
      return wrote;
    }
    afterEach(() => vi.restoreAllMocks());

    it.each([
      ["removed", (s: ReturnType<typeof synced>, id: string) => removeRows(s.store, s.threadId, [id])],
      ["edited", (s: ReturnType<typeof synced>, id: string) => s.sync(rows(row(id, "mid", 1_000, "now amber")))],
    ])("pages past a newest hit %s after it was found", async (_, write) => {
      const s = synced();
      // one stamp for all three: their order is their rowid
      s.sync([...rows(row("old", null, 1_000), row("mid", "old", 1_000), row("new", "mid", 1_000)), head("new")]);
      const first = await s.search("limit=1");
      expect(first.hits.map((hit) => hit.messageId)).toEqual(["new"]);
      expect(first.more).toBe(true);
      const [newest] = first.hits;
      write(s, newest!.messageId);
      const rest = await s.search(`limit=99&before=${newest!.messageId}&at=${newest!.at}&row=${newest!.row}`);
      expect(rest.hits.map((hit) => hit.messageId)).toEqual(["mid", "old"]);
    });

    it("a page whose scanned hits were all edited away goes on to the live ones", async () => {
      const s = synced();
      s.sync([...rows(row("a", null, 1), row("b", "a", 2), row("c", "b", 3), row("d", "c", 4)), head("d")]);
      const wrote = afterScan(s.threadId, () => s.sync(rows(row("d", "c", 4, "now amber"), row("c", "b", 3, "now amber"))));
      const first = await s.search("limit=1");
      expect(wrote.done).toBe(true);
      expect(first.hits.map((hit) => hit.messageId)).toEqual(["b"]);
      expect(first.more).toBe(true);
      const [newest] = first.hits;
      // the find bar reads the rest from just past the newest hit, so that hit comes again as it stands
      const rest = await s.search(`limit=100&before=${newest!.messageId}&at=${newest!.at}&row=${newest!.row + 1}`);
      expect(rest.hits.map((hit) => hit.messageId)).toEqual(["b", "a"]);
      expect(rest.more).toBe(false);
    });

    it("an append before the scan starts is in the answer", async () => {
      const s = synced();
      s.sync([...rows(row("anchor", null, 1)), head("anchor")]);
      const started = s.search();
      s.sync([...rows(row("synced", "anchor", 2)), head("synced")]);
      const first = await started;
      expect(marks(first)).toEqual({ synced: true, anchor: true });
      expect(first).toEqual(await s.search());
    });

    it.each([
      ["a branch switch", (s: ReturnType<typeof synced>) => s.sync([head("right")])],
      ["an edit", (s: ReturnType<typeof synced>) => s.sync(rows(row("right", "root", 3, "changed to amber")))],
      ["a removal", (s: ReturnType<typeof synced>) => removeRows(s.store, s.threadId, ["right"])],
    ])("%s after the scan is in the answer as the next find has it", async (_, write) => {
      const s = synced();
      s.sync([...rows(row("root", null, 1), row("left", "root", 2), row("right", "root", 3)), head("left")]);
      const wrote = afterScan(s.threadId, () => write(s));
      const first = await s.search();
      expect(wrote.done).toBe(true);
      expect(first.hits.every((hit) => hit.matches > 0)).toBe(true);
      expect(first).toEqual(await s.search());
    });

    it("rows synced after the scan keep the head the find began with", async () => {
      const s = synced();
      s.sync(rows(row("staged-anchor", null, 1)));
      const wrote = afterScan(s.threadId, () => s.sync(rows(row("staged-child", "staged-anchor", 2))));
      expect(marks(await s.search())).toEqual({ "staged-anchor": true });
      expect(wrote.done).toBe(true);
      // a loaded chat kept the newest row it saw as its head until a head came
      expect(marks(await s.search())).toEqual({ "staged-child": false, "staged-anchor": true });
      s.sync([head("staged-child")]);
      expect(marks(await s.search())).toEqual({ "staged-child": true, "staged-anchor": true });
    });
  });
});

describe("a search over all chats", () => {
  const selection = () => ({ instanceId: "claude", model: "claude-sonnet-5" });
  type Page = { hits: Array<{ messageId: string; snippet: string; matches: number; onActivePath: boolean }>; more: boolean };
  function home() {
    removeTestData(DATA_DIR);
    const writer = new Store(selection);
    const bots = ["Ada", "Bea", "Cyd"].map((name) => writer.createBot({ name }, { seedMessages: false }));
    const first = writer.appendMessage(bots[0]!.threadId, { role: "user", kind: "text", text: "kiwi first", at: 1_000 });
    writer.appendMessage(bots[0]!.threadId, { role: "bot", kind: "text", text: "kiwi reply", at: 1_001 });
    writer.branchMessage(bots[0]!.threadId, first.id, "kiwi edited");
    for (let i = 0; i < 40; i++) writer.appendMessage(bots[1]!.threadId, { role: i % 2 ? "bot" : "user", kind: "text", text: `kiwi ${i}`, at: 2_000 + i });
    writer.appendMessage(bots[2]!.threadId, { role: "bot", kind: "activity", tool: { name: "Bash", ok: true, summary: "kiwi in a tool" }, at: 9_000 });
    const store = new Store(selection);
    const route = createThreadRoutes({ dataDir: DATA_DIR, store, clientMessage: (message: unknown) => message } as unknown as Parameters<typeof createThreadRoutes>[0]);
    const search = (query = "q=kiwi&limit=100") => {
      const answer = { ended: false, body: "" };
      const res = Object.assign(new ServerResponse(new IncomingMessage(new Socket())), { writeHead: () => {}, end: (text: string) => { answer.ended = true; answer.body = text; } });
      const done = route.search(res as unknown as ServerResponse, new URL(`http://localhost/search?${query}`)).then(() => (answer.ended ? JSON.parse(answer.body) as Page : undefined));
      return { done, close: () => res.emit("close") };
    };
    return { store, bots: bots.map((bot) => bot.threadId), first, search };
  }
  // runs `write` once the search worker has answered, before the route builds its answer
  function afterScan(write: () => void) {
    const wrote = { done: false };
    const emit = Worker.prototype.emit;
    const spy = vi.spyOn(Worker.prototype, "emit").mockImplementation(function (this: Worker, event: string | symbol, ...args: unknown[]) {
      const value = (args[0] as { value?: unknown } | undefined)?.value;
      if (event === "message" && Array.isArray(value) && value.some((hit: { snippet?: string }) => hit?.snippet)) {
        spy.mockRestore();
        write();
        wrote.done = true;
      }
      return emit.call(this, event, ...args);
    });
    return wrote;
  }
  afterEach(() => vi.restoreAllMocks());

  it("skips unlisted channels before limiting hits or looking for words apart", async () => {
    const { store, bots, search } = home();
    const visible = (await search().done)!.hits;
    const dm = store.createGroup("Ada and Bea", store.bots.slice(0, 2).map((bot) => bot.id), true);
    const post = (text: string, at: number) => store.appendMessage(dm.threadId, { role: "bot", kind: "text", text, at });
    const saved = store.appendMessage(bots[0]!, { role: "user", kind: "text", text: "가족 단체 사진", at: 1_000 });
    const phrase = post("가족 사진", 2_000);
    for (let i = 0; i < 101; i++) post("kiwi", 10_000 + i);
    for (const limit of [12, 40, 100]) {
      const page = await search(`q=kiwi&limit=${limit}`).done;
      expect(page!.hits).toEqual(visible.slice(0, limit));
      expect(page!.more).toBe(limit < visible.length);
    }
    const query = "q=가족 사진";
    expect((await search(query).done)!.hits).toMatchObject([{ messageId: saved.id, matches: 0 }]);
    expect((await search(`${query}&threadId=${dm.threadId}`).done)!.hits).toMatchObject([{ messageId: phrase.id }]);
    store.appendMessage(dm.threadId, { role: "user", kind: "text", text: "Hello" });
    expect((await search(query).done)!.hits).toMatchObject([{ messageId: phrase.id }]);
  });

  it("reads neither the rows nor a chat's branch on the thread that serves the app", async () => {
    const { store, bots, search } = home();
    store.messagesFor(bots[1]!);
    const prepared = vi.spyOn(DatabaseSync.prototype, "prepare");
    const page = await search().done;
    expect(page!.hits).toHaveLength(44);
    const sql = prepared.mock.calls.map(([text]) => text);
    expect(sql.filter((text) => text.includes("LIKE"))).toEqual([]);
    expect(sql.filter((text) => text.includes("'$.parentId'"))).toEqual([]);
  });

  it.each(["before", "during"])("scans the chats without removing the index %s its first write", async (when) => {
    const { search } = home();
    const expected = searchMessages("kiwi", 100).map((hit) => hit.messageId);
    const file = searchIndexFile(messageDbFile());
    const writer = new DatabaseSync(file);
    try {
      if (when === "during") writer.exec("PRAGMA journal_mode = WAL; BEGIN IMMEDIATE");
      const original = statSync(file).ino;
      const page = await search().done;
      expect(page!.hits.map((hit) => hit.messageId)).toEqual(expected);
      expect(statSync(file).ino).toBe(original);
    } finally {
      writer.close();
      await indexChats();
    }
  });

  it("has the hits, order and branch marks a scan on that thread gives, for loaded chats too", async () => {
    const { store, bots, search } = home();
    const expected = searchMessages("kiwi", 100).map((hit) => hit.messageId);
    const unloaded = await search().done;
    expect(unloaded!.hits.map((hit) => hit.messageId)).toEqual(expected);
    const marks = Object.fromEntries(unloaded!.hits.filter((hit) => !/kiwi \d/.test(hit.snippet)).map((hit) => [hit.snippet, hit.onActivePath]));
    expect(marks).toEqual({ "kiwi edited": true, "kiwi reply": false, "kiwi first": false, "Bash kiwi in a tool": true });
    for (const threadId of bots) store.messagesFor(threadId);
    expect(await search().done).toEqual(unloaded);
    store.appendMessage(bots[2]!, { role: "bot", kind: "activity", tool: { name: "Bash", ok: true, summary: "ls", detail: { input: "ls", output: ["kiwi deep"] } }, at: 9_001 });
    expect((await search().done)!.hits).toHaveLength(45);
    expect((await search("q=kiwi&limit=100&view=chips").done)!.hits.map((hit) => hit.messageId)).toEqual(expected);
  });

  it("a closed request ends its search without an answer, and the next one answers", async () => {
    const { search } = home();
    const typed = search("q=kiw");
    const next = search();
    typed.close();
    expect(await typed.done).toBeUndefined();
    expect((await next.done)!.hits).toHaveLength(44);
  });

  it("a hit removed or edited after the scan is in the answer as the next search has it", async () => {
    const { store, bots, search } = home();
    const [newest, second] = searchMessages("kiwi", 3);
    const wrote = afterScan(() => {
      removeRows(store, newest!.threadId, [newest!.messageId]);
      applySyncedRows(bots[1]!, [{ ...store.row(bots[1]!, second!.messageId)!, text: "now amber" }]);
    });
    const page = await search("q=kiwi&limit=2").done;
    expect(wrote.done).toBe(true);
    expect(page).toEqual(await search("q=kiwi&limit=2").done);
    expect(page!.hits.map((hit) => hit.snippet)).toEqual(["kiwi 38", "kiwi 37"]);
  });
});

describe("media", () => {
  it("lists a chat's files in one answer, then the version alone, and 404s an unknown chat", async () => {
    removeTestData(DATA_DIR);
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const bot = store.createBot({ name: "Live" }, { seedMessages: false });
    const sent = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "[a.png](C:\\w\\a.png)", at: 1_000 });
    const route = createThreadRoutes({ dataDir: DATA_DIR, store, threadSyncGate: { enabled: false }, pullSyncedThread: vi.fn() } as unknown as Parameters<typeof createThreadRoutes>[0]);
    const get = async (threadId: string, query = "") => {
      let status = 0;
      let body = "";
      const res = { writeHead: (code: number) => { status = code; }, end: (text: string) => { body = text; } } as unknown as ServerResponse;
      await route.media(res, ["", threadId] as RegExpMatchArray, new URL(`http://localhost/media${query}`));
      return { status, body: JSON.parse(body) };
    };

    expect((await get("nope")).status).toBe(404);
    const first = await get(bot.threadId);
    expect(first).toMatchObject({ status: 200, body: { ids: [sent.id], kind: "l", name: ["a.png"], ref: ["C:\\w\\a.png"] } });
    expect(await get(bot.threadId, `?v=${first.body.v}`)).toEqual({ status: 200, body: { v: first.body.v } });
  });
});

describe("export", () => {
  afterEach(closeRoomsDb);

  it("names who said each line, the host only on the host's own", async () => {
    removeTestData(DATA_DIR);
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const bot = store.createBot({ name: "Scout" }, { seedMessages: false });
    const group = store.createGroup("Team", [bot.id], false, undefined, undefined, { roomId: createRoom("Team").id }) as GroupRecord & { hosted: { roomId: string } };
    const said = [["host", "Hana", "Who has the report?"], ["person", "유진", "I do"], ["person", "Sora", "I'll read it"], ["bot", "Scout", "Noted"]] as const;
    for (const [kind, name, text] of said) writeRoomEntry(store, group, { author: { kind, id: kind === "bot" ? bot.id : name, name }, text });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Any news?" });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Send me the draft", from: { botId: "peer", name: "Career", color: "blue" } });
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "On it" });
    const route = createThreadRoutes({ dataDir: DATA_DIR, store, cfg: { profile: { name: "Hana" } }, clientMessage: (message: Message) => message } as unknown as Parameters<typeof createThreadRoutes>[0]);
    const lines = async (threadId: string) => {
      let body = "";
      const res = { writeHead: () => {}, end: (text: string) => { body = text; } } as unknown as ServerResponse;
      await route.exportThread(res, ["", threadId] as RegExpMatchArray, new URL("http://localhost/export"));
      return [...body.matchAll(/^\*\*(.+):\*\*\n\n(.+)$/gm)].map(([, who, text]) => [who, text]);
    };

    expect(await lines(group.threadId)).toEqual(said.map(([, name, text]) => [name, text]));
    expect(await lines(bot.threadId)).toEqual([["Hana", "Any news?"], ["Career", "Send me the draft"], ["Scout", "On it"]]);
  });
});
