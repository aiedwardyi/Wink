// A start that cannot read an old chat file or the bot list keeps what a person wrote.
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

import type { Message } from "./store.ts";
import { harnessFetch, spawnHarness, stopHarness } from "./testing/harness-auth.ts";
import { freePort } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const FAKE_CLAUDE = join(import.meta.dirname, "testing", "fake-claude-cli.ts");
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
let home: string;
let child: ChildProcess | undefined;

interface Reply { bot: { id: string; threadId: string }; bots: Array<{ id: string; messages: Message[]; hasMore?: boolean }>; messages: Message[]; routine: { id: string }; runs: Array<{ status: string }> }

interface Body { modelSelection?: { instanceId: string; model: string }; name?: string; text?: string; prompt?: string; botId?: string; runOn?: string; enabled?: boolean; schedule?: { type: string; at: number }; durationMinutes?: number }

const api = async (method: string, path: string, body?: Body): Promise<{ status: number; body: Reply }> => {
  const res = await harnessFetch(`${BASE}${path}`, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) });
  // SAFETY: Reply names the fields these routes answer with.
  return { status: res.status, body: await res.json() as Reply };
};

async function start(): Promise<void> {
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, OMB_PORT: String(PORT) };
  if (process.env.PATH) env.PATH = process.env.PATH;
  // Without SystemRoot, winsock fails to initialize in the child.
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  child = spawnHarness(process.execPath, [join(import.meta.dirname, "index.ts")], { cwd: join(import.meta.dirname, ".."), env, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr!.on("data", (chunk) => (stderr += chunk));
  child.stdout!.resume();
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (await harnessFetch(`${BASE}/api/health`).then((res) => res.ok, () => false)) return;
    if (Date.now() > deadline || child.exitCode !== null) throw new Error(`server did not start (${child.exitCode}). stderr:\n${stderr}`);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

beforeAll(() => {
  home = createFixtureHome("omb-old-chat-");
  mkdirSync(join(home, ".orbit"), { recursive: true });
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances: { claude: { driver: "claudeAgent", config: { cli: `"${process.execPath}" "${FAKE_CLAUDE}"` } } } }));
});
afterEach(async () => {
  await stopHarness(child);
  for (const name of ["queued-sends.json", "delegation-receipts.json"]) rmSync(join(home, ".orbit", name), { force: true });
});
afterAll(() => removeTestData(home));

it("starts beside an old chat file that does not read, and the chat is whole once it does", async () => {
  await start();
  const { bot } = (await api("POST", "/api/bots", { name: "Pixel" })).body;
  // an engine of its own, so the send gets as far as the chat file on a PC with none
  expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "claude", model: "claude-fake" } })).status).toBe(200);
  const old = bot.threadId;
  await stopHarness(child);
  expect(existsSync(join(home, ".orbit", "messages.db"))).toBe(true);
  expect(existsSync(join(home, ".orbit", "messages.db-wal")), "the close leaves nothing outside messages.db").toBe(false);

  const file = join(home, ".orbit", `messages-${old}.json`);
  const whole = JSON.stringify([
    { id: "m1", role: "user", kind: "text", text: "earlier", at: 1 },
    { id: "m2", role: "bot", kind: "text", text: "answer", at: 2 },
  ]);
  const cut = whole.slice(0, -10);
  writeFileSync(file, cut);
  await start();
  const listed = async (query: string) => (await api("GET", `/api/bots${query}`)).body.bots.find((entry) => entry.id === bot.id);
  for (const query of ["", "?messages=50"]) expect(await listed(query), query).toMatchObject({ messages: [], hasMore: true });
  expect(await api("GET", `/api/threads/${old}/messages?limit=50`)).toMatchObject({ status: 500, body: { error: "Could not read chat history." } });
  const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text: "still there?" });
  expect(sent.status, JSON.stringify(sent.body)).toBeGreaterThanOrEqual(500);
  expect(readFileSync(file, "utf8")).toBe(cut);

  writeFileSync(file, whole);
  const page = await api("GET", `/api/threads/${old}/messages?limit=50`);
  expect(page.body.messages.map((message) => message.id)).toEqual(["m1", "m2"]);
  expect(existsSync(file)).toBe(false);
}, 120_000);

it.each(["a waiting line", "a handoff that was cut off"])("opens and stays open with %s for a chat whose old file does not read", async (what) => {
  await start();
  const { bot } = (await api("POST", "/api/bots", { name: "Amber" })).body;
  const other = (await api("POST", "/api/bots", { name: "Berry" })).body.bot;
  await stopHarness(child);
  const saved = (name: string) => join(home, ".orbit", name);
  // no engine answers to this name, so a line that goes out starts nothing
  const bots: Array<{ id: string; modelSelection?: object }> = JSON.parse(readFileSync(saved("bots.json"), "utf8"));
  for (const entry of bots) if (entry.id === bot.id || entry.id === other.id) entry.modelSelection = { instanceId: "gone", model: "none", mode: "pinned" };
  writeFileSync(saved("bots.json"), JSON.stringify(bots));
  const line = what === "a waiting line";
  const item = (messageId: string, seq: number, text: string) => ({ messageId, seq, text, prompt: text, waited: true });
  if (line) {
    writeFileSync(saved("queued-sends.json"), JSON.stringify([
      { botId: bot.id, threadId: bot.threadId, items: [item("wait-1", 1, "my waiting line")] },
      { botId: other.id, threadId: other.threadId, items: [item("wait-2", 2, "the other line")] },
    ]));
  } else {
    writeFileSync(saved("delegation-receipts.json"), JSON.stringify([
      { id: "handoff-1", sourceThreadId: bot.threadId, toBotId: other.id, toBotName: "Berry", status: "running", state: "running", kind: "delegation", finishedAt: Date.now(), source: { botId: bot.id, threadId: bot.threadId, turnId: "t1" } },
    ]));
  }
  const file = saved(`messages-${bot.threadId}.json`);
  const whole = JSON.stringify([{ id: "m1", role: "user", kind: "text", text: "earlier", at: 1 }]);
  writeFileSync(file, whole.slice(0, -5));
  const read = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=50`)).body.messages ?? [];
  const waiting = () => readFileSync(saved("queued-sends.json"), "utf8");

  for (let round = 0; round < 2; round++) {
    await start();
    if (line) await vi.waitFor(async () => expect((await read(other.threadId)).filter((message) => message.text === "the other line")).toHaveLength(1), { timeout: 15_000, interval: 100 });
    await api("GET", "/api/bots?messages=20");
    expect(child?.exitCode).toBeNull();
    if (line) expect(waiting()).toContain("my waiting line");
    await stopHarness(child);
    expect(readFileSync(file, "utf8")).toBe(whole.slice(0, -5));
  }
  if (line) expect(waiting()).not.toContain("the other line");

  writeFileSync(file, whole);
  await start();
  const late = line ? "my waiting line" : "interrupted by a restart";
  const said = async () => (await read(bot.threadId)).map((message) => message.text ?? message.tool?.name);
  await vi.waitFor(async () => expect(await said()).toContain(late), { timeout: 15_000, interval: 100 });
  expect((await said()).slice(0, 2)).toEqual(["earlier", late]);
  expect((await said()).filter((text) => text === late)).toHaveLength(1);
}, 120_000);

it("keeps a routine's run waiting while the bot list does not load", async () => {
  await start();
  const { bot } = (await api("POST", "/api/bots", { name: "Comet" })).body;
  const schedule = { type: "once", at: Date.now() + 86_400_000 };
  const made = await api("POST", "/api/routines", { name: "Report", prompt: "Write the report", botId: bot.id, runOn: "maus", enabled: true, schedule, durationMinutes: 30 });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  await stopHarness(child);

  const path = join(home, ".orbit", "bots.json");
  writeFileSync(path, readFileSync(path, "utf8").slice(0, -20));
  await start();
  expect((await api("POST", `/api/routines/${made.body.routine.id}/run`)).status).toBe(201);
  expect((await api("GET", "/api/routines")).body.runs.map((run) => run.status)).toEqual(["queued"]);
}, 120_000);
