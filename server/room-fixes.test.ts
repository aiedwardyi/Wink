import { linkSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { fileRefusal } from "./group-post-files.ts";
import { createRoomFixes, groupPostSchema, type RoomFixDeps } from "./room-fixes.ts";
import { ensureWorkspace } from "./workspace.ts";
import { addPerson, closeRoomsDb, createRoom, recentRoomEntries } from "./rooms/db.ts";
import { listRoomFiles, MAX_MESSAGE_FILES } from "./rooms/files.ts";
import type { GuestResult } from "./rooms/guest-client.ts";
import { closeJoinedDb, endJoined, saveJoined, saveMyRoomBot, setJoinedState, type JoinedEntry } from "./rooms/joined.ts";
import { Store, type BotRecord, type GroupRecord } from "./store.ts";
import { postFiles } from "./testing/post-files.ts";
import { removeTestData } from "./testing/test-home.ts";

const SESSION = "abcdef12-3456-7890-abcd-ef1234567890";
const MERGE = "a".repeat(40);
const WINK_REMOTES = "origin\thttps://github.com/aiedwardyi/Wink.git (fetch)\norigin\thttps://github.com/aiedwardyi/Wink.git (push)\n";

const KEY = `wkg_${"k".repeat(43)}`;
const RELAY = "abcdefghijklmnop.wink.test";

let store: Store;
let bot: BotRecord;
let room: GroupRecord & { hosted: { roomId: string } };
let gh: ReturnType<typeof vi.fn<RoomFixDeps["gh"]>>;
let botSend: ReturnType<typeof vi.fn<(roomId: string, id: string, text: string) => Promise<GuestResult<JoinedEntry | null>>>>;
let linkedAt: number;

const deps = (git: RoomFixDeps["git"] = async () => WINK_REMOTES, send = botSend): RoomFixDeps => ({
  dataDir: DATA_DIR,
  store,
  pane: async (_botId, sessionId) => (SESSION.startsWith(sessionId) ? { sessionId: SESSION, cwd: "D:/repo/wt/fix-export" } : null),
  git,
  gh,
  botSend: send,
  now: () => linkedAt,
});
const fixes = (...args: Parameters<typeof deps>) => createRoomFixes(deps(...args));

function seedJoined(roomId: string, roomName: string, localBotId: string, roomBotId = "tb-rag", ownerSeat = false) {
  const me = ownerSeat ? { id: "seat-5090", name: "Edward", host: true as const } : { id: "p-mina", name: "Mina" };
  saveJoined(roomId, RELAY, me, KEY);
  setJoinedState(roomId, {
    version: 1,
    roomName,
    instructions: "",
    host: "Edward",
    me,
    people: ownerSeat ? [] : [me],
    bots: [],
    teamBots: [{ id: roomBotId, name: "RAG", color: "teal", owner: me.id }],
  });
  saveMyRoomBot(roomId, roomBotId, localBotId);
  return { me, roomBotId };
}

const roomLines = () => store.messagesFor(room.threadId).filter((message) => message.from?.botId === bot.id).map((message) => message.text);
const committed = () => recentRoomEntries(room.hosted.roomId, 20).map((entry) => entry.text);
const reportDone = () => store.appendMessage(bot.threadId, {
  role: "bot",
  kind: "note",
  text: `[pane abcdef12] [FIX-EXPORT] from ${bot.name} (${bot.id}): DONE FIX-EXPORT branch=fix/export sha=${"b".repeat(40)} dirty=0\nPR 12 merged.`,
});

beforeEach(() => {
  closeRoomsDb();
  closeJoinedDb();
  removeTestData(DATA_DIR);
  store = new Store(() => ({ instanceId: "fake", model: "m" }));
  bot = store.patchBot(store.createBot().id, { name: "Wink" })!;
  // SAFETY: created with hosted set, so hosted.roomId is present.
  room = store.createGroup("Team", [bot.id], false, undefined, undefined, { roomId: createRoom("Team").id }) as typeof room;
  linkedAt = Date.parse("2026-11-16T05:00:00Z");
  gh = vi.fn<RoomFixDeps["gh"]>(async (_cwd, args) => {
    if (args[0] === "pr") return JSON.stringify([{ mergedAt: "2026-11-16T07:00:00Z", mergeCommit: { oid: MERGE } }]);
    if (args[1] === `repos/aiedwardyi/wink/compare/${MERGE}...v1.0.273`) return "ahead\n";
    if (args[1] === `repos/aiedwardyi/wink/compare/${MERGE}...v1.0.272`) return "diverged\n";
    throw new Error("HTTP 404: Not Found");
  });
  botSend = vi.fn(async (_roomId, id, text) => ({
    ok: true as const,
    value: { seq: 1, id: "e1", at: 1, author: { kind: "bot" as const, id, name: bot.name, owner: "p-mina" }, text },
  }));
});
afterEach(() => {
  closeJoinedDb();
  closeRoomsDb();
});

describe("post_to_group", () => {
  it("checks every file before sharing any of them", async () => {
    const desk = ensureWorkspace(bot.id);
    const first = join(desk, "safe.md");
    const privateFile = join(DATA_DIR, "private.txt");
    const other = ensureWorkspace("other");
    writeFileSync(first, "Safe");
    writeFileSync(privateFile, "Private");
    writeFileSync(join(other, "work.md"), "Other");
    linkSync(privateFile, join(desk, "alias.txt"));
    symlinkSync(other, join(desk, "link"), "junction");
    for (const path of [join(desk, ".env.local"), join(desk, "credentials.json"), join(desk, "id_ed25519")]) writeFileSync(path, "secret");
    for (const [path, reason] of [
      ["relative.md", "absolute"], [join(desk, "missing.md"), "found"], [privateFile, "private"],
      [join(other, "work.md"), "private"], [join(desk, "link", "work.md"), "private"],
      [join(desk, "alias.txt"), "link"], [join(desk, ".env.local"), "secret"],
      [join(desk, "credentials.json"), "secret"], [join(desk, "id_ed25519"), "secret"],
    ] as const) {
      const result = await postFiles(deps(), bot.id, { group: "Team", text: "Notes", files: [first, path] });
      expect(result).toEqual({ error: expect.stringContaining(basename(path)) });
      expect(result).toEqual({ error: expect.stringContaining(reason) });
    }
    expect(await postFiles(deps(), bot.id, { group: "Team", text: "Notes", files: Array(MAX_MESSAGE_FILES + 1).fill(first) }))
      .toEqual({ error: expect.stringContaining(String(MAX_MESSAGE_FILES)) });
    expect(listRoomFiles(room.hosted.roomId, "Host").files).toEqual([]);
    expect(committed()).toEqual([]);
    expect(roomLines()).toEqual([]);
  });

  it("refuses webhook files even with nobody else in the room", async () => {
    const path = join(ensureWorkspace(bot.id), "notes.txt");
    writeFileSync(path, "Notes");
    expect(await postFiles(deps(), bot.id, { group: "Team", text: "Notes", files: [path] }, { webhook: true }))
      .toEqual(fileRefusal(path, "a webhook started this turn."));
    expect(committed()).toEqual([]);
  });

  it("discards earlier uploads when a later file fails the room checks", async () => {
    const desk = ensureWorkspace(bot.id);
    const files = [join(desk, "ok.md"), join(desk, "bad.bin")];
    writeFileSync(files[0]!, "Notes");
    writeFileSync(files[1]!, Buffer.from([0, 1]));
    expect(await postFiles(deps(), bot.id, { group: "Team", text: "Notes", files })).toEqual({ error: expect.stringContaining("bad.bin") });
    expect(listRoomFiles(room.hosted.roomId, "Host").files).toEqual([]);
    expect(committed()).toEqual([]);
    expect(roomLines()).toEqual([]);
  });

  it("takes no file for a hosted group with a teammate in the room, and posts the text alone", async () => {
    addPerson(room.hosted.roomId, "Carol", []);
    const path = join(ensureWorkspace(bot.id), "checklist.pdf");
    writeFileSync(path, "%PDF-1.7\nchecklist");
    const input = { group: "Team", text: "Checklist" };
    expect(groupPostSchema.safeParse({ ...input, files: [path] }).success).toBe(false);
    expect(await fixes().postToGroup(bot.id, groupPostSchema.parse(input))).toEqual({ text: 'Posted in "Team".' });
    expect(recentRoomEntries(room.hosted.roomId, 10)).toMatchObject([{ text: input.text }]);
    expect(listRoomFiles(room.hosted.roomId, "Host")).toMatchObject({ files: [], used: 0 });
  });

  it("links exactly one hosted room entry to the bot's message", async () => {
    const text = "Research links\n- One\n- Two";
    expect(await fixes().postToGroup(bot.id, { group: "team", text })).toEqual({ text: 'Posted in "Team".' });
    const entries = recentRoomEntries(room.hosted.roomId, 20);
    expect(entries).toEqual([expect.objectContaining({ text, author: { kind: "bot", id: bot.id, name: bot.name } })]);
    expect(store.messagesFor(room.threadId)).toEqual([expect.objectContaining({
      text, role: "bot", kind: "text", from: { botId: bot.id, name: bot.name, color: bot.color }, roomEntryId: entries[0]!.id,
    })]);
    expect(store.group(room.id)?.unread).toBe(true);
    expect(botSend).not.toHaveBeenCalled();
  });

  it.each([false, true])("posts into a joined group by name through the guest bot path (ownerSeat=%s)", async (ownerSeat) => {
    seedJoined("r-tk", "TK", bot.id, "tb-rag", ownerSeat);
    const result = await fixes().postToGroup(bot.id, { group: " tk ", text: "Answer for TK" });
    expect(result).toEqual({ text: 'Posted in "TK".' });
    expect(botSend).toHaveBeenCalledWith("r-tk", "tb-rag", "Answer for TK");
  });

  it("tells the bot in plain words when a joined group's host is offline and the post waits", async () => {
    seedJoined("r-tk", "TK", bot.id, "tb-rag", true);
    botSend.mockResolvedValueOnce({ ok: true, value: null });
    const result = await fixes().postToGroup(bot.id, { group: "TK", text: "Queued answer" });
    expect(result).toEqual({ text: expect.stringMatching(/offline/i) });
    expect("text" in result && result.text.toLowerCase()).toMatch(/wait|queue|back/);
    expect("text" in result && result.text.toLowerCase()).not.toContain("own room");
  });

  it("lists both hosted and joined groups when no group matches, excluding read-only and non-member rooms", async () => {
    const other = store.patchBot(store.createBot().id, { name: "Other" })!;
    seedJoined("r-tk", "TK", bot.id, "tb-rag", true);
    seedJoined("r-other", "Secret", other.id, "tb-other", false);
    seedJoined("r-left", "Old Room", bot.id, "tb-old", false);
    endJoined("r-left", "left");
    const result = await fixes().postToGroup(bot.id, { group: "Missing", text: "Hi" });
    expect(result).toEqual({ error: expect.stringContaining("Team, TK") });
    expect("error" in result && result.error).not.toContain("Secret");
    expect("error" in result && result.error).not.toContain("Old Room");
    expect("error" in result && result.error.toLowerCase()).not.toContain("own room");
  });

  it.each(["left", "removed"] as const)("refuses a %s joined group with a plain read-only error", async (status) => {
    seedJoined("r-tk", "TK", bot.id, "tb-rag", true);
    endJoined("r-tk", status);
    const result = await fixes().postToGroup(bot.id, { group: "TK", text: "Hi" });
    expect(result).toEqual({ error: expect.stringMatching(/read-only/i) });
    expect("error" in result && result.error.toLowerCase()).not.toContain("own room");
    expect(botSend).not.toHaveBeenCalled();
  });

  it.each([
    [401, "unauthorized", /removed|read-only/i],
    [403, "forbidden", /refused|member/i],
    [404, "not found", /removed|host/i],
    [409, "this room is read-only", /read-only/i],
  ] as const)("turns a host %s refusal into a plain error", async (status, error, match) => {
    seedJoined("r-tk", "TK", bot.id, "tb-rag", false);
    botSend.mockResolvedValueOnce({ ok: false, status, error });
    const result = await fixes().postToGroup(bot.id, { group: "TK", text: "Hi" });
    expect(result).toEqual({ error: expect.stringMatching(match) });
    expect("error" in result && result.error.toLowerCase()).not.toContain("own room");
  });

  it("refuses ambiguous group names across hosted and joined groups", async () => {
    seedJoined("r-dup", "Team", bot.id, "tb-rag", false);
    const result = await fixes().postToGroup(bot.id, { group: "team", text: "Hi" });
    expect(result).toEqual({ error: expect.stringMatching(/several/i) });
    expect(botSend).not.toHaveBeenCalled();
  });

  it("uses the currently listed room bot id when my_room_bots has a stale entry and refuses removed bots", async () => {
    const me = { id: "p-mina", name: "Mina" };
    saveJoined("r-tk", RELAY, me, KEY);
    saveMyRoomBot("r-tk", "tb-old", bot.id);
    saveMyRoomBot("r-tk", "tb-new", bot.id);
    setJoinedState("r-tk", {
      version: 1, roomName: "TK", instructions: "", host: "Edward", me, people: [me], bots: [],
      teamBots: [{ id: "tb-new", name: "RAG", color: "teal", owner: me.id }],
    });
    expect(await fixes().postToGroup(bot.id, { group: "TK", text: "Hello" })).toEqual({ text: 'Posted in "TK".' });
    expect(botSend).toHaveBeenCalledWith("r-tk", "tb-new", "Hello");

    setJoinedState("r-tk", {
      version: 2, roomName: "TK", instructions: "", host: "Edward", me, people: [me], bots: [], teamBots: [],
    });
    const removed = await fixes().postToGroup(bot.id, { group: "TK", text: "Hello again" });
    expect(removed).toEqual({ error: expect.stringContaining("Team") });
    expect("error" in removed && removed.error).not.toContain("TK.");
    expect(botSend).toHaveBeenCalledTimes(1);
  });

  it("keeps link_room_fix scoped to groups hosted on this PC", async () => {
    seedJoined("r-tk", "TK", bot.id, "tb-rag", true);
    const linked = await fixes().link({ botId: bot.id, threadId: bot.threadId, sessionId: SESSION, title: "Fix it", room: "TK" });
    expect(linked).toEqual({ error: expect.stringContaining('You have no room named "TK"') });
    expect(botSend).not.toHaveBeenCalled();
  });

  it("refuses webhook posts into groups with other people or hosted by someone else, and logs an away row", async () => {
    addPerson(room.hosted.roomId, "Carol", []);
    seedJoined("r-carol", "Design", bot.id, "tb-rag", false);
    seedJoined("r-seat-shared", "Shared Seat", bot.id, "tb-rag2", true);
    setJoinedState("r-seat-shared", {
      version: 2, roomName: "Shared Seat", instructions: "", host: "Edward",
      me: { id: "seat-5090", name: "Edward", host: true },
      people: [{ id: "p-mina", name: "Mina" }], bots: [],
      teamBots: [{ id: "tb-rag2", name: "RAG", color: "teal", owner: "seat-5090" }],
    });

    for (const group of ["Team", "Design", "Shared Seat"]) {
      const denied = await fixes().postToGroup(bot.id, { group, text: "Private note" }, { threadId: bot.threadId, webhook: true });
      expect(denied).toEqual({ error: expect.stringMatching(/outside Wink|webhook/i), skipped: true });
    }
    expect(roomLines()).toEqual([]);
    expect(committed()).toEqual([]);
    expect(botSend).not.toHaveBeenCalled();
    const skipped = store.messagesFor(bot.threadId).filter((row) => row.tool?.name?.startsWith("Skipped while you were away: "));
    expect(skipped).toHaveLength(3);
    expect(skipped.every((row) => row.tool?.ok === false)).toBe(true);

    expect(await fixes().postToGroup(bot.id, { group: "Team", text: "Owner note" })).toEqual({ text: 'Posted in "Team".' });
    expect(await fixes().postToGroup(bot.id, { group: "Design", text: "Owner note" }, { threadId: bot.threadId, webhook: false })).toEqual({ text: 'Posted in "Design".' });
  });

  it("still allows webhook posts into groups whose only person is the owner", async () => {
    const local = store.createGroup("Solo", [bot.id], false);
    seedJoined("r-seat-solo", "My Other PC", bot.id, "tb-rag", true);

    expect(await fixes().postToGroup(bot.id, { group: "Team", text: "Hosted solo" }, { threadId: bot.threadId, webhook: true })).toEqual({ text: 'Posted in "Team".' });
    expect(await fixes().postToGroup(bot.id, { group: local.name, text: "Local solo" }, { threadId: bot.threadId, webhook: true })).toEqual({ text: 'Posted in "Solo".' });
    expect(await fixes().postToGroup(bot.id, { group: "My Other PC", text: "Owner seat solo" }, { threadId: bot.threadId, webhook: true })).toEqual({ text: 'Posted in "My Other PC".' });
    expect(botSend).toHaveBeenCalledWith("r-seat-solo", "tb-rag", "Owner seat solo");
  });
});

describe("room fixes", () => {
  it("stores the link when a bot links the pane it just launched", async () => {
    const linked = await fixes().link({ botId: bot.id, threadId: room.threadId, sessionId: "abcdef12", title: "Export button does nothing" });
    expect(linked).toEqual({ text: expect.stringContaining('"Team"') });
    expect(JSON.parse(readFileSync(join(DATA_DIR, "room-fixes.json"), "utf8"))).toEqual([
      { botId: bot.id, groupId: room.id, sessionId: SESSION, title: "Export button does nothing", lang: "en", at: linkedAt, repo: "aiedwardyi/wink" },
    ]);
  });

  it("posts Fix started once as the bot, across a repeat call and a restart", async () => {
    const input = { botId: bot.id, threadId: room.threadId, sessionId: SESSION, title: "Export button does nothing" };
    await fixes().link({ ...input, threadId: bot.threadId, room: "team" });
    await fixes().link(input);
    await fixes().link(input);
    expect(roomLines()).toEqual(["Fix started: Export button does nothing"]);
    expect(committed()).toEqual(["Fix started: Export button does nothing"]);
  });

  it("posts Fixed in once, only for an offered release that holds the merged work", async () => {
    await fixes().link({ botId: bot.id, threadId: room.threadId, sessionId: SESSION, title: "Export button does nothing" });
    reportDone();
    const live = fixes();
    await live.released("1.0.272");
    expect(roomLines()).toEqual(["Fix started: Export button does nothing"]);
    await live.released("1.0.273");
    await live.released("1.0.273");
    await fixes().released("1.0.273");
    await fixes().released("1.0.274");
    expect(roomLines()).toEqual(["Fix started: Export button does nothing", "Fixed in 1.0.273: Export button does nothing"]);
    expect(committed()).toEqual(["Fix started: Export button does nothing", "Fixed in 1.0.273: Export button does nothing"]);
    expect(gh).toHaveBeenCalledWith(expect.any(String), ["pr", "list", "--repo=aiedwardyi/wink", "--head=fix/export", "--state=merged", "--json=mergedAt,mergeCommit", "--limit=10"]);
  });

  it("finds the DONE report after the user moves to another task", async () => {
    await fixes().link({ botId: bot.id, threadId: room.threadId, sessionId: SESSION, title: "Export button does nothing" });
    reportDone();
    store.createTask(bot.id);
    await fixes().released("1.0.273");
    expect(roomLines()).toEqual(["Fix started: Export button does nothing", "Fixed in 1.0.273: Export button does nothing"]);
  });

  it("says no release line follows for a pane outside a checkout of Wink's repo", async () => {
    const input = { botId: bot.id, threadId: room.threadId, sessionId: SESSION, title: "Export button does nothing" };
    expect(await fixes(async () => "origin\thttps://github.com/acme/app.git (fetch)\n").link(input)).toEqual({ text: expect.stringContaining("no release line will follow") });
    store.createGroup("Ops", [bot.id], false);
    expect(await fixes(async () => { throw new Error("fatal: not a git repository"); }).link({ ...input, room: "ops" })).toEqual({ text: expect.stringContaining("no release line will follow") });
    reportDone();
    await fixes().released("1.0.273");
    expect(roomLines()).toEqual(["Fix started: Export button does nothing"]);
    expect(gh).not.toHaveBeenCalled();
  });

  it("keeps links still waiting for a release when the file is full", async () => {
    const waiting = { botId: bot.id, groupId: room.id, sessionId: "waiting", title: "Old fix", lang: "en", at: 1, repo: "aiedwardyi/wink" };
    const shipped = Array.from({ length: 200 }, (_, index) => ({ ...waiting, sessionId: `shipped-${index}`, at: 2 + index, fixedIn: "1.0.1" }));
    writeFileSync(join(DATA_DIR, "room-fixes.json"), JSON.stringify([waiting, ...shipped]));
    await fixes().link({ botId: bot.id, threadId: room.threadId, sessionId: SESSION, title: "Export button does nothing" });
    const saved: Array<{ sessionId: string }> = JSON.parse(readFileSync(join(DATA_DIR, "room-fixes.json"), "utf8"));
    expect(saved).toHaveLength(200);
    expect(saved.map((fix) => fix.sessionId)).toEqual(expect.arrayContaining(["waiting", SESSION]));
  });

  it("never posts Fixed in on a merge alone", async () => {
    const live = fixes();
    await live.link({ botId: bot.id, threadId: room.threadId, sessionId: SESSION, title: "Export button does nothing" });
    await live.released("1.0.273");
    expect(gh).not.toHaveBeenCalled();
    reportDone();
    await live.released("1.0.272");
    await live.released("1.0.300");
    await live.released("main");
    expect(roomLines()).toEqual(["Fix started: Export button does nothing"]);
  });

  it("skips a PR with that branch merged before the link", async () => {
    linkedAt = Date.parse("2026-11-16T08:00:00Z");
    await fixes().link({ botId: bot.id, threadId: room.threadId, sessionId: SESSION, title: "Export button does nothing" });
    reportDone();
    await fixes().released("1.0.273");
    expect(roomLines()).toEqual(["Fix started: Export button does nothing"]);
  });

  it("posts both lines in Korean when the bot titles the fix in Korean", async () => {
    await fixes().link({ botId: bot.id, threadId: room.threadId, sessionId: SESSION, title: "내보내기 버튼이 안 눌려요" });
    reportDone();
    await fixes().released("1.0.273");
    expect(committed()).toEqual(["수정 시작: 내보내기 버튼이 안 눌려요", "1.0.273에서 수정됨: 내보내기 버튼이 안 눌려요"]);
  });

  it("posts nothing for work that did not come from a room", async () => {
    const local = fixes();
    expect(await local.link({ botId: bot.id, threadId: bot.threadId, sessionId: SESSION, title: "Refactor the parser" })).toEqual({ error: expect.stringContaining("not in a room") });
    expect(await local.link({ botId: bot.id, threadId: bot.threadId, sessionId: SESSION, title: "Refactor the parser", room: "Design" })).toEqual({ error: expect.stringContaining("Your rooms: Team") });
    expect(await local.link({ botId: bot.id, threadId: room.threadId, sessionId: "ffffffff", title: "Refactor the parser" })).toEqual({ error: expect.stringContaining("Unknown pane") });
    reportDone();
    await local.released("1.0.273");
    expect(roomLines()).toEqual([]);
    expect(committed()).toEqual([]);
    expect(gh).not.toHaveBeenCalled();
  });
});
