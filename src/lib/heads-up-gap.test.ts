// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { endHeadsUpGap, HEADS_UP_GAP_MS, startHeadsUpGap, useHeadsUpGap } from "./heads-up-gap";

const host = document.createElement("div");
const Probe = () => createElement("output", null, useHeadsUpGap() ? "quiet" : "open");

async function probe() {
  const root = createRoot(host);
  await act(async () => root.render(createElement(Probe)));
  return root;
}

afterEach(() => {
  endHeadsUpGap();
  vi.useRealTimers();
});

it("a close keeps cards that open by themselves quiet for one hour", async () => {
  vi.useFakeTimers();
  const root = await probe();
  expect(host.textContent).toBe("open");
  await act(async () => startHeadsUpGap());
  expect(host.textContent).toBe("quiet");
  await act(async () => vi.advanceTimersByTime(HEADS_UP_GAP_MS - 1));
  expect(host.textContent).toBe("quiet");
  await act(async () => vi.advanceTimersByTime(1));
  expect(host.textContent).toBe("open");
  await act(async () => root.unmount());
});

it("a second close starts the hour over, and a tap ends it", async () => {
  vi.useFakeTimers();
  const root = await probe();
  await act(async () => startHeadsUpGap());
  await act(async () => vi.advanceTimersByTime(HEADS_UP_GAP_MS / 2));
  await act(async () => startHeadsUpGap());
  await act(async () => vi.advanceTimersByTime(HEADS_UP_GAP_MS / 2));
  expect(host.textContent).toBe("quiet");
  await act(async () => endHeadsUpGap());
  expect(host.textContent).toBe("open");
  await act(async () => root.unmount());
});

it("reads the hour from the clock, so a PC waking from sleep is not held longer", async () => {
  vi.useFakeTimers();
  startHeadsUpGap();
  vi.setSystemTime(Date.now() + HEADS_UP_GAP_MS);
  const root = await probe();
  expect(host.textContent).toBe("open");
  await act(async () => root.unmount());
});
