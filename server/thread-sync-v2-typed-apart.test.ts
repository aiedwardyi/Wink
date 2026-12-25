import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { Message } from "./store.ts";
import { arrives, closeTwoPcs, HIGH, isNotice, LOW, texts, twoPc, visible, type TwoPc } from "./testing/two-pcs.ts";

const MIDDLE = "5b000000-0000-4000-8000-000000000000";
const T = Date.parse("2026-12-24T10:00:00Z");
/** 1.0.354 leaves two lines typed on two PCs apart. */
const EARLIER = `import { ThreadSyncV2 } from "${new URL("./thread-sync-v2.ts", import.meta.url).href}";
  ThreadSyncV2.prototype.merge = async () => undefined;
  ThreadSyncV2.prototype.leftLines = async () => ({ lines: 0, tools: 0, apart: 0 });`;

afterEach(closeTwoPcs);

const says = (pc: TwoPc, text: string, at: number) => pc.call<Message>("append", { role: "bot", text, at });
const types = (pc: TwoPc, text: string, at: number) => pc.call<Message>("append", { text, at });
const edits = (pc: TwoPc, row: Message, text: string) => pc.call<Message>("branch", { id: row.id, text });
const lines = async (pc: TwoPc) => texts(await pc.snapshot());

async function meet(...pcs: TwoPc[]): Promise<void> {
  for (let round = 0; round < 4; round++) for (const pc of pcs) {
    await pc.call("flush");
    for (const other of pcs) if (other !== pc) {
      arrives(pc, other);
      await other.call("poll");
    }
  }
}

async function show(pcs: TwoPc[], want: string[]): Promise<void> {
  for (const pc of pcs) expect((await lines(pc)).filter(Boolean)).toEqual(want);
}

/** "Color?" on one PC and "Number?" on the other, both answered before they meet. */
async function twoQuestions(home: TwoPc, laptop: TwoPc, ...others: TwoPc[]): Promise<{ color: Message; number: Message }> {
  for (const pc of [home, laptop, ...others]) await pc.call("still");
  await types(home, "Start", T);
  await meet(home, laptop, ...others);
  const color = await types(home, "Color?", T + 10);
  const number = await types(laptop, "Number?", T + 20);
  await says(home, "Blue", T + 30);
  await says(laptop, "Seven", T + 40);
  return { color, number };
}

describe("two questions typed on two PCs at the same time", { timeout: 90_000 }, () => {
  it.each([["", ""], ["1.0.354 on the first", "home"], ["1.0.354 on the second", "laptop"]])("both show on every PC, each with its own answer %s", async (_name, old) => {
    const [home, laptop, third] = [twoPc("home", LOW, { preload: old === "home" ? EARLIER : "" }), twoPc("laptop", HIGH, { preload: old === "laptop" ? EARLIER : "" }), twoPc("third", MIDDLE)];
    await twoQuestions(home, laptop, third);
    await meet(home, laptop, third);
    const all = ["Start", "Color?", "Blue", "Number?", "Seven"];
    await show([home, laptop, third], all);
    await says(home, "More", T + 60_000);
    await meet(home, laptop, third);
    await show([home, laptop, third], [...all, "More"]);
    for (const pc of [home, laptop, third]) expect(visible(await pc.snapshot()).filter(isNotice)).toEqual([]);
  });

  it.each([["earlier", "color"], ["later", "number"]] as const)("only the replaced version stays away when the %s one was edited before they met", async (_name, which) => {
    const [home, laptop] = [twoPc("home", LOW), twoPc("laptop", HIGH)];
    const asked = await twoQuestions(home, laptop);
    const pc = which === "color" ? home : laptop;
    await edits(pc, asked[which], "Edited?");
    await says(pc, "New answer", Date.now());
    await meet(home, laptop);
    await show([home, laptop], which === "color" ? ["Start", "Number?", "Seven", "Edited?", "New answer"] : ["Start", "Color?", "Blue", "Edited?", "New answer"]);
  });

  it.each([["earlier", "color"], ["later", "number"]] as const)("only the replaced version stays away when the %s one is edited after they met", async (_name, which) => {
    const [home, laptop] = [twoPc("home", LOW), twoPc("laptop", HIGH)];
    const asked = await twoQuestions(home, laptop);
    await meet(home, laptop);
    await edits(home, asked[which], "Edited?");
    await says(home, "New answer", Date.now());
    await meet(home, laptop);
    const all = which === "color" ? ["Start", "Edited?", "New answer", "Number?", "Seven"] : ["Start", "Color?", "Blue", "Edited?", "New answer"];
    await show([home, laptop], all);
    await home.call("restart");
    await meet(home, laptop);
    await show([home, laptop], all);
  });

  it("come back in one look after the update, each with its own answer", async () => {
    const [home, laptop] = [twoPc("home", LOW, { preload: EARLIER }), twoPc("laptop", HIGH, { preload: EARLIER })];
    await twoQuestions(home, laptop);
    await meet(home, laptop);
    const before = await lines(home);
    expect(before.includes("Color?") && before.includes("Number?")).toBe(false);
    await home.close();
    const db = new DatabaseSync(join(home.dataDir, "messages.db"));
    db.exec("DELETE FROM sync_v2_looks; DELETE FROM sync_v2_hidden WHERE leaf != ''");
    db.close();
    const updated = twoPc("home", LOW, { folder: home.folder, dataDir: home.dataDir });
    await meet(updated, laptop);
    await show([updated, laptop], ["Start", "Color?", "Blue", "Number?", "Seven"]);
  });

  it("lose what was typed below both when the earlier one is edited, as in any chat", async () => {
    const [home, laptop] = [twoPc("home", LOW), twoPc("laptop", HIGH)];
    const asked = await twoQuestions(home, laptop);
    await meet(home, laptop);
    await types(laptop, "Next?", T + 50);
    await meet(home, laptop);
    await edits(home, asked.color, "Edited?");
    await meet(home, laptop);
    await show([home, laptop], ["Start", "Edited?", "Number?", "Seven"]);
  });
});
