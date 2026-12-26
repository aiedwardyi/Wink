import type { IncomingMessage, ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import ts from "typescript";
import { afterEach, expect, it, vi } from "vitest";

import { watchSkippedQuestions } from "./ask-user.ts";
import { createBotChatRoutes } from "./bot-chat-routes.ts";
import { coldLoad, noteOlderRows } from "./cold-thread.ts";
import { DATA_DIR } from "./config.ts";
import { applySyncedRows, ASK_BATCH, messageDatabase } from "./message-db.ts";
import { stopReplyWakes } from "./mail.ts";
import { cancelQuickAsks } from "./quick-ask.ts";
import { createReactionWake } from "./reaction-wake.ts";
import * as roomWorker from "./room-worker.ts";
import { _resetSteerQueue, drainSteeredMessages, initializeSteerQueue, queueSteeredMessage } from "./steer-queue.ts";
import { Store, type BotRecord, type Message } from "./store.ts";
import type { TaskAsk } from "./task-asks.ts";
import { bootRowsNow } from "./testing/boot-rows.ts";
import { countRows } from "./testing/count-rows.ts";
import { evalSlice, sliceBetween } from "./testing/source-slice.ts";
import { createThreadRoutes } from "./thread-routes.ts";

afterEach(() => { _resetSteerQueue(); vi.restoreAllMocks(); });

const fresh = () => new Store(() => ({ instanceId: "claude", model: "opus" }));

/** A chat of `count` lines, one of them asked twice: `old` and its answer sit beside the shown version. */
function longChat(count: number) {
  const bot = fresh().createBot({}, { seedMessages: false });
  const line = (id: string, parentId: string | null, at: number): Message => ({ id, at, role: "bot", kind: "text", text: id, parentId });
  const rows = Array.from({ length: count }, (_, i) => line(`m${i}`, i ? `m${i - 1}` : null, i + 1));
  rows[5] = { ...rows[5]!, kind: "screen", png: "AAAA" };
  rows[6] = { ...rows[6]!, kind: "options", card: { title: "Reminder", subtitle: "Later", options: [] } };
  rows[7] = { ...rows[7]!, role: "user" };
  applySyncedRows(bot.threadId, [...rows, line("old", "m9", 10), line("old answer", "old", 11)]);
  const store = fresh();
  store.setActiveLeaf(bot.threadId, "m10");
  return { store: fresh(), botId: bot.id, threadId: bot.threadId };
}

function response() {
  const answer = { status: 0, body: undefined as unknown };
  const res = { writeHead: (code: number) => { answer.status = code; }, setHeader: () => {}, end: (body: unknown) => { answer.body = body; } } as unknown as ServerResponse;
  return { answer, res };
}

function botRoutes(store: Store, preparing = () => false) {
  const noop = () => {};
  return createBotChatRoutes({ cfg: {}, threadSyncGate: { enabled: false }, store, registry: new Map(), closeOpenApprovals: noop, broadcast: noop, clientMessage: (message: unknown) => message, routines: { activeRunForBot: () => null }, preparing,
    noteTalked: noop, pullSyncedThread: noop, wireTask: noop, botHasActiveTurn: () => false, taskPacketForWrite: noop, instanceForBot: () => ({}), startTurn: async () => {} } as unknown as Parameters<typeof createBotChatRoutes>[0]);
}

const post = (body: object) => Readable.from([JSON.stringify(body)]) as IncomingMessage;

it("finds a group's last typed line by one question", () => {
  const { store, threadId } = longChat(3_000);
  applySyncedRows(threadId, [
    { id: "typed", at: 4_000, role: "user", kind: "text", text: "go", parentId: "m2999" },
    { id: "passed on", at: 4_001, role: "user", kind: "text", text: "go", from: { botId: "b2", name: "Pip", color: "blue" }, parentId: "typed" },
    ...Array.from({ length: 1_000 }, (_, i): Message => ({ id: `a${i}`, at: 5_000 + i, role: "bot", kind: "text", text: "ok", parentId: i ? `a${i - 1}` : "passed on" })),
  ]);
  const source = sliceBetween(readFileSync(new URL("./index.ts", import.meta.url), "utf8"), "function groupDispatchKey(", "function publicGroupState(", "server/index.ts");
  const key = evalSlice<(group: object) => string | null>({ store }, `${ts.transpile(source, { target: ts.ScriptTarget.ESNext })}; return groupDispatchKey;`, "group key");
  const count = countRows();
  expect(key({ threadId })).toBe("typed");
  expect(count).toEqual({ rows: 1, statements: 1 });
  store.messagesFor(threadId);
  expect(key({ threadId })).toBe("typed");
  expect(key({ threadId: "nobody typed here" })).toBeNull();
});

it("finds what a person typed in a bots' own room, noted yet or not", () => {
  const store = fresh();
  const [a, b] = [store.createBot({}, { seedMessages: false }), store.createBot({}, { seedMessages: false })];
  const { threadId } = store.createGroup("Pair", [a.id, b.id], true);
  store.flushSaves();
  const from = { botId: a.id, name: a.name, color: a.color };
  let rows = 0;
  const passedOn = (count: number) => { for (let i = 0; i < count; i++) store.appendMessage(threadId, { role: "user", kind: "text", text: `row ${rows++}`, from }); };
  const newest = () => fresh().lastTypedId(threadId);
  passedOn(3 * ASK_BATCH);
  expect(newest()).toBeUndefined();
  for (const after of [0, 2 * ASK_BATCH, 5]) {
    const { id } = store.appendMessage(threadId, { role: "user", kind: "text", text: "go on" });
    expect(newest()).toBe(id);
    passedOn(after);
    expect(newest()).toBe(id);
  }
  const typed = newest();
  messageDatabase().exec("DELETE FROM ask_rows; INSERT INTO ask_rows_unfilled SELECT MAX(rowid) FROM messages");
  expect(newest()).toBe(typed);
});

it("shows a search hit in a loaded chat without a look at every line", async () => {
  const { store, threadId } = longChat(3_000);
  store.activePath(threadId);
  let looks = 0;
  for (const row of store.messagesFor(threadId)) {
    const { id } = row;
    Object.defineProperty(row, "id", { enumerable: true, get: () => { looks++; return id; } });
  }
  const routes = createThreadRoutes({ dataDir: DATA_DIR, store, threadSyncGate: { enabled: false }, clientMessage: (message: unknown) => message } as unknown as Parameters<typeof createThreadRoutes>[0]);
  const { answer, res } = response();
  await routes.search(res, new URL(`http://localhost/search?q=m2990&threadId=${threadId}`));
  expect(JSON.parse(String(answer.body)).hits).toEqual([expect.objectContaining({ messageId: "m2990", onActivePath: true })]);
  expect(looks).toBeLessThan(200);
});

it("opens a picture by its own row", async () => {
  const { store, threadId } = longChat(3_000);
  const routes = createThreadRoutes({ dataDir: DATA_DIR, store, threadSyncGate: { enabled: false } } as unknown as Parameters<typeof createThreadRoutes>[0]);
  const { answer, res } = response();
  const count = countRows();
  await routes.messageImage({} as IncomingMessage, res, ["", threadId, "m5"] as RegExpMatchArray);
  expect(answer).toEqual({ status: 200, body: Buffer.from("AAAA", "base64") });
  expect(count.rows).toBeLessThan(10);
  expect(store.loaded(threadId)).toBe(false);
});

type Click = (routes: ReturnType<typeof botRoutes>, res: ServerResponse, botId: string, store: Store) => unknown;
const withChat = (store: Store) => (bot: BotRecord) => ({ ...bot, messages: store.messagesFor(bot.threadId) });

it.each<[string, Click, number?]>([
  ["a version", (routes, res, botId) => routes.activeBranch(post({ messageId: "old" }), res, ["", botId] as RegExpMatchArray)],
  ["a card", (routes, res, botId) => routes.patchCard(post({ dismissed: true }), res, ["", botId, "m6"] as RegExpMatchArray)],
  ["an edited line", (routes, res, botId) => routes.edit(post({ text: "again" }), res, ["", botId, "m7"] as RegExpMatchArray), 202],
  ["a new chat", (routes, res, botId, store) => routes.createTask(res, ["", botId] as RegExpMatchArray, withChat(store))],
  ["the chat", (routes, res, botId, store) => routes.switchTask(res, ["", botId, store.bot(botId)!.threadId] as RegExpMatchArray, new URL("http://localhost/"), withChat(store))],
])("a click on %s reads a long chat off the serving thread", async (_, click, status = 200) => {
  const { store, botId, threadId } = longChat(3_000);
  const { answer, res } = response();
  const count = countRows();
  await click(botRoutes(store), res, botId, store);
  expect(answer.status).toBe(status);
  expect(count.rows).toBeLessThan(50);
  expect(store.loaded(threadId)).toBe(true);
});

it.each([["before the click", [true]], ["while the click reads the chat", [false, true]]])("keeps the shown version for a saved send that gets ready %s", async (_, answers) => {
  const { store, botId, threadId } = longChat(100);
  const { answer, res } = response();
  const leaf = store.activeLeaf(threadId);
  await botRoutes(store, () => answers.shift() ?? true).activeBranch(post({ messageId: "old" }), res, ["", botId] as RegExpMatchArray);
  expect(answer).toEqual({ status: 409, body: JSON.stringify({ error: "the bot is working - stop it before switching versions" }) });
  expect(store.activeLeaf(threadId)).toBe(leaf);
});

it("finds the newest line under a version in a few passes over the chat", () => {
  const { store, threadId } = longChat(1_000);
  let reads = 0;
  for (const row of store.messagesFor(threadId)) {
    const { parentId } = row;
    Object.defineProperty(row, "parentId", { enumerable: true, configurable: true, get: () => (reads++, parentId) });
  }
  expect(store.setActiveLeaf(threadId, "old")).toBe("old answer");
  expect(store.setActiveLeaf(threadId, "m10")).toBe("m999");
  expect(store.setActiveLeaf(threadId, "m9")).toBe("m999");
  expect(store.setActiveLeaf(threadId, "gone")).toBeNull();
  expect(reads).toBeLessThan(20_000);
});

const stop = (store: Store, threadId: string) => {
  const source = sliceBetween(readFileSync(new URL("./index.ts", import.meta.url), "utf8"), "function closeOpenApprovals(", "function clearRoomCard(", "server/index.ts");
  evalSlice<(threadId: string) => void>({ store, cancelPeerApprovalsForThread: () => {}, askMessageByRequest: new Map() }, `${ts.transpile(source, { target: ts.ScriptTarget.ESNext })}; return closeOpenApprovals;`, "stop")(threadId);
};

it.each<[string, (store: Store, threadId: string, botId: string) => unknown, string, object]>([
  ["a reaction", (store, threadId) => store.toggleReaction(threadId, "m5", "👍", "user"), "m5", { reactions: [{ emoji: "👍", by: "user" }] }],
  ["a thumbs down", (store, threadId) => createReactionWake({ store, sideThreads: () => new Set(), busy: () => false, wake: (_, thread, id) => store.patchRow(thread, id, { text: "woken" }) })(threadId, store.toggleReaction(threadId, "m2990", "👎", "user")!, "👎", "user"), "m2990", { text: "woken" }],
  ["a picked answer", (store, threadId) => store.recordCardAnswer(threadId, "m6", "Now"), "m6", { card: { answerText: "Now" } }],
  ["Stop with an approval open", stop, "approval", { card: { answered: "unavailable", dismissed: true } }],
  ["Stop with a quick ask open", (store, threadId, botId) => cancelQuickAsks(store, botId, [threadId]), "ask", { quick: { state: "handoff" } }],
  ["Stop with a reply waiting", stopReplyWakes, "reply", { comm: expect.not.objectContaining({ wake: true }) }],
])("%s reads only its own rows of a long chat", (_, click, id, saved) => {
  const { store, botId, threadId } = longChat(3_000);
  applySyncedRows(threadId, [
    { id: "typed", at: 3_999, role: "user", kind: "text", text: "go", parentId: "m2999" },
    { id: "ask", at: 4_000, role: "user", kind: "text", text: "which port?", quick: { state: "asked" }, parentId: "typed" },
    { id: "approval", at: 4_001, role: "bot", kind: "options", card: { title: "Run it?", subtitle: "", options: ["Allow", "Deny"], requestId: "r1" }, parentId: "ask" },
  ]);
  store.setActiveLeaf(threadId, "approval");
  const reply = store.appendMessage(threadId, { role: "bot", kind: "activity", text: "done, which one?", comm: { groupId: "dm", withBotId: "b2", withName: "Pip", withColor: "blue", peer: "reply", taskId: "t1", mailKey: `t1:reply:${threadId}`, wake: true } });
  const fromDisk = fresh();
  const count = countRows();
  click(fromDisk, threadId, botId);
  expect(fromDisk.row(threadId, id === "reply" ? reply.id : id)).toMatchObject(saved);
  expect(count.rows).toBeLessThan(100);
  expect(fromDisk.loaded(threadId)).toBe(false);
});

const question = (subtitle: string): Omit<Message, "id" | "at"> => ({ role: "bot", kind: "options", card: { title: "Your bot has a question", subtitle, options: [], askUser: true, staysOpen: true } });
const filed: TaskAsk = { id: "A1", ask: "Which day?", status: "open", kind: "question", at: 9_000, changedAt: 9_000 };

it.each<[string, string[], TaskAsk[], (store: Store, threadId: string) => unknown, object[]]>([
  ["a typed answer", ["Which day?", "Which city?"], [filed], (store, threadId) => store.appendMessage(threadId, { role: "user", kind: "text", text: "Re: “Which day?”\nFriday" }), [{ ask: "Which day?", status: "done" }]],
  ["a line that answers another question", ["Which day?", "Which city?"], [filed], (store, threadId) => store.appendMessage(threadId, { role: "user", kind: "text", text: "Berlin" }), [filed]],
  ["the bot's next question", ["Which day?"], [], (store, threadId) => store.appendMessage(threadId, question("Which city?")), [{ ask: "Which day?", status: "open" }]],
  ["an answer taken back", ["Which day?"], [], (store, threadId) => store.patchRow(threadId, store.appendMessage(threadId, { role: "user", kind: "text", text: "Friday" }).id, { takenBack: true }), []],
])("%s keeps the list of open questions without reading a long chat", (_, cards, start, act, left) => {
  const { store, threadId } = longChat(3_000);
  for (const subtitle of cards) store.appendMessage(threadId, question(subtitle));
  const fromDisk = fresh();
  let asks = start;
  watchSkippedQuestions(fromDisk, (_, change) => { asks = change({ asks })?.asks ?? asks; });
  const count = countRows();
  act(fromDisk, threadId);
  expect(asks).toEqual(left.map((ask) => expect.objectContaining(ask)));
  expect(count.rows).toBeLessThan(100);
  expect(fromDisk.loaded(threadId)).toBe(false);
});

it("starts beside a line that still waits, and sends it, without its long chat", () => {
  const { store, botId, threadId } = longChat(3_000);
  queueSteeredMessage(botId, threadId, "go on", { sendId: "send_waiting_0000001", sentAfterId: "m2999" });
  _resetSteerQueue();
  const count = countRows();
  const run = vi.fn();
  initializeSteerQueue(store);
  drainSteeredMessages(store, run);
  expect(run).toHaveBeenCalledExactlyOnceWith(botId, threadId, "go on", expect.objectContaining({ text: "go on", parentId: "m2999" }), expect.any(Array));
  expect(count.rows).toBeLessThan(100);
  expect(store.loaded(threadId)).toBe(false);
});

it("wakes a room's bot after a start and asks the quiet rooms nothing", async () => {
  const store = fresh();
  const bot = store.createBot({}, { seedMessages: false });
  const rooms = Array.from({ length: 20 }, (_, i) => store.createGroup(`Room ${i}`, [bot.id]).threadId);
  for (const i of [3, 7]) store.appendMessage(rooms[i]!, { kind: "note", role: "bot", text: "[pane p1] DONE X", roomWorker: { botId: bot.id } });
  const next = fresh();
  const found = bootRowsNow([], undefined, undefined, [], undefined, rooms);
  const source = sliceBetween(readFileSync(new URL("./index.ts", import.meta.url), "utf8"), "// Wake timers die with the process", 'startupTiming.mark("boot.listen")', "server/index.ts");
  const noteArrived = vi.fn();
  // room 3 waits for a handoff of its own that hangs
  const settleOrphans = (_bus: unknown, _look: unknown, threadId: string) => threadId === rooms[3] ? new Promise(() => {}) : Promise.resolve();
  const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  evalSlice({ ...roomWorker, coldLoad, store: next, bootReads: async () => found, settleOrphans, commsBus: {}, noteOlderRows, paneWake: { noteArrived } }, source, "room wakes");
  await vi.waitFor(() => expect(noteArrived).toHaveBeenCalledExactlyOnceWith(bot.id, rooms[7]));
  expect(prepare.mock.calls.filter(([sql]) => sql.includes("roomWorker"))).toEqual([]);
});
