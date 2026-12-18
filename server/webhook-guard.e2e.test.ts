// Auto bots get the same delete asks in turns from every origin, through the real
// server. Only a webhook run, and the asks, delegations and helpers it starts, skip
// the deletes outside their folder; each held turn answers once the test opens it.
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { WEBHOOK_DENY_NOTE } from "./auto-approve.ts";
import { harnessFetch as fetch, spawnHarness as spawn, stopHarness } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(SERVER_DIR, "..");
const KINDS = ["big", "helper", "in", "out", "ps"];

let child: ChildProcess | undefined;
let home: string;
let holds: string;
let port = 0;
let stderr = "";
let bots: Awaited<ReturnType<typeof newBots>>;

interface ApiBody {
  name?: string;
  text?: string;
  prompt?: string;
  botId?: string;
  runOn?: "maus";
  enabled?: boolean;
  autoApprove?: boolean;
  schedule?: { type: "once"; at: number };
  modelSelection?: { instanceId: string; model: string };
}
const api = async (method: string, path: string, body?: ApiBody): Promise<{ status: number; body: any }> => {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
};
const lines = (name: string) => (existsSync(join(home, name)) ? readFileSync(join(home, name), "utf8").trim().split("\n").filter(Boolean) : []);
const open = (name: string) => writeFileSync(join(holds, name), "");
const poll = <T>(fn: () => T | Promise<T>, timeout = 20_000) => expect.poll(fn, { timeout, interval: 100 });
const verdicts = (name: string) => lines("decisions").filter((line) => line.startsWith(`origin-guard-${name}-`)).sort();
async function answered(name: string, skipped: boolean) {
  await poll(() => verdicts(name).length).toBe(KINDS.length);
  expect(verdicts(name)).toEqual(KINDS.map((kind) => `origin-guard-${name}-${kind} ${skipped && kind !== "in" ? "deny" : "allow"}`));
}
const settled = (botId: string) => poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === botId)?.busy, 30_000).toBe(false);

async function boot() {
  port = await freePortBlock([0]);
  child = spawn(process.execPath, ["--import", new URL("./testing/single-turn-hook.ts", import.meta.url).href, join(SERVER_DIR, "index.ts")], {
    cwd: ROOT,
    env: {
      ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"].flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : []))),
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, "AppData", "Roaming"),
      LOCALAPPDATA: join(home, "AppData", "Local"),
      OMB_PORT: String(port),
      OMB_USER_DATA: join(home, "user-data"),
      SINGLE_TURN_DIR: home,
    },
  });
  child.stderr!.on("data", (chunk) => (stderr += chunk));
  await vi.waitFor(async () => {
    if (child?.exitCode !== null) throw new Error(`server exited ${child?.exitCode}. stderr:\n${stderr}`);
    expect((await fetch(`http://127.0.0.1:${port}/api/health`).catch(() => null))?.ok).toBe(true);
  }, { timeout: 30_000, interval: 150 });
}

async function newBot(name: string) {
  const bot = (await api("POST", "/api/bots")).body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { name, autoApprove: true, modelSelection: { instanceId: "claude", model: "claude-fake" } })).status).toBe(200);
  return { id: String(bot.id), threadId: String(bot.threadId) };
}
const newBots = async () => ({ hook: await newBot("hook"), peer: await newBot("peer"), waker: await newBot("waker"), worker: await newBot("worker") });

beforeAll(async () => {
  home = createFixtureHome("omb-webhook-guard-");
  holds = join(home, "holds");
  mkdirSync(holds, { recursive: true });
  mkdirSync(join(home, ".orbit"), { recursive: true });
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({
    instances: {
      claude: {
        driver: "claudeAgent",
        environment: { FAKE_CLAUDE_HOLD_DIR: holds, FAKE_CLAUDE_PROMPT_LOG: join(home, "prompts.ndjson") },
        config: { cli: `"${process.execPath}" "${join(SERVER_DIR, "testing", "fake-claude-cli.ts")}"`, permissionMode: "bypassPermissions" },
      },
    },
  }));
  await boot();
  bots = await newBots();
}, 60_000);

afterAll(async () => {
  for (const name of ["owner", "ownerask", "sched", "manual", "web", "webask", "webdel", "wake"]) open(`guard-${name}`);
  await stopHarness(child);
  removeTestData(home);
});

it("keeps full access for an owner chat, its bot ask, and scheduled and manual routine runs", async () => {
  const { hook, peer } = bots;
  expect((await api("POST", `/api/bots/${hook.id}/messages`, { text: `hold:guard-owner ask:${peer.id}:ownerask` })).status).toBe(202);
  await answered("owner", false);
  await answered("ownerask", false);
  open("guard-ownerask");
  open("guard-owner");
  await settled(hook.id);
  await settled(peer.id);

  const scheduled = await api("POST", "/api/routines", { name: "Nightly", prompt: "hold:guard-sched", botId: hook.id, runOn: "maus", schedule: { type: "once", at: Date.now() } });
  expect(scheduled.status).toBe(201);
  await answered("sched", false);
  open("guard-sched");
  await settled(hook.id);

  const manual = await api("POST", "/api/routines", { name: "By hand", prompt: "hold:guard-manual", botId: hook.id, runOn: "maus", enabled: false, schedule: { type: "once", at: Date.now() + 3_600_000 } });
  expect(manual.status).toBe(201);
  expect((await api("POST", `/api/routines/${manual.body.routine.id}/run`)).status).toBeLessThan(300);
  await answered("manual", false);
  open("guard-manual");
  await settled(hook.id);
}, 120_000);

it("skips outside deletes in a webhook run and in what it starts, while a wake keeps full access", async () => {
  const { hook, peer, waker, worker } = bots;
  await stopHarness(child);
  const file = join(home, ".orbit", "routines.json");
  const data = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { version: 1, routines: [], runs: [] };
  const now = Date.now();
  data.runs.push({
    id: "webhook-run", routineId: "wh-1", routineName: "Deploy hook", prompt: `hold:guard-web ask:${peer.id}:webask delegate:${worker.id}:webdel`,
    durationMinutes: 30, botId: hook.id, runOn: "maus", scheduledFor: now,
    status: "queued", manual: false, triggerSource: "webhook", webhookId: "wh-1", deliveryId: "del-1", createdAt: now,
  });
  data.routines.push({
    id: "wake-1", name: "Wake", prompt: "hold:guard-wake", botId: waker.id, runOn: "maus", enabled: true, schedule: { type: "once", at: now },
    durationMinutes: 30, sourceThreadId: waker.threadId, wake: true, nextRunAt: now, createdAt: now, updatedAt: now,
  });
  writeFileSync(file, JSON.stringify(data));
  await boot();

  await answered("wake", false);
  await answered("web", true);
  await answered("webask", true);
  for (const kind of ["out", "ps", "big", "helper"]) expect(lines("notes")).toContain(`origin-guard-web-${kind} ${WEBHOOK_DENY_NOTE}`);
  const run = (await api("GET", "/api/routines")).body.runs.find((entry: any) => entry.id === "webhook-run");
  const rows = (await api("GET", `/api/threads/${run.threadId}/messages`)).body.messages;
  expect(rows.filter((row: any) => row.tool?.name?.startsWith("Skipped while you were away: "))).toHaveLength(4);

  open("guard-webask");
  open("guard-web");
  await answered("webdel", true);
  open("guard-webdel");
  open("guard-wake");
  for (const bot of [hook, peer, waker, worker]) await settled(bot.id);
}, 120_000);
