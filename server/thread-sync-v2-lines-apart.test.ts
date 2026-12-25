import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { Message } from "./store.ts";
import { arrives, closeTwoPcs, deliver, HIGH, isNotice, LOW, texts, twoPc, versions, visible, type TwoPc } from "./testing/two-pcs.ts";
import type { LivePacketBatch } from "./thread-sync-v2-store.ts";

const MIDDLE = "5b000000-0000-4000-8000-000000000000";
const source = (file: string) => new URL(file, import.meta.url).href;

afterEach(closeTwoPcs);

const does = `import { parentPort } from "node:worker_threads";
  import { messageDatabase } from "${source("./message-db.ts")}";
  import { ThreadSyncV2 } from "${source("./thread-sync-v2.ts")}";
  const does = (method, args) => parentPort.emit("message", { method, args });`;
/** A queued line goes out here while the sync worker works out the first join. */
const queuedTurn = `${does}
  const { merge } = ThreadSyncV2.prototype;
  let asked = 0;
  ThreadSyncV2.prototype.merge = async function (...args) {
    const answer = await merge.apply(this, args);
    if (++asked === 1) { does("live", { value: true }); does("append", { text: "Queued" }); }
    return answer;
  };`;
const neverJoins = `import { ThreadSyncV2 } from "${source("./thread-sync-v2.ts")}";
  ThreadSyncV2.prototype.merge = async () => undefined;`;
/** Writes down which ends the sync worker is asked to join. */
const countsJoins = `${does}
  const { merge } = ThreadSyncV2.prototype;
  ThreadSyncV2.prototype.merge = async function (task, main, others, own) {
    const db = messageDatabase();
    const text = (id) => JSON.parse(db.prepare("SELECT json FROM messages WHERE thread_id = 'thread' AND id = ?").get(id).json).text;
    db.exec("CREATE TABLE IF NOT EXISTS joins (ends TEXT)");
    db.prepare("INSERT INTO joins VALUES (?)").run(others.map(text).join());
    return merge.call(this, task, main, others, own);
  };`;
/** A PC that never joins two lines, on which `Wake` is written after `Shown` came in and before it is on the screen. */
const startsBetween = (role: "bot" | "user") => `${does}
  ThreadSyncV2.prototype.merge = async () => undefined;
  const real = setImmediate;
  let written = false;
  globalThis.setImmediate = (work, ...rest) => real(() => {
    const has = (query) => { try { return messageDatabase().prepare(query).get(); } catch { return undefined; } };
    if (!written && has("SELECT 1 FROM sync_v2_frontier WHERE kind = 'row' AND json_extract(json, '$.value.text') = 'Shown'") && !has("SELECT 1 FROM messages WHERE text = 'Shown'")) {
      written = true;
      does("live", { value: true });
      does("append", { role: "${role}", text: "Wake" });
    }
    work(...rest);
  });`;

function joins(pc: TwoPc): string[] {
  const db = new DatabaseSync(join(pc.dataDir, "messages.db"), { readOnly: true });
  try {
    return db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'joins'").get() ? db.prepare("SELECT ends FROM joins").all().map((row) => String(row.ends)) : [];
  } finally {
    db.close();
  }
}
const lines = async (pc: TwoPc) => texts(await pc.snapshot());
const typed = (pc: TwoPc, text: string, at: number) => pc.call<Message>("append", { text, at });
const answers = (pc: TwoPc, text: string, at: number) => pc.call<Message>("append", { role: "bot", text, at });

async function sends(from: TwoPc, ...to: TwoPc[]): Promise<void> {
  await from.call("flush");
  for (const pc of to) {
    arrives(from, pc);
    await pc.call("poll");
  }
}

/** Everyone sends and reads until nothing moves. */
async function meet(...pcs: TwoPc[]): Promise<void> {
  for (let round = 0; round < 4; round++) for (const pc of pcs) await sends(pc, ...pcs.filter((other) => other !== pc));
}

async function started(home: TwoPc, ...others: TwoPc[]): Promise<number> {
  for (const pc of [home, ...others]) await pc.call("still");
  const t = Date.now() - 3_600_000;
  await typed(home, "Start", t);
  await sends(home, ...others);
  // each has looked for old lines before the two write
  for (const pc of others) await pc.call("poll");
  return t;
}

/** Hands one PC's live packets to another, some at a time. */
function pieces(known: ReadonlyArray<[from: TwoPc, to: TwoPc, seq: number]> = []) {
  const read = new Map(known.map(([from, to, seq]) => [`${from.writer} ${to.writer}`, seq]));
  return async (batch: LivePacketBatch, to: TwoPc, count = Infinity) => {
    const key = `${batch.writerId} ${to.writer}`;
    const packets = batch.packets.filter(({ seq }) => seq > (read.get(key) ?? 0)).slice(0, count);
    if (!packets.length) return false;
    read.set(key, packets.at(-1)!.seq);
    await to.call("ingest", { batch: { ...batch, packets } });
    return true;
  };
}

/** A bot starts to write on this PC after `Third` came in and before it is on the screen. */
const writesFirst = (at: number) => `${does}
  const real = setImmediate;
  let written = false;
  globalThis.setImmediate = (work, ...rest) => real(() => {
    const has = (query) => { try { return messageDatabase().prepare(query).get(); } catch { return undefined; } };
    if (!written && has("SELECT 1 FROM sync_v2_frontier WHERE kind = 'row' AND json_extract(json, '$.value.text') = 'Third'") && !has("SELECT 1 FROM messages WHERE text = 'Third'")) {
      written = true;
      does("live", { value: true });
      does("append", { role: "bot", text: "Home", at: ${at}, patch: { id: "ee000000-0000-4000-8000-000000000001" } });
    }
    work(...rest);
  });`;

/** Home puts the third PC's line below its own, and the laptop puts home's line below the third PC's. */
async function crossed(): Promise<{ pcs: [TwoPc, TwoPc, TwoPc]; read: Array<[TwoPc, TwoPc, number]> }> {
  const t = Date.now() - 3_600_000;
  const home = twoPc("home", HIGH, { preload: writesFirst(t + 30) });
  const laptop = twoPc("laptop", LOW);
  const third = twoPc("third", MIDDLE);
  for (const pc of [home, laptop, third]) await pc.call("still");
  await typed(home, "Start", t);
  await sends(home, laptop, third);
  for (const pc of [laptop, third]) await pc.call("poll");
  await laptop.call("append", { role: "bot", text: "Laptop", at: t + 10, patch: { id: "99000000-0000-4000-8000-000000000001" } });
  await third.call("append", { role: "bot", text: "Third", at: t + 20, patch: { id: "88000000-0000-4000-8000-000000000001" } });
  const fromThird = await third.call<LivePacketBatch>("packets", { after: 0 });
  for (const pc of [home, laptop]) await pc.call("ingest", { batch: fromThird });
  const fromHome = await home.call<LivePacketBatch>("packets", { after: 0 });
  await laptop.call("ingest", { batch: fromHome });
  await home.call("live", { value: false });
  await home.call("settle");
  expect(await lines(home)).toEqual(["Start", "Home", "Third"]);
  expect(await lines(laptop)).toEqual(["Start", "Laptop", "Third", "Home"]);
  return { pcs: [home, laptop, third], read: [[third, home, fromThird.packets.at(-1)!.seq], [third, laptop, fromThird.packets.at(-1)!.seq], [home, laptop, fromHome.packets.at(-1)!.seq]] };
}
const four = ["Start", "Laptop", "Third", "Home"];

/** Every row of the chat leads up to the first one. */
async function noLoops(pc: TwoPc): Promise<void> {
  const { rows } = await pc.snapshot();
  const parents = new Map(rows.map((row) => [row.id, row.parentId]));
  expect(rows.filter(({ id }) => {
    let at: string | null | undefined = id;
    for (let steps = 0; at && steps <= rows.length; steps++) at = parents.get(at);
    return at;
  }).map((row) => row.text)).toEqual([]);
}

/** An earlier version puts its line's end on the newest one it knows, shown or not. */
function onNewestEnd(pc: TwoPc, other: TwoPc): void {
  const db = new DatabaseSync(join(pc.dataDir, "messages.db"));
  try {
    const end = "json_extract(json, '$.kind') = 'head'";
    const newest = db.prepare(`SELECT seq FROM sync_v2_packets WHERE writer = ? AND ${end} ORDER BY seq DESC LIMIT 1`).get(other.writer)!;
    const row = db.prepare(`SELECT seq, json FROM sync_v2_packets WHERE writer = ? AND ${end} ORDER BY seq DESC LIMIT 1`).get(pc.writer)!;
    const json = JSON.stringify({ ...JSON.parse(String(row.json)), baseStamp: `${newest.seq}:${other.writer}` });
    db.prepare("UPDATE sync_v2_packets SET json = ?, hash = ? WHERE writer = ? AND seq = ?").run(json, createHash("sha256").update(json).digest("hex"), pc.writer, row.seq!);
    db.prepare("UPDATE sync_v2_frontier SET json = ? WHERE kind = 'head' AND writer = ? AND seq = ?").run(json, pc.writer, row.seq!);
  } finally {
    db.close();
  }
}

describe("a line that was on screen", { timeout: 90_000 }, () => {
  it.each([["a bot writes", "bot"], ["a person types", "user"]] as const)("stays when %s on an older PC between taking that line in and showing it", async (_name, role) => {
    const home = twoPc("home", LOW);
    const laptop = twoPc("laptop", HIGH, { preload: startsBetween(role) });
    const third = twoPc("third", MIDDLE);
    const t = await started(home, laptop, third);
    await answers(home, "Shown", t + 10);
    const batch = await home.call<LivePacketBatch>("packets", { after: 0 });
    await third.call("ingest", { batch });
    await laptop.call("ingest", { batch });
    expect(await lines(laptop)).toEqual(["Start", "Wake"]);
    onNewestEnd(laptop, home);
    const wake = await laptop.call<LivePacketBatch>("packets", { after: 0 });
    for (const pc of [home, third]) {
      await pc.call("ingest", { batch: wake });
      expect(await lines(pc)).toEqual(["Start", "Wake", "Shown"]);
    }
    await laptop.call("live", { value: false });
    await meet(home, laptop, third);
    for (const pc of [home, laptop, third]) {
      const snapshot = await pc.snapshot();
      expect(texts(snapshot)).toEqual(["Start", "Wake", "Shown"]);
      expect(visible(snapshot).filter(isNotice)).toHaveLength(0);
    }
  });

  it("stays, with the other PC's line and the queued one below it, when two people typed on two PCs", async () => {
    const home = twoPc("home", LOW, { preload: queuedTurn });
    const laptop = twoPc("laptop", HIGH);
    const t = await started(home, laptop);
    await home.call("live", { value: true });
    await typed(home, "Mine", t + 10);
    await answers(home, "My answer", t + 11);
    await typed(laptop, "Yours", t + 20);
    await answers(laptop, "Your tool", t + 21);
    await answers(laptop, "Your answer", t + 22);
    await laptop.call("flush");
    arrives(laptop, home);
    await home.call("live", { value: false });
    await home.call("poll");
    expect(await lines(home)).toEqual(["Start", "Mine", "My answer", "Queued"]);
    await home.call("live", { value: false });
    await home.call("poll");
    const all = ["Start", "Mine", "My answer", "Yours", "Your tool", "Your answer", "Queued"];
    expect(await lines(home)).toEqual(all);
    await answers(home, "Queued answer", Date.now());
    await meet(home, laptop);
    for (const pc of [home, laptop]) {
      const snapshot = await pc.snapshot();
      expect(texts(snapshot)).toEqual([...all, "Queued answer"]);
      expect(visible(snapshot).filter(isNotice)).toEqual([]);
    }
  });

  it("stays away on every PC when the person picked the other version and wrote on there, also when both began at the same time", async () => {
    const home = twoPc("home", LOW, { preload: neverJoins });
    const laptop = twoPc("laptop", HIGH, { preload: neverJoins });
    const third = twoPc("third", MIDDLE);
    const t = await started(home, laptop, third);
    await answers(home, "Here", t + 10);
    const kept = await answers(home, "Kept", t + 40);
    for (const [i, text] of ["Other", "Elsewhere", "End"].entries()) await answers(laptop, text, t + 20 + i * 15);
    await sends(laptop, home, third);
    for (const pc of [home, third]) expect(await lines(pc)).toEqual(["Start", "Other", "Elsewhere", "End"]);
    await home.call("head", { id: kept.id });
    await typed(home, "Continue", Date.now());
    const picked = ["Start", "Here", "Kept", "Continue"];
    expect(await lines(home)).toEqual(picked);
    // the choice and the line below it reach the third PC in one go
    await sends(home, third);
    expect(await lines(third)).toEqual(picked);
    await meet(home, laptop, third);
    for (const pc of [home, laptop, third]) expect(await lines(pc)).toEqual(picked);
  });

  it("is not joined once more when another PC puts one line in far up the chat", async () => {
    const home = twoPc("home", LOW, { preload: countsJoins });
    const laptop = twoPc("laptop", HIGH);
    const t = await started(home, laptop);
    await answers(laptop, "Alarm", t + 5);
    await answers(home, "First", t + 10);
    await home.call("batch", { count: 299 });
    await sends(home, laptop);
    await sends(laptop, home);
    expect((await lines(home)).slice(0, 4)).toEqual(["Start", "Alarm", "First", "row 0"]);
    expect(await lines(home)).toHaveLength(302);
    expect(joins(home).filter((ends) => ends.split(",").includes("Start"))).toEqual([]);
  });

  it.each([["first", HIGH, LOW], ["last", LOW, HIGH]])("stays when another PC changes a row that has two versions here (this PC sorts %s)", async (_order, writerA, writerB) => {
    const a = twoPc("pc-a", writerA);
    const b = twoPc("pc-b", writerB);
    await a.call("append", { text: "Start", at: 1_000 });
    await deliver(a, b);
    await b.call("append", { text: "Asked here", at: 2_000 });
    const { id } = await a.call<Message>("append", { role: "bot", text: "Their note", at: 3_000, patch: { kind: "note" } });
    await b.call("append", { role: "bot", text: "Answer here", at: 4_000 });
    await deliver(a, b);
    const shown = ["Start", "Asked here", "Their note", "Answer here"];
    expect(await lines(b)).toEqual(shown);
    const like = { id, patch: { reactions: [{ emoji: "👍", by: "user" as const }] } };
    await a.call("patch", like);
    await b.call("patch", like);
    await b.call("patch", { id, patch: { reactions: undefined } });
    await deliver(a, b);
    expect(await lines(b)).toEqual(shown);
    await meet(a, b);
    for (const pc of [a, b]) expect([await lines(pc), versions(pc, id).length]).toEqual([shown, 2]);
  });

  it("stays when two other PCs' live packets come in one by one, and a turn that starts then goes below it", async () => {
    const home = twoPc("home", LOW);
    const laptop = twoPc("laptop", HIGH);
    const third = twoPc("third", MIDDLE);
    const pcs = [home, laptop, third];
    const t = await started(home, laptop, third);
    for (const [i, pc] of [third, third, laptop, laptop, home, home].entries()) await answers(pc, `Line ${i + 1}`, t + (i + 1) * 10);
    const sent = (pc: TwoPc) => pc.call<LivePacketBatch>("packets", { after: 0 });
    const take = pieces();
    const [fromHome, fromLaptop, fromThird] = await Promise.all(pcs.map(sent));
    await take(fromHome!, third);
    await take(fromLaptop!, home, 3);
    await take(fromThird!, laptop);
    const joined = await sent(laptop);
    const seen = new Set<string | undefined>();
    for (let i = 0; i < 4; i++) {
      for (const batch of [joined, fromThird!]) {
        await take(batch, home, 1);
        const shown = await lines(home);
        expect([...seen].filter((line) => !shown.includes(line))).toEqual([]);
        for (const line of shown) seen.add(line);
      }
    }
    const all = ["Start", ...[1, 2, 3, 4, 5, 6].map((i) => `Line ${i}`)];
    expect(await lines(home)).toEqual(all);
    await home.call("restart");
    await typed(home, "Typed", t + 100);
    await answers(home, "Answer", t + 110);
    await meet(...pcs);
    for (const pc of pcs) expect(await lines(pc)).toEqual([...all, "Typed", "Answer"]);
  });

  it("stays on a third PC that gets two crossing joins at once, before and after a restart", async () => {
    const { pcs: [home, laptop, third] } = await crossed();
    for (const pc of [home, laptop]) {
      await pc.call("flush");
      arrives(pc, third);
    }
    await third.call("pull");
    await noLoops(third);
    await third.call("restart");
    await meet(third, home, laptop);
    for (const pc of [home, laptop, third]) expect(await lines(pc)).toEqual(four);
  });

  it("shows on a new PC that starts with two crossing joins", async () => {
    const { pcs } = await crossed();
    const fresh = twoPc("fresh", "42000000-0000-4000-8000-000000000000");
    await fresh.call("still");
    for (const pc of pcs) {
      await pc.call("flush");
      arrives(pc, fresh);
    }
    await fresh.call("pull");
    await noLoops(fresh);
    await meet(fresh, ...pcs);
    for (const pc of [fresh, ...pcs]) expect(await lines(pc)).toEqual(four);
  });

  it("makes no PC write on and on when two joins cross and packets come in one at a time", async () => {
    const { pcs: [home, laptop, third], read } = await crossed();
    const take = pieces(read);
    const written: number[] = [];
    for (let round = 0; round < 40; round++) {
      const batches = new Map<TwoPc, LivePacketBatch>();
      for (const pc of [home, laptop, third]) batches.set(pc, await pc.call<LivePacketBatch>("packets", { after: 0 }));
      let moved = false;
      for (const [from, to] of [[laptop, third], [home, third], [laptop, home], [home, laptop], [third, home], [third, laptop]] as const) {
        moved = await take(batches.get(from)!, to, 1) || moved;
        await noLoops(to);
      }
      written.push([...batches.values()].reduce((sum, { packets }) => sum + packets.length, 0));
      if (!moved) break;
    }
    expect(written.length).toBeLessThan(40);
    for (const pc of [home, laptop, third]) expect(await lines(pc)).toEqual(four);
  });
});
