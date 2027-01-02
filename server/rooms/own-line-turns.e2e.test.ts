// Two bots of one group at work at once: whose line, order, question and run each thing belongs to. Each held
// turn names hold:<name> as its last marker and answers once the test writes that file.
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { JsonObject } from "../schema.ts";
import { waitForExit } from "../testing/cleanup.ts";
import { spawnHarness as spawn, harnessFetch as fetch, stopHarness } from "../testing/harness-auth.ts";
import { createFixtureHome, removeTestData } from "../testing/test-home.ts";

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = join(SERVER_DIR, "..");
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const PORT = 38800 + Math.floor(Math.random() * 6_000);
const BASE = `http://127.0.0.1:${PORT}`;

let child: ChildProcess;
let home: string;
let holds: string;
let prompts: string;
let ending: string;
let stderr = "";
let terminal: { access: { url: string; token: string }; report(id: string, text: string): Promise<void>; close(): Promise<void> };

const api = async (method: string, path: string, body?: JsonObject): Promise<{ status: number; body: any }> => {
  const res = await fetch(BASE + path, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
};
const groupOf = async (id: string) => (await api("GET", "/api/bots?messages=100")).body.groups.find((group: any) => group.id === id);
const said = async (groupId: string, botId: string) => (await groupOf(groupId)).messages
  .filter((row: any) => row.role === "bot" && row.kind === "text" && row.from?.botId === botId).map((row: { text: string }) => row.text);
const working = async (groupId: string) => {
  const group = await groupOf(groupId);
  return [...new Set([...(group.replying ?? []).map((run: any) => run.id), ...(group.busyBotId ? [group.busyBotId] : [])])].sort();
};
const open = (name: string) => writeFileSync(join(holds, name), "");
// a prompt carries the group's earlier lines too: the last marker is the turn's own
const turns = (name: string): Array<{ pid: number; systemPrompt: string; text: string }> => existsSync(prompts)
  ? readFileSync(prompts, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((line) => [...line.text.matchAll(/\bhold:([\w-]+)/g)].at(-1)?.[1] === name)
  : [];
const poll = (fn: Parameters<typeof expect.poll>[0], timeout = 15_000) => expect.poll(fn, { timeout, interval: 50 });
const newBot = async (instanceId: string, name: string, model = "claude-fake"): Promise<string> => {
  const bot = (await api("POST", "/api/bots")).body.bot;
  expect((await api("PATCH", "/api/bots/" + bot.id, { name, modelSelection: { instanceId, model } })).status).toBe(200);
  return bot.id;
};
const newRoom = async (name: string, memberIds: string[], hosted = false): Promise<{ id: string; threadId: string }> => {
  const created = await api("POST", "/api/groups", {
    name, memberIds, ...(hosted ? { hosted } : { setup: { bulletin: "", defaultResponder: { kind: "member", botId: memberIds[0] } } }),
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body.group;
};
const post = async (groupId: string, text: string) => expect((await api("POST", "/api/groups/" + groupId + "/messages", { text })).status).toBe(202);
const hold = async (groupId: string, name: string, bot: string, words = "work on the video") => {
  await post(groupId, "@" + bot + " hold:" + name + " " + words);
  await poll(() => turns(name).length).toBe(1);
};
const servers = (name: string) => {
  const { argv } = JSON.parse(readFileSync(join(holds, name + ".argv"), "utf8"));
  return JSON.parse(readFileSync(argv[argv.indexOf("--mcp-config") + 1], "utf8")).mcpServers;
};
const idle = (groupId: string) => poll(async () => (await groupOf(groupId)).working, 30_000).toBe(false);

async function boot() {
  child = spawn(process.execPath, [join(home, "start.mjs")], {
    cwd: ROOT,
    env: {
      ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"].flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : []))),
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, "AppData", "Roaming"),
      LOCALAPPDATA: join(home, "AppData", "Local"),
      OMB_PORT: String(PORT),
      OMB_USER_DATA: join(home, "user-data"),
      OMB_TERMINAL_URL: terminal.access.url,
      OMB_TERMINAL_TOKEN: terminal.access.token,
    },
  });
  child.stderr!.on("data", (chunk) => (stderr += chunk));
  await vi.waitFor(async () => {
    if (child.exitCode !== null) throw new Error("server exited " + child.exitCode + ". stderr:\n" + stderr);
    expect((await fetch(BASE + "/api/health").catch(() => null))?.ok).toBe(true);
  }, { timeout: 30_000, interval: 50 });
}

beforeAll(async () => {
  home = createFixtureHome("omb-own-line-");
  const fixtureHost = "../testing/chat-terminal.mjs";
  terminal = await (await import(fixtureHost)).chatTerminal(home, BASE);
  holds = join(home, "holds");
  prompts = join(home, "prompts.ndjson");
  ending = join(home, "ending");
  mkdirSync(holds, { recursive: true });
  mkdirSync(join(holds, "slow"), { recursive: true });
  mkdirSync(join(home, ".orbit"), { recursive: true });
  writeFileSync(join(home, "start.mjs"), 'process.on("message", (m) => { if (m === "shutdown") process.emit("SIGTERM"); });\nawait import('
    + JSON.stringify(pathToFileURL(join(SERVER_DIR, "index.ts")).href) + ");\n");
  const fixture = (name: string, text: string) => {
    const path = join(home, name + ".json");
    writeFileSync(path, JSON.stringify([
      { type: "assistant", message: { id: "msg-" + name, content: [{ type: "text", text }] } },
      { type: "result", subtype: "success", is_error: false, result: text, total_cost_usd: 0 },
    ]));
    return path;
  };
  const claude = (environment: Record<string, string> = {}) => ({
    driver: "claudeAgent",
    environment: { FAKE_CLAUDE_HOLD_DIR: holds, FAKE_CLAUDE_PROMPT_LOG: prompts, ...environment },
    config: { cli: '"' + process.execPath + '" "' + FAKE_CLAUDE + '"', permissionMode: "bypassPermissions" },
  });
  // its last words, then a Stop hook sends it back
  const step = (event: object) => ({ type: "stream_event", event });
  const words = (text: string, id: string) => [
    step({ type: "message_start" }), step({ type: "content_block_delta", delta: { type: "text_delta", text } }), { type: "assistant", message: { id, content: [{ type: "text", text }] } },
    step({ type: "content_block_stop" }), step({ type: "message_delta", delta: { stop_reason: "end_turn" } }), step({ type: "message_stop" }),
  ];
  writeFileSync(join(home, "rechecks.json"), JSON.stringify([...words("Try daisies.", "m1"), { wait: 4_000 }, ...words("Correction: tulips.", "m2"), { type: "result", is_error: false, stop_reason: "end_turn", total_cost_usd: 0 }]));
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances: {
    claude: claude(),
    helpers: claude({ FAKE_CLAUDE_HELPERS: holds }),
    broken: claude({ FAKE_CLAUDE_MODE: "exit-early" }),
    back: claude({ FAKE_CLAUDE_TAGS: join(home, "tags"), FAKE_CLAUDE_REPLY_FIXTURE: fixture("back", "@Aster the amount is set{{step}} hold:back-aster") }),
    final: claude({ FAKE_CLAUDE_TAGS: join(home, "tags"), FAKE_CLAUDE_REPLY_FIXTURE: fixture("final", "@Birch replace the draft amount with 43 on the invoice{{step}} hold:final-birch") }),
    slow: claude({ FAKE_CLAUDE_HOLD_DIR: join(holds, "slow") }),
    alarm: claude({ FAKE_CLAUDE_REPLY_FIXTURE: fixture("alarm", "Fixture alarm report") }),
    rechecks: claude({ FAKE_CLAUDE_HOLD_DIR: "", FAKE_CLAUDE_REPLY_FIXTURE: join(home, "rechecks.json") }),
    ending: {
      driver: "codex", environment: { FAKE_CODEX_MODE: "bench-quiet", FAKE_CODEX_TOOL_GATE: ending, FAKE_CODEX_TURN_LOG: ending + ".turns", FAKE_CODEX_STEERS: '[["reject"]]' },
      config: { cli: '"' + process.execPath + '" "' + join(SERVER_DIR, "testing", "fake-codex-app-server.ts") + '"', fullAuto: true },
    },
    approve: {
      driver: "codex", environment: { FAKE_TURN_LOG: join(home, "turns.log"), FAKE_CODEX_MODE: "bench-quiet", FAKE_CODEX_APPROVAL: "review this edit" },
      config: { cli: '"' + process.execPath + '" "' + join(SERVER_DIR, "testing", "fake-codex-app-server.ts") + '"', fullAuto: true },
    },
  } }));
  await boot();
}, 60_000);

afterAll(async () => {
  await stopHarness(child);
  await terminal?.close();
  removeTestData(home);
});

/** True once the turn runs while the other bot still works, false when it only waits. */
const startedBeside = (marker: string) => vi.waitFor(() => {
  if (!turns(marker).length) throw new Error("still queued");
  return true;
}, { interval: 50, timeout: 2_500 }).catch(() => false);
/** The person's line each answer of this bot belongs to, in the order they were given. */
const linked = async (groupId: string, botId: string) => {
  const { messages } = await groupOf(groupId);
  return messages.filter((row: any) => row.from?.botId === botId && row.kind === "text" && row.role === "bot")
    .map((row: any) => messages.find((line: any) => line.role === "user" && line.id === row.turnLineId)?.text ?? "(none)");
};

describe("two bots of one group at work at once", () => {
  it.each([["alarm", { wake: true }], ["webhook", { webhook: true }]])("settles the run of a group's %s with its own output even when it answered beside a longer job", async (kind, extra) => {
    const [a,b] = [await newBot("claude", "Aster"), await newBot("alarm", "Birch")];
    const room = await newRoom("Runs " + kind, [a,b]);
    await stopHarness(child);
    const now = Date.now(), at = now + 1_800_000;
    const id = kind + "-birch", long = kind + "-a", side = kind + "-b";
    const routine = { id, name: id, prompt: "check the render hold:" + side, botId: b, runOn: "maus", enabled: true,
      schedule: { type: "once", at }, durationMinutes: 30, sourceThreadId: room.threadId, ...extra, nextRunAt: at, createdAt: now, updatedAt: now };
    writeFileSync(join(home, ".orbit", "routines.json"), JSON.stringify({ version: 1, routines: [routine], runs: [] }));
    await boot();
    open(side);
    const run = async () => (await api("GET","/api/routines")).body.runs.find((item: any) => item.routineId === id);
    try {
      await hold(room.id, long, "Aster");
      const response = await api("POST","/api/routines/" + id + "/run", {});
      expect(response.status).toBeLessThan(300);
      if (await startedBeside(side)) await poll(() => said(room.id,b)).toEqual(["Fixture alarm report"]);
    } finally {
      open(long);
    }
    await poll(() => said(room.id,b)).toEqual(["Fixture alarm report"]);
    await idle(room.id);
    const after = await run();
    expect({ status: after.status, output: after.output }).toEqual({ status: "completed", output: "Fixture alarm report" });
  }, 50_000);

  it("cancels only the alarm that runs beside another bot of the group", async () => {
    const [a, b] = [await newBot("claude", "Aster"), await newBot("alarm", "Birch")];
    const room = await newRoom("Cancelled alarm", [a, b]);
    await stopHarness(child);
    const now = Date.now(), at = now + 1_800_000, id = "cancel-birch";
    writeFileSync(join(home, ".orbit", "routines.json"), JSON.stringify({ version: 1, runs: [], routines: [{ id, name: id, prompt: "prepare the report hold:cancel-b", botId: b, runOn: "maus", enabled: true,
      schedule: { type: "once", at }, durationMinutes: 30, sourceThreadId: room.threadId, wake: true, nextRunAt: at, createdAt: now, updatedAt: now }] }));
    await boot();
    const run = async () => (await api("GET", "/api/routines")).body.runs.find((item: any) => item.routineId === id);
    try {
      await hold(room.id, "cancel-a", "Aster");
      expect((await api("POST", "/api/routines/" + id + "/run", {})).status).toBeLessThan(300);
      expect(await startedBeside("cancel-b")).toBe(true);
      expect((await api("POST", "/api/routine-runs/" + (await run()).id + "/cancel", {})).status).toBe(200);
      await poll(() => working(room.id)).toEqual([a]);
      open("cancel-b");
    } finally {
      open("cancel-b");
      open("cancel-a");
    }
    await poll(() => said(room.id, a)).toHaveLength(1);
    await idle(room.id);
    expect([(await run()).status, await said(room.id, b)]).toEqual(["cancelled", []]);
  }, 50_000);

  it("delivers a new instruction in a final tag after the early progress handoff was answered", async () => {
    const [a,b] = [await newBot("final", "Aster"), await newBot("claude", "Birch")];
    const room = await newRoom("Invoice", [a,b]);
    open("early-birch");
    open("final-birch");
    try {
      await hold(room.id, "invoice-a", "Aster", "coordinate the invoice");
      await poll(() => existsSync(join(holds, "invoice-a.argv"))).toBe(true);
      // Only the synthetic CLI's own local test helper, same as the progress test in own-line.e2e.test.ts.
      const progress = await fetch(BASE + "/api/internal/post-to-group", {
        method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + servers("invoice-a").agents.env.OMB_COMMS_TOKEN },
        body: JSON.stringify({ group: "Invoice", text: "@Birch check the draft amount of 24 hold:early-birch" }),
      });
      expect(progress.status).toBe(200);
      if (await startedBeside("early-birch")) {
        await poll(() => said(room.id,b)).toHaveLength(1);
        await poll(() => working(room.id)).toEqual([a]);
      }
    } finally {
      open("invoice-a");
    }
    await idle(room.id);
    expect((await said(room.id,a)).at(-1)).toContain("@Birch replace the draft amount with 43");
    expect(turns("final-birch").map(turn => turn.text)).toEqual([expect.stringContaining("replace the draft amount with 43")]);
  }, 40_000);

  it("removing the video editor leaves the other bot's contact question actionable", async () => {
    const [a,b,c] = [await newBot("claude","Aster"), await newBot("claude","Birch"), await newBot("claude","Clover")];
    expect((await api("PATCH","/api/bots/" + b, { approvePeerComms: true })).status).toBe(200);
    const room = await newRoom("Review", [a,b]);
    const removeA = async () => expect((await api("PATCH","/api/groups/" + room.id, { memberIds: [b] })).status).toBe(200);
    const cards = async () => (await groupOf(room.id)).messages.filter((m: any) => m.card?.tool === "ask_bot");
    let pending: Promise<Response> | undefined;
    try {
      await hold(room.id,"editor","Aster");
      await post(room.id,"@Birch hold:checker check the captions with Clover");
      const beside = await startedBeside("checker");
      if (!beside) await removeA();
      await poll(() => existsSync(join(holds,"checker.argv"))).toBe(true);
      pending = fetch(BASE + "/api/internal/ask-bot", {
        method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + servers("checker").agents.env.OMB_COMMS_TOKEN },
        body: JSON.stringify({ toBotId: c, message: "review these captions" }),
      });
      await poll(cards, 3500).toHaveLength(1);
      expect((await cards())[0].card.answered).toBeUndefined();
      if (beside) await removeA();
      await poll(() => working(room.id)).toEqual([b]);
      const [after] = await cards();
      expect({ dismissed: !!after.card.dismissed, answer: after.card.answered }).toEqual({ dismissed: false, answer: undefined });
    } finally {
      const [card] = await cards();
      if (card) await api("POST", "/api/threads/" + room.threadId + "/respond", { requestId: card.card.requestId, behavior: "deny" });
      open("editor");
      open("checker");
      await api("POST", "/api/groups/" + room.id + "/interrupt", {});
      await pending?.catch(() => {});
    }
  }, 40_000);

  it("a bot whose last words were not its last is at work, and a teammate that asks it the group's question gets the corrected answer", async () => {
    const [a, b] = [await newBot("rechecks", "Aster"), await newBot("claude", "Birch")];
    const room = await newRoom("Garden", [a, b]);
    const question = "What grows in the garden? hold:garden";
    await post(room.id, "@Aster @Birch " + question);
    await poll(() => existsSync(join(holds, "garden.argv"))).toBe(true);
    await poll(() => said(room.id, a)).toEqual(["Try daisies."]);
    expect.soft((await groupOf(room.id)).messages.find((row: any) => row.text === "Try daisies.").turnEnd).toBeUndefined();
    const res = await fetch(BASE + "/api/internal/ask-bot", {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + servers("garden").agents.env.OMB_COMMS_TOKEN },
      body: JSON.stringify({ toBotId: a, message: question }),
    });
    expect(await res.json()).toMatchObject({ replied: true, text: expect.stringContaining("Correction: tulips.") });
    open("garden");
    await idle(room.id);
    expect(await said(room.id, a)).toEqual(["Try daisies.", "Correction: tulips."]);
  });

  it("answers a bot channel line held behind a job in another group and then accepts another line", async () => {
    const [a,b] = [await newBot("claude", "Aster"), await newBot("claude", "Birch")];
    const other = await newRoom("Art", [a]);
    const dm = await newRoom("Aster ⇄ Birch", [a,b]);
    await stopHarness(child);
    // Seed the same persisted DM shape as Store.createGroup(name, [a,b], true).
    const path = join(home, ".orbit", "groups.json");
    const groups = JSON.parse(readFileSync(path, "utf8"));
    const channel = groups.find((g: any) => g.id === dm.id);
    channel.dm = true;
    channel.defaultResponder = { kind: "mentions" };
    delete channel.tasks;
    writeFileSync(path, JSON.stringify(groups));
    await boot();
    expect((await groupOf(dm.id)).dm).toBe(true);
    open("channel-first");
    open("channel-next");
    try {
      await hold(other.id, "occupied", "Aster");
      await post(dm.id, "@Aster hold:channel-first count the pages");
      await idle(dm.id);
      expect(turns("channel-first")).toHaveLength(0);
    } finally {
      open("occupied");
    }
    await idle(other.id);
    await post(dm.id, "@Birch hold:channel-next give the title");
    await poll(async () => [(await groupOf(dm.id)).working, (await said(dm.id,a)).length, (await said(dm.id,b)).length], 4000)
      .toEqual([false, 1, 1]);
  }, 45_000);

  it("keeps the bot's first line ahead of a later tag while the first line's first responder works", async () => {
    const [a,b] = [await newBot("claude","Aster"), await newBot("claude","Birch")];
    const room = await newRoom("Roster", [a,b]);
    const first = "@Aster @Birch hold:round-one review the draft";
    const second = "@Birch hold:round-two publish the revision";
    open("round-two");
    try {
      await post(room.id, first);
      await poll(() => turns("round-one").length).toBe(1);
      await post(room.id, second);
      if (await startedBeside("round-two")) await poll(() => said(room.id,b)).toHaveLength(1);
    } finally {
      open("round-one");
    }
    await idle(room.id);
    expect(await linked(room.id,b)).toEqual([first,second]);
  }, 45_000);

  it.each([["group", false], ["shared group", true]] as const)("keeps the order of a %s's message to three bots while the first still does an earlier job, and starts a free fourth at once", async (kind, hosted) => {
    const [a, b, c, d] = [await newBot("claude", "Aster"), await newBot("claude", "Birch"), await newBot("claude", "Clover"), await newBot("claude", "Dahlia")];
    const room = await newRoom("Relay " + kind, [a, b, c, d], hosted);
    const name = "relay-" + kind.length;
    open(name + "-free");
    try {
      await hold(room.id, name + "-job", "Aster");
      await post(room.id, "@Aster write the text, @Birch check it, @Clover post it hold:" + name);
      await post(room.id, "@Dahlia count the pages hold:" + name + "-free");
      await poll(() => said(room.id, d)).toHaveLength(1);
      expect(await startedBeside(name)).toBe(false);
      expect(await working(room.id)).toEqual([a]);
    } finally {
      open(name + "-job");
      open(name);
    }
    await idle(room.id);
    const { messages } = await groupOf(room.id);
    expect(messages.filter((row: any) => row.role === "bot" && row.kind === "text").map((row: any) => row.from.name)).toEqual(["Dahlia", "Aster", "Aster", "Birch", "Clover"]);
  }, 50_000);

  it("answers two messages to the same two busy bots in opposite order, each in its own order", async () => {
    const [a, b] = [await newBot("claude", "Aster"), await newBot("claude", "Birch")];
    const room = await newRoom("Opposite", [a, b]);
    const [one, two] = ["@Aster @Birch hold:opposite-one review the cover", "@Birch @Aster hold:opposite-two name the file"];
    open("opposite-one");
    open("opposite-two");
    try {
      await hold(room.id, "opposite-a", "Aster");
      await hold(room.id, "opposite-b", "Birch");
      await post(room.id, one);
      await post(room.id, two);
      // the first message waits for its first bot, also when its second one is free again
      open("opposite-b");
      await poll(() => said(room.id, b)).toHaveLength(1);
      expect(await startedBeside("opposite-one")).toBe(false);
    } finally {
      open("opposite-a");
      open("opposite-b");
    }
    await idle(room.id);
    const { messages } = await groupOf(room.id);
    expect(messages.filter((row: any) => row.role === "bot" && row.kind === "text").slice(2)
      .map((row: any) => [row.from.name, messages.find((line: any) => line.id === row.turnLineId)?.text]))
      .toEqual([["Aster", one], ["Birch", one], ["Birch", two], ["Aster", two]]);
  }, 50_000);

  it("goes on with the next bot of a message when the one before it is taken out while it waits", async () => {
    const [a, b, c] = [await newBot("claude", "Aster"), await newBot("claude", "Birch"), await newBot("claude", "Clover")];
    const room = await newRoom("Left before", [a, b, c]);
    open("left-one");
    open("left-two");
    try {
      await hold(room.id, "left-job", "Clover");
      await post(room.id, "@Clover @Aster hold:left-one review the cover");
      await post(room.id, "@Aster @Birch hold:left-two name the file");
      expect((await api("PATCH", "/api/groups/" + room.id, { memberIds: [b, c] })).status).toBe(200);
    } finally {
      open("left-job");
    }
    await poll(() => said(room.id, b)).toHaveLength(1);
    await idle(room.id);
    expect([(await said(room.id, a)).length, (await said(room.id, c)).length]).toEqual([0, 2]);
  }, 40_000);

  it("keeps the outstanding B then C review in that order when A finishes first after Continue", async () => {
    const [a,b,c] = [await newBot("claude","Aster"),await newBot("slow","Birch"),await newBot("claude","Clover")];
    const room = await newRoom("Recovery order", [a,b,c]);
    await hold(room.id, "first-draft", "Aster", "sketch a fox");
    await post(room.id, "@Birch @Clover hold:second-draft review the cover in order");
    await startedBeside("second-draft");
    child.send("shutdown");
    await waitForExit(child);
    await boot();
    const { taskState } = await groupOf(room.id);
    expect(taskState.botId).toBe(a);
    // Separate gates let A close its first job after reboot. B is still reading.
    open("first-draft");
    open("second-draft");
    const finishB = () => {
      for (const marker of ["first-draft", "second-draft"]) writeFileSync(join(holds, "slow", marker), "");
    };
    try {
      const response = await api("POST", "/api/bots/" + a + "/tasks/" + room.threadId + "/resume", {});
      expect(response.status, JSON.stringify(response.body)).toBe(202);
      await poll(async () => [(await said(room.id,a)).length, (await working(room.id)).includes(b)]).toEqual([1,true]);
      // Give an incorrectly released C a chance to finish before B is allowed to finish.
      await vi.waitFor(async () => {
        if (!(await said(room.id,c)).length) throw new Error("C is still waiting for B");
      }, { interval: 50, timeout: 2000 }).catch(() => {});
    } finally {
      finishB();
    }
    await poll(async () => (await said(room.id,c)).length).toBe(1);
    await idle(room.id);
    const answers = (await groupOf(room.id)).messages.filter((m: any) => m.role === "bot" && m.kind === "text");
    expect(answers.filter((m: any) => m.from?.botId !== a).map((m: any) => m.from?.name)).toEqual(["Birch","Clover"]);
  }, 50_000);

  it("keeps an alarm that asks beside a longer job waiting, and settles it with the answer", async () => {
    const [a, b] = [await newBot("claude", "Aster"), await newBot("approve", "Birch", "gpt-fake-default")];
    await api("PATCH", "/api/bots/" + b, { autoApprove: false, autoReview: "off" });
    const room = await newRoom("Asking alarm", [a, b]);
    await stopHarness(child);
    const now = Date.now(), at = now + 1_800_000, id = "asking-birch";
    writeFileSync(join(home, ".orbit", "routines.json"), JSON.stringify({ version: 1, runs: [], routines: [{ id, name: id, prompt: "review this edit", botId: b, runOn: "maus", enabled: true,
      schedule: { type: "once", at }, durationMinutes: 30, sourceThreadId: room.threadId, wake: true, nextRunAt: at, createdAt: now, updatedAt: now }] }));
    await boot();
    const run = async () => (await api("GET", "/api/routines")).body.runs.find((item: any) => item.routineId === id)?.status;
    try {
      await hold(room.id, "asking-a", "Aster");
      expect((await api("POST", "/api/routines/" + id + "/run", {})).status).toBeLessThan(300);
      const cards = async () => (await groupOf(room.id)).messages.filter((row: any) => row.card?.requestId);
      await poll(async () => (await cards()).length).toBe(1);
      await poll(run).toBe("waiting");
      await api("POST", "/api/threads/" + room.threadId + "/respond", { requestId: (await cards())[0].card.requestId, behavior: "deny" });
      await poll(run).toBe("completed");
      expect(await working(room.id)).toEqual([a]);
    } finally {
      open("asking-a");
    }
    await idle(room.id);
  }, 50_000);

  /** What a working bot writes to a group in the middle of its turn. */
  const early = async (name: string, group: string, text: string) => {
    await poll(() => existsSync(join(holds, name + ".argv"))).toBe(true);
    const sent = await fetch(BASE + "/api/internal/post-to-group", {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + servers(name).agents.env.OMB_COMMS_TOKEN }, body: JSON.stringify({ group, text }),
    });
    expect(sent.status).toBe(200);
  };

  it.each([["group", false], ["shared group", true]] as const)("wakes a bot of a %s once for a post and the last words that both tag it, with the last words", async (kind, hosted) => {
    const [a, b] = [await newBot("final", "Aster"), await newBot("claude", "Birch")];
    const room = await newRoom("Both tag " + kind, [a, b], hosted);
    const told = turns("final-birch").length;
    open("final-birch");
    open("early-" + kind.length);
    await hold(room.id, "both-" + kind.length, "Aster");
    await early("both-" + kind.length, "Both tag " + kind, "@Birch check the draft amount of 24 hold:early-" + kind.length);
    open("both-" + kind.length);
    await idle(room.id);
    expect(turns("final-birch")).toHaveLength(told + 1);
    expect(turns("early-" + kind.length)).toEqual([]);
    expect(await said(room.id, b)).toHaveLength(1);
  }, 40_000);

  it("goes on from a tag in the last words as from any answer, also after a post with the same tag", async () => {
    const [a, b] = [await newBot("final", "Aster"), await newBot("back", "Birch")];
    const room = await newRoom("Changed words", [a, b]);
    open("final-birch");
    open("back-aster");
    await hold(room.id, "chain-a", "Aster");
    await early("chain-a", "Changed words", "@Birch check the draft amount of 24");
    writeFileSync(join(home, "tags"), "59");
    open("chain-a");
    await idle(room.id);
    rmSync(join(home, "tags"));
    // 30 turns each until one tags nobody, and its post
    expect([(await said(room.id, b)).length, (await said(room.id, a)).length]).toEqual([30, 31]);
  }, 90_000);

  it.each(["dies", "is taken out"])("wakes the bot a post tagged once the turn that wrote it is over, also when that bot %s", async (how) => {
    const [a, b] = [await newBot("claude", "Aster"), await newBot("claude", "Birch")];
    const room = await newRoom("Writer " + how, [a, b]);
    const name = how.replaceAll(" ", "-");
    open("wake-" + name);
    await hold(room.id, name, "Aster");
    await early(name, "Writer " + how, "@Birch check the draft hold:wake-" + name);
    expect(await startedBeside("wake-" + name)).toBe(false);
    if (how === "dies") process.kill(turns(name)[0]!.pid);
    else expect((await api("PATCH", "/api/groups/" + room.id, { memberIds: [b] })).status).toBe(200);
    await poll(() => said(room.id, b)).toHaveLength(1);
    await idle(room.id);
    expect(turns("wake-" + name)).toHaveLength(1);
  }, 40_000);

  it("starts a free bot at once for a post from another chat", async () => {
    const [a, b] = [await newBot("claude", "Aster"), await newBot("claude", "Birch")];
    const room = await newRoom("From outside", [a, b]);
    open("outside-birch");
    try {
      expect((await api("POST", "/api/bots/" + a + "/messages", { text: "hold:private-a work on the video" })).status).toBeLessThan(300);
      await poll(() => turns("private-a").length).toBe(1);
      await early("private-a", "From outside", "@Birch check the draft hold:outside-birch");
      await poll(() => said(room.id, b)).toHaveLength(1);
      expect((await api("GET", "/api/bots?messages=1")).body.bots.find((bot: any) => bot.id === a).busy).toBe(true);
    } finally {
      open("private-a");
    }
    await idle(room.id);
  }, 40_000);

  it.each(["first", "second"])("taking the %s of two asking bots out leaves the other's tool question open", async (which) => {
    const [a, b] = [await newBot("approve", "Aster", "gpt-fake-default"), await newBot("approve", "Birch", "gpt-fake-default")];
    for (const id of [a, b]) await api("PATCH", "/api/bots/" + id, { autoApprove: false, autoReview: "off" });
    const room = await newRoom("Tool questions " + which, [a, b]);
    const cards = async () => (await groupOf(room.id)).messages.filter((row: any) => row.card?.requestId);
    await post(room.id, "@Aster review this edit");
    await poll(async () => (await cards()).length).toBe(1);
    await post(room.id, "@Birch review this edit");
    await poll(async () => (await cards()).length).toBe(2);
    const [gone, stays] = which === "first" ? [a, b] : [b, a];
    expect((await api("PATCH", "/api/groups/" + room.id, { memberIds: [stays] })).status).toBe(200);
    await poll(() => working(room.id)).toEqual([stays]);
    const state = Object.fromEntries((await cards()).map((row: any) => [row.from.botId, Boolean(row.card.dismissed)]));
    expect(state).toEqual({ [gone]: true, [stays]: false });
    const { requestId } = (await cards()).find((row: any) => row.from.botId === stays).card;
    expect((await api("POST", "/api/threads/" + room.threadId + "/respond", { requestId, behavior: "deny" })).body.outcome).toBe("rejected");
    await idle(room.id);
  }, 40_000);

  it("taking the first bot out leaves the choices the other one offers open", async () => {
    const [a, b] = [await newBot("claude", "Aster"), await newBot("claude", "Birch")];
    const room = await newRoom("Choices", [a, b]);
    await hold(room.id, "choices-a", "Aster");
    await hold(room.id, "choices-b", "Birch");
    await poll(() => existsSync(join(holds, "choices-b.argv"))).toBe(true);
    const asked = await fetch(BASE + "/api/internal/ask-user", {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + servers("choices-b").agents.env.OMB_COMMS_TOKEN },
      body: JSON.stringify({ fromBotId: b, fromThreadId: room.threadId, question: "Which cover?", choices: ["Blue", "Green"] }),
    });
    expect(asked.status, await asked.text()).toBeLessThan(300);
    expect((await api("PATCH", "/api/groups/" + room.id, { memberIds: [b] })).status).toBe(200);
    await poll(() => working(room.id)).toEqual([b]);
    const card = (await groupOf(room.id)).messages.find((row: any) => row.card?.askUser);
    expect([card.from.botId, card.card.answered, card.card.dismissed]).toEqual([b, undefined, undefined]);
    open("choices-a");
    open("choices-b");
    await idle(room.id);
  }, 40_000);

  it("holds up no other bot for a list still waiting, and frees the ones a Stop left unasked", async () => {
    const [a, b, c] = [await newBot("claude", "Aster"), await newBot("claude", "Birch"), await newBot("claude", "Clover")];
    const room = await newRoom("Lists", [a, b, c]);
    open("list-other");
    open("list-after");
    await post(room.id, "@Aster @Birch hold:list-round review the draft");
    await poll(() => turns("list-round").length).toBe(1);
    await post(room.id, "@Clover hold:list-other count the pages");
    await poll(() => said(room.id, c)).toHaveLength(1);
    expect(await working(room.id)).toEqual([a]);
    await api("POST", "/api/groups/" + room.id + "/interrupt", {});
    await idle(room.id);
    await post(room.id, "@Birch hold:list-after give the title");
    await poll(() => said(room.id, b)).toHaveLength(1);
    open("list-round");
    await idle(room.id);
    expect(turns("list-round")).toHaveLength(1);
  }, 40_000);

  it("gives a bot its own line and passes on a newer one nobody was on after Continue", async () => {
    const [a, b] = [await newBot("claude", "Aster"), await newBot("claude", "Birch")];
    const [room, other] = [await newRoom("Newer line", [a, b]), await newRoom("Newer elsewhere", [b])];
    const first = "@Aster hold:newer-first sketch a fox", second = "@Birch hold:newer-second name the fox";
    await hold(other.id, "newer-elsewhere", "Birch");
    await post(room.id, first);
    await poll(() => turns("newer-first").length).toBe(1);
    await post(room.id, second);
    child.send("shutdown");
    await waitForExit(child);
    await boot();
    open("newer-first");
    open("newer-second");
    expect((await api("POST", "/api/bots/" + a + "/tasks/" + room.threadId + "/resume", {})).status).toBe(202);
    await poll(() => said(room.id, b)).toHaveLength(1);
    await idle(room.id);
    expect([await linked(room.id, a), await linked(room.id, b)]).toEqual([[first], [second]]);
  }, 50_000);

  /** Closes the app in the middle of the work and lets its first bot continue. */
  const continued = async (room: { id: string; threadId: string }, ...gates: string[]) => {
    child.send("shutdown");
    await waitForExit(child);
    await boot();
    for (const gate of gates) open(gate);
    const { taskState } = await groupOf(room.id);
    expect((await api("POST", "/api/bots/" + taskState.botId + "/tasks/" + room.threadId + "/resume", {})).status).toBe(202);
  };

  it("keeps the rest of a tagged line in its order after Continue, while the second bot is slower than the third", async () => {
    const [a, b, c] = [await newBot("claude", "Aster"), await newBot("slow", "Birch"), await newBot("claude", "Clover")];
    const room = await newRoom("Rest in order", [a, b, c]);
    await post(room.id, "@Aster @Birch @Clover hold:rest-order review the draft in order");
    await poll(() => turns("rest-order").length).toBe(1);
    await continued(room, "rest-order");
    try {
      await poll(() => existsSync(join(holds, "slow", "rest-order.argv"))).toBe(true);
      await vi.waitFor(async () => {
        if (!(await said(room.id, c)).length) throw new Error("the third still waits for the second");
      }, { interval: 50, timeout: 2_000 }).catch(() => {});
    } finally {
      open("slow/rest-order");
    }
    await poll(() => said(room.id, c)).toHaveLength(1);
    await idle(room.id);
    const { messages } = await groupOf(room.id);
    expect(messages.filter((row: any) => row.role === "bot" && row.kind === "text").map((row: any) => row.from.name)).toEqual(["Aster", "Birch", "Clover"]);
  }, 50_000);

  it("gives a newest line for both to each of two bots that go on with an older one after Continue", async () => {
    const [a, b] = [await newBot("claude", "Aster"), await newBot("claude", "Birch")];
    const room = await newRoom("Joint newest", [a, b]);
    const [first, second, newest] = ["@Aster hold:joint-a draft the release", "@Birch hold:joint-b check the cover", "@Aster @Birch hold:joint-both sign the final copy"];
    await post(room.id, first);
    await poll(() => turns("joint-a").length).toBe(1);
    await post(room.id, second);
    await poll(() => turns("joint-b").length).toBe(1);
    await post(room.id, newest);
    await continued(room, "joint-a", "joint-b", "joint-both");
    await poll(async () => [await linked(room.id, a), await linked(room.id, b)], 30_000).toEqual([[first, newest], [second, newest]]);
    await idle(room.id);
    expect([await linked(room.id, a), await linked(room.id, b)]).toEqual([[first, newest], [second, newest]]);
  }, 50_000);

  it("answers every line two bots still owe after Continue, each on its own, older ones first", async () => {
    const [a, b] = [await newBot("claude", "Aster"), await newBot("claude", "Birch")];
    const room = await newRoom("Three rounds", [a, b]);
    const lines = ["@Aster @Birch hold:round-1 review this draft", "@Aster @Birch hold:round-2 sign this revision", "@Aster @Birch hold:round-3 name the file"];
    await post(room.id, lines[0]!);
    await poll(() => turns("round-1").length).toBe(1);
    await post(room.id, lines[1]!);
    await post(room.id, lines[2]!);
    await continued(room, "round-1", "round-2", "round-3");
    await poll(async () => [await linked(room.id, a), await linked(room.id, b)], 40_000).toEqual([lines, lines]);
    await idle(room.id);
    expect([await linked(room.id, a), await linked(room.id, b)]).toEqual([lines, lines]);
  }, 60_000);
});
