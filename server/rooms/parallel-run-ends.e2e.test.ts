import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnHarness, harnessFetch as fetch } from "../testing/harness-auth.ts";
import { createFixtureHome, removeTestData } from "../testing/test-home.ts";

// What happens when a member's parallel run ends: its handoff sends, and a deleted bot's run stops.
const server = join(import.meta.dirname, "..");
const port = 27800 + Math.floor(Math.random() * 6_000);
const origin = `http://127.0.0.1:${port}`;
const fixtureReply = "Fixture says ship it";
let child: ChildProcess;
let home: string;
let prompts: string;
let stderr = "";

const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${origin}${path}`, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const state = async () => (await api("GET", "/api/bots")).body;
const groupOf = async (id: string) => (await state()).groups.find((group: any) => group.id === id);
const poll = (fn: () => unknown, timeout = 15_000) => expect.poll(fn, { timeout, interval: 50 });
const open = (name: string) => writeFileSync(join(home, name), "");
const sent = (marker: string): Array<{ text: string }> => existsSync(prompts)
  ? readFileSync(prompts, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((line) => String(line.text).includes(marker))
  : [];
const files = (name: string) => ({ dump: join(home, `${name}.dump.json`), spawns: join(home, `${name}.spawn.log`) });
const pids = (name: string): number[] => existsSync(files(name).spawns)
  ? readFileSync(files(name).spawns, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line).pid)
  : [];
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const answered = (group: any, botId: string) => group.messages.some((row: any) => row.role === "bot" && row.kind === "text" && (row.from?.botId ?? row.botId) === botId);

async function bot(name: string, instanceId: string, autoApprove = false) {
  const { bot } = (await api("POST", "/api/bots")).body;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { name, autoApprove, modelSelection: { instanceId, model: "claude-fake" } })).status).toBe(200);
  return bot as { id: string; threadId: string };
}

async function room(...members: Array<{ id: string }>) {
  const created = await api("POST", "/api/groups", {
    name: "Run ends", memberIds: members.map(({ id }) => id),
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
  home = createFixtureHome("omb-parallel-run-ends-");
  prompts = join(home, "prompts.ndjson");
  mkdirSync(join(home, ".orbit"), { recursive: true });
  const fixture = join(home, "reply.json");
  writeFileSync(fixture, JSON.stringify([
    { type: "assistant", message: { id: "msg-fixture", content: [{ type: "text", text: fixtureReply }] } },
    { type: "result", subtype: "success", is_error: false, result: fixtureReply, total_cost_usd: 0 },
  ]));
  const instance = (name: string, environment: Record<string, string>) => ({
    driver: "claudeAgent",
    environment: { FAKE_CLAUDE_PROMPT_LOG: prompts, FAKE_CLAUDE_DUMP: files(name).dump, FAKE_CLAUDE_SPAWN_LOG: files(name).spawns, ...environment },
    config: { cli: `"${process.execPath}" "${join(server, "testing", "fake-claude-cli.ts")}"` },
  });
  const think = { FAKE_CLAUDE_MODE: "think-steer", FAKE_CLAUDE_THINK_MS: "5000" };
  const hold = { FAKE_CLAUDE_HOLD_DIR: home, FAKE_CLAUDE_REPLY_FIXTURE: fixture };
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({
    instances: {
      plain: instance("plain", { FAKE_CLAUDE_REPLY_FIXTURE: fixture }),
      thinkA: instance("thinkA", think),
      thinkB: instance("thinkB", think),
      holdA: instance("holdA", hold),
      holdB: instance("holdB", hold),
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
  const deadline = Date.now() + 40_000;
  for (;;) {
    if (child.exitCode !== null || Date.now() > deadline) throw new Error(`Test server did not start. ${stderr}`);
    if ((await fetch(`${origin}/api/health`).catch(() => null))?.ok) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}, 50_000);

afterAll(async () => {
  if (child && child.exitCode === null) {
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    child.kill();
    await closed;
  }
  removeTestData(home);
});

describe("a parallel member run ends", () => {
  it("sends a handoff one of two answering bots queued when its reply ends", async () => {
    const avery = await bot("Avery", "thinkA", true);
    const blake = await bot("Blake", "thinkB", true);
    const juno = await bot("Juno", "plain", true);
    const group = await room(avery, blake);
    await group.send("@Avery @Blake handoffcheck please", [avery.id, blake.id]);
    const token = () => {
      try {
        return JSON.parse(readFileSync(files("thinkA").dump, "utf8")).mcpConfig?.mcpServers?.agents?.env?.OMB_COMMS_TOKEN as string | undefined;
      } catch {
        return undefined;
      }
    };
    await poll(token).toBeTruthy();
    const res = await fetch(`${origin}/api/internal/delegate-bot`, {
      method: "POST",
      headers: { authorization: `Bearer ${token()}`, "content-type": "application/json" },
      body: JSON.stringify({ fromBotId: avery.id, fromThreadId: group.threadId, toBotId: juno.id, message: "parallel handoff payload", reason: "check" }),
    });
    const queued = await res.json() as { error?: string };
    expect(queued.error).toBeUndefined();
    expect(sent("parallel handoff payload")).toHaveLength(0);
    await poll(async () => answered(await group.read(), avery.id)).toBe(true);
    const replied = performance.now();
    await poll(() => sent("parallel handoff payload").length, 5_000).toBe(1);
    const waited = performance.now() - replied;
    console.info(`Handoff sent ${(waited / 1_000).toFixed(2)} s after the reply landed.`);
    expect(waited).toBeLessThan(3_000);
    await poll(async () => (await group.read()).working).toBe(false);
  }, 60_000);

  it("stops a deleted bot's run, so Stop settles the room and the next line is answered", async () => {
    const casey = await bot("Casey", "holdA");
    const devon = await bot("Devon", "holdB");
    const group = await room(casey, devon);
    try {
      await group.send("@Casey @Devon hold:deleted partial:half-done check", [casey.id, devon.id]);
      await poll(() => sent("hold:deleted").length).toBe(2);
      await poll(() => pids("holdA").length).toBeGreaterThan(0);
      const engines = pids("holdA");
      expect((await api("DELETE", `/api/bots/${casey.id}`)).status).toBe(200);
      await poll(() => engines.some(alive), 10_000).toBe(false);
      await poll(async () => ((await group.read()).running ?? []).map((run: { botId: string }) => run.botId)).toEqual([devon.id]);
      await group.stop();
      await poll(async () => (await group.read()).working, 10_000).toBe(false);
      await group.send("@Devon after-delete follow", [devon.id]);
      await poll(() => sent("after-delete follow").length, 10_000).toBe(1);
    } finally {
      open("deleted");
      await group.stop();
    }
  }, 60_000);
});
