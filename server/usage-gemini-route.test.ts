// A real server with a fake agy: Gemini's Usage row follows what `agy -p /usage` says, switching between a
// plan, an API key / Cloud login and a signed-out CLI without a restart, while Connections' view of the
// instance (its snapshot) never moves.
import type { ChildProcess } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import type { UsageBoard } from "../src/lib/usage-board.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { spawnHarness as spawn, harnessFetch as fetch } from "./testing/harness-auth.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";
import { usageStatusText } from "./usage-status.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(SERVER_DIR, "..");
const FAKE_AGY_CLI = join(SERVER_DIR, "testing", "fake-agy-cli.ts");
const FAKE_CLAUDE_CLI = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const LIVE = join(SERVER_DIR, "testing", "fixtures", "agy-usage-live.jsonl");
// The fake's stand-in for Google's link (the real one carries a sign-in token).
const VERIFY_LINK = "https://accounts.google.com/v3/signin/continue?plt=DUMMY-PLT&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini&sarp=1&scc=1&flowName=GlifWebSignIn&authuser";

const refreshSchema = z.object({
  report: z.object({ windows: z.array(z.object({ id: z.string(), usedPercent: z.number() })) }).optional(),
  error: z.string().optional(),
});
const boardSchema = z.object({
  engines: z.array(z.object({ engine: z.string(), accounts: z.array(z.object({ id: z.string(), windows: z.array(z.object({ id: z.string(), usedPercent: z.number() })) })) })),
});
const instancesSchema = z.object({ instances: z.array(z.object({ instanceId: z.string(), snapshot: z.unknown(), rateLimits: z.unknown().optional() }).passthrough()) });

let child: ChildProcess;
let home: string;
let modeFile: string;
let claudeAuthFile: string;
let port = 0;
let stderr = "";
let before: unknown;
const origin = () => `http://127.0.0.1:${port}`;
const get = async (path: string) => (await fetch(`${origin()}${path}`)).json();
const refresh = async () => refreshSchema.parse(await (await fetch(`${origin()}/api/usage/refresh/gemini?fresh=1`, { method: "POST" })).json());
const geminiWindows = async () => {
  const board = boardSchema.parse(await get("/api/usage/board"));
  const accounts = board.engines.filter((engine) => engine.engine === "gemini").flatMap((engine) => engine.accounts);
  return accounts.find((account) => account.id === "gemini")?.windows ?? null;
};
const settled = async () => {
  for (let i = 0; i < 100; i++) {
    const snapshot = z.object({ state: z.string() }).passthrough().parse(await connections());
    if (snapshot.state !== "checking") return snapshot;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Gemini never left the checking state");
};
const connections = async () => instancesSchema.parse(await get("/api/instances")).instances.find((instance) => instance.instanceId === "gemini")?.snapshot;
const setMode = (mode: string) => writeFileSync(modeFile, mode);
const signClaude = (email?: string) => writeFileSync(claudeAuthFile, JSON.stringify(email
  ? { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", email } : { loggedIn: false, authMethod: "none", apiProvider: "firstParty" }));

beforeAll(async () => {
  port = await freePortBlock([0, 1], 24_300, 2_000);
  home = createFixtureHome("omb-usage-gemini-route-");
  mkdirSync(join(home, ".orbit"), { recursive: true });
  modeFile = join(home, "agy-usage-mode");
  setMode("plan");
  claudeAuthFile = join(home, "claude-auth.json");
  signClaude("alice@example.test");
  copyFileSync(LIVE, join(home, "agy-usage-live.jsonl"));
  // A saved agy sign-in, and the sign-in agy logged an hour ago: Gemini reads signed in, as for a real user.
  const logs = join(home, ".gemini", "antigravity-cli", "log");
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "not-a-token");
  const at = new Date(Date.now() - 3_600_000);
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  const day = `${pad(at.getMonth() + 1)}${pad(at.getDate())}`;
  const time = [at.getHours(), at.getMinutes(), at.getSeconds()].map((value) => pad(value)).join("");
  writeFileSync(join(logs, `cli-${at.getFullYear()}${day}_${time}.log`),
    `I${day} ${time.slice(0, 2)}:${time.slice(2, 4)}:${time.slice(4)}.000000       1 server_oauth.go:221] applyAuthResult: email=ed@example.com, authMethod=consumer, quotaProject=\n`);
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({
    instances: {
      gemini: {
        driver: "antigravityAgent",
        displayName: "Fixture Gemini",
        environment: { FAKE_AGY_USAGE_MODE_FILE: modeFile, FAKE_AGY_USAGE_FIXTURE: join(home, "agy-usage-live.jsonl") },
        config: { cli: FAKE_AGY_CLI },
      },
      claude: { driver: "claudeAgent", displayName: "Fixture Claude", environment: { FAKE_CLAUDE_AUTH_FILE: claudeAuthFile }, config: { cli: FAKE_CLAUDE_CLI } },
    },
    // A key saved beside the sign-in: chat stays on the login until the user picks the key.
    gemini: { apiKey: "fake-gemini-key", chatAuth: "login" },
  }));
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1) };
  if (process.env.PATH) env.PATH = process.env.PATH;
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], { cwd: ROOT, env, windowsHide: true });
  child.stderr?.on("data", (chunk) => { stderr += chunk; });
  const deadline = Date.now() + 20_000;
  for (;;) {
    try { if ((await fetch(`${origin()}/api/health`)).ok) break; } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
    await new Promise((r) => setTimeout(r, 150));
  }
  // Every case starts from Gemini settled, so any one of them runs alone.
  before = await settled();
}, 30_000);

afterAll(async () => {
  await waitForExit(child, { signal: "SIGTERM" });
  removeTestData(home);
});

describe("Gemini usage follows the login, not a restart", () => {
  it("plan, then ADC, then API key, then plan again: bars appear, clear, and come back; Connections never moves", async () => {
    expect(await geminiWindows()).toEqual([]);

    setMode("plan");
    const plan = await refresh();
    expect(plan.report?.windows.map((window) => [window.id, window.usedPercent])).toEqual([["five_hour", 30], ["seven_day", 8.7]]);
    expect((await geminiWindows())?.map((window) => window.id)).toEqual(["five_hour", "seven_day"]);
    expect(await connections()).toEqual(before);

    // A timeout or any other transient failure keeps the plan user's bars.
    setMode("transient");
    const transient = await refresh();
    expect(transient.error).toBe("Could not refresh Antigravity limits");
    expect(transient.report?.windows).toHaveLength(2);
    expect(await geminiWindows()).toHaveLength(2);
    expect(await connections()).toEqual(before);

    // Cloud ADC (exit 1, "authentication required"): agy cannot authenticate, so no stale plan bar either.
    setMode("adc");
    const adc = await refresh();
    expect(adc.report).toBeUndefined();
    expect(adc.error).toBeUndefined();
    expect(await geminiWindows()).toEqual([]);
    expect(await connections()).toEqual(before);

    setMode("plan");
    expect((await refresh()).report?.windows).toHaveLength(2);
    expect(await connections()).toEqual(before);

    // agy's definitive "not available with a Gemini API key" (exit 2): no row content, no sentence, no stale bar.
    setMode("apikey");
    const apiKey = await refresh();
    expect(apiKey.report).toBeUndefined();
    expect(apiKey.error).toBeUndefined();
    expect(await geminiWindows()).toEqual([]);
    expect(await connections()).toEqual(before);

    setMode("plan");
    expect((await refresh()).report?.windows).toHaveLength(2);
    expect(await geminiWindows()).toHaveLength(2);
    expect(await connections()).toEqual(before);
  }, 60_000);

  it("a signed-out CLI never shows a bar it did not just read", async () => {
    expect(await geminiWindows()).toHaveLength(2);
    setMode("signedout");
    const result = await refresh();
    expect(result.report).toBeUndefined();
    expect(result.error).toBeUndefined();
    expect(await geminiWindows()).toEqual([]);
    expect(await connections()).toEqual(before);
  }, 30_000);

  it("a live account switch or sign-out keeps Instances and Usage answering, and Gemini's Connections row still", async () => {
    for (const email of ["bravo@example.test", undefined, "alice@example.test"]) {
      signClaude(email);
      const instances = await fetch(`${origin()}/api/instances?refresh=1`);
      expect(instances.status).toBe(200);
      const claude = instancesSchema.parse(await instances.json()).instances.find((instance) => instance.instanceId === "claude")?.snapshot;
      expect(claude).toMatchObject(email ? { authenticated: true, account: email } : { authenticated: false });
      expect((await fetch(`${origin()}/api/usage/board`)).status).toBe(200);
      expect((await fetch(`${origin()}/api/instances`)).status).toBe(200);
      expect(await connections()).toEqual(before);
    }
  }, 30_000);

  it("an account Google holds: Usage and usage_status say verify with Google's link, and the next good read brings the bars back", async () => {
    const gemini = async () => {
      // SAFETY: /api/usage/board answers with the server's own UsageBoard (server/usage-board.ts read()).
      const board = await get("/api/usage/board") as UsageBoard;
      return { account: board.engines.find((engine) => engine.engine === "gemini")?.accounts.find((account) => account.id === "gemini"), text: usageStatusText(board, "UTC") };
    };
    expect((await gemini()).account?.windows).toEqual([]);
    for (const mode of ["verify-body", "verify"]) {
      setMode(mode);
      const held = await refresh();
      const { account, text } = await gemini();
      expect(text).not.toContain("- Gemini 1 (Main): no usage report yet");
      expect(text).toContain(`- Gemini 1 (Main): verify your account at ${VERIFY_LINK}`);
      expect(account).toMatchObject({ signIn: "verify", verifyUrl: VERIFY_LINK });
      expect(held.error).toBeUndefined();
      expect(await connections()).toEqual(before);

      setMode("plan");
      expect((await refresh()).report?.windows).toHaveLength(2);
      const allowed = await gemini();
      expect(allowed.account).toMatchObject({ signIn: "ready", windows: [{ id: "five_hour" }, { id: "seven_day" }] });
      expect(allowed.account?.poolWindows?.map(window => window.id)).toEqual(["gemini:five_hour", "gemini:seven_day", "3p:five_hour", "3p:seven_day"]);
      expect(allowed.account?.verifyUrl).toBeUndefined();
      expect(allowed.text).toContain("- Gemini 1 (Main): Gemini Models 5h 70% left");
      expect(allowed.text).toContain("; Gemini Models 7d 91% left");
      expect(allowed.text).toContain("; Claude and GPT models 5h 100% left");
      expect(allowed.text).toContain("; Claude and GPT models 7d 100% left");
      setMode("signedout");
      await refresh();
    }
  }, 60_000);
  it("an account Google holds that moves to its API key drops Verify, and back on the login Google's check shows again", async () => {
    const gemini = async () => {
      // SAFETY: /api/usage/board answers with the server's own UsageBoard (server/usage-board.ts read()).
      const board = await get("/api/usage/board") as UsageBoard;
      return board.engines.find((engine) => engine.engine === "gemini")?.accounts.find((account) => account.id === "gemini");
    };
    const chatAuth = async (mode: "login" | "key") => expect((await fetch(`${origin()}/api/config`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ gemini: { chatAuth: mode } }),
    })).status).toBe(200);
    setMode("verify");
    await refresh();
    expect(await gemini()).toMatchObject({ signIn: "verify", verifyUrl: VERIFY_LINK });
    try {
      // An API key needs no Google account check.
      await chatAuth("key");
      expect((await gemini())?.signIn).toBe("ready");
      await refresh();
      const keyed = await gemini();
      expect(keyed?.signIn).toBe("ready");
      expect(keyed?.verifyUrl).toBeUndefined();
    } finally {
      await chatAuth("login");
    }
    await refresh();
    expect(await gemini()).toMatchObject({ signIn: "verify", verifyUrl: VERIFY_LINK });
  }, 60_000);
  it("an account Google holds that agy then reads on an API key drops Verify", async () => {
    const gemini = async () => {
      // SAFETY: /api/usage/board answers with the server's own UsageBoard (server/usage-board.ts read()).
      const board = await get("/api/usage/board") as UsageBoard;
      return { account: board.engines.find((engine) => engine.engine === "gemini")?.accounts.find((account) => account.id === "gemini"), text: usageStatusText(board, "UTC") };
    };
    setMode("verify");
    await refresh();
    expect((await gemini()).account).toMatchObject({ signIn: "verify", verifyUrl: VERIFY_LINK });
    // agy's own "not available with a Gemini API key" (exit 2), with nothing changed in Settings.
    setMode("apikey");
    expect((await refresh()).error).toBeUndefined();
    const { account, text } = await gemini();
    expect(account?.signIn).toBe("ready");
    expect(account?.verifyUrl).toBeUndefined();
    expect(text).not.toContain("verify your account");
    expect(await connections()).toEqual(before);
  }, 60_000);
});
