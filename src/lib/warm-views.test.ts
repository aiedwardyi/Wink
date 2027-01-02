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

it("warms the pane's own tools too", async () => {
  const tools = vi.fn(async () => {});
  vi.doMock("@/components/ShowPane", () => ({ warmPaneTools: tools }));
  const slots: (() => void)[] = [];
  vi.stubGlobal("requestIdleCallback", (run: () => void) => slots.push(run));
  try {
    warmViews([settings], []);
    await vi.waitFor(() => {
      slots.shift()?.();
      expect(tools).toHaveBeenCalledTimes(1);
    }, { timeout: 10_000, interval: 1 });
  } finally {
    vi.doUnmock("@/components/ShowPane");
  }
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

function idle() {
  const slots = new Map<number, IdleRequestCallback>();
  let id = 0;
  vi.stubGlobal("requestIdleCallback", (run: IdleRequestCallback) => {
    slots.set(++id, run);
    return id;
  });
  vi.stubGlobal("cancelIdleCallback", (key: number) => slots.delete(key));
  return (budget: number) => {
    const batch = Array.from(slots);
    slots.clear();
    for (const [, run] of batch) run({ didTimeout: budget === 0, timeRemaining: () => budget });
    return batch.length;
  };
}

it.each([[0, false], [30, true]] as const)("leaves a %i ms idle slot alone with input pending = %s", (budget, pending) => {
  const run = idle();
  Object.defineProperty(navigator, "scheduling", { configurable: true, value: { isInputPending: () => pending } });
  const load = vi.fn(async () => {});
  const cleanup = warmViews([load], [], []);
  try {
    expect(run(budget)).toBe(1);
    expect.soft(load).not.toHaveBeenCalled();
    Object.defineProperty(navigator, "scheduling", { configurable: true, value: { isInputPending: () => false } });
    run(30);
    expect(load).toHaveBeenCalledTimes(1);
  } finally {
    cleanup();
    Reflect.deleteProperty(navigator, "scheduling");
    vi.unstubAllGlobals();
  }
});
