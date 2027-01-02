import type { ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";

import { waitForExit } from "./testing/cleanup.ts";
import { spawnHarness as spawn, harnessFetch as fetch } from "./testing/harness-auth.ts";
import { freePort } from "./testing/ports.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(SERVER_DIR, "..");
const PORT = await freePort();
const BASE = "http://127.0.0.1:" + PORT;

let child: ChildProcess;
let home: string;
let stderr = "";
const windows: SseRecorder[] = [];

const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const res = await fetch(BASE + path, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
};
const waitFor = async (predicate: () => Promise<boolean> | boolean, what: string, ms = 40_000) => {
  const deadline = Date.now() + ms;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for " + what + ". stderr: " + stderr.slice(-2000));
    await new Promise((r) => setTimeout(r, 40));
  }
};

// Each file releases one more piece of the reply.
const START_OVER = [
  'import { spawn } from "node:child_process";',
  'import { existsSync } from "node:fs";',
  'import { join } from "node:path";',
  'const real = spawn(process.execPath, [process.env.REAL_CODEX, ...process.argv.slice(2)], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });',
  'const out = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");',
  'const notify = (method, params) => out({ method, params });',
  'const gate = async (name) => { while (!existsSync(join(process.env.GATES, name))) await new Promise((r) => setTimeout(r, 15)); };',
  'let live; let turns = 0;',
  'async function play(msg, name, retry) {',
  '  const words = name.startsWith("key") ? ["The key is ", "ghp_Qm7Zt4Lw9Xc2Vb6Nk8", "Pd3Rf5Hj1Ty0Gs4Ua7", " is what I found."] : ["Apple", "Ban", "Pear", " Plum"];',
  '  const turn = { id: "over-" + ++turns }; live = turn;',
  '  const delta = (itemId, text) => { if (live === turn) notify("item/agentMessage/delta", { threadId: "codex-thread-1", turnId: turn.id, itemId, delta: text }); };',
  '  out({ id: msg.id, result: { turn } });',
  '  notify("turn/started", { threadId: "codex-thread-1", turn });',
  '  delta("piece-1", words[0]); await gate(name + ".1");',
  '  delta("piece-1", words[1]); await gate(name + ".2");',
  '  if (retry && live === turn) notify("error", { threadId: "codex-thread-1", turnId: turn.id, willRetry: true, error: { message: "Reconnecting... 1/5", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } } });',
  '  delta("piece-2", words[2]); await gate(name + ".3");',
  '  delta("piece-2", words[3]); await gate(name + ".4");',
  '  if (live !== turn) return;',
  '  notify("item/completed", { threadId: "codex-thread-1", turnId: turn.id, item: { id: "piece-2", type: "agentMessage", text: words[2] + words[3], phase: "final_answer" } });',
  '  live = undefined;',
  '  notify("turn/completed", { threadId: "codex-thread-1", turn: { id: turn.id, status: "completed" } });',
  '}',
  'let buf = "";',
  'process.stdin.on("data", (chunk) => {',
  '  buf += chunk; let nl;',
  '  while ((nl = buf.indexOf("\\n")) !== -1) {',
  '    const line = buf.slice(0, nl); buf = buf.slice(nl + 1);',
  '    if (!line.trim()) continue;',
  '    const msg = JSON.parse(line);',
  '    const asked = msg.method === "turn/start" && [...JSON.stringify(msg.params.input).matchAll(/startover:([\\w-]+?)(-retry)?(?![\\w-])/g)].at(-1);',
  '    if (asked) void play(msg, asked[1] + (asked[2] ?? ""), Boolean(asked[2]));',
  '    else if (msg.method === "turn/interrupt" && live) { const turn = live; live = undefined; notify("turn/completed", { threadId: "codex-thread-1", turn: { id: turn.id, status: "interrupted" } }); out({ id: msg.id, result: {} }); }',
  '    else real.stdin.write(line + "\\n");',
  '  }',
  '});',
  'process.stdin.on("end", () => real.stdin.end());',
  'real.stdout.pipe(process.stdout);',
  'real.on("exit", (code) => process.exit(code ?? 1));',
].join("\n");

beforeAll(async () => {
  home = createFixtureHome("restarted-stream-");
  mkdirSync(join(home, ".orbit"), { recursive: true });
  const codexHome = join(home, ".codex");
  mkdirSync(codexHome, { recursive: true });
  const claims = Buffer.from(JSON.stringify({ sub: "again", email: "fixture@example.test" })).toString("base64url");
  writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { id_token: "x." + claims + ".x" } }));
  const cli = join(home, "start-over.mjs");
  writeFileSync(cli, START_OVER);
  mkdirSync(join(home, "gates"));
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances: { over: {
    driver: "codex",
    environment: { CODEX_HOME: codexHome, REAL_CODEX: join(SERVER_DIR, "testing", "fake-codex-app-server.ts"), GATES: join(home, "gates") },
    config: { cli: '"' + process.execPath + '" "' + cli + '"' },
  } } }));
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    cwd: ROOT,
    env: {
      ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"].flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : []))),
      HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"), OMB_PORT: String(PORT),
    },
  });
  child.stderr!.on("data", (c) => (stderr += c));
  await waitFor(async () => {
    if (child.exitCode !== null) throw new Error("server exited " + child.exitCode + ". stderr:\n" + stderr);
    return (await fetch(BASE + "/api/health").catch(() => null))?.ok === true;
  }, "the server");
}, 60_000);

afterAll(async () => {
  for (const window of windows) window.close();
  await waitForExit(child, { signal: "SIGTERM" });
  removeTestData(home);
});

const open = async (headers?: Record<string, string>) => {
  const window = await openSse(BASE + "/api/events", headers);
  windows.push(window);
  return window;
};
const place = async () => (await (await open()).until((frame) => frame.kind === "hello")).cursor as string;
const go = (gate: string) => writeFileSync(join(home, "gates", gate), "");
const isText = (frame: any) => frame.kind === "runtime" && frame.event.type === "content.delta" && frame.event.streamKind === "assistant_text" && frame.event.delta;
const heard = (window: SseRecorder, from: number) => window.frames.slice(from).filter(isText).map((frame) => frame.event.delta).join("");

const newBot = async (name: string) => {
  const { bot } = (await api("POST", "/api/bots")).body;
  expect((await api("PATCH", "/api/bots/" + bot.id, { name, modelSelection: { instanceId: "over", model: "gpt-6.1-sol" } })).status).toBe(200);
  return bot as { id: string; threadId: string };
};
const botRows = async (id: string) => (await api("GET", "/api/bots?messages=50")).body.bots.find((b: any) => b.id === id).messages.filter((row: any) => row.role === "bot").map((row: any) => ({ text: row.text ?? row.tool?.name, stopped: row.stopped }));
const idle = async (id: string) => !(await api("GET", "/api/bots?messages=1")).body.bots.find((b: any) => b.id === id).busy;

it.each([["whole", ""], ["whole", "-retry"], ["stop", ""], ["stop", "-retry"]] as const)("private chat, %s%s", async (end, retry) => {
  const bot = await newBot("Nadia" + end + retry);
  const name = "p" + end + retry;
  const first = await open();
  const from = first.frames.length;
  const start = await place();
  expect((await api("POST", "/api/bots/" + bot.id + "/messages", { text: "List fruit startover:" + name })).status).toBe(202);
  await waitFor(() => heard(first, from).endsWith("Apple"), "Apple");
  const cursor = await place();
  go(name + ".1");
  await waitFor(() => heard(first, from).endsWith("Ban"), "Ban");
  const opened = { afterBan: await open() } as Record<string, SseRecorder>;
  await botRows(bot.id);
  go(name + ".2");
  await waitFor(() => heard(first, from).endsWith("Pear"), "Pear");
  opened.afterPear = await open();
  // a phone that slept since "Apple" comes back with its place in the stream, and one that slept since before the turn
  opened.backSinceApple = await open({ "last-event-id": cursor });
  opened.backSinceStart = await open({ "last-event-id": start });
  await opened.backSinceStart.until((frame) => isText(frame));
  go(name + ".3");
  await waitFor(() => heard(first, from).endsWith(" Plum"), "Plum");
  if (end === "stop") expect((await api("POST", "/api/bots/" + bot.id + "/interrupt", {})).status).toBe(200);
  else go(name + ".4");
  await waitFor(() => idle(bot.id), "the turn to end");
  await first.until((frame) => frame.kind === "runtime" && frame.event.type === "turn.completed" && frame.event.threadId === bot.threadId);
  go(name + ".4");
  const saved = await botRows(bot.id);
  expect(saved.filter((row: any) => row.text?.includes("P")).map((row: any) => row.text)).toEqual(["Pear Plum"]);
  expect(saved.some((row: any) => row.text?.includes("Apple"))).toBe(false);
}, 90_000);

const room = async (id: string) => (await api("GET", "/api/bots?messages=100")).body.groups.find((g: any) => g.id === id);
const roomRows = async (id: string) => (await room(id)).messages.filter((row: any) => row.role === "bot").map((row: any) => ({ who: row.from?.name, text: row.text ?? row.tool?.name, stopped: row.stopped }));

it.each([["whole", false], ["stop", false], ["whole", true], ["stop", true]] as const)("group chat, %s, shared %s", async (end, hosted) => {
  const tag = end + (hosted ? "s" : "o");
  const ana = "Ana" + tag, bea = "Bea" + tag;
  const memberIds = [(await newBot(ana)).id, (await newBot(bea)).id];
  const made = await api("POST", "/api/groups", { name: "Fruit" + tag, memberIds, ...(hosted && { hosted }) });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const { id } = made.body.group;
  const window = await open();
  const from = window.frames.length;
  const one = "g1" + tag, two = "g2" + tag;

  expect((await api("POST", "/api/groups/" + id + "/messages", { text: "@" + ana + " list fruit startover:" + one })).status).toBe(202);
  await waitFor(() => heard(window, from).endsWith("Apple"), "the first bot");
  expect((await api("POST", "/api/groups/" + id + "/messages", { text: "@" + bea + " list more startover:" + two })).status).toBe(202);

  for (const name of [one, two]) for (const step of [".1", ".2", ".3"]) go(name + step);
  await waitFor(() => heard(window, from).includes(" Plum"), "the first bot's second piece");
  await waitFor(async () => (await room(id)).replying?.length >= 1, "both at work");
  const events = async (threadId: string) => (await api("GET", "/api/threads/" + threadId + "/events")).body.entries ?? [];
  const slots = ((await room(id)).replying ?? []).map((run: any) => run.slot);
  for (const slot of slots) await waitFor(async () => JSON.stringify(await events(slot)).includes(" Plum") || heard(window, from).split(" Plum").length > 2, "the second bot's second piece");
  if (end === "stop") expect((await api("POST", "/api/groups/" + id + "/interrupt", {})).status).toBe(200);
  else for (const name of [one, two]) go(name + ".4");
  await waitFor(async () => !(await room(id)).working && !(await room(id)).replying?.length, "the group to rest");
  for (const name of [one, two]) go(name + ".4");
  const saved = await roomRows(id);
  expect(saved.filter((row: any) => /Pear|Plum|Apple|Ban/.test(row.text ?? "")).map((row: any) => [row.who, row.text]).sort()).toEqual([[ana, "Pear Plum"], [bea, "Pear Plum"]]);
}, 90_000);

it.each([["private chat", ""], ["private chat", "-retry"], ["hosted group", ""], ["hosted group", "-retry"]] as const)("keeps a key cut by the restart hidden, %s%s", async (where, retry) => {
  const group = where === "hosted group";
  const name = "key" + (group ? "g" : "p") + retry;
  const bot = await newBot("Kai" + name);
  const made = group && (await api("POST", "/api/groups", { name: "Keys" + name, memberIds: [bot.id, (await newBot("Lea" + name)).id], hosted: true })).body.group;
  const window = await open();
  const from = window.frames.length;
  const start = await place();
  const path = group ? "/api/groups/" + made.id : "/api/bots/" + bot.id;
  expect((await api("POST", path + "/messages", { text: (group ? "@Kai" + name + " " : "") + "show it startover:" + name })).status).toBe(202);
  await waitFor(() => heard(window, from).includes("The key is"), "the first half");
  for (const step of [".1", ".2", ".3"]) go(name + step);
  await waitFor(() => heard(window, from).endsWith(" what I found."), "the new answer");
  const back = await open({ "last-event-id": start });
  await waitFor(() => heard(back, 0).endsWith(" what I found."), "the window that came back");
  go(name + ".4");
  const rows = () => (group ? roomRows(made.id) : botRows(bot.id)).then((found: any[]) => found.map((row) => row.text));
  await waitFor(async () => (await rows()).some((text) => text?.includes("what I found.")), "the saved answer");
  const saved = await rows();
  expect(saved.filter((text) => text?.includes("found"))).toEqual(["«redacted 18 chars» is what I found."]);
  for (const read of [window.frames.slice(from), back.frames, saved]) expect(JSON.stringify(read)).not.toMatch(/Qm7Zt4|Vb6Nk8|Pd3Rf5|Gs4Ua7/);
}, 90_000);
