import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { harnessFetch, spawnHarness, stopHarness } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const server = fileURLToPath(new URL(".", import.meta.url));
const home = createFixtureHome("omb-send-now-engines-");
const gate = join(home, "release");
const codexGate = join(home, "hold");
const dump = join(home, "sender.json");
const folderGates = join(home, "folder-gates");
const log = join(home, "turns.ndjson");
const partial = "Draft in progress";
const config = (file: string) => ({ cli: `"${process.execPath}" "${join(server, "testing", file)}"`, fullAuto: true });
const identities = z.object({ id: z.string(), threadId: z.string() });
const snapshotSchema = z.object({
  bots: z.array(identities.extend({
    busy: z.boolean(), activity: z.string().optional(),
    messages: z.array(z.object({
      role: z.string(), kind: z.string(), text: z.string().optional(), sendId: z.string().optional(), queueId: z.string().optional(),
      comm: z.object({ state: z.string().optional(), mailKey: z.string().optional() }).optional(),
      tool: z.object({ name: z.string() }).optional(),
    })),
  })),
  queued: z.record(z.string(), z.array(z.unknown())),
});
let child: ChildProcess;
let base: string;
let stream: SseRecorder;

async function api<T>(method: string, path: string, body?: T, token?: string) {
  const headers = new Headers({ "content-type": "application/json" });
  if (token) headers.set("authorization", "Bearer " + token);
  const response = await harnessFetch(base + path, {
    method, headers, body: JSON.stringify(body),
  });
  const result = await response.json();
  expect(response.ok, JSON.stringify(result)).toBe(true);
  return result;
}

beforeAll(async () => {
  mkdirSync(join(home, ".orbit"), { recursive: true });
  mkdirSync(folderGates);
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ features: { memoryNotes: false }, instances: {
    claude: { driver: "claudeAgent", config: config("fake-claude-cli.ts"), environment: { FAKE_CLAUDE_DUMP: dump } },
    codex: { driver: "codex", config: config("fake-codex-app-server.ts"),
      environment: { FAKE_CODEX_TOOL_GATE: codexGate, FAKE_CODEX_TURN_LOG: log } },
    gemini: { driver: "antigravityAgent", config: config("fake-agy-cli.ts"),
      environment: { FAKE_AGY_HOLD_FILE: gate, FAKE_AGY_PROMPT_LOG: log, FAKE_AGY_BEFORE_HOLD: JSON.stringify([
        { event: "step_update", step_update: { state: "ACTIVE", step_type: "agent_response", text_delta: partial } },
      ]) } },
    muse: { driver: "museAgent", config: config("fake-msp-cli.ts"),
      environment: { META_API_KEY: "fixture-meta-key", FAKE_MSP_MODE: "echo-gated", FAKE_MSP_GATE_FILE: gate, FAKE_TURN_LOG: log,
        FAKE_MSP_ITEMS: JSON.stringify([
          { method: "item/started", params: { item: { id: "draft", kind: "agentMessage" } } },
          { method: "item/delta", params: { itemId: "draft", delta: partial } },
        ]) } },
  } }));
  const port = await freePortBlock([0, 1]);
  base = `http://127.0.0.1:${port}`;
  child = spawnHarness(process.execPath, ["--import", pathToFileURL(join(server, "testing", "folder-check-hook.ts")).href, join(server, "index.ts")], {
    cwd: join(server, ".."),
    env: { HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, OMB_PORT: String(port), FOLDER_CHECK_GATES: folderGates },
  });
  child.stdout?.resume();
  await vi.waitFor(async () => expect((await harnessFetch(base + "/api/health")).ok).toBe(true), { timeout: 20_000 });
  stream = await openSse(base + "/api/events");
}, 30_000);

afterAll(async () => {
  stream?.close();
  writeFileSync(gate, "");
  await stopHarness(child);
  removeTestData(home);
});

const engines = [["codex", "gpt-6.2-sol"], ["gemini", "gemini-3-pro"], ["muse", "muse-spark-1.3"]];

async function startDraft(instanceId: string, model: string) {
  const create = async (instanceId: string, model: string) => {
    const { bot } = z.object({ bot: identities }).parse(await api("POST", "/api/bots"));
    await api("PATCH", "/api/bots/" + bot.id, { modelSelection: { instanceId, model }, notifications: false });
    return bot;
  };
  const { id, threadId } = await create("claude", "claude-sonnet-5-5");
  const target = await create("muse", "muse-spark-1.3");
  const path = "/api/bots/" + id;
  const send = (body: { text: string; sendId?: string; deliver?: "after"; queueId?: string; dispatchKey?: string }) =>
    api("POST", path + "/messages", { threadId, ...body });
  await send({ text: "Open the draft" });
  await stream.until(f => f.event?.threadId === threadId && f.event.type === "turn.completed");
  const token = JSON.parse(readFileSync(dump, "utf8")).mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
  await api("PATCH", path, { modelSelection: { instanceId, model } });
  const start = stream.frames.length;
  const events = () => stream.frames.slice(start).filter(f => f.kind === "runtime" && f.event.type === "turn.completed").map(f => f.event);
  const chips = async () => {
    const { bots } = snapshotSchema.parse(await api("GET", "/api/bots"));
    return bots.find(bot => bot.id === id)!.messages.filter(m => m.comm?.mailKey?.includes(":status:"));
  };
  const states = async () => (await chips()).map(m => m.comm?.state);
  const prompts = () => readFileSync(log, "utf8").split("\n").filter(Boolean);
  writeFileSync(log, "");
  writeFileSync(codexGate, "");
  rmSync(gate, { force: true });
  await send({ text: "Prepare the draft" });
  await expect.poll(prompts, { timeout: 10_000 }).toEqual([expect.stringContaining("Prepare the draft")]);
  const dispatch = stream.frames.slice(start).find(f => f.kind === "turn.dispatch" && f.threadId === threadId);
  const sendNow = async (line: { text: string; sendId: string }) => {
    const { queueId } = z.object({ queued: z.literal(true), queueId: z.string() }).parse(await send({ ...line, deliver: "after" }));
    await send({ ...line, queueId, dispatchKey: dispatch.createdAt });
    await expect.poll(events, { timeout: 5_500 }).not.toHaveLength(0);
  };
  const pauseWakes = () => api("POST", "/api/internal/task-state", { fromBotId: id, fromThreadId: threadId, pause_automatic_wakes: true }, token);
  return { threadId, target, path, token, send, sendNow, pauseWakes, events, chips, states, prompts };
}

function finishReplies() {
  rmSync(codexGate, { force: true });
  writeFileSync(gate, "");
}

it.each(engines)(
  "Send now on %s delivers held handoffs once in order after the user's message", async (instanceId, model) => {
    const tasks = ["Check the appendix", "Review the citations"];
    const line = { text: "Change the heading", sendId: "send-now-heading-002" };
    const { threadId, target, token, sendNow, pauseWakes, events, states, prompts } = await startDraft(instanceId, model);
    try {
      for (const message of tasks) {
        expect(await api("POST", "/api/internal/delegate-bot", { toBotId: target.id, message }, token)).toMatchObject({ queued: true });
      }
      expect(await states()).toEqual(["held", "held"]);
      await sendNow(line);
      await expect.poll(prompts, { timeout: 5_000 }).toEqual([expect.stringContaining("Prepare the draft"), expect.stringContaining(line.text)]);
      await pauseWakes();
    } finally {
      finishReplies();
    }
    await expect.poll(states, { timeout: 10_000 }).toEqual(["done", "done"]);
    expect(prompts()).toEqual(["Prepare the draft", line.text, ...tasks].map(text => expect.stringContaining(text)));
    expect(events().map(e => e.ok ? e.threadId : e.stopReason)).toEqual(["interrupted", threadId, target.threadId, target.threadId]);
  }, 35_000,
);

it.each(engines)(
  "Send now on %s keeps a question for a busy teammate and asks it once after the user's message", async (instanceId, model) => {
    const question = "Which appendix is current?";
    const line = { text: "Change the heading", sendId: "send-now-heading-003" };
    const { target, token, sendNow, pauseWakes, events, states, prompts } = await startDraft(instanceId, model);
    const before = ["Prepare the draft", "Sort the references", line.text];
    try {
      await api("POST", "/api/bots/" + target.id + "/messages", { threadId: target.threadId, text: "Sort the references" });
      await expect.poll(prompts, { timeout: 10_000 }).toHaveLength(2);
      expect(await api("POST", "/api/internal/ask-bot", { toBotId: target.id, message: question }, token)).toMatchObject({ shown: false, taskId: expect.any(String) });
      expect(await states()).toEqual(["ready"]);
      await sendNow(line);
      await expect.poll(prompts, { timeout: 5_000 }).toEqual(before.map(text => expect.stringContaining(text)));
      expect(await states()).toEqual(["ready"]);
      await pauseWakes();
    } finally {
      finishReplies();
    }
    await expect.poll(states, { timeout: 10_000 }).toEqual(["done"]);
    expect(prompts()).toEqual([...before, question].map(text => expect.stringContaining(text)));
    expect(events().filter(e => e.threadId === target.threadId)).toHaveLength(2);
  }, 35_000,
);

it.each(engines)(
  "Stop on %s before the Send now reply starts drops the interrupted reply's handoffs", async (instanceId, model) => {
    for (const name of ["held", "release"]) rmSync(join(folderGates, name), { force: true });
    const line = { text: `Change the heading in ${join(home, "folder-check-hold")}`, sendId: "send-now-heading-004" };
    const { threadId, target, path, token, send, sendNow, events, chips, states, prompts } = await startDraft(instanceId, model);
    const settled = (thread: string) => events().filter(e => e.threadId === thread).map(e => e.ok ? "finished" : e.stopReason);
    try {
      await api("POST", "/api/internal/delegate-bot", { toBotId: target.id, message: "Check the appendix" }, token);
      expect(await states()).toEqual(["held"]);
      await sendNow(line);
      await expect.poll(() => existsSync(join(folderGates, "held")), { timeout: 5_000 }).toBe(true);
      await api("POST", path + "/interrupt", { threadId });
      expect(await chips()).toMatchObject([{ comm: { state: "dropped" }, tool: { name: expect.stringMatching(/^Delegation to @.+ dropped - the turn did not finish$/) } }]);
    } finally {
      writeFileSync(join(folderGates, "release"), "");
      finishReplies();
    }
    await send({ text: "List the figures" });
    await expect.poll(() => settled(threadId), { timeout: 10_000 }).toEqual(["interrupted", "finished"]);
    await api("POST", "/api/bots/" + target.id + "/messages", { threadId: target.threadId, text: "Sort the references" });
    await expect.poll(() => settled(target.threadId), { timeout: 10_000 }).toEqual(["finished"]);
    expect(prompts()).toEqual(["Prepare the draft", "List the figures", "Sort the references"].map(text => expect.stringContaining(text)));
    expect(await states()).toEqual(["dropped"]);
  }, 35_000,
);

describe.each([["gemini", "gemini-3-pro"], ["muse", "muse-spark-1.3"]])("%s mid-turn delivery", (instanceId, model) => {
  it.each([
    { name: "Enter waits for the reply to finish", promote: false, multiple: false, retry: false },
    { name: "direct promotion interrupts", promote: true, multiple: false, retry: false },
    { name: "direct promotion preserves FIFO order", promote: true, multiple: true, retry: false },
    { name: "retrying a pending promotion lets the earlier hold finish", promote: true, multiple: true, retry: true },
  ])("$name", async ({ promote, multiple, retry }) => {
    rmSync(gate, { force: true });
    writeFileSync(log, "");
    const prompts = () => readFileSync(log, "utf8").split("\n").filter(Boolean);
    const instances = await api("GET", "/api/instances");
    const { bot: { id, threadId } } = z.object({ bot: identities }).parse(await api("POST", "/api/bots"));
    const path = `/api/bots/${id}`;
    await api("PATCH", path, { modelSelection: { instanceId, model }, notifications: false });
    const bot = async () => {
      const { bots, queued } = snapshotSchema.parse(await api("GET", "/api/bots"));
      return { ...bots.find(row => row.id === id)!, waiting: queued[threadId] ?? [] };
    };
    const send = (body: object) => api("POST", path + "/messages", { threadId, ...body });
    const completed = (frame: typeof stream.frames[number]) =>
      frame.kind === "runtime" && frame.event.threadId === threadId && frame.event.type === "turn.completed";
    const completions = () => stream.frames.filter(completed).map(frame => frame.event);
    const line = { text: "Add the blue heading", sendId: "send-now-heading-001" };
    const earlier = "Check spelling";
    const later = "Review the footnotes";
    await send({ text: "Prepare the draft" });
    await expect.poll(prompts, { timeout: 10_000 }).toEqual([expect.stringContaining("Prepare the draft")]);
    await stream.until(frame => frame.kind === "runtime" && frame.event.threadId === threadId && frame.event.type === "content.delta");
    if (multiple) await send({ text: earlier, deliver: "after", sendId: "send-now-earlier-001" });
    const held = z.object({ queued: z.literal(true), queueId: z.string() })
      .parse(await send({ ...line, deliver: promote ? "after" : undefined }));
    if (multiple) await send({ text: later, deliver: "after", sendId: "send-now-later-00001" });
    const { createdAt } = await stream.until(frame => frame.kind === "turn.dispatch" && frame.threadId === threadId);
    const request = promote ? { ...line, queueId: held.queueId, dispatchKey: createdAt } : line;
    const working = await bot();
    expect(working.busy).toBe(true);
    expect(working.waiting).toContainEqual(expect.objectContaining({ queueId: held.queueId, waited: true }));
    expect(prompts()).toHaveLength(1);
    expect(completions()).toHaveLength(0);
    expect(await send(request)).toMatchObject({ queued: true, queueId: held.queueId });
    if (promote) await stream.until(completed, 5_500);
    if (retry) {
      const first = completions()[0];
      if (first) {
        await expect.poll(prompts, { timeout: 5_000 }).toHaveLength(2);
        expect(prompts()[1]).toContain(earlier);
      }
      expect(await send(request)).toMatchObject({ queued: true, queueId: held.queueId });
    }
    writeFileSync(gate, "");
    const expected = multiple ? [earlier, line.text, later] : [line.text];
    await expect.poll(async () => {
      const snapshot = await bot();
      return !snapshot.busy && !snapshot.waiting.length && completions().length >= expected.length + 1;
    }, { timeout: 12_000 }).toBe(true);
    expect(await send(request)).toMatchObject({ message: { sendId: line.sendId, queueId: held.queueId } });
    const snapshot = await bot();
    expect(snapshot).toMatchObject({ busy: false, activity: "idle", waiting: [] });
    const rows = snapshot.messages.filter(row => row.kind === "text");
    const turns = ["Prepare the draft", ...expected];
    expect(rows.filter(row => row.role === "user").map(row => row.text)).toEqual(turns);
    expect(rows.filter(row => row.sendId === line.sendId)).toMatchObject([{ queueId: held.queueId }]);
    expect(prompts()).toEqual(turns.map(text => expect.stringContaining(text)));
    expect(completions().map(event => event.ok ? "finished" : event.stopReason))
      .toEqual([promote ? "interrupted" : "finished", ...expected.map(() => "finished")]);
    expect(rows.map(row => row.role)).toEqual(turns.flatMap(() => ["user", "bot"]));
    if (promote) expect(rows[1].text).toBe(partial);
    else expect(rows[1].text).toContain(instanceId === "gemini" ? "done from fake agy" : "Prepare the draft");
    expect(instances).toMatchObject({
      instances: expect.arrayContaining([expect.objectContaining({ instanceId, capabilities: expect.objectContaining({ queueing: false, interruptOnSend: true }) })]),
    });
  }, 35_000);
});
