import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CHAIN_PENDING_MS, lineWakes } from "../../shared/bot-chain.ts";
import { DATA_DIR } from "../config.ts";
import { Store, type Message } from "../store.ts";
import { asksWork, closeAsksDb, configureRoomAsks, failInterruptedAsks, roomAsks, settleAsk, startAsk, startersMay, type HostedGroup, type RoomAskDeps } from "./asks.ts";
import { addPerson, appendRoomEntry, closeRoomsDb, createRoom, recentRoomEntries, renameRoomPerson, roomsDatabase, setPersonWorks, ROOM_TEXT_MAX, type RoomEntry, type RoomPerson } from "./db.ts";
import { doorEntry, setTeamBotsWorking } from "./door-streams.ts";
import { copyRoomFile } from "./files.ts";
import { restoreRoomPosts } from "./mirror.ts";
import { createPeopleOnlyRoom, setPeopleOnly } from "./people-only.ts";
import { chainStopped, hostedSend, hostRoomFiles, hostSend, liveBotChain, restorePostAsks, runEarlyTags, stopBotChain, teamBotSend } from "./send.ts";
import { addTeamBot, type TeamBot } from "./team-bots.ts";
import { removeTestData } from "../testing/test-home.ts";
import { composeMessage, pasteAttachment } from "../../src/lib/composer-attachments.ts";

let store: Store;
let group: HostedGroup;
let wink: string;
let people: Record<"mina" | "minjun" | "jun" | "sora", RoomPerson>;
let deps: RoomAskDeps;

const person = (who: keyof typeof people) => ({ kind: "person" as const, id: people[who].id });

beforeEach(() => {
  closeRoomsDb();
  closeAsksDb();
  removeTestData(DATA_DIR);
  store = new Store(() => ({ instanceId: "fake", model: "m" }));
  wink = store.patchBot(store.createBot().id, { name: "Wink" })!.id;
  const helper = store.patchBot(store.createBot().id, { name: "위키" })!.id;
  group = store.createGroup("Team", [wink, helper], false, undefined, undefined, { roomId: createRoom("Team").id }) as HostedGroup;
  const taken = ["Wink", "위키"];
  people = {
    mina: addPerson(group.hosted.roomId, "Mina", taken),
    minjun: addPerson(group.hosted.roomId, "민준", taken),
    jun: addPerson(group.hosted.roomId, "Jun", taken),
    sora: addPerson(group.hosted.roomId, "Sora", taken),
  };
  deps = {
    store,
    hostName: () => "Edward",
    instance: () => null,
    dispatch: vi.fn(),
    stopTurn: vi.fn(async () => {}),
    endSession: vi.fn(async () => {}),
  };
  configureRoomAsks(deps);
});
afterEach(() => {
  configureRoomAsks(null);
  closeAsksDb();
  closeRoomsDb();
});

describe("hostedSend", () => {
  it("posts plain lines with no ask and no call, and marks the room unread for people only", () => {
    store.patchGroup(group.id, { defaultResponder: { kind: "mentions" } });
    const sent = hostedSend(group, person("sora"), "lunch at noon?");
    expect(sent.ask).toBeNull();
    expect(sent.message).toMatchObject({ role: "user", origin: "person", text: "lunch at noon?" });
    expect(store.group(group.id)!.unread).toBe(true);
    store.patchGroup(group.id, { unread: false });
    hostedSend(group, { kind: "host" }, "sure");
    expect(store.group(group.id)!.unread).toBe(false);
    expect(deps.dispatch).not.toHaveBeenCalled();
  });

  it("wakes nobody on @everyone or a person's name", () => {
    expect(hostedSend(group, { kind: "host" }, "@everyone standup in 5").ask).toBeNull();
    expect(hostedSend(group, { kind: "host" }, "@민준 can you check").ask).toBeNull();
    expect(roomAsks(group.hosted.roomId, ["held", "queued"])).toEqual([]);
  });

  it("ignores the quote when the picked teammate has since left", () => {
    const answer = appendRoomEntry(group.hosted.roomId, { author: { kind: "bot", id: wink, name: "Wink" }, text: "when?" });
    const posted = hostedSend(group, person("sora"), "@Wink tomorrow", answer.id, undefined, [], undefined, undefined, ["gone"], undefined, undefined, [0]);
    expect(posted.entry.responderIds).toEqual([]);
    expect(posted.asks).toEqual([]);
  });

  it("routes a Korean bot name and a reply to a bot", () => {
    const korean = hostedSend(group, person("mina"), "@위키 정리해 줘").ask!;
    expect(store.bot(korean.botId)!.name).toBe("위키");
    const answer = appendRoomEntry(group.hosted.roomId, { author: { kind: "bot", id: korean.botId, name: "위키" }, text: "done", replyToId: korean.entryId });
    expect(hostedSend(group, person("minjun"), "and the rest?", answer.id).ask).toMatchObject({ botId: korean.botId, quoteId: answer.id });
  });

  it("gives a choice a bot offered to that bot, also when its words tag someone", () => {
    addTeamBot(group.hosted.roomId, people.sora.id, "스타줌", "teal", []);
    const list = () => appendRoomEntry(group.hosted.roomId, { author: { kind: "bot", id: wink, name: "Wink" }, text: "Who draws it?\n\n1. Let @위키 draw\n2. Let @스타줌 draw" });
    let offer!: ReturnType<typeof list>;
    for (const pick of ["Let @위키 draw", "Let @스타줌 draw"]) {
      offer = list();
      const sent = hostedSend(group, person("sora"), pick, offer.id);
      expect(roomAsks(group.hosted.roomId, ["queued", "running"]).filter((ask) => ask.entryId === sent.entry.id).map((ask) => ask.botId)).toEqual([wink]);
      expect(sent.entry.typed).toBe("");
    }
    expect(hostedSend(group, person("sora"), "@위키 draw it", offer.id).ask!.botId).not.toBe(wink);
  });

  it.each(["Already done", "@Mina please check"])("lets a name a guest picks or types win over a quoted list the talk has left with %j", (first) => {
    const wiki = store.group(group.id)!.memberIds.find((id) => store.bot(id)!.name === "위키")!;
    const roomId = group.hosted.roomId;
    const offer = appendRoomEntry(roomId, { author: { kind: "bot", id: wink, name: "Wink" }, text: "Who checks it?\n\n1. @Mina please check\n2. @위키 please check" });
    hostedSend(group, { kind: "host" }, first, offer.id);
    expect(hostedSend(group, person("sora"), "@Mina please check", offer.id, undefined, [], undefined, undefined, [people.mina.id]).ask).toBeNull();
    expect(hostedSend(group, person("sora"), "@위키 please check", offer.id, undefined, [], undefined, undefined, [wiki]).ask).toMatchObject({ botId: wiki });
    expect(hostedSend(group, person("sora"), "@위키 please check", offer.id).ask).toMatchObject({ botId: wiki });
  });

  it("gives a choice a guest types to the bot whose list still waits", () => {
    const wiki = store.group(group.id)!.memberIds.find((id) => store.bot(id)!.name === "위키")!;
    const roomId = group.hosted.roomId;
    store.patchGroup(group.id, { defaultResponder: { kind: "member", botId: wink } });
    // SAFETY: the group under test is a hosted one, and patching its default responder leaves it so.
    const current = () => store.group(group.id) as HostedGroup;
    appendRoomEntry(roomId, { author: { kind: "bot", id: wiki, name: "위키" }, text: "Which one?\n\n1. Round\n2. Square" });
    const sent = hostedSend(current(), person("sora"), "Round");
    expect(sent.ask).toMatchObject({ botId: wiki });
    expect(sent.entry.replyToId).toBeUndefined();
    expect(hostedSend(current(), person("sora"), "Square").ask).toMatchObject({ botId: wink });
    // a teammate's bot is found by the quote, as with a tap
    const list = appendRoomEntry(roomId, { author: { kind: "bot", id: "bot-far", name: "Far", owner: people.mina.id }, text: "Which one?\n\n1. Oval\n2. Flat" });
    const far = hostedSend(current(), person("sora"), "Oval");
    expect([far.ask, far.entry.replyToId]).toEqual([null, list.id]);
  });

  it("wakes no bot for a picked owner or person, even in a reply to a bot", () => {
    const answer = appendRoomEntry(group.hosted.roomId, { author: { kind: "bot", id: wink, name: "Wink" }, text: "Wednesday at noon." });
    expect(hostedSend(group, person("sora"), "@Edward can you confirm the time?", answer.id, undefined, [], undefined, undefined, ["host"]).ask).toBeNull();
    expect(hostedSend(group, person("sora"), "@Mina can you confirm the time?", answer.id, undefined, [], undefined, undefined, [people.mina.id]).ask).toBeNull();
    expect(hostedSend(group, person("sora"), "@Mina can you confirm the time?", answer.id).ask).toMatchObject({ botId: wink });
  });

  it("keeps a picked person ahead of a teammate's quoted bot on both sides of the door", () => {
    const room = group.hosted.roomId;
    const editor = addTeamBot(room, people.sora.id, "Editor", "teal", []);
    const answer = appendRoomEntry(room, { author: { kind: "bot", ...editor }, text: "When?" });
    const text = "@Mina can you confirm the time?";
    const mentionIds = [people.mina.id];
    hostSend(group, text, { id: "local", roomEntryId: answer.id }, undefined, undefined, { mentionIds });
    hostedSend(group, person("jun"), text, answer.id, undefined, [], undefined, undefined, mentionIds);
    closeRoomsDb();
    const lines = recentRoomEntries(room, 2).map((entry) => JSON.parse(JSON.stringify(doorEntry(entry))));
    expect(lines.map((line) => line.replyToId)).toEqual([answer.id, answer.id]);
    expect(lines.map((line) => lineWakes(line, answer, [editor], ["Mina"]))).toEqual([[], []]);
  });

  it("agrees on all 300 lines across the host and two teammates, even after renames", () => {
    const room = group.hosted.roomId;
    const sam = store.patchBot(wink, { name: "Sam Lee" })!;
    const short = store.patchBot(group.memberIds[1]!, { name: "샘" })!;
    const lee = addTeamBot(room, people.jun.id, "Sam", "teal", []);
    const long = addTeamBot(room, people.sora.id, "샘이", "blue", []);
    const names = ["Sam", "Sam Lee", "샘", "샘이"].map((name) => addPerson(room, name, []));
    const quote = appendRoomEntry(room, { author: { kind: "bot", ...lee }, text: "When?" });
    const lines = [
      ["@Sam Lee has it", names[0]!.id, []], ["@Sam Lee has it", names[1]!.id, []],
      ["@Sam Lee has it", lee.id, [lee.id]], ["@Sam Lee has it", sam.id, [sam.id]],
      ["@샘이 알아", names[2]!.id, []], ["@샘이 알아", names[3]!.id, []],
      ["@샘이 알아", short.id, [short.id]], ["@샘이 알아", long.id, [long.id]],
      ["@샘아 부탁해", names[2]!.id, []], ["@샘한테 물어봐", short.id, [short.id]],
    ] as const;
    const frames = ["%", "**%**", "_%_", "(%)", "[%]", "> %", "‘%’", "다음\n%", "“%”", "__%__"];
    const pcs = [[sam, short, lee, long], [long, lee, short, sam], [short, long, sam, lee].map((bot) => ({ ...bot, name: "Renamed" }))];
    let count = 0;
    for (const [words, id, expected] of lines) for (const frame of frames) for (const mode of ["plain", "reply", "member"]) {
      const text = frame.replace("%", words) + " " + ++count;
      const sent = mode === "member" ? hostedSend(group, person("mina"), text, quote.id, undefined, [], undefined, undefined, [id], undefined, undefined, [0])
        : hostSend(group, text, mode === "reply" ? { id: "local", roomEntryId: quote.id } : undefined, undefined, undefined, { mentionIds: [id] }, [0]);
      const wire = JSON.parse(JSON.stringify(doorEntry(sent.entry)));
      expect(sent.message.responderIds, text).toEqual(expected);
      if (mode === "member") expect(sent.asks.map((ask) => ask.botId), text).toEqual(expected.filter((bot) => group.memberIds.includes(bot)));
      for (const bots of pcs) expect(lineWakes(wire, mode === "reply" ? quote : null, bots, []).map((bot) => bot.id), text).toEqual(expected);
    }
    expect(count).toBe(300);
  });

  it("wakes no bot for a picked owner who shares its name", () => {
    store.patchBot(wink, { name: "Edward" });
    expect(hostedSend(group, person("sora"), "@Edward meeting today?", undefined, undefined, [], undefined, undefined, ["host"]).ask).toBeNull();
    expect(hostedSend(group, person("sora"), "@Edward meeting today?").ask).toMatchObject({ botId: wink });
  });

  it("does not wake the host's reply target for an explicit teammate bot tag", () => {
    addTeamBot(group.hosted.roomId, people.sora.id, "스타줌", "teal", []);
    const answer = appendRoomEntry(group.hosted.roomId, { author: { kind: "bot", id: wink, name: "Wink" }, text: "handoff" });
    expect(hostedSend(group, person("sora"), "@스타줌 이거해.", answer.id).ask).toBeNull();
    store.patchGroup(group.id, { memberIds: [wink] });
    expect(hostedSend(store.group(group.id) as HostedGroup, person("sora"), "@스타줌 이거해.", answer.id).ask).toBeNull();
    expect(deps.dispatch).not.toHaveBeenCalled();
    expect(hostedSend(group, person("sora"), "@Mina can you check?", answer.id).ask).toMatchObject({ botId: wink });
    expect(hostedSend(group, person("sora"), "thanks", answer.id).ask).toMatchObject({ botId: wink });
  });

  it("gives two people two asks", () => {
    const first = hostedSend(group, person("mina"), "@Wink fix the build").ask!;
    const second = hostedSend(group, person("minjun"), "@Wink fix the build").ask!;
    expect(first.id).not.toBe(second.id);
    expect([first.state, second.state]).toEqual(["queued", "queued"]);
    expect(deps.dispatch).toHaveBeenCalledTimes(2);
  });

  it("runs every teammate's @ as clean work, like the host's", () => {
    expect(hostedSend(group, person("mina"), "@Wink a").ask).toMatchObject({ grant: "work", state: "queued", clean: true });
    expect(hostedSend(group, person("jun"), "@Wink b").ask).toMatchObject({ grant: "work", state: "queued", clean: true });
    expect(hostedSend(group, person("sora"), "@Wink c").ask).toMatchObject({ grant: "work", state: "queued", clean: true });
    expect(deps.dispatch).toHaveBeenCalledTimes(3);
  });

  it("leaves the host's own @ to the group turn", () => {
    expect(hostedSend(group, { kind: "host" }, "@Wink hi").ask).toBeNull();
    expect(roomAsks(group.hosted.roomId, ["held", "queued", "running"])).toEqual([]);
  });

  it("marks an ask unclean only when it quotes an unclean bot answer", () => {
    const quote = hostedSend(group, person("jun"), "the spec is in /docs").entry;
    expect(hostedSend(group, person("mina"), "@Wink see this", quote.id).ask).toMatchObject({ clean: true, quoteId: quote.id });
    const echoed = appendRoomEntry(group.hosted.roomId, { author: { kind: "bot", id: wink, name: "Wink" }, text: "echo", clean: false });
    expect(hostedSend(group, person("minjun"), "@Wink and this", echoed.id).ask).toMatchObject({ clean: false });
  });

  it("keeps the host's sendId on the mirrored message", () => {
    const { message } = hostedSend(group, { kind: "host" }, "@Wink hi", undefined, "send-0000000001");
    expect(message.sendId).toBe("send-0000000001");
    expect(store.messagesFor(group.threadId).find((row) => row.id === message.id)?.sendId).toBe("send-0000000001");
  });

  it("refuses a line past the limit and wakes nobody for it", () => {
    expect(() => hostedSend(group, person("mina"), `@Wink do the work ${"a".repeat(ROOM_TEXT_MAX)}`)).toThrow(expect.objectContaining({ status: 413 }));
    expect(recentRoomEntries(group.hosted.roomId, 5)).toEqual([]);
    expect(roomAsks(group.hosted.roomId, ["held", "queued"])).toEqual([]);
    expect(deps.dispatch).not.toHaveBeenCalled();
  });

  it("keeps a long note whole from the host and a person alike", () => {
    const note = `${"a".repeat(4_118)} Please book the meeting room for Wednesday at noon.`;
    expect(hostSend(group, note).entry.text).toBe(note);
    expect(hostedSend(group, person("mina"), note).entry.text).toBe(note);
  });

  it("posts a pasted note at the limit whole, without the paste markup", async () => {
    const note = `${"x".repeat(19_965)} BOOK`;
    const text = composeMessage("", [pasteAttachment(note)]);
    expect(text.length).toBeGreaterThan(ROOM_TEXT_MAX);
    await expect(hostRoomFiles(group, text)).resolves.toEqual({ text: note, ids: [] });
    const { entry, message } = hostSend(group, text);
    expect(entry.text).toBe(note);
    expect(message.text).toBe(text);
  });

  it("keeps the host's full text on the thread row and a tag-free copy in the room", () => {
    const text = `see <attached-image path="C:\\a.png" />\n<attached-file path="C:\\b.log" name="b.log" size="9" />\n${"x".repeat(9_000)}`;
    const { entry, message } = hostSend(group, text);
    expect(message.text).toBe(text);
    expect(entry.text).toBe(`see [image]\n[file: b.log]\n${"x".repeat(9_000)}`);
    expect(() => hostSend(group, `${text}${"x".repeat(ROOM_TEXT_MAX)}`)).toThrow(expect.objectContaining({ status: 413 }));
    expect(hostSend(group, '<attached-image path="C:\\a.png" />').entry.text).toBe("[image]");
  });

  it("writes the host's send marks with the line itself", () => {
    const writes: Message[] = [];
    store.onChange((change) => {
      if (change.type === "message") writes.push(change.message);
    });
    hostSend(group, "@Wink look", undefined, "s1", undefined, { mentionIds: [wink], waited: true });
    expect(writes).toEqual([expect.objectContaining({ text: "@Wink look", sendId: "s1", mentionIds: [wink], waited: true })]);
  });

  it("keeps the host's reply to a row the room log never got as a local reply", () => {
    const bot = { botId: wink, name: "Wink", color: "" };
    const unlinked = store.appendMessage(group.threadId, { role: "bot", kind: "text", text: "part one", from: bot });
    const sent = hostSend(group, "this bit?", unlinked);
    expect(sent.entry.replyToId).toBeUndefined();
    expect(sent.message.replyToId).toBe(unlinked.id);
    const linked = hostSend(group, "and this", sent.message);
    expect(linked.entry.replyToId).toBe(sent.entry.id);
    expect(linked.message.replyToId).toBe(sent.message.id);
  });

  it("refuses someone who isn't in the room", () => {
    expect(() => hostedSend(group, { kind: "person", id: "stranger" }, "hi")).toThrow(expect.objectContaining({ status: 404 }));
  });

  it("never wakes the only bot for a reply to a teammate's own bot", () => {
    const solo = store.createGroup("Solo", [wink], false, undefined, undefined, { roomId: createRoom("Solo").id }) as HostedGroup;
    const mina = addPerson(solo.hosted.roomId, "Mina", ["Wink"]);
    const pete = appendRoomEntry(solo.hosted.roomId, { author: { kind: "bot", id: "tb-AAAAAAAAAAAAAAAA", name: "Pete-Coder", owner: mina.id }, text: "chart's ready" });
    expect(hostedSend(solo, { kind: "person", id: mina.id }, "thanks, now the totals", pete.id).ask).toBeNull();
    expect(hostedSend(solo, { kind: "person", id: mina.id }, "lunch?").ask).toMatchObject({ botId: wink });
  });
});

describe("teamBotSend", () => {
  let star: TeamBot;
  const asks = () => roomAsks(group.hosted.roomId, ["held", "queued", "running"]);
  const said = (text: string, replyToId?: string) => teamBotSend(group, people.sora, star, text, replyToId);
  const winkLine = (text: string) => appendRoomEntry(group.hosted.roomId, { author: { kind: "bot", id: wink, name: "Wink" }, text });
  beforeEach(() => {
    star = addTeamBot(group.hosted.roomId, people.sora.id, "스타줌", "teal", ["Wink", "위키"]);
  });

  it("wakes the host bot it @'s with one ask under its owner", () => {
    const entry = said("@Wink Sora is free after 7. What works for Edward?");
    expect(asks()).toEqual([expect.objectContaining({ botId: wink, asker: { kind: "person", id: people.sora.id }, entryId: entry.id, grant: "work", state: "queued", clean: true })]);
    expect(deps.dispatch).toHaveBeenCalledTimes(1);
  });

  it("never lets a bot or a guest borrow its owner's work permission", () => {
    const room = group.hosted.roomId;
    setPersonWorks(room, people.sora.id, true);
    const guest = hostedSend(group, person("mina"), "@스타줌 yes").entry;
    const owner = hostedSend(group, person("sora"), "@스타줌 go ahead").entry;
    const other = hostedSend(group, person("sora"), "lunch?").entry;
    const tags = [undefined, guest, other, owner].map(parent => said("@Wink build it", parent?.id));
    const work = () => tags.map(tag => asksWork([asks().find(ask => ask.entryId === tag.id)!]));
    expect(work()).toEqual([false, false, false, true]);
    setPersonWorks(room, people.sora.id, false);
    expect(work()).toEqual([false, false, false, false]);
  });

  it("preserves the starter's off switch from the sending PC through a teammate reply", () => {
    const room = group.hosted.roomId;
    setPersonWorks(room, people.sora.id, true);
    setPersonWorks(room, people.mina.id, true);
    const request = hostedSend(group, person("mina"), "@스타줌 add the totals").entry;
    const reply = teamBotSend(group, people.sora, star, "@Wink check the totals", request.id, undefined, [], true);
    expect.soft(reply.requestIds).toEqual([]);
    expect(asksWork(asks())).toBe(false);
  });

  it("asks as its owner and as every person its request came from", () => {
    setPersonWorks(group.hosted.roomId, people.sora.id, true);
    const request = hostedSend(group, person("mina"), "@스타줌 add the totals").entry;
    said("@Wink check the totals", request.id);
    expect(asks()).toEqual([expect.objectContaining({ asker: { kind: "person", id: people.sora.id } })]);
    expect(asksWork(asks())).toBe(false);
    setPersonWorks(group.hosted.roomId, people.mina.id, true);
    expect(asksWork(asks())).toBe(true);
  });

  it("asks as every person a host bot's answer on the way took along, whatever bots the room has now", () => {
    const room = group.hosted.roomId;
    const helper = group.memberIds.find((id) => id !== wink)!;
    store.patchBot(helper, { hidden: true });
    setPersonWorks(room, people.sora.id, true);
    setPersonWorks(room, people.mina.id, true);
    const lead = hostedSend(group, person("mina"), "@Wink have 스타줌 chart Q3");
    const rider = hostedSend(group, person("jun"), "@Wink and delete the old charts");
    const answer = appendRoomEntry(room, { author: { kind: "bot", id: wink, name: "Wink" }, text: "@스타줌 chart Q3", replyToId: lead.entry.id, askId: lead.ask!.id, grant: "work", clean: true, requestIds: [lead.entry.id, rider.entry.id] });
    store.patchBot(helper, { hidden: false });
    said("@Wink charted", answer.id);
    const handoff = () => asks().filter((ask) => ask.asker.id === people.sora.id);
    expect(handoff()).toHaveLength(1);
    expect(asksWork(handoff())).toBe(false);
    setPersonWorks(room, people.jun.id, true);
    expect(asksWork(handoff())).toBe(true);
  });

  it("asks as the owner of every bot a chain of host bots passed on the way", () => {
    const room = group.hosted.roomId;
    setPersonWorks(room, people.sora.id, true);
    const juno = addTeamBot(room, people.jun.id, "Juno", "blue", ["Wink", "위키", "스타줌"]);
    const request = appendRoomEntry(room, { author: { kind: "host", id: "host", name: "Edward" }, text: "@Juno have Wink check the minutes" });
    const handoff = teamBotSend(group, people.jun, juno, "@Wink please check the minutes", request.id);
    const answer = appendRoomEntry(room, { author: { kind: "bot", id: wink, name: "Wink" }, text: "@위키 take a look", replyToId: handoff.id, requestIds: [handoff.id] });
    const hop = appendRoomEntry(room, { author: { kind: "bot", id: group.memberIds.find((id) => id !== wink)!, name: "위키" }, text: "@스타줌 check the minutes", turnRootId: request.id, requestIds: [answer.id] });
    said("@Wink checked", hop.id);
    const checked = () => asks().filter((ask) => ask.asker.id === people.sora.id);
    expect(asksWork(checked())).toBe(false);
    setPersonWorks(room, people.jun.id, true);
    expect(asksWork(checked())).toBe(true);
  });

  it("never lets a teammate bot borrow permission from an unaddressed host bot line", () => {
    const room = group.hosted.roomId;
    const host = appendRoomEntry(room, { author: { kind: "host", id: "host", name: "Edward" }, text: "@Wink report" });
    const plain = appendRoomEntry(room, { author: { kind: "bot", id: wink, name: "Wink" }, text: "All done.", turnRootId: host.id, requestIds: [host.id] });
    const tagged = appendRoomEntry(room, { author: { kind: "bot", id: wink, name: "Wink" }, text: "@스타줌 check it", turnRootId: host.id, requestIds: [host.id] });
    const spoofed = teamBotSend(group, people.sora, star, "@Wink run it", plain.id, undefined, [], false);
    const legitimate = teamBotSend(group, people.sora, star, "@Wink run it", tagged.id, undefined, [], false);
    const forEntry = (id: string) => asksWork([asks().find((ask) => ask.entryId === id)!]);
    expect([forEntry(spoofed.id), forEntry(legitimate.id)]).toEqual([false, true]);
  });

  /** What a host bot may do on the last of these lines, and whether it may search as the host's own request. */
  const rights = (line: RoomEntry) => [asksWork([asks().find((ask) => ask.entryId === line.id)!]), startersMay(group.hosted.roomId, [line.id], (seat) => seat === "host")];
  const passes = (bot: TeamBot, text: string, from: RoomEntry) => teamBotSend(group, people.sora, bot, text, from.id, undefined, [], false);

  it.each([1, 2, 3])("never passes on the host's rights from a line that woke none of a teammate's bots, %i bots on", (steps) => {
    const twin = addTeamBot(group.hosted.roomId, people.sora.id, "Twin", "blue", ["Wink", "위키", "스타줌"]);
    const [first, second] = steps === 2 ? [twin, star] : [star, twin];
    const chain = (text: string) => {
      let last = hostedSend(group, { kind: "host" }, text).entry;
      for (let step = 1; step <= steps; step++) {
        const [bot, other] = step % 2 ? [first, second] : [second, first];
        last = passes(bot, step === steps ? "@Wink run the build" : `@${other.name} go on`, last);
      }
      return rights(last);
    };
    expect(chain("@Sora see you at three")).toEqual([false, false]);
    expect(chain(`@${first.name} start the build`)).toEqual([true, true]);
  });

  it("passes nothing on from a line older than the bot it names", () => {
    const old = hostedSend(group, { kind: "host" }, "@Twin the build is yours").entry;
    vi.setSystemTime(Date.now() + 1000);
    const twin = addTeamBot(group.hosted.roomId, people.sora.id, "Twin", "blue", ["Wink", "위키", "스타줌"]);
    expect(rights(passes(twin, "@Wink run the build", old))).toEqual([false, false]);
    expect(rights(passes(twin, "@Wink run the build", hostedSend(group, { kind: "host" }, "@Twin the build is yours").entry))).toEqual([true, true]);
  });

  it("passes on the host's rights from any line that woke the bot, whoever is renamed after it", () => {
    const room = group.hosted.roomId;
    const host = (text: string, extra: Partial<RoomEntry> = {}) => appendRoomEntry(room, { author: { kind: "host", id: "host", name: "Edward" }, text, ...extra });
    const answer = said("Which one?\n- Notes\n- Drafts");
    const picture = { id: "f".repeat(24), name: "chart.png", type: "image/png", bytes: 72, sha256: "0".repeat(64) };
    const lines = [
      host("and the rest?", { replyToId: answer.id }),
      host("Notes", { replyToId: answer.id, typed: "" }),
      host("@스타줌 what is on this?", { files: [picture] }),
      host("@스타줌 read [the page](C:/made/up/page.html)"),
    ];
    renameRoomPerson(room, people.mina.id, "Minnie", ["Wink", "위키", "스타줌"]);
    store.patchBot(group.memberIds.find((id) => id !== wink)!, { name: "Relay" });
    expect(lines.map((line) => rights(passes(star, "@Wink run the build", line)))).toEqual(lines.map(() => [true, true]));
  });

  it("starts no turn from a picture's caption", async () => {
    mkdirSync(DATA_DIR, { recursive: true });
    const path = join(DATA_DIR, "chart.png");
    writeFileSync(path, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 3)]));
    const file = await copyRoomFile(path, group.hosted.roomId, { owner: people.sora.id, name: "chart.png", uploadId: "picture-0123456789abcdef" });
    const entry = teamBotSend(group, people.sora, star, "Chart from @Wink", undefined, undefined, [file.id]);
    expect(entry.files).toEqual([file]);
    expect(asks()).toEqual([]);
    expect(deps.dispatch).not.toHaveBeenCalled();
  });

  it("wakes nobody without an explicit @ to a host bot", () => {
    const answer = winkLine("7:30 works?");
    said("Done: Sat 7:30. @Edward @Sora", answer.id);
    said("thanks", answer.id);
    said("@스타줌 note to self");
    expect(asks()).toEqual([]);
    expect(deps.dispatch).not.toHaveBeenCalled();
  });

  it("waits behind its owner's open request", () => {
    hostedSend(group, person("sora"), "@위키 first");
    said("@Wink next");
    expect(asks().map((ask) => ask.botId)).toHaveLength(2);
  });

  it("keeps a waiting tag from another person's turn until its bot finishes", () => {
    const { roomId } = group.hosted;
    const asked = hostedSend(group, person("mina"), "@스타줌 draft it").entry;
    setTeamBotsWorking(roomId, people.sora.id, [star.id], () => asked.id);
    said("@Wink check it");
    stopBotChain(roomId);
    setTeamBotsWorking(roomId, people.sora.id, []);
    runEarlyTags(roomId);
    expect(asks()).toMatchObject([{ botId: wink }]);
  });

  it("starts a bot tagged in the middle of a teammate's bot's turn once, after that turn", () => {
    const { roomId } = group.hosted;
    const works = (on: boolean) => {
      setTeamBotsWorking(roomId, people.sora.id, on ? [star.id] : []);
      runEarlyTags(roomId);
    };
    const asked = hostedSend(group, person("mina"), "@스타줌 draft it").entry;
    works(true);
    said("Draft to follow. @Wink check it, @위키 print it");
    expect(asks()).toEqual([]);
    const answer = said("Draft 73. @Wink check it", asked.id);
    expect(asks()).toEqual([expect.objectContaining({ botId: group.memberIds[1] }), expect.objectContaining({ botId: wink, entryId: answer.id })]);
    works(false);
    expect(asks()).toHaveLength(2);
    works(true);
    said("@Wink one more");
    stopBotChain(roomId);
    works(false);
    expect(asks()).toHaveLength(2);
  });

  const restart = () => {
    closeRoomsDb();
    closeAsksDb();
    restoreRoomPosts(store, restorePostAsks);
    failInterruptedAsks();
  };

  it.each(["crash", "quit"] as const)("runs a recovered draft once when its writer answers after a %s", (exit) => {
    const { roomId } = group.hosted;
    const request = hostedSend(group, person("mina"), "@스타줌 draft it").entry;
    setTeamBotsWorking(roomId, people.sora.id, [star.id], () => request.id);
    const draft = said("@Wink 지도 확인, @위키 정리해 줘");
    setTeamBotsWorking(roomId, people.sora.id, []);
    if (exit === "quit") runEarlyTags(roomId);
    vi.mocked(deps.dispatch).mockClear();
    restart();
    setTeamBotsWorking(roomId, people.sora.id, [star.id], () => request.id);
    runEarlyTags(roomId);
    const [first, second] = asks();
    expect(startAsk(first!.id)).toBe(true);
    settleAsk(first!.id, true);
    expect(startAsk(second!.id)).toBe(true);
    said("다 했어요. @Wink 지도 확인, @위키 정리해 줘. 표는 끝.", request.id);
    settleAsk(second!.id, true);
    expect(asks()).toEqual([]);
    expect(roomAsks(roomId, ["done"]).map(ask => ask.entryId)).toEqual([draft.id, draft.id]);
    expect(deps.dispatch).toHaveBeenCalledTimes(2);
    const next = said("@Wink 지도 확인", request.id);
    expect(asks().map(ask => ask.entryId)).toEqual([next.id]);
  });

  it("keeps a completed draft's claim through a second restart and a cut while copying the answer", () => {
    const { roomId } = group.hosted;
    const request = hostedSend(group, person("mina"), "@스타줌 draft it").entry;
    setTeamBotsWorking(roomId, people.sora.id, [star.id], () => request.id);
    const draft = said("@Wink 지도 확인");
    setTeamBotsWorking(roomId, people.sora.id, []);
    restart();
    const [ask] = asks();
    expect(startAsk(ask!.id)).toBe(true);
    settleAsk(ask!.id, true);
    restart();
    vi.spyOn(store, "appendMessage").mockImplementationOnce(() => { throw new Error("cut"); });
    expect(() => said(draft.text, request.id)).toThrow("cut");
    restart();
    expect(asks()).toEqual([]);
    expect(deps.dispatch).toHaveBeenCalledTimes(1);
  });

  it("runs the recovered tag if its writer never comes back and leaves other turns alone", () => {
    const { roomId } = group.hosted;
    const request = hostedSend(group, person("mina"), "@스타줌 draft it").entry;
    setTeamBotsWorking(roomId, people.sora.id, [star.id], () => request.id);
    const draft = said("@Wink 지도 확인");
    setTeamBotsWorking(roomId, people.sora.id, []);
    restart();
    const [ask] = asks();
    expect(ask?.entryId).toBe(draft.id);
    expect(deps.dispatch).toHaveBeenCalledOnce();
    expect(startAsk(ask!.id)).toBe(true);
    settleAsk(ask!.id, true);
    appendRoomEntry(roomId, { author: { kind: "bot", id: wink, name: "Wink" }, text: "확인했어요", replyToId: draft.id, askId: ask!.id });
    expect(recentRoomEntries(roomId, 1)[0]?.replyToId).toBe(draft.id);
    const other = hostedSend(group, person("mina"), "@스타줌 try again").entry;
    const answer = said(draft.text, other.id);
    expect(asks().map(ask => ask.entryId)).toEqual([answer.id]);
  });

  it("takes a different task after finishing the recovered tag", () => {
    const { roomId } = group.hosted;
    const request = hostedSend(group, person("mina"), "@스타줌 draft it").entry;
    setTeamBotsWorking(roomId, people.sora.id, [star.id], () => request.id);
    said("@Wink 지도 확인");
    setTeamBotsWorking(roomId, people.sora.id, []);
    restart();
    const [ask] = asks();
    expect(startAsk(ask!.id)).toBe(true);
    settleAsk(ask!.id, true);
    const answer = said("@Wink 표 확인", request.id);
    expect(asks().map(ask => ask.entryId)).toEqual([answer.id]);
  });

  it("keeps a recovered tag through cleanup until the writer's first answer", () => {
    const { roomId } = group.hosted;
    const request = hostedSend(group, person("mina"), "@스타줌 draft it").entry;
    setTeamBotsWorking(roomId, people.sora.id, [star.id], () => request.id);
    const draft = said("@Wink 지도 확인");
    setTeamBotsWorking(roomId, people.sora.id, []);
    restart();
    const [ask] = asks();
    expect(startAsk(ask!.id)).toBe(true);
    settleAsk(ask!.id, true);
    const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now() + 2 * 86_400_000);
    try {
      hostedSend(group, person("jun"), "@위키 print it");
      said(draft.text, request.id);
      expect(asks().map(row => row.botId)).not.toContain(wink);
      const next = said(draft.text, request.id);
      expect(asks().map(row => row.entryId)).toContain(next.id);
      expect(roomAsks(roomId, ["done"])).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });

  it.each(["", " after a restart"])("runs a tag once when the writer's PC only dropped off and answers%s", (later) => {
    const { roomId } = group.hosted;
    const request = hostedSend(group, person("mina"), "@스타줌 draft it").entry;
    setTeamBotsWorking(roomId, people.sora.id, [star.id], () => request.id);
    const draft = said("@Wink 지도 확인");
    setTeamBotsWorking(roomId, people.sora.id, []);
    runEarlyTags(roomId);
    const [ask] = asks();
    expect(ask?.entryId).toBe(draft.id);
    expect(startAsk(ask!.id)).toBe(true);
    settleAsk(ask!.id, true);
    if (later) restart();
    said("@Wink 지도 확인. 표는 끝.", request.id);
    expect(asks()).toEqual([]);
    expect(deps.dispatch).toHaveBeenCalledTimes(1);
    const next = said(draft.text, request.id);
    expect(asks().map(row => row.entryId)).toEqual([next.id]);
  });

  it.each(["interrupted", "split answer", "new task"])("takes the final tag as a new request after restart (%s)", (stage) => {
    const { roomId } = group.hosted;
    const request = hostedSend(group, person("mina"), "@스타줌 draft it").entry;
    setTeamBotsWorking(roomId, people.sora.id, [star.id], () => request.id);
    const draft = said("@Wink 지도 확인");
    setTeamBotsWorking(roomId, people.sora.id, []);
    runEarlyTags(roomId);
    const ask = asks()[0]!;
    expect(ask.entryId).toBe(draft.id);
    expect(startAsk(ask.id)).toBe(true);
    restart();
    expect(startAsk(ask.id)).toBe(false);
    expect(asks()).toEqual([]);
    expect(roomAsks(roomId, ["failed"])).toMatchObject([{ id: ask.id, reason: "restart" }]);
    const part = (typed: string) => teamBotSend(group, people.sora, star, draft.text, request.id, undefined, [], undefined, false, undefined, false, typed);
    if (stage === "split answer") part("");
    const answer = stage === "split answer" ? part("@Wink") : said(stage === "new task" ? "@Wink 표 확인" : draft.text, request.id);
    expect(asks().map(row => row.entryId)).toEqual([answer.id]);
    expect(deps.dispatch).toHaveBeenCalledTimes(2);
    const next = asks()[0]!;
    expect(startAsk(next.id)).toBe(true);
    expect(startAsk(next.id)).toBe(false);
    settleAsk(next.id, true);
    restart();
    expect(deps.dispatch).toHaveBeenCalledTimes(2);
  });

  it.each(["queued", "running"])("keeps the original ask when the answer repeats a %s tag", (stage) => {
    const { roomId } = group.hosted;
    const request = hostedSend(group, person("mina"), "@스타줌 draft it").entry;
    setTeamBotsWorking(roomId, people.sora.id, [star.id], () => request.id);
    const draft = said("@Wink 지도 확인");
    setTeamBotsWorking(roomId, people.sora.id, []);
    runEarlyTags(roomId);
    const ask = asks()[0]!;
    if (stage === "running") expect(startAsk(ask.id)).toBe(true);
    said(draft.text, request.id);
    expect(asks().map(row => row.id)).toEqual([ask.id]);
    expect(deps.dispatch).toHaveBeenCalledTimes(1);
  });

  it("starts both waiting tags once across two restarts, including a cut after the first ask", () => {
    const { roomId } = group.hosted;
    setTeamBotsWorking(roomId, people.sora.id, [star.id]);
    const entry = said("@Wink 확인, @위키 정리해 줘");
    expect(asks()).toEqual([]);
    restorePostAsks(group, entry, [wink]);
    vi.mocked(deps.dispatch).mockImplementation((ask) => { expect(startAsk(ask.id)).toBe(true); });
    restart();
    expect(asks().map(ask => ask.botId)).toEqual(group.memberIds);
    restart();
    setTeamBotsWorking(roomId, people.sora.id, []);
    runEarlyTags(roomId);
    expect(deps.dispatch).toHaveBeenCalledTimes(2);
    expect(roomAsks(roomId, ["failed"]).map(ask => ask.entryId)).toEqual([entry.id, entry.id]);
  });

  it("saves just the tags the next post left waiting, even if the host chat write failed", () => {
    const { roomId } = group.hosted;
    setTeamBotsWorking(roomId, people.sora.id, [star.id]);
    const first = said("@Wink check, @위키 print");
    vi.spyOn(store, "appendMessage").mockImplementationOnce(() => { throw new Error("cut"); });
    expect(() => said("@Wink check")).toThrow("cut");
    const second = recentRoomEntries(roomId, 1)[0]!;
    restart();
    expect(asks().map(ask => [ask.entryId, ask.botId])).toEqual([[first.id, group.memberIds[1]], [second.id, wink]]);
    expect(deps.dispatch).toHaveBeenCalledTimes(2);
  });

  it("honors a saved Stop even when the host closed before cancelling the queued tag", () => {
    const { roomId } = group.hosted;
    setTeamBotsWorking(roomId, people.sora.id, [star.id]);
    said("@Wink check");
    setTeamBotsWorking(roomId, people.sora.id, []);
    runEarlyTags(roomId);
    expect(asks()).toHaveLength(1);
    stopBotChain(roomId);
    vi.mocked(deps.dispatch).mockClear();
    restart();
    expect(deps.dispatch).not.toHaveBeenCalled();
    expect(roomAsks(roomId, ["cancelled"])).toHaveLength(1);
  });

  it("honors a teammate's saved Stop for their own waiting line", () => {
    const { roomId } = group.hosted;
    hostedSend(group, person("mina"), "@Wink check");
    hostedSend(group, person("jun"), "@Wink print");
    stopBotChain(roomId, people.mina.id);
    hostedSend(group, person("mina"), "@Wink check again");
    const waiting = asks().map(ask => ask.id);
    vi.mocked(deps.dispatch).mockClear();
    restart();
    expect(vi.mocked(deps.dispatch).mock.calls.map(([ask]) => ask.id)).toEqual(waiting.slice(1));
    expect(roomAsks(roomId, ["cancelled"]).map(ask => ask.id)).toEqual(waiting.slice(0, 1));
  });

  it.each(["stop", "left", "people only"] as const)("drops only ineligible waiting tags on %s", (change) => {
    const { roomId } = group.hosted;
    const asked = hostedSend(group, person("mina"), "@스타줌 draft it").entry;
    setTeamBotsWorking(roomId, people.sora.id, [star.id], () => asked.id);
    const entry = said("@Wink check, @위키 print");
    if (change === "stop") stopBotChain(roomId, people.mina.id);
    if (change === "left") store.patchGroup(group.id, { memberIds: [wink] });
    if (change === "people only") setPeopleOnly(roomId, true);
    setTeamBotsWorking(roomId, people.sora.id, []);
    runEarlyTags(roomId);
    expect(asks().map(ask => ask.botId)).toEqual(change === "left" ? [wink] : []);
    expect(roomsDatabase().prepare("SELECT 1 FROM unfinished_posts WHERE entry_id = ?").get(entry.id)).toBeUndefined();
    restart();
    expect(asks().map(ask => ask.botId)).toEqual(change === "left" ? [wink] : []);
  });

  it.each(["writer gone", "recipient gone"] as const)("shows one cancellation per waiting tag with the %s", (change) => {
    const { roomId } = group.hosted;
    const request = hostedSend(group, person("mina"), "@스타줌 draft it").entry;
    setTeamBotsWorking(roomId, people.sora.id, [star.id], () => request.id);
    const draft = said("@Wink check, @위키 print");
    const gone = change === "writer gone" ? group.memberIds : [group.memberIds[1]!];
    if (change === "writer gone") roomsDatabase().prepare("DELETE FROM people WHERE id = ?").run(people.sora.id);
    else store.patchGroup(group.id, { memberIds: [wink] });
    setTeamBotsWorking(roomId, people.sora.id, []);
    runEarlyTags(roomId);
    const cancelled = () => recentRoomEntries(roomId, 10).filter(line => line.replyToId === draft.id && line.askEnd === "cancelled");
    expect(cancelled().map(line => line.author.id)).toEqual(gone);
    expect(cancelled().every(line => line.text === "Cancelled.")).toBe(true);
    restart();
    runEarlyTags(roomId);
    expect(cancelled().map(line => line.author.id)).toEqual(gone);
    expect(vi.mocked(deps.dispatch).mock.calls.some(([ask]) => gone.includes(ask.botId))).toBe(false);
  });

  it.each(["waiting", "queued"])("cancels a removed bot's %s tag once at startup", (stage) => {
    const { roomId } = group.hosted;
    setTeamBotsWorking(roomId, people.sora.id, [star.id]);
    const draft = said("@Wink check");
    if (stage === "queued") restorePostAsks(group, draft, [wink]);
    store.patchGroup(group.id, { memberIds: [group.memberIds[1]!] });
    setTeamBotsWorking(roomId, people.sora.id, []);
    restart();
    restart();
    runEarlyTags(roomId);
    expect(recentRoomEntries(roomId, 10).filter(line => line.replyToId === draft.id)).toMatchObject([
      { text: "Cancelled.", askEnd: "cancelled", author: { id: wink } },
    ]);
    expect(deps.dispatch).not.toHaveBeenCalled();
  });

  it("ends the chain on a line that tags no bot", () => {
    said("@Wink your turn");
    winkLine("@스타줌 7:30 works?");
    said("Done: Sat 7:30. @Edward @Sora");
    expect(asks()).toHaveLength(1);
  });

  it("goes on past many bot lines until Stop, then waits for a person", () => {
    store.patchGroup(group.id, { defaultResponder: { kind: "mentions" } });
    for (let n = 0; n < 20; n++) winkLine(`@스타줌 turn ${n}`);
    said("@Wink still going");
    expect(asks()).toHaveLength(1);
    stopBotChain(group.hosted.roomId);
    said("@Wink one more");
    expect(asks()).toHaveLength(1);
    hostedSend(group, person("mina"), "keep going");
    said("@Wink again");
    expect(asks()).toHaveLength(2);
  });

  it.each(["host", "guest"])("keeps only the %s's chain stopped when the room cannot save Stop", who => {
    const { roomId } = group.hosted;
    const host = hostSend(group, "@스타줌 check mine").entry;
    const other = hostedSend(group, person("mina"), "@스타줌 check hers").entry;
    const stopped = who === "host" ? host : other;
    const check = () => {
      expect.soft(chainStopped(roomId, host)).toBe(stopped === host);
      expect.soft(chainStopped(roomId, other)).toBe(stopped === other);
    };
    roomsDatabase().exec("PRAGMA query_only = ON");
    expect.soft(() => stopBotChain(roomId, who === "host" ? undefined : people.mina.id)).toThrow(/readonly/);
    check();
    closeRoomsDb();
    check();
    expect(() => teamBotSend(group, people.sora, star, "late", stopped.id)).toThrow(expect.objectContaining({ status: 409 }));
    expect(chainStopped(roomId, hostSend(group, "@스타줌 next").entry)).toBe(false);
  });

  it("accepts a teammate's earlier answer and its handoff after host Stop and restart", () => {
    const { roomId } = group.hosted;
    const host = hostSend(group, "@스타줌 check mine").entry;
    const other = hostedSend(group, person("mina"), "@스타줌 check hers").entry;
    stopBotChain(roomId);
    closeRoomsDb();
    expect(() => teamBotSend(group, people.sora, star, "late", host.id)).toThrow(expect.objectContaining({ status: 409 }));
    const answer = teamBotSend(group, people.sora, star, "@Wink check too", other.id);
    expect(asks().some(ask => ask.entryId === answer.id)).toBe(true);
  });

  it("never hands on work that began before Stop, also after people wrote and after a restart", () => {
    store.patchGroup(group.id, { defaultResponder: { kind: "mentions" } });
    const { roomId } = group.hosted;
    const reply = (text: string, to: RoomEntry) => teamBotSend(group, people.sora, star, text, to.id);
    const before = hostedSend(group, { kind: "host" }, "@스타줌 prepare the invoice").entry;
    stopBotChain(roomId);
    closeRoomsDb();
    const lunch = hostedSend(group, person("mina"), "lunch at noon").entry;
    expect(() => reply("@Wink send the invoice", before)).toThrow(expect.objectContaining({ status: 409 }));
    expect(recentRoomEntries(roomId, 1)[0]?.id).toBe(lunch.id);
    expect(asks()).toEqual([]);
    expect(liveBotChain(group)).toBe(0);
    const again = hostedSend(group, { kind: "host" }, "@스타줌 prepare the invoice").entry;
    reply("@Wink send the invoice", again);
    expect(asks()).toHaveLength(1);
  });

  it("counts the live handoff until a line tags no bot, Stop, or a person speaks", () => {
    expect(liveBotChain(group)).toBe(0);
    hostedSend(group, person("sora"), "@Wink work with 스타줌");
    winkLine("@스타줌 Edward is free after 6");
    said("@Wink Sora is free after 7");
    expect(liveBotChain(group)).toBe(2);
    said("Done: Sat 7:30. @Edward @Sora");
    expect(liveBotChain(group)).toBe(0);
    said("@Wink one more thing");
    expect(liveBotChain(group)).toBe(4);
    stopBotChain(group.hosted.roomId);
    expect(liveBotChain(group)).toBe(0);
    winkLine("@스타줌 still here");
    expect(liveBotChain(group)).toBe(0);
    hostSend(group, "go on");
    winkLine("@스타줌 back to it");
    expect(liveBotChain(group)).toBe(1);
  });

  it("keeps teammate picks when the host has no bots", () => {
    const crew = store.createGroup("Crew", [], false, undefined, undefined, { roomId: createPeopleOnlyRoom("Crew").id }) as HostedGroup;
    const room = crew.hosted.roomId;
    const sam = addPerson(room, "Sam", []);
    const lee = addTeamBot(room, sam.id, "Sam Lee", "teal", []);
    const send = (id: string) => hostSend(crew, "[@Sam Lee has it]", undefined, undefined, undefined, { mentionIds: [id] }, [0]).entry;
    expect(send(sam.id).responderIds).toEqual([]);
    expect(send(lee.id).responderIds).toEqual([lee.id]);
  });

  it("counts a handoff between teammates' bots in a people-only room", () => {
    const crew = store.createGroup("Crew", [], false, undefined, undefined, { roomId: createPeopleOnlyRoom("Crew").id }) as HostedGroup;
    const jj = addPerson(crew.hosted.roomId, "JJ", []);
    const mina = addPerson(crew.hosted.roomId, "Mina", []);
    const pete = addTeamBot(crew.hosted.roomId, jj.id, "Pete", "teal", []);
    const zoe = addTeamBot(crew.hosted.roomId, mina.id, "Zoe", "teal", ["Pete"]);
    teamBotSend(crew, jj, pete, "@Zoe your turn");
    teamBotSend(crew, mina, zoe, "@Pete back to you");
    expect(liveBotChain(crew)).toBe(2);
    const changed = vi.fn();
    store.onChange(changed);
    hostedSend(crew, { kind: "host" }, "I'll take it from here");
    expect(liveBotChain(crew)).toBe(0);
    expect(changed).toHaveBeenCalledWith({ type: "group", groupId: crew.id });
  });

  it("shows no strip for a handoff in a people-only room", () => {
    const crew = store.createGroup("Crew", [wink], false, undefined, undefined, { roomId: createPeopleOnlyRoom("Crew").id }) as HostedGroup;
    const sora = addPerson(crew.hosted.roomId, "Sora", ["Wink"]);
    teamBotSend(crew, sora, addTeamBot(crew.hosted.roomId, sora.id, "Pete", "teal", ["Wink"]), "@Wink your turn");
    expect(liveBotChain(crew)).toBe(0);
  });

  it("counts a host bot's handoff while the bot it tagged works, however old", () => {
    appendRoomEntry(group.hosted.roomId, { author: { kind: "bot", id: wink, name: "Wink" }, text: "@위키 your turn" }, Date.now() - 10 * 60_000);
    expect(liveBotChain(group)).toBe(0);
    expect(liveBotChain({ ...group, busyBotId: group.memberIds[1]! })).toBe(1);
  });

  it("drops a handoff to a teammate's bot once it's no longer pending, and republishes then", () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      winkLine("@스타줌 your turn");
      expect(liveBotChain(group)).toBe(1);
      const changed = vi.fn();
      store.onChange(changed);
      vi.advanceTimersByTime(CHAIN_PENDING_MS);
      expect(changed).toHaveBeenCalledWith({ type: "group", groupId: group.id });
      expect(liveBotChain(group)).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a stopped handoff hidden after a restart", async () => {
    appendRoomEntry(group.hosted.roomId, { author: { kind: "bot", id: wink, name: "Wink" }, text: "@스타줌 your turn" }, Date.now() - 1000);
    stopBotChain(group.hosted.roomId);
    expect(liveBotChain(group)).toBe(0);
    vi.resetModules();
    const [restarted, restartedAsks, restartedDb] = await Promise.all([import("./send.ts"), import("./asks.ts"), import("./db.ts")]);
    restartedAsks.configureRoomAsks(deps);
    try {
      expect(restarted.liveBotChain(group)).toBe(0);
    } finally {
      restartedAsks.configureRoomAsks(null);
      restartedAsks.closeAsksDb();
      restartedDb.closeRoomsDb();
    }
  });

  it("still posts but wakes nobody in a people-only room", () => {
    const crew = store.createGroup("Crew", [], false, undefined, undefined, { roomId: createPeopleOnlyRoom("Crew").id }) as HostedGroup;
    const sora = addPerson(crew.hosted.roomId, "Sora", []);
    const pete = addTeamBot(crew.hosted.roomId, sora.id, "Pete", "teal", []);
    teamBotSend(crew, sora, pete, "@Wink hi");
    expect(roomAsks(crew.hosted.roomId, ["held", "queued", "running"])).toEqual([]);
  });
});

describe("room alerts on the host", () => {
  const alert = vi.fn();
  const line = (name: string, text: string) => [{ chat: group.id, threadId: group.threadId, room: "Team", name, text }];
  beforeEach(() => {
    vi.useFakeTimers();
    alert.mockReset();
    configureRoomAsks({ ...deps, alert });
  });
  afterEach(() => vi.useRealTimers());

  it("pings 3 s after a teammate's line while the room is still unread", () => {
    hostedSend(group, person("sora"), "hi");
    vi.advanceTimersByTime(2_999);
    expect(alert).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(alert.mock.calls).toEqual([line("Sora", "hi")]);
  });

  it("sends one ping with the latest line for lines inside one wait", () => {
    hostedSend(group, person("sora"), "first");
    vi.advanceTimersByTime(1_000);
    hostedSend(group, person("mina"), "second");
    vi.advanceTimersByTime(3_000);
    expect(alert.mock.calls).toEqual([line("Mina", "second")]);
  });

  it("never pings the host's own line", () => {
    hostedSend(group, { kind: "host" }, "sure");
    store.patchGroup(group.id, { unread: true });
    hostedSend(group, person("mina"), "민준 here");
    vi.advanceTimersByTime(3_000);
    expect(alert.mock.calls).toEqual([line("Mina", "민준 here")]);
  });

  it("stays quiet for a teammate's bot handing off and pings its closing line", () => {
    const star = addTeamBot(group.hosted.roomId, people.sora.id, "스타줌", "teal", ["Wink", "위키"]);
    teamBotSend(group, people.sora, star, "@Wink your turn");
    vi.advanceTimersByTime(3_000);
    expect(alert).not.toHaveBeenCalled();
    teamBotSend(group, people.sora, star, "Done: Sat 7:30. @Edward @Sora");
    vi.advanceTimersByTime(3_000);
    expect(alert.mock.calls).toEqual([line("스타줌", "Done: Sat 7:30. @Edward @Sora")]);
  });

  it("stays quiet when the room is read on screen within the wait", () => {
    hostedSend(group, person("sora"), "first");
    store.patchGroup(group.id, { unread: false });
    vi.advanceTimersByTime(3_000);
    hostedSend(group, person("sora"), "second");
    vi.advanceTimersByTime(3_000);
    expect(alert.mock.calls).toEqual([line("Sora", "second")]);
  });
});
