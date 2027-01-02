import { join } from "node:path";
import { expect, it } from "vitest";

import { modelLimitReached } from "../shared/usage-limits.ts";
import { DATA_DIR } from "./config.ts";
import { claudeRateLimitWindows } from "./drivers/rate-limits.ts";
import { hasCapacity } from "./limit-wait.ts";
import { liveRateLimits, loadRateLimits, saveRateLimits, supersededByHit } from "./rate-limits-store.ts";

it("keeps the live Opus week when Sonnet reports just five hours on the same login", () => {
  const now = Date.now();
  const resetsAt = Math.floor(now / 1000) + 3600;
  const update = (info: unknown) => ({ provider: "claudeAgent", windows: claudeRateLimitWindows(info) });
  const first = liveRateLimits(update({ unifiedWindows: {
    five_hour: { utilization: 0.05, resetsAt }, seven_day: { utilization: 0.4, resetsAt },
    seven_day_opus: { utilization: 1, resetsAt },
  } }), new Date(now - 1000).toISOString());
  expect(modelLimitReached(first.windows, "claude-opus-5-6", now)).toBe(true);
  expect(modelLimitReached(first.windows, "claude-sonnet-5-6", now)).toBe(false);
  const next = liveRateLimits(update({ rateLimitType: "five_hour", utilization: 0.1, resetsAt }),
    new Date(now).toISOString(), first);
  expect(next.windows).toContainEqual(expect.objectContaining({ id: "five_hour", usedPercent: 10 }));
  expect(modelLimitReached(next.windows, "claude-opus-5-6", now)).toBe(true);
});

it("lets a kept window go at its reset and never keeps one without a reset", () => {
  const now = Date.now();
  const current = { observedAt: new Date(now - 1000).toISOString(), windows: [
    { id: "seven_day_opus", usedPercent: 100, resetsAt: now }, { id: "seven_day", usedPercent: 100, resetsAt: null },
  ] };
  const event = { provider: "claudeAgent", windows: [{ id: "five_hour", usedPercent: 10, resetsAt: now + 1000 }] };
  expect(liveRateLimits(event, new Date(now).toISOString(), current).windows).toEqual(event.windows);
});

it.each([[10, true], [90, false]])("chooses an account by a kept week only while its own reading is fresh (%i minutes old)", (minutes, expected) => {
  const now = Date.now();
  const resetsAt = now + 86_400_000;
  const live = { provider: "claudeAgent", windows: [{ id: "five_hour", usedPercent: 10, resetsAt }] };
  const full = { observedAt: new Date(now - minutes * 60_000).toISOString(), windows: [...live.windows, { id: "seven_day", usedPercent: 60, resetsAt }] };
  const report = liveRateLimits(live, new Date(now).toISOString(), liveRateLimits(live, new Date(now - 5000).toISOString(), full));
  const dir = join(DATA_DIR, "kept");
  saveRateLimits(new Map([["claude", report]]), dir);
  expect(hasCapacity({ report: loadRateLimits(dir).get("claude"), retryAt: 0 }, "claude-opus-5-6", now)).toBe(expected);
});

it("takes a full reading over a full week kept from before that reading began", () => {
  const now = Date.now();
  const resetsAt = now + 86_400_000;
  const at = (ago: number) => new Date(now - ago).toISOString();
  const live = { provider: "claudeAgent", windows: [{ id: "five_hour", usedPercent: 10, resetsAt }] };
  const hit = { provider: "claudeAgent", windows: [{ id: "seven_day_opus", usedPercent: 100, resetsAt }] };
  const initial = liveRateLimits(hit, at(3000));
  expect(supersededByHit(initial, liveRateLimits(live, at(1000), initial))).toBe(false);
  const before = liveRateLimits(live, at(3000));
  expect(supersededByHit(before, liveRateLimits(live, at(1000), liveRateLimits(hit, at(2000), before)))).toBe(true);
});
