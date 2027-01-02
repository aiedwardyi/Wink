import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { TEAM_REPORT_RULE } from "./team-report-intent.ts";
import { spawnHarness as spawn, harnessFetch as fetch, stopHarness } from "./testing/harness-auth.ts";
import { freePort } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";
import { listAgentsTools } from "./testing/agents-tools.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(SERVER_DIR, "..");
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;

let child: ChildProcess;
let home: string;
let holds: string;
let prompts: string;
let dump: string;
let stderr = "";
let terminal: { access: { url: string; token: string }; restart(id: string): Promise<void>; report(id: string, text: string): Promise<void>; close(): Promise<void> };

const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${BASE}${path}`, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
};
const state = async () => (await api("GET", "/api/bots")).body;
const botOf = async (id: string) => (await state()).bots.find((bot: any) => bot.id === id);
const groupOf = async (id: string) => (await state()).groups.find((group: any) => group.id === id);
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
  home = createFixtureHome("team-report-turn-");
  const fixtureHost = "./testing/chat-terminal.mjs";
  terminal = await (await import(fixtureHost)).chatTerminal(home, BASE);
  holds = join(home, "holds");
  prompts = join(home, "prompts.ndjson");
  dump = join(home, "dump.json");
  mkdirSync(holds, { recursive: true });
  mkdirSync(join(home, ".orbit"), { recursive: true });
  const instance = (environment: Record<string, string>) => ({
    driver: "claudeAgent",
    environment: { FAKE_CLAUDE_HOLD_DIR: holds, FAKE_CLAUDE_PROMPT_LOG: prompts, ...environment },
    config: { cli: `"${process.execPath}" "${FAKE_CLAUDE}"`, permissionMode: "bypassPermissions" },
  });
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({
    instances: {
      helpers: instance({ FAKE_CLAUDE_HELPERS: holds }),
      claude: instance({ FAKE_CLAUDE_DUMP: dump }),
    },
  }));
  await boot(false);
  await newBot("claude", "Ann");
}, 40_000);

async function boot(inTeam: boolean) {
  const hook = join(home, "member.mjs");
  if (inTeam) writeFileSync(hook, [
    "import { TeamReports } from " + JSON.stringify(pathToFileURL(join(SERVER_DIR, "team-reports.ts")).href) + ";",
    "import { TEAM_REPORT_RULE } from " + JSON.stringify(pathToFileURL(join(SERVER_DIR, "team-report-intent.ts")).href) + ";",
    "TeamReports.prototype.prompt = () => TEAM_REPORT_RULE;",
  ].join("\n"));
  child = spawn(process.execPath, ["--import", new URL("./testing/single-turn-hook.ts", import.meta.url).href, ...(inTeam ? ["--import", pathToFileURL(hook).href] : []), join(SERVER_DIR, "index.ts")], {
    cwd: ROOT,
    env: {
      ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"].flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : []))),
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, "AppData", "Roaming"),
      LOCALAPPDATA: join(home, "AppData", "Local"),
      OMB_PORT: String(PORT),
      OMB_DATA_DIR: join(home, ".orbit"),
      GLIMMER_BASE_URL: "http://127.0.0.1:1",
      OMB_TEAM_REPORTS: "1",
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
  await stopHarness(child);
  await terminal?.close();
  removeTestData(home);
});


const words = (text: string) => (text.match(/\S+/g) ?? []).length;
const turn = async (marker: string) => {
  await poll(() => sent(marker).length).toBe(1);
  const { systemPrompt, text } = sent(marker)[0]!;
  return { system: words(systemPrompt), text: words(text), rule: /report_issue/.test(systemPrompt + text) };
};
const counted: Record<string, unknown> = {};

describe.each([false, true])("words per turn, in a team = %s", team => {
  const tag = team ? "second" : "first";
  beforeAll(async () => {
    if (!team) return;
    await stopHarness(child);
    await boot(true);
  }, 60_000);
  afterAll(() => { console.log("Words per turn", tag, JSON.stringify(counted)); });

  it("counts a plain turn, a turn beside a helper, the wake for its report and a group turn", async () => {
    const bot = await newBot("helpers", "Fern" + tag);
    const other = await newBot("claude", "Reed" + tag);
    await say(other.id, "water the plants " + tag);
    counted.plain = await turn("water the plants " + tag);
    await settled(other.id);
    const env = JSON.parse(readFileSync(dump, "utf8")).mcpConfig.mcpServers.agents.env;
    const tools = await listAgentsTools(env);
    counted.tools = { number: tools.length, words: words(tools.map(tool => tool.name + " " + tool.description + " " + JSON.stringify(tool.inputSchema)).join(" ")), letters: JSON.stringify(tools).length };
    const room = await newRoom("Field " + tag, [other.id, bot.id]);
    await post(room.id, "@Reed" + tag + " open the gate " + tag);
    counted.group = await turn("open the gate " + tag);
    await settled(other.id, room.id);
    await holdOneOnOne(bot, "helper-" + tag);
    await poll(() => existsSync(join(holds, "helper-" + tag + ".result"))).toBe(true);
    open("helper-" + tag);
    await settled(bot.id);
    await say(bot.id, "how is the harvest " + tag);
    counted.besideHelper = await turn("how is the harvest " + tag);
    await settled(bot.id);
    const panes = (await api("GET", "/api/terminal/pane-counts")).body;
    await terminal.report(panes.threads[bot.threadId][0].sessionId, "DONE field branch=x sha=y dirty=no\nField proof " + tag);
    counted.helperReport = await turn("Field proof " + tag);
    await settled(bot.id);
  }, 90_000);

  it("gives the report rule to the turn that asks for it and to no other", async () => {
    const bot = await newBot("claude", "Sage" + tag);
    await say(bot.id, "The list is empty " + tag + ". 에디에게 보내줘");
    const asks = await turn("The list is empty " + tag);
    await settled(bot.id);
    await say(bot.id, "My note " + tag + ' says "에디에게 보내줘" today');
    const quoted = await turn("My note " + tag);
    await settled(bot.id);
    const room = await newRoom("Barn " + tag, [bot.id]);
    await post(room.id, "@Sage" + tag + " The barn is empty " + tag + ". 에디에게 보내줘");
    const inGroup = await turn("The barn is empty " + tag);
    await settled(bot.id, room.id);
    Object.assign(counted, { asks, inGroup });
    expect({ asks: asks.rule, quoted: quoted.rule, inGroup: inGroup.rule }).toEqual({ asks: team, quoted: false, inGroup: team });
  }, 60_000);

  it("gives the report rule to a request typed while the bot is busy", async () => {
    const bot = await newBot("claude", "Basil" + tag);
    const marker = "The shed is empty " + tag;
    await holdOneOnOne(bot, "busy-" + tag);
    await say(bot.id, marker + ". 에디에게 보내줘");
    const live = await poll(() => sent(marker).length, 8_000).toBe(1).then(() => true, () => false);
    open("busy-" + tag);
    const late = await turn(marker);
    const held = sent("hold:busy-" + tag)[0]!;
    counted.typedWhileBusy = { live, samePid: sent(marker)[0]!.pid === held.pid, rule: late.rule || (live && /report_issue/.test(held.systemPrompt + held.text)) };
    await settled(bot.id);
    expect(counted.typedWhileBusy).toMatchObject({ rule: team });
  }, 60_000);

  if (team) {
    const ASK = "The list is empty. 에디에게 보내줘";

    async function request(name: string, busy: boolean, group: boolean) {
      const bot = await newBot("claude", name);
      const mark = "mark-" + name;
      const room = group ? await newRoom(name + " room", [bot.id]) : undefined;
      const path = room ? "/api/groups/" + room.id + "/messages" : "/api/bots/" + bot.id + "/messages";
      const at = room ? "@" + name + " " : "";
      const from = sent("").length;
      if (busy) {
        expect((await api("POST", path, { text: at + "hold:" + name + " keep working" })).status).toBe(202);
        await poll(() => sent("hold:" + name).length > 0).toBe(true);
      }
      const result = await api("POST", path, { text: at + mark + " " + ASK });
      expect(result.status, JSON.stringify(result.body)).toBe(202);
      const live = busy && Boolean(result.body.steered ?? result.body.message?.steered);
      if (live) await poll(() => sent(mark).length > 0).toBe(true);
      if (busy) writeFileSync(join(holds, name), "");
      await poll(() => sent(mark).length > 0).toBe(true);
      await poll(async () => (await botOf(bot.id)).busy || Boolean(room && (await groupOf(room.id)).working)).toBe(false);
      const lines = sent("").slice(from);
      const rule = TEAM_REPORT_RULE.trim();
      counted[name] = lines.map(line => (line.systemPrompt + line.text).split(rule).length - 1);
      return {
        turn: (group ? "group" : "private") + (busy ? ", busy" : ", idle"),
        ruleInInstructions: lines.some((line) => line.systemPrompt.includes(rule)), ruleInTexts: lines.some((line) => line.text.includes(rule)),
      };
    }

    it("tells the bot what the words mean, idle or busy", async () => {
      const seen = [await request("Ann", false, false), await request("Ben", true, false), await request("Cal", false, true), await request("Dan", true, true)];
      for (const row of seen) expect.soft(row.ruleInInstructions || row.ruleInTexts, row.turn).toBe(true);
    }, 150_000);
  }
});
