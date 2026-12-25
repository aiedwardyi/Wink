// A line answered while the engines still load is never lost by a close or a crash, and Stop reaches it at once.
import type { ChildProcess } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { closeMessageDb } from "./message-db.ts";
import { Store } from "./store.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { harnessFetch, spawnHarness, stopHarness } from "./testing/harness-auth.ts";
import { testHome } from "./testing/test-home.ts";

const root = resolve(import.meta.dirname, "..");
const home = testHome();
const cli = join(root, "server", "testing", "fake-codex-app-server.ts");
const listed = (engine: string) => join(home, `${engine}-listed`);
const engine = (name: string) => ({ driver: "codex", environment: { FAKE_CODEX_MODELS_AFTER: listed(name) }, config: { cli, fullAuto: true } });
const on = (instanceId: string) => ({ instanceId, model: "gpt-fake-default" });
// what the page shows Continue for
const offered = (record: any) => ["crash", "shutdown"].includes(record?.flushReason) && record.instructionId !== record.settledInstructionId;
let child: ChildProcess | undefined;

afterEach(async () => { await stopHarness(child); closeMessageDb(); });

function seed<T>(make: (store: Store) => T): T {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify({ instances: { codex: engine("codex"), slower: engine("slower") } }));
  for (const name of ["codex", "slower"]) rmSync(listed(name), { force: true });
  const store = new Store(() => on("codex"));
  const made = make(store);
  store.flushSaves();
  closeMessageDb();
  return made;
}

async function boot() {
  const base = `http://127.0.0.1:${18_800 + Math.floor(Math.random() * 10_000)}`;
  let stderr = "";
  const started = child = spawnHarness(process.execPath, [join(root, "server", "index.ts")], {
    cwd: root,
    env: {
      ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"].flatMap((key) => process.env[key] ? [[key, process.env[key]]] : [])),
      HOME: home, USERPROFILE: home, OMB_DATA_DIR: DATA_DIR, OMB_PORT: new URL(base).port, OMB_USER_DATA: join(home, "user-data"),
      APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
      ORBIT_REMOTE_AUTO: "0", ORBIT_RELAY: "0", ORBIT_NO_WSL: "1",
    },
  });
  started.stderr!.on("data", (chunk) => { stderr += chunk; });
  const call = async (method: string, path: string, body?: object): Promise<{ status: number; body: any }> => {
    const res = await harnessFetch(`${base}/api/${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  await vi.waitFor(async () => {
    if (started.exitCode !== null) throw new Error(`server exited: ${stderr.slice(-4000)}`);
    expect((await call("GET", "health")).status).toBe(200);
  }, { timeout: 60_000, interval: 50 });
  const chats = async () => (await call("GET", "bots?messages=200")).body;
  const find = async (id: string) => { const all = await chats(); return all.bots.find((bot: any) => bot.id === id) ?? all.groups.find((group: any) => group.id === id); };
  const record = async (id: string) => { const chat = await find(id); return chat.tasks.find((task: any) => task.threadId === chat.threadId)?.taskState; };
  const answers = async (id: string) => (await find(id)).messages.filter((row: any) => row.role === "bot" && row.kind === "text" && row.text).length;
  const asked = async (id: string) => (await find(id)).messages.filter((row: any) => row.role === "user").map((row: any) => row.text);
  return { call, find, record, answers, asked };
}

const end = { closed: () => stopHarness(child), killed: async () => { child!.kill("SIGKILL"); await waitForExit(child); } };

it.each([
  ["closed", "bots", "shutdown"], ["killed", "bots", "crash"],
  ["closed", "groups", "shutdown"], ["killed", "groups", "crash"],
] as const)("a line answered before its engine is ready stays when Wink is %s, and Continue answers it once (%s)", async (how, kind, reason) => {
  const made = seed((store) => {
    const bot = store.createBot({ name: "Blue" }, { seedMessages: false });
    if (kind === "bots") return { id: bot.id, bot: bot.id, threadId: bot.threadId };
    const other = store.createBot({ name: "Green" }, { seedMessages: false });
    const group = store.createGroup("Colors", [bot.id, other.id], false, undefined, { completed: true, defaultResponder: { kind: "member", botId: bot.id } });
    return { id: group.id, bot: bot.id, threadId: group.threadId };
  });
  const first = await boot();
  const send = { threadId: made.threadId, sendId: `send-line-0001-${how}-${kind}`, text: "Make a list" };
  expect((await first.call("POST", `${kind}/${made.id}/messages`, send)).status).toBe(202);
  expect((await first.record(made.id))?.flushReason ?? "progress").toBe("progress");
  await end[how]();

  const next = await boot();
  expect(await next.asked(made.id)).toEqual(["Make a list"]);
  expect((await next.record(made.id))?.flushReason).toBe(reason);
  expect(offered(await next.record(made.id))).toBe(true);
  expect((await next.find(made.id)).busy ?? false).toBe(false);
  writeFileSync(listed("codex"), "");
  writeFileSync(listed("slower"), "");
  expect((await next.call("POST", `bots/${made.bot}/tasks/${made.threadId}/resume`, {})).status).toBe(202);
  await vi.waitFor(async () => expect(await next.answers(made.id)).toBe(1), { timeout: 30_000, interval: 100 });
  // a group's record keeps its reason until the page that asked clears it
  if (kind === "groups") expect((await next.call("POST", `bots/${made.bot}/tasks/${made.threadId}/recovery`, {})).body).toEqual({ ok: true });
  await vi.waitFor(async () => expect(offered(await next.record(made.id))).toBe(false), { timeout: 30_000, interval: 100 });
  expect(await next.asked(made.id)).toEqual(["Make a list"]);

  // settled: another end offers nothing
  await end[how]();
  const last = await boot();
  expect(offered(await last.record(made.id))).toBe(false);
}, 240_000);

it.each([["Stop", "bots"], ["Stop", "groups"], ["The cancel of a send", "bots"]] as const)("%s reaches a turn while the engines still list their models (%s)", async (how, kind) => {
  const made = seed((store) => {
    const bot = store.createBot({ name: "Blue" }, { seedMessages: false });
    const other = store.createBot({ name: "Green" }, { seedMessages: false });
    if (kind === "bots") return { id: bot.id, other: other.id, threadId: bot.threadId };
    const group = store.createGroup("Colors", [bot.id, other.id], false, undefined, { completed: true, defaultResponder: { kind: "member", botId: bot.id } });
    return { id: group.id, other: other.id, threadId: group.threadId };
  });
  const app = await boot();
  expect((await app.call("POST", `${kind}/${made.id}/messages`, { threadId: made.threadId, sendId: `send-stop-0001-${kind}`, text: "Make a list" })).status).toBe(202);
  // no engine has listed its models: this answer cannot come from one
  expect((how === "Stop" ? await app.call("POST", `${kind}/${made.id}/interrupt`, { threadId: made.threadId }) : await app.call("DELETE", `bots/${made.id}/queue/send-stop-0001-${kind}`)).status).toBe(200);
  const stopped = how === "Stop" && kind === "bots" ? "stop" : "progress";
  expect((await app.record(made.id))?.flushReason).toBe(stopped);

  // the turn's own engine is ready, the other one still lists
  writeFileSync(listed("codex"), "");
  expect((await app.call("POST", `bots/${made.other}/messages`, { sendId: `send-after-0001-${kind}`, text: "Hello" })).status).toBe(202);
  await vi.waitFor(async () => expect(await app.answers(made.other)).toBe(1), { timeout: 30_000, interval: 100 });
  expect(await app.answers(made.id)).toBe(0);
  expect((await app.record(made.id))?.flushReason).toBe(stopped);
}, 180_000);
