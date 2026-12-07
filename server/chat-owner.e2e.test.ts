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
  const twoJobs = (name: string) => ({ ...job(name), FAKE_CLAUDE_SECOND_TASK_GATE: path(name + "-second"), FAKE_CLAUDE_WAKE_REPLY_GATE: path(name + "-reply") });
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances: {
    old: account("old", job("old")),
    main: account("main", { FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_HOLD_DIR: home }),
    spent: account("spent", { ...job("spent"), FAKE_CLAUDE_RATE_LIMITS: "spent" }),
    fresh: account("fresh", job("fresh")),
    quick: account("quick", { ...job("quick"), FAKE_CLAUDE_RATE_LIMITS: "spent", FAKE_CLAUDE_WAKE_MODEL_MS: "0" }),
    noticed: account("noticed", { ...job("noticed"), FAKE_CLAUDE_RATE_LIMITS: "spent", FAKE_CLAUDE_WAKE_DELAY_MS: "never" }),
    effortful: account("effortful", job("effortful")),
    carbon9: account("carbon9", { ...twoJobs("carbon9"), FAKE_CLAUDE_RATE_LIMITS: "spent" }),
    // its own spelling of the fake path: auth checks of one CLI and config dir are shared while in flight
    signed9: { ...account("signed9", { ...twoJobs("signed9"), FAKE_CLAUDE_AUTH_FILE: path("signed9-auth.json") }), config: { cli: SERVER_DIR + "/testing/./fake-claude-cli.ts" } },
    carbon10: account("carbon10", { ...job("carbon10"), FAKE_CLAUDE_HOLD_DIR: home, FAKE_CLAUDE_WAKE_GATE: path("carbon10-wake") }),
    reload: account("reload", { ...job("reload"), FAKE_CLAUDE_HOLD_DIR: home }),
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
  // boot re-arms wakes for notes it finds undelivered; a test's own note must not be one of them
  let stdout = "";
  child.stdout!.on("data", (c) => (stdout += c));
  const deadline = Date.now() + 25_000;
  for (;;) {
    if (stdout.includes("startup {")) break;
    if (Date.now() > deadline) throw new Error("server never came up. stderr:\n" + stderr);
    if (child.exitCode !== null) throw new Error("server exited " + child.exitCode + ". stderr:\n" + stderr);
    await new Promise((r) => setTimeout(r, 150));
  }
}, 40_000);

afterAll(async () => {
  for (const gate of ["old", "spent", "fresh", "quick", "noticed", "effortful", "carbon9", "signed9", "carbon10", "reload"]) writeFileSync(path(gate + "-gate"), "open");
  for (const gate of ["carbon9-second", "carbon9-reply", "signed9-second", "signed9-reply", "carbon10-wake", "carbon9-holder", "signed9-holder", "reloadbusy"]) writeFileSync(path(gate), "open");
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
    const noted = async () => (await bot(chat.id)).messages.filter((row: { text?: string }) => /^\[pane earlier session on spent\] Background task task-1 /.test(row.text ?? "")).length;
    await expect.poll(async () => oldActed() || (!alive(oldPid) && (await noted()) > 0), { timeout: 15_000 }).toBe(true);
    await expect.poll(async () => (await bot(chat.id)).busy, { timeout: 15_000 }).toBe(false);
    expect.soft(effects().filter((effect) => effect.pid === oldPid), "the retired session's wake runs no tool").toEqual([]);
    expect.soft(alive(oldPid), "the retired session ends once its job drains").toBe(false);
    expect.soft(await doneLines(chat.id), "the owner's own job result is delivered too").toBe(1);
    expect.soft(await noted(), "the chat shows its job's result once").toBe(1);
    expect.soft(handed().length, "the handover starts no turn of its own").toBe(0);
    await send(chat.id, "what did the eval say", ["fresh"]);
    expect.soft(handed().length, "its job's result reaches the owner once, with its next turn").toBe(1);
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

const native = (threadId: string) => {
  const log = path(".orbit/native/" + threadId + ".ndjson");
  return existsSync(log) ? readFileSync(log, "utf8") : "";
};
const post = (id: string, text: string) => api("POST", "/api/bots/" + id + "/messages", { text });
const waitFor = (ready: () => boolean | Promise<boolean>) => expect.poll(ready, { timeout: 15_000 }).toBe(true);
/** Claimed by a send still preparing: an edit is refused while the bot is taken. */
const claimed = async (id: string) => (await api("POST", "/api/bots/" + id + "/messages/none/edit", { text: "probe" })).status === 409;
/** Each job's result as the chat shows it: the old session's own reply, or the note it was handed over in. */
const jobResults = async (id: string) => {
  const texts: string[] = (await bot(id)).messages.map((row: { text?: string }) => row.text ?? "");
  return {
    first: texts.filter((text) => text === "background task done" || /^\[pane earlier session on \w+\] Background task task-1 /.test(text)).length,
    second: texts.filter((text) => text === "second job done" || /^\[pane earlier session on \w+\] Background task task-2 /.test(text)).length,
  };
};
let respelled = 0;
/** A provider reload of this account waits until the holder's turn ends. */
const reloadHeldBy = async (instanceId: string, hold: string) => {
  const holder = await newBot(instanceId);
  expect((await post(holder.id, "hold:" + hold + " partial:holder-is-running")).status).toBe(202);
  await waitFor(() => native(holder.threadId).includes('"text":"holder is running"'));
  const file = path(".orbit/config.json");
  const cfg = JSON.parse(readFileSync(file, "utf8"));
  // a new spelling of the same fake is a config change
  cfg.instances[instanceId].config.cli = SERVER_DIR + "/testing" + "/../testing".repeat(++respelled) + "/fake-claude-cli.ts";
  writeFileSync(file, JSON.stringify(cfg));
  expect((await api("PUT", "/api/config", { xai: { key: "fixture-only" } })).status).toBe(200);
};

describe("a switch keeps live jobs and the order sends were typed", () => {
  for (const [name, refused] of [["carbon9", "rate-limited"], ["signed9", "signed-out"]] as const) {
    it(`a ${refused} account keeps its other live job when the chat moves during its wake`, async () => {
      const chat = await newBot(name);
      await send(chat.id, "start two jobs", [name]);
      const oldPid = pidOf(name)!;
      if (name === "signed9") {
        writeFileSync(path("signed9-auth.json"), JSON.stringify({ loggedIn: false, authMethod: "none", apiProvider: "firstParty" }));
        const listed = (await api("GET", "/api/instances?refresh=1")).body.instances.find((row: { instanceId: string }) => row.instanceId === name);
        expect(listed.snapshot.authenticated).toBe(false);
      }
      await switchTo(chat.id, "main");
      await reloadHeldBy("main", name + "-holder");
      const posting = post(chat.id, "move during the wake");
      await waitFor(() => claimed(chat.id));
      writeFileSync(path(name + "-gate"), "open");
      await waitFor(() => existsSync(path(name + "-reply.started")));
      writeFileSync(path(name + "-holder"), "open");
      expect((await posting).status).toBe(202);
      await waitFor(() => rows(path("main.ndjson")).some((row) => row.text.includes("move during the wake")));
      const stayed = alive(oldPid);
      writeFileSync(path(name + "-reply"), "open");
      writeFileSync(path(name + "-second"), "open");
      await waitFor(() => native(chat.threadId).includes('"summary":"second job"'));
      await expect.poll(async () => (await jobResults(chat.id)).second, { timeout: 15_000 }).toBeGreaterThan(0);
      await expect.poll(() => alive(oldPid), { timeout: 15_000 }).toBe(false);
      expect.soft(stayed, "the moved-off account's process outlives the move while its job runs").toBe(true);
      expect.soft(await jobResults(chat.id), "each job's result reaches the chat once").toEqual({ first: 1, second: 1 });
      expect.soft(effects().filter((effect) => effect.pid === oldPid), "the retired session runs no tool").toEqual([]);
    }, 90_000);
  }

  it("hands over a result that landed during a turn when the chat then moves", async () => {
    const chat = await newBot("carbon10");
    await send(chat.id, "start the carbon10 job", ["carbon10"]);
    const oldPid = pidOf("carbon10")!;
    expect((await post(chat.id, "hold:carbon10turn partial:active-turn")).status).toBe(202);
    await waitFor(() => native(chat.threadId).includes('"text":"active turn"'));
    writeFileSync(path("carbon10-gate"), "open");
    await waitFor(() => native(chat.threadId).includes('"subtype":"task_notification"'));
    writeFileSync(path("carbon10turn"), "open");
    await waitFor(async () => !(await bot(chat.id)).busy);
    await switchTo(chat.id, "main");
    expect(await send(chat.id, "move after the turn", ["main", "carbon10"])).toEqual(["main"]);
    await expect.poll(async () => (await jobResults(chat.id)).first, { timeout: 15_000 }).toBeGreaterThan(0);
    writeFileSync(path("carbon10-wake"), "open");
    await expect.poll(() => alive(oldPid), { timeout: 15_000 }).toBe(false);
    expect(await jobResults(chat.id)).toEqual({ first: 1, second: 0 });
  }, 90_000);

  it("sends to Main at once, in the order typed, while the old account waits on a reload", async () => {
    const chat = await newBot("reload");
    await send(chat.id, "start the reload job", ["reload"]);
    await switchTo(chat.id, "main");
    await reloadHeldBy("reload", "reloadbusy");
    const reached = (text: string) => rows(path("main.ndjson")).some((row) => row.text.includes(text));
    const posting = post(chat.id, "first intent");
    await waitFor(async () => reached("first intent") || (await claimed(chat.id)));
    expect((await post(chat.id, "second correction")).status).toBe(202);
    writeFileSync(path("reload-gate"), "open");
    await waitFor(async () => (native(chat.threadId).match(/"type":"result"/g) ?? []).length >= 2 || (await jobResults(chat.id)).first > 0);
    // the reload gate stays shut here, so a held send can never reach Main
    const reachedBeforeRelease = await waitFor(() => reached("first intent")).then(() => true, () => false);
    writeFileSync(path("reloadbusy"), "open");
    expect((await posting).status).toBe(202);
    await waitFor(() => reached("first intent") && reached("second correction"));
    await waitFor(async () => !(await bot(chat.id)).busy);
    const prompt = rows(path("main.ndjson")).find((row) => row.text.includes("first intent") || row.text.includes("second correction"))!.text;
    const second = prompt.lastIndexOf("second correction");
    expect.soft(reachedBeforeRelease, "a reload of the account the chat left never holds the send").toBe(true);
    expect.soft(second === -1 || second > prompt.lastIndexOf("first intent"), "Main reads the correction after the first send").toBe(true);
  }, 90_000);
});
