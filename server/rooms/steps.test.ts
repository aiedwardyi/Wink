import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { RuntimeEvent } from "../contracts.ts";
import { followTurnSteps, RoomSteps, type LiveTurns } from "./steps.ts";

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(100_000); });
afterEach(() => { vi.useRealTimers(); });

const event = (type: RuntimeEvent["type"], turnId: string, more: { itemType?: "tool" | "assistant_text" | "reasoning"; streamKind?: "reasoning_text" | "assistant_text"; delta?: string } = {}) =>
  // SAFETY: followTurnSteps reads only type, threadId, turnId, itemType and streamKind, all set by each caller.
  ({ ...more, type, threadId: "t1", turnId }) as RuntimeEvent;

it("tells the first step at once, then the latest at most once a second", () => {
  const tell = vi.fn();
  const steps = new RoomSteps(tell);
  steps.note("r", "a");
  for (let i = 0; i < 9; i++) { vi.advanceTimersByTime(100); steps.note("r", "a"); }
  expect(tell.mock.calls).toEqual([["r", "a", 100_000]]);
  vi.advanceTimersByTime(100);
  expect(tell.mock.calls).toEqual([["r", "a", 100_000], ["r", "a", 100_900]]);
  steps.note("r", "a", 100_500);
  expect(steps.at("r", "a")).toBe(100_900);
  steps.note("r", "a");
  steps.clear("r", "a");
  vi.advanceTimersByTime(5000);
  expect(tell).toHaveBeenLastCalledWith("r", "a", null);
  expect(tell).toHaveBeenCalledTimes(3);
  expect(steps.ages("r")).toEqual([]);
});

it("follows only the live turn's steps and ends with it", () => {
  const steps = new RoomSteps(vi.fn());
  const hear = followTurnSteps({ seat: (threadId) => threadId === "t1" ? { steps, roomId: "r", id: "a" } : undefined, stale: (_threadId, turnId) => turnId === "old" });
  hear(event("turn.started", "new"));
  vi.advanceTimersByTime(4000);
  hear(event("item.started", "old", { itemType: "tool" }));
  hear(event("turn.notice", "new"));
  expect(steps.at("r", "a")).toBe(100_000);
  hear(event("content.delta", "new", { streamKind: "assistant_text", delta: "x" }));
  expect(steps.ages("r")).toEqual([{ id: "a", ago: 0 }]);
  hear(event("turn.completed", "old"));
  expect(steps.at("r", "a")).toBe(104_000);
  hear(event("turn.completed", "new"));
  expect(steps.at("r", "a")).toBeUndefined();
});

it.each([
  ["thinking pings", event("item.updated", "t", { itemType: "reasoning" })],
  ["thinking text", event("content.delta", "t", { streamKind: "reasoning_text", delta: "x" })],
  ["tool progress", event("item.updated", "t", { itemType: "tool" })],
  ["answer text", event("content.delta", "t", { streamKind: "assistant_text", delta: "x" })],
])("a minute of %s tells a room of no new step", (_name, sign) => {
  const tell = vi.fn();
  const steps = new RoomSteps(tell);
  const turns: LiveTurns = new Map();
  const hear = followTurnSteps({ seat: () => ({ steps, roomId: "r", id: "a" }), stale: () => false, turns });
  hear(event("turn.started", "t"));
  if (sign.type === "content.delta") hear(sign);
  tell.mockClear();
  for (let s = 0; s < 60; s++) { vi.advanceTimersByTime(1000); hear(sign); }
  expect(tell).not.toHaveBeenCalled();
  expect(steps.at("r", "a")).toBe(100_000);
  expect(turns.get("t1")?.at).toBe(100_000);
});

it("keeps every running turn's step for a window that opens mid-turn, in a room or not", () => {
  const turns: LiveTurns = new Map();
  const hear = followTurnSteps({ seat: () => undefined, stale: () => false, turns });
  const at = (type: RuntimeEvent["type"], more?: Parameters<typeof event>[2]) => { vi.advanceTimersByTime(5000); hear(event(type, "t", more)); return turns.get("t1"); };
  expect(at("turn.started")).toMatchObject({ at: 105_000, writing: false });
  expect(at("turn.started")).toMatchObject({ at: 105_000 });
  expect(at("content.delta", { streamKind: "assistant_text", delta: "x" })).toMatchObject({ at: 115_000, writing: true });
  expect(at("item.completed", { itemType: "assistant_text" })).toMatchObject({ at: 120_000, writing: false });
  expect(at("item.started", { itemType: "tool" })).toMatchObject({ at: 125_000, writing: false });
  expect(at("item.completed", { itemType: "tool" })).toMatchObject({ at: 130_000, writing: false });
  expect(at("content.delta", { streamKind: "assistant_text", delta: "x" })).toMatchObject({ at: 135_000, writing: true });
  expect(at("turn.retrying")).toMatchObject({ at: 135_000, writing: false });
  expect(at("turn.completed")).toBeUndefined();
});

it("follows two bots of one group apart: neither's step nor end moves the other's", () => {
  const tell = vi.fn();
  const steps = new RoomSteps(tell);
  const seats = new Map([["main", "a"], ["room-reply-1", "b"]]);
  const hear = followTurnSteps({ seat: (threadId) => ({ steps, roomId: "r", id: seats.get(threadId)! }), stale: () => false });
  const on = (threadId: string, type: RuntimeEvent["type"], more?: Parameters<typeof event>[2]) => hear({ ...event(type, `turn-${threadId}`, more), threadId });
  on("main", "turn.started");
  vi.advanceTimersByTime(5000);
  on("room-reply-1", "turn.started");
  vi.advanceTimersByTime(5000);
  on("main", "item.started", { itemType: "tool" });
  expect([steps.at("r", "a"), steps.at("r", "b")]).toEqual([110_000, 105_000]);
  on("room-reply-1", "turn.completed");
  expect([steps.at("r", "a"), steps.at("r", "b")]).toEqual([110_000, undefined]);
  on("main", "turn.completed");
  expect(steps.ages("r")).toEqual([]);
  expect(tell.mock.calls.filter(([, , at]) => at === null)).toEqual([["r", "b", null], ["r", "a", null]]);
});
