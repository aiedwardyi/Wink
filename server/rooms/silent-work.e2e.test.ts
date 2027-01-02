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
const FAKE_CODEX = join(SERVER_DIR, "testing", "fake-codex-app-server.ts");
const PORT = 28800 + Math.floor(Math.random() * 10_000);
const BASE = `http://127.0.0.1:${PORT}`;

let child: ChildProcess;
let home: string;
let stderr = "";

const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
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
/** The room's own lines, as every member's PC gets them, and beside each what a guest's page shows of it. */
const roomEntries = async (roomId: string) => {
  const url = (file: string) => JSON.stringify(pathToFileURL(join(ROOMS_DIR, file)).href);
  const read = await runTestNode(["--input-type=module", "-e", `import { recentRoomEntries } from ${url("db.ts")}; import { visitorText } from ${url("visitor-text.ts")}; console.log(JSON.stringify(recentRoomEntries(process.env.ROOM_ID, 200).map((entry) => ({ name: entry.author.name, text: entry.text, guest: visitorText(entry.text) }))));`], {
    cwd: ROOT,
    env: { ...process.env, HOME: home, USERPROFILE: home, OMB_DATA_DIR: join(home, ".orbit"), ROOM_ID: roomId },
  });
  expect(read.status, read.stderr).toBe(0);
  return JSON.parse(read.stdout) as Array<{ name: string; text: string; guest: string }>;
};

beforeAll(async () => {
  home = createFixtureHome("omb-silent-work-");
  mkdirSync(join(home, ".orbit"), { recursive: true });
  const turn = { threadId: "codex-thread-1", turnId: "native-turn-1" };
  const item = { id: "c1", type: "commandExecution", command: "node make-alarm.mjs 17:00", cwd: "C:/", commandActions: [] };
  writeFileSync(join(home, "frames.json"), JSON.stringify([
    { method: "item/started", params: { ...turn, item: { ...item, status: "inProgress" } } },
    { method: "item/completed", params: { ...turn, item: { ...item, status: "completed", exitCode: 0, aggregatedOutput: "alarm set for 17:00" } } },
  ]));
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances: {
    codex: { driver: "codex", environment: { FAKE_CODEX_MESSAGES: "[]", FAKE_CODEX_TOOL_FIXTURE: join(home, "frames.json") }, config: { cli: `"${process.execPath}" "${FAKE_CODEX}"` } },
  } }));
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    cwd: ROOT,
    env: {
      ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"].flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : []))),
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, "AppData", "Roaming"),
      LOCALAPPDATA: join(home, "AppData", "Local"),
      OMB_PORT: String(PORT),
    },
  });
  child.stderr!.on("data", (c) => (stderr += c));
  await waitFor(async () => {
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
    return (await fetch(`${BASE}/api/health`).catch(() => null))?.ok === true;
  }, "the server");
}, 40_000);

afterAll(async () => {
  child?.kill();
  await new Promise<void>((resolve) => {
    if (!child || child.exitCode !== null) return resolve();
    child.on("close", () => resolve());
    setTimeout(resolve, 5_000).unref?.();
  });
  removeTestData(home);
});

it("a bot that did the job without a word is not said to have failed", async () => {
  const bot = (await api("POST", "/api/bots")).body.bot.id as string;
  await api("PATCH", `/api/bots/${bot}`, { name: "Alpha", modelSelection: { instanceId: "codex", model: "fake-codex-model" } });
  const { id, hosted } = (await api("POST", "/api/groups", { name: "Client", memberIds: [bot], hosted: true })).body.group;
  const room = async () => (await api("GET", "/api/bots?messages=200")).body.groups.find((g: any) => g.id === id);
  expect((await api("POST", `/api/groups/${id}/messages`, { text: "@Alpha set an alarm for five" })).status).toBe(202);
  await waitFor(async () => (await room()).messages.some((row: any) => row.tool?.ok === true) && !(await room()).working, "Alpha's work");
  // a line after the turn, so everything the turn left stands before it
  expect((await api("POST", `/api/groups/${id}/messages`, { text: "Thanks both" })).status).toBe(202);
  await waitFor(async () => (await roomEntries(hosted.roomId)).some((entry) => entry.text === "Thanks both"), "the later line");
  await waitFor(async () => !(await room()).working, "a quiet group");
  expect((await roomEntries(hosted.roomId)).filter((entry) => entry.name === "Alpha")).toEqual([]);
}, 90_000);
