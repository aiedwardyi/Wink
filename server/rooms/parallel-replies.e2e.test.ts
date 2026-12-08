import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnHarness, harnessFetch as fetch } from "../testing/harness-auth.ts";
import { openSse } from "../testing/sse.ts";
import { createFixtureHome, removeTestData } from "../testing/test-home.ts";

const server = join(import.meta.dirname, "..");
const port = 27800 + Math.floor(Math.random() * 6_000);
const origin = `http://127.0.0.1:${port}`;
const scoutReply = "Scout says ship it";
let child: ChildProcess;
let home: string;
let prompts: string;
let stderr = "";

const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${origin}${path}`, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
};
const state = async () => (await api("GET", "/api/bots")).body;
const groupOf = async (id: string) => (await state()).groups.find((group: any) => group.id === id);
const botOf = async (id: string) => (await state()).bots.find((bot: any) => bot.id === id);
const poll = (fn: () => unknown) => expect.poll(fn, { timeout: 15_000, interval: 50 });
const open = (name: string) => writeFileSync(join(home, name), "");
const sent = (marker: string): Array<{ text: string }> => existsSync(prompts)
  ? readFileSync(prompts, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((line) => line.text.includes(marker))
  : [];
const replies = (group: any) => group.messages.filter((row: any) => row.role === "bot" && row.kind === "text" && !row.summarized);

async function bot(name: string, instanceId = "holds", model = "claude-fake") {
  const { bot } = (await api("POST", "/api/bots")).body;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { name, autoApprove: false, modelSelection: { instanceId, model } })).status).toBe(200);
  return bot as { id: string; threadId: string };
}

async function room(...members: Array<{ id: string }>) {
  const created = await api("POST", "/api/groups", {
    name: "Replies", memberIds: members.map(({ id }) => id),
    setup: { bulletin: "", defaultResponder: { kind: "member", botId: members[0].id } },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const group = created.body.group as { id: string; threadId: string };
  return {
    ...group,
    send: async (text: string, mentionIds?: string[]) => expect((await api("POST", `/api/groups/${group.id}/messages`, { text, mentionIds })).status).toBe(202),
    stop: async () => expect((await api("POST", `/api/groups/${group.id}/interrupt`, { threadId: group.threadId })).status).toBe(200),
    read: () => groupOf(group.id),
  };
}

beforeAll(async () => {
  home = createFixtureHome("omb-parallel-replies-");
  prompts = join(home, "prompts.ndjson");
  mkdirSync(join(home, ".orbit"), { recursive: true });
  const fixture = join(home, "reply.json");
  writeFileSync(fixture, JSON.stringify([
    { type: "assistant", message: { id: "msg-scout", content: [{ type: "text", text: scoutReply }] } },
    { type: "result", subtype: "success", is_error: false, result: scoutReply, total_cost_usd: 0 },
  ]));
  const instance = (environment: Record<string, string>) => ({
    driver: "claudeAgent",
    environment: { FAKE_CLAUDE_PROMPT_LOG: prompts, ...environment },
    config: { cli: `"${process.execPath}" "${join(server, "testing", "fake-claude-cli.ts")}"` },
  });
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({
    instances: {
      holds: instance({ FAKE_CLAUDE_HOLD_DIR: home, FAKE_CLAUDE_REPLY_FIXTURE: fixture }),
      asks: instance({ FAKE_CLAUDE_MODE: "edit" }),
      slow: instance({ FAKE_CLAUDE_MODE: "think-steer", FAKE_CLAUDE_THINK_MS: "2000" }),
      steers: { driver: "codex", environment: { FAKE_CODEX_MODE: "steer" }, config: { cli: join(server, "testing", "fake-codex-app-server.ts") } },
      questions: { driver: "museAgent", environment: { FAKE_MSP_MODE: "userinput", META_API_KEY: "fixture-meta-key" }, config: { cli: join(server, "testing", "fake-msp-cli.ts") } },
    },
  }));
  child = spawnHarness(process.execPath, [join(server, "index.ts")], {
    cwd: join(server, ".."),
    env: {
      ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec"].flatMap((key) => process.env[key] ? [[key, process.env[key]]] : [])),
      HOME: home, USERPROFILE: home, OMB_PORT: String(port),
    },
  });
  child.stderr!.on("data", (chunk) => (stderr += chunk));
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (child.exitCode !== null || Date.now() > deadline) throw new Error(`Test server did not start. ${stderr}`);
    if ((await fetch(`${origin}/api/health`).catch(() => null))?.ok) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}, 40_000);

afterAll(async () => {
  if (child && child.exitCode === null) {
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    child.kill();
    await closed;
  }
  removeTestData(home);
});

describe("parallel room replies", () => {
  it("starts three two-second replies together from the same room history", async () => {
    const scout = await bot("Scout", "slow");
    const pixel = await bot("Pixel", "slow");
    const juno = await bot("Juno", "slow");
    const group = await room(scout, pixel, juno);
    const stream = await openSse(`${origin}/api/events`);
    const started = performance.now();
    try {
      await group.send("@Scout @Pixel @Juno timing round");
      await poll(async () => replies(await group.read()).length).toBe(3);
      const lastAt = performance.now();
      const threads = new Set([group.threadId, ...stream.frames.flatMap((frame) => frame.group?.id === group.id ? (frame.group.running ?? []).map((run: { threadId: string }) => run.threadId) : [])]);
      const starts = new Map<string, number>();
      for (const { event } of stream.frames) {
        if (event?.type === "turn.started" && threads.has(event.threadId) && !starts.has(event.threadId)) starts.set(event.threadId, Date.parse(event.createdAt));
      }
      console.info(`Three two-second replies: ${((lastAt - started) / 1_000).toFixed(2)} s to last answer.`);
      expect(starts.size).toBe(3);
      expect(Math.max(...starts.values()) - Math.min(...starts.values())).toBeLessThan(1_000);
      const lines = sent("timing round");
      expect(lines).toHaveLength(3);
      expect(lines.map(({ text }) => text.match(/Also answering now: (.+?)\. Give your own take; skip what they would obviously say\./)?.[1]).sort()).toEqual(["Pixel, Juno", "Scout, Juno", "Scout, Pixel"].sort());
    } finally {
      stream.close();
    }
  }, 40_000);

  it("runs four at a time and starts the fifth when a slot frees", async () => {
    const members = [];
    for (const name of ["Scout", "Pixel", "Juno", "Mina", "Scout"]) members.push(await bot(name));
    const group = await room(...members);
    try {
      await group.send("@Scout @Pixel @Juno @Mina @Scout hold:cap check", members.map(({ id }) => id));
      await poll(() => sent("hold:cap").length).toBe(4);
      expect(replies(await group.read())).toHaveLength(0);
      open("cap");
      await poll(async () => replies(await group.read()).length).toBe(5);
      expect(sent("hold:cap")).toHaveLength(5);
      expect(sent("hold:cap").at(-1)?.text).not.toContain(scoutReply);
    } finally {
      await group.stop();
      open("cap");
    }
  }, 30_000);

  it("stops every provider and saves each streamed partial", async () => {
    const scout = await bot("Scout");
    const pixel = await bot("Pixel");
    const juno = await bot("Juno");
    const group = await room(scout, pixel, juno);
    const stream = await openSse(`${origin}/api/events`);
    try {
      await group.send("@Scout @Pixel @Juno hold:partials partial:Half-an-answer");
      await poll(() => new Set(stream.frames.filter((frame) => frame.event?.type === "content.delta" && frame.event?.delta?.includes("Half an answer")).map((frame) => frame.event.threadId)).size).toBe(3);
      await group.stop();
      open("partials");
      await poll(async () => (await group.read()).working).toBe(false);
      const rows = replies(await group.read());
      expect(rows.map((row: any) => row.from?.botId).sort()).toEqual([scout.id, pixel.id, juno.id].sort());
      expect(rows.every((row: any) => row.stopped && row.text === "Half an answer")).toBe(true);
    } finally {
      stream.close();
      await group.stop();
      open("partials");
    }
  }, 30_000);

  it("answers the card of a bot alongside a different working bot", async () => {
    const scout = await bot("Scout");
    const pixel = await bot("Pixel", "asks");
    const group = await room(scout, pixel);
    const card = async () => (await group.read()).messages.find((row: any) => row.card?.requestId && !row.card.answered);
    try {
      await group.send("@Scout @Pixel hold:approval check");
      await poll(async () => (await card())?.card.tool).toBe("Write");
      const write = await card();
      expect(write.from?.botId).toBe(pixel.id);
      expect((await botOf(scout.id)).busy).toBe(true);
      for (const request of [write, null]) {
        if (!request) await poll(async () => (await card())?.card.tool).toBe("Bash");
        const current = request ?? await card();
        const result = await api("POST", `/api/threads/${group.threadId}/respond`, { requestId: current.card.requestId, behavior: "allow" });
        expect(result.body.outcome).toBe("allowed-once");
      }
    } finally {
      await group.stop();
      open("approval");
    }
  }, 35_000);

  it("stops a bot's ordinary room turn from its bot chat", async () => {
    const scout = await bot("Scout");
    const pixel = await bot("Pixel");
    const group = await room(scout, pixel);
    try {
      await group.send("@Scout @Pixel hold:bot-stop work");
      await poll(() => sent("hold:bot-stop").length).toBe(2);
      expect((await api("POST", `/api/bots/${pixel.id}/interrupt`, {})).status).toBe(200);
      open("bot-stop");
      await poll(async () => (await group.read()).working).toBe(false);
      expect(replies(await group.read()).map((row: any) => row.from?.botId)).toEqual([scout.id]);
    } finally {
      await group.stop();
      open("bot-stop");
    }
  }, 30_000);

  it("delivers a room question's answer to the provider that asked", async () => {
    const scout = await bot("Scout");
    const juno = await bot("Juno", "questions", "muse-spark");
    const group = await room(scout, juno);
    const question = async () => (await group.read()).messages.find((row: any) => row.card?.requestId && !row.card.tool);
    try {
      await group.send("@Scout @Juno hold:question check");
      await poll(async () => (await question())?.from?.botId).toBe(juno.id);
      const card = await question();
      const result = await api("POST", `/api/threads/${group.threadId}/respond`, { requestId: card.card.requestId, behavior: "answer", message: card.card.options[0] });
      expect(result.body.outcome).toBe("answered");
      expect((await botOf(scout.id)).busy).toBe(true);
      await poll(async () => (await botOf(juno.id)).busy).toBe(false);
    } finally {
      await group.stop();
      open("question");
    }
  }, 30_000);

  it("stops the 1:1 while preserving that bot's independent room lane", async () => {
    const scout = await bot("Scout");
    const pixel = await bot("Pixel");
    const group = await room(scout, pixel);
    try {
      expect((await api("POST", `/api/bots/${scout.id}/messages`, { text: "hold:one-on-one check" })).status).toBe(202);
      await poll(() => sent("hold:one-on-one").length).toBe(1);
      await group.send("@Scout @Pixel hold:lane check");
      await poll(() => sent("hold:lane").length).toBe(2);
      expect((await api("POST", `/api/bots/${scout.id}/interrupt`, { threadId: scout.threadId })).status).toBe(200);
      expect((await group.read()).running.map((run: { botId: string }) => run.botId)).toContain(scout.id);
      open("lane");
      open("one-on-one");
      await poll(async () => (await group.read()).working).toBe(false);
      expect(replies(await group.read())).toHaveLength(2);
      expect(replies(await botOf(scout.id))).toHaveLength(0);
    } finally {
      await group.stop();
      open("lane");
      open("one-on-one");
    }
  }, 35_000);

  it("steers an untagged follow-up to the working provider", async () => {
    const scout = await bot("Scout", "steers", "gpt-5.4");
    const pixel = await bot("Pixel");
    const group = await room(scout, pixel);
    const stream = await openSse(`${origin}/api/events`);
    try {
      await group.send("@Scout @Pixel hold:steer-room start");
      await stream.until((frame) => frame.event?.type === "content.delta" && frame.event?.delta === "working");
      await group.send("also check the tests");
      expect((await group.read()).messages.find((row: any) => row.text === "also check the tests")?.steered).toBe(true);
    } finally {
      stream.close();
      await group.stop();
      open("steer-room");
    }
  }, 35_000);
});
