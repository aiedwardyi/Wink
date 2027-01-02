import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { modelLimitReached, modelWindows } from "../shared/usage-limits.ts";
import { automaticSiblings } from "./automatic-selection.ts";
import { estimateContextTokens } from "./context-compaction.ts";
import {
  KEEP_GOING_INTERVAL_MS,
  KEEP_GOING_RULES,
  KEEP_GOING_USAGE_FRESH_MS,
  KeepGoing,
  keepGoingPrompt,
  keepGoingTurnOptions,
  type KeepGoingDeps,
  type KeepGoingSkip,
} from "./keep-going.ts";
import type { RateLimitsReport } from "./rate-limits-store.ts";
import { refresher } from "./spawn-usage.ts";
import * as steerQueue from "./steer-queue.ts";
import type { Message } from "./store.ts";
import { recordTaskCompletion, seedTaskResumePacket } from "./task-state-fold.ts";
import type { TaskResumePacket } from "./task-state.ts";

// 12:00 in Seoul
const NOON_KST = Date.parse("2026-10-20T03:00:00Z");
type Plan = TaskResumePacket["plan"];

function packetWith(plan: Plan, blockers: TaskResumePacket["blockers"] = []): TaskResumePacket {
  return {
    v: 1, threadId: "t1", botId: "b1", goal: "ship it", plan, completed: [], evidence: [], artifacts: [], blockers,
    nextAction: "", updatedAt: 0, updatedBy: "bot", flushReason: "progress", turnsAtWrite: 0,
  };
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "keep-going-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function harness(overrides: { deviceId?: string; file?: string } = {}) {
  const state = {
    now: NOON_KST,
    deviceId: overrides.deviceId ?? "pc-a",
    threadId: "t1" as string | null,
    busy: false,
    queued: false,
    stopped: false,
    wakesPaused: false,
    recent: [] as Message[],
    packet: packetWith([{ step: "Write tests", status: "pending" }, { step: "Build UI", status: "pending" }]) as TaskResumePacket | null,
    usage: { windows: [{ id: "five_hour", usedPercent: 40, resetsAt: null }], observedAt: new Date(NOON_KST - 60_000).toISOString() } as RateLimitsReport | null,
    panes: 0 as number | null,
    dispatchError: null as Error | null,
  };
  const dispatch = vi.fn(async (..._args: Parameters<KeepGoingDeps["dispatch"]>) => {
    if (state.dispatchError) throw state.dispatchError;
  });
  const paused = vi.fn();
  const waiting = vi.fn();
  const changed = vi.fn();
  const livePanes = vi.fn(async () => state.panes);
  const deps: KeepGoingDeps = {
    deviceId: () => state.deviceId,
    botThreadId: () => state.threadId,
    busy: () => state.busy,
    queuedSends: () => state.queued,
    stopped: () => state.stopped,
    wakesPaused: () => state.wakesPaused,
    recent: () => state.recent,
    packet: () => state.packet,
    usage: async () => state.usage,
    livePanes,
    dispatch,
    paused,
    waiting,
    changed,
    log: () => {},
    file: overrides.file ?? join(dir, "keep-going.json"),
    now: () => state.now,
  };
  const keepGoing = new KeepGoing(deps);
  return { state, deps, dispatch, paused, waiting, changed, livePanes, keepGoing };
}

function setPlan(h: ReturnType<typeof harness>, plan: Plan) {
  h.state.packet = packetWith(plan);
}

describe("KeepGoing gate", () => {
  const cases: Array<[KeepGoingSkip, (h: ReturnType<typeof harness>) => void]> = [
    ["off", (h) => h.keepGoing.disable("b1")],
    ["not-owner", (h) => { h.state.deviceId = "pc-b"; }],
    ["paused", (h) => h.keepGoing.pause("b1", "bot-paused")],
    ["wakes-paused", (h) => { h.state.wakesPaused = true; }],
    ["task-changed", (h) => { h.state.threadId = "t2"; }],
    ["busy", (h) => { h.state.busy = true; }],
    ["queued", (h) => { h.state.queued = true; }],
    ["no-task-record", (h) => { h.state.packet = null; }],
    ["blockers", (h) => { h.state.packet = packetWith(h.state.packet!.plan, [{ kind: "input", note: "which repo?" }]); }],
    ["no-approved-step", (h) => setPlan(h, [{ step: "Write tests", status: "done" }, { step: "Build UI", status: "done" }])],
    ["usage-unknown", (h) => { h.state.usage = null; }],
    ["usage-stale", (h) => { h.state.usage = { ...h.state.usage!, observedAt: new Date(NOON_KST - 2 * 60 * 60_000 - 1).toISOString() }; }],
    ["usage-low", (h) => { h.state.usage = { ...h.state.usage!, windows: [...h.state.usage!.windows, { id: "seven_day", usedPercent: 100, resetsAt: null }] }; }],
    ["panes-unknown", (h) => { h.state.panes = null; }],
    ["workers-running", (h) => { h.state.panes = 1; }],
  ];

  it("goes on while only another model's week is full", async () => {
    const h = harness();
    h.deps.model = () => "claude-sonnet-5-6";
    h.keepGoing.enable("b1", "t1", h.state.packet);
    h.state.usage = { ...h.state.usage!, windows: [...h.state.usage!.windows, { id: "seven_day_opus", usedPercent: 100, resetsAt: null }] };
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Write tests" });
  });

  it.each(cases)("skips with %s and starts nothing", async (reason, arrange) => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    arrange(h);
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: reason });
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it("keeps going with almost no usage left", async () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    h.state.usage = { ...h.state.usage!, windows: [...h.state.usage!.windows, { id: "seven_day", usedPercent: 99, resetsAt: null }] };
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Write tests" });
  });

  it("keeps starting approved steps past twelve times in one day", async () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    for (let i = 0; i < 48; i++) {
      h.keepGoing.enable("b1", "t1", h.state.packet);
      await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Write tests" });
      h.state.now += 60_000;
    }
    expect(h.dispatch).toHaveBeenCalledTimes(48);
  });

  it("starts the first approved pending step when every gate passes", async () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Write tests" });
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(h.dispatch.mock.calls[0]![1]).toContain('"Write tests"');
    expect(h.keepGoing.receipts("b1")).toEqual([
      expect.objectContaining({ at: NOON_KST, step: "Write tests", outcome: "pending" }),
    ]);
  });
});

describe("KeepGoing and a task that needs the person", () => {
  type Blocker = TaskResumePacket["blockers"][number];
  const plan: Plan = [{ step: "Write tests", status: "pending" }];
  const needs = (...notes: string[]) => packetWith(plan, notes.map((note): Blocker => ({ kind: "input", note })));

  it("says once what it needs, stays quiet after a restart, and goes on once that is settled", async () => {
    const h = harness();
    h.state.packet = needs("Which repo?");
    h.keepGoing.enable("b1", "t1", h.state.packet);
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "blockers" });
    await h.keepGoing.check("b1");
    expect(h.waiting.mock.calls).toEqual([["b1", "t1", "Which repo?"]]);

    const restarted = harness();
    restarted.state.packet = needs("Which repo?");
    await expect(restarted.keepGoing.check("b1")).resolves.toEqual({ skipped: "blockers" });
    expect(restarted.waiting).not.toHaveBeenCalled();
    restarted.state.packet = needs("Which repo?", "Sign in to Drive");
    await restarted.keepGoing.check("b1");
    await restarted.keepGoing.check("b1");
    expect(restarted.waiting.mock.calls).toEqual([["b1", "t1", "Which repo?; Sign in to Drive"]]);
    expect(restarted.dispatch).not.toHaveBeenCalled();

    restarted.state.packet = needs();
    await expect(restarted.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Write tests" });
    restarted.state.packet = needs("Which repo?");
    await restarted.keepGoing.check("b1");
    expect(restarted.waiting).toHaveBeenCalledTimes(2);
    expect(restarted.waiting).toHaveBeenLastCalledWith("b1", "t1", "Which repo?");
  });

  it("does not repeat itself when a turn approves the task again", async () => {
    const h = harness();
    h.state.packet = needs("Which repo?");
    h.keepGoing.enable("b1", "t1", h.state.packet);
    await h.keepGoing.check("b1");
    h.keepGoing.enable("b1", "t1", h.state.packet);
    await h.keepGoing.check("b1");
    expect(h.waiting).toHaveBeenCalledTimes(1);
    // another task is another need, even in the same words
    h.state.threadId = "t2";
    h.keepGoing.enable("b1", "t2", h.state.packet);
    await h.keepGoing.check("b1");
    expect(h.waiting).toHaveBeenLastCalledWith("b1", "t2", "Which repo?");
  });

  it("says it for a login on a step already under way, also after many starts", async () => {
    const h = harness();
    for (let i = 0; i < 12; i++) {
      h.keepGoing.enable("b1", "t1", h.state.packet);
      await h.keepGoing.check("b1");
      h.state.now += 60_000;
    }
    h.state.packet = packetWith([{ step: "Write tests", status: "active" }], [{ kind: "login", note: "Sign in to Drive" }]);
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "blockers" });
    expect(h.waiting.mock.calls).toEqual([["b1", "t1", "Sign in to Drive"]]);
  });

  it("never resends a step after the engine's safety check stopped it", async () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Write tests" });
    h.state.now += KEEP_GOING_INTERVAL_MS;
    h.state.recent.unshift({ id: "r", role: "bot", kind: "activity", at: 1, tool: { name: "error: stopped", ok: false, safetyRefusal: "ChatGPT" } });
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "blockers" });
    h.state.recent.unshift({ id: "n", role: "bot", kind: "text", at: 2, turnStart: "note", text: "Done" });
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "blockers" });
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(h.waiting).not.toHaveBeenCalled();
    h.state.recent.unshift({ id: "u", role: "user", kind: "text", at: 3, text: "Continue" });
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Write tests" });
  });

  it("tries again after a failed turn, then pauses with one line after two tries", async () => {
    const h = harness();
    h.state.packet = packetWith(plan, [{ kind: "engine", note: "The last turn ended before completing." }]);
    h.keepGoing.enable("b1", "t1", h.state.packet);
    for (const result of [{ dispatched: "Write tests" }, { dispatched: "Write tests" }, { skipped: "paused" }, { skipped: "paused" }]) {
      await expect(h.keepGoing.check("b1")).resolves.toEqual(result);
      h.state.now += KEEP_GOING_INTERVAL_MS;
    }
    expect(h.paused).toHaveBeenCalledTimes(1);
    expect(h.waiting).not.toHaveBeenCalled();
  });

  it("does not count a try that asked for help as a failed one", async () => {
    const h = harness();
    h.state.packet = needs();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    await h.keepGoing.check("b1");
    await h.keepGoing.check("b1");
    h.state.packet = needs("Which repo?");
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "blockers" });
    h.state.packet = needs();
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Write tests" });
    expect(h.paused).not.toHaveBeenCalled();
  });

  it("goes on when the person answers before the next check", async () => {
    const h = harness();
    h.state.packet = needs();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    await h.keepGoing.check("b1");
    await h.keepGoing.check("b1");
    h.state.packet = needs("Which repo?");
    h.keepGoing.turnStarted("b1", "t1", true);
    h.state.packet = needs();
    await expect(new KeepGoing(h.deps).check("b1")).resolves.toEqual({ dispatched: "Write tests" });
    expect(h.paused).not.toHaveBeenCalled();
  });

  it.each<Blocker>([
    { kind: "approval", note: "Bash: npm test" },
    { kind: "approval", note: "Bash: npm test", request: true },
    { kind: "input", note: "Pick one", request: true },
  ])("does not wait on a $kind request whose turn is gone", async (blocker) => {
    const h = harness();
    h.state.packet = packetWith(plan, [blocker]);
    h.keepGoing.enable("b1", "t1", h.state.packet);
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Write tests" });
    expect(h.waiting).not.toHaveBeenCalled();
  });

  it("goes on with the step a failed turn left behind, and pauses when that fails too", async () => {
    const h = harness();
    const failed: TaskResumePacket["blockers"] = [{ kind: "engine", note: "The last turn ended before completing." }];
    const steps: Plan = [{ step: "Write tests", status: "done" }, { step: "Build UI", status: "active" }];
    h.state.packet = packetWith([...steps, { step: "Ship", status: "pending" }], failed);
    h.keepGoing.enable("b1", "t1", h.state.packet);
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Build UI" });
    expect(h.dispatch.mock.calls[0]![1]).toContain('"Build UI"');
    expect(h.dispatch.mock.calls[0]![1]).not.toContain("first pending");
    h.state.now += 60_000;
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Build UI" });
    h.state.now += 60_000;
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "paused" });
    expect(h.paused).toHaveBeenCalledExactlyOnceWith("b1", "t1");
  });

  it("tells the person again when a new task needs what a finished one needed", async () => {
    const h = harness();
    h.state.packet = packetWith(plan, [{ kind: "input", note: "Which repo?" }]);
    h.keepGoing.enable("b1", "t1", h.state.packet);
    await h.keepGoing.check("b1");
    h.state.packet = packetWith([{ step: "Write tests", status: "done" }], [{ kind: "input", note: "Which repo?" }]);
    await h.keepGoing.check("b1");
    h.state.packet = packetWith(plan, [{ kind: "input", note: "Which repo?" }]);
    await h.keepGoing.check("b1");
    expect(h.waiting).toHaveBeenCalledTimes(2);
  });

  it("leaves a settled message alone when its only active step is the automatic copy of the message", async () => {
    const h = harness();
    const stamp = { now: h.state.now, turnsAtWrite: 1 };
    const seed = seedTaskResumePacket({ ...stamp, botId: "b1", threadId: "t1", text: "What time is it?", messageId: "m" });
    h.state.packet = recordTaskCompletion(seed, { ...stamp, ok: true, reply: "Noon" });
    h.keepGoing.enable("b1", "t1", h.state.packet);
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "no-approved-step" });
    expect(h.dispatch).not.toHaveBeenCalled();
    h.state.packet = recordTaskCompletion(seed, { ...stamp, ok: false, reply: "" });
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "What time is it?" });
  });

  it("starts a pending step before an active one unless the turn failed", async () => {
    const h = harness();
    const active = { step: "Build UI", status: "active" } as const;
    setPlan(h, [active, { step: "Write tests", status: "pending" }]);
    h.keepGoing.enable("b1", "t1", h.state.packet);
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Write tests" });
    setPlan(h, [active, { step: "Write tests", status: "done" }]);
    h.state.panes = 1;
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "workers-running" });
    h.state.panes = 0;
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Build UI" });
    expect(h.dispatch.mock.calls[1]![1]).toContain('active step "Build UI"');
    setPlan(h, [{ ...active, status: "skipped" }]);
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "no-approved-step" });
    expect(h.dispatch).toHaveBeenCalledTimes(2);
  });

  it.each(["crash", "stop", "shutdown"] as const)("goes on with the step a %s cut before a pending one", async (flushReason) => {
    const h = harness();
    setPlan(h, [{ step: "Build UI", status: "active" }, { step: "Write tests", status: "pending" }]);
    h.state.packet!.flushReason = flushReason;
    h.keepGoing.enable("b1", "t1", h.state.packet);
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Build UI" });
  });

  it("stays quiet about a note left on a finished task, and when switched off", async () => {
    const h = harness();
    h.state.packet = packetWith([{ step: "Write tests", status: "done" }], [{ kind: "input", note: "Which repo?" }]);
    h.keepGoing.enable("b1", "t1", h.state.packet);
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "no-approved-step" });
    h.state.packet = needs("Which repo?");
    h.keepGoing.disable("b1");
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "off" });
    expect(h.waiting).not.toHaveBeenCalled();
  });
});

describe("KeepGoing dispatch", () => {
  it("keeps pending step text out of the diagnostic log", async () => {
    const { keepGoing, deps, state } = harness();
    const log = vi.fn();
    deps.log = log;
    keepGoing.enable("b1", "t1", state.packet);
    expect(await keepGoing.check("b1")).toEqual({ dispatched: "Write tests" });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("started"));
    expect(JSON.stringify(log.mock.calls)).not.toContain("Write tests");
  });

  it("marks the turn unattended and resumes the current chat", async () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    await h.keepGoing.check("b1");
    expect(h.dispatch.mock.calls[0]![2]).toEqual({ threadId: "t1", cardContinuation: true, unattended: true, keepGoingWake: true });
    expect(keepGoingTurnOptions("t9").unattended).toBe(true);
    expect(keepGoingTurnOptions("t9")).not.toHaveProperty("automationSource");
  });

  it("invalidates a wake approval after Off even if the person approves again", () => {
    const { keepGoing, state } = harness();
    keepGoing.enable("b1", "t1", state.packet);
    const verify = keepGoing.wakeGuard("b1", "t1");
    verify();
    keepGoing.disable("b1", true);
    expect(verify).toThrow(/cancelled/);
    keepGoing.enable("b1", "t1", state.packet);
    expect(verify).toThrow(/cancelled/);
    keepGoing.wakeGuard("b1", "t1")();
  });

  it("lets a wake go on after a limit whatever the used-up account has left, but not before a set time or after Off", () => {
    const { keepGoing, state, deps } = harness();
    deps.cachedUsage = () => ({ ...state.usage!, windows: [{ id: "five_hour", usedPercent: 100, resetsAt: null }] });
    keepGoing.enable("b1", "t1", state.packet);
    expect(keepGoing.wakeGuard("b1", "t1")).toThrow(/cancelled/);
    const goesOn = keepGoing.wakeGuard("b1", "t1", true);
    goesOn();
    expect(keepGoing.fromTool("b1", "t1", true, state.packet, new Date(state.now + 60_000).toISOString())).toEqual({ ok: true });
    const early = keepGoing.wakeGuard("b1", "t1", true);
    expect(early).toThrow(/cancelled/);
    state.now += 60_000;
    early();
    keepGoing.disable("b1", true);
    expect(early).toThrow(/cancelled/);
  });

  it("drops the receipt when the bot turns out to be busy at dispatch", async () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    h.state.dispatchError = Object.assign(new Error("busy"), { code: "BOT_BUSY" });
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "busy" });
    expect(h.keepGoing.receipts("b1")).toEqual([]);
  });
});

describe("KeepGoing task approval", () => {
  it("dispatches a step the bot added after approval", async () => {
    const h = harness();
    setPlan(h, [{ step: "Write tests", status: "pending" }]);
    h.keepGoing.enable("b1", "t1", h.state.packet);
    setPlan(h, [{ step: "Write tests", status: "done" }, { step: "Re-walk demo", status: "pending" }]);
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Re-walk demo" });
  });

  it("dispatches a reworded pending step", async () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    setPlan(h, [{ step: "Cover the scheduler with regressions", status: "pending" }, { step: "Build UI", status: "pending" }]);
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Cover the scheduler with regressions" });
  });

  it("matches approved steps by normalized text", async () => {
    const h = harness();
    setPlan(h, [{ step: "  Write   Tests ", status: "pending" }]);
    h.keepGoing.enable("b1", "t1", h.state.packet);
    setPlan(h, [{ step: "write tests", status: "pending" }]);
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "write tests" });
  });

  it.each(["active", "done"] as const)("dispatches a formerly %s step returned to pending", async (status) => {
    const h = harness();
    setPlan(h, [{ step: "Write tests", status }]);
    h.keepGoing.enable("b1", "t1", h.state.packet);
    setPlan(h, [{ step: "Write tests", status: "pending" }]);
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Write tests" });
  });

  it("asks for the first pending step that needs no user and turns off if none qualify", () => {
    const prompt = keepGoingPrompt("User login");
    expect(prompt).toContain("first pending step");
    expect(prompt).toContain("without the user");
    expect(prompt).toContain("set_keep_going(on: false)");
    expect(prompt).toContain("one line");
    expect(prompt).not.toContain("only this step");
    expect(prompt).not.toContain("approved this plan step");
  });
});

describe("KeepGoing failure pause", () => {
  it.each(["plan", "open", "close", "replace", "message"])("waits quietly on a script until a change to %s", async change => {
    const h = harness();
    let scripts = "demo,review";
    h.deps.livePanes = async () => scripts ? { working: 0, scripts } : 0;
    h.keepGoing.enable("b1", "t1", h.state.packet);
    for (let i = 0; i < 2; i++) await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Write tests" });
    for (let i = 0; i < 3; i++) await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "workers-running" });
    h.keepGoing.turnStarted("b1", "group", true);
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "workers-running" });
    expect(h.keepGoing.view("b1")).toEqual({ paused: null });
    expect(h.dispatch).toHaveBeenCalledTimes(2);
    expect(h.paused).not.toHaveBeenCalled();
    expect(h.waiting).not.toHaveBeenCalled();
    if (change === "plan") h.state.packet!.plan[0]!.status = "done";
    if (change === "open") scripts += ",tests";
    if (change === "close") scripts = "";
    if (change === "replace") scripts = "demo,tests";
    if (change === "message") h.keepGoing.turnStarted("b1", "t1", true);
    const step = change === "plan" ? "Build UI" : "Write tests";
    for (let i = 0; i < 2; i++) await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: step });
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: scripts ? "workers-running" : "paused" });
  });

  it("waits for two starts with the same script and keeps waiting across a restart", async () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    await h.keepGoing.check("b1");
    h.deps.livePanes = async () => ({ working: 0, scripts: "demo" });
    for (let i = 0; i < 2; i++) await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Write tests" });
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "workers-running" });
    const restarted = new KeepGoing(h.deps);
    restarted.turnStarted("b1", "t1", false);
    await expect(restarted.check("b1")).resolves.toEqual({ skipped: "workers-running" });
    expect(h.dispatch).toHaveBeenCalledTimes(3);
    expect(h.paused).not.toHaveBeenCalled();
  });

  it("goes on when the script it waited for closed while Wink restarted", async () => {
    const h = harness();
    h.deps.livePanes = async () => ({ working: 0, scripts: "demo" });
    h.keepGoing.enable("b1", "t1", h.state.packet);
    for (let i = 0; i < 2; i++) await h.keepGoing.check("b1");
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "workers-running" });
    h.deps.livePanes = async () => 0;
    const restarted = new KeepGoing(h.deps);
    for (let i = 0; i < 2; i++) await expect(restarted.check("b1")).resolves.toEqual({ dispatched: "Write tests" });
    await expect(restarted.check("b1")).resolves.toEqual({ skipped: "paused" });
    expect(h.paused).toHaveBeenCalledOnce();
  });

  it("goes on while each start finishes something, though the plan stays one step", async () => {
    const h = harness();
    setPlan(h, [{ step: "Check 12 trays", status: "active" }]);
    h.keepGoing.enable("b1", "t1", h.state.packet);
    h.dispatch.mockImplementation(async () => { h.state.packet!.completed.push({ note: "Checked a tray", at: h.state.now + 1 }); });
    for (let i = 0; i < 4; i++) {
      await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Check 12 trays" });
      h.state.now += 60_000;
    }
    h.dispatch.mockImplementation(async () => {});
    for (let i = 0; i < 2; i++) {
      await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Check 12 trays" });
      h.state.now += 60_000;
    }
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "paused" });
  });

  it("pauses after two dispatches in a row without progress and says so once", async () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Write tests" });
    h.state.now += KEEP_GOING_INTERVAL_MS;
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Write tests" });
    h.state.now += KEEP_GOING_INTERVAL_MS;
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "paused" });
    expect(h.dispatch).toHaveBeenCalledTimes(2);
    expect(h.paused).toHaveBeenCalledTimes(1);
    expect(h.paused).toHaveBeenCalledWith("b1", "t1");
    expect(h.keepGoing.view("b1")).toEqual({ paused: "no-progress" });
    expect(h.keepGoing.receipts("b1").map((receipt) => receipt.outcome)).toEqual(["no-progress", "no-progress"]);

    h.state.now += KEEP_GOING_INTERVAL_MS;
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "paused" });
    expect(h.paused).toHaveBeenCalledTimes(1);
  });

  it("counts a step moving to active or a launched worker as progress", async () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    await h.keepGoing.check("b1");
    setPlan(h, [{ step: "Write tests", status: "active" }, { step: "Build UI", status: "pending" }]);
    h.state.now += KEEP_GOING_INTERVAL_MS;
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Build UI" });
    h.state.panes = 1;
    h.state.now += KEEP_GOING_INTERVAL_MS;
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "workers-running" });
    h.state.panes = 0;
    h.state.now += KEEP_GOING_INTERVAL_MS;
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Build UI" });
    expect(h.keepGoing.receipts("b1").map((receipt) => receipt.outcome)).toEqual(["progress", "progress", "pending"]);
    expect(h.paused).not.toHaveBeenCalled();
  });

  it.each([false, true])("pauses after two failed starts until re-approval, script open = %s", async script => {
    const h = harness();
    if (script) h.deps.livePanes = async () => ({ working: 0, scripts: "dev-server-pane" });
    h.keepGoing.enable("b1", "t1", h.state.packet);
    h.state.dispatchError = new Error("engine down");
    for (let i = 0; i < 2; i++) {
      await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "dispatch-failed" });
      h.state.now += KEEP_GOING_INTERVAL_MS;
    }
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "paused" });
    expect(h.paused).toHaveBeenCalledOnce();
    h.state.dispatchError = null;
    h.keepGoing.disable("b1");
    h.state.now += 1;
    h.keepGoing.enable("b1", "t1", h.state.packet);
    expect(h.keepGoing.view("b1")).toEqual({ paused: null });
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Write tests" });
  });

  it.each([[true, false], [false, true]])("pauses with a script open when one start fails and one makes no progress, failed = %s then %s", async (first, second) => {
    const h = harness();
    h.deps.livePanes = async () => ({ working: 0, scripts: "dev-server-pane" });
    h.keepGoing.enable("b1", "t1", h.state.packet);
    for (const failed of [first, second]) {
      h.state.dispatchError = failed ? new Error("engine down") : null;
      await h.keepGoing.check("b1");
      h.state.now += KEEP_GOING_INTERVAL_MS;
    }
    h.state.dispatchError = null;
    for (let i = 0; i < 2; i++) await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "paused" });
    expect(h.paused).toHaveBeenCalledOnce();
    expect(h.dispatch).toHaveBeenCalledTimes(2);
  });

  it("keeps receipts across a restart", async () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    await h.keepGoing.check("b1");
    const reloaded = new KeepGoing(h.deps);
    expect(reloaded.receipts("b1")).toEqual([expect.objectContaining({ step: "Write tests", outcome: "pending" })]);
  });

  const plan: Plan = [
    { step: "Write tests", status: "pending" },
    { step: "Completed check", status: "done" },
    { step: "Ongoing check", status: "active" },
    { step: "Duplicate", status: "done" },
    { step: "Duplicate", status: "pending" },
  ];
  const changes: Array<[string, Plan]> = [
    ["done returning to pending", plan.map((item, i) => i === 1 ? { ...item, status: "pending" } : item)],
    ["an active item completing", plan.map((item, i) => i === 2 ? { ...item, status: "done" } : item)],
    ["an added item", [...plan, { step: "Re-walk demo", status: "pending" }]],
    ["a removed item", plan.filter((_, i) => i !== 1)],
    ["a reworded item", plan.map((item, i) => i === 1 ? { ...item, step: "Checked setup" } : item)],
    ["a duplicate added", [...plan, plan[0]!]],
    ["a duplicate changing status", plan.map((item, i) => i === 4 ? { ...item, status: "done" } : item)],
  ];

  it.each(changes)("counts %s anywhere in the plan as progress", async (_name, next) => {
    const h = harness();
    setPlan(h, plan);
    h.keepGoing.enable("b1", "t1", h.state.packet);
    await h.keepGoing.check("b1");
    setPlan(h, next);
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Write tests" });
    expect(h.keepGoing.receipts("b1")[0]!.outcome).toBe("progress");
    expect(h.paused).not.toHaveBeenCalled();
  });

  it.each([
    ["later pending steps", ["Write tests", "Build UI", "Review"], ["Write tests", "Review", "Build UI"]],
    ["the first pending step", ["Write tests", "Build UI"], ["Build UI", "Write tests"]],
  ] as const)("pauses when only the order changes, including %s", async (_what, first, next) => {
    const h = harness();
    const pending = (steps: readonly string[]): Plan => steps.map(step => ({ step, status: "pending" }));
    setPlan(h, pending(first));
    h.keepGoing.enable("b1", "t1", h.state.packet);
    for (const steps of [next, first]) {
      await h.keepGoing.check("b1");
      setPlan(h, pending(steps));
      h.state.now += KEEP_GOING_INTERVAL_MS;
    }
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "paused" });
    expect(h.dispatch).toHaveBeenCalledTimes(2);
    expect(h.keepGoing.view("b1")).toEqual({ paused: "no-progress" });
  });

  it("does not count unrelated task metadata as plan progress", async () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    await h.keepGoing.check("b1");
    h.state.packet!.nextAction = "Still writing tests";
    await h.keepGoing.check("b1");
    expect(h.keepGoing.receipts("b1")[0]!.outcome).toBe("no-progress");
  });

  it.each(["completed", "removed"])("grades plan progress when all pending items are %s", async (change) => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    await h.keepGoing.check("b1");
    setPlan(h, change === "removed" ? [] : h.state.packet!.plan.map((item) => ({ ...item, status: "done" })));
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "no-approved-step" });
    expect(h.keepGoing.receipts("b1")[0]!.outcome).toBe("progress");
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });

  it("reads old keep-going files with legacy receipts and no delay", async () => {
    const h = harness();
    writeFileSync(h.deps.file!, JSON.stringify({
      v: 1, bots: { b1: {
        on: true, ownerDeviceId: "pc-a", threadId: "t1", revision: 1,
        steps: ["write tests", "build ui"], approvedAt: NOON_KST - 60_000,
        receipts: [{ at: NOON_KST - 30_000, step: "Write tests", outcome: "pending", before: { "write tests": "pending", "build ui": "pending" } }],
      } },
    }));
    const reloaded = new KeepGoing(h.deps);
    expect(reloaded.view("b1")).toEqual({ paused: null });
    await expect(reloaded.check("b1")).resolves.toEqual({ dispatched: "Write tests" });
    expect(reloaded.receipts("b1")[0]!.outcome).toBe("no-progress");
  });
});

describe("KeepGoing off latch", () => {
  it("beats a check already waiting on the terminal bridge", async () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    let answer!: (count: number) => void;
    h.livePanes.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const inFlight = h.keepGoing.check("b1");
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    h.keepGoing.disable("b1");
    answer(0);
    await expect(inFlight).resolves.toEqual({ skipped: "off" });
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.keepGoing.receipts("b1")).toEqual([]);
  });

  it("survives a restart and a bot's pause request", async () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    h.keepGoing.disable("b1");
    const reloaded = new KeepGoing(h.deps);
    expect(reloaded.view("b1")).toBeNull();
    await expect(reloaded.check("b1")).resolves.toEqual({ skipped: "off" });

    h.keepGoing.enable("b1", "t1", h.state.packet);
    h.keepGoing.pause("b1", "bot-paused");
    expect(new KeepGoing(h.deps).view("b1")).toEqual({ paused: "bot-paused" });
  });
});

describe("KeepGoing overnight", () => {
  it("wakes at 04:00 in Seoul", async () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    h.state.now = Date.parse("2026-10-21T04:00:00+09:00");
    h.state.usage!.observedAt = new Date(h.state.now).toISOString();
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Write tests" });
  });
});

describe("KeepGoing two PCs", () => {
  it("never dispatches from a PC that did not turn it on", async () => {
    const file = join(dir, "shared.json");
    const owner = harness({ deviceId: "pc-a", file });
    owner.keepGoing.enable("b1", "t1", owner.state.packet);
    const other = harness({ deviceId: "pc-b", file });
    expect(other.keepGoing.view("b1")).toEqual({ paused: "other-pc" });
    other.keepGoing.tick();
    other.state.now += KEEP_GOING_INTERVAL_MS;
    other.keepGoing.tick();
    await vi.waitFor(() => expect(other.livePanes).not.toHaveBeenCalled());
    await expect(other.keepGoing.check("b1")).resolves.toEqual({ skipped: "not-owner" });
    expect(other.dispatch).not.toHaveBeenCalled();
    await expect(owner.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Write tests" });
  });
});

describe("KeepGoing tick", () => {
  it.each(["tool", "settings"])("checks at the first idle tick after turning it on mid-turn (%s)", async (via) => {
    const h = harness();
    h.keepGoing.turnStarted("b1", "t1", true);
    expect(h.keepGoing.rules("b1", "t1")).toBe("");
    h.state.busy = via === "settings";
    if (via === "settings") h.keepGoing.enable("b1", "t1", h.state.packet);
    else expect(h.keepGoing.fromTool("b1", "t1", true, h.state.packet)).toEqual({ ok: true });
    const checks = vi.spyOn(h.keepGoing, "check");
    h.state.busy = true;
    h.keepGoing.tick();
    expect(h.dispatch).not.toHaveBeenCalled();
    h.state.busy = false;
    h.state.now += 2 * 60_000;
    h.keepGoing.tick();
    await checks.mock.results.at(-1)?.value;
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(KEEP_GOING_RULES).toContain("Don't end a turn");
    h.keepGoing.tick();
    expect(checks).toHaveBeenCalledTimes(1);
  });

  it("checks each bot once per interval and never right after a restart", async () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    h.state.now += KEEP_GOING_INTERVAL_MS - 1;
    h.keepGoing.tick();
    expect(h.livePanes).not.toHaveBeenCalled();
    h.state.now += 1;
    h.keepGoing.tick();
    await vi.waitFor(() => expect(h.dispatch).toHaveBeenCalledTimes(1));

    const restarted = new KeepGoing(h.deps);
    h.state.now += KEEP_GOING_INTERVAL_MS * 3;
    restarted.tick();
    await Promise.resolve();
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });
});

describe("KeepGoing rules block", () => {
  it("shows Stop until the person writes again", () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    h.state.stopped = h.state.wakesPaused = true;
    expect(h.keepGoing.view("b1")?.paused).not.toBeNull();
    expect(h.keepGoing.view("b1")).toEqual({ paused: "bot-paused" });
    h.state.stopped = h.state.wakesPaused = false;
    h.keepGoing.turnStarted("b1", "t1", true);
    expect(h.keepGoing.view("b1")).toEqual({ paused: null });
  });

  it("lets a wake continue after a usage reset without treating the wait as Stop", async () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    const verify = h.keepGoing.wakeGuard("b1", "t1");
    h.state.wakesPaused = true;
    expect(await h.keepGoing.check("b1")).toEqual({ skipped: "wakes-paused" });
    expect(h.keepGoing.rules("b1", "t1")).toContain(KEEP_GOING_RULES);
    expect(verify).not.toThrow();
    h.state.wakesPaused = false;
    expect(await h.keepGoing.check("b1")).toEqual({ dispatched: "Write tests" });
  });

  it("rides the turn instructions only while the switch is on", () => {
    const h = harness();
    expect(h.keepGoing.rules("b1", "t1")).toBe("");
    h.keepGoing.enable("b1", "t1", h.state.packet);
    expect(h.keepGoing.rules("b1", "t1")).toBe(` ${KEEP_GOING_RULES}`);
    expect(KEEP_GOING_RULES).toMatch(/^Agentic Mode is on\./);
    expect(KEEP_GOING_RULES).toContain("Ask only for logins, deletes, money, or push/merge/release rules.");
    expect(estimateContextTokens([{ text: KEEP_GOING_RULES }]) - 6).toBeLessThanOrEqual(100);
    h.keepGoing.disable("b1");
    expect(h.keepGoing.rules("b1", "t1")).toBe("");
  });
});

describe("KeepGoing set_keep_going", () => {
  it("announces an automatic switch-off once", () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    h.keepGoing.turnStarted("b1", "t1", false);
    expect(h.keepGoing.fromTool("b1", "t1", false, null)).toEqual({ ok: true });
    expect(h.paused.mock.calls.length + h.waiting.mock.calls.length).toBeGreaterThan(0);
    h.keepGoing.fromTool("b1", "t1", false, null);
    expect(h.paused).toHaveBeenCalledExactlyOnceWith("b1", "t1", "off");
    h.keepGoing.enable("b1", "t1", h.state.packet);
    h.keepGoing.turnStarted("b1", "t1", true);
    h.keepGoing.fromTool("b1", "t1", false, null);
    expect(h.paused).toHaveBeenCalledTimes(1);
  });

  it("reports a failed save of Off, stays off locally and allows a retry", async () => {
    const folder = join(dir, "settings");
    const { keepGoing, state, deps } = harness({ file: join(folder, "mode.json") });
    keepGoing.enable("b1", "t1", state.packet);
    renameSync(folder, join(dir, "original"));
    writeFileSync(folder, "not a directory");
    expect(() => keepGoing.disable("b1", true)).toThrow("Agentic Mode is off, but Wink could not save that. Try again before you restart.");
    expect(await keepGoing.check("b1")).toEqual({ skipped: "off" });
    expect(keepGoing.rules("b1", "t1")).toBe("");
    expect(keepGoing.view("b1")).not.toBeNull();
    rmSync(folder);
    renameSync(join(dir, "original"), folder);
    expect(new KeepGoing(deps).view("b1")).toEqual({ paused: null });
    keepGoing.disable("b1", true);
    expect(keepGoing.view("b1")).toBeNull();
    expect(new KeepGoing(deps).view("b1")).toBeNull();
  });

  it("reports a failed save of On without starting work", async () => {
    const folder = join(dir, "settings");
    writeFileSync(folder, "not a directory");
    const { keepGoing, deps } = harness({ file: join(folder, "mode.json") });
    expect(() => keepGoing.enable("b1", "t1", null)).toThrow();
    expect(keepGoing.view("b1")).toBeNull();
    expect(new KeepGoing(deps).view("b1")).toBeNull();
    expect(await keepGoing.check("b1")).toEqual({ skipped: "off" });
  });

  it("starts on Auto in its own chat from a wake", () => {
    const h = harness();
    h.keepGoing.turnStarted("b1", "t1", false);
    expect(h.keepGoing.fromTool("b1", "g1", true, h.state.packet, undefined, true)).toHaveProperty("error");
    expect(h.keepGoing.fromTool("b1", "t1", true, h.state.packet, undefined, true)).toEqual({ ok: true });
    expect(h.keepGoing.view("b1")).toEqual({ paused: null });
  });

  it.each([undefined, "2030-01-01T12:00:00Z"])("restarts on Auto after no progress with delay %s but honors Stop", (delay) => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    h.keepGoing.turnStarted("b1", "t1", false);
    h.keepGoing.pause("b1", "no-progress");
    const start = () => h.keepGoing.fromTool("b1", "t1", true, h.state.packet, delay, true);
    expect(start()).toEqual({ ok: true });
    expect(h.keepGoing.view("b1")).toEqual({ paused: delay ? "waiting" : null });
    h.keepGoing.pause("b1", "no-progress");
    h.keepGoing.pause("b1", "bot-paused");
    expect(start()).toHaveProperty("error");
    expect(h.keepGoing.view("b1")).toEqual({ paused: "bot-paused" });
    h.keepGoing.turnStarted("b1", "t1", true);
    expect(start()).toEqual({ ok: true });
  });

  it("keeps a person's switch off across an Auto wake and restart", () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    h.keepGoing.disable("b1");
    const reopened = new KeepGoing(h.deps);
    reopened.turnStarted("b1", "t1", false);
    expect(reopened.fromTool("b1", "t1", true, null, undefined, true)).toHaveProperty("error");
    reopened.turnStarted("b1", "t1", true);
    expect(reopened.fromTool("b1", "t1", true, h.state.packet, undefined, true)).toEqual({ ok: true });
  });

  it("takes an Off saved by an older version as the person's, and a bot's own Off as the bot's", () => {
    const h = harness();
    const autoStart = () => {
      const reopened = new KeepGoing(h.deps);
      reopened.turnStarted("b1", "t1", false);
      return reopened.fromTool("b1", "t1", true, h.state.packet, undefined, true);
    };
    h.keepGoing.enable("b1", "t1", h.state.packet);
    h.keepGoing.disable("b1");
    const saved = JSON.parse(readFileSync(h.deps.file!, "utf8"));
    delete saved.bots.b1.paused;
    delete saved.bots.b1.byBot;
    writeFileSync(h.deps.file!, JSON.stringify(saved));
    expect(autoStart()).toHaveProperty("error");
    h.keepGoing.enable("b1", "t1", h.state.packet);
    h.keepGoing.disable("b1", false);
    expect(autoStart()).toEqual({ ok: true });
  });

  it("manual Off ends the current typed turn's permission until the next message", () => {
    const { keepGoing, state } = harness();
    keepGoing.enable("b1", "t1", state.packet);
    keepGoing.turnStarted("b1", "t1", true);
    keepGoing.disable("b1", true);
    expect(keepGoing.fromTool("b1", "t1", true, state.packet)).toHaveProperty("error");
    expect(keepGoing.view("b1")).toBeNull();
    keepGoing.turnStarted("b1", "t1", true);
    expect(keepGoing.fromTool("b1", "t1", true, state.packet)).toEqual({ ok: true });
  });

  it("refuses on from an Ask turn the user did not start", () => {
    const h = harness();
    h.keepGoing.turnStarted("b1", "t1", false);
    expect(h.keepGoing.fromTool("b1", "t1", true, h.state.packet)).toEqual({ error: expect.stringContaining("user") });
    h.keepGoing.turnStarted("b1", "t1", true);
    expect(h.keepGoing.fromTool("b1", "t2", true, h.state.packet)).toHaveProperty("error");
    expect(h.keepGoing.view("b1")).toBeNull();
  });

  it("approves the task from a turn the user started", async () => {
    const h = harness();
    h.keepGoing.turnStarted("b1", "t1", true);
    expect(h.keepGoing.fromTool("b1", "t1", true, h.state.packet)).toEqual({ ok: true });
    expect(h.keepGoing.view("b1")).toEqual({ paused: null });
    setPlan(h, [{ step: "Write tests", status: "done" }, { step: "Build UI", status: "pending" }, { step: "Re-walk demo", status: "pending" }]);
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Build UI" });
    setPlan(h, [{ step: "Build UI", status: "done" }, { step: "Re-walk demo", status: "pending" }]);
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Re-walk demo" });
  });

  it("refuses a group's request and leaves the switch alone", () => {
    const h = harness();
    h.keepGoing.turnStarted("b1", "g1", true);
    expect(h.keepGoing.fromTool("b1", "g1", true, h.state.packet)).toEqual({ error: expect.stringContaining("group") });
    expect(h.keepGoing.view("b1")).toBeNull();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    expect(h.keepGoing.fromTool("b1", "g1", true, h.state.packet)).toEqual({ error: expect.stringContaining("group") });
    expect(h.keepGoing.view("b1")).toEqual({ paused: null });
  });

  it("turns off from any turn", () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    h.keepGoing.turnStarted("b1", "t9", false);
    expect(h.keepGoing.fromTool("b1", "t9", false, null)).toEqual({ ok: true });
    expect(h.keepGoing.view("b1")).toBeNull();
  });
});

describe("KeepGoing start_after", () => {
  it("leaves a future restart alone during a clock jump", async () => {
    const h = harness();
    const now = Date.now();
    const start = new Date(now + 3_600_000).toISOString();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const keepGoing = new KeepGoing({ ...h.deps, now: undefined });
      keepGoing.enable("b1", "t1", h.state.packet);
      keepGoing.turnStarted("b1", "t1", false);
      expect(keepGoing.fromTool("b1", "t1", true, h.state.packet, start)).toEqual({ ok: true });
      clock.mockReturnValue(now + 8 * 86_400_000);
      await expect(keepGoing.check("b1")).resolves.toEqual({ skipped: "waiting" });
    } finally {
      clock.mockRestore();
    }
  });

  const startAfter = "2026-10-20T12:30:00+09:00";

  it("delays from any turn while on, survives restart, then clears at dispatch time", async () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    h.keepGoing.turnStarted("b1", "t1", false);
    expect(h.keepGoing.fromTool("b1", "t1", true, h.state.packet, startAfter)).toEqual({ ok: true });
    expect(JSON.parse(readFileSync(h.deps.file!, "utf8")).bots.b1.startAfter).toBe(startAfter);
    const reloaded = new KeepGoing(h.deps);
    h.state.now = Date.parse(startAfter) - 1;
    expect(reloaded.view("b1")).toEqual({ paused: "waiting" });
    await expect(reloaded.check("b1")).resolves.toEqual({ skipped: "waiting" });
    expect(h.livePanes).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(reloaded.receipts("b1")).toEqual([]);
    h.state.now++;
    expect(reloaded.view("b1")).toEqual({ paused: null });
    await expect(reloaded.check("b1")).resolves.toEqual({ dispatched: "Write tests" });
    expect(JSON.parse(readFileSync(h.deps.file!, "utf8")).bots.b1).not.toHaveProperty("startAfter");
  });

  it.each([false, true])("never turns an off switch on with start_after (user turn %s)", async (byUser) => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    h.keepGoing.disable("b1");
    h.keepGoing.turnStarted("b1", "t1", byUser);
    expect(h.keepGoing.fromTool("b1", "t1", true, h.state.packet, startAfter)).toHaveProperty("error");
    expect(h.keepGoing.view("b1")).toBeNull();
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "off" });
  });

  it("clears start_after when turned off", () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    h.keepGoing.turnStarted("b1", "t1", true);
    expect(h.keepGoing.fromTool("b1", "t1", true, h.state.packet, startAfter)).toEqual({ ok: true });
    expect(JSON.parse(readFileSync(h.deps.file!, "utf8")).bots.b1.startAfter).toBe(startAfter);
    const reloaded = new KeepGoing(h.deps);
    reloaded.fromTool("b1", "t1", false, null);
    expect(JSON.parse(readFileSync(h.deps.file!, "utf8")).bots.b1).not.toHaveProperty("startAfter");
    expect(reloaded.view("b1")).toBeNull();
  });

  it.each(["tomorrow", "2026-10-20T12:30:00", "2026-10-20T12:30+09:00", "2026-02-30T12:30:00+09:00", 123])("rejects invalid start_after %j without changing approval", (value) => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    h.keepGoing.turnStarted("b1", "t1", true);
    const before = readFileSync(h.deps.file!, "utf8");
    expect(h.keepGoing.fromTool("b1", "t1", true, h.state.packet, value)).toHaveProperty("error");
    expect(readFileSync(h.deps.file!, "utf8")).toBe(before);
  });

  it.each(["not-owner", "task-changed"])("cannot change a delay after %s", (reason) => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    h.keepGoing.turnStarted("b1", "t1", true);
    if (reason === "not-owner") h.state.deviceId = "pc-b";
    else h.state.threadId = "t2";
    expect(h.keepGoing.fromTool("b1", "t1", true, h.state.packet, startAfter)).toHaveProperty("error");
  });

  it("does not let another thread set a delay", () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    h.keepGoing.turnStarted("b1", "t2", true);
    expect(h.keepGoing.fromTool("b1", "t2", true, h.state.packet, startAfter)).toHaveProperty("error");
  });

  it("wakes as soon as an overnight delay expires", async () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    h.keepGoing.turnStarted("b1", "t1", true);
    const after = "2026-10-21T04:00:00+09:00";
    expect(h.keepGoing.fromTool("b1", "t1", true, h.state.packet, after)).toEqual({ ok: true });
    h.state.now = Date.parse(after);
    h.state.usage!.observedAt = new Date(h.state.now).toISOString();
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Write tests" });
  });

  it.each(["usage", "panes"])("invalidates a check awaiting %s when a delay is set", async (waiting) => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    h.keepGoing.turnStarted("b1", "t1", true);
    let answer!: () => void;
    if (waiting === "usage") h.deps.usage = () => new Promise((resolve) => { answer = () => resolve(h.state.usage); });
    else h.livePanes.mockImplementationOnce(() => new Promise((resolve) => { answer = () => resolve(0); }));
    const check = h.keepGoing.check("b1");
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    expect(h.keepGoing.fromTool("b1", "t1", true, h.state.packet, startAfter)).toEqual({ ok: true });
    answer();
    await expect(check).resolves.toEqual({ skipped: "off" });
    expect(h.dispatch).not.toHaveBeenCalled();
    h.deps.usage = async () => h.state.usage;
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "waiting" });
  });

  it("refuses a delay outside a user turn while paused after failed tries", async () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    await h.keepGoing.check("b1");
    await h.keepGoing.check("b1");
    h.state.now++;
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "paused" });
    h.keepGoing.turnStarted("b1", "t1", false);
    expect(h.keepGoing.fromTool("b1", "t1", true, h.state.packet, startAfter)).toEqual({ error: "Agentic Mode stays paused (two tries made no progress) until a turn the user typed turns it on" });
    expect(JSON.parse(readFileSync(h.deps.file!, "utf8")).bots.b1).not.toHaveProperty("startAfter");
    h.state.now = Date.parse(startAfter);
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "paused" });
    expect(h.dispatch).toHaveBeenCalledTimes(2);
  });

  it.each(["no-progress", "bot-paused"] as const)("clears a %s pause when a user turn sets a delay", async (reason) => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    if (reason === "no-progress") {
      await h.keepGoing.check("b1");
      await h.keepGoing.check("b1");
      h.state.now++;
      await h.keepGoing.check("b1");
    } else h.keepGoing.pause("b1", reason);
    expect(h.keepGoing.view("b1")).toEqual({ paused: reason });
    h.keepGoing.turnStarted("b1", "t1", true);
    expect(h.keepGoing.fromTool("b1", "t1", true, h.state.packet, startAfter)).toEqual({ ok: true });
    expect(new KeepGoing(h.deps).view("b1")).toEqual({ paused: "waiting" });
    h.state.now = Date.parse(startAfter) - 1;
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "waiting" });
    h.state.now++;
    h.state.usage!.observedAt = new Date(h.state.now).toISOString();
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Write tests" });
  });

  it("keeps a usage pause but takes a delay from any turn", async () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    h.keepGoing.pause("b1", "usage-stale");
    h.keepGoing.turnStarted("b1", "t1", false);
    expect(h.keepGoing.fromTool("b1", "t1", true, h.state.packet, startAfter)).toEqual({ ok: true });
    expect(h.keepGoing.view("b1")).toEqual({ paused: "usage-stale" });
    h.state.now = Date.parse(startAfter);
    h.state.usage!.observedAt = new Date(h.state.now).toISOString();
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Write tests" });
    expect(h.keepGoing.view("b1")).toEqual({ paused: null });
  });

  it("drops the turn rules until the delay ends", () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    expect(h.keepGoing.fromTool("b1", "t1", true, h.state.packet, startAfter)).toEqual({ ok: true });
    h.state.now = Date.parse(startAfter) - 1;
    expect(h.keepGoing.rules("b1", "t1")).toBe("");
    h.state.now++;
    expect(h.keepGoing.rules("b1", "t1")).toBe(` ${KEEP_GOING_RULES}`);
  });
});

describe("KeepGoing dispatch failure", () => {
  it("logs the failure only and reports it as a skip", async () => {
    const log = vi.fn();
    const h = harness();
    h.deps.log = log;
    h.keepGoing.enable("b1", "t1", h.state.packet);
    h.state.dispatchError = new Error("engine down");
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "dispatch-failed" });
    expect(log.mock.calls.map(([line]) => line)).toEqual(["Agentic Mode: b1 dispatch failed: engine down"]);
    expect(h.keepGoing.receipts("b1")).toEqual([expect.objectContaining({ outcome: "failed" })]);
  });
});

describe("KeepGoing review regressions", () => {
  it("waits for usage before dispatch", async () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    let answer!: (report: RateLimitsReport | null) => void;
    h.deps.usage = () => new Promise((resolve) => { answer = resolve; });
    const check = h.keepGoing.check("b1");
    expect(h.dispatch).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    answer(h.state.usage);
    await expect(check).resolves.toEqual({ dispatched: "Write tests" });
  });

  it.each(["off", "reapprove"])("rejects an old usage answer after %s", async (change) => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    let answer!: (report: RateLimitsReport | null) => void;
    h.deps.usage = () => new Promise((resolve) => { answer = resolve; });
    const check = h.keepGoing.check("b1");
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    if (change === "off") h.keepGoing.disable("b1");
    else h.keepGoing.enable("b1", "t1", h.state.packet);
    answer(h.state.usage);
    await expect(check).resolves.toEqual({ skipped: "off" });
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.keepGoing.receipts("b1")).toEqual([]);
  });

  it.each([null, { windows: [], observedAt: new Date(NOON_KST).toISOString() }])("shows missing usage as paused (%j)", async (report) => {
    const h = harness();
    h.state.usage = report;
    h.keepGoing.enable("b1", "t1", h.state.packet);
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "usage-unknown" });
    expect(h.keepGoing.view("b1")).toEqual({ paused: "usage-unknown" });
    expect(h.changed).toHaveBeenCalledWith("b1");
    expect(new KeepGoing(h.deps).view("b1")).toEqual({ paused: "usage-unknown" });
  });

  it("shows a full usage window as paused until it resets", async () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    h.state.usage = {
      windows: [{ id: "five_hour", usedPercent: 100, resetsAt: NOON_KST + 60 * 60_000 }],
      observedAt: new Date(NOON_KST).toISOString(),
    };
    h.state.now += KEEP_GOING_INTERVAL_MS;
    expect(await h.keepGoing.check("b1")).toEqual({ skipped: "usage-low" });
    expect(h.keepGoing.view("b1")?.paused !== null || h.paused.mock.calls.length > 0).toBe(true);
    expect(h.keepGoing.view("b1")).toEqual({ paused: "usage-low" });
    h.state.now += KEEP_GOING_INTERVAL_MS;
    expect(h.keepGoing.view("b1")).toEqual({ paused: null });
  });

  it("shows retained stale usage as paused", async () => {
    const h = harness();
    h.deps.cachedUsage = () => h.state.usage;
    h.state.usage!.observedAt = new Date(NOON_KST - KEEP_GOING_USAGE_FRESH_MS - 1).toISOString();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "usage-stale" });
    expect(h.keepGoing.view("b1")).toEqual({ paused: "usage-stale" });
    h.changed.mockClear();
    h.state.usage!.observedAt = new Date(h.state.now).toISOString();
    expect(h.keepGoing.view("b1")).toEqual({ paused: null });
    h.keepGoing.tick();
    h.keepGoing.tick();
    expect(h.changed).toHaveBeenCalledExactlyOnceWith("b1");
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it("does not take an old usage reading for a pause before a check read it again", async () => {
    const h = harness();
    const old = { ...h.state.usage!, observedAt: new Date(NOON_KST - KEEP_GOING_USAGE_FRESH_MS - 1).toISOString() };
    h.deps.cachedUsage = () => old;
    h.keepGoing.enable("b1", "t1", h.state.packet);
    expect(h.keepGoing.view("b1")).toEqual({ paused: null });
    expect(h.keepGoing.rules("b1", "t1")).toBe(` ${KEEP_GOING_RULES}`);
    expect(h.keepGoing.wakeGuard("b1", "t1")).not.toThrow();
    h.state.usage = old;
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "usage-stale" });
    expect(h.keepGoing.view("b1")).toEqual({ paused: "usage-stale" });
  });

  it.each(["usage-unknown", "usage-stale"] as const)("keeps an explicit pause over %s until reapproval", async (reason) => {
    const h = harness();
    const fresh = h.state.usage!;
    h.state.usage = reason === "usage-unknown" ? null
      : { ...fresh, observedAt: new Date(NOON_KST - KEEP_GOING_USAGE_FRESH_MS - 1).toISOString() };
    h.keepGoing.enable("b1", "t1", h.state.packet);
    expect(await h.keepGoing.check("b1")).toEqual({ skipped: reason });

    h.state.wakesPaused = true;
    h.keepGoing.pause("b1", "bot-paused");
    const reopened = new KeepGoing(h.deps);
    // An ordinary question resumes pane reports, without approving automatic work.
    h.state.wakesPaused = false;
    reopened.turnStarted("b1", "t1", true);
    h.state.usage = fresh;
    reopened.tick();
    h.state.now += KEEP_GOING_INTERVAL_MS;
    reopened.tick();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(reopened.view("b1")).toEqual({ paused: "bot-paused" });
    expect(reopened.fromTool("b1", "t1", true, h.state.packet)).toEqual({ ok: true });
    expect(await reopened.check("b1")).toHaveProperty("dispatched");
  });

  it("clears a usage pause once usage reads fresh again", async () => {
    const h = harness();
    const fresh = h.state.usage;
    h.state.usage = null;
    h.keepGoing.enable("b1", "t1", h.state.packet);
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "usage-unknown" });
    h.state.usage = fresh;
    const result = await h.keepGoing.check("b1");
    expect(result).toHaveProperty("dispatched");
    expect(h.keepGoing.view("b1")).toEqual({ paused: null });
  });

  it("shows a changed task as paused before a tick", () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    h.state.threadId = "t2";
    expect(h.keepGoing.view("b1")).toEqual({ paused: "task-changed" });
    expect(h.keepGoing.rules("b1", "t1")).toBe("");
    h.state.threadId = "t1";
    expect(h.keepGoing.view("b1")).toEqual({ paused: null });
  });

  it.each(["bot-paused", "no-progress"] as const)("omits rules while %s", (reason) => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    h.keepGoing.pause("b1", reason);
    expect(h.keepGoing.rules("b1", "t1")).toBe("");
  });

  it("counts a skipped approved step as progress", async () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    await h.keepGoing.check("b1");
    setPlan(h, [{ step: "Write tests", status: "skipped" }, { step: "Build UI", status: "pending" }]);
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Build UI" });
    expect(h.keepGoing.receipts("b1")[0]!.outcome).toBe("progress");
  });

  it("keeps a pause during the pane await without another paused card", async () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    await h.keepGoing.check("b1");
    await h.keepGoing.check("b1");
    let answer!: (count: number) => void;
    h.livePanes.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const check = h.keepGoing.check("b1");
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    h.keepGoing.pause("b1", "bot-paused");
    answer(0);
    await expect(check).resolves.toEqual({ skipped: "paused" });
    expect(h.keepGoing.view("b1")).toEqual({ paused: "bot-paused" });
    expect(h.paused).not.toHaveBeenCalled();
  });

  it("handles a scheduled check rejection and logs its bot", async () => {
    const h = harness();
    const log = vi.fn();
    h.deps.log = log;
    h.keepGoing.enable("b1", "t1", h.state.packet);
    const catchError = vi.fn((_handler: (error: unknown) => void) => Promise.resolve());
    vi.spyOn(h.keepGoing, "check").mockReturnValue({ catch: catchError } as unknown as ReturnType<KeepGoing["check"]>);
    h.state.now += KEEP_GOING_INTERVAL_MS;
    h.keepGoing.tick();
    expect(catchError).toHaveBeenCalledOnce();
    catchError.mock.calls[0]![0](new Error("disk full"));
    expect(log).toHaveBeenCalledWith("Agentic Mode: b1 check failed: disk full");
  });
});

describe("KeepGoing server wiring", () => {
  const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const usageStart = source.indexOf("  usage:", source.indexOf("const keepGoing = new KeepGoing("));
  const usage = source.slice(usageStart + "  usage: ".length, source.indexOf(",\n  livePanes:", usageStart));
  const instance = source.slice(source.indexOf("function keepGoingInstance("), source.indexOf("const privateChat ="));
  const readUsageCall = new Function("scope", `with (scope) { ${stripTypeScriptTypes(instance)} return (${usage})("b1"); }`);
  const readUsage = (scope: object) => readUsageCall({ accounts: { snapshot: [], defaultFor: () => undefined }, ...scope });
  it.each(["running", "queued"])("continues a private plan with a %s group", async state => {
    const h = harness();
    const start = source.indexOf("const privateChat =");
    const gates = source.slice(start, source.indexOf("  wakesPaused:", start));
    const { busy, queuedSends } = new Function("scope", `with (scope) { ${gates} }); return keepGoing; }`)({
      ...steerQueue, KeepGoing: Object, botWorking: () => state === "running", botHasActiveTurn: () => h.state.busy,
    });
    Object.assign(h.deps, { busy, queuedSends });
    if (state === "queued") steerQueue.queueRoomParticipation("b1", "room", { groupId: "group" });
    try {
      h.keepGoing.enable("b1", "t1", h.state.packet);
      await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Write tests" });
      expect(h.dispatch).toHaveBeenCalledTimes(1);
    } finally {
      steerQueue.cancelQueuedRoomParticipations("group", "room");
    }
  });

  it("puts what it needs in the chat, marks the chat unread and sends the usual alert", () => {
    const start = source.indexOf("  waiting: (", source.indexOf("const keepGoing = new KeepGoing("));
    expect(start).toBeGreaterThan(0);
    const waiting = source.slice(start + "  waiting: ".length, source.indexOf(",\n  changed:", start));
    const store = { appendMessage: vi.fn(), patchBot: vi.fn(() => ({ id: "b1" })) };
    const notify = vi.fn();
    new Function("scope", `with (scope) { (${waiting})("b1", "t1", "Which repo?"); }`)({ store, notify, buildNotification: (...args: unknown[]) => args });
    expect(store.appendMessage.mock.calls).toEqual([["t1", { role: "bot", kind: "activity", tool: { name: "error: Agentic Mode needs your help before it can keep going: Which repo?", ok: false } }]]);
    expect(store.patchBot).toHaveBeenCalledWith("b1", { unread: true });
    expect(notify.mock.calls).toEqual([[["question", { id: "b1" }, "t1", "Which repo?"]]]);
  });

  const routeHandler = (file: string, name: string, params: string) => {
    const routes = readFileSync(new URL(file, import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const from = routes.indexOf("\n", routes.indexOf(`    ${name}: async (`)) + 1;
    const body = routes.slice(from, routes.indexOf("\n    },", from));
    return new Function("scope", `with (scope) { return async (${params}) => {${body}\n}; }`);
  };

  it("passes start_after through the internal tool route without booting the server", async () => {
    const h = harness();
    h.keepGoing.enable("b1", "t1", h.state.packet);
    const routeStart = source.indexOf('      if (method === "POST" && path === "/api/internal/keep-going") {');
    const route = source.slice(routeStart, source.indexOf('\n      // The ask_user tool:', routeStart));
    const handle = new Function("scope", `with (scope) { return (async () => { ${route} })(); }`);
    const startAfter = "2026-10-20T12:30:00+09:00";
    const json = vi.fn();
    const scope = {
      method: "POST", path: "/api/internal/keep-going", req: {}, res: {}, caller: vi.fn(), callersTurn: vi.fn(),
      readBody: async () => ({ fromBotId: "b1", fromThreadId: "t1", on: true, start_after: startAfter }),
      store: { bot: () => ({ id: "b1", threadId: "t1" }) },
      keepGoing: h.keepGoing, taskPacketForWrite: () => h.state.packet,
      json, wireBot: vi.fn(), broadcast: vi.fn(),
    };
    Object.assign(scope, { internalRoutes: { setKeepGoing: routeHandler("./internal-routes.ts", "setKeepGoing", "req, res")(scope) } });
    await handle(scope);
    expect(json).toHaveBeenCalledWith({}, 200, { ok: true });
    await expect(h.keepGoing.check("b1")).resolves.toEqual({ skipped: "waiting" });
  });

  it("resumes paused wakes when Settings enables Keep going, including an off/on retry", async () => {
    const h = harness();
    const routeStart = source.indexOf('    m = path.match(/^\\/api\\/bots\\/([\\w-]+)\\/keep-going$/);');
    const route = source.slice(routeStart, source.indexOf('\n    m = path.match(', routeStart + 1));
    expect(routeStart).toBeGreaterThan(-1);
    const handle = new Function("scope", `with (scope) { return (async () => { ${route} })(); }`);
    const resumePaneWakes = vi.fn(() => { h.state.wakesPaused = false; });
    const scope = {
      path: "/api/bots/b1/keep-going", method: "POST", m: null, req: {}, res: {},
      readBody: async () => ({ on: true }), json: vi.fn(),
      store: { bot: () => ({ id: "b1", threadId: "t1" }) },
      keepGoing: h.keepGoing, taskPacketForWrite: () => h.state.packet,
      resumePaneWakes, wireBot: vi.fn(), broadcast: vi.fn(),
    };
    Object.assign(scope, { botRoutes: { setKeepGoing: routeHandler("./bot-routes.ts", "setKeepGoing", "req, res, m")(scope) } });
    for (const retry of [false, true]) {
      if (retry) {
        scope.readBody = async () => ({ on: false });
        h.state.wakesPaused = true;
        await handle(scope);
        expect(h.state.wakesPaused).toBe(true);
      }
      h.state.wakesPaused = true;
      scope.readBody = async () => ({ on: true });
      await handle(scope);
      await expect(h.keepGoing.check("b1")).resolves.toEqual({ dispatched: "Write tests" });
      h.state.now += KEEP_GOING_INTERVAL_MS;
    }
    expect(resumePaneWakes).toHaveBeenCalledTimes(2);
    expect(resumePaneWakes).toHaveBeenCalledWith("b1");
  });

  it.each(["missing", "stale", "empty"])("refreshes and saves %s usage without replacing a newer observation", async (kind) => {
    const previous = kind === "missing" ? undefined : {
      windows: kind === "empty" ? [] : [{ id: "five_hour", usedPercent: 99, resetsAt: null }],
      observedAt: new Date(kind === "stale" ? Date.now() - KEEP_GOING_USAGE_FRESH_MS - 1 : Date.now()).toISOString(),
    };
    const report = { windows: [{ id: "five_hour", usedPercent: 20, resetsAt: null }], observedAt: new Date(Date.now() + 60_000).toISOString() };
    const rateLimitsByInstance = new Map(previous ? [["engine", previous]] : []);
    const refreshUsage = vi.fn(async () => ({ report }));
    const scheduleSaveRateLimits = vi.fn();
    const config = { config: { cli: "fake-cli" }, environment: { FAKE: "1" } };
    const scope = {
      store: { bot: () => ({ modelSelection: { instanceId: "engine" } }) },
      accounts: { snapshot: [], defaultFor: () => undefined }, rateLimitsByInstance, cfg: {}, instanceConfigs: () => ({ engine: config }),
      registry: { get: () => ({ driverKind: "claude" }) }, refreshUsage, scheduleSaveRateLimits,
      usageBoard: { recordReport() {} },
      KEEP_GOING_USAGE_FRESH_MS, DATA_DIR: dir, z,
    };
    expect(await readUsage(scope)).toEqual(report);
    expect(refreshUsage).toHaveBeenCalledWith("claude", { instanceId: "engine", cli: "fake-cli", environment: config.environment }, previous);
    expect(rateLimitsByInstance.get("engine")).toEqual(report);
    expect(scheduleSaveRateLimits).toHaveBeenCalledWith(rateLimitsByInstance, dir);
    rateLimitsByInstance.set("engine", { ...report, observedAt: new Date(0).toISOString() });
    refreshUsage.mockImplementationOnce(async () => {
      rateLimitsByInstance.set("engine", report);
      return { report: { ...report, observedAt: new Date(0).toISOString() } };
    });
    expect(await readUsage(scope)).toEqual(report);
    expect(scheduleSaveRateLimits).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["with room", 20, "spare", 20, 5],
    ["last seen full 9 days ago without reset time", 100, "spare", 20, null],
    ["used up", 20, "main", 100, 5],
    ["that does not answer", 20, "main", undefined, 5],
  ] as const)("asks a stale spare (%s) once while Main is used up", async (_name, prior, answering, left, resetHours) => {
    const hour = 3_600_000;
    const report = (usedPercent: number, ago = 0, resetsAt: number | null = Date.now() + 5 * hour) => ({
      observedAt: new Date(Date.now() - ago).toISOString(),
      windows: ["five_hour", "seven_day"].map(id => ({ id, usedPercent, resetsAt })),
    });
    const slots = ["main", "spare"].map(id => ({ id, base: "main", engine: "claude" as const, generation: 0, identity: id, loginKey: id }));
    const read = async (main: number, working: number) => {
      const rateLimits = new Map([["main", report(main)], ["spare", report(prior, resetHours === null ? 9 * 24 * hour : 2 * hour, resetHours === null ? null : Date.now() + resetHours * hour)]]);
      const refresh = vi.fn(async () => ({ report: left === undefined ? undefined : report(left) }));
      const rotation = { snapshot: () => slots, login: () => undefined, allowed: () => true, stored: (id: string) => rateLimits.get(id) };
      const usageOf = new Function("scope", `with (scope) { ${stripTypeScriptTypes(instance)} return (${usage}); }`)({
        store: { bot: () => ({ modelSelection: { mode: "pinned", instanceId: "main", model: "claude-opus-5-6" } }) },
        botAccounts: { forWake: (_bot: unknown, choice: { model: string }, tried?: ReadonlySet<string>) => ({ ...choice, instanceId: automaticSiblings("main", choice.model, rotation, tried)[0]?.id ?? "main" }) },
        rateLimitsByInstance: rateLimits, spawnUsageDeps: { rateLimits, save() {}, refresh }, refresher, modelWindows, modelLimitReached,
        botPaneStatus: async () => ({ working }), KEEP_GOING_USAGE_FRESH_MS, registry: { accountAvailable: () => true },
      });
      const [first, second] = await Promise.all([usageOf("b1"), usageOf("b2")]);
      expect(await usageOf("b1")).toBe(first);
      expect(second).toBe(first);
      return { asked: refresh.mock.calls.length, from: [...rateLimits].find(([, value]) => value === first)?.[0] };
    };
    expect(await read(100, 0)).toEqual({ asked: 1, from: answering });
    expect(await read(100, 1)).toEqual({ asked: 0, from: "main" });
    expect(await read(99, 0)).toEqual({ asked: 0, from: "main" });
  });

  it("retains fresh cached usage for an offline bot with no default", async () => {
    const report = { windows: [{ id: "five_hour", usedPercent: 20, resetsAt: null }], observedAt: new Date().toISOString() };
    const instance = vi.fn(() => null);
    const scope = { store: { bot: () => ({ modelSelection: { instanceId: "engine" } }) },
      botAccounts: { instance }, rateLimitsByInstance: new Map([["engine", report]]),
      cfg: {}, instanceConfigs: () => ({ engine: {} }), registry: { get: () => null }, KEEP_GOING_USAGE_FRESH_MS,
    };
    expect(await readUsage(scope)).toEqual(report);
    expect(instance).not.toHaveBeenCalled();
  });
});
