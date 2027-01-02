import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { modelLimitReached } from "../shared/usage-limits.ts";
import { automaticSiblings } from "./automatic-selection.ts";
import { DATA_DIR } from "./config.ts";
import { claudeRateLimitWindows } from "./drivers/rate-limits.ts";
import type { Login } from "./limit-rotation.ts";
import { liveRateLimits, loadRateLimits, reportOwner, saveRateLimits, type RateLimitsMap } from "./rate-limits-store.ts";
import { evalSlice, sliceBetween } from "./testing/source-slice.ts";
import { createUsageBoard } from "./usage-board.ts";
import { createUsageHistory } from "./usage-history.ts";
import { createUsageRefresh, usageReportWithAge } from "./usage-refresh.ts";

const alice = "alice@example.test";
const bob = "bob@example.test";

function savedWeek(account?: string, owner?: string) {
  const dir = join(DATA_DIR, "week");
  let now = Date.now();
  const resetsAt = Math.floor(now / 1000) + 3600;
  const windows = claudeRateLimitWindows({ unifiedWindows: {
    five_hour: { utilization: 0.1, resetsAt }, seven_day: { utilization: 0.2, resetsAt }, seven_day_opus: { utilization: 1, resetsAt },
  } });
  saveRateLimits(new Map([["claude", { windows, observedAt: new Date(now - 1000).toISOString(), owner }]]), dir);
  const rateLimits = loadRateLimits(dir);
  const board = createUsageBoard({
    accounts: { list: () => [{ id: "claude", of: "claude", driverKind: "claudeAgent", generation: 0, existing: true, state: "ready",
      status: { state: "available", authenticated: true, account } }], defaultFor: () => undefined, drains: {} },
    names: { get: () => null }, rateLimits, history: createUsageHistory(dir, { schedule: vi.fn() }),
    runs: async () => ({ known: true, runs: [] }), bots: () => [], now: () => now,
  });
  board.sync();
  board.turnStarted({ accountId: "claude", botId: "atlas", turnId: "sonnet", generation: 0 });
  const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  const handler = sliceBetween(source, 'if (event.type === "account.rate-limits.updated" && event.providerInstanceId)', "showPeerUserRuntime(event,", "usage");
  const session = () => {
    const event = { type: "account.rate-limits.updated", provider: "claudeAgent", providerInstanceId: "claude", turnId: "sonnet",
      observedAt: new Date(++now).toISOString(), windows: claudeRateLimitWindows({ rateLimitType: "five_hour", utilization: 0.03, resetsAt }) };
    evalSlice({ event, usageBoard: board, rateLimitsByInstance: rateLimits, liveRateLimits, scheduleSaveRateLimits: saveRateLimits, DATA_DIR: dir }, handler, "usage");
    return loadRateLimits(dir).get("claude")!;
  };
  const full = async () => {
    const refresh = createUsageRefresh({ rateLimits, now: () => now, claude: async () => windows, platform: "linux" });
    now += 30_000;
    const { report } = await refresh("claudeAgent", { instanceId: "claude", environment: { CLAUDE_CONFIG_DIR: dir }, maxAgeMs: 30_000 }, rateLimits.get("claude"));
    rateLimits.set("claude", report!);
    board.recordReport("claude", report!);
  };
  const shown = async () => (await board.read()).engines[0].accounts[0].windows.map(window => window.usedPercent);
  return { session, full, shown, windows };
}

it("never moves a new login to a spare on the strength of an ownerless week after its first reading", async () => {
  const { session, shown, windows } = savedWeek(bob);
  const current = session();
  const slots: Login[] = ["claude", "spare"].map((id, generation) => ({ id, generation, engine: "claude", base: "claude", identity: id, loginKey: id }));
  const picked = automaticSiblings("claude", "claude-opus-5-6", {
    snapshot: () => slots, login: id => slots.find(slot => slot.id === id), allowed: () => true,
    stored: id => id === "claude" ? current : { windows: windows.slice(0, 2), observedAt: current.observedAt },
  });
  expect({ shown: await shown(), picked: picked.map(slot => slot.id) }).toEqual({ shown: [3], picked: [] });
});

it("shows the saved week until the first reading on upgrade, then keeps the week from the full refresh", async () => {
  const { shown, session, full } = savedWeek(alice);
  expect(await shown()).toEqual([10, 20, 100]);
  expect(session().owner).toBe(reportOwner(alice));
  expect(await shown()).toEqual([3]);
  await full();
  expect(await shown()).toEqual([10, 20, 100]);
  session();
  expect(await shown()).toEqual([3, 20, 100]);
});

it.each([[alice, reportOwner(alice)], [undefined, undefined]])("keeps the saved week when the login and report agree (%s)", async (account, owner) => {
  const { session, shown } = savedWeek(account, owner);
  session();
  expect(await shown()).toEqual([3, 20, 100]);
});

it("does not give a new base login the last login's saved limit after a cold start", async () => {
  const dir = join(DATA_DIR, "cold");
  const now = Date.now();
  const start = (account: string, rateLimits: RateLimitsMap) => createUsageBoard({
    accounts: {
      list: () => [
        { id: "codex", of: "codex", driverKind: "codex", generation: 0, existing: true, state: "ready",
          status: { state: "available", authenticated: true, account } },
        { id: "backup", of: "codex", driverKind: "codex", generation: 1, existing: false, state: "ready",
          status: { state: "available", authenticated: true, account: "backup@example.test" } },
      ],
      defaultFor: () => undefined, drains: {},
    },
    names: { get: () => null }, rateLimits, history: createUsageHistory(dir, { now: () => now, schedule: vi.fn() }),
    runs: async () => ({ known: true, runs: [] }), bots: () => [], now: () => now,
  });
  const rates: RateLimitsMap = new Map();
  const first = start(alice, rates);
  first.sync();
  const refresh = createUsageRefresh({ now: () => now, rateLimits: rates, rpc: async () => ({
    rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: now / 1000 + 3600 } },
  }) });
  const { report } = await refresh("codex", { instanceId: "codex" });
  rates.set("codex", report!);
  first.recordReport("codex", report!);
  expect(modelLimitReached(rates.get("codex")?.windows, "gpt-6.3-astra", now)).toBe(true);
  saveRateLimits(rates, dir);

  const same = start(alice, loadRateLimits(dir));
  same.sync();
  expect((await same.read()).engines[0].accounts[0].windows[0].usedPercent).toBe(100);

  const reloaded = loadRateLimits(dir);
  const second = start(bob, reloaded);
  second.sync();
  const row = (await second.read()).engines[0].accounts[0];
  expect(row.signIn).toBe("ready");
  const slots: Login[] = ["codex", "backup"].map((id, generation) => ({
    id, engine: "codex", base: "codex", generation, identity: generation ? id : bob, loginKey: id,
  }));
  const picked = automaticSiblings("codex", "gpt-6.3-astra", {
    snapshot: () => slots, login: id => slots.find(slot => slot.id === id), allowed: () => true,
    stored: id => id === "codex" ? reloaded.get(id) : {
      observedAt: new Date(now).toISOString(), singleWindow: true,
      windows: [{ id: "seven_day", usedPercent: 10, resetsAt: now + 3_600_000 }],
    },
  });
  expect({ shown: row.windows, picked: picked.map(slot => slot.id) }).toEqual({ shown: [], picked: [] });
});

it("keeps the saved owner off the board and the address out of the file", async () => {
  const dir = join(DATA_DIR, "owner");
  const now = Date.now();
  const rates: RateLimitsMap = new Map([["codex", { observedAt: new Date(now).toISOString(), windows: [{ id: "five_hour", usedPercent: 40, resetsAt: now + 3_600_000 }] }]]);
  const board = createUsageBoard({
    accounts: { list: () => [{ id: "codex", of: "codex", driverKind: "codex", generation: 0, existing: true, state: "ready", status: { state: "available", authenticated: true, account: alice } }],
      defaultFor: () => undefined, drains: {} },
    names: { get: () => null }, rateLimits: rates, history: createUsageHistory(dir, { now: () => now, schedule: vi.fn() }),
    runs: async () => ({ known: true, runs: [] }), bots: () => [], now: () => now,
  });
  board.recordReport("codex", rates.get("codex")!);
  saveRateLimits(rates, dir);
  const saved = loadRateLimits(dir).get("codex")!;
  expect(saved.owner).toMatch(/^[0-9a-f]{64}$/);
  expect(JSON.stringify(saved)).not.toContain(alice);
  expect(JSON.stringify([await board.read(), usageReportWithAge(saved)])).not.toContain(saved.owner);
});
