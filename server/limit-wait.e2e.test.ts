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
const messageSchema = z.object({ turnModel: z.object({ instanceId: z.string() }).optional(), role: z.string(), text: z.string().optional(), tool: z.object({ usageWait: z.object({ state: z.string() }).optional() }).optional() });
let home: string;
let child: ChildProcess | undefined;
async function stop() {
  if (child?.connected) child.send("shutdown");
  await waitForExit(child);
  child = undefined;
}
afterEach(async () => { await stop(); removeTestData(home); });

async function chat(engine: "claude" | "codex", options: { weekly?: boolean; tools?: boolean; pinned?: boolean; spent?: boolean; addedMain?: boolean } = {}) {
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
    const claims = Buffer.from(JSON.stringify({ sub, name: "fixture-" + sub, iat: revision })).toString("base64url");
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
  usage(engine === "codex" || spent ? 100 : 1);
  writeFileSync(clock, "+0");
  writeFileSync(join(dir, "config.json"), JSON.stringify({ features: { memoryNotes: false }, instances: {
    deskClaude: { driver: "claudeAgent", displayName: "Claude", config: { cli: cli("fake-claude-cli.ts"), permissionMode: "acceptEdits" },
      environment: { CLAUDE_CONFIG_DIR: join(home, ".claude"), CLAUDE_CODE_OAUTH_TOKEN: "fixture-oauth",
        FAKE_CLAUDE_MODE: "usage-limit-after-text", FAKE_CLAUDE_RESET_AT: String(reset) } },
    deskCodex: { driver: "codex", displayName: "Codex", config: { cli: cli("fake-codex-app-server.ts") },
      environment: { CODEX_HOME: codex, FAKE_CODEX_MODE: "bench-quiet", FAKE_CODEX_PLAN: plan } },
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
  await api(path + "/messages", "POST", { text: marker, threadId: bot.threadId, actedAt: Date.now() });
  return { current, rows, wait, login, boot, refresh, plan, usage, dir, main, advance: () => writeFileSync(clock, "+" + (hour + 60_000)),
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
  expect((await h.rows()).filter(row => row.role === "user")).toMatchObject([{ turnModel: { instanceId: "deskCodex" } }]);
  expect((await h.current()).modelSelection.mode).toBe("automatic");
}, 60_000);

it.each(["pinned Claude", "exhausted Codex"])("preserves the original wait with %s", async reason => {
  const h = await chat("claude", { pinned: reason === "pinned Claude", spent: reason === "exhausted Codex" });
  await until(async () => expect(await h.wait()).toBe("waiting"));
  expect((await h.current()).modelSelection.instanceId).toBe("deskClaude");
  expect(h.turns()).toHaveLength(0);
}, 60_000);
