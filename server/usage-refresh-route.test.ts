import type { ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { spawnHarness as spawn, harnessFetch as fetch } from "./testing/harness-auth.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(SERVER_DIR, "..");
const FAKE_CLAUDE_CLI = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const FAKE_MSP_CLI = join(SERVER_DIR, "testing", "fake-msp-cli.ts");

const windowSchema = z.object({ id: z.string(), usedPercent: z.number() }).passthrough();
const reportSchema = z.object({
  observedAt: z.string(),
  windows: z.array(windowSchema),
});
const timedReportSchema = reportSchema.extend({ ageMs: z.number().nonnegative() });
const refreshSchema = z.object({
  instanceId: z.string(),
  report: timedReportSchema.optional(),
  error: z.string().optional(),
  retryInMs: z.number().nonnegative(),
  status: z.enum(["fresh", "retained", "no_observation", "transport_error", "auth_error"]).optional(),
});
const instanceSchema = z.object({
  instanceId: z.string(),
  models: z.object({ default: z.string() }),
  rateLimits: timedReportSchema.optional(),
}).passthrough();
const instancesSchema = z.object({ instances: z.array(instanceSchema) });
const botSchema = z.object({ bot: z.object({ id: z.string() }).passthrough() });

const museUsage = {
  observedAtMs: 1_790_000_000_000,
  tier: "pro",
  window: { usedPercent: 22, windowDurationMins: 300, resetsAtMs: 1_790_000_000_000 },
  weekly: { usedPercent: 61, resetsAtMs: 1_790_172_800_000 },
};

interface RefreshRouteBody {
  modelSelection?: { instanceId: string; model: string };
  text?: string;
}

let child: ChildProcess;
let home: string;
let port = 0;
let stderr = "";
const origin = () => `http://127.0.0.1:${port}`;

const api = async (method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: RefreshRouteBody) => {
  const init: RequestInit = { method };
  if (body) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${origin()}${path}`, init);
  return { status: res.status, body: await res.json() };
};

const findHappy = async () => {
  const listed = instancesSchema.parse((await api("GET", "/api/instances")).body);
  const happy = listed.instances.find((instance) => instance.instanceId === "claudeHappy");
  if (!happy) throw new Error("claudeHappy missing");
  return happy;
};

beforeAll(async () => {
  port = await freePortBlock([0, 1], 24_100, 2_000);
  home = createFixtureHome("omb-usage-refresh-route-");
  mkdirSync(join(home, ".orbit"), { recursive: true });
  const reset = new Date(Date.now() + 3_600_000).toISOString();
  writeFileSync(join(home, "claude-usage.json"), JSON.stringify({ rate_limits_available: true, rate_limits: {
    five_hour: { utilization: 42, resets_at: reset }, seven_day: { utilization: 19, resets_at: reset },
  } }));
  writeFileSync(
    join(home, ".orbit", "config.json"),
    JSON.stringify({
      instances: {
        claudeHappy: {
          driver: "claudeAgent",
          displayName: "Fixture Claude Happy",
          environment: { FAKE_CLAUDE_MODE: "happy", CLAUDE_CODE_OAUTH_TOKEN: "fixture-oauth", FAKE_CLAUDE_GET_USAGE: join(home, "claude-usage.json") },
          config: { cli: FAKE_CLAUDE_CLI },
        },
        museFresh: {
          driver: "museAgent",
          displayName: "Fixture Muse Fresh",
          environment: { META_API_KEY: "fixture-meta-key", FAKE_MSP_USAGE: JSON.stringify({ usage: museUsage }) },
          config: { cli: FAKE_MSP_CLI },
        },
        museEmpty: {
          driver: "museAgent",
          displayName: "Fixture Muse Empty",
          environment: { META_API_KEY: "fixture-meta-key", FAKE_MSP_USAGE: JSON.stringify({}) },
          config: { cli: FAKE_MSP_CLI },
        },
        museAuth: {
          driver: "museAgent",
          displayName: "Fixture Muse Auth",
          environment: { META_API_KEY: "fixture-meta-key", FAKE_MSP_MODE: "usage-auth" },
          config: { cli: FAKE_MSP_CLI },
        },
        museTransport: {
          driver: "museAgent",
          displayName: "Fixture Muse Transport",
          environment: { META_API_KEY: "fixture-meta-key", FAKE_MSP_MODE: "usage-transport" },
          config: { cli: FAKE_MSP_CLI },
        },
      },
    }),
  );

  const env: NodeJS.ProcessEnv = {
    HOME: home,
    USERPROFILE: home,
    OMB_PORT: String(port),
    OMB_WEBHOOK_PORT: String(port + 1),
    FAKE_CLAUDE_RATE_LIMITS: "1",
  };
  if (process.env.PATH) env.PATH = process.env.PATH;
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;

  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    cwd: ROOT,
    env,
    windowsHide: true,
  });
  child.stderr?.on("data", (chunk) => {
    stderr += chunk;
  });

  const deadline = Date.now() + 20_000;
  for (;;) {
    try {
      const res = await fetch(`${origin()}/api/health`);
      if (res.ok) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}, 30_000);

afterAll(async () => {
  await waitForExit(child, { signal: "SIGTERM" });
  removeTestData(home);
});

describe("usage refresh throttle vs runtime reports", () => {
  it("keeps a newer runtime report when a second refresh hits the 30s cache", async () => {
    const first = refreshSchema.parse((await api("POST", "/api/usage/refresh/claudeHappy")).body);
    expect(first.error).toBeUndefined();
    if (!first.report) throw new Error("first refresh had no report");
    expect(first.report.windows.map((window) => window.usedPercent)).toEqual([42, 19]);
    const firstObserved = first.report.observedAt;

    const happy = await findHappy();
    const created = botSchema.parse((await api("POST", "/api/bots")).body);
    try {
      expect((await api("PATCH", `/api/bots/${created.bot.id}`, {
        modelSelection: { instanceId: "claudeHappy", model: happy.models.default },
      })).status).toBe(200);
      expect((await api("POST", `/api/bots/${created.bot.id}/messages`, { text: "how full is my week" })).status).toBe(202);
      await expect.poll(async () =>
        (await findHappy()).rateLimits?.windows.map((window) => `${window.id}=${window.usedPercent}`),
      ).toEqual(["five_hour=12", "seven_day=76"]);
      const afterTurn = reportSchema.parse((await findHappy()).rateLimits);
      expect(Date.parse(afterTurn.observedAt)).toBeGreaterThan(Date.parse(firstObserved));

      const second = refreshSchema.parse((await api("POST", "/api/usage/refresh/claudeHappy")).body);
      expect(reportSchema.parse(second.report)).toEqual(afterTurn);
      expect(reportSchema.parse((await findHappy()).rateLimits)).toEqual(afterTurn);
    } finally {
      await api("DELETE", `/api/bots/${created.bot.id}`);
    }
  });

  it("returns explicit Muse fresh and no-observation outcomes", async () => {
    const fresh = refreshSchema.parse((await api("POST", "/api/usage/refresh/museFresh")).body);
    expect(fresh.status).toBe("fresh");
    expect(fresh.error).toBeUndefined();
    expect(fresh.report?.windows.map((window) => window.usedPercent)).toEqual([22, 61]);

    const empty = refreshSchema.parse((await api("POST", "/api/usage/refresh/museEmpty")).body);
    expect(empty.status).toBe("no_observation");
    expect(empty.report).toBeUndefined();
    expect(empty.error).toBeUndefined();
  });

  it.each([
    ["museAuth", "auth_error", "Sign in again in Muse"],
    ["museTransport", "transport_error", "Could not refresh Muse limits"],
  ] as const)("keeps Muse %s failures explicit at the route", async (instanceId, status, error) => {
    const result = refreshSchema.parse((await api("POST", `/api/usage/refresh/${instanceId}`)).body);
    expect(result.status).toBe(status);
    expect(result.error).toBe(error);
    expect(result.report).toBeUndefined();
  });

  it("reads the provider again for a tapped refresh inside the cooldown", async () => {
    const auto = refreshSchema.parse((await api("POST", "/api/usage/refresh/claudeHappy")).body);
    const reset = new Date(Date.now() + 3_600_000).toISOString();
    writeFileSync(join(home, "claude-usage.json"), JSON.stringify({ rate_limits_available: true, rate_limits: {
      five_hour: { utilization: 28, resets_at: reset }, seven_day: { utilization: 7, resets_at: reset },
    } }));
    const cached = refreshSchema.parse((await api("POST", "/api/usage/refresh/claudeHappy")).body);
    expect(reportSchema.parse(cached.report)).toEqual(reportSchema.parse(auto.report));
    const path = join(home, ".claude.json");
    const saved = JSON.parse(readFileSync(path, "utf8"));
    const tap = () => api("POST", "/api/usage/refresh/claudeHappy?fresh=1");
    expect(reportSchema.parse(refreshSchema.parse((await tap()).body).report)).toEqual(reportSchema.parse(auto.report));
    expect(JSON.parse(readFileSync(path, "utf8")).cachedUsageUtilization).toEqual(saved.cachedUsageUtilization);
    saved.cachedUsageUtilization.fetchedAtMs -= 60_000;
    writeFileSync(path, JSON.stringify(saved));
    expect(refreshSchema.parse((await tap()).body).report?.windows.map((window) => window.usedPercent)).toEqual([28, 7]);
  });
});
