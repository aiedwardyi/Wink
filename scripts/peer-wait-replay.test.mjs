import { describe, expect, it } from "vitest";
import { replay } from "./peer-wait-replay.mjs";

const item = { at: 100, start: 300, dst: "b", src: "a", ask: true, len: 27 };
const rows = [[80, "p", 7], [140, "s", 0], [160, "s", 0], [200, "a", 1], [225, "n", 2], [280, "a", 2], [302, "q", 27], [350, "a", 3]];
const ways = { order: () => ({ priority: true }), tool: () => ({ live: true, reply: "tool" }) };
const run = (events = rows, handoffs = [item], engine = "codex") =>
  replay({ handoffs, chats: { b: { rows: events, engines: [[10, engine]] } } }, ways);

describe("peer wait replay", () => {
  it("reconstructs a start from the incoming message even when the reference time is wrong", () => {
    expect(run().calibrated).toBe(true);
    const shifted = run(rows, [{ ...item, start: 800 }]);
    expect(shifted.calibrated).toBe(false);
    expect(shifted.reconstructed).toEqual([202, 202, 202]);
  });

  it("keeps service time when moving before a report and never jumps a person", () => {
    expect(run().order.answer[0]).toBe(148);
    expect(run(rows.toSpliced(5, 0, [250, "p+", 1])).order.answer[0]).toBe(250);
  });

  it("counts a shared incoming row, but an action only once", () => {
    const result = run(rows, [item, { ...item, at: 110 }]);
    expect(result.matched).toBe(2);
    expect(result.tool.extraTurns).toBe(-1);
    expect(result.tool.answer).toEqual([60, 240, 240]);
  });

  it("leaves unobserved answers unknown and unsupported engines queued", () => {
    const result = run(rows.slice(0, -1), [item], "offline");
    expect(result.tool.read).toEqual(result.today.read);
    expect(result.tool.unknownAnswers).toBe(1);
    expect(result.tool.answer[0]).toBeNull();
  });
});
