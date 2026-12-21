import type { ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { harnessFetch, spawnHarness, stopHarness } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const server = fileURLToPath(new URL(".", import.meta.url));
const home = createFixtureHome("omb-send-now-engines-");
const gate = join(home, "release");
const log = join(home, "turns.ndjson");
const partial = "Draft in progress";
const config = (file: string) => ({ cli: `"${process.execPath}" "${join(server, "testing", file)}"`, fullAuto: true });
const identities = z.object({ id: z.string(), threadId: z.string() });
const snapshotSchema = z.object({
  bots: z.array(identities.extend({
    busy: z.boolean(), activity: z.string().optional(),
    messages: z.array(z.object({ role: z.string(), kind: z.string(), text: z.string().optional(), sendId: z.string().optional(), queueId: z.string().optional() })),
  })),
  queued: z.record(z.string(), z.array(z.unknown())),
});
let child: ChildProcess;
let base: string;
let stream: SseRecorder;

async function api(method: string, path: string, body?: object) {
  const response = await harnessFetch(base + path, {
    method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const result = await response.json();
  expect(response.ok, JSON.stringify(result)).toBe(true);
  return result;
}

beforeAll(async () => {
  mkdirSync(join(home, ".orbit"), { recursive: true });
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances: {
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
  child = spawnHarness(process.execPath, [join(server, "index.ts")], {
    cwd: join(server, ".."),
    env: { HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, OMB_PORT: String(port) },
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
