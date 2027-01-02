import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { claudeRateLimitWindows } from "./drivers/rate-limits.ts";
import { KeepGoing } from "./keep-going.ts";
import { liveRateLimits } from "./rate-limits-store.ts";
import type { TaskResumePacket } from "./task-state.ts";

it("Keep Going starts an approved step after a carried Opus week resets", async () => {
  const noon = Date.parse("2026-12-29T12:00:00Z");
  const at = (minutes: number) => new Date(noon + minutes * 60_000).toISOString();
  const event = (info: unknown) => ({ provider: "claudeAgent", windows: claudeRateLimitWindows(info) });
  const full = liveRateLimits(event({ unifiedWindows: {
    five_hour: { utilization: 0.1, resetsAt: noon + 3_600_000 },
    seven_day: { utilization: 0.3, resetsAt: noon + 86_400_000 },
    seven_day_opus: { utilization: 1, resetsAt: noon },
  } }), at(-15));
  const partial = liveRateLimits(event({ rateLimitType: "five_hour", utilization: 0.2, resetsAt: noon + 3_600_000 }), at(-5), full);
  const packet: TaskResumePacket = {
    v: 1, threadId: "t1", botId: "b1", goal: "Check notes", plan: [{ step: "Read notes", status: "pending" }],
    completed: [], evidence: [], artifacts: [], blockers: [], nextAction: "", updatedAt: 0, updatedBy: "bot", flushReason: "progress", turnsAtWrite: 0,
  };
  const dispatch = vi.fn(async () => {});
  const deps = {
    now: () => noon + 60_000, deviceId: () => "desk", botThreadId: () => "t1", model: () => "claude-opus-5-6",
    busy: () => false, queuedSends: () => false, wakesPaused: () => false, packet: () => packet,
    usage: async () => partial, livePanes: async () => 0, dispatch, paused() {}, waiting() {}, changed() {},
    file: join(DATA_DIR, "keep-going.json"),
  };
  const keep = new KeepGoing(deps);
  keep.enable("b1", "t1", packet);
  await expect(keep.check("b1")).resolves.toEqual({ dispatched: "Read notes" });
  expect(dispatch).toHaveBeenCalledOnce();
});
