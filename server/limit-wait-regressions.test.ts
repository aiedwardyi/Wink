import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";

import { isVoiceLine } from "../shared/live-call.ts";
import { writeFileAtomic } from "./atomic.ts";
import { STATIC_CLAUDE_MODELS } from "./drivers/claude.ts";
import { claudeRateLimitWindows, codexRateLimitWindows } from "./drivers/rate-limits.ts";
import { KeepGoing, KEEP_GOING_INTERVAL_MS } from "./keep-going.ts";
import { LimitWaits, modelWeek } from "./limit-wait.ts";
import { LimitWaitStore, type LimitWait } from "./limit-wait-store.ts";
import { PaneWakeScheduler, PANE_WAKE_DEBOUNCE_MS } from "./pane-wake.ts";
import { liveRateLimits, type RateLimitsReport } from "./rate-limits-store.ts";
import { beforeBroadcast } from "./testing/source-slice.ts";
import type { JsonObject } from "./schema.ts";
import { createUsageRefresh } from "./usage-refresh.ts";

const dirs: string[] = [];
const MINUTE = 60_000;
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function harness(options: Partial<ConstructorParameters<typeof LimitWaits>[0]> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "limit-wait-regressions-")); dirs.push(dir);
  const state = { now: Date.parse("2026-10-28T00:00:00Z") };
  const selection = { instanceId: "claude", model: "opus", effort: "max" as const };
  const report = () => ({ observedAt: new Date(state.now).toISOString(), windows: [
    { id: "five_hour", usedPercent: 0, resetsAt: null }, { id: "seven_day", usedPercent: 20, resetsAt: null },
  ] });
  const usage = vi.fn<ConstructorParameters<typeof LimitWaits>[0]["usage"]>(async () => ({ report: report(), retryAt: state.now + 30_000 }));
  const dispatch = vi.fn(async (_row: LimitWait) => {});
  const changed = vi.fn();
  const released = vi.fn();
  const waits = new LimitWaits({ file: join(dir, "limit-waits.json"), now: () => state.now, deviceId: () => "pc-a",
    current: () => ({ threadId: "chat", controlKey: "request", busy: false }), usage, dispatch, changed, released, ...options });
  function arm(reset: number | null = state.now + 60 * MINUTE, model = selection.model) {
    waits.track("bot", "chat", { ...selection, model }); waits.bind("chat", "turn");
    waits.failed("chat", "turn", { resetsAt: reset }, "message", ["five_hour", "seven_day"]);
    waits.settled("chat", "turn", false);
    return waits.store.all()[0]!;
  }
  async function resume() {
    state.now = waits.store.all()[0]!.nextCheckAt;
    await waits.tick();
    waits.track("bot", "chat", selection, waits.store.all()[0]!.id); waits.bind("chat", "resume");
  }
  return { dir, state, selection, report, usage, dispatch, changed, released, waits, arm, resume };
}

it.each(["linux", "darwin"] as const)("H2: only promises a Claude resume when the %s usage read can run", async (platform) => {
  vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
  const environment = platform === "linux" ? { CLAUDE_CODE_OAUTH_TOKEN: "fake-token" } : {};
  const claude = vi.fn(async () => [{ id: "five_hour", usedPercent: 0, resetsAt: null }, { id: "seven_day", usedPercent: 20, resetsAt: null }]);
  const h = harness({ canRead: () => platform !== "darwin" || Boolean(environment.CLAUDE_CODE_OAUTH_TOKEN) });
  const refresh = createUsageRefresh({ platform, claude, now: () => h.state.now });
  h.usage.mockImplementation(() => refresh("claudeAgent", { instanceId: "claude", environment }));
  const row = h.arm();
  expect(h.waits.view(row).state).toBe(platform === "darwin" ? "manual" : "waiting");
  h.state.now = row.nextCheckAt;
  await h.waits.tick();
  expect(h.dispatch).toHaveBeenCalledTimes(platform === "darwin" ? 0 : 1);
  expect(claude).toHaveBeenCalledTimes(platform === "darwin" ? 0 : 1);
});

it("H2: moves an existing wait to manual if its usage reader becomes unavailable", async () => {
  let readable = true;
  const h = harness({ canRead: () => readable }); const row = h.arm();
  readable = false;
  h.waits.reconcile();
  expect(h.waits.view(h.waits.store.get(row.id)!).state).toBe("manual");
  expect(h.waits.held("bot")).toBe(false);
  h.state.now = row.nextCheckAt; await h.waits.tick();
  expect(h.usage).not.toHaveBeenCalled();
});

it("M1: clears the manual instruction after a successful continuation", async () => {
  const h = harness(); h.arm(); await h.resume();
  expect(h.changed).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ state: "dispatching" }));
  h.waits.settled("chat", "resume", true);
  expect(h.waits.store.all()).toHaveLength(0);
  expect(h.changed.mock.calls.at(-1)![1].state).not.toBe("manual");
});

it("M2: marks a weekly-bound reset at creation", () => {
  const h = harness();
  const row = h.arm(h.state.now + 3 * 24 * 60 * MINUTE);
  expect(h.waits.view(row).weekly).toBe(true);
});

it("M3: a manual wait releases Keep Going and retained worker reports", async () => {
  vi.useFakeTimers();
  const h = harness(); h.arm(); await h.resume();
  h.waits.settled("chat", "resume", false);
  expect(h.waits.store.all()[0]!.state).toBe("manual");
  expect(h.waits.held("bot")).toBe(false);
  const kg = new KeepGoing({ file: join(h.dir, "keep-going.json"), now: () => h.state.now, deviceId: () => "pc-a", botThreadId: () => "chat", busy: () => false,
    queuedSends: () => false, wakesPaused: () => h.waits.held("bot"), packet: () => null, usage: async () => h.report(), livePanes: async () => 0,
    dispatch: vi.fn(), paused: vi.fn(), waiting: vi.fn(), changed: vi.fn(), log: vi.fn() });
  kg.enable("bot", "chat", null); h.state.now += KEEP_GOING_INTERVAL_MS;
  expect(await kg.check("bot")).not.toEqual({ skipped: "wakes-paused" });
  const wake = vi.fn();
  const panes = new PaneWakeScheduler({ enabled: () => true, busy: () => h.waits.held("bot"), hasNotes: () => true, wake });
  panes.noteArrived("bot", "chat"); await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
  expect(wake).toHaveBeenCalledTimes(1); panes.forgetBot("bot");
});

it("M4: cancels a claim when the resolved selection changes at the provider boundary", async () => {
  const h = harness(); const row = h.arm();
  h.dispatch.mockImplementationOnce(async () => {
    expect(h.waits.canDispatch(row.id, { ...h.selection, instanceId: "codex" })).toBe(false);
  });
  h.state.now = row.nextCheckAt; await h.waits.tick();
  expect(h.waits.store.get(row.id)).toBeUndefined();
  expect(h.waits.held("bot")).toBe(false);
});

it.each(["legacy", "unknown", "during read", "before send"])("requires manual continuation when the login is unverifiable (%s)", async stage => {
  let login: string | null = stage === "unknown" ? null : "original";
  const h = harness({ loginKey: () => login });
  h.waits.track("bot", "chat", h.selection);
  h.waits.bind("chat", "turn");
  h.waits.failed("chat", "turn", { resetsAt: h.state.now }, "message", ["five_hour", "seven_day"], stage === "legacy" ? undefined : "original");
  h.waits.settled("chat", "turn", false);
  const row = h.waits.store.all()[0]!;
  h.usage.mockImplementationOnce(async () => {
    if (stage === "during read") login = "replacement";
    return { report: h.report(), retryAt: 0 };
  });
  let sent = false;
  h.dispatch.mockImplementationOnce(async () => {
    login = "replacement";
    sent = h.waits.canDispatch(row.id, h.selection);
  });
  h.state.now = row.nextCheckAt;
  await h.waits.tick();
  expect(sent).toBe(false);
  expect(h.dispatch).toHaveBeenCalledTimes(stage === "before send" ? 1 : 0);
  expect(h.waits.store.get(row.id)?.state).toBe("manual");
});

it.each(["pinned", "no destination", "stop", "new instruction", "switch", "other device"])("protects a Claude handoff against %s", async stage => {
  const selection = { instanceId: "codex", model: "gpt", mode: "automatic" as const };
  let controlKey = "request";
  let device = "pc-a";
  const activate = vi.fn(() => { controlKey = "switched"; });
  const handoff = vi.fn(() => stage === "no destination" ? undefined : { selection, controlKey: "switched", loginKey: "original", activate });
  const h = harness({ handoff, current: () => ({ threadId: "chat", controlKey, busy: false }), deviceId: () => device,
    loginKey: id => id === "codex" ? "original" : undefined });
  h.waits.track("bot", "chat", { ...h.selection, mode: stage === "pinned" ? "pinned" : "automatic" });
  h.waits.bind("chat", "turn");
  h.waits.failed("chat", "turn", { resetsAt: h.state.now + MINUTE }, "message", ["five_hour", "seven_day"]);
  if (stage === "other device") device = "pc-b";
  h.waits.settled("chat", "turn", false, stage === "stop");
  if (stage === "new instruction") h.waits.cancel("bot");
  if (stage === "switch") controlKey = "explicit choice";
  await Promise.resolve();
  expect(h.dispatch).not.toHaveBeenCalled();
  expect(activate).toHaveBeenCalledTimes(stage === "new instruction" || stage === "switch" ? 1 : 0);
  expect(h.waits.held("bot")).toBe(stage === "pinned" || stage === "no destination");
});

it.each(["omitted", "malformed", "previously confirmed"])("keeps waiting when the other Codex window is %s", async stage => {
  const h = harness();
  const primary = { usedPercent: 1, windowDurationMins: 10080, resetsAt: h.state.now / 1000 + 604800 };
  const rateLimits: JsonObject = { primary };
  if (stage !== "omitted") rateLimits.secondary = stage === "malformed" ? {} : null;
  const refresh = createUsageRefresh({ now: () => h.state.now, rpc: async () => ({ rateLimits }) });
  h.usage.mockImplementation(() => refresh("codex", { instanceId: "codex", fresh: true }));
  h.waits.track("bot", "chat", { instanceId: "codex", model: "gpt" });
  h.waits.bind("chat", "turn");
  h.waits.failed("chat", "turn", { resetsAt: h.state.now }, "message", stage === "previously confirmed" ? ["five_hour", "seven_day"] : ["seven_day"]);
  h.waits.settled("chat", "turn", false);
  h.state.now = h.waits.store.all()[0]!.nextCheckAt;
  await h.waits.tick();
  expect(h.dispatch).not.toHaveBeenCalled();
  expect(h.waits.held("bot")).toBe(true);
});

it("L4: Cancel re-arms a worker-report burst that found the wait held", async () => {
  vi.useFakeTimers();
  const h = harness(); const row = h.arm(); const wake = vi.fn();
  const panes = new PaneWakeScheduler({ enabled: () => true, busy: () => h.waits.held("bot"), hasNotes: () => true, wake });
  h.released.mockImplementation((released: LimitWait) => panes.noteArrived(released.botId, released.threadId));
  panes.noteArrived("bot", "chat"); await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
  expect(wake).not.toHaveBeenCalled(); h.waits.cancel("bot", row.id);
  await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
  expect(wake).toHaveBeenCalledTimes(1); panes.forgetBot("bot");
});

it("L5: retains a known reset after an inconclusive post-wake read and retries at retryAt", async () => {
  const h = harness(); const row = h.arm(); h.state.now = row.nextCheckAt;
  h.usage.mockRejectedValueOnce(new Error("offline")); await h.waits.tick();
  expect(h.waits.store.get(row.id)).toMatchObject({ resetsAt: row.resetsAt, nextCheckAt: h.state.now + 30_000, probe: 0 });
  h.state.now += 30_000; await h.waits.tick();
  expect(h.dispatch).toHaveBeenCalledTimes(1);
});

it("resumes on a reading from after the reset that an open Usage view took before the check", async () => {
  const h = harness(); const row = h.arm(); h.state.now = row.nextCheckAt;
  h.usage.mockResolvedValueOnce({ report: { ...h.report(), observedAt: new Date(row.resetsAt! + 1_000).toISOString() }, retryAt: h.state.now + 30_000 });
  await h.waits.tick();
  expect(h.dispatch).toHaveBeenCalledTimes(1);
});

// Importing index.ts boots the server; run only the wait's usage callback, the live-event store and the Usage route's store.
function wiring(driverKind: string, rateLimitsByInstance: Map<string, RateLimitsReport>, refreshUsage: (...args: any[]) => Promise<any>, dir: string) {
  const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const usage = source.split("const limitWaits = new LimitWaits({")[1]!.split("\n  usage: ")[1]!.split("\n  dispatch: (row, prompt)")[0]!.replace(/,\s*$/, "");
  const liveAt = source.indexOf('if (event.type === "account.rate-limits.updated" && event.providerInstanceId)');
  const live = source.slice(liveAt, source.indexOf("\n  }\n", liveAt) + 4);
  const routeAt = source.indexOf("const previous = rateLimitsByInstance.get(instanceId);", source.indexOf("/^\\/api\\/usage\\/(refresh|check)"));
  const route = source.slice(routeAt, source.indexOf("const newest = rateLimitsByInstance.get(instanceId);", routeAt));
  const scope = { registry: { get: () => ({ driverKind }) }, instanceConfigs: () => ({ claude: { config: {}, environment: { CLAUDE_CONFIG_DIR: dir } } }), cfg: {}, accounts: { snapshot: [] },
    refreshUsage, z, liveRateLimits, rateLimitsByInstance, scheduleSaveRateLimits: () => {}, DATA_DIR: dir, usageBoard: { recordReport: () => {}, touch: () => {}, login: () => {} } };
  const compile = (javascript: string, ...names: string[]) => new Function(...Object.keys(scope), ...names, javascript).bind(null, ...Object.values(scope));
  return {
    usage: compile(`return (${usage})(row);`, "row") as ConstructorParameters<typeof LimitWaits>[0]["usage"],
    live: compile(live, "event") as (event: object) => void,
    view: compile(`return (async () => { ${route} return result; })();`, "instanceId", "instance", "config", "m", "url") as (...route: unknown[]) => Promise<{ report?: RateLimitsReport }>,
  };
}

function weeklyCodex(h: ReturnType<typeof harness>) {
  const reset = h.state.now + 60 * MINUTE;
  const weekReset = reset + 24 * 60 * MINUTE;
  const state = { weekly: 99, hold: undefined as Promise<void> | undefined };
  const snapshot = () => ({
    primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: (reset + 300 * MINUTE) / 1_000 },
    secondary: { usedPercent: state.weekly, windowDurationMins: 10_080, resetsAt: weekReset / 1_000 },
  });
  const rpc = vi.fn(async () => { const rateLimits = snapshot(); await state.hold; return { rateLimits }; });
  const refreshUsage = createUsageRefresh({ now: () => h.state.now, rpc });
  const limits = new Map<string, RateLimitsReport>();
  const wired = wiring("codex", limits, refreshUsage, h.dir);
  h.usage.mockImplementation(wired.usage);
  const view = () => wired.view("claude", { driverKind: "codex" }, { config: {} }, ["", "refresh", "claude"], new URL("http://localhost/api/usage/refresh/claude"));
  const live = () => wired.live({ type: "account.rate-limits.updated", providerInstanceId: "claude", createdAt: new Date(h.state.now).toISOString(), windows: codexRateLimitWindows(snapshot()) });
  return { reset, weekReset, state, rpc, limits, view, live };
}

it.each([["after", 20_000], ["in the same millisecond as", 10_000]])("keeps waiting when a live turn spends the week %s the open view's read", async (_kind, liveAt) => {
  const h = harness(); const c = weeklyCodex(h); h.arm(c.reset);
  h.state.now = c.reset + 10_000;
  await c.view();
  h.state.now = c.reset + liveAt; c.state.weekly = 100; c.live();
  h.state.now = c.reset + 30_000;
  await h.waits.tick();
  expect(c.rpc).toHaveBeenCalledTimes(2);
  expect(h.dispatch).not.toHaveBeenCalled();
  expect(h.waits.store.all()[0]).toMatchObject({ state: "waiting", resetsAt: c.weekReset, attempts: 0 });
  expect(c.limits.get("claude")!.windows[1]!.usedPercent).toBe(100);
});

it("keeps waiting when an open view's read lands with 99% in the same millisecond as a live limit hit", async () => {
  const h = harness(); const c = weeklyCodex(h); h.arm(c.reset);
  let finish!: () => void; c.state.hold = new Promise((resolve) => { finish = resolve; });
  h.state.now = c.reset + 9_000;
  const viewing = c.view();
  h.state.now = c.reset + 10_000; c.state.weekly = 100; c.live();
  c.state.hold = undefined; finish();
  expect((await viewing).report!.windows[1]!.usedPercent).toBe(99);
  h.state.now = c.reset + 30_000;
  await h.waits.tick();
  expect(h.dispatch).not.toHaveBeenCalled();
  expect(h.waits.store.all()[0]).toMatchObject({ state: "waiting", resetsAt: c.weekReset, attempts: 0 });
});

it("keeps a waiting Sonnet turn on a full shared week when Opus is full too", async () => {
  const h = harness(); const reset = h.state.now + 60 * MINUTE; const week = reset + 24 * 60 * MINUTE;
  const windows = (weekly: number) => claudeRateLimitWindows({ unifiedWindows: {
    five_hour: { utilization: 0, resetsAt: (reset + 300 * MINUTE) / 1_000 },
    seven_day: { utilization: weekly / 100, resetsAt: week / 1_000 },
    seven_day_opus: { utilization: 1, resetsAt: week / 1_000 },
  } });
  const claude = vi.fn(async () => windows(100));
  const limits = new Map<string, RateLimitsReport>();
  const wired = wiring("claudeAgent", limits, createUsageRefresh({ now: () => h.state.now, claude, random: () => 0.5 }), h.dir);
  h.usage.mockImplementation(wired.usage);
  const row = h.arm(reset, "sonnet");
  h.state.now = row.nextCheckAt;
  wired.live({ type: "account.rate-limits.updated", providerInstanceId: "claude", createdAt: new Date(h.state.now).toISOString(), windows: windows(99) });
  await h.waits.tick();
  expect(claude).toHaveBeenCalledTimes(1);
  expect(h.dispatch).not.toHaveBeenCalled();
  expect(h.waits.store.all()[0]).toMatchObject({ state: "waiting", resetsAt: week, attempts: 0 });
});

it.each([false, true])("checks a new Claude save ahead of receipt against a live weekly limit (spent: %s)", async spent => {
  const h = harness();
  const limits = new Map<string, RateLimitsReport>();
  const claude = async () => {
    const windows = h.report().windows;
    const utilization = Object.fromEntries(windows.map(w => [w.id, { utilization: w.usedPercent, resets_at: null }]));
    writeFileSync(join(h.dir, ".claude.json"), JSON.stringify({ cachedUsageUtilization: { fetchedAtMs: h.state.now + 25, utilization } }));
    h.state.now += 10;
    if (spent) wired.live({ type: "account.rate-limits.updated", providerInstanceId: "claude", provider: "claudeAgent",
      createdAt: new Date(h.state.now).toISOString(), windows: [{ id: "seven_day", usedPercent: 100, resetsAt: null }] });
    h.state.now += 10;
    return windows;
  };
  const wired = wiring("claudeAgent", limits, createUsageRefresh({ now: () => h.state.now, claude }), h.dir);
  h.usage.mockImplementation(wired.usage);
  h.state.now = h.arm().nextCheckAt;
  await h.waits.tick();
  expect(h.dispatch).toHaveBeenCalledTimes(spent ? 0 : 1);
  expect(limits.get("claude")?.windows.find(w => w.id === "seven_day")?.usedPercent).toBe(spent ? 100 : 20);
  expect(limits.get("claude")?.singleWindow).toBeUndefined();
});

it("keeps waiting when the wait's own Claude read is the CLI's save from before a live limit hit", async () => {
  const h = harness(); const reset = h.state.now + 60 * MINUTE; const week = reset + 24 * 60 * MINUTE;
  const state = { weekly: 99, saved: undefined as { at: number; weekly: number } | undefined };
  const utilization = (weekly: number) => ({ five_hour: { utilization: 0, resets_at: new Date(reset + 300 * MINUTE).toISOString() },
    seven_day: { utilization: weekly, resets_at: new Date(week).toISOString() } });
  // The CLI answers from its own save while it is under 60 s old.
  const claude = vi.fn(async () => {
    if (!state.saved || h.state.now - state.saved.at >= 60_000) {
      state.saved = { at: h.state.now, weekly: state.weekly };
      writeFileSync(join(h.dir, ".claude.json"), JSON.stringify({ cachedUsageUtilization: { fetchedAtMs: h.state.now, utilization: utilization(state.weekly) } }));
    }
    return [{ id: "five_hour", usedPercent: 0, resetsAt: reset + 300 * MINUTE, windowMinutes: 300 }, { id: "seven_day", usedPercent: state.saved.weekly, resetsAt: week, windowMinutes: 10_080 }];
  });
  const limits = new Map<string, RateLimitsReport>();
  const wired = wiring("claudeAgent", limits, createUsageRefresh({ now: () => h.state.now, claude, random: () => 0.5 }), h.dir);
  h.usage.mockImplementation(wired.usage);
  h.arm(reset, "sonnet");
  h.state.now = reset + 10_000;
  await wired.view("claude", { driverKind: "claudeAgent" }, { config: {}, environment: { CLAUDE_CONFIG_DIR: h.dir } }, ["", "refresh", "claude"], new URL("http://localhost/api/usage/refresh/claude"));
  h.state.now = reset + 20_000; state.weekly = 100;
  wired.live({ type: "account.rate-limits.updated", providerInstanceId: "claude", createdAt: new Date(h.state.now).toISOString(), windows: claudeRateLimitWindows({ unifiedWindows: {
    five_hour: { utilization: 0, resetsAt: (reset + 300 * MINUTE) / 1_000 }, seven_day: { utilization: 1, resetsAt: week / 1_000 } } }) });
  h.state.now = reset + 30_000;
  await h.waits.tick();
  expect(claude).toHaveBeenCalledTimes(2);
  expect((await h.usage.mock.results[0]!.value).report!.observedAt).toBe(new Date(reset + 10_000).toISOString());
  expect(h.dispatch).not.toHaveBeenCalled();
  expect(h.waits.store.all()[0]).toMatchObject({ state: "waiting", attempts: 0 });
  expect(limits.get("claude")!.windows[1]!.usedPercent).toBe(100);
});

it.each([["Opus", 0, "seven_day_opus"], ["Opus", 1, "seven_day_opus"], ["Sonnet", 1, "seven_day_sonnet"]] as const)("resumes a Fable turn when the %s week fills %i ms after its own read starts", async (_name, offset, id) => {
  const h = harness(); const reset = h.state.now + 60 * MINUTE; const week = reset + 24 * 60 * MINUTE;
  let started!: () => void, finish!: () => void;
  const began = new Promise<void>((resolve) => { started = resolve; }); const exit = new Promise<void>((resolve) => { finish = resolve; });
  const claude = vi.fn(async () => {
    writeFileSync(join(h.dir, ".claude.json"), JSON.stringify({ cachedUsageUtilization: { fetchedAtMs: h.state.now, utilization: {
      five_hour: { utilization: 0, resets_at: new Date(reset + 300 * MINUTE).toISOString() }, seven_day: { utilization: 40, resets_at: new Date(week).toISOString() } } } }));
    started(); await exit;
    return [{ id: "five_hour", usedPercent: 0, resetsAt: reset + 300 * MINUTE, windowMinutes: 300 }, { id: "seven_day", usedPercent: 40, resetsAt: week, windowMinutes: 10_080 }];
  });
  const limits = new Map<string, RateLimitsReport>();
  const wired = wiring("claudeAgent", limits, createUsageRefresh({ now: () => h.state.now, claude, random: () => 0.5 }), h.dir);
  h.usage.mockImplementation(wired.usage);
  const row = h.arm(reset, "claude-fable-5-2");
  h.state.now = row.nextCheckAt;
  const check = h.waits.tick(); await began;
  h.state.now += offset;
  wired.live({ type: "account.rate-limits.updated", providerInstanceId: "claude", createdAt: new Date(h.state.now).toISOString(),
    windows: claudeRateLimitWindows({ rateLimitType: id, utilization: 1, resetsAt: week / 1_000 }) });
  h.state.now = row.nextCheckAt + 2_000; finish(); await check;
  expect(limits.get("claude")!.windows).toContainEqual(expect.objectContaining({ id, usedPercent: 100 }));
  expect(h.dispatch).toHaveBeenCalledTimes(1);
  expect(h.waits.store.all()[0]).toMatchObject({ state: "dispatching", attempts: 1 });
});

it.each(STATIC_CLAUDE_MODELS.options.map((option) => option.id))("knows which weekly window %s draws on", (model) => {
  expect(modelWeek(model)).not.toBeUndefined();
});

it("an undated read neither resumes the wait nor replaces a dated reading", async () => {
  const h = harness();
  const undated = { windows: h.report().windows } as RateLimitsReport;
  const dated = h.report();
  const refreshUsage = vi.fn().mockResolvedValueOnce({ report: undated, retryAt: 0 }).mockResolvedValueOnce({ report: undated, retryAt: 0 })
    .mockResolvedValueOnce({ report: dated, retryAt: 0 });
  const limits = new Map<string, RateLimitsReport>();
  const wired = wiring("codex", limits, refreshUsage, h.dir);
  h.usage.mockImplementation(wired.usage);
  const row = h.arm(); h.state.now = row.nextCheckAt;
  await h.waits.tick();
  expect(h.dispatch).not.toHaveBeenCalled();
  expect(limits.has("claude")).toBe(false);
  const spent = { ...dated, windows: [{ ...dated.windows[0]!, usedPercent: 100 }, dated.windows[1]!] };
  limits.set("claude", spent);
  expect((await wired.usage(row)).report).toBe(undated);
  expect(limits.get("claude")).toBe(spent);
  limits.set("claude", undated);
  expect((await wired.usage(row)).report).toBe(dated);
  expect(limits.get("claude")).toBe(dated);
  expect(refreshUsage.mock.calls.every(([, options]) => options.instanceId === "claude" && options.fresh)).toBe(true);
});

it("waits out a failed Claude read for five minutes while a Refresh tap still reads at once", async () => {
  const h = harness();
  const claude = vi.fn(async (): Promise<never> => { throw new Error("Claude usage unavailable"); });
  const wired = wiring("claudeAgent", new Map(), createUsageRefresh({ now: () => h.state.now, claude, random: () => 0.5 }), h.dir);
  h.usage.mockImplementation(wired.usage);
  const row = h.arm();
  for (h.state.now = row.nextCheckAt; h.state.now < row.nextCheckAt + 5 * MINUTE; h.state.now = h.waits.store.all()[0]!.nextCheckAt) await h.waits.tick();
  expect(claude).toHaveBeenCalledTimes(1);
  await wired.view("claude", { driverKind: "claudeAgent" }, { config: {}, environment: { CLAUDE_CONFIG_DIR: h.dir } }, ["", "refresh", "claude"], new URL("http://localhost/api/usage/refresh/claude?fresh=1"));
  expect(claude).toHaveBeenCalledTimes(2);
  expect(h.dispatch).not.toHaveBeenCalled();
});

it("keeps a webhook run's mark on the wait it left, through a restart", () => {
  const h = harness();
  h.waits.track("bot", "chat", h.selection, undefined, { unattended: true, webhook: true }); h.waits.bind("chat", "turn");
  h.waits.failed("chat", "turn", { resetsAt: h.state.now + 60 * MINUTE }, "message", ["five_hour", "seven_day"]);
  h.waits.settled("chat", "turn", false);
  expect(new LimitWaitStore(join(h.dir, "limit-waits.json")).all().map((row) => row.origin)).toEqual([{ unattended: true, webhook: true }]);
});

it("leaves an interrupted dispatch manual when the file is locked at startup", () => {
  const h = harness();
  const row = h.arm();
  const file = join(h.dir, "limit-waits.json");
  const waiting = { ...row, id: "waiting" };
  const disk = JSON.stringify({ v: 1, rows: [{ ...row, state: "dispatching" }, waiting] });
  writeFileSync(file, disk);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const save = vi.fn(writeFileAtomic).mockImplementationOnce(() => { throw new Error("held"); });
  const store = new LimitWaitStore(file, save);
  expect(store.get(row.id)?.state).toBe("manual");
  expect(readFileSync(file, "utf8")).toBe(disk);
  store.set(waiting);
  expect(JSON.parse(readFileSync(file, "utf8")).rows).toMatchObject([{ state: "manual" }, { state: "waiting" }]);
});

it.each(['{"v":2,"rows":[]}', '{broken', '{"v":1,"rows":[{}]}'])("L9: starts empty with an unreadable wait file: %s", (content) => {
  const h = harness(); const file = join(h.dir, "corrupt.json"); writeFileSync(file, content);
  vi.spyOn(console, "error").mockImplementation(() => {});
  expect(new LimitWaitStore(file).all()).toEqual([]);
  expect(console.error).toHaveBeenCalled();
});

it.each(["cancel", "reconcile"])("L10: a failed %s in the store listener still reaches the broadcast switch", (operation) => {
  const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  // Importing index.ts boots the server; execute only the listener's prelude.
  const prelude = beforeBroadcast(source);
  const run = new Function("change", "store", "limitWaits", "console", "isVoiceLine", "onRoomLane", "isPrivateWait", `${prelude}\nreturn 'broadcast';`);
  const h = harness(); const file = join(h.dir, "limit-waits.json");
  let fail = false;
  const store = new LimitWaitStore(file, (...args) => { if (fail) throw new Error("disk full"); writeFileAtomic(...args); });
  let valid = true;
  const tracked = harness({ store, current: () => valid ? { threadId: "chat", controlKey: "request", busy: false } : null });
  tracked.arm(); fail = true;
  if (operation === "reconcile") valid = false;
  vi.spyOn(console, "error").mockImplementation(() => {});
  const change = operation === "cancel" ? { type: "message", threadId: "chat", message: { role: "user" } } : { type: "bot" };
  expect(run(change, { botByThread: () => ({ id: "bot" }) }, tracked.waits, console, isVoiceLine, () => false, (row: { origin: { roomLimitId?: string } }) => !row.origin.roomLimitId)).toBe("broadcast");
  expect(tracked.waits.held("bot")).toBe(false);
});
