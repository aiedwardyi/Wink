// A bot's turn in a group waits only for that same bot's earlier turns. Each held
// turn names hold:<name> as its last marker and answers once the test writes that file.
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { leftFolder } from "../../shared/group-folder.ts";
import { groupFolderLine } from "../room-lane.ts";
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
  // the last thing a held turn writes, after its prompt
  await poll(() => existsSync(join(holds, name + ".argv"))).toBe(true);
  expect(turns(name)).toHaveLength(1);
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
      WINK_ROUTINES_AT_ONCE: "1",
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
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances: {
    claude: claude(),
    helpers: claude({ FAKE_CLAUDE_HELPERS: holds }),
    broken: claude({ FAKE_CLAUDE_MODE: "exit-early" }),
    linker: claude({ FAKE_CLAUDE_REPLY_FIXTURE: fixture("links", "See [the memo](memo.txt).") }),
    toCee: claude({ FAKE_CLAUDE_REPLY_FIXTURE: fixture("to-cee", "@Cee your turn hold:cee-from-bee") }),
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

describe("each bot's own line in a group", () => {
  it("starts a free bot within a second while another is in a long job with two helpers open", async () => {
    const [atlas, bolt, sol] = [await newBot("helpers", "Atlas"), await newBot("claude", "Bolt"), await newBot("claude", "Sol")];
    const room = await newRoom("Edits", [atlas, bolt, sol]);
    expect((await api("PATCH", "/api/groups/" + room.id, { defaultResponder: { kind: "everyone" } })).status).toBe(200);
    try {
      await hold(room.id, "helper-one", "Atlas", "also:helper-two partial:cutting-the-video make the video");
      const panes = async () => ((await api("GET", "/api/terminal/pane-counts")).body.threads[room.threadId] ?? []).map((pane: any) => pane.label).sort();
      await poll(panes).toEqual(["helper-one", "helper-two"]);
      const pid = turns("helper-one")[0]!.pid;

      const asked = Date.now();
      await post(room.id, "@Bolt hold:bolt-avatar quickly make me any avatar i can use for this group");
      await poll(() => working(room.id), 5_000).toEqual([atlas, bolt].sort());
      const shown = Date.now() - asked;
      console.log("own line: shown working after " + shown + " ms");
      expect(shown).toBeLessThan(1_000);
      const both = await groupOf(room.id);
      expect(both.busyBotId).toBe(atlas);
      expect(both.replying).toEqual([{ id: bolt, since: expect.any(Number), slot: expect.stringMatching(/^room-reply-/), lineId: expect.any(String), beside: true }]);
      const long = both.messages.find((row: any) => row.text?.includes("hold:helper-one"));
      expect(both.mainTurn).toEqual({ lineId: long.id, at: expect.any(Number) });
      expect(both.mainTurn.at).toBeGreaterThanOrEqual(long.at);
      expect(both.mainTurn.at).toBeLessThan(asked);

      open("bolt-avatar");
      await poll(async () => (await said(room.id, bolt)).length).toBe(1);
      await poll(() => working(room.id)).toEqual([atlas]);
      expect((await groupOf(room.id)).replying).toEqual([]);
      expect(await said(room.id, atlas)).toEqual([]);
      expect(await panes()).toEqual(["helper-one", "helper-two"]);
      expect(turns("helper-one").map((turn) => turn.pid)).toEqual([pid]);
      // no other bot works in its folder, so its turn carries no line about one
      expect(turns("bolt-avatar")[0]!.text).not.toContain(groupFolderLine(["Atlas"]));
    } finally {
      open("bolt-avatar");
      open("helper-one");
    }
    await idle(room.id);
    expect(await said(room.id, atlas)).toHaveLength(1);
    expect(await said(room.id, bolt)).toHaveLength(1);
    expect(await said(room.id, sol)).toEqual([]);
  }, 90_000);

  it("starts a shared group's free bot beside a long job when everyone answers", async () => {
    const [atlas, bolt] = [await newBot("claude", "Atlas"), await newBot("claude", "Bolt")];
    const room = await newRoom("Shared", [atlas, bolt], true);
    expect((await api("PATCH", "/api/groups/" + room.id, { defaultResponder: { kind: "everyone" } })).status).toBe(200);
    open("shared-bolt");
    try {
      await hold(room.id, "shared-video", "Atlas");
      await post(room.id, "@Bolt hold:shared-bolt quickly make me an avatar");
      await poll(async () => (await said(room.id, bolt)).length).toBe(1);
      expect(await working(room.id)).toContain(atlas);
      expect(await said(room.id, atlas)).toEqual([]);
    } finally {
      open("shared-video");
    }
    await idle(room.id);
    expect(await said(room.id, atlas)).toHaveLength(1);
  }, 60_000);

  it("still joins a line for the busy bot, and an untagged one, to its turn while another works", async () => {
    const [ann, bee] = [await newBot("claude", "Ann"), await newBot("claude", "Bee")];
    const room = await newRoom("Join", [ann, bee]);
    try {
      await hold(room.id, "join-ann", "Ann");
      const { pid } = turns("join-ann")[0]!;
      await hold(room.id, "join-bee", "Bee");
      const beePid = turns("join-bee")[0]!.pid;
      const joined = (words: string) => readFileSync(prompts, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((line) => line.text.includes(words)).map((line) => line.pid);
      await post(room.id, "@Ann add music");
      await poll(() => joined("add music")).toEqual([pid]);
      await post(room.id, "make it louder");
      await poll(() => joined("make it louder")).toEqual([pid]);
      await post(room.id, "@Bee use blue");
      await poll(() => joined("use blue")).toEqual([beePid]);
      expect((await groupOf(room.id)).busyBotId).toBe(ann);
    } finally {
      open("join-ann");
      open("join-bee");
    }
    await idle(room.id);
  }, 60_000);

  it("keeps the second of two tagged bots waiting for the first one's earlier job and its answer", async () => {
    const [ann, bee, cee] = [await newBot("claude", "Ann"), await newBot("claude", "Bee"), await newBot("claude", "Cee")];
    const room = await newRoom("Two tags", [ann, bee, cee]);
    open("two-tags");
    open("two-free");
    try {
      await hold(room.id, "two-job", "Ann");
      await post(room.id, "@Ann @Bee hold:two-tags say hello.");
      await post(room.id, "@Cee hold:two-free count the pages.");
      await poll(async () => (await said(room.id, cee)).length).toBe(1);
      expect(turns("two-tags")).toEqual([]);
      expect((await groupOf(room.id)).busyBotId).toBe(ann);
    } finally {
      open("two-job");
    }
    await poll(async () => (await said(room.id, ann)).length).toBe(2);
    await idle(room.id);
    const { messages } = await groupOf(room.id);
    expect(messages.filter((row: any) => row.role === "bot" && row.kind === "text").map((row: any) => row.from.name)).toEqual(["Cee", "Ann", "Ann", "Bee"]);
  }, 60_000);

  it("keeps a tag in a progress post for the end of that turn, and starts a free bot at once for one in a final answer", async () => {
    const [ann, bee, cee] = [await newBot("claude", "Ann"), await newBot("toCee", "Bee"), await newBot("claude", "Cee")];
    const room = await newRoom("Handoffs", [ann, bee, cee]);
    open("cee-from-bee");
    open("bee-from-ann");
    try {
      await hold(room.id, "handoff-job", "Ann");
      const token = servers("handoff-job").agents.env.OMB_COMMS_TOKEN;
      const progress = async () => expect((await fetch(BASE + "/api/internal/post-to-group", {
        method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + token },
        body: JSON.stringify({ group: "Handoffs", text: "@Bee the first cut is ready hold:bee-from-ann" }),
      })).status).toBe(200);
      await progress();
      await progress();
      // the person's own line to that bot does not wait with it
      await post(room.id, "@Bee hold:bee-from-ann check the sound");
      await poll(async () => (await said(room.id, cee)).length).toBe(1);
      expect(await said(room.id, bee)).toHaveLength(1);
      expect((await groupOf(room.id)).busyBotId).toBe(ann);
    } finally {
      open("handoff-job");
    }
    await idle(room.id);
    // each of its two answers hands Cee a job
    expect(await said(room.id, bee)).toHaveLength(2);
    expect(await said(room.id, cee)).toHaveLength(2);
  }, 60_000);

  it("starts a bot for a job an answer hands it, also when its turn for an older line came after that answer", async () => {
    const [ann, bee, cee] = [await newBot("claude", "Ann"), await newBot("toCee", "Bee"), await newBot("claude", "Cee")];
    const room = await newRoom("Shared handoffs", [ann, bee, cee], true);
    open("cee-hello");
    open("cee-from-bee");
    try {
      await hold(room.id, "ann-job", "Ann");
      await post(room.id, "@Ann @Cee hold:cee-hello say hello.");
      await post(room.id, "@Bee count the pages.");
      await poll(async () => (await said(room.id, bee)).length).toBe(1);
      expect(await said(room.id, cee)).toEqual([]);
    } finally {
      open("ann-job");
    }
    await poll(async () => (await said(room.id, cee)).length).toBe(2);
    await idle(room.id);
    expect(await said(room.id, cee)).toHaveLength(2);
  }, 60_000);

  it("wakes a bot for its helper's report while another bot works", async () => {
    const [ann, bee] = [await newBot("helpers", "Ann"), await newBot("claude", "Bee")];
    const room = await newRoom("Reports", [ann, bee]);
    try {
      await hold(room.id, "report-bee", "Bee");
      await hold(room.id, "helper-report", "Ann");
      await poll(() => existsSync(join(holds, "helper-report.result"))).toBe(true);
      open("helper-report");
      await poll(() => working(room.id)).toEqual([bee]);
      const pane = (await api("GET", "/api/terminal/pane-counts")).body.threads[room.threadId][0].sessionId;
      await terminal.report(pane, "DONE helper-report branch=x sha=y dirty=no\nreport-proof");
      await poll(async () => (await said(room.id, ann)).length).toBe(2);
      expect(await working(room.id)).toContain(bee);
      expect(await said(room.id, bee)).toEqual([]);
    } finally {
      open("helper-report");
      open("report-bee");
    }
    await idle(room.id);
  }, 60_000);

  it("stops everyone in the group and drops what waits, and one removed bot alone", async () => {
    const [ann, bee, cee] = [await newBot("claude", "Ann"), await newBot("claude", "Bee"), await newBot("claude", "Cee")];
    const room = await newRoom("Stops", [ann, bee, cee]);
    await hold(room.id, "stop-ann", "Ann", "partial:half-a-video work");
    await hold(room.id, "stop-bee", "Bee", "partial:half-a-song work");
    await hold(room.id, "stop-cee", "Cee", "partial:half-a-page work");
    await post(room.id, "@Ann @Bee hold:stop-later say hello.");
    expect((await api("PATCH", "/api/groups/" + room.id, { memberIds: [ann, bee] })).status).toBe(200);
    await poll(() => working(room.id)).toEqual([ann, bee].sort());
    expect(await said(room.id, cee)).toEqual(["half a page"]);
    expect((await api("POST", "/api/groups/" + room.id + "/interrupt", {})).status).toBe(200);
    await idle(room.id);
    expect(await working(room.id)).toEqual([]);
    expect([await said(room.id, ann), await said(room.id, bee)]).toEqual([["half a video"], ["half a song"]]);
    const cut = (await groupOf(room.id)).messages.filter((row: any) => row.role === "bot" && row.kind === "text");
    expect(cut.map((row: any) => row.askEnd)).toEqual(["cancelled", "cancelled", "cancelled"]);
    expect(turns("stop-later")).toEqual([]);

    // the main one leaves and the one beside it works on
    await hold(room.id, "leave-ann", "Ann");
    await hold(room.id, "leave-bee", "Bee");
    expect((await api("PATCH", "/api/groups/" + room.id, { memberIds: [bee] })).status).toBe(200);
    await poll(() => working(room.id)).toEqual([bee]);
    open("leave-bee");
    await poll(async () => (await said(room.id, bee)).length).toBe(2);
    await idle(room.id);
    for (const name of ["stop-ann", "stop-bee", "stop-cee", "leave-ann"]) open(name);
  }, 90_000);

  it("keeps permission cards from two bots apart and gives each its own answer", async () => {
    const [ann, bee] = [await newBot("approve", "Ann", "gpt-fake-default"), await newBot("approve", "Bee", "gpt-fake-default")];
    for (const id of [ann, bee]) await api("PATCH", "/api/bots/" + id, { autoApprove: false, autoReview: "off" });
    const room = await newRoom("Cards", [ann, bee]);
    const cards = async () => (await groupOf(room.id)).messages.filter((row: any) => row.card?.requestId);
    await post(room.id, "@Ann review this edit");
    await poll(async () => (await cards()).length).toBe(1);
    await post(room.id, "@Bee review this edit");
    await poll(async () => (await cards()).length).toBe(2);
    const [first, second] = await cards();
    expect([first.from.botId, second.from.botId]).toEqual([ann, bee]);
    expect(first.card.requestId).not.toBe(second.card.requestId);
    const answer = (requestId: string) => api("POST", "/api/threads/" + room.threadId + "/respond", { requestId, behavior: "deny" });
    expect((await answer(second.card.requestId)).body.outcome).toBe("rejected");
    await poll(() => working(room.id)).toEqual([ann]);
    expect((await cards())[0].card).toMatchObject({ requestId: first.card.requestId });
    expect((await cards())[0].card.answered).toBeUndefined();
    expect((await answer(first.card.requestId)).body.outcome).toBe("rejected");
    await idle(room.id);

    // the main one's end leaves the other's card open, and Stop closes both
    const open = async () => (await cards()).filter((row: any) => !row.card.answered && !row.card.dismissed).map((row: any) => row.from.botId);
    await post(room.id, "@Ann review this edit");
    await poll(open).toEqual([ann]);
    await post(room.id, "@Bee review this edit");
    await poll(open).toEqual([ann, bee]);
    expect((await answer((await cards())[2].card.requestId)).body.outcome).toBe("rejected");
    await poll(() => working(room.id)).toEqual([bee]);
    expect(await open()).toEqual([bee]);
    await post(room.id, "@Ann review this edit");
    await poll(open).toEqual([bee, ann]);
    expect((await api("POST", "/api/groups/" + room.id + "/interrupt", {})).status).toBe(200);
    await idle(room.id);
    expect(await open()).toEqual([]);
  }, 60_000);

  it("leaves a working bot alone when the one beside it cannot start", async () => {
    const [ann, bad, cee] = [await newBot("claude", "Ann"), await newBot("broken", "Bad"), await newBot("claude", "Cee")];
    const room = await newRoom("Broken", [ann, bad, cee]);
    await hold(room.id, "beside-broken", "Ann");
    open("cannot-start");
    await post(room.id, "@Bad hold:cannot-start draw the avatar");
    const errors = async () => (await groupOf(room.id)).messages.filter((row: any) => row.from?.botId === bad && row.tool?.name?.startsWith("error:"));
    await poll(async () => (await errors()).length).toBe(1);
    await poll(() => working(room.id)).toEqual([ann]);
    open("after-broken");
    await post(room.id, "@Cee hold:after-broken draw it instead");
    await poll(async () => (await said(room.id, cee)).length).toBe(1);
    expect(await working(room.id)).toEqual([ann]);
    open("beside-broken");
    await idle(room.id);
    expect(await said(room.id, ann)).toHaveLength(1);
    expect(await errors()).toHaveLength(1);
  }, 60_000);

  it("tells only the second bot in a shared folder who else works there", async () => {
    const [ann, bee] = [await newBot("claude", "Ann"), await newBot("claude", "Bee")];
    const room = await newRoom("Folder", [ann, bee]);
    const folder = join(home, "shared-folder");
    mkdirSync(folder, { recursive: true });
    expect((await api("PATCH", "/api/groups/" + room.id, { cwd: folder })).status).toBe(200);
    open("folder-bee");
    open("folder-alone");
    try {
      await hold(room.id, "folder-ann", "Ann");
      await post(room.id, "@Bee hold:folder-bee say hello");
      await poll(async () => (await said(room.id, bee)).length).toBe(1);
      expect(turns("folder-bee")[0]!.text.split("\n").filter((line) => line === groupFolderLine(["Ann"]))).toHaveLength(1);
      expect(turns("folder-ann")[0]!.text).not.toContain("Read a note or file again right before you change it");
    } finally {
      open("folder-ann");
    }
    await idle(room.id);
    await post(room.id, "@Bee hold:folder-alone and now");
    await poll(async () => (await said(room.id, bee)).length).toBe(2);
    expect(turns("folder-alone")[0]!.text).not.toContain("Read a note or file again right before you change it");
    await idle(room.id);
  }, 60_000);

  it("moves to a new folder from the next turn, and still answers for the bot that waits", async () => {
    const [ann, bee] = [await newBot("claude", "Ann"), await newBot("claude", "Bee")];
    const room = await newRoom("Moving", [ann, bee]);
    const [before, after] = ["folder-before", "folder-after"].map((name) => join(home, name));
    for (const cwd of [before!, after!]) mkdirSync(cwd, { recursive: true });
    const folder = (cwd: string) => api("PATCH", "/api/groups/" + room.id, { cwd });
    const folders = () => turns("moving").map((turn) => /folder-(before|after)/.exec(turn.systemPrompt)?.[1]);
    expect((await folder(before!)).status).toBe(200);
    try {
      await post(room.id, "@Ann @Bee hold:moving tidy up");
      await poll(folders).toEqual(["before"]);
      expect((await folder(after!)).status).toBe(200);
    } finally {
      open("moving");
    }
    await idle(room.id);
    expect([...(await said(room.id, ann)), ...(await said(room.id, bee))]).toHaveLength(2);
    expect(folders()).toEqual(["before", "after"]);
  }, 60_000);

  it("opens a line's links where its turn ran, also when the group moved since", async () => {
    const ann = await newBot("linker", "Ann");
    const room = await newRoom("Memos", [ann]);
    const [before, after] = ["memos-before", "memos-after"].map((name) => join(home, name)) as [string, string];
    for (const cwd of [before, after]) {
      mkdirSync(cwd, { recursive: true });
      writeFileSync(join(cwd, "memo.txt"), cwd);
    }
    const folder = async (cwd: string) => expect((await api("PATCH", "/api/groups/" + room.id, { cwd })).status).toBe(200);
    const lines = async () => (await groupOf(room.id)).messages.filter((row: any) => row.role === "bot" && row.kind === "text");
    const opens = async () => {
      const [task] = (await groupOf(room.id)).tasks;
      return Promise.all((await lines()).map(async (row: any) => {
        const path = join(leftFolder(task, row) ?? task.pinnedCwd, "memo.txt");
        return (await fetch(BASE + "/api/threads/" + room.threadId + "/linked-file?path=" + encodeURIComponent(path) + "&row=" + row.id)).text();
      }));
    };
    await folder(before);
    await post(room.id, "@Ann hold:memo-one the memo");
    open("memo-one");
    await poll(async () => (await lines()).length).toBe(1);
    await idle(room.id);
    try {
      await hold(room.id, "memo-two", "Ann");
      await folder(after);
      expect(await opens()).toEqual([before]);
    } finally {
      open("memo-two");
    }
    await poll(async () => (await lines()).length).toBe(2);
    await idle(room.id);
    expect(await opens()).toEqual([before, before]);
    await post(room.id, "@Ann hold:memo-three the memo");
    open("memo-three");
    await poll(async () => (await lines()).length).toBe(3);
    expect(await opens()).toEqual([before, before, after]);
    await folder(before);
    expect(await opens()).toEqual([before, before, after]);
  }, 60_000);

  it("shares the file a turn linked from the folder it ran in, also when the group moved meanwhile", async () => {
    const ann = await newBot("linker", "Ann");
    const room = await newRoom("Shared memos", [ann], true);
    const [before, after] = ["shared-before", "shared-after"].map((name) => join(home, name)) as [string, string];
    for (const cwd of [before, after]) {
      mkdirSync(cwd, { recursive: true });
      writeFileSync(join(cwd, "memo.txt"), cwd);
    }
    const folder = async (cwd: string) => expect((await api("PATCH", "/api/groups/" + room.id, { cwd })).status).toBe(200);
    await folder(before);
    try {
      await hold(room.id, "shared-memo", "Ann");
      await folder(after);
    } finally {
      open("shared-memo");
    }
    await poll(async () => (await groupOf(room.id)).messages.find((row: any) => row.role === "bot" && row.kind === "text")?.roomLinks?.["memo.txt"]?.bytes).toBe(before.length);
    await idle(room.id);
  }, 60_000);

  it("shows a picture from any folder in a chat the owner typed in, and only there", async () => {
    const ann = await newBot("claude", "Ann");
    const own = (await api("GET", "/api/bots")).body.bots.find((bot: any) => bot.id === ann);
    const room = await newRoom("Pictures", [ann]);
    const shared = await newRoom("Shared pictures", [ann], true);
    const picture = join(ROOT, "build", "icon.iconset", "icon_16x16.png");
    const tokenOf = (name: string): string => servers(name).agents.env.OMB_COMMS_TOKEN;
    const show = async (threadId: string, token: string, path = picture) => (await fetch(BASE + "/api/internal/show-image", {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + token },
      body: JSON.stringify({ fromBotId: ann, fromThreadId: threadId, path }),
    })).status;
    const hidden = join(home, ".keys", "a.png");
    mkdirSync(dirname(hidden));
    writeFileSync(hidden, readFileSync(picture));
    try {
      expect((await api("POST", "/api/bots/" + ann + "/messages", { text: "hold:own-pic show me" })).status).toBe(202);
      await poll(() => existsSync(join(holds, "own-pic.argv"))).toBe(true);
      const token = tokenOf("own-pic");
      expect(await show(own.threadId, token)).toBe(201);
      const { messages } = (await api("GET", "/api/threads/" + own.threadId + "/messages")).body;
      const shown = await fetch(BASE + "/api/threads/" + own.threadId + "/messages/" + messages.at(-1).id + "/image");
      expect([shown.status, shown.headers.get("x-content-type-options")]).toEqual([200, "nosniff"]);
      expect(await show(own.threadId, token, hidden)).toBe(403);
      open("own-pic");
      await poll(async () => (await api("GET", "/api/bots")).body.bots.find((bot: any) => bot.id === ann).busy, 30_000).toBeFalsy();
      expect(await show(own.threadId, token)).toBe(403);
      await hold(room.id, "room-pic", "Ann");
      expect(await show(room.threadId, tokenOf("room-pic"))).toBe(201);
      open("room-pic");
      await idle(room.id);
      await hold(shared.id, "shared-pic", "Ann");
      expect(await show(shared.threadId, tokenOf("shared-pic"))).toBe(403);
    } finally {
      for (const name of ["own-pic", "room-pic", "shared-pic"]) open(name);
    }
    await idle(shared.id);
  }, 60_000);

  it("tells a bot who is at work here and on what, and once more as it saves its plan", async () => {
    const [ann, bee, cee, dot] = [await newBot("claude", "Ann"), await newBot("claude", "Bee"), await newBot("claude", "Cee"), await newBot("claude", "Dot")];
    const room = await newRoom("Halls", [ann, bee, cee]);
    const other = await newRoom("Boats", [dot]);
    const save = async (botId: string, name: string, step: string) => {
      const saved = await fetch(BASE + "/api/internal/task-state", {
        method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + servers(name).agents.env.OMB_COMMS_TOKEN },
        body: JSON.stringify({ fromBotId: botId, fromThreadId: room.threadId, plan: [{ step, status: "active" }] }),
      });
      expect(saved.status).toBe(200);
      // SAFETY: the route answers a saved plan with this text.
      return (await saved.json() as { notice: string }).notice;
    };
    try {
      await hold(other.id, "work-dot", "Dot", "paint the secret boat");
      await hold(room.id, "work-ann", "Ann", "find three halls");
      await hold(room.id, "work-bee", "Bee", "plan the party");
      expect(turns("work-ann")[0]!.text).not.toContain("is at work here on");
      expect(turns("work-bee")[0]!.text).toContain('"Ann" is at work here on: "hold:work-ann find three halls". If your job includes that, leave it to them');
      for (const name of ["work-ann", "work-bee"]) await poll(() => existsSync(join(holds, name + ".argv"))).toBe(true);
      expect(await save(ann, "work-ann", "Compare the prices")).toContain('"Bee" has started here since, on: "hold:work-bee plan the party".');
      expect(await save(ann, "work-ann", "Compare the prices again")).not.toContain("has started here since");
      expect(await save(bee, "work-bee", "Write the guest list")).not.toContain("has started here since");
      await hold(room.id, "work-cee", "Cee", "print the posters");
      expect(turns("work-cee")[0]!.text).toContain('"Ann" is at work here on: "Compare the prices again". "Bee": "Write the guest list".');
      expect(JSON.stringify([turns("work-bee"), turns("work-cee")])).not.toContain("secret boat");
    } finally {
      for (const name of ["work-dot", "work-ann", "work-bee", "work-cee"]) open(name);
    }
    await idle(room.id);
    await idle(other.id);
  }, 60_000);

  it("lets a bot finish in its other group first and shows it waiting here", async () => {
    const [ann, bee] = [await newBot("claude", "Ann"), await newBot("claude", "Bee")];
    const other = await newRoom("Elsewhere", [bee], true);
    const room = await newRoom("Here", [ann, bee], true);
    open("here-bee");
    try {
      await hold(other.id, "else-bee", "Bee");
      await hold(room.id, "here-ann", "Ann");
      await post(room.id, "@Bee hold:here-bee say hello");
      await poll(async () => (await groupOf(room.id)).waitingBotIds).toEqual([bee]);
      expect(turns("here-bee")).toEqual([]);
      open("else-bee");
      await poll(async () => (await said(room.id, bee)).length).toBe(1);
      expect(await working(room.id)).toEqual([ann]);
    } finally {
      open("else-bee");
      open("here-ann");
    }
    await idle(room.id);
  }, 60_000);

  it("continues both bots after the app closes while they work, each on its own line", async () => {
    const [ann, bee] = [await newBot("claude", "Ann"), await newBot("claude", "Bee")];
    const room = await newRoom("Restart", [ann, bee]);
    await hold(room.id, "close-ann", "Ann", "draw the red fox");
    await hold(room.id, "close-bee", "Bee", "draw the blue owl");
    child.send("shutdown");
    await waitForExit(child);
    await boot();
    const packet = (await groupOf(room.id)).taskState;
    expect(await working(room.id)).toEqual([]);
    open("close-ann");
    open("close-bee");
    const before = readFileSync(prompts, "utf8").trim().split("\n").length;
    const resumed = await api("POST", "/api/bots/" + packet.botId + "/tasks/" + room.threadId + "/resume", {});
    expect(resumed.status, JSON.stringify(resumed.body)).toBe(202);
    await poll(async () => [(await said(room.id, ann)).length, (await said(room.id, bee)).length]).toEqual([1, 1]);
    await idle(room.id);
    const sent = readFileSync(prompts, "utf8").trim().split("\n").slice(before).map((line): string => JSON.parse(line).text);
    expect(sent).toHaveLength(2);
    expect(await said(room.id, ann)).toHaveLength(1);
    expect(await said(room.id, bee)).toHaveLength(1);
  }, 90_000);

  /** Restarts the app with an alarm of this bot in the group. */
  const setAlarm = async (id: string, botId: string, room: { threadId: string }, prompt: string) => {
    await stopHarness(child);
    const file = join(home, ".orbit", "routines.json");
    const data = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { version: 1, routines: [], runs: [] };
    const now = Date.now(), at = now + 1_800_000;
    data.routines.push({ id, name: id, prompt, botId, runOn: "maus", enabled: true, schedule: { type: "once", at }, durationMinutes: 30, sourceThreadId: room.threadId, wake: true, nextRunAt: at, createdAt: now, updatedAt: now });
    writeFileSync(file, JSON.stringify(data));
    await boot();
    return async () => expect((await api("POST", "/api/routines/" + id + "/run", {})).status).toBeLessThan(300);
  };

  it("makes a routine at once for the person's own line in a group, and asks when an alarm wants one", async () => {
    const ann = await newBot("claude", "Ann");
    const room = await newRoom("Routines", [ann]);
    const shared = await newRoom("Shared routines", [ann], true);
    const ring = await setAlarm("routine-alarm", ann, room, "plan the week hold:routine-woken");
    const propose = async (threadId: string, held: string, name = held) => ((await (await fetch(BASE + "/api/internal/routine-requests", {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + servers(held).agents.env.OMB_COMMS_TOKEN },
      body: JSON.stringify({ fromBotId: ann, fromThreadId: threadId, action: "create", routine: { name, instructions: "Look.", schedule: { type: "weekly", time: "09:00", weekdays: ["monday"] }, runOn: "maus" } }),
    })).json()) as { applied?: boolean }).applied;
    try {
      await hold(room.id, "routine-typed", "Ann");
      expect(await propose(room.threadId, "routine-typed")).toBe(true);
      const page = "@Ann this page wants a routine";
      expect((await api("POST", "/api/groups/" + room.id + "/messages", { text: page, pasted: [[5, page.length]] })).status).toBe(202);
      expect(await propose(room.threadId, "routine-typed", "routine-joined")).toBeUndefined();
      open("routine-typed");
      await idle(room.id);
      const text = page + " hold:routine-pasted";
      expect((await api("POST", "/api/groups/" + room.id + "/messages", { text, pasted: [[5, page.length]] })).status).toBe(202);
      await poll(() => existsSync(join(holds, "routine-pasted.argv"))).toBe(true);
      expect(await propose(room.threadId, "routine-pasted")).toBeUndefined();
      open("routine-pasted");
      await idle(room.id);
      await hold(shared.id, "routine-shared", "Ann");
      expect(await propose(shared.threadId, "routine-shared")).toBe(true);
      open("routine-shared");
      await idle(shared.id);
      await ring();
      await poll(() => existsSync(join(holds, "routine-woken.argv"))).toBe(true);
      expect(await propose(room.threadId, "routine-woken")).toBeUndefined();
    } finally {
      for (const name of ["routine-typed", "routine-pasted", "routine-shared", "routine-woken"]) open(name);
    }
    await idle(room.id);
    const made = (await api("GET", "/api/routines")).body.routines.filter((routine: any) => routine.botId === ann).map((routine: any) => routine.name);
    expect(made).toEqual(expect.arrayContaining(["routine-typed", "routine-shared"]));
    expect(made).not.toContain("routine-woken");
  }, 90_000);

  it("rings a bot's alarm while another bot works", async () => {
    const [ann, bee] = [await newBot("claude", "Ann"), await newBot("claude", "Bee")];
    const room = await newRoom("Alarm", [ann, bee]);
    const ring = await setAlarm("beside-alarm", ann, room, "look at the render hold:alarm-ann");
    try {
      await hold(room.id, "alarm-bee", "Bee");
      await ring();
      await poll(() => turns("alarm-ann").length).toBe(1);
      expect(await working(room.id)).toEqual([ann, bee].sort());
      open("alarm-ann");
      await poll(async () => (await said(room.id, ann)).length).toBe(1);
      expect(await working(room.id)).toEqual([bee]);
    } finally {
      open("alarm-ann");
      open("alarm-bee");
    }
    await idle(room.id);
    expect(turns("alarm-ann")).toHaveLength(1);
  }, 60_000);

  it("answers a line typed while the bot's own alarm turn is ending, once", async () => {
    const cody = await newBot("ending", "Cody", "gpt-fake-default");
    const room = await newRoom("Ending", [cody]);
    const ring = await setAlarm("ending-alarm", cody, room, "look at the render again");
    // its turn no longer takes a line, and ends once this file is gone
    writeFileSync(ending, "");
    const asked = (words: string) => (existsSync(ending + ".turns") ? readFileSync(ending + ".turns", "utf8") : "").split("\n").filter((line) => line.includes(words)).length;
    try {
      await ring();
      await poll(() => asked("look at the render again")).toBe(1);
      await poll(() => working(room.id)).toEqual([cody]);
      await post(room.id, "@Cody need anything from me?");
      rmSync(ending);
      await poll(async () => (await said(room.id, cody)).length).toBe(2);
    } finally {
      rmSync(ending, { force: true });
    }
    await idle(room.id);
    expect(asked("need anything from me?")).toBe(1);
    expect(await said(room.id, cody)).toHaveLength(2);
    expect((await groupOf(room.id)).messages.filter((row: any) => row.tool?.name?.includes("not dispatched"))).toEqual([]);
  }, 90_000);
});
