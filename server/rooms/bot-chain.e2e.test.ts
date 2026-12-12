import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";

import { mailboxGrant, mailboxSecretFor } from "../mailbox.ts";
import { spawnHarness as spawn, harnessFetch as fetch, runTestNode } from "../testing/harness-auth.ts";
import { createFixtureHome, removeTestData } from "../testing/test-home.ts";

const ROOMS_DIR = dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = join(ROOMS_DIR, "..");
const ROOT = join(SERVER_DIR, "..");
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const PORT = 28800 + Math.floor(Math.random() * 10_000);
const BASE = `http://127.0.0.1:${PORT}`;

let child: ChildProcess;
let home: string;
let stderr = "";

const writeReply = (file: string, text: string) => writeFileSync(file, JSON.stringify([
  ...(text ? [{ type: "assistant", message: { id: "msg-1", content: [{ type: "text", text }] } }] : []),
  { type: "result", subtype: "success", is_error: false, result: text, total_cost_usd: 0 },
]));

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
const newBot = async (instanceId: string, name: string) => {
  const bot = (await api("POST", "/api/bots")).body.bot;
  await api("PATCH", `/api/bots/${bot.id}`, { name, modelSelection: { instanceId, model: "claude-fake" } });
  return bot.id as string;
};
const spawns = (file = "worker-handoff-spawns.jsonl") => {
  const log = join(home, file);
  return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
};
const room = async (id: string) => (await api("GET", "/api/bots?messages=50")).body.groups.find((group: any) => group.id === id);
const botWorking = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id)?.busy;
const roomPost = async (group: string, text: string, spawnLog?: string) => {
  const { argv } = JSON.parse(spawns(spawnLog).at(-1)!) as { argv: string[] };
  const config = JSON.parse(readFileSync(argv[argv.indexOf("--mcp-config") + 1]!, "utf8"));
  const post = await fetch(`${BASE}/api/internal/post-to-group`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${config.mcpServers.agents.env.OMB_COMMS_TOKEN}` },
    body: JSON.stringify({ group, text }),
  });
  expect(post.status).toBe(200);
};
const roomEntries = async (roomId: string) => {
  const db = JSON.stringify(pathToFileURL(join(ROOMS_DIR, "db.ts")).href);
  const read = await runTestNode(["--input-type=module", "-e", `import { recentRoomEntries } from ${db}; console.log(JSON.stringify(recentRoomEntries(process.env.ROOM_ID, 50)));`], {
    cwd: ROOT,
    env: { ...process.env, HOME: home, USERPROFILE: home, OMB_DATA_DIR: join(home, ".orbit"), ROOM_ID: roomId },
  });
  expect(read.status, read.stderr).toBe(0);
  return JSON.parse(read.stdout) as Array<{ author: { kind: string; name: string }; text: string; replyToId?: string; askId?: string }>;
};

beforeAll(async () => {
  home = createFixtureHome("omb-bot-chain-");
  mkdirSync(join(home, ".orbit"), { recursive: true });
  mkdirSync(join(home, "copywriter"));
  const fixture = join(home, "handoff.json");
  writeReply(fixture, "@Beta over to you");
  const instance = (environment: Record<string, string>) => ({
    driver: "claudeAgent",
    environment,
    config: { cli: `"${process.execPath}" "${FAKE_CLAUDE}"`, permissionMode: "bypassPermissions" },
  });
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances: {
    handoff: instance({ FAKE_CLAUDE_REPLY_FIXTURE: fixture }),
    claude: instance({}),
    marketing: instance({ FAKE_CLAUDE_REPLY_FIXTURE: join(home, "marketing.json") }),
    copywriter: instance({
      FAKE_CLAUDE_REPLY_FIXTURE: join(home, "copywriter.json"),
      FAKE_CLAUDE_HOLD_DIR: join(home, "copywriter"),
      FAKE_CLAUDE_SPAWN_LOG: join(home, "copywriter-spawns.jsonl"),
      FAKE_CLAUDE_STDIN_LOG: join(home, "copywriter-requests.log"),
    }),
    workerHandoff: instance({
      FAKE_CLAUDE_REPLY_FIXTURE: join(home, "worker-handoff.json"),
      FAKE_CLAUDE_HOLD_DIR: home,
      FAKE_CLAUDE_SPAWN_LOG: join(home, "worker-handoff-spawns.jsonl"),
    }),
  } }));
  mailboxSecretFor(join(home, "user-data"));
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    cwd: ROOT,
    env: {
      ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"].flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : []))),
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, "AppData", "Roaming"),
      LOCALAPPDATA: join(home, "AppData", "Local"),
      OMB_PORT: String(PORT),
      OMB_USER_DATA: join(home, "user-data"),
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

it("publishes one entry with no reply link for a teammate bot an answer @-mentions", async () => {
  const alpha = await newBot("handoff", "Alpha");
  const beta = await newBot("claude", "Beta");
  const created = await api("POST", "/api/groups", { name: "Crew", memberIds: [alpha, beta], hosted: true });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const { id, hosted } = created.body.group;
  expect((await api("POST", `/api/groups/${id}/messages`, { text: "@Alpha start" })).status).toBe(202);
  const fromBot = async (name: string) => (await roomEntries(hosted.roomId)).filter((entry) => entry.author.kind === "bot" && entry.author.name === name);
  await waitFor(async () => (await fromBot("Beta")).length > 0 && !(await api("GET", "/api/bots")).body.groups.find((g: any) => g.id === id)?.working, "Beta's answer");
  expect((await fromBot("Alpha")).map((entry) => entry.text)).toEqual(["@Beta over to you"]);
  const answers = await fromBot("Beta");
  expect(answers).toHaveLength(1);
  expect(answers[0]!.replyToId).toBeUndefined();
  expect(answers[0]!.askId).toBeUndefined();
}, 90_000);

it("runs Copywriter once when Reporter tags it during a hosted Everyone turn", async () => {
  const reporter = await newBot("workerHandoff", "Reporter");
  const copywriter = await newBot("marketing", "Copywriter");
  writeReply(join(home, "worker-handoff.json"), "Reporter checked in.");
  writeReply(join(home, "marketing.json"), "Copywriter checked in.");
  const created = await api("POST", "/api/groups", { name: "Newsroom", hosted: true, memberIds: [reporter, copywriter] });
  expect(created.status).toBe(201);
  const { id } = created.body.group;
  expect((await api("PATCH", `/api/groups/${id}`, { defaultResponder: { kind: "everyone" } })).status).toBe(200);
  const firstSpawnCount = spawns().length;
  expect((await api("POST", `/api/groups/${id}/messages`, { text: "Check in. hold:host-post" })).status).toBe(202);
  try {
    await waitFor(async () => spawns().length > firstSpawnCount && await botWorking(reporter), "Reporter's room turn");
    await roomPost("Newsroom", "Here is my update. @Copywriter, take a look.");
  } finally {
    writeFileSync(join(home, "host-post"), "");
  }
  await waitFor(async () => !(await room(id)).working, "the hosted check-in to settle");
  expect((await room(id)).messages.filter((row: any) => row.text === "Copywriter checked in.")).toHaveLength(1);
}, 90_000);

it("counts a Copywriter room post as its answer to a hosted Everyone turn", async () => {
  const copywriter = await newBot("copywriter", "Copywriter");
  const reporter = await newBot("workerHandoff", "Reporter");
  const reply = join(home, "copywriter.json");
  const requests = join(home, "copywriter-requests.log");
  const requestCount = () => existsSync(requests) ? readFileSync(requests, "utf8").split(/\r?\n/).filter((line) => line === "user").length : 0;
  writeReply(reply, "");
  writeReply(join(home, "worker-handoff.json"), "Reporter finished.");
  const created = await api("POST", "/api/groups", { name: "Newsdesk", hosted: true, memberIds: [copywriter, reporter] });
  expect(created.status).toBe(201);
  const { id } = created.body.group;
  expect((await api("PATCH", `/api/groups/${id}`, { defaultResponder: { kind: "everyone" } })).status).toBe(200);
  const reporterSpawns = spawns().length;
  expect((await api("POST", `/api/groups/${id}/messages`, { text: "Everyone check in. hold:tool-answer" })).status).toBe(202);
  try {
    await waitFor(async () => requestCount() > 0, "Copywriter's room turn");
    await roomPost("Newsdesk", "Copy is ready.", "copywriter-spawns.jsonl");
    writeFileSync(join(home, "copywriter", "tool-answer"), "");
    await waitFor(async () => spawns().length > reporterSpawns && await botWorking(reporter), "Reporter's room turn");
    writeReply(reply, "Copy is ready again.");
    await roomPost("Newsdesk", "@Copywriter, check in.");
  } finally {
    writeFileSync(join(home, "copywriter", "tool-answer"), "");
    writeFileSync(join(home, "tool-answer"), "");
  }
  await waitFor(async () => !(await room(id)).working, "the hosted check-in to settle");
  expect(requestCount()).toBe(1);
  expect((await room(id)).messages.filter((row: any) => row.kind === "text" && row.from?.botId === copywriter).map((row: any) => row.text))
    .toEqual(["Copy is ready."]);
}, 90_000);

it.each([false, true])("wakes a teammate when the worker-report continuation posts an @ (hosted: %s)", async (hosted) => {
  writeReply(join(home, "worker-handoff.json"), "@Marketing, check the first cut");
  const marketingReply = join(home, "marketing.json");
  writeReply(marketingReply, "I can review the campaign.");
  const marketing = await newBot("marketing", "Marketing");
  const lead = await newBot("workerHandoff", "Lead");
  const created = await api("POST", "/api/groups", { name: "Campaign", memberIds: [marketing, lead], ...(hosted ? { hosted } : {}) });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const { id } = created.body.group;
  const speakers = (group: any) => group.messages.filter((row: any) => row.kind === "text" && row.from).map((row: any) => row.from.name);
  expect((await api("POST", `/api/groups/${id}/messages`, { text: "Review the campaign" })).status).toBe(202);
  await waitFor(async () => !(await room(id)).working, "the two members and first handoff");
  const initial = hosted ? ["Marketing", "Lead"] : ["Marketing", "Lead", "Marketing"];
  expect(speakers(await room(id))).toEqual(initial);

  const pane = "worker-pane";
  const teacher = "teacher";
  const gate = hosted ? "shared-report" : "local-report";
  const firstSpawnCount = spawns().length;
  writeReply(marketingReply, "I’ll make the cuts. @Lead, review them again");
  const report = await fetch(`${BASE}/api/mailbox`, {
    method: "POST",
    headers: {
      "content-type": "application/json", "x-orbit-pane": pane, "x-orbit-bot": lead, "x-orbit-teacher": teacher,
      authorization: `Bearer ${mailboxGrant(mailboxSecretFor(join(home, "user-data")), pane, lead, teacher)}`,
    },
    body: JSON.stringify({ kind: "report", text: `Two cuts are ready. hold:${gate}` }),
  });
  expect(report.status).toBe(200);
  await waitFor(async () => spawns().length > firstSpawnCount && await botWorking(lead), "the worker-report continuation");
  try {
    await roomPost("Campaign", "The worker finished the first cut.");
    expect(speakers(await room(id))).toEqual([...initial, "Lead"]);
    expect((await room(id)).working).toBe(false);
    for (const cut of ["first", "second", "third"]) await roomPost("Campaign", `@Marketing, review the ${cut} cut.`);
  } finally {
    writeFileSync(join(home, gate), "");
  }
  await waitFor(async () => !await botWorking(lead) && !(await room(id)).working, "the continuation and room handoff to settle");
  const finished = await room(id);
  expect(speakers(finished).slice(initial.length).filter((name: string) => name === "Marketing")).toEqual(["Marketing"]);
  const notices = finished.messages.map((row: any) => row.tool?.name);
  expect(notices.filter((name: string) => name === "error: Marketing wasn't asked: that handoff was already requested.")).toHaveLength(1);
  expect(notices).toContain("error: Lead wasn't asked: the bot chain reached its limit.");
}, 90_000);
