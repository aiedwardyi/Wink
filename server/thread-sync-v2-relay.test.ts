import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

import { afterEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { closeMessageDb, messageDatabase } from "./message-db.ts";
import type { Snapshot } from "./testing/thread-sync-v2-pc.ts";
import { closeSyncPcs, syncFolder, syncPc as openPc, type SyncPc } from "./testing/sync-pcs.ts";
import { createSyncEngine } from "./thread-sync-v2-engine.ts";
import type { LiveIngestResult, LivePacketBatch } from "./thread-sync-v2-store.ts";
import type { Message, TaskRecord } from "./store.ts";

const A = "1a000000-0000-4000-8000-000000000000";
const B = "5b000000-0000-4000-8000-000000000000";
const C = "fc000000-0000-4000-8000-000000000000";
const D = "9d000000-0000-4000-8000-000000000000";

/** A made-up PC that writes to the folder only when told to: on a busy computer its own save, three seconds after a message, would come in between. */
function syncPc(...args: Parameters<typeof openPc>): SyncPc {
  const pc = openPc(...args);
  void pc.call("still");
  return pc;
}

/** The live road: `from`'s own updates past `after` reach `to` with nothing written to the folder. */
async function live(from: SyncPc, to: SyncPc, after: number, threadId = "thread"): Promise<number> {
  for (;;) {
    const batch = await from.call<LivePacketBatch>("packets", { after, threadId });
    if (!batch.packets.length) return after;
    for (const packet of batch.packets) {
      const result = await to.call<LiveIngestResult>("ingest", { batch: { ...batch, packets: [packet] } });
      expect(result).toMatchObject({ rejected: 0, quarantined: 0 });
      after = packet.seq;
    }
  }
}

const texts = (rows: Message[]) => rows.map((row) => row.text ?? row.tool?.name);
const threadDir = (folder: string, writer: string, threadId = "thread") => join(folder, "threads-v2", "bot", threadId, writer);
const relays = (folder: string, writer: string, threadId?: string) => existsSync(threadDir(folder, writer, threadId))
  ? readdirSync(threadDir(folder, writer, threadId)).filter((name) => name.startsWith("from-")) : [];

/** The last update of C's that `meet` puts in the folder: the title, c1 and the head on it. */
const SHARED = 3;

/** Three PCs whose folder holds C's c1. */
async function meet(folder: string) {
  const a = syncPc(folder, "a", A);
  const b = syncPc(folder, "b", B);
  const c = syncPc(folder, "c", C);
  await c.call("append", { text: "c1" });
  await c.call("flush");
  await a.call("pull");
  await b.call("pull");
  expect((await c.call<LivePacketBatch>("packets")).packets.at(-1)!.seq).toBe(SHARED);
  return { a, b, c };
}

/** What C does in `more` reaches A live only, and C is gone; A writes on top. */
async function leave(folder: string, more: (c: SyncPc) => Promise<void>) {
  const { a, b, c } = await meet(folder);
  await more(c);
  await live(c, a, SHARED);
  await c.close();
  await a.call("append", { text: "a1" });
  await a.call("flush");
  await a.call("pull");
  await a.call("append", { text: "a2" });
  await a.call("flush");
  return { a, b, c };
}

const twoMore = async (c: SyncPc) => {
  await c.call("append", { text: "c2" });
  await c.call("append", { text: "c3" });
};
const faults = async (pc: SyncPc) => JSON.parse(await pc.call<string>("faults"));
const CLEAN = { quarantine: [], conflicts: 0 };
const SECRET = "sk-ant-api03-9999999999abcdef999999";

afterEach(closeSyncPcs);

describe("updates a PC sent live and then left", { timeout: 60_000 }, () => {
  it("reach a PC that was never online with it", async () => {
    const folder = syncFolder();
    const { a, b } = await leave(folder, twoMore);
    await b.call("pull");
    const [mine, theirs] = [await a.snapshot(), await b.snapshot()];
    expect(texts(mine.rows)).toEqual(["c1", "c2", "c3", "a1", "a2"]);
    expect(texts(theirs.rows)).toEqual(texts(mine.rows));
    expect(theirs.leaf).toBe(mine.leaf);
    expect(theirs.pending).toBe(0);
    expect(relays(folder, A)).toHaveLength(1);
    expect(relays(folder, C)).toEqual([]);
    await b.call("pull");
    await a.call("pull");
    expect([relays(folder, A).length, relays(folder, B).length]).toEqual([1, 0]);
    await b.call("restart");
    await b.call("poll");
    expect(texts((await b.snapshot()).rows)).toEqual(texts(mine.rows));
  });

  it("reach a PC that joins after it left", async () => {
    const folder = syncFolder();
    const { a } = await leave(folder, twoMore);
    const late = syncPc(folder, "d", D);
    await late.call("pull");
    expect(texts((await late.snapshot()).rows)).toEqual(["c1", "c2", "c3", "a1", "a2"]);
    expect((await late.snapshot()).leaf).toBe((await a.snapshot()).leaf);
  });

  it("are the same updates when it comes back with newer ones, also a row the others keep masked", async () => {
    const folder = syncFolder();
    const { a, b, c } = await leave(folder, async (pc) => {
      await pc.call("append", { text: "c2" });
      await pc.call("append", { role: "bot", patch: { kind: "activity", tool: { name: "run", ok: true } } });
      await pc.call("unscrubbed", { patch: { tool: { name: "run", ok: true, detail: { input: `echo ${SECRET}` } } } });
    });
    await b.call("pull");
    expect(texts((await b.snapshot()).rows)).toEqual(["c1", "c2", "run", "a1", "a2"]);
    expect(gunzipSync(readFileSync(join(threadDir(folder, A), relays(folder, A)[0]))).toString()).not.toContain(SECRET);
    const back = syncPc(folder, "c", C, c.dataDir);
    await back.call("append", { text: "c4" });
    await back.call("flush");
    for (const pc of [a, b, back, a, b]) {
      await pc.call("pull");
      await pc.call("flush");
    }
    const all = await Promise.all([a, b, back].map((pc) => pc.snapshot()));
    for (const { rows, pending } of all) {
      expect(texts(rows).toSorted()).toEqual(["a1", "a2", "c1", "c2", "c4", "run"]);
      expect(pending).toBe(0);
    }
    expect(new Set(all.map(({ leaf }) => leaf)).size).toBe(1);
    expect(JSON.stringify([all[0].rows, all[1].rows])).not.toContain(SECRET);
    for (const pc of [a, b]) expect(await faults(pc)).toEqual(CLEAN);
    expect(relays(folder, A)).toHaveLength(1);
  });

  it("yield to its own files where those come first, and are not rewritten by them later", async () => {
    const folder = syncFolder();
    const { b, c } = await leave(folder, twoMore);
    const path = join(threadDir(folder, A), relays(folder, A)[0]);
    const file = JSON.parse(gunzipSync(readFileSync(path)).toString());
    const row = file.versions.findLast((version: { kind: string }) => version.kind === "row");
    row.value.text = "not what c wrote";
    file.hashes[file.versions.indexOf(row)] = "0".repeat(64);
    writeFileSync(path, gzipSync(JSON.stringify(file)));
    await b.call("pull");
    const back = syncPc(folder, "c", C, c.dataDir);
    await back.call("flush");
    await b.call("pull");
    // As for any two different updates under one number: refused, and what is shown stays.
    expect(texts((await b.snapshot()).rows)).toEqual(["c1", "c2", "not what c wrote", "a1", "a2"]);
    expect((await faults(b)).quarantine).toEqual([expect.stringContaining("Conflicting bytes")]);
    const late = syncPc(folder, "d", D);
    await late.call("pull");
    expect(texts((await late.snapshot()).rows)).toEqual(["c1", "c2", "c3", "a1", "a2"]);
    expect(await faults(late)).toEqual(CLEAN);
  });

  it("arrive as history: no row reads as new, and none is marked as changed on another PC", async () => {
    const folder = syncFolder();
    const { b } = await leave(folder, twoMore);
    await b.snapshot();
    await b.call("pull");
    const { events, rows } = await b.snapshot();
    const messages = events.filter((event) => event.type === "message");
    expect(messages.map((event) => event.message.text)).toEqual(["c2", "c3", "a1", "a2"]);
    expect(messages.every((event) => event.imported && event.importing)).toBe(true);
    expect(rows.some((row) => row.kind === "activity")).toBe(false);
  });

  it("cross in several files when one is not enough, with an update cut in pieces", async () => {
    const folder = syncFolder();
    const long = Array.from({ length: 3 }, (_, i) => randomBytes(300_000).toString("base64") + i);
    const { a, b } = await leave(folder, async (c) => {
      for (const text of long) await c.call("append", { text });
    });
    await b.call("pull");
    expect(texts((await b.snapshot()).rows)).toEqual(["c1", ...long, "a1", "a2"]);
    const names = relays(folder, A);
    expect(names.length).toBeGreaterThan(1);
    for (const name of names) expect(gunzipSync(readFileSync(join(threadDir(folder, A), name))).length).toBeLessThan(600_000);
    expect(await faults(b)).toEqual(CLEAN);
    await a.call("pull");
    expect(relays(folder, A)).toEqual(names);
  });

  it("stay out of the chat when the file is damaged", async () => {
    const folder = syncFolder();
    const { a, b } = await leave(folder, twoMore);
    const path = join(threadDir(folder, A), relays(folder, A)[0]);
    const good = readFileSync(path);
    writeFileSync(path, good.subarray(0, good.length / 2));
    await b.call("pull");
    expect(texts((await b.snapshot()).rows)).toEqual(["c1"]);
    writeFileSync(path, good);
    await b.call("pull");
    expect(texts((await b.snapshot()).rows)).toEqual(texts((await a.snapshot()).rows));
  });

  it("are handed on by another PC that has them when the file of the first is damaged", async () => {
    const folder = syncFolder();
    const { a, b, c } = await meet(folder);
    await twoMore(c);
    for (const pc of [a, b]) await live(c, pc, SHARED);
    await c.close();
    await a.call("append", { text: "a1" });
    await a.call("flush");
    await a.call("pull");
    const path = join(threadDir(folder, A), relays(folder, A)[0]);
    const damaged = readFileSync(path).subarray(0, 40);
    writeFileSync(path, damaged);
    for (const method of ["pull", "poll", "pull"]) await b.call(method);
    expect(relays(folder, B)).toHaveLength(1);
    expect((await b.snapshot()).handOns).toBe(1);
    const late = syncPc(folder, "d", D);
    for (const pc of [late, a, b]) await pc.call("pull");
    for (const pc of [late, a, b]) {
      expect(await pc.snapshot()).toMatchObject({ rows: ["c1", "c2", "c3", "a1"].map((text) => ({ text })), pending: 0 });
      expect(await faults(pc)).toEqual(CLEAN);
    }
    expect([relays(folder, A).length, relays(folder, B).length, relays(folder, D).length]).toEqual([1, 1, 0]);
    expect(readFileSync(path)).toEqual(damaged);
  });

  it("wait for that PC while nobody wrote on top, and go out at the next look once somebody did", async () => {
    const folder = syncFolder();
    const { a, b, c } = await meet(folder);
    await twoMore(c);
    await live(c, a, SHARED);
    await c.close();
    for (const method of ["pull", "flush", "restart", "poll", "pull"]) await a.call(method);
    expect(relays(folder, A)).toEqual([]);
    await b.call("pull");
    expect(texts((await b.snapshot()).rows)).toEqual(["c1"]);
    await a.call("append", { text: "a1" });
    await a.call("flush");
    await a.call("pull");
    expect(relays(folder, A)).toHaveLength(1);
    await b.call("pull");
    expect(await b.snapshot()).toMatchObject({ rows: ["c1", "c2", "c3", "a1"].map((text) => ({ text })), pending: 0 });
  });

  it("wait while the chat only got a new name and a reaction, and go out whole with the next message", async () => {
    const folder = syncFolder();
    const { a, b, c } = await meet(folder);
    await twoMore(c);
    await live(c, a, SHARED);
    await c.close();
    const before = await b.snapshot();
    await a.call("rename", { title: "Shipping" });
    const last = (await a.snapshot()).rows.at(-1)!;
    await a.call("patch", { id: last.id, patch: { reactions: [{ emoji: "👍", by: "user" }] } });
    for (const method of ["flush", "pull", "restart", "poll", "pull"]) await a.call(method);
    expect(relays(folder, A)).toEqual([]);
    await b.call("pull");
    const waiting = await b.snapshot();
    expect([waiting.rows, waiting.leaf, waiting.tasks]).toEqual([before.rows, before.leaf, before.tasks]);
    await a.call("append", { text: "a1" });
    await a.call("flush");
    await a.call("pull");
    expect(relays(folder, A)).toHaveLength(1);
    expect((await a.snapshot()).handOns).toBe(1);
    await b.call("pull");
    const now = await b.snapshot();
    expect(shown(now)).toEqual(["c1", "c2", "c3", "a1"]);
    expect(now).toMatchObject({ rows: ["c1", "c2", "c3", "a1"].map((text) => ({ text })), pending: 0 });
    expect(now.rows[2].reactions).toEqual([expect.objectContaining({ emoji: "👍", by: "user" })]);
    expect(now.tasks.find((task) => task.threadId === "thread")?.title).toBe("Shipping");
  });

  it("wait while somebody only looked at another version of a line and came back, and go out whole with the next message", async () => {
    const folder = syncFolder();
    const { a, b, c } = await meet(folder);
    const [first] = (await c.snapshot()).rows;
    const second = await c.call<Message>("branch", { id: first.id, text: "c1, reworded" });
    await c.call("flush");
    for (const pc of [a, b]) await pc.call("pull");
    await twoMore(c);
    await live(c, a, SHARED);
    await c.close();
    await a.call("head", { id: first.id });
    await a.call("head", { id: second.id });
    expect(shown(await a.snapshot())).toEqual(["c1, reworded", "c2", "c3"]);
    for (const method of ["flush", "pull", "restart", "poll", "pull"]) await a.call(method);
    expect(relays(folder, A)).toEqual([]);
    await a.call("append", { text: "a1" });
    await a.call("flush");
    await a.call("pull");
    expect(relays(folder, A)).toHaveLength(1);
    await b.call("pull");
    expect(shown(await b.snapshot())).toEqual(["c1, reworded", "c2", "c3", "a1"]);
    expect((await b.snapshot()).pending).toBe(0);
  });

  /** c1 has a second version; then c2 reaches A live only. */
  async function reworded(folder: string) {
    const pcs = await meet(folder);
    const [first] = (await pcs.c.snapshot()).rows;
    await pcs.c.call("branch", { id: first.id, text: "c1, reworded" });
    await pcs.c.call("flush");
    for (const pc of [pcs.a, pcs.b]) await pc.call("pull");
    await pcs.c.call("append", { text: "c2" });
    return { ...pcs, first, sent: await live(pcs.c, pcs.a, SHARED) };
  }

  it("wait while somebody writes under another version of a line, and go out with the first message below them", async () => {
    const folder = syncFolder();
    const { a, b, c, first } = await reworded(folder);
    await c.close();
    const { leaf } = await a.snapshot();
    await a.call("head", { id: first.id });
    await a.call("append", { text: "aside" });
    for (const method of ["flush", "pull", "pull", "restart", "poll", "pull"]) await a.call(method);
    expect(relays(folder, A)).toEqual([]);
    expect((await a.snapshot()).handOns).toBe(2); // once after each start, not at every look
    await b.call("pull");
    expect(shown(await b.snapshot())).toEqual(["c1, reworded"]);
    await a.call("head", { id: leaf! });
    await a.call("append", { text: "a1" });
    await a.call("pull");
    expect(relays(folder, A)).toEqual([]); // the message below them is not in the folder yet
    for (const method of ["flush", "pull"]) await a.call(method);
    await b.call("pull");
    const now = await b.snapshot();
    expect(shown(now)).toEqual(["c1, reworded", "c2", "a1"]);
    expect([texts(now.rows).toSorted(), now.pending]).toEqual([["a1", "aside", "c1", "c1, reworded", "c2"], 0]);
  });

  it("go out as far as the message below them had seen, not as far as a later reaction to it or a message elsewhere", async () => {
    const folder = syncFolder();
    const { a, b, c, first, sent } = await reworded(folder);
    const below = await a.call<Message>("append", { text: "a1" });
    await live(a, c, 0);
    await c.call("append", { text: "c3" });
    await live(c, a, sent);
    await c.close();
    await a.call("patch", { id: below.id, patch: { reactions: [{ emoji: "👍", by: "user" }] } });
    await a.call("head", { id: first.id });
    await a.call("append", { text: "aside" });
    for (const method of ["flush", "pull"]) await a.call(method);
    expect(relays(folder, A)).toEqual([`from-${C}-${sent - 1}-${sent}.json.gz`]);
    await b.call("pull");
    expect(shown(await b.snapshot())).toEqual(["c1, reworded", "c2", "a1"]);
  });

  it("go along when the chat was deleted right after a message below them, so it goes everywhere", async () => {
    const folder = syncFolder();
    const { a, b, c } = await meet(folder);
    await twoMore(c);
    await live(c, a, SHARED);
    await c.close();
    await a.call("append", { text: "a1" });
    for (const method of ["create", "delete", "flush", "poll"]) await a.call(method);
    expect(relays(folder, A)).toHaveLength(1);
    await b.call("poll");
    expect((await b.snapshot()).tasks.map((task) => task.threadId)).not.toContain("thread");
  });

  it("hold nobody up when only the first pieces of a line came", async () => {
    const folder = syncFolder();
    const { a, b, c } = await meet(folder);
    await c.call("append", { text: "A long line of the answer.\n".repeat(30_000) });
    const batch = await c.call<LivePacketBatch>("packets", { after: SHARED });
    for (const packet of batch.packets.slice(0, 2)) await a.call("ingest", { batch: { ...batch, packets: [packet] } });
    await c.close();
    await a.call("append", { text: "a1" });
    for (const method of ["flush", "pull"]) await a.call(method);
    await b.call("pull");
    expect(shown(await b.snapshot())).toEqual(["c1", "a1"]);
  });

  it("fill a gap in its own files whole, also when that lies on another version of a line", async () => {
    const folder = syncFolder();
    const { a, b, c } = await meet(folder);
    const long = Array.from({ length: 5 }, () => randomBytes(150_000).toString("base64"));
    await c.call("append", { text: long[0] });
    const { id } = await c.call<Message>("append", { text: long[1] });
    await c.call("branch", { id, text: long[2] });
    await c.call("append", { text: long[3] });
    await c.call("head", { id });
    await c.call("append", { text: long[4] });
    await live(c, a, SHARED);
    await c.call("flush");
    await c.close();
    const lost = readdirSync(threadDir(folder, C)).filter((name) => name.startsWith("seg-") && !name.startsWith("seg-1-"));
    expect(lost).toHaveLength(1);
    rmSync(join(threadDir(folder, C), lost[0]));
    await b.call("pull");
    expect(texts((await b.snapshot()).rows)).toEqual(["c1", long[0], long[1]]);
    await a.call("pull");
    expect(relays(folder, A)).toEqual([lost[0].replace("seg-", `from-${C}-`)]);
    await b.call("pull");
    const now = await b.snapshot();
    expect([shown(now), now.pending]).toEqual([["c1", long[0], long[1], long[4]], 0]);
  });

  it("go out for a message so long that it comes in pieces itself", async () => {
    const folder = syncFolder();
    const { a, b, c } = await meet(folder);
    await twoMore(c);
    await live(c, a, SHARED);
    await c.close();
    const long = "A long line of the answer.\n".repeat(30_000);
    await a.call("append", { text: long });
    await a.call("flush");
    await a.call("pull");
    expect(relays(folder, A)).toHaveLength(1);
    await b.call("pull");
    expect(shown(await b.snapshot())).toEqual(["c1", "c2", "c3", long]);
  });

  it("cost a PC that has them no lookup each at its next looks", async () => {
    const folder = syncFolder();
    await leave(folder, twoMore);
    const engine = createSyncEngine({ folder, dataDir: DATA_DIR, deviceId: "reader" });
    const statement = Object.getPrototypeOf(messageDatabase().prepare("SELECT 1"));
    const reads = [vi.spyOn(statement, "get"), vi.spyOn(statement, "all")];
    try {
      const look = () => {
        for (const read of reads) read.mockClear();
        engine.pull({ botSyncId: "bot", threadId: "thread" });
        return reads.reduce((sum, read) => sum + read.mock.calls.length, 0);
      };
      look();
      const before = look();
      const path = join(threadDir(folder, A), relays(folder, A)[0]);
      const file = JSON.parse(gunzipSync(readFileSync(path)).toString());
      file.versions.forEach((version: { seq: number }, index: number) => writeFileSync(join(threadDir(folder, A), `from-${C}-${version.seq}-${version.seq}.json.gz`),
        gzipSync(JSON.stringify({ ...file, versions: [version], hashes: [file.hashes[index]] }))));
      expect(relays(folder, A).length).toBeGreaterThan(4);
      look();
      expect(look()).toBe(before);
    } finally {
      for (const read of reads) read.mockRestore();
      closeMessageDb();
    }
  });

  it("are asked for once, not at every look", async () => {
    const folder = syncFolder();
    const { a } = await leave(folder, twoMore);
    expect((await a.snapshot()).handOns).toBe(1);
    for (const method of ["pull", "poll", "pull"]) await a.call(method);
    expect((await a.snapshot()).handOns).toBe(1);
    const [name, ...more] = relays(folder, A);
    expect(more).toEqual([]);
    for (const _ of ["once", "twice"]) {
      rmSync(join(threadDir(folder, A), name));
      for (const method of ["pull", "pull"]) await a.call(method);
      expect(relays(folder, A)).toEqual([name]); // a file that got lost is written again
    }
  });

  it("are asked for again in another folder that holds the same files", async () => {
    const [folder, next] = [syncFolder(), syncFolder()];
    const { a, c } = await meet(folder);
    await twoMore(c);
    await live(c, a, SHARED);
    await c.close();
    await a.call("append", { text: "a1" });
    for (const method of ["flush", "pull"]) await a.call(method);
    carry(folder, C, next);
    await a.call("move", { text: next });
    for (const method of ["flush", "pull"]) await a.call(method);
    expect(relays(next, A)).toEqual(relays(folder, A));
    expect(relays(next, A)).toHaveLength(1);
  });

  it.each([["", false], [", also when a turn began there just as that came in", true]] as const)("go out from a PC that only reads, when a third PC wrote on top and left as well%s", async (_, busy) => {
    const folder = syncFolder();
    const { a, b, c } = await meet(folder);
    await twoMore(c);
    for (const pc of [a, b]) await live(c, pc, SHARED);
    await c.close();
    await b.call("append", { text: "b1" });
    await b.call("away", { value: false });
    await b.call("flush");
    await b.call("pull");
    await b.close();
    if (busy) {
      await a.call("race", { count: 5 });
      await a.call("pull");
      const { rows, handOns } = await a.snapshot();
      expect([texts(rows), handOns, relays(folder, A)]).toEqual([["c1", "c2", "c3"], 1, []]); // looked while b1 was half in
      await a.call("live", { value: false });
    }
    await a.call("pull");
    expect([relays(folder, A).length, relays(folder, B).length]).toEqual([1, 0]);
    const late = syncPc(folder, "d", D);
    await late.call("poll");
    expect(await late.snapshot()).toMatchObject({ rows: ["c1", "c2", "c3", "b1"].map((text) => ({ text })), pending: 0 });
  });

  it.each(["comes back", "is answered"])("begin a chat the folder does not know: the others get it once that PC %s", async (how) => {
    const folder = syncFolder();
    const a = syncPc(folder, "a", A);
    const c = syncPc(folder, "c", C);
    const { threadId } = await c.call<TaskRecord>("create");
    await c.call("append", { threadId, text: "only on live" });
    await live(c, a, 0, threadId);
    await c.close();
    await a.call("poll");
    expect(existsSync(join(folder, "threads-v2", "bot", threadId))).toBe(false);
    if (how === "comes back") await syncPc(folder, "c", C, c.dataDir).call("flush", { threadId });
    else {
      await a.call("append", { threadId, text: "answer" });
      await a.call("flush", { threadId });
      await a.call("poll");
    }
    const b = syncPc(folder, "b", B);
    await b.call("poll");
    const { rows } = await b.call<Snapshot>("snapshot", { threadId });
    expect(texts(rows)).toEqual(how === "comes back" ? ["only on live"] : ["only on live", "answer"]);
  });

  it("go along to a new folder, so the chat is whole there, unless its bot is held back", async () => {
    const { a } = await leave(syncFolder(), twoMore);
    const next = syncFolder();
    await a.call("move", { text: next });
    await a.call("hold", { value: true });
    await a.call("flush");
    await a.call("poll");
    await a.call("pull");
    expect(relays(next, A)).toEqual([]);
    await a.call("hold", { value: false });
    await a.call("flush");
    await a.call("pull");
    const b = syncPc(next, "b", B);
    await b.call("poll");
    expect(texts((await b.snapshot()).rows)).toEqual(["c1", "c2", "c3", "a1", "a2"]);
    expect((await b.snapshot()).pending).toBe(0);
  });
});

/** Each PC has a folder of its own, as with Drive; `carry` brings one PC's files over. */
function carry(from: string, writer: string, to: string, wanted = (_name: string) => true): void {
  mkdirSync(threadDir(to, writer), { recursive: true });
  for (const name of readdirSync(threadDir(from, writer)).filter(wanted)) copyFileSync(join(threadDir(from, writer), name), join(threadDir(to, writer), name));
}

const shown = ({ rows, leaf }: Snapshot) => {
  const path: Message[] = [];
  for (let id = leaf; id;) {
    const row = rows.find((candidate) => candidate.id === id)!;
    path.unshift(row);
    id = row.parentId ?? null;
  }
  return texts(path);
};

describe("a PC that left with updates nobody wrote on", { timeout: 60_000 }, () => {
  /** C asks and gets an answer, which reach A live only; meanwhile B writes under c1. With `aside`, A views another version of a line and comes back:
   *  one of c1, writing there too with "write", or C's own first wording of the question, which left with it. */
  async function split(aside?: "view" | "write" | "wording") {
    const [fa, fb, fc] = [syncFolder(), syncFolder(), syncFolder()];
    const [a, b, c] = [syncPc(fa, "a", A), syncPc(fb, "b", B), syncPc(fc, "c", C)];
    const earlier = aside && await c.call<Message>("append", { text: "c0" });
    const first = earlier ? await c.call<Message>("branch", { id: earlier.id, text: "c1" }) : await c.call<Message>("append", { text: "c1" });
    await c.call("flush");
    const shared = (await c.call<LivePacketBatch>("packets")).packets.at(-1)!.seq;
    for (const [pc, folder] of [[a, fa], [b, fb]] as const) {
      carry(fc, C, folder);
      await pc.call("pull");
    }
    const worded = aside === "wording" && await c.call<Message>("append", { text: "first wording" });
    const asked = worded ? await c.call<Message>("branch", { id: worded.id, text: "old question" }) : await c.call<Message>("append", { text: "old question" });
    const answered = await c.call<Message>("append", { role: "bot", text: "old answer" });
    await live(c, a, shared);
    await b.call("append", { text: "b1" });
    await b.call("flush");
    if (earlier) {
      await a.call("head", { id: (worded || earlier).id });
      if (aside !== "view") await a.call("append", { text: "aside" });
      await a.call("head", { id: (aside === "view" ? first : answered).id });
    }
    for (const method of ["pull", "flush", "pull"]) await a.call(method);
    const reach = async (to: SyncPc, folder: string, from: string, writer: string) => {
      if (existsSync(threadDir(from, writer))) carry(from, writer, folder);
      await to.call("pull");
      await to.call("flush");
    };
    /** Everybody meets everybody again, also in a chat they no longer list. */
    const settle = async () => {
      for (let round = 0; round < 2; round++) for (const [pc, folder] of [[b, fb], [a, fa], [c, fc]] as const) {
        for (const [from, writer] of [[fa, A], [fb, B], [fc, C]]) if (from !== folder && existsSync(threadDir(from, writer))) carry(from, writer, folder);
        await pc.call("poll");
        await pc.call("flush");
      }
    };
    return { a, b, c, fa, fb, fc, asked, reach, settle };
  }

  const looks = [["", undefined], [", also when somebody looked at another version of a line and came back", "view"],
    [", also when somebody wrote under another version of a line and came back", "write"],
    [", also when somebody wrote under its first wording and came back", "wording"]] as const;
  const chats = async (pc: SyncPc) => (await pc.snapshot()).tasks.map((task) => task.threadId);

  it.each(looks)("keeps the question it changed and its new answer on screen everywhere%s", async (_, aside) => {
    const { b, c, fa, fb, fc, asked, reach } = await split(aside);
    await c.call("branch", { id: asked.id, text: "new question" });
    await c.call("append", { role: "bot", text: "new answer" });
    await c.call("flush");
    await reach(b, fb, fa, A);
    for (let round = 0; round < 2; round++) {
      await reach(b, fb, fc, C);
      await reach(c, fc, fa, A);
      await reach(c, fc, fb, B);
    }
    await reach(b, fb, fc, C);
    await b.call("restart");
    await b.call("poll");
    for (const pc of [b, c]) expect(shown(await pc.snapshot())).toEqual(["c1", "b1", "new question", "new answer"]);
  });

  it.each(looks)("deletes the chat everywhere when it had seen all the others wrote%s", async (_, aside) => {
    const { b, c, fa, fb, fc, reach } = await split(aside);
    if (aside) await reach(c, fc, fa, A);
    await reach(c, fc, fb, B);
    await c.call("create");
    await c.call("delete");
    await c.call("flush");
    await reach(b, fb, fa, A);
    await reach(b, fb, fc, C);
    await reach(c, fc, fb, B);
    for (const pc of [b, c]) {
      await pc.call("restart");
      await pc.call("poll");
      expect(await chats(pc)).not.toContain("thread");
    }
  });

  /** A writes below what C left; C deletes the chat, having seen all but that B then puts its own line below it by itself. Without `met` it had not seen that line at all. */
  async function crossed(met = true) {
    const all = await split();
    const { a, b, c, fa, fb, fc, reach } = all;
    await a.call("append", { text: "a1" });
    for (const method of ["flush", "pull"]) await a.call(method);
    await reach(c, fc, fa, A);
    if (met) await reach(c, fc, fb, B);
    for (const method of ["create", "delete", "flush"]) await c.call(method);
    await reach(b, fb, fa, A);
    expect(shown(await b.snapshot())).toEqual(["c1", "old question", "old answer", "b1", "a1"]);
    return all;
  }

  it.each([["", "b"], [", when that comes in on the PC that deleted it", "c"]] as const)("deletes the chat everywhere, also where a PC has put its own line below the ones handed on by itself%s", async (_, first) => {
    const { a, b, c, fb, fc, settle } = await crossed();
    const updates = async (pc: SyncPc) => (await pc.call<LivePacketBatch>("packets")).packets.map(({ bytes }) => JSON.parse(Buffer.from(bytes, "base64").toString()));
    const moved = await updates(b);
    expect(moved.slice(-2)).toMatchObject([{ kind: "row" }, { kind: "head" }]);
    if (first === "c") {
      carry(fb, B, fc);
      for (const method of ["poll", "flush"]) await c.call(method);
      const { rows, tasks } = await c.snapshot();
      expect([rows, tasks.map((task) => task.threadId)]).toEqual([[], [expect.not.stringMatching(/^thread$/)]]);
    }
    await settle();
    for (const pc of [a, b, c]) {
      await pc.call("restart");
      await pc.call("poll");
      expect(await chats(pc)).not.toContain("thread");
    }
    // a PC on an older version keeps the chat until a deletion says it has seen that move too
    expect((await updates({ b, c }[first])).at(-1)).toMatchObject({ kind: "delete", seen: { [B]: moved.at(-1).seq } });
    expect((await Promise.all([a, b, c].map(updates))).flat().filter(({ kind }) => kind === "delete")).toHaveLength(2);
  });

  it.each([
    ["a line", (b: SyncPc) => b.call("append", { text: "b2" }), true],
    ["a reaction", async (b: SyncPc) => b.call("patch", { id: (await b.snapshot()).leaf!, patch: { reactions: [{ emoji: "👍", by: "user" }] } }), true],
    ["a line that a PC put below others by itself, which", () => undefined, false],
  ] as const)("brings the whole chat back for %s it had not seen", async (_, add, met) => {
    const { a, b, c, settle } = await crossed(met);
    await add(b);
    await settle();
    const all = await Promise.all([a, b, c].map((pc) => pc.snapshot()));
    for (const { rows } of all) expect(texts(rows)).toEqual(expect.arrayContaining(["old question", "old answer", "a1", "b1"]));
    expect(new Set(all.map(({ rows }) => JSON.stringify(rows.filter((row) => row.kind === "text").map((row) => [row.text, row.reactions?.length ?? 0]).toSorted()))).size).toBe(1);
  });

  it("deletes the chat everywhere, also when the turn whose last words were seen went on or was stopped", async () => {
    const folder = syncFolder();
    const { a, b, c } = await meet(folder);
    const { id: lastWords } = await a.call<Message>("append", { text: "Color?" });
    const { id } = await a.call<Message>("append", { role: "bot", text: "Blue", patch: { lastWords } });
    await live(a, b, 0);
    for (const method of ["create", "delete", "flush"]) await b.call(method);
    await a.call("patch", { id, patch: { lastWords: undefined } });
    await a.call("flush");
    for (let round = 0; round < 2; round++) for (const pc of [a, b, c]) for (const method of ["poll", "flush"]) await pc.call(method);
    for (const pc of [a, b, c]) {
      await pc.call("restart");
      await pc.call("poll");
      expect(await chats(pc)).not.toContain("thread");
    }
  });

  it("keeps the changed question on screen everywhere, also when the PC that met both sides settled by itself which one leads", async () => {
    const { a, b, c, fa, fb, fc, asked, reach } = await split();
    await reach(a, fa, fb, B);
    await a.call("pull");
    const own = (await a.call<LivePacketBatch>("packets")).packets.map(({ bytes }) => JSON.parse(Buffer.from(bytes, "base64").toString()));
    expect(own).toMatchObject([{ kind: "row", value: { text: "b1" } }, { kind: "head", seen: { [C]: expect.any(Number) } }]);
    expect(relays(fa, A)).toEqual([]);
    await c.call("branch", { id: asked.id, text: "new question" });
    await c.call("append", { role: "bot", text: "new answer" });
    await c.call("flush");
    await reach(b, fb, fa, A);
    for (let round = 0; round < 2; round++) {
      await reach(b, fb, fc, C);
      for (const [folder, writer] of [[fc, C], [fb, B]]) await reach(a, fa, folder, writer);
      for (const [folder, writer] of [[fa, A], [fb, B]]) await reach(c, fc, folder, writer);
    }
    for (const pc of [a, b, c]) expect(shown(await pc.snapshot())).toEqual(["c1", "new question", "new answer", "b1"]);
  });

  it("does not hold back what the others write from a PC whose version passes over handed-on files", async () => {
    const folder = syncFolder();
    const { a, b, c } = await meet(folder);
    const old = syncFolder();
    const d = syncPc(old, "d", D);
    await c.call("append", { text: "c2" });
    await live(c, a, SHARED);
    await c.close();
    await a.call("pull");
    for (const text of ["b1", "b2"]) {
      await b.call("pull");
      await b.call("append", { text });
      await b.call("flush");
      for (const writer of [A, B, C].filter((one) => existsSync(threadDir(folder, one)))) carry(folder, writer, old, (name) => !name.startsWith("from-"));
      await d.call("pull");
    }
    expect(await d.snapshot()).toMatchObject({ rows: ["c1", "b1", "b2"].map((text) => ({ text })), pending: 0 });
  });
});
