import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { lineWakes } from "../../shared/bot-chain.ts";
import { laterUserAnswer, pickedList } from "../../shared/chat-options.ts";
import { answersQuestion } from "../../shared/open-question.ts";
import { roomResponders, type RoomRule } from "../../shared/room-routing.ts";
import { DATA_DIR } from "../config.ts";
import { transcriptText } from "../replies.ts";
import { steerRoomSend } from "../room-steer.ts";
import { Store, type Message } from "../store.ts";
import { lastUserInstruction } from "../task-recovery-flush.ts";
import { removeTestData } from "../testing/test-home.ts";
import { closeAsksDb, configureRoomAsks, holdForOwner, ownerAsks, roomAsks, type HostedGroup } from "./asks.ts";
import { addPerson, closeRoomsDb, createRoom, type RoomAuthor, type RoomEntry } from "./db.ts";
import { screenRow, writeRoomEntry } from "./mirror.ts";
import { hostedSend } from "./send.ts";

const KIM: RoomAuthor = { kind: "person", id: `visitor-${"k".repeat(22)}`, name: "Kim (guest)" };
const RULES: RoomRule[] = [{ kind: "everyone" }, { kind: "mentions" }];

let store: Store;
let group: HostedGroup;
let atlas: { id: string; name: string };
let birch: { id: string; name: string };
let mina: { id: string };
let guestLine: RoomEntry;
let guestRow: Message;

beforeEach(() => {
  closeRoomsDb();
  closeAsksDb();
  removeTestData(DATA_DIR);
  mkdirSync(DATA_DIR, { recursive: true });
  store = new Store(() => ({ instanceId: "fake", model: "m" }));
  [atlas, birch] = ["Atlas", "Birch"].map((name) => store.patchBot(store.createBot().id, { name })!) as unknown as [typeof atlas, typeof birch];
  group = store.createGroup("Menu", [atlas.id, birch.id], false, undefined, undefined, { roomId: createRoom("Menu").id }) as HostedGroup;
  store.patchGroup(group.id, { defaultResponder: { kind: "everyone" } });
  configureRoomAsks({ store, hostName: () => "Edward", instance: vi.fn() as never, dispatch: vi.fn(), stopTurn: vi.fn(async () => {}), endSession: vi.fn(async () => {}), alert: vi.fn() });
  mina = addPerson(group.hosted.roomId, "Mina", []);
  ({ entry: guestLine, message: guestRow } = writeRoomEntry(store, group, { author: KIM, text: "@Atlas can you move the sign?", typed: "" }));
});
afterEach(() => {
  configureRoomAsks(null);
  closeAsksDb();
  closeRoomsDb();
});

describe("a reply to a guest", () => {
  const bots = () => [atlas, birch];

  it("talks to them, whatever the group's answer rule", () => {
    for (const rule of [...RULES, { kind: "member", botId: atlas.id } as const]) {
      for (const quote of [guestRow, screenRow(guestRow), { author: guestLine.author }]) {
        expect(roomResponders("Yes, on Friday", bots(), rule, quote)).toEqual([]);
        expect(roomResponders("@Birch take a look", bots(), rule, quote)).toEqual([birch]);
        expect(roomResponders("@everyone take a look", bots(), rule, quote)).toEqual(bots());
      }
    }
  });

  it("from a teammate asks no bot, and with a tag the one it names", () => {
    const sends = (text: string) => hostedSend(group, { kind: "person", id: mina.id }, text, guestLine.id);
    const plain = sends("Yes, on Friday");
    expect(plain.asks).toEqual([]);
    expect(plain.message.toVisitor).toBe(true);
    const tagged = sends("@Birch take a look");
    expect(tagged.asks.map(({ botId, clean }) => [botId, clean])).toEqual([[birch.id, false]]);
    expect(tagged.message.toVisitor).toBeUndefined();
    expect(roomAsks(group.hosted.roomId, ["held", "queued", "running", "stopping", "done", "failed", "cancelled"])).toHaveLength(1);
  });

  it("shows the bot's owner every word the bot gets before they say yes", () => {
    holdForOwner(hostedSend(group, { kind: "person", id: mina.id }, "@Birch take a look", guestLine.id).asks);
    expect(ownerAsks(group.hosted.roomId).map(({ text }) => text)).toEqual(["@Birch take a look\n“@Atlas can you move the sign?”"]);
  });

  it("answers no bot's question, picks from no list and is no instruction", () => {
    const row = (extra: object) => ({ id: "said", role: "user", kind: "text", at: 10, text: "Yes", author: { kind: "host", id: "host", name: "Edward" }, ...extra }) as Message;
    const list = row({ id: "list", role: "bot", at: 1, text: "Delete it?\n\nA) Yes\nB) No", author: undefined });
    const counts = (said: Message) => [answersQuestion(said), lastUserInstruction([said]) !== null, laterUserAnswer([list, said], "list") !== null, pickedList([list, said], "No", false) === undefined];
    expect(counts(row({}))).toEqual([true, true, true, true]);
    expect(counts(row({ toVisitor: true }))).toEqual([false, false, false, false]);
    // on the screen a guest's own row holds its words
    expect(laterUserAnswer([list, row({ author: KIM })], "list")).toBeNull();
  });

  it("says in a bot's history who it answers, and none of the guest's words", () => {
    const reply = { id: "r1", role: "user", kind: "text", at: 10, text: "Yes, on Friday", replyToId: guestRow.id } as Message;
    expect(transcriptText(reply, new Map([[guestRow.id, guestRow]]), "Edward")).toEqual({ text: "[replying to a guest from outside the team]\nYes, on Friday" });
  });

  it("never joins a running turn: the quote needs one of its own", async () => {
    store.patchGroup(group.id, { busyBotId: atlas.id });
    const steer = vi.fn(async () => true);
    const deps = { store, instanceForBot: () => ({ adapter: { capabilities: { queueing: true }, steer } }) as never, userName: () => "Edward" };
    const now = () => store.group(group.id)!;
    expect(await steerRoomSend(deps, now(), "@Atlas move it", guestRow)).toBeNull();
    expect(await steerRoomSend(deps, now(), "Yes", guestRow)).toBeNull();
    expect(steer).not.toHaveBeenCalled();
    expect(await steerRoomSend(deps, now(), "@Atlas move it")).not.toBeNull();
  });
});

describe("a guest's own line", () => {
  it("wakes no bot, whoever it names or answers", () => {
    const line = { author: KIM, text: "@Atlas @everyone go" };
    expect(lineWakes(line, null, [atlas, birch], [])).toEqual([]);
    expect(lineWakes({ ...line, text: "go" }, { author: { kind: "bot", id: atlas.id } }, [atlas, birch], [])).toEqual([]);
  });

  it("leaves a teammate the list a bot offered, however many guests write after it", () => {
    writeRoomEntry(store, group, { author: { kind: "bot", id: atlas.id, name: "Atlas" }, text: "Which day?\n\nA) Friday\nB) Monday" });
    for (let at = 0; at < 120; at++) writeRoomEntry(store, group, { author: KIM, text: `line ${at}`, typed: "" });
    expect(hostedSend(group, { kind: "person", id: mina.id }, "Friday").asks.map(({ botId }) => botId)).toEqual([atlas.id]);
  });
});
