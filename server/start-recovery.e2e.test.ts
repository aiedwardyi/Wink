// A line answered while the engines still load is never lost by a close or a crash, and Stop reaches it at once.
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const turnLog = join(home, "turns.ndjson");
const prompts = (): string[] => existsSync(turnLog) ? readFileSync(turnLog, "utf8").trim().split("\n").map((line) => JSON.parse(line).text) : [];
const engine = (name: string) => ({ driver: "codex", environment: { FAKE_CODEX_MODELS_AFTER: listed(name), FAKE_CODEX_TURN_LOG: turnLog }, config: { cli, fullAuto: true } });
const on = (instanceId: string) => ({ instanceId, model: "gpt-fake-default" });
// what the page shows Continue for
const offered = (record: any) => ["crash", "shutdown"].includes(record?.flushReason) && record.instructionId !== record.settledInstructionId;
let child: ChildProcess | undefined;

afterEach(async () => { await stopHarness(child); closeMessageDb(); });

function seed<T>(make: (store: Store) => T): T {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify({ instances: { codex: engine("codex"), slower: engine("slower") } }));
  for (const path of [listed("codex"), listed("slower"), turnLog]) rmSync(path, { force: true });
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

it.each(["closed", "killed"] as const)("a line taken back before its engine is ready stays back when Wink is %s", async (how) => {
  const { id, threadId } = seed((store) => store.createBot({ name: "Blue" }, { seedMessages: false }));
  const first = await boot();
  const sendId = `send-back-line-0001-${how}`;
  expect((await first.call("POST", `bots/${id}/messages`, { threadId, sendId, text: "Make a list" })).status).toBe(202);
  expect((await first.call("DELETE", `bots/${id}/queue/${sendId}`)).body).toEqual({ ok: true, cancelled: true });
  await end[how]();

  const next = await boot();
  expect(offered(await next.record(id))).toBe(false);
  for (const name of ["codex", "slower"]) writeFileSync(listed(name), "");
  expect((await next.call("POST", `bots/${id}/tasks/${threadId}/resume`, {})).status).toBe(409);
  expect(prompts()).toEqual([]);
}, 180_000);

it.each([["taken back", "closed"], ["taken back", "killed"], ["stopped", "closed"]] as const)("a question %s before its engine is ready stays that way in later prompts after Wink is %s", async (how, ends) => {
  const { id, threadId } = seed((store) => store.createBot({ name: "Blue" }, { seedMessages: false }));
  let app = await boot();
  const sendId = `send-question-${how === "stopped" ? "stop" : "back"}-${ends}`;
  expect((await app.call("POST", `bots/${id}/messages`, { threadId, sendId, text: "Could you send MARK9100?" })).status).toBe(202);
  // the page's Stop cancels the send too
  expect((await app.call("DELETE", `bots/${id}/queue/${sendId}${how === "stopped" ? "?stop=1" : ""}`)).body.cancelled).toBe(true);
  if (how === "stopped") expect((await app.call("POST", `bots/${id}/interrupt`, { threadId })).status).toBe(200);
  await end[ends]();

  app = await boot();
  for (const name of ["codex", "slower"]) writeFileSync(listed(name), "");
  for (const [n, text] of ["Please handle MARK9101", "What's left?"].entries()) {
    expect((await app.call("POST", `bots/${id}/messages`, { threadId, sendId: `send-later-line-000${n}`, text })).status).toBe(202);
    await vi.waitFor(async () => expect(await app.answers(id)).toBe(n + 1), { timeout: 30_000, interval: 100 });
  }
  expect(await app.asked(id)).toEqual(["Could you send MARK9100?", "Please handle MARK9101", "What's left?"]);
  if (how === "stopped") expect(prompts()[1]).toContain("open unchecked: Could you send MARK9100?");
  else expect(prompts().join()).not.toContain("MARK9100");
}, 240_000);

it.each([
  ["closed", "right after it was sent"], ["killed", "right after it was sent"], ["killed", "while it waits behind the older one"],
] as const)("an older unfinished line is still offered, alone, when Wink is %s after a newer one was taken back %s", async (how, when) => {
  const { id, threadId } = seed((store) => store.createBot({ name: "Blue" }, { seedMessages: false }));
  let app = await boot();
  const send = async (sendId: string, text: string) => expect((await app.call("POST", `bots/${id}/messages`, { threadId, sendId, text })).status).toBe(202);
  await send("send-older-line-0001", "Make a list");
  const older = (await app.record(id)).instructionId;
  if (when === "right after it was sent") {
    await end[how]();
    app = await boot();
    expect(offered(await app.record(id))).toBe(true);
  }
  await send("send-newer-line-0001", "Paint it red");
  expect((await app.call("DELETE", `bots/${id}/queue/send-newer-line-0001`)).body.cancelled).toBe(true);
  if (when === "right after it was sent") expect(offered(await app.record(id))).toBe(true);
  await end[how]();

  app = await boot();
  const record = await app.record(id);
  expect([offered(record), record.instructionId]).toEqual([true, older]);
  for (const name of ["codex", "slower"]) writeFileSync(listed(name), "");
  expect((await app.call("POST", `bots/${id}/tasks/${threadId}/resume`, {})).status).toBe(202);
  await vi.waitFor(async () => expect(await app.answers(id)).toBe(1), { timeout: 30_000, interval: 100 });
  expect(prompts()).toEqual([expect.stringContaining("Make a list")]);
  expect(prompts()[0]).not.toContain("Paint it red");
}, 240_000);

it.each([["bots", "stop"], ["groups", "progress"]] as const)("a Stop before the engine is ready keeps its own reason when Wink closes (%s)", async (kind, reason) => {
  const made = seed((store) => {
    const bot = store.createBot({ name: "Blue" }, { seedMessages: false });
    if (kind === "bots") return bot;
    const other = store.createBot({ name: "Green" }, { seedMessages: false });
    return store.createGroup("Colors", [bot.id, other.id], false, undefined, { completed: true, defaultResponder: { kind: "member", botId: bot.id } });
  });
  const first = await boot();
  expect((await first.call("POST", `${kind}/${made.id}/messages`, { threadId: made.threadId, sendId: `send-halt-line-0001-${kind}`, text: "Make a list" })).status).toBe(202);
  expect((await first.call("POST", `${kind}/${made.id}/interrupt`, { threadId: made.threadId })).status).toBe(200);
  await end.closed();
  expect((await (await boot()).record(made.id))?.flushReason).toBe(reason);
}, 180_000);

it.each((["closed", "killed"] as const).flatMap((how): Array<{ how: typeof how; name: string; lines: string[]; ready?: string }> => [
  { how, name: "one line each for two bots", lines: ["@Blue sort the list", "@Green paint the wall"] },
  { how, name: "one line each for three bots", lines: ["@Blue sort the list", "@Green paint the wall", "@Pink water the plants"] },
  { how, name: "two lines for one bot", lines: ["@Blue sort the list", "@Blue paint the wall"] },
  { how, name: "one line for two bots", lines: ["@Blue @Green sort the list"] },
  { how, name: "two lines, the later one answered", lines: ["@Green sort the list", "@Blue paint the wall"], ready: "Blue" },
]))("a group answers each open line once after Wink is $how: $name", async ({ how, lines, ready }) => {
  const group = seed((store) => {
    const bots = ["Blue", "Green", "Pink"].map((name) => store.createBot({ name, modelSelection: on(name === "Blue" ? "codex" : "slower") }, { seedMessages: false }));
    return store.createGroup("Colors", bots.map((bot) => bot.id), false, undefined, { completed: true, defaultResponder: { kind: "member", botId: bots[0]!.id } });
  });
  const wanted = lines.flatMap((line) => [...line.matchAll(/@(\w+)/g)].map(([, bot]) => `${bot}: ${line}`)).sort();
  const linked = async (app: Awaited<ReturnType<typeof boot>>) => {
    const { messages } = await app.find(group.id);
    return messages.filter((row: any) => row.role === "bot" && row.kind === "text" && row.text)
      .map((row: any) => `${row.from.name}: ${messages.find((line: any) => line.id === row.turnLineId)?.text}`).sort();
  };
  let app = await boot();
  for (const [n, text] of lines.entries()) {
    expect((await app.call("POST", `groups/${group.id}/messages`, { threadId: group.threadId, sendId: `send-open-line-000${n}-${how}`, text })).status).toBe(202);
  }
  if (ready) {
    writeFileSync(listed("codex"), "");
    await vi.waitFor(async () => expect(await linked(app)).toEqual(wanted.filter((line) => line.startsWith(ready))), { timeout: 30_000, interval: 100 });
  }
  await end[how]();

  app = await boot();
  const record = await app.record(group.id);
  expect(offered(record)).toBe(true);
  for (const name of ["codex", "slower"]) writeFileSync(listed(name), "");
  expect((await app.call("POST", `bots/${record.botId}/tasks/${group.threadId}/resume`, {})).status).toBe(202);
  await vi.waitFor(async () => expect((await app.find(group.id)).working).toBe(false), { timeout: 60_000, interval: 100 });
  expect(await linked(app)).toEqual(wanted);
  expect(prompts().length).toBe(wanted.length);
  expect(offered(await app.record(group.id))).toBe(false);
  expect((await app.call("POST", `bots/${record.botId}/tasks/${group.threadId}/resume`, {})).status).toBe(409);
  await end[how]();
  expect(offered(await (await boot()).record(group.id))).toBe(false);
}, 240_000);

it.each((["closed", "killed"] as const).flatMap((how) => [
  { how, ends: 1, back: false }, { how, ends: 1, back: true }, { how, ends: 2, back: false }, { how, ends: 2, back: true },
]))("a second line in a bot's chat is answered once after Wink is $how $ends times, the first taken back: $back", async ({ how, ends, back }) => {
  const { id, threadId } = seed((store) => store.createBot({ name: "Blue" }, { seedMessages: false }));
  let app = await boot();
  const sendIds = [0, 1].map((n) => `send-pair-${how}-${ends}-${back}-${n}`);
  for (const [n, text] of ["Make a list", "Paint it red"].entries()) {
    expect((await app.call("POST", `bots/${id}/messages`, { threadId, sendId: sendIds[n], text })).status).toBe(202);
  }
  if (back) expect((await app.call("DELETE", `bots/${id}/queue/${sendIds[0]}`)).body.cancelled).toBe(true);
  await end[how]();
  app = await boot();
  if (ends === 2) {
    // the waiting line starts by itself and gets no further than its engine
    await vi.waitFor(async () => expect(await app.asked(id)).toEqual(["Make a list", "Paint it red"]), { timeout: 30_000, interval: 50 });
    await end[how]();
    app = await boot();
  }

  for (const name of ["codex", "slower"]) writeFileSync(listed(name), "");
  if (ends === 2) expect((await app.call("POST", `bots/${id}/tasks/${threadId}/resume`, {})).status).toBe(202);
  await vi.waitFor(async () => {
    expect(await app.answers(id)).toBe(1);
    expect(offered(await app.record(id))).toBe(false);
  }, { timeout: 60_000, interval: 100 });
  expect(await app.asked(id)).toEqual(["Make a list", "Paint it red"]);
  expect(prompts()).toEqual([expect.stringContaining("Paint it red")]);
  // a line taken back stands in the chat, never as work to do
  if (back) expect(prompts()[0]).not.toContain("request: Make a list");
  else expect(prompts()[0]).toContain("Make a list");
}, 240_000);
