import { createHash } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, assert, expect, it, onTestFailed, vi } from "vitest";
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
const botSchema = z.object({ id: z.string(), threadId: z.string(), busy: z.boolean().optional(), modelSelection: z.object({ effort: z.string().optional(), model: z.string(), instanceId: z.string(), mode: z.string().optional() }) });
const messageSchema = z.object({ turnModel: z.object({ instanceId: z.string(), model: z.string() }).optional(), role: z.string(), text: z.string().optional(), tool: z.object({ name: z.string(), ok: z.boolean().optional(), signIn: z.boolean().optional(), usageWait: z.object({ state: z.string(), resumesAt: z.number().nullish(), account: z.string().optional() }).optional() }).optional() });
const pastDue = "Claude Code can't use your Claude subscription, usually because a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly), or use an Anthropic API key instead";
const codexEnded = "To use Codex with your ChatGPT plan, upgrade to Plus: https://chatgpt.com/explore/plus.";
const planEnded = "Claude Code can't use your Claude subscription, usually because your organization's payment is past due, its plan has ended, or you don't have a seat that includes Claude Code · Ask an owner of your organization to check the plan at https://claude.ai/admin-settings/billing and your seat at https://claude.ai/admin-settings/members · Or use an Anthropic API key instead";
const answer = (folder: string, error?: string) => writeFileSync(join(folder, "reply.json"), JSON.stringify([
  ...(error ? [] : [{ type: "assistant", message: { content: [{ type: "text", text: "hello from fake claude" }] } }]),
  { type: "result", subtype: "success", is_error: Boolean(error), result: error ?? "hello from fake claude" },
]));
const asked = (folder: string) => read(join(folder, "prompts")).split(marker).length - 1;
let home: string;
let child: ChildProcess | undefined;
async function stop() {
  if (child?.connected) child.send("shutdown");
  await waitForExit(child);
  child = undefined;
}
afterEach(async () => { await stop(); removeTestData(home); });

interface ChatOptions {
  resetReply?: boolean; nickname?: string;
  refusal?: "limit" | "sign-in"; weekOnly?: boolean; five?: boolean; gate?: boolean; astra?: boolean;
  room?: boolean; group?: boolean; full?: boolean; weekly?: boolean; tools?: boolean; pinned?: boolean; spent?: boolean; addedMain?: boolean;
  alternatives?: number; failAll?: boolean; noReply?: boolean; codexLimit?: boolean; reserved?: string;
  /** The main Codex sign-in's ChatGPT plan is over. */
  codexEnded?: boolean;
  gemini?: boolean; engines?: string[]; key?: boolean; terminal?: string; effort?: "high";
  /** The terminal engine proves its plan is used up, instead of only refusing. */
  planSpent?: boolean;
  /** What each Claude answers with, in Usage order. */
  errors?: (string | undefined)[]; hold?: boolean; signedOutAt?: number;
  /** Starts as an older Wink that still ran this model; the next boot is today's. */
  oldModel?: string;
}

const terminalModels: Record<string, string> = { deskGrok: "grok-4.7", deskGemini: "gemini-4-neon-medium", deskMuse: "muse-ember-1.1" };

async function chat(engine: "claude" | "codex" | "terminal", options: ChatOptions = {}) {
  const trace: string[] = [];
  onTestFailed(() => console.error(trace.join("\n")));
  const { weekly, tools = false, pinned = engine !== "claude", spent, planSpent } = options;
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
  const profile = (folder: string, email: string, fail: boolean, signedOut = false, error?: string) => {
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
      ...((options.group || options.hold || options.room) && { FAKE_CLAUDE_HOLD_DIR: folder }),
      ...((options.errors || options.resetReply) && { FAKE_CLAUDE_REPLY_FIXTURE: join(folder, "reply.json") }),
      ...(options.weekOnly && { FAKE_CLAUDE_WEEK_ONLY: "1" }),
      FAKE_CLAUDE_GET_USAGE: usage, FAKE_USAGE_CALLS: join(folder, "reads"), FAKE_CLAUDE_PROMPT_LOG: join(folder, "prompts"),
    }));
    answer(folder, error);
  };
  profile(claude, "base@example.test", !options.errors && !options.resetReply, false, options.errors?.[0]);
  if (options.resetReply) writeFileSync(join(claude, "reply.json"), JSON.stringify([
    { type: "rate_limit_event", rate_limit_info: { status: "rejected", unifiedWindows: { seven_day: { utilization: 1, resetsAt: reset } } } },
    { type: "assistant", error: "rate_limit", message: { content: [{ type: "text", text: "You've hit your limit. Send Continue after it resets." }] } },
    { type: "result", is_error: true, errors: ["You've hit your limit. Send Continue after it resets."] },
  ]));
  if (options.hold) writeFileSync(join(claude, "gate0"), "");
  for (let i = 0; i < (options.alternatives ?? 0); i++) {
    const slot = await accounts.add("deskClaude");
    const email = "slot" + i + "@example.test";
    const refusal = i === options.alternatives! - 1 ? options.refusal : undefined;
    profile(slot.home, email, Boolean(options.failAll) || refusal === "limit", refusal === "sign-in", options.errors?.[options.alternatives! - i]);
    await accounts.identify(slot.id, createHash("sha256").update(email).digest("hex"));
    profiles.unshift(slot);
  }
  if (options.signedOutAt !== undefined) {
    const folder = [claude, ...profiles.map(slot => slot.home)][options.signedOutAt];
    const file = join(folder, "fixture.json");
    const reply = join(folder, "reply.json");
    const recorded = JSON.parse(readFileSync(new URL("../test/fixtures/recorded/claude/account-signed-out.json", import.meta.url), "utf8"));
    writeFileSync(reply, JSON.stringify(recorded.reply.messages));
    writeFileSync(file, JSON.stringify({ ...JSON.parse(read(file)), FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_REPLY_FIXTURE: reply }));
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
  if (options.codexEnded) {
    usage(1);
    writeFileSync(plan, JSON.stringify({ ...JSON.parse(read(plan)), planType: "free" }));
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
      environment: { FAKE_ACP_MODE: "usage-limit", FAKE_ACP_DUMP: dump, ...(planSpent && { FAKE_ACP_BILLING_PERCENT: "100" }) } } }),
    ...(terminal === "deskMuse" && { deskMuse: { driver: "museAgent", config: { cli: cli("fake-msp-cli.ts") },
      environment: { FAKE_MSP_MODE: planSpent ? "quota-tier" : "quota-no-reset", FAKE_MSP_DUMP: dump } } }),
    ...((options.gemini || terminal === "deskGemini") && { deskGemini: { driver: "antigravityAgent", displayName: "Gemini",
      config: { cli: cli("fake-agy-cli.ts") }, environment: { FAKE_AGY_DUMP: dump, ...(terminal && { FAKE_AGY_RESULT_ERROR: planSpent ? "You have exhausted your quota on this model." : "Subscription quota exhausted" }) } } }),
  } }));
  const entry = join(home, "start.mjs");
  const start = 'process.on("message", m => { if (m === "shutdown") process.emit("SIGTERM") });\nawait import('
    + JSON.stringify(new URL("./index.ts", import.meta.url).href) + ");";
  writeFileSync(entry, (options.oldModel ? "(await import(" + JSON.stringify(new URL("../shared/replaced-models.ts", import.meta.url).href) + ")).REPLACED_MODELS.length = 0;\n" : "") + start);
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
  const boot = async (refreshInstances = true) => {
    port = await freePortBlock([0, 1]);
    child = spawnHarness(process.execPath, ["--import", new URL("./testing/clock-hook.ts", import.meta.url).href,
      "--import", new URL("./testing/limit-wait-trace.ts", import.meta.url).href, entry], {
      env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: codex, OMB_DATA_DIR: dir, CLOCK_FILE: clock,
        OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1) },
    });
    child.on("message", message => {
      const line = z.string().startsWith("limit wait ").safeParse(message);
      if (line.success) trace.push(line.data);
    });
    let output = "";
    child.stdout!.on("data", data => output += data);
    child.stderr!.on("data", data => output += data);
    await until(async () => expect(output).toContain("wink server on http:"));
    if (refreshInstances) await refresh();
  };
  await boot();
  writeFileSync(entry, start);
  if (options.nickname) await api("accounts/deskCodex/name", "POST", { nickname: options.nickname });
  if (options.weekOnly) {
    const result = await api("usage/refresh/deskClaude?fresh=1", "POST");
    expect(result).toMatchObject({ report: { windows: [{ id: "seven_day", usedPercent: 20 }] } });
  }
  if (spent) await api("usage/refresh/deskCodex?fresh=1", "POST");
  const { bot } = z.object({ bot: botSchema }).parse(await api("bots", "POST", { name: "Fixture" }));
  const path = "bots/" + bot.id;
  const modelSelection = { ...(options.effort && { effort: options.effort }), mode: pinned ? "pinned" : "automatic", ...(engine === "terminal"
    ? { instanceId: terminal!, model: terminalModels[terminal!] } : engine === "codex" ? { instanceId: "deskCodex", model: options.astra ? "gpt-6.3-astra" : main || options.codexEnded ? "gpt-fake-default" : "gpt-5.5" } : { instanceId: "deskClaude", model: options.astra ? "claude-sonnet-5-6" : "claude-opus-5-6" }), ...(options.oldModel && { model: options.oldModel }) };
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
  if (options.room) {
    const { group } = z.object({ group: z.object({ id: z.string() }) }).parse(await api("groups", "POST", {
      name: "Review", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } },
    }));
    await api("groups/" + group.id + "/messages", "POST", { text: "@Fixture hold:review check the outline" });
    await until(async () => expect(read(join(claude, "prompts"))).toContain("hold:review"));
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
    text: options.group || options.five || options.hold ? text + " hold:gate" + i : text, threadId: item.threadId, actedAt: Date.now(),
  })));
  const say = (text: string, to = bot) => api("bots/" + to.id + "/messages", "POST", { text, threadId: to.threadId, actedAt: Date.now() });
  const another = async () => {
    const { bot: extra } = z.object({ bot: botSchema }).parse(await api("bots", "POST", { name: "Second" }));
    await api("bots/" + extra.id, "PATCH", { modelSelection });
    await say(marker, extra);
  };
  const signIns = async () => z.object({ engines: z.array(z.object({ accounts: z.array(z.object({ id: z.string(), signIn: z.string() })) })) })
    .parse(await api("usage/board")).engines.flatMap(engine => engine.accounts);
  return { api, say, another, signIns, stopChat: () => api(path + "/interrupt", "POST", { threadId: bot.threadId }), profiles, claude, codex, transcripts, board: () => api("usage/board"), useMain: (id: string) => api("accounts/" + id + "/default", "POST"), dump, pick: () => api(path, "PATCH", { modelSelection: { ...modelSelection, effort: "high" } }), codexSlot, current, rows, wait, login, boot, refresh, plan, usage, dir, main, advance: (by = hour + 60_000) => writeFileSync(clock, "+" + by),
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
  expect(messages.find(row => row.tool?.usageWait)?.tool?.usageWait?.account).toBe(calls ? "fixture@example.test" : "slot1@example.test");
}, 60_000);

it("resumes private work at reset with a group still queued", async () => {
  const h = await chat("claude", { room: true, weekOnly: true, spent: true, resetReply: true });
  try {
    await until(async () => expect(await h.wait()).toBe("waiting"));
    const bot = await h.current();
    const { group } = z.object({ group: z.object({ id: z.string() }) }).parse(await h.api("groups", "POST", {
      name: "Planning", memberIds: [bot.id], hosted: true,
    }));
    await h.api("groups/" + group.id + "/messages", "POST", { text: "@Fixture plan the changes" });
    const queued = async () => expect(await h.api("bots")).toMatchObject({
      groups: expect.arrayContaining([expect.objectContaining({ id: group.id, waitingBotIds: [bot.id] })]),
    });
    await until(queued);
    answer(h.claude);
    h.advance();
    await until(async () => expect(await h.wait()).toBe("finished"));
    expect((await h.rows()).filter(row => row.text === "hello from fake claude")).toHaveLength(1);
    await queued();
  } finally {
    writeFileSync(join(h.claude, "review"), "");
  }
}, 75_000);

it("moves a limited private chat to the next login while its room stays on the first", async () => {
  const h = await chat("claude", { room: true, alternatives: 1 });
  try {
    await until(async () => expect(await h.wait()).toBe("finished"));
    const next = read(join(h.profiles[0]!.home, "prompts"));
    expect(next).toContain(marker);
    expect(next).not.toContain("hold:review");
    const { groups } = z.object({ groups: z.array(z.object({ busyBotId: z.string(), working: z.boolean() })) }).parse(await h.api("bots"));
    expect(groups).toEqual([{ busyBotId: (await h.current()).id, working: true }]);
    expect(read(join(h.claude, "prompts")).split("hold:review")).toHaveLength(2);
  } finally {
    writeFileSync(join(h.claude, "review"), "");
  }
}, 60_000);

it("skips a reserved Claude login without a usage read or prompt", async () => {
  const h = await chat("claude", { alternatives: 2, reserved: "claude:Slot1@example.test" });
  await until(async () => expect(await h.wait()).toBe("finished"));
  expect(read(join(h.profiles[0].home, "reads"))).toBe("");
  expect(read(join(h.profiles[0].home, "prompts"))).toBe("");
  expect(asked(h.profiles[1].home)).toBe(1);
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
  const h = await chat("claude", { pinned: true, noReply: true, effort: "high", nickname: "Studio" });
  await until(async () => expect(["finished", "waiting", "manual"]).toContain(await h.wait()));
  await stop();
  await h.boot();
  expect((await h.current()).modelSelection).toMatchObject({ mode: "pinned", instanceId: "deskCodex", effort: "high" });
  const rows = await h.rows();
  expect(rows.filter(row => row.role === "user")).toMatchObject([{ turnModel: { instanceId: "deskClaude" } }]);
  expect(rows.find(row => row.tool?.usageWait)?.turnModel?.instanceId).toBe("deskCodex");
  expect(h.turns()).toHaveLength(1);
  expect(h.turns()[0].split("fixture-ref.txt")).toHaveLength(2);
  expect(rows.find(row => row.tool?.usageWait)?.tool?.usageWait?.account).toBe("Studio");
  await h.say("Check the outline");
  await until(async () => expect(h.turns()).toHaveLength(2));
  expect(h.turns()[1]).toContain("Check the outline");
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
  if (scenario === "during a reply") {
    await until(async () => expect(h.turns().length || prompts(target).length).toBeGreaterThan(0));
    expect(h.turns()).toHaveLength(0);
    expect(prompts(target)).toHaveLength(1);
  }
  release(h.claude, 1);
  release(h.claude, 2);
  const states = async () => (await h.transcripts()).map(rows => rows.find(row => row.tool?.usageWait)?.tool?.usageWait?.state);
  await until(async () => {
    const current = await states();
    const sent = codex ? h.turns().length === 3 : h.turns().length > 0 || prompts(target).length === 3;
    expect(current.includes("manual") || current.includes("waiting") || sent).toBe(true);
  });
  if (!codex) expect(h.turns()).toHaveLength(0);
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
  const check = () => {
    expect(JSON.parse(read(file)).deskClaude).toMatchObject({ singleWindow: true, windows: [{ id: "seven_day", usedPercent: 100 }] });
    expect(JSON.parse(read(join(h.dir, "limit-waits.json"))).rows[0].requiredWindows).toEqual(["seven_day"]);
  };
  check();
  await h.boot();
  expect(await h.wait()).toBe("waiting");
  check();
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

it("continues chats waiting on a replaced Claude model once after the update", async () => {
  const h = await chat("claude", { pinned: true, spent: true, oldModel: "claude-opus-5-5" });
  const chats = [{ ...await h.current(), moved: "claude-opus-5-6" }];
  for (const [model, mode, moved] of [["claude-sonnet-5-5", "pinned", "claude-sonnet-5-6"], ["claude-opus-5-5", "automatic", "claude-opus-5-6"], ["claude-fable-5-1", "pinned", "claude-fable-5-1"]] as const) {
    const { bot } = z.object({ bot: botSchema }).parse(await h.api("bots", "POST", { name: model + " " + mode }));
    await h.api("bots/" + bot.id, "PATCH", { modelSelection: { instanceId: "deskClaude", model, mode } });
    await h.say(marker, bot);
    chats.push({ ...bot, moved });
  }
  const messages = async (threadId: string) => z.object({ messages: z.array(messageSchema) }).parse(await h.api("threads/" + threadId + "/messages")).messages;
  const waits = () => Promise.all(chats.map(async item => (await messages(item.threadId)).find(row => row.tool?.usageWait)?.tool?.usageWait));
  const saved = () => JSON.parse(read(join(h.dir, "limit-waits.json"))).rows.map((row: { selection: { model: string } }) => row.selection.model).sort();
  await until(async () => expect((await waits()).map(wait => wait?.state)).toEqual(chats.map(() => "waiting")));
  expect(saved()).toEqual(["claude-fable-5-1", "claude-opus-5-5", "claude-opus-5-5", "claude-sonnet-5-5"]);
  const before = await waits();
  await stop();
  await h.boot();
  expect(await waits()).toEqual(before);
  expect(saved()).toEqual(chats.map(item => item.moved).sort());
  const { bots } = z.object({ bots: z.array(botSchema) }).parse(await h.api("bots?messages=0"));
  expect(chats.map(item => bots.find(bot => bot.id === item.id)?.modelSelection.model)).toEqual(chats.map(item => item.moved));
  const profile = join(h.claude, "fixture.json");
  writeFileSync(profile, JSON.stringify({ ...JSON.parse(read(profile)), FAKE_CLAUDE_MODE: "happy" }));
  // An Opus wait also needs its own weekly window in the fresh reading.
  const window = { utilization: 4, resets_at: null };
  writeFileSync(join(h.claude, "usage.json"), JSON.stringify({ rate_limits_available: true, rate_limits: { five_hour: window, seven_day: window, seven_day_opus: window } }));
  h.advance(Math.max(...before.map(wait => wait?.resumesAt ?? 0)) - Date.now() + 60_000);
  await until(async () => expect((await waits()).map(wait => wait?.state)).toEqual(chats.map(() => "finished")));
  for (const item of chats) {
    const rows = await messages(item.threadId);
    expect(rows.filter(row => row.text === "hello from fake claude")).toHaveLength(1);
    expect(rows.filter(row => row.role === "user")).toHaveLength(1);
  }
  expect(read(join(h.claude, "prompts")).trim().split("\n")).toHaveLength(8);
}, 120_000);

it("continues a chat waiting on a replaced Codex model once after the update", async () => {
  const h = await chat("codex", { oldModel: "gpt-5.5" });
  await until(async () => expect(await h.wait()).toBe("waiting"));
  await stop();
  h.usage(1);
  await h.boot();
  expect(await h.wait()).toBe("waiting");
  expect((await h.current()).modelSelection.model).toBe("gpt-6.2-sol");
  h.advance();
  await until(async () => expect(["finished", "manual"]).toContain(await h.wait()));
  expect(await h.wait()).toBe("finished");
  expect(h.turns()).toHaveLength(2);
}, 120_000);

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
    expect(rows.find(row => row.role === "user")?.turnModel?.model).toBe("claude-sonnet-5-6");
  };
  await check();
  await stop();
  await h.boot();
  await check();
}, 60_000);

it("answers the waiting message once after Claude reports an expired login", async () => {
  const h = await chat("claude", { pinned: true, alternatives: 1, signedOutAt: 0 });
  await until(async () => expect(await h.wait()).toBe("finished"));
  expect((await h.rows()).some(row => row.tool?.name === "error: Signed out")).toBe(true);
  await until(async () => expect((await h.rows()).filter(row => row.text === "hello from fake claude")).toHaveLength(1));
  expect([asked(h.claude), asked(h.profiles[0].home)]).toEqual([1, 1]);
  expect(h.turns()).toHaveLength(0);
}, 60_000);

it("keeps the sign-in error for Retry when no account can answer", async () => {
  const h = await chat("claude", { pinned: true, signedOutAt: 0, reserved: "codex:fixture@example.test" });
  await until(async () => expect((await h.current()).busy).toBe(false));
  expect((await h.rows()).flatMap(row => row.tool ?? [])).toEqual([{ name: "error: Claude is not signed in.", ok: false, signIn: true }]);
  expect(asked(h.claude)).toBe(1);
  expect(h.turns()).toHaveLength(0);
}, 60_000);

it("continues on the third Claude when the second returns a sign-in error after a limit", async () => {
  const h = await chat("claude", { pinned: true, alternatives: 2, signedOutAt: 1 });
  await until(async () => expect(["finished", "manual", "waiting"]).toContain(await h.wait()));
  expect(await h.wait()).toBe("finished");
  expect([h.claude, ...h.profiles.map(slot => slot.home)].map(asked)).toEqual([1, 1, 1]);
  expect((await h.rows()).filter(row => row.text === "hello from fake claude")).toHaveLength(1);
  expect(h.turns()).toHaveLength(0);
}, 60_000);

it("uses this PC's Claude on launch when the added Main signed out", async () => {
  const h = await chat("claude", { pinned: true, alternatives: 1, errors: [] });
  await until(async () => expect((await h.current()).busy).toBe(false));
  const { id, threadId } = await h.current();
  const main = h.profiles[0];
  await h.useMain(main.id);
  await stop();
  writeFileSync(join(main.home, "status.json"), JSON.stringify({ loggedIn: false, authMethod: "none" }));
  await h.boot(false);
  expect(await h.api(`bots/${id}/tasks/${threadId}/${main.id}/recover-account`, "POST")).toEqual({ switched: true });
  expect((await h.current()).modelSelection.instanceId).toBe("deskClaude");
  expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults.deskClaude).toBeUndefined();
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

it.each([
  ["a payment that is past due", pastDue],
  ["an organization plan that ended", planEnded],
])("goes on with the next Claude after %s", async (_reason, error) => {
  const h = await chat("claude", { alternatives: 2, errors: [error] });
  await until(async () => expect(await h.wait()).toBe("finished"));
  const rows = await h.rows();
  expect(rows.filter(row => row.role === "user")).toHaveLength(1);
  expect(rows.filter(row => row.text === "hello from fake claude")).toHaveLength(1);
  expect(rows.flatMap(row => row.tool ?? [])).toMatchObject([{ usageWait: { account: "slot1@example.test" } }]);
  expect([h.claude, ...h.profiles.map(slot => slot.home)].map(asked)).toEqual([1, 1, 0]);
  expect(h.turns()).toHaveLength(0);
  expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults.deskClaude).toBe(h.profiles[0].id);
  expect((await h.signIns()).find(account => account.id === "deskClaude")?.signIn).toBe("payment-due");
}, 60_000);

it("goes to Codex once every Claude is unpaid or spent", async () => {
  const h = await chat("claude", { alternatives: 2, errors: [pastDue, undefined, planEnded], refusal: "limit" });
  await until(async () => expect(await h.wait()).toBe("finished"));
  expect((await h.current()).modelSelection).toMatchObject({ instanceId: "deskCodex", mode: "automatic" });
  expect([h.claude, ...h.profiles.map(slot => slot.home)].map(asked)).toEqual([1, 1, 1]);
  expect(h.turns()).toHaveLength(1);
  expect(h.turns()[0].split(marker)).toHaveLength(2);
  const rows = await h.rows();
  expect(rows.filter(row => row.role === "user")).toHaveLength(1);
  expect(rows.flatMap(row => row.tool ?? [])).toMatchObject([{ usageWait: { account: "fixture@example.test" } }]);
}, 60_000);

it("goes on with the next Codex when its ChatGPT plan has ended", async () => {
  const h = await chat("codex", { codexEnded: true, codexLimit: true });
  assert(h.codexSlot);
  await until(async () => expect(await h.wait()).toBe("finished"));
  const rows = await h.rows();
  expect(rows.filter(row => row.role === "user")).toHaveLength(1);
  expect(rows.flatMap(row => row.tool ?? [])).toMatchObject([{ usageWait: { account: "other@example.test" } }]);
  expect(h.turns()).toHaveLength(1);
  expect(read(join(h.codexSlot.home, "plan.json.turns")).split(marker)).toHaveLength(2);
  expect((await h.signIns()).find(account => account.id === "deskCodex")?.signIn).toBe("payment-due");
}, 60_000);

it("keeps Codex's own line when nobody is left after its plan ended", async () => {
  const h = await chat("codex", { codexEnded: true });
  await until(async () => expect(h.turns()).toHaveLength(1));
  await until(async () => expect((await h.current()).busy).toBe(false));
  await until(async () => expect(read(join(h.dir, "limit-waits.json"))).toContain('"manual"'));
  expect((await h.rows()).flatMap(row => row.tool ?? [])).toEqual([{ name: "error: " + codexEnded, ok: false }]);
  expect(h.turns()).toHaveLength(1);
}, 60_000);

it("keeps the provider's message when nobody is left", async () => {
  const h = await chat("claude", { alternatives: 1, spent: true, errors: [pastDue, planEnded] });
  await until(async () => expect(asked(h.profiles[0].home)).toBe(1));
  await until(async () => expect((await h.current()).busy).toBe(false));
  await until(async () => expect(read(join(h.dir, "limit-waits.json"))).toContain('"manual"'));
  expect((await h.rows()).flatMap(row => row.tool ?? [])).toEqual([{ name: "error: " + planEnded, ok: false }]);
  expect(asked(h.claude)).toBe(1);
  expect(h.turns()).toHaveLength(0);
  expect((await h.signIns()).filter(account => account.signIn === "payment-due")).toHaveLength(2);
}, 60_000);

it.each(["Stop", "a picked model"])("%s wins while an unpaid chat is moving", async choice => {
  const h = await chat("claude", { errors: [pastDue], gate: true });
  assert(h.codexSlot);
  await until(async () => expect(existsSync(join(h.codex, "ready"))).toBe(true));
  await (choice === "Stop" ? h.stopChat() : h.pick());
  writeFileSync(join(h.codex, "release"), "");
  await until(async () => expect((await h.current()).busy).toBe(false));
  expect(h.turns()).toHaveLength(0);
  expect(read(join(h.codexSlot.home, "plan.json.turns"))).toBe("");
  expect(asked(h.claude)).toBe(1);
  expect(await h.wait()).toBeUndefined();
  if (choice !== "Stop") expect((await h.current()).modelSelection).toMatchObject({ instanceId: "deskClaude", effort: "high" });
}, 60_000);

it("a second chat skips a Claude that was refused as unpaid", async () => {
  const h = await chat("claude", { alternatives: 1, errors: [pastDue] });
  await until(async () => expect(await h.wait()).toBe("finished"));
  answer(h.profiles[0].home, planEnded);
  await h.another();
  await until(async () => expect(h.turns()).toHaveLength(1));
  expect([h.claude, h.profiles[0].home].map(asked)).toEqual([1, 2]);
}, 60_000);

it("sends nothing twice when a restart interrupts an unpaid chat's move", async () => {
  const h = await chat("claude", { alternatives: 1, errors: [pastDue], hold: true });
  const next = h.profiles[0].home;
  await until(async () => expect(asked(next)).toBe(1));
  await stop();
  writeFileSync(join(next, "gate0"), "");
  await h.boot();
  expect(await h.wait()).toBeUndefined();
  await h.say("a new message");
  await until(async () => expect((await h.rows()).some(row => row.text === "hello from fake claude")).toBe(true));
  expect(read(join(next, "prompts")).trim().split("\n")).toHaveLength(2);
  expect(asked(h.claude)).toBe(1);
  expect(h.turns()).toHaveLength(0);
}, 90_000);

it.each([
  'API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}',
  "API Error: Connection error.",
  "API Error: 404 model: claude-opus-5-6",
])("moves only for the subscription, not for %s", async fault => {
  const h = await chat("claude", { alternatives: 1, errors: [fault] });
  await until(async () => expect((await h.rows()).some(row => row.tool?.ok === false)).toBe(true));
  await until(async () => expect((await h.current()).busy).toBe(false));
  expect(asked(h.profiles[0].home)).toBe(0);
  answer(h.claude, pastDue);
  await h.say("again");
  await until(async () => expect(await h.wait()).toBe("finished"));
  expect(read(join(h.profiles[0].home, "prompts")).trim().split("\n")).toHaveLength(1);
  expect(h.turns()).toHaveLength(0);
}, 60_000);

it.each(["deskGrok", "deskGemini", "deskMuse"])("goes on with the next AI once the plan on %s is used up", async terminal => {
  const h = await chat("terminal", { terminal, planSpent: true, engines: ["deskCodex", "deskClaude", terminal] });
  await until(async () => expect(await h.wait()).toBe("finished"));
  expect((await h.current()).modelSelection).toMatchObject({ instanceId: "deskCodex", mode: "pinned" });
  expect(h.turns()).toHaveLength(1);
  expect(h.turns()[0].split(marker)).toHaveLength(2);
  expect(asked(h.claude)).toBe(0);
  const rows = await h.rows();
  expect(rows.filter(row => row.role === "user")).toHaveLength(1);
  expect(rows.flatMap(row => row.tool?.ok === false ? row.tool : [])).toMatchObject([{ usageWait: { account: "fixture@example.test" } }]);
}, 60_000);

it("goes once around from a used-up Muse, then waits for Claude", async () => {
  const h = await chat("terminal", { terminal: "deskMuse", planSpent: true, spent: true, engines: ["deskMuse", "deskCodex", "deskClaude"] });
  await until(async () => expect(await h.wait()).toBe("waiting"));
  expect((await h.current()).modelSelection.instanceId).toBe("deskClaude");
  expect(asked(h.claude)).toBe(1);
  expect(h.turns()).toHaveLength(0);
}, 60_000);

it("goes on from a used-up Muse it was moved to", async () => {
  const h = await chat("claude", { terminal: "deskMuse", planSpent: true, engines: ["deskClaude", "deskMuse", "deskCodex"] });
  await until(async () => expect(await h.wait()).toBe("finished"));
  expect((await h.current()).modelSelection).toMatchObject({ instanceId: "deskCodex", mode: "automatic" });
  expect(h.turns()).toHaveLength(1);
  expect((await h.rows()).flatMap(row => row.tool ?? [])).toMatchObject([{ usageWait: { account: "fixture@example.test" } }]);
}, 60_000);

it("keeps Grok's notice when nobody can take over its used-up plan", async () => {
  const h = await chat("terminal", { terminal: "deskGrok", planSpent: true, spent: true });
  await until(async () => expect(read(join(h.dir, "limit-waits.json"))).toContain('"manual"'));
  expect((await h.rows()).flatMap(row => row.tool ?? [])).toEqual([{ name: expect.stringMatching(/^error: /), ok: false }]);
  expect((await h.current()).modelSelection.instanceId).toBe("deskGrok");
  expect(h.turns()).toHaveLength(0);
}, 60_000);

it("stays on Grok when it only throttles", async () => {
  const h = await chat("terminal", { terminal: "deskGrok", engines: ["deskCodex", "deskClaude", "deskGrok"] });
  await until(async () => expect((await h.rows()).some(row => row.tool?.ok === false)).toBe(true));
  await until(async () => expect((await h.current()).busy).toBe(false));
  expect((await h.current()).modelSelection.instanceId).toBe("deskGrok");
  expect(read(join(h.dir, "limit-waits.json"))).toBe("");
  expect(h.turns()).toHaveLength(0);
}, 60_000);
