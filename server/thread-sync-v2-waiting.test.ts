import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { beforeEach, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import { closeMessageDb, messageDatabase, withMessageTransaction } from "./message-db.ts";
import type { Message } from "./store.ts";
import { removeTestData } from "./testing/test-home.ts";
import { createSyncEngine } from "./thread-sync-v2-engine.ts";
import type { SyncVersion } from "./thread-sync-v2.ts";

const scope = { botSyncId: "bot", threadId: "chat" };
const row = (id: string, parentId: string | null): Message => ({ id, parentId, at: 1, role: "bot", kind: "text", text: id });

beforeEach(() => {
  closeMessageDb();
  removeTestData(DATA_DIR);
});

/** One step in a chat with two ends while `waiting` lines of the other PC are here: how many saved updates it opened. */
function opened(waiting: number): number {
  closeMessageDb();
  removeTestData(DATA_DIR);
  const engine = createSyncEngine({ dataDir: DATA_DIR, folder: join(DATA_DIR, "mirror"), deviceId: "here" });
  engine.commit(scope, [{ kind: "row", value: row("start", null) }, { kind: "row", value: row("mine", "start") }, { kind: "head", value: "mine" }]);
  const db = messageDatabase();
  const put = db.prepare("INSERT INTO sync_v2_packets VALUES (?, 'peer', ?, ?, ?, 0)");
  let seq = 0;
  // the other PC wrote all of it without having seen this PC's line
  const send = (version: object) => {
    const json = JSON.stringify({ seq: ++seq, seen: { peer: seq - 1 }, baseStamp: null, ...version });
    put.run(scope.threadId, seq, json, createHash("sha256").update(json).digest("hex"));
  };
  db.exec("BEGIN");
  for (let i = 0; i < waiting; i++) {
    send({ kind: "row", rowId: `theirs-${i}`, origin: "there", value: row(`theirs-${i}`, i ? `theirs-${i - 1}` : null) });
    send({ kind: "head", rowId: "", value: `theirs-${i}` });
  }
  db.exec("COMMIT");
  const reads = countReads();
  expect(engine.pendingDeletion(scope)).toBeUndefined();
  expect(engine.applyPending(scope).applied).toBe(128);
  expect(engine.variants(scope, "head")).toHaveLength(2);
  return reads();
}

/** Counts each saved update SQLite opens, by the statements prepared from here on. */
function countReads(): () => number {
  const plain = new DatabaseSync(":memory:").prepare("SELECT json_extract(?, ?) AS value");
  let reads = 0;
  messageDatabase().function("json_extract", { deterministic: true }, (json, path) => {
    reads++;
    return plain.get(json, path)!.value;
  });
  return () => reads;
}

const headIn = (version: Partial<SyncVersion>) => ({ kind: "head", rowId: "", baseStamp: null, ...version });
const start = () => createSyncEngine({ dataDir: DATA_DIR, folder: join(DATA_DIR, "mirror"), deviceId: "here" });
const ends = (engine: ReturnType<typeof start>) => engine.choiceHeads(scope, engine.variants(scope, "head")).map((item) => `${item.version.seq}:${item.writerId}`);

/** What another PC's updates look like when they arrive: whole, and not taken in yet. */
function arrive(writer: string, versions: object[], first = 1): void {
  const db = messageDatabase();
  const put = db.prepare("INSERT INTO sync_v2_packets VALUES (?, ?, ?, ?, ?, 0)");
  db.exec("BEGIN");
  versions.forEach((version, index) => {
    const seq = first + index;
    const json = JSON.stringify({ seen: { [writer]: seq - 1 }, ...version, seq });
    put.run(scope.threadId, writer, seq, json, createHash("sha256").update(json).digest("hex"));
  });
  db.exec("COMMIT");
}

/** One step in a chat with two ends after the other PC said `run` times more where its own end is: how many saved updates it opened. */
function openedAfter(run: number): number {
  closeMessageDb();
  removeTestData(DATA_DIR);
  const engine = start();
  const reads = countReads();
  engine.commit(scope, [{ kind: "row", value: row("start", null) }, { kind: "row", value: row("mine", "start") }, { kind: "head", value: "mine" }]);
  arrive("peer", [
    { kind: "row", rowId: "theirs", origin: "there", baseStamp: null, value: row("theirs", null) },
    headIn({ value: "theirs" }),
    ...Array.from({ length: run + 128 }, (_, index) => headIn({ value: "theirs", baseStamp: `${index + 2}:peer` })),
  ]);
  for (let taken = 0; taken < run; taken += 128) engine.applyPending(scope);
  const before = reads();
  expect(engine.applyPending(scope).applied).toBe(128);
  expect(engine.variants(scope, "head")).toHaveLength(2);
  return reads() - before;
}

it("a step costs the same however many of the other PC's lines still wait", () => {
  expect(opened(2_000)).toBe(opened(200));
});

it("a step costs the same however often the other PC said again where its end is", () => {
  expect(openedAfter(512)).toBe(openedAfter(128));
});

it("picks the same ends as a start that remembers nothing, whatever three PCs did", () => {
  let picks = 0;
  // few histories send the search back below what it knows: 32, 39, 144 and 145 do
  for (const history of [1, 2, 3, 4, 5, 6, 7, 8, 32, 39, 144, 145]) {
    closeMessageDb();
    removeTestData(DATA_DIR);
    let state = history;
    const random = (below: number) => (state = Math.imul(state ^ state >>> 15, 0x2c1b3c6d) + 0x9e3779b9 | 0, (state >>> 0) % below);
    const engine = start();
    const lines = ["a", "b", "c", "d"];
    engine.commit(scope, [...lines.map((id, index) => ({ kind: "row" as const, value: row(id, lines[index - 1] ?? null) })), { kind: "head", value: "b" }]);
    const written = new Map<string, Array<Pick<SyncVersion, "seen" | "kind" | "rowId" | "baseStamp" | "value"> & { origin?: string }>>([["peer", []], ["third", []]]);
    const seen = new Map([...written.keys()].map((name) => [name, { [engine.writerId]: engine.seen(scope.threadId)[engine.writerId]! } as Record<string, number>]));
    const here = () => messageDatabase().prepare("SELECT writer, json FROM sync_v2_packets WHERE thread = ? AND writer = ?").all(scope.threadId, engine.writerId).map((item) => JSON.parse(String(item.json)) as SyncVersion);
    /** Everything a PC has taken in, oldest first. */
    const known = (name: string) => [[engine.writerId, here()] as const, ...written].flatMap(([writer, all]) => all.slice(0, seen.get(name)![writer] ?? 0).map((version, index) => ({ stamp: `${index + 1}:${writer}`, version })));
    const afresh = () => {
      let found: string[] = [];
      expect(() => withMessageTransaction((db) => {
        db.exec("DELETE FROM temp.sync_v2_looked");
        found = ends(engine);
        throw new Error("the notes stay");
      })).toThrow("the notes stay");
      return found;
    };
    for (let step = 0; step < 40; step++) {
      const name = ["peer", "third"][random(2)]!;
      const [mine, view] = [written.get(name)!, seen.get(name)!];
      const act = random(10);
      if (act < 2) {
        const from = [engine.writerId, "peer", "third"].filter((writer) => writer !== name)[random(2)]!;
        const all = from === engine.writerId ? here() : written.get(from)!;
        const through = (view[from] ?? 0) + random(all.length - (view[from] ?? 0) + 1);
        if (through) for (const [writer, seq] of Object.entries({ ...all[through - 1]!.seen, [from]: through })) view[writer] = Math.max(view[writer] ?? 0, seq);
      } else if (act < 7) {
        const all = known(name);
        const heads = all.filter(({ version }) => version.kind === "head");
        const base = heads[Math.max(0, heads.length - 1 - random(3))]!;
        const add = (version: object) => {
          mine.push({ ...version, seen: { ...view } } as never);
          view[name] = mine.length;
        };
        if (act === 6) {
          const id = lines[1 + random(3)]!;
          const versions = all.filter(({ version }) => version.kind === "row" && version.rowId === id);
          add({ kind: "row", rowId: id, origin: name, baseStamp: versions.at(-1)!.stamp, value: row(id, lines[random(4)]!) });
        }
        add(headIn({ value: act < 5 ? base.version.value : lines[random(4)], baseStamp: base.stamp }));
      } else if (act < 9) {
        const first = messageDatabase().prepare("SELECT COUNT(*) AS n FROM sync_v2_packets WHERE thread = ? AND writer = ?").get(scope.threadId, name)!.n as number;
        arrive(name, mine.slice(first, first + 1 + random(6)), first + 1);
        engine.applyPending(scope);
      } else {
        engine.commit(scope, [{ kind: "head", value: lines[random(4)]! }]);
      }
      const now = ends(engine);
      expect(now, `history ${history}, step ${step}`).toEqual(afresh());
      if (now.length > 1) picks++;
    }
  }
  expect(picks).toBeGreaterThan(50);
});

it("forgets what it looked at in a batch that failed", () => {
  const engine = start();
  engine.commit(scope, [{ kind: "row", value: row("a", null) }, ...["b", "c", "d"].map((id) => ({ kind: "row" as const, value: row(id, "a") })), { kind: "head", value: "b" }]);
  arrive("peer", [headIn({ value: "d" })]);
  const twice = (value: string) => {
    engine.commit(scope, [{ kind: "head", value }, { kind: "head", value }]);
    engine.applyPending(scope);
  };
  expect(() => withMessageTransaction(() => {
    twice("c");
    throw new Error("no room");
  })).toThrow("no room");
  twice("b");
  const picked = ends(engine);
  expect(picked).toHaveLength(2);
  closeMessageDb();
  expect(picked).toEqual(ends(start()));
});

it("skips only missing updates across gaps and stops at the next saved update", () => {
  const engine = createSyncEngine({ dataDir: DATA_DIR, folder: join(DATA_DIR, "mirror"), deviceId: "here" });
  const put = messageDatabase().prepare("INSERT INTO sync_v2_packets VALUES (?, 'peer', ?, '{}', '', 0)");
  const after = 2 ** 32;
  for (const seq of [1, 3, 4, 132, 135]) put.run(scope.threadId, after + seq);
  const gap = (skip: number) => engine.missingPackets(scope.threadId, "peer", after, after + 136, skip);
  expect(gap(0)).toEqual({ first: after + 2, last: after + 2 });
  expect(gap(128)).toEqual({ first: after + 133, last: after + 134 });
  expect(gap(130)).toEqual({ first: after + 136, last: after + 136 });
  expect(gap(131)).toBeNull();
  expect(gap(128)).toEqual({ first: after + 133, last: after + 134 });
  put.run(scope.threadId, after + 2);
  expect(gap(128)).toEqual({ first: after + 134, last: after + 134 });
  const other = new DatabaseSync(join(DATA_DIR, "messages.db"));
  try {
    other.prepare("INSERT INTO sync_v2_packets VALUES (?, 'peer', ?, '{}', '', 0)").run(scope.threadId, after + 133);
    expect(gap(128)).toEqual({ first: after + 136, last: after + 136 });
  } finally {
    other.close();
  }
});
