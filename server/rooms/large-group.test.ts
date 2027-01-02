import { EventEmitter } from "node:events";
import { mkdirSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { join as pathJoin } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { afterEach, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { applySyncedRows, closeMessageDb, insertMessage, messageDatabase, replaceThread, roomSlotTail, searchMessages, storedWindow } from "../message-db.ts";
import { Store } from "../store.ts";
import { countRows } from "../testing/count-rows.ts";
import { closeRoomsDb, createRoom } from "./db.ts";
import { configureRoomDoor, openAsks, pushRoomStatus } from "./door.ts";
import { goLive, openDoorStream } from "./door-streams.ts";
import { GuestClient } from "./guest-client.ts";
import {
  addJoinedEntries, closeJoinedDb, joinedEntries, joinedEntry, joinedFile, joinedRoom, joinedSummary,
  markJoinedFilesDeleted, readJoined, resetJoined, saveJoined, setJoinedState, type JoinedEntry,
} from "./joined.ts";

const me = { id: "guest", name: "Guest" };
const file = { id: "photo", name: "photo.png", type: "image/png", bytes: 10, sha256: "a".repeat(64) };
const line = (seq: number): JoinedEntry => ({
  seq, at: seq, id: String(seq).padStart(6, "0"), text: `line ${seq}`, author: { kind: "host", id: "host", name: "Host" },
});
const join = () => saveJoined("room", "example.invalid", me, "fixture");
beforeAll(() => mkdirSync(DATA_DIR, { recursive: true }));
afterEach(() => {
  configureRoomDoor(null);
  closeRoomsDb();
  vi.restoreAllMocks();
});

// Shadow the table for reads only. Each evaluation of a stored JSON body counts,
// including SQL predicates on rows that never reach the result set.
function countBodies() {
  const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  joinedEntries("room", 1);
  const db = prepare.mock.contexts.at(-1);
  prepare.mockRestore();
  if (!(db instanceof DatabaseSync)) throw new Error("Missing joined database");
  let reads = 0;
  db.function("visit", (body) => { reads++; return body; });
  db.exec("CREATE TEMP VIEW entries AS SELECT room_id, seq, visit(body) AS body FROM main.entries");
  return () => reads;
}

it("reads only the new tail when a large unread room changes", () => {
  const room = join();
  addJoinedEntries("room", Array.from({ length: 2000 }, (_, i) => line(i + 1)));
  expect(joinedSummary(room).unread).toBe(2000);
  addJoinedEntries("room", [line(2001), line(2001), { ...line(2002), author: { kind: "person", ...me } }]);
  const reads = countBodies();
  expect(joinedSummary(room)).toMatchObject({ unread: 2001, lastEntry: { seq: 2002 } });
  expect(reads()).toBeLessThan(10);
});

it("reads only the entry carrying the requested picture", () => {
  join();
  addJoinedEntries("room", [...Array.from({ length: 2000 }, (_, i) => line(i + 1)), { ...line(2001), files: [file] }]);
  const reads = countBodies();
  expect(joinedFile("room", file.id)).toEqual(file);
  expect(joinedFile("room", "absent")).toBeNull();
  expect(reads()).toBeLessThan(10);
});

it("indexes pictures already held before an upgrade and isolates rooms", () => {
  join();
  addJoinedEntries("room", [{ ...line(1), files: [file] }]);
  closeJoinedDb();
  const db = new DatabaseSync(pathJoin(DATA_DIR, "joined.db"));
  try {
    db.exec("DROP TRIGGER entries_files_insert; DROP TRIGGER entries_files_delete; DROP TABLE entry_files");
  } finally {
    db.close();
  }
  expect(joinedFile("room", file.id)).toEqual(file);
  expect(joinedFile("other", file.id)).toBeNull();
  resetJoined("room");
  addJoinedEntries("room", [{ ...line(1), files: [{ ...file, id: "replacement" }] }]);
  expect(joinedFile("room", file.id)).toBeNull();
  expect(joinedFile("room", "replacement")).toMatchObject({ id: "replacement" });
});

it("keeps late history, partial reads, host seats, pictures and resets consistent", () => {
  const room = join();
  addJoinedEntries("room", [line(4), { ...line(6), files: [file] }]);
  expect(joinedSummary(room).unread).toBe(2);
  readJoined("room", 3);
  addJoinedEntries("room", [line(1), { ...line(5), files: [file] }, { ...line(6), files: [{ ...file, id: "ignored" }] }]);
  expect(joinedSummary(room).unread).toBe(3);
  expect(joinedFile("room", "ignored")).toBeNull();
  closeJoinedDb();
  expect(joinedFile("room", file.id)).toEqual(file);
  expect(markJoinedFilesDeleted("room", [file.id])).toBe(2);
  expect(joinedFile("room", file.id)).toBeNull();
  setJoinedState("room", { version: 1, me: { ...me, host: true }, host: "Host", roomName: "Team", instructions: "", people: [], bots: [] });
  expect(joinedSummary(joinedRoom("room")!).unread).toBe(0);
  resetJoined("room");
  addJoinedEntries("room", [line(6)]);
  expect(joinedFile("room", file.id)).toBeNull();
  expect(joinedSummary(room).unread).toBe(1);
});

it("opens with 200 entries and can page all the way to the first picture past 10,000", async () => {
  join();
  const first = { ...line(1), files: [file] };
  addJoinedEntries("room", [first, ...Array.from({ length: 10_000 }, (_, i) => line(i + 2))]);
  const client = new GuestClient({ bases: () => [], joiner: () => ({ name: me.name, device: "fixture" }) });
  expect(client.room("room")?.entries).toHaveLength(200);
  const page = client.room("room", 10_000)!;
  expect(page.hasMore).toBe(true);
  expect(await client.older("room", page.entries[0]!.seq)).toEqual({ ok: true, value: true });
  expect(client.room("room", 10_200)?.entries[0]).toEqual(first);
  expect(joinedEntry("room", first.id)).toEqual(first);
});

function host() {
  const store = new Store(() => ({ instanceId: "fake", model: "m" }));
  const roomId = createRoom("Team").id;
  const { threadId } = store.createGroup("Team", [store.createBot().id], false, undefined, undefined, { roomId });
  configureRoomDoor({ store, hostName: () => "Host" });
  const rows = store.messagesFor(threadId);
  const first = store.appendMessage(threadId, { kind: "text", role: "bot", text: "earliest lighthouse", roomFiles: [file] });
  for (let i = 0; i < 201; i++) store.appendMessage(threadId, { kind: "text", role: "bot", text: "later" });
  let reads = 0;
  for (const row of rows) Object.defineProperty(row, "kind", { get() { reads++; return "text"; } });
  return { store, roomId, threadId, first, reads: () => reads };
}

it("checks for onboarding without visiting old hosted messages on send", () => {
  const { store, threadId, reads } = host();
  store.appendMessage(threadId, { kind: "text", role: "user", text: "next" });
  expect(reads()).toBeLessThan(10);
});

it("syncs working status without scanning unrelated text", () => {
  const { roomId, reads } = host();
  pushRoomStatus(roomId);
  expect(reads()).toBeLessThan(10);
});

it("keeps answers that arrived before their question in an ordinary synced group", () => {
  const selection = () => ({ instanceId: "fake", model: "m" });
  const store = new Store(selection);
  const { threadId } = store.createGroup("Team", [store.createBot().id]);
  replaceThread(threadId, [
    { id: "reply", parentId: "question", role: "user", kind: "text", answersCard: "question", text: "Yes", at: 2 },
    { id: "question", parentId: null, role: "bot", kind: "options", card: { askUser: true, staysOpen: true, subtitle: "Proceed?", title: "Pick", options: ["Yes"] }, at: 1 },
  ], "reply");
  const cold = new Store(selection);
  configureRoomDoor({ store: cold, hostName: () => "Host" });
  expect(openAsks(threadId, () => cold.messagesFor(threadId))).toEqual([]);
});

it("finds the main step without opening each later side reply", () => {
  const { store, threadId } = host();
  const first = store.appendMessage(threadId, { role: "bot", kind: "activity" });
  for (let i = 0; i < 50; i++) store.appendMessage(threadId, { role: "bot", kind: "activity", roomReplyId: "side" });
  let checked = 0;
  messageDatabase().function("json_extract", { deterministic: true }, (json, path) => {
    if (path === "$.roomReplyId") checked++;
    return JSON.parse(String(json))[String(path).slice(2)] ?? null;
  });
  try {
    expect(roomSlotTail(threadId, threadId)?.[0]?.id).toBe(first.id);
    expect(checked).toBeLessThan(10);
  } finally {
    closeMessageDb();
  }
});

it("looks up old steps off the server thread during the first fill", async () => {
  const { store, roomId, threadId } = host();
  const bot = store.bots[0]!;
  const from = { botId: bot.id, name: bot.name, color: bot.color };
  store.appendMessage(threadId, { role: "bot", kind: "activity", from, tool: { name: "read" } });
  for (let i = 0; i < 50; i++) store.appendMessage(threadId, { role: "bot", kind: "activity", roomReplyId: "side" });
  store.patchGroup(store.groupByThread(threadId)!.id, { busyBotId: bot.id });
  const db = messageDatabase();
  db.prepare("DELETE FROM lookup_rows WHERE thread_id = ?").run(threadId);
  db.exec("INSERT INTO lookup_rows_unfilled SELECT MAX(rowid) FROM messages");
  let checked = 0;
  db.function("json_extract", { deterministic: true }, (json, path) => {
    if (path === "$.roomReplyId") checked++;
    return JSON.parse(String(json))[String(path).slice(2)] ?? null;
  });
  try {
    await pushRoomStatus(roomId);
    expect(checked).toBeLessThan(10);
  } finally {
    db.exec("DELETE FROM lookup_rows_unfilled");
    closeMessageDb();
  }
});

/** A guest watches two bots take turns while old steps are still read on the worker. */
function watchedRoom() {
  const { store, roomId, threadId } = host();
  const bots = [store.bots[0]!, store.createBot({ name: "Other" }, { seedMessages: false })];
  const group = store.groupByThread(threadId)!;
  store.patchGroup(group.id, { memberIds: bots.map((bot) => bot.id) });
  const works = (at: number, tool: string) => {
    const { id, name, color } = bots[at]!;
    store.appendMessage(threadId, { role: "bot", kind: "activity", from: { botId: id, name, color }, tool: { name: tool } });
    store.patchGroup(group.id, { busyBotId: id });
  };
  works(0, "read");
  const db = messageDatabase();
  db.prepare("DELETE FROM lookup_rows WHERE thread_id = ?").run(threadId);
  db.exec("INSERT INTO lookup_rows_unfilled SELECT MAX(rowid) FROM messages");
  const res = Object.assign(new EventEmitter(), { written: [] as string[], writableLength: 0, write(chunk: string) { this.written.push(chunk); return true; } });
  goLive(openDoorStream(roomId, "guest", res as unknown as ServerResponse), 0);
  onTestFinished(() => {
    res.emit("close");
    messageDatabase().exec("DELETE FROM lookup_rows_unfilled");
    closeMessageDb();
  });
  const working = () => res.written.map((chunk) => JSON.parse(chunk.slice(6))).filter((frame) => frame.kind === "status").at(-1)?.working;
  return { store, roomId, threadId, group, other: bots[1]!.id, works, working };
}

it("keeps the newest busy bot when an older one's step is read last", async () => {
  const { store, roomId, threadId, other, works, working } = watchedRoom();
  openAsks(threadId, () => store.messagesFor(threadId));
  const older = pushRoomStatus(roomId);
  works(1, "write");
  await pushRoomStatus(roomId);
  await older;
  expect(working()).toEqual([expect.objectContaining({ id: other, step: "writingFile" })]);
});

it("shows no bot at work in a group deleted while its step was read", async () => {
  const { store, roomId, threadId, group, working } = watchedRoom();
  openAsks(threadId, () => store.messagesFor(threadId));
  const status = pushRoomStatus(roomId);
  store.deleteGroup(group.id);
  await status;
  expect(working()).toBeUndefined();
});

it("keeps the newest status when an older question read fails", async () => {
  const { roomId, other, works, working } = watchedRoom();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const send = Worker.prototype.postMessage;
  let fail: (() => void) | undefined;
  vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, request, transfer) {
    if (request.roomAsks && !fail) fail = () => this.emit("message", { id: request.id, error: "database is locked" });
    else send.call(this, request, transfer);
  });
  const older = pushRoomStatus(roomId);
  works(1, "write");
  const newest = pushRoomStatus(roomId);
  fail!();
  await Promise.all([older, newest]);
  expect(warn).toHaveBeenCalledExactlyOnceWith("room questions read failed", expect.any(Error));
  expect(working()).toEqual([expect.objectContaining({ id: other, step: "writingFile" })]);
});

it("finds the original entries for questions off the server thread during the first fill", async () => {
  const { store, roomId, threadId } = host();
  const bot = store.bots[0]!;
  const from = { botId: bot.id, name: bot.name, color: bot.color };
  const line = store.appendMessage(threadId, { role: "user", kind: "text", text: "go", roomEntryId: "entry" });
  for (let i = 0; i < 50; i++) store.appendMessage(threadId, { role: "bot", kind: "text", text: "later" });
  for (let i = 0; i < 5; i++) store.appendMessage(threadId, { role: "bot", kind: "options", from, turnLineId: line.id, card: { askUser: true, staysOpen: true, title: "Pick", subtitle: String(i), options: ["Yes"] } });
  const db = messageDatabase();
  db.prepare("DELETE FROM lookup_rows WHERE thread_id = ?").run(threadId);
  db.exec("INSERT INTO lookup_rows_unfilled SELECT MAX(rowid) FROM messages");
  const native = new DatabaseSync(":memory:");
  const extract = native.prepare("SELECT json_extract(?, ?) AS value");
  let checked = 0;
  db.function("json_extract", { deterministic: true }, (json, path) => {
    if (path === "$.roomEntryId") checked++;
    return extract.get(json, path)!.value ?? null;
  });
  try {
    await pushRoomStatus(roomId);
    expect(checked).toBeLessThan(20);
  } finally {
    native.close();
    db.exec("DELETE FROM lookup_rows_unfilled");
    closeMessageDb();
  }
});

it("keeps a cold room unloaded while the older question list is being filled", async () => {
  const { store, roomId, threadId } = host();
  store.appendMessage(threadId, { role: "bot", kind: "options", card: { askUser: true, title: "Pick", subtitle: "Go?", options: ["Yes"] } });
  const db = messageDatabase();
  db.prepare("DELETE FROM ask_rows WHERE thread_id = ?").run(threadId);
  db.exec("INSERT INTO ask_rows_unfilled SELECT MAX(rowid) FROM messages");
  try {
    const cold = new Store(() => ({ instanceId: "fake", model: "m" }));
    configureRoomDoor({ store: cold, hostName: () => "Host" });
    await pushRoomStatus(roomId);
    expect.soft(cold.loaded(threadId)).toBe(false);
    expect(openAsks(threadId, () => cold.messagesFor(threadId))).toHaveLength(1);
  } finally {
    db.exec("DELETE FROM ask_rows_unfilled");
  }
});

it("a typed line ends the main step both before and after the rest of its page lands", () => {
  const { store, threadId } = host();
  store.appendMessage(threadId, { role: "bot", kind: "activity" });
  const line = store.appendMessage(threadId, { role: "user", kind: "text", text: "stop" });
  expect(roomSlotTail(threadId, threadId)?.[0]?.id).toEqual(line.id);
  for (let i = 0; i < 64; i++) store.appendMessage(threadId, { role: "bot", kind: "activity", roomReplyId: "side" });
  expect(roomSlotTail(threadId, threadId)?.[0]?.id).toEqual(line.id);
});

it("keeps an approval that reused the position of a moved question", () => {
  const { store, threadId } = host();
  const card = { title: "Pick", subtitle: "Proceed?", options: ["Yes"] };
  const question = { id: "q", at: 1, role: "bot" as const, kind: "options" as const, card: { ...card, askUser: true as const } };
  replaceThread(threadId, [question], question.id);
  insertMessage(threadId, question);
  const approval = { ...question, id: "a", card: { ...card, requestId: "approve" } };
  replaceThread(threadId, [approval], approval.id);
  expect(openAsks(threadId, () => store.messagesFor(threadId)).map((message) => message.id)).toEqual(["a"]);
});

it("looks up a busy bot's step and question without loading the room", () => {
  const { store, roomId, threadId } = host();
  const bot = store.bots[0]!;
  const from = { botId: bot.id, name: bot.name, color: bot.color };
  const line = store.appendMessage(threadId, { role: "user", kind: "text", text: "go", roomEntryId: "entry" });
  store.appendMessage(threadId, { role: "bot", kind: "options", from, turnLineId: line.id, card: { askUser: true, title: "Pick", subtitle: "Proceed?", options: ["Yes"] } });
  store.appendMessage(threadId, { role: "bot", kind: "activity", from, tool: { name: "read" } });
  const cold = new Store(() => ({ instanceId: "fake", model: "m" }));
  cold.patchGroup(cold.groupByThread(threadId)!.id, { busyBotId: bot.id });
  configureRoomDoor({ store: cold, hostName: () => "Host", turnLine: () => ({ from, turnLineId: line.id }) });
  const count = countRows();
  pushRoomStatus(roomId);
  expect(count.rows).toBeLessThan(50);
  expect(cold.loaded(threadId)).toBe(false);
});

it("keeps waiting questions through tool steps and rechecks a late answer", () => {
  const { store, threadId } = host();
  const messages = () => store.messagesFor(threadId);
  const card = { askUser: true, staysOpen: true, title: "Pick", options: ["Yes"] } as const;
  for (let i = 0; i < 40; i++) store.appendMessage(threadId, { role: "bot", kind: "options", card: { ...card, options: ["Yes"], subtitle: String(i) } });
  const open = openAsks(threadId, messages);
  expect(open).toHaveLength(40);
  const tool = store.appendMessage(threadId, { role: "bot", kind: "activity", tool: { name: "read" } });
  const count = countRows();
  expect(openAsks(threadId, messages)).toEqual(open);
  store.patchMessage(threadId, tool.id, { tool: { name: "read", ok: true } });
  expect(openAsks(threadId, messages)).toEqual(open);
  expect(count.rows).toBeLessThan(20);
  applySyncedRows(threadId, [{ role: "user", kind: "text", at: 1, id: "late", answersCard: open[0]!.id, text: "Yes" }]);
  expect(openAsks(threadId, messages)).toEqual(open.slice(1));
});

it("does not revisit every question when one quoted line has not arrived", () => {
  const { store, roomId, threadId, first } = host();
  const [botId] = store.groupByThread(threadId)!.memberIds;
  const from = { botId: botId!, name: "Bot", color: "blue" };
  for (let i = 0; i < 40; i++) store.appendMessage(threadId, {
    role: "bot", kind: "options", from, turnLineId: i ? first.id : "late",
    card: { askUser: true, staysOpen: true, title: "Pick", options: ["Yes"], subtitle: String(i) },
  });
  pushRoomStatus(roomId);
  const count = countRows();
  pushRoomStatus(roomId);
  expect(count.rows).toBeLessThan(10);
});

it("finds and pages the first hosted picture outside the opening page", () => {
  const { threadId, first } = host();
  const hit = searchMessages("earliest lighthouse", 1, threadId)[0]!;
  expect(hit.messageId).toBe(first.id);
  expect(storedWindow(threadId, hit.messageId, 200)?.messages[0]).toMatchObject({ id: first.id, roomFiles: [file] });
});
