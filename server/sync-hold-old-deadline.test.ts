import { expect, it, vi } from "vitest";

import { steadyNow } from "../shared/steady-time.ts";
import { boot } from "./testing/sync-hold.ts";

it("a line whose ten seconds ended before the update goes at the first look after it", async () => {
  const h = await boot();
  h.queue.queueSteeredMessage(h.bot.id, "thread", "typed before the update", { syncUntil: 1 });
  const restarted = await boot();
  restarted.drain();
  expect(restarted.run.mock.calls.map((call) => call[2])).toEqual(["typed before the update"]);
});

it("a line held by the version before goes by itself when its ten seconds end", async () => {
  const h = await boot();
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  h.queue.queueSteeredMessage(h.bot.id, "thread", "typed before the update", { syncUntil: steadyNow() + 10_000 });
  h.drain();
  await vi.advanceTimersByTimeAsync(9_000);
  expect(h.run).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(h.run).toHaveBeenCalledTimes(1);
});
