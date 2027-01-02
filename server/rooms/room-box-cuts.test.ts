import type { IncomingMessage, ServerResponse } from "node:http";
import { PassThrough, Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { RoomBoxStore } from "../../relay/src/room-box.ts";
import { signBox, type BoxView } from "../../shared/room-box.ts";
import { DATA_DIR } from "../config.ts";
import { httpsRequest } from "../phone-relay/https.ts";
import { loadOrCreateIdentity } from "../phone-relay/store.ts";
import { Store } from "../store.ts";
import { deferred } from "../testing/fragile.ts";
import { createFixtureHome, removeTestData } from "../testing/test-home.ts";
import { closeAsksDb, configureRoomAsks, roomAsks, type HostedGroup } from "./asks.ts";
import { GuestBox } from "./box-guest.ts";
import { HomeBoxes } from "./box-home.ts";
import { boxProof, openRoomBox } from "./box-link.ts";
import { closeRoomsDb, createRoom, recentRoomEntries } from "./db.ts";
import { configureRoomDoor, handleRoomDoor, roomBoxReady, roomBoxesConnected } from "./door.ts";
import { GuestClient } from "./guest-client.ts";
import { removedPeople } from "./guards.ts";
import { barRoomPerson, closeInvitesDb, guestByKey, joinRoom, ownerRoomCode, removeGuest, roomCode } from "./invites.ts";
import { addJoinedEntries, changeJoinedPost, closeJoinedDb, finishJoinedPost, joinedOutbox, joinedRoom, keepJoinedPost, pinJoinedBox, saveJoined, setJoinedState } from "./joined.ts";
import { MyRoomBotTurns } from "./my-room-bots.ts";
import { boxId, RoomBox, type BoxTransport } from "./room-box.ts";
import { hostSend } from "./send.ts";

vi.mock("../phone-relay/https.ts", async (original) => ({ ...await original<typeof import("../phone-relay/https.ts")>(), httpsRequest: vi.fn() }));

const sendId = "message-0123456789";
const close: (() => void)[] = [];

beforeEach(() => {
  removeTestData(DATA_DIR);
});

afterEach(() => {
  for (const done of close.splice(0).reverse()) done();
  configureRoomDoor(null);
  configureRoomAsks(null);
  closeAsksDb();
  closeInvitesDb();
  closeRoomsDb();
  closeJoinedDb();
});

async function setup() {
  const store = new Store(() => ({ instanceId: "fake", model: "m" }));
  const bot = store.patchBot(store.createBot().id, { name: "Wink" })!.id;
  const roomId = createRoom("Crew").id;
  const group = store.createGroup("Crew", [bot], false, undefined, undefined, { roomId }) as HostedGroup;
  const dispatch = vi.fn();
  configureRoomAsks({ store, hostName: () => "Pat", instance: () => null, dispatch, stopTurn: vi.fn(), endSession: vi.fn() });
  const state = { online: true, legacy: false, lost: "", cut: "" };
  const relay = new RoomBoxStore(":memory:", Date.now, () => state.online);
  close.push(() => relay.close());
  const transport = (): BoxTransport => ({
    async call(request) {
      if (state.legacy) return { status: 404, body: {} };
      if (request.action.kind === state.cut) {
        state.cut = "";
        return { status: 503, body: {} };
      }
      const result = relay.apply(request);
      if (request.action.kind === state.lost) {
        state.lost = "";
        return { status: 503, body: {} };
      }
      return result;
    },
    watch() {},
  });
  function pc() {
    const dir = createFixtureHome("box-");
    const { pk, label } = loadOrCreateIdentity(dir);
    return { dir, pk, host: () => `${label}.wink.test`, transport };
  }
  const home = pc();
  const host = home.host();
  const boxes = new HomeBoxes(home, (roomId, id) => Boolean(removeGuest(roomId, id)));
  close.push(() => boxes.close());
  expect(await boxes.ready(group, host)).toBe(true);
  async function add(device: string, owner: boolean) {
    const access = pc();
    const { id, secret } = owner ? ownerRoomCode(roomId, device) : roomCode(roomId);
    const join = joinRoom(id, secret, ["Pat", "Wink"], { name: "Rae", device }, roomId);
    if (!join.ok) throw new Error(join.error);
    const header = boxProof(access.dir, host, roomId, join.person.id, device);
    expect(await boxes.enroll(group, join.person, host, device, header)).toBe(home.pk);
    return { access, ...join, code: `wkr1:${host}:${id}.${secret}` };
  }
  const owner = await add("owner-0123456789", true);
  const member = await add("member-0123456789", false);
  const third = await add("other-owner-0123456789", true);
  const other = openRoomBox(third.access, roomId, host, home.pk)!;
  close.push(() => other.close());
  expect(await other.refresh()).toBe(200);
  const me = { id: owner.person.id, name: owner.person.name, host: true as const };
  saveJoined(roomId, host, me, owner.key, owner.code);
  setJoinedState(roomId, {
    me, host: "Pat", roomName: "Crew", instructions: "", version: 1, people: [member.person],
    bots: [{ id: bot, name: "Wink", color: "teal" }], hostSeats: [me.id, third.person.id], botSyncIds: { [bot]: "synced" },
  });
  pinJoinedBox(roomId, home.pk);
  const onClaim = vi.fn();
  const laptop = new GuestBox(roomId, owner.access, { localBotId: () => "local", onClaim }, vi.fn(), () => !state.online);
  laptop.start();
  close.push(() => laptop.close());
  const reader = openRoomBox(member.access, roomId, host, home.pk)!;
  close.push(() => reader.close());
  expect(await reader.refresh()).toBe(200);
  state.online = false;
  boxes.close();
  const wake = async () => {
    state.online = true;
    expect(await boxes.ready(group, host)).toBe(true);
  };
  return { state, boxes, wake, member, reader, laptop, roomId, pc, owner, bot, onClaim, dispatch, group, host, other, store, relay, home };
}

it("carries the offline decision through a rename before the host wakes", async () => {
  const { roomId, reader, laptop, wake, bot, store } = await setup();
  keepJoinedPost(roomId, { sendId, text: "@Wink check" });
  await laptop.sync();
  await reader.refresh();
  store.patchBot(bot, { name: "Ray" });
  await wake();
  expect(recentRoomEntries(roomId, 1)[0]?.responderIds).toEqual([bot]);
  expect(reader.lines[0]?.line).toMatchObject({ responderIds: [bot] });
});

it("merges both writers even if two owner seats chose the same send id", async () => {
  const { roomId, reader, other, laptop, wake } = await setup();
  keepJoinedPost(roomId, { sendId, text: "one" });
  await laptop.sync();
  expect(await other.post({ sendId, text: "two" })).toBe(200);
  expect(await reader.refresh()).toBe(200);
  expect(reader.lines.map((item) => item.line.text)).toEqual(["one", "two"]);
  await wake();
  expect(recentRoomEntries(roomId, 2).map((row) => row.text)).toEqual(["one", "two"]);
});

it("falls back to the door if the relay no longer supports a previously enrolled box", async () => {
  const { state, boxes, group, host } = await setup();
  state.online = true;
  state.legacy = true;
  expect(await boxes.ready(group, host)).toBe(true);
});

it("takes an offline line before a local send made during wake", async () => {
  const { state, store, home, group, host, roomId, reader } = await setup();
  expect(await reader.post({ sendId, text: "while off" })).toBe(200);
  state.online = true;
  configureRoomDoor({ store, hostName: () => "Pat", boxes: home });
  roomBoxesConnected(host);
  expect(await roomBoxReady(group)).toBe(true);
  hostSend(group, "back home");
  expect(recentRoomEntries(roomId, 2).map((row) => row.text)).toEqual(["while off", "back home"]);
});

it("lets a later text reach the group while an earlier photo stays on the writer's PC", async () => {
  const { roomId, laptop, reader } = await setup();
  keepJoinedPost(roomId, { sendId, text: "photo", fileIds: ["picture"] });
  keepJoinedPost(roomId, { sendId: sendId + "-2", text: "followup" });
  await laptop.sync();
  expect(joinedOutbox(roomId)[0]?.text).toBe("photo");
  expect(await reader.refresh()).toBe(200);
  expect(reader.lines.map((item) => item.line.text)).toEqual(["followup"]);
});

it("can still join when the second PC saved the new seat and the join reply got lost", async () => {
  const { roomId, owner, laptop, pc, wake } = await setup();
  const other = pc();
  const secret = (await laptop.invite())!.code.split(".").at(-1)!;
  const fields = { name: "Kim", device: "laptop-0123456789" };
  const proof = boxProof(other.dir, owner.access.host(), roomId, "join", fields.device);
  expect((await laptop.join(secret, fields, proof)).status).toBe(200);
  const again = await laptop.join(secret, fields, proof);
  expect(again.status).toBe(200);
  await wake();
  expect(guestByKey((again.body as { key: string }).key)?.person.name).toBe("Kim");
});

it("does not accept a removal at home while disconnected and then share the next line with that seat", async () => {
  const { roomId, member, laptop, reader, boxes } = await setup();
  if (!await boxes.removeMember(roomId, member.person.id, true)) return;
  expect(removeGuest(roomId, member.person.id)).toMatchObject({ ids: [] });
  expect(barRoomPerson(roomId, member.person.id)).toBe(true);
  keepJoinedPost(roomId, { sendId, text: "after removal" });
  await laptop.sync();
  await reader.refresh();
  expect(reader.lines).toEqual([]);
});

it("does not lose the only bot answer when the relay takes the claim but its reply is lost", async () => {
  const { roomId, state, reader, laptop, wake, onClaim } = await setup();
  expect(await reader.post({ sendId, text: "@Wink hello" })).toBe(200);
  state.lost = "claim";
  await laptop.sync();
  await laptop.sync();
  await wake();
  expect(recentRoomEntries(roomId, 1)[0]?.text).toBe("@Wink hello");
  expect(onClaim.mock.calls.length + roomAsks(roomId, ["queued", "running", "held", "failed"]).length).toBe(1);
});

it("keeps the second box line at its displayed sequence while the first one settles", async () => {
  const { roomId, reader, laptop, wake } = await setup();
  expect(await reader.post({ sendId, text: "first" })).toBe(200);
  expect(await reader.post({ sendId: sendId + "-2", text: "second" })).toBe(200);
  await laptop.sync();
  const room = joinedRoom(roomId)!;
  const second = laptop.view(room)[1]!;
  await wake();
  const first = recentRoomEntries(roomId, 2)[0]!;
  addJoinedEntries(roomId, [first]);
  laptop.final([first]);
  expect(laptop.read(room, second.seq)).toBe(true);
});

it("dispatches once if the home loses its connection just before the receipt reaches the relay", async () => {
  const { state, reader, laptop, boxes, group, host, dispatch, onClaim } = await setup();
  expect(await reader.post({ sendId, text: "@Wink hello" })).toBe(200);
  state.online = true;
  state.cut = "ack";
  await boxes.ready(group, host);
  boxes.close();
  state.online = false;
  await laptop.sync();
  expect(dispatch.mock.calls.length + onClaim.mock.calls.length).toBe(1);
});

it("takes the box on the next incoming door request after a single failed read", async () => {
  const { state, reader, boxes, group, host, roomId } = await setup();
  expect(await reader.post({ sendId, text: "at wake" })).toBe(200);
  state.online = true;
  state.cut = "read";
  await boxes.ready(group, host);
  expect(await boxes.ready(group, host)).toBe(true);
  expect(recentRoomEntries(roomId, 1)[0]?.text).toBe("at wake");
});

it("can send the next line if the live stream closed after the echo and before the send reply", async () => {
  const { state, reader, laptop, boxes, wake, roomId } = await setup();
  keepJoinedPost(roomId, { sendId, text: "one" });
  await laptop.sync();
  await laptop.sync();
  await wake();
  const echo = recentRoomEntries(roomId, 1);
  expect(echo[0]?.text).toBe("one");
  addJoinedEntries(roomId, echo);
  laptop.final(echo);
  state.online = false;
  boxes.close();
  keepJoinedPost(roomId, { sendId: sendId + "-2", text: "two" });
  await laptop.sync();
  expect(await reader.refresh()).toBe(200);
  expect(reader.lines.map((row) => row.line.text)).toEqual(["one", "two"]);
});

it("lets the other PC answer if the door refused the send before accepting it", async () => {
  const { roomId, owner, onClaim, laptop, wake, dispatch } = await setup();
  vi.mocked(httpsRequest).mockResolvedValueOnce({ status: 503, contentType: "application/json", body: Buffer.from('{"error":"phone access is off"}') });
  const client = new GuestClient({ bases: () => ["wink.test"], joiner: () => ({ device: "owner-0123456789", name: "Pat" }), boxes: owner.access });
  try {
    expect(await client.send(roomId, "@Wink hello", undefined, sendId)).toMatchObject({ ok: true, value: null });
  } finally {
    client.stop();
  }
  await laptop.sync();
  await laptop.sync();
  expect(onClaim).toHaveBeenCalledTimes(1);
  await wake();
  expect(dispatch).not.toHaveBeenCalled();
});

it("does not start another turn after a restart loses a successful send reply", async () => {
  const { home, host, store, state, roomId, owner, dispatch, onClaim, laptop } = await setup();
  state.online = true;
  configureRoomDoor({ store, hostName: () => "Pat", boxes: home });
  let status = 0;
  vi.mocked(httpsRequest).mockImplementation(async ({ url, method, headers, body }) => {
    const socket = new PassThrough();
    const req = Object.assign(Readable.from([Buffer.from(String(body))]), { socket, headers, method, url: new URL(url).pathname });
    const res = { req, writeHead: (code: number) => status = code, end: vi.fn() };
    await handleRoomDoor(req as unknown as IncomingMessage, res as unknown as ServerResponse, { host, peer: null });
    socket.emit("close");
    return { status: 503, contentType: "application/json", body: Buffer.from("{}") };
  });
  const client = new GuestClient({ bases: () => ["wink.test"], joiner: () => ({ device: "owner-0123456789", name: "Pat" }), boxes: owner.access });
  expect(await client.send(roomId, "@Wink hello", undefined, sendId)).toMatchObject({ ok: true, value: null });
  expect(status).toBe(200);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(recentRoomEntries(roomId, 1)[0]?.text).toBe("@Wink hello");
  client.stop();
  configureRoomDoor(null);
  closeJoinedDb();
  state.online = false;
  await laptop.sync();
  await laptop.sync();
  expect(onClaim).not.toHaveBeenCalled();
});

it("finishes the receipt after the door echo arrived before a failed acknowledgement", async () => {
  const { state, roomId, reader, laptop, wake, relay, owner, home } = await setup();
  expect(await reader.post({ sendId, text: "echo" })).toBe(200);
  await wake();
  addJoinedEntries(roomId, recentRoomEntries(roomId, 1));
  state.cut = "ack";
  await laptop.sync();
  expect(state.cut).toBe("");
  await laptop.sync();
  const { privateKey } = loadOrCreateIdentity(owner.access.dir);
  const read = signBox(privateKey, boxId(home.pk, roomId), { kind: "read" });
  expect((relay.apply(read).body as BoxView).lines).toEqual([]);
});

it("still dispatches once after disk failure between the room log and the thread", async () => {
  const { reader, boxes, wake, store, state, group, host, roomId, dispatch } = await setup();
  expect(await reader.post({ sendId, text: "@Wink hello" })).toBe(200);
  const mirror = vi.spyOn(store, "appendMessage").mockImplementationOnce(() => {
    throw Object.assign(new Error("full"), { code: "ENOSPC" });
  });
  state.online = true;
  try {
    expect(await boxes.ready(group, host)).toBe(false);
  } finally {
    mirror.mockRestore();
  }
  boxes.close();
  await wake();
  expect(recentRoomEntries(roomId, 2).map((row) => row.text)).toEqual(["@Wink hello"]);
  expect(store.messagesFor(group.threadId)).toHaveLength(1);
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it.each(["cancel", "edit"])("honors a %s of the second queued message while posting the first", async (change) => {
  const { roomId, laptop, reader } = await setup();
  const second = sendId + "-2";
  keepJoinedPost(roomId, { sendId, text: "first" });
  keepJoinedPost(roomId, { sendId: second, text: "old" });
  const original = RoomBox.prototype.post;
  let expected: string[] = [];
  const posting = vi.spyOn(RoomBox.prototype, "post").mockImplementationOnce(async function (this: RoomBox, line) {
    const result = await original.call(this, line);
    if (!laptop.locked(second)) {
      if (change === "cancel") finishJoinedPost(roomId, second, "cancelled");
      else changeJoinedPost(roomId, second, "new");
    }
    const queued = joinedOutbox(roomId).find((row) => row.sendId === second);
    expected = queued ? ["first", queued.text] : ["first"];
    return result;
  });
  try {
    await laptop.sync();
    await laptop.sync();
  } finally {
    posting.mockRestore();
  }
  expect(await reader.refresh()).toBe(200);
  expect(reader.lines.map((item) => item.line.text)).toEqual(expected);
});

it("supplies the quoted box message to the bot on the owner's second PC", async () => {
  const { reader, laptop, onClaim } = await setup();
  const start = deferred<string>();
  const turns = new MyRoomBotTurns({
    bot: (id) => ({ id, name: "Wink" }),
    busy: () => false,
    hasTask: () => true,
    createTask: (_bot, _title, claim) => { claim("task"); return { threadId: "task" }; },
    startTurn: async (_bot, _task, prompt) => start.resolve(prompt),
    readOnlyTurns: () => true,
    messagesFor: () => [],
    changed: vi.fn(), interrupt: vi.fn(),
    client: { botSend: vi.fn(), botPicture: vi.fn(), file: vi.fn() },
  });
  onClaim.mockImplementation((...args: Parameters<typeof turns.claimed>) => turns.claimed(...args));
  expect(await reader.post({ sendId, text: "Try pistachio." })).toBe(200);
  expect(await reader.refresh()).toBe(200);
  const replyToId = reader.lines[0]!.id;
  expect(await reader.post({ sendId: sendId + "-2", replyToId, text: "@Wink which flavor?" })).toBe(200);
  await laptop.sync();
  expect(onClaim).toHaveBeenCalledTimes(1);
  expect(await start.promise).toContain("pistachio");
});

it("recovers a lost claim reply if the live echo arrives first", async () => {
  const { roomId, state, reader, laptop, wake, onClaim, dispatch } = await setup();
  expect(await reader.post({ sendId, text: "@Wink hello" })).toBe(200);
  state.lost = "claim";
  await laptop.sync();
  await wake();
  const echo = recentRoomEntries(roomId, 1);
  addJoinedEntries(roomId, echo);
  laptop.final(echo);
  await laptop.sync();
  expect(onClaim.mock.calls.length + dispatch.mock.calls.length).toBe(1);
});

it("dispatches once when the room and thread saved but the ask did not", async () => {
  const { reader, boxes, wake, store, state, group, host, roomId, dispatch } = await setup();
  expect(await reader.post({ sendId, text: "@Wink hello" })).toBe(200);
  const mark = vi.spyOn(store, "patchGroup").mockImplementationOnce(() => {
    throw Object.assign(new Error("full"), { code: "ENOSPC" });
  });
  state.online = true;
  try {
    expect(await boxes.ready(group, host)).toBe(false);
  } finally {
    mark.mockRestore();
  }
  boxes.close();
  await wake();
  expect(recentRoomEntries(roomId, 2).map((row) => row.text)).toEqual(["@Wink hello"]);
  expect(store.messagesFor(group.threadId)).toHaveLength(1);
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it("hides the queued copy after an accepted box post lost its reply and the stream showed the line", async () => {
  const { roomId, state, laptop, wake } = await setup();
  keepJoinedPost(roomId, { sendId, text: "one" });
  state.lost = "post";
  await laptop.sync();
  await laptop.sync();
  await wake();
  const echo = recentRoomEntries(roomId, 1);
  expect(echo[0]?.text).toBe("one");
  addJoinedEntries(roomId, echo);
  laptop.final(echo);
  expect(joinedOutbox(roomId)).toEqual([]);
});

it("keeps an offline claim queued across a restart while the bot was busy before launch", async () => {
  const { roomId, reader, laptop, onClaim, bot, wake, dispatch } = await setup();
  const createTask = vi.fn(() => ({ threadId: "task" }));
  const launch = (busy: boolean) => {
    const turns = new MyRoomBotTurns({
      bot: (id) => ({ id, name: "Wink" }),
      busy: () => busy, hasTask: () => false, createTask,
      startTurn: vi.fn(), readOnlyTurns: () => true, messagesFor: () => [],
      changed: vi.fn(), interrupt: vi.fn(),
      client: { botSend: vi.fn(), botPicture: vi.fn(), file: vi.fn() },
    });
    onClaim.mockImplementation((...args: Parameters<typeof turns.claimed>) => turns.claimed(...args));
    turns.restarted();
    return turns;
  };
  const first = launch(true);
  expect(await reader.post({ sendId, text: "@Wink hello" })).toBe(200);
  await laptop.sync();
  expect(first.turn(roomId, bot)?.waiting).toBe(true);
  expect(createTask).not.toHaveBeenCalled();
  laptop.close();
  closeJoinedDb();
  const next = launch(false);
  laptop.start();
  await laptop.sync();
  await wake();
  next.caughtUp(roomId);
  expect(createTask.mock.calls.length + dispatch.mock.calls.length).toBe(1);
});

it("remembers a member added and removed during a single outage when home takes the room back", async () => {
  const { roomId, owner, laptop, pc, wake } = await setup();
  const other = pc();
  const secret = (await laptop.invite())!.code.split(".").at(-1)!;
  const fields = { name: "Kim", device: "laptop-0123456789" };
  const proof = boxProof(other.dir, owner.access.host(), roomId, "join", fields.device);
  const join = await laptop.join(secret, fields, proof);
  expect(join.status).toBe(200);
  const id = (join.body as { person: { id: string } }).person.id;
  expect(await laptop.remove(id)).toBe(true);
  await wake();
  expect(removedPeople(roomId)).toEqual([{ id, name: fields.name }]);
  const code = roomCode(roomId);
  expect(joinRoom(code.id, code.secret, ["Pat", "Wink"], fields, roomId)).toMatchObject({ ok: false, error: "removed" });
});

it("shows the current people after a removal and join with two lost replies", async () => {
  const { roomId, owner, laptop, pc, state, member } = await setup();
  state.lost = "roster";
  await laptop.remove(member.person.id);
  const secret = (await laptop.invite())!.code.split(".").at(-1)!;
  const fields = { name: "Kim", device: "laptop-0123456789" };
  const proof = boxProof(pc().dir, owner.access.host(), roomId, "join", fields.device);
  state.lost = "roster";
  await laptop.join(secret, fields, proof);
  const again = await laptop.join(secret, fields, proof);
  expect(again.status).toBe(200);
  await laptop.sync();
  expect(joinedRoom(roomId)?.state?.people.map((p) => p.name)).toEqual(["Kim"]);
});

it("keeps the one accepted claim if the bot becomes busy at launch", async () => {
  const { roomId, reader, laptop, onClaim, bot } = await setup();
  const createTask = vi.fn(() => ({ threadId: "task" })).mockImplementationOnce(() => {
    throw Object.assign(new Error("busy"), { code: "BOT_BUSY" });
  });
  const turns = new MyRoomBotTurns({
    bot: (id) => ({ id, name: "Wink" }),
    busy: () => false, hasTask: () => false, createTask,
    startTurn: vi.fn(), readOnlyTurns: () => true, messagesFor: () => [],
    changed: vi.fn(), interrupt: vi.fn(),
    client: { botSend: vi.fn(), botPicture: vi.fn(), file: vi.fn() },
  });
  onClaim.mockImplementation((...args: Parameters<typeof turns.claimed>) => turns.claimed(...args));
  expect(await reader.post({ sendId, text: "@Wink hello" })).toBe(200);
  await laptop.sync();
  expect(turns.turn(roomId, bot)?.waiting).toBe(true);
  turns.drain();
  expect(createTask).toHaveBeenCalledTimes(2);
  expect(onClaim).toHaveBeenCalledTimes(1);
});
