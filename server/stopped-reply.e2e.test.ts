// Stop mid-answer on a real harness with a fake Claude and a fake Codex: the
// streamed words stay as a stopped row, and the next turn reads them as cut off.
import type { ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { spawnHarness as spawn, harnessFetch as fetch } from "./testing/harness-auth.ts";
import { freePort } from "./testing/ports.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const FAKE_CODEX = join(SERVER_DIR, "testing", "fake-codex-app-server.ts");
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
type Engine = "claude" | "codex" | "steered";

describe.skipIf(process.platform !== "win32")("a stopped reply keeps the text written so far", () => {
  let child: ChildProcess;
  let home: string;
  let holds: string;
  let prompts: string;
  let stderr = "";
  let stream: SseRecorder;
  const bots: Record<Engine, { id: string; threadId: string }> = {} as never;

  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: body ? { "content-type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  const bot = async (id: string) => (await api("GET", "/api/bots")).body.bots.find((row: any) => row.id === id);
  const replies = async (id: string) => (await bot(id)).messages.filter((m: any) => m.role === "bot" && m.kind === "text");
  const waitFor = async (predicate: () => Promise<boolean>, what: string) => {
    const deadline = Date.now() + 30_000;
    while (!(await predicate())) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}. stderr: ${stderr.slice(-2000)}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const runtime = (threadId: string, match: (event: any) => boolean, from: number) =>
    stream.until((frame) => frame.kind === "runtime" && frame.event?.threadId === threadId && match(frame.event) && stream.frames.indexOf(frame) >= from, 12_000).catch((error) => {
      throw new Error(`${error.message}\n${JSON.stringify(stream.frames.slice(from).filter((f) => f.kind === "runtime" || f.kind === "message").map((f) => f.kind === "runtime" ? [f.event.threadId === threadId, f.event.type, f.event.delta] : [f.kind, f.message?.text]))}\n${stderr.slice(-3000)}`);
    });
  const send = async (engine: Engine, text: string) => {
    const from = stream.frames.length;
    expect((await api("POST", `/api/bots/${bots[engine].id}/messages`, { text })).status).toBe(202);
    return from;
  };
  const stop = async (engine: Engine) => {
    expect((await api("POST", `/api/bots/${bots[engine].id}/interrupt`, {})).status).toBe(200);
    await waitFor(async () => !(await bot(bots[engine].id)).busy, "the stop to settle");
  };
  const settled = (engine: Engine, from: number) => runtime(bots[engine].threadId, (event) => event.type === "turn.completed", from);

  beforeAll(async () => {
    home = createFixtureHome("omb-stopped-reply-");
    holds = join(home, "holds");
    prompts = join(home, "claude-prompts.ndjson");
    mkdirSync(holds, { recursive: true });
    mkdirSync(join(home, ".orbit"), { recursive: true });
    writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({
      profile: { name: "Pat" },
      instances: {
        claude: { driver: "claudeAgent", environment: { FAKE_CLAUDE_MODE: "stream", FAKE_CLAUDE_HOLD_DIR: holds, FAKE_CLAUDE_PROMPT_LOG: prompts }, config: { cli: `"${process.execPath}" "${FAKE_CLAUDE}"`, permissionMode: "bypassPermissions" } },
        codex: { driver: "codex", environment: { FAKE_CODEX_MODE: "steer" }, config: { cli: FAKE_CODEX } },
        steered: { driver: "codex", environment: { FAKE_CODEX_MODE: "steer", FAKE_CODEX_COMMENTARY: JSON.stringify([{ text: "On it" }]), FAKE_CODEX_STEERS: JSON.stringify([["accept", "read:0", "work"], ["accept", "done"]]) }, config: { cli: FAKE_CODEX } },
      },
    }));
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: join(SERVER_DIR, ".."),
      env: {
        ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"]
          .flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : []))),
        HOME: home,
        USERPROFILE: home,
        APPDATA: join(home, "AppData", "Roaming"),
        LOCALAPPDATA: join(home, "AppData", "Local"),
        CODEX_HOME: join(home, ".codex"),
        OMB_PORT: String(PORT),
      },
    });
    child.stderr!.on("data", (c) => (stderr += c));
    await waitFor(async () => {
      if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
      return fetch(`${BASE}/api/health`).then((res) => res.ok, () => false);
    }, "the server");
    await waitFor(async () => {
      const instances = (await api("GET", "/api/instances")).body.instances;
      return ["claude", "codex", "steered"].every((id) => instances.find((row: any) => row.instanceId === id)?.snapshot.state === "available");
    }, "both engines");
    for (const [engine, model] of [["claude", "claude-fake"], ["codex", "gpt-fake-default"], ["steered", "gpt-fake-default"]] as const) {
      const created = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${created.id}`, { name: engine, notifications: false, modelSelection: { instanceId: engine, model } });
      bots[engine] = { id: created.id, threadId: created.threadId };
    }
    stream = await openSse(`${BASE}/api/events`);
  }, 60_000);

  afterAll(async () => {
    stream?.close();
    if (child && child.exitCode === null) {
      child.kill();
      await new Promise((r) => child.once("exit", r));
    }
    removeTestData(home);
  });

  it("Stop mid-stream on Claude saves the streamed words as a stopped row the next turn reads as cut off", async () => {
    const before = (await replies(bots.claude.id)).length;
    const from = await send("claude", "Write it out. hold:one partial:Half-of-the-answer");
    await runtime(bots.claude.threadId, (event) => event.type === "content.delta" && event.delta === "Half of the answer", from);
    await stop("claude");
    await settled("claude", from);
    // the next prompt repeats the stopped request
    writeFileSync(join(holds, "one"), "");
    const rows = (await replies(bots.claude.id)).slice(before);
    expect(rows).toEqual([expect.objectContaining({ text: "Half of the answer", stopped: true, engine: "claudeAgent" })]);

    const next = await send("claude", "Go on");
    await settled("claude", next);
    const last = readFileSync(prompts, "utf8").trim().split("\n").map((line) => JSON.parse(line)).findLast((line) => String(line.text).includes("Go on"));
    expect(last.text).toMatch(/stopped (mid-reply|before you finished)[^\n]*\n?[^]*Half of the answer/);
  });

  it("Continue after Stop saves the rest of the answer under its question's name, a later answer has none", async () => {
    const from = await send("claude", "Write it whole. hold:four partial:The-first-half");
    await runtime(bots.claude.threadId, (event) => event.type === "content.delta" && event.delta === "The first half", from);
    await stop("claude");
    await settled("claude", from);
    writeFileSync(join(holds, "four"), "");
    const asked = (await bot(bots.claude.id)).messages.findLast((m: any) => m.role === "user");
    const resumed = stream.frames.length;
    expect((await api("POST", `/api/bots/${bots.claude.id}/tasks/${bots.claude.threadId}/resume`, {})).status).toBe(202);
    await settled("claude", resumed);
    await settled("claude", await send("claude", "Thanks"));
    const rows = (await replies(bots.claude.id)).slice(-3);
    expect(rows.map((m: any) => [m.stopped, m.turnLineId])).toEqual([[true, undefined], [undefined, asked.id], [undefined, undefined]]);
  });

  it("a line typed into the continued answer gives its name to what follows", async () => {
    const from = await send("claude", "Write it whole. hold:five partial:The-first-half");
    await runtime(bots.claude.threadId, (event) => event.type === "content.delta" && event.delta === "The first half", from);
    await stop("claude");
    await settled("claude", from);
    const resumed = stream.frames.length;
    expect((await api("POST", `/api/bots/${bots.claude.id}/tasks/${bots.claude.threadId}/resume`, {})).status).toBe(202);
    await runtime(bots.claude.threadId, (event) => event.type === "content.delta" && event.delta === "The first half", resumed);
    expect((await api("POST", `/api/bots/${bots.claude.id}/messages`, { text: "Add the date too" })).body).toMatchObject({ steered: true });
    await waitFor(async () => readFileSync(prompts, "utf8").includes("Add the date too"), "Claude to get the typed line");
    writeFileSync(join(holds, "five"), "");
    await settled("claude", resumed);
    const { messages } = await bot(bots.claude.id);
    const typed = messages.findLastIndex((m: any) => m.role === "user");
    const after = messages.slice(typed + 1).filter((m: any) => m.role === "bot" && m.kind === "text");
    const asked = messages.findLast((m: any) => m.text?.startsWith("Write it whole. hold:five"));
    expect(after.map((m: any) => m.turnLineId)).toEqual([asked.id, messages[typed].id]);
  });

  it("the rest of a stopped answer names the last line the bot has read, never one it handed back", async () => {
    const { id, threadId } = bots.steered;
    const says = (text: string, from: number) => runtime(threadId, (event) => event.type === "content.delta" && event.delta.endsWith(text), from);
    const type = async (text: string) => expect((await api("POST", `/api/bots/${id}/messages`, { text })).body).toMatchObject({ steered: true });
    const from = await send("steered", "Write it whole");
    await says("working", from);
    await type("Add the date too");
    await says("Add the date too", from);
    await stop("steered");
    const resumed = stream.frames.length;
    expect((await api("POST", `/api/bots/${id}/tasks/${threadId}/resume`, {})).status).toBe(202);
    await says("working", resumed);
    await type("And the place");
    await says("And the place", resumed);
    await type("And the hour");
    await settled("steered", resumed);
    const { messages } = await bot(id);
    const line = (text: string) => messages.find((m: any) => m.text === text);
    expect(line("And the hour").steered).toBeFalsy();
    expect(messages.filter((m: any) => m.kind === "text" && m.turnLineId).map((m: any) => [m.text, m.turnLineId]))
      .toEqual([["On it", line("Add the date too").id], ["done from fake codex", line("And the place").id]]);
  });

  it("Stop on Claude before any text saves nothing", async () => {
    const before = (await replies(bots.claude.id)).length;
    const from = await send("claude", "Think first. hold:two");
    await runtime(bots.claude.threadId, (event) => event.type === "session.started" || event.type === "turn.started", from);
    await stop("claude");
    await settled("claude", from);
    writeFileSync(join(holds, "two"), "");
    expect((await replies(bots.claude.id)).slice(before)).toEqual([]);
  });

  it("a Claude block that completes keeps only its normal row", async () => {
    const before = (await replies(bots.claude.id)).length;
    const from = await send("claude", "Answer it. hold:three partial:Early-words");
    await runtime(bots.claude.threadId, (event) => event.type === "content.delta" && event.delta === "Early words", from);
    writeFileSync(join(holds, "three"), "");
    await settled("claude", from);
    const rows = (await replies(bots.claude.id)).slice(before);
    expect(rows).toHaveLength(1);
    expect(rows[0].stopped).toBeUndefined();
  });

  it("Stop mid-stream on Codex saves the streamed words as a stopped row", async () => {
    const before = (await replies(bots.codex.id)).length;
    const from = await send("codex", "Write it out");
    await runtime(bots.codex.threadId, (event) => event.type === "content.delta" && event.delta === "working", from);
    await stop("codex");
    await settled("codex", from);
    expect((await replies(bots.codex.id)).slice(before)).toEqual([expect.objectContaining({ text: "working", stopped: true, engine: "codex" })]);
  });
});
