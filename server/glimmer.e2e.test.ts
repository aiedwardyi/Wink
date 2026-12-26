// A normal bot on Glimmer over the real server: a small start, and a chat as long as its own server allows.
import type { ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { modelChipText } from "../src/lib/model-chip.ts";
import { estimateContextTokens } from "./context-compaction.ts";
import { applyPicks } from "./picks.ts";
import type { Message } from "./store.ts";
import { harnessFetch, spawnHarness, stopHarness } from "./testing/harness-auth.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const CLI = join(import.meta.dirname, "testing", "fake-claude-cli.ts");
const BASE = `http://127.0.0.1:${18_800 + Math.floor(Math.random() * 10_000)}`;
const LONG = "The harbor crew counted every crate twice. ".repeat(230);
let room = 16_384;
let served = (): string | Promise<string> => "muse-15";
const glimmer = createServer(async (request, response) => {
  const body = request.url === "/props" ? { default_generation_settings: { n_ctx: room } } : { data: [{ id: await served() }] };
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(body));
});
let home: string;
let child: ChildProcess;

const api = async (method: string, path: string, body?: object): Promise<any> => {
  const res = await harnessFetch(`${BASE}${path}`, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) });
  expect(res.status, path).toBeLessThan(300);
  return res.json();
};
const toJennova = (id: string) => api("PATCH", `/api/bots/${id}`, { modelSelection: { instanceId: "glimmer", model: "glimmer-1.5" } });
const toOther = async (id: string) => {
  rmSync(join(home, "signed-out.json"), { force: true });
  await api("GET", "/api/instances?refresh=1");
  await api("PATCH", `/api/bots/${id}`, { modelSelection: { instanceId: "other", model: "claude-opus-5-6" } });
};
const newBot = async () => {
  const { bot } = await api("POST", "/api/bots", { name: "Pixel" });
  await toJennova(bot.id);
  return bot.id as string;
};
const turns = () => readFileSync(join(home, "prompts.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
const send = async (id: string, text: string) => {
  await api("POST", `/api/bots/${id}/messages`, { text });
  await vi.waitFor(async () => {
    const bot = (await api("GET", "/api/bots?messages=200")).bots.find((row: { id: string }) => row.id === id);
    expect(bot.busy).toBe(false);
    expect(bot.messages.at(-1).role).toBe("bot");
  }, { timeout: 20_000, interval: 50 });
  return turns().at(-1);
};
const aloneAndInAGroup = async () => {
  const id = await newBot();
  const { group } = await api("POST", "/api/groups", { name: "Dock", memberIds: [id, await newBot()], setup: { bulletin: "", defaultResponder: { kind: "member", botId: id } } });
  return [["bots", id], ["groups", group.id]].map(([list, chat]) => {
    const row = async () => (await api("GET", "/api/bots?messages=200"))[list!].find((entry: { id: string }) => entry.id === chat);
    return {
      say: (text: string) => api("POST", `/api/${list}/${chat}/messages`, { text }),
      stop: () => api("POST", `/api/${list}/${chat}/interrupt`, {}),
      answered: () => vi.waitFor(async () => {
        const { busy, messages } = await row();
        const { role, turnEnd } = messages.findLast(({ kind }: Message) => kind === "text");
        // a group is never busy: its answer says itself that the turn is over
        expect([role, busy ?? !turnEnd]).toEqual(["bot", false]);
      }, { timeout: 20_000, interval: 50 }),
      ends: (error: string) => vi.waitFor(async () => expect((await row()).messages.at(-1).tool?.name).toBe(`error: ${error}`), { timeout: 20_000, interval: 50 }),
    };
  });
};
const shortened = async (id: string) => (await api("GET", "/api/bots?messages=200")).bots.find((row: { id: string }) => row.id === id).messages.some((row: { kind?: string }) => row.kind === "compaction");

beforeAll(async () => {
  await new Promise<void>((resolve) => glimmer.listen(0, "127.0.0.1", resolve));
  home = createFixtureHome("omb-glimmer-e2e-");
  mkdirSync(join(home, ".orbit"), { recursive: true });
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances: { glimmer: {
    driver: "glimmerAgent",
    environment: {
      GLIMMER_BASE_URL: `http://127.0.0.1:${(glimmer.address() as AddressInfo).port}/v1`, OPENMAUSBOT_PROBE_LOCAL_INJECT: "1",
      FAKE_CLAUDE_PROMPT_LOG: join(home, "prompts.ndjson"),
    },
    config: { cli: `"${process.execPath}" "${CLI}"` },
  }, mute: {
    driver: "glimmerAgent",
    environment: { GLIMMER_BASE_URL: `http://127.0.0.1:${(glimmer.address() as AddressInfo).port}/v1`, OPENMAUSBOT_PROBE_LOCAL_INJECT: "1", FAKE_CLAUDE_REPLY_FIXTURE: join(home, "mute.json") },
    config: { cli: `"${process.execPath}" "${CLI}"` },
  }, full: {
    driver: "glimmerAgent",
    environment: {
      GLIMMER_BASE_URL: `http://127.0.0.1:${(glimmer.address() as AddressInfo).port}/v1`, OPENMAUSBOT_PROBE_LOCAL_INJECT: "1",
      FAKE_CLAUDE_PROMPT_LOG: join(home, "prompts.ndjson"), FAKE_CLAUDE_MODE: "usage-calls", FAKE_CLAUDE_USAGE: join(home, "usage.json"),
    },
    config: { cli: `"${process.execPath}" "${CLI}"` },
  }, other: {
    driver: "claudeAgent",
    environment: { FAKE_CLAUDE_PROMPT_LOG: join(home, "prompts.ndjson"), FAKE_CLAUDE_AUTH_FILE: join(home, "signed-out.json") },
    config: { cli: `"${process.execPath}" "${CLI}"` },
  } } }));
  writeFileSync(join(home, "mute.json"), JSON.stringify([{ type: "assistant", message: { id: "hm", content: [{ type: "thinking", thinking: "Hm." }] } }, { type: "result", is_error: false, result: "", total_cost_usd: 0 }]));
  // signed out until a test needs it, so a new bot does not start on it
  writeFileSync(join(home, "signed-out.json"), JSON.stringify({ loggedIn: false }));
  // As a PC saved it while the AI was still called Glimmer.
  writeFileSync(join(home, ".orbit", "bots.json"), JSON.stringify([{
    id: "saved", threadId: "saved", name: "Pearl", title: "", description: "", notifications: false, color: "blue", unread: false,
    modelSelection: { instanceId: "glimmer", model: "glimmer-1.5" }, resumeCursors: {},
  }, {
    id: "old", threadId: "old", name: "Harbor", title: "", description: "", notifications: false, color: "blue", unread: false,
    modelSelection: { instanceId: "other", model: "claude-opus-5-6" }, resumeCursors: {},
  }]));
  writeFileSync(join(home, ".orbit", "messages-saved.json"), JSON.stringify({ activeLeafId: "a", messages: [
    { id: "q", at: 1, parentId: null, role: "user", kind: "text", text: "Which boat is ours?" },
    { id: "a", at: 2, parentId: "q", role: "bot", kind: "text", text: "The blue one." },
  ] }));
  writeFileSync(join(home, ".orbit", "messages-old.json"), JSON.stringify({ activeLeafId: "a5", messages: [
    { id: "q", at: 1, parentId: null, role: "user", kind: "text", text: "Which boat is ours?" },
    { id: "s", at: 2, parentId: "q", role: "bot", kind: "compaction", compaction: {
      v: 1, summary: "The crew keeps a blue boat and counts its crates. ".repeat(320), coveredThroughId: "q", firstKeptId: null, contextWindow: 200_000, estimatedTokensBefore: 30, sourceMessageCount: 1,
    } },
    ...Array.from({ length: 6 }, (_, day) => [
      { id: `q${day}`, at: 3 + day * 2, parentId: day ? `a${day - 1}` : "s", role: "user", kind: "text", text: `Day ${day}: ${LONG}` },
      { id: `a${day}`, at: 4 + day * 2, parentId: `q${day}`, role: "bot", kind: "text", text: `Day ${day} is noted.` },
    ]).flat(),
  ] }));
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, OMB_PORT: new URL(BASE).port, OMB_TERMINAL_URL: "http://127.0.0.1:9", OMB_TERMINAL_TOKEN: "terminal" };
  for (const key of ["PATH", "SystemRoot", "TEMP", "TMP"]) if (process.env[key]) env[key] = process.env[key];
  child = spawnHarness(process.execPath, [join(import.meta.dirname, "index.ts")], { cwd: join(import.meta.dirname, ".."), env, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr!.on("data", (chunk) => (stderr += chunk));
  child.stdout!.resume();
  await vi.waitFor(async () => {
    if (child.exitCode !== null) throw new Error(stderr.slice(-2000));
    expect((await api("GET", "/api/instances")).instances.find((row: { instanceId: string }) => row.instanceId === "glimmer")?.snapshot.state).toBe("available");
  }, { timeout: 30_000, interval: 150 });
}, 40_000);
afterAll(async () => {
  await stopHarness(child);
  await new Promise((resolve) => glimmer.close(resolve));
  removeTestData(home);
});

it("opens a bot saved under the old name, chat and all, and calls it Jennova", async () => {
  const { modelSelection, messages } = (await api("GET", "/api/bots?messages=200")).bots.find((row: { id: string }) => row.id === "saved");
  expect(modelSelection).toEqual({ instanceId: "glimmer", model: "glimmer-1.5" });
  expect(messages.map((row: { text: string }) => row.text)).toEqual(["Which boat is ours?", "The blue one."]);
  const instance = (await api("GET", "/api/instances")).instances.find((row: { instanceId: string }) => row.instanceId === modelSelection.instanceId);
  expect([instance.displayName, modelChipText({ instance, model: modelSelection.model }, (key) => key)]).toEqual(["Jennova", "Jennova 0.1"]);
  expect(instance.models.options[0].builtOn).toBe("Muse Glimmer 1.5");
  expect((await send("saved", "And whose is the red one?")).systemPrompt).toContain("Pearl");
}, 60_000);

it("starts with its four tools and no word about others", async () => {
  const id = await newBot();
  const { argv, systemPrompt } = await send(id, "hello");
  expect(argv[argv.indexOf("--tools") + 1]).toBe("Bash,Read,Edit,Write");
  // the Allow or Deny card stays
  expect(argv[argv.indexOf("--allowedTools") + 1]).toBe("mcp__ogb");
  expect(systemPrompt).toContain("Pixel");
  for (const part of ["Your AI model is Jennova 0.1. It runs on this PC and is built on Muse Glimmer 1.5.", "## Compact Instructions"]) expect(systemPrompt).toContain(part);
  const { tasks } = (await api("GET", "/api/bots?messages=200")).bots.find((row: { id: string }) => row.id === id);
  expect(tasks[0].usage).toMatchObject({ costUsd: 0, turns: 1, input: expect.any(Number), output: 5 });
  expect(systemPrompt).not.toMatch(/harness_playbook|mcp__|\b(?:close the card|ask_user|ask_bot|board_\w+|request_credential|web_read|no_reply_needed|Match the model)\b/);
}, 60_000);

it("answers a tagged group as on any line, without a card, a vote or a second question, and never starts a new bot", async () => {
  const memberIds = [await newBot(), await newBot()];
  await send(memberIds[0]!, "hello");
  const asked = turns().length;
  const { group } = await api("POST", "/api/groups", { name: "Trip", memberIds, setup: { bulletin: "", defaultResponder: { kind: "everyone" } } });
  await api("POST", `/api/groups/${group.id}/messages`, { text: "@everyone Tea or coffee?" });
  const rows = await vi.waitFor(async () => {
    const { messages }: { messages: Message[] } = (await api("GET", "/api/bots?messages=200")).groups.find((row: { id: string }) => row.id === group.id);
    expect(messages.filter((row) => row.role === "bot" && row.turnEnd)).toHaveLength(2);
    return messages;
  }, { timeout: 20_000, interval: 50 });
  expect(rows.filter(({ council, vote }) => council || vote)).toEqual([]);
  expect(turns()).toHaveLength(asked + 2);
  expect((await api("POST", "/api/bots", { name: "Nova" })).bot.modelSelection.instanceId).toBe("");
}, 60_000);

it("says so where a person asked and it ended without a word, alone and in a group", async () => {
  const id = await newBot();
  await api("PATCH", `/api/bots/${id}`, { modelSelection: { instanceId: "mute", model: "glimmer-1.5" } });
  const { group } = await api("POST", "/api/groups", { name: "Quiet", memberIds: [id, await newBot()], setup: { bulletin: "", defaultResponder: { kind: "member", botId: id } } });
  await api("POST", `/api/bots/${id}/messages`, { text: "hello" });
  const last = async (list: "bots" | "groups", row: string) => (await api("GET", "/api/bots?messages=200"))[list].find((entry: { id: string }) => entry.id === row).messages.at(-1);
  await vi.waitFor(async () => expect((await last("bots", id)).tool?.name).toBe("error: Jennova stopped this reply on its own"), { timeout: 20_000, interval: 50 });
  await api("POST", `/api/groups/${group.id}/messages`, { text: "@Pixel hello" });
  await vi.waitFor(async () => expect((await last("groups", group.id)).tool?.name).toBe("error: Jennova stopped this reply on its own"), { timeout: 20_000, interval: 50 });
}, 60_000);

it("never hears a message stopped while its server is still being asked, alone and in a group", async () => {
  for (const { say, stop, answered } of await aloneAndInAGroup()) {
    let questions = 0;
    served = () => { questions += 1; return "muse-15"; };
    await say("hello");
    await answered();
    const heard = turns().length;
    // the last question before its turn starts is where a Stop could get lost
    const reply = await new Promise<(id: string) => void>((last) => {
      served = () => (--questions ? "muse-15" : new Promise(last));
      void say("Count the red crates");
    });
    await stop();
    served = () => "muse-15";
    reply("muse-15");
    await say("And the blue ones?");
    await answered();
    expect(turns()).toHaveLength(heard + 1);
  }
}, 60_000);

it("says at once that its server is gone and goes on when it is back, alone and in a group", async () => {
  for (const { say, answered, ends } of await aloneAndInAGroup()) {
    served = () => "something-else";
    await say("hello");
    await ends("Jennova is not running on this PC");
    served = () => "muse-15";
    await say("hello again");
    await answered();
  }
}, 60_000);

it("fits a bot's long notes in its own small room and leaves them whole for another AI", async () => {
  const id = await newBot();
  const memory = join(home, ".orbit", "workspaces", id, "memory");
  const rule = (at: number) => `- Rule ${at}: ${"count every crate twice and write the number on its lid. ".repeat(3)}(noted 2026-10-02)`;
  const notes = `# Memory\n${Array.from({ length: 110 }, (_, at) => rule(at)).join("\n")}`;
  mkdirSync(memory, { recursive: true });
  writeFileSync(join(memory, "..", "MEMORY.md"), `${notes}\n`);
  writeFileSync(join(memory, "decisions.md"), applyPicks("", Array.from({ length: 150 }, (_, at) => ({ kind: "pick" as const, at: Date.UTC(2026, 9, 3, 0, at), key: `lid of crate ${at}`, picked: `Paint number ${at} from the long color list`, said: "that one" })))!.text);
  const own = (await send(id, "hello")).systemPrompt;
  expect(Buffer.byteLength(own)).toBeLessThan(room * 1.5);
  for (const part of ["You are Pixel", rule(0), rule(109), "Paint number 149 "]) expect(own).toContain(part);
  await toOther(id);
  const whole = (await send(id, "hello")).systemPrompt;
  expect(whole).toContain(notes);
  expect(whole.match(/Paint number/g)).toHaveLength(150);
}, 60_000);

it("hands over what fits of an old chat, goes on in it without a summary, and leaves it whole for another AI", async () => {
  await toOther("old");
  expect((await send("old", "hello")).text.split(LONG)).toHaveLength(7);
  await toJennova("old");
  const { systemPrompt, text } = await send("old", "hello");
  expect(estimateContextTokens([{ text: systemPrompt }, { text }])).toBeLessThan(room / 2);
  expect(text).toContain("Day 5:");
  expect((await send("old", "And today?")).text).not.toContain("Day 5:");
  await toOther("old");
  expect((await send("old", "hello")).text.split(LONG)).toHaveLength(7);
}, 60_000);

it("starts a new session with the chat before its own is full, not at every message", async () => {
  const { bot } = await api("POST", "/api/bots", { name: "Pixel" });
  await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "full", model: "glimmer-1.5" } });
  const holds = (first: number, last: number) => writeFileSync(join(home, "usage.json"), JSON.stringify({ first, last, window: room }));
  // its answer of 130 tokens fills the first half
  holds(5_500, 8_100);
  await send(bot.id, "Which boat is ours?");
  holds(8_000, 8_700);
  expect((await send(bot.id, "And the red one?")).text).toContain("Which boat is ours?");
  expect((await send(bot.id, "And the green one?")).text).not.toContain("Which boat is ours?");
}, 60_000);

it("hears so much of a long group talk that its room has space for an answer", async () => {
  const memberIds = [await newBot(), await newBot()];
  const { group } = await api("POST", "/api/groups", { name: "Harbor", memberIds, setup: { bulletin: "", defaultResponder: { kind: "everyone" } } });
  for (const [line, words] of [LONG, LONG, "hello"].entries()) {
    await api("POST", `/api/groups/${group.id}/messages`, { text: `@everyone ${words}` });
    await vi.waitFor(async () => {
      const { messages }: { messages: Message[] } = (await api("GET", "/api/bots?messages=200")).groups.find((row: { id: string }) => row.id === group.id);
      expect(messages.filter((row) => row.role === "bot" && row.turnEnd)).toHaveLength(2 * (line + 1));
    }, { timeout: 20_000, interval: 50 });
  }
  expect(estimateContextTokens([{ text: turns().at(-1).text }])).toBeLessThan(room * 0.3);
}, 60_000);

it("keeps a longer chat whole from the first message after its server got more room", async () => {
  const [small, grown] = [await newBot(), await newBot()];
  for (const id of [small, grown]) for (let line = 0; line < 3; line += 1) await send(id, `${line} ${LONG}`);
  await send(small, `3 ${LONG}`);
  expect(await shortened(small)).toBe(true);
  room = 32_768;
  await send(grown, `3 ${LONG}`);
  expect(await shortened(grown)).toBe(false);
  expect((await api("GET", "/api/instances")).instances.find((row: { instanceId: string }) => row.instanceId === "glimmer").models.options[0].contextWindow).toBe(32_768);
}, 120_000);
