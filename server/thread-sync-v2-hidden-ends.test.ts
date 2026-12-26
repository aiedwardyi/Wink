import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { closeTwoPcs, HIGH, isNotice, LOW, texts, twoPc, visible, type TwoPc } from "./testing/two-pcs.ts";
import { wroteBelow } from "./thread-sync-path.ts";
import type { LivePacketBatch } from "./thread-sync-v2-store.ts";

const T = Date.parse("2026-12-24T10:00:00Z");

afterEach(closeTwoPcs);

async function takes(pc: TwoPc, from: TwoPc): Promise<void> {
  for (let after = 0; ;) {
    const batch = await from.call<LivePacketBatch>("packets", { after });
    if (!batch.packets.length) return;
    after = batch.packets.at(-1)!.seq;
    await pc.call("ingest", { batch });
  }
}

/** The same PC, started again after `change`: a running one still writes on its own. */
async function changed(pc: TwoPc, change: (db: DatabaseSync) => void): Promise<TwoPc> {
  await pc.close();
  onDisk(pc, change);
  const again = twoPc("home", LOW, pc);
  await again.call("still");
  return again;
}

function onDisk<T>(pc: TwoPc, use: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(pc.dataDir, "messages.db"));
  try {
    return use(db);
  } finally {
    db.close();
  }
}

/** A long chat with 400 ends booked as hidden that its shown path holds far up, and three lines that are really hidden. */
async function booked(): Promise<{ home: TwoPc; real: string }> {
  const home = twoPc("home", LOW);
  await home.call("still");
  await home.call("append", { text: "Start", at: T });
  await home.call("batch", { role: "bot", text: "Row", count: 700 });
  const end = (await home.snapshot()).leaf!;
  for (let i = 0; i < 3; i++) await home.call("append", { role: "bot", text: `Hidden ${i}`, at: Date.now() });
  const { leaf: real, disk } = await home.snapshot();
  await home.call("import", { leaf: end });
  await home.call("batch", { role: "bot", text: "Later", count: 300 });
  return { real: real!, home: await changed(home, (db) => {
    const add = db.prepare("INSERT OR IGNORE INTO sync_v2_hidden VALUES ('thread', ?)");
    for (const { id } of disk.slice(50, 450)) add.run(id);
    add.run(real);
  }) };
}

describe("ends the shown path holds far up", () => {
  it("are no part of the join when another PC writes too, and go off the list", { timeout: 120_000 }, async () => {
    const { home, real } = await booked();
    const laptop = twoPc("laptop", HIGH);
    await laptop.call("still");
    await takes(laptop, home);
    await home.call("append", { role: "bot", text: "From home" });
    await laptop.call("append", { role: "bot", text: "From the laptop" });
    await takes(home, laptop);
    for (let i = 0; i < 3; i++) await home.call("poll");
    const after = await home.snapshot();
    expect(after.endsAsked).toBeLessThan(5);
    const shown = texts(after);
    for (const text of ["Hidden 0", "Hidden 1", "Hidden 2", "From home", "From the laptop"]) expect(shown.filter((each) => each === text)).toEqual([text]);
    expect(visible(after).filter(isNotice)).toEqual([]);
    const left = onDisk(home, (db) => db.prepare("SELECT leaf FROM sync_v2_hidden WHERE leaf != ''").all().map((row) => String(row.leaf)));
    expect(left.filter((end) => end !== real)).toEqual([]);
  });
});

describe("a turn that begins while the chat is read for hidden lines", () => {
  it("costs no second read, and its lines stay below", async () => {
    let home = twoPc("home", LOW);
    await home.call("still");
    await home.call("append", { text: "Start", at: T });
    const end = (await home.snapshot()).leaf!;
    for (let i = 0; i < 3; i++) await home.call("append", { role: "bot", text: `Hidden ${i}`, at: T + 10 + i });
    await home.call("import", { leaf: end });
    await home.call("append", { role: "bot", text: "Later", at: T + 500 });
    await home.call("flush");
    home = await changed(home, (db) => db.exec("DELETE FROM sync_v2_hidden"));
    let looks = 0;
    for (let count = 1; !looks; count++) {
      await home.call("race", { count });
      await home.call("poll");
      ({ looks } = await home.snapshot());
    }
    expect(texts(await home.snapshot())).toEqual(["Start", "Later"]);
    await home.call("append", { text: "Ask" });
    await home.call("append", { role: "bot", text: "Answer" });
    await home.call("live", { value: false });
    for (let i = 0; i < 3; i++) await home.call("poll");
    const after = await home.snapshot();
    expect(texts(after)).toEqual(["Start", "Hidden 0", "Hidden 1", "Hidden 2", "Later", "Ask", "Answer"]);
    expect(after.looks).toBe(1);
  });
});

describe("the lines written below a held end", () => {
  const chat = (rows: Array<[id: string, parentId: string | null, at: number]>) => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE messages (thread_id TEXT, id TEXT, at INTEGER, json TEXT, PRIMARY KEY(thread_id, id))");
    const add = db.prepare("INSERT INTO messages VALUES ('thread', ?, ?, ?)");
    for (const [id, parentId, at] of rows) add.run(id, at, JSON.stringify({ parentId }));
    let reads = 0;
    const prepare = db.prepare.bind(db);
    db.prepare = (sql: string) => {
      const statement = prepare(sql);
      const get = statement.get.bind(statement);
      const all = statement.all.bind(statement);
      statement.get = ((...params: string[]) => {
        reads++;
        return get(...params);
      }) as typeof statement.get;
      statement.all = ((...params: string[]) => {
        reads++;
        return all(...params);
      }) as typeof statement.all;
      return statement;
    };
    return { db, reads: () => reads };
  };
  const long = Array.from({ length: 5_000 }, (_, i): [string, string | null, number] => [`row ${i}`, i ? `row ${i - 1}` : null, i]);

  it("are found without a read of the whole chat", () => {
    const { db, reads } = chat([...long, ["shown", "row 10", 6_000], ["new", "shown", 7_000]]);
    expect(wroteBelow(db, "thread", "shown", 6_500, "row 4999")).toEqual(["new"]);
    expect(reads()).toBeLessThan(10);
    db.close();
  });

  it("leave out one on the way up from the held end, also far up", () => {
    const { db } = chat([["shown", null, 0], ...long.map(([id, parentId, at]): [string, string | null, number] => [id, parentId ?? "shown", at + 10]), ["new", "shown", 9_000]]);
    expect(wroteBelow(db, "thread", "shown", 5, "row 4999")).toEqual(["new"]);
    db.close();
  });
});
