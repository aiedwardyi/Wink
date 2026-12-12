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
const botSchema = z.object({ id: z.string(), threadId: z.string(), modelSelection: z.object({ instanceId: z.string(), mode: z.string().optional() }) });
const messageSchema = z.object({ role: z.string(), text: z.string().optional(), tool: z.object({ usageWait: z.object({ state: z.string(), account: z.string().optional() }).optional() }).optional() });
let home: string;
let child: ChildProcess | undefined;
async function stop() {
  if (child?.connected) child.send("shutdown");
  await waitForExit(child);
  child = undefined;
}
afterEach(async () => { await stop(); removeTestData(home); });

async function chat(engine: "claude" | "codex", options: { weekly?: boolean; tools?: boolean; pinned?: boolean; spent?: boolean; addedMain?: boolean; alternatives?: number; failAll?: boolean; noReply?: boolean; codexLimit?: boolean; reserved?: string } = {}) {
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
  const profile = (folder: string, email: string, fail: boolean) => {
    mkdirSync(folder, { recursive: true });
    const auth = join(folder, "status.json");
    const usage = join(folder, "usage.json");
    writeFileSync(auth, JSON.stringify({ loggedIn: true, email, authMethod: "claude.ai", configDirectory: folder }));
    const window = { utilization: 4, resets_at: null };
    writeFileSync(usage, JSON.stringify({ rate_limits_available: true, rate_limits: { five_hour: window, seven_day: window } }));
    writeFileSync(join(folder, "fixture.json"), JSON.stringify({
      FAKE_CLAUDE_MODE: fail ? (options.noReply ? "usage-limit-result" : "usage-limit-after-text") : "happy", FAKE_CLAUDE_AUTH_FILE: auth,
      FAKE_CLAUDE_GET_USAGE: usage, FAKE_USAGE_CALLS: join(folder, "reads"), FAKE_CLAUDE_PROMPT_LOG: join(folder, "prompts"),
    }));
  };
  profile(claude, "base@example.test", true);
  for (let i = 0; i < (options.alternatives ?? 0); i++) {
    const slot = await accounts.add("deskClaude");
    const email = "slot" + i + "@example.test";
    profile(slot.home, email, Boolean(options.failAll));
    await accounts.identify(slot.id, createHash("sha256").update(email).digest("hex"));
    profiles.unshift(slot);
  }
  if (options.reserved) writeFileSync(join(dir, "reserved-logins.json"), JSON.stringify([options.reserved]));
  usage(engine === "codex" || spent || options.codexLimit ? 100 : 1);
  let codexSlot;
  if (options.codexLimit) {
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
  writeFileSync(clock, "+0");
  writeFileSync(join(dir, "config.json"), JSON.stringify({ usageOrder: { orders: { deskClaude: ["deskClaude", ...profiles.map(p => p.id)] } }, features: { memoryNotes: false }, instances: {
    deskClaude: { driver: "claudeAgent", displayName: "Claude", config: { cli: cli("fake-claude-cli.ts"), permissionMode: "acceptEdits" },
      environment: { FAKE_CLAUDE_PROFILES: "1", CLAUDE_CONFIG_DIR: join(home, ".claude"), CLAUDE_CODE_OAUTH_TOKEN: "fixture-oauth",
        FAKE_CLAUDE_MODE: "usage-limit-after-text", FAKE_CLAUDE_RESET_AT: String(reset) } },
    deskCodex: { driver: "codex", displayName: "Codex", config: { cli: cli("fake-codex-app-server.ts") },
      environment: { FAKE_CODEX_PROFILES: "1", CODEX_HOME: codex, FAKE_CODEX_MODE: "bench-quiet", FAKE_CODEX_PLAN: plan } },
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
  if (spent) await api("usage/refresh/deskCodex?fresh=1", "POST");
  const { bot } = z.object({ bot: botSchema }).parse(await api("bots", "POST", { name: "Fixture" }));
  const path = "bots/" + bot.id;
  const modelSelection = { mode: pinned ? "pinned" : "automatic", ...(engine === "codex"
    ? { instanceId: "deskCodex", model: main ? "gpt-fake-default" : "gpt-5.5" } : { instanceId: "deskClaude", model: "claude-opus-5-5" }) };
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
  await api(path + "/messages", "POST", { text, threadId: bot.threadId, actedAt: Date.now() });
  return { profiles, codexSlot, current, rows, wait, login, boot, refresh, plan, usage, dir, main, advance: () => writeFileSync(clock, "+" + (hour + 60_000)),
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
  expect((await h.rows()).filter(row => row.role === "user")).toHaveLength(1);
  expect((await h.current()).modelSelection.mode).toBe("automatic");
}, 60_000);

it.each(["pinned Claude", "exhausted Codex"])("preserves the original wait with %s", async reason => {
  const h = await chat("claude", { pinned: reason === "pinned Claude", spent: reason === "exhausted Codex" });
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

it("rotates the actual Codex Main on a new limit after Auto handoff", async () => {
  const h = await chat("claude", { codexLimit: true });
  assert(h.codexSlot);
  await until(async () => expect(await h.wait()).toBe("finished"));
  expect((await h.current()).modelSelection).toMatchObject({ instanceId: "deskCodex", mode: "automatic" });
  expect(h.turns()).toHaveLength(1);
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
