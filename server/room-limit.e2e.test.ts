import { createHash } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, assert, expect, it, vi } from "vitest";
import { z } from "zod";

import { AccountService } from "./accounts.ts";
import type { JsonObject, JsonValue } from "./schema.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { harnessFetch, spawnHarness } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";
import { formatAskReset } from "../shared/ask-end.ts";
import { TASK_RESUME_PROMPT } from "./turn-context.ts";

const hour = 3_600_000;
const continuationNote = "Keep completed work. Verify uncertain external actions before repeating them.";
const weeklyLimitText = "You've hit your weekly limit · resets Dec 21, 3am (Asia/Seoul)";
const pastDue = "Claude Code can't use your Claude subscription, usually because a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly), or use an Anthropic API key instead";
const fixture = JSON.parse(readFileSync(new URL("../test/fixtures/recorded/codex/rate-limits.json", import.meta.url), "utf8")).reply.rateLimits;
const cli = (file: string) => fileURLToPath(new URL("./testing/" + file, import.meta.url));
const read = (file: string) => existsSync(file) ? readFileSync(file, "utf8") : "";
const until = <T>(check: () => Promise<T>) => vi.waitFor(check, { timeout: 35_000, interval: 100 });

const botSchema = z.object({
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

const answer = (folder: string, error?: string) => writeFileSync(join(folder, "reply.json"), JSON.stringify([
  ...(error ? [] : [{ type: "assistant", message: { content: [{ type: "text", text: "hello from fake claude" }] } }]),
  { type: "result", subtype: "success", is_error: Boolean(error), result: error ?? "hello from fake claude" },
]));
const promptEntries = (folder: string) => read(join(folder, "prompts")).trim().split("\n").filter(Boolean)
  .map((line) => promptEntrySchema.parse(JSON.parse(line)));

let home: string | undefined;
let child: ChildProcess | undefined;

async function stop() {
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

async function setup(options: FixtureOptions = {}) {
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
    `const indexUrl = ${mod("./index.ts")};`,
    `const sendUrl = ${mod("./rooms/send.ts")};`,
    `const dbUrl = ${mod("./rooms/db.ts")};`,
    `const asksUrl = ${mod("./rooms/asks.ts")};`,
    'let rooms = null;',
    'async function handle(m) {',
    '  try {',
    '    const { id, action, args } = m;',
    '    if (action === "ownerSeat") {',
    `      const { ownerRoomCode, joinRoom } = await import(${mod("./rooms/invites.ts")});`,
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
    child = spawnHarness(process.execPath, ["--import", new URL("./testing/clock-hook.ts", import.meta.url).href, entry], {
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
    api, currentBot, currentGroup, messages, addPerson, ownerSeat, teammateSend, entries, askById, waitAskSettled, turns,
  };
}

it("continues a teammate room ask on the next Claude sign-in after usage_limit_reached without posting a failure line", async () => {
  const h = await setup({ alternatives: 1, spent: true });
  const mina = await h.addPerson("Mina", true);
  const sent = await h.teammateSend(mina.id, "@Scout check the deploy status");
  assert(sent.ask);

  const settled = await h.waitAskSettled(sent.ask.id);
  expect(settled.state).toBe("done");
  await until(async () => expect((await h.currentGroup()).working).toBeFalsy());

  const roomLines = (await h.entries()).filter((e) => e.author.kind === "bot");
  expect(roomLines).toHaveLength(1);
  expect(roomLines[0]).toMatchObject({
    author: { kind: "bot", id: h.bot.id, name: "Scout" },
    text: "hello from fake claude",
    replyToId: sent.entry.id,
    askId: sent.ask.id,
  });
  expect(roomLines[0]!.askEnd).toBeUndefined();
  expect(roomLines.some((e) => e.text.includes("couldn't finish this"))).toBe(false);

  const firstPrompts = promptEntries(h.claude);
  const secondPrompts = promptEntries(h.profiles[0]!.home);
  expect(firstPrompts).toHaveLength(1);
  expect(secondPrompts).toHaveLength(1);
  expect(secondPrompts[0]!.text).toContain("check the deploy status");
  expect(secondPrompts[0]!.text).toContain('"Mina" asked you:');
  expect(secondPrompts[0]!.text).toContain(TASK_RESUME_PROMPT);
  expect(secondPrompts[0]!.text).toContain(continuationNote);
  expect(read(join(h.profiles[0]!.home, "reads")).trim().length).toBeGreaterThan(0);
  expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults.deskClaude).toBe(h.profiles[0]!.id);
  const waitsRaw = read(join(h.dir, "limit-waits.json"));
  expect(waitsRaw ? JSON.parse(waitsRaw).rows : []).toEqual([]);
}, 60_000);

it("echoes the teammate's message in the bot's 1:1 instead of an older owner line", async () => {
  const h = await setup({ happyFirst: true, hostName: "Eddie" });
  const mina = await h.addPerson("Mina", true);

  await h.api(`groups/${h.group.id}/messages`, "POST", { text: "@Scout @Other older owner line" });
  await until(async () => {
    const botEntries = (await h.entries()).filter((e) => e.author.kind === "bot");
    expect(botEntries).toHaveLength(1);
    expect((await h.currentGroup()).working).toBeFalsy();
  });

  const sent = await h.teammateSend(mina.id, "@Scout what is the current release status?");
  assert(sent.ask);
  expect((await h.waitAskSettled(sent.ask.id)).state).toBe("done");
  await until(async () => expect((await h.currentGroup()).working).toBeFalsy());

  const echoes = (await h.messages(h.bot.threadId)).filter((row) => row.roomEcho?.groupId === h.group.id);
  expect(echoes).toHaveLength(2);
  expect(echoes[1]!.text).toContain('In "TK", Mina said: "@Scout what is the current release status?"');
  expect(echoes[1]!.text).toContain('You answered: "hello from fake claude"');
  expect(echoes[1]!.text).not.toContain("older owner line");
  expect(echoes[1]!.text).not.toContain("Eddie");
}, 60_000);

it("continues a room ask across AI families in Usage order, skipping spent and reserved sign-ins", async () => {
  const h = await setup({
    alternatives: 1,
    full: true,
    gemini: true,
    engines: ["deskClaude", "deskGemini", "deskCodex"],
    reserved: ["gemini:fixture@example.test"],
  });
  const mina = await h.addPerson("Mina", true);
  const sent = await h.teammateSend(mina.id, "@Scout check cross-engine fallback");
  assert(sent.ask);

  expect((await h.waitAskSettled(sent.ask.id)).state).toBe("done");
  await until(async () => expect((await h.currentGroup()).working).toBeFalsy());

  const roomLines = (await h.entries()).filter((e) => e.author.kind === "bot");
  expect(roomLines).toHaveLength(1);
  expect(roomLines[0]!.text).toBe("done from fake codex");
  expect(roomLines[0]!.askEnd).toBeUndefined();
  expect((await h.currentBot()).modelSelection).toMatchObject({ instanceId: "deskCodex", mode: "pinned" });
  expect(promptEntries(h.profiles[0]!.home)).toHaveLength(0);
  expect(read(join(h.profiles[0]!.home, "reads")).trim().length).toBeGreaterThan(0);
  expect(existsSync(h.geminiPrompts)).toBe(false);
  expect(h.turns()).toHaveLength(1);
  expect(h.turns()[0]!).toContain("check cross-engine fallback");
  expect(h.turns()[0]!).toContain(TASK_RESUME_PROMPT);
  expect(h.turns()[0]!).toContain(continuationNote);
}, 60_000);

it("continues a room ask on the next Codex sign-in when its ChatGPT plan ended", async () => {
  const h = await setup({ engine: "codex", codexEnded: true, codexLimit: true });
  assert(h.codexSlot);
  const mina = await h.addPerson("Mina", true);
  const sent = await h.teammateSend(mina.id, "@Scout check codex fallback");
  assert(sent.ask);

  expect((await h.waitAskSettled(sent.ask.id)).state).toBe("done");
  await until(async () => expect((await h.currentGroup()).working).toBeFalsy());

  const roomLines = (await h.entries()).filter((e) => e.author.kind === "bot");
  expect(roomLines).toHaveLength(1);
  expect(roomLines[0]!.text).toBe("done from fake codex");
  expect(roomLines[0]!.askEnd).toBeUndefined();
  const moved = read(join(h.codexSlot.home, "plan.json.turns"));
  expect(moved).toContain("check codex fallback");
  expect(moved).toContain(TASK_RESUME_PROMPT);
}, 60_000);

it("continues a room ask when Claude rejects the subscription as payment-due", async () => {
  const h = await setup({ alternatives: 1, spent: true, errors: [pastDue] });
  const mina = await h.addPerson("Mina", true);
  const sent = await h.teammateSend(mina.id, "@Scout check unpaid sub");
  assert(sent.ask);

  expect((await h.waitAskSettled(sent.ask.id)).state).toBe("done");
  await until(async () => expect((await h.currentGroup()).working).toBeFalsy());

  const roomLines = (await h.entries()).filter((e) => e.author.kind === "bot");
  expect(roomLines).toHaveLength(1);
  expect(roomLines[0]!.text).toBe("hello from fake claude");
  expect(promptEntries(h.claude)).toHaveLength(1);
  expect(promptEntries(h.profiles[0]!.home)).toHaveLength(1);
}, 60_000);

it("keeps a read-only teammate's room ask read-only on the next sign-in", async () => {
  const h = await setup({ alternatives: 1, spent: true, autoApprove: true });
  const mina = await h.addPerson("Mina", false);
  const sent = await h.teammateSend(mina.id, "@Scout inspect the config");
  assert(sent.ask);

  expect((await h.waitAskSettled(sent.ask.id)).state).toBe("done");
  await until(async () => expect((await h.currentGroup()).working).toBeFalsy());

  const second = promptEntries(h.profiles[0]!.home);
  expect(second).toHaveLength(1);
  const argv = second[0]!.argv ?? [];
  expect(argv).toContain("--strict-mcp-config");
  const disallowedIdx = argv.indexOf("--disallowedTools");
  expect(disallowedIdx).toBeGreaterThan(-1);
  expect(argv[disallowedIdx + 1]).toContain("Bash");
  expect(argv[disallowedIdx + 1]).toContain("Edit");
  expect(argv[disallowedIdx + 1]).toContain("Write");
}, 60_000);

it("explains the used-up plan with the earliest sign-in reset time when no sign-in has room and writes no usage wait or failure echo", async () => {
  const earlierResetSec = Math.ceil((Date.now() + 2 * hour) / 1000);
  const h = await setup({ alternatives: 1, full: true, spent: true, slotResets: [earlierResetSec] });
  const mina = await h.addPerson("Mina", true);
  const sent = await h.teammateSend(mina.id, "@Scout check when all spent");
  assert(sent.ask);

  expect((await h.waitAskSettled(sent.ask.id)).state).toBe("failed");
  await until(async () => expect((await h.currentGroup()).working).toBeFalsy());

  const roomLines = (await h.entries()).filter((e) => e.author.kind === "bot");
  expect(roomLines).toHaveLength(1);
  const expectedMs = earlierResetSec * 1000;
  const expectedTime = formatAskReset(expectedMs, "en");
  expect(roomLines[0]).toMatchObject({
    text: `Scout can't reply right now: its AI plan is used up until ${expectedTime}.`,
    askEnd: "failed",
    askWhy: `limit:${expectedMs}`,
    replyToId: sent.entry.id,
    askId: sent.ask.id,
  });
  expect(read(join(h.profiles[0]!.home, "reads")).trim().length).toBeGreaterThan(0);
  expect(promptEntries(h.profiles[0]!.home)).toHaveLength(0);
  const waitsRaw = read(join(h.dir, "limit-waits.json"));
  expect(waitsRaw ? JSON.parse(waitsRaw).rows : []).toEqual([]);
  const echoes = (await h.messages(h.bot.threadId)).filter((row) => row.roomEcho?.groupId === h.group.id);
  expect(echoes).toEqual([]);
}, 60_000);

it.each(["owner", "teammate"])("stops only the owner's room ask before sending to the next sign-in: %s", async (who) => {
  const h = await setup({ gate: true });
  const sender = who === "owner" ? await h.ownerSeat() : await h.addPerson("Mina", true);
  const sent = await h.teammateSend(sender.id, "@Scout cancel during scan");
  assert(sent.ask);

  await until(async () => {
    const ask = await h.askById(sent.ask!.id);
    expect(existsSync(join(h.codex, "ready")) || ["done", "failed", "cancelled"].includes(ask.state)).toBe(true);
  });
  expect(existsSync(join(h.codex, "ready"))).toBe(true);
  expect((await h.askById(sent.ask.id)).state).toBe("running");
  expect((await h.currentBot()).modelSelection.instanceId).toBe("deskCodex");

  await h.api(`groups/${h.group.id}/interrupt`, "POST", { threadId: h.group.threadId });
  writeFileSync(join(h.codex, "release"), "");

  const own = who === "owner";
  expect((await h.waitAskSettled(sent.ask.id)).state).toBe(own ? "cancelled" : "done");
  await until(async () => expect((await h.currentGroup()).working).toBeFalsy());
  expect(h.turns()).toHaveLength(own ? 0 : 1);
  expect(promptEntries(h.claude)).toHaveLength(1);
  const waitsRaw = read(join(h.dir, "limit-waits.json"));
  expect(waitsRaw ? JSON.parse(waitsRaw).rows : []).toEqual([]);
}, 60_000);

it("continues a host room ask on the next Claude sign-in after usage_limit_reached", async () => {
  const h = await setup({ alternatives: 1, spent: true });
  await h.api(`groups/${h.group.id}/messages`, "POST", { text: "@Scout host check" });
  await until(async () => {
    const botLines = (await h.entries()).filter((e) => e.author.kind === "bot");
    expect(botLines).toHaveLength(1);
    expect((await h.currentGroup()).working).toBeFalsy();
  });
  const botLines = (await h.entries()).filter((e) => e.author.kind === "bot");
  expect(botLines[0]!.text).toBe("hello from fake claude");
  expect(promptEntries(h.claude)).toHaveLength(1);
  expect(promptEntries(h.profiles[0]!.home)).toHaveLength(1);
  expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults.deskClaude).toBe(h.profiles[0]!.id);
}, 60_000);

/** A second bot in the group. `fail` sets what a Claude process started from now on does on the first sign-in, the only one that holds a turn. */
async function beside(options: FixtureOptions) {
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

it("moves a bot to the next sign-in while another keeps working on the first, untouched", async () => {
  const h = await beside({ alternatives: 1, spent: true, happyFirst: true });
  h.fail(false);
  await h.post("@Scout hold:video cut the long video");
  const { pid } = await h.held("video");
  h.fail(true);
  h.open("avatar");
  await h.post("@Bolt hold:avatar draw the avatar");
  await until(async () => expect(await h.lines()).toEqual([["Bolt", "hello from fake claude"]]));

  expect(h.asked(h.claude, "draw the avatar")).toBe(1);
  expect(h.asked(h.profiles[0]!.home, "draw the avatar")).toBe(1);
  expect((await h.currentGroup()).working).toBe(true);
  expect(() => process.kill(pid, 0)).not.toThrow();
  h.open("video");
  await h.idle();
  expect(await h.lines()).toEqual([["Bolt", "hello from fake claude"], ["Scout", "hello from fake claude"]]);
  expect(promptEntries(h.claude).filter((entry) => entry.text.includes("cut the long video") && !entry.text.includes("draw the avatar"))).toHaveLength(1);
}, 60_000);

it("moves the bot in the long job to the next sign-in while the one beside it keeps working", async () => {
  const h = await beside({ alternatives: 1, spent: true, happyFirst: true });
  h.fail(true);
  await h.post("@Scout hold:video cut the long video");
  await h.held("video");
  h.fail(false);
  await h.post("@Bolt hold:avatar draw the avatar");
  const { pid } = await h.held("avatar");
  h.open("video");
  await until(async () => expect(await h.lines()).toEqual([["Scout", "hello from fake claude"]]));

  expect(promptEntries(h.profiles[0]!.home)).toHaveLength(1);
  expect((await h.currentGroup()).working).toBe(true);
  expect(() => process.kill(pid, 0)).not.toThrow();
  h.open("avatar");
  await h.idle();
  expect(await h.lines()).toEqual([["Scout", "hello from fake claude"], ["Bolt", "hello from fake claude"]]);
  expect(h.asked(h.claude, "draw the avatar")).toBe(1);
}, 60_000);

it("starts a free bot for a read-only teammate while the owner's job runs, still read-only", async () => {
  const h = await beside({ happyFirst: true });
  h.fail(false);
  const mina = await h.addPerson("Mina", false);
  await h.post("@Scout hold:video cut the long video");
  await h.held("video");
  const sent = await h.teammateSend(mina.id, "@Bolt hold:config inspect the config");
  assert(sent.ask);
  const { argv } = await h.held("config");
  expect(argv[argv.indexOf("--disallowedTools") + 1]).toMatch(/Bash.*Edit.*Write/);
  h.open("config");
  expect((await h.waitAskSettled(sent.ask.id)).state).toBe("done");
  expect((await h.currentGroup()).working).toBe(true);
  expect(await h.lines()).toEqual([["Bolt", "hello from fake claude"]]);
  h.open("video");
  await h.idle();
  expect(await h.lines()).toHaveLength(2);
}, 60_000);

it.each([["the owner's", "a teammate's"], ["a teammate's", "the owner's"]])("keeps %s turn who asked for it when it moves to the next sign-in beside %s", async (moved) => {
  const h = await beside({ alternatives: 1, spent: true, happyFirst: true });
  const next = join(h.home, "next");
  mkdirSync(next);
  const path = join(h.profiles[0]!.home, "fixture.json");
  writeFileSync(path, JSON.stringify({ ...JSON.parse(read(path)), FAKE_CLAUDE_HOLD_DIR: next }));
  const mina = await h.addPerson("Mina", true);
  const says = (owner: boolean, text: string) => owner ? h.post(text) : h.teammateSend(mina.id, text);
  /** What a held turn hears when it hands another bot work. */
  const hands = async (argv: string[], toBotId: string) => {
    const token = JSON.parse(read(argv[argv.indexOf("--mcp-config") + 1]!)).mcpServers.agents.env.OMB_COMMS_TOKEN;
    return h.api("internal/delegate-bot", "POST", { toBotId, message: "count the files" }, { authorization: "Bearer " + token }).then(() => "sent", (error: Error) => error.message);
  };
  const refused = expect.stringContaining("Only the owner can ask you to message other bots.");
  const owners = moved === "the owner's";

  h.fail(true);
  await says(owners, "@Scout hold:video cut the long video");
  await h.held("video");
  h.fail(false);
  await says(!owners, "@Bolt hold:avatar draw the avatar");
  const bolt = await h.held("avatar");
  h.open("video");
  // the moved turn also reads the other bot's line, so it can wait under either name
  const waits = await until(async () => { const file = readdirSync(next).find((name) => name.endsWith(".argv")); assert(file); return join(next, file); });
  const scout = z.object({ argv: z.array(z.string()) }).parse(JSON.parse(read(waits)));

  expect(await hands(scout.argv, h.bolt.id)).toEqual(owners ? "sent" : refused);
  expect(await hands(bolt.argv, h.bot.id)).toEqual(owners ? refused : "sent");
  writeFileSync(waits.slice(0, -".argv".length), "");
  h.open("avatar");
  await h.idle();
}, 60_000);
