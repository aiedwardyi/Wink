import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { RoomBoxStore } from "../../relay/src/room-box.ts";
import { signBox, type BoxView } from "../../shared/room-box.ts";
import { DATA_DIR } from "../config.ts";
import { loadOrCreateIdentity } from "../phone-relay/store.ts";
import { removeTestData } from "../testing/test-home.ts";
import { boxClaim, boxId, boxLineId, RoomBox, type BoxLine } from "./room-box.ts";
import { seatKey } from "./seat-key.ts";

function device(root: string, i: number) {
  const dir = join(root, String(i));
  mkdirSync(dir);
  const key = loadOrCreateIdentity(dir);
  const member = { pk: key.pk, seat: seatKey(dir), id: i ? `seat-${i}` : "host", name: `Alex ${i}`, owner: i < 2 };
  return { dir, key, member };
}

let root: string;
let devices: ReturnType<typeof device>[];
beforeAll(() => {
  mkdirSync(DATA_DIR, { recursive: true });
  root = mkdtempSync(join(DATA_DIR, "box-handoff-"));
  devices = Array.from({ length: 6 }, (_, i) => device(root, i));
});
afterAll(() => {
  if (root) removeTestData(root);
});

it.each(Array.from({ length: 200 }, (_, i) => i))("two bots finish across a handoff with a late read, story %i", async (seed) => {
  const room = `handoff-${seed}`;
  const pcs = devices.slice(0, 3 + seed % 4);
  const members = pcs.map((pc) => pc.member);
  const out = 2 + Math.floor(seed / 4) % (pcs.length - 2);
  const keep = members.filter((_, i) => i !== out);
  const box = boxId(members[0].pk, room);
  const read = (i: number) => signBox(pcs[i].key.privateKey, box, { kind: "read" });
  const admin = { joined: [], barred: [], removed: [] };
  const bots = seed % 8 < 4 ? ["atlas", "violet"] : ["violet", "atlas"];
  const lost = Math.floor(seed / 8) % 3;
  const after = Math.floor(seed / 24) % 2 === 1;
  let now = 1_800_000_000_000 + seed;
  let online = false;
  const relay = new RoomBoxStore(":memory:", () => now, () => online);
  let skew = 0;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now + skew);
  let late: BoxView | undefined;
  let drop = false;
  const open = (i: number) => new RoomBox(pcs[i].dir, pcs[i].key, room, members[0].pk, {
    async call(request) {
      if (late && request.action.kind === "read") {
        const body = late;
        late = undefined;
        return { status: 200, body };
      }
      if (drop && request.action.kind === "post") {
        drop = false;
        if (after) relay.apply(request);
        return { status: 503, body: {} };
      }
      return relay.apply(request);
    },
    watch() {},
  });
  const clients = pcs.map((_, i) => open(i));
  const at = (i: number) => {
    skew = Math.round(300_000 * ((i + seed) % pcs.length) / (pcs.length - 1)) - 150_000;
    return clients[i];
  };
  const expected: string[][] = [];
  const write = async (i: number, line: BoxLine) => {
    drop = i === 1 && expected.length - 1 === lost;
    if (drop) expect(await at(i).post(line)).toBe(503);
    expect(await at(i).post(line)).toBe(200);
    expected.push([members[i].id, line.text, line.botId ?? "", line.replyToId ?? ""]);
  };
  try {
    expect(await at(0).update(members, admin)).toBe(200);
    expect(await at(out).refresh()).toBe(200);
    const sendId = "same-send-id-across-writers";
    const id = boxLineId(room, members[out].id, sendId);
    await write(out, { sendId, text: "Questions for both", mentionIds: bots });
    expect(await at(1).refresh()).toBe(200);
    const before = relay.apply(read(1)).body as BoxView;
    const deliverLateRead = async (step: number) => {
      if (Math.floor(seed / 48) !== step) return;
      late = before;
      await at(1).refresh();
      expect(late).toBeUndefined();
      expect(at(1).version).toBe(2);
      expect(at(1).members.some((m) => m.pk === members[out].pk)).toBe(false);
    };
    expect(await at(out).claim(id, bots[0])).toBe(false);
    for (const bot of bots) expect(await at(1).claim(id, bot)).toBe(true);
    expect(await at(1).update(keep, { ...admin, removed: [members[out].id] })).toBe(200);
    await deliverLateRead(0);
    await write(1, { sendId, text: "Only the remaining group" });
    await deliverLateRead(1);
    online = true;
    expect(await at(0).refresh()).toBe(200);
    expect(at(0).lines[0].claimed.slice().sort()).toEqual(bots.map((bot) => boxClaim(id, bot)).sort());
    const through = at(0).lines[1].seq;
    expect(await at(0).ack(through)).toBe(200);
    for (const [n, bot] of bots.entries()) {
      expect(await at(0).claim(id, bot)).toBe(false);
      await write(1, { sendId: `answer-for-${bot}`, text: `Answer from ${bot}`, botId: bot, replyToId: id });
      online = !online;
      await deliverLateRead(2 + n);
    }
    expect(drop).toBe(false);
    now += 14 * 86_400_000;
    const current = relay.apply(read(1)).body as BoxView;
    expect(current.lines).toHaveLength(4);
    expect((relay.apply(read(0)).body as BoxView).lines.map((line) => line.seq)).toEqual(current.lines.slice(2).map((line) => line.seq));
    clients[0].close();
    clients[0] = open(0);
    expect(at(0).lines).toHaveLength(2);
    await deliverLateRead(4);
    expect(await at(out).refresh()).toBe(403);
    late = current;
    await at(out).refresh();
    expect(late).toBeUndefined();
    expect(at(out).lines.every((line) => line.id === id)).toBe(true);
    const order = current.lines.map((line) => line.seq);
    expect(new Set(order).size).toBe(4);
    for (let n = 0; n < pcs.length; n++) {
      const i = (seed + n) % pcs.length;
      if (i === out) continue;
      expect(await at(i).refresh()).toBe(200);
      expect(at(i).lines.map(({ member, line }) => [member.id, line.text, line.botId ?? "", line.replyToId ?? ""])).toEqual(expected);
      expect(at(i).lines.map((line) => line.seq)).toEqual(order);
      expect(await at(i).ack(order[3])).toBe(200);
      await at(i).ack(order[0]);
      expect((relay.apply(read(i)).body as BoxView).lines).toEqual([]);
    }
  } finally {
    clock.mockRestore();
    for (const pc of clients) pc.close();
    relay.close();
  }
});
