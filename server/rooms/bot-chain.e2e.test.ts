import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";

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
const roomEntries = async (roomId: string) => {
  const db = JSON.stringify(pathToFileURL(join(ROOMS_DIR, "db.ts")).href);
  const read = await runTestNode(["--input-type=module", "-e", `import { recentRoomEntries } from ${db}; console.log(JSON.stringify(recentRoomEntries(process.env.ROOM_ID, 50)));`], {
    cwd: ROOT,
    env: { ...process.env, HOME: home, USERPROFILE: home, OMB_DATA_DIR: join(home, ".orbit"), ROOM_ID: roomId },
  });
  expect(read.status, read.stderr).toBe(0);
  return JSON.parse(read.stdout) as Array<{ author: { kind: string; name: string }; text: string; id: string; turnRootId?: string; replyToId?: string; askId?: string }>;
};

beforeAll(async () => {
  home = createFixtureHome("omb-bot-chain-");
  mkdirSync(join(home, ".orbit"), { recursive: true });
  const script = (name: string, text: string) => {
    const path = join(home, name);
    writeFileSync(path, JSON.stringify([
      { type: "assistant", message: { id: "msg-1", content: [{ type: "text", text }] } },
      { type: "result", subtype: "success", is_error: false, result: text, total_cost_usd: 0 },
    ]));
    return path;
  };
  const instance = (environment: Record<string, string>) => ({
    driver: "claudeAgent",
    environment,
    config: { cli: `"${process.execPath}" "${FAKE_CLAUDE}"`, permissionMode: "bypassPermissions" },
  });
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances: {
    handoff: instance({ FAKE_CLAUDE_REPLY_FIXTURE: script("handoff.json", "@Beta over to you") }), claude: instance({}),
    poster: instance({ FAKE_CLAUDE_REPLY_FIXTURE: script("post.json", "Posted."), FAKE_CLAUDE_HOLD_DIR: home, FAKE_CLAUDE_SPAWN_LOG: join(home, "poster.log") }),
    copywriter: instance({ FAKE_CLAUDE_REPLY_FIXTURE: script("draft.json", "@Reporter, please check."), FAKE_CLAUDE_HOLD_DIR: home, FAKE_CLAUDE_SPAWN_LOG: join(home, "poster.log") }),
    reviewer: instance({ FAKE_CLAUDE_REPLY_FIXTURE: script("review.json", "Reviewed.") }),
    reporter: instance({ FAKE_CLAUDE_REPLY_FIXTURE: script("revise.json", "@Copywriter, please revise.") }),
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

async function progressPost(tag: string, hosted: boolean, mode: "everyone" | "one" | "revision" | "post-only" | "question" | "stop") {
  const everyone = mode === "everyone";
  const revision = mode === "revision";
  const returnTag = revision || mode === "post-only";
  const writer = returnTag ? "Copywriter" : "Writer" + tag;
  const editor = returnTag ? "Reporter" : "Editor" + tag;
  const poster = await newBot(revision ? "copywriter" : "poster", writer);
  const reviewer = await newBot(returnTag ? "reporter" : "reviewer", editor);
  const memberIds = [poster, reviewer];
  if (mode === "question") memberIds.push(await newBot("claude", "Observer"));
  const created = await api("POST", "/api/groups", { name: tag, memberIds, ...(hosted && { hosted }) });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const { id, hosted: team } = created.body.group;
  const path = "/api/groups/" + id;
  const room = async () => (await api("GET", "/api/bots?messages=50")).body.groups.find((group: any) => group.id === id);
  const log = join(home, "poster.log");
  const spawns = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  const before = spawns().length;
  if (everyone) expect((await api("PATCH", path, { defaultResponder: { kind: "everyone" } })).status).toBe(200);
  const release = tag;
  expect(existsSync(join(home, release)), "each Everyone row needs a fresh release file").toBe(false);
  const prompt = mode === "question" ? "@" + writer + " @Observer Ready?" : (everyone ? "" : "@" + writer + " ") + "Check in.";
  const text = prompt + " hold:" + release;
  expect((await api("POST", path + "/messages", { text })).status).toBe(202);
  const progress = "Draft ready, @" + editor + ".";
  try {
    const held = join(home, release + ".argv");
    await waitFor(async () => existsSync(held), "the writer to start");
    const { argv } = z.object({ argv: z.array(z.string()) }).parse(JSON.parse(readFileSync(held, "utf8")));
    const config = JSON.parse(readFileSync(argv[argv.indexOf("--mcp-config") + 1]!, "utf8"));
    const post = async (text: string) => {
      const response = await fetch(BASE + "/api/internal/post-to-group", {
        method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + config.mcpServers.agents.env.OMB_COMMS_TOKEN },
        body: JSON.stringify({ group: tag, text }),
      });
      expect(response.status).toBe(200);
    };
    await post(progress);
    if (!revision) await post("@" + writer + " @" + editor + " review this again.");
    if (mode === "stop") expect((await api("POST", path + "/interrupt", {})).status).toBe(200);
  } finally {
    writeFileSync(join(home, release), "");
  }
  await waitFor(async () => !(await room()).working, "the group to finish");
  if (hosted) {
    const entries = await roomEntries(team.roomId);
    expect(entries.filter(entry => entry.text === progress).map(entry => entry.turnRootId)).toEqual([entries[0]!.id]);
  }
  const rows = (await room()).messages;
  const answers = (id: string) => rows.filter((row: any) => row.from?.botId === id && row.kind === "text").map((row: any) => row.text);
  const cancellations = rows.filter((row: any) => row.from?.botId === reviewer && row.tool?.name === "error: Cancelled.");
  return { writer: answers(poster), editor: answers(reviewer), starts: spawns().length - before, cancellations };
}

it.each(["local", "hosted"])("Everyone in a %s room holds the writer on its own release file and runs the tagged editor once", async (kind) => {
  const result = await progressPost(kind + "-everyone", kind === "hosted", "everyone");
  expect(result.editor).toEqual(["Reviewed."]);
  expect(result.starts).toBe(1);
}, 90_000);

it.each(["local", "hosted"])("routes a %s progress post once, ignoring repeat tags and self mentions", async (kind) => {
  const result = await progressPost(kind + "-one", kind === "hosted", "one");
  expect(result.editor).toEqual(["Reviewed."]);
  expect(result.starts).toBe(1);
}, 90_000);

it("keeps the local revision turn when a progress post and the final reply both tag Reporter", async () => {
  const result = await progressPost("revision", false, "revision");
  expect(result.editor).toEqual(["@Copywriter, please revise."]);
  expect(result.writer).toEqual(["Draft ready, @Reporter.", "@Reporter, please check.", "@Reporter, please check."]);
  expect(result.starts).toBe(2);
}, 90_000);

it("runs a shared group's writer again for Reporter's later tag, once per pair", async () => {
  const result = await progressPost("revision-hosted", true, "revision");
  expect(result.editor).toEqual(["@Copywriter, please revise."]);
  expect(result.writer).toEqual(["Draft ready, @Reporter.", "@Reporter, please check.", "@Reporter, please check."]);
  expect(result.starts).toBe(2);
}, 90_000);

it("keeps a post-only handoff to one hop even when Reporter tags the writer back", async () => {
  const result = await progressPost("post-only", false, "post-only");
  expect(result.editor).toEqual(["@Copywriter, please revise."]);
  expect(result.starts).toBe(1);
}, 90_000);

it("links a post from a parallel member slot to its hosted question and wakes the editor once", async () => {
  const result = await progressPost("parallel", true, "question");
  expect(result.editor).toEqual(["Reviewed."]);
  expect(result.starts).toBe(1);
}, 90_000);

it("Stop cancels the queued progress handoff and reports it once", async () => {
  const result = await progressPost("stop", false, "stop");
  expect(result.editor).toEqual([]);
  expect(result.cancellations).toHaveLength(1);
}, 90_000);
