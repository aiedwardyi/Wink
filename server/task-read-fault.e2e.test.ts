// A task record that will not read, in a server that has not read it yet (a fresh start): the bot and room list still
// loads with every other record, a send fails before its message is saved instead of leaving it unanswered, a room turn
// does not stay working, and everything comes back once the record reads. task-read-fault-hook.ts injects the fault.
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";

import { harnessFetch as fetch, spawnHarness as spawn } from "./testing/harness-auth.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const PORT = 18800 + Math.floor(Math.random() * 10_000);
const BASE = `http://127.0.0.1:${PORT}`;
let child: ChildProcess | undefined;
let home: string;
let faults: string;
let stderr = "";

const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};
const waitFor = async (predicate: () => boolean | Promise<boolean>, what: string) => {
  const deadline = Date.now() + 30_000;
  while (!(await predicate())) {
    if (Date.now() > deadline || child?.exitCode !== null) throw new Error(`timed out waiting for ${what}. stderr: ${stderr.slice(-2000)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};
const list = async () => {
  const got = await api("GET", "/api/bots");
  expect(got.status, JSON.stringify(got.body)).toBe(200);
  return got.body as { bots: any[]; groups: any[] };
};
const record = (threadId: string) => join(home, ".orbit", "task-state", `${threadId}.json`);
const replied = (messages: any[], text: string) => messages.slice(messages.findIndex((row) => row.text === text) + 1).some((row) => row.role === "bot" && row.kind === "text");

async function start() {
  stderr = "";
  child = spawn(process.execPath, ["--import", pathToFileURL(join(SERVER_DIR, "testing", "task-read-fault-hook.ts")).href, join(SERVER_DIR, "index.ts")], {
    cwd: join(SERVER_DIR, ".."),
    env: {
      ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"]
        .flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : []))),
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, "AppData", "Roaming"),
      LOCALAPPDATA: join(home, "AppData", "Local"),
      OMB_PORT: String(PORT),
      TASK_READ_FAULTS: faults,
    },
  });
  child.stderr!.on("data", (chunk) => (stderr += chunk));
  const deadline = Date.now() + 30_000;
  for (;;) {
    if ((await globalThis.fetch(`${BASE}/api/health`).catch(() => null))?.ok) break;
    if (Date.now() > deadline || child.exitCode !== null) throw new Error(`server start: ${stderr.slice(-2000)}`);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}
async function stop() {
  const running = child;
  if (!running || running.exitCode !== null) return;
  const closed = new Promise<void>((resolve) => running.on("close", () => resolve()));
  running.kill();
  await closed;
}

let held: { id: string; threadId: string };
let other: { id: string; threadId: string };
let room: { id: string; threadId: string };
let tasked: { id: string; threadId: string; oldThreadId: string };

beforeAll(async () => {
  home = createFixtureHome("omb-task-read-fault-");
  faults = join(home, "faults");
  mkdirSync(faults, { recursive: true });
  mkdirSync(join(home, ".orbit"), { recursive: true });
  const instance = { driver: "claudeAgent", environment: { FAKE_CLAUDE_MODE: "narration-plain" }, config: { cli: `"${process.execPath}" "${FAKE_CLAUDE}"`, permissionMode: "bypassPermissions" } };
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances: { claude: instance } }));
  await start();
  const newBot = async (name: string) => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${bot.id}`, { name, modelSelection: { instanceId: "claude", model: "claude-fake" } });
    return bot as { id: string; threadId: string };
  };
  const say = async (bot: { id: string }, text: string) => {
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text })).status).toBe(202);
    await waitFor(async () => {
      const row = (await list()).bots.find((candidate) => candidate.id === bot.id);
      return !row.busy && replied(row.messages, text);
    }, `the reply to ${text}`);
  };
  const newRoom = async (name: string, memberId: string) => {
    const created = await api("POST", "/api/groups", { name, memberIds: [memberId], setup: { bulletin: "Be brief.", defaultResponder: { kind: "member", botId: memberId } } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const group = created.body.group as { id: string; threadId: string };
    const text = `hello ${name}`;
    expect((await api("POST", `/api/groups/${group.id}/messages`, { text })).status).toBe(202);
    await waitFor(async () => {
      const row = (await list()).groups.find((candidate) => candidate.id === group.id);
      return !row.working && replied(row.messages, text);
    }, `the room reply in ${name}`);
    return group;
  };
  held = await newBot("Held");
  other = await newBot("Other");
  await say(held, "plan the launch");
  await say(other, "draft the notes");
  room = await newRoom("Launch room", other.id);
  const first = await newRoom("Tasks room", other.id);
  const next = await api("POST", `/api/groups/${first.id}/tasks`, { title: "Next task" });
  expect(next.status, JSON.stringify(next.body)).toBe(201);
  tasked = { id: first.id, threadId: next.body.group.threadId, oldThreadId: first.threadId };
  for (const threadId of [held.threadId, other.threadId, room.threadId, tasked.oldThreadId]) {
    await waitFor(() => existsSync(record(threadId)), `the saved record of ${threadId}`);
  }
  // a fresh start has read no record yet
  await stop();
  for (const threadId of [held.threadId, room.threadId, tasked.oldThreadId]) writeFileSync(join(faults, threadId), "");
  await start();
}, 120_000);

afterAll(async () => {
  await stop();
  removeTestData(home);
});

it("loads every bot and room with the others' records while one record will not read", async () => {
  const { bots, groups } = await list();
  const bot = (id: string) => bots.find((row) => row.id === id);
  const group = (id: string) => groups.find((row) => row.id === id);
  expect(bot(held.id)).toBeDefined();
  expect(bot(held.id).tasks.find((task: any) => task.threadId === held.threadId).taskState).toBeUndefined();
  expect(bot(other.id).tasks.find((task: any) => task.threadId === other.threadId).taskState).toMatchObject({ threadId: other.threadId, botId: other.id });
  expect(group(room.id)).toBeDefined();
  expect(group(room.id).taskState).toBeUndefined();
  expect(group(tasked.id).tasks.find((task: any) => task.threadId === tasked.oldThreadId).taskState).toBeUndefined();
}, 60_000);

it("fails a 1:1 send before its message is saved instead of leaving it unanswered", async () => {
  const sent = await api("POST", `/api/bots/${held.id}/messages`, { text: "and the pricing page" });
  expect(sent.status).toBeGreaterThanOrEqual(400);
  const row = (await list()).bots.find((candidate) => candidate.id === held.id);
  expect(row.messages.map((message: any) => message.text)).not.toContain("and the pricing page");
  expect(row.busy).toBeFalsy();
}, 60_000);

it("fails a room send before its line is saved and leaves the room idle", async () => {
  const sent = await api("POST", `/api/groups/${room.id}/messages`, { text: "and the launch post" });
  expect(sent.status).toBeGreaterThanOrEqual(400);
  const row = (await list()).groups.find((candidate) => candidate.id === room.id);
  expect(row.messages.map((message: any) => message.text)).not.toContain("and the launch post");
  expect(row.working).toBe(false);
}, 60_000);

it("answers a room line and stops working when another of its tasks will not read", async () => {
  expect((await api("POST", `/api/groups/${tasked.id}/messages`, { text: "start the next task" })).status).toBe(202);
  await waitFor(async () => {
    const row = (await list()).groups.find((candidate) => candidate.id === tasked.id);
    return !row.working && replied(row.messages, "start the next task");
  }, "the room reply with an unreadable task");
}, 60_000);

it("refuses an edit of an earlier message before it is saved instead of leaving it unanswered", async () => {
  const source = (await list()).bots.find((row) => row.id === held.id).messages.find((row: any) => row.role === "user" && row.text === "plan the launch");
  const edited = await api("POST", `/api/bots/${held.id}/messages/${source.id}/edit`, { text: "plan the launch week" });
  expect(edited.status).toBeGreaterThanOrEqual(400);
  const row = (await list()).bots.find((candidate) => candidate.id === held.id);
  expect(row.messages.map((message: any) => message.text)).not.toContain("plan the launch week");
  const asked = row.messages.filter((message: any) => message.role === "user" && message.kind === "text");
  expect(asked.map((message: any) => message.text)).toEqual(["plan the launch"]);
  expect(asked.every((message: any) => replied(row.messages, message.text))).toBe(true);
  expect(row.busy).toBeFalsy();
}, 60_000);

it("brings every record back once it reads, and the send goes through", async () => {
  for (const threadId of [held.threadId, room.threadId, tasked.oldThreadId]) rmSync(join(faults, threadId));
  // a failed read is not tried again for a few seconds
  let bots: any[] = [];
  let groups: any[] = [];
  await waitFor(async () => {
    ({ bots, groups } = await list());
    return [bots.find((row) => row.id === held.id).tasks.find((task: any) => task.threadId === held.threadId), groups.find((row) => row.id === room.id),
      groups.find((row) => row.id === tasked.id).tasks.find((task: any) => task.threadId === tasked.oldThreadId)].every((row) => row.taskState !== undefined);
  }, "the records to read again");
  expect(bots.find((row) => row.id === held.id).tasks.find((task: any) => task.threadId === held.threadId).taskState).toMatchObject({ threadId: held.threadId, botId: held.id });
  expect(groups.find((row) => row.id === room.id).taskState).toMatchObject({ threadId: room.threadId });
  expect(groups.find((row) => row.id === tasked.id).tasks.find((task: any) => task.threadId === tasked.oldThreadId).taskState).toMatchObject({ threadId: tasked.oldThreadId });
  expect((await api("POST", `/api/bots/${held.id}/messages`, { text: "and the pricing page" })).status).toBe(202);
  await waitFor(async () => replied((await list()).bots.find((row) => row.id === held.id).messages, "and the pricing page"), "the reply once the record reads");
}, 60_000);
