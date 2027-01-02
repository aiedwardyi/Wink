// A turn that runs while Map still loads its chat, a send steered into it, and a composer focus then, read that chat
// by key, newest first or once the load lands: a whole read stalls the server and makes the load quit. cold-turn-hook.ts
// unloads the chat at each send.
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";

import type { Message } from "./store.ts";
import { harnessFetch as fetch, spawnHarness as spawn, stopHarness } from "./testing/harness-auth.ts";
import { freePort } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";
import { TYPED_VALUES_HEADER } from "./typed-values.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const states = ["cold", "loading", "loaded"];
let child: ChildProcess;
let home: string;
let log: string;
let gates: string;
let stderr = "";

const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};
const entries = (): Array<Record<string, any>> => existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
const waitFor = async (predicate: () => boolean, what: string) => {
  const deadline = Date.now() + 30_000;
  while (!predicate()) {
    if (Date.now() > deadline || child.exitCode !== null) throw new Error(`timed out waiting for ${what}. stderr: ${stderr.slice(-2000)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};
const wholeReads = (threadId: string, from = 0) => entries().slice(from).filter((entry) => entry.wholeRead === threadId);

async function turnWhileLoading(): Promise<{ id: string; threadId: string }> {
  const bot = (await api("POST", "/api/bots")).body.bot;
  await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "claude", model: "claude-fake" } });
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "hello there" })).status).toBe(202);
  await waitFor(() => entries().some((entry) => entry.settled === bot.threadId), "the turn to settle");
  return bot;
}

beforeAll(async () => {
  home = createFixtureHome("omb-cold-turn-");
  mkdirSync(join(home, ".orbit"), { recursive: true });
  log = join(home, "cold-turn.jsonl");
  gates = join(home, "gates");
  mkdirSync(gates);
  const instance = { driver: "claudeAgent", environment: { FAKE_CLAUDE_MODE: "narration-plain", FAKE_CLAUDE_PROMPT_LOG: join(home, "prompts") }, config: { cli: `"${process.execPath}" "${FAKE_CLAUDE}"`, permissionMode: "bypassPermissions" } };
  const steer = { ...instance, environment: { FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_UNTIL_STEER: "1" } };
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances: { claude: instance, other: instance, steer } }));
  writeFileSync(join(home, ".orbit", "profile-sync.json"), JSON.stringify({
    workspaceId: "shop", deviceId: "here", folder: null, botMap: Object.fromEntries(states.map(id => [id, id])),
  }));
  writeFileSync(join(home, ".orbit", "bots.json"), JSON.stringify(states.map(threadId => ({
    id: threadId, name: threadId, threadId, color: "white", createdAt: 1, notifications: false, computer: "off", resumeCursors: {},
    tasks: [{ threadId, title: threadId, createdAt: 1, resumeCursors: {} }],
    modelSelection: { instanceId: "claude", model: "claude-fake" },
  }))));
  const hooks = ["clock-hook.ts", "cold-turn-hook.ts"].flatMap(name => ["--import", pathToFileURL(join(SERVER_DIR, "testing", name)).href]);
  child = spawn(process.execPath, [...hooks, join(SERVER_DIR, "index.ts")], {
    cwd: join(SERVER_DIR, ".."),
    env: {
      ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"]
        .flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : []))),
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, "AppData", "Roaming"),
      LOCALAPPDATA: join(home, "AppData", "Local"),
      OMB_PORT: String(PORT),
      OMB_THREAD_SYNC_V2: "1",
      CLOCK_FILE: join(home, "clock"),
      COLD_TURN_LOG: log,
      COLD_TURN_GATES: gates,
    },
  });
  child.stderr!.on("data", (chunk) => (stderr += chunk));
  const deadline = Date.now() + 30_000;
  for (;;) {
    if ((await globalThis.fetch(`${BASE}/api/health`).catch(() => null))?.ok) break;
    if (Date.now() > deadline || child.exitCode !== null) throw new Error(`server start: ${stderr.slice(-2000)}`);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}, 40_000);

afterAll(async () => {
  await stopHarness(child);
  removeTestData(home);
});

it.each(states)("answers both sends after a synced summary with a saved contact (%s)", async (threadId) => {
  child.send({ summary: threadId });
  await waitFor(() => entries().some(entry => entry.summary === threadId), "the summary");
  const summary = entries().find(entry => entry.summary === threadId)!;
  expect(summary.block).toContain(TYPED_VALUES_HEADER);
  expect(summary.loaded).toBe(threadId === "loaded");
  const from = entries().length;
  const chat = async () => (await api("GET", "/api/bots?messages=200")).body.bots.find((row: any) => row.id === threadId);
  const clock = join(home, "clock");
  onTestFinished(() => writeFileSync(clock, ""));
  const start = Date.now();
  const send = async (n: number, sentAfterId: string): Promise<Message> => {
    const text = `Add ${threadId}-MARK${n}`;
    const actedAt = start + (n - 1) * 5000;
    writeFileSync(clock, `=${actedAt}`);
    const result = await api("POST", `/api/bots/${threadId}/messages`, { text, threadId, sendId: `send-${threadId}-line-${n}`, sentAfterId, sendSeq: n, actedAt });
    expect(result).toMatchObject({ status: 202, body: { message: { text, sentAfterId } } });
    writeFileSync(join(gates, threadId), "");
    await vi.waitFor(async () => expect((await chat()).busy).toBe(false), { timeout: 30_000 });
    return result.body.message;
  };
  const first = await send(1, summary.id);
  expect(first.parentId).toBe(summary.id);
  expect.soft(entries().find(entry => entry.sent === first.id)).toMatchObject({ cached: first.id, saved: first.id });
  expect.soft(wholeReads(threadId, from)).toEqual([]);
  expect.soft(entries().filter(entry => entry.started === threadId)).toHaveLength(1);
  const second = await send(2, first.id);
  expect(second.at - first.at).toBe(5000);
  expect.soft(second.parentId).not.toBe(first.parentId);
  const messages: Message[] = (await chat()).messages;
  const rows = messages.slice(messages.findIndex(row => row.id === summary.id) + 1);
  expect.soft(rows.map(row => row.parentId)).toEqual([summary.id, ...rows.slice(0, -1).map(row => row.id)]);
  expect.soft(rows.filter(row => row.role === "user" || row.text === "plain reply").map(row => row.text)).toEqual([first.text, "plain reply", second.text, "plain reply"]);
  const prompts = readFileSync(join(home, "prompts"), "utf8").trim().split("\n").map(line => JSON.parse(line).text);
  expect(prompts.flatMap(text => text.match(new RegExp(`Add ${threadId}-MARK[12]`, "g")) ?? [])).toEqual([first.text, second.text]);
}, 60_000);

it("runs a turn on a chat Map is still loading without reading it whole, and the load lands with the turn's rows", async () => {
  const bot = await turnWhileLoading();
  // the app's first paint warms its chats while the load still waits
  writeFileSync(join(gates, "paint"), "");
  await waitFor(() => entries().some((entry) => entry.painted), "the warm after paint");
  expect(wholeReads(bot.threadId)).toEqual([]);
  writeFileSync(join(gates, bot.threadId), "");
  await waitFor(() => entries().some((entry) => entry.landed === bot.threadId), "the load to land");
  const shown = (await api("GET", "/api/bots?messages=200")).body.bots.find((row: any) => row.id === bot.id);
  expect(shown.messages.map((row: any) => row.text).filter(Boolean)).toEqual(expect.arrayContaining(["hello there", "plain reply"]));
  expect(shown.unread).toBe(true);
}, 60_000);

it("prepares a composer focus with no resume cursor on a chat Map is still loading without reading it whole", async () => {
  const bot = await turnWhileLoading();
  const from = entries().length;
  writeFileSync(join(gates, "unload"), bot.threadId);
  await waitFor(() => entries().slice(from).some((entry) => entry.unloaded === bot.threadId), "the chat to unload");
  expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "other", model: "claude-fake" } })).status).toBe(200);
  expect((await api("POST", `/api/bots/${bot.id}/prewarm`)).body).toMatchObject({ prepared: true });
  expect(wholeReads(bot.threadId, from)).toEqual([]);
  writeFileSync(join(gates, bot.threadId), "");
  await waitFor(() => entries().slice(from).some((entry) => entry.landed === bot.threadId), "the load to land");
}, 60_000);

it("steers a send into a turn on a chat Map is still loading without reading it whole, with no reaction of the bot's", async () => {
  const bot = (await api("POST", "/api/bots")).body.bot;
  await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "steer", model: "claude-fake" } });
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "hello there" })).status).toBe(202);
  await waitFor(() => entries().some((entry) => entry.started === bot.threadId), "the turn to start");
  const from = entries().length;
  const steer = api("POST", `/api/bots/${bot.id}/messages`, { text: "Please add a test for the parser." });
  writeFileSync(join(gates, bot.threadId), "");
  const sent = (await steer).body;
  expect(sent).toMatchObject({ steered: true });
  await waitFor(() => entries().slice(from).some((entry) => entry.landed === bot.threadId), "the load to land");
  await waitFor(() => entries().slice(from).some((entry) => entry.settled === bot.threadId), "the turn to settle");
  expect(wholeReads(bot.threadId, from)).toEqual([]);
  const shown = (await api("GET", "/api/bots?messages=200")).body.bots.find((row: any) => row.id === bot.id);
  const row = shown.messages.find((message: any) => message.id === sent.message.id);
  expect(row).toMatchObject({ id: sent.message.id, steered: true });
  expect(row.reactions ?? []).toEqual([]);
}, 60_000);

it("answers a send while its chat still loads, once for its retry too, and shows the bot working until the turn", async () => {
  const bot = await turnWhileLoading();
  const from = entries().length;
  const shown = async () => (await api("GET", "/api/bots?messages=200")).body.bots.find((row: any) => row.id === bot.id);
  const sentAfterId = (await shown()).messages.at(-1).id;
  const body = { text: "and one more", threadId: bot.threadId, sendId: "send-while-loading", actedAt: Date.now(), sentAfterId };
  const receipts: any[] = [];
  const send = () => api("POST", `/api/bots/${bot.id}/messages`, body).then((receipt) => receipts.push(receipt));
  void send();
  await vi.waitFor(() => expect(receipts).toMatchObject([{ status: 202, body: { ok: true, message: { text: "and one more" } } }]), 10_000);
  expect(entries().some((entry) => entry.landed === bot.threadId)).toBe(false);
  expect(await shown()).toMatchObject({ busy: true, workingThreadId: bot.threadId });
  void send();
  await vi.waitFor(() => expect(receipts).toHaveLength(2), 10_000);
  expect(receipts[1].body.message.id).toBe(receipts[0].body.message.id);
  writeFileSync(join(gates, bot.threadId), "");
  await waitFor(() => entries().slice(from).some((entry) => entry.settled === bot.threadId), "the turn to settle");
  expect(wholeReads(bot.threadId, from)).toEqual([]);
  const after = await shown();
  expect(after.messages.filter((row: any) => row.role === "user").map((row: any) => row.text)).toEqual(["hello there", "and one more"]);
  expect(after.busy).toBe(false);
}, 60_000);
