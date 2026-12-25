// Auto bots get the same delete asks in turns from every origin, through the real
// server. Only a webhook run, and the asks, delegations and helpers it starts, skip
// the deletes outside their folder and the reads of keys; each held turn answers once the test opens it.
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { WEBHOOK_DENY_NOTE } from "./auto-approve.ts";
import { harnessFetch as fetch, spawnHarness as spawn, stopHarness } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(SERVER_DIR, "..");
const KINDS = ["big", "clean", "helper", "in", "keys", "out", "ps"];

let child: ChildProcess | undefined;
let home: string;
let holds: string;
let port = 0;
let stderr = "";
let bots: Awaited<ReturnType<typeof newBots>>;
let hook2: Awaited<ReturnType<typeof newBot>>;
let sharedGroupId = "";

interface ApiBody {
  name?: string;
  text?: string;
  prompt?: string;
  botId?: string;
  memberIds?: string[];
  hosted?: boolean;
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
  expect(verdicts(name)).toEqual(KINDS.map((kind) => `origin-guard-${name}-${kind} ${skipped && kind !== "in" && kind !== "clean" ? "deny" : "allow"}`));
}
const queued = () => {
  const file = join(home, ".orbit", "delegations.json");
  if (!existsSync(file)) return [];
  const data: Record<string, { message: string }[]> = JSON.parse(readFileSync(file, "utf8"));
  return Object.values(data).flat().map((item) => item.message).sort();
};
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
  const members = Object.values(bots).map((bot) => bot.id);
  expect((await api("POST", "/api/groups", { name: "Solo", memberIds: members })).status).toBe(201);
  const shared = await api("POST", "/api/groups", { name: "Shared", memberIds: members, hosted: true });
  expect(shared.status).toBe(201);
  sharedGroupId = shared.body.group.id;
  await stopHarness(child);
  const db = new DatabaseSync(join(home, ".orbit", "rooms.db"));
  db.prepare("INSERT INTO people (room_id, id, name, level, joined_at, works) VALUES (?, 'p-carol', 'Carol', 'member', 1, 0)").run(shared.body.group.hosted.roomId);
  db.close();
  await boot();
}, 60_000);

afterAll(async () => {
  for (const name of ["owner", "ownerask", "sched", "manual", "room", "web", "webask", "webdel", "wake", "web2", "busyown", "sched2", "qask", "qdel", "wake2", "roomwake", "summary", "thanks", "lateask", "latedelegate", "latewake"]) open(`guard-${name}`);
  for (const gate of ["go2", "late2"]) open(gate);
  await stopHarness(child);
  removeTestData(home);
});

it("keeps full access for an owner chat, a group, its bot ask, and scheduled and manual routine runs", async () => {
  const { hook, peer } = bots;
  expect((await api("POST", `/api/bots/${hook.id}/messages`, { text: `hold:guard-owner post:Shared:ownpost ask:${peer.id}:ownerask` })).status).toBe(202);
  await answered("owner", false);
  await answered("ownerask", false);
  await poll(() => lines("posts")).toContain("ownpost 200");
  open("guard-ownerask");
  open("guard-owner");
  await settled(hook.id);
  await settled(peer.id);

  const scheduled = await api("POST", "/api/routines", { name: "Nightly", prompt: "hold:guard-sched post:Shared:schedpost", botId: hook.id, runOn: "maus", schedule: { type: "once", at: Date.now() } });
  expect(scheduled.status).toBe(201);
  await answered("sched", false);
  await poll(() => lines("posts")).toContain("schedpost 200");
  open("guard-sched");
  await settled(hook.id);

  const manual = await api("POST", "/api/routines", { name: "By hand", prompt: "hold:guard-manual post:Shared:manpost", botId: hook.id, runOn: "maus", enabled: false, schedule: { type: "once", at: Date.now() + 3_600_000 } });
  expect(manual.status).toBe(201);
  expect((await api("POST", `/api/routines/${manual.body.routine.id}/run`)).status).toBeLessThan(300);
  await answered("manual", false);
  await poll(() => lines("posts")).toContain("manpost 200");
  open("guard-manual");
  await settled(hook.id);

  const room = await api("POST", "/api/groups", { name: "Desk", memberIds: [hook.id] });
  expect(room.status).toBe(201);
  expect((await api("POST", `/api/groups/${room.body.group.id}/messages`, { text: "hold:guard-room" })).status).toBeLessThan(300);
  await answered("room", false);
  open("guard-room");
  await settled(hook.id);
}, 120_000);

it("skips outside deletes in a webhook run and in what it starts, while a wake keeps full access", async () => {
  const { hook, peer, waker, worker } = bots;
  const quote = "focus on the ferry map";
  const orders = [];
  for (const bot of [hook, peer, waker]) {
    const { id, at } = (await api("POST", `/api/bots/${bot.id}/messages`, { text: quote })).body.message;
    orders.push({ threadId: bot.threadId, record: { messageId: id, at, quote, jobMessageId: id, job: "ferry map", readTo: id } });
    await settled(bot.id);
  }
  await stopHarness(child);
  const file = join(home, ".orbit", "routines.json");
  const data = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { version: 1, routines: [], runs: [] };
  const now = Date.now();
  const dir = join(home, ".orbit", "task-state");
  mkdirSync(dir, { recursive: true });
  for (const { threadId, record } of orders) writeFileSync(join(dir, threadId + ".order.json"), JSON.stringify(record));
  data.runs.push({
    id: "webhook-run", routineId: "wh-1", routineName: "Deploy hook", prompt: `hold:guard-web post:Solo:websolo post:Shared:webshared ask:${peer.id}:webask delegate:${worker.id}:webdel`,
    durationMinutes: 30, botId: hook.id, runOn: "maus", scheduledFor: now,
    status: "queued", manual: false, triggerSource: "webhook", webhookId: "wh-1", deliveryId: "del-1", createdAt: now,
  });
  data.routines.push({
    id: "wake-1", name: "Wake", prompt: "hold:guard-wake post:Shared:wakeshared", botId: waker.id, runOn: "maus", enabled: true, schedule: { type: "once", at: now },
    durationMinutes: 30, sourceThreadId: waker.threadId, wake: true, nextRunAt: now, createdAt: now, updatedAt: now,
  });
  writeFileSync(file, JSON.stringify(data));
  await boot();

  await answered("wake", false);
  await answered("web", true);
  await answered("webask", true);
  await poll(() => lines("posts")).toEqual(expect.arrayContaining(["wakeshared 200", "websolo 200", "webshared 403"]));
  for (const kind of ["out", "ps", "big", "helper", "keys"]) expect(lines("notes")).toContain(`origin-guard-web-${kind} ${WEBHOOK_DENY_NOTE}`);
  const run = (await api("GET", "/api/routines")).body.runs.find((entry: any) => entry.id === "webhook-run");
  const rows = (await api("GET", `/api/threads/${run.threadId}/messages`)).body.messages;
  expect(rows.filter((row: any) => row.tool?.name?.startsWith("Skipped while you were away: "))).toHaveLength(6);

  open("guard-webask");
  open("guard-web");
  await answered("webdel", true);
  open("guard-webdel");
  open("guard-wake");
  for (const bot of [hook, peer, waker, worker]) await settled(bot.id);
  const prompts = lines("prompts.ndjson").map((line): string => JSON.parse(line).text);
  expect(prompts.find(text => /hold:guard-wake\b/.test(text))).toContain("main order of");
  for (const name of [/hold:guard-web\b/, /hold:guard-webask\b/]) {
    const prompt = prompts.find(text => name.test(text));
    expect(prompt).toBeDefined();
    expect(prompt).not.toContain("main order of");
  }
}, 120_000);

it("lets the asked bot's next scheduled routine post to a group with guests", async () => {
  const scheduled = await api("POST", "/api/routines", { name: "Summary", prompt: "hold:guard-summary post:Shared:summary", botId: bots.peer.id, runOn: "maus", schedule: { type: "once", at: Date.now() } });
  expect(scheduled.status).toBe(201);
  await answered("summary", false);
  await poll(() => lines("posts").some(line => line.startsWith("summary "))).toBe(true);
  expect(lines("posts")).toContain("summary 200");
  open("guard-summary");
  await settled(bots.peer.id);
}, 120_000);

it("guards queued and background work after the owner types and leaves a later schedule independent", async () => {
  hook2 = await newBot("hook2");
  const busy = await newBot("busy");
  await stopHarness(child);
  const file = join(home, ".orbit", "routines.json");
  const data = JSON.parse(readFileSync(file, "utf8"));
  const now = Date.now();
  data.runs.push({
    id: "webhook-run-2", routineId: "wh-2", routineName: "Deploy hook 2", prompt: `hold:guard-web2 after:go2 ask:${busy.id}:qask delegate:${busy.id}:qdel wake:wake2 later:late2 lateask:${bots.peer.id} latedelegate:${bots.worker.id}`,
    durationMinutes: 30, botId: hook2.id, runOn: "maus", scheduledFor: now,
    status: "queued", manual: false, triggerSource: "webhook", webhookId: "wh-2", deliveryId: "del-2", createdAt: now,
  });
  writeFileSync(file, JSON.stringify(data));
  await boot();
  await answered("web2", true);

  expect((await api("POST", `/api/bots/${busy.id}/messages`, { text: "hold:guard-busyown" })).status).toBe(202);
  await answered("busyown", false);
  open("go2");
  await poll(queued).toEqual(["hold:guard-qask", "hold:guard-qdel"]);
  open("guard-web2");
  await settled(hook2.id);

  const scheduled = await api("POST", "/api/routines", { name: "Nightly 2", prompt: "hold:guard-sched2", botId: hook2.id, runOn: "maus", schedule: { type: "once", at: Date.now() } });
  expect(scheduled.status).toBe(201);
  await answered("sched2", false);
  const schedulePrompt = () => lines("prompts.ndjson").map((line): string => JSON.parse(line).text).find(text => text.includes("hold:guard-sched2"));
  await poll(schedulePrompt).toContain("hello from fake claude");
  expect(schedulePrompt()).not.toContain("hold:guard-web2");
  open("guard-sched2");
  await settled(hook2.id);

  expect((await api("POST", `/api/bots/${hook2.id}/messages`, { text: "thanks hold:guard-thanks wake:ownerwake" })).status).toBe(202);
  await answered("thanks", false);
  expect(JSON.parse(lines("overlap")[0])).toEqual({ attended: true, sameToken: false, liveHelper: true });
  await poll(() => readFileSync(file, "utf8")).toContain("guard-ownerwake");
  expect(JSON.parse(readFileSync(file, "utf8")).routines.find((r: any) => r.prompt === "hold:guard-ownerwake")).not.toHaveProperty("webhook");
  open("late2");
  await poll(() => lines("decisions")).toContain("origin-guard-web2-late deny");
  await poll(() => readFileSync(file, "utf8")).toContain("guard-latewake");
  expect(JSON.parse(readFileSync(file, "utf8")).routines.find((r: any) => r.prompt === "hold:guard-latewake")?.webhook).toBe(true);
  await answered("lateask", true);
  open("guard-lateask");
  open("guard-thanks");
  await settled(hook2.id);
  await answered("latedelegate", true);
  open("guard-latedelegate");
  await settled(bots.worker.id);

  open("guard-busyown");
  await answered("qask", true);
  open("guard-qask");
  await answered("qdel", true);
  open("guard-qdel");
  await settled(busy.id);
}, 180_000);

it("skips outside deletes in the wake a webhook run set, after a restart, also when it rings in a group", async () => {
  const member = await newBot("member");
  const room = await api("POST", "/api/groups", { name: "Ops", memberIds: [member.id] });
  expect(room.status).toBe(201);
  expect((await api("PATCH", `/api/groups/${sharedGroupId}`, { memberIds: [...Object.values(bots).map((bot) => bot.id), hook2.id, member.id] })).status).toBe(200);
  await stopHarness(child);
  const file = join(home, ".orbit", "routines.json");
  const data = JSON.parse(readFileSync(file, "utf8"));
  const now = Date.now();
  const wake = data.routines.find((routine: any) => routine.wake && routine.botId === hook2.id && routine.prompt === "hold:guard-wake2");
  Object.assign(wake, { prompt: `${wake.prompt} post:Shared:wake2shared`, schedule: { type: "once", at: now }, nextRunAt: now });
  const late = data.routines.find((routine: any) => routine.prompt === "hold:guard-latewake");
  Object.assign(late, { schedule: { type: "once", at: now + 1 }, nextRunAt: now + 1 });
  data.routines.push({ ...wake, id: "wake-room", prompt: "hold:guard-roomwake post:Shared:roomwakeshared", botId: member.id, sourceThreadId: room.body.group.threadId });
  writeFileSync(file, JSON.stringify(data));
  await boot();

  await answered("wake2", true);
  await answered("roomwake", true);
  await poll(() => lines("posts")).toEqual(expect.arrayContaining(["wake2shared 403", "roomwakeshared 403"]));
  open("guard-wake2");
  open("guard-roomwake");
  await answered("latewake", true);
  open("guard-latewake");
  await settled(hook2.id);
  await settled(member.id);
}, 120_000);
