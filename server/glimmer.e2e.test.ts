// A normal bot on Glimmer over the real server: a small start, and a chat as long as its own server allows.
import type { ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { modelChipText } from "../src/lib/model-chip.ts";
import type { Message } from "./store.ts";
import { harnessFetch, spawnHarness, stopHarness } from "./testing/harness-auth.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const CLI = join(import.meta.dirname, "testing", "fake-claude-cli.ts");
const BASE = `http://127.0.0.1:${18_800 + Math.floor(Math.random() * 10_000)}`;
const LONG = "The harbor crew counted every crate twice. ".repeat(230);
let room = 16_384;
const glimmer = createServer((request, response) => {
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(request.url === "/props" ? { default_generation_settings: { n_ctx: room } } : { data: [{ id: "muse-15" }] }));
});
let home: string;
let child: ChildProcess;

const api = async (method: string, path: string, body?: object): Promise<any> => {
  const res = await harnessFetch(`${BASE}${path}`, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) });
  expect(res.status, path).toBeLessThan(300);
  return res.json();
};
const newBot = async () => {
  const { bot } = await api("POST", "/api/bots", { name: "Pixel" });
  await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "glimmer", model: "glimmer-1.5" } });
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
  } } }));
  // As a PC saved it while the AI was still called Glimmer.
  writeFileSync(join(home, ".orbit", "bots.json"), JSON.stringify([{
    id: "saved", threadId: "saved", name: "Pearl", title: "", description: "", notifications: false, color: "blue", unread: false,
    modelSelection: { instanceId: "glimmer", model: "glimmer-1.5" }, resumeCursors: {},
  }]));
  writeFileSync(join(home, ".orbit", "messages-saved.json"), JSON.stringify({ activeLeafId: "a", messages: [
    { id: "q", at: 1, parentId: null, role: "user", kind: "text", text: "Which boat is ours?" },
    { id: "a", at: 2, parentId: "q", role: "bot", kind: "text", text: "The blue one." },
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
