import { AsyncLocalStorage } from "node:async_hooks";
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
  const identity = loadOrCreateIdentity(dir);
  return { dir, identity, pk: identity.pk, seat: seatKey(dir), id: i ? `person-${i}` : "host" };
}

let root: string;
let devices: ReturnType<typeof device>[];
const offset = new AsyncLocalStorage<number>();
const clean = { lost: 0, twice: 0, wrongOrder: 0, answeredTwice: 0, removedReads: 0 };
const totals = { ...clean, stories: 0, lostClaimResponses: 0 };

beforeAll(() => {
  mkdirSync(DATA_DIR, { recursive: true });
  root = mkdtempSync(join(DATA_DIR, "room-box-stories-"));
  devices = Array.from({ length: 6 }, (_, i) => device(root, i));
});

afterAll(() => {
  offset.disable();
  if (root) removeTestData(root);
  console.log("Room box stories", totals);
});

it.each(Array.from({ length: 1_000 }, (_, i) => i))("keeps one group history across a cut, story %i", async (seed) => {
  const room = `story-${seed}`;
  const size = 3 + seed % 4;
  const out = size - 1;
  const other = size > 3 ? 2 : 1;
  const pcs = devices.slice(0, size);
  const members = pcs.map(({ pk, seat, id }, i) => ({ pk, seat, id, name: `Person ${i}`, owner: i <= other }));
  const scenario = Math.floor(seed / 8);
  const steps = 17 + 2 * (size - 1);
  const cut = scenario % steps;
  const after = seed % 8 >= 4;
  const variant = Math.floor(scenario / steps);
  const clocks = pcs.map((_, i) => ((i + scenario) % size) * 300_000 / (size - 1) - 150_000);
  let now = 1_800_000_000_000 + seed;
  let online = false;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now + (offset.getStore() ?? 0));
  const relay = new RoomBoxStore(":memory:", () => now, () => online);
  const sent = new Map<string, string>();
  const committed = new Map<string, number>();
  const score = { ...clean };
  let grants = 0;
  let lostGrant = false;
  let step = 0;
  let disconnect = -1;
  let interrupted = false;
  const open = (i: number) => new RoomBox(pcs[i].dir, pcs[i].identity, room, pcs[0].pk, {
    async call(request) {
      const drop = disconnect === i;
      if (drop) {
        interrupted = true;
        disconnect = -1;
        if (!after) return { status: 503, body: {} };
      }
      const result = relay.apply(request);
      if (result.status === 200 && request.action.kind === "claim") {
        grants++;
        if (drop) lostGrant = true;
      }
      if (result.status === 200 && request.action.kind === "post") {
        const { id } = request.action;
        const { seq } = result.body as { seq: number };
        if (committed.has(id) && committed.get(id) !== seq) score.twice++;
        committed.set(id, seq);
      }
      return drop ? { status: 503, body: {} } : result;
    },
    watch() {},
  });
  const clients = pcs.map((_, i) => open(i));
  const run = <T>(i: number, action: (pc: RoomBox) => Promise<T>) => offset.run(clocks[i], () => action(clients[i]));
  const attempt = <T>(i: number, action: (pc: RoomBox) => Promise<T>) => {
    if (step++ === cut) disconnect = i;
    return run(i, action);
  };
  const reopen = (i: number) => {
    clients[i].close();
    clients[i] = open(i);
  };
  const deliver = async (i: number, action: (pc: RoomBox) => Promise<number>, status = 200) => {
    let result = await attempt(i, action);
    if (result === 503) {
      reopen(i);
      result = await run(i, action);
    }
    expect(result).toBe(status);
  };
  const roster = async (i: number, version: number) => {
    const keep = version === 1 ? members : members.slice(0, out);
    const admin = { joined: [], barred: [], removed: version === 1 ? [] : [pcs[out].id] };
    const update = (pc: RoomBox) => pc.update(keep, admin);
    const result = await attempt(i, update);
    if (result === 503) {
      reopen(i);
      await run(i, (pc) => pc.refresh());
      if (clients[i].version !== version) expect(await run(i, update)).toBe(200);
    } else expect(result).toBe(200);
    expect(clients[i].version).toBe(version);
  };
  const read = (i: number) => deliver(i, (pc) => pc.refresh());
  const post = (i: number, line: BoxLine) => {
    sent.set(boxLineId(room, pcs[i].id, line.sendId), line.text);
    return deliver(i, (pc) => pc.post(line));
  };
  try {
    await roster(0, 1);
    await read(out);
    await read(1);
    const sendId = "shared-send-id-01";
    const question = boxLineId(room, pcs[out].id, sendId);
    const bot = "helper";
    const writers = variant % 2 ? [out, 1] : [1, out];
    await Promise.all(writers.map((i) => post(i, i === out
      ? { sendId, text: "Please check", mentionIds: [bot] }
      : { sendId, text: "I am here" })));
    await read(1);
    await read(other);
    await read(out);
    expect(clients[out].lines).toHaveLength(2);
    const before = new Set(sent.keys());
    const contenders = variant % 4 < 2 ? [1, other] : [other, 1];
    const wins = await Promise.all(contenders.map((i) => attempt(i, (pc) => pc.claim(question, bot))));
    const winner = contenders[wins.indexOf(true)];
    await roster(1, 2);
    await read(other);
    await deliver(out, (pc) => pc.post({ sendId: "cannot-send-after", text: "Stale" }), 403);
    await post(1, { sendId: "after-person-left", text: "New group only" });
    now += [0, 14 * 86_400_000, 1, 29 * 86_400_000, 120_000, 5_000][variant];
    online = true;
    await read(0);
    expect(clients[0].lines.find((line) => line.id === question)?.claimed).toContain(boxClaim(question, bot));
    expect(await run(0, (pc) => pc.claim(question, bot))).toBe(false);
    if (!lostGrant) {
      expect(winner).toBeDefined();
      await post(winner, { sendId: "exactly-one-answer", text: "Checked", botId: bot, replyToId: question });
    }
    await deliver(out, (pc) => pc.refresh(), 403);
    score.removedReads = clients[out].lines.filter((line) => !before.has(line.id)).length;
    score.answeredTwice = Math.max(0, grants - 1, wins.filter(Boolean).length - 1);
    expect(grants).toBe(1);
    expect(wins.filter(Boolean)).toHaveLength(lostGrant ? 0 : 1);
    const order = [...committed.keys()];
    expect(new Set(committed.values()).size).toBe(sent.size);
    expect([...committed.values()]).toEqual([...committed.values()].sort((a, b) => a - b));
    for (let n = 0; n < out; n++) {
      const i = (n + scenario) % out;
      await read(i);
      const lines = clients[i].lines;
      const ids = new Set(lines.map((line) => line.id));
      score.lost += [...sent.keys()].filter((id) => !ids.has(id)).length;
      score.twice += lines.length - ids.size;
      if (lines.some((line, j) => line.id !== order[j] || line.seq !== committed.get(line.id))) score.wrongOrder++;
      score.answeredTwice += Math.max(0, lines.filter(({ line }) => line.botId === bot).length - 1);
      expect(lines.map(({ id, line }) => [id, line.text])).toEqual(order.map((id) => [id, sent.get(id)]));
      await deliver(i, (pc) => pc.ack(lines[lines.length - 1].seq));
    }
    expect(step).toBe(steps - Number(lostGrant));
    expect(interrupted).toBe(true);
    const final = relay.apply(signBox(pcs[0].identity.privateKey, boxId(pcs[0].pk, room), { kind: "read" }));
    expect((final.body as BoxView).lines).toEqual([]);
    totals.stories++;
    if (lostGrant) totals.lostClaimResponses++;
    for (const key of Object.keys(score) as (keyof typeof score)[]) totals[key] += score[key];
    expect(score).toEqual(clean);
  } finally {
    for (const client of clients) client.close();
    relay.close();
    clock.mockRestore();
  }
});
