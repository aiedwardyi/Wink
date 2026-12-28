// What members on other PCs and guests read of a bot's turn.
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
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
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

const NOTES = [
  "I'll look for the invoice of the Kim account first.",
  "The Kim account is two months behind, so I'm checking their contract next.",
];
const ANSWER = "The invoice goes out on Friday.";

beforeAll(async () => {
  home = createFixtureHome("omb-groups-notes-");
  mkdirSync(join(home, ".orbit"), { recursive: true });
  const step = (id: string, thinking: string) => [
    { type: "assistant", narration_block_indexes: [0], message: { id, content: [{ type: "thinking", thinking, signature: "sig" }, { type: "tool_use", id: "tu-" + id, name: "Bash", input: { command: "echo hi" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-" + id, is_error: false }] } },
    { type: "system", subtype: "status", status: "requesting" },
  ];
  writeFileSync(join(home, "claude.json"), JSON.stringify([
    ...NOTES.flatMap((note, i) => step(`msg-${i}`, note)),
    { type: "assistant", message: { id: "msg-9", content: [{ type: "text", text: ANSWER }] } },
    { type: "result", subtype: "success", is_error: false, result: "", total_cost_usd: 0 },
  ]));
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances: {
    claude: { driver: "claudeAgent", environment: { FAKE_CLAUDE_REPLY_FIXTURE: join(home, "claude.json") }, config: { cli: `"${process.execPath}" "${FAKE_CLAUDE}"`, permissionMode: "bypassPermissions" } },
    codex: { driver: "codex", environment: { FAKE_CODEX_MESSAGES: JSON.stringify([...NOTES.map((text) => ({ text, phase: "commentary" })), { text: ANSWER, phase: "final_answer" }]) }, config: { cli: `"${process.execPath}" "${FAKE_CODEX}"` } },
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

it.each([["codex", "fake-codex-model"], ["claude", "claude-fake"]])("a member on another PC and a guest get a %s bot's answer, without its working notes in the same message", async (instanceId, model) => {
  const bot = (await api("POST", "/api/bots")).body.bot.id as string;
  await api("PATCH", `/api/bots/${bot}`, { name: "Alpha", modelSelection: { instanceId, model } });
  const { id, hosted } = (await api("POST", "/api/groups", { name: "Client", memberIds: [bot], hosted: true })).body.group;
  const room = async () => (await api("GET", "/api/bots?messages=200")).body.groups.find((g: any) => g.id === id);
  expect((await api("POST", `/api/groups/${id}/messages`, { text: "@Alpha when does the invoice go out?" })).status).toBe(202);
  const lines = async () => (await roomEntries(hosted.roomId)).filter((entry) => entry.name === "Alpha");
  await waitFor(async () => (await lines()).length > 0 && !(await room()).working, "Alpha's turn");
  expect(await lines()).toEqual([{ name: "Alpha", text: ANSWER, guest: ANSWER }]);
}, 90_000);
