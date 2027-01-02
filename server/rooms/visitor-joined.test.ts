// A teammate's PC: its windows show what a guest wrote, its own bots read who and when.
import { mkdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import { roomEchoRow } from "../one-mind.ts";
import type { Message } from "../store.ts";
import { evalSlice, sliceBetween } from "../testing/source-slice.ts";
import { removeTestData } from "../testing/test-home.ts";
import {
  addJoinedEntries, closeJoinedDb, holdMyBotAsk, joinedBotReplies, joinedEntries, joinedEntry, joinedRoom, joinedSummary, joinedTeamEntries, joinedVisitorLine, keepMyBotJob, keepSentLine,
  myBotAsks, myBotJobLines, myBotJobs, openJoined, personLineKey, resetJoined, saveJoined, saveMyRoomBot, setJoinedState, setJoinedVisitorMarks, withVisitorMarks, type JoinedEntry, type JoinedState,
} from "./joined.ts";
import { MyRoomBotTurns, type MyRoomBotDeps } from "./my-room-bots.ts";
import { FILES_LINE } from "./shared-links.ts";
import { aboutGuest } from "./turn-root.ts";
import { GUEST_QUOTE, GUESTS_READ, GUESTS_WROTE } from "./visitor-prompt.ts";

const ROOM = "room1";
const ME = { id: "p1", name: "Peter" };
const PETE = { id: "tb-AAAAAAAAAAAAAAAA", name: "Pete-Coder", color: "teal", owner: ME.id };
const PETER = { kind: "person" as const, ...ME };
const MINA = { kind: "person" as const, id: "p2", name: "Mina" };
const ZYNDRA = { kind: "person" as const, id: `visitor-${"z".repeat(22)}`, name: "Zyndra (guest)" };
const FILE = { id: "f".repeat(24), name: "vexlore.pdf", type: "application/pdf", bytes: 10, sha256: "0".repeat(64) };
const MARKS = /zyndra|qorvex|vexlore/i;
const STATE: JoinedState = { version: 1, roomName: "Menu", instructions: "", host: "Edward", me: ME, people: [ME, { id: "p2", name: "Mina" }], bots: [], teamBots: [PETE] };

let seq = 0;
let guest: JoinedEntry;

/** A line as the host's stream brings it; this PC knows its own person's as one it sent. */
function line(author: JoinedEntry["author"], text: string, extra: Partial<JoinedEntry> = {}): JoinedEntry {
  seq += 1;
  const entry = { seq, id: `e${seq}`, at: Date.now(), author, text, ...extra };
  if (author.id === ME.id) keepSentLine(ROOM, entry.id, personLineKey(text, extra.replyToId));
  addJoinedEntries(ROOM, [entry], seq);
  return entry;
}

beforeEach(() => {
  closeJoinedDb();
  removeTestData(DATA_DIR);
  mkdirSync(DATA_DIR, { recursive: true });
  seq = 0;
  saveJoined(ROOM, "abcdefghijklmnop.wink.test", ME, `wkg_${"k".repeat(43)}`);
  setJoinedState(ROOM, STATE);
  saveMyRoomBot(ROOM, PETE.id, "local-pete");
  guest = line(ZYNDRA, "@Pete-Coder qorvex\nthen this", { typed: "", files: [FILE] });
});
afterEach(closeJoinedDb);

it("gives a guest's line to nobody with its words but to who opens it", () => {
  const closed = { seq: 1, id: guest.id, at: guest.at, author: { ...ZYNDRA, name: "Guest" }, text: "", typed: "" };
  const read = () => [joinedEntries(ROOM, 9), joinedEntry(ROOM, guest.id), joinedSummary(joinedRoom(ROOM)!), joinedBotReplies(ROOM, PETE.id, 0), myBotJobs(), myBotJobLines(ROOM, PETE.id, "e2")];
  expect([joinedEntries(ROOM, 9), joinedEntry(ROOM, guest.id), joinedTeamEntries(ROOM, 9)]).toEqual([[closed], closed, []]);
  const reply = line(MINA, "@Pete-Coder can you?", { replyToId: guest.id });
  keepMyBotJob(ROOM, PETE.id, reply, false);
  holdMyBotAsk(ROOM, PETE.id, MINA.id, reply.id);
  expect(JSON.stringify(read())).not.toMatch(MARKS);
  expect(myBotJobLines(ROOM, PETE.id, reply.id)).toEqual([closed]);
  for (const gone of [false, true]) {
    if (gone) resetJoined(ROOM);
    expect(joinedVisitorLine(ROOM, guest.id), String(gone)).toEqual(guest);
    expect(joinedEntry(ROOM, guest.id)).toEqual(closed);
  }
  expect([joinedVisitorLine(ROOM, reply.id), openJoined(ROOM, reply), openJoined(ROOM, { ...closed, reactions: [] })]).toEqual([null, reply, { ...guest, reactions: [] }]);
  setJoinedState(ROOM, { ...STATE, version: 2 });
  expect(myBotAsks(joinedRoom(ROOM)!).map(({ text }) => text)).toEqual(["@Pete-Coder can you?\n“@Pete-Coder qorvex\nthen this”"]);
});

it("gives a guest's reaction to the window and to no bot", () => {
  const read = () => JSON.stringify([joinedEntries(ROOM, 9), joinedEntry(ROOM, guest.id), joinedTeamEntries(ROOM, 9), joinedSummary(joinedRoom(ROOM)!), joinedVisitorLine(ROOM, guest.id), myBotJobLines(ROOM, PETE.id, "e2")]);
  const reply = line(MINA, "Shall we?");
  const before = read();
  const mark = { emoji: "👍", id: ZYNDRA.id, name: "Zyndra" };
  setJoinedVisitorMarks(ROOM, [{ id: reply.id, marks: [mark] }], true);
  expect(read()).toBe(before);
  const shown = () => withVisitorMarks(ROOM, joinedEntries(ROOM, 9)).map((entry) => entry.visitorMarks);
  expect(shown()).toEqual([undefined, [mark]]);
  setJoinedVisitorMarks(ROOM, [{ id: reply.id, marks: [] }]);
  expect(shown()).toEqual([undefined, undefined]);
  setJoinedVisitorMarks(ROOM, [{ id: reply.id, marks: [mark] }]);
  setJoinedVisitorMarks(ROOM, [], true);
  expect(shown()).toEqual([undefined, undefined]);
});

it("tells the bot's private chat that a guest's line was answered and not one word of it, also after a hand-off", () => {
  const index = readFileSync(new URL("../index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const { echo } = evalSlice<{ echo(turn: { botId: string; roomId: string; entry: JoinedEntry }, answers: Partial<Message>[]): string }>(
    { joinedRoom, joinedEntry, roomEchoRow, aboutGuest },
    `return { ${sliceBetween(index, "echo: ({ botId, roomId, entry }, answers) =>", "\n  changed:", "server/index.ts")} };`,
    "a joined room's echo",
  );
  const said = (entry: JoinedEntry) => JSON.parse(echo({ botId: "local-pete", roomId: ROOM, entry }, [{ text: "It says qorvex." }])).row.text;
  const tagged = line(PETER, "@Pete-Coder can you?", { replyToId: guest.id });
  expect(said(tagged)).toBe("In \"Menu\" you answered a guest's line.");
  expect(said(line({ kind: "bot", id: "b1", name: "Wink" }, "@Pete-Coder it says qorvex", { replyToId: tagged.id }))).toBe("In \"Menu\" you answered a guest's line.");
  expect(said(line(PETER, "@Pete-Coder lunch?"))).toBe("In \"Menu\", Peter said: \"@Pete-Coder lunch?\"\nYou answered: \"It says qorvex.\"");
});

describe("this PC's bot", () => {
  let prompts: string[];
  let guestTurns: boolean[];
  let thread: Message[];
  let turns: MyRoomBotTurns;
  let deps: MyRoomBotDeps;
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  beforeEach(() => {
    [prompts, guestTurns, thread] = [[], [], []];
    deps = {
      client: { botSend: vi.fn(async () => ({ ok: true, value: { seq } })), botPicture: vi.fn(), file: vi.fn(async () => ({ ok: true, value: { path: "C:/kept/a.pdf" } })) },
      bot: (botId: string) => (botId === "local-pete" ? { id: botId, name: "Pete" } : null),
      busy: () => false,
      hasTask: (_botId: string, threadId: string) => threadId === "task-1" && prompts.length > 0,
      createTask: (_botId: string, _title: string, claim: (threadId: string) => void) => (claim("task-1"), { threadId: "task-1" }),
      startTurn: vi.fn(async (_botId: string, _threadId: string, prompt: string, typed: string, _failed: () => void, _readOnly: boolean, byGuest: boolean) => {
        prompts.push(prompt);
        guestTurns.push(byGuest);
        thread.push({ id: `u${seq}`, at: 0, role: "user", kind: "text", text: typed });
      }),
      readOnlyTurns: () => true,
      messagesFor: () => thread,
      changed: vi.fn(),
    } as unknown as MyRoomBotDeps;
    turns = new MyRoomBotTurns(deps);
  });
  const answers = async () => {
    thread.push({ id: `a${seq}`, at: 1, role: "bot", kind: "text", text: "Done." });
    await turns.settled("task-1", true);
    await settle();
  };

  it("is woken by no guest, and by no answer to one that tags nobody", async () => {
    turns.heard(ROOM, joinedEntry(ROOM, guest.id)!);
    turns.heard(ROOM, line(MINA, "Yes, on Friday", { replyToId: guest.id }));
    turns.sent(ROOM, line(PETER, "Me too", { replyToId: guest.id }));
    await settle();
    expect(prompts).toEqual([]);
  });

  it("drops a bot's waiting tag when its owner has left the room", async () => {
    const lunch = line(PETER, "Lunch?");
    const tag = (owner?: string) => line({ kind: "bot", id: "b1", name: "Wink", owner }, "@Pete-Coder and you?", { replyToId: lunch.id, requestIds: [lunch.id] });
    const waiting = tag(MINA.id);
    setJoinedState(ROOM, { ...STATE, version: 2, people: [ME] });
    turns.heard(ROOM, waiting);
    await settle();
    expect(prompts).toEqual([]);
    turns.heard(ROOM, tag());
    await settle();
    expect(prompts).toHaveLength(1);
  });

  it("reads that guests wrote and read along, and nothing where none is", async () => {
    turns.sent(ROOM, line(PETER, "@Pete-Coder lunch?"));
    await settle();
    await answers();
    setJoinedState(ROOM, { ...STATE, version: 2, visitors: { since: 1, here: 1 } });
    turns.sent(ROOM, line(PETER, "@Pete-Coder and now?"));
    await settle();
    await answers();
    setJoinedState(ROOM, { ...STATE, version: 3 });
    turns.sent(ROOM, line(PETER, "@Pete-Coder bye"));
    await settle();
    expect(prompts.map((prompt) => [prompt.includes(GUESTS_WROTE), prompt.includes(GUESTS_READ)])).toEqual([[true, false], [false, true], [false, false]]);
    expect(prompts.join()).not.toMatch(MARKS);
    expect(guestTurns).toEqual([false, false, false]);
  });

  it("keeps labels and a file from an older PC on one line each", async () => {
    setJoinedState(ROOM, { ...STATE, version: 2, roomName: "Food\u2028Menu", host: "Ed\u0085ward" });
    const old = line(ZYNDRA, "one\u2029two", { typed: "", files: [{ ...FILE, name: "old\u2028plan.pdf" }] });
    turns.sent(ROOM, line(PETER, "@Pete-Coder check", { replyToId: old.id }));
    await settle();
    expect(prompts[0]).toContain('"FoodMenu" on "Edward"');
    expect(prompts[0]).toContain("> one\n> two\n" + FILES_LINE + "\n> oldplan.pdf: C:/kept/a.pdf");
    expect(prompts[0]).not.toMatch(/[\u0085\u2028\u2029]/);
  });

  it("gets the one line a member tags it on, as a marked quote with its files and no name", async () => {
    turns.sent(ROOM, line(PETER, "@Pete-Coder can you help?", { replyToId: guest.id }));
    await settle();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(`${GUESTS_WROTE}\n${GUEST_QUOTE}\n> @\u200BPete-Coder qorvex\n> then this\n${FILES_LINE}\n> vexlore.pdf: C:/kept/a.pdf\n"Peter" asked you: @Pete-Coder can you help?`);
    expect(prompts[0]!.match(/qorvex/g)).toHaveLength(1);
    expect(prompts[0]).not.toMatch(/zyndra/i);
    // what somebody outside wrote is in it, so it is not this PC's person's word alone
    expect(guestTurns).toEqual([true]);
    await answers();
    turns.sent(ROOM, line(PETER, "@Pete-Coder thanks"));
    await settle();
    expect(prompts[1]).not.toMatch(MARKS);
  });

  it("keeps its owner's 1:1 closed while a guest's words are in the turn, and does not ask them for it", async () => {
    const opens = () => [turns.forGuests("task-1"), turns.startersMay("task-1", () => true), turns.askOwner("task-1") !== undefined, turns.lessonTurn("task-1") !== undefined];
    const after = async (entry: JoinedEntry) => {
      turns.heard(ROOM, entry);
      await settle();
      const open = opens();
      await answers();
      return open;
    };
    expect(await after(line(MINA, "@Pete-Coder lunch?"))).toEqual([false, true, true, true]);
    const tagged = line(MINA, "@Pete-Coder can you help?", { replyToId: guest.id });
    expect(await after(tagged)).toEqual([true, false, false, false]);
    expect(await after(line({ kind: "bot", id: "b1", name: "Wink" }, "@Pete-Coder and you?", { replyToId: tagged.id, requestIds: [tagged.id] }))).toEqual([true, false, false, false]);
  });

  it("counts what no member typed as read by guests while their link is open", async () => {
    const reads = async (start: () => void) => {
      start();
      await settle();
      const read = turns.forGuests("task-1");
      await answers();
      return read;
    };
    const lunch = line(PETER, "@Pete-Coder lunch?");
    const offer = line({ kind: "bot", id: PETE.id, name: PETE.name, owner: ME.id }, "1. Soup\n2. Fish");
    // a member's line, a choice a member pressed, another bot's line, a worker's report, this PC's answer to its bot's question, and a wake, which has no line here
    const all = async () => [
      await reads(() => turns.heard(ROOM, line(MINA, "@Pete-Coder lunch?"))),
      await reads(() => turns.heard(ROOM, line(MINA, "Soup", { replyToId: offer.id, typed: "" }))),
      await reads(() => turns.heard(ROOM, line({ kind: "bot", id: "b1", name: "Wink" }, "@Pete-Coder and you?", { replyToId: lunch.id, requestIds: [lunch.id] }))),
      await reads(() => turns.wake("local-pete", "task-1", lunch.id, () => true)),
      await reads(() => turns.answer(ROOM, PETE.id, lunch.id, "Soup", "card-1")),
      turns.forGuests("task-1"),
    ];
    expect(await all()).toEqual([false, false, false, false, false, false]);
    setJoinedState(ROOM, { ...STATE, version: 2, visitors: { since: 1, here: 0 } });
    expect(await all()).toEqual([false, true, true, true, true, true]);
    expect(prompts).toHaveLength(10);
  });

  it("gets it too from a request it missed, though the rows are not held here", async () => {
    const reply = line(MINA, "@Pete-Coder can you help?", { replyToId: guest.id });
    resetJoined(ROOM);
    setJoinedState(ROOM, { ...STATE, version: 2 });
    turns.missed(ROOM, { entry: reply, bots: [PETE.id], lines: [guest] });
    await settle();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(`${GUEST_QUOTE}\n> @\u200BPete-Coder qorvex\n`);
    expect(prompts[0]).toContain(GUESTS_WROTE);
    expect(prompts[0]).not.toContain("Room lines since your last answer");
    expect(prompts[0]!.match(/qorvex/g)).toHaveLength(1);
    expect(turns.forGuests("task-1")).toBe(true);
  });
});
