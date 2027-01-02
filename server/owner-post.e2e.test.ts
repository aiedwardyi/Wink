// Whether a post a bot writes by itself names its owner's line: the real server, wake_me, routines, pane reports and post_to_group.
import type { ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";

import { AccountService } from "./accounts.ts";
import { mailboxGrant, mailboxSecretFor } from "./mailbox.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { harnessFetch, harnessToken, spawnHarness, spawnTestNode } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const hour = 3_600_000;
const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
const until = <T>(check: () => Promise<T>) => vi.waitFor(check, { timeout: 35_000, interval: 100 });
type Agents = { command: string; args: string[]; env: Record<string, string>; terminal: string };
const HOST_TOKEN = "owner-post-host-token";

let home: string | undefined;
let child: ChildProcess | undefined;
let terminals: Server | undefined;

async function stop() {
  if (child?.connected) child.send("shutdown");
  await waitForExit(child);
  child = undefined;
}

afterEach(async () => {
  await stop();
  terminals?.close();
  if (home) removeTestData(home);
  home = undefined;
});

/** Scout and a hosted group "TK" its host wrote one line in. `limit`: the first subscription is used up, a second one is free. */
async function setup(limit = false) {
  home = createFixtureHome("owner-post-");
  const dir = join(home, ".orbit");
  const claude = join(home, ".claude");
  const clock = join(home, "clock");
  const userData = join(home, "user-data");
  const now = Date.now();
  mkdirSync(dir, { recursive: true });
  const accounts = new AccountService(dir, () => ({ deskClaude: { driver: "claudeAgent" } }));
  const profile = (folder: string, email: string, full: boolean) => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "status.json"), JSON.stringify({ loggedIn: true, email, authMethod: "claude.ai", configDirectory: folder }));
    const window = { utilization: 4, resets_at: null };
    writeFileSync(join(folder, "usage.json"), JSON.stringify({ rate_limits_available: true, rate_limits: { five_hour: window, seven_day: window } }));
    writeFileSync(join(folder, "fixture.json"), JSON.stringify({
      FAKE_CLAUDE_CLOCK: clock, FAKE_CLAUDE_MODE: full ? "usage-limit-after-text" : "happy", FAKE_CLAUDE_HOLD_DIR: folder,
      FAKE_CLAUDE_AUTH_FILE: join(folder, "status.json"), FAKE_CLAUDE_GET_USAGE: join(folder, "usage.json"), FAKE_CLAUDE_REPLY_FIXTURE: join(folder, "reply.json"),
    }));
    says(folder, "done");
  };
  const says = (folder: string, text: string) => writeFileSync(join(folder, "reply.json"), JSON.stringify([
    { type: "assistant", message: { content: [{ type: "text", text }] } }, { type: "result", subtype: "success", is_error: false, result: text },
  ]));
  profile(claude, "base@example.test", limit);
  const second = limit ? await accounts.add("deskClaude") : undefined;
  if (second) {
    profile(second.home, "slot@example.test", false);
    await accounts.identify(second.id, createHash("sha256").update("slot@example.test").digest("hex"));
  }
  writeFileSync(clock, "=" + now);
  writeFileSync(join(dir, "config.json"), JSON.stringify({
    usageOrder: { orders: { deskClaude: ["deskClaude", ...(second ? [second.id] : [])] } },
    features: { memoryNotes: false },
    instances: { deskClaude: {
      driver: "claudeAgent", enabled: true, displayName: "Claude",
      config: { cli: fileURLToPath(new URL("./testing/fake-claude-cli.ts", import.meta.url)), permissionMode: "acceptEdits" },
      environment: { FAKE_CLAUDE_PROFILES: "1", CLAUDE_CONFIG_DIR: claude, CLAUDE_CODE_OAUTH_TOKEN: "fixture-oauth", FAKE_CLAUDE_RESET_AT: String(Math.ceil((now + hour) / 1000)) },
    } },
  }));
  const entry = join(home, "start.mjs");
  writeFileSync(entry, 'process.on("message", m => { if (m === "shutdown") process.emit("SIGTERM") });\nawait import(' + JSON.stringify(new URL("./index.ts", import.meta.url).href) + ");");

  // the terminal host: no helper is open
  terminals = createServer((req, res) => res.end(JSON.stringify(req.url!.includes("account-panes") ? { count: 0, unknown: 0, generations: {} } : { counts: {}, panes: {} }))).listen(0, "127.0.0.1");
  await new Promise((resolve) => terminals!.once("listening", resolve));
  const terminalUrl = "http://127.0.0.1:" + (terminals.address() as AddressInfo).port;

  let port = 0;
  const api = async (path: string, method = "GET", body?: object, headers = {}) => {
    const res = await harnessFetch("http://127.0.0.1:" + port + "/api/" + path, { method, headers: { "content-type": "application/json", ...headers }, body: body && JSON.stringify(body) });
    const text = await res.text();
    if (!res.ok) throw new Error(path + " " + res.status + " " + text);
    return JSON.parse(text);
  };
  const boot = async () => {
    port = await freePortBlock([0, 1]);
    child = spawnHarness(process.execPath, ["--import", new URL("./testing/clock-hook.ts", import.meta.url).href, entry], {
      env: { ...process.env, HOME: home, USERPROFILE: home, OMB_DATA_DIR: dir, OMB_USER_DATA: userData, CLOCK_FILE: clock, OMB_PORT: String(port), OMB_TERMINAL_URL: terminalUrl, OMB_TERMINAL_TOKEN: HOST_TOKEN },
    });
    let output = "";
    for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (data) => (output += data));
    await until(async () => expect(output).toContain("wink server on http:"));
    await api("instances?refresh=1");
  };
  await boot();
  const newBot = async (name: string): Promise<{ id: string; threadId: string }> => {
    const { bot } = await api("bots", "POST", { name });
    await api("bots/" + bot.id, "PATCH", { modelSelection: { instanceId: "deskClaude", model: "claude-opus-5-5", mode: "pinned" } });
    return bot;
  };
  const scout = await newBot("Scout");
  const { group } = await api("groups", "POST", { name: "TK", memberIds: [scout.id], hosted: true });
  const roomId: string = group.hosted.roomId;
  const lines = () => {
    const db = new DatabaseSync(join(dir, "rooms.db"), { readOnly: true });
    try { return db.prepare("SELECT id, author_kind AS writer, text, request_ids AS requests FROM log WHERE room_id = ? ORDER BY seq").all(roomId) as { id: string; writer: string; text: string; requests: string | null }[]; } finally { db.close(); }
  };
  await api("groups/" + group.id, "PATCH", { defaultResponder: { kind: "mentions" } });
  await api("groups/" + group.id + "/messages", "POST", { text: "good morning all" });
  await until(async () => expect(lines()).toHaveLength(1));

  const folder = second?.home ?? claude;
  // an engine that stays open for the next turn has deleted its tool list by then
  const opened = new Map<number, Agents>();
  const held = async (name: string): Promise<Agents> => {
    const { pid, argv } = await until(async () => {
      return JSON.parse(read(join(folder, name + ".argv"))) as { pid: number; argv: string[] };
    });
    if (!opened.has(pid)) {
      const { agents, terminal } = JSON.parse(readFileSync(argv[argv.indexOf("--mcp-config") + 1]!, "utf8")).mcpServers;
      opened.set(pid, { ...agents, terminal: terminal.env.OMB_COMMS_TOKEN });
    }
    return opened.get(pid)!;
  };
  return {
    dir, claude, now, scout, group, roomId, api, boot, newBot, says, held,
    letGo: (name: string) => writeFileSync(join(folder, name), ""),
    setClock: (ms: number) => writeFileSync(clock, "=" + ms),
    idle: () => until(async () => expect((await api("bots?messages=0")).bots.some((bot: { busy?: boolean }) => bot.busy)).toBe(false)),
    type: (text: string) => api("bots/" + scout.id + "/messages", "POST", { text }),
    /** Whether the post a held turn makes names the line its host wrote. */
    async posts(name: string): Promise<boolean> {
      const agents = await held(name);
      const text = "@Nova clear the build folder (" + name + ")";
      // the first try may ask the bot to read what came in since
      await until(async () => expect(await tool(agents, "post_to_group", { group: "TK", text })).toContain("Posted in"));
      const post = lines().find((line) => line.text === text)!;
      const own = lines().filter((line) => line.writer === "host").at(-1)!;
      if (post.requests !== null) expect(JSON.parse(post.requests)).toEqual([own.id]);
      return post.requests !== null;
    },
    /** Whether a held turn's bot can show a picture from outside its folders. */
    async shows(name: string): Promise<boolean> {
      const said = await tool(await held(name), "show_image", { path: fileURLToPath(new URL("../build/icon.iconset/icon_16x16.png", import.meta.url)) });
      if (/isError":true/.test(said)) expect(said).toContain("must be inside your project or workspace folder");
      return !/isError":true/.test(said);
    },
    /** What the terminal host asks when this turn opens a helper. */
    async helper(agents: Agents) {
      const paneId = randomUUID();
      const { launch } = await api("internal/worker-launch", "POST", { mode: "pane", botId: scout.id, paneId, caller: agents.terminal, opening: true },
        { authorization: "Bearer " + (await harnessToken("http://127.0.0.1:" + port)), "x-orbit-terminal-host": HOST_TOKEN });
      expect(launch.kind).toBe("pane");
      return paneId;
    },
    report: (pane: string, text: string) => fetch("http://127.0.0.1:" + port + "/api/mailbox", {
      method: "POST", body: JSON.stringify({ kind: "report", text }),
      headers: { "content-type": "application/json", "x-orbit-pane": pane, "x-orbit-bot": scout.id, "x-orbit-teacher": scout.id, authorization: "Bearer " + mailboxGrant(mailboxSecretFor(userData), pane, scout.id, scout.id) },
    }),
    /** Saved while Wink is closed; a held run first, so the engine is ready before the queued one starts. */
    async saved(patch: (data: { routines: object[]; runs: object[] }) => void) {
      await stop();
      const path = join(dir, "routines.json");
      const data = existsSync(path) ? JSON.parse(read(path)) : { version: 1, routines: [], runs: [] };
      patch(data);
      data.runs.unshift(run({ id: "first-run", prompt: "hold:first-run", createdAt: now - 60_000 }));
      writeFileSync(path, JSON.stringify(data));
      await boot();
      await until(async () => expect((await api("routines")).runs.find((each: { id: string }) => each.id === "first-run")?.status).toBe("running"));
      await api("routine-runs/first-run/cancel", "POST");
    },
    run,
  };
  function run(patch: object) {
    return { routineId: "gone", routineName: "Check", durationMinutes: 30, botId: scout.id, runOn: "maus", scheduledFor: now, status: "queued", manual: false, triggerSource: "schedule", sourceThreadId: scout.threadId, createdAt: now, ...patch };
  }
}

/** One call of a bot's own tool, through the tool server its turn was given. */
const tool = (agents: Agents, name: string, args: object) => new Promise<string>((resolve, reject) => {
  const system = Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"].flatMap((key) => (process.env[key] ? [[key, process.env[key]!]] : [])));
  const proc = spawnTestNode(agents.command, agents.args ?? [], { env: { ...system, HOME: home!, USERPROFILE: home!, ...agents.env }, stdio: ["pipe", "pipe", "inherit"] });
  const send = (value: object) => proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
  let buffer = "";
  proc.on("error", reject);
  proc.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      const message = line ? JSON.parse(line) : {};
      if (message.id === 1) {
        send({ method: "notifications/initialized" });
        send({ id: 2, method: "tools/call", params: { name, arguments: args } });
      } else if (message.id === 2) {
        proc.kill();
        resolve(JSON.stringify(message.result ?? message.error));
      }
    }
  });
  send({ id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
});

it("a turn the owner typed, and the alarm it sets", async () => {
  const h = await setup();
  await h.type("tidy the notes hold:typed");
  expect(await h.posts("typed")).toBe(true);
  expect(await tool(await h.held("typed"), "wake_me", { at: new Date(h.now + 180_000).toISOString(), note: "look again hold:alarm" })).not.toContain("isError\":true");
  h.letGo("typed");
  await h.idle();
  h.setClock(h.now + 200_000);
  expect(await h.posts("alarm")).toBe(true);
  h.letGo("alarm");
}, 120_000);

it("a line the owner wrote in the group, and the alarm it sets", async () => {
  const h = await setup();
  await h.api("groups/" + h.group.id + "/messages", "POST", { text: "@Scout tidy the notes hold:typed" });
  expect(await h.posts("typed")).toBe(true);
  await tool(await h.held("typed"), "wake_me", { at: new Date(h.now + 180_000).toISOString(), note: "look again hold:alarm" });
  h.letGo("typed");
  await h.idle();
  h.setClock(h.now + 200_000);
  expect(await h.posts("alarm")).toBe(true);
  h.letGo("alarm");
}, 120_000);

it("an alarm set in someone else's turn, and a question of another bot that wakes the chat after it", async () => {
  const h = await setup();
  const pixel = await h.newBot("Pixel");
  await h.saved((data) => data.runs.push(h.run({ id: "alarm", prompt: "look again hold:alarm", wake: true, guest: true })));
  expect(await h.posts("alarm")).toBe(false);
  h.says(h.claude, "@Scout, which folder do you mean? hold:question");
  await tool(await h.held("alarm"), "delegate_bot", { bot_id: pixel.id, message: "look at the folder hold:asked" });
  h.letGo("alarm");
  await h.held("asked");
  h.letGo("asked");
  expect(await h.posts("question")).toBe(false);
  h.letGo("question");
}, 120_000);

it("a question of another bot that wakes the owner's own chat", async () => {
  const h = await setup();
  const pixel = await h.newBot("Pixel");
  h.says(h.claude, "@Scout, which folder do you mean? hold:question");
  await h.type("ask Pixel hold:typed");
  await tool(await h.held("typed"), "delegate_bot", { bot_id: pixel.id, message: "look at the folder hold:asked" });
  h.letGo("typed");
  await h.held("asked");
  h.letGo("asked");
  expect(await h.posts("question")).toBe(false);
  expect(await h.shows("question")).toBe(true);
  h.letGo("question");
}, 120_000);

it.each([["the owner's own", undefined, true], ["one a teammate asked for", ["person-petra"], false]])("a routine and the alarm it sets: %s", async (_, requestedBy, own) => {
  const h = await setup();
  await h.saved((data) => {
    const db = new DatabaseSync(join(h.dir, "rooms.db"));
    db.prepare("INSERT INTO people (room_id, id, name, level, joined_at, works) VALUES (?, 'person-petra', 'Petra', 'full', ?, 1)").run(h.roomId, h.now);
    db.close();
    const sourceThreadId = h.group.threadId;
    data.routines.push({ id: "morning", name: "Morning check", prompt: "look hold:routine", botId: h.scout.id, runOn: "maus", enabled: true, schedule: { type: "once", at: h.now + hour }, durationMinutes: 30, sourceThreadId, requestedBy, nextRunAt: h.now + hour, createdAt: h.now, updatedAt: h.now });
    data.runs.push(h.run({ id: "morning-run", routineId: "morning", prompt: "look hold:routine", sourceThreadId }));
  });
  expect(await h.posts("routine")).toBe(own);
  expect(await h.shows("routine")).toBe(false);
  await tool(await h.held("routine"), "wake_me", { at: new Date(h.now + 180_000).toISOString(), note: "look again hold:alarm" });
  h.letGo("routine");
  await until(async () => expect((await h.api("routines")).runs.find((each: { id: string }) => each.id === "morning-run")?.status).toBe("completed"));
  h.setClock(h.now + 200_000);
  expect(await h.posts("alarm")).toBe(own);
  h.letGo("alarm");
}, 120_000);

it.each([["the owner's own alarm", { asOwner: true }], ["an alarm set in someone else's turn", { guest: true }]])("a restart after a plan limit: %s", async (_, by) => {
  const h = await setup(true);
  // the used-up subscription answers this at once with its limit; the second one holds it
  writeFileSync(join(h.claude, "alarm"), "");
  await h.saved((data) => data.runs.push(h.run({ id: "alarm", prompt: "look again hold:alarm", wake: true, ...by })));
  await until(async () => expect(existsSync(join(h.claude, "alarm.argv"))).toBe(true));
  expect(await h.posts("alarm")).toBe(false);
  h.letGo("alarm");
}, 120_000);

it("a step the bot goes on with by itself", async () => {
  const h = await setup();
  await h.type("tidy the notes hold:typed");
  const typed = await h.held("typed");
  await tool(typed, "update_task_state", { goal: "tidy the notes", plan: [{ step: "Sort the notes hold:step", status: "pending" }] });
  expect(await tool(typed, "set_keep_going", { on: true })).not.toContain('isError":true');
  h.letGo("typed");
  await h.idle();
  // the first look only starts the half hour
  let clock = h.now;
  await vi.waitFor(() => {
    h.setClock((clock += 31 * 60_000));
    expect(existsSync(join(h.claude, "step.argv"))).toBe(true);
  }, { timeout: 60_000, interval: 6_000 });
  expect(await h.posts("step")).toBe(false);
  expect(await h.shows("step")).toBe(true);
  h.letGo("step");
}, 120_000);

it.each([
  ["the owner's own, while the bot rests", "owner", false, true],
  ["the owner's own, into the owner's running turn", "owner", true, true],
  ["one a teammate's turn started, while the bot rests", "teammate", false, false],
  ["one a teammate's turn started, into the owner's running turn", "teammate", true, false],
  ["one from another PC, while the bot rests", "another PC", false, false],
  ["one from another PC, into the owner's running turn", "another PC", true, false],
])("a helper's report: %s", async (_, from, busy, own) => {
  const h = await setup();
  let pane: string = randomUUID();
  if (from === "teammate") {
    await h.saved((data) => data.runs.push(h.run({ id: "guest", prompt: "look hold:guest", wake: true, guest: true })));
    pane = await h.helper(await h.held("guest"));
    h.letGo("guest");
    await h.idle();
  }
  await h.type("tidy the notes hold:typed");
  if (from === "owner") pane = await h.helper(await h.held("typed"));
  expect(await h.posts("typed")).toBe(true);
  if (!busy) {
    h.letGo("typed");
    await h.idle();
  }
  expect((await h.report(pane, "DONE looked at the folder hold:report")).ok).toBe(true);
  if (busy) {
    await until(async () => expect(JSON.stringify(await h.api("threads/" + h.scout.threadId + "/messages"))).toContain("hold:report"));
    h.letGo("typed");
  }
  expect(await h.posts("report")).toBe(own);
  expect(await h.shows("report")).toBe(true);
  h.letGo("report");
}, 120_000);
