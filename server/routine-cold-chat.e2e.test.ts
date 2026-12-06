// A routine run rings in its chat by key: a whole read of a long chat that is not loaded stalls the server, and a call's token waits behind it.
import type { ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

import { waitForExit } from "./testing/cleanup.ts";
import { harnessFetch as fetch, spawnHarness as spawn } from "./testing/harness-auth.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const CLI = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const ROWS = 100_000;
type Body = Record<string, string | number | boolean | Record<string, string | number>>;
let child: ChildProcess | undefined;
let home: string | undefined;

afterEach(async () => {
  await waitForExit(child, { signal: "SIGTERM" });
  child = undefined;
  if (home) removeTestData(home);
  home = undefined;
});

async function boot(dir: string) {
  const port = 30800 + Math.floor(Math.random() * 10_000);
  const base = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = { HOME: dir, USERPROFILE: dir, OMB_PORT: String(port) };
  if (process.env.PATH) env.PATH = process.env.PATH;
  // Without SystemRoot, winsock fails to initialize in the child.
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  const server = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], { cwd: join(SERVER_DIR, ".."), env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  child = server;
  let stderr = "";
  server.stderr!.on("data", (chunk) => (stderr += chunk));
  const deadline = Date.now() + 30_000;
  while (!(await fetch(`${base}/api/health`).then((res) => res.ok, () => false))) {
    if (Date.now() > deadline || server.exitCode !== null) throw new Error(`server start: ${stderr.slice(-2000)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return async (method: string, path: string, body?: Body): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
}

function seed(file: string, threadId: string) {
  const db = new DatabaseSync(file);
  const insert = db.prepare("INSERT INTO messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const at = Date.now() - ROWS;
  let parentId: string | null = null;
  db.exec("BEGIN");
  for (let i = 0; i < ROWS; i++) {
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

it("rings a routine run in a long chat that is not loaded while a call token answers within 1 s", async () => {
  home = createFixtureHome("omb-routine-cold-");
  mkdirSync(join(home, ".orbit"), { recursive: true });
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances: { claude: { driver: "claudeAgent", config: { cli: CLI, fullAuto: true } } } }));
  let api = await boot(home);
  const bot = (await api("POST", "/api/bots")).body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).status).toBe(200);
  const routine = (await api("POST", "/api/routines", { name: "Check in", prompt: "Say hello", botId: bot.id, runOn: "maus", enabled: false, schedule: { type: "once", at: Date.now() + 900_000 } })).body.routine;
  await waitForExit(child, { signal: "SIGTERM" });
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
