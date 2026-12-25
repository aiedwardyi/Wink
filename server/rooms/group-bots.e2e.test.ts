import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";

import { spawnHarness as spawn, harnessFetch as fetch, runTestNode } from "../testing/harness-auth.ts";
import { openSse, type SseRecorder } from "../testing/sse.ts";
import { createFixtureHome, removeTestData } from "../testing/test-home.ts";

const ROOMS_DIR = dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = join(ROOMS_DIR, "..");
const ROOT = join(SERVER_DIR, "..");
const TESTING = join(SERVER_DIR, "testing");
const PORT = 28800 + Math.floor(Math.random() * 10_000);
const BASE = `http://127.0.0.1:${PORT}`;

let child: ChildProcess;
let stream: SseRecorder;
let home: string;
let holdsDir: string;
let codexGate: string;
let claudePrompts: string;
let codexTurns: string;
let handoffPrompts: string;
let scribeTurns: string;
let stderr = "";

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
const api = async (method: string, path: string, body?: Json): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${BASE}${path}`, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
};
const waitFor = async (predicate: () => Promise<boolean>, what: string, ms = 30_000) => {
  const deadline = Date.now() + ms;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}. stderr: ${stderr.slice(-2000)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};
const ndjson = (path: string): any[] => (existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
const newBot = async (instanceId: string, name: string, model: string) => {
  const bot = (await api("POST", "/api/bots")).body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { name, modelSelection: { instanceId, model } })).status).toBe(200);
  return bot.id;
};
const makeGroup = async (name: string, memberIds: string[]) => {
  const created = await api("POST", "/api/groups", { name, memberIds, hosted: true });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return { id: created.body.group.id, roomId: created.body.group.hosted.roomId };
};
const sayInGroup = async (groupId: string, text: string) => {
  expect((await api("POST", `/api/groups/${groupId}/messages`, { text })).status).toBe(202);
};
const roomEntries = async (roomId: string) => {
  const db = JSON.stringify(pathToFileURL(join(ROOMS_DIR, "db.ts")).href);
  const read = await runTestNode(["--input-type=module", "-e", `import { recentRoomEntries } from ${db}; console.log(JSON.stringify(recentRoomEntries(process.env.ROOM_ID, 50)));`], {
    cwd: ROOT,
    env: { ...process.env, HOME: home, USERPROFILE: home, OMB_DATA_DIR: join(home, ".orbit"), ROOM_ID: roomId },
  });
  expect(read.status, read.stderr).toBe(0);
  const entries: Array<{ author: { kind: string; name: string }; text: string; replyToId?: string; askId?: string }> = JSON.parse(read.stdout);
  return entries;
};
const fromBot = async (roomId: string, name: string) =>
  (await roomEntries(roomId)).filter((entry) => entry.author.kind === "bot" && entry.author.name === name);
const groupWorking = async (groupId: string) =>
  (await api("GET", "/api/bots")).body.groups.find((g: any) => g.id === groupId)?.working === true;

beforeAll(async () => {
  home = createFixtureHome("omb-group-bots-");
  holdsDir = join(home, "holds");
  codexGate = join(home, "codex-gate");
  claudePrompts = join(home, "claude-slow-prompts.ndjson");
  codexTurns = join(home, "codex-slow-turns.ndjson");
  handoffPrompts = join(home, "handoff-prompts.ndjson");
  scribeTurns = join(home, "scribe-turns.ndjson");
  mkdirSync(join(home, ".orbit"), { recursive: true });
  mkdirSync(holdsDir, { recursive: true });
  const codexHome = join(home, ".codex");
  mkdirSync(codexHome, { recursive: true });
  const claims = Buffer.from(JSON.stringify({ sub: "group-bots", email: "fixture@example.test" })).toString("base64url");
  writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { id_token: "x." + claims + ".x" } }));
  mkdirSync(join(home, ".grok"), { recursive: true });
  writeFileSync(join(home, ".grok", "auth.json"), JSON.stringify({ fixture: { refresh_token: "fixture", email: "grok@example.test" } }));
  mkdirSync(join(home, ".config", "muse"), { recursive: true });
  writeFileSync(join(home, ".config", "muse", "auth.json"), JSON.stringify({ providers: { meta: { access_token: "fixture", user_email: "muse@example.test" } } }));
  const geminiDir = join(home, ".gemini", "antigravity-cli");
  mkdirSync(join(geminiDir, "log"), { recursive: true });
  writeFileSync(join(geminiDir, "antigravity-oauth-token"), "fixture");
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "_");
  writeFileSync(join(geminiDir, "log", "cli-" + stamp + ".log"), "applyAuthResult: email=fixture@example.test, authMethod=consumer, quotaProject=");
  const fixture = join(home, "handoff.json");
  writeFileSync(fixture, JSON.stringify([
    { type: "assistant", message: { id: "msg-1", content: [{ type: "text", text: "@Beta over to you" }] } },
    { type: "result", subtype: "success", is_error: false, result: "@Beta over to you", total_cost_usd: 0 },
  ]));
  const claude = (environment: Record<string, string> = {}) => ({
    driver: "claudeAgent",
    environment,
    config: { cli: `"${process.execPath}" "${join(TESTING, "fake-claude-cli.ts")}"`, permissionMode: "bypassPermissions" },
  });
  const codex = (environment: Record<string, string> = {}) => ({
    driver: "codex",
    environment: { CODEX_HOME: codexHome, ...environment },
    config: { cli: `"${process.execPath}" "${join(TESTING, "fake-codex-app-server.ts")}"` },
  });
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({
    instances: {
      claudeHandoff: claude({ FAKE_CLAUDE_REPLY_FIXTURE: fixture, FAKE_CLAUDE_PROMPT_LOG: handoffPrompts }),
      claudePlain: claude(),
      claudeSlow: claude({ FAKE_CLAUDE_HOLD_DIR: holdsDir, FAKE_CLAUDE_PROMPT_LOG: claudePrompts }),
      codexPlain: codex(),
      codexHandoff: codex({ FAKE_CODEX_MESSAGES: JSON.stringify([{ text: "@Beta over to you" }]), FAKE_CODEX_TURN_LOG: scribeTurns }),
      codexSlow: codex({ FAKE_CODEX_TOOL_GATE: codexGate, FAKE_CODEX_TURN_LOG: codexTurns }),
      geminiPlain: { driver: "antigravityAgent", environment: { FAKE_AGY_RESULT_RESPONSE: "hello from fake gemini" }, config: { cli: join(TESTING, "fake-agy-cli.ts") } },
      grokPlain: { driver: "grokAgent", environment: { FAKE_ACP_MODE: "happy" }, config: { cli: join(TESTING, "fake-acp-cli.ts"), fullAuto: true } },
      musePlain: { driver: "museAgent", environment: { META_API_KEY: "fixture-meta-key" }, config: { cli: join(TESTING, "fake-msp-cli.ts"), fullAuto: true } },
    },
  }));
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    cwd: ROOT,
    env: {
      ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"].flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : []))),
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, "AppData", "Roaming"),
      LOCALAPPDATA: join(home, "AppData", "Local"),
      CODEX_HOME: codexHome,
      OMB_PORT: String(PORT),
    },
  });
  child.stderr!.on("data", (c) => (stderr += c));
  await waitFor(async () => {
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
    return (await fetch(`${BASE}/api/health`).catch(() => null))?.ok === true;
  }, "the server", 40_000);
  stream = await openSse(`${BASE}/api/events`);
}, 60_000);

afterAll(async () => {
  stream?.close();
  child?.kill();
  await new Promise<void>((resolve) => {
    if (!child || child.exitCode !== null) return resolve();
    child.on("close", () => resolve());
    setTimeout(resolve, 5_000).unref?.();
  });
  removeTestData(home);
});

const handoffRound = async (group: string, aInstance: string, aName: string, aModel: string, bInstance: string, bName: string, bModel: string, bText: string) => {
  const a = await newBot(aInstance, aName, aModel);
  const b = await newBot(bInstance, bName, bModel);
  const crew = await makeGroup(group, [a, b]);
  await sayInGroup(crew.id, `@${aName} start`);
  await waitFor(async () => (await fromBot(crew.roomId, bName)).length > 0 && !(await groupWorking(crew.id)), `${bName}'s answer`);
  expect((await fromBot(crew.roomId, aName)).map((entry) => entry.text)).toEqual(["@Beta over to you"]);
  const answers = await fromBot(crew.roomId, bName);
  expect(answers.map((entry) => entry.text)).toEqual([bText]);
  expect(answers[0]!.replyToId).toBeUndefined();
  expect(answers[0]!.askId).toBeUndefined();
  return crew;
};

it("a Claude bot's reply @-mentions a Codex bot, which answers once, and the Claude bot's next turn reads it", async () => {
  const crew = await handoffRound("CrewA1", "claudeHandoff", "Alpha", "claude-fake", "codexPlain", "Beta", "gpt-6.1-sol", "done from fake codex");
  await sayInGroup(crew.id, "@Alpha again");
  await waitFor(async () => (await fromBot(crew.roomId, "Alpha")).length >= 2 && !(await groupWorking(crew.id)), "Alpha's second answer");
  expect((await fromBot(crew.roomId, "Alpha")).map((entry) => entry.text)).toEqual(["@Beta over to you", "@Beta over to you"]);
  expect((await fromBot(crew.roomId, "Beta")).map((entry) => entry.text)).toEqual(["done from fake codex", "done from fake codex"]);
  const prompts = ndjson(handoffPrompts).map((row: any) => String(row.text ?? ""));
  expect(prompts.length).toBeGreaterThanOrEqual(2);
  expect(prompts.at(-1)).toContain("done from fake codex");
}, 90_000);

it("a Codex bot's reply @-mentions a Claude bot, which answers once, and the Codex bot's next turn reads it", async () => {
  const crew = await handoffRound("CrewA2", "codexHandoff", "Scribe", "gpt-6.1-sol", "claudePlain", "Beta", "claude-fake", "hello from fake claude");
  await sayInGroup(crew.id, "@Scribe again");
  await waitFor(async () => (await fromBot(crew.roomId, "Scribe")).length >= 2 && !(await groupWorking(crew.id)), "Scribe's second answer");
  expect((await fromBot(crew.roomId, "Scribe")).map((entry) => entry.text)).toEqual(["@Beta over to you", "@Beta over to you"]);
  expect((await fromBot(crew.roomId, "Beta")).map((entry) => entry.text)).toEqual(["hello from fake claude", "hello from fake claude"]);
  const turns = ndjson(scribeTurns).map((row: any) => String(row.text ?? ""));
  expect(turns.at(-1)).toContain("hello from fake claude");
}, 90_000);

it("a Claude bot's reply @-mentions a Gemini bot, which answers once", async () => {
  await handoffRound("CrewA3", "claudeHandoff", "Alpha", "claude-fake", "geminiPlain", "Beta", "gemini-3-pro", "done from fake agy");
}, 90_000);

it("a Codex bot's reply @-mentions a Grok bot, which answers once", async () => {
  await handoffRound("CrewA4", "codexHandoff", "Scribe", "gpt-6.1-sol", "grokPlain", "Beta", "grok-4.6", "hello from fake acp");
}, 90_000);

it("a Claude bot's reply @-mentions a Muse bot, which answers once", async () => {
  await handoffRound("CrewA5", "claudeHandoff", "Alpha", "claude-fake", "musePlain", "Beta", "muse-spark", "hello from fake msp");
}, 90_000);

it("one message mentioning two bots gets one answer from each, and a second message sent while they work is answered after", async () => {
  const delta = await newBot("claudeSlow", "Delta", "claude-fake");
  const beta = await newBot("codexSlow", "Beta", "gpt-6.1-sol");
  const crew = await makeGroup("CrewC", [delta, beta]);
  writeFileSync(codexGate, "");
  await sayInGroup(crew.id, "@Delta @Beta please hold:cgate1");
  await waitFor(async () =>
    [...ndjson(claudePrompts).map((row: any) => String(row.text ?? "")), ...ndjson(codexTurns).map((row: any) => String(row.text ?? ""))].join("\n").includes("cgate1")
    || ndjson(codexTurns).length > 0, "the first bot's turn");
  await sayInGroup(crew.id, "@Delta @Beta second please");
  expect(await fromBot(crew.roomId, "Delta")).toHaveLength(0);
  expect(await fromBot(crew.roomId, "Beta")).toHaveLength(0);
  writeFileSync(join(holdsDir, "cgate1"), "");
  rmSync(codexGate, { force: true });
  await waitFor(async () => (await fromBot(crew.roomId, "Delta")).length >= 1, "Delta's first answer");
  await waitFor(async () => (await fromBot(crew.roomId, "Beta")).length >= 1, "Beta's answer");
  await waitFor(async () => (await fromBot(crew.roomId, "Delta")).length >= 2, "Delta's answer to the second message");
  await waitFor(async () => (await fromBot(crew.roomId, "Beta")).length >= 2, "Beta's answer to the second message");
  await waitFor(async () => !(await groupWorking(crew.id)), "the group to go idle");
  expect((await fromBot(crew.roomId, "Delta")).map((entry) => entry.text)).toEqual(["hello from fake claude", "hello from fake claude"]);
  expect((await fromBot(crew.roomId, "Beta")).map((entry) => entry.text)).toEqual(["done from fake codex", "done from fake codex"]);
}, 90_000);

it("Stop during a bot-to-bot exchange stops every bot in it and nothing restarts it", async () => {
  const alpha = await newBot("claudeHandoff", "Alpha", "claude-fake");
  const beta = await newBot("codexSlow", "Beta", "gpt-6.1-sol");
  const crew = await makeGroup("CrewD", [alpha, beta]);
  writeFileSync(codexGate, "");
  const turnsBefore = ndjson(codexTurns).length;
  await sayInGroup(crew.id, "@Alpha start");
  await waitFor(async () => (await fromBot(crew.roomId, "Alpha")).length >= 1, "Alpha's handoff line");
  await waitFor(async () => ndjson(codexTurns).length > turnsBefore && (await groupWorking(crew.id)), "Beta's held turn");
  const from = stream.frames.length;
  expect((await api("POST", `/api/groups/${crew.id}/interrupt`, {})).status).toBe(200);
  await waitFor(async () => !(await groupWorking(crew.id)), "the group to go idle");
  rmSync(codexGate, { force: true });
  await waitFor(async () => stream.frames.slice(from).some((frame: any) =>
    frame.kind === "runtime" && frame.event?.type === "turn.completed" && frame.event?.provider === "codex" && frame.event?.stopReason === "interrupted"), "Beta's interrupted turn to end");
  expect((await fromBot(crew.roomId, "Alpha")).map((entry) => entry.text)).toEqual(["@Beta over to you"]);
  expect((await fromBot(crew.roomId, "Beta")).map((entry) => entry.text)).toEqual(["Cancelled."]);
  expect(await groupWorking(crew.id)).toBe(false);
}, 90_000);

