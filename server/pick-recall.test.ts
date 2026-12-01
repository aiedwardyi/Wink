import { describe, expect, it } from "vitest";

import { picksBlock, PICKS_BUDGET_BYTES, PICK_KEYS_BUDGET_BYTES } from "./picks.ts";
import { fixtureKey as key, fixturePick as picked, lookupPick, pickTimeline as file, unrecalled, type NeededPick } from "./testing/pick-recall.ts";

const shown = (block: string, i: number) => block.includes(`: ${picked(i)}`);
const keyLine = (block: string) => block.split("\n").find((line) => line.startsWith("Also current, on file: ")) ?? "";
const DAY = 24 * 60 * 60 * 1000;
// still in force, old and new, of every kind
const NEEDED: NeededPick[] = Array.from({ length: 30 }, (_, n) => n * 8 + (n % 4)).map((i) => ({ key: key(i), picked: picked(i) }));

describe("picks budget", () => {
  it("keeps every pick while they fit", () => {
    const block = picksBlock(file(40));
    expect(Buffer.byteLength(block)).toBeLessThan(PICKS_BUDGET_BYTES);
    expect(block).not.toContain("on file in memory/");
    expect(Array.from({ length: 40 }, (_, i) => shown(block, i)).every(Boolean)).toBe(true);
  });

  it("sheds verified card taps, then other taps, then typed picks, oldest first, and lists each by key on file", () => {
    const block = picksBlock(file(240));
    const keys = keyLine(block);
    const picks = Buffer.byteLength(block.replace(`\n${keys}`, ""));
    expect(picks).toBeLessThanOrEqual(PICKS_BUDGET_BYTES);
    // it sheds only what it must: one more shown pick would pass the budget
    expect(PICKS_BUDGET_BYTES - picks).toBeLessThan(Buffer.byteLength(`\n- ${key(239)} (01-01): ${picked(239)}`) + 2);
    const kept = Array.from({ length: 240 }, (_, i) => shown(block, i));
    expect(kept.flatMap((on, i) => (on || keys.includes(key(i)) ? [] : [key(i)]))).toEqual([]);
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

  it("sheds a tap from the last 3 days only once every older tap has left", () => {
    // picks after the 120th are under 3 days old
    const block = picksBlock(file(240), Infinity, Date.UTC(2026, 0, 1) + 120 * 60_000 + 3 * DAY);
    const taps = Array.from({ length: 240 }, (_, i) => i).filter((i) => i % 4);
    expect(taps.filter((i) => i > 120 && !shown(block, i)).length).toBeGreaterThan(0);
    expect(taps.filter((i) => i <= 120 && shown(block, i))).toEqual([]);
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
    expect(unrecalled(block.replace(`\n${keyLine(block)}`, ""), text, NEEDED).length).toBeGreaterThan(0);
    const keptOnly = text.split("\n\n").filter((part) => !part.startsWith("## ") || Array.from({ length: 240 }, (_, i) => i).some((i) => part.includes(key(i)) && shown(block, i))).join("\n\n");
    expect(unrecalled(block, keptOnly, NEEDED).length).toBeGreaterThan(0);
  });

  it("at 600 picks cuts keys in shed order and points the cut ones at a search of the file", () => {
    const text = file(600);
    const block = picksBlock(text);
    const line = keyLine(block);
    const all = Array.from({ length: 600 }, (_, i) => i);
    const rank = (i: number) => (i % 4 === 0 ? 2 : i % 4 === 1 ? 0 : 1);
    const shedOrder = all.filter((i) => !shown(block, i)).sort((a, b) => rank(a) - rank(b) || a - b);
    expect(Buffer.byteLength(line)).toBeLessThanOrEqual(PICK_KEYS_BUDGET_BYTES);
    const cut = Number(/ \(\+(\d+) more: search memory\/decisions\.md for "\| current" headings\)$/.exec(line)?.[1]);
    expect(cut).toBeGreaterThan(0);
    // the keys that survive are the last shed, newest rank first; the cut are the first shed
    const listed = all.filter((i) => line.includes(key(i))).sort((a, b) => line.indexOf(key(a)) - line.indexOf(key(b)));
    expect(listed).toEqual([...shedOrder].reverse().slice(0, shedOrder.length - cut));
    expect(shedOrder.some((i) => i % 4 === 0)).toBe(true);
    expect(shedOrder.filter((i) => i % 4 === 0 && !listed.includes(i))).toEqual([]);
    expect(text.split("\n").filter((row) => row.startsWith("## ") && row.endsWith(" | current")).length).toBe(600);
    expect(unrecalled(block, text, shedOrder.map((i) => ({ key: key(i), picked: picked(i) })))).toEqual([]);
    expect(unrecalled(block.replace(/ \(\+\d+ more: search[^)]*\)/, ""), text, shedOrder.map((i) => ({ key: key(i), picked: picked(i) }))).length).toBe(cut);
  });
});
