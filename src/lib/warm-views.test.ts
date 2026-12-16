// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { warmLoads, warmViews } from "./warm-views";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const settings = async () => {};
const rest = async () => {};

it.each([
  [{ type: "ethernet" }, false, [settings, rest]],
  [undefined, false, [settings, rest]],
  [{ saveData: true }, false, []],
  [{ type: "wifi" }, true, [settings, rest]],
  [{ type: "unknown" }, true, [settings, rest]],
  [{}, true, [settings, rest]],
  [{ type: "cellular" }, true, [settings]],
  [{ type: "cellular" }, false, [settings, rest]],
  [{ type: "wifi", saveData: true }, true, []],
  [{ type: "cellular", saveData: true }, true, []],
] as const)("warms on %o, phone %s", (connection, phone, loads) => {
  expect(warmLoads(connection, phone, [settings], [rest])).toEqual(loads);
});

it("warms each screen in its own idle slot in a window without the desktop bridge", async () => {
  expect((window as { ogb?: unknown }).ogb).toBeUndefined();
  const slots: (() => void)[] = [];
  vi.stubGlobal("requestIdleCallback", (run: () => void) => slots.push(run));
  const loads = [vi.fn(async () => {}), vi.fn(async () => { throw new Error("chunk"); }), vi.fn(async () => {})];
  warmViews(loads, [], []);
  for (const [index, load] of loads.entries()) {
    expect(slots).toHaveLength(index + 1);
    slots[index]!();
    expect(load).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(slots.length).toBe(Math.min(index + 2, loads.length)));
  }
  expect(loads.every((load) => load.mock.calls.length === 1)).toBe(true);
});

it("leaves a short or expired idle slot and pending input alone, then resumes the same load", () => {
  const slots: IdleRequestCallback[] = [];
  vi.stubGlobal("requestIdleCallback", (run: IdleRequestCallback) => slots.push(run));
  const input = vi.fn(() => true);
  vi.stubGlobal("navigator", { scheduling: { isInputPending: input } });
  const load = vi.fn(async () => {});
  const stop = warmViews([load], [], []);
  const slot = (ms: number, didTimeout = false) => slots.shift()!({ timeRemaining: () => ms, didTimeout });
  slot(35);
  expect(load).not.toHaveBeenCalled();
  input.mockReturnValue(false);
  slot(1);
  slot(0, true);
  expect(load).not.toHaveBeenCalled();
  slot(35);
  expect(load).toHaveBeenCalledOnce();
  stop();
});

it("stops before the next slot once cancelled", () => {
  const slots: (() => void)[] = [];
  vi.stubGlobal("requestIdleCallback", (run: () => void) => { slots.push(run); return 42; });
  vi.stubGlobal("cancelIdleCallback", vi.fn());
  const load = vi.fn(async () => {});
  warmViews([load], [], [])();
  expect(cancelIdleCallback).toHaveBeenCalledWith(42);
  expect(load).not.toHaveBeenCalled();
});

it.each([
  [{ type: "cellular" }, 1],
  [{ type: "cellular", saveData: true }, 0],
] as const)("a phone on %o warms Settings %i time and nothing else", async (connection, warmed) => {
  vi.stubGlobal("navigator", { ...navigator, connection });
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  const slots: (() => void)[] = [];
  vi.stubGlobal("requestIdleCallback", (run: () => void) => slots.push(run));
  const setting = vi.fn(async () => {});
  const view = vi.fn(async () => {});
  const extra = vi.fn(async () => {});
  warmViews([setting], [view], [extra]);
  while (slots.length) {
    slots.shift()!();
    await Promise.resolve();
    await Promise.resolve();
  }
  expect(setting).toHaveBeenCalledTimes(warmed);
  expect(view).not.toHaveBeenCalled();
  expect(extra).not.toHaveBeenCalled();
});

it("falls back to a timer without requestIdleCallback, and cancels it", () => {
  vi.useFakeTimers();
  vi.stubGlobal("requestIdleCallback", undefined);
  const first = vi.fn(async () => {});
  warmViews([first], [], []);
  vi.advanceTimersByTime(1);
  expect(first).toHaveBeenCalledTimes(1);
  const second = vi.fn(async () => {});
  warmViews([second], [], [])();
  vi.advanceTimersByTime(1);
  expect(second).not.toHaveBeenCalled();
});
