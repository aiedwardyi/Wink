// A routine run rings in its chat by key: a whole read of a long chat that is not loaded stalls the server, and a call's token waits behind it.
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";

import { KEEP_GOING_RULES } from "./keep-going.ts";
import { loadProfileSyncSettings, saveProfileSyncSettings } from "./profile-sync.ts";
import { harnessFetch as fetch, spawnHarness as spawn, stopHarness } from "./testing/harness-auth.ts";
import { freePort } from "./testing/ports.ts";
import { openSse } from "./testing/sse.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const CLI = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const ROWS = 100_000;
type Body = Record<string, string | number | boolean | Record<string, string | number>>;
let child: ChildProcess | undefined;
let home: string | undefined;

afterEach(async () => {
  await stopHarness(child);
  child = undefined;
  if (home) removeTestData(home);
  home = undefined;
});

async function boot(dir: string, clockFile?: string) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = { HOME: dir, USERPROFILE: dir, OMB_PORT: String(port) };
  env.OMB_USER_DATA = join(dir, ".orbit");
  if (process.env.PATH) env.PATH = process.env.PATH;
  // Without SystemRoot, winsock fails to initialize in the child.
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  const args = [join(SERVER_DIR, "index.ts")];
  if (clockFile) {
    env.CLOCK_FILE = clockFile;
    args.unshift("--import", pathToFileURL(join(SERVER_DIR, "testing", "clock-hook.ts")).href);
  }
  const server = spawn(process.execPath, args, { cwd: join(SERVER_DIR, ".."), env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  child = server;
  let stderr = "";
  server.stderr!.on("data", (chunk) => (stderr += chunk));
  const deadline = Date.now() + 30_000;
  while (!(await fetch(`${base}/api/health`).then((res) => res.ok, () => false))) {
    if (Date.now() > deadline || server.exitCode !== null) throw new Error(`server start: ${stderr.slice(-2000)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const api = async (method: string, path: string, body?: Body): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  return Object.assign(api, { events: () => openSse(`${base}/api/events`) });
}

function seed(file: string, threadId: string, count = ROWS) {
  const db = new DatabaseSync(file);
  const insert = db.prepare("INSERT INTO messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const at = Date.now() - ROWS;
  let parentId: string | null = null;
  db.exec("BEGIN");
  for (let i = 0; i < count; i++) {
    const id = `seed-${i}`;
    const role = i % 2 ? "bot" : "user";
    const text = `line ${i} ${"of an old conversation ".repeat(18)}`;
    insert.run(threadId, id, at + i, role, "text", text, JSON.stringify({ id, at: at + i, parentId, role, kind: "text", text }));
    parentId = id;
  }
  db.prepare("INSERT OR REPLACE INTO thread_state (thread_id, active_leaf_id) VALUES (?, ?)").run(threadId, parentId);
  db.exec("COMMIT");
  db.close();
}

it("sends the opening page to both windows when an alert switches a long chat", async () => {
  const dir = wakeProfile(Date.now() + 900_000);
  await boot(dir);
  await stopHarness(child);
  seed(join(dir, ".orbit", "messages.db"), "source", 3_000);
  const api = await boot(dir);
  const events = await api.events();
  try {
    const switched = await api("POST", "/api/bots/bot/tasks/source");
    expect(switched.status).toBe(200);
    const frame = await events.until(frame => frame.kind === "bot" && frame.bot.threadId === "source" && frame.bot.messages);
    const opened = (await api("GET", "/api/bots?messages=200")).body.bots.find((bot: any) => bot.id === "bot");
    const listed = (await api("GET", "/api/bots")).body.bots.find((bot: any) => bot.id === "bot");
    const native = await api("POST", "/api/bots/bot/tasks");
    for (const bot of [switched.body.bot, frame.bot, listed, native.body.bot]) {
      expect(Buffer.byteLength(JSON.stringify(bot))).toBeLessThan(150_000);
      expect(bot.messages).toHaveLength(200);
      expect(bot.messages).toEqual(opened.messages);
      expect(bot.hasMore).toBe(true);
    }
  } finally {
    events.close();
  }
});

it("rings a routine run in a long chat that is not loaded while a call token answers within 1 s", async () => {
  home = createFixtureHome("omb-routine-cold-");
  mkdirSync(join(home, ".orbit"), { recursive: true });
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances: { claude: { driver: "claudeAgent", config: { cli: CLI, fullAuto: true } } } }));
  let api = await boot(home);
  const bot = (await api("POST", "/api/bots")).body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).status).toBe(200);
  const routine = (await api("POST", "/api/routines", { name: "Check in", prompt: "Say hello", botId: bot.id, runOn: "maus", enabled: false, schedule: { type: "once", at: Date.now() + 900_000 } })).body.routine;
  await stopHarness(child);
  seed(join(home, ".orbit", "messages.db"), bot.threadId);
  api = await boot(home);

  let ran = false;
  const run = api("POST", `/api/routines/${routine.id}/run`).finally(() => (ran = true));
  const waits: number[] = [];
  do {
    const started = performance.now();
    expect((await api("POST", `/api/bots/${bot.id}/call/token`, {})).status).toBe(409);
    waits.push(performance.now() - started);
  } while (!ran);
  expect((await run).status).toBe(201);
  expect(Math.max(...waits)).toBeLessThan(1_000);
  const shown = (await api("GET", "/api/bots?messages=50")).body.bots.find((row: any) => row.id === bot.id);
  expect(shown.messages.some((row: any) => row.kind === "routine.run" && row.routineRun?.routineId === routine.id)).toBe(true);
}, 120_000);

type WakeOptions = { prompt?: string; reply?: unknown[]; workSteps?: boolean };

function wakeProfile(at: number, sourceThreadId = "source", queued = false, { prompt = "Say hello", reply, workSteps }: WakeOptions = {}) {
  const dir = home = createFixtureHome("omb-wake-chats-");
  const data = join(dir, ".orbit");
  mkdirSync(data, { recursive: true });
  const bot = {
    id: "bot", name: "Bot", threadId: "open", color: "white", createdAt: 1,
    notifications: Boolean(reply), computer: "off", resumeCursors: {},
    tasks: ["open", "source", "other"].map((threadId) => ({ threadId, title: threadId, createdAt: 1, resumeCursors: {} })),
    modelSelection: { instanceId: "claude", model: "claude-sonnet-5", mode: "pinned" },
  };
  writeFileSync(join(data, "bots.json"), JSON.stringify([bot]));
  if (reply) writeFileSync(join(dir, "reply.json"), JSON.stringify(reply));
  writeFileSync(join(data, "config.json"), JSON.stringify({ ...(workSteps ? { features: { showToolCalls: true } } : {}), instances: {
    claude: { driver: "claudeAgent", config: { cli: CLI, fullAuto: true }, environment: {
      FAKE_CLAUDE_HOLD_DIR: dir, FAKE_CLAUDE_PROMPT_LOG: join(dir, "inputs.jsonl"),
      ...(reply ? { FAKE_CLAUDE_HOLD_TOOL: "1", FAKE_CLAUDE_REPLY_FIXTURE: join(dir, "reply.json") } : {}),
    } },
  } }));
  const wake = { name: "Wake", wake: true, prompt, botId: bot.id, runOn: "maus", sourceThreadId, durationMinutes: 30 };
  const routines = queued ? [] : [{ ...wake, id: "timer", enabled: true, schedule: { type: "once", at }, nextRunAt: at, createdAt: at - 1000, updatedAt: at - 1000 }];
  const runs = queued ? [{ ...wake, id: "queued", routineId: "timer", routineName: "Wake", status: "queued", manual: false, scheduledFor: at, createdAt: at }] : [];
  writeFileSync(join(data, "routines.json"), JSON.stringify({ version: 1, routines, runs }));
  return dir;
}

type Api = Awaited<ReturnType<typeof boot>>;
const wakeRun = async (api: Api) => (await api("GET", "/api/routines")).body.runs.find((run: any) => run.routineId === "timer");
const openChat = async (api: Api) => (await api("GET", "/api/bots?messages=10")).body.bots.find((bot: any) => bot.id === "bot");

function providerInputs(dir: string): { text: string; systemPrompt: string }[] {
  return readFileSync(join(dir, "inputs.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
}

it.each([
  ["open", true, true],
  ["source", false, false],
  ["source", true, false],
] as const)("scopes Agentic Mode rules for a wake in %s with the open chat enabled=%s", async (thread, enabled, carriesRules) => {
  const dir = wakeProfile(Date.now(), thread);
  const data = join(dir, ".orbit");
  if (enabled) {
    const profile = saveProfileSyncSettings(data, loadProfileSyncSettings(data));
    writeFileSync(join(data, "keep-going.json"), JSON.stringify({ v: 1, bots: { bot: {
      on: true, ownerDeviceId: profile.deviceId, threadId: "open", revision: 1,
      steps: ["prepare summary"], approvedAt: Date.now(), receipts: [],
    } } }));
  }
  const api = await boot(dir);
  await expect.poll(() => wakeRun(api), { timeout: 15_000 }).toMatchObject({ status: "completed", sourceThreadId: thread });
  const bot = await openChat(api);
  expect(bot.threadId).toBe("open");
  expect(bot.keepGoing ?? null).toEqual(enabled ? { paused: null } : null);
  const inputs = providerInputs(dir);
  expect(inputs).toHaveLength(1);
  expect(inputs[0]!.text).toContain("Say hello");
  expect(inputs[0]!.systemPrompt.includes(KEEP_GOING_RULES)).toBe(carriesRules);
}, 30_000);

it("interrupts a one-minute routine and delivers the next wake exactly once", async () => {
  const now = Date.now();
  const dir = wakeProfile(now + 30_000);
  const clock = join(dir, "clock");
  writeFileSync(clock, "=" + now);
  const api = await boot(dir, clock);
  const scheduled = await api("POST", "/api/routines", {
    name: "Brief", prompt: "hold:brief", botId: "bot", runOn: "maus", durationMinutes: 1, schedule: { type: "once", at: now },
  });
  expect(scheduled.status).toBe(201);
  const brief = async () => (await api("GET", "/api/routines")).body.runs.find((run: any) => run.routineId === scheduled.body.routine.id);
  try {
    await expect.poll(brief, { timeout: 15_000 }).toMatchObject({ status: "running", durationMinutes: 1, startedAt: now });
    await expect.poll(() => providerInputs(dir)[0]?.text, { timeout: 10_000 }).toContain("hold:brief");
    writeFileSync(clock, "=" + (now + 59_999));
    await expect.poll(() => wakeRun(api), { timeout: 15_000 }).toMatchObject({ status: "queued" });
    expect((await brief()).status).toBe("running");
    writeFileSync(clock, "=" + (now + 60_000));
    await expect.poll(brief, { timeout: 15_000 }).toMatchObject({ status: "cancelled", finishedAt: now + 60_000 });
    await expect.poll(() => wakeRun(api), { timeout: 15_000 }).toMatchObject({ status: "completed", sourceThreadId: "source" });
    expect(providerInputs(dir).map((input) => input.text)).toEqual([expect.stringContaining("hold:brief"), expect.stringContaining("Say hello")]);
  } finally {
    writeFileSync(join(dir, "brief"), "");
  }
}, 80_000);

it("opens a committed wake with a bounded page after a manual request", async () => {
  const api = await boot(wakeProfile(Date.now(), "source", true));
  await expect.poll(() => wakeRun(api), { timeout: 15_000 }).toMatchObject({ id: "queued", wakeChat: true, status: "completed", sourceThreadId: "source" });
  expect(await openChat(api)).toMatchObject({ threadId: "open", unread: true });
  expect((await api("POST", "/api/bots/bot/tasks/other")).status).toBe(200);
  const opened = await api("POST", "/api/routine-runs/queued/open", {});
  expect(opened.status).toBe(200);
  expect(opened.body.bot).toMatchObject({ threadId: "source", messages: expect.any(Array) });
  expect(opened.body.bot.messages.length).toBeLessThanOrEqual(200);
  expect(opened.body.bot.messages.filter((row: any) => row.kind === "text" && row.role === "bot")).toHaveLength(1);
  expect((await api("POST", "/api/routine-runs/queued/seen")).status).toBe(200);
  expect((await api("POST", "/api/routine-runs/queued/open", {})).status).toBe(404);
}, 30_000);

it("waits for the open chat's turn before making the source wake available", async () => {
  const dir = wakeProfile(Date.now() + 6_000);
  const api = await boot(dir);
  const events = await api.events();
  try {
    expect((await api("POST", "/api/bots/bot/messages", { text: "hold:open-turn" })).status).toBe(202);
    await expect.poll(() => wakeRun(api), { timeout: 15_000 }).toMatchObject({ status: "queued" });
    expect(await openChat(api)).toMatchObject({ threadId: "open", busy: true });
    writeFileSync(join(dir, "open-turn"), "");
    await expect.poll(() => wakeRun(api), { timeout: 15_000 }).toMatchObject({ wakeChat: true, sourceThreadId: "source", status: "completed" });
    const run = await wakeRun(api);
    await events.until((frame) => frame.kind === "routine.run" && frame.run.id === run.id && frame.run.status === "completed");
    expect(events.frames.some((frame) => frame.kind === "wake.chat")).toBe(false);
    expect(await openChat(api)).toMatchObject({ threadId: "open", unread: true });
    const switched = await api("POST", `/api/routine-runs/${run.id}/open`);
    expect(switched.status).toBe(200);
    expect(await openChat(api)).toMatchObject({ threadId: "source" });
  } finally {
    events.close();
  }
}, 35_000);

it.each(["hosted room", "joined room", "deleted chat"])("keeps the open chat when the wake comes from a %s", async (kind) => {
  const dir = wakeProfile(Date.now(), "source", true);
  const data = join(dir, ".orbit");
  if (kind !== "joined room") {
    const file = join(data, "bots.json");
    const bots = JSON.parse(readFileSync(file, "utf8"));
    bots[0].tasks = bots[0].tasks.filter((task: any) => task.threadId !== "source");
    writeFileSync(file, JSON.stringify(bots));
  }
  if (kind === "joined room") {
    const rooms = new DatabaseSync(join(data, "joined.db"));
    rooms.exec("CREATE TABLE room_task_threads(thread_id TEXT PRIMARY KEY); INSERT INTO room_task_threads VALUES ('source')");
    rooms.close();
  } else if (kind === "hosted room") {
    writeFileSync(join(data, "groups.json"), JSON.stringify([{
      id: "room", name: "Room", threadId: "source", memberIds: ["bot"], createdAt: 1, bulletin: "",
      defaultResponder: { kind: "member", botId: "bot" },
    }]));
  }
  const api = await boot(dir);
  await expect.poll(() => wakeRun(api), { timeout: 15_000 }).toMatchObject({
    status: "completed", sourceThreadId: kind === "deleted chat" ? "open" : "source",
  });
  expect(await openChat(api)).toMatchObject({ threadId: "open" });
  expect((await api("POST", "/api/routine-runs/queued/open", {})).status).toBe(404);
}, 25_000);

const step = (id: string, name: string, failed = false) => [
  { type: "assistant", message: { content: [{ type: "tool_use", id, name, input: {} }] } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: failed ? "exit 1" : "ok", is_error: failed }] } },
];
const said = (text: string) => [
  ...(text ? [{ type: "assistant", message: { id: "said", content: [{ type: "text", text }] } }] : []),
  { type: "result", subtype: "success", is_error: false, result: text, total_cost_usd: 0 },
];
const QUIET = step("quiet", "mcp__agents__no_reply_needed");

async function heldWake(options: WakeOptions) {
  const dir = wakeProfile(Date.now(), "open", false, { prompt: "hold:wake", ...options });
  const clock = join(dir, "clock");
  const api = await boot(dir, clock);
  const events = await api.events();
  await expect.poll(() => existsSync(join(dir, "wake.argv")), { timeout: 15_000 }).toBe(true);
  return { dir, clock, api, events };
}

it.each([
  ["says nothing", [...step("task", "mcp__agents__update_task_state"), ...QUIET, ...said("")], false, null],
  ["has one failed command", [...step("command", "Bash", true), ...QUIET, ...said("")], false, null],
  ["has one failed command with Work Steps on", [...step("command", "Bash", true), ...QUIET, ...said("")], true, null],
  ["says something", [...step("task", "mcp__agents__update_task_state"), ...said("The report is ready.")], false, "The report is ready."],
] as const)("after 45 minutes, a wake that %s marks the chat and pops up only for what it shows", async (_name, reply, workSteps, words) => {
  const { dir, clock, api, events } = await heldWake({ reply: [...reply], workSteps });
  try {
    await expect.poll(async () => JSON.stringify((await openChat(api)).messages), { timeout: 15_000 }).toContain("Read");
    mkdirSync(join(dir, ".orbit", "workspaces", "bot"), { recursive: true });
    writeFileSync(join(dir, ".orbit", "workspaces", "bot", "MEMORY.md"), "- The owner likes short reports.\n");
    writeFileSync(clock, "+" + 45 * 60_000);
    writeFileSync(join(dir, "wake"), "");
    await expect.poll(() => wakeRun(api), { timeout: 15_000 }).toMatchObject({ status: "completed" });
    const run = await wakeRun(api);
    expect(run.finishedAt - run.startedAt).toBeGreaterThanOrEqual(45 * 60_000);
    await expect.poll(async () => (await openChat(api)).busy).toBe(false);
    const bot = await openChat(api);
    const steps = bot.messages.flatMap((row: any) => row.tool?.name ?? []);
    expect(steps).toContain("memory.save");
    expect(Boolean(bot.unread)).toBe(words !== null || workSteps);
    const popups = events.frames.filter((frame) => frame.kind === "notify").map((frame) => frame.notification.body);
    if (words) expect(popups).toEqual([words]);
    else expect(popups).toHaveLength(workSteps ? 1 : 0);
  } finally {
    events.close();
  }
}, 40_000);

it("leaves the chat read when a restart cuts a wake that showed nothing", async () => {
  const { dir, clock, events } = await heldWake({ reply: said("") });
  events.close();
  await stopHarness(child);
  const api = await boot(dir, clock);
  expect(await wakeRun(api)).toMatchObject({ status: "failed" });
  expect(Boolean((await openChat(api)).unread)).toBe(false);
}, 60_000);
