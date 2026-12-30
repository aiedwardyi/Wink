import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as atomic from "./atomic.ts";
import type { Message } from "./store.ts";
import { deferred } from "./testing/fragile.ts";

import {
  nextOccurrence,
  RoutineManager,
  routineBotState,
  routineRunCard,
  routineTriggerIsUnattended,
  type RoutineManagerOptions,
  type RoutineSchedule,
} from "./routines.ts";

const dirs: string[] = [];

function tempFile() {
  const dir = mkdtempSync(join(tmpdir(), "omb-routines-"));
  dirs.push(dir);
  return join(dir, "routines.json");
}

function harness(start = new Date(2026, 7, 17, 8, 0, 0).getTime()) {
  let now = start;
  let bot: "ready" | "busy" | "missing" = "ready";
  let task = 0;
  const started: Array<{ botId: string; threadId: string; prompt: string }> = [];
  const runOns: string[] = [];
  const triggerSources: string[] = [];
  const taskActivations: boolean[] = [];
  const emitted: any[] = [];
  const changed: any[] = [];
  const failed: any[] = [];
  const options: RoutineManagerOptions = {
    file: tempFile(),
    now: () => now,
    emit: (payload) => emitted.push(payload),
    interruptTurn: vi.fn(async () => {}),
    botState: () => bot,
    createTask: (_botId, _title, activate = false) => {
      taskActivations.push(activate);
      return { threadId: `thread-${++task}` };
    },
    startTurn: async (botId, threadId, prompt, runOn, triggerSource) => {
      started.push({ botId, threadId, prompt });
      runOns.push(runOn);
      triggerSources.push(triggerSource);
    },
    startChatTurn: async (run, line) => {
      started.push({ botId: run.botId, threadId: run.sourceThreadId!, prompt: line });
      runOns.push(run.runOn);
      triggerSources.push(run.triggerSource!);
    },
    // the server posts each card in its source chat, else the bot's 1:1
    onRunChanged: (run) => {
      changed.push(run);
      return run.webhookId ? null : { threadId: run.sourceThreadId ?? "bot-chat", messageId: `card-${run.id}` };
    },
    onRunFailed: (run) => failed.push(run),
  };
  const manager = new RoutineManager(options);
  return {
    manager,
    options,
    emitted,
    started,
    runOns,
    triggerSources,
    taskActivations,
    changed,
    failed,
    setNow: (value: number) => (now = value),
    setBot: (value: typeof bot) => (bot = value),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("nextOccurrence", () => {
  it("uses the repeated hour for a new daily alarm but never repeats one that rang", () => {
    const zone = process.env.TZ;
    process.env.TZ = "America/New_York";
    try {
      const daily: RoutineSchedule = { type: "daily", time: "01:45", weekdays: [0, 1, 2, 3, 4, 5, 6] };
      const next = (after: string) => nextOccurrence(daily, Date.parse(after));
      expect(next("2026-11-01T01:30:00-05:00")).toBe(Date.parse("2026-11-01T01:45:00-05:00"));
      expect(next("2026-11-01T01:45:00-04:00")).toBe(Date.parse("2026-11-02T01:45:00-05:00"));
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  it("reads an interval another version saved, and one an older version paused", async () => {
    const h = harness(1_000_000);
    const alarm = h.manager.create({ name: "Check", prompt: "Check now", botId: "b", schedule: { type: "once", at: 1_120_000 } });
    const interval = { type: "interval", minutes: 2 };
    const file = h.options.file!;
    const disk = JSON.parse(readFileSync(file, "utf8"));
    disk.routines = [
      { ...alarm, id: "raw", schedule: interval },
      { ...alarm, id: "paused", enabled: false, schedule: { type: "once", at: 1_120_000, interval } },
    ];
    writeFileSync(file, JSON.stringify(disk));
    const schedule = { ...interval, weekdays: [0, 1, 2, 3, 4, 5, 6] };
    const restored = new RoutineManager(h.options);
    expect(restored.listRoutines()).toMatchObject([
      { id: "raw", enabled: true, nextRunAt: 1_120_000, schedule },
      { id: "paused", enabled: false, schedule },
    ]);
    h.setNow(1_130_000);
    await restored.tick();
    expect(restored.listRuns()).toMatchObject([{ routineId: "raw", scheduledFor: 1_120_000 }]);
  });

  it("steps an interval by its minutes and skips the days it does not run", () => {
    const friday = new Date(2026, 7, 21, 23, 30).getTime();
    expect(nextOccurrence({ type: "interval", minutes: 60, weekdays: [0, 1, 2, 3, 4, 5, 6] }, friday)).toBe(friday + 60 * 60_000);
    expect(nextOccurrence({ type: "interval", minutes: 60, weekdays: [1, 2, 3, 4, 5] }, friday)).toBe(new Date(2026, 7, 24).getTime());
  });

  it("finds the next selected weekday in local wall-clock time", () => {
    const monday = new Date(2026, 7, 17, 10, 0, 0).getTime();
    const next = nextOccurrence({ type: "daily", time: "09:30", weekdays: [1, 3] }, monday)!;
    const d = new Date(next);
    expect(d.getDay()).toBe(3);
    expect([d.getHours(), d.getMinutes()]).toEqual([9, 30]);
  });

  it("returns a one-off only while it is still in the future", () => {
    expect(nextOccurrence({ type: "once", at: 200 }, 100)).toBe(200);
    expect(nextOccurrence({ type: "once", at: 100 }, 100)).toBeNull();
  });
});

describe("RoutineManager", () => {
  it("names the routine of each run's own chat, also after a restart", async () => {
    const h = harness();
    const at = new Date(2026, 7, 17, 8, 5).getTime();
    const report = h.manager.create({ name: "Report", prompt: "Report", botId: "b", runOn: "cloud", schedule: { type: "daily", time: "08:05", weekdays: [0, 1, 2, 3, 4, 5, 6] } });
    for (const now of [at, at + 24 * 60 * 60_000]) {
      h.setNow(now);
      await h.manager.tick();
      const { threadId } = h.started.at(-1)!;
      expect(h.manager.routineOf("b", threadId)).toBe(report.id);
      h.manager.failThread(threadId, "stopped");
    }
    expect(new Set(h.started.map((run) => run.threadId)).size).toBe(2);
    expect(h.started.map((run) => new RoutineManager(h.options).routineOf("b", run.threadId))).toEqual([report.id, report.id]);
    expect(h.manager.routineOf("b", "bot-chat")).toBeUndefined();
  });

  it("names the routine running in a chat, for its own bot and only while it runs", async () => {
    const h = harness();
    const at = new Date(2026, 7, 17, 8, 5).getTime();
    const report = h.manager.create({ name: "Report", prompt: "Report", botId: "b", schedule: { type: "once", at } });
    expect(h.manager.routineOf("b", "bot-chat")).toBeUndefined();
    h.setNow(at);
    await h.manager.tick();
    expect(h.manager.routineOf("b", "bot-chat")).toBe(report.id);
    expect(h.manager.routineOf("other", "bot-chat")).toBeUndefined();
    h.manager.handleRuntimeEvent({ eventId: "e", provider: "p", threadId: "bot-chat", createdAt: new Date().toISOString(), type: "turn.completed", ok: true }, "b");
    expect(h.manager.routineOf("b", "bot-chat")).toBeUndefined();
  });

  it("keeps an interrupted run stopped while its file is held and reports it only after saving", async () => {
    const h = harness(1_000_000);
    const alarm = h.manager.create({ name: "Check", prompt: "Check", botId: "b", schedule: { type: "once", at: 1_120_000 } });
    h.setNow(alarm.nextRunAt!);
    await h.manager.tick();
    const disk = readFileSync(h.options.file!, "utf8");
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(atomic, "writeFileAtomic").mockImplementationOnce(() => { throw new Error("held"); });
    expect(new RoutineManager(h.options).listRuns()[0]?.status).toBe("failed");
    expect(readFileSync(h.options.file!, "utf8")).toBe(disk);
    expect(h.failed).toHaveLength(0);
    expect(new RoutineManager(h.options).listRuns()[0]?.status).toBe("failed");
    expect(h.failed).toHaveLength(1);
  });

  it("persists definitions separately from permanent run receipts", async () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Morning brief",
      prompt: "Summarize what changed",
      botId: "maus-1",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 5).getTime() },
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();

    const routineFile = h.options.file;
    if (!routineFile) throw new Error("test harness did not configure routine persistence");
    let failureWasPersistedBeforeCallback = false;
    h.options.onRunFailed = (run) => {
      h.failed.push(run);
      failureWasPersistedBeforeCallback = readFileSync(routineFile, "utf8").includes('"status": "failed"');
    };
    const reloaded = new RoutineManager(h.options);
    expect(reloaded.listRoutines()).toHaveLength(1);
    expect(reloaded.listRuns()).toMatchObject([
      { routineId: routine.id, routineName: "Morning brief", status: "failed", sourceThreadId: "bot-chat" },
    ]);
    // Reload recovery truthfully marks an in-process run as interrupted.
    expect(reloaded.listRuns()[0]!.error).toContain("restarted");
    expect(failureWasPersistedBeforeCallback).toBe(true);
    expect(h.failed).toMatchObject([
      {
        routineId: routine.id,
        routineName: "Morning brief",
        status: "failed",
        sourceThreadId: "bot-chat",
        error: "Wink restarted while this alarm was running",
      },
    ]);
    // never fired again after the restart
    await reloaded.tick();
    expect(h.started).toHaveLength(1);
  });

  it("holds its chat before the chat's name can go out to other PCs", async () => {
    const h = harness();
    const { Store } = await import("./store.ts");
    const store = new Store(() => ({ instanceId: "fake", model: "m" }));
    const bot = store.createBot();
    const shared: string[] = [];
    store.setSyncWriter((threadId, _mutations, write) => {
      if (!h.manager.listRuns().some((run) => run.threadId === threadId)) shared.push(threadId);
      write();
    });
    h.options.createTask = (botId, title, activate, claim) => store.createTask(botId, title, activate, undefined, claim);
    const routine = h.manager.create({ name: "Morning brief", prompt: "Summarize", botId: bot.id, runOn: "cloud", schedule: { type: "once", at: new Date(2026, 7, 17, 8, 5).getTime() } });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();
    expect(h.started).toMatchObject([{ botId: bot.id, threadId: h.manager.listRuns()[0]!.threadId }]);
    expect(store.taskByThread(bot.id, h.started[0]!.threadId)).toMatchObject({ title: "Morning brief" });
    expect(shared).toEqual([]);
  });

  it.each([true, false])("recovers the queued run with its claimed task saved (%s)", async saved => {
    const h = harness();
    const routine = h.manager.create({ name: "Check", prompt: "Look", botId: "bot", runOn: "cloud", schedule: { type: "once", at: new Date(2026, 7, 17, 8, 5).getTime() } });
    h.setNow(routine.nextRunAt!);
    const create = h.options.createTask;
    const stop = new Error("interrupted");
    h.options.createTask = (_bot, _title, _activate, claim) => {
      claim("first");
      throw stop;
    };
    await expect(h.manager.tick()).rejects.toBe(stop);
    h.options.createTask = create;
    h.options.hasTask = (_bot, thread) => saved && thread === "first";
    await new RoutineManager(h.options).tick();
    expect(h.started).toMatchObject([{ threadId: saved ? "first" : "thread-1" }]);
  });

  it("persists confirmation receipts with the scheduler mutation and removes them after settlement", () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Before",
      prompt: "Review the queue",
      botId: "maus-1",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    const request = {
      requestId: "request-update-1",
      messageId: "message-1",
      botId: "maus-1",
      threadId: "thread-1",
      action: "update" as const,
      fingerprintVersion: 1 as const,
      fingerprint: "a".repeat(64),
    };
    h.manager.update(routine.id, { name: "After" }, request);

    const reloaded = new RoutineManager(h.options);
    expect(reloaded.routineRequestReceipt(request.requestId)).toMatchObject({
      ...request,
      resultId: routine.id,
    });
    expect(reloaded.routineRequestReceiptOwners()).toEqual([{
      requestId: request.requestId,
      messageId: request.messageId,
      botId: request.botId,
      threadId: request.threadId,
    }]);
    expect(() => reloaded.update(routine.id, { name: "Never applied" }, {
      ...request,
      fingerprint: "b".repeat(64),
    })).toThrow(/does not match/);
    expect(reloaded.listRoutines()[0]!.name).toBe("After");

    expect(reloaded.reconcileRoutineRequestReceipts([request])).toBe(0);
    expect(reloaded.forgetRoutineRequestReceipt(request)).toBe(true);
    expect(new RoutineManager(h.options).routineRequestReceipt(request.requestId)).toBeNull();
  });

  it("persists trusted chat provenance and snapshots it onto chat runs", async () => {
    const h = harness();
    const request = {
      requestId: "request-source-thread",
      messageId: "message-source-thread",
      botId: "maus-1",
      threadId: "conversation-that-created-it",
      action: "create" as const,
      fingerprintVersion: 1 as const,
      fingerprint: "e".repeat(64),
    };
    const routine = h.manager.create({
      name: "Source report",
      prompt: "Summarize the queue",
      botId: "maus-1",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 5).getTime() },
    }, request);

    expect(routine.sourceThreadId).toBe(request.threadId);
    const reloaded = new RoutineManager(h.options);
    expect(reloaded.listRoutines()[0]?.sourceThreadId).toBe(request.threadId);

    h.setNow(routine.nextRunAt!);
    await reloaded.tick();
    const run = reloaded.listRuns()[0]!;
    expect(run).toMatchObject({
      sourceThreadId: request.threadId,
      status: "running",
    });
    expect(run.threadId).toBeUndefined();
    expect(h.changed.map(({ status, sourceThreadId, threadId }) => ({ status, sourceThreadId, threadId })))
      .toEqual([
        { status: "queued", sourceThreadId: request.threadId, threadId: undefined },
        { status: "running", sourceThreadId: request.threadId, threadId: undefined },
      ]);
  });

  it("does not trust a calendar payload to choose another conversation", () => {
    const h = harness();
    const schedule: RoutineSchedule = { type: "daily", time: "09:00", weekdays: [1] };
    const calendarPayload = {
      name: "Calendar-owned",
      prompt: "Run without a chat source",
      botId: "maus-1",
      schedule,
      sourceThreadId: "forged-thread",
    };
    const routine = h.manager.create(calendarPayload);
    expect(routine.sourceThreadId).toBeUndefined();
  });

  it("keeps routine history when a persisted source thread is malformed", () => {
    const h = harness();
    const request = {
      requestId: "request-malformed-source",
      messageId: "message-malformed-source",
      botId: "maus-1",
      threadId: "trusted-source",
      action: "create" as const,
      fingerprintVersion: 1 as const,
      fingerprint: "2".repeat(64),
    };
    h.manager.create({
      name: "Survives malformed provenance",
      prompt: "Keep this routine",
      botId: "maus-1",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    }, request);
    const file = h.options.file;
    if (!file) throw new Error("test harness did not configure routine persistence");
    const stored = readFileSync(file, "utf8");
    const malformed = stored.replace(`"sourceThreadId": "${request.threadId}"`, '"sourceThreadId": 42');
    expect(malformed).not.toBe(stored);
    writeFileSync(file, malformed);

    const reloaded = new RoutineManager(h.options);
    expect(reloaded.listRoutines()).toMatchObject([{
      name: "Survives malformed provenance",
      sourceThreadId: undefined,
    }]);
  });

  it("sets a routines.json that did not load aside before the first save", () => {
    const h = harness();
    const file = h.options.file!;
    const cut = '{"version":1,"routines":[{"id":"kept","name":"Morning brief"';
    writeFileSync(file, cut);
    const manager = new RoutineManager(h.options);
    expect(manager.listRoutines()).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe(cut);
    const input = { name: "New", prompt: "Check the queue", botId: "maus-1", schedule: { type: "daily" as const, time: "09:00", weekdays: [1] } };
    manager.create(input);
    manager.create({ ...input, name: "Newer" });
    const kept = readdirSync(dirname(file)).filter((name) => /^routines\.bad-\d+\.json$/.test(name));
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(dirname(file), kept[0]!), "utf8")).toBe(cut);
    expect(new RoutineManager(h.options).listRoutines().map((routine) => routine.name).sort()).toEqual(["New", "Newer"]);
    expect(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "routines.ts"), "utf8")).toContain("writeFileAtomic(file, text)");
  });

  it("reports a chat-confirmed run-now to its invoking thread without rebinding the routine", () => {
    const h = harness();
    const createRequest = {
      requestId: "request-create-origin",
      messageId: "message-create-origin",
      botId: "maus-1",
      threadId: "original-thread",
      action: "create" as const,
      fingerprintVersion: 1 as const,
      fingerprint: "f".repeat(64),
    };
    const routine = h.manager.create({
      name: "Daily source",
      prompt: "Review it",
      botId: "maus-1",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    }, createRequest);
    const runRequest = {
      ...createRequest,
      requestId: "request-run-now-elsewhere",
      messageId: "message-run-now-elsewhere",
      threadId: "invoking-thread",
      action: "run_now" as const,
      fingerprint: "1".repeat(64),
    };

    const run = h.manager.runNow(routine.id, runRequest)!;
    expect(run.sourceThreadId).toBe("invoking-thread");
    expect(h.manager.listRoutines()[0]?.sourceThreadId).toBe("original-thread");
  });

  it("removes unreachable recovery receipts when their conversation is deleted", () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Cleanup",
      prompt: "Clean unreachable confirmations",
      botId: "maus-1",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    const request = {
      requestId: "request-orphaned-thread",
      messageId: "message-orphaned-thread",
      botId: "maus-1",
      threadId: "thread-deleted",
      action: "pause" as const,
      fingerprintVersion: 1 as const,
      fingerprint: "d".repeat(64),
    };
    h.manager.update(routine.id, { enabled: false }, request);

    expect(h.manager.forgetRoutineRequestReceiptsForThread("another-thread")).toBe(0);
    expect(h.manager.forgetRoutineRequestReceiptsForThread("thread-deleted")).toBe(1);
    expect(new RoutineManager(h.options).routineRequestReceipt(request.requestId)).toBeNull();
  });

  it("rolls back an uncommitted confirmation when the atomic file write fails", () => {
    const h = harness();
    const file = h.options.file!;
    // A directory at the destination makes the final atomic rename fail
    // after the temporary file has been written.
    mkdirSync(file);
    const request = {
      requestId: "request-create-write-failure",
      messageId: "message-write-failure",
      botId: "maus-1",
      threadId: "thread-1",
      action: "create" as const,
      fingerprintVersion: 1 as const,
      fingerprint: "c".repeat(64),
    };
    const input = {
      name: "Retry safely",
      prompt: "Check the queue",
      botId: "maus-1",
      schedule: { type: "daily" as const, time: "09:00", weekdays: [1] },
    };

    expect(() => h.manager.create(input, request)).toThrow();
    expect(h.manager.listRoutines()).toEqual([]);
    expect(h.manager.routineRequestReceipt(request.requestId)).toBeNull();
    expect(h.emitted).toEqual([]);

    rmSync(file, { recursive: true, force: true });
    rmSync(`${file}.tmp`, { force: true });
    const routine = h.manager.create(input, request);
    expect(h.manager.listRoutines()).toHaveLength(1);
    expect(h.manager.routineRequestReceipt(request.requestId)).toMatchObject({
      ...request,
      resultId: routine.id,
    });
  });

  it.each(["cancel", "seen", "disable"])("keeps a run as saved after a failed %s", async (action) => {
    const h = harness();
    h.setBot("busy");
    const routine = h.manager.create({ name: "Morning", prompt: "News", botId: "maus-1", schedule: { type: "daily", time: "09:00", weekdays: [1] } });
    const run = h.manager.runNow(routine.id)!;
    await h.manager.tick();
    const before = h.manager.listRuns();
    vi.spyOn(atomic, "writeFileAtomic").mockImplementationOnce(() => { throw new Error("disk full"); });
    if (action === "cancel") await expect(h.manager.cancelRun(run.id)).rejects.toThrow("disk full");
    else if (action === "disable") expect(() => h.manager.disableForBot(run.botId)).toThrow("disk full");
    else expect(() => h.manager.markSeen(run.id)).toThrow("disk full");
    expect(h.manager.listRuns()).toEqual(before);
  });

  it("keeps the active turn with its run after a failed cancel", async () => {
    const h = harness(0);
    h.manager.create({ name: "Long audit", prompt: "Read", botId: "bot", schedule: { type: "once", at: 1_000 } });
    h.setNow(1_000);
    await h.manager.tick();
    h.manager.handleRuntimeEvent({ type: "turn.started", eventId: "event", provider: "fake", threadId: "bot-chat", turnId: "first", createdAt: new Date(1_000).toISOString() }, "bot");
    const run = h.manager.listRuns()[0]!;
    vi.spyOn(atomic, "writeFileAtomic").mockImplementationOnce(() => { throw new Error("disk full"); });
    await expect(h.manager.cancelRun(run.id)).rejects.toThrow("disk full");
    await h.manager.cancelRun(run.id);
    expect(h.options.interruptTurn).toHaveBeenCalledWith("bot", "bot-chat", "maus", "first");
  });

  it("reuses an already queued or running run-now instead of stacking silent duplicates", () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Morning brief",
      prompt: "Write the brief",
      botId: "maus-1",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });

    const first = h.manager.runNow(routine.id)!;
    const second = h.manager.runNow(routine.id)!;
    const third = h.manager.runNow(routine.id)!;

    expect(second.id).toBe(first.id);
    expect(third.id).toBe(first.id);
    expect(h.manager.listRuns().filter((run) => run.routineId === routine.id && run.status === "queued")).toHaveLength(1);
  });

  it("keeps any whole-minute routine duration the user picks", () => {
    const h = harness();
    const create = (durationMinutes: number) => h.manager.create({
      name: "Long audit",
      prompt: "Audit the repo",
      botId: "maus-2",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
      durationMinutes,
    }).durationMinutes;
    expect(create(5)).toBe(5);
    expect(create(600)).toBe(600);
  });

  it("sets no time limit and does not cut off a routine when no duration is picked", async () => {
    const h = harness(0);
    const routine = h.manager.create({
      name: "Long audit",
      prompt: "Audit the repo",
      botId: "bot",
      schedule: { type: "once", at: 1_000 },
    });
    expect(routine.durationMinutes).toBeUndefined();
    h.setNow(1_000);
    await h.manager.tick();
    const base = { eventId: "event", provider: "fake", threadId: "bot-chat", turnId: "first", createdAt: new Date(1_000).toISOString() };
    h.manager.handleRuntimeEvent({ ...base, type: "turn.started" }, "bot");
    h.setNow(1_000 + 2 * 60 * 60_000);
    await h.manager.tick();
    expect(h.options.interruptTurn).not.toHaveBeenCalled();
    expect(h.manager.listRuns()[0]?.status).toBe("running");
    expect(h.manager.handleRuntimeEvent({ ...base, type: "turn.completed", ok: true }, "bot")?.status).toBe("completed");
  });

  it("keeps the words of an alarm its model refused until the bot answers", async () => {
    const h = harness(0);
    h.manager.create({ name: "Wake", prompt: "Count the lids.\nThen the crates.", botId: "bot", schedule: { type: "once", at: 1_000 } }, undefined, { threadId: "bot-chat" });
    h.setNow(1_000);
    await h.manager.tick();
    h.manager.handleRuntimeEvent({ eventId: "event", provider: "fake", threadId: "bot-chat", createdAt: new Date(1_000).toISOString(), type: "turn.completed", ok: false, stopReason: null, tooLong: true }, "bot");
    const rows = [{ id: "card", role: "bot", kind: "routine.run", at: 1_000, routineRun: routineRunCard(h.manager.listRuns()[0]!) }] as Message[];
    const kept = [{ id: "card", text: h.started[0]!.prompt }];
    expect(h.manager.refusedIn(rows)).toEqual(kept);
    expect(new RoutineManager(h.options).refusedIn(rows)).toEqual(kept);
    const answered = [{ id: "earlier", role: "user", kind: "text", at: 0 }, ...rows, { id: "answer", role: "bot", kind: "text", text: "Counted.", at: 2_000 }] as Message[];
    Object.freeze(answered);
    expect(h.manager.refusedIn(answered)).toEqual([]);
    let reads = 0;
    Object.defineProperty(answered[0]!, "id", { get: () => (reads++, "earlier") });
    expect(h.manager.refusedIn(answered)).toEqual([]);
    expect(reads).toBe(0);
  });

  it("queues behind a busy bot, then fires in its chat", async () => {
    const h = harness();
    h.setBot("busy");
    const routine = h.manager.create({
      name: "Review queue",
      prompt: "Review the queue",
      botId: "maus-2",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
      durationMinutes: 45,
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();
    expect(h.manager.listRuns()[0]!.status).toBe("queued");
    expect(h.started).toHaveLength(0);

    h.setBot("ready");
    await h.manager.tick();
    expect(h.started).toEqual([
      { botId: "maus-2", threadId: "bot-chat", prompt: "[Routine] Review queue fired at 08:01 Mon Aug 17: Review the queue" },
    ]);
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "running", sourceThreadId: "bot-chat" });
    expect(h.manager.activeRunForBot("maus-2")?.sourceThreadId).toBe("bot-chat");
    expect(h.taskActivations).toEqual([]);
  });

  it("counts only running time, including a wait for approval, and ignores a late completion from the expired turn", async () => {
    const h = harness(0);
    const work = { name: "Brief", botId: "bot", prompt: "Review", durationMinutes: 1 };
    h.setBot("busy");
    h.manager.create({ ...work, schedule: { type: "once", at: 1_000 } });
    h.setNow(1_000);
    await h.manager.tick();
    h.setNow(100_000);
    h.setBot("ready");
    await h.manager.tick();
    const base = { eventId: "event", provider: "fake", threadId: "bot-chat", turnId: "first", createdAt: new Date(100_000).toISOString() };
    h.manager.handleRuntimeEvent({ ...base, type: "turn.started" }, "bot");
    h.manager.requestWaiting({ ...base, type: "request.opened", requestType: "question", tool: "ask", summary: "Choose" }, "bot");
    h.setNow(159_999);
    await h.manager.tick();
    expect(h.manager.listRuns()[0]?.status).toBe("waiting");
    h.setNow(160_000);
    await Promise.all([h.manager.tick(), h.manager.tick()]);
    expect(h.options.interruptTurn).toHaveBeenCalledExactlyOnceWith("bot", "bot-chat", "maus", "first");
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "cancelled", startedAt: 100_000, finishedAt: 160_000 });
    expect(h.manager.listRuns()[0]?.attention).toBeUndefined();
    h.manager.create({ ...work, schedule: { type: "once", at: 160_000 } });
    await h.manager.tick();
    h.manager.handleRuntimeEvent({ ...base, type: "turn.started", turnId: "second" }, "bot");
    expect(h.manager.handleRuntimeEvent({ ...base, type: "turn.completed", ok: false }, "bot")).toBeNull();
    expect(h.manager.activeRunForBot("bot")?.status).toBe("running");
    expect(h.manager.handleRuntimeEvent({ ...base, type: "turn.completed", turnId: "second", ok: true }, "bot")?.status).toBe("completed");
  });

  it("checks the detached turn's deadline before dispatch between sweeps", async () => {
    const h = harness(1_000);
    h.manager.create({ name: "Brief", botId: "bot", prompt: "Review", runOn: "cloud", durationMinutes: 1, schedule: { type: "once", at: 1_000 } });
    await h.manager.tick();
    const run = h.manager.listRuns()[0]!;
    h.setNow(61_000);
    expect(h.manager.checkCancelled(run.id)).toBe(true);
    await h.manager.tick();
    expect(h.options.interruptTurn).toHaveBeenCalledExactlyOnceWith("bot", "thread-1", "cloud", undefined);
    expect(h.manager.listRuns()[0]?.status).toBe("cancelled");
  });

  it.each(["chat", "cloud", "missing"])("does not advance a queued run on a failed %s save", async kind => {
    const h = harness(0);
    h.setBot("busy");
    h.manager.create({ name: "Brief", prompt: "Read", botId: "bot", runOn: kind === "cloud" ? "cloud" : "maus", schedule: { type: "once", at: 1_000 } });
    h.setNow(1_000);
    await h.manager.tick();
    const before = h.manager.listRuns();
    h.setBot(kind === "missing" ? "missing" : "ready");
    vi.spyOn(atomic, "writeFileAtomic").mockImplementationOnce(() => { throw new Error("disk full"); });
    await expect(h.manager.tick()).rejects.toThrow("disk full");
    expect(h.manager.listRuns()).toEqual(before);
    expect(h.started).toEqual([]);
  });

  it("does not requeue a wake whose new status could not be saved", async () => {
    const h = harness(0);
    h.manager.create({ name: "Brief", prompt: "Read", botId: "bot", schedule: { type: "once", at: 1_000 } }, undefined, { threadId: "bot-chat" });
    h.setNow(1_000);
    h.options.startChatTurn = async () => {
      vi.spyOn(atomic, "writeFileAtomic").mockImplementationOnce(() => { throw new Error("disk full"); });
      throw new Error("provider unavailable");
    };
    await expect(h.manager.tick()).rejects.toThrow("disk full");
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "running", startedAt: 1_000 });
  });

  it.each(["wake", "question", "answer", "text", "error", "complete", "fail", "card"])("keeps the saved turn when its %s cannot be saved", async kind => {
    const h = harness(0);
    h.manager.create({ name: "Brief", prompt: "Read", botId: "bot", schedule: { type: "once", at: 1_000 } }, undefined, { threadId: "bot-chat" });
    h.setNow(1_000);
    await h.manager.tick();
    const base = { eventId: "event", provider: "fake", threadId: "bot-chat", turnId: "first", createdAt: new Date(1_000).toISOString() };
    h.manager.handleRuntimeEvent({ ...base, type: "turn.started" }, "bot");
    const question = () => h.manager.requestWaiting({ ...base, type: "request.opened", requestType: "question", tool: "ask", summary: "Choose" }, "bot");
    if (kind === "answer") question();
    const before = h.manager.listRuns();
    const full = () => { throw new Error("disk full"); };
    if (kind === "card") h.options.onRunChanged = () => {
      vi.spyOn(atomic, "writeFileAtomic").mockImplementationOnce(full);
      return { threadId: "elsewhere", messageId: "moved" };
    };
    else vi.spyOn(atomic, "writeFileAtomic").mockImplementationOnce(full);
    expect(() => {
      if (kind === "wake") return h.manager.commitWakeChat(before[0]!.id, base.threadId);
      if (kind === "question" || kind === "card") return question();
      if (kind === "answer") return h.manager.handleRuntimeEvent({ ...base, type: "request.resolved", behavior: "answer", source: "user" }, "bot");
      if (kind === "text") return h.manager.handleRuntimeEvent({ ...base, type: "item.completed", itemType: "assistant_text", text: "Done" }, "bot");
      if (kind === "error") return h.manager.handleRuntimeEvent({ ...base, type: "runtime.error", message: "failed" }, "bot");
      return h.manager.handleRuntimeEvent({ ...base, type: "turn.completed", ok: kind === "complete", cost: 1 }, "bot");
    }).toThrow("disk full");
    if (kind === "card") expect(h.manager.listRuns()[0]?.sourceThreadId).toBe(base.threadId);
    else expect(h.manager.listRuns()).toEqual(before);
    expect(h.manager.handleRuntimeEvent({ ...base, turnId: "other", type: "turn.completed", ok: true }, "bot")).toBeNull();
  });

  it("keeps a due alarm and its schedule together if the tick cannot be saved", async () => {
    const h = harness(0);
    h.setBot("busy");
    h.manager.create({ name: "Brief", prompt: "Read", botId: "bot", schedule: { type: "once", at: 1_000 } });
    const before = h.manager.listRoutines();
    h.emitted.length = 0;
    h.setNow(1_000);
    vi.spyOn(atomic, "writeFileAtomic").mockImplementationOnce(() => { throw new Error("disk full"); });
    await expect(h.manager.tick()).rejects.toThrow("disk full");
    expect(h.manager.listRuns()).toEqual([]);
    expect(h.manager.listRoutines()).toEqual(before);
    expect(h.emitted).toEqual([]);
  });

  it.each([false, true])("reports the failure to stop a room wake and keeps it off the bot (both writes fail: %s)", async both => {
    const h = harness();
    h.setBot("busy");
    const routine = h.manager.create({
      name: "Team report", prompt: "Check the list", botId: "maus-1",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    }, {
      requestId: "request", messageId: "message", botId: "maus-1", threadId: "room",
      action: "create", fingerprintVersion: 1, fingerprint: "e".repeat(64),
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();
    const full = () => { throw new Error("disk full"); };
    const save = vi.spyOn(atomic, "writeFileAtomic").mockImplementationOnce(full);
    if (both) save.mockImplementation(full);
    expect(() => h.manager.stopChatRuns("room")).toThrow("disk full");
    save.mockRestore();
    if (both) h.manager.stopChatRuns("room");
    h.setBot("ready");
    await h.manager.tick();
    await new RoutineManager(h.options).tick();
    expect(h.started).toEqual([]);
  });

  const waiting = async () => {
    const h = harness();
    h.options.inRoom = (threadId) => threadId === "room";
    h.setBot("busy");
    const at = new Date(2026, 7, 17, 8, 1).getTime();
    for (const name of ["Team report", "Own report"]) h.manager.create({ name, prompt: "Check the list", botId: "maus-1", schedule: { type: "once", at } }, {
      requestId: name, messageId: "message", botId: "maus-1", threadId: name === "Team report" ? "room" : "own-chat",
      action: "create", fingerprintVersion: 1, fingerprint: "e".repeat(64),
    });
    h.manager.create({ name: "Bot's own", prompt: "Check the list", botId: "maus-1", schedule: { type: "once", at } });
    h.setNow(at);
    await h.manager.tick();
    h.setBot("ready");
    h.changed.length = 0;
    return { ...h, stopList: h.options.file! + ".stopped", state: (manager: RoutineManager) => Object.fromEntries(manager.listRuns().map((run) => [run.routineName, run.status])) };
  };

  it.each(["not json{{{", "", '{"runs":[]}', "[1]"])("starts with a stop list it cannot read (%j) and rings only the alarms that cannot be on it", async (broken) => {
    const h = await waiting();
    writeFileSync(h.stopList, broken);
    const reloaded = new RoutineManager(h.options);
    expect(h.state(reloaded)).toEqual({ "Team report": "cancelled", "Own report": "queued", "Bot's own": "queued" });
    expect(h.changed.map((run) => [run.routineName, run.status])).toEqual([["Team report", "cancelled"]]);
    const aside = readdirSync(dirname(h.stopList)).filter((name) => name.includes("stopped"));
    expect(aside).toEqual([expect.stringContaining(".bad-")]);
    expect(readFileSync(join(dirname(h.stopList), aside[0]!), "utf8")).toBe(broken);
    await reloaded.tick();
    expect(h.started.map((turn) => turn.threadId).sort()).toEqual(["bot-chat", "own-chat"]);
    expect(h.state(new RoutineManager(h.options))["Team report"]).toBe("cancelled");
  });

  it("starts while its stops still cannot be saved, and saves them at the next start", async () => {
    const h = await waiting();
    writeFileSync(h.stopList, JSON.stringify([h.manager.listRuns().find((run) => run.routineName === "Team report")!.id]));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const full = vi.spyOn(atomic, "writeFileAtomic").mockImplementation(() => { throw new Error("disk full"); });
    expect(h.state(new RoutineManager(h.options))["Team report"]).toBe("cancelled");
    full.mockRestore();
    const reloaded = new RoutineManager(h.options);
    expect(h.state(reloaded)).toEqual({ "Team report": "cancelled", "Own report": "queued", "Bot's own": "queued" });
    expect(readdirSync(dirname(h.stopList)).filter((name) => name.includes("stopped"))).toEqual([]);
  });

  it("keeps the stop list for a start that has the alarms", async () => {
    const h = await waiting();
    const saved = readFileSync(h.options.file!, "utf8");
    writeFileSync(h.stopList, "not json{{{");
    writeFileSync(h.options.file!, "not json{{{");
    new RoutineManager(h.options);
    expect(readFileSync(h.options.file!, "utf8")).toBe("not json{{{");
    writeFileSync(h.options.file!, saved);
    expect(h.state(new RoutineManager(h.options))["Team report"]).toBe("cancelled");
  });

  it.each(["busy", "ready"] as const)("keeps a stopped room routine cancelled over a restart with its bot %s", async (state) => {
    const h = harness();
    h.setBot(state);
    const routine = h.manager.create({
      name: "Team report", prompt: "Check the list", botId: "maus-1",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    }, {
      requestId: "request", messageId: "message", botId: "maus-1", threadId: "room",
      action: "create", fingerprintVersion: 1, fingerprint: "e".repeat(64),
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();
    h.manager.stopChatRuns("other");
    expect(h.manager.listRuns()[0]?.status).toBe(state === "busy" ? "queued" : "running");
    h.manager.stopChatRuns("room");
    const reloaded = new RoutineManager(h.options);
    h.setBot("ready");
    await reloaded.tick();
    expect(reloaded.listRuns()[0]?.status).toBe("cancelled");
    expect(h.started).toHaveLength(state === "busy" ? 0 : 1);
  });

  it("cancels queued work when a routine is paused", async () => {
    const h = harness();
    h.setBot("busy");
    const routine = h.manager.create({
      name: "Pauseable check",
      prompt: "Check later",
      botId: "maus-2",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();

    h.manager.update(routine.id, { enabled: false });
    h.setBot("ready");
    await h.manager.tick();

    expect(h.manager.listRuns()[0]).toMatchObject({ status: "cancelled" });
    expect(h.started).toHaveLength(0);
  });

  it("snapshots queued instructions so later edits do not rewrite a receipt", async () => {
    const h = harness();
    h.setBot("busy");
    const routine = h.manager.create({
      name: "Original brief",
      prompt: "Use the original instructions",
      botId: "maus-2",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();
    h.manager.update(routine.id, { name: "Edited brief", prompt: "Use the new instructions" });

    h.setBot("ready");
    await h.manager.tick();

    expect(h.started[0]?.prompt).toBe("[Routine] Original brief fired at 08:01 Mon Aug 17: Use the original instructions");
    expect(h.manager.listRuns()[0]).toMatchObject({
      routineName: "Original brief",
      prompt: "Use the original instructions",
    });
  });

  it("snapshots and dispatches the selected execution machine", async () => {
    const h = harness();
    h.setBot("busy");
    const routine = h.manager.create({
      name: "VM review",
      prompt: "Review the project on the virtual machine",
      botId: "maus-cloud",
      runOn: "cloud",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();
    h.manager.update(routine.id, { runOn: "maus" });

    h.setBot("ready");
    await h.manager.tick();

    expect(h.runOns).toEqual(["cloud"]);
    expect(h.manager.listRuns()[0]).toMatchObject({ runOn: "cloud" });
    expect(h.manager.listRoutines()[0]).toMatchObject({ runOn: "maus" });
  });

  it("marks schedule and webhook triggers unattended, manual attended", () => {
    expect(routineTriggerIsUnattended("schedule")).toBe(true);
    expect(routineTriggerIsUnattended("webhook")).toBe(true);
    expect(routineTriggerIsUnattended("manual")).toBe(false);
    expect(routineTriggerIsUnattended(undefined)).toBe(false);
  });

  it("dispatches scheduled runs with the unattended trigger source", async () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Nightly check",
      prompt: "Check overnight",
      botId: "maus-1",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();
    expect(h.triggerSources).toEqual(["schedule"]);
    // startClaimedTurn marks exactly these sources unattended, so a
    // scheduled turn with auto mode on still asks a human
    expect(routineTriggerIsUnattended(h.triggerSources[0] as "schedule")).toBe(true);
    expect(h.manager.listRuns()[0]).toMatchObject({ triggerSource: "schedule", manual: false });
  });

  it("dispatches run-now with the attended manual trigger source", async () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Manual check",
      prompt: "Check now",
      botId: "maus-1",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    });
    h.manager.runNow(routine.id);
    await h.manager.tick();
    expect(h.triggerSources).toEqual(["manual"]);
    expect(routineTriggerIsUnattended(h.triggerSources[0] as "manual")).toBe(false);
    expect(h.manager.listRuns()[0]).toMatchObject({ triggerSource: "manual", manual: true });
  });

  it("folds provider lifecycle events into the calendar receipt", async () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Ship report",
      prompt: "Write the report",
      botId: "maus-3",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();
    const base = {
      eventId: "event-1",
      provider: "fake",
      threadId: "bot-chat",
      createdAt: new Date(h.manager.listRuns()[0]!.startedAt!).toISOString(),
    };
    const secret = `sk-ant-api03-${"abcdefghijklmnopqrstuvwxyz0123456789"}`;
    h.manager.requestWaiting({
      ...base,
      type: "request.opened",
      requestType: "question",
      tool: "ask",
      summary: `Choose the two actions before using ${secret}`,
    }, "maus-3");
    expect(h.manager.listRuns()[0]).toMatchObject({
      status: "waiting",
      attention: expect.stringContaining("Choose the two actions"),
    });
    expect(h.manager.listRuns()[0]!.attention).not.toContain(secret);
    h.manager.handleRuntimeEvent({ ...base, type: "request.resolved", behavior: "answer", source: "user" }, "maus-3");
    expect(h.manager.listRuns()[0]!.attention).toBeUndefined();
    h.manager.handleRuntimeEvent({ ...base, type: "item.completed", itemType: "assistant_text", text: "Report shipped." }, "maus-3");
    h.manager.handleRuntimeEvent({ ...base, type: "turn.completed", ok: true, cost: 0.02 }, "maus-3");

    expect(h.manager.listRuns()[0]).toMatchObject({
      status: "completed",
      output: "Report shipped.",
      cost: 0.02,
    });
  });

  it("keeps the real reply as output when an engine summary lands after it", async () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Ship report",
      prompt: "Write the report",
      botId: "maus-3",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();
    const base = {
      eventId: "event-1",
      provider: "fake",
      threadId: "bot-chat",
      createdAt: new Date(h.manager.listRuns()[0]!.startedAt!).toISOString(),
    };
    h.manager.handleRuntimeEvent({ ...base, type: "item.completed", itemType: "assistant_text", text: "Report shipped." }, "maus-3");
    h.manager.handleRuntimeEvent({
      ...base,
      type: "item.completed",
      itemType: "assistant_text",
      text: "I've wrapped up the report.",
      summarized: true,
    }, "maus-3");
    h.manager.handleRuntimeEvent({ ...base, type: "turn.completed", ok: true, cost: 0.02 }, "maus-3");

    expect(h.manager.listRuns()[0]).toMatchObject({ status: "completed", output: "Report shipped." });
  });

  it("ends a refused alarm once and keeps the engine's reason on its card", async () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Report", prompt: "Write the report", botId: "maus-failed",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();
    const base = { eventId: "failed", provider: "codex", threadId: "bot-chat", createdAt: new Date().toISOString() };
    const hold = vi.fn(() => true);
    h.manager.handleRuntimeEvent({ ...base, type: "runtime.error", message: "private", safetyRefusal: "ChatGPT" }, "maus-failed");
    h.manager.handleRuntimeEvent({ ...base, type: "turn.completed", ok: false, stopReason: "refusal" }, "maus-failed", undefined, hold);
    expect(hold).not.toHaveBeenCalled();
    expect(h.failed).toHaveLength(1);
    expect(routineRunCard(h.failed[0]!)).toMatchObject({ status: "failed", error: "private", safetyRefusal: "ChatGPT" });
  });

  it("reports a failed run once with its chat thread", async () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Broken report",
      prompt: "Write the report",
      botId: "maus-failed",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();

    h.manager.handleRuntimeEvent({
      eventId: "failed",
      provider: "fake",
      threadId: "bot-chat",
      createdAt: new Date().toISOString(),
      type: "turn.completed",
      ok: false,
      stopReason: "provider crashed",
    }, "maus-failed");

    expect(h.failed).toMatchObject([
      {
        routineName: "Broken report",
        botId: "maus-failed",
        sourceThreadId: "bot-chat",
        status: "failed",
        error: "provider crashed",
      },
    ]);
    expect(h.manager.listRuns()[0]).toMatchObject({ sourceThreadId: "bot-chat", status: "failed" });

    h.manager.markSeen(h.failed[0].id);
    expect(h.failed).toHaveLength(1);
  });

  it("marks a run seen without touching its card", async () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Calendar brief",
      prompt: "Brief",
      botId: "maus-seen",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    });
    h.setNow(routine.nextRunAt! + 13 * 60 * 60_000);
    await h.manager.tick();
    const missed = h.manager.listRuns()[0]!;
    expect(missed.status).toBe("missed");
    h.changed.length = 0;
    h.emitted.length = 0;

    const seen = h.manager.markSeen(missed.id);

    expect(seen?.seenAt).toBe(h.options.now!());
    expect(h.changed).toEqual([]);
    expect(h.emitted).toEqual([{ kind: "routine.run", run: expect.objectContaining({ id: missed.id, seenAt: seen!.seenAt }) }]);
    expect(h.manager.listRuns().find((run) => run.id === missed.id)?.seenAt).toBe(seen!.seenAt);
  });

  it("keeps recurring history while advancing the definition", async () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Daily check",
      prompt: "Check it",
      botId: "maus-4",
      schedule: { type: "daily", time: "08:05", weekdays: [1, 2, 3, 4, 5] },
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();
    h.manager.handleRuntimeEvent({
      eventId: "done",
      provider: "fake",
      threadId: "bot-chat",
      createdAt: new Date().toISOString(),
      type: "turn.completed",
      ok: true,
    }, "maus-4");

    expect(h.manager.listRuns()).toMatchObject([{ status: "completed" }]);
    expect(h.manager.listRoutines()[0]!.nextRunAt).toBeGreaterThan(routine.nextRunAt!);
  });

  it("settles stale occurrences and runs the newest occurrence inside the catch-up window", async () => {
    const mondayNoon = new Date(2026, 7, 17, 12, 0, 0).getTime();
    const tuesdayNine = new Date(2026, 7, 18, 9, 0, 0).getTime();
    const wednesdayNine = new Date(2026, 7, 19, 9, 0, 0).getTime();
    const wednesdayTen = new Date(2026, 7, 19, 10, 0, 0).getTime();
    const thursdayNine = new Date(2026, 7, 20, 9, 0, 0).getTime();
    const h = harness(mondayNoon);
    const routine = h.manager.create({
      name: "Daily check",
      prompt: "Check it",
      botId: "maus-catch-up",
      schedule: { type: "daily", time: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] },
    });
    expect(routine.nextRunAt).toBe(tuesdayNine);

    h.setNow(wednesdayTen);
    await h.manager.tick();

    expect(h.manager.listRuns()).toMatchObject([
      { status: "running", scheduledFor: wednesdayNine },
      { status: "missed", scheduledFor: tuesdayNine },
    ]);
    expect(h.started).toHaveLength(1);
    expect(h.failed).toMatchObject([{ status: "missed", scheduledFor: tuesdayNine }]);
    expect(h.manager.listRoutines()[0]!.nextRunAt).toBe(thursdayNine);
  });

  it.each(["busy", "reopened", "one late tick"])("delivers only the newest one-minute slot when %s", async mode => {
    const start = new Date(2026, 4, 11, 8, 0).getTime();
    const minute = 60_000;
    const h = harness(start);
    const heard: object[] = [];
    h.setBot("busy");
    h.options.startChatTurn = async (run, line) => {
      heard.push({ name: run.routineName, minute: (run.scheduledFor - start) / minute, line });
      h.setBot("busy");
    };
    let manager = new RoutineManager(h.options);
    const alarm = { botId: "bot", name: "Check", prompt: "Check now", schedule: { type: "interval" as const, minutes: 1, weekdays: [0, 1, 2, 3, 4, 5, 6] } };
    expect(manager.create(alarm).nextRunAt).toBe(start + minute);
    for (const index of mode === "one late tick" ? [3] : [1, 2, 3]) {
      h.setNow(start + index * minute);
      await manager.tick();
    }
    expect(heard).toEqual([]);
    if (mode === "reopened") {
      const disk = JSON.parse(readFileSync(h.options.file!, "utf8"));
      disk.runs = [1, 3, 2].map(i => ({ ...disk.runs[0], id: "queued-" + i, scheduledFor: start + i * minute, createdAt: start + i * minute }));
      writeFileSync(h.options.file!, JSON.stringify(disk));
      manager = new RoutineManager(h.options);
    }
    h.setBot("ready");
    await manager.tick();
    const queued = manager.listRuns().filter(row => row.status === "queued").map(row => (row.scheduledFor - start) / minute);
    expect({ heard, queued }).toEqual({ heard: [{ name: "Check", minute: 3, line: expect.stringContaining("08:03") }], queued: [] });
  });

  it("runs an interval on time, leaves out a run while one is going, and runs once after a long sleep", async () => {
    const start = new Date(2026, 7, 17, 8, 0).getTime();
    const hour = 60 * 60_000;
    const h = harness(start);
    h.manager.create({ name: "Check", prompt: "Check it", botId: "b", runOn: "cloud", schedule: { type: "interval", minutes: 60, weekdays: [0, 1, 2, 3, 4, 5, 6] } });
    const tickAt = async (now: number) => {
      h.setNow(now);
      await h.manager.tick();
      return h.manager.listRoutines()[0]!.nextRunAt;
    };
    expect(await tickAt(start + hour - 1)).toBe(start + hour);
    expect(h.started).toHaveLength(0);
    expect(await tickAt(start + hour)).toBe(start + 2 * hour);
    expect(await tickAt(start + 2 * hour)).toBe(start + 3 * hour);
    expect(h.manager.listRuns()).toMatchObject([{ status: "running", scheduledFor: start + hour }]);
    // a Delete card waiting for its Confirm still fits
    expect(h.manager.listRoutines()[0]!.updatedAt).toBe(start);

    h.manager.failThread(h.started[0]!.threadId, "stopped");
    h.failed.length = 0;
    expect(await tickAt(start + 50.5 * hour)).toBe(start + 51 * hour);
    expect(h.started).toHaveLength(2);
    expect(h.manager.listRuns()).toHaveLength(2);
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "running", scheduledFor: start + 50 * hour });
    expect(h.failed).toEqual([]);
  });

  it("does not run an interval on a day it leaves out when the PC wakes up then", async () => {
    const h = harness(new Date(2026, 7, 21, 20, 0).getTime());
    h.manager.create({ name: "Check", prompt: "Check it", botId: "b", schedule: { type: "interval", minutes: 30, weekdays: [1, 2, 3, 4, 5] } });
    h.setNow(new Date(2026, 7, 22, 10, 0).getTime());
    await h.manager.tick();
    expect(h.manager.listRuns()).toEqual([]);
    expect(h.manager.listRoutines()[0]!.nextRunAt).toBe(new Date(2026, 7, 24).getTime());
  });

  it("drops a waiting interval run once its day is over, and keeps the next one", async () => {
    const h = harness(new Date(2026, 7, 21, 23, 52).getTime());
    h.setBot("busy");
    h.manager.create({ name: "Check", prompt: "Check it", botId: "b", schedule: { type: "interval", minutes: 5, weekdays: [1, 2, 3, 4, 5] } });
    h.setNow(new Date(2026, 7, 21, 23, 57).getTime());
    await h.manager.tick();
    expect(h.manager.listRuns()).toMatchObject([{ status: "queued" }]);
    h.setBot("ready");
    h.setNow(new Date(2026, 7, 22, 0, 1).getTime());
    await h.manager.tick();
    expect(h.started).toEqual([]);
    expect(h.manager.listRuns()).toMatchObject([{ status: "cancelled" }]);
    expect(h.manager.listRoutines()[0]!.nextRunAt).toBe(new Date(2026, 7, 24).getTime());
  });

  it("leaves out a due time that passed while the last run was still going", async () => {
    const start = new Date(2026, 7, 21, 9, 0).getTime();
    const h = harness(start);
    h.manager.create({ name: "Check", prompt: "Check it", botId: "b", runOn: "cloud", schedule: { type: "interval", minutes: 1, weekdays: [0, 1, 2, 3, 4, 5, 6] } });
    h.setNow(start + 60_000);
    await h.manager.tick();
    expect(h.started).toHaveLength(1);
    h.setNow(start + 123_000);
    h.manager.failThread(h.started[0]!.threadId, "stopped");
    await h.manager.tick();
    expect(h.started).toHaveLength(1);
    expect(h.manager.listRoutines()[0]!.nextRunAt).toBe(start + 180_000);
    h.setNow(start + 180_000);
    await h.manager.tick();
    expect(h.started).toHaveLength(2);
  });

  it("keeps an interval's clock over days off, asleep or awake", async () => {
    const h = harness(new Date(2026, 7, 21, 21, 30).getTime());
    h.manager.create({ name: "Check", prompt: "Check it", botId: "b", runOn: "cloud", schedule: { type: "interval", minutes: 60, weekdays: [1, 2, 3, 4, 5] } });
    h.setNow(new Date(2026, 7, 24, 0, 10).getTime());
    await h.manager.tick();
    expect(h.manager.listRuns()).toMatchObject([{ scheduledFor: new Date(2026, 7, 24, 0, 0).getTime() }]);
    expect(h.manager.listRoutines()[0]!.nextRunAt).toBe(new Date(2026, 7, 24, 1, 0).getTime());
  });

  it("refuses an interval that is not whole minutes", () => {
    const h = harness();
    for (const minutes of [0, 1.5, -5, Number.NaN]) {
      expect(() => h.manager.create({ name: "Check", prompt: "Check it", botId: "b", schedule: { type: "interval", minutes, weekdays: [1] } })).toThrow("whole number of minutes");
    }
  });

  it.each(["before", "after", "on an older version after"])("keeps one missed card if interrupted %s writing it", async when => {
    const at = Date.UTC(2026, 11, 20);
    const h = harness(at - 120_000);
    h.manager.create({ name: "Check", prompt: "Look", botId: "bot", schedule: { type: "once", at } });
    const prior = h.manager.listRoutines();
    const cards = new Set<string>();
    let saved = "";
    h.options.onRunChanged = (run) => {
      if (when === "before" && !saved) saved = readFileSync(h.options.file!, "utf8");
      cards.add(run.id);
      return { threadId: "chat", messageId: run.id };
    };
    h.options.emit = (event) => {
      if (event.kind === "routine.run" && !saved) saved = readFileSync(h.options.file!, "utf8");
    };
    h.setNow(at + 13 * 3_600_000);
    await h.manager.tick();
    if (when === "before") cards.clear();
    if (when.startsWith("on an older")) saved = JSON.stringify({ ...JSON.parse(saved), routines: prior });
    writeFileSync(h.options.file!, saved);
    const recovered = new RoutineManager(h.options);
    await recovered.tick();
    expect([...cards]).toEqual([recovered.listRuns()[0]!.id]);
    expect(recovered.listRuns()).toMatchObject([{ status: "missed", scheduledFor: at }]);
  });

  it("retains pending missed cards when a catch-up exceeds the run history", async () => {
    const h = harness();
    for (let n = 0; n < 10; n++) h.manager.create({ name: "Check", prompt: "Look", botId: "bot",
      schedule: { type: "daily", time: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] } });
    h.setNow(new Date(2026, 7, 17 + 200, 23).getTime());
    h.options.onRunChanged = () => null;
    const stop = new Error("interrupted");
    h.options.emit = event => { if (event.kind === "routine.run") throw stop; };
    await expect(h.manager.tick()).rejects.toBe(stop);
    const cards = new Set<string>();
    new RoutineManager({ ...h.options, emit: undefined, onRunChanged: run => { cards.add(run.id); return null; } });
    expect(cards.size).toBe(2010);
  });

  it("records a missed receipt instead of launching very stale work", async () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Old check",
      prompt: "Do the old thing",
      botId: "maus-5",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    });
    h.setNow(routine.nextRunAt! + 13 * 60 * 60_000);
    await h.manager.tick();
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "missed" });
    expect(h.started).toHaveLength(0);
    expect(h.failed).toMatchObject([{ id: h.manager.listRuns()[0]!.id, status: "missed" }]);
  });

  it("keeps every missed card but toasts only once per routine per catch-up", async () => {
    const h = harness(new Date(2026, 7, 17, 12, 0, 0).getTime());
    h.manager.create({
      name: "Daily check",
      prompt: "Check it",
      botId: "maus-toast-once",
      schedule: { type: "daily", time: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] },
    });
    // Friday 10:00: Tue, Wed and Thu 09:00 are missed, Fri 09:00 runs live.
    h.setNow(new Date(2026, 7, 21, 10, 0, 0).getTime());
    await h.manager.tick();

    expect(h.manager.listRuns().filter((run) => run.status === "missed")).toHaveLength(3);
    expect(h.changed.filter((run) => run.status === "missed")).toHaveLength(3);
    expect(h.failed).toMatchObject([{ status: "missed" }]);
  });

  it("records a missed receipt for a once routine created with a long-past time", async () => {
    const h = harness();
    const staleAt = new Date(2026, 7, 16, 6, 0, 0).getTime();
    const routine = h.manager.create({
      name: "Stale check",
      prompt: "Do the stale thing",
      botId: "maus-6",
      schedule: { type: "once", at: staleAt },
    });
    expect(routine.nextRunAt).toBe(staleAt);
    await h.manager.tick();
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "missed", scheduledFor: staleAt });
    expect(h.started).toHaveLength(0);
  });

  it("runs a once routine created slightly late and records the original scheduled time", async () => {
    const h = harness();
    const lateAt = new Date(2026, 7, 17, 7, 55, 0).getTime();
    const routine = h.manager.create({
      name: "Late check",
      prompt: "Do the late thing",
      botId: "maus-7",
      schedule: { type: "once", at: lateAt },
    });
    expect(routine.nextRunAt).toBe(lateAt);
    await h.manager.tick();
    expect(h.started).toHaveLength(1);
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "running", scheduledFor: lateAt });
  });

  it("fires a scheduled run as a turn in its source chat without creating a task", async () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Daily 20-min tool to try",
      prompt: "Send Eddie one tool to try",
      botId: "maus-1",
      schedule: { type: "once", at: new Date(2026, 7, 17, 12, 30).getTime() },
    }, {
      requestId: "request-chat-fire",
      messageId: "message-chat-fire",
      botId: "maus-1",
      threadId: "chat-1",
      action: "create",
      fingerprintVersion: 1,
      fingerprint: "3".repeat(64),
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();

    expect(h.taskActivations).toEqual([]);
    expect(h.started).toEqual([{
      botId: "maus-1",
      threadId: "chat-1",
      prompt: "[Routine] Daily 20-min tool to try fired at 12:30 Mon Aug 17: Send Eddie one tool to try",
    }]);
    expect(h.triggerSources).toEqual(["schedule"]);
    const run = h.manager.listRuns()[0]!;
    expect(run).toMatchObject({ status: "running", sourceThreadId: "chat-1", cardMessageId: `card-${run.id}` });
    expect(run.threadId).toBeUndefined();
  });

  it("puts a run back in the queue on a busy rejection", async () => {
    const h = harness();
    let busy = true;
    const fired: string[] = [];
    h.options.startChatTurn = async (_run, line) => {
      if (busy) throw Object.assign(new Error("the bot is already working"), { status: 409, code: "BOT_BUSY" });
      fired.push(line);
    };
    const routine = h.manager.create({
      name: "Raced check",
      prompt: "Check it",
      botId: "maus-1",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();

    expect(h.manager.listRuns()[0]).toMatchObject({ status: "queued" });
    expect(h.manager.listRuns()[0]!.startedAt).toBeUndefined();
    expect(h.failed).toEqual([]);

    busy = false;
    await h.manager.tick();
    await h.manager.tick();
    expect(fired).toHaveLength(1);
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "running" });
  });

  it("waits while the bot has queued sends", async () => {
    const h = harness();
    let queuedSends = true;
    h.options.botState = () => routineBotState({ exists: true, activeTurn: false, queuedSends });
    const routine = h.manager.create({
      name: "Held check",
      prompt: "Check it",
      botId: "maus-1",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();
    expect(h.started).toHaveLength(0);
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "queued" });

    queuedSends = false;
    await h.manager.tick();
    expect(h.started).toHaveLength(1);
    expect(routineBotState({ exists: false, activeTurn: false, queuedSends: false })).toBe("missing");
    expect(routineBotState({ exists: true, activeTurn: true, queuedSends: false })).toBe("busy");
  });

  it("lets lines into the alarm's chat while it is queued, so a restart rings it and other alarms go on", async () => {
    const h = harness();
    const gap = deferred<void>();
    h.options.letIn = vi.fn((run) => run.botId === "slow" ? gap.promise : Promise.resolve());
    const at = new Date(2026, 7, 17, 8, 1).getTime();
    for (const botId of ["slow", "other"]) h.manager.create({ name: botId, prompt: "Ring", botId, schedule: { type: "once", at } });
    h.setNow(at);
    await h.manager.tick();
    await vi.waitFor(() => expect(h.started.map((run) => run.botId)).toEqual(["other"]));
    expect(h.manager.listRuns().find((run) => run.botId === "slow")?.status).toBe("queued");
    const reopened = new RoutineManager({ ...h.options, letIn: undefined });
    await reopened.tick();
    expect(h.started.map((run) => run.botId)).toEqual(["other", "slow"]);
    gap.resolve();
    await vi.waitFor(() => expect(h.started.map((run) => run.botId)).toEqual(["other", "slow", "slow"]));
    await h.manager.tick();
    expect(h.started).toHaveLength(3);
    expect(h.options.letIn).toHaveBeenCalledTimes(2);
  });

  it("keeps a bot's later runs behind the one that lets lines in, but not Run now or a room", async () => {
    const h = harness();
    const gap = deferred<void>();
    const order: string[] = [];
    let busy = false;
    h.options.letIn = () => gap.promise;
    h.options.inRoom = (threadId) => threadId === "room";
    h.options.botState = (_botId, threadId) => busy && threadId !== "room" ? "busy" : "ready";
    h.options.startChatTurn = async (run) => {
      order.push(run.routineName);
      busy ||= run.sourceThreadId !== "room";
    };
    h.options.startTurn = async (_botId, _threadId, prompt) => {
      order.push(prompt);
      busy = true;
    };
    const at = new Date(2026, 7, 17, 8, 1).getTime();
    const once = (name: string, offset: number, runOn: "maus" | "cloud" = "maus", wake?: { threadId: string }) =>
      h.manager.create({ name, prompt: name, botId: "maus-1", runOn, schedule: { type: "once", at: at + offset } }, undefined, wake);
    once("First", 0);
    once("Detached", 1, "cloud");
    once("Room", 2, "maus", { threadId: "room" });
    const now = once("Now", 3_600_000);
    h.setNow(at + 2);
    await h.manager.tick();
    expect(order).toEqual(["Room"]);
    h.manager.runNow(now.id);
    await vi.waitFor(() => expect(order).toEqual(["Room", "Now"]));
    busy = false;
    gap.resolve();
    await vi.waitFor(() => expect(order).toEqual(["Room", "Now", "First"]));
    busy = false;
    await h.manager.tick();
    expect(order).toEqual(["Room", "Now", "First", "Detached"]);
  });

  it("names the chat that lets lines in, until its run starts or is cancelled", async () => {
    const h = harness();
    const at = new Date(2026, 7, 17, 8, 1).getTime();
    let gap = deferred<void>();
    const start = vi.fn(async () => {});
    h.options.letIn = () => gap.promise;
    h.options.startChatTurn = start;
    const ring = async (offset: number) => {
      h.manager.create({ name: "Check", prompt: "Check", botId: "maus-1", schedule: { type: "once", at: at + offset } }, undefined, { threadId: "chat" });
      h.setNow(at + offset);
      await h.manager.tick();
    };
    await ring(0);
    expect(start).not.toHaveBeenCalled();
    expect([h.manager.lettingInto("maus-1"), h.manager.lettingInto("maus-2")]).toEqual(["chat", undefined]);
    gap.resolve();
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    expect(h.manager.lettingInto("maus-1")).toBeUndefined();
    gap = deferred<void>();
    await ring(60_000);
    expect(h.manager.lettingInto("maus-1")).toBe("chat");
    await h.manager.cancelRun(h.manager.listRuns().find((run) => run.status === "queued")!.id);
    expect(h.manager.lettingInto("maus-1")).toBeUndefined();
  });

  it("starts an alarm as soon as its lines are in, also when another bot's start holds the sweep", async () => {
    const h = harness();
    const at = new Date(2026, 7, 17, 8, 1).getTime();
    const [gap, starting] = [deferred<void>(), deferred<void>()];
    const order: string[] = [];
    h.options.letIn = () => gap.promise;
    h.options.startChatTurn = async (run) => void order.push(run.routineName);
    h.options.startTurn = async (_botId, _threadId, prompt) => {
      order.push(prompt);
      await starting.promise;
    };
    h.manager.create({ name: "waits", prompt: "waits", botId: "waits", schedule: { type: "once", at } });
    h.manager.create({ name: "holds", prompt: "holds", botId: "holds", runOn: "cloud", schedule: { type: "once", at: at + 1 } });
    h.setNow(at + 1);
    const sweep = h.manager.tick();
    await vi.waitFor(() => expect(order).toEqual(["holds"]));
    gap.resolve();
    await new Promise(setImmediate);
    expect(order).toEqual(["holds"]);
    expect(h.manager.lettingInto("waits")).toBe("bot-chat");
    starting.resolve();
    await sweep;
    await vi.waitFor(() => expect(order).toEqual(["holds", "waits"]));
    expect(h.manager.lettingInto("waits")).toBeUndefined();
  });

  it("starts nothing once stopped: what waits stays queued in the file and rings at the next start", async () => {
    const h = harness();
    const at = new Date(2026, 7, 17, 8, 1).getTime();
    const [gap, starting] = [deferred<void>(), deferred<void>()];
    const order: string[] = [];
    h.options.letIn = () => gap.promise;
    h.options.startChatTurn = async (run) => void order.push(run.routineName);
    h.options.startTurn = async (_botId, _threadId, prompt) => {
      order.push(prompt);
      await starting.promise;
    };
    for (const [offset, botId] of ["waits", "holds", "behind"].entries()) {
      h.manager.create({ name: botId, prompt: botId, botId, runOn: offset ? "cloud" : "maus", schedule: { type: "once", at: at + offset } });
    }
    h.setNow(at + 2);
    const sweep = h.manager.tick();
    await vi.waitFor(() => expect(order).toEqual(["holds"]));
    h.manager.stop();
    gap.resolve();
    await new Promise(setImmediate);
    starting.resolve();
    await sweep;
    await new Promise(setImmediate);
    expect(order).toEqual(["holds"]);
    const saved: Array<{ botId: string; status: string }> = JSON.parse(readFileSync(h.options.file!, "utf8")).runs;
    expect(saved.map((run) => `${run.botId} ${run.status}`).sort()).toEqual(["behind queued", "holds running", "waits queued"]);
    h.manager.start();
    await vi.waitFor(() => expect(order).toEqual(["holds", "waits", "behind"]));
    h.manager.stop();
  });

  it("dispatches the oldest queued run first", async () => {
    const h = harness();
    const order: string[] = [];
    const dispatch = (name: string) => {
      order.push(name);
      h.setBot("busy");
    };
    h.options.startChatTurn = async (run) => dispatch(run.routineName);
    h.options.startTurn = async (_botId, _threadId, prompt) => dispatch(prompt);
    h.setBot("busy");
    const first = h.manager.create({
      name: "First",
      prompt: "First",
      botId: "maus-1",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    });
    const second = h.manager.create({
      name: "Second",
      prompt: "Second",
      botId: "maus-1",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 2).getTime() },
    });
    h.setNow(first.nextRunAt!);
    await h.manager.tick();
    h.setNow(second.nextRunAt!);
    await h.manager.tick();

    h.setBot("ready");
    await h.manager.tick();
    expect(order).toEqual(["First"]);
  });

  it("leaves the next chat run to the server's settle tick", async () => {
    const h = harness();
    const order: string[] = [];
    h.options.startChatTurn = async (run) => {
      order.push(run.routineName);
      h.setBot("busy");
    };
    for (const [name, minute] of [["First", 1], ["Second", 2]] as const) {
      h.manager.create({
        name,
        prompt: name,
        botId: "maus-1",
        schedule: { type: "once", at: new Date(2026, 7, 17, 8, minute).getTime() },
      });
    }
    h.setNow(new Date(2026, 7, 17, 8, 2).getTime());
    await h.manager.tick();
    expect(order).toEqual(["First"]);

    h.setBot("ready");
    h.manager.handleRuntimeEvent({
      eventId: "done",
      provider: "fake",
      threadId: "bot-chat",
      createdAt: new Date().toISOString(),
      type: "turn.completed",
      ok: true,
    }, "maus-1");
    for (let i = 0; i < 12; i++) await Promise.resolve();
    expect(order).toEqual(["First"]);

    await h.manager.tick();
    expect(order).toEqual(["First", "Second"]);
  });

  it("folds chat-turn events matched by source thread and bot", async () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Room report",
      prompt: "Write the report",
      botId: "maus-room",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    }, {
      requestId: "request-room",
      messageId: "message-room",
      botId: "maus-room",
      threadId: "room-thread",
      action: "create",
      fingerprintVersion: 1,
      fingerprint: "4".repeat(64),
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();
    const base = { eventId: "event-1", provider: "fake", threadId: "room-thread", createdAt: new Date().toISOString() };

    // another member speaking in the same room is not this run
    expect(h.manager.handleRuntimeEvent({ ...base, type: "item.completed", itemType: "assistant_text", text: "Not mine." }, "maus-other")).toBeNull();
    h.manager.handleRuntimeEvent({ ...base, type: "item.completed", itemType: "assistant_text", text: "Report done." }, "maus-room");
    h.manager.handleRuntimeEvent({ ...base, type: "turn.completed", ok: true }, "maus-room");

    expect(h.manager.listRuns()[0]).toMatchObject({ status: "completed", output: "Report done." });
  });

  it("keeps cloud runs detached and posts the result", async () => {
    const h = harness();
    const routine = h.manager.create({
      name: "VM report",
      prompt: "Build on the VM",
      botId: "maus-cloud",
      runOn: "cloud",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();

    expect(h.taskActivations).toEqual([false]);
    expect(h.started).toEqual([{ botId: "maus-cloud", threadId: "thread-1", prompt: "Build on the VM" }]);
    const base = { eventId: "event-1", provider: "box", threadId: "thread-1", createdAt: new Date().toISOString() };
    h.manager.handleRuntimeEvent({ ...base, type: "item.completed", itemType: "assistant_text", text: "Built 3 pages." }, "maus-cloud");
    h.manager.handleRuntimeEvent({ ...base, type: "turn.completed", ok: true }, "maus-cloud");

    expect(routineRunCard(h.changed.at(-1))).toMatchObject({
      status: "completed",
      runOn: "cloud",
      executionThreadId: "thread-1",
      summary: "Built 3 pages.",
      instruction: "Build on the VM",
    });
  });

  it("marks a wake's card so the chat can leave it out", () => {
    const run = (wake?: true) => ({ id: "r", routineId: "x", routineName: "Wake", botId: "b", runOn: "maus", scheduledFor: 1, status: "completed", manual: false, createdAt: 1, ...(wake ? { wake } : {}) }) as Parameters<typeof routineRunCard>[0];
    expect(routineRunCard(run(true)).wake).toBe(true);
    expect(routineRunCard(run()).wake).toBeUndefined();
  });

  const firedIn = async (h: ReturnType<typeof harness>, threadId: string) => {
    const routine = h.manager.create({ name: "Wake", prompt: "Check it", botId: "maus-1", schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() } }, undefined, { threadId });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();
    h.manager.handleRuntimeEvent({ eventId: "done", provider: "fake", threadId, createdAt: new Date().toISOString(), type: "turn.completed", ok: true }, "maus-1");
    return h.manager.listRuns()[0]!;
  };

  it("flags the chat cards of earlier wakes once, then never loads a thread at boot again", async () => {
    const h = harness();
    const run = await firedIn(h, "bot-chat");
    const card = { id: "card-1", role: "bot", kind: "routine.run", at: 1, text: "", routineRun: { runId: run.id, routineId: run.routineId, routineName: "Wake", status: "completed" } } as Message;
    const patched: unknown[] = [];
    const chats = { routineRunRow: vi.fn(() => card), patchMessage: vi.fn((...args: unknown[]) => patched.push(args)) };

    h.manager.flagWakeCards(chats);
    expect(patched).toEqual([["bot-chat", "card-1", { routineRun: { ...card.routineRun, wake: true } }]]);

    const reloaded = new RoutineManager(h.options);
    reloaded.flagWakeCards(chats);
    h.manager.flagWakeCards(chats);
    expect(chats.routineRunRow).toHaveBeenCalledTimes(1);
  });

  it("stays eligible for the next boot when a patch fails", async () => {
    const h = harness();
    const run = await firedIn(h, "bot-chat");
    const card = { id: "card-1", role: "bot", kind: "routine.run", at: 1, text: "", routineRun: { runId: run.id, routineId: run.routineId, routineName: "Wake", status: "completed" } } as Message;
    const failing = { routineRunRow: () => card, patchMessage: () => { throw new Error("disk"); } };
    expect(() => h.manager.flagWakeCards(failing)).toThrow("disk");

    const reloaded = new RoutineManager(h.options);
    const patch = vi.fn();
    reloaded.flagWakeCards({ routineRunRow: () => card, patchMessage: patch });
    expect(patch).toHaveBeenCalledTimes(1);
  });

  it("falls back to the bot's chat when the source is deleted", async () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Orphan report",
      prompt: "Write the report",
      botId: "maus-1",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    }, {
      requestId: "request-orphan",
      messageId: "message-orphan",
      botId: "maus-1",
      threadId: "deleted-chat",
      action: "create",
      fingerprintVersion: 1,
      fingerprint: "5".repeat(64),
    });
    // the server finds the source gone and posts the card in the bot's 1:1
    h.options.onRunChanged = (run) => {
      h.changed.push(run);
      return { threadId: "bot-chat", messageId: "card-orphan" };
    };
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();

    expect(h.started).toEqual([{
      botId: "maus-1",
      threadId: "bot-chat",
      prompt: "[Routine] Orphan report fired at 08:01 Mon Aug 17: Write the report",
    }]);
    expect(h.manager.listRuns()[0]).toMatchObject({ sourceThreadId: "bot-chat", cardMessageId: "card-orphan" });
    h.manager.handleRuntimeEvent({ eventId: "done", provider: "fake", threadId: "bot-chat", createdAt: new Date().toISOString(), type: "turn.completed", ok: true }, "maus-1");
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "completed" });
  });

  it("holds a room run while another member's turn holds the room", async () => {
    const h = harness();
    let roomBusy = true;
    h.options.botState = (_botId, threadId) => (threadId === "room-thread" && roomBusy ? "busy" : "ready");
    const routine = h.manager.create({
      name: "Room report",
      prompt: "Write the report",
      botId: "maus-room",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    }, {
      requestId: "request-room-busy",
      messageId: "message-room-busy",
      botId: "maus-room",
      threadId: "room-thread",
      action: "create",
      fingerprintVersion: 1,
      fingerprint: "6".repeat(64),
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();
    expect(h.started).toEqual([]);
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "queued" });

    roomBusy = false;
    await h.manager.tick();
    expect(h.started).toMatchObject([{ botId: "maus-room", threadId: "room-thread" }]);
  });

  it("starts no clock on a run that failed before its turn", async () => {
    for (const dispatch of ["throws", "reports"] as const) {
      const h = harness();
      h.options.startChatTurn = async (_run, _line, onDispatchError) => {
        if (dispatch === "throws") throw new Error("provider unavailable");
        onDispatchError("provider unavailable");
      };
      const routine = h.manager.create({
        name: "Daily",
        prompt: "Check it",
        botId: "maus-1",
        schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
      });
      h.setNow(routine.nextRunAt!);
      await h.manager.tick();

      const run = h.manager.listRuns()[0]!;
      expect(run).toMatchObject({ status: "failed", error: "provider unavailable" });
      expect(run.startedAt).toBeUndefined();
      expect(routineRunCard(h.changed.at(-1)).startedAt).toBeUndefined();
    }
  });

  it.each(["throws", "reports"] as const)("retries a wake_me routine with backoff when its start %s instead of dropping it", async (dispatch) => {
    const h = harness();
    let failCount = 2;
    const attempts: number[] = [];
    h.options.startChatTurn = async (run, line, onDispatchError) => {
      attempts.push(h.options.now!());
      if (failCount > 0) {
        failCount--;
        if (dispatch === "throws") throw new Error("provider unavailable");
        onDispatchError("provider unavailable");
        return;
      }
      h.started.push({ botId: run.botId, threadId: run.sourceThreadId!, prompt: line });
    };
    const at = new Date(2026, 7, 17, 8, 1).getTime();
    const routine = h.manager.create({
      name: "Wake",
      prompt: "Check build progress",
      botId: "maus-1",
      schedule: { type: "once", at },
    }, undefined, { threadId: "bot-chat" });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();

    // First start failed: wake stays queued for retry (not failed, not dropped).
    expect(h.manager.listRoutines()).toEqual([]);
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "queued", wake: true });
    expect(h.manager.listRuns()[0]!.startedAt).toBeUndefined();
    expect(h.failed).toEqual([]);
    expect(attempts).toHaveLength(1);

    // Does not hot-loop before the 1-minute backoff expires.
    h.setNow(at + 59_000);
    await h.manager.tick();
    expect(attempts).toHaveLength(1);

    // Retries at 1 minute, fails a second time -> waits 2 minutes.
    h.setNow(at + 60_000);
    await h.manager.tick();
    expect(attempts).toHaveLength(2);
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "queued", wake: true });

    h.setNow(at + 60_000 + 119_000);
    await h.manager.tick();
    expect(attempts).toHaveLength(2);

    // Retries at +2 minutes and succeeds.
    h.setNow(at + 60_000 + 120_000);
    await h.manager.tick();
    expect(attempts).toHaveLength(3);
    expect(h.started).toHaveLength(1);
    expect(h.started[0]!.prompt).toContain("Check build progress");
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "running", wake: true });
  });

  it.each([
    "cancelled",
    "The alarm's chat no longer exists",
    "The alarm's room is no longer available",
  ])("does not retry a wake_me routine after permanent start error %s", async (message) => {
    const h = harness();
    h.options.startChatTurn = async (_run, _line, onDispatchError) => {
      onDispatchError(message);
    };
    const at = new Date(2026, 7, 17, 8, 1).getTime();
    h.manager.create({
      name: "Wake",
      prompt: "Check build progress",
      botId: "maus-1",
      schedule: { type: "once", at },
    }, undefined, { threadId: "bot-chat" });
    h.setNow(at);
    await h.manager.tick();

    expect(h.manager.listRuns()[0]).toMatchObject({ status: "failed", error: message, wake: true });
  });
});

// startChatTurn and the settle tick are private to index.ts, which these tests must not boot.
describe("routine server wiring", () => {
  const index = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "index.ts"), "utf8");
  const startChatTurn = index.slice(index.indexOf("startChatTurn: async"), index.indexOf("interruptTurn: interruptRoutineTurn"));
  const claimedRoomTurn = index.slice(index.indexOf("async function runClaimedGroupMemberTurn("), index.indexOf("const roomContext = ["));

  it("fires a room run without queueing it in the room, awaiting its turn, or replaying its card", () => {
    expect(index).toContain("botState: (botId, threadId) => routineBotState");
    expect(index).toContain("store.createTask(botId, title, activate, undefined, claim)");
    const busy = startChatTurn.indexOf("throw busyRejection(");
    expect(busy).toBeGreaterThan(-1);
    expect(busy).toBeLessThan(startChatTurn.indexOf("runGroupMemberTurn("));
    expect(startChatTurn).toContain("void runGroupMemberTurn(");
    expect(startChatTurn).not.toContain("await runGroupMemberTurn(");
    expect(startChatTurn).toContain("new Set([run.cardMessageId])");
    expect(claimedRoomTurn).toMatch(/contextWindow: modelContextWindow,\s+excludeIds,/);
  });

  it("ticks routines only after a drained room turn claims its bot", () => {
    expect(index).toContain("setTimeout(() => void routines?.tick(), 0);");
    expect(index).not.toMatch(/^\s*void routines\?\.tick\(\);\s*$/m);
  });
});
