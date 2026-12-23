import childProcess from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import type { Login } from "./limit-rotation.ts";
import { liveRateLimits, type RateLimitsMap } from "./rate-limits-store.ts";
import { createSpawnUsage } from "./spawn-usage.ts";
import { deferred } from "./testing/fragile.ts";
import { testHome } from "./testing/test-home.ts";
import { createUsageRefresh, readAntigravityQuotaRpc } from "./usage-refresh.ts";
import { createWorkerMove } from "./worker-move.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  syncBuiltinESMExports();
});

it("keeps saved keys and bridge tokens out of both Gemini quota children", async () => {
  const keys = ["GEMINI_API_KEY", "OPENAI_API_KEY", "XAI_API_KEY", "OMB_CUSTOM_KEYS", "OMB_TERMINAL_TOKEN", "OMB_COMMS_TOKEN"];
  for (const key of keys) vi.stubEnv(key, "sentinel-" + key);
  const added = { id: "added", of: "antigravity", home: join(testHome(), "added"), generation: 1 };
  mkdirSync(added.home);
  const refresh = createUsageRefresh();
  const cli = join(import.meta.dirname, "testing", "fake-agy-cli.ts");
  for (const account of [undefined, added]) {
    const instanceId = account?.id ?? "antigravity";
    const dump = join(testHome(), instanceId + ".json");
    const result = await refresh("antigravityAgent", { instanceId, account, cli, environment: {
      FAKE_AGY_DUMP: dump, FAKE_AGY_USAGE_FIXTURE: join(import.meta.dirname, "testing", "fixtures", "agy-usage-live.jsonl"),
      CUSTOM_API_KEY: "sentinel-custom",
    } });
    expect(result.report?.windows).toHaveLength(2);
    const { argv, env } = JSON.parse(readFileSync(dump, "utf8"));
    expect(argv).toContain("/usage");
    expect(env.HOME).toBe(account?.home ?? testHome());
    expect(Object.values(env).filter(value => String(value).startsWith("sentinel-"))).toEqual([]);
  }
});

it("keeps the Gemini quota fallback from restoring the bridge token", async () => {
  vi.stubEnv("OMB_TERMINAL_TOKEN", "sentinel");
  const listing = vi.spyOn(childProcess, "execFile").mockImplementation(() => { throw new Error("no processes"); });
  syncBuiltinESMExports();
  await expect(readAntigravityQuotaRpc("fake-agy", { HOME: testHome() })).rejects.toThrow("no processes");
  expect(listing.mock.calls[0][2]).not.toHaveProperty("env.OMB_TERMINAL_TOKEN");
});

const weekly = (creditUsagePercent: number) => ({ config: { creditUsagePercent, currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY" } } });

it("moves a Grok helper to a login with 8% weekly usage", async () => {
  const model = "grok-4.7";
  const slots: Login[] = ["main", "spare"].map(id => ({ id, base: "main", engine: "grok", generation: 0, identity: id, loginKey: id }));
  const refresh = createUsageRefresh({ billing: async () => weekly(8) });
  const launch = vi.fn(async () => ({ kind: "managed", session: { model } }));
  // SAFETY: the move checks only the launch kind and session model.
  const move = createWorkerMove(launch as never, {
    usage: ({ selection }) => refresh("grokAgent", { instanceId: selection.instanceId }),
    account: id => ({ id, of: "main", home: join(testHome(), id), generation: 0 }),
    models: () => ({ default: model, options: [] }),
    rotation: { snapshot: () => slots, login: id => slots.find(slot => slot.id === id), allowed: () => true,
      verify: async () => true, main: base => base, label: slot => slot.id },
  });
  await move({ botId: "bot", command: "grok", environment: {}, move: { engine: "grok", accountId: "main",
    accountGeneration: 0, nativeId: null, model, template: { executable: "grok", args: [] } } });
  expect(launch).toHaveBeenCalledWith(expect.objectContaining({ resume: expect.objectContaining({ accountId: "spare" }) }));
});

it("keeps a live hit when a new read ties its timestamp", async () => {
  const now = Date.now();
  const hit = liveRateLimits({ provider: "grokAgent", windows: [{ id: "seven_day", usedPercent: 100, resetsAt: null }] }, new Date(now).toISOString());
  const rateLimits = new Map([["grok", hit]]);
  const refresh = createUsageRefresh({ rateLimits, now: () => now, billing: async () => weekly(99) });
  expect((await refresh("grokAgent", { instanceId: "grok" }, hit)).report).toBe(hit);
});

it.each([0, 1])("keeps a live hit when an earlier 99% read finishes %i ms later", async delay => {
  let now = Date.now();
  const rateLimits: RateLimitsMap = new Map();
  const held = deferred<ReturnType<typeof weekly>>();
  const refresh = createUsageRefresh({ rateLimits, now: () => now, billing: () => held.promise });
  const check = createSpawnUsage({ rateLimits, now: () => now, environment: () => ({}), save() {},
    refresh: (instanceId, previous) => refresh("grokAgent", { instanceId }, previous) });
  const pending = check("grok");
  const hit = liveRateLimits({ provider: "grokAgent", windows: [{ id: "seven_day", usedPercent: 100, resetsAt: null }] }, new Date(now).toISOString());
  rateLimits.set("grok", hit);
  now += delay;
  held.resolve(weekly(99));
  await pending;
  expect(rateLimits.get("grok")).toBe(hit);
  const again = await refresh("grokAgent", { instanceId: "grok" }, hit);
  expect(again.report).toBe(hit);
  now++;
  const fresh = await refresh("grokAgent", { instanceId: "grok", fresh: true }, hit);
  expect(fresh.report?.windows[0].usedPercent).toBe(99);
});

it("keeps a live hit when the Claude probe replays a late reading", async () => {
  let now = Date.now();
  const rateLimits: RateLimitsMap = new Map();
  const started = deferred<void>();
  const held = deferred<void>();
  const claude = vi.fn(async () => {
    started.resolve();
    await held.promise;
    return [{ id: "five_hour", usedPercent: 99, resetsAt: null }];
  });
  const refresh = createUsageRefresh({ rateLimits, now: () => now, platform: "linux", claude });
  const options = { instanceId: "claude" };
  const pending = refresh("claudeAgent", options);
  await started.promise;
  const hit = liveRateLimits({ provider: "claudeAgent", windows: [{ id: "five_hour", usedPercent: 100, resetsAt: null }] }, new Date(now).toISOString());
  rateLimits.set("claude", hit);
  now++;
  held.resolve();
  expect((await pending).report).toBe(hit);
  expect((await refresh("claudeAgent", options, hit)).report).toBe(hit);
  expect(claude).toHaveBeenCalledOnce();
});

it.each(["five_hour", "seven_day"])("keeps a helper on a nearly full %s window until 100%", async id => {
  const account = { id: "main", name: "Grok", generation: 1 };
  const rateLimits: RateLimitsMap = new Map();
  const check = createSpawnUsage({ rateLimits, environment: () => ({}), save() {}, refresh: async () => ({}) });
  for (const usedPercent of [100, 99.9, 99.5]) {
    rateLimits.set(account.id, { observedAt: new Date().toISOString(), windows: [{ id, usedPercent, resetsAt: null }] });
    expect((await check("grok", account)).spent).toBe(usedPercent === 100 ? id : undefined);
  }
});
