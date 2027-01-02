// After a restart the open chat's stored session re-opens once the after-paint jobs are done, and the first send takes it.
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";

import { OPEN_CHAT_HEADER } from "./chat-tail.ts";
import { harnessFetch as fetch, spawnHarness as spawn } from "./testing/harness-auth.ts";
import { freePort } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
let child: ChildProcess | undefined;
let home: string;
let stderr = "";

const api = async (method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};
const waitFor = async (predicate: () => boolean | Promise<boolean>, what: string) => {
  const deadline = Date.now() + 40_000;
  while (!(await predicate())) {
    if (Date.now() > deadline || child?.exitCode !== null) throw new Error(`timed out waiting for ${what}. stderr: ${stderr.slice(-2000)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};
const jsonl = (file: string): Array<Record<string, any>> => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
const prompts = () => jsonl(join(home, "prompts.ndjson"));
const timings = () => jsonl(join(home, ".orbit", "turn-timing.jsonl"));
const spawns = () => jsonl(join(home, "spawns.ndjson"));

async function start() {
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    cwd: join(SERVER_DIR, ".."),
    env: {
      ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"]
        .flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : []))),
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, "AppData", "Roaming"),
      LOCALAPPDATA: join(home, "AppData", "Local"),
      OMB_PORT: String(PORT),
      ORBIT_TURN_TIMING: "1",
    },
  });
  child.stderr!.on("data", (chunk) => (stderr += chunk));
  await waitFor(async () => Boolean((await globalThis.fetch(`${BASE}/api/health`).catch(() => null))?.ok), "the server to start");
}

async function stop() {
  const running = child;
  if (!running || running.exitCode !== null) return;
  const closed = new Promise<void>((resolve) => running.on("close", () => resolve()));
  running.kill();
  await closed;
}

// one send at a time, so the turn's timing row is the one it appends
async function send(bot: { id: string }, text: string) {
  const rows = timings().length;
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text })).status).toBe(202);
  await waitFor(() => timings().length > rows, `"${text}" to finish`);
  await waitFor(async () => !(await api("GET", "/api/bots?messages=0")).body.bots.find((row: { id: string }) => row.id === bot.id).busy, `${bot.id} to settle`);
  return timings()[rows]!;
}

beforeAll(() => {
  home = createFixtureHome("omb-warm-start-");
  mkdirSync(join(home, ".orbit"), { recursive: true });
  const claude = {
    driver: "claudeAgent",
    environment: { FAKE_CLAUDE_PROMPT_LOG: join(home, "prompts.ndjson"), FAKE_CLAUDE_SPAWN_LOG: join(home, "spawns.ndjson") },
    config: { cli: `"${process.execPath}" "${FAKE_CLAUDE}"`, permissionMode: "bypassPermissions" },
  };
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances: { claude } }));
});

afterAll(async () => {
  await stop();
  removeTestData(home);
});

it("re-opens the open chat's session after a restart, and its first send takes it while another chat starts cold", async () => {
  await start();
  const open = (await api("POST", "/api/bots")).body.bot;
  const other = (await api("POST", "/api/bots")).body.bot;
  for (const bot of [open, other]) {
    expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "claude", model: "claude-fake" } })).status).toBe(200);
    await send(bot, `before restart ${bot.id}`);
  }
  await stop();
  const before = prompts().find((row) => row.text.includes(`before restart ${open.id}`))!;
  const cursor = before.argv[before.argv.indexOf("--session-id") + 1];
  const spawned = spawns().length;

  await start();
  await api("GET", "/api/bots?messages=0", undefined, { [OPEN_CHAT_HEADER]: open.id });
  await waitFor(() => spawns().slice(spawned).some((row) => row.argv.includes(cursor)), "the open chat's session to re-open");
  const prepared = spawns().slice(spawned).find((row) => row.argv.includes(cursor))!;
  expect(prompts()).toHaveLength(2);
  const warmTurn = await send(open, "first send after restart");
  const coldTurn = await send(other, "other chat after restart");

  const warm = prompts().find((row) => row.text.includes("first send after restart"))!;
  expect(warm.pid).toBe(prepared.pid);
  expect(warm.argv).toEqual(expect.arrayContaining(["--resume", cursor]));
  expect(warm.systemPrompt).toContain(open.name);
  expect(warmTurn.reusedSession).toBe(true);
  expect(coldTurn.reusedSession).toBeUndefined();
}, 180_000);
