import { createHash } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, assert, expect, it, vi } from "vitest";
import { z } from "zod";

import { AccountService } from "./accounts.ts";
import { parseCodexAccount } from "./drivers/codex-account.ts";
import type { JsonObject } from "./schema.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { harnessFetch, spawnHarness } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const hour = 3_600_000;
const marker = "continue the saved fixture";
const fixture = JSON.parse(readFileSync(new URL("../test/fixtures/recorded/codex/rate-limits.json", import.meta.url), "utf8")).reply.rateLimits;
const cli = (file: string) => fileURLToPath(new URL("./testing/" + file, import.meta.url));
const read = (file: string) => existsSync(file) ? readFileSync(file, "utf8") : "";
const until = <T>(check: () => Promise<T>) => vi.waitFor(check, { timeout: 35_000, interval: 100 });
const botSchema = z.object({ id: z.string(), threadId: z.string(), modelSelection: z.object({ effort: z.string().optional(), model: z.string(), instanceId: z.string(), mode: z.string().optional() }) });
const messageSchema = z.object({ turnModel: z.object({ instanceId: z.string(), model: z.string() }).optional(), role: z.string(), text: z.string().optional(), tool: z.object({ ok: z.boolean().optional(), usageWait: z.object({ state: z.string(), account: z.string().optional() }).optional() }).optional() });
let home: string;
let child: ChildProcess | undefined;
async function stop() {
  if (child?.connected) child.send("shutdown");
  await waitForExit(child);
  child = undefined;
}
afterEach(async () => { await stop(); removeTestData(home); });

interface ChatOptions {
  refusal?: "limit" | "sign-in"; weekOnly?: boolean; five?: boolean; gate?: boolean; astra?: boolean;
  group?: boolean; full?: boolean; weekly?: boolean; tools?: boolean; pinned?: boolean; spent?: boolean; addedMain?: boolean;
  alternatives?: number; failAll?: boolean; noReply?: boolean; codexLimit?: boolean; reserved?: string;
  gemini?: boolean; engines?: string[]; key?: boolean; terminal?: string; effort?: "high";
}

async function chat(engine: "claude" | "codex", options: ChatOptions = {}) {
  const { weekly, tools = false, pinned = engine === "codex", spent } = options;
  home = createFixtureHome("limit-chat-");
  const dir = join(home, ".orbit");
  const codex = join(home, ".codex");
  const plan = join(home, "plan.json");
  const clock = join(home, "clock");
  const reset = Math.ceil((Date.now() + hour) / 1000);
  mkdirSync(dir, { recursive: true });
  mkdirSync(codex, { recursive: true });
  const login = (sub: string, revision = 1) => {
    const claims = Buffer.from(JSON.stringify({ sub, email: "fixture@example.test", name: "fixture-" + sub, iat: revision })).toString("base64url");
    writeFileSync(join(codex, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { id_token: "x." + claims + ".x" } }));
  };
  const usage = (usedPercent: number) => {
    const week = { ...fixture.primary, usedPercent, resetsAt: reset + (usedPercent < 100 ? 604800 : 0) };
    writeFileSync(plan, JSON.stringify({ ...fixture, primary: weekly ? week : { ...week, windowDurationMins: 300, usedPercent: 5 }, secondary: weekly ? null : week }));
  };
  login("original");
  if (options.key) writeFileSync(join(codex, "auth.json"), JSON.stringify({ auth_mode: "apikey" }));
  let main;
  if (options.addedMain) {
    const accounts = new AccountService(dir, () => ({ deskCodex: { driver: "codex" } }));
    main = await accounts.add("deskCodex");
    copyFileSync(join(codex, "auth.json"), join(main.home, "auth.json"));
    await accounts.identify(main.id, parseCodexAccount({ account: { type: "chatgpt", email: "fixture@example.test" } }).identity);
    await accounts.setDefault("deskCodex", main.id);
  }
  const claude = join(home, ".claude");
  const profiles: { home: string; id: string }[] = [];
  const accounts = new AccountService(dir, () => ({ deskClaude: { driver: "claudeAgent" }, deskCodex: { driver: "codex" } }));
  const profile = (folder: string, email: string, fail: boolean, signedOut = false) => {
    mkdirSync(folder, { recursive: true });
    const auth = join(folder, "status.json");
    const usage = join(folder, "usage.json");
    writeFileSync(auth, JSON.stringify({ loggedIn: true, email, authMethod: "claude.ai", configDirectory: folder }));
    const window = { utilization: options.full ? 100 : 4, resets_at: null };
    const rate_limits = options.weekOnly
      ? { five_hour: null, seven_day: { utilization: 20, resets_at: new Date(Date.now() + 72 * hour).toISOString() }, seven_day_opus: null, seven_day_sonnet: null }
      : { five_hour: window, seven_day: window };
    writeFileSync(usage, JSON.stringify({ rate_limits_available: true, rate_limits }));
    writeFileSync(join(folder, "fixture.json"), JSON.stringify({
      FAKE_CLAUDE_CLOCK: clock,
      FAKE_CLAUDE_MODE: signedOut ? "auth-recovery" : fail ? (options.noReply ? "usage-limit-result" : "usage-limit-after-text") : "happy", FAKE_CLAUDE_AUTH_FILE: auth,
      ...(options.group && { FAKE_CLAUDE_HOLD_DIR: folder }),
      ...(options.weekOnly && { FAKE_CLAUDE_WEEK_ONLY: "1" }),
      FAKE_CLAUDE_GET_USAGE: usage, FAKE_USAGE_CALLS: join(folder, "reads"), FAKE_CLAUDE_PROMPT_LOG: join(folder, "prompts"),
    }));
  };
  profile(claude, "base@example.test", true);
  for (let i = 0; i < (options.alternatives ?? 0); i++) {
    const slot = await accounts.add("deskClaude");
    const email = "slot" + i + "@example.test";
    const refusal = i === options.alternatives! - 1 ? options.refusal : undefined;
    profile(slot.home, email, Boolean(options.failAll) || refusal === "limit", refusal === "sign-in");
    await accounts.identify(slot.id, createHash("sha256").update(email).digest("hex"));
    profiles.unshift(slot);
  }
  if (options.reserved) writeFileSync(join(dir, "reserved-logins.json"), JSON.stringify([options.reserved]));
  const rejectAstra = engine === "codex" && options.astra;
  if (rejectAstra) writeFileSync(join(codex, "reject"), "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account.");
  usage((engine === "codex" && !rejectAstra) || spent || options.codexLimit ? 100 : 1);
  let codexSlot;
  if (options.codexLimit || options.gate) {
    codexSlot = await accounts.add("deskCodex");
    const email = "other@example.test";
    const claims = Buffer.from(JSON.stringify({ sub: "other", email })).toString("base64url");
    writeFileSync(join(codexSlot.home, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { id_token: "x." + claims + ".x" } }));
    await accounts.identify(codexSlot.id, createHash("sha256").update(email).digest("hex"));
    const otherPlan = join(codexSlot.home, "plan.json");
    const limits = JSON.parse(read(plan));
    limits.secondary.usedPercent = 20;
    writeFileSync(otherPlan, JSON.stringify(limits));
    writeFileSync(join(codexSlot.home, "fixture.json"), JSON.stringify({ FAKE_CODEX_PLAN: otherPlan, FAKE_CODEX_EMAIL: email }));
  }
  if (options.gate) writeFileSync(join(codex, "fixture.json"), JSON.stringify({ FAKE_CODEX_THREAD_GATE: codex }));
  const dump = join(home, "gemini.json");
  const terminal = options.terminal;
  if (terminal === "deskGrok") {
    mkdirSync(join(home, ".grok"));
    writeFileSync(join(home, ".grok", "auth.json"), JSON.stringify({ fixture: { refresh_token: "fixture", email: "grok@example.test" } }));
  }
  if (terminal === "deskMuse") {
    mkdirSync(join(home, ".config", "muse"), { recursive: true });
    writeFileSync(join(home, ".config", "muse", "auth.json"), JSON.stringify({ providers: { meta: { access_token: "fixture", user_email: "muse@example.test" } } }));
  }
  if (options.gemini || terminal === "deskGemini") {
    const folder = join(home, ".gemini", "antigravity-cli");
    mkdirSync(join(folder, "log"), { recursive: true });
    writeFileSync(join(folder, "antigravity-oauth-token"), "fixture");
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "_");
    writeFileSync(join(folder, "log", "cli-" + stamp + ".log"), "applyAuthResult: email=fixture@example.test, authMethod=consumer, quotaProject=");
  }
  writeFileSync(clock, "+0");
  writeFileSync(join(dir, "config.json"), JSON.stringify({ usageOrder: { orders: { engines: options.engines, deskClaude: ["deskClaude", ...profiles.map(p => p.id)] } }, features: { memoryNotes: false }, instances: {
    deskClaude: { driver: "claudeAgent", enabled: engine === "claude" || Boolean(options.engines), displayName: "Claude", config: { cli: cli("fake-claude-cli.ts"), permissionMode: "acceptEdits" },
      environment: { FAKE_CLAUDE_PROFILES: "1", CLAUDE_CONFIG_DIR: join(home, ".claude"), CLAUDE_CODE_OAUTH_TOKEN: "fixture-oauth",
        FAKE_CLAUDE_MODE: "usage-limit-after-text", FAKE_CLAUDE_RESET_AT: String(reset) } },
    deskCodex: { driver: "codex", displayName: "Codex", config: { cli: cli("fake-codex-app-server.ts") },
      environment: { FAKE_CODEX_PROFILES: "1", CODEX_HOME: codex, FAKE_CODEX_MODE: "bench-quiet", FAKE_CODEX_PLAN: plan,
        ...(rejectAstra && { FAKE_CODEX_ASTRA_REJECTION: join(codex, "reject") }),
        ...(options.astra && { FAKE_CODEX_MODEL_PAGES: JSON.stringify([{ nextCursor: null, data: [
          { id: "gpt-6.3-astra", displayName: "GPT-6.3 Astra", isDefault: true, hidden: false },
        ] }]) }) } },
    ...(terminal === "deskGrok" && { deskGrok: { driver: "grokAgent", config: { cli: cli("fake-acp-cli.ts") },
      environment: { FAKE_ACP_MODE: "usage-limit", FAKE_ACP_DUMP: dump } } }),
    ...(terminal === "deskMuse" && { deskMuse: { driver: "museAgent", config: { cli: cli("fake-msp-cli.ts") },
      environment: { FAKE_MSP_MODE: "quota-no-reset", FAKE_MSP_DUMP: dump } } }),
    ...((options.gemini || terminal === "deskGemini") && { deskGemini: { driver: "antigravityAgent", displayName: "Gemini",
      config: { cli: cli("fake-agy-cli.ts") }, environment: { FAKE_AGY_DUMP: dump, ...(terminal && { FAKE_AGY_RESULT_ERROR: "Subscription quota exhausted" }) } } }),
  } }));
  const entry = join(home, "start.mjs");
  writeFileSync(entry, 'process.on("message", m => { if (m === "shutdown") process.emit("SIGTERM") });\nawait import('
    + JSON.stringify(new URL("./index.ts", import.meta.url).href) + ");");
  let port: number;
  const api = async (path: string, method = "GET", body?: JsonObject) => {
    const res = await harnessFetch("http://127.0.0.1:" + port + "/api/" + path, {
      method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body),
    });
    const result = await res.json();
    if (!res.ok) throw new Error(path + " " + JSON.stringify(result));
    return result;
  };
  const refresh = () => api("instances?refresh=1");
  const boot = async () => {
    port = await freePortBlock([0, 1]);
    child = spawnHarness(process.execPath, ["--import", new URL("./testing/clock-hook.ts", import.meta.url).href, entry], {
      env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: codex, OMB_DATA_DIR: dir, CLOCK_FILE: clock,
        OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1) },
    });
    let output = "";
    child.stdout!.on("data", data => output += data);
    child.stderr!.on("data", data => output += data);
    await until(async () => expect(output).toContain("wink server on http:"));
    await refresh();
  };
  await boot();
  if (options.weekOnly) await api("usage/refresh/deskClaude?fresh=1", "POST");
  if (spent) await api("usage/refresh/deskCodex?fresh=1", "POST");
  const { bot } = z.object({ bot: botSchema }).parse(await api("bots", "POST", { name: "Fixture" }));
  const path = "bots/" + bot.id;
  const modelSelection = { ...(options.effort && { effort: options.effort }), mode: pinned ? "pinned" : "automatic", ...(engine === "codex"
    ? { instanceId: "deskCodex", model: options.astra ? "gpt-6.3-astra" : main ? "gpt-fake-default" : "gpt-5.5" } : { instanceId: "deskClaude", model: options.astra ? "claude-sonnet-5-5" : "claude-opus-5-5" }) };
  await api(path, "PATCH", { modelSelection, approvePeerComms: tools });
  const current = async () => z.object({ bots: z.array(botSchema) }).parse(await api("bots?messages=0")).bots.find(b => b.id === bot.id)!;
  const rows = async () => z.object({ messages: z.array(messageSchema) }).parse(await api("threads/" + bot.threadId + "/messages")).messages;
  const wait = async () => (await rows()).find(row => row.tool?.usageWait)?.tool?.usageWait?.state;
  let text = marker;
  if (options.noReply) {
    const file = join(dir, "attachments", "fixture-ref.txt");
    mkdirSync(join(dir, "attachments"), { recursive: true });
    writeFileSync(file, "Fixture");
    text += '\n<attached-file path="' + file + '">';
  }
  const chats = [bot];
  if (options.group || options.five) {
    for (const name of (options.five ? ["Second", "Third", "Fourth", "Fifth"] : ["Second", "Third"])) {
      const { bot: extra } = z.object({ bot: botSchema }).parse(await api("bots", "POST", { name }));
      const choice = chats.length < 3 ? modelSelection : { instanceId: "deskCodex", model: "gpt-fake-default", mode: "pinned" };
      await api("bots/" + extra.id, "PATCH", { modelSelection: choice });
      chats.push(extra);
    }
  }
  const transcripts = () => Promise.all(chats.map(async item =>
    z.object({ messages: z.array(messageSchema) }).parse(await api("threads/" + item.threadId + "/messages")).messages));
  await Promise.all(chats.map((item, i) => api("bots/" + item.id + "/messages", "POST", {
    text: options.group || options.five ? text + " hold:gate" + i : text, threadId: item.threadId, actedAt: Date.now(),
  })));
  return { profiles, claude, codex, transcripts, board: () => api("usage/board"), useMain: (id: string) => api("accounts/" + id + "/default", "POST"), dump, pick: () => api(path, "PATCH", { modelSelection: { ...modelSelection, effort: "high" } }), codexSlot, current, rows, wait, login, boot, refresh, plan, usage, dir, main, advance: () => writeFileSync(clock, "+" + (hour + 60_000)),
    turns: () => read(plan + ".turns").split("\n").filter(Boolean) };
}

it.each([
  { scenario: "live replacement", swap: true, restart: false, weekly: false },
  { scenario: "replacement during restart", swap: true, restart: true, weekly: false },
  { scenario: "same login with refreshed token", swap: false, restart: false, weekly: false },
  { scenario: "weekly only after restart", swap: false, restart: true, weekly: true },
  { scenario: "both windows after restart", swap: false, restart: true, weekly: false },
])("resumes only the original Codex login with fresh capacity ($scenario)", async ({ swap, restart, weekly }) => {
  const h = await chat("codex", { weekly });
  await until(async () => expect(await h.wait()).toBe("waiting"));
  expect(read(join(h.dir, "limit-waits.json"))).not.toContain("fixture-original");
  if (restart) await stop();
  h.login(swap ? "replacement" : "original", 2);
  h.usage(1);
  if (restart) await h.boot();
  else await h.refresh();
  const reads = read(h.plan + ".reads").length;
  h.advance();
  await until(async () => expect(["finished", "manual"]).toContain(await h.wait()));
  expect(h.turns()).toHaveLength(swap ? 1 : 2);
  expect(await h.wait()).toBe(swap ? "manual" : "finished");
  if (!swap) {
    expect(h.turns()[1]).toContain("The previous turn was interrupted");
    expect(read(h.plan + ".reads").length - reads).toBe(1);
  }
  expect((await h.rows()).filter(row => row.role === "user")).toHaveLength(1);
}, 120_000);

it.each([true, false])("rechecks an added Codex Main on restart (same login: %s)", async same => {
  const h = await chat("codex", { addedMain: true });
  await until(async () => expect(await h.wait()).toBe("waiting"));
  await stop();
  assert(h.main);
  expect(JSON.parse(read(join(h.dir, "limit-waits.json"))).rows[0].selection.instanceId).toBe(h.main.id);
  h.usage(1);
  if (same) h.advance(); // Already due when the startup tick runs.
  else writeFileSync(join(h.main.home, "auth.json"), JSON.stringify({ auth_mode: "apikey" }));
  await h.boot();
  await until(async () => expect(["finished", "manual"]).toContain(await h.wait()));
  expect(await h.wait()).toBe(same ? "finished" : "manual");
  expect(h.turns()).toHaveLength(same ? 2 : 1);
  if (same) {
    expect(h.turns()[1]).toContain(marker);
    expect(h.turns()[1]).toContain("The previous turn was interrupted");
  }
  expect((await h.rows()).filter(row => row.role === "user")).toHaveLength(1);
}, 120_000);

it.each([false, true])("Auto continues a partial Claude reply once on Codex Main (peer tools required: %s)", async tools => {
  const h = await chat("claude", { tools });
  await until(async () => expect((await h.rows()).some(row => row.text === "Work saved so far.")).toBe(true));
  await until(async () => expect((await h.current()).modelSelection.instanceId).toBe("deskCodex"));
  await until(async () => expect((await h.rows()).some(row => row.text === "done from fake codex")).toBe(true));
  expect(h.turns()).toHaveLength(1);
  expect(h.turns()[0]).toContain(marker);
  expect(h.turns()[0]).toContain("Work saved so far.");
  expect(h.turns()[0]).toContain("The previous turn was interrupted");
  const rows = await h.rows();
  expect(rows.filter(row => row.role === "user")).toMatchObject([{ turnModel: { instanceId: "deskClaude" } }]);
  expect(rows.find(row => row.tool?.usageWait)?.turnModel?.instanceId).toBe("deskCodex");
  expect((await h.current()).modelSelection.mode).toBe("automatic");
}, 60_000);

it.each([false, true])("preserves the original wait with exhausted Codex (pinned: %s)", async pinned => {
  const h = await chat("claude", { pinned, spent: true });
  await until(async () => expect(await h.wait()).toBe("waiting"));
  expect((await h.current()).modelSelection.instanceId).toBe("deskClaude");
  expect(h.turns()).toHaveLength(0);
}, 60_000);

it.each([
  { scenario: "available alternative", alternatives: 2, failAll: false, calls: 0 },
  { scenario: "no alternative", alternatives: 0, failAll: false, calls: 1 },
  { scenario: "two successive limits", alternatives: 2, failAll: true, calls: 1 },
])("continues in Usage order then hands off once ($scenario)", async ({ alternatives, failAll, calls }) => {
  const h = await chat("claude", { alternatives, failAll });
  await until(async () => expect(await h.wait()).toBe("finished"));
  const messages = await h.rows();
  expect(messages.filter(row => row.role === "user")).toHaveLength(1);
  expect(h.turns()).toHaveLength(calls);
  expect((await h.current()).modelSelection).toMatchObject({ mode: "automatic", instanceId: calls ? "deskCodex" : "deskClaude" });
  const prompts = h.profiles.map(slot => read(join(slot.home, "prompts")));
  if (alternatives) {
    expect(prompts.map(Boolean)).toEqual([true, failAll]);
    expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults.deskClaude).toBe(h.profiles[failAll ? 1 : 0].id);
    expect(prompts[0]).not.toContain("after an engine switch");
  }
  for (const prompt of [...prompts.filter(Boolean), ...h.turns()]) {
    expect(prompt.split(marker)).toHaveLength(2);
    expect(prompt).toContain("Work saved so far.");
  }
  expect(messages.find(row => row.tool?.usageWait)?.tool?.usageWait?.account).toMatch(calls ? /^Codex / : /^Claude /);
}, 60_000);

it("skips a reserved Claude login without a usage read or prompt", async () => {
  const h = await chat("claude", { alternatives: 2, reserved: "claude:Slot1@example.test" });
  await until(async () => expect(await h.wait()).toBe("finished"));
  expect(read(join(h.profiles[0].home, "reads"))).toBe("");
  expect(read(join(h.profiles[0].home, "prompts"))).toBe("");
  expect(read(join(h.profiles[1].home, "prompts"))).toContain(marker);
  expect(h.turns()).toHaveLength(0);
}, 60_000);

it("leaves Auto on Claude when Codex Main is reserved", async () => {
  const h = await chat("claude", { reserved: "codex:fixture@example.test" });
  await until(async () => expect(["waiting", "finished"]).toContain(await h.wait()));
  expect(await h.wait()).toBe("waiting");
  expect(h.turns()).toHaveLength(0);
  expect(read(h.plan + ".reads")).toBe("");
}, 60_000);

it("checks Codex Main before sending any part of an Auto handoff", async () => {
  const h = await chat("claude", { codexLimit: true });
  assert(h.codexSlot);
  await until(async () => expect(await h.wait()).toBe("finished"));
  expect((await h.current()).modelSelection).toMatchObject({ instanceId: "deskCodex", mode: "automatic" });
  expect(h.turns()).toHaveLength(0);
  expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults.deskCodex).toBe(h.codexSlot.id);
  const prompt = read(join(h.codexSlot.home, "plan.json.turns"));
  expect(prompt).toContain(marker);
  expect(prompt).toContain("Work saved so far.");
  expect(prompt.trim().split("\n")).toHaveLength(1);
  expect((await h.rows()).filter(row => row.role === "user")).toHaveLength(1);
}, 60_000);

it("replays the original request when pinned Claude got no answer on its first turn", async () => {
  const h = await chat("claude", { alternatives: 1, pinned: true, noReply: true });
  await until(async () => expect(await h.wait()).toBe("finished"));
  const prompt = read(join(h.profiles[0].home, "prompts"));
  expect(prompt.split(marker)).toHaveLength(2);
  expect(prompt.split("fixture-ref.txt")).toHaveLength(2);
  expect(prompt).toContain("after an account change");
  expect(h.turns()).toHaveLength(0);
  expect((await h.rows()).filter(row => row.role === "user")).toHaveLength(1);
}, 60_000);

it.each([
  { scenario: "all Claude logins spent", options: { alternatives: 1, failAll: true }, destination: "deskCodex" },
  { scenario: "Gemini first", options: { gemini: true, engines: ["deskClaude", "deskGemini", "deskCodex"] }, destination: "deskGemini" },
  { scenario: "Codex key only", options: { gemini: true, key: true }, destination: "deskGemini" },
  { scenario: "Codex spent", options: { gemini: true, spent: true }, destination: "deskGemini" },
  { scenario: "wrap past reserved Gemini", options: { gemini: true, engines: ["deskCodex", "deskClaude", "deskGemini"], reserved: "gemini:fixture@example.test" }, destination: "deskCodex" },
])("moves a picked model in Usage order ($scenario)", async ({ options, destination }) => {
  const h = await chat("claude", { pinned: true, ...options });
  await until(async () => expect(["finished", "waiting", "manual"]).toContain(await h.wait()));
  expect((await h.current()).modelSelection).toMatchObject({ mode: "pinned", instanceId: destination });
  expect(await h.wait()).toBe("finished");
  const codex = destination === "deskCodex";
  expect(h.turns()).toHaveLength(codex ? 1 : 0);
  const prompt = codex ? h.turns()[0] : JSON.parse(read(h.dump)).prompt;
  expect(prompt.split(marker)).toHaveLength(2);
  expect(prompt).toContain("Work saved so far.");
  expect((await h.rows()).filter(row => row.role === "user")).toHaveLength(1);
}, 60_000);

it("keeps a manual pick during the scan", async () => {
  const h = await chat("claude", { pinned: true, alternatives: 2, failAll: true });
  await until(async () => expect(await h.wait()).toBe("dispatching"));
  await h.pick();
  await until(async () => expect(await h.wait()).toBe("finished"));
  expect((await h.current()).modelSelection).toMatchObject({ instanceId: "deskClaude", effort: "high" });
  expect(h.turns()).toHaveLength(0);
  expect(h.profiles.map(slot => read(join(slot.home, "prompts")))).toEqual(["", ""]);
}, 60_000);

it("restores the first handoff and attachment after reload", async () => {
  const h = await chat("claude", { pinned: true, noReply: true, effort: "high" });
  await until(async () => expect(["finished", "waiting", "manual"]).toContain(await h.wait()));
  await stop();
  await h.boot();
  expect((await h.current()).modelSelection).toMatchObject({ mode: "pinned", instanceId: "deskCodex", effort: "high" });
  const rows = await h.rows();
  expect(rows.filter(row => row.role === "user")).toMatchObject([{ turnModel: { instanceId: "deskClaude" } }]);
  expect(rows.find(row => row.tool?.usageWait)?.turnModel?.instanceId).toBe("deskCodex");
  expect(h.turns()).toHaveLength(1);
  expect(h.turns()[0].split("fixture-ref.txt")).toHaveLength(2);
}, 60_000);

it("skips a spent Main and checks the next sign-in before changing engines", async () => {
  const h = await chat("claude", { pinned: true, spent: true, codexLimit: true });
  assert(h.codexSlot);
  await until(async () => expect(["finished", "waiting", "manual"]).toContain(await h.wait()));
  expect(await h.wait()).toBe("finished");
  expect(h.turns()).toHaveLength(0);
  expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults.deskCodex).toBe(h.codexSlot.id);
  expect(read(join(h.codexSlot.home, "plan.json.turns")).split(marker)).toHaveLength(2);
}, 60_000);

it.each(["deskGemini", "deskGrok", "deskMuse"])("leaves the final notice on %s", async terminal => {
  const h = await chat("claude", { terminal, engines: ["deskClaude", terminal, "deskCodex"] });
  await until(async () => expect(["finished", "waiting", "manual"]).toContain(await h.wait()));
  expect((await h.current()).modelSelection).toMatchObject({ instanceId: terminal, mode: "automatic" });
  expect(await h.wait()).toBe("finished");
  const rows = await h.rows();
  expect(rows.filter(row => row.role === "user")).toHaveLength(1);
  expect(rows.some(row => row.tool?.ok === false && !row.tool.usageWait)).toBe(true);
  expect(h.turns()).toHaveLength(0);
  expect(read(join(h.dir, "limit-waits.json"))).not.toContain("dispatching");
}, 60_000);

it("continues from Codex through Claude to Gemini without starting another circuit", async () => {
  const h = await chat("codex", { gemini: true, engines: ["deskGemini", "deskCodex", "deskClaude"] });
  await until(async () => expect(["finished", "waiting", "manual"]).toContain(await h.wait()));
  expect(await h.wait()).toBe("finished");
  expect((await h.current()).modelSelection).toMatchObject({ mode: "pinned", instanceId: "deskGemini" });
  expect(h.turns()).toHaveLength(1);
  const prompt = JSON.parse(read(h.dump)).prompt;
  expect(prompt.split(marker)).toHaveLength(2);
  expect(prompt).toContain("Work saved so far.");
  expect((await h.rows()).filter(row => row.role === "user")).toHaveLength(1);
}, 60_000);

it.each(["together", "during a reply", "out of accounts"])("continues three chats once each (%s)", async scenario => {
  const codex = scenario === "out of accounts";
  const h = await chat("claude", { group: true, alternatives: codex ? 0 : 1 });
  const prompts = (folder: string) => read(join(folder, "prompts")).trim().split("\n").filter(Boolean);
  const release = (folder: string, i: number) => writeFileSync(join(folder, "gate" + i), "");
  const target = h.profiles[0]?.home;
  await until(async () => expect(prompts(h.claude)).toHaveLength(3));
  release(h.claude, 0);
  if (scenario === "during a reply") await until(async () => expect(prompts(target)).toHaveLength(1));
  release(h.claude, 1);
  release(h.claude, 2);
  const states = async () => (await h.transcripts()).map(rows => rows.find(row => row.tool?.usageWait)?.tool?.usageWait?.state);
  await until(async () => {
    const current = await states();
    expect(current.includes("manual") || current.includes("waiting") || (codex ? h.turns() : prompts(target)).length === 3).toBe(true);
  });
  const sent = codex ? h.turns() : prompts(target);
  expect(sent).toHaveLength(3);
  for (const i of [0, 1, 2]) {
    expect(sent.join("").split(marker + " hold:gate" + i)).toHaveLength(2);
    if (!codex) release(target, i);
  }
  await until(async () => expect(await states()).toEqual(["finished", "finished", "finished"]));
  for (const rows of await h.transcripts()) {
    expect(rows.filter(row => row.role === "user")).toHaveLength(1);
    expect(rows.filter(row => row.text === (codex ? "done from fake codex" : "hello from fake claude"))).toHaveLength(1);
  }
  if (!codex) expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults.deskClaude).toBe(h.profiles[0].id);
}, 90_000);

it("resumes a waiting chat when Usage picks a Main with room", async () => {
  const h = await chat("claude", { alternatives: 1, full: true, spent: true });
  await until(async () => expect(await h.wait()).toBe("waiting"));
  const slot = h.profiles[0];
  const window = { utilization: 4, resets_at: null };
  writeFileSync(join(slot.home, "usage.json"), JSON.stringify({
    rate_limits_available: true, rate_limits: { five_hour: window, seven_day: window },
  }));
  const cache = join(slot.home, ".claude.json");
  const config = JSON.parse(read(cache));
  config.cachedUsageUtilization.fetchedAtMs -= 60_000;
  writeFileSync(cache, JSON.stringify(config));
  await h.useMain(slot.id);
  await until(async () => expect(["finished", "manual"]).toContain(await h.wait()));
  expect(await h.wait()).toBe("finished");
  expect(read(join(slot.home, "prompts")).split(marker)).toHaveLength(2);
}, 60_000);

it("takes a weekly-only Claude login before Codex", async () => {
  const h = await chat("claude", { alternatives: 1, weekOnly: true });
  await until(async () => expect(await h.wait()).toBe("finished"));
  expect(h.turns()).toHaveLength(0);
  expect(read(join(h.profiles[0].home, "prompts")).split(marker)).toHaveLength(2);
}, 60_000);

it("keeps a weekly-only reading through a live Claude event and restart", async () => {
  const h = await chat("claude", { weekOnly: true, spent: true });
  await until(async () => expect(await h.wait()).toBe("waiting"));
  const file = join(h.dir, "rate-limits.json");
  await until(async () => expect(JSON.parse(read(file)).deskClaude.windows[0].usedPercent).toBe(100));
  await stop();
  expect(JSON.parse(read(file)).deskClaude.singleWindow).toBe(true);
  expect(JSON.parse(read(join(h.dir, "limit-waits.json"))).rows[0].requiredWindows).toEqual(["seven_day"]);
}, 60_000);

it("resumes a saved Claude wait with an assumed five-hour window after a weekly reset", async () => {
  const h = await chat("claude", { weekOnly: true, spent: true });
  await until(async () => expect(await h.wait()).toBe("waiting"));
  await stop();
  const file = join(h.dir, "limit-waits.json");
  const saved = JSON.parse(read(file));
  saved.rows[0].requiredWindows = ["five_hour", "seven_day"];
  writeFileSync(file, JSON.stringify(saved));
  const profile = join(h.claude, "fixture.json");
  writeFileSync(profile, JSON.stringify({ ...JSON.parse(read(profile)), FAKE_CLAUDE_MODE: "happy" }));
  h.advance();
  await h.boot();
  await until(async () => expect(await h.wait()).toBe("finished"));
  expect((await h.rows()).filter(row => row.text === "hello from fake claude")).toHaveLength(1);
}, 60_000);

it("still corrects a Codex question when Astra falls back on Codex", async () => {
  const h = await chat("codex", { astra: true });
  await until(async () => expect((await h.rows()).some(row => row.text === "done from fake codex")).toBe(true));
  expect((await h.rows()).find(row => row.role === "user")?.turnModel).toMatchObject({ instanceId: "deskCodex", model: "gpt-6.2-astra" });
}, 60_000);

it("keeps the original Sonnet label when Astra starts and after reload", async () => {
  const h = await chat("claude", { pinned: true, astra: true });
  await until(async () => expect(await h.wait()).toBe("finished"));
  const check = async () => {
    const rows = await h.rows();
    expect(rows.find(row => row.tool?.usageWait)?.turnModel?.model).toBe("gpt-6.3-astra");
    expect(rows.find(row => row.role === "user")?.turnModel?.model).toBe("claude-sonnet-5-5");
  };
  await check();
  await stop();
  await h.boot();
  await check();
}, 60_000);

it.each(["limit", "sign-in"] as const)("keeps going when the next Claude reports room but returns a %s error", async refusal => {
  const h = await chat("claude", { alternatives: 2, pinned: true, refusal });
  await until(async () => expect(["finished", "manual", "waiting"]).toContain(await h.wait()));
  expect(await h.wait()).toBe("finished");
  expect(h.turns()).toHaveLength(0);
  for (const slot of h.profiles) expect(read(join(slot.home, "prompts")).split(marker)).toHaveLength(2);
  expect((await h.rows()).filter(row => row.text === "hello from fake claude")).toHaveLength(1);
  expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults.deskClaude).toBe(h.profiles[1].id);
}, 60_000);

it("finishes five simultaneous requests with one Main change on each engine", async () => {
  const h = await chat("claude", { pinned: true, alternatives: 1, codexLimit: true, five: true, weekOnly: true });
  assert(h.codexSlot);
  await until(async () => expect((await h.transcripts()).every(rows =>
    rows.some(row => ["finished", "manual", "waiting"].includes(row.tool?.usageWait?.state ?? "")))).toBe(true));
  const destinations = [read(join(h.profiles[0].home, "prompts")), read(join(h.codexSlot.home, "plan.json.turns"))];
  for (const [i, rows] of (await h.transcripts()).entries()) {
    expect(rows.filter(row => row.role === "user")).toHaveLength(1);
    expect(rows.find(row => row.tool?.usageWait)?.tool?.usageWait?.state).toBe("finished");
    expect(destinations[i < 3 ? 0 : 1].split(marker + " hold:gate" + i), "request " + i).toHaveLength(2);
    expect(rows.filter(row => row.text === (i < 3 ? "hello from fake claude" : "done from fake codex"))).toHaveLength(1);
  }
  expect(h.turns()).toHaveLength(2);
  const { engines } = z.object({ engines: z.array(z.object({ base: z.string(), events: z.array(z.object({ kind: z.string() })) })) }).parse(await h.board());
  for (const base of ["deskClaude", "deskCodex"]) {
    expect(engines.find(e => e.base === base)?.events.filter(e => e.kind === "main")).toHaveLength(1);
  }
  expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults).toMatchObject({ deskClaude: h.profiles[0].id, deskCodex: h.codexSlot.id });
}, 90_000);

it("follows Codex Main changed between thread start and the provider write", async () => {
  const h = await chat("claude", { pinned: true, gate: true });
  assert(h.codexSlot);
  await until(async () => expect(existsSync(join(h.codex, "ready"))).toBe(true));
  await h.useMain(h.codexSlot.id);
  writeFileSync(join(h.codex, "release"), "");
  await until(async () => expect(["manual", "waiting", "finished"]).toContain(await h.wait()));
  expect(await h.wait()).toBe("finished");
  expect(h.turns()).toHaveLength(0);
  expect(read(join(h.codexSlot.home, "plan.json.turns")).split(marker)).toHaveLength(2);
}, 60_000);
