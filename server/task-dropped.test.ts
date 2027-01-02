import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { appendDoneLog, doneLines, flushDoneLogAfter, sweepDroppedAsks } from "./task-dropped.ts";
import type { TaskResumePacket } from "./task-state.ts";
import { removeTestData } from "./testing/test-home.ts";
import { WORKSPACES_DIR } from "./workspace.ts";

const DAY = 24 * 60 * 60 * 1000;

describe("task drop log", () => {
  beforeEach(() => {
    removeTestData(DATA_DIR);
  });

  it("keeps recent lines when the clock jumps past the end of retention", () => {
    const dir = join(DATA_DIR, "task-state-dropped");
    const at = Date.now();
    const file = join(dir, "thread-1.jsonl");
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify({ at, botId: "bot-1", threadId: "thread-1", ask: { id: "A1", ask: "Ship the notes", status: "done", at, changedAt: at } }) + "\n");
    const clock = vi.spyOn(Date, "now").mockReturnValue(at + 91 * DAY);
    try {
      sweepDroppedAsks();
      expect(existsSync(file)).toBe(true);
    } finally {
      clock.mockRestore();
    }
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
  it("logs a new ask closed in the same millisecond as the last save", () => {
    const before: TaskResumePacket = { v: 1, threadId: "5f57ec8b-225d-429f-bdf0-78bd1a31d75b", botId: "b", goal: "g", plan: [], completed: [], evidence: [], artifacts: [], blockers: [], nextAction: "", updatedAt: 5, updatedBy: "bot", flushReason: "progress", turnsAtWrite: 0, asks: [{ id: "A1", ask: "Ask 1", status: "open", at: 1, changedAt: 1 }], lastAskId: 1 };
    const after = { ...before, asks: [...before.asks!, { id: "A2", ask: "Ask 2", status: "declined" as const, at: 5, changedAt: 5 }], lastAskId: 2 };

    expect(doneLines(before, after, [], { writer: "bot" }, 5).join("\n")).toContain("Ask A2");
  });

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

describe("flushDoneLogAfter", () => {
  beforeEach(() => {
    removeTestData(DATA_DIR);
  });

  it("waits for engines to stop, even when stopping fails, then writes closes they saved", async () => {
    let fail!: (error: Error) => void;
    const stop = new Promise<void>((_, reject) => { fail = reject; });
    const flushed = flushDoneLogAfter(stop);
    appendDoneLog("bot-1", ["- Ask A1 (chat 1): done"], Date.UTC(2026, 11, 5));
    fail(new Error("dispose failed"));
    await flushed;

    const dir = join(WORKSPACES_DIR, "bot-1", "memory");
    const file = readdirSync(dir).find((name) => name.startsWith("done-"))!;
    expect(readFileSync(join(dir, file), "utf8")).toContain("Ask A1");
    const shutdown = readFileSync(new URL("./index.ts", import.meta.url), "utf8").split(/\r?\n/).filter((code) => code.includes("flushDoneLog"));
    expect(shutdown.join("\n")).toContain("flushDoneLogAfter(registry.disposeAll())");
  });
});
