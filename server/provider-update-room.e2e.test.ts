// A room turn that waits on an engine update starts its room budget after the update, and a Stop during the wait
// keeps it from starting. provider-update-hook.ts holds the update and shortens the budget.
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";

import { harnessFetch as fetch, spawnHarness as spawn } from "./testing/harness-auth.ts";
import { freePort } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const ROOM_TURN_MS = 4_000;
let child: ChildProcess;
let home: string;
let gates: string;
let prompts: string;
let stderr = "";

const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const promptCount = () => existsSync(prompts) ? readFileSync(prompts, "utf8").trim().split("\n").filter(Boolean).length : 0;

async function heldRoom(name: string) {
  const bot = (await api("POST", "/api/bots")).body.bot;
  await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "claude", model: "claude-fake" } });
  const room = (await api("POST", "/api/groups", { name, memberIds: [bot.id] })).body.group;
  expect((await api("PATCH", `/api/groups/${room.id}/setup`, { action: "skip" })).status).toBe(200);
  rmSync(join(gates, "held"), { force: true });
  rmSync(join(gates, "started"), { force: true });
  rmSync(join(gates, "stopped"), { force: true });
  writeFileSync(join(gates, "hold"), "");
  expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "hello room" })).status).toBe(202);
  await expect.poll(() => existsSync(join(gates, "held")), { timeout: 10_000 }).toBe(true);
  const view = async () => (await api("GET", "/api/bots")).body.groups.find((group: { id: string }) => group.id === room.id);
  return { room, view };
}

beforeAll(async () => {
  home = createFixtureHome("omb-update-room-");
  mkdirSync(join(home, ".orbit"), { recursive: true });
  gates = join(home, "gates");
  mkdirSync(gates);
  prompts = join(home, "prompts.ndjson");
  const instance = { driver: "claudeAgent", environment: { FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_PROMPT_LOG: prompts }, config: { cli: `"${process.execPath}" "${FAKE_CLAUDE}"` } };
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances: { claude: instance } }));
  child = spawn(process.execPath, ["--import", pathToFileURL(join(SERVER_DIR, "testing", "provider-update-hook.ts")).href, join(SERVER_DIR, "index.ts")], {
    cwd: join(SERVER_DIR, ".."),
    env: {
      ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"]
        .flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : []))),
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, "AppData", "Roaming"),
      LOCALAPPDATA: join(home, "AppData", "Local"),
      OMB_PORT: String(PORT),
      UPDATE_GATES: gates,
      ROOM_TURN_MS: String(ROOM_TURN_MS),
    },
  });
  child.stderr!.on("data", (chunk) => (stderr += chunk));
  const deadline = Date.now() + 30_000;
  for (;;) {
    if ((await globalThis.fetch(`${BASE}/api/health`).catch(() => null))?.ok) break;
    if (Date.now() > deadline || child.exitCode !== null) throw new Error(`server start: ${stderr.slice(-2000)}`);
    await sleep(150);
  }
}, 40_000);

afterAll(async () => {
  child?.kill();
  await new Promise<void>((resolve) => {
    if (!child || child.exitCode !== null) return resolve();
    child.on("close", () => resolve());
  });
  removeTestData(home);
});

it("starts the room budget after an engine update instead of stopping the turn and answering late", async () => {
  const { view } = await heldRoom("Update wait");
  // Check the deadline itself while the update is held, through a full room budget.
  const until = Date.now() + ROOM_TURN_MS + 1_000;
  await expect.poll(() => existsSync(join(gates, "started")) || Date.now() >= until, { timeout: 10_000 }).toBe(true);
  expect(existsSync(join(gates, "started"))).toBe(false);
  rmSync(join(gates, "hold"));
  await expect.poll(async () => (await view()).messages.some((message: { role: string; kind?: string }) => message.role === "bot" && message.kind !== "activity"), { timeout: 15_000 }).toBe(true);
  expect(promptCount()).toBe(1);
  expect(existsSync(join(gates, "started"))).toBe(true);
  expect((await view()).messages.some((message: { tool?: { name?: string } }) => message.tool?.name?.includes("room turn exceeded"))).toBe(false);
}, 40_000);

it("never starts a room turn stopped while it waited on an engine update", async () => {
  const before = promptCount();
  const { room, view } = await heldRoom("Update stop");
  expect((await api("POST", `/api/groups/${room.id}/interrupt`)).status).toBe(200);
  rmSync(join(gates, "hold"));
  await expect.poll(async () => (await view()).working, { timeout: 15_000 }).toBe(false);
  await expect.poll(() => existsSync(join(gates, "stopped")), { timeout: 10_000 }).toBe(true);
  expect(promptCount()).toBe(before);
  expect((await view()).messages.some((message: { role: string; kind?: string }) => message.role === "bot" && message.kind !== "activity")).toBe(false);
}, 40_000);
