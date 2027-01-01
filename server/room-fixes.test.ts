import { linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { fileRefusal } from "./group-post-files.ts";
import { createRoomFixes, groupPostSchema, type RoomFixDeps } from "./room-fixes.ts";
import { ensureWorkspace } from "./workspace.ts";
import { addPerson, appendRoomEntry, closeRoomsDb, createRoom, recentRoomEntries } from "./rooms/db.ts";
import { listRoomFiles } from "./rooms/files.ts";
import { linkRoomEntry } from "./rooms/mirror.ts";
import type { GuestResult } from "./rooms/guest-client.ts";
import { addJoinedEntries, closeJoinedDb, endJoined, saveJoined, saveMyRoomBot, setJoinedState, setMyRoomBotTurn, type JoinedEntry } from "./rooms/joined.ts";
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
function fixesWith(options: RoomFixDeps) {
  const live = createRoomFixes(options);
  onTestFinished(() => live.looksSaved());
  return live;
}
const fixes = (...args: Parameters<typeof deps>) => fixesWith(deps(...args));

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
    expect(listRoomFiles(room.hosted.roomId, "Host").files).toEqual([]);
    expect(committed()).toEqual([]);
    expect(roomLines()).toEqual([]);
    expect(await postFiles(deps(), bot.id, { group: "Team", text: "Notes", files: Array(51).fill(first) })).toEqual({ text: 'Posted in "Team".' });
    expect(listRoomFiles(room.hosted.roomId, "Host").files).toHaveLength(51);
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

  it("tells a post from another chat, which marks the group itself, from one its own turn there made", async () => {
    await fixes().postToGroup(bot.id, { group: "Team", text: "From my chat" }, { threadId: bot.threadId });
    await fixes().postToGroup(bot.id, { group: "Team", text: "From here" }, { threadId: room.threadId });
    expect(store.messagesFor(room.threadId).map((row) => [row.text, row.posted])).toEqual([["From my chat", true], ["From here", undefined]]);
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
    expect(botSend).toHaveBeenCalledWith("r-tk", "tb-rag", "Answer for TK", undefined, undefined, undefined, undefined, undefined);
  });

  it.each([
    ["shares the files it links", undefined, true],
    ["shares nothing from a turn marked unshared", { unshared: true }, false],
    ["shares nothing a webhook started", { webhook: true }, false],
  ] as const)("%s, in a group on this PC and in a joined one", async (_name, context, shared) => {
    const text = "[plan](plan.md)";
    const posted = vi.fn();
    const shareHostLinks = vi.fn(() => (expect(committed()).toEqual([]), posted));
    const shareMemberLinks = vi.fn(() => (expect(botSend).not.toHaveBeenCalled(), posted));
    const post = (group: string) => fixesWith({ ...deps(), shareHostLinks, shareMemberLinks }).postToGroup(bot.id, { group, text }, context && { threadId: bot.threadId, ...context });
    await post("Team");
    expect(committed()).toEqual([text]);
    expect(shareHostLinks.mock.calls).toEqual(shared ? [[expect.objectContaining({ id: room.id }), bot.id, bot.threadId, text]] : []);
    expect(posted.mock.calls).toEqual(shared ? [[recentRoomEntries(room.hosted.roomId, 1)[0]!.id]] : []);
    seedJoined("r-tk", "TK", bot.id);
    await post("TK");
    expect(shareMemberLinks.mock.calls).toEqual(shared ? [["r-tk", bot.id, bot.threadId, text]] : []);
    if (shared) expect(botSend.mock.calls[0]!.at(-3)).toBe(posted);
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

  it("posts in neither of two groups whose Korean names look the same", async () => {
    const names = ["회의".normalize("NFD"), "회의"];
    const groups = names.map((name) => store.createGroup(name, [bot.id]));
    for (const name of names) {
      expect(await fixes().postToGroup(bot.id, { group: name, text: "Lunch moved to Friday" }, { threadId: groups[0]!.threadId })).toEqual({ error: expect.stringMatching(/several/i) });
      expect(await fixes().link({ botId: bot.id, threadId: bot.threadId, sessionId: SESSION, title: "Export button", room: name })).toEqual({ error: expect.stringMatching(/several/i) });
    }
    expect(groups.flatMap((group) => store.messagesFor(group.threadId))).toEqual([]);
  });

  it("finds a group by its Korean name however its letters are stored", async () => {
    const name = "회의".normalize("NFD");
    seedJoined("r-left", name, bot.id);
    endJoined("r-left", "left");
    expect(await fixes().postToGroup(bot.id, { group: "회의", text: "Hi" })).toEqual({ error: expect.stringMatching(/read-only/i) });
    const group = store.createGroup(name, [bot.id]);
    expect(await fixes().postToGroup(bot.id, { group: "회의", text: "Hi" })).toEqual({ text: `Posted in "${name}".` });
    expect(store.messagesFor(group.threadId)).toMatchObject([{ text: "Hi" }]);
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
    expect(botSend).toHaveBeenCalledWith("r-tk", "tb-new", "Hello", undefined, undefined, undefined, undefined, undefined);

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
    expect(botSend).toHaveBeenCalledWith("r-seat-solo", "tb-rag", "Owner seat solo", undefined, undefined, undefined, undefined, bot.threadId);
  });
});

describe("post_to_group from another chat", () => {
  const posted = { text: 'Posted in "Team".' };
  const says = (author: BotRecord, text: string, group: GroupRecord = room) => {
    const row = store.appendMessage(group.threadId, { role: "bot", kind: "text", text, from: { botId: author.id, name: author.name, color: author.color } });
    linkRoomEntry(store, group, row);
  };
  const held = (...texts: string[]) => ({ text: expect.stringMatching(new RegExp(`^Nothing was posted in "[^"]+" yet[^]*${texts.join("[^]*")}[^]*call post_to_group again`)) });
  // each post runs in a Wink started anew, after the one before closed
  const post = async (text: string, threadId = bot.threadId, group = "Team", more: Partial<RoomFixDeps> = {}) => {
    const live = createRoomFixes({ ...deps(), ...more });
    const result = await live.postToGroup(bot.id, { group, text }, { threadId });
    await live.looksSaved();
    return result;
  };
  const DAY = 24 * 60 * 60_000;
  const LOOKS = join(DATA_DIR, "room-post-looks.json");
  const answers = (count: number, at: number, text: (index: number) => string) => {
    for (let index = 1; index <= count; index++) appendRoomEntry(room.hosted.roomId, { author: { kind: "bot", id: bot.id, name: bot.name }, text: text(index) }, at);
  };

  it("shows the bot its newer post in a group on this PC, then posts, also after a restart", async () => {
    says(bot, "Restart the page first.");
    expect(await post("Clear the cache.")).toEqual(held("Restart the page first\\."));
    expect(committed()).toEqual(["Restart the page first."]);
    expect(await post("Clear the cache.")).toEqual(posted);
    expect(await post("One more thing.")).toEqual(posted);
    expect(committed()).toEqual(["Restart the page first.", "Clear the cache.", "One more thing."]);
    const task = store.createTask(bot.id)!;
    expect(await post("From another chat.", task.threadId)).toEqual(held("Restart", "Clear", "One more"));
  });

  it("holds again only for a post that landed after the look", async () => {
    says(bot, "First answer");
    expect(await post("Mine")).toEqual(held("First answer"));
    says(bot, "Second answer");
    const again = await post("Mine");
    expect(again).toEqual(held("Second answer"));
    expect("text" in again && again.text).not.toContain("First answer");
    expect(await post("Mine")).toEqual(posted);
    expect(committed()).toEqual(["First answer", "Second answer", "Mine"]);
  });

  it("posts at once from the group's own chat and past another bot's newer post", async () => {
    const other = store.patchBot(store.createBot().id, { name: "Scout" })!;
    says(other, "Scout's answer");
    expect(await post("From the 1:1")).toEqual(posted);
    says(bot, "Room answer");
    expect(await post("From the group", room.threadId)).toEqual(posted);
    expect(await post("Late")).toEqual(held("Room answer", "From the group"));
  });

  it("starts with the newest 5 posts of the last 24 hours", async () => {
    const now = vi.spyOn(Date, "now");
    const real = Date.parse("2026-12-23T02:00:00Z");
    linkedAt = real;
    now.mockReturnValue(real - 25 * 60 * 60_000);
    says(bot, "Yesterday");
    now.mockReturnValue(real - 60_000);
    const quiet = store.createGroup("Quiet", [bot.id], false, undefined, undefined, { roomId: createRoom("Quiet").id });
    for (let i = 1; i <= 7; i++) says(bot, `Post ${i}`);
    const look = await post("Mine");
    now.mockRestore();
    expect("text" in look && [...look.text.matchAll(/Yesterday|Post \d/g)].map(String)).toEqual(["Post 3", "Post 4", "Post 5", "Post 6", "Post 7"]);
    expect(await post("Mine")).toEqual(posted);
    expect(await post("Hello", bot.threadId, quiet.name)).toEqual({ text: 'Posted in "Quiet".' });
  });

  it("keeps a later look to the newest 5 posts of the last 24 hours, each cut short, and says so", async () => {
    linkedAt = Date.now();
    expect(await post("Kickoff is Monday.")).toEqual(posted);
    answers(300, linkedAt - 2 * DAY, (index) => `Old ${index}: ${"o".repeat(1_500)}`);
    answers(40, linkedAt - 60_000, (index) => `New ${index}: ${"n".repeat(1_500)}`);
    const look = await post("Kickoff moved.");
    const text = "text" in look ? look.text : "";
    expect([...text.matchAll(/(?:Old|New) \d+/g)].map(String)).toEqual(["New 36", "New 37", "New 38", "New 39", "New 40"]);
    expect(text).toContain("Older posts left out: 35. Posts cut short: 5. search_my_chats finds more of what was said there.");
    expect(text.length).toBeLessThan(2_500);
    expect(await post("Kickoff moved.")).toEqual(posted);
  });

  it("counts a post longer than the look shows as seen, and says nothing of cuts for short ones", async () => {
    says(bot, "Short one.");
    const short = await post("Mine");
    expect("text" in short && short.text).not.toContain("cut short");
    says(bot, `Long ${"x".repeat(5_000)}`);
    expect(await post("Mine")).toEqual(held("Older posts left out: 0\\. Posts cut short: 1\\."));
    expect(await post("Mine")).toEqual(posted);
  });

  it("looks at a joined group from its newest end, and takes a queued post that arrived days ago as its own", async () => {
    const { roomBotId } = seedJoined("r-tk", "TK", bot.id);
    linkedAt = Date.now();
    const line = (seq: number, at: number, text: string): JoinedEntry => ({ seq, id: `e${seq}`, at, author: { kind: "bot", id: roomBotId, name: "RAG", owner: "p-mina" }, text });
    addJoinedEntries("r-tk", [line(1, linkedAt - 2 * DAY, "Last week"), line(2, linkedAt - 60_000, "This morning")], 2);
    const first = await post("Standup at 10.", bot.threadId, "TK");
    expect(first).toEqual(held("This morning"));
    expect("text" in first && first.text).not.toContain("Last week");
    botSend.mockResolvedValueOnce({ ok: true, value: null });
    expect(await post("Standup at 10.", bot.threadId, "TK")).toEqual({ text: expect.stringMatching(/^Queued/) });
    addJoinedEntries("r-tk", [line(3, linkedAt, "Standup at 10.")], 3);
    linkedAt += 2 * DAY;
    expect(await post("Next", bot.threadId, "TK")).toEqual({ text: 'Posted in "TK".' });
    addJoinedEntries("r-tk", [line(4, linkedAt, "Standup at 10.")], 4);
    expect(await post("Next", bot.threadId, "TK")).toEqual(held("Standup at 10\\."));
  });

  it("does not load a local group to look at it", async () => {
    const local = store.createGroup("Solo", [bot.id], false);
    says(bot, "Local answer", local);
    store = new Store(() => ({ instanceId: "fake", model: "m" }));
    expect(await post("Mine", bot.threadId, "Solo")).toEqual(held("Local answer"));
    expect(await post("Mine", bot.threadId, "Solo")).toEqual({ text: 'Posted in "Solo".' });
    expect(store.loaded(local.threadId)).toBe(false);
  });

  it("counts all runs of a routine as one writer", async () => {
    const runs = new Map<string, string>();
    const run = (text: string, routine = "daily") => {
      const { threadId } = store.createTask(bot.id, "Daily report", false)!;
      runs.set(threadId, routine);
      return post(text, threadId, "Team", { routineOf: (_botId, id) => runs.get(id) });
    };
    says(bot, "Posted before the first run");
    expect(await run("Report 1")).toEqual(posted);
    expect(await run("Report 2")).toEqual(posted);
    says(bot, "From another chat");
    const look = await run("Report 3");
    expect(look).toEqual(held("From another chat"));
    expect("text" in look && look.text).not.toContain("Report");
    expect(await run("Report 3")).toEqual(posted);
    expect(await run("Other routine", "weekly")).toEqual(posted);
    expect(await run("Report 4")).toEqual(held("Other routine"));
  });

  it("lets a routine that runs in the bot's 1:1 post at once after the user starts a new chat there", async () => {
    const running = { routineOf: () => "daily" };
    expect(await post("Report 1", bot.threadId, "Team", running)).toEqual(posted);
    expect(await post("Asked in the same chat")).toEqual(posted);
    expect(await post("Report 2", bot.threadId, "Team", running)).toEqual(posted);
    const fresh = store.createTask(bot.id)!;
    expect(await post("Report 3", fresh.threadId, "Team", running)).toEqual(posted);
    says(bot, "Room answer");
    expect(await post("Report 4", fresh.threadId, "Team", running)).toEqual(held("Room answer"));
    expect(await post("Report 4", fresh.threadId, "Team", running)).toEqual(posted);
    const other = store.createTask(bot.id)!;
    expect(await post("By hand", other.threadId)).toEqual(held("Report 3", "Room answer", "Report 4"));
  });

  it("shows a joined room's own chat the bot's newer posts elsewhere", async () => {
    const { roomBotId } = seedJoined("r-tk", "TK", bot.id);
    const task = store.createTask(bot.id, "TK", false)!;
    setMyRoomBotTurn("r-tk", roomBotId, task.threadId, 0);
    says(bot, "Room answer");
    expect(await post("Mine", task.threadId)).toEqual(held("Room answer"));
  });

  it("posts without waiting for a held record file and writes the last state at close", async () => {
    // a folder in its place refuses the file, as a program holding it does
    mkdirSync(LOOKS);
    const live = fixes();
    const wait = vi.spyOn(Atomics, "wait");
    for (const text of ["One", "Two"]) expect(await live.postToGroup(bot.id, { group: "Team", text }, { threadId: bot.threadId })).toEqual(posted);
    await live.looksSaved();
    expect(wait).not.toHaveBeenCalled();
    wait.mockRestore();
    removeTestData(LOOKS);
    await live.looksSaved();
    expect(await post("Three")).toEqual(posted);
    expect(committed()).toEqual(["One", "Two", "Three"]);
  });

  it("covers a group with no shared room", async () => {
    const local = store.createGroup("Solo", [bot.id], false);
    says(bot, "Local answer", local);
    expect(await post("Mine", bot.threadId, "Solo")).toEqual(held("Local answer"));
    expect(await post("Mine", bot.threadId, "Solo")).toEqual({ text: 'Posted in "Solo".' });
    expect(await post("Again", bot.threadId, "Solo")).toEqual({ text: 'Posted in "Solo".' });
  });

  it("does not count the fix line this chat posted as unseen", async () => {
    const live = fixes();
    await live.link({ botId: bot.id, threadId: bot.threadId, sessionId: SESSION, title: "Export button", room: "Team" });
    await live.looksSaved();
    expect(await post("On it")).toEqual(posted);
  });

  it("refuses a webhook post in the same words and shows no posts", async () => {
    addPerson(room.hosted.roomId, "Carol", []);
    says(bot, "Room answer");
    expect(await fixes().postToGroup(bot.id, { group: "Team", text: "Hook" }, { threadId: bot.threadId, webhook: true }))
      .toEqual({ error: "Wink: this run was started from outside Wink, so posting to groups with other people is off.", skipped: true });
    expect(await post("Mine")).toEqual(held("Room answer"));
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
