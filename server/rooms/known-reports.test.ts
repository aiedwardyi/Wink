// Who may vouch for a report's sender: a member's PC, by its own signature, to the one host and group it signed for.
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { labelForPublicKey, newNonce, rawPublicKey, signAuth, signMember } from "../../shared/relay-protocol.ts";
import { DATA_DIR } from "../config.ts";
import { listenLocal } from "../phone-relay/testing/net.ts";
import { Store } from "../store.ts";
import { closeAsksDb } from "./asks.ts";
import { unshareLeft } from "./bot-sharing.ts";
import { closeRoomsDb, createRoom, setPersonWorks } from "./db.ts";
import { configureRoomDoor, handleRoomDoor, removeRoomPerson, shareRoomBot } from "./door.ts";
import { closeInvitesDb, createInvite, joinRoom, memberLabels, roomCode } from "./invites.ts";
import { closeJoinedDb, joinedRoom, saveJoined, setJoinedState, type JoinedState } from "./joined.ts";
import { addTeamBot } from "./team-bots.ts";
import { evalSlice, sliceBetween } from "../testing/source-slice.ts";
import { removeTestData } from "../testing/test-home.ts";

const HOST = "abcdefghijklmnop";
const OTHER_HOST = "ponmlkjihgfedcba";
const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");

let server: Server;
let port = 0;
let store: Store;

beforeAll(async () => {
  server = createServer((req, res) => void handleRoomDoor(req, res, { host: HOST + ".wink.test", peer: "203.0.113.7" }));
  port = await listenLocal(server);
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const close = () => {
  configureRoomDoor(null);
  closeAsksDb();
  closeInvitesDb();
  closeRoomsDb();
  closeJoinedDb();
};
beforeEach(() => {
  close();
  removeTestData(DATA_DIR);
  mkdirSync(DATA_DIR, { recursive: true });
  store = new Store(() => ({ instanceId: "fake", model: "m" }));
  configureRoomDoor({ store, hostName: () => "Ada" });
});
afterEach(() => {
  server.closeAllConnections();
  close();
});

function identity() {
  const { privateKey } = generateKeyPairSync("ed25519");
  const raw = rawPublicKey(privateKey);
  return { privateKey, pk: raw.toString("base64url"), label: labelForPublicKey(raw) };
}

/** A group with one of the host's own bots, which its owner has not shared. */
const team = (name = "Team") => {
  const roomId = createRoom(name).id;
  store.createGroup(name, [store.createBot({ name: name + " bot" }, { seedMessages: false }).id], false, undefined, undefined, { roomId });
  return roomId;
};
const groupOf = (roomId: string) => store.groups.find((group) => group.hosted?.roomId === roomId)!;
const labels = (...roomIds: string[]) => memberLabels(roomIds.map((roomId) => ({ roomId, botIds: groupOf(roomId).memberIds })));

/** Joins as a member the host lets make bots work. */
function member(roomId: string, device: string, works = true) {
  const { id, secret } = roomCode(roomId);
  const joined = joinRoom(id, secret, ["Ada"], { name: "Ben", device }, device);
  if (!joined.ok) throw new Error(joined.error);
  if (works) setPersonWorks(roomId, joined.person.id, true);
  return { key: joined.key, id: joined.person.id, device };
}

/** Opens the member's stream, as its PC does after joining; the status once the host answered. */
const connect = (roomId: string, who: { key: string; device: string }, proof?: string | null) => new Promise<number>((resolve, reject) => {
  const req = request({ host: "127.0.0.1", port, path: "/room/v1/rooms/" + roomId + "/stream?after=0", agent: false,
    headers: { authorization: "Bearer " + who.key, "x-wink-device": who.device, ...(proof ? { "x-wink-member": proof } : {}) } }, (res) => {
    resolve(res.statusCode ?? 0);
    req.destroy();
  });
  req.on("error", reject);
  req.end();
});

const BEN = "pc-ben-0123456789abcdef", BEN_2 = "pc-ben2-0123456789abcdef", EVE = "pc-eve-0123456789abcdef";

it("keeps the label of each PC of a member, and lets a PC that sends no proof in as before", async () => {
  const roomId = team(), ben = member(roomId, BEN), first = identity(), second = identity();
  expect(await connect(roomId, ben)).toBe(200);
  expect(labels(roomId)).toEqual([]);
  expect(await connect(roomId, ben, signMember(first.privateKey, HOST, roomId, ben.id))).toBe(200);
  expect(await connect(roomId, { ...ben, device: BEN_2 }, signMember(second.privateKey, HOST, roomId, ben.id))).toBe(200);
  expect(labels(roomId)).toEqual([first.label, second.label].sort());
  expect(memberLabels([])).toEqual([]);
});

it("takes no proof made for another group", async () => {
  const a = team("A"), b = team("B"), inA = member(a, BEN), inB = member(b, BEN), ben = identity();
  const proof = signMember(ben.privateKey, HOST, a, inA.id);
  expect(await connect(b, inB, proof)).toBe(200);
  expect(labels(a, b)).toEqual([]);
  expect(await connect(a, inA, proof)).toBe(200);
  expect(labels(a, b)).toEqual([ben.label]);
});

it("takes no proof made for another host", async () => {
  const roomId = team(), ben = member(roomId, BEN), pc = identity();
  await connect(roomId, ben, signMember(pc.privateKey, OTHER_HOST, roomId, ben.id));
  expect(labels(roomId)).toEqual([]);
});

it("takes no proof another member shows, and none with somebody else's public key", async () => {
  const roomId = team(), ben = member(roomId, BEN), eve = member(roomId, EVE), bens = identity(), eves = identity();
  await connect(roomId, eve, signMember(bens.privateKey, HOST, roomId, ben.id));
  await connect(roomId, eve, bens.pk + "." + signMember(eves.privateKey, HOST, roomId, eve.id)!.split(".")[1]);
  await connect(roomId, eve, bens.pk + "." + signAuth(bens.privateKey, newNonce(), bens.label));
  await connect(roomId, eve, bens.pk);
  expect(labels(roomId)).toEqual([]);
});

it("drops a member who is read-only, was removed or left, after the proof", async () => {
  const roomId = team(), ben = member(roomId, BEN, false), pc = identity();
  await connect(roomId, ben, signMember(pc.privateKey, HOST, roomId, ben.id));
  expect(labels(roomId)).toEqual([]);
  setPersonWorks(roomId, ben.id, true);
  expect(labels(roomId)).toEqual([pc.label]);
  setPersonWorks(roomId, ben.id, false);
  expect(labels(roomId)).toEqual([]);
  setPersonWorks(roomId, ben.id, true);
  removeRoomPerson(roomId, ben.id);
  expect(labels(roomId)).toEqual([]);
});

it("gives a removed member's label to nobody who takes over their device id", async () => {
  const roomId = team(), ben = member(roomId, BEN), pc = identity();
  await connect(roomId, ben, signMember(pc.privateKey, HOST, roomId, ben.id));
  removeRoomPerson(roomId, ben.id);
  const { invite, secret } = createInvite(roomId, "Eve", ["Ada"]);
  const eve = joinRoom(invite.id, secret, ["Ada"], { device: BEN }, "eve");
  if (!eve.ok) throw new Error(eve.error);
  setPersonWorks(roomId, eve.person.id, true);
  expect(labels(roomId)).toEqual([]);
});

it("compares the known members on a group's change only while a sync folder is set", () => {
  const profileSyncSettings: { folder?: string } = {}, hostedMemberLabels = vi.fn(() => ["new"]), publishDeviceRecord = vi.fn();
  let changed = (_change: { type: string }) => {};
  evalSlice({ store: { onChange: (told: typeof changed) => { changed = told; } }, profileSyncSettings, hostedMemberLabels, publishDeviceRecord },
    sliceBetween(source, "let publishedLabels", "/** What this PC starts on GitHub activity", "server/index.ts"), "the group listener");
  changed({ type: "group" });
  expect([hostedMemberLabels, publishDeviceRecord].map((each) => each.mock.calls.length)).toEqual([0, 0]);
  profileSyncSettings.folder = "folder";
  changed({ type: "group" });
  expect([hostedMemberLabels, publishDeviceRecord].map((each) => each.mock.calls.length)).toEqual([1, 1]);
});

it("counts nobody a host of a joined group vouches for", () => {
  const stranger = identity().label;
  saveJoined("joined", OTHER_HOST + ".wink.test", { id: "me", name: "Ada" }, "wkg_" + "k".repeat(43));
  // SAFETY: what a host that lies could send beside the real state.
  setJoinedState("joined", { version: 1, roomName: "Theirs", instructions: "", host: "Eve", me: { id: "me", name: "Ada" }, bots: [], memberLabels: [stranger],
    people: [{ id: "p2", name: "Mal", works: true, label: stranger, memberLabels: [stranger] }] } as unknown as JoinedState);
  expect(joinedRoom("joined")?.status).toBe("joined");
  const vouched = evalSlice<() => string[]>({ store, memberLabels }, sliceBetween(source, "const hostedMemberLabels =", "let publishedLabels", "server/index.ts") + "return hostedMemberLabels;", "hostedMemberLabels");
  store.createGroup("Own", [], false);
  expect(vouched()).toEqual([]);
});

/** A new member, whose older switch is off and stays off, with the proof of their PC. */
async function newcomer(roomId: string) {
  const ben = member(roomId, BEN, false), pc = identity();
  await connect(roomId, ben, signMember(pc.privateKey, HOST, roomId, ben.id));
  return { ...ben, label: pc.label };
}

it("counts a new member once the owner shares a bot there, and tells it at once", async () => {
  const roomId = team(), [bot] = groupOf(roomId).memberIds, ben = await newcomer(roomId);
  const told: string[][] = [];
  store.onChange((change) => { if (change.type === "group") told.push(labels(roomId)); });
  expect(labels(roomId)).toEqual([]);
  expect(shareRoomBot(roomId, "host", bot!, true)).toBe(true);
  expect(told.at(-1)).toEqual([ben.label]);
  expect(shareRoomBot(roomId, "host", bot!, false)).toBe(true);
  expect(told.at(-1)).toEqual([]);
  shareRoomBot(roomId, "host", bot!, true);
  removeRoomPerson(roomId, ben.id);
  expect(told.at(-1)).toEqual([]);
});

it("counts nobody for a bot turned off again, though the older switch is on", async () => {
  const roomId = team(), [bot] = groupOf(roomId).memberIds, ben = await newcomer(roomId);
  setPersonWorks(roomId, ben.id, true);
  expect(labels(roomId)).toEqual([ben.label]);
  shareRoomBot(roomId, "host", bot!, false);
  expect(labels(roomId)).toEqual([]);
});

it("counts nobody once the shared bot is out of the group", async () => {
  const roomId = team(), group = groupOf(roomId), [bot] = group.memberIds, ben = await newcomer(roomId);
  const other = store.createBot({ name: "Other" }, { seedMessages: false });
  store.patchGroup(group.id, { memberIds: [bot!, other.id] });
  shareRoomBot(roomId, "host", bot!, true);
  expect(labels(roomId)).toEqual([ben.label]);
  unshareLeft(roomId, [bot!]);
  store.patchGroup(group.id, { memberIds: [other.id] });
  expect(labels(roomId)).toEqual([]);
  store.patchGroup(group.id, { memberIds: [bot!, other.id] });
  expect(labels(roomId)).toEqual([]);
});

it("counts nobody for a teammate's own shared bot alone", async () => {
  const roomId = team(), ben = await newcomer(roomId);
  const bens = addTeamBot(roomId, ben.id, "Beta", "blue", ["Ada", "Ben"]);
  expect(shareRoomBot(roomId, ben.id, bens.id, true)).toBe(true);
  expect(labels(roomId)).toEqual([]);
});
