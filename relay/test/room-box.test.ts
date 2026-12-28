import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BOX_BYTES, signBox, verifyBox, type BoxAction, type BoxPost, type BoxRoster, type BoxView } from "../../shared/room-box.ts";
import { RoomBoxStore } from "../src/room-box.ts";
import { makePc, type Pc } from "./fixtures.ts";

const key = () => randomBytes(32).toString("base64url");
const box = key();
const home = makePc();
const other = makePc();
const writer = makePc();
const devices = [home, other, writer].map(({ pk }) => ({
  pk, seat: key(), owner: pk !== writer.pk, seal: `v1.${key()}.${key().slice(0, 16)}.${key()}`,
}));
const roster = (version = 1, members = devices): BoxRoster => ({ kind: "roster", version, devices: members, data: key(), admin: key() });
const line = (version = 1): BoxPost => ({ kind: "post", version, id: key(), data: key() });
const signed = <T extends BoxAction>(pc: Pc, action: T) => signBox(pc.privateKey, box, action);
const apply = (pc: Pc, action: BoxAction) => store.apply(signed(pc, action));
const read = (pc: Pc) => apply(pc, { kind: "read" }).body as BoxView;
const ack = (pc: Pc, through: number) => apply(pc, { kind: "ack", through });

let dir: string;
let store: RoomBoxStore;
let now: number;
let online: boolean;
const open = () => new RoomBoxStore(dir, () => now, (label) => online && label === home.label);
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "wink-room-box-"));
  now = Date.now();
  online = false;
  store = open();
  expect(apply(home, roster()).status).toBe(200);
});
afterEach(async () => {
  store?.close();
  await rm(dir, { recursive: true, force: true });
});

it("binds the action, box and signer and refuses extra fields", () => {
  const req = signed(writer, line());
  expect(verifyBox(req)).toBe(true);
  expect(store.apply({ ...req, box: key() }).status).toBe(403);
  expect(store.apply({ ...req, pk: home.pk }).status).toBe(403);
  expect(store.apply({ ...req, action: { ...req.action, data: key() } }).status).toBe(403);
  expect(store.apply(signed(writer, { ...line(), file: "private.png" })).status).toBe(403);
  expect(apply(makePc(), { kind: "read" }).status).toBe(403);
  expect(read(home).head).toBe(0);
});

it("keeps one order and receipts through a restart and the last reader's ack", async () => {
  const first = signed(writer, line());
  const second = signed(other, line());
  expect(store.apply(first)).toEqual({ status: 200, body: { seq: 1 } });
  expect(store.apply(second).body).toEqual({ seq: 2 });
  expect(read(home).lines).toEqual([{ seq: 1, at: now, request: first }, { seq: 2, at: now, request: second }]);
  expect(ack(home, 3).status).toBe(409);
  ack(home, 2);
  ack(writer, 2);
  ack(other, 1);
  store.close();
  store = open();
  expect(read(home).lines).toEqual([]);
  expect(read(other).lines.map((l) => l.seq)).toEqual([2]);
  expect((await readFile(join(dir, "room-box.sqlite"))).includes(first.action.data)).toBe(false);
  ack(other, 2);
  store.close();
  store = open();
  online = true;
  expect(store.apply(first)).toEqual({ status: 200, body: { seq: 1 } });
  expect(apply(writer, { ...first.action, data: key() }).status).toBe(409);
  expect(read(other)).toMatchObject({ head: 2, lines: [] });
});

it("accepts only the next authorized roster and skips old deliveries after rejoining", () => {
  const withoutWriter = devices.slice(0, 2);
  expect(apply(writer, roster(2)).status).toBe(403);
  expect(apply(home, roster(2, devices.slice(1))).status).toBe(403);
  expect(apply(other, roster(2, devices.slice(0, 1))).status).toBe(403);
  expect(apply(other, roster(2, devices.map((d) => ({ ...d, owner: true })))).status).toBe(403);
  expect(apply(home, roster(3)).status).toBe(409);
  expect(apply(writer, line()).status).toBe(200);
  expect(apply(other, roster(2, withoutWriter)).status).toBe(200);
  expect(apply(writer, { kind: "watch" }).status).toBe(403);
  expect(apply(other, line()).status).toBe(409);
  expect(apply(other, line(2)).status).toBe(200);
  expect(apply(home, roster(3)).status).toBe(200);
  expect(read(writer).lines).toEqual([]);
  expect(read(home).lines.map((l) => l.seq)).toEqual([1, 2]);
  expect(read(home).rosters.map((r) => r.action.version)).toEqual([1, 2, 3]);
});

it("keeps the original PC's batch closed to new bot claims before the receipt arrives", () => {
  const post = line();
  expect(apply(writer, post).status).toBe(200);
  online = true;
  expect(read(home).lines).toHaveLength(1);
  online = false;
  expect(apply(other, { kind: "claim", id: post.id, claim: key(), version: 1 }).status).toBe(409);
});

it("keeps a single owner's claim across wake and restart and allows only its one reply", () => {
  const post = line();
  const claim = { kind: "claim", id: post.id, claim: key(), version: 1 } as const;
  expect(apply(other, claim).status).toBe(409);
  expect(apply(writer, post).status).toBe(200);
  expect(apply(writer, claim).status).toBe(403);
  expect(apply(other, claim).status).toBe(200);
  store.close();
  store = open();
  expect(apply(other, claim).status).toBe(409);
  expect(apply(home, claim).status).toBe(409);
  online = true;
  expect(read(home).claims).toEqual([signed(other, claim)]);
  expect(apply(other, roster(2)).status).toBe(409);
  expect(apply(other, { ...claim, claim: key() }).status).toBe(409);
  expect(apply(other, line()).status).toBe(409);
  const reply = { ...line(), claim: claim.claim };
  expect(apply(writer, reply).status).toBe(403);
  expect(apply(home, reply).status).toBe(403);
  expect(apply(other, reply).status).toBe(200);
  expect(apply(other, { ...reply, id: key() }).status).toBe(409);
  expect(read(home).lines).toHaveLength(2);
  ack(home, 1);
  online = false;
  expect(apply(other, { ...claim, claim: key() }).status).toBe(409);
});

it("lets a full group remove its last absent reader", () => {
  const post = { ...line(), data: "" };
  const used = JSON.stringify(read(home).rosters[0]).length + JSON.stringify(signed(writer, post)).length;
  expect(apply(writer, { ...post, data: "a".repeat(BOX_BYTES - used) }).status).toBe(200);
  ack(home, 1);
  ack(other, 1);
  expect(apply(other, roster(2, devices.slice(0, 2))).status).toBe(200);
  expect(apply(writer, { kind: "read" }).status).toBe(403);
  expect(apply(other, line(2)).body).toEqual({ seq: 2 });
});

it("rolls back a failed disk commit with its receipt and sequence", () => {
  const run = DatabaseSync.prototype.exec;
  const fail = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
    if (sql === "COMMIT") throw Object.assign(new Error("full"), { errcode: 13 });
    run.call(this, sql);
  });
  const post = line();
  try {
    expect(apply(writer, post).status).toBe(507);
  } finally {
    fail.mockRestore();
  }
  expect(read(home)).toMatchObject({ head: 0, lines: [] });
  expect(apply(writer, post).body).toEqual({ seq: 1 });
  expect(read(home).lines).toHaveLength(1);
});

it("refuses overflow without advancing the head and expires idle ciphertext at 30 days", async () => {
  const first = { ...line(), data: "a".repeat(BOX_BYTES / 2) };
  expect(apply(writer, first).status).toBe(200);
  expect(apply(writer, { ...first, id: key() }).status).toBe(507);
  now += 30 * 86_400_000 - 1;
  expect(read(home).lines).toHaveLength(1);
  now++;
  store.prune();
  expect((await readFile(join(dir, "room-box.sqlite"))).includes(first.data.slice(0, 256))).toBe(false);
  expect(read(home)).toMatchObject({ head: 1, lines: [] });
  expect(apply(writer, first).body).toEqual({ seq: 1 });
  expect(apply(writer, { ...first, id: key() }).body).toEqual({ seq: 2 });
  now += 30 * 86_400_000;
  expect(read(home).lines).toEqual([]);
});
