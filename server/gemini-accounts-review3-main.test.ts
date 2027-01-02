import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";

import { AccountService } from "./accounts.ts";
import { GEMINI_KEY_MODEL } from "./gemini-key-mode.ts";
import type { JsonObject } from "./schema.ts";
import { harnessFetch, spawnHarness, stopHarness } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { createFixtureHome } from "./testing/test-home.ts";

const first = "antigravity";
const key = "synthetic-key";
const server = dirname(fileURLToPath(import.meta.url));
const fixture = readFileSync(join(server, "testing", "fixtures", "agy-usage-live.jsonl"), "utf8").split("\n")[0];
const token = (root: string) => join(root, ".gemini", "antigravity-cli", "antigravity-oauth-token");
const write = (path: string, content: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};
const signIn = (home: string, name: string) => {
  write(token(home), name);
  write(join(dirname(token(home)), "log", "cli-20261119_100000.log"),
    "I1119 10:47:13.5 261 server_oauth.go:221] applyAuthResult: email=" + name + "@example.test, authMethod=consumer, quotaProject=\n");
};

const botSchema = z.object({ id: z.string(), threadId: z.string(), busy: z.boolean().optional() });
type Bot = z.infer<typeof botSchema>;
const boardSchema = z.object({ engines: z.array(z.object({
  engine: z.string(), mainId: z.string(), accounts: z.array(z.object({
    id: z.string(), bots: z.array(z.object({ botId: z.string() })),
    windows: z.array(z.object({ id: z.string(), usedPercent: z.number() })),
  })),
})) });
type Call = { profile: string; key: string; prompt: string; home: string; userProfile: string };
let child: ReturnType<typeof spawnHarness> | undefined;
let release = () => {};
afterEach(async () => {
  release();
  await stopHarness(child);
  child = undefined;
});

async function start(mode: "single" | "login" | "key" | "restart" | "keyring") {
  const home = createFixtureHome("review3-main-");
  const data = join(home, ".orbit");
  const log = join(home, "calls.jsonl");
  const gate = join(home, "release");
  const ask = join(home, "ask.json");
  release = () => write(gate, "go");
  const cli = join(home, "stub.mjs");
  write(cli, `
    import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
    import { setTimeout as pause } from "node:timers/promises";
    const argv = process.argv.slice(2);
    const profile = process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === "true" ? "studio" : "first";
    if (argv.includes("--version")) { console.log("1.6.0"); process.exit(0); }
    if (argv[0] === "models") process.exit(1);
    if (argv.join(" ") === "login --status") { console.log("Signed in as " + profile + "@example.test (consumer)."); process.exit(0); }
    if (argv.includes("/usage")) {
      if (process.env.GEMINI_API_KEY) process.exit(2);
      const report = ${fixture};
      report.command.data.groups[0].buckets.find(b => b.id === "gemini-5h").remaining_fraction = profile === "first" ? 0.7 : 0.15;
      console.log(JSON.stringify(report));
      process.exit(0);
    }
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    const line = Buffer.concat(chunks).toString("utf8").trim().split(/\\r?\\n/)[0];
    const prompt = line && JSON.parse(line).message?.content;
    if (!prompt) process.exit(0);
    const key = process.env.GEMINI_API_KEY ?? "";
    appendFileSync(${JSON.stringify(log)}, JSON.stringify({ profile, key, prompt, home: process.env.HOME, userProfile: process.env.USERPROFILE }) + "\\n");
    const conv = "conv-" + process.pid;
    const emit = obj => console.log(JSON.stringify({conversation_id: conv, ...obj}));
    emit({event: "init", init: {cwd: process.cwd(), tools: []}});
    if (key && prompt.includes("daily-limit")) {
      emit({event: "result", result: {conversation_id: conv, status: "ERROR", response: "", error: "Quota exceeded for generate_content_free_tier_requests, limit: 20 per day", finished_reason: "error"}});
      process.exit(0);
    }
    if (prompt.includes("hold-first")) {
      const end = Date.now() + 20_000;
      const ask = ${JSON.stringify(ask)};
      while (!existsSync(${JSON.stringify(gate)}) && Date.now() < end) {
        if (existsSync(ask) && !existsSync(ask + ".reply")) {
          const response = await fetch(process.env.OMB_HARNESS_URL + "/api/internal/ask-bot", {
            method: "POST", headers: { authorization: "Bearer " + process.env.OMB_COMMS_TOKEN, "content-type": "application/json" },
            body: readFileSync(ask, "utf8"),
          });
          writeFileSync(ask + ".reply", await response.text());
        }
        await pause(40);
      }
    }
    const usage = {input_tokens: 10, output_tokens: 5, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 15};
    emit({event: "step_update", step_update: {conversation_id: conv, step_index: 0, state: "DONE", step_type: "agent_response", text_delta: "ok", usage}});
    emit({event: "result", result: {conversation_id: conv, status: "SUCCESS", response: "ok", duration_seconds: 0.1, num_turns: 1, usage}});
  `);
  const instances = { antigravity: { driver: "antigravityAgent", config: { cli: `"${process.execPath}" "${cli}"`, fullAuto: true } } };
  const chatAuth = mode === "single" ? undefined : mode === "login" ? "login" : "key";
  const config = join(data, "config.json");
  write(config, JSON.stringify({ instances, gemini: { apiKey: mode === "keyring" ? "" : key, chatAuth }, features: { memoryNotes: false } }));
  if (mode !== "keyring") signIn(home, "first");
  const accounts = new AccountService(data, () => instances);
  const extra = mode === "single" ? undefined : await accounts.identify((await accounts.add(first)).id,
    createHash("sha256").update("studio@example.test").digest("hex"));
  if (extra) signIn(extra.home, "studio");
  if (extra && mode === "restart") await accounts.setDefault(first, extra.id);
  const port = await freePortBlock([0, 1]);
  const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    ...(mode === "keyring" && { GEMINI_API_KEY: key }),
    OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1) };
  const observer = join(home, "observer.mjs");
  const dispatch = join(home, "dispatch");
  const tools = join(home, "keyring.jsonl");
  write(observer, `
    import { appendFileSync } from "node:fs";
    import { ProviderReload } from "${new URL("./harness/provider-reload.ts", import.meta.url)}";
    import { replaceKeyringTool } from "${new URL("./drivers/os-keyring.ts", import.meta.url)}";
    const wait = ProviderReload.prototype.wait;
    ProviderReload.prototype.wait = function(id) {
      appendFileSync(${JSON.stringify(dispatch)}, id + "\\n");
      return wait.call(this, id);
    };
    replaceKeyringTool((file, args, options, done) => {
      appendFileSync(${JSON.stringify(tools)}, JSON.stringify([file,...args]) + "\\n");
      done(null, "LegacyGeneric:target=gemini:antigravity\\nLegacyGeneric:target=gemini:antigravity-unified\\n");
    });
  `);
  child = spawnHarness(process.execPath, ["--import", pathToFileURL(observer).href, join(server, "index.ts")], { cwd: join(server, ".."), env, windowsHide: true });
  let output = "";
  child.stdout?.on("data", (chunk) => { output += chunk; });
  const api = async (path: string, method = "GET", body?: JsonObject) => {
    const response = await harnessFetch(`http://127.0.0.1:${port}/api/${path}`, {
      method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const json = await response.json();
    const error = z.object({ error: z.string() }).safeParse(json).data?.error;
    expect(response.ok, path + " " + JSON.stringify(error)).toBe(true);
    return json;
  };
  const until = (fn: () => Promise<void>) => vi.waitFor(fn, { timeout: 15_000, interval: 75 });
  await until(async () => { await api("health"); });
  await api("instances?refresh=1");
  const bot = async (name: string): Promise<Bot> => {
    const { bot } = z.object({ bot: botSchema }).parse(await api("bots", "POST", { name }));
    await api("bots/" + bot.id, "PATCH", { modelSelection: { instanceId: first, model: GEMINI_KEY_MODEL, mode: "pinned" } });
    return bot;
  };
  const board = async () => boardSchema.parse(await api("usage/board")).engines.find(e => e.engine === "gemini")!;
  const placement = async (bot: Bot) => {
    const group = await board();
    return { main: group.mainId, idle: group.accounts.find(row => row.bots.some(b => b.botId === bot.id))?.id };
  };
  const meters = async () => (await board()).accounts.map(row => [row.id, row.windows.map(w => w.id), row.windows[0]?.usedPercent]);
  const refresh = (id: string) => api("usage/refresh/" + id + "?fresh=1", "POST");
  const use = (id: string) => api("accounts/" + id + "/default", "POST", {});
  const auth = async () => z.object({ gemini: z.object({ chatAuth: z.string() }) }).parse(await api("config")).gemini.chatAuth;
  const disk = () => JSON.parse(readFileSync(config, "utf8")).gemini;
  const checkTokens = () => {
    if (mode !== "keyring") expect(readFileSync(token(home), "utf8")).toBe("first");
    if (extra) expect(readFileSync(token(extra.home), "utf8")).toBe("studio");
  };
  const send = (bot: Bot, text: string) => api("bots/" + bot.id + "/messages", "POST", { text, threadId: bot.threadId, actedAt: Date.now() });
  const busy = async (bot: Bot) => Boolean(z.object({ bots: z.array(botSchema) }).parse(await api("bots?messages=0")).bots.find((b: Bot) => b.id === bot.id)?.busy);
  const read = async (text: string) => {
    let result: Call | undefined;
    await until(async () => {
      const calls: Call[] = existsSync(log) ? readFileSync(log, "utf8").trim().split(/\r?\n/).map(s => JSON.parse(s)) : [];
      result = calls.find(call => call.prompt.includes(text));
      expect(result).toBeDefined();
    });
    const profile = result!.home.toLowerCase() === home.toLowerCase() ? "first"
      : result!.home.toLowerCase() === extra?.home.toLowerCase() ? "studio" : "unknown";
    expect(result!.profile).toBe(profile);
    expect(result!.userProfile.toLowerCase()).toBe(result!.home.toLowerCase());
    if (result!.key) expect([profile, result!.key]).toEqual(["first", key]);
    return result!.key === key ? "key" : profile;
  };
  const turn = async (bot: Bot, text: string) => {
    await send(bot, text);
    const profile = await read(text);
    await until(async () => { expect(await busy(bot)).toBe(false); });
    return profile;
  };
  return { studio: extra?.id ?? "", api, auth, disk, checkTokens, bot, placement, meters, refresh, use, send, busy, read, turn, until,
    ask: async (peer: Bot, message: string) => {
      write(ask, JSON.stringify({ toBotId: peer.id, message }));
      await until(async () => { expect(JSON.parse(readFileSync(ask + ".reply", "utf8"))).toMatchObject({ text: "ok" }); });
    },
    calls: (): Call[] => readFileSync(log, "utf8").trim().split("\n").map(row => JSON.parse(row)),
    dispatches: () => existsSync(dispatch) ? readFileSync(dispatch, "utf8").trim().split("\n") : [],
    keyring: () => existsSync(tools) ? readFileSync(tools, "utf8").trim().split("\n").map(row => JSON.parse(row)) : [],
    settled: () => until(async () => { expect(output).toContain("checksReady"); }) };
}

it("sends one continuation to Studio after the key hits its daily limit", { timeout: 60_000 }, async () => {
  const s = await start("key");
  const bot = await s.bot("First");
  await s.settled();
  await s.send(bot, "daily-limit");
  await s.until(async () => expect(await s.auth()).toBe("login"));
  expect((await s.placement(bot)).main).toBe(s.studio);
  await s.until(async () => expect(s.calls().map(call => call.key || call.profile)).toEqual([key, "studio"]));
  await s.until(async () => expect(await s.busy(bot)).toBe(false));
  expect(s.calls()).toHaveLength(2);
  s.checkTokens();
});

it("keeps one signed-in account on Google with a saved voice key, then honors an explicit key switch", { timeout: 60_000 }, async () => {
  const s = await start("single");
  const bot = await s.bot("First");
  await s.settled();
  expect(await s.auth()).toBe("login");
  expect(await s.turn(bot, "single-login")).toBe("first");
  await s.refresh(first);
  expect(await s.meters()).toEqual([[first, ["five_hour", "seven_day"], 30]]);
  await s.api("config", "PUT", { gemini: { chatAuth: "key" } });
  expect(await s.placement(bot)).toEqual({ main: first, idle: first });
  expect(await s.turn(bot, "single-key")).toBe("key");
  expect(await s.meters()).toEqual([[first, [], undefined]]);
  expect(s.disk()).toEqual({ apiKey: key, chatAuth: "key" });
  s.checkTokens();
});

it("runs ask_bot on Google before the key-backed caller finishes", { timeout: 60_000 }, async () => {
  const s = await start("single");
  const caller = await s.bot("Caller");
  const peer = await s.bot("Peer");
  await s.api("config", "PUT", { gemini: { chatAuth: "key" } });
  const active = s.send(caller, "hold-first");
  try {
    expect(await s.read("hold-first")).toBe("key");
    await s.api("config", "PUT", { gemini: { chatAuth: "login" } });
    await s.ask(peer, "after-switch");
    expect(await s.busy(caller)).toBe(true);
    expect(await s.read("after-switch")).toBe("first");
  } finally {
    release();
    await active;
  }
  await s.until(async () => { expect(await s.busy(caller)).toBe(false); });
});

it("moves Main to Studio and back in login mode with both Google meters and the key intact", { timeout: 60_000 }, async () => {
  const s = await start("login");
  const bot = await s.bot("First");
  await s.refresh(first);
  await s.refresh(s.studio);
  const meters = [[first, ["five_hour", "seven_day"], 30], [s.studio, ["five_hour", "seven_day"], 85]];
  for (const [id, profile] of [[s.studio, "studio"], [first, "first"]]) {
    await s.use(id);
    expect(await s.auth()).toBe("login");
    expect(s.disk()).toEqual({ apiKey: key, chatAuth: "login" });
    expect(await s.placement(bot)).toEqual({ main: id, idle: id });
    expect(await s.turn(bot, "route-" + profile)).toBe(profile);
    expect(await s.meters()).toEqual(meters);
    s.checkTokens();
  }
});

it("reconciles explicit key mode with a saved Studio Main on restart", { timeout: 60_000 }, async () => {
  const s = await start("restart");
  const bot = await s.bot("After restart");
  await s.settled();
  const displayed = await s.placement(bot);
  const auth = await s.auth();
  const next = await s.turn(bot, "restart-selection");
  s.checkTokens();
  expect({ ...displayed, auth, next }).toEqual({ main: first, idle: first, auth: "key", next: "key" });
});

it("routes a new bot turn to Studio after Use for bots while another bot is still on the key", { timeout: 60_000 }, async () => {
  const s = await start("key");
  const a = await s.bot("First");
  const b = await s.bot("Second");
  const active = s.send(a, "hold-first");
  expect(await s.read("hold-first")).toBe("key");
  expect(await s.busy(a)).toBe(true);
  await s.use(s.studio);
  expect(await s.auth()).toBe("login");
  expect(await s.placement(b)).toEqual({ main: s.studio, idle: s.studio });
  const before = s.dispatches().length;
  const queued = s.send(b, "after-switch");
  try {
    await s.until(async () => { expect(s.dispatches().length).toBeGreaterThan(before); });
  } finally {
    release();
    await Promise.all([active, queued]);
  }
  s.checkTokens();
  expect(await s.read("after-switch")).toBe("studio");
});

it("a keyring-only first login is checked by name with no credential change", { timeout: 60_000 }, async () => {
  const s = await start("keyring");
  const bot = await s.bot("First");
  await s.settled();
  expect(s.keyring()).toEqual([]);
  await s.use(s.studio);
  await s.until(async () => { expect(s.keyring()).toContainEqual(["cmdkey.exe", "/list"]); });
  expect(await s.turn(bot, "via-extra")).toBe("studio");
  await s.use(first);
  expect(await s.turn(bot, "back-to-first")).toBe("first");
  await s.api("config", "PUT", { gemini: { chatAuth: "key" } });
  expect(await s.turn(bot, "key-again")).toBe("key");
  expect(s.disk()).toEqual({ chatAuth: "key", apiKey: "" });
  s.checkTokens();
  const calls = s.keyring();
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.every(args => JSON.stringify(args) === '["cmdkey.exe","/list"]')).toBe(true);
});
