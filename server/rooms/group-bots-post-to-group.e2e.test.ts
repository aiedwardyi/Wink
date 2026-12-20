import type { ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";

import { spawnHarness as spawn, harnessFetch as fetch, runTestNode } from "../testing/harness-auth.ts";
import { createFixtureHome, removeTestData } from "../testing/test-home.ts";

const ROOMS_DIR = dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = join(ROOMS_DIR, "..");
const ROOT = join(SERVER_DIR, "..");
const TESTING = join(SERVER_DIR, "testing");
const PORT = 28800 + Math.floor(Math.random() * 10_000);
const BASE = `http://127.0.0.1:${PORT}`;

let child: ChildProcess;
let home: string;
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

const POSTER_FAKE = `#!/usr/bin/env node
import { spawn } from "node:child_process";
const out = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const result = (id, value) => out({ jsonrpc: "2.0", id, result: value });
let agentsMcp = null;
function driveMcp(entry, tool, args) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    for (const { name, value } of entry.env ?? []) env[name] = value;
    const proc = spawn(entry.command, entry.args ?? [], { env, stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
    proc.on("error", reject);
    const timer = setTimeout(() => (proc.kill(), reject(new Error("mcp timeout"))), 60_000);
    let step = 0;
    let buf = "";
    const write = (obj) => proc.stdin.write(JSON.stringify(obj) + "\\n");
    proc.stdout.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === undefined) continue;
        if (step === 0) {
          step = 1;
          write({ jsonrpc: "2.0", method: "notifications/initialized" });
          write({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool, arguments: args } });
          continue;
        }
        clearTimeout(timer);
        proc.kill();
        resolve(String(msg.result?.content?.[0]?.text ?? ""));
      }
    });
    write({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
  });
}
async function handle(msg) {
  if (msg.id === undefined) return;
  switch (msg.method) {
    case "initialize":
      result(msg.id, { protocolVersion: 1, authMethods: [{ id: "cached_token" }] });
      break;
    case "authenticate":
      result(msg.id, {});
      break;
    case "session/new": {
      const servers = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers : [];
      agentsMcp = servers.find((s) => s?.name === "agents") ?? null;
      result(msg.id, { sessionId: "poster-session" });
      break;
    }
    case "session/load":
      result(msg.id, {});
      break;
    case "session/prompt": {
      let said = "poster error: no agents mcp";
      if (agentsMcp) {
        try {
          said = await driveMcp(agentsMcp, "post_to_group", { group: process.env.FAKE_POSTER_GROUP ?? "", text: process.env.FAKE_POSTER_TEXT ?? "" });
        } catch (e) {
          said = "poster error: " + String(e?.message ?? e);
        }
      }
      out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "said: " + said } } } });
      result(msg.id, { stopReason: "end_turn" });
      break;
    }
    default:
      result(msg.id, {});
  }
}
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    void handle(msg);
  }
});
setInterval(() => {}, 1_000);
`;

beforeAll(async () => {
  home = createFixtureHome("omb-group-bots-");
  mkdirSync(join(home, ".orbit"), { recursive: true });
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
  const poster = join(home, "poster-fake.ts");
  writeFileSync(poster, POSTER_FAKE);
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
      claudePlain: claude(),
      codexPlain: codex(),
      geminiPlain: { driver: "antigravityAgent", environment: { FAKE_AGY_RESULT_RESPONSE: "hello from fake gemini" }, config: { cli: join(TESTING, "fake-agy-cli.ts") } },
      grokPlain: { driver: "grokAgent", environment: { FAKE_ACP_MODE: "happy" }, config: { cli: join(TESTING, "fake-acp-cli.ts"), fullAuto: true } },
      musePlain: { driver: "museAgent", environment: { META_API_KEY: "fixture-meta-key" }, config: { cli: join(TESTING, "fake-msp-cli.ts"), fullAuto: true } },
      grokPoster: { driver: "grokAgent", environment: { FAKE_POSTER_GROUP: "CrewB", FAKE_POSTER_TEXT: "@Beta hello from private" }, config: { cli: poster, fullAuto: true } },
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
}, 60_000);

afterAll(async () => {
  child?.kill();
  await new Promise<void>((resolve) => {
    if (!child || child.exitCode !== null) return resolve();
    child.on("close", () => resolve());
    setTimeout(resolve, 5_000).unref?.();
  });
  removeTestData(home);
});

it.each([
  ["Claude", "member", "claudePlain", "claude-fake", "hello from fake claude"],
  ["Codex", "everyone", "codexPlain", "gpt-6.1-sol", "done from fake codex"],
  ["Gemini", "mentions", "geminiPlain", "gemini-3-pro", "done from fake agy"],
  ["Grok", "member", "grokPlain", "grok-4.6", "hello from fake acp"],
  ["Muse", "everyone", "musePlain", "muse-spark", "hello from fake msp"],
])("a private post_to_group @mention wakes %s once with the %s rule", async (_name, kind, instance, model, answer) => {
  const created = (await api("POST", "/api/bots")).body.bot;
  const poster = created.id;
  expect((await api("PATCH", `/api/bots/${poster}`, { name: "Poster", modelSelection: { instanceId: "grokPoster", model: "grok-4.6" } })).status).toBe(200);
  const beta = await newBot(instance, "Beta", model);
  const other = await newBot("claudePlain", "Other", "claude-fake");
  const crew = await makeGroup("CrewB", [poster, beta, other]);
  const defaultResponder: Json = { kind };
  if (kind === "member") defaultResponder.botId = other;
  expect((await api("PATCH", "/api/groups/" + crew.id, { defaultResponder })).status).toBe(200);
  expect((await api("POST", `/api/bots/${poster}/messages`, { text: "post to the group please" })).status).toBe(202);
  try {
    await waitFor(async () => (await fromBot(crew.roomId, "Poster")).some((entry) => entry.text === "@Beta hello from private"), "Poster's group line", 15_000);
  } catch (error) {
    const thread = await api("GET", `/api/threads/${created.threadId}/messages`).catch((e) => ({ status: 0, body: String(e) }));
    throw new Error(`${error instanceof Error ? error.message : String(error)}\nposter thread: ${JSON.stringify(thread.body).slice(0, 3000)}\nroom: ${JSON.stringify(await roomEntries(crew.roomId)).slice(0, 2000)}`);
  }
  try {
    await waitFor(async () => (await fromBot(crew.roomId, "Beta")).length > 0 && !(await groupWorking(crew.id)), "Beta's answer", 15_000);
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\nroom: ${JSON.stringify(await roomEntries(crew.roomId)).slice(0, 2000)}`);
  }
  expect((await roomEntries(crew.roomId)).map(entry => [entry.author.name, entry.text])).toEqual([
    ["Poster", "@Beta hello from private"],
    ["Beta", answer],
  ]);
}, 90_000);
