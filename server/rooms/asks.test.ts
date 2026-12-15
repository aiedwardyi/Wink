import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import { _resetSteerQueue, drainSteeredMessages, queueRoomParticipation } from "../steer-queue.ts";
import { Store } from "../store.ts";
import {
  admitAsk, askAllowsRequest, askById, askRequests, askRiders, asksWork, closeAsksDb, configureRoomAsks, createAsk, endAsk, failInterruptedAsks, handOffRefused, hostedTurnRefused,
  finishEnd, revalidatePersonAsks, roomAsks, settleAsk, startAsk, stopRoomAsks, type HostedGroup, type RoomAsk, type RoomAskDeps,
} from "./asks.ts";
import { addPerson, appendRoomEntry, closeRoomsDb, createRoom, recentRoomEntries, setPersonWorks, type RoomPerson } from "./db.ts";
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
  configureRoomAsks(null);
  closeAsksDb();
  closeRoomsDb();
});

describe("ask states", () => {
  it("puts only requests with the same rights in one turn", () => {
    setPersonWorks(group.hosted.roomId, mina.id, true);
    const [works, readOnly, host, worksToo, readOnlyToo] = [ask(mina), ask(jun), ask("host"), ask(mina), ask(jun)];
    const riders = (lead: RoomAsk) => askRiders(lead.id).map((row) => row.id);
    store.patchBot(botId, { autoApprove: false });
    expect([works, readOnly, host].map(riders)).toEqual([[worksToo.id], [readOnlyToo.id], []]);
    // an Auto bot runs a teammate with work on as it runs the host
    store.patchBot(botId, { autoApprove: true });
    expect([works, readOnly, host].map(riders)).toEqual([[host.id, worksToo.id], [readOnlyToo.id], [works.id, worksToo.id]]);
  });

  it.each(["lead", "rider"])("starts nothing if the %s loses work access, and keeps both requests for turns with their own rights", revoked => {
    for (const person of [mina, jun]) setPersonWorks(group.hosted.roomId, person.id, true);
    const lead = ask(mina);
    const rider = ask(jun);
    const riders = askRiders(lead.id);
    const works = asksWork([lead, ...riders]);
    expect(works).toBe(true);
    setPersonWorks(group.hosted.roomId, revoked === "lead" ? mina.id : jun.id, false);
    expect(startAsk(lead.id, riders, !works)).toBe(false);
    expect(askRequests(lead)).toEqual([]);
    expect([lead, rider].map(row => askById(row.id)?.state)).toEqual(["queued", "queued"]);
    expect(terminal()).toEqual([]);
    const [kept, sentBack] = revoked === "lead" ? [rider, lead] : [lead, rider];
    expect([kept, sentBack].map(row => askRiders(row.id))).toEqual([[], []]);
    expect(startAsk(kept.id, [], !asksWork([kept]))).toBe(true);
    expect(askRequests(kept)).toEqual([kept.entryId]);
    settleAsk(kept.id, true);
    expect(startAsk(sentBack.id, [], !asksWork([sentBack]))).toBe(true);
    expect(askRequests(sentBack)).toEqual([]);
  });

  it("starts held without a grant and queued with one", () => {
    expect(ask(mina, "held").state).toBe("held");
    expect(ask(mina).state).toBe("queued");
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
    const { DatabaseSync } = await import("node:sqlite");
    const raw = new DatabaseSync(`${DATA_DIR}/rooms.db`);
    raw.prepare("DELETE FROM people WHERE id = ?").run(mina.id);
    raw.close();
    await revalidatePersonAsks(group.hosted.roomId, mina.id);
    expect(askById(queued.id)!.state).toBe("cancelled");
    const run = vi.fn();
    drainSteeredMessages({ bot: (id) => store.bot(id), messagesFor: () => [], appendMessage: vi.fn(), patchMessage: vi.fn() }, run);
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

describe("a lane's hand-off", () => {
  const handedOff = (asker: RoomPerson | "host") => {
    const asked = ask(asker);
    expect(startAsk(asked.id)).toBe(true);
    settleAsk(asked.id, true);
    return asked.id;
  };

  it("starts while its asker is still in the room with work on", () => {
    setPersonWorks(group.hosted.roomId, mina.id, true);
    expect(handOffRefused(handedOff(mina))).toBe(false);
    expect(handOffRefused(handedOff("host"))).toBe(false);
    expect(terminal()).toEqual([]);
  });

  it("drops once the host turns its asker's work switch off", () => {
    setPersonWorks(group.hosted.roomId, mina.id, true);
    const id = handedOff(mina);
    setPersonWorks(group.hosted.roomId, mina.id, false);
    expect(handOffRefused(id)).toBe(true);
    expect(terminal()).toEqual(['Wink can\'t take requests from you yet. Edward has to turn on "Can make bots work" for you.']);
    expect(ends()).toEqual(["failed"]);
  });

  it("drops once its asker is removed", async () => {
    setPersonWorks(group.hosted.roomId, mina.id, true);
    const id = handedOff(mina);
    const { DatabaseSync } = await import("node:sqlite");
    const raw = new DatabaseSync(`${DATA_DIR}/rooms.db`);
    raw.prepare("DELETE FROM people WHERE id = ?").run(mina.id);
    raw.close();
    expect(handOffRefused(id)).toBe(true);
    expect(terminal()).toEqual(["Cancelled."]);
  });
});

describe("why an ask ended", () => {
  const whys = () => recentRoomEntries(group.hosted.roomId, 50).filter((entry) => entry.author.kind === "bot").map((entry) => [entry.text, entry.askEnd, entry.askWhy]);

  it("names the host who pressed Stop on a queued ask and on a running one, and keeps today's words for older PCs", async () => {
    const queued = ask(mina);
    const running = ask(jun);
    expect(startAsk(running.id)).toBe(true);
    const stopping = stopRoomAsks(group.hosted.roomId);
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
});
