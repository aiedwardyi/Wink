import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { Message } from "./store.ts";
import { closeTwoPcs, HIGH, isNotice, LOW, texts, twoPc, visible, type TwoPc } from "./testing/two-pcs.ts";
import type { LivePacketBatch } from "./thread-sync-v2-store.ts";

const MIDDLE = "5b000000-0000-4000-8000-000000000000";
const T = Date.parse("2026-12-24T10:00:00Z");
const neverJoins = `import { ThreadSyncV2 } from "${new URL("./thread-sync-v2.ts", import.meta.url).href}";
  ThreadSyncV2.prototype.merge = async () => undefined;`;
const earlier = `${neverJoins}
  ThreadSyncV2.prototype.leftLines = async () => ({ lines: 0, tools: 0, apart: 0 });`;

afterEach(closeTwoPcs);

const names = (name: string, count: number) => Array.from({ length: count }, (_, i) => `${name} ${i}`);
const lines = async (pc: TwoPc) => texts(await pc.snapshot());

async function takes(pc: TwoPc, from: TwoPc): Promise<void> {
  for (let after = 0; ;) {
    const batch = await from.call<LivePacketBatch>("packets", { after });
    if (!batch.packets.length) return;
    after = batch.packets.at(-1)!.seq;
    await pc.call("ingest", { batch });
  }
}

/** Lines that an earlier version saved and left off the screen without a word. */
async function hides(pc: TwoPc, count: number): Promise<string[]> {
  const end = (await pc.snapshot()).leaf!;
  for (let i = 0; i < count; i++) await pc.call("append", { role: i % 2 ? "bot" : "user", text: `Hidden ${i}`, at: T + 10 + i });
  await pc.call("import", { leaf: end });
  await pc.call("append", { role: "bot", text: "Later", at: T + 500 });
  return names("Hidden", count);
}

/** Two other PCs wrote 1,000 updates each, which came in here while a turn ran. */
async function piles(home: TwoPc): Promise<string[]> {
  const laptop = twoPc("laptop", HIGH);
  const third = twoPc("third", MIDDLE);
  const start = await home.call<LivePacketBatch>("packets");
  for (const [pc, name] of [[laptop, "Laptop"], [third, "Third"]] as const) {
    await pc.call("still");
    await pc.call("ingest", { batch: start });
    await pc.call("batch", { role: "bot", text: name, count: 500 });
  }
  await home.call("live", { value: true });
  for (const pc of [laptop, third]) await takes(home, pc);
  return [...names("Laptop", 500), ...names("Third", 500)];
}

async function turn(pc: TwoPc, name: string): Promise<string[]> {
  await pc.call("live", { value: true });
  await pc.call("append", { text: `Ask ${name}` });
  await pc.call("poll");
  await pc.call("append", { role: "bot", text: `Answer ${name}` });
  return [`Ask ${name}`, `Answer ${name}`];
}

describe("a chat that is never idle", () => {
  it("starts a person's turn at once after a restart, and shows the other PCs' lines before the next one nobody waits for", { timeout: 120_000 }, async () => {
    const home = twoPc("home", LOW);
    await home.call("still");
    await home.call("append", { text: "Start", at: T });
    const waiting = await piles(home);
    await home.call("restart");
    const own = await turn(home, "first");
    expect((await lines(home)).slice(-2)).toEqual(own);
    await home.call("letIn");
    const shown = await lines(home);
    expect(shown[0]).toBe("Start");
    expect(shown.slice(-2)).toEqual(own);
    expect([...shown].sort()).toEqual(["Start", ...waiting, ...own].sort());
  });
});

describe("a chat that was looked through before", () => {
  const lookedThrough = (pc: TwoPc) => {
    const db = new DatabaseSync(join(pc.dataDir, "messages.db"));
    try {
      db.exec("CREATE TABLE IF NOT EXISTS sync_v2_searched (thread TEXT PRIMARY KEY) WITHOUT ROWID; INSERT OR IGNORE INTO sync_v2_searched VALUES ('thread')");
    } finally {
      db.close();
    }
  };

  it.each(["idle", "busy"])("brings back what was hidden since, and reads nothing once all is shown (%s)", async (mode) => {
    const home = twoPc("home", LOW);
    await home.call("still");
    await home.call("append", { text: "Start", at: T });
    const old = await hides(home, 29);
    lookedThrough(home);
    await home.call("flush");
    await home.call("restart");
    const own = mode === "busy" ? await turn(home, "now") : [];
    if (mode === "busy") await home.call("live", { value: false });
    await home.call("poll");
    // "Later" is what the bot said to "Start"
    const shown = ["Start", "Later", ...old, ...own];
    expect(await lines(home)).toEqual(shown);
    const before = await home.snapshot();
    for (let i = 0; i < 3; i++) await home.call("poll");
    const after = await home.snapshot();
    expect([after.looks, after.outbox, after.leaf]).toEqual([before.looks, before.outbox, before.leaf]);
    expect(visible(after).filter(isNotice)).toEqual([]);
  });

  it("looks again for what went off the screen since, without a restart", async () => {
    const home = twoPc("home", LOW, { preload: neverJoins });
    const laptop = twoPc("laptop", HIGH, { preload: neverJoins });
    for (const pc of [home, laptop]) await pc.call("still");
    await home.call("append", { text: "Start", at: T });
    await takes(laptop, home);
    for (const pc of [home, laptop]) await pc.call("poll");
    await home.call("append", { role: "bot", text: "Home", at: T + 10 });
    await laptop.call("append", { role: "bot", text: "Laptop", at: T + 20 });
    await takes(home, laptop);
    await takes(laptop, home);
    for (const pc of [home, laptop]) await pc.call("flush");
    for (let i = 0; i < 3; i++) for (const [pc, other] of [[home, laptop], [laptop, home]] as const) {
      await pc.call("poll");
      await takes(other, pc);
    }
    for (const pc of [home, laptop]) expect(await lines(pc)).toEqual(["Start", "Home", "Laptop"]);
    const { looks } = await home.snapshot();
    for (let i = 0; i < 3; i++) await home.call("poll");
    expect((await home.snapshot()).looks).toBe(looks);
  });

  it("looks again once an earlier version took lines in", async () => {
    const home = twoPc("home", LOW);
    await home.call("still");
    await home.call("append", { text: "Start", at: T });
    await home.call("flush");
    await home.call("poll");
    const old = await hides(home, 3);
    await home.call("flush");
    await home.call("poll");
    expect(await lines(home)).toEqual(["Start", "Later"]);
    const db = new DatabaseSync(join(home.dataDir, "messages.db"));
    db.exec("UPDATE sync_v2_store SET cursor = cursor + 1");
    db.close();
    await home.call("restart");
    await home.call("poll");
    expect(await lines(home)).toEqual(["Start", "Later", ...old]);
  });

  it("brings back what was typed on two PCs at once and settled with a notice before the update, each answer with its question", async () => {
    const pcs = [twoPc("home", LOW, { preload: earlier }), twoPc("laptop", HIGH, { preload: earlier })];
    const [home, laptop] = pcs as [TwoPc, TwoPc];
    for (const pc of pcs) await pc.call("still");
    await home.call("append", { text: "Start", at: T });
    await home.call("flush");
    await takes(laptop, home);
    for (const [i, pc] of pcs.entries()) {
      await pc.call("append", { text: `Question ${i}`, at: T + 10 + i });
      await pc.call("append", { role: "bot", text: `Answer ${i}`, at: T + 20 + i });
      await pc.call("flush");
    }
    await takes(home, laptop);
    await home.call("poll");
    await home.call("append", { role: "bot", text: "Later", at: T + 500 });
    const all = ["Start", "Question 0", "Answer 0", "Question 1", "Answer 1", "Later"];
    expect((await lines(home)).filter((text) => all.includes(text!)).length).toBe(4);
    await home.close();
    const db = new DatabaseSync(join(home.dataDir, "messages.db"));
    db.exec("DROP TABLE IF EXISTS sync_v2_looks; DELETE FROM sync_v2_hidden WHERE leaf != ''; DELETE FROM sync_v2_held");
    db.close();
    lookedThrough(home);
    const next = twoPc("home", LOW, { folder: home.folder, dataDir: home.dataDir });
    await next.call("poll");
    expect((await lines(next)).filter(Boolean)).toEqual(all);
  });

  it("leaves a version the person picked", async () => {
    const home = twoPc("home", LOW);
    await home.call("still");
    await home.call("append", { text: "Start", at: T });
    const kept = await home.call<Message>("append", { text: "Kept", at: T + 1 });
    await home.call("branch", { id: kept.id, text: "Edited" });
    await home.call("append", { role: "bot", text: "Answer" });
    await home.call("head", { id: kept.id });
    lookedThrough(home);
    await home.call("restart");
    await home.call("poll");
    expect(await lines(home)).toEqual(["Start", "Kept"]);
  });
});
