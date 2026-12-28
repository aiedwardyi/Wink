import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import { Store } from "../store.ts";
import { removeTestData } from "../testing/test-home.ts";
import { closeAsksDb, configureRoomAsks, type HostedGroup } from "./asks.ts";
import { addPerson, appendRoomEntry, closeRoomsDb, createRoom, recentRoomEntries, type RoomPerson } from "./db.ts";
import * as log from "./db.ts";
import { setTeamBotsWorking } from "./door-streams.ts";
import { endTeamBotRequests } from "./missed.ts";
import { addTeamBot, type TeamBot } from "./team-bots.ts";

let store: Store;
let group: HostedGroup;
let helper: TeamBot;
let mina: RoomPerson;
let jun: RoomPerson;

beforeEach(() => {
  closeRoomsDb();
  closeAsksDb();
  removeTestData(DATA_DIR);
  store = new Store(() => ({ instanceId: "fake", model: "m" }));
  const wink = store.patchBot(store.createBot().id, { name: "Wink" })!.id;
  const wiki = store.patchBot(store.createBot().id, { name: "위키" })!.id;
  group = store.createGroup("Team", [wink, wiki], false, undefined, undefined, { roomId: createRoom("Team").id }) as HostedGroup;
  mina = addPerson(group.hosted.roomId, "Mina", ["Wink", "위키"]);
  jun = addPerson(group.hosted.roomId, "Jun", ["Wink", "위키"]);
  helper = addTeamBot(group.hosted.roomId, mina.id, "Helper", "teal", ["Wink"]);
  configureRoomAsks({
    store,
    hostName: () => "Edward",
    instance: () => null,
    dispatch: vi.fn(),
    stopTurn: vi.fn(async () => {}),
    endSession: vi.fn(async () => {}),
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  configureRoomAsks(null);
  closeAsksDb();
  closeRoomsDb();
});

const endLines = () => recentRoomEntries(group.hosted.roomId, 1000).filter((entry) => entry.askEnd === "failed");

describe("endTeamBotRequests", () => {
  it("ends the running request first, skips the answered one, and ends the waiting ones in order", () => {
    const roomId = group.hosted.roomId;
    const running = appendRoomEntry(roomId, { author: { kind: "person", id: jun.id, name: "Jun" }, text: "@Helper running one" });
    setTeamBotsWorking(roomId, mina.id, [helper.id], () => running.id);
    const answered = appendRoomEntry(roomId, { author: { kind: "person", id: jun.id, name: "Jun" }, text: "@Helper answered one" });
    appendRoomEntry(roomId, { author: { kind: "bot", id: helper.id, name: "Helper", owner: mina.id }, text: "done", replyToId: answered.id });
    const waiting = appendRoomEntry(roomId, { author: { kind: "person", id: jun.id, name: "Jun" }, text: "@Helper waiting one" });
    endTeamBotRequests(group, helper.id);
    expect(endLines().map((entry) => [entry.replyToId, entry.author.id, entry.askEnd])).toEqual([
      [running.id, helper.id, "failed"],
      [waiting.id, helper.id, "failed"],
    ]);
  });

  it("reads each answer once while ending outstanding requests in order", () => {
    const room = group.hosted.roomId;
    const call = (text: string) => appendRoomEntry(room, { author: { kind: "person", id: jun.id, name: "Jun" }, text });
    const running = call("@Helper running");
    setTeamBotsWorking(room, mina.id, [helper.id], () => running.id);
    const waiting = [call("@Helper 하나"), call("@Helper 둘")];
    const done = call("@Helper done");
    const ended = call("@Helper failed");
    const author = { kind: "bot" as const, id: helper.id, name: helper.name, owner: mina.id };
    appendRoomEntry(room, { author, text: "done", turnRootId: done.id });
    appendRoomEntry(room, { author, text: "failed", replyToId: ended.id, askEnd: "failed" });
    const other = addTeamBot(room, mina.id, "Lake", "blue", ["Wink", "Helper"]);
    call("@Lake skip");
    const tag = appendRoomEntry(room, { author: { kind: "bot", id: other.id, name: other.name, owner: mina.id }, text: "@Helper one more", turnRootId: done.id });
    const replies = vi.spyOn(log, "roomBotReplies");
    const entries = vi.spyOn(log, "roomBotEntries");
    endTeamBotRequests(group, helper.id);
    expect(endLines().filter(line => line.replyToId !== ended.id).map(line => line.replyToId)).toEqual([running, ...waiting, tag].map(line => line.id));
    expect(endLines().filter(line => line.replyToId === ended.id)).toHaveLength(1);
    const reads = [...replies.mock.calls, ...entries.mock.calls].filter(([, id]) => id === helper.id);
    expect(reads).toHaveLength(1);
  });
});
