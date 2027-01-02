import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  const read = await runTestNode(["--input-type=module", "-e", `import { recentRoomEntries } from ${db}; console.log(JSON.stringify(recentRoomEntries(process.env.ROOM_ID, 200)));`], {
    cwd: ROOT,
    env: { ...process.env, HOME: home, USERPROFILE: home, OMB_DATA_DIR: join(home, ".orbit"), ROOM_ID: roomId },
  });
  expect(read.status, read.stderr).toBe(0);
  return JSON.parse(read.stdout) as Array<{ author: { kind: string; name: string }; text: string; typed?: string; id: string; turnRootId?: string; replyToId?: string; askId?: string }>;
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
  const recorded = (name: string, messages: object[]) => {
    writeFileSync(join(home, name), JSON.stringify(messages));
    return join(home, name);
  };
  const step = (id: string, first: object, narration?: number[]) => [
    { type: "assistant", narration_block_indexes: narration, message: { id, content: [first, { type: "tool_use", id: "tu-" + id, name: "Bash", input: { command: "echo hi" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-" + id, is_error: false }] } },
    { type: "system", subtype: "status", status: "requesting" },
  ];
  const says = (id: string, text: string) => ({ type: "assistant", message: { id, content: [{ type: "text", text }] } });
  const done = { type: "result", subtype: "success", is_error: false, result: "", total_cost_usd: 0 };
  const instance = (environment: Record<string, string>) => ({
    driver: "claudeAgent",
    environment,
    config: { cli: `"${process.execPath}" "${FAKE_CLAUDE}"`, permissionMode: "bypassPermissions" },
  });
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances: {
    handoff: instance({ FAKE_CLAUDE_REPLY_FIXTURE: script("handoff.json", "@Beta over to you") }), claude: instance({}),
    noted: instance({ FAKE_CLAUDE_REPLY_FIXTURE: recorded("noted.json", [...step("msg-1", { type: "thinking", thinking: "Maybe @Beta should look at this", signature: "sig" }, [0]), says("msg-2", "All done."), done]) }),
    failed: instance({ FAKE_CLAUDE_REPLY_FIXTURE: recorded("failed.json", [says("msg-1", "@Beta over to you"), { type: "result", subtype: "error_during_execution", is_error: true, errors: ["The request was not valid."], total_cost_usd: 0 }]) }),
    parts: instance({ FAKE_CLAUDE_REPLY_FIXTURE: recorded("parts.json", [...step("msg-1", { type: "text", text: "**@Beta** takes the map." }), says("msg-2", "@Gamma takes the table."), done]) }),
    poster: instance({ FAKE_CLAUDE_REPLY_FIXTURE: script("post.json", "Posted."), FAKE_CLAUDE_HOLD_DIR: home, FAKE_CLAUDE_SPAWN_LOG: join(home, "poster.log") }),
    copywriter: instance({ FAKE_CLAUDE_TAGS: join(home, "tags"), FAKE_CLAUDE_REPLY_FIXTURE: script("draft.json", "@Reporter, please check{{step}}."), FAKE_CLAUDE_HOLD_DIR: home, FAKE_CLAUDE_SPAWN_LOG: join(home, "poster.log") }),
    reviewer: instance({ FAKE_CLAUDE_REPLY_FIXTURE: script("review.json", "Reviewed.") }),
    reporter: instance({ FAKE_CLAUDE_TAGS: join(home, "tags"), FAKE_CLAUDE_REPLY_FIXTURE: script("revise.json", "@Copywriter, please revise{{step}}.") }),
    thanks: instance({ FAKE_CLAUDE_REPLY_FIXTURE: script("thanks.json", "@Beta Thanks, all done.") }),
    grateful: instance({ FAKE_CLAUDE_TAGS: join(home, "tags"), FAKE_CLAUDE_REPLY_FIXTURE: script("grateful.json", "@Alpha 감사합니다.") }),
    worked: instance({ FAKE_CLAUDE_REPLY_FIXTURE: recorded("worked.json", [...step("msg-1", { type: "thinking", thinking: "Review", signature: "sig" }), says("msg-2", "@Beta 완료!"), done]) }),
    return: instance({ FAKE_CLAUDE_TAGS: join(home, "tags"), FAKE_CLAUDE_REPLY_FIXTURE: script("return.json", "@Alpha please revise.") }),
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

it.each([
  ["noted", "the short version of a note", true, { text: "All done." }, ["Maybe @Beta should look at this"]],
  ["noted", "the short version of a note", false, { text: "All done." }, ["Maybe @Beta should look at this"]],
  ["failed", "an answer that failed", true, { text: "@Beta over to you", typed: "@" }, []],
  ["failed", "an answer that failed", false, { text: "@Beta over to you" }, []],
])("a tag in %s (%s) starts no bot (hosted: %s)", async (instanceId, _what, hosted, line, notes) => {
  const alpha = await newBot(instanceId, "Alpha");
  const beta = await newBot("claude", "Beta");
  const { id, hosted: team } = (await api("POST", "/api/groups", { name: "Quiet", memberIds: [alpha, beta], ...(hosted && { hosted }) })).body.group;
  const room = async () => (await api("GET", "/api/bots?messages=200")).body.groups.find((g: any) => g.id === id);
  const said = async () => (await room()).messages.filter((row: any) => row.from && row.kind === "text" && !row.summarized);
  expect((await api("POST", `/api/groups/${id}/messages`, { text: "@Alpha start" })).status).toBe(202);
  await waitFor(async () => (await said()).length > notes.length && !(await room()).working, "Alpha's turn");
  // Beta answers its own line only: a turn the tag started would stand before it
  expect((await api("POST", `/api/groups/${id}/messages`, { text: "@Beta hello" })).status).toBe(202);
  await waitFor(async () => (await said()).length > notes.length + 1 && !(await room()).working, "Beta's turn");
  expect((await said()).map((row: any) => [row.from.name, row.text])).toEqual([...[...notes, line.text].map((text) => ["Alpha", text]), ["Beta", "hello from fake claude"]]);
  expect((await room()).messages.filter((row: any) => row.role === "bot" && !row.from)).toEqual([]);
  if (hosted) expect((await roomEntries(team.roomId)).filter((entry) => entry.author.name === "Alpha")).toMatchObject([line]);
}, 90_000);

it.each([
  ["thanks", "grateful", ["Alpha"]],
  ["worked", "claude", ["Alpha", "Beta"]],
  ["handoff", "return", ["Alpha", "Beta", "Alpha"]],
] as const)("follows fresh tags only from %s to %s", async (first, second, expected) => {
  const memberIds = [await newBot(first, "Alpha"), await newBot(second, "Beta")];
  const { id } = (await api("POST", "/api/groups", { name: "Review", memberIds })).body.group;
  const room = async () => (await api("GET", "/api/bots?messages=200")).body.groups.find((group: any) => group.id === id);
  const names = (group: any) => group.messages.filter((row: any) => row.from && row.kind === "text" && !row.summarized).map((row: any) => row.from.name);
  writeFileSync(join(home, "tags"), "2");
  try {
    expect((await api("POST", `/api/groups/${id}/messages`, { text: "@Alpha start" })).status).toBe(202);
    await waitFor(async () => {
      const group = await room();
      return names(group).length >= expected.length && !group.working && !group.waitingBotIds?.length;
    }, "the handoff to end");
    expect(names(await room())).toEqual(expected);
  } finally {
    rmSync(join(home, "tags"));
  }
}, 90_000);

it.each([true, false])("a bot that answers in two shown parts starts everyone it tags in them (hosted: %s)", async (hosted) => {
  const memberIds = [await newBot("parts", "Alpha"), await newBot("claude", "Beta"), await newBot("claude", "Gamma")];
  const { id } = (await api("POST", "/api/groups", { name: "Parts", memberIds, ...(hosted && { hosted }) })).body.group;
  const room = async () => (await api("GET", "/api/bots?messages=200")).body.groups.find((g: any) => g.id === id);
  const names = async () => [...new Set<string>((await room()).messages.filter((row: any) => row.from && row.kind === "text").map((row: any) => row.from.name))].sort();
  expect((await api("POST", `/api/groups/${id}/messages`, { text: "@Alpha start" })).status).toBe(202);
  await waitFor(async () => (await names()).length === 3 && !(await room()).working, "both tagged bots");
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
  const room = async () => (await api("GET", "/api/bots?messages=200")).body.groups.find((group: any) => group.id === id);
  const log = join(home, "poster.log");
  const spawns = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  const before = spawns().length;
  if (everyone) expect((await api("PATCH", path, { defaultResponder: { kind: "everyone" } })).status).toBe(200);
  const release = tag;
  expect(existsSync(join(home, release)), "each Everyone row needs a fresh release file").toBe(false);
  const prompt = mode === "question" ? "@" + writer + " @Observer Review the draft. Ready?" : (everyone ? "" : "@" + writer + " ") + "Check in.";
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
  // between two bots of a chain the group is not working either
  await waitFor(async () => { const now = await room(); return !now.working && (!revision || now.messages.some((row: any) => row.text === "Copywriter, please revise step 0.")); }, "the group to finish", 120_000);
  if (hosted) {
    const entries = await roomEntries(team.roomId);
    expect(entries.filter(entry => entry.text === progress).map(entry => entry.turnRootId)).toEqual([entries[0]!.id]);
  }
  const rows = (await room()).messages;
  const answers = (id: string) => rows.filter((row: any) => row.from?.botId === id && row.kind === "text").map((row: any) => row.text);
  const cancellations = rows.filter((row: any) => row.from?.botId === reviewer && row.tool?.name === "error: Cancelled.");
  const notices = rows.filter((row: any) => row.tool);
  return { notices, writer: answers(poster), editor: answers(reviewer), starts: spawns().length - before, cancellations };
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

it.each(["local", "hosted"])("lets two bots in a %s group go back and forth for 60 turns, until one tags nobody", async (kind) => {
  writeFileSync(join(home, "tags"), "59");
  const result = await progressPost(kind + "-revision", kind === "hosted", "revision");
  rmSync(join(home, "tags"));
  expect(result.editor).toEqual([...Array.from({ length: 29 }, (_, n) => `@Copywriter, please revise step ${58 - 2 * n}.`), "Copywriter, please revise step 0."]);
  expect(result.writer).toEqual(["Draft ready, @Reporter.", ...Array.from({ length: 30 }, (_, n) => `@Reporter, please check step ${59 - 2 * n}.`)]);
  expect(result.starts).toBe(30);
  expect(result.notices).toEqual([]);
}, 150_000);

it("runs the writer again when the bot its progress post tagged tags it back", async () => {
  const result = await progressPost("post-only", false, "post-only");
  expect(result.editor).toEqual(["@Copywriter, please revise."]);
  expect(result.starts).toBe(2);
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
