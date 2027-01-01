import type { ChildProcess } from "node:child_process";
import { on } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { KEEP_GOING_INTERVAL_MS } from "./keep-going.ts";
import { harnessFetch, spawnHarness, stopHarness } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const here = import.meta.dirname;
const port = await freePortBlock([0, 1, 2]);
const base = `http://127.0.0.1:${port}`;
const now = Date.parse("2026-10-12T22:00:00Z");
const home = createFixtureHome("keep-going-");
const data = join(home, ".orbit");
const observe = join(home, "observe.mjs");
const sent: { botId: string; turnId: string; token: string }[] = [];
const checks = new Map<string, object>();
let server: ChildProcess;
let held: string | undefined;
let log = "";

async function api(method: string, path: string, body?: object, token?: string) {
  const response = await harnessFetch(base + path, {
    method, headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) },
    body: body && JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
}

const bot = async (id: string) => (await api("GET", "/api/bots")).body.bots.find((b: { id: string }) => b.id === id);

async function finished(id: string) {
  for await (const [message] of on(server, "message")) if (message === "finished:" + id) return;
}

async function makeBot(name: string, autoApprove: boolean) {
  const { id, threadId } = (await api("POST", "/api/bots", {})).body.bot as { id: string; threadId: string };
  await api("PATCH", `/api/bots/${id}`, { name, autoApprove, modelSelection: { instanceId: "codex", model: "gpt-fake", mode: "pinned" } });
  const done = finished(id);
  await api("POST", `/api/bots/${id}/messages`, { text: "Hello" });
  await done;
  await vi.waitFor(async () => expect((await bot(id)).busy).toBe(false));
  return { id, threadId };
}

beforeAll(async () => {
  mkdirSync(join(data, "task-state"), { recursive: true });
  writeFileSync(join(data, "config.json"), JSON.stringify({ instances: { codex: { driver: "codex" } } }));
  writeFileSync(join(data, "rate-limits.json"), JSON.stringify({
    codex: { windows: [{ id: "five_hour", usedPercent: 10, resetsAt: null }], observedAt: new Date(now).toISOString() },
  }));
  writeFileSync(join(home, "clock"), `=${now}`);
  writeFileSync(observe, `
    import { AsyncLocalStorage } from "node:async_hooks";
    import { randomUUID } from "node:crypto";
    import { writeFileSync } from "node:fs";
    import { BUILT_IN_DRIVERS } from "${pathToFileURL(join(here, "drivers", "builtIn.ts")).href}";
    import { makeFakeDriver } from "${pathToFileURL(join(here, "testing", "fake-driver.ts")).href}";
    import { KeepGoing } from "${pathToFileURL(join(here, "keep-going.ts")).href}";
    import { ProviderUpdates } from "${pathToFileURL(join(here, "provider-updates.ts")).href}";
    import { Store } from "${pathToFileURL(join(here, "store.ts")).href}";
    let mode, store, release;
    const view = KeepGoing.prototype.view;
    KeepGoing.prototype.view = function(id) { mode = this; return view.call(this, id); };
    const check = KeepGoing.prototype.check;
    KeepGoing.prototype.check = async function(id) {
      const result = await check.call(this, id);
      process.send({ id, result });
      return result;
    };
    const threads = Store.prototype.holdThreads;
    Store.prototype.holdThreads = function(fn) { store = this; return threads.call(this, fn); };
    const fake = makeFakeDriver({ kind: "codex" });
    fake.driver.models = { default: "gpt-fake", options: [{ id: "gpt-fake", label: "Test", contextWindow: 200_000 }] };
    const create = fake.driver.create;
    let hold;
    const held = new Map();
    process.on("message", msg => {
      if (msg.advanceTo) {
        mode.tick();
        writeFileSync(process.env.CLOCK_FILE, "=" + msg.advanceTo);
        mode.tick();
      }
      if (msg.plan) {
        const packet = structuredClone(store.taskPacket(msg.threadId));
        delete packet.instructionStep;
        store.writeTaskPacket({ ...packet, plan: msg.plan, nextAction: msg.plan[0].step, blockers: [], updatedAt: Date.now() });
        process.send({ planned: msg.threadId });
      }
      if (msg.check) {
        const wake = new AsyncLocalStorage();
        const pending = ProviderUpdates.prototype.pending;
        ProviderUpdates.prototype.pending = function(kind) {
          if (!wake.getStore()) return pending.call(this, kind);
          ProviderUpdates.prototype.pending = pending;
          return new Promise(resolve => { release = resolve; process.send({ held: msg.check }); });
        };
        void wake.run(msg.check, () => mode.check(msg.check));
      }
      if (msg === "ready") release();
      if (msg.hold) hold = msg.hold;
      if (held.has(msg.release)) {
        held.get(msg.release)();
        held.delete(msg.release);
      }
    });
    fake.driver.create = async input => {
      const instance = await create(input);
      const { emit } = fake.created.get(input.instanceId);
      instance.adapter.capabilities = { sessionModelSwitch: "unsupported", agentsMcp: true, askApproval: false, readOnlyTurns: true, queueing: true };
      instance.adapter.steer = async () => true;
      instance.adapter.sendTurn = async ({ threadId, integrations }) => {
        const turnId = randomUUID();
        const { OMB_BOT_ID: botId, OMB_COMMS_TOKEN: token } = integrations.agents.env;
        const event = (type, fields) => emit({ provider: "codex", eventId: randomUUID(), createdAt: new Date().toISOString(), threadId, turnId, type, ...fields });
        const finish = () => {
          event("item.completed", { itemType: "assistant_text", text: "Done." });
          event("turn.completed", { ok: true });
          process.send("finished:" + botId);
        };
        event("turn.started");
        process.send({ botId, turnId, token });
        if (botId === hold) held.set(turnId, finish);
        else setImmediate(finish);
        return { turnId };
      };
      return instance;
    };
    BUILT_IN_DRIVERS.splice(0, BUILT_IN_DRIVERS.length, fake.driver);
    const get = globalThis.fetch;
    globalThis.fetch = (url, opts) => {
      if (String(url).startsWith(process.env.OMB_TERMINAL_URL)) return Promise.resolve(Response.json({ counts: {}, panes: {}, sessions: {} }));
      if (!String(url).startsWith("${base}/")) throw new Error("No outside services");
      return get(url, opts);
    };
  `);
  await boot();
}, 45_000);

async function boot() {
  const env: NodeJS.ProcessEnv = {
    HOME: home, USERPROFILE: home, OMB_DATA_DIR: data, OMB_USER_DATA: join(home, "user-data"), CLOCK_FILE: join(home, "clock"),
    OMB_PORT: String(port), OMB_TERMINAL_URL: `http://127.0.0.1:${port + 1}`, OMB_TERMINAL_TOKEN: "fixture",
    GLIMMER_BASE_URL: `http://127.0.0.1:${port + 2}/v1`, WINK_ROUTINES_AT_ONCE: "1",
  };
  for (const key of ["PATH", "SystemRoot", "TEMP", "TMP"]) if (process.env[key]) env[key] = process.env[key];
  server = spawnHarness(process.execPath, ["--import", pathToFileURL(join(here, "testing", "clock-hook.ts")).href, "--import", pathToFileURL(observe).href, join(here, "index.ts")],
    { cwd: join(here, ".."), env, stdio: ["ignore", "pipe", "pipe"] });
  let errors = "";
  server.stdout!.on("data", chunk => { log += chunk; });
  server.stderr!.on("data", chunk => { errors += chunk; });
  server.on("message", (event: typeof sent[number] & { held?: string; planned?: string; id: string; result?: object }) => {
    if (event.turnId) sent.push(event);
    if (event.result) checks.set(event.id, event.result);
    if (event.held) held = event.held;
    if (event.planned) planned.add(event.planned);
  });
  await vi.waitFor(async () => {
    if (server.exitCode !== null) throw new Error(errors.slice(-1200));
    expect((await api("GET", "/api/bots")).status).toBe(200);
  }, { timeout: 30_000 });
}

afterAll(async () => {
  await stopHarness(server);
  removeTestData(home);
});

it("refuses Auto when a delegated reply wakes the bot in its own chat", async () => {
  const { id, threadId } = await makeBot("Gardener", true);
  const peer = await makeBot("Helper", false);
  const from = { fromBotId: id, fromThreadId: threadId };
  const turns = () => sent.filter(turn => turn.botId === id);
  server.send({ hold: id });
  await api("POST", `/api/bots/${id}/messages`, { text: "Ask peer" });
  await vi.waitFor(() => expect(turns()).toHaveLength(2));
  const first = turns()[1]!;
  const reply = await api("POST", "/api/internal/delegate-bot", { ...from, toBotId: peer.id, message: "Check status and reply" }, first.token);
  expect(reply.status).toBe(200);
  server.send({ release: first.turnId });
  await vi.waitFor(() => expect(turns()).toHaveLength(3), { timeout: 20_000 });
  const wake = turns()[2]!;
  const result = await api("POST", "/api/internal/keep-going", { ...from, on: true }, wake.token);
  server.send({ release: wake.turnId });
  expect(result.status).toBe(403);
  expect((await bot(id)).keepGoing).toBeNull();
}, 60_000);

const planned = new Set<string>();
async function enable(plan: { step: string; status: string }[]) {
  const { id, threadId } = await makeBot("Builder", true);
  server.send({ threadId, plan });
  await vi.waitFor(() => expect(planned.has(threadId)).toBe(true));
  expect((await api("POST", `/api/bots/${id}/keep-going`, { on: true })).status).toBe(200);
  return id;
}

it("counts no start when Off cancels a wake during the update check", async () => {
  const id = await enable([{ step: "Step A", status: "pending" }]);
  const sends = () => sent.filter(turn => turn.botId === id).length;
  const before = sends();
  server.send({ check: id });
  await vi.waitFor(() => expect(held).toBe(id), { timeout: 10_000 });
  try {
    expect((await api("POST", `/api/bots/${id}/keep-going`, { on: false })).status).toBe(200);
  } finally {
    server.send("ready");
  }
  await vi.waitFor(async () => {
    expect(checks.has(id)).toBe(true);
    expect((await bot(id)).busy).toBe(false);
  });
  const { receipts } = JSON.parse(readFileSync(join(data, "keep-going.json"), "utf8")).bots[id];
  expect(sends() - before).toBe(0);
  expect.soft(receipts.filter((r: { outcome: string }) => r.outcome === "pending")).toEqual([]);
  expect(log).not.toContain(`Agentic Mode: ${id} started`);
}, 60_000);

it("holds a stop the person types while the bot's own wake runs", async () => {
  const id = await enable([{ step: "Step A", status: "pending" }]);
  const from = { fromBotId: id, fromThreadId: (await bot(id)).threadId };
  const turns = () => sent.filter(turn => turn.botId === id);
  const before = turns().length;
  server.send({ hold: id });
  server.send({ check: id });
  await vi.waitFor(() => expect(held).toBe(id), { timeout: 10_000 });
  server.send("ready");
  await vi.waitFor(() => expect(turns()).toHaveLength(before + 1), { timeout: 10_000 });
  const wake = turns().at(-1)!;
  const typed = await api("POST", `/api/bots/${id}/messages`, { text: "Please stop working on this for tonight" });
  const off = await api("POST", "/api/internal/keep-going", { ...from, on: false }, wake.token);
  const on = await api("POST", "/api/internal/keep-going", { ...from, on: true }, wake.token);
  server.send({ release: wake.turnId });
  expect(typed.body).toMatchObject({ ok: true, steered: true });
  expect([off.status, on.status]).toEqual([200, 403]);
  expect((await bot(id)).keepGoing).toBeNull();
}, 60_000);

it("resumes the active step before a pending one after a clean restart", async () => {
  const id = await enable([
    { step: "Step 1: migrate database", status: "active" },
    { step: "Step 2: deploy to prod", status: "pending" },
  ]);
  await stopHarness(server);
  await boot();
  const done = finished(id);
  server.send({ advanceTo: now + KEEP_GOING_INTERVAL_MS + 1_000 });
  await vi.waitFor(() => expect(checks.has(id)).toBe(true), { timeout: 10_000 });
  expect(checks.get(id)).toEqual({ dispatched: "Step 1: migrate database" });
  await done;
  await vi.waitFor(async () => expect((await bot(id)).busy).toBe(false));
  expect(JSON.parse(readFileSync(join(data, "keep-going.json"), "utf8")).bots[id].receipts).toMatchObject([
    { step: "Step 1: migrate database", outcome: "pending" },
  ]);
}, 60_000);
