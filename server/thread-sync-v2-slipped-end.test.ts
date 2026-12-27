import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { Message } from "./store.ts";
import { arrives, closeTwoPcs, HIGH, isNotice, LOW, named, texts, twoPc, visible, type TwoPc } from "./testing/two-pcs.ts";

/** 1.0.354 took such a line for a second try: it joined nothing, and its one look found nothing. */
const EARLIER = `import { ThreadSyncV2 } from "${new URL("./thread-sync-v2.ts", import.meta.url).href}";
  ThreadSyncV2.prototype.merge = async () => undefined;
  ThreadSyncV2.prototype.leftLines = async () => ({ lines: 0, tools: 0, typed: 0, apart: 0 });`;
const MIDDLE = "5b000000-0000-4000-8000-000000000000";
const T = Date.parse("2026-12-24T10:00:00Z");

afterEach(closeTwoPcs);

const says = (pc: TwoPc, text: string, at: number) => pc.call<Message>("append", { role: "bot", text, at });
const types = (pc: TwoPc, text: string, at: number) => pc.call<Message>("append", { text, at });
const lines = async (pc: TwoPc) => texts(await pc.snapshot()).filter(Boolean);
const notices = async (pc: TwoPc) => visible(await pc.snapshot()).filter(isNotice).length;

async function meet(...pcs: TwoPc[]): Promise<void> {
  for (let round = 0; round < 4; round++) for (const pc of pcs) {
    await pc.call("flush");
    for (const other of pcs) if (other !== pc) {
      arrives(pc, other);
      await other.call("poll");
    }
  }
}

/** The laptop's end falls back to `Answer`, and 1.0.352 writes the next line there as if it stood below the newest end. */
async function slips(laptop: TwoPc, to: string, patch: Partial<Message>): Promise<void> {
  await laptop.call("import", { leaf: to });
  await laptop.call("staleNote", { patch: { id: "slipped", ...patch } });
}

/** The same PC, opened again by this version after 1.0.354 looked it through: with `hidden` still on its list, or with nothing left but a new look. */
async function updated(pc: TwoPc, name: string, hidden?: string): Promise<TwoPc> {
  await pc.close();
  const db = new DatabaseSync(join(pc.dataDir, "messages.db"));
  db.exec(`DROP TABLE IF EXISTS sync_v2_looks; CREATE TABLE IF NOT EXISTS sync_v2_searched (thread TEXT PRIMARY KEY) WITHOUT ROWID;
    INSERT OR IGNORE INTO sync_v2_searched VALUES ('thread')`);
  if (hidden) db.prepare("INSERT OR IGNORE INTO sync_v2_hidden VALUES ('thread', ?)").run(hidden);
  else expect(db.prepare("SELECT leaf FROM sync_v2_hidden WHERE leaf != ''").all()).toEqual([]);
  db.close();
  return twoPc(name, pc.writer, { folder: pc.folder, dataDir: pc.dataDir });
}

const BEFORE = ["Ask", "Answer", "Before 0", "Before 1", "Before 2"];

async function chat(...pcs: TwoPc[]): Promise<Message> {
  for (const pc of pcs) await pc.call("still");
  const [home, ...others] = pcs as [TwoPc, ...TwoPc[]];
  await types(home, "Ask", T);
  await home.call("flush");
  for (const pc of others) {
    arrives(home, pc);
    await pc.call("poll");
  }
  const laptop = others[0]!;
  const answer = await says(laptop, "Answer", T + 1);
  for (let i = 0; i < 3; i++) await says(laptop, `Before ${i}`, T + 10 + i);
  await meet(...pcs);
  for (const pc of pcs) expect(await lines(pc)).toEqual(BEFORE);
  return answer;
}

describe("a line an earlier version wrote below an end that had fallen back", { timeout: 90_000 }, () => {
  it.each([
    ["a bot's", { role: "bot", kind: "text", text: "Slipped" }, ["Slipped", "From home"]],
    // what home's bot wrote is its answer to "Ask"
    ["a person's", { role: "user", kind: "text", text: "Slipped" }, ["From home", "Slipped"]],
  ] as const)("shows with every line of both ends, in order, on every PC (%s)", async (_name, patch, order) => {
    const [home, laptop, third] = [twoPc("home", LOW), twoPc("laptop", HIGH), twoPc("third", MIDDLE)];
    const answer = await chat(home, laptop, third);
    await slips(laptop, answer.id, { ...patch, at: T + 30 });
    await says(laptop, "Later", T + 50);
    await says(home, "From home", T + 40);
    await meet(home, laptop, third);
    for (const pc of [home, laptop, third]) {
      expect(await lines(pc)).toEqual([...BEFORE, ...order, "Later"]);
      expect(await notices(pc)).toBe(0);
    }
  });

  it.each([["its end is on the list", true], ["it gets a look", false]])("comes back by itself after the update when %s, once, and stays beside PCs on the earlier version", async (_name, listed) => {
    let home = twoPc("home", LOW, { preload: EARLIER });
    let laptop = twoPc("laptop", HIGH, { preload: EARLIER });
    const third = twoPc("third", MIDDLE, { preload: EARLIER });
    const answer = await chat(home, laptop, third);
    await slips(laptop, answer.id, { kind: "text", text: "Slipped", at: T + 30 });
    const later = await says(laptop, "Later", T + 50);
    await says(home, "From home", T + 40);
    await meet(home, laptop, third);
    for (const pc of [home, laptop, third]) expect(await lines(pc)).toEqual([...BEFORE, "From home"]);
    // a bot wrote them all
    expect(named(await laptop.snapshot())).toBe(0);
    laptop = await updated(laptop, "laptop", listed ? later.id : undefined);
    await laptop.call("poll");
    const all = [...BEFORE, "Slipped", "From home", "Later"];
    expect(await lines(laptop)).toEqual(all);
    await meet(home, laptop, third);
    for (const pc of [home, laptop, third]) expect(await lines(pc)).toEqual(all);
    const { outbox } = await laptop.snapshot();
    await laptop.call("restart");
    await laptop.call("poll");
    expect(await lines(laptop)).toEqual(all);
    expect((await laptop.snapshot()).outbox).toBe(outbox);
    expect(await notices(laptop)).toBe(0);

    await says(third, "Next", T + 70_000);
    home = await updated(home, "home");
    await meet(home, laptop, third);
    for (const pc of [home, laptop, third]) expect(await lines(pc)).toEqual([...all, "Next"]);
  });

  it("stays away when it is the prompt the person edited", async () => {
    const [home, laptop] = [twoPc("home", LOW), twoPc("laptop", HIGH)];
    await chat(home, laptop);
    const prompt = await types(laptop, "Prompt", T + 20);
    await says(laptop, "Old answer", T + 21);
    await meet(home, laptop);
    await laptop.call("branch", { id: prompt.id, text: "Edited" });
    await says(laptop, "New answer", T + 60_000);
    await meet(home, laptop);
    for (const pc of [home, laptop]) expect(await lines(pc)).toEqual([...BEFORE, "Edited", "New answer"]);
  });
});
