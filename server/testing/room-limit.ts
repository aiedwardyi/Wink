import { createHash } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, vi } from "vitest";
import { z } from "zod";

import { AccountService } from "../accounts.ts";
import type { JsonObject, JsonValue } from "../schema.ts";
import { waitForExit } from "./cleanup.ts";
import { harnessFetch, spawnHarness } from "./harness-auth.ts";
import { freePortBlock } from "./ports.ts";
import { createFixtureHome, removeTestData } from "./test-home.ts";

export const hour = 3_600_000;
export const continuationNote = "Keep completed work. Verify uncertain external actions before repeating them.";
const weeklyLimitText = "You've hit your weekly limit · resets Dec 21, 3am (Asia/Seoul)";
export const pastDue = "Claude Code can't use your Claude subscription, usually because a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly), or use an Anthropic API key instead";
const fixture = JSON.parse(readFileSync(new URL("../../test/fixtures/recorded/codex/rate-limits.json", import.meta.url), "utf8")).reply.rateLimits;
const cli = (file: string) => fileURLToPath(new URL("./" + file, import.meta.url));
export const read = (file: string) => existsSync(file) ? readFileSync(file, "utf8") : "";
export const until = <T>(check: () => Promise<T>) => vi.waitFor(check, { timeout: 35_000, interval: 100 });

export const botSchema = z.object({
  id: z.string(),
  threadId: z.string(),
  busy: z.boolean().optional(),
  modelSelection: z.object({ effort: z.string().optional(), model: z.string(), instanceId: z.string(), mode: z.string().optional() }),
});
const groupSchema = z.object({
  id: z.string(),
  threadId: z.string(),
  working: z.boolean().optional(),
  hosted: z.object({ roomId: z.string() }),
});
const messageSchema = z.object({
  id: z.string(),
  role: z.string(),
  kind: z.string(),
  text: z.string().optional(),
  askEnd: z.string().optional(),
  roomEcho: z.object({ groupId: z.string(), noted: z.boolean().optional() }).optional(),
  from: z.object({ botId: z.string(), name: z.string() }).optional(),
});
const entrySchema = z.object({
  id: z.string(),
  seq: z.number(),
  author: z.object({ kind: z.string(), id: z.string(), name: z.string() }),
  text: z.string(),
  replyToId: z.string().optional(),
  askId: z.string().optional(),
  askEnd: z.string().optional(),
  askWhy: z.string().optional(),
});
const askSchema = z.object({
  id: z.string(),
  state: z.string(),
  botId: z.string(),
  entryId: z.string(),
});
const promptEntrySchema = z.object({
  text: z.string(),
  argv: z.array(z.string()).optional(),
  systemPrompt: z.string().nullable().optional(),
});

export const answer = (folder: string, error?: string) => writeFileSync(join(folder, "reply.json"), JSON.stringify([
  ...(error ? [] : [{ type: "assistant", message: { content: [{ type: "text", text: "hello from fake claude" }] } }]),
  { type: "result", subtype: "success", is_error: Boolean(error), result: error ?? "hello from fake claude" },
]));
export const promptEntries = (folder: string) => read(join(folder, "prompts")).trim().split("\n").filter(Boolean)
  .map((line) => promptEntrySchema.parse(JSON.parse(line)));

let home: string | undefined;
let child: ChildProcess | undefined;

export async function stop() {
  if (child?.connected) child.send("shutdown");
  await waitForExit(child);
  child = undefined;
}

afterEach(async () => {
  await stop();
  if (home) removeTestData(home);
  home = undefined;
});

interface FixtureOptions {
  engine?: "claude" | "codex";
  alternatives?: number;
  happyFirst?: boolean;
  full?: boolean;
  spent?: boolean;
  codexLimit?: boolean;
  codexEnded?: boolean;
  gate?: boolean;
  gemini?: boolean;
  engines?: string[];
  reserved?: string[];
  errors?: (string | undefined)[];
  slotResets?: (number | null)[];
  autoApprove?: boolean;
  hostName?: string;
}

export async function setup(options: FixtureOptions = {}) {
  const engine = options.engine ?? "claude";
  home = createFixtureHome("room-limit-");
  const dir = join(home, ".orbit");
  const codex = join(home, ".codex");
  const plan = join(home, "plan.json");
  const clock = join(home, "clock");
  const now = Date.now();
  const reset = Math.ceil((now + hour) / 1000);
  mkdirSync(dir, { recursive: true });
  mkdirSync(codex, { recursive: true });
  const claims = Buffer.from(JSON.stringify({ sub: "original", email: "fixture@example.test", name: "fixture-original", iat: 1 })).toString("base64url");
  writeFileSync(join(codex, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { id_token: "x." + claims + ".x" } }));
  const week = { ...fixture.primary, usedPercent: options.spent || options.codexLimit ? 100 : 1, resetsAt: reset + 604800 };
  writeFileSync(plan, JSON.stringify({
    ...fixture,
    primary: { ...week, windowDurationMins: 300, usedPercent: 5 },
    secondary: week,
    ...(options.codexEnded && { planType: "free" }),
  }));

  const accounts = new AccountService(dir, () => ({ deskClaude: { driver: "claudeAgent" }, deskCodex: { driver: "codex" } }));
  const claude = join(home, ".claude");
  const profiles: { home: string; id: string }[] = [];
  const profile = (folder: string, email: string, fail: boolean, error?: string, slotResetSec: number | null = null) => {
    mkdirSync(folder, { recursive: true });
    const auth = join(folder, "status.json");
    const usageFile = join(folder, "usage.json");
    writeFileSync(auth, JSON.stringify({ loggedIn: true, email, authMethod: "claude.ai", configDirectory: folder }));
    const window = { utilization: options.full ? 100 : 4, resets_at: slotResetSec ? new Date(slotResetSec * 1000).toISOString() : null };
    writeFileSync(usageFile, JSON.stringify({ rate_limits_available: true, rate_limits: { five_hour: window, seven_day: window } }));
    writeFileSync(join(folder, "fixture.json"), JSON.stringify({
      FAKE_CLAUDE_CLOCK: clock,
      FAKE_CLAUDE_MODE: fail ? "usage-limit-result" : "happy",
      FAKE_CLAUDE_FAILURE_TEXT: weeklyLimitText,
      FAKE_CLAUDE_AUTH_FILE: auth,
      FAKE_CLAUDE_GET_USAGE: usageFile,
      FAKE_USAGE_CALLS: join(folder, "reads"),
      FAKE_CLAUDE_PROMPT_LOG: join(folder, "prompts"),
      ...(options.errors && { FAKE_CLAUDE_REPLY_FIXTURE: join(folder, "reply.json") }),
    }));
    answer(folder, error);
  };
  profile(claude, "base@example.test", !options.happyFirst && !options.errors, options.errors?.[0]);
  for (let i = 0; i < (options.alternatives ?? 0); i++) {
    const slot = await accounts.add("deskClaude");
    const email = `slot${i}@example.test`;
    const slotError = options.errors?.[options.alternatives! - i];
    profile(slot.home, email, false, slotError, options.slotResets?.[i] ?? null);
    await accounts.identify(slot.id, createHash("sha256").update(email).digest("hex"));
    profiles.unshift(slot);
  }
  if (options.reserved?.length) writeFileSync(join(dir, "reserved-logins.json"), JSON.stringify(options.reserved));

  let codexSlot;
  if (options.codexLimit) {
    codexSlot = await accounts.add("deskCodex");
    const email = "other@example.test";
    const otherClaims = Buffer.from(JSON.stringify({ sub: "other", email })).toString("base64url");
    writeFileSync(join(codexSlot.home, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { id_token: "x." + otherClaims + ".x" } }));
    await accounts.identify(codexSlot.id, createHash("sha256").update(email).digest("hex"));
    const otherPlan = join(codexSlot.home, "plan.json");
    const limits = JSON.parse(read(plan));
    delete limits.planType;
    limits.secondary.usedPercent = 20;
    writeFileSync(otherPlan, JSON.stringify(limits));
    writeFileSync(join(codexSlot.home, "fixture.json"), JSON.stringify({ FAKE_CODEX_PLAN: otherPlan, FAKE_CODEX_EMAIL: email }));
  }
  if (options.codexEnded) {
    const limits = JSON.parse(read(plan));
    limits.secondary.usedPercent = 1;
    limits.planType = "free";
    writeFileSync(plan, JSON.stringify(limits));
  }
  if (options.gate) writeFileSync(join(codex, "fixture.json"), JSON.stringify({ FAKE_CODEX_THREAD_GATE: codex }));

  const dump = join(home, "gemini.json");
  const geminiPrompts = join(home, "gemini-prompts.jsonl");
  if (options.gemini) {
    const folder = join(home, ".gemini", "antigravity-cli");
    mkdirSync(join(folder, "log"), { recursive: true });
    writeFileSync(join(folder, "antigravity-oauth-token"), "fixture");
    const stamp = new Date(now).toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "_");
    writeFileSync(join(folder, "log", `cli-${stamp}.log`), "applyAuthResult: email=fixture@example.test, authMethod=consumer, quotaProject=");
  }

  writeFileSync(clock, "=" + now);
  writeFileSync(join(dir, "config.json"), JSON.stringify({
    profile: { name: options.hostName ?? "Eddie" },
    usageOrder: { orders: { engines: options.engines, deskClaude: ["deskClaude", ...profiles.map((p) => p.id)] } },
    features: { memoryNotes: false },
    instances: {
      deskClaude: {
        driver: "claudeAgent",
        enabled: engine === "claude" || Boolean(options.engines),
        displayName: "Claude",
        config: { cli: cli("fake-claude-cli.ts"), permissionMode: "acceptEdits" },
        environment: {
          FAKE_CLAUDE_PROFILES: "1",
          CLAUDE_CONFIG_DIR: claude,
          CLAUDE_CODE_OAUTH_TOKEN: "fixture-oauth",
          FAKE_CLAUDE_MODE: options.happyFirst ? "happy" : "usage-limit-result",
          FAKE_CLAUDE_FAILURE_TEXT: weeklyLimitText,
          FAKE_CLAUDE_RESET_AT: String(reset),
        },
      },
      deskCodex: {
        driver: "codex",
        displayName: "Codex",
        config: { cli: cli("fake-codex-app-server.ts") },
        environment: { FAKE_CODEX_PROFILES: "1", CODEX_HOME: codex, FAKE_CODEX_MODE: "bench-quiet", FAKE_CODEX_PLAN: plan },
      },
      ...(options.gemini && {
        deskGemini: {
          driver: "antigravityAgent",
          displayName: "Gemini",
          config: { cli: cli("fake-agy-cli.ts") },
          environment: { FAKE_AGY_DUMP: dump, FAKE_AGY_PROMPT_LOG: geminiPrompts },
        },
      }),
    },
  }));

  const entry = join(home, "start.mjs");
  const mod = (rel: string) => JSON.stringify(new URL(rel, import.meta.url).href);
  writeFileSync(entry, [
    'let rpcReady = false;',
    'const pending = [];',
    `const indexUrl = ${mod("../index.ts")};`,
    `const sendUrl = ${mod("../rooms/send.ts")};`,
    `const dbUrl = ${mod("../rooms/db.ts")};`,
    `const asksUrl = ${mod("../rooms/asks.ts")};`,
    'let rooms = null;',
    'async function handle(m) {',
    '  try {',
    '    const { id, action, args } = m;',
    '    if (action === "ownerSeat") {',
    `      const { ownerRoomCode, joinRoom } = await import(${mod("../rooms/invites.ts")});`,
    '      const device = "owner-pc-0123456789";',
    '      const code = ownerRoomCode(args.roomId, device);',
    '      const joined = joinRoom(code.id, code.secret, [], { device });',
    '      if (!joined.ok) throw new Error(joined.error);',
    '      return process.send({ id, result: joined.person });',
    '    }',
    '    if (action === "addPerson") {',
    '      const person = rooms.db.addPerson(args.roomId, args.name, []);',
    '      if (args.works) rooms.db.setPersonWorks(args.roomId, person.id, true);',
    '      return process.send({ id, result: person });',
    '    }',
    '    if (action === "hostedSend") {',
    '      const group = rooms.asks.roomAskDeps().store.group(args.groupId);',
    '      const res = rooms.send.hostedSend(group, { kind: "person", id: args.personId }, args.text);',
    '      return process.send({ id, result: { entry: res.entry, ask: res.ask, asks: res.asks } });',
    '    }',
    '    if (action === "guestLink") {',
    `      const visitors = await import(${mod("../rooms/visitors.ts")});`,
    '      visitors.makeVisitorLink(args.roomId);',
    '      return process.send({ id, result: true });',
    '    }',
    '    if (action === "entries") return process.send({ id, result: rooms.db.recentRoomEntries(args.roomId, 50) });',
    '    if (action === "ask") return process.send({ id, result: rooms.asks.askById(args.askId) });',
    '    process.send({ id, error: "unknown action: " + action });',
    '  } catch (err) {',
    '    process.send({ id: m.id, error: err instanceof Error ? err.message : String(err) });',
    '  }',
    '}',
    'process.on("message", (m) => {',
    '  if (m === "shutdown") return process.emit("SIGTERM");',
    '  if (m && typeof m === "object" && m.id) {',
    '    if (rpcReady) void handle(m);',
    '    else pending.push(m);',
    '  }',
    '});',
    'await import(indexUrl);',
    'rooms = { send: await import(sendUrl), db: await import(dbUrl), asks: await import(asksUrl) };',
    'rpcReady = true;',
    'for (const m of pending.splice(0)) void handle(m);',
  ].join("\n"));

  let port = 0;
  let seq = 0;
  const rpcReplySchema = z.object({ id: z.number(), result: z.any().optional(), error: z.string().optional() });
  const inflight = new Map<number, { resolve: (value: JsonValue) => void; reject: (e: Error) => void }>();
  const rpc = <T>(action: string, args: JsonObject, schema?: z.ZodType<T>): Promise<T> => new Promise((resolve, reject) => {
    const id = ++seq;
    inflight.set(id, {
      resolve: (value) => {
        // SAFETY: callers without a schema pass a typed RPC response; schema callers parse immediately.
        resolve(schema ? schema.parse(value) : value as T);
      },
      reject,
    });
    child!.send({ id, action, args });
  });
  const api = async (path: string, method = "GET", body?: JsonObject, headers: Record<string, string> = {}) => {
    const res = await harnessFetch(`http://127.0.0.1:${port}/api/${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: body && JSON.stringify(body),
    });
    const result = await res.json();
    if (!res.ok) throw new Error(`${path} ${res.status} ${JSON.stringify(result)}`);
    return result;
  };
  const boot = async () => {
    port = await freePortBlock([0, 1]);
    child = spawnHarness(process.execPath, ["--import", new URL("./clock-hook.ts", import.meta.url).href, entry], {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        CODEX_HOME: codex,
        OMB_DATA_DIR: dir,
        CLOCK_FILE: clock,
        OMB_PORT: String(port),
      },
    });
    child.on("message", (raw) => {
      const parsed = rpcReplySchema.safeParse(raw);
      if (!parsed.success) return;
      const msg = parsed.data;
      const p = inflight.get(msg.id);
      if (!p) return;
      inflight.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error));
      else p.resolve(msg.result);
    });
    let output = "";
    child.stdout!.on("data", (data) => (output += data));
    child.stderr!.on("data", (data) => (output += data));
    await until(async () => expect(output).toContain("wink server on http:"));
    await api("instances?refresh=1");
  };
  await boot();
  if (options.spent) await api("usage/refresh/deskCodex?fresh=1", "POST");

  const { bot } = z.object({ bot: botSchema }).parse(await api("bots", "POST", { name: "Scout" }));
  const modelSelection = engine === "codex"
    ? { instanceId: "deskCodex", model: "gpt-fake-default", mode: "pinned" }
    : { instanceId: "deskClaude", model: "claude-opus-5-5", mode: "pinned" };
  await api(`bots/${bot.id}`, "PATCH", {
    modelSelection,
    notifications: false,
    ...(options.autoApprove !== undefined && { autoApprove: options.autoApprove }),
  });

  const { group } = z.object({ group: groupSchema }).parse(await api("groups", "POST", {
    name: "TK",
    memberIds: [bot.id],
    hosted: true,
    setup: { bulletin: "", defaultResponder: { kind: "mentions" } },
  }));

  const currentBot = async () => z.object({ bots: z.array(botSchema) }).parse(await api("bots?messages=0")).bots.find((b) => b.id === bot.id)!;
  // bots that write to each other get a chat of their own, which is not shared
  const currentGroup = async () => groupSchema.parse(z.object({ groups: z.array(z.looseObject({ id: z.string() })) }).parse(await api("bots?messages=0")).groups.find((g) => g.id === group.id));
  const messages = async (threadId: string) => z.object({ messages: z.array(messageSchema) }).parse(await api(`threads/${threadId}/messages`)).messages;
  const addPerson = (name: string, works = true) => rpc<{ id: string; name: string }>("addPerson", { roomId: group.hosted.roomId, name, works });
  const guestLink = () => rpc<boolean>("guestLink", { roomId: group.hosted.roomId });
  const ownerSeat = () => rpc<{ id: string }>("ownerSeat", { roomId: group.hosted.roomId });
  const teammateSend = (personId: string, text: string) => rpc<{ entry: { id: string; seq: number }; ask: { id: string; state: string } | null }>("hostedSend", { groupId: group.id, personId, text });
  const entries = async () => z.array(entrySchema).parse(await rpc("entries", { roomId: group.hosted.roomId }));
  const askById = async (askId: string) => askSchema.parse(await rpc("ask", { askId }));
  const waitAskSettled = (askId: string) => until(async () => {
    const ask = await askById(askId);
    expect(["done", "failed", "cancelled"]).toContain(ask.state);
    return ask;
  });
  const turns = () => read(plan + ".turns").split("\n").filter(Boolean);

  return {
    home, dir, claude, codex, profiles, codexSlot, geminiPrompts, plan, now, reset, bot, group,
    api, boot, currentBot, currentGroup, messages, addPerson, guestLink, ownerSeat, teammateSend, entries, askById, waitAskSettled, turns,
  };
}

/** A second bot in the group. `fail` sets what a Claude process started from now on does on the first sign-in, the only one that holds a turn. */
export async function beside(options: FixtureOptions) {
  const h = await setup(options);
  const holds = join(h.home, "holds");
  mkdirSync(holds);
  const fail = (limit: boolean) => {
    const path = join(h.claude, "fixture.json");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(read(path)), FAKE_CLAUDE_HOLD_DIR: holds, FAKE_CLAUDE_MODE: limit ? "usage-limit-result" : "happy" }));
  };
  const { bot: bolt } = z.object({ bot: botSchema }).parse(await h.api("bots", "POST", { name: "Bolt" }));
  await h.api(`bots/${bolt.id}`, "PATCH", { modelSelection: { instanceId: "deskClaude", model: "claude-opus-5-5", mode: "pinned" }, notifications: false });
  await h.api(`groups/${h.group.id}`, "PATCH", { memberIds: [h.bot.id, bolt.id] });
  const post = (text: string) => h.api(`groups/${h.group.id}/messages`, "POST", { text });
  const held = (name: string) => until(async () => JSON.parse(read(join(holds, name + ".argv")))).then((entry) => z.object({ pid: z.number(), argv: z.array(z.string()) }).parse(entry));
  const open = (name: string) => writeFileSync(join(holds, name), "");
  const lines = async () => (await h.entries()).filter((entry) => entry.author.kind === "bot").map((entry) => [entry.author.name, entry.text]);
  const asked = (folder: string, words: string) => promptEntries(folder).filter((entry) => entry.text.includes(words)).length;
  const idle = () => until(async () => expect((await h.currentGroup()).working).toBeFalsy());
  return { ...h, bolt, fail, post, held, open, lines, asked, idle };
}

/** Scout's open turn can hand Bolt a job, and Bolt's first sign-in can't do it. `next` changes what the second one does. */
export async function handed(signedOut = false) {
  const h = await beside({ alternatives: 1, spent: true, happyFirst: true });
  const second = h.profiles[0]!.home;
  const message = "Count the trays on the shelves.";
  const gate = join(h.home, "between");
  const next = (change: JsonObject) => writeFileSync(join(second, "fixture.json"), JSON.stringify({ ...JSON.parse(read(join(second, "fixture.json"))), ...change }));
  h.fail(false);
  await h.api(`bots/${h.bot.id}/messages`, "POST", { text: "Ask Bolt to check the shelves. hold:lead" });
  const { argv } = await h.held("lead");
  const token = JSON.parse(read(argv[argv.indexOf("--mcp-config") + 1]!)).mcpServers.agents.env.OMB_COMMS_TOKEN;
  h.fail(!signedOut);
  if (signedOut) {
    const path = join(h.claude, "fixture.json");
    const recorded = JSON.parse(readFileSync(new URL("../../test/fixtures/recorded/claude/account-signed-out.json", import.meta.url), "utf8"));
    writeFileSync(join(h.claude, "reply.json"), JSON.stringify(recorded.reply.messages));
    writeFileSync(path, JSON.stringify({ ...JSON.parse(read(path)), FAKE_CLAUDE_REPLY_FIXTURE: join(h.claude, "reply.json") }));
  }
  const hand = async (route: "delegate-bot" | "ask-bot", text = message) => z.object({ taskId: z.string(), text: z.string().optional() })
    .parse(await h.api(`internal/${route}`, "POST", { toBotId: h.bolt.id, message: text }, { authorization: "Bearer " + token }));
  const rows = async () => z.object({ messages: z.array(z.object({
    text: z.string().optional(),
    tool: z.object({ name: z.string(), ok: z.boolean().optional() }).optional(),
    comm: z.object({ peer: z.string().optional(), taskId: z.string().optional() }).optional(),
  })) }).parse(await h.api(`threads/${h.bot.threadId}/messages`)).messages;
  const told = async (text = message) => (await rows()).filter((row) => row.text === text && row.tool).map((row) => [row.tool!.name, row.tool!.ok]);
  const results = async () => (await rows()).filter((row) => row.comm?.peer === "reply").map((row) => [row.comm!.taskId, row.text]);
  const answers = async () => (await h.messages(h.bolt.threadId)).filter((row) => row.text === "hello from fake claude").length;
  const waits = () => z.object({ rows: z.array(z.object({ state: z.string() })) }).parse(JSON.parse(read(join(h.dir, "limit-waits.json")) || '{"rows":[]}')).rows.map((row) => row.state);
  const busy = async () => z.object({ bots: z.array(botSchema) }).parse(await h.api("bots?messages=0")).bots.find((bot) => bot.id === h.bolt.id)!.busy;
  /** Bolt left the first sign-in and has not started on the second. */
  const between = () => until(async () => {
    expect(h.asked(h.claude, message)).toBe(1);
    expect(await busy()).toBeFalsy();
  });
  return { ...h, second, message, gate, next, hand, rows, told, results, answers, waits, busy, between };
}
