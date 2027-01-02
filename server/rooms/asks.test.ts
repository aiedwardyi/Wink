import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import { _resetSteerQueue, drainSteeredMessages, queueRoomParticipation } from "../steer-queue.ts";
import { Store } from "../store.ts";
import {
  admitAsk, answerHeld, askAllowsRequest, askById, askRiders, closeAsksDb, configureRoomAsks, createAsk, endAsk, failInterruptedAsks, hostedTurnRefused,
  finishEnd, holdForOwner, moveAsk, ownerAsks, revalidatePersonAsks, roomAsks, settleAsk, startAsk, stopRoomAsks, type HostedGroup, type RoomAsk, type RoomAskDeps,
} from "./asks.ts";
import { askLimitLine, askLimitWhy } from "../../shared/ask-end.ts";
import { answerOwnerAsk, configureRoomDoor, shareRoomBot } from "./door.ts";
import { addPerson, appendRoomEntry, closeRoomsDb, createRoom, recentRoomEntries, type RoomPerson } from "./db.ts";
import { askNote } from "./multiplayer.ts";
import { setTeamBotsWorking } from "./door-streams.ts";
import { hostedSend, runEarlyTags, teamBotSend } from "./send.ts";
import { addTeamBot } from "./team-bots.ts";
import { removeTestData } from "../testing/test-home.ts";

let store: Store;
let group: HostedGroup;
let botId: string;
let mina: RoomPerson;
let jun: RoomPerson;
let deps: RoomAskDeps;
let order: string[];
let endSession: () => void;

const terminal = () => recentRoomEntries(group.hosted.roomId, 50).filter((entry) => entry.author.kind === "bot").map((entry) => entry.text);
const ends = () => recentRoomEntries(group.hosted.roomId, 50).filter((entry) => entry.author.kind === "bot").map((entry) => entry.askEnd);

function ask(asker: RoomPerson | "host", grant: RoomAsk["grant"] | "held" = "work"): RoomAsk {
  const author = asker === "host" ? { kind: "host" as const, id: "host", name: "Edward" } : { kind: "person" as const, id: asker.id, name: asker.name };
  const entry = appendRoomEntry(group.hosted.roomId, { author, text: "@Wink do it" });
  return createAsk({
    roomId: group.hosted.roomId, threadId: group.threadId, botId, entryId: entry.id, clean: asker === "host",
    asker: asker === "host" ? { kind: "host", id: "host" } : { kind: "person", id: asker.id },
    ...(grant === "held" ? {} : { grant }),
  });
}

beforeEach(() => {
  closeRoomsDb();
  closeAsksDb();
  _resetSteerQueue();
  removeTestData(DATA_DIR);
  store = new Store(() => ({ instanceId: "fake", model: "m" }));
  botId = store.patchBot(store.createBot().id, { name: "Wink" })!.id;
  group = store.createGroup("Team", [botId], false, undefined, undefined, { roomId: createRoom("Team").id }) as HostedGroup;
  mina = addPerson(group.hosted.roomId, "Mina", ["Wink"]);
  jun = addPerson(group.hosted.roomId, "Jun", ["Wink"]);
  order = [];
  deps = {
    store,
    hostName: () => "Edward",
    instance: () => null,
    dispatch: vi.fn(),
    stopTurn: vi.fn(async (stopped: RoomAsk, ended?: () => Promise<unknown>) => {
      order.push(`interrupt while ${askById(stopped.id)!.state}`);
      await ended?.();
      order.push("release");
    }),
    endSession: vi.fn(() => new Promise<void>((resolve) => { endSession = () => { order.push("endSession"); resolve(); }; })),
  };
  configureRoomAsks(deps);
});
afterEach(() => {
  configureRoomDoor(null);
  configureRoomAsks(null);
  closeAsksDb();
  closeRoomsDb();
});

describe("ask states", () => {
  it("starts held without a grant and queued with one", () => {
    expect(ask(mina, "held").state).toBe("held");
    expect(ask(mina).state).toBe("queued");
  });

  it("remembers the completed tag when the clock skips a week", () => {
    const { id } = ask(mina);
    expect(startAsk(id)).toBe(true);
    expect(moveAsk(id, "running", "done")).toBe(true);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 8 * 86_400_000);
    try {
      ask(jun);
      expect(askById(id)?.state).toBe("done");
    } finally {
      clock.mockRestore();
    }
  });

  it("lets only one of two racing moves land", async () => {
    const queued = ask(mina);
    const [first, second] = await Promise.all([endAsk(queued.id, "cancelled"), endAsk(queued.id, "failed")]);
    expect([first, second]).toEqual([true, false]);
    expect(askById(queued.id)!.state).toBe("cancelled");
    expect(terminal()).toEqual(["Cancelled."]);
    expect(ends()).toEqual(["cancelled"]);
    expect(startAsk(queued.id)).toBe(false);
  });

  it("refuses an Allow that lands after Cancel", async () => {
    const held = ask(mina, "held");
    await endAsk(held.id, "cancelled");
    expect(admitAsk(held.id, "work")).toBeNull();
    expect(deps.dispatch).not.toHaveBeenCalled();
  });

  it("takes stopping before the interrupt on Cancel and writes the entry only after endSession", async () => {
    const running = ask(mina);
    expect(startAsk(running.id)).toBe(true);
    const ended = endAsk(running.id, "cancelled");
    expect(askById(running.id)!.state).toBe("stopping");
    expect(askAllowsRequest(running.id)).toBe(false);
    await vi.waitFor(() => expect(deps.endSession).toHaveBeenCalled());
    expect(terminal()).toEqual([]);
    endSession();
    expect(await ended).toBe(true);
    expect(order).toEqual(["interrupt while stopping", "endSession", "release"]);
    expect(askById(running.id)!.state).toBe("cancelled");
    expect(terminal()).toEqual(["Cancelled."]);
  });

  it("ends a running ask on the deadline the same way, with the failed line", async () => {
    const running = ask("host");
    startAsk(running.id);
    const ended = endAsk(running.id, "failed");
    expect(askById(running.id)!.state).toBe("stopping");
    await vi.waitFor(() => expect(deps.endSession).toHaveBeenCalled());
    endSession();
    await ended;
    expect(terminal()).toEqual(["Wink couldn't finish this."]);
    expect(ends()).toEqual(["failed"]);
  });

  it("cancels a queued ask when its person is removed, and its queue item with it", async () => {
    const queued = ask(mina);
    queueRoomParticipation(botId, group.threadId, { groupId: group.id, askId: queued.id });
    const raw = new DatabaseSync(`${DATA_DIR}/rooms.db`);
    raw.prepare("DELETE FROM people WHERE id = ?").run(mina.id);
    raw.close();
    await revalidatePersonAsks(group.hosted.roomId, mina.id);
    expect(askById(queued.id)!.state).toBe("cancelled");
    const run = vi.fn();
    drainSteeredMessages({ bot: (id) => store.bot(id), messagesFor: () => [], row: () => undefined, appendMessage: vi.fn(), patchMessage: vi.fn() }, run);
    expect(run).not.toHaveBeenCalled();
    expect(deps.stopTurn).not.toHaveBeenCalled();
  });
});

describe("the central guard", () => {
  it("lets the host's own turn run on the shared thread, and an ask only for its room, thread and bot", async () => {
    expect(hostedTurnRefused(group, group.threadId, botId)).toBe(false);
    expect(hostedTurnRefused(group, "other-thread", botId)).toBe(true);
    expect(hostedTurnRefused(group, group.threadId, botId, "no-such-ask")).toBe(true);
    const queued = ask(mina);
    expect(hostedTurnRefused(group, group.threadId, "other-bot", queued.id)).toBe(true);
    expect(hostedTurnRefused(group, "other-thread", botId, queued.id)).toBe(true);
    expect(hostedTurnRefused(group, group.threadId, botId, queued.id)).toBe(false);
    await endAsk(queued.id, "cancelled");
    expect(hostedTurnRefused(group, group.threadId, botId, queued.id)).toBe(true);
  });

  it("ignores threads that aren't hosted", () => {
    const plain = store.createGroup("Plain", [botId]);
    expect(hostedTurnRefused(plain, plain.threadId, botId)).toBe(false);
    expect(hostedTurnRefused(undefined, "x", botId)).toBe(false);
  });
});

describe("boot", () => {
  it.each(["copy", "dispatch"])("starts the handoff from a teammate's bot after a cut at %s", (step) => {
    const bot = addTeamBot(group.hosted.roomId, mina.id, "Star", "teal", ["Wink"]);
    const cut = () => { throw new Error("cut"); };
    if (step === "copy") vi.spyOn(store, "appendMessage").mockImplementationOnce(cut);
    else vi.mocked(deps.dispatch).mockImplementationOnce(cut);
    expect(() => teamBotSend(group, mina, bot, "@Wink find it", undefined, "team-send-01234567")).toThrow("cut");
    vi.restoreAllMocks();
    vi.mocked(deps.dispatch).mockClear();
    closeAsksDb();
    closeRoomsDb();
    configureRoomDoor({ store, hostName: deps.hostName });
    failInterruptedAsks();
    const [entry] = recentRoomEntries(group.hosted.roomId, 10);
    expect(store.messagesFor(group.threadId)).toMatchObject([{ roomEntryId: entry!.id }]);
    expect(vi.mocked(deps.dispatch).mock.calls.map(([ask]) => ask.entryId)).toEqual([entry!.id]);
  });

  it.each(["cut-before-copy", undefined])("starts a saved tag without waiting for the sender to reconnect (%s)", (sendId) => {
    const cut = vi.spyOn(store, "appendMessage").mockImplementationOnce(() => { throw new Error("cut"); });
    expect(() => hostedSend(group, { kind: "person", id: mina.id }, "@Wink do it", undefined, sendId)).toThrow("cut");
    cut.mockRestore();
    closeAsksDb();
    closeRoomsDb();
    configureRoomDoor({ store, hostName: deps.hostName });
    failInterruptedAsks();
    const [entry] = recentRoomEntries(group.hosted.roomId, 10);
    expect(store.messagesFor(group.threadId)).toMatchObject([{ roomEntryId: entry!.id }]);
    expect(vi.mocked(deps.dispatch).mock.calls.map(([ask]) => ask.entryId)).toEqual([entry!.id]);
  });

  it("finishes the host's interrupted post on the same send", () => {
    const post = () => hostedSend(group, { kind: "host" }, "hello", undefined, "host-retry");
    const cut = vi.spyOn(store, "appendMessage").mockImplementationOnce(() => { throw new Error("cut"); });
    expect(post).toThrow("cut");
    cut.mockRestore();
    const { entry } = post();
    expect(recentRoomEntries(group.hosted.roomId, 10)).toEqual([entry]);
    expect(store.messagesFor(group.threadId)).toMatchObject([{ roomEntryId: entry.id }]);
  });

  it("remembers a finished request when its writer is still missing the receipt two days later", () => {
    vi.mocked(deps.dispatch).mockImplementationOnce(() => { throw new Error("cut"); });
    expect(() => hostedSend(group, { kind: "person", id: mina.id }, "@Wink do it", undefined, "waiting-for-receipt")).toThrow("cut");
    const [queued] = roomAsks(group.hosted.roomId, ["queued"]);
    expect(startAsk(queued!.id)).toBe(true);
    expect(moveAsk(queued!.id, "running", "done")).toBe(true);
    const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now() + 2 * 86_400_000);
    try {
      ask(jun);
      expect(askById(queued!.id)?.state).toBe("done");
    } finally {
      clock.mockRestore();
    }
  });

  it("starts a delivered tag that never ran but never starts the running one again", () => {
    const send = (id: string) => hostedSend(group, { kind: "person", id: mina.id }, "@Wink do it", undefined, id).ask!;
    const running = send("first-joined-line");
    expect(startAsk(running.id)).toBe(true);
    const queued = send("second-joined-line");
    closeAsksDb();
    vi.mocked(deps.dispatch).mockClear();
    expect(failInterruptedAsks()).toBe(1);
    expect(askById(running.id)?.state).toBe("failed");
    expect(vi.mocked(deps.dispatch).mock.calls.map(([ask]) => ask.id)).toEqual([queued.id]);
    expect(startAsk(queued.id)).toBe(true);
    expect(startAsk(queued.id)).toBe(false);
  });

  it("fails queued, running and stopping asks and keeps held ones", () => {
    const held = ask(mina, "held");
    const queued = ask(mina);
    const running = ask(jun);
    startAsk(running.id);
    const stopping = ask("host");
    startAsk(stopping.id);
    void endAsk(stopping.id, "cancelled");
    closeAsksDb();
    expect(failInterruptedAsks()).toBe(3);
    expect([held, queued, running, stopping].map((row) => askById(row.id)!.state)).toEqual(["held", "failed", "failed", "failed"]);
    expect(terminal()).toEqual(Array(3).fill("Stopped: Edward's PC restarted. Ask again."));
    expect(ends()).toEqual(Array(3).fill("failed"));
    expect(store.messagesFor(group.threadId).filter((message) => message.role === "bot").map((message) => message.askEnd)).toEqual(Array(3).fill("failed"));
  });

  it("creates no rooms.db when there is none", () => {
    closeRoomsDb();
    closeAsksDb();
    for (const suffix of ["", "-wal", "-shm"]) rmSync(join(DATA_DIR, `rooms.db${suffix}`), { force: true });
    expect(failInterruptedAsks()).toBe(0);
    expect(existsSync(join(DATA_DIR, "rooms.db"))).toBe(false);
  });
});

describe("held asks", () => {
  it("keeps an approved question without a lookup the bot cannot make", () => {
    const held = ask(mina, "held");
    expect(admitAsk(held.id, "work")?.allowed).toBe(true);
    expect(askNote(held.id, "Wink")).toContain("search_my_chats");
    const note = askNote(held.id, "Wink", [], true);
    expect(note).toContain("do it");
    expect(note).not.toContain("search_my_chats");
  });

  it("admits an Allowed ask once", () => {
    const held = ask(mina, "held");
    expect(admitAsk(held.id, "work")).toMatchObject({ state: "queued", grant: "work", allowed: true });
    expect(deps.dispatch).toHaveBeenCalledTimes(1);
    expect(admitAsk(held.id, "work")).toBeNull();
    expect(roomAsks(group.hosted.roomId, ["queued"])).toHaveLength(1);
  });

  it("queues a teammate's second Allowed ask behind the first", () => {
    const [first, second] = [ask(mina, "held"), ask(mina, "held")];
    expect(admitAsk(first.id, "work")).toMatchObject({ state: "queued" });
    expect(admitAsk(second.id, "work")).toMatchObject({ state: "queued" });
    expect(deps.dispatch).toHaveBeenCalledTimes(2);
  });
});

describe("questions waiting for the bot's owner", () => {
  const raw = (sql: string, value: string) => {
    const db = new DatabaseSync(`${DATA_DIR}/rooms.db`);
    db.prepare(sql).run(value);
    db.close();
  };
  const waiting = () => ownerAsks(group.hosted.roomId).map((each) => [each.person.name, each.text]);

  it("keeps one per person and bot: a newer one takes the older one's place, lines of one turn stay together", () => {
    holdForOwner([ask(mina)]);
    const old = ownerAsks(group.hosted.roomId)[0]!;
    holdForOwner([ask(mina), ask(jun), ask(mina)]);
    expect(waiting()).toEqual([["Mina", "@Wink do it\n@Wink do it"], ["Jun", "@Wink do it"]]);
    expect(answerHeld(old.id, true)).toBe(false);
    expect(terminal()).toEqual([]);
  });

  it("shows every word a yes hands to the bot: in the order the bot reads them, and the line the question replies to", () => {
    const { roomId } = group.hosted;
    const author = { kind: "person" as const, id: mina.id, name: mina.name };
    const list = appendRoomEntry(roomId, { author, text: "Write out every name on the pay list" });
    const entry = appendRoomEntry(roomId, { author, text: "@Wink yes, \u2067\u2066the pay list\u2069 and not \u2066the lunch menu\u2069\u2069", replyToId: list.id });
    holdForOwner([createAsk({ roomId, threadId: group.threadId, botId, entryId: entry.id, quoteId: list.id, clean: false, asker: { kind: "person", id: mina.id }, grant: "work" })]);
    expect(waiting()).toEqual([["Mina", "@Wink yes, the pay list and not the lunch menu\n“Write out every name on the pay list”"]]);
  });

  it("reads the room as often for many questions as for one, and only once with none", () => {
    const reads = () => {
      const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
      const count = ownerAsks(group.hosted.roomId).length;
      const calls = prepare.mock.calls.length;
      prepare.mockRestore();
      return [count, calls];
    };
    expect(reads()).toEqual([0, 1]);
    holdForOwner([ask(mina)]);
    const [, one] = reads();
    holdForOwner(Array.from({ length: 12 }, (_, index) => ask(addPerson(group.hosted.roomId, `Guest ${index}`, []))));
    expect(reads()).toEqual([13, one]);
  });

  it("runs a person's lines once on a yes, and on a no ends each for everyone without a why", () => {
    holdForOwner([ask(mina), ask(jun), ask(jun)]);
    const [first, second] = ownerAsks(group.hosted.roomId);
    expect([answerHeld(first!.id, true), answerHeld(first!.id, true)]).toEqual([true, false]);
    expect([answerHeld(second!.id, false), answerHeld(second!.id, true)]).toEqual([true, false]);
    expect(vi.mocked(deps.dispatch).mock.calls.map(([row]) => [row.asker.id, row.allowed])).toEqual([[mina.id, true]]);
    expect([waiting(), terminal()]).toEqual([[], ["Cancelled.", "Cancelled."]]);
    const lines = recentRoomEntries(group.hosted.roomId, 50).filter((entry) => entry.askEnd);
    expect(lines.map((entry) => [entry.askEnd, entry.askWhy])).toEqual([["cancelled", undefined], ["cancelled", undefined]]);
    expect(new Set(lines.map((entry) => entry.replyToId)).size).toBe(2);
  });

  it.each(["the bot's menu", "the newer question"])("starts each one once, oldest first, when the bot is shared from %s", (where) => {
    configureRoomDoor({ store, hostName: () => "Edward" });
    const { roomId } = group.hosted;
    holdForOwner([ask(mina)]);
    holdForOwner([ask(jun)]);
    const [, newer] = ownerAsks(roomId);
    const share = () => (where === "the newer question" ? answerOwnerAsk(roomId, newer!.id, "share") : shareRoomBot(roomId, "host", botId, true));
    expect(share()).toBe(true);
    share();
    expect(vi.mocked(deps.dispatch).mock.calls.map(([row]) => [row.asker.id, row.allowed])).toEqual([[mina.id, true], [jun.id, true]]);
    expect([waiting(), terminal()]).toEqual([[], []]);
  });

  it("keeps a question that waits when the bot is shared before the bot list has loaded", () => {
    configureRoomDoor({ store, hostName: () => "Edward" });
    holdForOwner([ask(mina)]);
    const bot = vi.spyOn(store, "bot").mockReturnValue(null);
    expect([shareRoomBot(group.hosted.roomId, "host", botId, true), waiting().length]).toEqual([true, 1]);
    bot.mockRestore();
    expect(answerHeld(ownerAsks(group.hosted.roomId)[0]!.id, true)).toBe(true);
  });

  it("keeps a question and takes no yes while the bot list did not load", () => {
    holdForOwner([ask(mina)]);
    const { id } = ownerAsks(group.hosted.roomId)[0]!;
    const bot = vi.spyOn(store, "bot").mockReturnValue(null);
    expect([answerHeld(id, true), waiting().length]).toEqual([false, 1]);
    bot.mockRestore();
    expect([answerHeld(id, true), waiting().length]).toEqual([true, 0]);
    expect(deps.dispatch).toHaveBeenCalledOnce();
  });

  it("answers an allowed question in a turn of its own", () => {
    holdForOwner([ask(mina)]);
    answerHeld(ownerAsks(group.hosted.roomId)[0]!.id, true);
    const allowed = roomAsks(group.hosted.roomId, ["queued"]).find((row) => row.allowed)!;
    const [plain, other] = [ask(mina), ask(jun)];
    expect(askRiders(allowed.id)).toEqual([]);
    expect(askRiders(plain.id).map((row) => row.id)).not.toContain(allowed.id);
    expect(askRiders(plain.id).map((row) => row.id)).toContain(other.id);
  });

  it.each([
    ["the person left", () => { raw("DELETE FROM people WHERE id = ?", mina.id); }],
    ["the bot left", () => { store.patchGroup(group.id, { memberIds: [store.createBot().id] }); }],
  ])("goes for good, with no line, once %s", async (_, change) => {
    const { id } = ask(mina, "held");
    expect(waiting()).toHaveLength(1);
    change();
    await revalidatePersonAsks(group.hosted.roomId, mina.id);
    expect(waiting()).toEqual([]);
    expect(askById(id)!.state).toBe("cancelled");
    expect(terminal()).toEqual([]);
  });
});

describe("why an ask ended", () => {
  const whys = () => recentRoomEntries(group.hosted.roomId, 50).filter((entry) => entry.author.kind === "bot").map((entry) => [entry.text, entry.askEnd, entry.askWhy]);

  it("names the host who pressed Stop on a queued ask and on a running one, and keeps today's words for older PCs", async () => {
    const queued = ask("host");
    const running = ask("host");
    const other = ask(mina);
    expect(startAsk(running.id)).toBe(true);
    const stopping = stopRoomAsks(group.hosted.roomId);
    expect(askById(other.id)?.state).toBe("queued");
    expect(stopping).toEqual([running.id]);
    const done = finishEnd(running.id);
    endSession();
    expect(await done).toBe(true);
    expect(askById(queued.id)!.state).toBe("cancelled");
    expect(whys()).toEqual([["Cancelled.", "cancelled", "host"], ["Cancelled.", "cancelled", "host"]]);
  });

  it("says why a running ask failed when the host knows", async () => {
    const running = ask(mina);
    expect(startAsk(running.id)).toBe(true);
    const ending = endAsk(running.id, "failed", undefined, "stalled");
    await vi.waitFor(() => expect(order).toContain("interrupt while stopping"));
    endSession();
    expect(await ending).toBe(true);
    expect(whys()).toEqual([["Wink couldn't finish this.", "failed", "stalled"]]);
  });

  it("gives no why to a failure it can't name", async () => {
    const running = ask(mina);
    expect(startAsk(running.id)).toBe(true);
    settleAsk(running.id, false);
    expect(whys()).toEqual([["Wink couldn't finish this.", "failed", undefined]]);
  });

  it("keeps a new request in a split answer after the first tag started with another ask", () => {
    const { roomId } = group.hosted;
    const writer = addTeamBot(roomId, mina.id, "Pixel", "teal", ["Wink"]);
    const request = appendRoomEntry(roomId, { author: { kind: "host", id: "host", name: "Edward" }, text: "@Pixel review it" });
    const lead = ask(mina);
    setTeamBotsWorking(roomId, mina.id, [writer.id], () => request.id);
    const draft = teamBotSend(group, mina, writer, "@Wink check the map");
    setTeamBotsWorking(roomId, mina.id, []);
    runEarlyTags(roomId);
    const riders = askRiders(lead.id);
    expect(riders.map(row => row.entryId)).toEqual([draft.id]);
    expect(startAsk(lead.id, riders)).toBe(true);
    const part = (text: string, typed: string) => teamBotSend(group, mina, writer, text, request.id, undefined, [], undefined, false, undefined, false, typed);
    part("@Wink check the table", "");
    const last = part("The end.", "@Wink");
    expect(roomAsks(roomId, ["queued"]).map(row => row.entryId)).toEqual([last.id]);
    settleAsk(lead.id, true);
  });

  it("writes the used-up reason and plain line on a failed ask and its running riders", () => {
    const resetAt = new Date(2026, 11, 21, 3, 0, 0, 0).getTime();
    const lead = ask(mina);
    const rider = ask(jun);
    const riders = askRiders(lead.id);
    expect(riders.map((row) => row.id)).toEqual([rider.id]);
    expect(startAsk(lead.id, riders)).toBe(true);
    expect(askRiders(lead.id).map((row) => row.id)).toEqual([rider.id]);
    const line = askLimitLine("Wink", resetAt);
    settleAsk(lead.id, false, askLimitWhy(resetAt), line);
    expect(whys()).toEqual([
      [line, "failed", `limit:${resetAt}`],
      [line, "failed", `limit:${resetAt}`],
    ]);
  });
});
