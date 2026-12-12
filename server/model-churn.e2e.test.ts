// node scripts/test-model-churn.mjs [--switches 48] [--strict]
// Counts picks in the seeded loop. The focused Stop, rerun and background
// probes also run at small counts. Wait on driver events, never on sleeps.
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { callTool } from "./drivers/terminal-proxy.ts";
import type { ModelSelection } from "./contracts.ts";
import { readTaskResumePacket } from "./task-state.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { harnessFetch, spawnHarness } from "./testing/harness-auth.ts";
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
const claude = { instanceId: "claude", model: "claude-sonnet-5-5", mode: "pinned", effort: "low" } as const;
const codex = { instanceId: "codex", model: "gpt-6.2-sol", mode: "pinned", effort: "high" } as const;
const others: ModelSelection[] = [
  { instanceId: "gemini", model: "gemini-4-hydrogen-high", mode: "pinned" },
  { instanceId: "grok", model: "grok-4.7", mode: "pinned" },
  { instanceId: "muse", model: "muse-spark-1.3", mode: "pinned" },
];
let base: string;
const bridgeModule = "../electron/terminal-bridge.mjs";
const { createTerminalBridge } = await import(bridgeModule);
const bridge = createTerminalBridge({ host: { readBot: () => ({ panes: [] }), sendBot() {}, openForBot: () => ({ sessionId: "pane", generation: 1 }) } });
let child: ChildProcess;
let stream: SseRecorder;
let stderr = "";
let picks = 0;
let sent = 0;
let processes = 0;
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
type Snapshot = Bot & { busy: boolean; messages: Row[]; modelSelection: ModelSelection; pendingModelSelection?: ModelSelection };

type ChatRequest = { text: string; deliver?: "after" } | { threadId?: string; requireSettled?: boolean };
type RequestBody = ChatRequest | { modelSelection: ModelSelection; holdForSwitch?: boolean; notifications?: boolean }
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
  const access = await bridge.start();
  const port = await freePortBlock([0, 1, 2]);
  tracker.listen(port + 2, "127.0.0.1");
  await once(tracker, "listening");
  base = "http://127.0.0.1:" + port;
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
    job: engine("job", "claudeAgent", "claude-cli", { FAKE_CLAUDE_MODE: "background-task", FAKE_CLAUDE_TASK_GATE: file("wake") }),
    codex: engine("codex", "codex", "codex-app-server", { FAKE_CODEX_TOOL_GATE: file("tool") }),
    watcher: engine("watcher", "codex", "codex-app-server", { FAKE_CODEX_MODE: "native-watcher" }),
    gemini: engine("gemini", "antigravityAgent", "agy-cli"),
    grok: engine("grok", "grokAgent", "acp-cli"),
    muse: engine("muse", "museAgent", "msp-cli", { META_API_KEY: "fixture-meta-key" }),
  };
  // The notes extractor independently quotes old user lines to an engine.
  writeFileSync(file(".orbit/config.json"), JSON.stringify({ instances, features: { memoryNotes: false } }));
  // Windows child.kill bypasses the registry's shutdown handler.
  const boot = 'await import("./server/index.ts"); process.on("message", m => { if (m === "done") process.emit("SIGTERM"); });';
  child = spawnHarness(process.execPath, ["--input-type=module", "-e", boot], {
    cwd: join(import.meta.dirname, ".."), windowsHide: true,
    env: {
      ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec"].map(key => [key, process.env[key]])),
      OMB_TERMINAL_URL: access.url, OMB_TERMINAL_TOKEN: access.token,
      ProgramFiles: process.env.ProgramFiles,
      HOME: home, USERPROFILE: home, OMB_PORT: String(port), CODEX_HOME: file(".codex"),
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
  if (child?.connected) child.send("done");
  await waitForExit(child, { graceMs: 10_000 });
  await bridge.close();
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
async function record(bot: Bot) {
  const token = JSON.parse(readFileSync(file("dump"), "utf8")).mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
  await api("POST", "internal/task-state", {
    fromBotId: bot.id, fromThreadId: bot.threadId, goal, asks: [{ ask, status: "open" }],
  }, token);
}

const watcher = { ...codex, instanceId: "watcher" };
for (const [change, target] of [
  ["model", { ...watcher, model: "gpt-6.2" }],
  ["engine", claude],
  ["effort", { ...watcher, effort: "medium" }],
] as const) {
  it("reports a stopped Codex watcher only on the first turn after changing " + change, async () => {
    const bot = await create(watcher);
    const send = async (model: ModelSelection) => {
      const tag = ticket();
      await post(bot, "messages", { text: tag });
      await idle(bot, ack(tag, model));
      return receipts().at(-1)!;
    };
    const first = await send(watcher);
    await pick(bot, target);
    const replacement = await send(target);
    const next = await send(target);
    // Release the warm Codex slot before the next case.
    if (target.instanceId === watcher.instanceId) await pick(bot, claude);
    expect(replacement.pid).not.toBe(first.pid);
    expect(next.pid).toBe(replacement.pid);
    const notices = [first, replacement, next].map(r => r.prompt.match(/Stopped "npm run watch" in /g)?.length ?? 0);
    expect(notices).toEqual([0, 1, 0]);
  });
}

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
    const source = await held(bot, first);
    inputs.push(source.text);
    expected.push(ack(first, claude));
    const high = { ...claude, effort: "high" } as const;
    const burst = [high, { ...high, model: "claude-opus-5-5" }, others[draw(others.length)], codex].slice(0, remaining);
    for (const model of burst) {
      expect((await pick(bot, model)).busy).toBe(true);
      remaining--;
    }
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
    expected.push(ack(third, last));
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
    const route = [claude.instanceId, next.instanceId, last.instanceId];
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
  expect(state.messages.filter(m => m.stopped).map(m => m.text)).toEqual(["working"]);
  expect(replies(state)).toEqual(queue.map(text => ack(text, codex)));
  // Windows taskkill is asynchronous. Opening the gate after Stop can
  // produce one stale CLI answer, which must never reach the conversation.
  const wire = receipts().slice(before).map(r => r.reply);
  expect(wire.filter(text => text === ack(tag, claude)).length).toBeLessThanOrEqual(1);
  expect(wire.filter(text => text !== ack(tag, claude))).toEqual(replies(state));
});

// Keep setup, successful foreground replies and unexpected errors outside
// the inverted assertion. --strict runs the same assertion normally.
function knownBreak(name: string, probe: () => Promise<number>, expected: number) {
  describe("known failure: " + name, () => {
    let actual: number;
    beforeAll(async () => { actual = await probe(); });
    const check = process.env.OMB_CHURN_STRICT === "1" ? it : it.fails;
    check("expected reply count " + expected, () => expect(actual, name).toBe(expected));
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
  const res = await harnessFetch(base + "/api/bots/" + bot.id + "/messages/" + source.id + "/edit", {
    method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({ text: source.text, expectedSelection: codex }),
  });
  expect(laterStop ? [200, 202, 409] : [202]).toContain(res.status);
  const state = await idle(bot);
  const answers = replies(state);
  if (answers.length) expect(answers).toEqual([ack(tag, codex)]);
  expect(receipts().slice(before).map(r => r.reply)).toEqual(answers);
  return answers.length;
}

it("reruns a live switch exactly once on the selected engine", async () => {
  expect(await rerun(false)).toBe(1);
});
knownBreak("a delayed switch rerun overrides a newer Stop", () => rerun(true), 0);

async function background(overlap: boolean) {
  const before = receipts().length;
  rmSync(file("wake"), { force: true });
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
  const next = ticket();
  const from = stream.frames.length;
  if (overlap) gate("tool");
  await post(bot, "messages", { text: next });
  try {
    if (overlap) await toolStarted(bot, from);
    else await idle(bot, ack(next, codex));
    expect([...engines.values()]).toContain(pid + " job");
    gate("wake");
    await vi.waitFor(async () => expect((await read(bot)).messages.filter(m => m.kind === "note" && m.text.includes("fake task"))).toHaveLength(1), { timeout: 5000 });
    if (overlap) expect((await read(bot)).busy).toBe(true);
  } finally {
    rmSync(file("tool"), { force: true });
  }
  await vi.waitFor(() => expect(receipts().slice(before)).toHaveLength(3), { timeout: 10_000 });
  const done = await idle(bot);
  expect(done.modelSelection).toMatchObject(codex);
  const wake = receipts().at(-1)!;
  expect(wake.prompt).toContain("fake task");
  expect(wake.reply).toMatch(/by codex$/);
  expect(replies(done)).toEqual([ack(first, job), ack(next, codex), wake.reply]);
  expect([...engines.values()]).not.toContain(pid + " job");
  expect(stream.frames.slice(from).filter(f => f.event?.threadId === bot.threadId && f.event.providerInstanceId === "job" && f.event.type === "turn.started")).toEqual([]);
  return done.messages.filter(m => m.kind === "note" && m.text.includes("fake task")).length;
}

it("delivers the background completion once after the new engine goes idle", async () => {
  expect(await background(false)).toBe(1);
});
it("R4 forwards a parked completion once while the new engine is busy", async () => {
  expect(await background(true)).toBe(1);
});

async function tools(bot: Bot, tag = ticket(), send = true) {
  gate(tag + ".tool");
  if (send) await post(bot, "messages", { text: tag });
  const env = await vi.waitFor(() => JSON.parse(readFileSync(file(tag + ".env"), "utf8")), { timeout: 8000 }).catch(async error => {
    rmSync(file(tag + ".tool"), { force: true });
    throw new Error(String(error) + stderr + JSON.stringify((await read(bot)).messages.slice(-3)));
  });
  const tool = async (name: string, args: Record<string, unknown>) => {
    const result = await callTool(name, fetch, { harness: base, host: bridge.credentials().url, token: env.OMB_TERMINAL_TOKEN, botId: bot.id, commsToken: env.OMB_COMMS_TOKEN, jobGrant: env.OMB_JOB_GRANT }, args);
    const text = result.content[0].text;
    expect(result.isError, text + " " + stderr).toBeFalsy();
    return text;
  };
  return { tool, tag, release: () => rmSync(file(tag + ".tool"), { force: true }) };
}

it("interrupt preserves an accepted launch, rerunning finds it and idle Stop ends just that chat", async () => {
  const bot = await create();
  const first = await tools(bot);
  const request = { label: "watch", command: "node stop-job.cjs", cwd: home, background: true };
  writeFileSync(file("stop-job.cjs"), `
    const fs = require("fs");
    fs.appendFileSync("started", "x");
    console.log("still running");
    setTimeout(() => process.exit(), 45000);
  `);
  let id: string;
  const source = (await read(bot)).messages.find(m => m.text === first.tag)!;
  try {
    id = (await first.tool("terminal_spawn", request)).match(/job-[\da-f-]{36}/)![0];
    await vi.waitFor(() => expect(lines("started")).toEqual(["x"]), { timeout: 5000 });
    await pick(bot, codex, true);
    expect(await post(bot, "interrupt", { threadId: bot.threadId, requireSettled: true })).toMatchObject({ stopped: true });
  } finally { first.release(); }
  rmSync(file(first.tag + ".env"));
  gate(first.tag + ".tool");
  await post(bot, "messages/" + source.id + "/edit", { text: first.tag });
  const replay = await tools(bot, first.tag, false);
  try {
    expect(await replay.tool("terminal_spawn", request)).toContain(id);
    expect(await replay.tool("terminal_read", { sessionId: id })).toContain("still running");
  } finally { replay.release(); }
  await idle(bot, ack(first.tag, codex));
  await post(bot, "interrupt", {});
  await vi.waitFor(async () => {
    const notes = (await read(bot)).messages.filter(m => m.kind === "note" && m.text.includes(id));
    expect(notes).toHaveLength(1);
    expect(notes[0].text).toContain("stopped");
  }, { timeout: 5000 });
  expect(lines("started")).toEqual(["x"]);
});

for (const [i, model] of [claude, codex, ...others].entries()) {
  it("keeps a gated job and watcher from " + model.instanceId + " across switches", async () => {
    const bot = await create(model);
    const beat = "beats-" + i;
    const command = (kind: string) => ({
      label: kind, background: true, cwd: home, command: "node heartbeat.cjs " + beat + kind,
    });
    writeFileSync(file("heartbeat.cjs"), `
      const fs = require('fs'), id = process.argv[2];
      fs.appendFileSync(id + '.runs', 'x');
      console.log('watching', id);
      const timer = setInterval(() => {
        fs.appendFileSync(id, '.');
        if (fs.existsSync(id + '.done')) process.exit(7);
      }, 40);
      setTimeout(() => process.exit(90), 60000);
    `);
    const start = await tools(bot);
    let id: string, watcher: string;
    try {
      id = (await start.tool("terminal_spawn", command("build"))).match(/job-[\da-f-]{36}/)![0];
      watcher = (await start.tool("terminal_spawn", command("watch"))).match(/job-[\da-f-]{36}/)![0];
      expect(await start.tool("terminal_spawn", command("watch"))).toContain(watcher);
      await vi.waitFor(() => expect(lines(beat + "build")[0]?.length).toBeGreaterThan(0), { timeout: 5000 });
    } finally { start.release(); }
    await idle(bot, ack(start.tag, model));
    const n = lines(beat + "build")[0].length;
    const target = i === 0 ? codex : claude;
    if (model.instanceId === "codex") await pick(bot, { ...codex, model: "gpt-6.2" });
    await pick(bot, target);
    await pick(bot, model);
    await pick(bot, target);
    const next = await tools(bot);
    try {
      expect(await next.tool("terminal_read", { sessionId: id })).toContain("watching " + beat + "build");
      expect(await next.tool("terminal_close", { sessionId: watcher })).toContain(watcher);
      expect(lines(beat + "build")[0].length).toBeGreaterThan(n);
      expect(lines(beat + "watch.runs")).toEqual(["x"]);
    } finally { next.release(); }
    await idle(bot, ack(next.tag, target));
    const before = receipts().length;
    gate(beat + "build.done");
    await vi.waitFor(() => expect(receipts().slice(before)).toHaveLength(1), { timeout: 10_000 });
    const wake = receipts().at(-1)!;
    expect(wake.prompt).toContain(id);
    expect(wake.prompt).toContain("exit code 7");
    expect(wake.reply).toContain("by " + target.instanceId);
    const done = await idle(bot, wake.reply);
    expect(done.messages.filter(m => m.kind === "note" && m.text.includes(id))).toHaveLength(1);
  }, 35_000);
}
