import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { steadyNow } from "../shared/steady-time.ts";
import { TASK_RESUME_PROMPT } from "./turn-context.ts";

it("tracks PC wakes on the clock used for load samples while usage waits use elapsed time", async () => {
  const { LimitWaits } = await import("./limit-wait.ts");
  const { awakeInterval } = await import("./pc-wake.ts");
  const file = join(mkdtempSync(join(tmpdir(), "limit-wait-")), "limit-waits.json");
  const waits = new LimitWaits({
    file, deviceId: () => "here", current: () => null, dispatch: async () => {}, usage: async () => ({ retryAt: 0 }),
  });
  const start = Date.now();
  const clock = vi.spyOn(Date, "now");
  try {
    for (let i = 0; i <= 10; i++) {
      clock.mockReturnValue(start + i * 10_000);
      await waits.tick();
    }
    expect(awakeInterval(start, Date.now(), 10_000)).toBe(true);
    clock.mockReturnValue(start + 200_000);
    await waits.tick();
    expect(awakeInterval(start + 100_000, Date.now(), 10_000)).toBe(false);
  } finally {
    clock.mockRestore();
  }
});

it("keeps the pending request when a clock jump crosses both reset and expiration", async () => {
  const { LimitWaits } = await import("./limit-wait.ts");
  const file = join(mkdtempSync(join(tmpdir(), "limit-wait-")), "limit-waits.json");
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    const waits = new LimitWaits({
      file, deviceId: () => "here", dispatch: async () => {}, usage: async () => ({ retryAt: now + 30_000 }),
      current: () => ({ threadId: "chat", controlKey: "key", busy: false }),
    });
    waits.track("bot", "chat", { instanceId: "claude", model: "opus" });
    waits.failed("chat", undefined, { resetsAt: now + 60_000 }, "row", ["five_hour"]);
    waits.settled("chat", undefined, false);
    expect(waits.store.all().map(row => row.state)).toEqual(["waiting"]);
    clock.mockReturnValue(now + 8 * 86_400_000);
    await waits.tick();
    expect(waits.store.all().map(row => row.state)).toEqual(["waiting"]);
  } finally {
    clock.mockRestore();
  }
});

it.each([
  { reading: "current", age: 0, reset: true, sends: 1 },
  { reading: "future", age: -1, reset: true, sends: 0 },
  { reading: "at refusal", age: 300_001, reset: false, sends: 0 },
  { reading: "after refusal", age: 300_000, reset: false, sends: 1 },
])("checks usage on the PC clock when a wait is due ($reading)", async ({ age, reset, sends }) => {
  const { LimitWaits } = await import("./limit-wait.ts");
  const file = join(mkdtempSync(join(tmpdir(), "limit-wait-")), "limit-waits.json");
  const start = performance.now();
  const elapsed = vi.spyOn(performance, "now").mockReturnValue(start);
  const refused = steadyNow() + 60_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(refused);
  try {
    const dispatch = vi.fn(async () => {});
    const waits = new LimitWaits({
      file, deviceId: () => "here", current: () => ({ threadId: "chat", controlKey: "key", busy: false }), dispatch,
      usage: async () => ({
        report: { observedAt: new Date(Date.now() - age).toISOString(), windows: ["five_hour", "seven_day"].map(id => ({ id, usedPercent: 1, resetsAt: null })) },
        retryAt: Date.now(),
      }),
    });
    waits.track("bot", "chat", { instanceId: "claude", model: "opus" });
    waits.failed("chat", undefined, { resetsAt: reset ? refused + 60_000 : null }, "row", ["five_hour"]);
    waits.settled("chat", undefined, false);
    elapsed.mockReturnValue(start + 300_001);
    clock.mockReturnValue(refused + 300_001);
    await waits.tick();
    expect(dispatch).toHaveBeenCalledTimes(sends);
  } finally {
    clock.mockRestore();
    elapsed.mockRestore();
  }
});

it("resumes an ordinary Claude chat once on its original thread and selection after reopening storage", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "limit-wait-")), "limit-waits.json");
  const selection = { instanceId: "claude", model: "opus", effort: "max" as const };
  let now = Date.parse("2026-10-28T00:00:00Z");
  const reset = now + 5 * 60 * 60_000;
  const dispatch = vi.fn(async () => {});
  const current = () => ({ threadId: "chat", controlKey: "same-request-and-account", busy: false });
  const usage = vi.fn(async () => ({
    report: { observedAt: new Date(now).toISOString(), windows: [
      { id: "five_hour", usedPercent: 0, resetsAt: null },
      { id: "seven_day", usedPercent: 50, resetsAt: null },
    ] }, retryAt: now + 30_000,
  }));
  // Base has passive limit rows but no wait owner. Keep that path executable for the red evidence.
  const modulePath = "./limit-wait.ts";
  const open = async () => existsSync(new URL(modulePath, import.meta.url))
    ? new (await import(/* @vite-ignore */ modulePath)).LimitWaits({ file, now: () => now, deviceId: () => "pc-a", current, usage, dispatch })
    : null;
  let waits = await open();
  waits?.track("bot", "chat", selection);
  waits?.bind("chat", "failed-turn");
  waits?.failed("chat", "failed-turn", { resetsAt: reset }, "limit-row", ["five_hour", "seven_day"]);
  waits?.settled("chat", "failed-turn", false);
  waits = await open();
  now = reset + 30_000;
  await Promise.all([waits?.tick(), waits?.tick()]);
  await waits?.tick();
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ botId: "bot", threadId: "chat", selection }), TASK_RESUME_PROMPT);
  expect(usage).toHaveBeenCalledTimes(1);
});

it("keeps a wait through a start whose bot list does not load", async () => {
  const { LimitWaits } = await import("./limit-wait.ts");
  const file = join(mkdtempSync(join(tmpdir(), "limit-wait-")), "limit-waits.json");
  const now = Date.now();
  const open = (list: "loaded" | "unreadable", bot = true) => new LimitWaits({
    file, now: () => now, deviceId: () => "here", dispatch: async () => {}, usage: async () => ({ retryAt: now + 30_000 }),
    unread: () => list === "unreadable",
    current: () => list === "loaded" && bot ? { threadId: "chat", controlKey: "key", busy: false } : null,
  });
  const first = open("loaded");
  const origin = { userMessageId: "request", forGuests: true, answersGuest: true, memberBegan: true };
  first.track("bot", "chat", { instanceId: "claude", model: "opus" }, undefined, origin);
  first.failed("chat", undefined, { resetsAt: now + 60_000 }, "row", ["five_hour"]);
  first.settled("chat", undefined, false);
  const states = async (waits: typeof first) => {
    waits.reconcile();
    await waits.tick();
    return waits.store.all().map((row) => row.state);
  };
  expect(await states(open("unreadable"))).toEqual(["waiting"]);
  const restored = open("loaded");
  expect(await states(restored)).toEqual(["waiting"]);
  expect(restored.store.all()[0]?.origin).toEqual(origin);
  expect(await states(open("loaded", false))).toEqual([]);
});

it.each(["known", "unknown"])("starts three chats on one shared reading before any reply finishes (%s reset)", async kind => {
  const { LimitWaits } = await import("./limit-wait.ts");
  let now = Date.now();
  const reset = kind === "known" ? now + 60_000 : null;
  const due = reset === null ? now + 300_000 : reset + 30_000;
  const login = { id: "main", base: "main", engine: "claude" as const, identity: "person", loginKey: "key", generation: 0 };
  const dispatch = vi.fn(async () => {});
  const waits = new LimitWaits({
    file: join(mkdtempSync(join(tmpdir(), "reset-")), "wait.json"),
    now: () => now, deviceId: () => "here", current: id => ({ threadId: id, controlKey: id, busy: false }),
    loginKey: () => login.loginKey, dispatch,
    rotation: {
      main: () => login.id, login: () => login, snapshot: () => [login], allowed: () => true, eligible: () => true,
      current: () => true, verify: async () => true, control: row => row.controlKey, commit: async () => {}, label: () => "Main",
    },
    usage: async () => ({
      report: { observedAt: new Date(due).toISOString(), windows: ["five_hour", "seven_day"].map(id => ({ id, usedPercent: 1, resetsAt: null })) },
      retryAt: now,
    }),
  });
  for (const id of ["one", "two", "three"]) {
    waits.track(id, id, { instanceId: login.id, model: "opus" }, undefined, {}, { generation: 0 });
    waits.failed(id, undefined, { resetsAt: reset }, id, [], login.loginKey);
    waits.settled(id, undefined, false);
    await new Promise<void>(done => setImmediate(done));
  }
  expect(waits.store.all().map(row => row.state)).toEqual(["waiting", "waiting", "waiting"]);
  now = due;
  await waits.tick();
  expect(dispatch).toHaveBeenCalledTimes(3);
  expect(waits.store.all().every(row => row.state === "dispatching")).toBe(true);
});
