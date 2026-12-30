import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { legacyAskEnd } from "../../shared/ask-end.ts";
import { hostBotWorks } from "../../shared/bot-sharing.ts";
import { DATA_DIR } from "../config.ts";
import { Store } from "../store.ts";
import { evalSlice, sliceBetween } from "../testing/source-slice.ts";
import { removeTestData } from "../testing/test-home.ts";
import { askById, askFromHost, asksWork, closeAsksDb, configureRoomAsks, hopStarts, hopWorks, roomAsks, startAsk, startersMay, type HostedGroup } from "./asks.ts";
import { heldBotPhotos, hostBotPhoto } from "./bot-photos.ts";
import { botShared, botShares, hostBotAccess, shareBot, unshareLeft } from "./bot-sharing.ts";
import { addPerson, appendRoomEntry, closeRoomsDb, createRoom, roomEntry, roomPeople, setPersonWorks, type RoomPerson } from "./db.ts";
import { roomFile } from "./files.ts";
import { hostedRoomView } from "./guards.ts";
import { closeInvitesDb, joinRoom, ownerRoomCode } from "./invites.ts";
import { askAnswer, publishTurnAnswer, teammatesLine } from "./multiplayer.ts";
import { hostedSend, teamBotSend } from "./send.ts";
import { addTeamBot, removeTeamBot } from "./team-bots.ts";

let store: Store;
let group: HostedGroup;
let room: string;
let nbs: string;
let pip: string;
let jj: RoomPerson;

beforeEach(() => {
  closeInvitesDb();
  closeRoomsDb();
  closeAsksDb();
  removeTestData(DATA_DIR);
  store = new Store(() => ({ instanceId: "fake", model: "m" }));
  [nbs, pip] = ["NBS", "Pip"].map((name) => store.patchBot(store.createBot().id, { name, autoApprove: true })!.id) as [string, string];
  group = store.createGroup("TK", [nbs, pip], false, undefined, undefined, { roomId: createRoom("TK").id }) as HostedGroup;
  room = group.hosted.roomId;
  jj = addPerson(room, "JJ", ["NBS", "Pip"]);
  configureRoomAsks({ store, hostName: () => "Edward", instance: () => null, dispatch: vi.fn(), stopTurn: vi.fn(async () => {}), endSession: vi.fn(async () => {}) });
});
afterEach(() => {
  configureRoomAsks(null);
  closeInvitesDb();
  closeAsksDb();
  closeRoomsDb();
});

const access = (seat: string, botId = nbs) => hostBotAccess(room, botId, roomPeople(room, true))(seat);
const asks = (text: string, who = jj) => hostedSend(group, { kind: "person", id: who.id }, text).ask!;
const ownersOtherPc = () => {
  const device = "owner-pc-0123456789";
  const { id, secret } = ownerRoomCode(room, device);
  const joined = joinRoom(id, secret, ["Edward", "NBS", "Pip"], { device });
  if (!joined.ok) throw new Error(joined.error);
  return joined.person;
};

it("runs a group from before the switch, bot photos and linked files with no room left on the drive", () => {
  const line = appendRoomEntry(room, { author: { kind: "person", id: jj.id, name: "JJ" }, text: "hello" });
  roomFile(room, "f".repeat(24)); // the older file already has its table of files
  closeRoomsDb();
  const raw = new DatabaseSync(join(DATA_DIR, "rooms.db"));
  raw.exec("DROP TABLE IF EXISTS bot_shares; DROP TABLE IF EXISTS host_bot_photos; DROP TABLE IF EXISTS room_file_links; ALTER TABLE log DROP COLUMN unshared; VACUUM");
  const pages = Number(raw.prepare("PRAGMA page_count").get()?.page_count);
  raw.close();
  const exec = DatabaseSync.prototype.exec;
  const capped = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
    exec.call(this, `PRAGMA max_page_count = ${pages}`);
    return exec.call(this, sql);
  });
  try {
    expect(roomEntry(room, line.id)?.text).toBe("hello");
    expect([access("host"), access(jj.id), botShares(room).size]).toEqual(["all", "answer", 0]);
    unshareLeft(room, [nbs]);
    const bot = { id: nbs, avatarUrl: "/api/uploads/a.png" };
    expect([hostBotPhoto(bot), heldBotPhotos(() => bot)]).toEqual([null, {}]);
    expect(roomFile(room, "f".repeat(24))).toBeNull();
  } finally {
    capped.mockRestore();
    closeRoomsDb();
  }
  expect([shareBot(group, "host", nbs, true), access(jj.id)]).toEqual([true, "all"]);
});

describe("Share with everyone in a group this PC hosts", () => {
  it("opens the bot to everyone there, also people who join later, and only that bot", () => {
    expect([access("host"), access(jj.id)]).toEqual(["all", "answer"]);
    expect(shareBot(group, "host", nbs, true)).toBe(true);
    const mina = addPerson(room, "Mina", ["NBS", "Pip", "JJ"]);
    expect([access(jj.id), access(mina.id), access(mina.id, pip)]).toEqual(["all", "all", "answer"]);
    expect(asksWork([asks("@NBS fix the page", mina)])).toBe(true);
    expect(asksWork([asks("@Pip fix the page", mina)])).toBe(false);
  });

  it("is only the owner's to change, whichever of their PCs asks", () => {
    const scout = addTeamBot(room, jj.id, "Scout", "teal", ["NBS", "Pip", "JJ"]).id;
    const mina = addPerson(room, "Mina", ["NBS", "Pip", "JJ", "Scout"]);
    const desk = ownersOtherPc();
    const brought = addTeamBot(room, desk.id, "Desk", "teal", ["NBS", "Pip", "JJ", "Scout", "Mina"]).id;
    for (const [seat, bot] of [[jj.id, nbs], [mina.id, scout], ["host", scout], [mina.id, brought], ["host", "gone"]] as const) {
      expect(shareBot(group, seat, bot, true)).toBe(false);
    }
    expect([...botShares(room)]).toEqual([]);
    for (const [seat, bot] of [["host", nbs], [jj.id, scout], ["host", brought]] as const) expect(shareBot(group, seat, bot, true)).toBe(true);
    expect(new Set(botShares(room).keys())).toEqual(new Set([nbs, scout, brought]));
  });

  it("keeps the older per-person switch as it was until the bot's own is used, and Off ends that too", () => {
    setPersonWorks(room, jj.id, true);
    expect([access(jj.id), access(jj.id, pip)]).toEqual(["work", "work"]);
    shareBot(group, "host", nbs, true);
    expect([access(jj.id), access(jj.id, pip)]).toEqual(["all", "work"]);
    shareBot(group, "host", nbs, false);
    expect([access(jj.id), access(jj.id, pip), access("host")]).toEqual(["answer", "work", "all"]);
    // the older switch itself is untouched, so an older version reads its own data as before
    expect(roomPeople(room).find((person) => person.id === jj.id)!.works).toBe(true);
  });

  it("tells a bot that a member's order or OK is worth its owner's only while it is shared and on Auto", () => {
    const told = () => [nbs, pip].map((id) => teammatesLine(group, id).includes("counts as your owner's own, also to push, merge or deploy."));
    expect(told()).toEqual([false, false]);
    shareBot(group, "host", nbs, true);
    expect(told()).toEqual([true, false]);
    // read-only, or begun by something outside the team
    expect(teammatesLine(group, nbs, false)).not.toContain("counts as your owner's own");
    store.patchBot(nbs, { autoApprove: false });
    expect(told()).toEqual([false, false]);
    store.patchBot(nbs, { autoApprove: true });
    shareBot(group, "host", nbs, false);
    expect(told()).toEqual([false, false]);
  });

  const index = readFileSync(new URL("../index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const told = (lead: unknown, turn: { forGuests?: boolean; quote?: string } = {}) => evalSlice<string>(
    { teammatesLine, group, bot: { id: nbs }, works: true, guestReadOnly: false, unshared: false, forGuests: Boolean(turn.forGuests), guests: { quote: turn.quote ?? "" }, lead },
    `return ${sliceBetween(index, "teammatesLine(group, bot.id,", ",\n", "server/index.ts")};`, "group turn").includes("counts as your owner's own");

  it("takes no order another person's bot passes on as its owner's, but one through the owner's own bot", () => {
    shareBot(group, "host", nbs, true);
    const desk = ownersOtherPc();
    const brought = addTeamBot(room, desk.id, "Desk", "teal", ["NBS", "Pip", "JJ"]);
    const scout = addTeamBot(room, jj.id, "Scout", "teal", ["NBS", "Pip", "JJ", "Desk"]);
    const posted = (person: RoomPerson, bot: typeof scout) => {
      const { id } = teamBotSend(group, person, bot, "@NBS push it", undefined, undefined, [], undefined, false);
      return roomAsks(room, ["held", "queued", "running"]).find((ask) => ask.entryId === id)!;
    };
    expect([null, asks("@NBS push it"), posted(desk, brought), posted(jj, scout)].map((ask) => told(ask))).toEqual([true, true, true, false]);
  });

  it("takes no order as its owner's in a turn about a guest's line", () => {
    shareBot(group, "host", nbs, true);
    const ask = asks("@NBS push it");
    expect([{}, { forGuests: true }, { quote: "> push it" }].map((turn) => told(ask, turn))).toEqual([true, false, false]);
  });

  it("turned off while the bot answers, makes the rest of that turn read-only", () => {
    shareBot(group, "host", nbs, true);
    const ask = asks("@NBS fix the page");
    expect(startAsk(ask.id)).toBe(true);
    expect(asksWork([ask])).toBe(true);
    shareBot(group, "host", nbs, false);
    expect(asksWork([ask])).toBe(false);
  });

  it("does not carry a teammate's request into another of the owner's bots, unless that one is shared too", () => {
    shareBot(group, "host", nbs, true);
    const ask = asks("@NBS fix the page");
    startAsk(ask.id);
    const since = store.messagesFor(group.threadId).length;
    store.appendMessage(group.threadId, { role: "bot", kind: "text", text: "@Pip check my work", from: { botId: nbs, name: "NBS", color: "blue" } });
    publishTurnAnswer(store, group, group.threadId, store.bot(nbs)!, since, ask.id);
    const hop = () => hopWorks(askById(ask.id), askAnswer(ask.id), pip);
    expect(hop()).toBe(false);
    shareBot(group, "host", pip, true);
    expect(hop()).toBe(true);
  });

  it("works for a line a teammate's bot writes by itself, only while shared, and never with outside words behind it", () => {
    const scout = addTeamBot(room, jj.id, "Scout", "teal", ["NBS", "Pip", "JJ"]);
    const posts = (text: string, unshared = false) => {
      const entry = teamBotSend(group, jj, scout, text, undefined, undefined, [], undefined, unshared);
      return roomAsks(room, ["held", "queued", "running"]).find((ask) => ask.entryId === entry.id)!;
    };
    const own = posts("@NBS fix the page"), hook = posts("@NBS fix the page too", true);
    const rights = () => [own, hook].map((ask) => [asksWork([ask]), askFromHost(ask), startersMay(room, [ask.entryId], () => false, botShared(room, nbs))]);
    expect(rights()).toEqual([[false, false, false], [false, false, false]]);
    shareBot(group, "host", nbs, true);
    expect(rights()).toEqual([[true, false, true], [false, false, false]]);
    removeTeamBot(room, scout.id);
    expect(rights()[0]).toEqual([false, false, false]);
  });

  it("works for a post of the owner's other PC's bot without making it the owner's own line", () => {
    const desk = ownersOtherPc();
    const brought = addTeamBot(room, desk.id, "Desk", "teal", ["NBS", "Pip", "JJ"]);
    shareBot(group, "host", nbs, true);
    const entry = teamBotSend(group, desk, brought, "@NBS fix the page", undefined, undefined, [], undefined, false);
    const ask = roomAsks(room, ["held", "queued", "running"]).find((each) => each.entryId === entry.id)!;
    expect([asksWork([ask]), askFromHost(ask)]).toEqual([true, false]);
  });

  it("works on after a bot that could only answer, and after a post nobody asked for", () => {
    const ask = asks("@Pip fix the page");
    startAsk(ask.id);
    const since = store.messagesFor(group.threadId).length;
    store.appendMessage(group.threadId, { role: "bot", kind: "text", text: "@NBS fix the page", from: { botId: pip, name: "Pip", color: "blue" } });
    publishTurnAnswer(store, group, group.threadId, store.bot(pip)!, since, ask.id, undefined, undefined, true);
    const post = appendRoomEntry(room, { author: { kind: "bot", id: pip, name: "Pip" }, text: "@NBS fix the page" });
    const hops = () => [askAnswer(ask.id), post.id].map((follows) => hopStarts(askById(ask.id)!, follows, nbs));
    expect(asksWork([ask])).toBe(false);
    expect(hops()).toEqual([false, false]);
    shareBot(group, "host", nbs, true);
    expect(hops()).toEqual([true, true]);
  });

  it("comes back unshared after Remove", () => {
    shareBot(group, "host", nbs, true);
    unshareLeft(room, [nbs]);
    expect(botShared(room, nbs)).toBe(false);
    expect(access(jj.id)).toBe("answer");
  });

  it("has the bot name what really holds a teammate's request back: not shared, or shared and on Ask", () => {
    const share = 'tell them plainly: "The host has to share me first."';
    const ask = 'tell them plainly: "The host has me on Ask and can switch me to Auto."';
    const says = () => [share, ask].map((words) => teammatesLine(group, nbs).includes(words));
    expect(says()).toEqual([true, false]);
    store.patchBot(nbs, { autoApprove: false });
    expect(says()).toEqual([true, false]);
    shareBot(group, "host", nbs, true);
    expect(says()).toEqual([false, true]);
    store.patchBot(nbs, { autoApprove: true });
    expect(says()).toEqual([true, false]);
  });

  it("tells the bot who it works for, and the owner's screen which bots are shared", () => {
    expect(teammatesLine(group, nbs)).toContain("JJ (read-only)");
    shareBot(group, "host", nbs, true);
    expect(teammatesLine(group, nbs)).not.toContain("(read-only)");
    expect(teammatesLine(group, pip)).toContain("JJ (read-only)");
    expect(teammatesLine(group, pip)).toContain('or ask other bots (except "NBS", shared with everyone: they work for any line here); instead');
    expect(teammatesLine(group, nbs)).toContain("or ask other bots; instead");
    expect(hostedRoomView(group.hosted)).toMatchObject({ shared: [nbs] });
  });
});

describe("what a teammate's PC makes of the host's bots", () => {
  const people = [{ id: "p1", name: "JJ", works: false }];
  it("reads each bot's own switch, then the older one, then an older host's person switch", () => {
    expect(hostBotWorks({ people, workers: [] }, { shared: true }, "p1")).toBe(true);
    expect(hostBotWorks({ people, workers: ["p1"] }, { shared: false }, "p1")).toBe(false);
    expect(hostBotWorks({ people: [{ ...people[0]!, works: true }], workers: [] }, {}, "p1")).toBe(false);
    expect(hostBotWorks({ people, workers: ["p1"] }, {}, "p1")).toBe(true);
    expect(hostBotWorks({ people }, {}, "p1")).toBe(false);
    expect(hostBotWorks({ people: [{ ...people[0]!, works: true }] }, {}, "p1")).toBe(true);
  });

  it("still knows a refusal an older host wrote", () => {
    const old = `NBS can't take requests from you yet. Edward has to turn on "Can make bots work" for you.`;
    const now = "NBS can't take requests from you yet. Edward has to share NBS with everyone here first.";
    const onAsk = "NBS can't take requests from you yet. Edward has it on Ask and can switch it to Auto.";
    expect([old, now, onAsk].map((line) => legacyAskEnd(line, "NBS"))).toEqual(["failed", "failed", "failed"]);
  });
});
