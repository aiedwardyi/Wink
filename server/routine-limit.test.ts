import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { alias, orderedLogins, permitted, type Login, type Rotation } from "./limit-rotation.ts";
import { LimitWaits } from "./limit-wait.ts";
import { LimitWaitStore, type LimitWait, type UsageWaitView } from "./limit-wait-store.ts";
import { createRoutineLimits } from "./routine-limit.ts";
import { RoutineManager, type RoutineRun } from "./routines.ts";
import type { BotRecord } from "./store.ts";
import { deferred } from "./testing/fragile.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) removeTestData(dir);
});

const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise<void>((done) => setImmediate(done));
};

const slot = (id: string, email = `${id}@example.test`, engine: Login["engine"] = "claude", base = "claude"): Login => ({
  id,
  base,
  engine,
  generation: id === base ? 0 : 1,
  identity: createHash("sha256").update(email).digest("hex"),
  loginKey: `key-${id}`,
});

const capacity = (at: number, usedPercent = 10) => ({
  observedAt: new Date(at).toISOString(),
  windows: ["five_hour", "seven_day"].map((id) => ({ id, usedPercent, resetsAt: at + 3_600_000 })),
});

function harness(ids = ["claude", "claude-2", "claude-3"]) {
  const dir = createFixtureHome("routine-limit-unit-");
  dirs.push(dir);
  const waitsFile = join(dir, "limit-waits.json");
  const routinesFile = join(dir, "routines.json");
  const state = {
    now: 1_800_000_000_000,
    main: ids[0]!,
    busy: false,
    paneWakePaused: false,
    botDeleted: false,
    openThreadId: "open",
    tasks: new Set(["open", "source"]),
    groups: new Set<string>(),
    joined: new Set<string>(),
    requestRev: 0,
    taskSeq: 0,
  };
  const slots = ids.map((id) => slot(id));
  const unpaid = new Set<string>();
  const commits: string[] = [];
  const failedRuns: RoutineRun[] = [];
  const changedRuns: RoutineRun[] = [];
  const waitViews: Array<{ id: string; view?: UsageWaitView }> = [];
  const started: Array<{ botId: string; threadId: string; prompt: string; limitWaitId?: string; excludeMessageIds?: string[]; automationSource?: string; rootStart?: { kind: string; fireKey?: string }; onDispatchError?: () => void }> = [];
  const interrupted: Array<{ botId: string; threadId: string; turnId?: string }> = [];
  let startResult: () => Promise<{ cancelled?: boolean } | void> = async () => {};
  let usageGate: ReturnType<typeof deferred<{ report: ReturnType<typeof capacity>; retryAt: number }>> | null = null;
  let nextUsagePercent = 10;

  const bot = (): BotRecord | undefined => state.botDeleted ? undefined : ({
    id: "bot",
    name: "Bot",
    threadId: state.openThreadId,
    color: "white",
    createdAt: 1,
    computer: "off",
    paneWakePaused: state.paneWakePaused,
    resumeCursors: {},
    modelSelection: { instanceId: "claude", model: "opus", mode: "pinned" },
  } as BotRecord);

  const login = (id: string, refused?: boolean) => slots.find((s) => s.id === id && (refused || !unpaid.has(id)));
  const rotation: Rotation = {
    snapshot: (refused) => orderedLogins(structuredClone(slots.filter((s) => login(s.id, s.id === refused))), { claude: ids }),
    login,
    allowed: (s) => permitted(dir, s),
    eligible: () => true,
    stored: () => capacity(state.now, 10),
    verify: async () => true,
    main: () => state.main,
    current: (row, mainId = row.selection.instanceId) => state.main === mainId && row.botId === "bot",
    control: (row, target) => `${state.requestRev}:${row.threadId}:${target.id}`,
    commit: async (id, guard) => {
      if (!guard()) throw new Error("stale");
      commits.push(id);
      state.main = id;
    },
    label: (s) => s.id,
  };

  let waits!: LimitWaits;
  let routines!: RoutineManager;
  let limits!: ReturnType<typeof createRoutineLimits>;

  const open = () => {
    limits = createRoutineLimits({
      bot,
      hasTask: (botId, threadId) => botId === "bot" && state.tasks.has(threadId),
      isGroupThread: (threadId) => state.groups.has(threadId),
      isJoinedRoom: (threadId) => state.joined.has(threadId),
      controlKey: (_b, instanceId, independent, threadId) => independent ? `${state.requestRev}:${threadId}` : `${state.requestRev}:${threadId}:${instanceId ?? state.main}`,
      busy: () => state.busy,
      limitWaits: () => waits,
      routines: () => routines,
      startTurn: async (botId, prompt, opts) => {
        started.push({ botId, prompt, ...opts });
        return await startResult();
      },
      now: () => state.now,
    });
    waits = new LimitWaits({
      store: new LimitWaitStore(waitsFile),
      now: () => state.now,
      deviceId: () => "pc-1",
      rotation,
      current: (botId, instanceId, scope) => limits.current(botId, instanceId, scope),
      usage: async () => {
        if (usageGate) {
          const gate = usageGate;
          usageGate = null;
          return await gate.promise;
        }
        return { report: capacity(state.now, nextUsagePercent), retryAt: state.now + 30_000 };
      },
      dispatch: (row, prompt) => limits.dispatch(row, prompt),
      changed: (row, view) => waitViews.push({ id: row.id, view }),
      released: (row) => limits.released(row),
    });
    routines = new RoutineManager({
      file: routinesFile,
      now: () => state.now,
      botState: (botId) => {
        if (!bot() || botId !== "bot") return "missing";
        return state.busy || limits.holdingBot(botId) ? "busy" : "ready";
      },
      createTask: () => {
        const threadId = `detached-${++state.taskSeq}`;
        state.tasks.add(threadId);
        return { threadId };
      },
      startTurn: async (botId, threadId, prompt, _runOn, triggerSource) => {
        started.push({ botId, threadId, prompt, automationSource: triggerSource });
      },
      startChatTurn: async (run, line) => {
        started.push({ botId: run.botId, threadId: run.sourceThreadId!, prompt: line, automationSource: run.triggerSource });
      },
      interruptTurn: async (botId, threadId, _runOn, turnId) => {
        interrupted.push({ botId, threadId, turnId });
      },
      onRunChanged: (run) => {
        changedRuns.push(run);
        return run.triggerSource === "webhook" ? null : { threadId: run.sourceThreadId ?? "open", messageId: `card-${run.id}` };
      },
      onRunFailed: (run) => failedRuns.push(run),
      isRunHeld: (id) => waits.holdingRun(id),
      onRunCancelled: (run) => limits.cancel(run),
    });
  };
  open();

  const startRoutine = async (prompt = "check status", durationMinutes = 5, threadId = "open") => {
    const routine = routines.create(
      { name: "Check", prompt, botId: "bot", enabled: false, durationMinutes, schedule: { type: "once", at: state.now + 60_000 } },
      { requestId: `req-${Math.random()}`, messageId: "m-1", botId: "bot", threadId, action: "create", fingerprintVersion: 1, fingerprint: "a".repeat(64) },
    );
    const run = routines.runNow(routine.id)!;
    await routines.tick();
    return { routine, run: routines.getRun(run.id)! };
  };

  const trackAndLimit = (run: RoutineRun, turnId: string, opts: { waitId?: string; refused?: boolean } = {}) => {
    const threadId = run.threadId ?? run.sourceThreadId!;
    const current = login(state.main, opts.refused)!;
    const selection = { instanceId: current.id, model: "opus", mode: "pinned" as const };
    state.busy = true;
    waits.track("bot", threadId, selection, opts.waitId, { unattended: true, routineRunId: run.id, automationSource: run.triggerSource ?? "schedule" }, { loginKey: current.loginKey, generation: current.generation, effectiveModel: "opus" });
    routines.handleRuntimeEvent({ eventId: `${turnId}-s`, type: "turn.started", provider: "claudeAgent", threadId, turnId, createdAt: new Date(state.now).toISOString() }, "bot");
    waits.bind(threadId, turnId);
    const errorEvent = { eventId: `${turnId}-e`, type: "runtime.error", provider: "claudeAgent", threadId, turnId, message: "hit limit", createdAt: new Date(state.now).toISOString() } as const;
    routines.handleRuntimeEvent(errorEvent, "bot");
    if (opts.refused) unpaid.add(current.id);
    waits.failed(threadId, turnId, { resetsAt: opts.refused ? null : state.now + 3_600_000, refused: opts.refused }, "err-1", ["five_hour", "seven_day"], current.loginKey, "opus");
    waits.settled(threadId, turnId, false, false);
    state.busy = false;
    return limits.onTurnCompleted({ eventId: `${turnId}-c`, type: "turn.completed", provider: "claudeAgent", threadId, turnId, ok: false, createdAt: new Date(state.now).toISOString() }, "bot", undefined, true);
  };

  return {
    dir, waitsFile, routinesFile, state, slots, unpaid, commits, failedRuns, changedRuns, waitViews, started, interrupted,
    waits: () => waits,
    routines: () => routines,
    limits: () => limits,
    setStartResult: (fn: typeof startResult) => { startResult = fn; },
    pauseNextUsage: () => (usageGate = deferred()),
    setNextUsagePercent: (pct: number) => { nextUsagePercent = pct; },
    reboot: () => { open(); waits.reconcile(); },
    startRoutine,
    trackAndLimit,
    alias,
  };
}

it.each(["cancel", "delete", "delete-bot", "timeout"] as const)("stops mid-scan on %s before switching Main or dispatching", async (action) => {
  const h = harness();
  const { routine, run } = await h.startRoutine("scan work", 1);
  const gate = h.pauseNextUsage();
  const outcome = h.trackAndLimit(run, "t1");
  expect(outcome.held).toBe(true);
  expect(outcome.run).toBeNull();
  expect(h.routines().getRun(run.id)?.status).toBe("running");
  await flush();

  if (action === "cancel") await h.routines().cancelRun(run.id);
  else if (action === "delete") expect(h.routines().remove(routine.id)).toBe(true);
  else if (action === "delete-bot") h.routines().disableForBot("bot");
  else h.state.now += 60_000;

  gate.resolve({ report: capacity(h.state.now, 5), retryAt: h.state.now + 30_000 });
  await flush();

  expect(h.state.main).toBe("claude");
  expect(h.commits).toEqual([]);
  expect(h.started).toHaveLength(1);
  expect(h.routines().getRun(run.id)?.status).toBe("cancelled");
  expect(h.failedRuns).toHaveLength(0);
  expect(h.waits().store.all()).toEqual([]);
});

it("does not switch Main or fail to settle when a 1:1 chat wait coexists on the same bot", async () => {
  const h = harness(["claude", "claude-2"]);
  const chatSelection = { instanceId: "claude", model: "opus", mode: "pinned" as const };
  h.waits().track("bot", "open", chatSelection, undefined, {}, { loginKey: "key-claude", generation: 0, effectiveModel: "opus" });
  h.waits().bind("open", "chat-t1");
  h.setNextUsagePercent(100);
  h.waits().failed("open", "chat-t1", { resetsAt: h.state.now + 3_600_000 }, "chat-err", ["five_hour", "seven_day"], "key-claude", "opus");
  h.waits().settled("open", "chat-t1", false, false);
  await flush();
  expect(h.waits().store.all().map((r) => r.state)).toEqual(["waiting"]);
  const chatWaitId = h.waits().store.all()[0]!.id;

  const { run } = await h.startRoutine("routine beside chat wait");
  const outcome = h.trackAndLimit(run, "r-t1");
  expect(outcome.held).toBe(true);
  await flush();

  expect(h.routines().getRun(run.id)?.status).toBe("failed");
  expect(h.failedRuns).toHaveLength(1);
  expect(h.waits().store.all().map((r) => [r.id, r.state])).toEqual([[chatWaitId, "waiting"]]);
});

it("does not cancel a coexisting 1:1 chat wait when cancelling a routine mid-move", async () => {
  const h = harness(["claude", "claude-2"]);
  const chatSelection = { instanceId: "claude", model: "opus", mode: "pinned" as const };
  h.setNextUsagePercent(100);
  h.waits().track("bot", "open", chatSelection, undefined, {}, { loginKey: "key-claude", generation: 0, effectiveModel: "opus" });
  h.waits().bind("open", "chat-t1");
  h.waits().failed("open", "chat-t1", { resetsAt: h.state.now + 3_600_000 }, "chat-err", ["five_hour", "seven_day"], "key-claude", "opus");
  h.waits().settled("open", "chat-t1", false, false);
  await flush();
  const chatWaitId = h.waits().store.all()[0]!.id;

  h.setNextUsagePercent(10);
  const { run } = await h.startRoutine("routine cancel", 5, "source");
  const gate = h.pauseNextUsage();
  h.trackAndLimit(run, "r-t1");
  await flush();
  await h.routines().cancelRun(run.id);
  gate.resolve({ report: capacity(h.state.now, 10), retryAt: h.state.now + 30_000 });
  await flush();

  expect(h.routines().getRun(run.id)?.status).toBe("cancelled");
  expect(h.waits().store.all().map((r) => r.id)).toEqual([chatWaitId]);
});

it("keeps a guest wake with its audience when the next account takes over", async () => {
  const h = harness(["claude", "claude-2"]);
  const routines = h.routines();
  const audience = { forGuests: true, answersGuest: true };
  const routine = routines.create(
    { name: "Answer", prompt: "answer the guest", botId: "bot", enabled: false, schedule: { type: "once", at: h.state.now + 60_000 } },
    undefined, { threadId: "open", ...audience },
  );
  const run = routines.runNow(routine.id)!;
  await routines.tick();
  expect(run).toMatchObject(audience);
  expect(h.trackAndLimit(run, "wake").held).toBe(true);
  await flush();
  expect(h.state.main).toBe("claude-2");
  expect(h.started[1]).toMatchObject(audience);
});

it("keeps a routine open across multiple hops and fails once on a non-limit error", async () => {
  const h = harness(["claude", "claude-2", "claude-3"]);
  const { run } = await h.startRoutine("multi hop");
  expect(h.trackAndLimit(run, "t1").held).toBe(true);
  await flush();
  expect(h.started).toHaveLength(2);
  expect(h.started[1]!.excludeMessageIds).toEqual([`card-${run.id}`]);
  expect(h.started[1]!.rootStart).toEqual({ kind: "scheduled", fireKey: run.id });
  expect(h.state.main).toBe("claude-2");
  const waitId = h.started[1]!.limitWaitId!;

  // Second try also hits a limit; wait stays open and moves to claude-3.
  expect(h.trackAndLimit(run, "t2", { waitId }).held).toBe(true);
  await flush();
  expect(h.started).toHaveLength(3);
  expect(h.state.main).toBe("claude-3");
  expect(h.failedRuns).toHaveLength(0);

  // Third try fails with a server error (not a limit).
  h.waits().track("bot", "open", { instanceId: "claude-3", model: "opus", mode: "pinned" }, waitId, { unattended: true, routineRunId: run.id, automationSource: "manual" }, { loginKey: "key-claude-3", generation: 1, effectiveModel: "opus" });
  h.routines().handleRuntimeEvent({ eventId: "t3-s", type: "turn.started", provider: "claudeAgent", threadId: "open", turnId: "t3", createdAt: new Date(h.state.now).toISOString() }, "bot");
  h.waits().bind("open", "t3");
  h.waits().settled("open", "t3", false, false);
  const final = h.limits().onTurnCompleted({ eventId: "t3-c", type: "turn.completed", provider: "claudeAgent", threadId: "open", turnId: "t3", ok: false, stopReason: "API 500", createdAt: new Date(h.state.now).toISOString() }, "bot", undefined, true);
  expect(final.held).toBe(false);
  expect(final.run?.status).toBe("failed");
  expect(final.run?.error).toBe("API 500");
  expect(h.failedRuns).toHaveLength(1);
  expect(h.waits().store.all()).toEqual([]);
});

it.each(["cancelled", "rejected", "dispatch-error"] as const)("fails a held routine cleanly when continuation start returns %s", async (mode) => {
  const h = harness(["claude", "claude-2"]);
  const { run } = await h.startRoutine("abort start");
  h.setStartResult(async () => {
    if (mode === "cancelled") return { cancelled: true };
    if (mode === "rejected") throw new Error("boom");
    h.started.at(-1)!.onDispatchError?.();
  });
  h.trackAndLimit(run, "t1");
  await flush();
  expect(h.routines().getRun(run.id)?.status).toBe("failed");
  expect(h.failedRuns).toHaveLength(1);
  expect(h.waits().store.all()).toEqual([]);
});

it("keeps a held routine alive when canDispatch triggers a re-scan and an earlier dispatch exits", async () => {
  const h = harness(["claude", "claude-2", "claude-3"]);
  const { run } = await h.startRoutine("rescan");
  let first = true;
  let rescanGate: ReturnType<typeof deferred<{ report: ReturnType<typeof capacity>; retryAt: number }>> | undefined;
  let firstClaim: LimitWait | undefined;
  h.setStartResult(async () => {
    if (!first) return;
    first = false;
    firstClaim = h.waits().store.all()[0]!;
    rescanGate = h.pauseNextUsage();
    h.state.main = "claude-3";
    expect(h.waits().canDispatch(firstClaim.id, firstClaim.selection, firstClaim)).toBe(false);
    h.limits().dispatchEnded(firstClaim);
  });
  h.trackAndLimit(run, "t1");
  await flush();
  expect(h.routines().getRun(run.id)?.status).toBe("running");
  expect(h.failedRuns).toHaveLength(0);

  rescanGate!.resolve({ report: capacity(h.state.now, 5), retryAt: h.state.now + 30_000 });
  await flush();
  expect(h.started).toHaveLength(3);
  expect(h.state.main).toBe("claude-3");
  // A late cleanup for the superseded claim must not clear the active attempt.
  h.limits().dispatchEnded(firstClaim!);
  expect(h.routines().getRun(run.id)?.status).toBe("running");
});

it("holds a queued second routine until the first routine finishes its move", async () => {
  const h = harness(["claude", "claude-2"]);
  const { run: first } = await h.startRoutine("first");
  const secondRoutine = h.routines().create(
    { name: "Second", prompt: "second", botId: "bot", schedule: { type: "once", at: h.state.now + 60_000 } },
    { requestId: "req-2", messageId: "m-2", botId: "bot", threadId: "open", action: "create", fingerprintVersion: 1, fingerprint: "b".repeat(64) },
  );
  const second = h.routines().runNow(secondRoutine.id)!;
  const gate = h.pauseNextUsage();
  h.trackAndLimit(first, "t1");
  await h.routines().tick();
  expect(h.routines().getRun(second.id)?.status).toBe("queued");
  expect(h.started).toHaveLength(1);

  gate.resolve({ report: capacity(h.state.now, 100), retryAt: h.state.now + 30_000 });
  await flush();
  expect(h.routines().getRun(first.id)?.status).toBe("failed");
  expect(h.routines().getRun(second.id)?.status).toBe("running");
  expect(h.started).toHaveLength(2);
});

it("does not rotate a routine whose definition was deleted during its first attempt", async () => {
  const h = harness(["claude", "claude-2"]);
  const { routine, run } = await h.startRoutine("delete during first try");
  expect(h.routines().remove(routine.id)).toBe(true);
  // Deleting while not yet held leaves the running attempt untouched until it settles.
  expect(h.routines().getRun(run.id)?.status).toBe("running");
  const outcome = h.trackAndLimit(run, "t1");
  expect(outcome.held).toBe(false);
  expect(outcome.run?.status).toBe("failed");
  await flush();
  expect(h.started).toHaveLength(1);
  expect(h.state.main).toBe("claude");
});

it("never emits a waiting usageWait view for routines until an account starts, and cleans up after restart", async () => {
  const h = harness(["claude", "claude-2"]);
  const { run } = await h.startRoutine("quiet wait");
  const gate = h.pauseNextUsage();
  h.trackAndLimit(run, "t1");
  await flush();
  expect(h.waitViews.every((entry) => entry.view === undefined)).toBe(true);
  expect(existsSync(h.waitsFile)).toBe(true);
  expect(JSON.parse(readFileSync(h.waitsFile, "utf8")).rows).toHaveLength(1);

  // Reboot mid-move: run fails as restarted and the dispatching row is dropped without re-dispatching.
  h.reboot();
  await flush();
  gate.resolve({ report: capacity(h.state.now, 5), retryAt: h.state.now + 30_000 });
  await flush();
  expect(h.routines().getRun(run.id)?.status).toBe("failed");
  expect(h.waits().store.all()).toEqual([]);
  expect(h.started).toHaveLength(1);
});

it("rejects group and joined-room threads in canTrack", async () => {
  const h = harness(["claude", "claude-2"]);
  h.state.groups.add("grp-1");
  h.state.joined.add("join-1");
  h.state.tasks.add("join-1");
  const { run: groupRun } = await h.startRoutine("grp", 5, "grp-1");
  const { run: joinedRun } = await h.startRoutine("join", 5, "join-1");
  expect(h.limits().canTrack(groupRun.id, "grp-1")).toBe(false);
  expect(h.limits().canTrack(joinedRun.id, "join-1")).toBe(false);
});

it("does not wait when a routine starts on a reserved sign-in and writes no waits row", async () => {
  const h = harness(["claude", "claude-2"]);
  writeFileSync(join(h.dir, "reserved-logins.json"), JSON.stringify(["claude:claude@example.test"]));
  const { run } = await h.startRoutine("reserved");
  const outcome = h.trackAndLimit(run, "t1");
  expect(outcome.held).toBe(false);
  expect(outcome.run?.status).toBe("failed");
  expect(h.waits().store.all()).toEqual([]);
  expect(existsSync(h.waitsFile)).toBe(false);
});
