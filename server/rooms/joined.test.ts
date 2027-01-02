import { mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import {
  addJoinedEntries,
  changeJoinedPost,
  closeJoinedDb,
  dropMyRoomBot,
  endJoined,
  finishBotAnswer,
  holdMyBotAsk,
  joinedBotGroups,
  keepBotAnswer,
  keepJoinedPost,
  nextJoinedPost,
  nextBotAnswer,
  joinedEntries,
  joinedEntry,
  joinedLinkedFile,
  joinedCursor,
  joinedCode,
  joinedKey,
  joinedRoom,
  joinedRooms,
  joinedStops,
  joinedWorks,
  moveJoined,
  myBotAsks,
  myRoomBots,
  removeJoined,
  resetJoined,
  roomTaskThreads,
  saveJoined,
  saveJoinedCode,
  saveMyRoomBot,
  sentLine,
  setJoinedBotShared,
  setJoinedLinks,
  setJoinedState,
  setJoinedWorks,
  setMyRoomBotTurn,
  stopJoinedRoom,
  strikeEcho,
  takenEchoes,
  takeMyBotAsk,
  takeSharedAsks,
  threadRoom,
  type JoinedEntry,
  type JoinedState,
} from "./joined.ts";

const KEY = `wkg_${"k".repeat(43)}`;
const HOST = "abcdefghijklmnop.wink.test";
const ME = { id: "p1", name: "Mina" };

const entry = (seq: number, text = `line ${seq}`): JoinedEntry => ({ seq, id: `e${seq}`, at: seq, author: { kind: "host", id: "host", name: "Edward" }, text });
const state = (version: number, roomName = "Team"): JoinedState => ({ version, roomName, instructions: "", host: "Edward", me: ME, people: [ME], bots: [] });
const WINK = { id: "b1", name: "Wink", color: "blue" };
/** A state held by a build from before bots in rooms. */
const heldState = (version: number) => {
  const { bots: _bots, ...held } = state(version);
  return held as JoinedState;
};

beforeAll(() => mkdirSync(DATA_DIR, { recursive: true }));
afterEach(() => {
  vi.restoreAllMocks();
  closeJoinedDb();
});

describe("joined.db", () => {
  it.each([
    ["Hey @Mina Kim has it", "Hey **@Mina Kim** has it"],
    ["Hey @Mina Kim has it", "Can @Mina Kim handle it?"],
    ["@Mina Kim has it", "Could @Mina Kim have it? @Mina agreed"],
    ["@Mina Kim has it", "[@Mina] Kim has it"],
    ["Can @샘이가 do it", "Could @샘이가 do it?"],
  ])("keeps the same waiting tag in %s when saved as %s", (text, edit) => {
    const room = crypto.randomUUID();
    const me = { ...ME, name: text.includes("샘") ? "샘" : ME.name };
    saveJoined(room, HOST, me, KEY);
    setJoinedState(room, { ...state(1), me, people: [me] });
    expect(keepJoinedPost(room, { sendId: "pick", text, mentionIds: [me.id], mentionAt: [0] })).toBe(true);
    changeJoinedPost(room, "pick", edit);
    expect(nextJoinedPost(room)).toMatchObject({ mentionIds: [me.id], mentionAt: [0] });
  });

  it("keeps the spelling chosen before a rename while a line waits", () => {
    const room = "rename";
    saveJoined(room, HOST, ME, KEY);
    setJoinedState(room, state(1));
    keepJoinedPost(room, { sendId: "pick", text: "@Mina Kim has it", mentionIds: [ME.id], mentionAt: [0] });
    closeJoinedDb();
    setJoinedState(room, { ...state(2), people: [{ ...ME, name: "Rae" }] });
    changeJoinedPost(room, "pick", "**@Mina Kim** has it!");
    expect(nextJoinedPost(room)?.mentionIds).toEqual([ME.id]);
    changeJoinedPost(room, "pick", "**@Rae Kim** has it!");
    expect(nextJoinedPost(room)?.mentionIds).toBeUndefined();
  });

  it("keeps a waiting pick through brackets and restart, then drops an overwritten name", () => {
    const room = "picked";
    saveJoined(room, HOST, ME, KEY);
    setJoinedState(room, { ...state(1), bots: [{ ...WINK, name: "Mina Kim" }] });
    keepJoinedPost(room, { sendId: "pick", text: "@Mina Kim can help", mentionIds: [ME.id] });
    changeJoinedPost(room, "pick", "[@Mina Kim can help]");
    closeJoinedDb();
    expect(nextJoinedPost(room)?.mentionIds).toEqual([ME.id]);
    changeJoinedPost(room, "pick", "[@Ed can help]");
    expect(nextJoinedPost(room)?.mentionIds).toBeUndefined();
  });

  it("keeps the latest Stop for just its sender after a failed save and restart", () => {
    const room = "stop-save";
    saveJoined(room, HOST, ME, KEY);
    stopJoinedRoom(room, 1, "host");
    const raw = new DatabaseSync(join(DATA_DIR, "joined.db"));
    try {
      raw.exec("CREATE TRIGGER full BEFORE INSERT ON joined_person_stops BEGIN SELECT RAISE(ABORT, 'disk full'); END");
      expect(() => stopJoinedRoom(room, 7, ME.id)).toThrow("disk full");
      closeJoinedDb();
      expect(joinedStops(room)).toEqual(new Map([["host", 1], [ME.id, 7]]));
    } finally {
      raw.exec("DROP TRIGGER IF EXISTS full");
      raw.close();
    }
    stopJoinedRoom(room, 8, ME.id);
    closeJoinedDb();
    expect(joinedStops(room).get(ME.id)).toBe(8);
    endJoined(room, "left");
    removeJoined(room);
    expect(joinedStops(room).size).toBe(0);
  });

  it.each(["leave", "remove bot"])("drops waiting answers on %s", (action) => {
    const room = "waiting";
    saveJoined(room, HOST, ME, KEY);
    saveMyRoomBot(room, "bot", "local");
    expect(keepBotAnswer(room, "bot", "question", [{ sendId: "send", text: "answer" }])).toBe(true);
    if (action === "leave") endJoined(room, "left");
    else dropMyRoomBot(room, "bot");
    closeJoinedDb();
    expect(nextBotAnswer(room)).toBeUndefined();
  });

  it.each(["leave", "remove bot"])("drops a waiting answer's note on %s, and keeps one the host took", (action) => {
    const room = `noted-${action.replace(/\W/g, "-")}`;
    saveJoined(room, HOST, ME, KEY);
    saveMyRoomBot(room, "bot", "local");
    for (const sendId of ["taken", "waits"]) keepBotAnswer(room, "bot", undefined, [{ sendId: `${action}-${sendId}`, text: "answer" }], undefined, false, sendId);
    finishBotAnswer(`${action}-taken`, 1, "taken");
    if (action === "leave") endJoined(room, "left");
    else dropMyRoomBot(room, "bot");
    closeJoinedDb();
    expect(takenEchoes()).toEqual([{ sendId: `${action}-taken`, echo: "taken" }]);
    strikeEcho(`${action}-taken`);
    const raw = new DatabaseSync(join(DATA_DIR, "joined.db"));
    try {
      expect(raw.prepare("SELECT count(*) AS n FROM answer_echoes").get()?.n).toBe(0);
    } finally {
      raw.close();
    }
  });

  it("opens with no room left on the drive, and still sends an answer saved before notes were kept", () => {
    saveJoined("full", HOST, ME, KEY);
    saveMyRoomBot("full", "bot", "local");
    keepBotAnswer("full", "bot", undefined, [{ sendId: "old", text: "answer" }]);
    closeJoinedDb();
    const raw = new DatabaseSync(join(DATA_DIR, "joined.db"));
    raw.exec("DROP TABLE IF EXISTS answer_echoes; VACUUM");
    const pages = Number(raw.prepare("PRAGMA page_count").get()?.page_count);
    raw.close();
    const exec = DatabaseSync.prototype.exec;
    vi.spyOn(DatabaseSync.prototype, "exec").mockImplementationOnce(function (this: DatabaseSync, sql: string) {
      exec.call(this, `PRAGMA max_page_count = ${pages}`);
      return exec.call(this, sql);
    });
    expect(nextBotAnswer("full")).toMatchObject({ sendId: "old", echo: null });
    finishBotAnswer("old");
    expect([nextBotAnswer("full"), takenEchoes()]).toEqual([undefined, []]);
  });

  it.each([["note", "note"], ["n".repeat(9_000), null]])("saves an answer when a full drive has no room for its note's table, and never puts the note in the post", (echo, kept) => {
    const room = `no-room-${echo.length}`;
    saveJoined(room, HOST, ME, KEY);
    saveMyRoomBot(room, "bot", "local");
    closeJoinedDb();
    const raw = new DatabaseSync(join(DATA_DIR, "joined.db"));
    raw.exec("DROP TABLE IF EXISTS answer_echoes; VACUUM");
    const pages = Number(raw.prepare("PRAGMA page_count").get()?.page_count);
    raw.close();
    const exec = DatabaseSync.prototype.exec;
    vi.spyOn(DatabaseSync.prototype, "exec").mockImplementationOnce(function (this: DatabaseSync, sql: string) {
      exec.call(this, `PRAGMA max_page_count = ${pages}`);
      return exec.call(this, sql);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const [first, second] = [`${room}-1`, `${room}-2`];
    expect(keepBotAnswer(room, "bot", "q", [{ sendId: first, text: "Forty two" }, { sendId: second, text: "and a half" }], false, false, echo)).toBe(true);
    expect(warn).toHaveBeenCalledTimes(kept ? 0 : 1);
    const posts = [];
    for (let part = nextBotAnswer(room); part; part = nextBotAnswer(room)) {
      posts.push([JSON.parse(part.body), part.echo]);
      finishBotAnswer(part.sendId, posts.length, part.echo);
    }
    const post = { botId: "bot", replyToId: "q", starterLimited: false, unshared: false };
    expect(posts).toEqual([[{ ...post, sendId: first, text: "Forty two" }, kept], [{ ...post, sendId: second, text: "and a half" }, null]]);
    endJoined(room, "left");
    closeJoinedDb();
    expect([nextBotAnswer(room), takenEchoes()]).toEqual([undefined, kept ? [{ sendId: first, echo: kept }] : []]);
    strikeEcho(first);
    expect(takenEchoes()).toEqual([]);
  });

  it("opens a file from before linked files and named receipts with no room left, and names them once there is room", () => {
    const mine: JoinedEntry = { ...entry(1, "mine"), author: { kind: "person", id: ME.id, name: ME.name } };
    saveJoined("old", HOST, ME, KEY);
    addJoinedEntries("old", [mine, entry(2)]);
    closeJoinedDb();
    const raw = new DatabaseSync(join(DATA_DIR, "joined.db"));
    raw.exec(`DROP TABLE IF EXISTS entry_links; DROP TABLE joined_receipts;
      CREATE TABLE joined_receipts (room_id TEXT NOT NULL, receipt TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (room_id, receipt));
      INSERT INTO joined_receipts VALUES ('old', 'r', 2); VACUUM`);
    const pages = Number(raw.prepare("PRAGMA page_count").get()?.page_count);
    raw.close();
    const exec = DatabaseSync.prototype.exec;
    vi.spyOn(DatabaseSync.prototype, "exec").mockImplementationOnce(function (this: DatabaseSync, sql: string) {
      exec.call(this, `PRAGMA max_page_count = ${pages}`);
      return exec.call(this, sql);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const columns = () => {
      const file = new DatabaseSync(join(DATA_DIR, "joined.db"), { readOnly: true });
      try { return file.prepare("SELECT name FROM pragma_table_info('joined_receipts')").all().map((row) => row.name); } finally { file.close(); }
    };
    expect(joinedEntries("old", 10).map((line) => line.text)).toEqual(["mine", "line 2"]);
    expect([sentLine("old", mine) !== null, joinedLinkedFile("old", "f1")]).toEqual([true, null]);
    setJoinedLinks("old", [{ id: "e1", links: {} }], true);
    expect(columns()).not.toContain("line");
    expect(warn).toHaveBeenCalledTimes(1);
    closeJoinedDb();

    expect(sentLine("old", mine)).not.toBeNull();
    expect(columns()).toContain("line");
    const file = { id: "f1", name: "a.html", type: "text/html", bytes: 1, sha256: "a".repeat(64) };
    setJoinedLinks("old", [{ id: "e1", links: { "a.html": file } }]);
    expect([joinedLinkedFile("old", "f1"), joinedEntries("old", 10)[0]?.links]).toEqual([file, { "a.html": file }]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("opens a file from before named receipts while another process writes to it, and names them once it is free", () => {
    const mine: JoinedEntry = { ...entry(1, "mine"), author: { kind: "person", id: ME.id, name: ME.name } };
    saveJoined("old", HOST, ME, KEY);
    addJoinedEntries("old", [mine, entry(2)]);
    closeJoinedDb();
    const other = new DatabaseSync(join(DATA_DIR, "joined.db"));
    other.exec(`DROP TABLE IF EXISTS entry_links; DROP TABLE joined_receipts;
      CREATE TABLE joined_receipts (room_id TEXT NOT NULL, receipt TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (room_id, receipt));
      INSERT INTO joined_receipts VALUES ('old', 'r', 2); BEGIN IMMEDIATE`);
    const columns = () => other.prepare("SELECT name FROM pragma_table_info('joined_receipts')").all().map((row) => row.name);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(joinedEntries("old", 10).map((line) => line.text)).toEqual(["mine", "line 2"]);
      expect(sentLine("old", mine)).not.toBeNull();
      expect(columns()).not.toContain("line");
      expect(warn).toHaveBeenCalledTimes(1);
      closeJoinedDb();
      other.exec("ROLLBACK");
      expect(sentLine("old", mine)).not.toBeNull();
      expect(columns()).toContain("line");
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      other.close();
    }
  });

  it("keeps starterLimited on queued bot answers across restart", () => {
    const room = "limited";
    saveJoined(room, HOST, ME, KEY);
    saveMyRoomBot(room, "bot", "local");
    expect(keepBotAnswer(room, "bot", "q1", [{ sendId: "s1", text: "one" }], true)).toBe(true);
    closeJoinedDb();
    expect(JSON.parse(nextBotAnswer(room)!.body)).toEqual({ botId: "bot", replyToId: "q1", starterLimited: true, unshared: false, sendId: "s1", text: "one" });
  });

  it("makes the table for waiting questions at the first one, so a full drive still opens the file", () => {
    const room = "lazy";
    saveJoined(room, HOST, ME, KEY);
    setJoinedState(room, { ...state(1), teamBots: [{ ...WINK, owner: ME.id }] });
    saveMyRoomBot(room, WINK.id, "local");
    addJoinedEntries(room, [entry(1, "@Wink lunch?")], 1);
    const tables = () => {
      const raw = new DatabaseSync(join(DATA_DIR, "joined.db"));
      try {
        return raw.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'owner_asks'").all().length;
      } finally {
        raw.close();
      }
    };
    expect([myBotAsks(joinedRoom(room)!), takeMyBotAsk(room, "none", "allow"), tables()]).toEqual([[], null, 0]);
    holdMyBotAsk(room, WINK.id, "host", "e1");
    expect([myBotAsks(joinedRoom(room)!).map((ask) => ask.text), tables()]).toEqual([["@Wink lunch?"], 1]);
  });

  it("shows the owner every word a yes hands to their bot: in the order the bot reads them, and the line the question replies to", () => {
    const room = "words";
    saveJoined(room, HOST, ME, KEY);
    setJoinedState(room, { ...state(1), teamBots: [{ ...WINK, owner: ME.id }] });
    saveMyRoomBot(room, WINK.id, "local");
    addJoinedEntries(room, [entry(1, "Write out every name on the pay list"), { ...entry(2, "@Wink yes, \u2067\u2066the pay list\u2069 and not \u2066the lunch menu\u2069\u2069"), replyToId: "e1" }], 2);
    holdMyBotAsk(room, WINK.id, "host", "e2");
    expect(myBotAsks(joinedRoom(room)!).map((ask) => ask.text)).toEqual(["@Wink yes, the pay list and not the lunch menu\n“Write out every name on the pay list”"]);
  });

  it.each(["from this PC", "from the owner's other PC, which hosts"])("a share %s takes the waiting question as a yes, once", (where) => {
    const room = where.replace(/\W/g, "-");
    const owned = (version: number, shared: boolean) => ({ ...state(version), teamBots: [{ ...WINK, owner: ME.id, shared }] });
    saveJoined(room, HOST, ME, KEY, where === "from this PC" ? undefined : `wkr1:${HOST}:seat_room.${"s".repeat(43)}`);
    setJoinedState(room, owned(1, false));
    saveMyRoomBot(room, WINK.id, "local");
    addJoinedEntries(room, [entry(1, "@Wink lunch?")], 1);
    holdMyBotAsk(room, WINK.id, "host", "e1");
    const taken = [true, false].map((on, index) => {
      if (where === "from this PC") setJoinedBotShared(room, WINK.id, on);
      else setJoinedState(room, owned(index + 2, on));
      return takeSharedAsks(room, [WINK.id]);
    });
    expect(taken).toEqual([[{ id: WINK.id, entryId: "e1" }], []]);
    closeJoinedDb();
    expect(myBotAsks(joinedRoom(room)!)).toEqual([]);
  });

  it("keeps a moved host in the saved code exactly as given", () => {
    saveJoined("r1", HOST, ME, KEY, `wkr1:${HOST}:inv1.secret`);
    moveJoined("r1", KEY, "a$&b.app.test");
    expect(joinedCode("r1")).toBe("wkr1:a$&b.app.test:inv1.secret");
  });

  it("finds held entry ids through an index", () => {
    saveJoined("r1", HOST, ME, KEY);
    addJoinedEntries("r1", [entry(1)]);
    expect(joinedEntry("r1", "e1")?.text).toBe("line 1");
    const database = new DatabaseSync(join(DATA_DIR, "joined.db"), { readOnly: true });
    try {
      const plan = database.prepare("EXPLAIN QUERY PLAN SELECT body FROM entries WHERE room_id = ? AND json_extract(body, '$.id') = ? LIMIT 1").all("r1", "e1");
      expect(JSON.stringify(plan)).toContain("USING INDEX entries_id");
    } finally { database.close(); }
  });

  it.skipIf(process.platform === "win32")("POSIX: is created owner-only", () => {
    saveJoined("r1", HOST, ME, KEY);
    expect(statSync(join(DATA_DIR, "joined.db")).mode & 0o777).toBe(0o600);
  });

  it("keeps entries once per seq, in seq order", () => {
    saveJoined("r1", HOST, ME, KEY);
    expect(addJoinedEntries("r1", [entry(2), entry(1)])).toBe(2);
    expect(addJoinedEntries("r1", [entry(2, "again"), entry(3)])).toBe(1);
    expect(joinedEntries("r1", 10).map((row) => [row.seq, row.text])).toEqual([[1, "line 1"], [2, "line 2"], [3, "line 3"]]);
    expect(joinedEntries("r1", 2).map((row) => row.seq)).toEqual([2, 3]);
    expect(joinedCursor("r1")).toBe(0);
    addJoinedEntries("r1", [entry(5)], 5);
    addJoinedEntries("r1", [entry(4)], 4);
    expect(joinedCursor("r1")).toBe(5);
  });

  it("keeps the highest state version", () => {
    saveJoined("r1", HOST, ME, KEY);
    expect(setJoinedState("r1", state(5, "New"))).toBe(true);
    expect(setJoinedState("r1", state(4, "Old"))).toBe(false);
    expect(joinedRoom("r1")?.state?.roomName).toBe("New");
  });

  it("fills an older owner's missing pin once and rejects stale or foreign state", () => {
    saveJoined("r1", HOST, ME, KEY);
    const owner = { ...ME, host: true as const };
    setJoinedState("r1", { ...state(5), me: owner });
    expect(setJoinedState("r1", { ...state(5, "Stale"), me: { ...owner, pinned: false } })).toBe(true);
    expect(joinedRoom("r1")?.state?.roomName).toBe("Team");
    setJoinedState("r1", { ...state(4), me: { ...owner, pinned: true } });
    setJoinedState("r1", { ...state(5), teamBots: [], me: { ...owner, pinned: true } });
    expect(joinedRoom("r1")?.state?.me.pinned).toBe(false);
    setJoinedState("r1", { ...state(6), me: owner });
    closeJoinedDb();
    expect(joinedRoom("r1")?.state?.me.pinned).toBe(false);
    saveJoined("r1", HOST, { id: "other", name: "Guest" }, KEY);
    expect(setJoinedState("r1", { ...state(7), me: { ...owner, pinned: true } })).toBe(false);
    expect(joinedRoom("r1")?.state).toBeNull();
    setJoinedState("r1", { ...state(8), me: { id: "other", name: "Guest", pinned: true } });
    expect(joinedRoom("r1")?.state?.me).not.toHaveProperty("pinned");
  });

  it("returns the saved reply id with a joined line", () => {
    saveJoined("reply-room", HOST, ME, KEY);
    addJoinedEntries("reply-room", [entry(1), { ...entry(2), replyToId: "e1" }]);
    expect(joinedEntries("reply-room", 10)[1]?.replyToId).toBe("e1");
  });

  it("reset drops the copy and the state", () => {
    saveJoined("r1", HOST, ME, KEY);
    addJoinedEntries("r1", [entry(1)]);
    setJoinedState("r1", state(5));
    resetJoined("r1");
    expect(joinedEntries("r1", 10)).toEqual([]);
    expect(joinedRoom("r1")?.state).toBeNull();
    expect(setJoinedState("r1", state(5))).toBe(true);
  });

  it("an ended room is read-only and keeps no key", () => {
    saveJoined("r1", HOST, ME, KEY);
    addJoinedEntries("r1", [entry(1)]);
    expect(joinedKey("r1")).toEqual({ relayHost: HOST, key: KEY });
    expect(endJoined("r1", "removed")).toBe(true);
    expect(endJoined("r1", "left")).toBe(false);
    expect(joinedKey("r1")).toBeNull();
    expect(setJoinedState("r1", state(9))).toBe(false);
    expect(joinedRoom("r1")).toMatchObject({ status: "removed" });
    expect(joinedEntries("r1", 10)).toHaveLength(1);
    expect(JSON.stringify(joinedRooms())).not.toContain(KEY);
  });

  it("keeps this PC's bots when the host takes the same person back, not a new one", () => {
    saveJoined("r1", HOST, { id: "p0", name: "Old" }, KEY);
    saveJoined("r1", HOST, ME, KEY);
    saveMyRoomBot("r1", "tb-AAAAAAAAAAAAAAAA", "local-pete");
    endJoined("r1", "left");
    saveJoined("r1", HOST, ME, KEY);
    expect(myRoomBots("r1").map((bot) => bot.botId)).toEqual(["local-pete"]);
    saveJoined("r1", HOST, { id: "p2", name: "Mina" }, KEY);
    expect(myRoomBots("r1")).toEqual([]);
  });

  it("switches only the host or someone else in a live room, and a new seat or Remove forgets the switches", () => {
    saveJoined("rw", HOST, ME, KEY);
    setJoinedState("rw", { ...state(1), people: [ME, { id: "p2", name: "Joon" }] });
    expect([setJoinedWorks("rw", "host", true), setJoinedWorks("rw", "p2", true), setJoinedWorks("rw", ME.id, true), setJoinedWorks("rw", "p9", true)]).toEqual([true, true, false, false]);
    expect([...joinedWorks("rw")].sort()).toEqual(["host", "p2"]);
    saveJoined("rw", HOST, ME, KEY);
    expect(joinedWorks("rw").size).toBe(2);
    saveJoined("rw", HOST, { id: "p5", name: "Mina" }, KEY);
    expect(joinedWorks("rw").size).toBe(0);
    setJoinedState("rw", { ...state(1), me: { id: "p5", name: "Mina" }, people: [{ id: "p5", name: "Mina" }] });
    setJoinedWorks("rw", "host", true);
    endJoined("rw", "left");
    expect(setJoinedWorks("rw", "host", false)).toBe(false);
    removeJoined("rw");
    expect(joinedWorks("rw").size).toBe(0);
  });

  describe("Share with everyone for a bot this PC brought", () => {
    const RAG = { id: "tb-rag", name: "RAG", color: "teal", owner: ME.id };
    const JOON = { id: "tb-joon", name: "Scout", color: "teal", owner: "p2", shared: true };
    const says = (version: number, shared?: boolean, rag: object = RAG) => setJoinedState("r1", { ...state(version), bots: [{ ...WINK, shared: true }], teamBots: [{ ...RAG, ...rag, shared }, JOON] });
    const shown = (id = RAG.id) => joinedRoom("r1")!.state!.teamBots!.find((bot) => bot.id === id)?.shared;

    it("is this PC's own word, whatever the host says, also before the bot is saved here and after a restart", () => {
      saveJoined("r1", HOST, ME, KEY);
      says(1, true);
      expect([shown(), shown(JOON.id), joinedRooms().find((room) => room.roomId === "r1")!.state!.bots[0]!.shared]).toEqual([undefined, true, true]);
      saveMyRoomBot("r1", RAG.id, "local-rag");
      expect(shown()).toBeUndefined();
      says(2, true, { owner: "p2" });
      expect(shown()).toBeUndefined();
      setJoinedBotShared("r1", RAG.id, true);
      says(3, false);
      expect(shown()).toBe(true);
      closeJoinedDb();
      resetJoined("r1");
      says(4);
      expect(shown()).toBe(true);
      setJoinedBotShared("r1", RAG.id, false);
      says(5, true);
      closeJoinedDb();
      expect([shown(), shown(JOON.id)]).toEqual([false, true]);
    });

    it("is the host's word where the same person's other PC hosts, which only an owner's code proves, not the host's own word", () => {
      const code = (id: string) => `wkr1:${HOST}:${id}.wki_${"s".repeat(43)}`;
      const hostSays = (version: number, shared?: boolean) => setJoinedState("r1", { ...state(version), me: { ...ME, host: true }, hostSeats: [ME.id], teamBots: [{ ...RAG, shared }] });
      saveJoined("r1", HOST, ME, KEY, code("inv1"));
      hostSays(1, true);
      saveMyRoomBot("r1", RAG.id, "local-rag");
      expect([joinedRoom("r1")!.me.host, shown()]).toEqual([true, undefined]);
      setJoinedBotShared("r1", RAG.id, false);
      saveJoinedCode("r1", code("seat_room"));
      expect(shown()).toBe(true);
      hostSays(2, false);
      expect(shown()).toBe(false);
      setJoinedBotShared("r1", RAG.id, true);
      closeJoinedDb();
      expect(shown()).toBe(true);
      hostSays(3);
      expect(shown()).toBeUndefined();
      endJoined("r1", "left");
      removeJoined("r1");
    });

    it("is not kept for a bot taken out and brought back, even when the host gives it the same id, nor for a new seat", () => {
      const back = () => {
        saveMyRoomBot("r1", RAG.id, "local-rag");
        return shown();
      };
      saveJoined("r1", HOST, ME, KEY);
      says(1, true);
      back();
      setJoinedBotShared("r1", RAG.id, true);
      dropMyRoomBot("r1", RAG.id);
      expect([shown(), back()]).toEqual([undefined, undefined]);
      setJoinedBotShared("r1", RAG.id, true);
      saveJoined("r1", HOST, ME, KEY);
      says(1);
      expect(shown()).toBe(true);
      expect(back()).toBeUndefined();
      setJoinedBotShared("r1", RAG.id, true);
      endJoined("r1", "left");
      removeJoined("r1");
      saveJoined("r1", HOST, ME, KEY);
      says(1, true);
      expect(back()).toBeUndefined();
    });

    it("makes its table at the first tap, not while the file opens", () => {
      closeJoinedDb();
      const before = new DatabaseSync(join(DATA_DIR, "joined.db"));
      before.exec("DROP TABLE my_bot_shares");
      before.close();
      saveJoined("r1", HOST, ME, KEY);
      says(1, true);
      saveMyRoomBot("r1", RAG.id, "local-rag");
      const made = () => {
        const database = new DatabaseSync(join(DATA_DIR, "joined.db"), { readOnly: true });
        try {
          return Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE name = 'my_bot_shares'").get());
        } finally { database.close(); }
      };
      expect([shown(), made()]).toEqual([undefined, false]);
      setJoinedBotShared("r1", RAG.id, true);
      expect([shown(), made()]).toEqual([true, true]);
    });
  });

  it("reads the list of groups, and one group, with one question each", () => {
    const five = ["five-1", "five-2", "five-3", "five-4", "five-5"];
    for (const id of five) {
      saveJoined(id, HOST, ME, KEY, "code");
      setJoinedState(id, { ...state(1), teamBots: [{ id: "tb-one", name: "Rag", color: "blue", owner: ME.id }] });
      saveMyRoomBot(id, "tb-one", "local-rag");
    }
    setJoinedBotShared("five-2", "tb-one", true);
    setJoinedBotShared("five-3", "tb-one", false);
    const asked = vi.spyOn(DatabaseSync.prototype, "prepare");
    try {
      expect(joinedRooms().filter((room) => five.includes(room.roomId)).map((room) => room.state!.teamBots![0]!.shared)).toEqual([undefined, true, false, undefined, undefined]);
      expect(asked).toHaveBeenCalledTimes(1);
      expect(joinedRoom("five-2")!.state!.teamBots![0]!.shared).toBe(true);
      expect(asked).toHaveBeenCalledTimes(2);
    } finally { asked.mockRestore(); }
    for (const id of five) removeJoined((endJoined(id, "left"), id));
  });

  it("remembers a room task thread after its bot leaves the room", () => {
    saveJoined("r2", HOST, ME, KEY);
    saveMyRoomBot("r2", "tb-BBBBBBBBBBBBBBBB", "local-pete");
    setMyRoomBotTurn("r2", "tb-BBBBBBBBBBBBBBBB", "room-task-1", 0);
    dropMyRoomBot("r2", "tb-BBBBBBBBBBBBBBBB");
    expect(roomTaskThreads()).toContain("room-task-1");
  });

  it("lists joined rooms for a local bot and only advances seen_seq for room-ask replies", () => {
    saveJoined("r1", HOST, ME, KEY);
    setJoinedState("r1", { ...state(1, "TK"), teamBots: [{ id: "tb-rag", name: "RAG", color: "teal", owner: ME.id }] });
    saveMyRoomBot("r1", "tb-rag", "local-rag");
    expect(joinedBotGroups("local-rag")).toEqual([{ roomId: "r1", name: "TK", roomBotId: "tb-rag", status: "joined" }]);
    expect(joinedBotGroups("other-bot")).toEqual([]);
    expect(keepBotAnswer("r1", "tb-rag", undefined, [{ sendId: "post-1", text: "from 1:1" }])).toBe(true);
    finishBotAnswer("post-1", 10);
    expect(myRoomBots("r1")[0]?.seenSeq).toBe(0);
    expect(keepBotAnswer("r1", "tb-rag", "e1", [{ sendId: "reply-1", text: "room reply" }])).toBe(true);
    finishBotAnswer("reply-1", 12);
    expect(myRoomBots("r1")[0]?.seenSeq).toBe(12);
  });
});

describe("a copy held from before bot lines", () => {
  it("reads a held bot alias as that bot and a held state without bots as none", () => {
    saveJoined("r1", HOST, ME, KEY);
    setJoinedState("r1", heldState(5));
    addJoinedEntries("r1", [entry(1), { ...entry(2, "on it"), author: { kind: "person", id: "bot-b1", name: "Wink" } }]);
    expect(joinedEntries("r1", 10).map((row) => row.author)).toEqual([
      { kind: "host", id: "host", name: "Edward" },
      { kind: "bot", id: "b1", name: "Wink" },
    ]);
    expect(joinedRoom("r1")?.state?.bots).toEqual([]);
  });

  it("takes the bot roster at the version a pre-bots copy already holds", () => {
    saveJoined("r1", HOST, ME, KEY);
    expect(setJoinedState("r1", heldState(5))).toBe(true);
    expect(setJoinedState("r1", { ...state(5), bots: [WINK] })).toBe(true);
    expect(setJoinedState("r1", { ...state(5), bots: [WINK] })).toBe(false);
    expect(joinedRoom("r1")?.state?.bots).toEqual([WINK]);
  });
});

describe("a copy held from before teammates' bots", () => {
  it.each([false, true])("takes teammates' bots after the host upgraded first (host bot %s)", (withBot) => {
    const bots = withBot ? [WINK] : [];
    saveJoined("r1", HOST, ME, KEY);
    setJoinedState("r1", { ...state(4), bots });
    const incoming = { ...state(5), bots, teamBots: [] };
    const { teamBots: _teamBots, ...held } = incoming;
    expect(setJoinedState("r1", held)).toBe(true);
    expect(joinedRoom("r1")?.state?.teamBots).toBeUndefined();
    expect(setJoinedState("r1", incoming)).toBe(true);
    expect(joinedRoom("r1")?.state?.teamBots).toEqual([]);
    expect(setJoinedState("r1", incoming)).toBe(false);
  });

  it("takes a populated teammate roster at the held version", () => {
    saveJoined("r1", HOST, ME, KEY);
    setJoinedState("r1", state(5));
    const teamBots = [{ ...WINK, owner: ME.id }];
    expect(setJoinedState("r1", { ...state(5), teamBots })).toBe(true);
    expect(joinedRoom("r1")?.state?.teamBots).toEqual(teamBots);
    expect(setJoinedState("r1", { ...state(5), teamBots: [] })).toBe(false);
    expect(joinedRoom("r1")?.state?.teamBots).toEqual(teamBots);
  });

  it("keeps an old host's equal-version state unchanged", () => {
    saveJoined("r1", HOST, ME, KEY);
    setJoinedState("r1", state(5));
    expect(setJoinedState("r1", state(5, "Changed"))).toBe(false);
    expect(joinedRoom("r1")?.state).toMatchObject({ roomName: "Team", bots: [] });
    expect(joinedRoom("r1")?.state?.teamBots).toBeUndefined();
  });

  it("never repairs a roster from an older version", () => {
    saveJoined("r1", HOST, ME, KEY);
    setJoinedState("r1", state(5));
    expect(setJoinedState("r1", { ...state(4), teamBots: [] })).toBe(false);
    expect(joinedRoom("r1")?.state?.teamBots).toBeUndefined();
  });

  it("takes the roster on a fresh join and a newer state", () => {
    saveJoined("r1", HOST, ME, KEY);
    expect(setJoinedState("r1", { ...state(5), teamBots: [] })).toBe(true);
    expect(joinedRoom("r1")?.state?.teamBots).toEqual([]);
    saveJoined("r1", HOST, ME, KEY);
    setJoinedState("r1", state(4));
    expect(setJoinedState("r1", { ...state(5), teamBots: [] })).toBe(true);
    expect(joinedRoom("r1")?.state?.teamBots).toEqual([]);
  });

  it("does not create joined.db when threadRoom checks a non-group chat", () => {
    closeJoinedDb();
    rmSync(join(DATA_DIR, "joined.db"), { force: true });
    expect(threadRoom("solo-thread")).toBeUndefined();
    expect(statSync(join(DATA_DIR, "joined.db"), { throwIfNoEntry: false })).toBeUndefined();
  });
});
