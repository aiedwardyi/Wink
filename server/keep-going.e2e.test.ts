import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { KEEP_GOING_INTERVAL_MS } from "./keep-going.ts";
import { harnessFetch, spawnHarness, stopHarness } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const port = await freePortBlock([0, 1, 2]);
const here = import.meta.dirname;
const ids = ["ready", "partway", "preview", "needs", "reload", "off"];
const checks = new Map<string, object>();
let held = false;
let beforeOff: boolean | undefined;
const now = Date.now();
const base = `http://127.0.0.1:${port}`;
let home: string;
let server: ChildProcess;
let errors = "";

async function api(path: string, body?: object) {
  const response = await harnessFetch(base + path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
  if (!response.ok) throw new Error(`${response.status} ${path}: ${await response.text()}`);
  return response.json();
}

const bots = () => api("/api/bots?messages=60").then((data) => (data as { bots: Array<{ id: string; busy: boolean; keepGoing: unknown; messages: { kind: string; text?: string; tool?: { name: string } }[] }> }).bots);
const clock = (delta: number) => writeFileSync(join(home, "clock"), `=${now + delta}`);

beforeAll(async () => {
  home = createFixtureHome("keep-going-");
  const data = join(home, ".orbit");
  mkdirSync(join(data, "task-state"), { recursive: true });
  const save = (name: string, value: object) => writeFileSync(join(data, name), JSON.stringify(value));
  const cli = `"${process.execPath}" "${join(here, "testing", "fake-claude-cli.ts")}"`;
  const instance = { driver: "claudeAgent", config: { cli }, environment: { FAKE_CLAUDE_MODE: "happy" } };
  const report = { windows: [{ id: "five_hour", usedPercent: 14, resetsAt: null }], observedAt: new Date(now).toISOString() };
  save("config.json", { instances: { other: instance, delayed: instance } });
  save("rate-limits.json", { other: report, delayed: report });
  save("bots.json", ids.map(id => ({
    id, name: id, threadId: id + "-chat", title: "Gardener", description: "Tend the garden.", notifications: false, color: "blue", unread: false,
    createdAt: now - 60_000, modelSelection: { instanceId: id === "reload" ? "delayed" : "other", model: "claude-opus-5-6", mode: "pinned" }, resumeCursors: {},
    tasks: [{ threadId: id + "-chat", title: "Garden", createdAt: now - 60_000, resumeCursors: {} }],
  })));
  for (const id of ids) {
    const threadId = id + "-chat";
    save(`messages-${threadId}.json`, { activeLeafId: id + "-reply", messages: [
      { id: id + "-line", parentId: null, at: now - 40_000, role: "user", kind: "text", text: "Check the beds and tag the last one." },
      { id: id + "-reply", parentId: id + "-line", at: now - 20_000, role: "bot", kind: "text", text: "The first bed is checked." },
    ] });
    save(`task-state/${threadId}.json`, {
      v: 1, botId: id, threadId, goal: "Check the beds", plan: [{ step: "Tag the last bed", status: id === "partway" ? "active" : "pending" }],
      nextAction: "Tag the last bed", completed: [], evidence: [], artifacts: [],
      blockers: id === "needs" ? [{ kind: "input", note: "Choose the ink" }] : [],
      updatedAt: now - 20_000, updatedBy: "bot", flushReason: "turn-end", turnsAtWrite: 1,
    });
  }
  const pane = randomUUID();
  const bridge = { counts: { preview: 1 }, panes: { preview: ["Garden preview"] }, sessions: { preview: [pane] }, scripts: { [pane]: true } };
  const observe = join(home, "observe.mjs");
  writeFileSync(observe, `
    import { KeepGoing } from "${pathToFileURL(join(here, "keep-going.ts")).href}";
    import { ProviderReload } from "${pathToFileURL(join(here, "harness", "provider-reload.ts")).href}";
    import { setPriority, constants } from "node:os";
    setPriority(0, constants.priority.PRIORITY_BELOW_NORMAL);
    const wait = ProviderReload.prototype.wait;
    let paused = false;
    ProviderReload.prototype.wait = async function(instance) {
      if (instance === "delayed" && !paused) {
        paused = true;
        await new Promise(resolve => {
          const release = message => {
            if (message !== "ready") return;
            process.off("message", release);
            resolve();
          };
          process.on("message", release);
          process.send({ type: "reloading" });
        });
      }
      return wait.call(this, instance);
    };
    const check = KeepGoing.prototype.check;
    KeepGoing.prototype.check = async function(id) {
      const result = await check.call(this, id);
      process.send({ type: "checked", id, result });
      return result;
    };
    const get = globalThis.fetch;
    globalThis.fetch = (url, opts) => {
      if (String(url).startsWith(process.env.OMB_TERMINAL_URL)) return Promise.resolve(Response.json(String(url).endsWith("/pane-counts") ? ${JSON.stringify(bridge)} : {}));
      if (!String(url).startsWith("http://127.0.0.1:${port}/")) throw new Error("No outside services");
      return get(url, opts);
    };
  `);
  clock(0);
  const env: NodeJS.ProcessEnv = {
    HOME: home, USERPROFILE: home, OMB_DATA_DIR: data, OMB_USER_DATA: join(home, "user-data"), CLOCK_FILE: join(home, "clock"),
    OMB_PORT: String(port), OMB_TERMINAL_URL: `http://127.0.0.1:${port + 1}`, OMB_TERMINAL_TOKEN: "fixture",
    GLIMMER_BASE_URL: `http://127.0.0.1:${port + 2}/v1`, WINK_ROUTINES_AT_ONCE: "1",
  };
  for (const key of ["PATH", "SystemRoot", "TEMP", "TMP"]) if (process.env[key]) env[key] = process.env[key];
  server = spawnHarness(process.execPath, ["--import", pathToFileURL(join(here, "testing", "clock-hook.ts")).href, "--import", pathToFileURL(observe).href, join(here, "index.ts")],
    { cwd: join(here, ".."), env, stdio: ["ignore", "pipe", "pipe"] });
  server.stdout!.resume();
  server.stderr!.on("data", chunk => { errors += chunk; });
  server.on("message", (event: { type: string; id: string; result: object }) => {
    if (event.type === "checked") checks.set(event.id, event.result);
    if (event.type === "reloading") held = true;
  });
  await vi.waitFor(async () => {
    if (server.exitCode !== null) throw new Error(errors.slice(-1200));
    expect((await bots()).map(bot => bot.id)).toEqual(expect.arrayContaining(ids));
  }, { timeout: 30_000 });
  for (const id of ids) await api(`/api/bots/${id}/keep-going`, { on: true });
  await api("/api/bots/off/keep-going", { on: false });
  clock(KEEP_GOING_INTERVAL_MS + 1_000);
  await vi.waitFor(() => expect(held, JSON.stringify([...checks])).toBe(true), { timeout: 26_000 });
  try {
    beforeOff = (await bots()).find(bot => bot.id === "reload")?.busy;
    await api("/api/bots/reload/keep-going", { on: false });
  } finally {
    server.send("ready");
  }
  await vi.waitFor(() => expect([...checks.keys()], errors.slice(-900)).toEqual(expect.arrayContaining(ids.slice(0, -1))), { timeout: 15_000 });
}, 65_000);

afterAll(async () => {
  if (server?.exitCode === null) await stopHarness(server);
  if (home) removeTestData(home);
});

it("sends the pending step to the stand-in and respects off and input", async () => {
  expect(checks.get("ready")).toEqual({ dispatched: "Tag the last bed" });
  expect(checks.has("off")).toBe(false);
  expect(checks.get("needs")).toEqual({ skipped: "blockers" });
  await vi.waitFor(async () => {
    const rows = await bots();
    expect(rows.find(bot => bot.id === "needs")?.messages.some(row => row.tool?.name.includes("Choose the ink"))).toBe(true);
    const ready = rows.find(bot => bot.id === "ready")!;
    expect(ready.busy).toBeFalsy();
    expect(ready.messages.filter(row => row.kind === "text").length, errors.slice(-800)).toBeGreaterThan(2);
  }, { timeout: 15_000 });
});

it.each(["partway", "preview"])("takes the remaining step for %s", async id => {
  expect((await bots()).find(bot => bot.id === id)?.keepGoing).toEqual({ paused: null });
  expect(checks.get(id)).toEqual({ dispatched: "Tag the last bed" });
});

it("does not send after Off while the engine reloads", async () => {
  expect(beforeOff).toBe(false);
  await vi.waitFor(async () => {
    const bot = (await bots()).find(bot => bot.id === "reload")!;
    expect(bot.keepGoing).toBeNull();
    expect(bot.busy).toBe(false);
  }, { timeout: 15_000 });
  const bot = (await bots()).find(bot => bot.id === "reload")!;
  expect(bot.messages.filter(row => row.kind === "text")).toHaveLength(2);
});
