// A bot busy in its 1:1 answers a room @ on a second lane. Each held turn
// names hold:<name> and answers once the test writes that file.
import { createHash } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { listedRuns, rosterChip, workerRuns } from "../src/lib/worker-runs.ts";
import { spawnHarness as spawn, harnessFetch as fetch, stopHarness } from "./testing/harness-auth.ts";
import { freePort } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";
import { GROUP_BUSY_LINE } from "./room-lane.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(SERVER_DIR, "..");
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const READ_ONLY = "leave memory edits, and files your 1:1 is editing, to your 1:1";

let child: ChildProcess;
let home: string;
let holds: string;
let prompts: string;
let dump: string;
let firstBot: Awaited<ReturnType<typeof newBot>>;
let stderr = "";
let terminal: { access: { url: string; token: string }; restart(id: string): Promise<void>; report(id: string, text: string): Promise<void>; close(): Promise<void> };

const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${BASE}${path}`, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
};
const state = async () => (await api("GET", "/api/bots")).body;
const botOf = async (id: string) => (await state()).bots.find((bot: any) => bot.id === id);
const groupOf = async (id: string) => (await state()).groups.find((group: any) => group.id === id);
const replies = (messages: any[]) => messages.filter((message) => message.role === "bot" && message.kind === "text").length;
const open = (name: string) => writeFileSync(join(holds, name), "");
const sent = (marker: string): Array<{ pid: number; systemPrompt: string; text: string }> => existsSync(prompts)
  ? readFileSync(prompts, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((line) => line.text.includes(marker))
  : [];
const poll = (fn: () => unknown, timeout = 15_000) => expect.poll(fn, { timeout, interval: 100 });

const newBot = async (instanceId: string, name: string, model = "claude-fake") => {
  const bot = (await api("POST", "/api/bots")).body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { name, modelSelection: { instanceId, model } })).status).toBe(200);
  return bot as { id: string; threadId: string };
};
const newRoom = async (name: string, memberIds: string[], hosted = false) => {
  const created = await api("POST", "/api/groups", {
    name,
    memberIds,
    ...(hosted ? { hosted } : { setup: { bulletin: "", defaultResponder: { kind: "member", botId: memberIds[0] } } }),
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body.group as { id: string; threadId: string };
};
const say = async (botId: string, text: string) => expect((await api("POST", `/api/bots/${botId}/messages`, { text })).status).toBe(202);
const post = async (groupId: string, text: string) => expect((await api("POST", `/api/groups/${groupId}/messages`, { text })).status).toBe(202);
// a 1:1 turn the engine has accepted and holds open
const holdOneOnOne = async (bot: { id: string }, name: string) => {
  await say(bot.id, `hold:${name} keep working`);
  await poll(() => sent(`hold:${name}`).length).toBe(1);
};
const settled = async (botId: string, groupId?: string) => {
  await poll(async () => (await botOf(botId)).busy).toBe(false);
  if (groupId) await poll(async () => (await groupOf(groupId)).working).toBe(false);
};

beforeAll(async () => {
  home = createFixtureHome("omb-room-lane-");
  const fixtureHost = "./testing/chat-terminal.mjs";
  terminal = await (await import(fixtureHost)).chatTerminal(home, BASE);
  holds = join(home, "holds");
  prompts = join(home, "prompts.ndjson");
  dump = join(home, "dump.json");
  mkdirSync(holds, { recursive: true });
  mkdirSync(join(home, ".orbit"), { recursive: true });
  mkdirSync(join(home, ".grok"), { recursive: true });
  writeFileSync(join(home, ".grok", "auth.json"), JSON.stringify({ account: { key: "test-key" } }));
  const fixture = (name: string, text: string) => {
    const path = join(home, `${name}.json`);
    writeFileSync(path, JSON.stringify([
      { type: "assistant", message: { id: `msg-${name}`, content: [{ type: "text", text }] } },
      { type: "result", subtype: "success", is_error: false, result: text, total_cost_usd: 0 },
    ]));
    return path;
  };
  const instance = (environment: Record<string, string>) => ({
    driver: "claudeAgent",
    environment: { FAKE_CLAUDE_HOLD_DIR: holds, FAKE_CLAUDE_PROMPT_LOG: prompts, ...environment },
    config: { cli: `"${process.execPath}" "${FAKE_CLAUDE}"`, permissionMode: "bypassPermissions" },
  });
  const questions = join(home, "questions.json");
  writeFileSync(questions, JSON.stringify({ trigger: "choose a layout", questions: [{ id: "layout", question: "Which layout?", options: [{ label: "Columns" }] }] }));
  writeFileSync(join(home, "plan.json"), JSON.stringify({ primary: { usedPercent: 0 } }));
  const engine = (driver: string, file: string, env: Record<string, string>) => ({
    driver, environment: { FAKE_TURN_LOG: join(home, "turns.log"), ...env },
    config: { cli: `"${process.execPath}" "${join(SERVER_DIR, "testing", file)}"`, fullAuto: true },
  });
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({
    instances: {
      soloCodex: engine("codex", "fake-codex-app-server.ts", { FAKE_CODEX_MODE: "bench-quiet" }),
      soloGrok: engine("grokAgent", "fake-acp-cli.ts", {}),
      soloGemini: engine("antigravityAgent", "fake-agy-cli.ts", {}),
      soloMuse: engine("museAgent", "fake-msp-cli.ts", { META_API_KEY: "fixture-meta-key" }),
      approve: engine("codex", "fake-codex-app-server.ts", { FAKE_CODEX_MODE: "bench-quiet", FAKE_CODEX_APPROVAL: "review this edit" }),
      question: engine("codex", "fake-codex-app-server.ts", { FAKE_CODEX_MODE: "bench-quiet", FAKE_CODEX_QUESTION_FILE: questions }),
      limited: engine("codex", "fake-codex-app-server.ts", { FAKE_CODEX_MODE: "accepted", FAKE_CODEX_PLAN: join(home, "plan.json") }),
      codex: engine("codex", "fake-codex-app-server.ts", { FAKE_CODEX_MODE: "accepted", FAKE_CODEX_TURN_LOG: join(home, "turns.log") }),
      grok: engine("grokAgent", "fake-acp-cli.ts", { FAKE_ACP_MODE: "hang" }),
      gemini: engine("antigravityAgent", "fake-agy-cli.ts", { FAKE_AGY_HOLD_FILE: join(holds, "gemini") }),
      muse: engine("museAgent", "fake-msp-cli.ts", { FAKE_MSP_MODE: "hang", META_API_KEY: "fixture-meta-key" }),
      helpers: instance({ FAKE_CLAUDE_HELPERS: holds }),
      claude: instance({ FAKE_CLAUDE_DUMP: dump }),
      train: instance({ FAKE_CLAUDE_REPLY_FIXTURE: fixture("train", "**Train**\nIt arrives early.") }),
      bus: instance({ FAKE_CLAUDE_REPLY_FIXTURE: fixture("bus", "**Bus**\nIt costs less.") }),
      looksUp: instance({ FAKE_CLAUDE_REPLY_FIXTURE: fixture("looks-up", "LOOKUP"), FAKE_CLAUDE_HOLD_DIR: "" }),
      failsTwice: instance({ FAKE_CLAUDE_TRANSIENTS: "2", FAKE_CLAUDE_STATE: join(home, "fails-twice") }),
      failsOnce: instance({ FAKE_CLAUDE_TRANSIENTS: "1", FAKE_CLAUDE_STATE: join(home, "fails-once") }),
      toBee: instance({ FAKE_CLAUDE_TAGS: join(home, "tags"), FAKE_CLAUDE_REPLY_FIXTURE: fixture("to-bee", "@Bee over to you{{step}}") }),
      toAce: instance({ FAKE_CLAUDE_TAGS: join(home, "tags"), FAKE_CLAUDE_REPLY_FIXTURE: fixture("to-ace", "@Ace back to you{{step}}") }),
      toAstra: instance({ FAKE_CLAUDE_TAGS: join(home, "tags"), FAKE_CLAUDE_REPLY_FIXTURE: fixture("to-astra", "@Astra your turn{{step}}") }),
      toCarbon: instance({ FAKE_CLAUDE_TAGS: join(home, "tags"), FAKE_CLAUDE_REPLY_FIXTURE: fixture("to-carbon", "@Carbon your turn{{step}}") }),
      toLead: instance({ FAKE_CLAUDE_TAGS: join(home, "tags"), FAKE_CLAUDE_REPLY_FIXTURE: fixture("to-lead", "@Lead back to you{{step}}") }),
    },
  }));
  await boot();
  firstBot = await newBot("claude", "Ann");
}, 40_000);

async function boot() {
  child = spawn(process.execPath, ["--import", new URL("./testing/single-turn-hook.ts", import.meta.url).href, join(SERVER_DIR, "index.ts")], {
    cwd: ROOT,
    env: {
      ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"].flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : []))),
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, "AppData", "Roaming"),
      LOCALAPPDATA: join(home, "AppData", "Local"),
      OMB_PORT: String(PORT),
      OMB_USER_DATA: join(home, "user-data"),
      SINGLE_TURN_DIR: home,
      OMB_TERMINAL_URL: terminal.access.url,
      OMB_TERMINAL_TOKEN: terminal.access.token,
    },
  });
  child.stderr!.on("data", (c) => (stderr += c));
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
    if ((await fetch(`${BASE}/api/health`).catch(() => null))?.ok) break;
    if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

afterAll(async () => {
  for (const name of ["beforeCrash", "otherCrash", "gemini", "one1", "room1", "one2", "room2", "one3", "room3", "one4", "room4", "one5", "one6", "x6", "y6", "a7", "b7", "one8", "room8", "again8", "crossReview1", "crossPriv1", "crossLiveRoom", "crossLivePriv", "crossStateRun", "crossStatePriv", "crossPrivRun"]) open(name);
  await stopHarness(child);
  await terminal?.close();
  removeTestData(home);
});

function signature(turn: any, events: string[]) {
  const system = turn.system.replaceAll("\r\n", "\n").replaceAll(/"[^"]+omb-room-lane-[\w-]+/g, '"<home>').replaceAll(/\\+/g, "/");
  const text = turn.text.replace(/^-- [^\n]+ --\n/, "-- <date> --\n");
  const prompt = createHash("sha256").update(JSON.stringify([system, text])).digest("hex");
  return { prompt, system: system.split("\n"), text: text.split("\n"), tools: turn.tools.flatMap(([server, names]: [string, string[]]) => names.map(name => server + "." + name)).join(" "),
    approval: turn.approval, readOnly: !!turn.readOnly, access: turn.access, events: events.join(" ") };
}

describe("room lane", () => {
  it("answers a room while the 1:1 runs, and either can settle first", async () => {
    const bot = firstBot;
    const room = await newRoom("Lane room", [bot.id]);

    await holdOneOnOne(bot, "one1");
    await post(room.id, "@Ann hold:room1 check the room");
    await poll(() => sent("hold:room1").length).toBe(1);
    const busy = await botOf(bot.id);
    expect(busy.busy).toBe(true);
    expect(busy.activity).toBe("working");
    expect((await groupOf(room.id)).busyBotId).toBe(bot.id);

    const line = (await groupOf(room.id)).messages.find((row: any) => row.role === "user" && row.kind === "text");
    const takeHome = async () => (await api("POST", "/api/notes-home", { groupId: room.id, messageId: line.id })).body.open;

    open("room1");
    await poll(async () => replies((await groupOf(room.id)).messages)).toBe(1);
    await poll(async () => (await groupOf(room.id)).working).toBe(false);
    const after = await botOf(bot.id);
    expect(after.busy).toBe(true);
    expect(after.activity).toBe("working");
    expect(await takeHome()).toBe(false);
    open("one1");
    await poll(async () => replies((await botOf(bot.id)).messages)).toBe(1);
    await settled(bot.id);

    await holdOneOnOne(bot, "one2");
    await post(room.id, "@Ann hold:room2 again");
    await poll(() => sent("hold:room2").length).toBe(1);
    open("one2");
    await poll(async () => replies((await botOf(bot.id)).messages)).toBe(2);
    await settled(bot.id);
    expect((await groupOf(room.id)).busyBotId).toBe(bot.id);
    expect(await takeHome()).toBe(false);
    open("room2");
    await poll(async () => replies((await groupOf(room.id)).messages)).toBe(2);
    await settled(bot.id, room.id);
    expect(await takeHome()).toBe(true);
  }, 90_000);

  const original = JSON.parse(readFileSync(join(SERVER_DIR, "testing/golden/single-turns.json"), "utf8"));
  const keepOrder = (threadId: string, messageId: string) => {
    const dir = join(home, ".orbit", "task-state");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, threadId + ".order.json"), JSON.stringify({
      messageId, at: Date.now(), quote: "keep the harbor map first", jobMessageId: messageId, job: "harbor map", readTo: messageId,
    }));
  };
  for (const [engine, model] of [["claude", "claude-fake"], ["soloCodex", "gpt-fake-default"], ["soloGrok", "grok-4.6"], ["soloGemini", "gemini-3-pro"], ["soloMuse", "muse-spark-1.3"]] as const) {
    it(engine + " matches single private and group turns on f1156e784", async () => {
      for (const side of ["private", "room"]) {
        const bot = await newBot(engine, "Solo", model);
        const room = side === "room" ? await newRoom("Solo room", [bot.id]) : undefined;
        if (room) await post(room.id, "@Solo single-check");
        else await say(bot.id, "single-check");
        const chat = () => room ? groupOf(room.id) : botOf(bot.id);
        await poll(async () => replies((await chat()).messages)).toBeGreaterThan(0);
        await settled(bot.id, room?.id);
        const id = room?.threadId ?? bot.threadId;
        const rows = (file: string) => readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
        const turns = rows(join(home, "single.ndjson")).filter(t => t.threadId === id);
        expect(turns).toHaveLength(1);
        const events = rows(join(home, ".orbit", "events", id + ".ndjson")).map(e => e.type);
        const normalized = JSON.stringify({ ...turns[0], events }).replaceAll(JSON.stringify(home).slice(1, -1), "<home>").replaceAll(JSON.stringify(ROOT).slice(1, -1), "<repo>").replaceAll(/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/gi, "<id>");
        expect(signature(JSON.parse(normalized), events)).toEqual({ ...original[side], events: original.events[engine + side] });
      }
    }, 60_000);

    it(engine + " sees the main order above the private message only", async () => {
      const bot = await newBot(engine, "Skipper", model);
      await say(bot.id, "keep the harbor map first");
      await poll(async () => replies((await botOf(bot.id)).messages)).toBeGreaterThan(0);
      await settled(bot.id);
      const first = (await botOf(bot.id)).messages.find((m: any) => m.text === "keep the harbor map first");
      keepOrder(bot.threadId, first.id);
      await say(bot.id, "single-check tide");
      await poll(async () => replies((await botOf(bot.id)).messages)).toBeGreaterThan(1);
      await settled(bot.id);
      const turn = readFileSync(join(home, "single.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line)).find(t => t.threadId === bot.threadId);
      expect(turn.text).toMatch(/\[The user's main order of [^\n]+\n"keep the harbor map first"\n[^\n]+\n\n(?:Current message:\n\n)?single-check tide$/);
      expect(turn.system).not.toContain("main order of");
      expect(JSON.stringify(await botOf(bot.id))).not.toContain("main order of");
    }, 60_000);
  }

  const schedule = async (botId: string, prompt: string) => {
    const result = await api("POST", "/api/routines", {
      name: "Check progress", prompt, botId, runOn: "maus", schedule: { type: "once", at: Date.now() },
    });
    expect(result.status).toBe(201);
    await poll(() => sent(prompt).length).toBe(1);
  };

  it("keeps Auto with the group during and after a private routine", async () => {
    const bot = await newBot("claude", "Review");
    const decisions = () => readFileSync(join(home, "decisions"), "utf8").trim().split("\n");
    try {
      await schedule(bot.id, "hold:origin-private");
      for (const phase of ["during", "after"]) {
        const room = await newRoom(phase, [bot.id]);
        await post(room.id, "@Review hold:origin-" + phase);
        await poll(() => decisions()).toContain("origin-" + phase + "-unknown deny");
        expect(decisions()).toEqual(expect.arrayContaining([
          "origin-private deny", "origin-private-helper deny", "origin-" + phase + "-unmarked deny",
          "origin-" + phase + " allow", "origin-" + phase + "-helper allow",
        ]));
        open("origin-" + phase);
        await poll(async () => (await groupOf(room.id)).working).toBe(false);
        open("origin-private");
        await settled(bot.id);
      }
    } finally {
      for (const name of ["origin-private", "origin-during", "origin-after"]) open(name);
    }
  }, 60_000);

  it("starts a private routine while one group runs and another waits", async () => {
    const bot = await newBot("claude", "Check");
    const first = await newRoom("First", [bot.id], true);
    const next = await newRoom("Next", [bot.id], true);
    try {
      await post(first.id, "@Check hold:runningGroup");
      await poll(() => sent("hold:runningGroup").length).toBe(1);
      await post(next.id, "@Check waiting group");
      await poll(async () => (await groupOf(next.id)).waitingBotIds).toEqual([bot.id]);
      await schedule(bot.id, "hold:privateRoutine");
      expect((await groupOf(first.id)).working).toBe(true);
      expect((await groupOf(next.id)).waitingBotIds).toEqual([bot.id]);
    } finally {
      open("runningGroup");
      open("privateRoutine");
    }
    await settled(bot.id, next.id);
  }, 45_000);

  it("delivers a private delegation once while the group runs", async () => {
    const bot = await newBot("claude", "Target");
    const sender = await newBot("claude", "Sender");
    const room = await newRoom("Discussion", [bot.id]);
    try {
      await post(room.id, "@Target hold:peerRoom");
      await poll(() => sent("hold:peerRoom").length).toBe(1);
      await say(sender.id, "ready");
      await poll(async () => replies((await botOf(sender.id)).messages)).toBe(1);
      await settled(sender.id);
      await holdOneOnOne(sender, "peerSource");
      const token = JSON.parse(readFileSync(dump, "utf8")).mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
      const response = await fetch(BASE + "/api/internal/delegate-bot", {
        method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify({ toBotId: bot.id, message: "private delivery marker" }),
      });
      expect(await response.json()).toMatchObject({ queued: true });
      open("peerSource");
      await poll(() => sent("private delivery marker").length).toBe(1);
      expect((await groupOf(room.id)).working).toBe(true);
    } finally {
      open("peerSource");
      open("peerRoom");
    }
    await settled(bot.id, room.id);
    expect(sent("private delivery marker")).toHaveLength(1);
  }, 45_000);

  it("stops the lane and the 1:1 apart", async () => {
    const bot = await newBot("claude", "Cy");
    const room = await newRoom("Stop room", [bot.id]);

    await holdOneOnOne(bot, "one3");
    await post(room.id, "@Cy hold:room3 work");
    await poll(() => sent("hold:room3").length).toBe(1);
    expect((await api("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId })).status).toBe(200);
    await poll(async () => (await groupOf(room.id)).working).toBe(false);
    const stopped = await botOf(bot.id);
    expect(stopped.busy).toBe(true);
    expect(stopped.activity).toBe("working");
    open("one3");
    await poll(async () => replies((await botOf(bot.id)).messages)).toBe(1);
    await settled(bot.id);

    await holdOneOnOne(bot, "one4");
    await post(room.id, "@Cy hold:room4 work");
    await poll(() => sent("hold:room4").length).toBe(1);
    expect((await api("POST", `/api/bots/${bot.id}/interrupt`, {})).status).toBe(200);
    await poll(async () => (await botOf(bot.id)).busy).toBe(false);
    expect((await groupOf(room.id)).busyBotId).toBe(bot.id);
    open("room4");
    await poll(async () => replies((await groupOf(room.id)).messages)).toBe(1);
    await settled(bot.id, room.id);
  }, 90_000);

  it("starts private work during a room turn and stops only private work", async () => {
    const bot = await newBot("claude", "Fay");
    const room = await newRoom("Reuse room", [bot.id]);
    await post(room.id, "@Fay hold:room8 work");
    await poll(() => sent("hold:room8").length).toBe(1);
    await holdOneOnOne(bot, "one8");
    // the private chat keeps its notes as always and gets one line more
    const { systemPrompt } = sent("hold:one8")[0]!;
    expect(systemPrompt).toContain("As soon as you learn something durable");
    expect(systemPrompt).not.toContain("leave memory edits");
    expect(systemPrompt.split("\n").filter((line) => line === GROUP_BUSY_LINE)).toHaveLength(1);
    expect(sent("hold:room8")[0]!.systemPrompt).not.toContain(GROUP_BUSY_LINE);
    expect((await api("POST", `/api/bots/${bot.id}/interrupt`, {})).status).toBe(200);
    await settled(bot.id);
    expect((await groupOf(room.id)).busyBotId).toBe(bot.id);
    open("room8");
    await poll(async () => replies((await groupOf(room.id)).messages)).toBe(1);
    await settled(bot.id, room.id);
  }, 90_000);

  it("leaves the 1:1's session, task record and memory to the 1:1", async () => {
    const bot = await newBot("claude", "Dee");
    // same name and roster, so the two rooms' prompts match; each is a fresh engine process
    const idleRoom = await newRoom("Memory room", [bot.id]);
    const laneRoom = await newRoom("Memory room", [bot.id]);
    const memory = join(home, ".orbit", "workspaces", bot.id, "MEMORY.md");
    mkdirSync(dirname(memory), { recursive: true });
    writeFileSync(memory, "- Dee prefers short answers\n");
    const servers = (marker: string) => {
      const written = JSON.parse(readFileSync(dump, "utf8"));
      expect(written.pid).toBe(sent(marker)[0]!.pid);
      return written.mcpConfig.mcpServers;
    };
    rmSync(dump, { force: true });
    await post(idleRoom.id, "@Dee idle-turn-five hello");
    await poll(async () => replies((await groupOf(idleRoom.id)).messages)).toBe(1);
    await settled(bot.id, idleRoom.id);
    expect(servers("idle-turn-five").terminal).toBeDefined();
    const idle = JSON.parse(readFileSync(dump, "utf8")).argv;
    expect(idle[idle.indexOf("--disallowedTools") + 1]).toBe("AskUserQuestion");
    await say(bot.id, "first");
    await poll(async () => replies((await botOf(bot.id)).messages)).toBe(1);
    await settled(bot.id);

    const cursors = () => JSON.parse(readFileSync(join(home, ".orbit", "bots.json"), "utf8"))
      .find((row: any) => row.id === bot.id).tasks.find((task: any) => task.threadId === bot.threadId).resumeCursors;
    const taskState = async () => (await botOf(bot.id)).tasks.find((task: any) => task.threadId === bot.threadId).taskState;
    await poll(() => Object.keys(cursors() ?? {}).length).toBeGreaterThan(0);
    await holdOneOnOne(bot, "one5");
    const before = { cursors: cursors(), taskState: await taskState() };
    rmSync(dump, { force: true });
    await post(laneRoom.id, "@Dee lane-turn-five hello again");
    await poll(async () => replies((await groupOf(laneRoom.id)).messages)).toBe(1);
    await poll(async () => (await groupOf(laneRoom.id)).working).toBe(false);
    expect((await botOf(bot.id)).busy).toBe(true);
    expect(cursors()).toEqual(before.cursors);
    expect(await taskState()).toEqual(before.taskState);
    expect(readFileSync(memory, "utf8")).toBe("- Dee prefers short answers\n");
    const lane = servers("lane-turn-five");
    const { argv } = JSON.parse(readFileSync(dump, "utf8"));
    expect(argv[argv.indexOf("--disallowedTools") + 1]).toBe("AskUserQuestion");
    expect(lane.terminal).toBeDefined();
    expect(lane.phone).toBeUndefined();
    expect(lane.agents).toBeDefined();

    const idleSystem = sent("idle-turn-five")[0]!.systemPrompt;
    const laneSystem = sent("lane-turn-five")[0]!.systemPrompt;
    expect(laneSystem).toContain(READ_ONLY);
    expect(laneSystem).toContain("- Dee prefers short answers");
    expect(idleSystem).not.toContain(READ_ONLY);
    const memoryAt = (system: string) => system.indexOf("Your private long-term memory file is");
    expect(laneSystem.slice(0, memoryAt(laneSystem))).toBe(idleSystem.slice(0, memoryAt(idleSystem)));
    open("one5");
    await settled(bot.id);
  }, 90_000);

  it("gives a hosted room's turn none of the owner's saved paths", async () => {
    const bot = await newBot("claude", "Fay");
    const built = join(home, "fay-built.md");
    writeFileSync(built, "- launch posts\n");
    const memory = join(home, ".orbit", "workspaces", bot.id, "MEMORY.md");
    mkdirSync(dirname(memory), { recursive: true });
    writeFileSync(memory, `Built list = ${built}, one line per feature.\n`);
    await say(bot.id, "first");
    await poll(async () => replies((await botOf(bot.id)).messages)).toBe(1);
    await settled(bot.id);
    const room = await newRoom("Saved paths room", [bot.id], true);
    await post(room.id, "@Fay hosted-turn-nine hello");
    await poll(async () => replies((await groupOf(room.id)).messages)).toBe(1);
    await settled(bot.id, room.id);
    const [turn] = sent("hosted-turn-nine");
    expect(turn!.text).not.toContain("[Wink memory");
    expect(turn!.text).not.toContain(built);
  }, 60_000);

  it("dispatches a busy bot's room once, and drains a second room when the lane frees", async () => {
    const bot = await newBot("claude", "Eve");
    const rooms = { x6: await newRoom("First room", [bot.id], true), y6: await newRoom("Second room", [bot.id], true) };

    await holdOneOnOne(bot, "one6");
    await Promise.all([post(rooms.x6.id, "@Eve hold:x6 first"), post(rooms.y6.id, "@Eve hold:y6 second")]);
    await poll(() => sent("hold:x6").length + sent("hold:y6").length).toBe(1);
    const [ran, waits] = sent("hold:x6").length ? (["x6", "y6"] as const) : (["y6", "x6"] as const);
    expect((await groupOf(rooms[ran].id)).waitingBotIds).toEqual([]);
    await poll(async () => (await groupOf(rooms[waits].id)).waitingBotIds).toEqual([bot.id]);

    open(ran);
    await poll(async () => replies((await groupOf(rooms[ran].id)).messages)).toBe(1);
    await poll(() => sent(`hold:${waits}`).length).toBe(1);
    expect((await botOf(bot.id)).busy).toBe(true);
    expect((await groupOf(rooms[waits].id)).waitingBotIds).toEqual([]);
    open(waits);
    await poll(async () => replies((await groupOf(rooms[waits].id)).messages)).toBe(1);
    await poll(async () => (await groupOf(rooms[waits].id)).working).toBe(false);
    open("one6");
    await settled(bot.id);
    expect(sent("hold:x6")).toHaveLength(1);
    expect(sent("hold:y6")).toHaveLength(1);
    expect(replies((await groupOf(rooms.x6.id)).messages)).toBe(1);
    expect(replies((await groupOf(rooms.y6.id)).messages)).toBe(1);
  }, 90_000);

  it("keeps Stop where a turn only waits for its bot, and Stop ends it", async () => {
    const bot = await newBot("claude", "Sketch");
    const first = await newRoom("Paint", [bot.id]);
    const next = await newRoom("Frames", [bot.id]);
    try {
      await post(first.id, "@Sketch hold:paintRoom");
      await poll(() => sent("hold:paintRoom").length).toBe(1);
      await post(next.id, "@Sketch measure the frames");
      await poll(async () => { const { working, stoppable } = await groupOf(next.id); return { working, stoppable }; }).toEqual({ working: false, stoppable: true });
      expect((await api("POST", `/api/groups/${next.id}/interrupt`, { threadId: next.threadId })).status).toBe(200);
      await poll(async () => (await groupOf(next.id)).stoppable).toBe(false);
    } finally {
      open("paintRoom");
    }
    await settled(bot.id, first.id);
    expect(sent("measure the frames")).toHaveLength(0);
  }, 60_000);

  it("reads a later pause when a go waits behind another group", async () => {
    const bot = await newBot("claude", "Draft");
    const first = await newRoom("Plans", [bot.id], true);
    const other = await newRoom("Review", [bot.id], true);
    await post(other.id, "@Draft hold:reviewDraft check the outline");
    try {
      await poll(() => sent("hold:reviewDraft")).toHaveLength(1);
      await post(first.id, "@Draft yes, go ahead with the blue draft");
      await poll(async () => (await groupOf(first.id)).waitingBotIds).toContain(bot.id);
      await post(first.id, "pause the blue draft");
      expect(sent("blue draft")).toHaveLength(0);
    } finally {
      open("reviewDraft");
    }
    await poll(() => sent("blue draft").length).toBeGreaterThan(0);
    await poll(async () => replies((await groupOf(first.id)).messages)).toBeGreaterThan(0);
    await settled(bot.id, first.id);
    for (const { text, systemPrompt } of sent("blue draft")) {
      expect(text).toMatch(/go ahead with the blue draft[\s\S]*pause the blue draft/);
      expect(text.match(/go ahead with the blue draft/g)).toHaveLength(1);
      expect(text + systemPrompt).not.toMatch(/hand_off|handed this off while busy|do the edits or new work it asked for/i);
    }
  }, 45_000);

  it("carries a later private pause to a waiting group command without leaking private text", async () => {
    const bot = await newBot("claude", "CrossGroup");
    const waiting = await newRoom("Plans", [bot.id], true);
    const running = await newRoom("Review", [bot.id], true);
    const secret = "private-pause-canary-9182";
    await post(running.id, "@CrossGroup hold:crossReview1 working");
    try {
      await poll(() => sent("hold:crossReview1")).toHaveLength(1);
      await post(waiting.id, "@CrossGroup go on with the next step queued-mango");
      await poll(async () => (await groupOf(waiting.id)).waitingBotIds).toContain(bot.id);
      await say(bot.id, `pause, do nothing until I say so ${secret}`);
      expect(sent("queued-mango")).toHaveLength(0);
    } finally {
      open("crossReview1");
    }
    await poll(() => sent("queued-mango").length).toBeGreaterThan(0);
    await poll(async () => replies((await groupOf(waiting.id)).messages)).toBeGreaterThan(0);
    await settled(bot.id, waiting.id);
    for (const { text, systemPrompt } of sent("queued-mango")) {
      expect(text).toMatch(/go on with the next step queued-mango[\s\S]*paused work in private chat/i);
      expect(text + systemPrompt).not.toContain(secret);
    }
    expect(JSON.stringify(await groupOf(waiting.id))).not.toContain(secret);
    for (const file of readdirSync(join(home, ".orbit")).filter((name) => name.startsWith("rooms"))) {
      expect(readFileSync(join(home, ".orbit", file)).includes(secret), file).toBe(false);
    }
  }, 45_000);

  it("carries a later group pause to a waiting private command", async () => {
    const bot = await newBot("claude", "CrossPrivate");
    const room = await newRoom("Trip", [bot.id], true);
    await holdOneOnOne(bot, "crossPriv1");
    try {
      const queued = await api("POST", `/api/bots/${bot.id}/messages`, { text: "go on with the next step queued-lemon", deliver: "after" });
      expect(queued.status).toBe(202);
      expect(queued.body.queued).toBe(true);
      await post(room.id, "@CrossPrivate pause, do nothing until I say so");
      await poll(() => sent("queued-lemon")).toHaveLength(0);
    } finally {
      open("crossPriv1");
    }
    await poll(() => sent("queued-lemon").length).toBeGreaterThan(0);
    await settled(bot.id, room.id);
    expect(sent("queued-lemon")[0]!.text).toMatch(/go on with the next step queued-lemon[\s\S]*paused work in "Trip"/i);
  }, 45_000);

  it("steers a later cross-chat pause into a live turn after a steered go, both ways", async () => {
    const bot = await newBot("claude", "CrossLive");
    const room = await newRoom("TripLive", [bot.id], true);
    const secret = "live-private-canary-4410";
    const allPrompts = () => existsSync(prompts)
      ? readFileSync(prompts, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { pid: number; text: string })
      : [];

    await post(room.id, "@CrossLive hold:crossLiveRoom wait");
    try {
      await poll(() => sent("hold:crossLiveRoom")).toHaveLength(1);
      const roomPid = sent("hold:crossLiveRoom")[0]!.pid;
      await post(room.id, "@CrossLive go on with the next step live-mango");
      await poll(() => sent("live-mango")).toHaveLength(1);
      await say(bot.id, `pause, do nothing until I say so ${secret}`);
      await poll(() => allPrompts().filter((entry) => entry.pid === roomPid && /paused work in private chat/i.test(entry.text)).length).toBe(1);
      const roomLog = allPrompts().filter((entry) => entry.pid === roomPid).map((entry) => entry.text);
      expect(roomLog.findIndex((text) => text.includes("live-mango"))).toBeLessThan(roomLog.findIndex((text) => /paused work in private chat/i.test(text)));
      expect(roomLog.join("\n")).not.toContain(secret);
    } finally {
      open("crossLiveRoom");
    }
    await settled(bot.id, room.id);
    for (const file of readdirSync(join(home, ".orbit")).filter((name) => name.startsWith("rooms"))) {
      expect(readFileSync(join(home, ".orbit", file)).includes(secret), file).toBe(false);
    }

    await holdOneOnOne(bot, "crossLivePriv");
    try {
      const privPid = sent("hold:crossLivePriv")[0]!.pid;
      await say(bot.id, "go on with the next step live-lemon");
      await poll(() => sent("live-lemon")).toHaveLength(1);
      await post(room.id, "@CrossLive pause, do nothing until I say so");
      await poll(() => allPrompts().filter((entry) => entry.pid === privPid && /paused work in "TripLive"/i.test(entry.text)).length).toBe(1);
      const privLog = allPrompts().filter((entry) => entry.pid === privPid).map((entry) => entry.text);
      expect(privLog.findIndex((text) => text.includes("live-lemon"))).toBeLessThan(privLog.findIndex((text) => /paused work in "TripLive"/i.test(text)));
    } finally {
      open("crossLivePriv");
    }
    await settled(bot.id, room.id);
  }, 60_000);

  it("carries a task-state pause_automatic_wakes call across chats without a pause keyword", async () => {
    const bot = await newBot("claude", "CrossState");
    const waiting = await newRoom("PlansState", [bot.id], true);
    const running = await newRoom("ReviewState", [bot.id], true);
    rmSync(dump, { force: true });
    await say(bot.id, "ready");
    await poll(() => existsSync(dump)).toBe(true);
    await settled(bot.id);
    const token = JSON.parse(readFileSync(dump, "utf8")).mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
    await post(running.id, "@CrossState hold:crossStateRun working");
    try {
      await poll(() => sent("hold:crossStateRun")).toHaveLength(1);
      await post(waiting.id, "@CrossState go on with the next step state-mango");
      await poll(async () => (await groupOf(waiting.id)).waitingBotIds).toContain(bot.id);
      await say(bot.id, "take a breather on everything");
      await poll(async () => replies((await botOf(bot.id)).messages)).toBe(2);
      await settled(bot.id);
      const updated = await fetch(`${BASE}/api/internal/task-state`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, pause_automatic_wakes: true }),
      });
      expect(updated.status).toBe(200);
    } finally {
      open("crossStateRun");
    }
    await poll(() => sent("state-mango").length).toBeGreaterThan(0);
    await settled(bot.id, waiting.id);
    expect(sent("state-mango")[0]!.text).toMatch(/go on with the next step state-mango[\s\S]*paused work in private chat/i);
  }, 45_000);

  it("keeps unrelated private text out of a waiting hosted group prompt and storage", async () => {
    const bot = await newBot("claude", "CrossPrivacy");
    const waiting = await newRoom("HostedQuiet", [bot.id], true);
    const running = await newRoom("HostedBusy", [bot.id], true);
    const secret = "unrelated-private-secret-7731";
    await post(running.id, "@CrossPrivacy hold:crossPrivRun working");
    try {
      await poll(() => sent("hold:crossPrivRun")).toHaveLength(1);
      await post(waiting.id, "@CrossPrivacy go on with the next step quiet-mango");
      await poll(async () => (await groupOf(waiting.id)).waitingBotIds).toContain(bot.id);
      await say(bot.id, `private note: ${secret}`);
      await poll(async () => replies((await botOf(bot.id)).messages)).toBe(1);
    } finally {
      open("crossPrivRun");
    }
    await poll(() => sent("quiet-mango").length).toBeGreaterThan(0);
    await settled(bot.id, waiting.id);
    for (const { text, systemPrompt } of sent("quiet-mango")) {
      expect(text + systemPrompt).not.toContain(secret);
      expect(text + systemPrompt).not.toMatch(/paused work in private chat/i);
    }
    expect(JSON.stringify(await groupOf(waiting.id))).not.toContain(secret);
    for (const file of readdirSync(join(home, ".orbit")).filter((name) => name.startsWith("rooms"))) {
      expect(readFileSync(join(home, ".orbit", file)).includes(secret), file).toBe(false);
    }
  }, 45_000);

  it("keeps a two-bot ping-pong going for 60 turns, until one tags nobody, when both 1:1s are busy", async () => {
    const ace = await newBot("toBee", "Ace");
    const bee = await newBot("toAce", "Bee");
    const room = await newRoom("Chain room", [ace.id, bee.id]);
    await holdOneOnOne(ace, "a7");
    await holdOneOnOne(bee, "b7");

    writeFileSync(join(home, "tags"), "59");
    await post(room.id, "@Ace start the chain");
    await poll(async () => replies((await groupOf(room.id)).messages), 120_000).toBe(60);
    await poll(async () => (await groupOf(room.id)).working).toBe(false);
    rmSync(join(home, "tags"));
    open("a7");
    open("b7");
    await settled(ace.id);
    await settled(bee.id, room.id);
    const lines = (await groupOf(room.id)).messages.filter((message: any) => message.role === "bot" && message.kind === "text");
    expect(lines.map((message: any) => message.text)).toEqual([...Array.from({ length: 59 }, (_, turn) => (turn % 2 ? "@Ace back to you" : "@Bee over to you") + " step " + (59 - turn)), "Ace back to you step 0"]);
  }, 150_000);

  it("holds two tagged short answers open together, seats them on their question, and tells the next normal turn what was said", async () => {
    const east = await newBot("train", "East");
    const west = await newBot("bus", "West");
    const room = await newRoom("Travel", [east.id, west.id]);
    await post(room.id, "@East @West hold:travel Train or Bus?");
    try {
      await poll(() => sent("hold:travel").length).toBe(2);
      expect(sent("hold:travel").every(prompt => prompt.text.includes("[Newest lines in the group]"))).toBe(true);
      expect((await groupOf(room.id)).councils).toEqual([expect.objectContaining({ seats: { [east.id]: "asked", [west.id]: "asked" } })]);
    } finally {
      open("travel");
    }
    await poll(async () => (await groupOf(room.id)).working).toBe(false);
    const { messages } = await groupOf(room.id);
    expect(replies(messages)).toBe(2);
    const question = messages.find((row: any) => row.council);
    expect(question.council.seats.map((seat: any) => seat.botId)).toEqual([east.id, west.id]);
    expect(messages.filter((row: any) => row.vote).map((row: any) => [row.turnLineId, row.from.botId, row.vote.decision, row.vote.reason])).toEqual(expect.arrayContaining([
      [question.id, east.id, "Train", "It arrives early."], [question.id, west.id, "Bus", "It costs less."],
    ]));
    await post(room.id, "@East why that one? travel-why");
    await poll(() => sent("travel-why").length).toBe(1);
    expect(sent("travel-why")[0]!.text).toMatch(/It arrives early\.[\s\S]*why that one\?/);
    await settled(east.id, room.id);
  }, 45_000);

  it("is free again when a look-up ended before a short answer did", async () => {
    const slow = await newBot("train", "Rail");
    const looks = await newBot("looksUp", "Lea");
    const room = await newRoom("Look-ups", [slow.id, looks.id]);
    await post(room.id, "@Rail @Lea hold:rail Train or Bus?");
    try {
      await poll(async () => replies((await groupOf(room.id)).messages)).toBe(1);
      // a short answer never takes the busy sign, so the group cannot get stuck on it
      await poll(async () => (({ busyBotId, working, councils }) => [busyBotId ?? null, working, councils[0]?.seats[slow.id]])(await groupOf(room.id))).toEqual([null, true, "asked"]);
    } finally {
      open("rail");
    }
    await poll(async () => replies((await groupOf(room.id)).messages)).toBe(2);
    await poll(async () => (await groupOf(room.id)).working).toBe(false);
  }, 45_000);

  it("gives a question with a file to the normal turns, since a short answer cannot open it", async () => {
    const east = await newBot("train", "Mira");
    const west = await newBot("bus", "Nils");
    const room = await newRoom("Files", [east.id, west.id]);
    await post(room.id, `@Mira @Nils Is this plan good? <attached-file path="${join(home, "plan.txt").replaceAll("\\", "/")}" name="plan.txt" size="4" /> file-ask`);
    await poll(() => sent("file-ask").length).toBe(2);
    await poll(async () => (await groupOf(room.id)).working).toBe(false);
    expect(sent("file-ask").some((prompt) => prompt.text.includes("[Newest lines in the group]"))).toBe(false);
    expect(replies((await groupOf(room.id)).messages)).toBe(2);
  }, 45_000);

  it("keeps each bot's retries on its own line when two try again at once", async () => {
    const twice = await newBot("failsTwice", "Flo");
    const once = await newBot("failsOnce", "Gus");
    const room = await newRoom("Retries", [twice.id, once.id]);
    await post(room.id, "@Flo @Gus is the build green?");
    await poll(async () => replies((await groupOf(room.id)).messages), 40_000).toBe(2);
    const retries = (await groupOf(room.id)).messages.filter((row: any) => row.tool?.name.startsWith("retrying"));
    expect(retries.map((row: any) => [row.from.name, row.tool.name.match(/attempt \d/)[0]].join()).sort()).toEqual(["Flo,attempt 3", "Gus,attempt 2"]);
  }, 60_000);

  it("runs a chain of three bots from one message, the lead answering again each round", async () => {
    const lead = await newBot("toAstra", "Lead");
    const astra = await newBot("toCarbon", "Astra");
    const carbon = await newBot("toLead", "Carbon");
    const room = await newRoom("Forum room", [lead.id, astra.id, carbon.id]);

    writeFileSync(join(home, "tags"), "59");
    await post(room.id, "@Lead go");
    await poll(async () => replies((await groupOf(room.id)).messages), 120_000).toBe(60);
    await poll(async () => (await groupOf(room.id)).working).toBe(false);
    rmSync(join(home, "tags"));
    const lines = (await groupOf(room.id)).messages.filter((message: any) => message.role === "bot" && message.kind === "text");
    expect(lines.map((message: any) => message.text)).toEqual([...Array.from({ length: 59 }, (_, turn) => ["@Astra your turn", "@Carbon your turn", "@Lead back to you"][turn % 3] + " step " + (59 - turn)), "Lead back to you step 0"]);
  }, 150_000);

  it("keeps a private approval open while the room answers", async () => {
    const bot = await newBot("approve", "Review", "gpt-fake-default");
    await api("PATCH", "/api/bots/" + bot.id, { autoApprove: false, autoReview: "off" });
    const room = await newRoom("Review", [bot.id]);
    const pending = async () => (await botOf(bot.id)).messages.find((m: any) => m.card?.requestId)?.card;
    await say(bot.id, "review this edit");
    await poll(pending).toBeTruthy();
    const { requestId } = await pending();
    await post(room.id, "@Review check the dates");
    await poll(async () => replies((await groupOf(room.id)).messages)).toBeGreaterThan(0);
    expect((await pending())?.requestId).toBe(requestId);
    expect((await groupOf(room.id)).messages.some((m: any) => m.card?.requestId)).toBe(false);
    expect((await api("POST", "/api/bots/" + bot.id + "/respond", { requestId, behavior: "deny" })).body.outcome).toBe("rejected");
    await settled(bot.id, room.id);
  }, 45_000);

  it("passes the person's go to a tagged bot with the same tools free and busy", async () => {
    const lead = await newBot("toBee", "Lead");
    const bee = await newBot("claude", "Bee");
    const access = async (stage: string) => {
      const room = await newRoom("Relay", [lead.id, bee.id], true);
      await post(room.id, "@Lead yes, go ahead " + stage);
      await poll(async () => replies((await groupOf(room.id)).messages)).toBe(2);
      const { argv, mcpConfig } = JSON.parse(readFileSync(dump, "utf8"));
      return { servers: Object.keys(mcpConfig.mcpServers).sort(), denied: argv[argv.indexOf("--disallowedTools") + 1], mode: argv[argv.indexOf("--permission-mode") + 1] };
    };
    const free = await access("free");
    expect(free.servers).toContain("terminal");
    expect(free.denied).toBe("AskUserQuestion");
    await holdOneOnOne(bee, "relay");
    try {
      expect(await access("busy")).toEqual(free);
      expect((await botOf(bee.id)).busy).toBe(true);
    } finally {
      open("relay");
    }
  }, 45_000);

  it("keeps the private question open through a room answer", async () => {
    const bot = await newBot("question", "Layouts", "gpt-fake-default");
    const room = await newRoom("Layouts", [bot.id]);
    const question = async () => (await botOf(bot.id)).messages.find((m: any) => m.card?.subtitle === "Which layout?")?.card;
    await say(bot.id, "choose a layout");
    await poll(async () => (await question())?.requestId).toBeTruthy();
    const { requestId } = await question();
    await post(room.id, "@Layouts confirm the deadline");
    await poll(async () => replies((await groupOf(room.id)).messages), 7000).toBeGreaterThan(0);
    expect((await question())?.requestId).toBe(requestId);
    expect((await groupOf(room.id)).messages.some((m: any) => m.card?.requestId === requestId)).toBe(false);
    expect((await api("POST", `/api/bots/${bot.id}/respond`, { requestId, behavior: "answer", message: "Columns" })).body.outcome).toBe("answered");
    await settled(bot.id, room.id);
  }, 40_000);

  it("leaves private work running through a room usage limit", async () => {
    const bot = await newBot("limited", "Quota", "gpt-fake-default");
    const room = await newRoom("Quota", [bot.id]);
    const plan = join(home, "plan.json");
    const turns = () => existsSync(plan + ".turns") ? readFileSync(plan + ".turns", "utf8") : "";
    try {
      await say(bot.id, "private plan");
      await poll(turns).toContain("private plan");
      writeFileSync(plan, JSON.stringify({ primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 } }));
      await post(room.id, "@Quota room plan");
      await poll(turns, 7000).toContain("room plan");
      await poll(async () => (await groupOf(room.id)).working).toBe(false);
      expect((await botOf(bot.id)).busy).toBe(true);
      expect(JSON.stringify((await botOf(bot.id)).messages)).not.toContain("Plan spent");
    } finally {
      await api("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId });
      await api("POST", `/api/bots/${bot.id}/interrupt`, {});
    }
  }, 40_000);

  for (const [engine, model] of [["codex", "gpt-fake-default"], ["grok", "grok-4.6"], ["gemini", "gemini-3-pro"], ["muse", "muse-spark-1.3"]] as const) {
    it.each(["room", "private"])(`${engine} receives both prompts with %s first`, async first => {
      const name = `Tester${engine}${first}`;
      const bot = await newBot(engine, name, model);
      const room = await newRoom("Both", [bot.id]);
      const log = join(home, "turns.log");
      const turns = (side: string) => existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(line => line.includes(`${side}-${name}`)).length : 0;
      try {
        for (const side of [first, first === "room" ? "private" : "room"]) {
          if (side === "room") await post(room.id, `@${name} room-${name}`);
          else await say(bot.id, `private-${name}`);
          await poll(() => turns(side), 6500).toBe(1);
        }
        expect((await botOf(bot.id)).busy).toBe(true);
        expect((await groupOf(room.id)).busyBotId).toBe(bot.id);
      } finally {
        await api("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId });
        await api("POST", `/api/bots/${bot.id}/interrupt`, {});
        await settled(bot.id, room.id);
      }
    }, 40_000);
  }

  it("restores both helpers and wakes only the launching chat once per report", async () => {
    const bot = await newBot("helpers", "Maker");
    const room = await newRoom("Helpers", [bot.id]);
    const launches = (chat: any) => chat.messages.filter((m: any) => m.kind === "launch");
    const status = async (panes: any) => Promise.all([botOf(bot.id), groupOf(room.id)].map(async current => {
      const chat = await current;
      const chip = rosterChip(workerRuns(chat.messages), panes.threads[chat.threadId]);
      return listedRuns(chip.runs, chip.livePanes, chip.paneLabels).map(({ state }) => state);
    }));
    const counts = async () => (await api("GET", "/api/terminal/pane-counts")).body;
    try {
      await holdOneOnOne(bot, "helper-private");
      await post(room.id, "@Maker hold:helper-room");
      for (const name of ["helper-private", "helper-room"]) {
        const path = join(holds, name + ".result");
        await poll(() => existsSync(path)).toBe(true);
        expect(readFileSync(path, "utf8")).toContain("Opened pane");
      }
      await poll(async () => launches(await botOf(bot.id))).toHaveLength(1);
      await poll(async () => launches(await groupOf(room.id))).toHaveLength(1);
      expect((await botOf(bot.id)).busy).toBe(true);
      expect((await groupOf(room.id)).busyBotId).toBe(bot.id);
      const before = await counts();
      expect(await status(before)).toEqual([["working"], ["working"]]);
      const stopped = new Promise(resolve => child.once("exit", resolve));
      child.kill("SIGKILL");
      await stopped;
      open("helper-private");
      open("helper-room");
      await terminal.restart(bot.id);
      await boot();
      await settled(bot.id, room.id);
      const after = await counts();
      expect(after).toEqual(before);
      expect(await status(after)).toEqual([["working"], ["working"]]);
      expect(after.threads[room.threadId]).toEqual([{ sessionId: expect.any(String), label: "helper-room", botId: bot.id, script: false }]);
      expect(after.threads[bot.threadId]).toEqual([{ sessionId: expect.any(String), label: "helper-private", script: false }]);
      for (const chat of [await botOf(bot.id), await groupOf(room.id)]) keepOrder(chat.threadId, chat.messages.find((m: any) => m.role === "user").id);
      await terminal.report(after.threads[room.threadId][0].sessionId, "DONE helper-room branch=x sha=y dirty=no\nroom-proof");
      await poll(() => sent("room-proof")).toHaveLength(1);
      await settled(bot.id, room.id);
      expect(replies((await botOf(bot.id)).messages)).toBe(0);
      expect(await status(after)).toEqual([["working"], ["done"]]);
      await terminal.report(after.threads[bot.threadId][0].sessionId, "DONE helper-private branch=x sha=y dirty=no\nprivate-proof");
      await poll(() => sent("private-proof")).toHaveLength(1);
      await settled(bot.id, room.id);
      expect(sent("room-proof")[0]!.text).not.toContain("main order of");
      expect(sent("private-proof")[0]!.text).toContain("main order of");
      expect(await status(after)).toEqual([["done"], ["done"]]);
      for (const [chat, marker] of [[await botOf(bot.id), "private-proof"], [await groupOf(room.id), "room-proof"]]) {
        const reports = chat.messages.filter((m: any) => m.kind === "note" && m.text?.includes("-proof"));
        expect(reports.map((m: any) => m.text)).toEqual([expect.stringContaining(marker)]);
        expect(replies(chat.messages)).toBe(1);
        expect(sent(marker)).toHaveLength(1);
      }
    } finally {
      open("helper-private");
      open("helper-room");
    }
  }, 90_000);

  it("reopens both chats after a crash with the original messages in place", async () => {
    const bot = await newBot("claude", "Restart");
    const room = await newRoom("Recovery", [bot.id]);
    await post(room.id, "@Restart hold:beforeCrash room work");
    await poll(() => sent("hold:beforeCrash").length).toBe(1);
    await say(bot.id, "hold:otherCrash private work");
    await poll(() => sent("hold:otherCrash").length, 7000).toBe(1);
    const stopped = new Promise(resolve => child.once("exit", resolve));
    child.kill("SIGKILL");
    await stopped;
    open("beforeCrash");
    open("otherCrash");
    await boot();
    await settled(bot.id, room.id);
    const asks = (messages: any[]) => messages.filter(m => m.role === "user" && m.kind === "text").map(m => m.text);
    expect(asks((await botOf(bot.id)).messages)).toEqual(["hold:otherCrash private work"]);
    expect(asks((await groupOf(room.id)).messages)).toEqual(["@Restart hold:beforeCrash room work"]);
    await say(bot.id, "new private work");
    await post(room.id, "@Restart new room work");
    await poll(async () => replies((await botOf(bot.id)).messages)).toBe(1);
    await poll(async () => replies((await groupOf(room.id)).messages)).toBe(1);
    await settled(bot.id, room.id);
  }, 75_000);
});
