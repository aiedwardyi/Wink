import { mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import { Store } from "../store.ts";
import { removeTestData } from "../testing/test-home.ts";
import { fromMember } from "../../shared/room-routing.ts";
import { isVisitor } from "../../shared/visitors.ts";
import { closeAsksDb, configureRoomAsks, type HostedGroup } from "./asks.ts";
import {
  addPerson, closeRoomsDb, createRoom, lastRoomPersonLine, openLine, pinnedText, recentRoomEntries, recentTeamEntries, roomCallsAfter, roomEntriesAfter, roomEntriesById, roomEntry, roomStops, roomsDatabase, stopRoom, visitorLine, type RoomAuthor, type RoomEntryDraft,
} from "./db.ts";
import { doorEntry, guestEntry } from "./door-streams.ts";
import { addJoinedEntries, closeJoinedDb, joinedSpoken, saveJoined } from "./joined.ts";
import { screenRow, writeRoomEntry } from "./mirror.ts";
import { liveBotChain } from "./send.ts";
import { sqlMember, sqlVisitor } from "./visitor-lines.ts";
import { addVisitor, makeVisitorLink, markOldLine, visitorDeletions } from "./visitors.ts";

const HOST: RoomAuthor = { kind: "host", id: "host", name: "Edward" };
const KIM: RoomAuthor = { kind: "person", id: `visitor-${"k".repeat(22)}`, name: "Kim (guest)" };

const ROOT = join(import.meta.dirname, "..", "..");
/** The owner's own lines from every PC of theirs: named by their seats, which no guest has. */
const HOST_SEATS = "(author_kind <> 'bot' AND COALESCE(author_seat, author_id) IN (SELECT person_id FROM room_host_seats WHERE room_id = ?1))";
const sources = () => ["server", "shared", "src"].flatMap((top) => readdirSync(join(ROOT, top), { recursive: true, encoding: "utf8" })
  .map((path) => `${top}/${path.replaceAll("\\", "/")}`).filter((path) => /\.tsx?$/.test(path) && !/\.test\.tsx?$|\/testing\//.test(path)));

let store: Store;
let group: HostedGroup;
let atlas: RoomAuthor;
let birch: RoomAuthor;

beforeEach(() => {
  closeRoomsDb();
  closeAsksDb();
  closeJoinedDb();
  removeTestData(DATA_DIR);
  mkdirSync(DATA_DIR, { recursive: true });
  store = new Store(() => ({ instanceId: "fake", model: "m" }));
  const bots = ["Atlas", "Birch"].map((name) => store.patchBot(store.createBot().id, { name })!);
  [atlas, birch] = bots.map(({ id, name }): RoomAuthor => ({ kind: "bot", id, name })) as [RoomAuthor, RoomAuthor];
  group = store.createGroup("Menu", bots.map((bot) => bot.id), false, undefined, undefined, { roomId: createRoom("Menu").id }) as HostedGroup;
  configureRoomAsks({ store, hostName: () => HOST.name, instance: vi.fn() as never, dispatch: vi.fn(), stopTurn: vi.fn(async () => {}), endSession: vi.fn(async () => {}), alert: vi.fn(), replying: () => [{ id: birch.id }] as never });
});
afterEach(() => {
  configureRoomAsks(null);
  closeAsksDb();
  closeRoomsDb();
  closeJoinedDb();
});

const writes = (author: RoomAuthor, text: string, replyToId?: string) => writeRoomEntry(store, group, { author, text, ...(replyToId ? { replyToId } : {}), ...(author === KIM ? { typed: "" } : {}) }).entry;

describe("a guest's words", () => {
  const ZYNDRA: RoomAuthor = { ...KIM, name: "Zyndra (guest)" };
  const FILE = { id: "f".repeat(24), name: "vexlore.pdf", type: "application/pdf", bytes: 7, sha256: "0".repeat(64) };
  const MARKS = /zyndra|qorvex|vexlore/i;
  const whole = (replyToId: string) => ({ author: ZYNDRA, text: "@Atlas qorvex", files: [FILE], replyToId });
  /** Her line, an answer to the host's. */
  function line() {
    const asked = writes(HOST, "welcome");
    const draft: RoomEntryDraft = { ...whole(asked.id), typed: "" };
    return { asked, ...writeRoomEntry(store, group, draft) };
  }

  it("catches up on deletions only for files this guest could see", () => {
    const { roomId } = group.hosted;
    const post = (id: string) => {
      const { entry } = writeRoomEntry(store, group, { author: HOST, text: "Menu", files: [{ ...FILE, id }] });
      roomsDatabase().prepare("INSERT INTO room_file_deletions VALUES (?, ?)").run(roomId, id);
      return entry.seq;
    };
    post("a".repeat(24));
    makeVisitorLink(roomId);
    const { visitor } = addVisitor(roomId, "Kim");
    markOldLine(roomId, post("b".repeat(24)));
    const after = post(FILE.id);
    post("c".repeat(24));
    expect(visitorDeletions(visitor, after)).toEqual([FILE.id]);
  });

  it("stand in the room's log and in no other file, row or answer", () => {
    const { roomId } = group.hosted;
    const { asked, entry, message } = line();
    expect(entry).toEqual({ seq: 2, id: entry.id, at: entry.at, author: { ...KIM, name: "Guest" }, text: "", typed: "" });
    const answers = [roomEntry(roomId, entry.id), recentRoomEntries(roomId, 9), roomEntriesAfter(roomId, 0, 9), [...roomEntriesById(roomId, [entry.id]).values()], store.messagesFor(group.threadId), pinnedText(entry)];
    for (const answer of answers) expect(JSON.stringify(answer)).not.toMatch(MARKS);
    expect(JSON.stringify(answers)).toContain(entry.id);
    expect(recentTeamEntries(roomId, 9).map(({ id }) => id)).toEqual([asked.id]);
    expect(message).toMatchObject({ role: "bot", kind: "note", noteType: "visitor", quiet: true, roomEntryId: entry.id });
    store.flushSaves();
    const files = readdirSync(DATA_DIR, { recursive: true, encoding: "utf8" }).filter((path) => statSync(join(DATA_DIR, path)).isFile() && MARKS.test(readFileSync(join(DATA_DIR, path), "latin1")));
    expect(files.filter((path) => !/^rooms\.db(?:-wal)?$/.test(path))).toEqual([]);
    expect(files).not.toEqual([]);
  });

  it("open for a person's eyes, also under a line that answers them", () => {
    const { asked, entry, message } = line();
    expect(visitorLine(entry.id)).toMatchObject(whole(asked.id));
    expect(openLine(entry)).toEqual(visitorLine(entry.id));
    expect([visitorLine(asked.id), visitorLine("nothing"), openLine(asked)]).toEqual([null, null, asked]);
    const [first] = store.messagesFor(group.threadId);
    const { noteType: _noteType, quiet: _quiet, ...place } = message;
    expect(screenRow(message)).toEqual({ ...place, role: "user", kind: "text", origin: "person", author: ZYNDRA, text: "@Atlas qorvex", roomFiles: [FILE], replyToId: first!.id });
    expect(screenRow(first!)).toBe(first);
    expect(screenRow({ ...message, roomEntryId: "gone" })).toMatchObject({ role: "user", kind: "text", author: { id: "visitor-", name: "Guest (guest)" }, text: "" });
  });

  it("go to a PC that keeps them from its bots, and to no older one", () => {
    const { asked, entry } = line();
    const to = (headers: Record<string, string>) => guestEntry({ req: { headers } } as unknown as ServerResponse, doorEntry(entry));
    expect(to({ "x-orbit-room-visitors": "1" })).toEqual({ seq: 2, id: entry.id, at: entry.at, typed: "", ...whole(asked.id) });
    expect(to({ "x-orbit-room-many-files": "1" })).toEqual({ seq: 2, id: entry.id, at: entry.at, typed: "", author: { ...KIM, name: "Guest" }, text: "A guest wrote here. Update Wink to read it.", standIn: true });
    expect(guestEntry({ req: { headers: {} } } as unknown as ServerResponse, doorEntry(asked))).toEqual(doorEntry(asked));
  });

  it("are asked for by the screens and the doors alone", () => {
    const opens = /\b(visitorLine|openLine|screenRow|windowRow|roomEntriesWithFile|joinedVisitorLine|openJoined)\b/g;
    const asks = Object.fromEntries(sources().filter((path) => !["server/rooms/db.ts", "server/rooms/joined.ts"].includes(path)).flatMap((path) => {
      const names = [...readFileSync(join(ROOT, path), "utf8").replace(/^(?:import .*|\s*(?:\/\/|\/?\*).*|export (?:const|function) \w+)/gm, "").matchAll(opens)].map((match) => match[1]!);
      return names.length ? [[path, [...new Set(names)].sort()]] : [];
    }));
    expect(asks, "a prompt, a note or a search reads the line as it comes: who and when, no words").toEqual({
      "server/index.ts": ["windowRow"],
      "server/rooms/asks.ts": ["openLine"],
      "server/rooms/door-streams.ts": ["visitorLine"],
      "server/rooms/file-routes.ts": ["screenRow"],
      "server/rooms/guest-client.ts": ["openJoined"],
      "server/rooms/mirror.ts": ["openLine", "screenRow", "visitorLine"],
      "server/rooms/my-room-bots.ts": ["joinedVisitorLine"],
      "server/rooms/visitor-door.ts": ["openLine"],
      "server/rooms/visitor-files.ts": ["roomEntriesWithFile"],
      "server/rooms/visitor-prompt.ts": ["visitorLine"],
      "server/thread-routes.ts": ["screenRow"],
    });
    const reads = sources().filter((path) => {
      const source = readFileSync(join(ROOT, path), "utf8");
      if (path !== "server/rooms/asks.ts") return /\bFROM log\b/.test(source);
      const answered = "SELECT 1 FROM log draft JOIN log answer ON answer.room_id = draft.room_id AND answer.seq > draft.seq";
      expect(source).toContain(answered);
      return /\bFROM log\b/.test(source.replace(answered, ""));
    });
    expect(reads, "the log's rows open in server/rooms/db.ts").toEqual(["server/rooms/db.ts", "server/rooms/files.ts", "server/rooms/visitors.ts"]);
    const copies = sources().filter((path) => /joined\.db|\bFROM entries\b/.test(readFileSync(join(ROOT, path), "utf8").replace(/^\s*(?:\/\/|\/?\*).*/gm, "")));
    expect(copies, "a teammate's copy opens in server/rooms/joined.ts").toEqual(["server/group-lines.ts", "server/rooms/joined.ts"]);
  });

  it("are reacted to for people alone: no prompt, wake or note knows of a guest's reaction", () => {
    const readers = sources().filter((path) => /[vV]isitorMarks|visitor_marks|\bwindowRow\b/.test(readFileSync(join(ROOT, path), "utf8")));
    expect(readers, "a guest's reaction goes to windows and guests' pages; a bot must never read one").toEqual([
      "server/index.ts",
      "server/rooms/door-streams.ts", "server/rooms/door.ts", "server/rooms/guest-client.ts", "server/rooms/joined-routes.ts", "server/rooms/joined.ts", "server/rooms/mirror.ts", "server/rooms/visitor-door.ts", "server/rooms/visitor-marks.ts",
      "src/components/Reactions.tsx", "src/lib/team-rooms.ts", "src/state/store-types.ts",
    ]);
    expect(readFileSync(join(ROOT, "server/index.ts"), "utf8").match(/\bwindowRow\(/g), "clientMessage, a row on its way to a window").toHaveLength(1);
  });
});

describe("a guest's line is nobody's word", () => {
  it("leaves the host the last person who spoke", () => {
    const asked = writes(HOST, "@Atlas start");
    writes(atlas, "@Birch take over");
    writes(KIM, "hello");
    expect(lastRoomPersonLine(group.hosted.roomId)?.id).toBe(asked.id);
  });

  it("ends no Stop, a member's line does", () => {
    const { roomId } = group.hosted;
    const mina = addPerson(roomId, "Mina", []);
    stopRoom(roomId, writes(atlas, "@Birch take over").seq);
    writes(KIM, "hello");
    expect(roomStops(roomId)).toEqual([{ seq: 1 }]);
    const line = writes({ kind: "person", id: mina.id, name: mina.name }, "go on");
    expect(roomStops(roomId)).toEqual([{ seq: 1, until: line.seq }]);
  });

  it("ends no Stop on a teammate's PC", () => {
    saveJoined("r1", "abcdefghijklmnop.wink.test", { id: "p1", name: "Mina" }, `wkg_${"k".repeat(43)}`);
    addJoinedEntries("r1", [atlas, KIM, HOST].map((author, at) => ({ seq: at + 1, id: `e${at + 1}`, at: at + 1, author, text: "hi" })));
    expect(joinedSpoken("r1", 1)).toBe(3);
  });

  it("keeps the strip of the bots that hand on, however many guests write", () => {
    writes(HOST, "@Atlas start");
    const tag = writes(atlas, "@Birch take over");
    expect(liveBotChain(group)).toBe(1);
    for (let at = 0; at < 120; at++) writes(KIM, `line ${at}`);
    expect(liveBotChain(group)).toBe(1);
    stopRoom(group.hosted.roomId, tag.seq);
    expect(liveBotChain(group)).toBe(0);
  });

  it("is told from the team's by one rule, in code and in a query", () => {
    const db = new DatabaseSync(":memory:");
    for (const author of [HOST, KIM, atlas, { kind: "person", id: "p1" }, { kind: "bot", id: KIM.id }, { kind: "person", id: "a-visitor-1" }, { kind: "person", id: "Visitor-1" }]) {
      const [row] = db.prepare(`SELECT ${sqlMember("kind", "id")} AS member, ${sqlVisitor("kind", "id")} AS visitor FROM (SELECT ? AS kind, ? AS id)`).all(author.kind, author.id);
      expect({ author, member: row!.member, visitor: row!.visitor }).toEqual({ author, member: Number(fromMember(author)), visitor: Number(isVisitor(author)) });
    }
    db.close();
  });

  it("has no second way to ask", () => {
    const own = /(?:kind['")]*\s*(?:!=|<>)\s*'bot')|findLast\([^)]*kind !== "bot"/;
    const files = sources().filter((path) => path !== "server/rooms/visitor-lines.ts" && own.test(readFileSync(join(ROOT, path), "utf8").replace(HOST_SEATS, "")));
    expect(files, "ask fromMember (shared/room-routing.ts), in a query sqlMember (server/rooms/visitor-lines.ts)").toEqual([]);
  });

  it("is no request a PC missed", () => {
    const answer = writes(birch, "done");
    writes(KIM, "thanks", answer.id);
    expect(roomCallsAfter(group.hosted.roomId, 0, 100, 0, 10)).toEqual([]);
  });
});
