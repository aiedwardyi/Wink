// An emoji put on a reply while the bot works reaches the running turn, over the real server and driver.
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { harnessFetch, spawnHarness, stopHarness } from "./testing/harness-auth.ts";
import { freePort } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const HOOK = join(import.meta.dirname, "testing", "spawn-log-hook.ts");
const BLOCK = /^The following message reactions are conversation feedback\. .*\n- On “The plan is ready”: User 👎 \(reject\/negative\)$/;
const MARK_LINE = "- On “The plan is ready”: User 👎 (reject/negative)";
let home: string;
let child: ChildProcess;
const at = (name: string) => join(home, name);
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue | undefined };
type JsonBody = { [key: string]: JsonValue | undefined };
const rows = (name: string) => existsSync(at(name)) ? readFileSync(at(name), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
const prompts = (): string[] => rows("prompts.ndjson").map(({ text }) => text);
const given = () => rows("given.ndjson").flatMap((answers) => answers.flatMap(({ response }: any) => response.hookSpecificOutput?.additionalContext ?? []));
const api = async (method: string, path: string, body?: JsonBody, bearer?: string): Promise<any> => {
  const headers = new Headers({ "content-type": "application/json" });
  if (bearer) headers.set("authorization", `Bearer ${bearer}`);
  const res = await harnessFetch(`${BASE}${path}`, { method, headers, body: body && JSON.stringify(body) });
  expect(res.status, path).toBeLessThan(300);
  return res.json();
};
const shown = async (id: string) => (await api("GET", "/api/bots?messages=200")).bots.find((bot: any) => bot.id === id);
const reply = (answer: string, ...before: JsonBody[]) => writeFileSync(at("reply.json"), JSON.stringify([
  ...before,
  { type: "assistant", message: { id: `msg-${answer}`, model: "claude-fake", content: [{ type: "text", text: answer }] } },
  { type: "result", is_error: false, stop_reason: "end_turn", total_cost_usd: 0.01 },
]));
const send = async (bot: { id: string }, text: string, answer: string, ...before: JsonBody[]) => {
  reply(answer, ...before);
  await api("POST", `/api/bots/${bot.id}/messages`, { text });
};
const answered = (bot: { id: string }, answer: string): Promise<string> => vi.waitFor(async () => {
  const now = await shown(bot.id);
  expect(now.busy).toBe(false);
  expect(now.messages.at(-1).text).toBe(answer);
  const id: string = now.messages.at(-1).id;
  return id;
}, { timeout: 20_000, interval: 50 });
const newBot = async (name: string): Promise<{ id: string; threadId: string }> => {
  const { bot } = await api("POST", "/api/bots", { name });
  await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "claude", model: "claude-fake" } });
  return bot;
};
const held = async (tag: string) => {
  await vi.waitFor(() => expect(existsSync(at(`holds/${tag}.argv`))).toBe(true), { timeout: 25_000, interval: 50 });
  return () => writeFileSync(at(`holds/${tag}`), "");
};
const token = async (botId: string): Promise<string> => vi.waitFor(() => {
  const hit = rows("spawns.ndjson").findLast((row: any) => row.event === "spawn" && row.agents?.OMB_BOT_ID === botId);
  expect(hit?.agents?.OMB_COMMS_TOKEN).toBeTruthy();
  const value: string = hit.agents.OMB_COMMS_TOKEN;
  return value;
}, { timeout: 15_000, interval: 50 });
const start = async () => {
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, OMB_PORT: String(PORT), SPAWN_LOG: at("spawns.ndjson") };
  for (const key of ["PATH", "SystemRoot", "TEMP", "TMP"]) if (process.env[key]) env[key] = process.env[key];
  child = spawnHarness(process.execPath, ["--import", pathToFileURL(HOOK).href, join(import.meta.dirname, "index.ts")], { cwd: join(import.meta.dirname, ".."), env, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr!.on("data", (chunk) => (stderr += chunk));
  child.stdout!.resume();
  await vi.waitFor(async () => {
    if (child.exitCode !== null) throw new Error(stderr.slice(-2000));
    expect((await harnessFetch(`${BASE}/api/health`)).ok).toBe(true);
  }, { timeout: 30_000, interval: 150 });
};

beforeAll(async () => {
  home = createFixtureHome("omb-reaction-note-");
  mkdirSync(at(".orbit"), { recursive: true });
  mkdirSync(at("holds"), { recursive: true });
  writeFileSync(at(".orbit/config.json"), JSON.stringify({ instances: { claude: {
    driver: "claudeAgent",
    environment: { FAKE_CLAUDE_HOLD_DIR: at("holds"), FAKE_CLAUDE_REPLY_FIXTURE: at("reply.json"), FAKE_CLAUDE_PROMPT_LOG: at("prompts.ndjson"), FAKE_CLAUDE_COMPACT_LOG: at("given.ndjson") },
    config: { cli: `"${process.execPath}" "${join(import.meta.dirname, "testing", "fake-claude-cli.ts")}"`, permissionMode: "bypassPermissions" },
  } } }));
  await start();
}, 40_000);
afterAll(async () => {
  await stopHarness(child);
  removeTestData(home);
});

it("reaches the running turn once, with no request of its own, also after a restart", async () => {
  const { bot } = await api("POST", "/api/bots", { name: "Pixel" });
  await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "claude", model: "claude-fake" } });
  await send(bot, "make a plan", "The plan is ready");
  const reply = await answered(bot, "The plan is ready");
  await send(bot, "now build it", "Built", { tool_hook: { tool_name: "Read", until: true } });
  await vi.waitFor(async () => expect((await shown(bot.id)).busy).toBe(true), { timeout: 10_000 });
  await api("POST", `/api/threads/${bot.threadId}/messages/${reply}/reactions`, { emoji: "👎" });
  await answered(bot, "Built");
  expect(given()).toEqual([expect.stringMatching(BLOCK)]);
  await stopHarness(child);
  await start();
  await send(bot, "thanks", "Welcome", { tool_hook: { tool_name: "Read" } });
  await answered(bot, "Welcome");
  expect(given()).toHaveLength(1);
  expect(prompts()).toHaveLength(3);
  expect(prompts().join("\n")).not.toContain("👎");
}, 90_000);

it("skips a manual routine and rides the next message", async () => {
  const bot = await newBot("ManualRoutine");
  await send(bot, "make a plan", "The plan is ready");
  const msg = await answered(bot, "The plan is ready");
  const { routine } = await api("POST", "/api/routines", {
    name: "Check", prompt: "check hold:manual-routine", botId: bot.id, runOn: "maus", enabled: false,
    schedule: { type: "once", at: Date.now() + 86_400_000 },
  });
  const before = given().length;
  const { run } = await api("POST", `/api/routines/${routine.id}/run`, {});
  const release = await held("manual-routine");
  try {
    await api("POST", `/api/threads/${bot.threadId}/messages/${msg}/reactions`, { emoji: "👎" });
    reply("Checked", { tool_hook: { tool_name: "Read" } });
  } finally {
    release();
  }
  await vi.waitFor(async () => {
    const runs = (await api("GET", "/api/routines")).runs;
    expect(runs.find((r: any) => r.id === run.id)?.status).toBe("completed");
    expect((await shown(bot.id)).busy).toBe(false);
  }, { timeout: 20_000, interval: 50 });
  expect(given().slice(before)).toEqual([]);
  await send(bot, "manual next", "Manual next");
  await answered(bot, "Manual next");
  expect(prompts().findLast((p) => p.includes("manual next"))).toContain(MARK_LINE);
}, 60_000);

it("skips a wake alarm and rides the next message", async () => {
  const bot = await newBot("WakeAlarm");
  await send(bot, "make a plan hold:wake-set", "The plan is ready");
  const releaseSet = await held("wake-set");
  let wakeId = "";
  try {
    const wake = await api("POST", "/api/internal/wake", {
      at: new Date(Date.now() + 120_000).toISOString(), note: "check hold:wake-fire",
    }, await token(bot.id));
    wakeId = wake.id;
  } finally {
    releaseSet();
  }
  const msg = await answered(bot, "The plan is ready");
  await api("PATCH", `/api/routines/${wakeId}`, { schedule: { type: "once", at: Date.now() + 200 } });
  const before = given().length;
  const release = await held("wake-fire");
  try {
    await api("POST", `/api/threads/${bot.threadId}/messages/${msg}/reactions`, { emoji: "👎" });
    reply("Woke", { tool_hook: { tool_name: "Read" } });
  } finally {
    release();
  }
  await vi.waitFor(async () => {
    const runs = (await api("GET", "/api/routines")).runs;
    expect(runs.find((r: any) => r.routineId === wakeId)?.status).toBe("completed");
    expect((await shown(bot.id)).busy).toBe(false);
  }, { timeout: 20_000, interval: 50 });
  expect(given().slice(before)).toEqual([]);
  await send(bot, "wake next", "Wake next");
  await answered(bot, "Wake next");
  expect(prompts().findLast((p) => p.includes("wake next"))).toContain(MARK_LINE);
}, 60_000);

it("skips ask_bot and rides the next message", async () => {
  const chief = await newBot("AskChief");
  const helper = await newBot("AskHelper");
  await send(helper, "make a plan", "The plan is ready");
  const msg = await answered(helper, "The plan is ready");
  await send(chief, "start hold:ask-chief", "Chief done");
  const releaseChief = await held("ask-chief");
  try {
    const before = given().length;
    const ask = api("POST", "/api/internal/ask-bot", { toBotId: helper.id, message: "audit hold:ask-peer" }, await token(chief.id));
    const releaseHelper = await held("ask-peer");
    try {
      await api("POST", `/api/threads/${helper.threadId}/messages/${msg}/reactions`, { emoji: "👎" });
      reply("Asked", { tool_hook: { tool_name: "Read" } });
    } finally {
      releaseHelper();
    }
    await ask;
    await vi.waitFor(async () => expect((await shown(helper.id)).busy).toBe(false), { timeout: 20_000, interval: 50 });
    expect(given().slice(before)).toEqual([]);
    await send(helper, "ask next", "Ask next");
    await answered(helper, "Ask next");
    expect(prompts().findLast((p) => p.includes("ask next"))).toContain(MARK_LINE);
  } finally {
    reply("Chief done");
    releaseChief();
    await answered(chief, "Chief done");
  }
}, 60_000);

it("skips delegate_bot and rides the next message", async () => {
  const chief = await newBot("DelegateChief");
  const helper = await newBot("DelegateHelper");
  await send(helper, "make a plan", "The plan is ready");
  const msg = await answered(helper, "The plan is ready");
  await send(chief, "start hold:del-chief", "Chief delegated");
  const releaseChief = await held("del-chief");
  try {
    await api("POST", "/api/internal/delegate-bot", { toBotId: helper.id, message: "audit hold:del-peer" }, await token(chief.id));
  } finally {
    releaseChief();
  }
  await answered(chief, "Chief delegated");
  const before = given().length;
  const releaseHelper = await held("del-peer");
  try {
    await api("POST", `/api/threads/${helper.threadId}/messages/${msg}/reactions`, { emoji: "👎" });
    reply("Delegated", { tool_hook: { tool_name: "Read" } });
  } finally {
    releaseHelper();
  }
  await vi.waitFor(async () => {
    expect((await shown(helper.id)).busy).toBe(false);
    expect((await shown(chief.id)).busy).toBe(false);
  }, { timeout: 20_000, interval: 50 });
  expect(given().slice(before)).toEqual([]);
  await send(helper, "delegate next", "Delegate next");
  await answered(helper, "Delegate next");
  expect(prompts().findLast((p) => p.includes("delegate next"))).toContain(MARK_LINE);
}, 60_000);
