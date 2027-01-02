import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

import { workerReportText } from "./drivers/terminal-proxy.ts";
import type { RateLimitsMap, RateLimitsReport } from "./rate-limits-store.ts";
import { createSpawnUsage, createStaleRefresh, spawnEngine } from "./spawn-usage.ts";

const NOW = new Date(2026, 9, 25, 12, 30).getTime();
const RESET = new Date(2026, 9, 25, 13, 40).getTime();
const WEEKLY_RESET = NOW + 3 * 24 * 60 * 60_000;
const CODEX = "codex --model gpt-6-astra -c model_reasoning_effort=high --dangerously-bypass-approvals-and-sandbox 'Read C:/cards/CAREER.md and do it.'";
const WIN = workerReportText("win32", true);

function reading(sessionUsed: number, weeklyUsed: number, at = NOW - 60_000, sessionReset: number | null = RESET, weeklyReset: number | null = WEEKLY_RESET): RateLimitsReport {
  return {
    observedAt: new Date(at).toISOString(),
    windows: [
      { id: "five_hour", usedPercent: sessionUsed, resetsAt: sessionReset, windowMinutes: 300 },
      { id: "seven_day", usedPercent: weeklyUsed, resetsAt: weeklyReset, windowMinutes: 10_080 },
    ],
  };
}

type Refresh = (instanceId: string, previous: RateLimitsReport | undefined) => Promise<{ report?: RateLimitsReport }>;

function setup(initial?: RateLimitsReport, refresh = vi.fn<Refresh>(async () => ({})), environment: Record<string, string> = {}) {
  const clock = { now: NOW };
  const rateLimits: RateLimitsMap = new Map(initial ? [["codex", initial]] : []);
  const save = vi.fn();
  return { clock, rateLimits, save, refresh, check: createSpawnUsage({ rateLimits, save, refresh, environment: () => environment, now: () => clock.now }) };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("spawnEngine", () => {
  it.each([
    { template: "Claude", name: "Claude", instanceId: "claude", command: `claude --model claude-opus-5-5 --effort high --dangerously-skip-permissions ${WIN.claude}'Read C:/cards/X.md and do it.'` },
    { template: "Codex", name: "Codex", instanceId: "codex", command: `codex --model gpt-6-astra -c model_reasoning_effort=high -c "projects={'C:/wt'={trust_level='trusted'}}" --dangerously-bypass-approvals-and-sandbox ${WIN.env}${WIN.notify}'Do it.'` },
    { template: "Muse", name: "Muse", instanceId: "muse", command: "muse --model muse-spark-1.3 --reasoning-effort high --yolo 'Do it.'" },
    { template: "Grok", name: "Grok", instanceId: "grok", command: "grok -m grok-4.7 --effort high --always-approve --trust 'Do it.'" },
    { template: "Windows Gemini", name: "Gemini", instanceId: "antigravity", command: `${WIN.agy}agy --model gemini-4-argon-high --dangerously-skip-permissions -i 'Do it.'` },
    { template: "plain Gemini", name: "Gemini", instanceId: "antigravity", command: "agy --model gemini-3.8-flash-low --dangerously-skip-permissions -i 'Do it.'" },
  ])("detects the $template template", ({ name, instanceId, command }) => {
    expect(spawnEngine(command)).toEqual({ name, instanceId });
  });

  it("skips a command that runs another account or another program", () => {
    expect(spawnEngine(`$env:CODEX_HOME='C:\\Users\\me\\.codex-work'; ${CODEX}`)).toBeNull();
    expect(spawnEngine("$Env:claude_config_dir = \"C:\\Users\\me\\.claude-2\"; claude --model claude-opus-5-5 'Do it.'")).toBeNull();
    expect(spawnEngine("$env:CLAUDE_CODE_OAUTH_TOKEN='sk-ant-oat01-work'; claude 'Do it.'")).toBeNull();
    expect(spawnEngine(`${WIN.agy}$env:CODEX_HOME='D:\\codex'; codex 'Do it.'`)).toBeNull();
    for (const command of ["pnpm dev", "codex-review --fix", "& codex 'Do it.'", "", "  "]) expect(spawnEngine(command)).toBeNull();
  });
});

describe("createSpawnUsage", () => {
  it("names the account in the spawn usage line", async () => {
    const account = { id: "acct-worker", generation: 2, name: "Claude" };
    const rateLimits: RateLimitsMap = new Map([[account.id, { observedAt: new Date(NOW).toISOString(), windows: [
      { id: "seven_day", usedPercent: 2, resetsAt: null },
    ] }]]);
    let name = "Claude 2";
    const nameOf = vi.fn(() => name);
    const check = createSpawnUsage({ rateLimits, save() {}, refresh: async () => ({}), environment: () => ({}), now: () => NOW, nameOf });
    expect(await check("claude task", account)).toEqual({ line: "Claude 2 usage left: weekly 98%." });
    name = "Studio";
    expect(await check("claude task", account)).toEqual({ line: "Studio usage left: weekly 98%." });
    expect(nameOf).toHaveBeenLastCalledWith(account.id, "Claude");
  });

  it("launches on low usage with the usage line", async () => {
    expect(await setup(reading(95, 96)).check(CODEX)).toEqual({ line: "Codex usage left: 5h 5% (resets 13:40), weekly 4%." });
  });

  it("counts a spent model bucket only for a worker using that model", async () => {
    const report = reading(15, 25);
    report.windows.push({ id: "spark:five_hour", usedPercent: 100, resetsAt: RESET });
    const { check } = setup(report);
    expect((await check(CODEX, undefined, "gpt-6-astra")).spent).toBeUndefined();
    expect(await check(CODEX, undefined, "gpt-6-spark")).toMatchObject({ spent: "five_hour", line: expect.stringContaining("5h 0%") });
  });

  it("shows the same last percent and half points as the Usage bars", async () => {
    expect(await setup(reading(99.9, 42.5)).check(CODEX)).toEqual({ line: "Codex usage left: 5h 1% (resets 13:40), weekly 58%." });
  });

  it("adds the usage line when both windows have room", async () => {
    const { check, refresh } = setup(reading(38, 13));
    expect(await check(CODEX)).toEqual({ line: "Codex usage left: 5h 62% (resets 13:40), weekly 87%." });
    expect(refresh).not.toHaveBeenCalled();
  });

  it("drops a window whose reset has passed", async () => {
    expect(await setup(reading(95, 13, NOW - 60_000, NOW - 1)).check(CODEX)).toEqual({ line: "Codex usage left: weekly 87%." });
    expect(await setup(reading(20, 95, NOW - 60_000, RESET, NOW)).check(CODEX)).toEqual({ line: "Codex usage left: 5h 80% (resets 13:40)." });
    expect(await setup(reading(95, 13, NOW - 60_000, null)).check(CODEX)).toEqual({ line: "Codex usage left: 5h 5%, weekly 87%." });
  });

  it("skips another account without reading or refreshing usage", async () => {
    const { check, refresh } = setup(reading(85, 13, NOW - 60 * 60_000));
    expect(await check(`$env:CODEX_HOME='C:\\Users\\me\\.codex-work'; ${CODEX}`)).toEqual({});
    expect(refresh).not.toHaveBeenCalled();
  });

  it("skips an engine whose instance runs another account", async () => {
    const environments: Record<string, string>[] = [{ CODEX_HOME: "C:\\Users\\me\\.codex-work" }, { Claude_Config_Dir: "C:\\Users\\me\\.claude-2" }, { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-work" }];
    for (const environment of environments) {
      const { check, refresh } = setup(reading(85, 13, NOW - 60 * 60_000), undefined, environment);
      expect(await check(CODEX)).toEqual({});
      expect(refresh).not.toHaveBeenCalled();
    }
    expect(await setup(reading(85, 13), undefined, { PATH: "C:\\bin" }).check(CODEX)).toHaveProperty("line");
  });

  it("says nothing for an unknown engine or no data", async () => {
    const { check, refresh } = setup();
    expect(await check("pnpm dev")).toEqual({});
    expect(refresh).not.toHaveBeenCalled();
    expect(await check(CODEX)).toEqual({});
    expect(refresh).toHaveBeenCalledWith("codex", undefined);
  });

  it("refreshes a reading over 5 min old before deciding", async () => {
    const stale = reading(38, 13, NOW - 5 * 60_000 - 1);
    const fresh = reading(85, 13, NOW);
    const { check, refresh, rateLimits, save } = setup(stale, vi.fn<Refresh>(async () => ({ report: fresh })));
    expect(await check(CODEX)).toEqual({ line: "Codex usage left: 5h 15% (resets 13:40), weekly 87%." });
    expect(refresh).toHaveBeenCalledWith("codex", stale);
    expect(rateLimits.get("codex")).toBe(fresh);
    expect(save).toHaveBeenCalledOnce();
    const recent = setup(reading(38, 13, NOW - 5 * 60_000));
    await recent.check(CODEX);
    expect(recent.refresh).not.toHaveBeenCalled();
  });

  it("decides on the reading it has when the refresh takes over 3 s", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    let land!: (value: { report?: RateLimitsReport }) => void;
    const { check, rateLimits } = setup(reading(85, 13, NOW - 10 * 60_000), vi.fn<Refresh>(() => new Promise((resolve) => { land = resolve; })));
    let settled = false;
    const result = check(CODEX).finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual({ line: "Codex usage left: 5h 15% (resets 13:40), weekly 87%." });
    const late = reading(38, 13, NOW);
    land({ report: late });
    await vi.waitFor(() => expect(rateLimits.get("codex")).toBe(late));
  });

  it("is wired to the bot's own spawn-usage route", () => {
    const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const route = source.slice(source.indexOf('path === "/api/internal/spawn-usage"'));
    expect(route.slice(0, route.indexOf("\n      }\n"))).toContain("spawnUsage(String(body.command ?? \"\"))");
  });
});

describe("a used-up reading", () => {
  it.each([[100, 40, "five_hour"], [40, 100, "seven_day"], [100, 100, "seven_day"], [40, 40, undefined]])("5h %s and weekly %s percent used gives %s", async (session, weekly, spent) => {
    expect((await setup(reading(session, weekly)).check(CODEX)).spent).toBe(spent);
  });

  it("counts only a fresh reading and a live window", async () => {
    expect((await setup(reading(100, 100, NOW - 6 * 60_000)).check(CODEX)).spent).toBeUndefined();
    expect((await setup(reading(100, 40, NOW - 60_000, NOW - 1)).check(CODEX)).spent).toBeUndefined();
  });
});

describe("createStaleRefresh", () => {
  it("refreshes every reading older than 5 minutes at once, each within the cap", async () => {
    vi.useFakeTimers({ now: NOW });
    const old = reading(10, 10, NOW - 6 * 60_000);
    const rateLimits: RateLimitsMap = new Map([["old", old], ["slow", old], ["new", reading(10, 10)]]);
    const refresh = vi.fn<Refresh>(async (id) => id === "slow" ? new Promise(() => {}) : { report: reading(20, 20, NOW) });
    const save = vi.fn();
    let done = false;
    const pending = createStaleRefresh({ rateLimits, save, refresh, now: () => NOW })(["old", "slow", "new", "missing"]).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(refresh.mock.calls.map(([id]) => id)).toEqual(["old", "slow"]);
    expect(rateLimits.get("old")?.windows[0].usedPercent).toBe(20);
    expect(rateLimits.get("slow")).toBe(old);
    expect(save).toHaveBeenCalledWith("old", reading(20, 20, NOW));
  });
});
