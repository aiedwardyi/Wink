// A resting choice a message needs reaches the running turn, or the next message when no tool call came after the look, over the real server and driver.
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { backNow, parseResting, pickMark, renderResting, restingItems, type RestLine, type RestNight } from "./note-rest.ts";
import { applyPicks, currentPicks } from "./picks.ts";
import { sessionSystemFile } from "./session-system.ts";
import { harnessFetch, spawnHarness, stopHarness } from "./testing/harness-auth.ts";
import { freePort } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const FAKE_CLAUDE = join(import.meta.dirname, "testing", "fake-claude-cli.ts");
const ENGINES = {
  claude: { model: "claude-fake" },
  codex: { model: "gpt-5.5", driver: "codex", cli: "fake-codex-app-server.ts", env: {} },
  gemini: { model: "gemini-3-pro", driver: "antigravityAgent", cli: "fake-agy-cli.ts", env: {} },
  grok: { model: "grok-4.6", driver: "grokAgent", cli: "fake-acp-cli.ts", env: { FAKE_ACP_MODE: "happy" } },
  muse: { model: "muse-spark-1.3", driver: "museAgent", cli: "fake-msp-cli.ts", env: { META_API_KEY: "fixture-meta-key" } },
};
type Engine = keyof typeof ENGINES;
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const AT = Date.now() - 40 * 24 * 60 * 60_000;
const TIMELINE = applyPicks("", [
  { kind: "pick", key: "House style", picked: `Always a sidebar of 240 px and a card that is round. ${"plain words ".repeat(30)}`, said: "plain", at: AT - 60_000 },
  { kind: "pick", key: "Sidebar width", picked: "240 px", said: "240 px", at: AT },
  { kind: "pick", key: "Card corners", picked: "Round", said: "Round", at: AT + 60_000 },
])!.text;
const LINES = currentPicks(TIMELINE).filter(({ key }) => key !== "House style").map((entry): RestLine => ({ kind: "pick", id: entry.id, text: `${entry.key}: ${entry.picked}`, why: "small-unused", back: false, mark: pickMark(entry) }));
const NOTE = "- Test phone is the old one with the cracked corner";
const NIGHT = { runId: "night-1", at: AT + 120_000, lines: LINES };
let home: string;
let child: ChildProcess;
const at = (name: string) => join(home, name);
const rows = (name: string) => existsSync(at(name)) ? readFileSync(at(name), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];

const api = async (method: string, path: string, body?: object): Promise<any> => {
  const res = await harnessFetch(`${BASE}${path}`, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) });
  expect(res.status, path).toBeLessThan(300);
  return res.json();
};
const memory = (botId: string, name: string) => join(home, ".orbit", "workspaces", botId, "memory", name);
const resting = (botId: string) => restingItems(TIMELINE, "", parseResting(readFileSync(memory(botId, "resting.md"), "utf8"))!).map(({ text }) => text);
/** As the app does it after a night: the lookup learns what the list says now. */
const lists = async (botId: string, nights: RestNight[]) => {
  writeFileSync(memory(botId, "resting.md"), renderResting(nights));
  const { text } = await api("GET", `/api/bots/${botId}/memory`);
  await api("PUT", `/api/bots/${botId}/memory`, { text });
};
const newBot = async (engine: Engine = "claude") => {
  const { bot } = await api("POST", "/api/bots", { name: "Pixel" });
  await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: engine, model: ENGINES[engine].model } });
  mkdirSync(memory(bot.id, ""), { recursive: true });
  writeFileSync(memory(bot.id, "decisions.md"), TIMELINE);
  const live = at(".orbit/dream-live.json");
  const { bots } = existsSync(live) ? JSON.parse(readFileSync(live, "utf8")) : { bots: {} };
  writeFileSync(live, JSON.stringify({ bots: { ...bots, [bot.id]: "live" } }));
  await lists(bot.id, [NIGHT]);
  return bot as { id: string; threadId: string };
};
const says = (text: string) => ({ type: "assistant", message: { id: `msg-${text}`, model: "claude-fake", content: [{ type: "text", text }] } });
const plays = (text: string, ...before: object[]) => writeFileSync(at("reply.json"), JSON.stringify([...before, says(text), { type: "result", is_error: false, stop_reason: "end_turn", total_cost_usd: 0.01 }]));
const shown = async (id: string) => (await api("GET", "/api/bots?messages=200")).bots.find((bot: any) => bot.id === id);
const send = async (bot: { id: string }, text: string, answer: string, ...before: object[]) => {
  plays(answer, ...before);
  await api("POST", `/api/bots/${bot.id}/messages`, { text });
  await vi.waitFor(async () => {
    const now = await shown(bot.id);
    expect(now.busy).toBe(false);
    expect(now.messages.at(-1).text).toBe(answer);
  }, { timeout: 20_000, interval: 50 });
  return rows("prompts.ndjson").at(-1).text as string;
};
const finds = (sure: string[]) => {
  const list = LINES.map(({ text }) => text);
  writeFileSync(at("helper.txt"), JSON.stringify({ sure: sure.map((text) => list.indexOf(text) + 1), maybe: [] }));
};
const given = () => rows("given.ndjson").flatMap((answers) => answers.flatMap(({ response }: any) => response.hookSpecificOutput?.additionalContext ?? []));

beforeAll(async () => {
  home = createFixtureHome("omb-rest-back-");
  mkdirSync(at(".orbit"), { recursive: true });
  mkdirSync(at(".grok"), { recursive: true });
  writeFileSync(at(".grok/auth.json"), JSON.stringify({ account: { key: "test-key" } }));
  const others = Object.fromEntries(Object.entries(ENGINES).flatMap(([id, spec]) => "driver" in spec ? [[id, {
    driver: spec.driver,
    environment: {
      ...spec.env, FAKE_TURN_LOG: at(`${id}.ndjson`), FAKE_CODEX_TURN_LOG: at(`${id}.ndjson`),
      FAKE_AGY_RESUME_FAIL_FILE: at("missing"), FAKE_CODEX_DUMP: at("calls.json"),
    },
    config: { cli: `"${process.execPath}" "${join(import.meta.dirname, "testing", spec.cli)}"`, fullAuto: true },
  }]] : []));
  writeFileSync(at(".orbit/config.json"), JSON.stringify({ instances: { ...others, claude: {
    driver: "claudeAgent",
    environment: { FAKE_CLAUDE_REPLY_FIXTURE: at("reply.json"), FAKE_CLAUDE_PROMPT_LOG: at("prompts.ndjson"), FAKE_CLAUDE_COMPACT_LOG: at("given.ndjson"), FAKE_CLAUDE_HELPER_REPLY: at("helper.txt") },
    config: { cli: `"${process.execPath}" "${FAKE_CLAUDE}"`, permissionMode: "bypassPermissions" },
  } } }));
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, OMB_PORT: String(PORT) };
  for (const key of ["PATH", "SystemRoot", "TEMP", "TMP"]) if (process.env[key]) env[key] = process.env[key];
  child = spawnHarness(process.execPath, [join(import.meta.dirname, "index.ts")], { cwd: join(import.meta.dirname, ".."), env, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr!.on("data", (chunk) => (stderr += chunk));
  child.stdout!.resume();
  await vi.waitFor(async () => {
    if (child.exitCode !== null) throw new Error(stderr.slice(-2000));
    expect((await harnessFetch(`${BASE}/api/health`)).ok).toBe(true);
  }, { timeout: 30_000, interval: 150 });
}, 40_000);
afterAll(async () => {
  await stopHarness(child);
  removeTestData(home);
});

it("reaches the running turn with a tool call, leaves the list, and shows no line in the chat", async () => {
  const bot = await newBot();
  finds(["Sidebar width: 240 px"]);
  const before = given().length;
  expect(await send(bot, "set the sidebar width", "done", { tool_hook: { tool_name: "Read", until: true } })).not.toContain("240 px");
  expect(given().slice(before)).toEqual([expect.stringMatching(/^\[Wink recall: .*\n- [\d-]+: Sidebar width: 240 px$/s)]);
  await vi.waitFor(() => expect(resting(bot.id)).toEqual(["Card corners: Round"]), { timeout: 5_000 });
  finds([]);
  expect(await send(bot, "thanks", "welcome")).not.toContain("240 px");
  expect((await shown(bot.id)).messages.filter((row: any) => row.kind !== "note" && row.text !== undefined).slice(-4).map((row: any) => row.text)).toEqual(["set the sidebar width", "done", "thanks", "welcome"]);
  expect(JSON.stringify((await shown(bot.id)).messages)).not.toContain("Wink recall");
}, 60_000);

it("rides in front of the next message, once, when the answer was done first", async () => {
  const bot = await newBot();
  finds(["Card corners: Round"]);
  await send(bot, "draw the card", "drawn");
  await vi.waitFor(() => expect(resting(bot.id)).toEqual(["Sidebar width: 240 px"]), { timeout: 10_000 });
  finds([]);
  expect(await send(bot, "one more", "drawn again")).toMatch(/Wink recall.*- [\d-]+: Card corners: Round.*Current message:\s+one more/s);
  expect(await send(bot, "thanks", "welcome")).not.toContain("Card corners");
}, 60_000);

it("restores everything at switch-off and before a missed switch's first message without a helper or a chat line", async () => {
  const bot = await newBot();
  const notes = memory(bot.id, "../MEMORY.md");
  const kept = "# Notes\n- Recipes are written in grams\n";
  writeFileSync(notes, kept);
  await api("PATCH", `/api/bots/${bot.id}`, { memoryNotes: false });
  expect(resting(bot.id)).toEqual([]);
  writeFileSync(memory(bot.id, "resting.md"), renderResting([NIGHT]));
  const prompt = await talk(bot, "claude")("how wide is the bar");
  expect(prompt).toContain("240 px");
  expect(readFileSync(notes, "utf8")).toBe(kept);
  expect(resting(bot.id)).toEqual([]);
  expect(JSON.stringify((await shown(bot.id)).messages)).not.toMatch(/Wink recall|older choices rest|240 px/);
  expect(rows("helper.txt.asked").filter((prompt: string) => prompt.includes("no longer load by themselves") && prompt.includes("how wide is the bar"))).toEqual([]);
}, 60_000);

it("reaches a bot at work in a group", async () => {
  const bot = await newBot();
  finds(["Sidebar width: 240 px"]);
  const { group } = await api("POST", "/api/groups", { name: "Team room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  const before = given().length;
  plays("set in the room", { tool_hook: { tool_name: "Read", until: true } });
  await api("POST", `/api/groups/${group.id}/messages`, { text: "set the sidebar width" });
  await vi.waitFor(() => expect(given().slice(before)).toEqual([expect.stringContaining(": Sidebar width: 240 px")]), { timeout: 20_000 });
  await vi.waitFor(() => expect(resting(bot.id)).toEqual(["Card corners: Round"]), { timeout: 20_000 });
}, 60_000);

const talk = (bot: { id: string }, engine: Engine) => {
  plays("done");
  let replies = 0;
  return async (text: string) => {
    replies += 1;
    await api("POST", `/api/bots/${bot.id}/messages`, { text });
    await vi.waitFor(async () => {
      const now = await shown(bot.id);
      expect(now.busy).toBe(false);
      expect(now.messages.filter((row: any) => row.role === "bot" && row.kind === "text").length).toBeGreaterThanOrEqual(replies);
    }, { timeout: 25_000, interval: 50 });
    // the small look runs on the bot's own AI, so its question can stand in the same log, before or after the turn's
    return rows(engine === "claude" ? "prompts.ndjson" : `${engine}.ndjson`).map((row) => JSON.stringify(row)).filter((row) => row.includes(text) && !row.includes("no longer load by themselves")).at(-1)!;
  };
};

it.each(Object.keys(ENGINES) as Engine[])("tells an open chat on %s once what a night and an Undo brought back", async (engine) => {
  const bot = await newBot(engine);
  finds([]);
  const say = talk(bot, engine);
  const told = (prompt: string) => LINES.map(({ text }) => prompt.split(text).length - 1);
  expect(told(await say("draw the first card"))).toEqual([0, 0]);
  const other = { ...NIGHT, runId: "night-2", at: AT + 180_000, undoneAt: AT + 240_000, lines: LINES.slice(1) };
  await lists(bot.id, backNow([{ ...NIGHT, lines: LINES.slice(0, 1) }, other], LINES.slice(0, 1), AT + 300_000));
  const next = await say("Do the next one the same way");
  expect(told(next)).toEqual([1, 1]);
  expect(next).toMatch(/Wink recall.*Do the next one the same way/);
  expect(told(await say("and the third"))).toEqual([0, 0]);
}, 90_000);

it("sends a choice that came back once when the message asks for it", async () => {
  const bot = await newBot();
  finds([]);
  const say = talk(bot, "claude");
  const count = (prompt: string) => prompt.split("Sidebar width: ").length - 1;
  await say("draw the first card");
  await lists(bot.id, backNow([NIGHT], LINES.slice(0, 1), AT + 300_000));
  expect(count(await say("what is the sidebar width?"))).toBe(1);
  expect(count(await say("so the sidebar width is right"))).toBe(0);
}, 60_000);

it.each(Object.keys(ENGINES) as Engine[])("tells an open chat on %s once what the search told it and a night brought back", async (engine) => {
  const bot = await newBot(engine);
  finds([]);
  const say = talk(bot, engine);
  const count = (prompt: string) => prompt.split("Sidebar width: ").length - 1;
  await say("draw the first card");
  expect(count(await say("what is the sidebar width?"))).toBe(1);
  await lists(bot.id, backNow([NIGHT], LINES.slice(0, 1), AT + 300_000));
  expect(count(await say("draw the next one"))).toBe(0);
}, 90_000);

it("tells a running turn nothing its start has told, until that changes", async () => {
  const bot = await newBot();
  finds([]);
  await send(bot, "draw the first card", "drawn");
  finds(LINES.map(({ text }) => text));
  const before = given().length;
  const tool = { tool_hook: { tool_name: "Read", until: true } };
  const turn = send(bot, "what is the sidebar width?", "narrow", tool, tool);
  await vi.waitFor(() => expect(given()).toHaveLength(before + 1), { timeout: 15_000 });
  expect(given().at(-1)).toMatch(/getting them\.\]\n- [\d-]+: Card corners: Round$/);
  writeFileSync(memory(bot.id, "decisions.md"), applyPicks(TIMELINE, [{ kind: "tweak", key: "Sidebar width", said: "260 px on wide screens", at: AT + 240_000 }])!.text);
  expect(await turn).toContain("Sidebar width: 240 px");
  expect(given().slice(before + 1)).toEqual([expect.stringMatching(/getting them\.\]\n- [\d-]+: Sidebar width: 240 px \+ 260 px on wide screens$/)]);
}, 60_000);

it("starts from current notes when a held chat cannot resume", async () => {
  const bot = await newBot("gemini");
  finds([]);
  const notes = memory(bot.id, "../MEMORY.md");
  const kept = "# Notes\n- Recipes are written in grams\n";
  writeFileSync(notes, `${kept}${NOTE}\n`);
  const say = talk(bot, "gemini");
  expect(await say("make a sketch")).toContain(NOTE);
  writeFileSync(notes, kept);
  await lists(bot.id, backNow([NIGHT], LINES.slice(0, 1), AT + 300_000));
  writeFileSync(at("missing"), "");
  try {
    const fresh = await say("add the details");
    expect(fresh).toContain("Recipes are written in grams");
    expect(fresh).not.toContain(NOTE);
    expect(fresh).toContain("Sidebar width: 240 px");
  } finally {
    unlinkSync(at("missing"));
  }
  expect(await say("finish the sketch")).not.toMatch(/Recipes are written in grams|Sidebar width: 240 px|Test phone/);
}, 90_000);

it("records the notes the replacement session received when its instructions are pinned", async () => {
  const bot = await newBot("codex");
  finds([]);
  const say = talk(bot, "codex");
  const held = () => readFileSync(at(join(".orbit", "session-system", sessionSystemFile("codex", "codex-thread-1"))), "utf8");
  const notes = memory(bot.id, "../MEMORY.md");
  const kept = "# Notes\n- Recipes are written in grams\n";
  writeFileSync(notes, `${kept}${NOTE}\n`);
  await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: true });
  await say("open the map");
  expect(held()).toContain(NOTE);
  writeFileSync(notes, kept);
  await lists(bot.id, [NIGHT]);
  await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: false });
  await say("draw a route");
  const { calls } = JSON.parse(readFileSync(at("calls.json"), "utf8"));
  expect(calls).toContainEqual(expect.objectContaining({ method: "thread/resume" }));
  const system = calls.find((call: { method: string }) => call.method === "thread/start").params.developerInstructions;
  expect(system).toContain("Recipes are written in grams");
  expect(system).not.toContain(NOTE);
  expect(held()).toBe(system);
}, 90_000);

const locked = async (path: string, run: () => Promise<unknown>) => {
  const script = "$f=[System.IO.File]::Open($env:LOCKED,'Open','ReadWrite','None'); [Console]::Out.WriteLine('LOCKED'); [Console]::Out.Flush(); [void][Console]::In.ReadLine(); $f.Close()";
  const holder = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { env: { ...process.env, LOCKED: path }, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  const closed = once(holder, "close");
  try {
    expect(String((await Promise.race([once(holder.stdout, "data"), closed]))[0])).toContain("LOCKED");
    expect(() => readFileSync(path)).toThrow();
    await run();
  } finally {
    holder.stdin.end("\n");
    await closed;
  }
};

it.runIf(process.platform === "win32").each(Object.keys(ENGINES) as Engine[])("answers on %s while another program holds a notes file", async (engine) => {
  const bot = await newBot(engine);
  await api("PATCH", `/api/bots/${bot.id}`, { memoryNotes: false });
  const notes = join(home, ".orbit", "workspaces", bot.id, "MEMORY.md");
  writeFileSync(notes, "# Notes\n- Recipes are written in grams\n");
  const say = talk(bot, engine);
  await say("draw the first card");
  await lists(bot.id, backNow([NIGHT], LINES.slice(0, 1), AT + 300_000));
  for (const path of [memory(bot.id, "decisions.md"), memory(bot.id, "resting.md"), notes]) await locked(path, () => say(`next one, ${path.split(/[\\/]/).at(-1)} is held`));
  expect((await shown(bot.id)).messages.filter((row: any) => row.kind === "text" && row.role === "user")).toHaveLength(4);
}, 120_000);
