// node scripts/test-model-churn.mjs [--switches 48] [--strict]
// Counts picks in the seeded loop. The focused Stop, rerun and background
// probes also run at small counts. Wait on driver events, never on sleeps.
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import type { ModelSelection } from "./contracts.ts";
import type { TaskUsage } from "./store.ts";
import { readTaskResumePacket } from "./task-state.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { harnessFetch, harnessToken, spawnHarness } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const count = Number(process.env.OMB_SWITCHES ?? 48);
if (!Number.isSafeInteger(count) || count < 1) throw new Error("OMB_SWITCHES must be a positive integer");
const seed = 0x5eed;
const home = createFixtureHome("omb-churn-");
const file = (name: string) => join(home, name);
const lines = (name: string) => existsSync(file(name)) ? readFileSync(file(name), "utf8").split("\n").filter(Boolean) : [];
const receipts = () => lines("receipts").map((line): { reply: string; prompt: string; pid: number } => JSON.parse(line));
const gate = (name: string) => writeFileSync(file(name), "");
const claude = { instanceId: "claude", model: "claude-sonnet-5-6", mode: "pinned", effort: "low" } as const;
const codex = { instanceId: "codex", model: "gpt-6.2-sol", mode: "pinned", effort: "high" } as const;
const others: ModelSelection[] = [
  { instanceId: "gemini", model: "gemini-4-hydrogen-high", mode: "pinned" },
  { instanceId: "grok", model: "grok-4.7", mode: "pinned" },
  { instanceId: "muse", model: "muse-ember-1.1", mode: "pinned" },
];
let base: string;
let child: ChildProcess;
let stream: SseRecorder;
let stderr = "";
let picks = 0;
let sent = 0;
let processes = 0;
let connected = false;
const broker = createHttpServer((req, res) => {
  if (req.url === "/v1/catalog") return res.end(JSON.stringify({ items: [{ slug: "probe", name: "Probe App" }] }));
  if (req.url === "/v1/connectors?services=probe") return res.end(JSON.stringify({ services: { probe: { connected } } }));
  res.writeHead(404).end();
});
// A live connection belongs to one process lifetime, even if Windows
// recycles its PID during a long run. Never signal a process by saved PID.
const engines = new Map<Socket, string>();
const tracker = createServer(socket => {
  processes++;
  engines.set(socket, "");
  socket.on("data", chunk => engines.set(socket, engines.get(socket) + String(chunk)));
  socket.on("error", (error: NodeJS.ErrnoException) => { if (error.code !== "ECONNRESET") throw error; });
  socket.on("close", () => engines.delete(socket));
});
type Bot = { id: string; threadId: string };
type Row = { id: string; role: string; kind: string; text: string; stopped?: boolean };
type Snapshot = Bot & { busy: boolean; messages: Row[]; tasks: { threadId: string; usage: TaskUsage }[]; modelSelection: ModelSelection; pendingModelSelection?: ModelSelection };

type ChatRequest = { text: string; deliver?: "after"; threadId?: string; sendId?: string; actedAt?: number } | { threadId?: string; requireSettled?: boolean };
type RequestBody = ChatRequest | { modelSelection: ModelSelection; holdForSwitch?: boolean; notifications?: boolean }
  | { chiefOfStaff: boolean } | { name: string; memberIds: string[] } | { groupId: string; messageId: string }
  | { toBotId: string; message: string }
  | { botId: string; threadId: string; slugs: string[]; resumeKey: string }
  | { fromBotId: string; fromThreadId: string; credentialId: "custom"; service: { name: string; host: string } }
  | { customKeys: Record<string, { name: string; header: string; prefix: string; key: string }> }
  | { fromBotId: string; fromThreadId: string; goal: string; asks: { ask: string; status: string }[] };
async function api(method: string, path: string, body?: RequestBody, token?: string) {
  const headers = new Headers({ "content-type": "application/json" });
  if (token) headers.set("authorization", "Bearer " + token);
  const res = await harnessFetch(base + "/api/" + path, {
    method, signal: AbortSignal.timeout(15_000), headers,
    body: JSON.stringify(body),
  });
  const data = JSON.parse(await res.text());
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(data)}`);
  return data;
}

beforeAll(async () => {
  const port = await freePortBlock([0, 1, 2, 3]);
  broker.listen(port + 3, "127.0.0.1");
  await once(broker, "listening");
  tracker.listen(port + 2, "127.0.0.1");
  await once(tracker, "listening");
  base = "http://127.0.0.1:" + port;
  mkdirSync(file(".grok"), { recursive: true });
  writeFileSync(file(".grok/auth.json"), JSON.stringify({ account: { key: "test-key" } }));
  mkdirSync(file(".orbit/about-you"), { recursive: true });
  gate(".orbit/about-you/declined");
  const engine = (id: string, driver: string, cli: string, env = {}) => ({
    driver, environment: { FAKE_ENGINE: id, FAKE_RECEIPTS: home, FAKE_TRACKER_PORT: String(port + 2), ...env },
    config: { cli: join(import.meta.dirname, "testing", "fake-" + cli + ".ts"), fullAuto: true, permissionMode: "bypassPermissions" },
  });
  const instances = {
    claude: engine("claude", "claudeAgent", "claude-cli", {
      FAKE_CLAUDE_HOLD_DIR: home, FAKE_CLAUDE_DUMP: file("dump"), FAKE_CLAUDE_EFFORT_LOG: file("efforts"),
    }),
    job: engine("job", "claudeAgent", "claude-cli", {
      FAKE_CLAUDE_MODE: "background-task", FAKE_CLAUDE_TASK_GATE: file("wake"), FAKE_CLAUDE_WAKE_RESULT: file("result"),
    }),
    codex: engine("codex", "codex", "codex-app-server", { FAKE_CODEX_TOOL_GATE: file("tool") }),
    gemini: engine("gemini", "antigravityAgent", "agy-cli"),
    grok: engine("grok", "grokAgent", "acp-cli"),
    muse: engine("muse", "museAgent", "msp-cli", { META_API_KEY: "fixture-meta-key" }),
  };
  // The notes extractor independently quotes old user lines to an engine.
  writeFileSync(file(".orbit/config.json"), JSON.stringify({ instances, features: { memoryNotes: false } }));
  // Windows child.kill bypasses the registry's shutdown handler.
  // Count actual server spawns, including helpers that never reach the
  // fake-engine tracker. Sample only around an already warm conversation.
  const boot = `
    import { ChildProcess } from "node:child_process";
    import { startupTiming } from "./server/startup-timing.ts";
    import { TurnWatchdog } from "./server/turn-watchdog.ts";
    const start = TurnWatchdog.prototype.start;
    TurnWatchdog.prototype.start = function () {
      process.on("message", m => {
        if (m === "stall") this.sweep(Date.now() + 21 * 60_000);
      });
      start.call(this);
    };
    const spawn = ChildProcess.prototype.spawn;
    const starts = [];
    ChildProcess.prototype.spawn = function (options) {
      starts.push(options.file);
      return spawn.call(this, options);
    };
    await import("./server/index.ts");
    process.on("message", async m => {
      if (m === "done") process.emit("SIGTERM");
      if (m === "spawns") {
        startupTiming.paint();
        await startupTiming.settled();
        process.send(starts.splice(0));
      }
    });
  `;
  child = spawnHarness(process.execPath, ["--input-type=module", "-e", boot], {
    cwd: join(import.meta.dirname, ".."), windowsHide: true,
    env: {
      ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec"].map(key => [key, process.env[key]])),
      HOME: home, USERPROFILE: home, OMB_PORT: String(port), CODEX_HOME: file(".codex"),
      OMB_COMPOSIO_BROKER_URL: "http://127.0.0.1:" + (port + 3), OMB_COMPOSIO_BROKER_TOKEN: "a".repeat(64),
      APPDATA: file("AppData/Roaming"), LOCALAPPDATA: file("AppData/Local"),
    },
  });
  child.stdout!.resume();
  child.stderr!.on("data", chunk => { stderr = (stderr + chunk).slice(-2000); });
  await vi.waitFor(async () => {
    expect((await fetch(base + "/api/health").catch(() => null))?.ok, stderr).toBe(true);
    const rows = (await api("GET", "instances")).instances;
    for (const id of Object.keys(instances)) expect(rows.find((r: any) => r.instanceId === id)?.snapshot.state, id + stderr).toBe("available");
  }, { timeout: 25_000, interval: 150 });
  stream = await openSse(base + "/api/events");
}, 35_000);

afterAll(async () => {
  stream?.close();
  broker.close();
  if (child?.connected) child.send("done");
  await waitForExit(child, { graceMs: 10_000 });
  tracker.close();
  try {
    expect(child?.exitCode, stderr).toBe(0);
    expect(processes).toBeGreaterThan(0);
    await vi.waitFor(() => expect([...engines.values()], "orphan engines").toEqual([]), { timeout: 5000 });
    console.log({ seed, picks, tickets: sent, foregroundReceipts: receipts().length, exited: processes });
  } finally {
    for (const socket of engines.keys()) socket.destroy();
    removeTestData(home);
  }
});

const create = async (modelSelection: ModelSelection = claude): Promise<Bot> =>
  (await api("POST", "bots", { modelSelection, notifications: false })).bot;
const read = async (bot: Bot): Promise<Snapshot> =>
  (await api("GET", "bots")).bots.find((row: Bot) => row.id === bot.id);
const post = (bot: Bot, path: string, data: ChatRequest) => api("POST", "bots/" + bot.id + "/" + path, data);
const replies = (bot: Snapshot) => bot.messages.filter(m => m.role === "bot" && m.kind === "text" && !m.stopped).map(m => m.text);
const ticket = () => "ticket-" + ++sent;
async function takeSpawns() {
  const result = once(child, "message");
  child.send("spawns");
  return (await result)[0];
}
const ack = (tag: string, model: ModelSelection) => "ack " + tag + " by " + model.instanceId;
async function pick(bot: Bot, modelSelection: ModelSelection, holdForSwitch = false) {
  const { bot: picked } = await api("PATCH", "bots/" + bot.id, { modelSelection, holdForSwitch });
  picks++;
  expect(picked.pendingModelSelection ?? picked.modelSelection, "pick " + picks).toMatchObject(modelSelection);
  return picked;
}
async function idle(bot: Bot, last?: string) {
  return vi.waitFor(async () => {
    const state = await read(bot);
    expect(state.busy).toBe(false);
    if (last) expect(replies(state).at(-1), JSON.stringify(state.messages.slice(-2)).slice(-500) + stderr).toBe(last);
    return state;
  }, { timeout: 12_000 });
}
async function toolStarted(bot: Bot, from: number) {
  await stream.until(f => f.event?.threadId === bot.threadId && f.event.type === "item.started" &&
    f.event.itemId === "i1" && stream.frames.indexOf(f) >= from);
}
async function held(bot: Bot, tag: string) {
  const text = tag + " hold:" + tag + " partial:working";
  const from = stream.frames.length;
  await post(bot, "messages", { text });
  await stream.until(f => f.event?.threadId === bot.threadId && f.event.delta === "working" && stream.frames.indexOf(f) >= from);
  return (await read(bot)).messages.find(m => m.text === text)!;
}

const goal = "Validate archive integrity";
const ask = "Verify checksums against the manifest";
const senderToken = () => JSON.parse(readFileSync(file("dump"), "utf8")).mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
async function record(bot: Bot) {
  await api("POST", "internal/task-state", {
    fromBotId: bot.id, fromThreadId: bot.threadId, goal, asks: [{ ask, status: "open" }],
  }, senderToken());
}

it.each([claude, others[2]!])("keeps each model switch with the message it answered during a burst ending on $instanceId", async last => {
  const bot = await create(codex);
  const previous = ticket();
  await post(bot, "messages", { text: previous });
  await idle(bot, ack(previous, codex));
  await pick(bot, claude);
  const before = receipts().length;
  const [first, second, third] = [ticket(), ticket(), ticket()];
  const { message } = await post(bot, "messages", { text: first + " hold:" + first });
  try {
    await stream.until(f => f.message?.id === message.id);
    const live = stream.frames.find(f => f.message?.id === message.id)?.message;
    for (const row of [message, live]) expect(row?.turnModel).toEqual({ instanceId: claude.instanceId, model: claude.model, effort: claude.effort });
    await pick(bot, codex);
    expect(await post(bot, "messages", { text: second })).toMatchObject({ queued: true, waited: true });
    await pick(bot, last);
    expect(await post(bot, "messages", { text: third })).toMatchObject({ queued: true, waited: true });
  } finally {
    gate(first);
  }
  const state = await idle(bot, ack(third, last));
  const wire = receipts().slice(before);
  expect(wire.map(r => r.reply)).toEqual([ack(first, claude), ack(second, codex), ack(third, last)]);
  const users = state.messages.filter(m => m.role === "user");
  expect(users).toMatchObject([codex, claude, codex, last].map(({ instanceId, model }) => ({ turnModel: { instanceId, model } })));
  for (const row of state.messages.filter(m => m.role === "bot")) expect(row).not.toHaveProperty("turnModel");
  expect(wire.every(r => !r.prompt.includes("turnModel"))).toBe(true);
});

it.each([{ source: codex, next: claude }, { source: claude, next: codex }])("answers three lines typed while $source.instanceId works in the first turn of $next.instanceId", async ({ source, next }) => {
  const bot = await create(source);
  const [first, ...typed] = [ticket(), ticket(), ticket(), ticket()];
  const before = receipts().length;
  const from = stream.frames.length;
  try {
    if (source === codex) {
      gate("tool");
      await post(bot, "messages", { text: first });
      await toolStarted(bot, from);
    } else await held(bot, first);
    await pick(bot, next);
    for (const text of typed) expect(await post(bot, "messages", { text })).toMatchObject({ queued: true, waited: true });
  } finally {
    rmSync(file("tool"), { force: true });
    gate(first);
  }
  await vi.waitFor(async () => expect((await read(bot)).messages.filter(m => m.role === "user")).toHaveLength(4), { timeout: 12_000 });
  const state = await idle(bot);
  const wire = receipts().slice(before);
  expect(wire.map(r => r.reply.split(" by ")[1])).toEqual([source.instanceId, next.instanceId]);
  expect(typed.some(text => wire[0]!.prompt.includes(text))).toBe(false);
  expect(wire[1]!.prompt.match(new RegExp(typed.join("|"), "g"))).toEqual(typed);
  expect(state.messages.filter(m => m.role === "user").map(m => m.text.split(" ")[0])).toEqual([first, ...typed]);
});

it("delivers every queued request once across streamed text, tools and effort changes", async () => {
  let random = seed;
  const draw = (n: number) => {
    random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
    return Math.floor(random / 2 ** 32 * n);
  };
  const bot = await create();
  const before = receipts().length;
  const warm = ticket();
  await post(bot, "messages", { text: warm });
  await idle(bot, ack(warm, claude));
  await record(bot);
  const expected: string[] = [ack(warm, claude)];
  const inputs: string[] = [warm];
  const start = picks;
  let previous: string = claude.instanceId;
  let remaining = count;
  let targets: ModelSelection[] = [];
  while (remaining > 0) {
    if (!targets.length) targets = [...others];
    const [target] = targets.splice(draw(targets.length), 1);
    const first = ticket();
    const warmSend = remaining === count;
    if (warmSend) await takeSpawns();
    const source = await held(bot, first);
    inputs.push(source.text);
    expected.push(ack(first, claude));
    const high = { ...claude, effort: "high" } as const;
    const burst = [high, { ...high, model: "claude-opus-5-6" }, others[draw(others.length)], codex].slice(0, remaining);
    for (const model of burst) {
      expect((await pick(bot, model)).busy).toBe(true);
      remaining--;
    }
    if (warmSend) expect(await takeSpawns(), "warm send and live switches").toEqual([]);
    const next = burst.at(-1)!;
    const second = ticket();
    const third = ticket();
    inputs.push(second, third);
    expected.push(ack(second, next));
    for (const text of [second, third]) {
      expect(await post(bot, "messages", { text, deliver: "after" })).toMatchObject({ queued: true });
    }
    const from = stream.frames.length;
    if (next === codex) gate("tool");
    gate(first);
    let last = next;
    if (next === codex) {
      try {
        await toolStarted(bot, from);
        for (const model of [...others.filter(m => m !== target), target].slice(0, remaining)) {
          expect((await pick(bot, model)).busy).toBe(true);
          last = model;
          remaining--;
        }
      } finally {
        rmSync(file("tool"), { force: true });
      }
    }
    expected.push(ack(third, next));
    const state = await idle(bot, expected.at(-1));
    expect(state.modelSelection).toMatchObject(last);
    expect(state.pendingModelSelection).toBeFalsy();
    expect(state.messages.filter(m => m.role === "user").map(m => m.text)).toEqual(inputs);
    expect(replies(state)).toEqual(expected);
    const wire = receipts().slice(before);
    expect(wire.map(r => r.reply)).toEqual(expected);
    expect(lines("efforts").at(-1)).toBe("high");
    const packet = readTaskResumePacket(bot.threadId, { dir: file(".orbit/task-state") });
    expect(packet?.goal).toBe(goal);
    expect(packet?.asks).toMatchObject([{ id: "A1", ask, status: "open" }]);
    // A resumed session already has the packet. Check each actual handoff,
    // including the return to Claude on subsequent rounds.
    const route = [claude.instanceId, next.instanceId, next.instanceId];
    for (const [i, r] of wire.slice(-3).entries()) {
      if (route[i] === previous) continue;
      previous = route[i];
      expect(r.prompt, r.reply).toContain(ask);
      expect(r.prompt, r.reply).toContain(goal);
    }
    if (remaining) {
      await pick(bot, claude);
      remaining--;
    }
  }
  expect(picks - start).toBe(count);
}, Math.max(120_000, count * 2000));

it("Stop returns the queue in order, cancels the partial reply and leaves the new engine usable", async () => {
  const before = receipts().length;
  const bot = await create();
  const tag = ticket();
  const source = await held(bot, tag);
  await pick(bot, others[0]);
  const queue = [ticket(), ticket()];
  for (const text of queue) expect((await post(bot, "messages", { text })).queued).toBe(true);
  await pick(bot, codex);
  const stop = await post(bot, "interrupt", { threadId: bot.threadId });
  expect(stop.returned.map((r: Row) => r.text)).toEqual(queue);
  expect((await idle(bot)).modelSelection).toMatchObject(codex);
  gate(tag);
  for (const text of queue) {
    await post(bot, "messages", { text });
    await idle(bot, ack(text, codex));
  }
  const state = await read(bot);
  expect(state.messages.filter(m => m.role === "user").map(m => m.text)).toEqual([source.text, ...queue]);
  expect(state.messages.filter(m => m.role === "user")).toMatchObject([claude, codex, codex].map(({ model }) => ({ turnModel: { model } })));
  expect(state.messages.filter(m => m.stopped).map(m => m.text)).toEqual(["working"]);
  expect(replies(state)).toEqual(queue.map(text => ack(text, codex)));
  // Windows taskkill is asynchronous. Opening the gate after Stop can
  // produce one stale CLI answer, which must never reach the conversation.
  const wire = receipts().slice(before).map(r => r.reply);
  expect(wire.filter(text => text === ack(tag, claude)).length).toBeLessThanOrEqual(1);
  expect(wire.filter(text => text !== ack(tag, claude))).toEqual(replies(state));
});

function editForSwitch(bot: Bot, source: Row, expectedSelection: ModelSelection) {
  return harnessFetch(base + "/api/bots/" + bot.id + "/messages/" + source.id + "/edit", {
    method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({ text: source.text, expectedSelection }),
  });
}

// Same three requests as switchFromNoReply. A later plain Stop can reach
// the server after the switch stop but before its edit.
async function rerun(laterStop: boolean) {
  const before = receipts().length;
  const bot = await create();
  const tag = ticket();
  const source = await held(bot, tag);
  await pick(bot, codex, true);
  expect(await post(bot, "interrupt", { threadId: bot.threadId, requireSettled: true })).toMatchObject({ stopped: true, returned: [] });
  if (laterStop) await post(bot, "interrupt", {});
  const res = await editForSwitch(bot, source, codex);
  expect(res.status).toBe(laterStop ? 409 : 202);
  const state = await idle(bot);
  if (laterStop) expect(state.messages.filter(m => m.role === "user").map(m => m.id)).toEqual([source.id]);
  const answers = replies(state);
  if (answers.length) expect(answers).toEqual([ack(tag, codex)]);
  expect(receipts().slice(before).map(r => r.reply)).toEqual(answers);
  return answers.length;
}

it("reruns a live switch exactly once on the selected engine", async () => {
  expect(await rerun(false)).toBe(1);
});
it("drops a delayed switch rerun after a newer Stop", async () => {
  expect(await rerun(true)).toBe(0);
});

it("switches back to the running model on a silent turn after an earlier Stop", async () => {
  const bot = await create();
  const first = ticket();
  await held(bot, first);
  await post(bot, "interrupt", { threadId: bot.threadId });
  await idle(bot);
  gate(first);

  const tag = ticket();
  const from = stream.frames.length;
  const { message } = await post(bot, "messages", { text: tag + " hold:" + tag });
  await stream.until(f => f.event?.threadId === bot.threadId && f.event.type === "turn.started" && stream.frames.indexOf(f) >= from);
  expect(await pick(bot, codex)).toMatchObject({ busy: true, modelSelection: claude, pendingModelSelection: codex });
  expect(await pick(bot, claude, true)).toMatchObject({ busy: true, modelSelection: claude, pendingModelSelection: null });
  const stop = await post(bot, "interrupt", { threadId: bot.threadId, requireSettled: true });
  expect({ stopped: stop.stopped, busy: (await read(bot)).busy }).toEqual({ stopped: true, busy: false });
  gate(tag);
  expect((await editForSwitch(bot, message, claude)).status).toBe(202);
  const edited = await idle(bot, ack(tag, claude));
  expect(replies(edited)).toEqual([ack(tag, claude)]);
  expect(edited.messages.filter(m => m.role === "user").at(-1)).toMatchObject({ turnModel: { model: claude.model } });
});

async function switchWithJob() {
  rmSync(file("wake"), { force: true });
  rmSync(file("result"), { force: true });
  const job = { ...claude, instanceId: "job" };
  const bot = await create(job);
  const first = ticket();
  await post(bot, "messages", { text: first });
  await idle(bot, ack(first, job));
  const pid = receipts().at(-1)!.pid;
  expect([...engines.values()]).toContain(pid + " job");
  // One pick is enough to reproduce the collision. The default also
  // crosses the other engines while the same background CLI is alive.
  if (count > 1) for (const model of others) await pick(bot, model);
  await pick(bot, codex);
  return { bot, pid, first, job };
}

async function background(overlap: boolean) {
  const before = receipts().length;
  const { bot, pid, first, job } = await switchWithJob();
  const next = ticket();
  const from = stream.frames.length;
  if (overlap) gate("tool");
  await post(bot, "messages", { text: next });
  try {
    if (overlap) await toolStarted(bot, from);
    else await idle(bot, ack(next, codex));
    expect([...engines.values()]).toContain(pid + " job");
    writeFileSync(file("result"), "ok");
    gate("wake");
    await stream.until(f => f.threadId === bot.threadId && f.message?.kind === "note" && f.message.text === "background task done");
    if (overlap) expect((await read(bot)).busy).toBe(true);
  } finally {
    rmSync(file("tool"), { force: true });
  }
  const done = await idle(bot, "ack background by codex");
  expect(done.modelSelection).toMatchObject(codex);
  const expected = [ack(first, job), ack(next, codex), "ack background by codex"];
  expect(replies(done)).toEqual(expected);
  expect(done.messages.filter(m => m.kind === "note").map(m => m.text)).toEqual(["background task done"]);
  const wire = receipts().slice(before);
  expect(wire.map(r => r.reply)).toEqual(expected);
  expect(wire.at(-1)!.prompt.match(/background task done/g)).toHaveLength(1);
  expect(stream.frames.slice(from).filter(f => f.event?.threadId === bot.threadId && f.event.providerInstanceId === "job")).toEqual([]);
}

it("delivers the background completion once after the new engine goes idle", async () => {
  await background(false);
});
it("delivers the previous engine's completion once during a new engine's tool call", async () => {
  await background(true);
});

// Wait for init, keeping the old CLI inside its continuation until the test
// releases the result. A delay before init would leave the chat idle.
async function heldWake() {
  const { bot, pid } = await switchWithJob();
  const next = ticket();
  const sentAt = stream.frames.length;
  await post(bot, "messages", { text: next });
  await idle(bot, ack(next, codex));
  await stream.until(f => f.kind === "bot" && f.bot.id === bot.id && !f.bot.busy && stream.frames.indexOf(f) >= sentAt);
  const from = stream.frames.length;
  gate("wake");
  await vi.waitFor(async () => expect((await read(bot)).busy).toBe(true), { timeout: 3000 });
  return { bot, pid, from };
}

it.each(["empty", "fail"])("counts diverted usage without showing the turn (%s)", async result => {
  const { bot, from } = await heldWake();
  const usage = (state: Snapshot) => state.tasks.find(task => task.threadId === bot.threadId)!.usage;
  const before = await read(bot);
  const prior = usage(before);
  writeFileSync(file("result"), result);
  const after = await idle(bot);
  expect(usage(after)).toMatchObject({
    input: prior.input + 10, output: prior.output + 5, costUsd: (prior.costUsd ?? 0) + 0.01, turns: prior.turns + 1,
  });
  expect(after.messages).toEqual(before.messages);
  expect(stream.frames.slice(from).filter(f => f.event?.threadId === bot.threadId && f.event.providerInstanceId === "job")).toEqual([]);
});

it("releases queued text when a silent diverted turn stalls", async () => {
  const { bot, pid } = await heldWake();
  const tag = ticket();
  expect((await post(bot, "messages", { text: tag, deliver: "after" })).queued).toBe(true);
  const before = receipts().length;
  try {
    child.send("stall");
    await vi.waitFor(() => expect(receipts()[before]?.reply).toBe(ack(tag, codex)), { timeout: 3000 });
    await vi.waitFor(() => expect([...engines.values()]).not.toContain(pid + " job"), { timeout: 5000 });
  } finally {
    writeFileSync(file("result"), "empty");
    await idle(bot, ack(tag, codex));
  }
  expect(receipts().slice(before).map(r => r.reply)).toEqual([ack(tag, codex)]);
});

it("shows an open chat as busy only while the previous engine is running", async () => {
  const { bot, from } = await heldWake();
  const state = (busy: boolean, since: number) => stream.until(f =>
    f.kind === "bot" && f.bot.id === bot.id && f.bot.busy === busy && stream.frames.indexOf(f) >= since);
  let releasedAt: number;
  try {
    const frame = await state(true, from);
    expect(frame.bot).toMatchObject({ modelSelection: codex, workingThreadId: null });
  } finally {
    releasedAt = stream.frames.length;
    writeFileSync(file("result"), "empty");
  }
  await state(false, releasedAt);
  expect((await read(bot)).busy).toBe(false);
  expect(stream.frames.slice(from).filter(f => f.event?.threadId === bot.threadId && f.event.providerInstanceId === "job")).toEqual([]);
});

it("Stop releases a previous engine's running continuation before its result", async () => {
  const { bot, pid } = await heldWake();
  await post(bot, "interrupt", { threadId: bot.threadId });
  const tag = ticket();
  try {
    await vi.waitFor(async () => expect((await read(bot)).busy).toBe(false), { timeout: 1250 });
    expect((await post(bot, "messages", { text: tag })).queued).not.toBe(true);
  } finally {
    writeFileSync(file("result"), "ok");
  }
  await vi.waitFor(() => expect([...engines.values()]).not.toContain(pid + " job"), { timeout: 5000 });
  const done = await idle(bot, ack(tag, codex));
  expect(done.messages.filter(m => m.kind === "note")).toEqual([]);
});

it.each(["restore", "leave in Trash"])("Delete stops the previous engine before its result (%s)", async action => {
  const { bot, pid } = await heldWake();
  expect([...engines.values()]).toContain(pid + " job");
  const before = receipts().length;
  const tag = ticket();
  try {
    await api("DELETE", "bots/" + bot.id);
    expect(await read(bot)).toBeUndefined();
    await vi.waitFor(() => expect([...engines.values()]).not.toContain(pid + " job"), { timeout: 4000 });
    if (action === "restore") {
      await api("POST", "bot-trash/" + bot.id + "/restore");
      expect((await read(bot)).busy).toBe(false);
      expect((await post(bot, "messages", { text: tag, deliver: "after" })).queued).not.toBe(true);
      await idle(bot, ack(tag, codex));
    }
  } finally {
    writeFileSync(file("result"), "ok");
  }
  if (action === "restore") {
    expect(receipts().slice(before).map(r => r.reply)).toEqual([ack(tag, codex)]);
    expect((await read(bot)).messages.filter(m => m.kind === "note")).toEqual([]);
  } else {
    expect(await read(bot)).toBeUndefined();
  }
});

it.each(["Stop", "release"])("keeps queued sends through Take notes home until %s", async action => {
  const other = await create();
  const peer = await create();
  const { group } = await api("POST", "groups", { name: "Design", memberIds: [other.id, peer.id] });
  const { message } = await api("POST", `groups/${group.id}/messages`, { text: "Review the schedule" });
  await vi.waitFor(async () => {
    const room = (await api("GET", "bots")).groups.find((g: Bot) => g.id === group.id);
    expect(room.working).toBe(false);
  }, { timeout: 12_000 });

  const { bot, pid } = await heldWake();
  const queue = [ticket(), ticket()];
  const queuedRows = (state: Snapshot) => state.messages.filter(m => m.role === "user" && queue.includes(m.text)).map(m => m.text);
  const before = receipts().length;
  const tag = ticket();
  try {
    await api("PATCH", "bots/" + bot.id, { chiefOfStaff: true });
    for (const text of queue) {
      const send = { text, threadId: bot.threadId, sendId: crypto.randomUUID(), actedAt: Date.now() };
      expect((await post(bot, "messages", { ...send, deliver: "after" })).queued).toBe(true);
    }
    const saved = await api("POST", "notes-home", { groupId: group.id, messageId: message.id });
    expect(saved.botId).toBe(bot.id);
    if (saved.open) await post(bot, "tasks/" + saved.threadId, {});
    else await expect(post(bot, "tasks/" + saved.threadId, {})).rejects.toThrow("409");

    // An unrelated completion drains every bot's queue.
    await post(other, "messages", { text: tag });
    await idle(other, ack(tag, claude));
    const pending = (await api("GET", "bots")).queued[bot.threadId] ?? [];
    if (saved.open) await post(bot, "tasks/" + bot.threadId, {});
    expect.soft(pending.map((row: Row) => row.text)).toEqual(queue);
    expect.soft(queuedRows(await read(bot))).toEqual([]);
    expect.soft(receipts().slice(before).map(r => r.reply)).toEqual([ack(tag, claude)]);
    expect.soft(saved.open).toBe(false);
    if (action === "Stop") {
      const stop = await post(bot, "interrupt", {});
      expect(stop.returned.map((row: Row) => row.text)).toEqual(queue);
      await vi.waitFor(() => expect([...engines.values()]).not.toContain(pid + " job"), { timeout: 5000 });
    }
  } finally {
    writeFileSync(file("result"), "empty");
  }
  const sent = action === "Stop" ? [] : queue;
  const done = await idle(bot, sent.length ? ack(sent[1], codex) : undefined);
  expect(queuedRows(done)).toEqual(sent);
  expect(receipts().slice(before).map(r => r.reply)).toEqual([ack(tag, claude), ...sent.map(text => ack(text, codex))]);
}, 35_000);

it.each(["fail", "empty", "ok"])("drains a queued send as soon as a previous engine settles (%s)", async result => {
  const { bot } = await heldWake();
  const tag = ticket();
  expect((await post(bot, "messages", { text: tag, deliver: "after" })).queued).toBe(true);
  const before = receipts().length;
  const start = performance.now();
  writeFileSync(file("result"), result);
  try {
    // Well below the pane wake debounce, even on a cold fake engine.
    await vi.waitFor(() => expect(receipts()[before]?.reply).toBe(ack(tag, codex)), { timeout: 1250, interval: 25 });
    console.log({ result, queueDrainMs: Math.round(performance.now() - start) });
    const done = await idle(bot, ack(tag, codex));
    expect(done.messages.filter(m => m.kind === "note").map(m => m.text)).toEqual(result === "ok" ? ["background task done"] : []);
    const wire = receipts().slice(before);
    expect(wire.map(r => r.reply)).toEqual([ack(tag, codex)]);
    expect(wire[0].prompt.match(/background task done/g) ?? []).toHaveLength(result === "ok" ? 1 : 0);
  } finally {
    await post(bot, "interrupt", {});
  }
});

async function connectProbe(bot: Bot) {
  connected = false;
  const { messageIds } = await api("POST", "internal/connectors/request", {
    botId: bot.id, threadId: bot.threadId, resumeKey: "probe-app", slugs: ["probe"],
  }, await harnessToken(base));
  connected = true;
  const status = await api("GET", `bots/${bot.id}/connector-cards/${messageIds[0]}/status?threadId=${bot.threadId}`);
  expect(status.connected).toBe(true);
}

async function provideProbeKey(bot: Bot) {
  const host = `probe-${bot.id}.example`;
  const name = "Probe Key";
  const { messageId } = await api("POST", "internal/request-credential", {
    fromBotId: bot.id, fromThreadId: bot.threadId, credentialId: "custom", service: { name, host },
  }, await harnessToken(base));
  await api("PUT", "config?secretStorage=external", {
    customKeys: { [host]: { name, header: "authorization", prefix: "Bearer ", key: "dummy-probe-key" } },
  });
  expect((await post(bot, "secret-cards/" + messageId + "/provided", { threadId: bot.threadId })).resumed).toBe(true);
}

// Exercise each card alone. An unrelated foreground completion would
// drain both queues and hide a missing wake-up on the diverted path.
it.each([
  ["connector", "empty"], ["connector", "fail"],
  ["credential", "empty"], ["credential", "fail"],
  ["both", "queued"],
])("resumes %s after a diverted wake (%s)", async (card, result) => {
  const { bot } = await heldWake();
  const before = receipts().length;
  const queued = result === "queued" ? ticket() : undefined;
  const expected: string[] = [];
  try {
    if (card !== "credential") {
      await connectProbe(bot);
      expected.push("Wink connection update: the user securely connected Probe App");
    }
    if (card !== "connector") {
      await provideProbeKey(bot);
      expected.push("Wink credential update: the user securely provided Probe Key");
    }
    if (queued) {
      expect((await post(bot, "messages", { text: queued, deliver: "after" })).queued).toBe(true);
      expected.unshift(queued);
    }
    expect(receipts()).toHaveLength(before);
  } finally {
    writeFileSync(file("result"), queued ? "empty" : result);
  }
  await vi.waitFor(() => expect(receipts().length - before).toBe(expected.length), { timeout: 3000 });
  await idle(bot);
  const wire = receipts().slice(before);
  expect(wire.map(r => r.prompt)).toEqual(expected.map(text => expect.stringContaining(text)));
  for (const r of wire) {
    expect(r.reply).toMatch(/ by codex$/);
    expect(r.prompt).not.toContain("dummy-probe-key");
  }
});

it("dispatches a ready delegation when the only diverted turn settles silently", async () => {
  const { bot } = await heldWake();
  const sender = await create();
  const warm = ticket();
  await post(sender, "messages", { text: warm });
  await idle(sender, ack(warm, claude));
  const tag = ticket();
  const message = "Review the release checklist";
  try {
    await held(sender, tag);
    const handoff = await api("POST", "internal/delegate-bot", { toBotId: bot.id, message }, senderToken());
    expect(handoff).toMatchObject({ queued: true });
    gate(tag);
    const source = await idle(sender, ack(tag, claude));
    expect(source.messages).toContainEqual(expect.objectContaining({
      comm: expect.objectContaining({ taskId: handoff.taskId, state: "ready" }),
    }));
  } finally {
    gate(tag);
    writeFileSync(file("result"), "empty");
  }
  await vi.waitFor(() => expect(receipts().at(-1)?.prompt).toContain(message), { timeout: 3000 });
  await idle(bot);
});
