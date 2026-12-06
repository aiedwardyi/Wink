// One owner per chat across account switches, replayed on the Pokkey 12-06 sequence with two fake accounts:
// a job starts on the old account, Main moves, the user sends, the job ends and its session wakes.
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { waitForExit } from "./testing/cleanup.ts";
import { spawnHarness as spawn, harnessFetch as fetch } from "./testing/harness-auth.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const PORT = 38800 + Math.floor(Math.random() * 10_000);
const BASE = "http://127.0.0.1:" + PORT;
let child: ChildProcess;
let home: string;
let stderr = "";

const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const res = await fetch(BASE + path, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
};
const rows = (log: string): { pid: number; text: string }[] =>
  existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((row) => JSON.parse(row)) : [];
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const bot = async (id: string) => (await api("GET", "/api/bots")).body.bots.find((row: { id: string }) => row.id === id);
const path = (name: string) => join(home, name);

beforeAll(async () => {
  home = createFixtureHome("omb-chat-owner-");
  const staticDir = join(home, "static");
  mkdirSync(join(home, ".orbit"), { recursive: true });
  mkdirSync(join(staticDir, "assets"), { recursive: true });
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>probe</title>");
  const account = (name: string, environment: Record<string, string>) => ({ driver: "claudeAgent", displayName: name, environment: {
    FAKE_CLAUDE_PROMPT_LOG: path(name + ".ndjson"), FAKE_CLAUDE_EFFECT_LOG: path("effects.ndjson"), FAKE_CLAUDE_WAKE_MODEL_MS: "300", ...environment,
  }, config: { cli: FAKE } });
  const job = (name: string) => ({ FAKE_CLAUDE_MODE: "background-task", FAKE_CLAUDE_TASK_GATE: path(name + "-gate") });
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances: {
    old: account("old", job("old")),
    main: account("main", { FAKE_CLAUDE_MODE: "happy" }),
    spent: account("spent", { ...job("spent"), FAKE_CLAUDE_RATE_LIMITS: "spent" }),
    fresh: account("fresh", job("fresh")),
    quick: account("quick", { ...job("quick"), FAKE_CLAUDE_RATE_LIMITS: "spent", FAKE_CLAUDE_WAKE_MODEL_MS: "0" }),
    noticed: account("noticed", { ...job("noticed"), FAKE_CLAUDE_RATE_LIMITS: "spent", FAKE_CLAUDE_WAKE_DELAY_MS: "never" }),
    effortful: account("effortful", job("effortful")),
    muse: { driver: "museAgent", environment: { META_API_KEY: "fixture" }, config: { cli: join(SERVER_DIR, "testing", "fake-msp-cli.ts") } },
  } }));
  child = spawn(process.execPath, ["--require", join(SERVER_DIR, "testing", "roomy-host.cjs"), join(SERVER_DIR, "index.ts")], {
    cwd: join(SERVER_DIR, ".."),
    env: {
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      HOME: home, USERPROFILE: home, OMB_PORT: String(PORT),
      OMB_BOX_API: "http://127.0.0.1:1", OMB_COMPOSIO_API: "http://127.0.0.1:1/api/v3.1",
      OMB_STATIC_DIR: staticDir, ORBIT_REMOTE_AUTO: "0",
    },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  child.stderr!.on("data", (c) => (stderr += c));
  const deadline = Date.now() + 25_000;
  for (;;) {
    try { if ((await fetch(BASE + "/api/health")).ok) break; } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error("server never came up. stderr:\n" + stderr);
    if (child.exitCode !== null) throw new Error("server exited " + child.exitCode + ". stderr:\n" + stderr);
    await new Promise((r) => setTimeout(r, 150));
  }
}, 40_000);

afterAll(async () => {
  for (const gate of ["old", "spent", "fresh", "quick", "noticed", "effortful"]) writeFileSync(path(gate + "-gate"), "open");
  await waitForExit(child, { signal: "SIGTERM" });
  removeTestData(home);
});

const newBot = async (instanceId: string) => (await api("POST", "/api/bots", { name: instanceId, modelSelection: { instanceId, model: "claude-sonnet-5" } })).body.bot as { id: string; threadId: string };
const switchTo = async (id: string, instanceId: string) =>
  expect((await api("PATCH", "/api/bots/" + id, { modelSelection: { instanceId, model: "claude-sonnet-5" } })).status).toBe(200);
/** Which account's process took this send. */
const send = async (id: string, text: string, accounts: string[]) => {
  expect((await api("POST", "/api/bots/" + id + "/messages", { text })).status).toBe(202);
  const took = () => accounts.filter((name) => rows(path(name + ".ndjson")).some((row) => row.text.includes(text)));
  await expect.poll(() => took().length, { timeout: 15_000 }).toBeGreaterThan(0);
  await expect.poll(async () => (await bot(id)).busy, { timeout: 15_000 }).toBe(false);
  return took();
};
const effects = () => rows(path("effects.ndjson"));
const pidOf = (name: string) => rows(path(name + ".ndjson")).at(-1)?.pid;
const doneLines = async (id: string) => (await bot(id)).messages.filter((row: { text?: string }) => row.text === "background task done").length;

describe("one owner per chat across an account switch", () => {
  it("keeps the old account while its job runs, then moves; the retired session never acts", async () => {
    const chat = await newBot("old");
    await send(chat.id, "start the talk eval", ["old"]);
    const oldPid = pidOf("old")!;
    await switchTo(chat.id, "main");
    const took = await send(chat.id, "cherry-pick onto int/ship", ["old", "main"]);
    const sessionsDuringJob = new Set(took).add("old").size;
    writeFileSync(path("old-gate"), "open");
    await expect.poll(() => effects().length, { timeout: 15_000 }).toBe(1);
    await expect.poll(async () => (await bot(chat.id)).busy, { timeout: 15_000 }).toBe(false);
    const retiredEffects = effects().filter((effect) => effect.pid === oldPid && took.includes("main")).length;
    expect.soft(await send(chat.id, "commit the eval record", ["old", "main"]), "after the job the chat moves").toEqual(["main"]);
    expect.soft(sessionsDuringJob, "one session runs the chat while the job is live").toBe(1);
    expect.soft(retiredEffects, "a retired session runs no tool").toBe(0);
    expect.soft(await doneLines(chat.id), "the job's result reaches the chat once").toBe(1);
    expect.soft((await bot(chat.id)).messages.some((row: { kind: string; tool?: { name: string } }) => row.kind === "activity" && /old/.test(row.tool?.name ?? "") && /main/.test(row.tool?.name ?? "")), "the hold is said in one line").toBe(true);
    await expect.poll(() => alive(oldPid), { timeout: 5_000 }).toBe(false).catch(() => {});
    expect.soft(alive(oldPid), "the old session ends once the chat moves").toBe(false);
  }, 90_000);

  it("moves at once when the old account is refused, and hands its job's result over once", async () => {
    const chat = await newBot("spent");
    await send(chat.id, "start the talk eval", ["spent"]);
    const oldPid = pidOf("spent")!;
    await switchTo(chat.id, "fresh");
    expect(await send(chat.id, "cherry-pick onto int/ship", ["spent", "fresh"]), "a refused account does not keep the chat").toEqual(["fresh"]);
    const freshPid = pidOf("fresh")!;
    // both jobs finish together: the old session's and the new session's own
    writeFileSync(path("spent-gate"), "open");
    writeFileSync(path("fresh-gate"), "open");
    const handed = () => rows(path("fresh.ndjson")).filter((row) => /task-1/.test(row.text) && /fake task/.test(row.text));
    const oldActed = () => effects().some((effect) => effect.pid === oldPid);
    await expect.poll(() => effects().some((effect) => effect.pid === freshPid), { timeout: 15_000 }).toBe(true);
    await expect.poll(() => oldActed() || (!alive(oldPid) && handed().length > 0), { timeout: 15_000 }).toBe(true);
    await expect.poll(async () => (await bot(chat.id)).busy, { timeout: 15_000 }).toBe(false);
    expect.soft(effects().filter((effect) => effect.pid === oldPid), "the retired session's wake runs no tool").toEqual([]);
    expect.soft(alive(oldPid), "the retired session ends once its job drains").toBe(false);
    expect.soft(handed().length, "its job's result reaches the owner once").toBe(1);
    expect.soft(await doneLines(chat.id), "the owner's own job result is delivered too").toBe(1);
  }, 90_000);

  it("refuses the retired session's tool even when its wake reaches one at once", async () => {
    const chat = await newBot("quick");
    await send(chat.id, "start the quick eval", ["quick"]);
    const oldPid = pidOf("quick")!;
    await switchTo(chat.id, "main");
    expect(await send(chat.id, "move off the spent account", ["quick", "main"])).toEqual(["main"]);
    writeFileSync(path("quick-gate"), "open");
    await expect.poll(() => alive(oldPid), { timeout: 15_000 }).toBe(false);
    expect(effects().filter((effect) => effect.pid === oldPid)).toEqual([]);
    await expect.poll(async () => (await bot(chat.id)).messages.filter((row: { text?: string }) => /\[pane earlier session on quick\] Background task task-1/.test(row.text ?? "")).length, { timeout: 15_000 }).toBe(1);
  }, 90_000);

  it("hands over a result whose notice landed before the move", async () => {
    const chat = await newBot("noticed");
    await send(chat.id, "start the noticed eval", ["noticed"]);
    const oldPid = pidOf("noticed")!;
    writeFileSync(path("noticed-gate"), "open");
    const native = path(".orbit/native/" + chat.threadId + ".ndjson");
    await expect.poll(() => existsSync(native) && readFileSync(native, "utf8").includes('"subtype":"task_notification"'), { timeout: 15_000 }).toBe(true);
    await switchTo(chat.id, "main");
    expect(await send(chat.id, "send after the notice", ["noticed", "main"])).toEqual(["main"]);
    await expect.poll(() => alive(oldPid), { timeout: 15_000 }).toBe(false);
    const results = (await bot(chat.id)).messages.filter((row: { text?: string }) => /Background task task-1 completed|^background task done$/.test(row.text ?? ""));
    expect(results.map((row: { text: string }) => row.text)).toEqual([expect.stringContaining("[pane earlier session on noticed] Background task task-1 completed: fake task")]);
  }, 90_000);

  it("runs a held turn with the old engine's own model and effort", async () => {
    const chat = await newBot("effortful");
    expect((await api("PATCH", "/api/bots/" + chat.id, { modelSelection: { instanceId: "effortful", model: "claude-sonnet-5", effort: "high" } })).status).toBe(200);
    await send(chat.id, "start the effort job", ["effortful"]);
    expect((await api("PATCH", "/api/bots/" + chat.id, { modelSelection: { instanceId: "muse", model: "muse-spark-1.3", effort: "minimal" } })).status).toBe(200);
    expect(await send(chat.id, "please keep going", ["effortful"])).toEqual(["effortful"]);
    const held = rows(path("effortful.ndjson")).find((row) => row.text.includes("please keep going")) as unknown as { argv: string[] };
    expect(held.argv[held.argv.indexOf("--effort") + 1]).toBe("high");
    writeFileSync(path("effortful-gate"), "open");
  }, 90_000);
});
