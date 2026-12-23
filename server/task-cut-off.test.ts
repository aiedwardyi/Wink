import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

import { cutOffBots, saveCutOffBots } from "./task-cut-off.ts";
import { TASK_STATE_DIR, type TaskResumePacket } from "./task-state.ts";

const packet = (updatedAt: number, threadId = "cut-off"): TaskResumePacket => ({
  v: 1, threadId, botId: "a", goal: "", plan: [], completed: [], evidence: [], artifacts: [], blockers: [], nextAction: "", updatedAt, updatedBy: "harness", flushReason: "shutdown", turnsAtWrite: 0,
});

it("names every bot a close cut off, until the task is saved again", () => {
  mkdirSync(TASK_STATE_DIR, { recursive: true });
  const bots = [{ botId: "a", lineId: "u1" }, { botId: "b" }];
  saveCutOffBots(packet(5), bots);
  expect(cutOffBots(packet(5))).toEqual(bots);
  expect(cutOffBots(packet(6))).toEqual([]);
  expect(cutOffBots(packet(5, "never-saved"))).toEqual([]);
  writeFileSync(join(TASK_STATE_DIR, "cut-off.cutoff.json"), "{ half");
  expect(cutOffBots(packet(5))).toEqual([]);
});
