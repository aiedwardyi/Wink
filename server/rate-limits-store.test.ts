import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { liveRateLimits, loadRateLimits, saveRateLimits, type RateLimitsMap } from "./rate-limits-store.ts";

describe("rate-limits-store", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omb-rate-limits-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("carries only confirmed Claude plan information through a partial live update", () => {
    const observedAt = new Date().toISOString();
    const window = { id: "seven_day", usedPercent: 20, resetsAt: null };
    const event = { provider: "claudeAgent", windows: [window] };
    const previous = { windows: [window], observedAt, singleWindow: true };
    expect(liveRateLimits(event, observedAt).singleWindow).toBeUndefined();
    expect(liveRateLimits(event, observedAt, previous).singleWindow).toBe(true);
    expect(liveRateLimits({ ...event, provider: "codex" }, observedAt, previous).singleWindow).toBeUndefined();
    const both = { ...event, windows: [window, { ...window, id: "five_hour" }] };
    expect(liveRateLimits(both, observedAt, previous).singleWindow).toBeUndefined();
  });

  it("roundtrips a report through the file", () => {
    const map: RateLimitsMap = new Map([
      ["claudeHappy", {
        windows: [
          { id: "five_hour", usedPercent: 42, resetsAt: 1_790_000_000_000 },
          { id: "seven_day", usedPercent: 19, resetsAt: null },
        ],
        observedAt: "2026-09-20T00:00:00.000Z",
      }],
      ["agy", {
        windows: [{ id: "seven_day", usedPercent: 100, resetsAt: 1_790_000_000_000, windowMinutes: 10_080, otherPoolLeft: true }],
        observedAt: "2026-09-20T00:00:00.000Z",
        noteLimit: { resetsAt: 1_790_000_000_000 },
      }],
    ]);
    saveRateLimits(map, dir);
    expect(loadRateLimits(dir)).toEqual(map);
  });

  it("returns an empty map for a missing file", () => {
    expect(loadRateLimits(dir)).toEqual(new Map());
  });

  it("returns an empty map for a malformed file without throwing", () => {
    writeFileSync(join(dir, "rate-limits.json"), "{not json");
    expect(loadRateLimits(dir)).toEqual(new Map());
    writeFileSync(join(dir, "rate-limits.json"), JSON.stringify({ claudeHappy: { windows: [], observedAt: "bogus" } }));
    expect(loadRateLimits(dir)).toEqual(new Map());
  });
});
