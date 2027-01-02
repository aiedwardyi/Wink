import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { RoomBoxStore } from "../../relay/src/room-box.ts";
import { DATA_DIR } from "../config.ts";
import { loadOrCreateIdentity } from "../phone-relay/store.ts";
import { Store } from "../store.ts";
import { removeTestData } from "../testing/test-home.ts";
import { closeAsksDb, configureRoomAsks, roomAsks, type HostedGroup } from "./asks.ts";
import { GuestBox } from "./box-guest.ts";
import { HomeBoxes } from "./box-home.ts";
import { boxProof, openRoomBox } from "./box-link.ts";
import { addPerson, closeRoomsDb, createRoom, recentRoomEntries, roomJoins } from "./db.ts";
import { GuestClient } from "./guest-client.ts";
import { closeInvitesDb, guestByKey, joinRoom, ownerRoomCode, roomCode } from "./invites.ts";
import { addJoinedEntries, canChangePost, closeJoinedDb, joinedOutbox, joinedRoom, keepJoinedPost, pinJoinedBox, saveJoined, setJoinedState } from "./joined.ts";
import type { BoxTransport } from "./room-box.ts";
import { hostedSend } from "./send.ts";

let group: HostedGroup;
let member: { kind: "person"; id: string };
let store: Store;
let bot: string;
const sendId = "writer-0123456789";
const id = "b".repeat(43);

beforeEach(() => {
  removeTestData(DATA_DIR);
  store = new Store(() => ({ instanceId: "fake", model: "m" }));
  bot = store.patchBot(store.createBot().id, { name: "Wink" })!.id;
  group = store.createGroup("Crew", [bot], false, undefined, undefined, { roomId: createRoom("Crew").id }) as HostedGroup;
  member = { kind: "person", id: addPerson(group.hosted.roomId, "Mina", ["Wink"]).id };
  configureRoomAsks({ store, hostName: () => "Edward", instance: () => null, dispatch: vi.fn(), stopTurn: vi.fn(), endSession: vi.fn() });
});

afterEach(() => {
  configureRoomAsks(null);
  closeAsksDb();
  closeInvitesDb();
  closeRoomsDb();
  closeJoinedDb();
});

it("gives the signed line its original ID so the copy in the room replaces it", () => {
  const entry = hostedSend(group, member, "line", undefined, sendId, [], undefined, undefined, [], undefined, { id, claimed: [] }).entry;
  expect(entry.id).toBe(id);
  expect(store.messagesFor(group.threadId)).toMatchObject([{ roomEntryId: id, sendId }]);
  expect(recentRoomEntries(group.hosted.roomId, 10)).toEqual([entry]);
});

it("leaves a bot claimed on the owner's other PC alone at wake", () => {
  hostedSend(group, member, "@Wink hello", undefined, sendId, [], undefined, undefined, [], undefined, { id, claimed: [bot] });
  expect(roomAsks(group.hosted.roomId, ["queued", "running", "held"])).toEqual([]);
});

it("keeps the waiting line when neither a new door nor a box is available", async () => {
  const { roomId } = group.hosted;
  const me = { id: member.id, name: "Mina" };
  saveJoined(roomId, "abcdefghijklmnop.wink.test", me, "wkg_" + "k".repeat(43));
  setJoinedState(roomId, { me, roomName: "Crew", version: 1, instructions: "", people: [me], host: "Edward", bots: [] });
  const client = new GuestClient({
    bases: () => ["wink.test"], joiner: () => ({ name: "Mina", device: "pc-mina-0123456789" }),
    https: { lookup: (_host, _options, done) => done(new Error("offline"), "", 4) },
  });
  try {
    expect(await client.send(roomId, "still here", undefined, sendId)).toMatchObject({ ok: true, value: null });
    expect(client.room(roomId)?.outbox).toMatchObject([{ text: "still here" }]);
  } finally {
    client.stop();
  }
});

function pc(name: string) {
  const dir = join(DATA_DIR, name);
  mkdirSync(dir, { recursive: true });
  const identity = loadOrCreateIdentity(dir);
  return { dir, identity, host: () => `${identity.label}.wink.test` };
}

async function crew(owner = false) {
  const home = pc("first");
  const other = pc("second");
  const third = pc("third");
  const { roomId } = group.hosted;
  const device = "other-pc-0123456789";
  const host = home.host();
  const code = owner ? ownerRoomCode(roomId, device) : roomCode(roomId);
  const result = joinRoom(code.id, code.secret, ["Wink"], { device, name: "Rin" });
  if (!result.ok) throw new Error(result.error);
  const { person, key } = result;
  const me = { id: person.id, name: person.name, ...(owner && { host: true as const }) };
  const state = { online: true, full: false, unavailable: false, reads: 0 };
  const relay = new RoomBoxStore(":memory:", Date.now, () => state.online);
  const transport = (): BoxTransport => ({
    async call(request) {
      if (state.unavailable) return { status: 404, body: {} };
      if (request.action.kind === "post" && state.full) return { status: 507, body: {} };
      if (request.action.kind === "read") state.reads++;
      return relay.apply(request);
    },
    watch() {},
  });
  const remove = vi.fn(() => true);
  const boxes = new HomeBoxes({ ...home, transport }, remove);
  expect(await boxes.ready(group, host)).toBe(true);
  const header = boxProof(other.dir, host, roomId, me.id, device);
  expect(await boxes.enroll(group, person, host, "someone-else-0123456", header)).toBeUndefined();
  expect(await boxes.enroll(group, person, host, device, header)).toBe(home.identity.pk);
  saveJoined(roomId, host, me, key, `wkr1:${host}:${code.id}.${code.secret}`);
  setJoinedState(roomId, {
    me, host: "Edward", roomName: "Crew", instructions: "", version: 1, people: [{ id: member.id, name: "Mina", works: false }],
    bots: [{ id: bot, name: "Wink", color: "teal" }], hostSeats: owner ? [me.id] : [], botSyncIds: { [bot]: "synced" },
  });
  pinJoinedBox(roomId, home.identity.pk);
  const onClaim = vi.fn();
  const access = { ...other, transport };
  const guest = new GuestBox(roomId, access, { localBotId: () => "local", onClaim }, vi.fn(), () => !state.online);
  guest.start();
  const wake = async () => {
    state.online = true;
    boxes.close();
    expect(await boxes.ready(group, host)).toBe(true);
  };
  state.online = false;
  const close = () => { guest.close(); boxes.close(); relay.close(); };
  return { roomId, guest, onClaim, state, access, host, home, third, wake, close, remove, boxes, me, device };
}

it("keeps a full box at the writer, saves one copy on wake and carries the read mark over", async () => {
  const { roomId, guest, state, wake, close, boxes, host } = await crew();
  try {
    const post = { sendId, text: "when you get back" };
    keepJoinedPost(roomId, post);
    state.full = true;
    await guest.sync();
    expect(guest.isFull(sendId)).toBe(true);
    expect(guest.locked(sendId)).toBeFalsy();
    expect(canChangePost(roomId, sendId)).toBe(true);
    expect(joinedOutbox(roomId)).toMatchObject([post]);
    state.full = false;
    await guest.sync();
    await guest.sync();
    const room = joinedRoom(roomId)!;
    const provisional = guest.view(room);
    expect(provisional).toMatchObject([{ text: post.text }]);
    expect(guest.locked(sendId)).toBe(true);
    expect(canChangePost(roomId, sendId)).toBe(false);
    expect(guest.read(room, provisional[0]!.seq)).toBe(true);
    await wake();
    await wake();
    const entries = recentRoomEntries(roomId, 10);
    expect(entries).toMatchObject([{ id: provisional[0]!.id, text: post.text }]);
    addJoinedEntries(roomId, entries);
    guest.final(entries);
    expect(guest.view(room)).toEqual([]);
    const reads = state.reads;
    expect(await boxes.ready(group, host)).toBe(true);
    expect(state.reads).toBe(reads);
  } finally {
    close();
  }
});

it("leaves the line on this PC when a relay does not know boxes or it has a picture", async () => {
  const { roomId, guest, state, close } = await crew();
  try {
    const post = { sendId, text: "photo", fileIds: ["a-file"] };
    keepJoinedPost(roomId, post);
    state.unavailable = true;
    await guest.sync();
    state.unavailable = false;
    await guest.sync();
    expect(guest.view(joinedRoom(roomId)!)).toEqual([]);
    expect(joinedOutbox(roomId)).toMatchObject([{ sendId, text: "photo" }]);
    expect(guest.locked(sendId)).toBeFalsy();
    expect(await guest.invite()).toBeUndefined();
  } finally {
    close();
  }
});

it("lets the proven owner finish on this PC even when the first wakes mid-answer", async () => {
  const { roomId, guest, close, wake, onClaim } = await crew(true);
  try {
    keepJoinedPost(roomId, { sendId, text: "@Wink hello" });
    await guest.sync();
    await guest.sync();
    await guest.sync();
    expect(onClaim).toHaveBeenCalledTimes(1);
    const question = onClaim.mock.calls[0]![1];
    expect(onClaim.mock.calls[0]!.slice(0, 4)).toEqual([roomId, expect.objectContaining({ text: "@Wink hello" }), bot, "local"]);
    expect(onClaim.mock.calls[0]![5]()).toBe(true);
    await wake();
    expect(roomAsks(roomId, ["queued", "running", "held"])).toEqual([]);
    guest.final(recentRoomEntries(roomId, 10));
    expect(await guest.reply(bot, question.id, "done")).toBe(true);
    await wake();
    expect(recentRoomEntries(roomId, 10).map((entry) => entry.text)).toEqual(["@Wink hello", "done"]);
  } finally {
    close();
  }
});

it("takes a new seat back home and cuts its old keys off when removed", async () => {
  const { roomId, guest, close, wake, third, access, home, host, state, remove } = await crew(true);
  const reader = openRoomBox({ ...third, transport: access.transport }, roomId, host, home.identity.pk)!;
  try {
    keepJoinedPost(roomId, { sendId, text: "before Tom" });
    await guest.sync();
    const invitation = await guest.invite();
    const secret = invitation!.code.split(".").at(-1)!;
    const fields = { name: "Tom", device: "third-012345678901" };
    const proof = boxProof(third.dir, access.host(), roomId, "join", fields.device);
    expect((await guest.join("wrong", fields, proof)).status).toBe(403);
    const joined = await guest.join(secret, fields, proof);
    expect(joined.status).toBe(200);
    const body = joined.body as { person: { id: string }; key: string };
    keepJoinedPost(roomId, { sendId: sendId + "-2", text: "after Tom" });
    await guest.sync();
    expect(await reader.refresh()).toBe(200);
    expect(reader.lines.map(item => item.line.text)).toEqual(["after Tom"]);
    await wake();
    expect(guestByKey(body.key)?.person.id).toBe(body.person.id);
    const entries = recentRoomEntries(roomId, 10);
    expect(entries.map(entry => entry.text)).toEqual(["before Tom", "after Tom"]);
    expect(roomJoins(roomId)).toMatchObject([{ personId: body.person.id, name: fields.name, afterId: entries[0]!.id }]);
    state.online = false;
    expect(await guest.remove(body.person.id)).toBe(true);
    keepJoinedPost(roomId, { sendId: sendId + "-3", text: "after" });
    await guest.sync();
    expect(await reader.refresh()).toBe(403);
    expect(reader.lines.map(item => item.line.text)).toEqual(["after Tom"]);
    await wake();
    expect(remove).toHaveBeenCalledWith(roomId, body.person.id);
  } finally {
    reader.close();
    close();
  }
});
