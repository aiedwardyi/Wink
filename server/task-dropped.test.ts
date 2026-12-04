import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import { doneLines, sweepDroppedAsks } from "./task-dropped.ts";
import type { TaskResumePacket } from "./task-state.ts";
import { removeTestData } from "./testing/test-home.ts";

const DAY = 24 * 60 * 60 * 1000;

describe("task drop log", () => {
  beforeEach(() => {
    removeTestData(DATA_DIR);
  });

  it("keeps 90 days of lines at boot and removes a log left empty", () => {
    const dir = join(DATA_DIR, "task-state-dropped");
    const now = 200 * DAY;
    const line = (at: number) => `${JSON.stringify({ at, botId: "bot-1", threadId: "thread-1", ask: { id: "A1", ask: "Ship the notes", status: "done", at: 0, changedAt: at } })}\n`;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "thread-1.jsonl"), line(now - 91 * DAY) + line(now - 89 * DAY));
    writeFileSync(join(dir, "thread-2.jsonl"), line(now - 120 * DAY));

    sweepDroppedAsks(now);

    expect(readFileSync(join(dir, "thread-1.jsonl"), "utf8")).toBe(line(now - 89 * DAY));
    expect(existsSync(join(dir, "thread-2.jsonl"))).toBe(false);
    const boot = readFileSync(new URL("./index.ts", import.meta.url), "utf8").split(/\r?\n/).filter((code) => code.includes("sweepDroppedAsks("));
    expect(boot).toEqual(['startupTiming.afterPaint("droppedAsks", async () => sweepDroppedAsks());']);
  });
});

describe("doneLines", () => {
  it("asks for the owner's last message once per save, even when there is none", () => {
    const ask = (n: number) => ({ id: "A" + n, ask: "Ask " + n, status: "open" as const, at: 1, changedAt: 1 });
    const before: TaskResumePacket = { v: 1, threadId: "5f57ec8b-225d-429f-bdf0-78bd1a31d75b", botId: "b", goal: "g", plan: [], completed: [], evidence: [], artifacts: [], blockers: [], nextAction: "", updatedAt: 1, updatedBy: "bot", flushReason: "progress", turnsAtWrite: 0, asks: [ask(1), ask(2), ask(3)], lastAskId: 3 };
    const after = { ...before, updatedAt: 2, asks: before.asks!.map((a) => ({ ...a, status: "declined" as const, changedAt: 2 })) };
    let calls = 0;
    const lines = doneLines(before, after, [], { writer: "Mira", said: () => { calls += 1; return undefined; } }, 2);
    expect(lines.length).toBeGreaterThanOrEqual(3);
    expect(calls).toBe(1);
  });
});
