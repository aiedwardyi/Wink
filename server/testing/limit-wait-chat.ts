import { createHash, generateKeyPairSync } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, onTestFailed, vi } from "vitest";
import { z } from "zod";

import { signTicket } from "../../shared/relay-protocol.ts";
import { loadOrCreateIdentity, writeTicket } from "../phone-relay/store.ts";
import { AccountService } from "../accounts.ts";
import { parseCodexAccount } from "../drivers/codex-account.ts";
import type { JsonObject } from "../schema.ts";
import { harnessFetch, spawnHarness, stopHarness } from "./harness-auth.ts";
import { astraRefusal } from "./plan-failures.ts";
import { freePortBlock } from "./ports.ts";
import { createFixtureHome, removeTestData } from "./test-home.ts";

const hour = 3_600_000;
export const marker = "continue the saved fixture";
const fixture = JSON.parse(readFileSync(new URL("../../test/fixtures/recorded/codex/rate-limits.json", import.meta.url), "utf8")).reply.rateLimits;
const cli = (file: string) => fileURLToPath(new URL("./" + file, import.meta.url));
export const read = (file: string) => existsSync(file) ? readFileSync(file, "utf8") : "";
export const until = <T>(check: () => Promise<T>) => vi.waitFor(check, { timeout: 35_000, interval: 100 });
export const botSchema = z.object({ id: z.string(), threadId: z.string(), busy: z.boolean().optional(), modelSelection: z.object({ effort: z.string().optional(), model: z.string(), instanceId: z.string(), mode: z.string().optional() }) });
export const messageSchema = z.object({ id: z.string(), turnLineId: z.string().optional(), turnModel: z.object({ instanceId: z.string(), model: z.string() }).optional(), role: z.string(), text: z.string().optional(), tool: z.object({ name: z.string(), ok: z.boolean().optional(), signIn: z.boolean().optional(), usageWait: z.object({ state: z.string(), resumesAt: z.number().nullish(), account: z.string().optional() }).optional() }).optional() });
export const pastDue = "Claude Code can't use your Claude subscription, usually because a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly), or use an Anthropic API key instead";
export const codexEnded = "To use Codex with your ChatGPT plan, upgrade to Plus: https://chatgpt.com/explore/plus.";
export const planEnded = "Claude Code can't use your Claude subscription, usually because your organization's payment is past due, its plan has ended, or you don't have a seat that includes Claude Code · Ask an owner of your organization to check the plan at https://claude.ai/admin-settings/billing and your seat at https://claude.ai/admin-settings/members · Or use an Anthropic API key instead";
export const answer = (folder: string, error?: string) => writeFileSync(join(folder, "reply.json"), JSON.stringify([
  ...(error ? [] : [{ type: "assistant", message: { content: [{ type: "text", text: "hello from fake claude" }] } }]),
  { type: "result", subtype: "success", is_error: Boolean(error), result: error ?? "hello from fake claude" },
]));
export const asked = (folder: string) => read(join(folder, "prompts")).split(marker).length - 1;
let home: string;
let child: ChildProcess | undefined;
export async function stop() {
  if (!child) return;
  await stopHarness(child);
  const { exitCode, signalCode } = child;
  if (exitCode !== null || signalCode !== null) child = undefined;
  expect(exitCode).toBe(0);
}
afterEach(async () => {
  try {
    await stop();
  } finally {
    if (!child) removeTestData(home);
  }
});

interface ChatOptions {
  picked?: string; codexVersion?: string; codexModels?: string[]; codexNoReport?: boolean; codexSlotError?: string;
  codexSlotModels?: string[]; codexSlotSpent?: boolean; codexSignedOut?: boolean; codexSlotList?: "late" | "unreadable"; codexSlotRefusal?: string;
  codexListUnreadable?: boolean;
  resetReply?: boolean; nickname?: string; availableCodex?: boolean; voice?: boolean;
  refusal?: "limit" | "sign-in"; weekOnly?: boolean; five?: boolean; gate?: boolean; astra?: boolean; rejectAstra?: boolean | string; modelError?: string;
  room?: boolean; group?: boolean; full?: boolean; weekly?: boolean; tools?: boolean; pinned?: boolean; spent?: boolean; addedMain?: boolean;
  alternatives?: number; failAll?: boolean; noReply?: boolean; codexLimit?: boolean; reserved?: string;
  /** The main Codex sign-in's ChatGPT plan is over. */
  codexEnded?: boolean;
  gemini?: boolean; engines?: string[]; key?: boolean; terminal?: string; effort?: "high";
  /** The terminal engine proves its plan is used up, instead of only refusing. */
  planSpent?: boolean;
  /** What each Claude answers with, in Usage order. */
  errors?: (string | undefined)[]; hold?: boolean; signedOutAt?: number;
  /** A turn that checks a folder named folder-check-hold waits there while gates/release is gone. */
  holdFolderCheck?: boolean;
  /** Starts as an older Wink that still ran this model; the next boot is today's. */
  oldModel?: string;
}

const terminalModels: Record<string, string> = { deskGrok: "grok-4.7", deskGemini: "gemini-4-neon-medium", deskMuse: "muse-ember-1.1" };

export async function chat(engine: "claude" | "codex" | "terminal", options: ChatOptions = {}) {
  const trace: string[] = [];
  onTestFailed(() => console.error(trace.join("\n")));
  const { weekly, tools = false, pinned = engine !== "claude", spent, planSpent } = options;
  home = createFixtureHome("limit-chat-");
  const dir = join(home, ".orbit");
  const codex = join(home, ".codex");
  const plan = join(home, "plan.json");
  const clock = join(home, "clock");
  const gates = join(home, "gates");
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
    const recorded = JSON.parse(readFileSync(new URL("../../test/fixtures/recorded/claude/account-signed-out.json", import.meta.url), "utf8"));
    writeFileSync(reply, JSON.stringify(recorded.reply.messages));
    writeFileSync(file, JSON.stringify({ ...JSON.parse(read(file)), FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_REPLY_FIXTURE: reply }));
  }
  if (options.reserved) writeFileSync(join(dir, "reserved-logins.json"), JSON.stringify([options.reserved]));
  const rejectAstra = engine === "codex" && options.astra && (options.rejectAstra ?? options.modelError === undefined);
  if (rejectAstra) writeFileSync(join(codex, "reject"), rejectAstra === true ? astraRefusal : rejectAstra);
  usage(!options.availableCodex && ((engine === "codex" && !rejectAstra) || spent || options.codexLimit) ? 100 : 1);
  const codexCatalog = (home: string, models: string[]) => ({
    FAKE_CODEX_VERSION: options.codexVersion ?? "0.180.0", FAKE_CODEX_TURN_LOG: join(home, "requests"), FAKE_CODEX_LOG_OPENED: "1",
    FAKE_CODEX_MODEL_PAGES: JSON.stringify([{ nextCursor: null, data: models.map((id, i) => ({ id, displayName: id, isDefault: !i })) }]),
  });
  let codexSlot;
  if (options.codexLimit || options.gate) {
    codexSlot = await accounts.add("deskCodex");
    const email = "other@example.test";
    const claims = Buffer.from(JSON.stringify({ sub: "other", email })).toString("base64url");
    writeFileSync(join(codexSlot.home, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { id_token: "x." + claims + ".x" } }));
    await accounts.identify(codexSlot.id, createHash("sha256").update(email).digest("hex"));
    const otherPlan = join(codexSlot.home, "plan.json");
    const limits = JSON.parse(read(plan));
    limits.secondary.usedPercent = options.codexSlotSpent ? 100 : 20;
    writeFileSync(otherPlan, JSON.stringify(limits));
    if (options.codexSlotError) writeFileSync(otherPlan + ".error", options.codexSlotError);
    const refusal = join(codexSlot.home, "reject");
    if (options.codexSlotRefusal) writeFileSync(refusal, options.codexSlotRefusal);
    writeFileSync(join(codexSlot.home, "fixture.json"), JSON.stringify({
      FAKE_CODEX_PLAN: otherPlan, FAKE_CODEX_EMAIL: email, FAKE_CODEX_ASTRA_REJECTION: options.codexSlotRefusal ? refusal : "",
      ...(options.codexSlotModels && codexCatalog(codexSlot.home, options.codexSlotModels)),
      ...(options.codexSlotList === "late" && { FAKE_CODEX_MODELS_AFTER: join(codexSlot.home, "list-now") }),
      ...(options.codexSlotList === "unreadable" && { FAKE_CODEX_MODEL_PAGES: '[{"data":null}]' }),
    }));
  }
  if (options.codexModels) writeFileSync(join(codex, "fixture.json"), JSON.stringify({
    ...codexCatalog(codex, options.codexModels), ...(options.codexSignedOut && { FAKE_CODEX_MODE: "unauthorized" }),
    ...(options.codexListUnreadable && { FAKE_CODEX_MODEL_PAGES: '[{"data":null}]' }),
  }));
  if (options.modelError) writeFileSync(plan + ".error", options.modelError);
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
  const owner = createHash("sha256").update("placeholder").digest("hex");
  const spoken = join(home, "voice.json");
  if (options.voice) {
    mkdirSync(join(dir, "team-report-drafts"), { recursive: true });
    const id = loadOrCreateIdentity(dir);
    const now = Math.floor(Date.now() / 1000);
    writeTicket(dir, signTicket({ label: id.label, pk: id.pk, iat: now, exp: now + 7200 }, generateKeyPairSync("ed25519").privateKey));
    writeFileSync(join(dir, "team-report-drafts", "membership.json"), JSON.stringify({ owner }));
    const threadId = "codex-thread-1";
    const turnId = "native-turn-1";
    writeFileSync(spoken, JSON.stringify([
      { method: "item/completed", params: { threadId, turnId, item: { id: "final", type: "agentMessage", text: "done from fake codex", phase: "final_answer" } } },
      { method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } },
    ]));
  }
  writeFileSync(clock, "+0");
  mkdirSync(gates);
  writeFileSync(join(gates, "release"), "");
  writeFileSync(join(dir, "config.json"), JSON.stringify({
    ...(options.voice && { imageGen: { key: "fixture" }, phoneRelay: { base: "wink-check.invalid", enabled: true } }),
    usageOrder: { orders: { engines: options.engines, deskClaude: ["deskClaude", ...profiles.map(p => p.id)] } }, features: { memoryNotes: false }, instances: {
    deskClaude: { driver: "claudeAgent", enabled: engine === "claude" || Boolean(options.engines), displayName: "Claude", config: { cli: cli("fake-claude-cli.ts"), permissionMode: "acceptEdits" },
      environment: { FAKE_CLAUDE_PROFILES: "1", CLAUDE_CONFIG_DIR: join(home, ".claude"), CLAUDE_CODE_OAUTH_TOKEN: "fixture-oauth",
        FAKE_CLAUDE_MODE: "usage-limit-after-text", FAKE_CLAUDE_RESET_AT: String(reset) } },
    deskCodex: { driver: "codex", displayName: "Codex", config: { cli: cli("fake-codex-app-server.ts") },
      environment: { FAKE_CODEX_PROFILES: "1", CODEX_HOME: codex, FAKE_CODEX_MODE: "bench-quiet", FAKE_CODEX_PLAN: options.codexNoReport ? "" : plan,
        ...(options.voice && { FAKE_CODEX_TOOL_FIXTURE: spoken, FAKE_CODEX_MESSAGES: "[]" }),
        ...(rejectAstra && { FAKE_CODEX_ASTRA_REJECTION: join(codex, "reject") }),
        ...(options.astra ? { FAKE_CODEX_VERSION: "0.180.0", FAKE_CODEX_MODEL_PAGES: JSON.stringify([{ nextCursor: null, data: [
          { id: "gpt-6.3-astra", displayName: "GPT-6.3 Astra", isDefault: true, hidden: false },
          { id: "gpt-6-luna", displayName: "GPT-6 Luna", isDefault: false, hidden: false },
        ] }]) } : { FAKE_CODEX_MODEL_PAGES: JSON.stringify([{ nextCursor: null, data: [
          { id: "gpt-fake-default", displayName: "GPT Fake Default", isDefault: true, hidden: false },
          { id: "gpt-5.5", displayName: "GPT-5.5", isDefault: false, hidden: false },
        ] }]) }) } },
    ...(terminal === "deskGrok" && { deskGrok: { driver: "grokAgent", config: { cli: cli("fake-acp-cli.ts") },
      environment: { FAKE_ACP_MODE: "usage-limit", FAKE_ACP_DUMP: dump, ...(planSpent && { FAKE_ACP_BILLING_PERCENT: "100" }) } } }),
    ...(terminal === "deskMuse" && { deskMuse: { driver: "museAgent", config: { cli: cli("fake-msp-cli.ts") },
      environment: { FAKE_MSP_MODE: planSpent ? "quota-tier" : "quota-no-reset", FAKE_MSP_DUMP: dump } } }),
    ...((options.gemini || terminal === "deskGemini") && { deskGemini: { driver: "antigravityAgent", displayName: "Gemini",
      config: { cli: cli("fake-agy-cli.ts") }, environment: { FAKE_AGY_DUMP: dump, ...(terminal && { FAKE_AGY_RESULT_ERROR: planSpent ? "You have exhausted your quota on this model." : "Subscription quota exhausted" }) } } }),
  } }));
  const entry = join(home, "start.mjs");
  const start = "await import(" + JSON.stringify(new URL("../index.ts", import.meta.url).href) + ");";
  const olderCatalog = options.oldModel ? [
    `const { REPLACED_MODELS } = await import("${new URL("../../shared/replaced-models.ts", import.meta.url).href}");`,
    `const { STATIC_CLAUDE_MODELS } = await import("${new URL("../drivers/claude.ts", import.meta.url).href}");`,
    'for (const row of REPLACED_MODELS.splice(0)) if (row.engine === "claudeAgent") STATIC_CLAUDE_MODELS.options.push({ id: row.from, label: row.fromLabel });',
  ] : [];
  writeFileSync(entry, [...olderCatalog, start].join("\n"));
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
    child = spawnHarness(process.execPath, ["--import", new URL("./clock-hook.ts", import.meta.url).href,
      "--import", new URL("./limit-wait-trace.ts", import.meta.url).href,
      ...(options.holdFolderCheck ? ["--import", new URL("./folder-check-hook.ts", import.meta.url).href] : []), entry], {
      env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: codex, OMB_DATA_DIR: dir, CLOCK_FILE: clock, FOLDER_CHECK_GATES: gates,
        ...(options.voice && { WINK_TEAM_OWNER: owner, WINK_STATS_URL: "http://127.0.0.1:1", WINK_OPENAI_LIVE: undefined }),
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
    ? { instanceId: terminal!, model: terminalModels[terminal!] } : engine === "codex" ? { instanceId: "deskCodex", model: options.astra ? "gpt-6.3-astra" : main || options.codexEnded ? "gpt-fake-default" : "gpt-5.5" } : { instanceId: "deskClaude", model: options.astra ? "claude-sonnet-5-6" : "claude-opus-5-6" }), ...(options.oldModel && { model: options.oldModel }), ...(options.picked && { model: options.picked }) };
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
  return { api, events: () => "http://127.0.0.1:" + port + "/api/events", say, another, signIns, stopChat: () => api(path + "/interrupt", "POST", { threadId: bot.threadId }), profiles, claude, codex, transcripts, board: () => api("usage/board"), useMain: (id: string) => api("accounts/" + id + "/default", "POST"), dump, pick: () => api(path, "PATCH", { modelSelection: { ...modelSelection, effort: "high" } }), codexSlot, current, rows, wait, login, boot, refresh, plan, usage, dir, gates, main, advance: (by = hour + 60_000) => writeFileSync(clock, "+" + by),
    turns: () => read(plan + ".turns").split("\n").filter(Boolean) };
}
