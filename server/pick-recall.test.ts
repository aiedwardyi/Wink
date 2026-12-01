import { describe, expect, it } from "vitest";

import { picksBlock, PICKS_BUDGET_BYTES } from "./picks.ts";
import { fixtureKey as key, fixturePick as picked, lookupPick, pickTimeline as file, unrecalled, type NeededPick } from "./testing/pick-recall.ts";

const shown = (block: string, i: number) => block.includes(`: ${picked(i)}`);
// still in force, old and new, of every kind
const NEEDED: NeededPick[] = Array.from({ length: 30 }, (_, n) => n * 8 + (n % 4)).map((i) => ({ key: key(i), picked: picked(i) }));

describe("picks budget", () => {
  it("keeps every pick while they fit", () => {
    const block = picksBlock(file(40));
    expect(Buffer.byteLength(block)).toBeLessThan(PICKS_BUDGET_BYTES);
    expect(block).not.toContain("on file in memory/");
    expect(Array.from({ length: 40 }, (_, i) => shown(block, i)).every(Boolean)).toBe(true);
  });

  it("sheds verified card taps, then other taps, then typed picks, oldest first, and counts them on file", () => {
    const block = picksBlock(file(240));
    expect(Buffer.byteLength(block)).toBeLessThanOrEqual(PICKS_BUDGET_BYTES);
    const kept = Array.from({ length: 240 }, (_, i) => shown(block, i));
    const rank = (i: number) => (i % 4 === 0 ? 2 : i % 4 === 1 ? 0 : 1);
    for (let i = 0; i < 240; i++) {
      if (kept[i]) continue;
      // nothing of a later rank, and nothing older of the same rank, outlives a shed pick
      expect(kept.some((on, j) => on && (rank(j) < rank(i) || (rank(j) === rank(i) && j < i))), `pick ${i}`).toBe(false);
    }
    expect(block).toContain(`${kept.filter((on) => !on).length} more current picks are on file in memory/decisions.md`);
    expect(block).toContain("ask the user before anything hard to undo");
    expect(block.split("\n").at(-1)).toMatch(/Never guess\.$/);
  });

  it("recalls all 30 needed picks from the block or an exact lookup in the file", () => {
    const text = file(240);
    const block = picksBlock(text);
    expect(NEEDED.filter(({ picked }) => !block.includes(picked)).length).toBeGreaterThan(0);
    expect(unrecalled(block, text, NEEDED)).toEqual([]);
    expect(lookupPick(text, key(0))).toBe(picked(0));
  });

  it("fails recall when a shed pick has no lookup path", () => {
    const text = file(240);
    const block = picksBlock(text);
    const unnamed = block.split("\n").filter((line) => !line.includes("on file in memory/")).join("\n");
    expect(unrecalled(unnamed, text, NEEDED).length).toBeGreaterThan(0);
    const keptOnly = text.split("\n\n").filter((part) => !part.startsWith("## ") || Array.from({ length: 240 }, (_, i) => i).some((i) => part.includes(key(i)) && shown(block, i))).join("\n\n");
    expect(unrecalled(block, keptOnly, NEEDED).length).toBeGreaterThan(0);
  });
});
