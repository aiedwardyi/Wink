// A session its engine shortened gets the chat back at the shortening, else a fresh session with the next message, over the real server and driver.
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { harnessFetch, spawnHarness, stopHarness } from "./testing/harness-auth.ts";
import { freePort } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const FAKE_CLAUDE = join(import.meta.dirname, "testing", "fake-claude-cli.ts");
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
let home: string;
let child: ChildProcess;
let fixture: string;
let prompts: string;
let given: string;
let spawns: string;

const api = async (method: string, path: string, body?: object): Promise<any> => {
  const res = await harnessFetch(`${BASE}${path}`, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) });
  expect(res.status, path).toBeLessThan(300);
  return res.json();
};

async function start() {
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, OMB_PORT: String(PORT) };
  for (const key of ["PATH", "SystemRoot", "TEMP", "TMP"]) if (process.env[key]) env[key] = process.env[key];
  child = spawnHarness(process.execPath, [join(import.meta.dirname, "index.ts")], { cwd: join(import.meta.dirname, ".."), env, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr!.on("data", (chunk) => (stderr += chunk));
  child.stdout!.resume();
  await vi.waitFor(async () => {
    if (child.exitCode !== null) throw new Error(stderr.slice(-2000));
    expect((await harnessFetch(`${BASE}/api/health`)).ok).toBe(true);
  }, { timeout: 30_000, interval: 150 });
}

const usage = (input: number) => ({ input_tokens: input, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 5 });
const says = (text: string, prompt: number) => ({ type: "assistant", message: { id: `msg-${text}`, model: "claude-fake", content: [{ type: "text", text }], usage: usage(prompt) } });
const boundary = { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 67_000 } };
/** the CLI takes its asks for the chat back */
const lost = { ...boundary, ask: { cancel: true } };
const reply = (text: string, { shortened = undefined as object | undefined, prompt = 20_000, after = undefined as object | undefined } = {}) => writeFileSync(fixture, JSON.stringify([
  ...(shortened ? [shortened] : []), says(text, prompt),
  { type: "result", is_error: false, stop_reason: "end_turn", total_cost_usd: 0.01, usage: usage(prompt), modelUsage: { "claude-fake": { contextWindow: 200_000 } } },
  ...(after ? [after] : []),
]));
const sent = () => existsSync(prompts) ? readFileSync(prompts, "utf8").trim().split("\n").map((line) => JSON.parse(line).text as string) : [];
const shown = async (id: string) => (await api("GET", "/api/bots?messages=200")).bots.find((bot: any) => bot.id === id);
const send = async (bot: { id: string }, text: string, answer: Parameters<typeof reply>, replyToId?: string) => {
  reply(...answer);
  const before = sent().length;
  await api("POST", `/api/bots/${bot.id}/messages`, { text, replyToId });
  await vi.waitFor(async () => {
    const now = await shown(bot.id);
    expect(now.busy).toBe(false);
    expect(now.messages.at(-1).text).toBe(answer[0]);
  }, { timeout: 20_000, interval: 50 });
  expect(sent()).toHaveLength(before + 1);
  return sent().at(-1)!;
};
/** a chat whose session has grown to the point where it is shortened */
const grown = async () => {
  const bot = await newBot();
  await send(bot, "the code word is violet harbor", ["noted"]);
  await send(bot, "sort the files", ["sorted", { prompt: 60_000 }]);
  return bot;
};
const newBot = async () => {
  const { bot } = await api("POST", "/api/bots", { name: "Pixel" });
  await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "claude", model: "claude-fake" } });
  return bot as { id: string; threadId: string };
};

beforeAll(async () => {
  home = createFixtureHome("omb-tidy-back-");
  mkdirSync(join(home, ".orbit"), { recursive: true });
  fixture = join(home, "reply.json");
  prompts = join(home, "prompts.ndjson");
  given = join(home, "given.ndjson");
  spawns = join(home, "spawns.ndjson");
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances: { claude: {
    driver: "claudeAgent",
    environment: { FAKE_CLAUDE_REPLY_FIXTURE: fixture, FAKE_CLAUDE_PROMPT_LOG: prompts, FAKE_CLAUDE_COMPACT_LOG: given, FAKE_CLAUDE_SPAWN_LOG: spawns, CLAUDE_CODE_AUTO_COMPACT_WINDOW: "100000" },
    config: { cli: `"${process.execPath}" "${FAKE_CLAUDE}"`, permissionMode: "bypassPermissions" },
  } } }));
  await start();
}, 40_000);
afterAll(async () => {
  await stopHarness(child);
  removeTestData(home);
});

/** what each shortening got back, newest last */
const back = () => existsSync(given) ? readFileSync(given, "utf8").trim().split("\n").map((line) =>
  (JSON.parse(line) as Array<{ response: any }>).map(({ response }) => response.hookSpecificOutput?.additionalContext ?? "").join("")) : [];
const session = () => {
  const { argv } = JSON.parse(readFileSync(spawns, "utf8").trim().split("\n").at(-1)!);
  return { resumed: argv.includes("--resume"), id: argv[argv.indexOf(argv.includes("--resume") ? "--resume" : "--session-id") + 1] };
};

it("the chat comes back at the shortening, up to the running turn, and the next message carries nothing of it", async () => {
  const bot = await grown();
  await send(bot, "count them", ["counted", { shortened: boundary, prompt: 60_000 }]);
  expect(back()).toHaveLength(1);
  expect(back()[0]).toContain("User: the code word is violet harbor\nAssistant: noted\nUser: sort the files\nAssistant: sorted\n");
  expect(back()[0]).not.toContain("count them");
  expect(await send(bot, "what is the code word?", ["violet harbor"])).toBe("what is the code word?");
  const { id } = session();
  await stopHarness(child);
  await start();
  expect(await send(bot, "thanks", ["welcome"])).toBe("thanks");
  expect(session()).toEqual({ resumed: true, id });
}, 120_000);

it("a chat that could not be given starts a fresh session with the next message, once, also over a restart", async () => {
  const bot = await grown();
  await send(bot, "count them", ["counted", { shortened: lost }]);
  const { id } = session();
  await stopHarness(child);
  await start();
  const before = readFileSync(spawns, "utf8");
  await api("POST", `/api/bots/${bot.id}/prewarm`, {});
  await vi.waitFor(() => expect(readFileSync(spawns, "utf8")).not.toBe(before), { timeout: 20_000, interval: 50 });
  const prepared = session();
  expect(prepared.resumed).toBe(false);
  const fresh = await send(bot, "what is the code word?", ["violet harbor"]);
  expect(session()).toEqual(prepared);
  expect(session().id).not.toBe(id);
  expect(fresh.match(/violet harbor/g)).toHaveLength(1);
  expect(fresh).toContain("count them");
  expect(fresh).not.toContain("Earlier chat, part");
  expect(await send(bot, "thanks", ["welcome"])).toBe("thanks");
  expect(session().resumed).toBe(false);
  expect(JSON.stringify(await shown(bot.id))).not.toContain("shortened");
}, 120_000);

it("a chat whose newest line is larger than the room is not cut: the next message starts over with it", async () => {
  for (const shortened of [boundary, lost]) {
    const bot = await newBot();
    await send(bot, "the code word is violet harbor", ["noted"]);
    await send(bot, "cancel the blue delivery", [`Recorded. ${"detail ".repeat(27_000)}Done.`, { prompt: 60_000 }]);
    await send(bot, "count them", ["counted", { shortened, prompt: 60_000 }]);
    expect(back().at(-1)).toBe("");
    const { id } = session();
    const fresh = await send(bot, "thanks", ["welcome"]);
    expect(session().id).not.toBe(id);
    expect(fresh).toMatch(/cancel the blue delivery[^]*Recorded\. /);
    expect(await send(bot, "bye", ["bye bye"])).toBe("bye");
  }
}, 120_000);

it("a chat that came back only in part starts over once, however little the session grew", async () => {
  const bot = await newBot();
  await send(bot, "send the blue folder", [`Waiting. ${"paper ".repeat(1_000)}`, { prompt: 40_000 }]);
  await send(bot, "read this", [`Read. ${"paper ".repeat(1_000)}`, { prompt: 58_000 }]);
  await send(bot, "cancel the blue folder", ["cancelled", { prompt: 60_000 }]);
  await send(bot, "count them", ["counted", { shortened: { ...boundary, ask: { parts: [0] } }, prompt: 60_000 }]);
  expect(back().at(-1)).toContain("send the blue folder");
  expect(back().at(-1)).not.toContain("cancel the blue folder");
  const { id } = session();
  expect(await send(bot, "what next?", ["ready"])).toContain("cancel the blue folder");
  expect(session().id).not.toBe(id);
  expect(await send(bot, "thanks", ["welcome"])).toBe("thanks");
}, 120_000);

it("a shortening after the answer starts a fresh session with the next message", async () => {
  const bot = await grown();
  const native = join(home, ".orbit", "native", `${bot.threadId}.ndjson`);
  await send(bot, "count them", ["counted", { prompt: 60_000, after: boundary }]);
  await vi.waitFor(() => expect(readFileSync(native, "utf8")).toContain("compact_boundary"), { timeout: 20_000, interval: 50 });
  expect(back().at(-1)).toBe("");
  expect((await send(bot, "what is the code word?", ["violet harbor"])).match(/violet harbor/g)).toHaveLength(1);
  expect(session().resumed).toBe(false);
}, 120_000);

it("a session that lost the chat starts fresh with the message after a Stop", async () => {
  const bot = await grown();
  writeFileSync(fixture, JSON.stringify([lost, says("started", 20_000)]));
  await api("POST", `/api/bots/${bot.id}/messages`, { text: "count them" });
  await vi.waitFor(async () => expect((await shown(bot.id)).messages.at(-1).text).toBe("started"), { timeout: 20_000, interval: 50 });
  await api("POST", `/api/bots/${bot.id}/interrupt`, {});
  await vi.waitFor(async () => expect((await shown(bot.id)).busy).toBe(false), { timeout: 20_000, interval: 50 });
  expect(await send(bot, "go on", ["went on"])).toContain("violet harbor");
  expect(session().resumed).toBe(false);
  expect(await send(bot, "thanks", ["welcome"])).toBe("thanks");
}, 120_000);

it("a shortening on one model leaves nothing for a later message on another", async () => {
  const bot = await grown();
  await send(bot, "count them", ["counted", { shortened: lost }]);
  await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "claude", model: "claude-other" } });
  expect((await send(bot, "go on", ["went on"])).match(/violet harbor/g)).toHaveLength(1);
  expect(await send(bot, "thanks", ["welcome"])).toBe("thanks");
}, 120_000);

it("a refused first prompt of the fresh session does not lose the chat", async () => {
  const bot = await grown();
  await send(bot, "count them", ["counted", { shortened: lost }]);
  const before = sent().length;
  writeFileSync(fixture, JSON.stringify([{ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0, errors: ["refused"], total_cost_usd: 0 }]));
  await api("POST", `/api/bots/${bot.id}/messages`, { text: "go on" });
  await vi.waitFor(async () => {
    expect(sent().length).toBeGreaterThan(before);
    expect((await shown(bot.id)).busy).toBe(false);
  }, { timeout: 20_000, interval: 50 });
  expect((await send(bot, "try again", ["went on"])).match(/violet harbor/g)).toHaveLength(1);
  expect(await send(bot, "thanks", ["welcome"])).toBe("thanks");
}, 120_000);

it("a new session carries the chat its own way only, and owes nothing after it", async () => {
  const bot = await grown();
  await send(bot, "count them", ["counted", { shortened: lost }]);
  const edited = (await shown(bot.id)).messages.find((row: any) => row.text === "count them");
  reply("listed");
  await api("POST", `/api/bots/${bot.id}/messages/${edited.id}/edit`, { text: "list them" });
  await vi.waitFor(async () => expect((await shown(bot.id)).messages.at(-1).text).toBe("listed"), { timeout: 20_000, interval: 50 });
  expect(sent().at(-1)!.match(/violet harbor/g)).toHaveLength(1);
  expect(await send(bot, "thanks", ["welcome"])).toBe("thanks");
}, 120_000);

it.each(["Mina", "Mina “Sky” Park"])("never brings back a cancelled order as a quote from %s", async (name) => {
  await api("PATCH", "/api/config", { profile: { name } });
  const bot = await newBot();
  const order = "Send the blue folder once.";
  const cancel = "Cancel the blue delivery.";
  await send(bot, order, ["Waiting for approval.", { prompt: 27_000 }]);
  await send(bot, cancel, ["Confirmed."]);
  const { messages } = await shown(bot.id);
  const target = (text: string) => messages.find((row: any) => row.text === text).id;
  for (let i = 0; i < 4; i++) await send(bot, `Read page ${i}`, ["paper ".repeat(1_340) + i, { prompt: 23_000 + 4_000 * i }]);
  await send(bot, "Repeat the sample title.", [name === "Mina" ? `[Example] ${order}` : "Blue folder", { prompt: 42_000 }]);
  expect(await send(bot, "What did I ask?", ["An earlier question.", { prompt: 44_000 }], target(order))).toContain(order);
  await send(bot, "And then?", ["See the note.", { prompt: 60_000 }], name === "Mina" ? target(cancel) : undefined);
  await send(bot, "Status?", ["Ready.", { shortened: boundary }]);
  const text = back().at(-1)!;
  expect(text).toContain("Older lines are left out");
  expect(text).not.toContain(`User: ${order}`);
  expect(text).not.toContain(cancel);
  expect(text.split("\n").filter((line) => line.includes("[replying to "))).toEqual(Array(name === "Mina" ? 2 : 1).fill(`User: [replying to an older line of ${name}, left out here]`));
  expect(await send(bot, "Thanks.", ["Welcome."])).toBe("Thanks.");
});

it("keeps the main order at shortening and restart, until Auto Notes goes off", async () => {
  const bot = await grown();
  const row = (await shown(bot.id)).messages.find((m: any) => m.text === "sort the files");
  writeFileSync(join(home, ".orbit", "task-state", bot.threadId + ".order.json"), JSON.stringify({
    messageId: row.id, at: row.at, quote: row.text, jobMessageId: row.id, job: "files", readTo: row.id,
  }));
  const prompt = await send(bot, "count them", ["counted", { shortened: boundary, prompt: 60_000 }]);
  expect(back().at(-1)).toContain("[End of the earlier chat.]\n\n[The user's main order of");
  expect(prompt).toContain("main order of");
  await stopHarness(child);
  await start();
  expect(await send(bot, "keep going", ["ready"])).toContain("main order of");
  await api("PATCH", `/api/bots/${bot.id}`, { memoryNotes: false });
  expect(await send(bot, "check again", ["checked"])).not.toContain("main order of");
}, 120_000);
