import { createHash } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, assert, expect, it, vi } from "vitest";
import { z } from "zod";

import { AccountService } from "./accounts.ts";
import type { JsonObject } from "./schema.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { harnessFetch, spawnHarness } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { openSse } from "./testing/sse.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";
import { TASK_RESUME_PROMPT } from "./turn-context.ts";

const hour = 3_600_000;
const marker = "continue the routine fixture";
const longSuffix = " tail-detail-past-two-hundred-chars " + "alpha ".repeat(40) + "end-marker";
const continuationNote = "Keep completed work. Verify uncertain external actions before repeating them.";
const fixture = JSON.parse(readFileSync(new URL("../test/fixtures/recorded/codex/rate-limits.json", import.meta.url), "utf8")).reply.rateLimits;
const cli = (file: string) => fileURLToPath(new URL("./testing/" + file, import.meta.url));
const read = (file: string) => existsSync(file) ? readFileSync(file, "utf8") : "";
const until = <T>(check: () => Promise<T>) => vi.waitFor(check, { timeout: 35_000, interval: 100 });
const pastDue = "Claude Code can't use your Claude subscription, usually because a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly), or use an Anthropic API key instead";
const planEnded = "Claude Code can't use your Claude subscription, usually because your organization's payment is past due, its plan has ended, or you don't have a seat that includes Claude Code · Ask an owner of your organization to check the plan at https://claude.ai/admin-settings/billing and your seat at https://claude.ai/admin-settings/members · Or use an Anthropic API key instead";

const botSchema = z.object({
  id: z.string(),
  threadId: z.string(),
  busy: z.boolean().optional(),
  modelSelection: z.object({ effort: z.string().optional(), model: z.string(), instanceId: z.string(), mode: z.string().optional() }),
});
const runSchema = z.object({
  id: z.string(),
  routineId: z.string(),
  routineName: z.string(),
  status: z.string(),
  manual: z.boolean().optional(),
  triggerSource: z.string().optional(),
  sourceThreadId: z.string().optional(),
  threadId: z.string().optional(),
  wake: z.boolean().optional(),
  wakeChat: z.boolean().optional(),
  error: z.string().optional(),
  output: z.string().optional(),
});
const messageSchema = z.object({
  id: z.string(),
  role: z.string(),
  kind: z.string(),
  text: z.string().optional(),
  turnStart: z.string().optional(),
  routineRun: z.object({ runId: z.string(), status: z.string(), error: z.string().optional() }).optional(),
  tool: z.object({
    name: z.string(),
    ok: z.boolean().optional(),
    usageWait: z.object({ state: z.string(), account: z.string().optional() }).optional(),
  }).optional(),
});
const promptEntrySchema = z.object({ text: z.string(), systemPrompt: z.string().nullable().optional() });
const answer = (folder: string, error?: string) => writeFileSync(join(folder, "reply.json"), JSON.stringify([
  ...(error ? [] : [{ type: "assistant", message: { content: [{ type: "text", text: "hello from fake claude" }] } }]),
  { type: "result", subtype: "success", is_error: Boolean(error), result: error ?? "hello from fake claude" },
]));
const promptEntries = (folder: string) => read(join(folder, "prompts")).trim().split("\n").filter(Boolean)
  .map((line) => promptEntrySchema.parse(JSON.parse(line)));
const asked = (folder: string, needle = marker) => promptEntries(folder).filter((entry) => entry.text.includes(needle)).length;

let home: string | undefined;
let child: ChildProcess | undefined;

async function stop() {
  if (child?.connected) child.send("shutdown");
  await waitForExit(child);
  child = undefined;
}

afterEach(async () => {
  await stop();
  if (home) removeTestData(home);
  home = undefined;
});

interface FixtureOptions {
  engine?: "claude" | "codex";
  alternatives?: number;
  full?: boolean;
  spent?: boolean;
  codexLimit?: boolean;
  codexEnded?: boolean;
  gate?: boolean;
  holdNext?: boolean;
  noReply?: boolean;
  gemini?: boolean;
  key?: boolean;
  engines?: string[];
  reserved?: string[];
  errors?: (string | undefined)[];
  pinned?: boolean;
  notifications?: boolean;
}

async function setup(options: FixtureOptions = {}) {
  const engine = options.engine ?? "claude";
  const pinned = options.pinned ?? true;
  home = createFixtureHome("routine-limit-");
  const dir = join(home, ".orbit");
  const codex = join(home, ".codex");
  const plan = join(home, "plan.json");
  const clock = join(home, "clock");
  const now = Date.now();
  const reset = Math.ceil((now + hour) / 1000);
  mkdirSync(dir, { recursive: true });
  mkdirSync(codex, { recursive: true });
  const claims = Buffer.from(JSON.stringify({ sub: "original", email: "fixture@example.test", name: "fixture-original", iat: 1 })).toString("base64url");
  writeFileSync(join(codex, "auth.json"), JSON.stringify(options.key ? { auth_mode: "apikey" } : { auth_mode: "chatgpt", tokens: { id_token: "x." + claims + ".x" } }));
  const week = { ...fixture.primary, usedPercent: options.spent || options.codexLimit ? 100 : 1, resetsAt: reset + 604800 };
  writeFileSync(plan, JSON.stringify({
    ...fixture,
    primary: { ...week, windowDurationMins: 300, usedPercent: 5 },
    secondary: week,
    ...(options.codexEnded && { planType: "free" }),
  }));

  const accounts = new AccountService(dir, () => ({ deskClaude: { driver: "claudeAgent" }, deskCodex: { driver: "codex" } }));
  const claude = join(home, ".claude");
  const profiles: { home: string; id: string }[] = [];
  const profile = (folder: string, email: string, fail: boolean, error?: string, holdDir = false) => {
    mkdirSync(folder, { recursive: true });
    const auth = join(folder, "status.json");
    const usageFile = join(folder, "usage.json");
    writeFileSync(auth, JSON.stringify({ loggedIn: true, email, authMethod: "claude.ai", configDirectory: folder }));
    const window = { utilization: options.full ? 100 : 4, resets_at: null };
    writeFileSync(usageFile, JSON.stringify({ rate_limits_available: true, rate_limits: { five_hour: window, seven_day: window } }));
    writeFileSync(join(folder, "fixture.json"), JSON.stringify({
      FAKE_CLAUDE_CLOCK: clock,
      FAKE_CLAUDE_MODE: fail ? (options.noReply ? "usage-limit-result" : "usage-limit-after-text") : "happy",
      FAKE_CLAUDE_AUTH_FILE: auth,
      FAKE_CLAUDE_GET_USAGE: usageFile,
      FAKE_USAGE_CALLS: join(folder, "reads"),
      FAKE_CLAUDE_PROMPT_LOG: join(folder, "prompts"),
      ...(holdDir && { FAKE_CLAUDE_HOLD_DIR: folder }),
      ...(options.errors && { FAKE_CLAUDE_REPLY_FIXTURE: join(folder, "reply.json") }),
    }));
    answer(folder, error);
  };
  profile(claude, "base@example.test", !options.errors, options.errors?.[0], true);
  for (let i = 0; i < (options.alternatives ?? 0); i++) {
    const slot = await accounts.add("deskClaude");
    const email = `slot${i}@example.test`;
    const slotError = options.errors?.[options.alternatives! - i];
    profile(slot.home, email, false, slotError, Boolean(options.holdNext));
    await accounts.identify(slot.id, createHash("sha256").update(email).digest("hex"));
    profiles.unshift(slot);
  }
  if (options.reserved?.length) writeFileSync(join(dir, "reserved-logins.json"), JSON.stringify(options.reserved));

  let codexSlot;
  if (options.codexLimit) {
    codexSlot = await accounts.add("deskCodex");
    const email = "other@example.test";
    const otherClaims = Buffer.from(JSON.stringify({ sub: "other", email })).toString("base64url");
    writeFileSync(join(codexSlot.home, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { id_token: "x." + otherClaims + ".x" } }));
    await accounts.identify(codexSlot.id, createHash("sha256").update(email).digest("hex"));
    const otherPlan = join(codexSlot.home, "plan.json");
    const limits = JSON.parse(read(plan));
    delete limits.planType;
    limits.secondary.usedPercent = 20;
    writeFileSync(otherPlan, JSON.stringify(limits));
    writeFileSync(join(codexSlot.home, "fixture.json"), JSON.stringify({ FAKE_CODEX_PLAN: otherPlan, FAKE_CODEX_EMAIL: email }));
  }
  if (options.codexEnded) {
    const limits = JSON.parse(read(plan));
    limits.secondary.usedPercent = 1;
    limits.planType = "free";
    writeFileSync(plan, JSON.stringify(limits));
  }
  if (options.gate) writeFileSync(join(codex, "fixture.json"), JSON.stringify({ FAKE_CODEX_THREAD_GATE: codex }));

  const dump = join(home, "gemini.json");
  const geminiPrompts = join(home, "gemini-prompts.jsonl");
  if (options.gemini) {
    const folder = join(home, ".gemini", "antigravity-cli");
    mkdirSync(join(folder, "log"), { recursive: true });
    writeFileSync(join(folder, "antigravity-oauth-token"), "fixture");
    const stamp = new Date(now).toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "_");
    writeFileSync(join(folder, "log", `cli-${stamp}.log`), "applyAuthResult: email=fixture@example.test, authMethod=consumer, quotaProject=");
  }

  writeFileSync(clock, "=" + now);
  writeFileSync(join(dir, "config.json"), JSON.stringify({
    usageOrder: { orders: { engines: options.engines, deskClaude: ["deskClaude", ...profiles.map((p) => p.id)] } },
    features: { memoryNotes: false },
    instances: {
      deskClaude: {
        driver: "claudeAgent",
        enabled: engine === "claude" || Boolean(options.engines),
        displayName: "Claude",
        config: { cli: cli("fake-claude-cli.ts"), permissionMode: "acceptEdits" },
        environment: {
          FAKE_CLAUDE_PROFILES: "1",
          CLAUDE_CONFIG_DIR: claude,
          CLAUDE_CODE_OAUTH_TOKEN: "fixture-oauth",
          FAKE_CLAUDE_MODE: "usage-limit-after-text",
          FAKE_CLAUDE_RESET_AT: String(reset),
        },
      },
      deskCodex: {
        driver: "codex",
        displayName: "Codex",
        config: { cli: cli("fake-codex-app-server.ts") },
        environment: { FAKE_CODEX_PROFILES: "1", CODEX_HOME: codex, FAKE_CODEX_MODE: "bench-quiet", FAKE_CODEX_PLAN: plan },
      },
      ...(options.gemini && {
        deskGemini: {
          driver: "antigravityAgent",
          displayName: "Gemini",
          config: { cli: cli("fake-agy-cli.ts") },
          environment: { FAKE_AGY_DUMP: dump, FAKE_AGY_PROMPT_LOG: geminiPrompts },
        },
      }),
    },
  }));

  const entry = join(home, "start.mjs");
  writeFileSync(entry, 'process.on("message", m => { if (m === "shutdown") process.emit("SIGTERM") });\nawait import('
    + JSON.stringify(new URL("./index.ts", import.meta.url).href) + ");");

  let port = 0;
  const api = async (path: string, method = "GET", body?: JsonObject) => {
    const res = await harnessFetch(`http://127.0.0.1:${port}/api/${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });
    const result = await res.json();
    if (!res.ok) throw new Error(`${path} ${res.status} ${JSON.stringify(result)}`);
    return result;
  };
  const boot = async () => {
    port = await freePortBlock([0, 1]);
    child = spawnHarness(process.execPath, ["--import", new URL("./testing/clock-hook.ts", import.meta.url).href, entry], {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        CODEX_HOME: codex,
        OMB_DATA_DIR: dir,
        CLOCK_FILE: clock,
        OMB_PORT: String(port),
      },
    });
    let output = "";
    child.stdout!.on("data", (data) => (output += data));
    child.stderr!.on("data", (data) => (output += data));
    await until(async () => expect(output).toContain("wink server on http:"));
    await api("instances?refresh=1");
  };
  await boot();
  if (options.spent) await api("usage/refresh/deskCodex?fresh=1", "POST");

  const { bot } = z.object({ bot: botSchema }).parse(await api("bots", "POST", { name: "Scout" }));
  const modelSelection = engine === "codex"
    ? { instanceId: "deskCodex", model: "gpt-fake-default", mode: pinned ? "pinned" : "automatic" }
    : { instanceId: "deskClaude", model: "claude-opus-5-5", mode: pinned ? "pinned" : "automatic" };
  await api(`bots/${bot.id}`, "PATCH", { modelSelection, ...(options.notifications !== undefined && { notifications: options.notifications }) });

  const currentBot = async () => z.object({ bots: z.array(botSchema) }).parse(await api("bots?messages=0")).bots.find((b) => b.id === bot.id)!;
  const runs = async () => z.object({ runs: z.array(runSchema) }).parse(await api("routines")).runs;
  const runById = async (id: string) => (await runs()).find((r) => r.id === id);
  const runByRoutine = async (routineId: string) => (await runs()).find((r) => r.routineId === routineId);
  const waitSettled = async (id: string) => until(async () => {
    const run = await runById(id);
    expect(["completed", "failed", "cancelled"]).toContain(run?.status);
    return run!;
  });
  const messages = async (threadId = bot.threadId) => z.object({ messages: z.array(messageSchema) }).parse(await api(`threads/${threadId}/messages`)).messages;
  const turns = () => read(plan + ".turns").split("\n").filter(Boolean);
  const setClock = (ms: number) => writeFileSync(clock, "=" + ms);
  const events = () => openSse(`http://127.0.0.1:${port}/api/events`);
  const signIns = async () => z.object({ engines: z.array(z.object({ accounts: z.array(z.object({ id: z.string(), signIn: z.string() })) })) })
    .parse(await api("usage/board")).engines.flatMap((e) => e.accounts);

  /** Cancel a freshly queued run on a throwaway routine to trigger RoutineManager.tick() immediately. */
  const triggerTick = async () => {
    const temp = z.object({ routine: z.object({ id: z.string() }) }).parse(await api("routines", "POST", {
      name: "tick-helper", prompt: "hold:tick-helper", botId: bot.id, runOn: "maus", enabled: false, schedule: { type: "once", at: now + hour },
    })).routine;
    const launched = z.object({ run: runSchema }).parse(await api(`routines/${temp.id}/run`, "POST")).run;
    await api(`routine-runs/${launched.id}/cancel`, "POST");
    await api(`routines/${temp.id}`, "DELETE");
  };

  /** Reboot with a held blocker run so instance probes finish before the queued run starts. */
  const rebootWithRoutines = async (patch: (file: { version: 1; routines: unknown[]; runs: unknown[] }) => void, beforeBoot?: () => void) => {
    await stop();
    const file = join(dir, "routines.json");
    const data = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { version: 1, routines: [], runs: [] };
    patch(data);
    data.runs.unshift({
      id: "boot-blocker", routineId: "boot-blocker-r", routineName: "blocker", prompt: "hold:boot-blocker",
      durationMinutes: 30, botId: bot.id, runOn: "maus", scheduledFor: now - 60_000,
      status: "queued", manual: false, triggerSource: "schedule", sourceThreadId: bot.threadId, createdAt: now - 60_000,
    });
    writeFileSync(file, JSON.stringify(data));
    beforeBoot?.();
    await boot();
    await until(async () => expect((await runById("boot-blocker"))?.status).toBe("running"));
    await api("routine-runs/boot-blocker/cancel", "POST");
  };

  return {
    home, dir, claude, codex, profiles, codexSlot, dump, geminiPrompts, plan, clock, now, bot,
    api, boot, currentBot, runs, runById, runByRoutine, waitSettled, messages, turns, setClock, events, signIns, triggerTick, rebootWithRoutines,
  };
}

it("continues a scheduled routine on the next Claude sign-in with one run record, one card, and full continuation prompt", async () => {
  const h = await setup({ alternatives: 1, spent: true, notifications: true });
  expect((await h.currentBot()).modelSelection.model).toBe("claude-opus-5-6");
  const stream = await h.events();
  const fullPrompt = `${marker}${longSuffix}`;
  try {
    await stream.until((frame) => frame.kind === "hello");
    const routine = z.object({ routine: z.object({ id: z.string() }) }).parse(await h.api("routines", "POST", {
      name: "Morning check", prompt: fullPrompt, botId: h.bot.id, runOn: "maus", schedule: { type: "once", at: h.now + 10_000 },
    })).routine;
    h.setClock(h.now + 10_000);
    const settled = await until(async () => {
      const candidate = await h.runByRoutine(routine.id);
      expect(["completed", "failed", "cancelled"]).toContain(candidate?.status);
      return candidate!;
    });
    expect(settled).toMatchObject({ status: "completed", triggerSource: "schedule", manual: false });

    const allRuns = (await h.runs()).filter((r) => r.routineId === routine.id);
    expect(allRuns).toHaveLength(1);
    const run = allRuns[0]!;
    expect(run.error).toBeUndefined();

    const rows = await h.messages();
    expect(rows.filter((row) => row.kind === "routine.run" && row.routineRun?.runId === run.id)).toHaveLength(1);
    expect(rows.filter((row) => row.role === "user")).toHaveLength(0);
    expect(rows.filter((row) => row.text === "hello from fake claude")).toHaveLength(1);
    expect(rows.some((row) => row.tool?.usageWait?.account === "slot0@example.test")).toBe(true);
    expect(rows.filter((row) => row.tool?.usageWait || row.text === "hello from fake claude").map((row) => row.turnStart)).toEqual(["alarm", "alarm"]);

    const firstPrompts = promptEntries(h.claude);
    const secondPrompts = promptEntries(h.profiles[0]!.home);
    expect(firstPrompts).toHaveLength(1);
    expect(secondPrompts).toHaveLength(1);
    expect(secondPrompts[0]!.text.split(marker)).toHaveLength(2);
    expect(secondPrompts[0]!.text).toContain("end-marker");
    expect(secondPrompts[0]!.text).toContain("Work saved so far.");
    expect(secondPrompts[0]!.text).toContain("after an account change");
    expect(secondPrompts[0]!.text).toContain(TASK_RESUME_PROMPT);
    expect(secondPrompts[0]!.text).toContain(continuationNote);
    expect(read(join(h.profiles[0]!.home, "reads")).trim().length).toBeGreaterThan(0);
    expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults.deskClaude).toBe(h.profiles[0]!.id);
    expect(h.turns()).toHaveLength(0);

    await h.api(`bots/${h.bot.id}`, "PATCH", { name: "Scout barrier" });
    await stream.until((frame) => frame.kind === "bot" && frame.bot?.name === "Scout barrier");
    const runFrames = stream.frames.filter((frame) => frame.kind === "routine.run" && frame.run?.id === run.id);
    expect(runFrames.filter((frame) => frame.run?.status === "failed")).toHaveLength(0);
    expect(runFrames.filter((frame) => frame.run?.status === "completed")).toHaveLength(1);
    const notices = stream.frames.filter((frame) => frame.kind === "notify" && frame.notification?.botId === h.bot.id).map((frame) => frame.notification.kind);
    expect(notices).toEqual(["done"]);
  } finally {
    stream.close();
  }
}, 60_000);

it("continues a routine across AI families in Usage order, skipping spent, reserved, and API-key sign-ins", async () => {
  const h = await setup({
    alternatives: 1,
    full: true,
    gemini: true,
    engines: ["deskClaude", "deskGemini", "deskCodex"],
    reserved: ["gemini:fixture@example.test"],
  });
  const routine = z.object({ routine: z.object({ id: z.string() }) }).parse(await h.api("routines", "POST", {
    name: "Fallback check", prompt: marker, botId: h.bot.id, runOn: "maus", enabled: false, schedule: { type: "once", at: h.now + hour },
  })).routine;
  const started = z.object({ run: runSchema }).parse(await h.api(`routines/${routine.id}/run`, "POST")).run;
  expect((await h.waitSettled(started.id)).status).toBe("completed");

  expect((await h.currentBot()).modelSelection).toMatchObject({ instanceId: "deskCodex", mode: "pinned" });
  expect(asked(h.profiles[0]!.home)).toBe(0);
  expect(read(join(h.profiles[0]!.home, "reads")).trim().length).toBeGreaterThan(0);
  expect(existsSync(h.geminiPrompts)).toBe(false);
  expect(h.turns()).toHaveLength(1);
  expect(h.turns()[0]!.split(marker)).toHaveLength(2);
  expect(h.turns()[0]!).toContain("after an engine switch");
  expect(h.turns()[0]!).toContain(TASK_RESUME_PROMPT);
  expect(h.turns()[0]!).toContain(continuationNote);
  expect((await h.messages()).filter((row) => row.kind === "routine.run" && row.routineRun?.runId === started.id)).toHaveLength(1);
}, 60_000);

it("skips a Codex API key and continues on the next subscription in Usage order", async () => {
  const h = await setup({ gemini: true, key: true, engines: ["deskClaude", "deskCodex", "deskGemini"] });
  const routine = z.object({ routine: z.object({ id: z.string() }) }).parse(await h.api("routines", "POST", {
    name: "Skip key", prompt: marker, botId: h.bot.id, runOn: "maus", enabled: false, schedule: { type: "once", at: h.now + hour },
  })).routine;
  const started = z.object({ run: runSchema }).parse(await h.api(`routines/${routine.id}/run`, "POST")).run;
  expect((await h.waitSettled(started.id)).status).toBe("completed");

  expect((await h.currentBot()).modelSelection).toMatchObject({ instanceId: "deskGemini", mode: "pinned" });
  expect(h.turns()).toHaveLength(0);
  const prompt = z.string().parse(JSON.parse(read(h.geminiPrompts).trim().split("\n")[0]!));
  expect(prompt.split(marker)).toHaveLength(2);
  expect(prompt).toContain(TASK_RESUME_PROMPT);
}, 60_000);

it.each([
  ["past-due Claude", pastDue],
  ["ended organization Claude", planEnded],
])("continues a routine when %s rejects the subscription", async (_label, error) => {
  const h = await setup({ alternatives: 1, spent: true, errors: [error] });
  const routine = z.object({ routine: z.object({ id: z.string() }) }).parse(await h.api("routines", "POST", {
    name: "Ended sub", prompt: marker, botId: h.bot.id, runOn: "maus", enabled: false, schedule: { type: "once", at: h.now + hour },
  })).routine;
  const started = z.object({ run: runSchema }).parse(await h.api(`routines/${routine.id}/run`, "POST")).run;
  expect((await h.waitSettled(started.id)).status).toBe("completed");
  expect(asked(h.claude)).toBe(1);
  expect(asked(h.profiles[0]!.home)).toBe(1);
  expect((await h.signIns()).find((a) => a.id === "deskClaude")?.signIn).toBe("payment-due");
  expect((await h.messages()).some((row) => row.tool?.usageWait?.account === "slot0@example.test")).toBe(true);
}, 60_000);

it("continues a routine on the third Claude when the second signs out after a limit", async () => {
  const h = await setup({ alternatives: 2 });
  const file = join(h.profiles[0]!.home, "fixture.json");
  const recorded = JSON.parse(readFileSync(new URL("../test/fixtures/recorded/claude/account-signed-out.json", import.meta.url), "utf8"));
  const reply = join(h.profiles[0]!.home, "reply.json");
  writeFileSync(reply, JSON.stringify(recorded.reply.messages));
  writeFileSync(file, JSON.stringify({ ...JSON.parse(read(file)), FAKE_CLAUDE_REPLY_FIXTURE: reply }));
  const routine = z.object({ routine: z.object({ id: z.string() }) }).parse(await h.api("routines", "POST", {
    name: "Morning check", prompt: marker, botId: h.bot.id, runOn: "maus", enabled: false, schedule: { type: "once", at: h.now + hour },
  })).routine;
  const started = z.object({ run: runSchema }).parse(await h.api(`routines/${routine.id}/run`, "POST")).run;
  expect((await h.waitSettled(started.id)).status).toBe("completed");
  expect([h.claude, ...h.profiles.map(slot => slot.home)].map(folder => asked(folder))).toEqual([1, 1, 1]);
  expect((await h.messages()).filter(row => row.text === "hello from fake claude")).toHaveLength(1);
}, 60_000);

it("continues a routine on the next Codex sign-in when its ChatGPT plan ended", async () => {
  const h = await setup({ engine: "codex", codexEnded: true, codexLimit: true });
  assert(h.codexSlot);
  const routine = z.object({ routine: z.object({ id: z.string() }) }).parse(await h.api("routines", "POST", {
    name: "Codex ended", prompt: marker, botId: h.bot.id, runOn: "maus", enabled: false, schedule: { type: "once", at: h.now + hour },
  })).routine;
  const started = z.object({ run: runSchema }).parse(await h.api(`routines/${routine.id}/run`, "POST")).run;
  expect((await h.waitSettled(started.id)).status).toBe("completed");
  expect(h.turns()).toHaveLength(1);
  const moved = read(join(h.codexSlot.home, "plan.json.turns"));
  expect(moved.split(marker)).toHaveLength(2);
  expect(moved).toContain(TASK_RESUME_PROMPT);
  expect((await h.signIns()).find((a) => a.id === "deskCodex")?.signIn).toBe("payment-due");
}, 60_000);

it("continues a wake running in a non-open 1:1 chat even when pane wakes are paused", async () => {
  const h = await setup({ alternatives: 1, spent: true });
  const source = "wake-source-thread";
  expect(source).not.toBe(h.bot.threadId);
  const wakeNote = `${marker}${longSuffix}`;
  await h.rebootWithRoutines(
    (data) => {
      data.runs.push({
        id: "wake-run-1", routineId: "wake-1", routineName: "Wake", prompt: wakeNote,
        durationMinutes: 30, botId: h.bot.id, runOn: "maus", scheduledFor: h.now,
        status: "queued", manual: false, triggerSource: "schedule", sourceThreadId: source, wake: true, createdAt: h.now,
      });
    },
    () => {
      const botsFile = join(h.dir, "bots.json");
      const bots = JSON.parse(readFileSync(botsFile, "utf8"));
      bots[0].paneWakePaused = true;
      bots[0].tasks = [...(bots[0].tasks ?? []), { threadId: source, title: "Earlier chat", createdAt: 1, resumeCursors: {} }];
      writeFileSync(botsFile, JSON.stringify(bots));
    },
  );
  expect((await h.waitSettled("wake-run-1")).status).toBe("completed");
  expect(await h.runById("wake-run-1")).toMatchObject({ id: "wake-run-1", status: "completed", wake: true, wakeChat: true, sourceThreadId: source });
  expect((await h.currentBot()).threadId).toBe(h.bot.threadId);
  const next = promptEntries(h.profiles[0]!.home);
  expect(next).toHaveLength(1);
  expect(next[0]!.text).toContain("[Wake]");
  expect(next[0]!.text.split(marker)).toHaveLength(2);
  expect(next[0]!.text).toContain("end-marker");
  expect(next[0]!.text).toContain(TASK_RESUME_PROMPT);
  expect(next[0]!.text).toContain(continuationNote);
  expect((await h.messages(source)).filter((row) => row.text === "hello from fake claude")).toHaveLength(1);
}, 60_000);

it("continues a webhook run on its detached task while keeping the untrusted webhook boundary", async () => {
  const h = await setup({ alternatives: 1, spent: true });
  const payload = `Handle event: ${marker}\n<UNTRUSTED WEBHOOK EVENT DATA>{"id":42}</UNTRUSTED WEBHOOK EVENT DATA>`;
  await h.rebootWithRoutines((data) => {
    data.runs.push({
      id: "webhook-run-1", routineId: "wh-1", routineName: "Deploy hook", prompt: payload,
      durationMinutes: 30, botId: h.bot.id, runOn: "maus", scheduledFor: h.now,
      status: "queued", manual: false, triggerSource: "webhook", webhookId: "wh-1", deliveryId: "del-1", createdAt: h.now,
    });
  });
  expect((await h.waitSettled("webhook-run-1")).status).toBe("completed");
  const run = (await h.runById("webhook-run-1"))!;
  expect(run.threadId).toBeTruthy();
  expect(run.threadId).not.toBe(h.bot.threadId);
  const rows = await h.messages(run.threadId!);
  expect(rows.filter((row) => row.role === "user")).toHaveLength(1);
  expect(rows.filter((row) => row.text === "hello from fake claude")).toHaveLength(1);
  const next = promptEntries(h.profiles[0]!.home);
  expect(next).toHaveLength(1);
  expect(next[0]!.text.split(marker)).toHaveLength(2);
  expect(next[0]!.text).toContain(TASK_RESUME_PROMPT);
  expect(next[0]!.text).toContain(continuationNote);
  expect(next[0]!.text).toContain(payload);
  expect(next[0]!.systemPrompt ?? "").toContain("UNTRUSTED WEBHOOK EVENT DATA");
}, 60_000);

it("settles a webhook task's record when its run finishes on the next subscription", async () => {
  const h = await setup({ alternatives: 1, spent: true });
  await h.rebootWithRoutines((data) => {
    data.runs.push({
      id: "webhook-run-2", routineId: "wh-2", routineName: "Deploy hook", prompt: `Handle event: ${marker}`,
      durationMinutes: 30, botId: h.bot.id, runOn: "maus", scheduledFor: h.now,
      status: "queued", manual: false, triggerSource: "webhook", webhookId: "wh-2", deliveryId: "del-2", createdAt: h.now,
    });
  });
  expect((await h.waitSettled("webhook-run-2")).status).toBe("completed");
  const run = (await h.runById("webhook-run-2"))!;
  expect(promptEntries(h.profiles[0]!.home)).toHaveLength(1);
  await until(async () => expect((await h.currentBot()).busy).toBeFalsy());
  await h.api("bots/" + h.bot.id + "/messages", "POST", { text: "what changed after that?", threadId: run.threadId!, actedAt: Date.now() });
  const next = await until(async () => {
    const entries = promptEntries(h.profiles[0]!.home);
    expect(entries).toHaveLength(2);
    return entries[1]!.text;
  });
  expect(next).toContain("what changed after that?");
  expect(next).not.toContain("Unfinished request");
  expect(next).not.toContain("The last turn ended before completing.");
}, 60_000);

it("fails a routine immediately after a fresh check when no eligible subscription is left, and does not fire late after reset", async () => {
  const h = await setup({ alternatives: 1, full: true, spent: true });
  const routine = z.object({ routine: z.object({ id: z.string() }) }).parse(await h.api("routines", "POST", {
    name: "None left", prompt: marker, botId: h.bot.id, runOn: "maus", enabled: false, schedule: { type: "once", at: h.now + hour },
  })).routine;
  const started = z.object({ run: runSchema }).parse(await h.api(`routines/${routine.id}/run`, "POST")).run;
  await until(async () => expect((await h.runById(started.id))?.status).toBe("failed"));
  expect(read(join(h.profiles[0]!.home, "reads")).trim().length).toBeGreaterThan(0);
  expect(asked(h.profiles[0]!.home)).toBe(0);
  expect(h.turns()).toHaveLength(0);
  const waitsRaw = read(join(h.dir, "limit-waits.json"));
  expect(waitsRaw ? JSON.parse(waitsRaw).rows : []).toEqual([]);
  expect((await h.messages()).some((row) => row.tool?.usageWait)).toBe(false);

  writeFileSync(join(h.claude, "fixture.json"), JSON.stringify({
    ...JSON.parse(read(join(h.claude, "fixture.json"))), FAKE_CLAUDE_MODE: "happy",
  }));
  h.setClock(h.now + hour + 120_000);
  await h.triggerTick();
  await until(async () => expect((await h.currentBot()).busy).toBe(false));
  expect(asked(h.claude)).toBe(1);
  expect(asked(h.profiles[0]!.home)).toBe(0);
}, 60_000);

it.each(["cancel", "stop", "delete", "delete-bot", "timeout"] as const)("%s wins mid-move before the next subscription is sent the prompt", async (action) => {
  const h = await setup({ gate: true });
  const routine = z.object({ routine: z.object({ id: z.string() }) }).parse(await h.api("routines", "POST", {
    name: `Mid-move ${action}`, prompt: marker, botId: h.bot.id, runOn: "maus", durationMinutes: 1, enabled: false, schedule: { type: "once", at: h.now + hour },
  })).routine;
  const started = z.object({ run: runSchema }).parse(await h.api(`routines/${routine.id}/run`, "POST")).run;
  await until(async () => expect(existsSync(join(h.codex, "ready")) || ["completed", "failed", "cancelled"].includes((await h.runById(started.id))?.status ?? "")).toBe(true));
  expect(existsSync(join(h.codex, "ready"))).toBe(true);
  expect((await h.runById(started.id))?.status).toBe("running");

  if (action === "cancel") await h.api(`routine-runs/${started.id}/cancel`, "POST");
  else if (action === "stop") await h.api(`bots/${h.bot.id}/interrupt`, "POST", { threadId: h.bot.threadId });
  else if (action === "delete") await h.api(`routines/${routine.id}`, "DELETE");
  else if (action === "delete-bot") await h.api(`bots/${h.bot.id}`, "DELETE");
  else h.setClock(h.now + 60_000);

  writeFileSync(join(h.codex, "release"), "");
  await until(async () => expect((await h.runById(started.id))?.status).toBe("cancelled"));
  if (action !== "delete-bot") await until(async () => expect((await h.currentBot()).busy).toBe(false));
  expect(h.turns()).toHaveLength(0);
  expect(asked(h.claude)).toBe(1);
  const waitsRaw = read(join(h.dir, "limit-waits.json"));
  expect(waitsRaw ? JSON.parse(waitsRaw).rows : []).toEqual([]);
}, 60_000);

it("does not run a routine twice when the server restarts mid-move", async () => {
  const h = await setup({ alternatives: 1, spent: true, holdNext: true });
  writeFileSync(join(h.claude, "fixture.json"), JSON.stringify({
    ...JSON.parse(read(join(h.claude, "fixture.json"))), FAKE_CLAUDE_HOLD_DIR: undefined,
  }));
  const routine = z.object({ routine: z.object({ id: z.string() }) }).parse(await h.api("routines", "POST", {
    name: "Restart mid-move", prompt: `${marker} hold:second`, botId: h.bot.id, runOn: "maus", enabled: false, schedule: { type: "once", at: h.now + hour },
  })).routine;
  const started = z.object({ run: runSchema }).parse(await h.api(`routines/${routine.id}/run`, "POST")).run;
  await until(async () => expect(asked(h.profiles[0]!.home) === 1 || ["completed", "failed", "cancelled"].includes((await h.runById(started.id))?.status ?? "")).toBe(true));
  expect(asked(h.profiles[0]!.home)).toBe(1);
  await stop();
  writeFileSync(join(h.profiles[0]!.home, "second"), "");
  await h.boot();
  expect((await h.runById(started.id))?.status).toBe("failed");
  const waitsRaw = read(join(h.dir, "limit-waits.json"));
  expect(waitsRaw ? JSON.parse(waitsRaw).rows : []).toEqual([]);
  h.setClock(h.now + hour + 120_000);
  await h.triggerTick();
  expect(asked(h.claude)).toBe(1);
  expect(asked(h.profiles[0]!.home)).toBe(1);
  expect(h.turns()).toHaveLength(0);
}, 60_000);

it("leaves a hosted group routine unchanged on a usage limit", async () => {
  const h = await setup({ alternatives: 1, spent: true });
  const group = z.object({ group: z.object({ id: z.string(), threadId: z.string() }) }).parse(await h.api("groups", "POST", {
    name: "Team", memberIds: [h.bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: h.bot.id } },
  })).group;
  await h.rebootWithRoutines((data) => {
    data.runs.push({
      id: "group-run-1", routineId: "group-r", routineName: "Standup", prompt: marker,
      durationMinutes: 30, botId: h.bot.id, runOn: "maus", scheduledFor: h.now,
      status: "queued", manual: false, triggerSource: "schedule", sourceThreadId: group.threadId, createdAt: h.now,
    });
  });
  await until(async () => expect((await h.runById("group-run-1"))?.status).toBe("failed"));
  expect(asked(h.profiles[0]!.home)).toBe(0);
  expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults?.deskClaude ?? "deskClaude").toBe("deskClaude");
}, 60_000);

it("leaves a joined-room routine unchanged on a usage limit", async () => {
  const h = await setup({ alternatives: 1, spent: true });
  const roomThread = "joined-room-thread";
  expect(roomThread).not.toBe(h.bot.threadId);
  await h.rebootWithRoutines(
    (data) => {
      data.runs.push({
        id: "joined-run-1", routineId: "joined-r", routineName: "Wake", prompt: marker,
        durationMinutes: 30, botId: h.bot.id, runOn: "maus", scheduledFor: h.now,
        status: "queued", manual: false, triggerSource: "schedule", sourceThreadId: roomThread, wake: true, createdAt: h.now,
      });
    },
    () => {
      const botsFile = join(h.dir, "bots.json");
      const bots = JSON.parse(readFileSync(botsFile, "utf8"));
      bots[0].tasks = [...(bots[0].tasks ?? []), { threadId: roomThread, title: "Room", createdAt: 1, resumeCursors: {} }];
      writeFileSync(botsFile, JSON.stringify(bots));
      const db = new DatabaseSync(join(h.dir, "joined.db"));
      db.exec("CREATE TABLE IF NOT EXISTS room_task_threads(thread_id TEXT PRIMARY KEY)");
      db.prepare("INSERT OR REPLACE INTO room_task_threads VALUES (?)").run(roomThread);
      db.close();
    },
  );
  await until(async () => expect((await h.runById("joined-run-1"))?.status).toBe("failed"));
  expect(asked(h.profiles[0]!.home)).toBe(0);
  expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults?.deskClaude ?? "deskClaude").toBe("deskClaude");
}, 60_000);
