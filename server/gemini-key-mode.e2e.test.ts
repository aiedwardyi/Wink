import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { GEMINI_KEY_MODEL, GEMINI_KEY_MODEL_MOVED } from "./gemini-key-mode.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { harnessFetch as fetch, spawnHarness as spawn } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(SERVER_DIR, "..");
const CODEX_FIXTURE = JSON.parse(readFileSync(new URL("../test/fixtures/recorded/codex/rate-limits.json", import.meta.url), "utf8")).reply.rateLimits;

const NEON_LIMIT_ZERO =
  "agent executor error: generating and executing: Error 429, Message: You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://aistudio.google.com/docs/rate-limits. To monitor your current usage, head to: https://aistudio.google.com/rate-limit. * Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_input_token_count, limit: 0, model: gemini-4-neon, description: Generate content input tokens per day limit exceeded on Free Tier. See https://aistudio.google.com/docs/rate-limits. * Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0, model: gemini-4-neon, description: Generate content requests per day limit exceeded on Free Tier. * Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0, model: gemini-4-neon, description: Generate content requests per minute limit exceeded on Free Tier. * Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_input_token_count, limit: 0, model: gemini-4-neon, description: Generate content input tokens per minute limit exceeded on Free Tier. Please retry in 22h6m33.359904289s., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.Help links:[map[description:Learn more about Gemini API quotas url:https://ai.google.dev/gemini-api/docs/rate-limits]]] map[@type:type.googleapis.com/google.rpc.QuotaFailure violations:[map[description:Generate content input tokens per day limit exceeded on Free Tier. quotaDimensions:map[location:global model:gemini-4-neon] quotaId:GenerateContentInputTokensPerModelPerDay-FreeTier quotaMetric:generativelanguage.googleapis.com/generate_content_free_tier_input_token_count]]] map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:79593s]]";

const FREE_DAILY_SPENT =
  "agent executor error: generating and executing: Error 429, Message: You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://aistudio.google.com/docs/rate-limits. * Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 20, model: gemini-4-hydrogen, description: Generate content requests per day limit exceeded on Free Tier. See https://aistudio.google.com/docs/rate-limits. Please retry in 22h6m33.359904289s., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.QuotaFailure violations:[map[description:Generate content requests per day limit exceeded on Free Tier. quotaDimensions:map[location:global model:gemini-4-hydrogen] quotaId:GenerateRequestsPerDayPerProjectPerModel-FreeTier quotaMetric:generativelanguage.googleapis.com/generate_content_free_tier_requests quotaValue:20]]] map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:79593s]]";

const STUB_AGY_SCRIPT = `
import { appendFileSync, existsSync, readFileSync } from "node:fs";
const argv = process.argv.slice(2);
if (argv.includes("--version")) { console.log("1.5.29"); process.exit(0); }
if (argv[0] === "models") { process.exit(1); }
if (argv.includes("-p") && argv[argv.indexOf("-p") + 1] === "/usage") {
  process.stderr.write("/usage is not available with a Gemini API key\\n");
  process.exit(2);
}
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const raw = Buffer.concat(chunks).toString("utf8").trim();
const first = raw.split(/\\r?\\n/).find((line) => line.trim());
const prompt = first ? JSON.parse(first).message?.content ?? "" : "";
if (!prompt) process.exit(0);
const model = argv.includes("--model") ? argv[argv.indexOf("--model") + 1] : "";
const rule = process.env.STUB_AGY_RULE_FILE && existsSync(process.env.STUB_AGY_RULE_FILE)
  ? JSON.parse(readFileSync(process.env.STUB_AGY_RULE_FILE, "utf8"))
  : {};
if (process.env.STUB_AGY_LOG) {
  appendFileSync(process.env.STUB_AGY_LOG, JSON.stringify({ model, key: process.env.GEMINI_API_KEY ?? "", prompt }) + "\\n");
}
const conv = "conv-" + (model || "default") + "-" + process.pid;
const out = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
out({ event: "init", conversation_id: conv, init: { cwd: process.cwd(), tools: [] } });
const usage = { input_tokens: 10, output_tokens: 5, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 15 };
let error;
let response = "";
if (rule.mode === "free-neon-zero") {
  if (model.startsWith("gemini-4-neon")) error = rule.neonError;
  else response = "answer from " + model;
} else if (rule.mode === "free-daily-spent") {
  error = rule.dailyError;
} else if (rule.mode === "paid-neon") {
  response = "paid answer from " + model;
} else {
  response = "ok from " + model;
}
if (!error) {
  out({ event: "step_update", conversation_id: conv, step_update: { conversation_id: conv, step_index: 0, state: "DONE", step_type: "agent_response", text_delta: response, usage } });
}
out({
  event: "result",
  conversation_id: conv,
  result: { conversation_id: conv, status: error ? "ERROR" : "SUCCESS", response, error, duration_seconds: 0.1, num_turns: 1, usage },
});
process.exit(0);
`;

const botSchema = z.object({
  id: z.string(),
  threadId: z.string(),
  busy: z.boolean().optional(),
  modelSelection: z.object({ instanceId: z.string(), model: z.string(), mode: z.string().optional() }).passthrough(),
}).passthrough();

const callSchema = z.object({ model: z.string(), key: z.string(), prompt: z.string() });

type ApiBody =
  | { name: string }
  | { modelSelection: { instanceId: string; model: string; mode: string } }
  | { text: string; threadId: string; actedAt: number };

interface FixtureInstance {
  driver: string;
  displayName: string;
  config: { cli: string; fullAuto?: boolean };
  environment: Record<string, string>;
}

interface FixtureInstances {
  deskGemini: FixtureInstance;
  deskCodex?: FixtureInstance;
}

interface FixtureConfig {
  gemini: { apiKey: string; chatAuth: "key" };
  features: { memoryNotes: boolean };
  usageOrder?: { orders: { engines: string[] } };
  instances: FixtureInstances;
}

const messageSchema = z.object({
  id: z.string(),
  role: z.string(),
  kind: z.string(),
  text: z.string().optional(),
  tool: z.object({
    name: z.string(),
    ok: z.boolean().optional(),
    usageLimit: z.object({ resetsAt: z.number().nullable(), model: z.boolean().optional() }).optional(),
    usageWait: z.object({ state: z.string(), account: z.string().optional(), resumesAt: z.number().nullable().optional() }).passthrough().optional(),
  }).passthrough().optional(),
}).passthrough();

let child: ChildProcess | undefined;
let home = "";

afterEach(async () => {
  if (child?.connected) child.send("shutdown");
  await waitForExit(child, { signal: "SIGTERM" });
  child = undefined;
  if (home) removeTestData(home);
  home = "";
});

async function startServer(opts: { apiKey: string; mode: "free-neon-zero" | "free-daily-spent" | "paid-neon"; withCodex?: boolean }) {
  const port = await freePortBlock([0, 1]);
  home = createFixtureHome("omb-gemini-free-key-");
  const dir = join(home, ".orbit");
  mkdirSync(dir, { recursive: true });
  const stubCli = join(home, "stub-agy.mjs");
  const ruleFile = join(home, "rule.json");
  const logFile = join(home, "calls.jsonl");
  writeFileSync(stubCli, STUB_AGY_SCRIPT);
  writeFileSync(ruleFile, JSON.stringify({ mode: opts.mode, neonError: NEON_LIMIT_ZERO, dailyError: FREE_DAILY_SPENT }));

  const codexTurns = join(home, "plan.json.turns");
  const instances: FixtureInstances = {
    deskGemini: {
      driver: "antigravityAgent",
      displayName: "Gemini",
      config: { cli: `"${process.execPath}" "${stubCli}"`, fullAuto: true },
      environment: { STUB_AGY_RULE_FILE: ruleFile, STUB_AGY_LOG: logFile },
    },
  };
  if (opts.withCodex) {
    const codexHome = join(home, ".codex");
    mkdirSync(codexHome, { recursive: true });
    const claims = Buffer.from(JSON.stringify({ sub: "codex-sub", email: "fixture@example.test", name: "Codex Fixture", iat: 1 })).toString("base64url");
    writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { id_token: `x.${claims}.x` } }));
    const reset = Math.ceil((Date.now() + 3_600_000) / 1000);
    const planFile = join(home, "plan.json");
    writeFileSync(planFile, JSON.stringify({
      ...CODEX_FIXTURE,
      primary: { ...CODEX_FIXTURE.primary, windowDurationMins: 300, usedPercent: 5, resetsAt: reset },
      secondary: { ...CODEX_FIXTURE.primary, usedPercent: 10, resetsAt: reset + 604800 },
    }));
    instances.deskCodex = {
      driver: "codex",
      displayName: "Codex",
      config: { cli: join(SERVER_DIR, "testing", "fake-codex-app-server.ts") },
      environment: { FAKE_CODEX_PROFILES: "1", CODEX_HOME: codexHome, FAKE_CODEX_MODE: "bench-quiet", FAKE_CODEX_PLAN: planFile },
    };
  }

  const fixtureConfig: FixtureConfig = {
    gemini: { apiKey: opts.apiKey, chatAuth: "key" },
    features: { memoryNotes: false },
    instances,
  };
  if (opts.withCodex) fixtureConfig.usageOrder = { orders: { engines: ["deskGemini", "deskCodex"] } };
  writeFileSync(join(dir, "config.json"), JSON.stringify(fixtureConfig));

  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1) };
  delete env.GEMINI_API_KEY;
  let stderr = "";
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], { cwd: ROOT, env, windowsHide: true });
  child.stderr?.on("data", (chunk) => { stderr += chunk; });

  const origin = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 25_000;
  for (;;) {
    try {
      const res = await fetch(`${origin}/api/health`);
      if (res.ok) break;
    } catch { /* booting */ }
    if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
    await new Promise((r) => setTimeout(r, 100));
  }

  const api = async (method: "GET" | "POST" | "PATCH", path: string, body?: ApiBody) => {
    const init: RequestInit = { method };
    if (body !== undefined) {
      init.headers = { "content-type": "application/json" };
      init.body = JSON.stringify(body);
    }
    const res = await fetch(`${origin}${path}`, init);
    return { status: res.status, body: await res.json() };
  };
  await api("GET", "/api/instances?refresh=1");
  const createBot = async (name: string, model: string) => {
    const created = z.object({ bot: botSchema }).parse((await api("POST", "/api/bots", { name })).body).bot;
    expect((await api("PATCH", `/api/bots/${created.id}`, { modelSelection: { instanceId: "deskGemini", model, mode: "pinned" } })).status).toBe(200);
    return created;
  };
  const send = async (botId: string, threadId: string, text: string) => {
    expect((await api("POST", `/api/bots/${botId}/messages`, { text, threadId, actedAt: Date.now() })).status).toBeLessThan(300);
  };
  const botOf = async (botId: string) => {
    const bots = z.object({ bots: z.array(botSchema) }).parse((await api("GET", "/api/bots?messages=0")).body).bots;
    return bots.find((b) => b.id === botId)!;
  };
  const messagesOf = async (threadId: string) =>
    z.object({ messages: z.array(messageSchema) }).parse((await api("GET", `/api/threads/${threadId}/messages`)).body).messages;
  const calls = () => existsSync(logFile)
    ? readFileSync(logFile, "utf8").trim().split(/\r?\n/).filter(Boolean).map((line) => callSchema.parse(JSON.parse(line)))
    : [];

  return { api, createBot, send, botOf, messagesOf, calls, codexTurns };
}

describe("Gemini key-mode free-tier quota handling", () => {
  it("moves off a limit: 0 model via keyMove, answers once on Hydrogen with no raw error, and holds for that key", { timeout: 60_000 }, async () => {
    const s = await startServer({ apiKey: "fake-free-key-neon-zero", mode: "free-neon-zero" });
    const bot = await s.createBot("Nova", "gemini-4-neon-high");
    await s.send(bot.id, bot.threadId, "hello from free key");

    await vi.waitFor(async () => {
      const current = await s.botOf(bot.id);
      expect(current.busy).toBeFalsy();
      const rows = await s.messagesOf(bot.threadId);
      expect(rows.some((m) => m.tool?.ok === false || (m.role === "bot" && m.kind === "text"))).toBe(true);
    }, { timeout: 25_000, interval: 150 });

    const rows = await s.messagesOf(bot.threadId);
    expect((await s.botOf(bot.id)).modelSelection.model).toBe(GEMINI_KEY_MODEL);
    expect(rows.filter((m) => m.role === "user")).toHaveLength(1);
    expect(rows.filter((m) => m.kind === "activity" && m.tool?.name === GEMINI_KEY_MODEL_MOVED && m.tool.ok === true)).toHaveLength(1);
    expect(rows.filter((m) => m.tool?.ok === false)).toEqual([]);
    expect(rows.some((m) => m.role === "bot" && m.kind === "text" && m.text?.includes(`answer from ${GEMINI_KEY_MODEL}`))).toBe(true);
    expect(s.calls().map((c) => c.model)).toEqual(["gemini-4-neon-high", GEMINI_KEY_MODEL]);

    // A later pick of the same model on the same key moves without another failed call.
    expect((await s.api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "deskGemini", model: "gemini-4-neon-high", mode: "pinned" } })).status).toBe(200);
    await s.send(bot.id, bot.threadId, "second try on neon");

    await vi.waitFor(async () => {
      const current = await s.botOf(bot.id);
      expect(current.busy).toBeFalsy();
      const after = await s.messagesOf(bot.threadId);
      expect(after.filter((m) => m.role === "bot" && m.kind === "text" && m.text?.includes(`answer from ${GEMINI_KEY_MODEL}`))).toHaveLength(2);
    }, { timeout: 25_000, interval: 150 });

    expect((await s.botOf(bot.id)).modelSelection.model).toBe(GEMINI_KEY_MODEL);
    expect(s.calls().map((c) => c.model)).toEqual(["gemini-4-neon-high", GEMINI_KEY_MODEL, GEMINI_KEY_MODEL]);

    // Another bot on the same key also moves without another failed call.
    const secondBot = await s.createBot("Orion", "gemini-4-neon-medium");
    await s.send(secondBot.id, secondBot.threadId, "second bot on same key");
    await vi.waitFor(async () => {
      const current = await s.botOf(secondBot.id);
      expect(current.busy).toBeFalsy();
      const after = await s.messagesOf(secondBot.threadId);
      expect(after.some((m) => m.role === "bot" && m.kind === "text" && m.text?.includes(`answer from ${GEMINI_KEY_MODEL}`))).toBe(true);
    }, { timeout: 25_000, interval: 150 });
    expect((await s.botOf(secondBot.id)).modelSelection.model).toBe(GEMINI_KEY_MODEL);
    expect(s.calls().map((c) => c.model)).toEqual(["gemini-4-neon-high", GEMINI_KEY_MODEL, GEMINI_KEY_MODEL, GEMINI_KEY_MODEL]);
  });

  it("puts a spent free daily limit (> 0) on the usage-limit path with RetryInfo comeback time", { timeout: 60_000 }, async () => {
    const before = Date.now();
    const s = await startServer({ apiKey: "fake-free-key-daily", mode: "free-daily-spent" });
    const bot = await s.createBot("Nova", GEMINI_KEY_MODEL);
    await s.send(bot.id, bot.threadId, "daily check");

    const errorRow = await vi.waitFor(async () => {
      const current = await s.botOf(bot.id);
      if (current.busy) throw new Error("still busy");
      const found = (await s.messagesOf(bot.threadId)).find((m) => m.kind === "activity" && m.tool?.ok === false);
      if (!found?.tool) throw new Error("no error row yet");
      return found.tool;
    }, { timeout: 25_000, interval: 150 });

    expect(errorRow.usageLimit).toBeDefined();
    expect(errorRow.usageLimit?.resetsAt).toBeTypeOf("number");
    expect(errorRow.usageLimit!.resetsAt!).toBeGreaterThanOrEqual(before + 79_500_000);
    expect(errorRow.usageLimit!.resetsAt!).toBeLessThanOrEqual(Date.now() + 79_700_000);
    expect(errorRow.usageWait).toBeUndefined();
  });

  it("continues on the next available sign-in when a key's free daily limit (> 0) is used up", { timeout: 60_000 }, async () => {
    const s = await startServer({ apiKey: "fake-free-key-handoff", mode: "free-daily-spent", withCodex: true });
    const bot = await s.createBot("Nova", GEMINI_KEY_MODEL);
    await s.send(bot.id, bot.threadId, "continue on codex please");

    await vi.waitFor(async () => {
      const rows = await s.messagesOf(bot.threadId);
      const handoff = rows.find((m) => m.tool?.usageWait?.state === "finished");
      if (!handoff) throw new Error("handoff not finished yet");
      return handoff;
    }, { timeout: 25_000, interval: 150 });

    const current = await s.botOf(bot.id);
    expect(current.modelSelection.instanceId).toBe("deskCodex");
    const rows = await s.messagesOf(bot.threadId);
    expect(rows.filter((m) => m.role === "user")).toHaveLength(1);
    expect(rows.find((m) => m.tool?.ok === false)?.tool?.usageWait?.account).toBe("fixture@example.test");
    expect(existsSync(s.codexTurns)).toBe(true);
    expect(readFileSync(s.codexTurns, "utf8").split("continue on codex please")).toHaveLength(2);
  });

  it("keeps a paid key that answers on Neon on Neon with no moved line", { timeout: 60_000 }, async () => {
    const s = await startServer({ apiKey: "fake-paid-key-neon", mode: "paid-neon" });
    const bot = await s.createBot("Nova", "gemini-4-neon-high");
    await s.send(bot.id, bot.threadId, "paid neon request");

    await vi.waitFor(async () => {
      const current = await s.botOf(bot.id);
      expect(current.busy).toBeFalsy();
      const rows = await s.messagesOf(bot.threadId);
      expect(rows.some((m) => m.role === "bot" && m.kind === "text" && m.text?.includes("paid answer from gemini-4-neon-high"))).toBe(true);
    }, { timeout: 25_000, interval: 150 });

    const rows = await s.messagesOf(bot.threadId);
    expect((await s.botOf(bot.id)).modelSelection.model).toBe("gemini-4-neon-high");
    expect(rows.some((m) => m.tool?.name === GEMINI_KEY_MODEL_MOVED)).toBe(false);
    expect(rows.filter((m) => m.tool?.ok === false)).toEqual([]);
    expect(s.calls().map((c) => c.model)).toEqual(["gemini-4-neon-high"]);
  });
});
