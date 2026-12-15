import { mkdirSync } from "node:fs";
import { join as pathJoin } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { searchMessages, storedWindow } from "../message-db.ts";
import { Store } from "../store.ts";
import { closeRoomsDb, createRoom } from "./db.ts";
import { configureRoomDoor, pushRoomStatus } from "./door.ts";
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

it("finds and pages the first hosted picture outside the opening page", () => {
  const { threadId, first } = host();
  const hit = searchMessages("earliest lighthouse", 1, threadId)[0]!;
  expect(hit.messageId).toBe(first.id);
  expect(storedWindow(threadId, hit.messageId, 200)?.messages[0]).toMatchObject({ id: first.id, roomFiles: [file] });
});
