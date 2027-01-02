import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { DATA_DIR, NATIVE_DIR } from "./config.ts";
import { mailboxGrant, mailboxSecretFor } from "./mailbox.ts";
import { closeMessageDb } from "./message-db.ts";
import { createPaneOwners } from "./pane-owners.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { boot, child, end, home, offered, prompts, root, seed, settled, turnLog } from "./testing/start-recovery.ts";

const step = (event: object) => ({ type: "stream_event", event });
const words = (text: string, id = "m1") => [
  step({ type: "message_start" }), step({ type: "content_block_start", content_block: { type: "text" } }), step({ type: "content_block_delta", delta: { type: "text_delta", text } }),
  { type: "assistant", message: { id, content: [{ type: "text", text }], usage: { input_tokens: 9, output_tokens: 1 } } },
  step({ type: "content_block_stop" }), step({ type: "message_delta", delta: { stop_reason: "end_turn" } }), step({ type: "message_stop" }),
];
const over = { type: "result", is_error: false, stop_reason: "end_turn", total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } };
const calls = (name: string, input: object) => [step({ type: "message_start" }), { type: "assistant", message: { id: "m2", content: [{ type: "tool_use", id: "t1", name, input }] } }];
const thinks = [step({ type: "message_start" }), step({ type: "content_block_start", content_block: { type: "thinking" } })];
const claudeReply = join(home, "claude-reply.json"), claudeHelper = join(home, "claude-helper.json");
const answers = (...lines: object[]) => writeFileSync(claudeReply, JSON.stringify([...lines, over]));
const handsOver = (wait: number) => writeFileSync(claudeHelper, JSON.stringify([{ wait }, ...words("HANDOFF", "h1"), { ...over, result: "HANDOFF" }]));
const sender = (app: Awaited<ReturnType<typeof boot>>, made: { id: string; threadId: string }, kind: string) => async (n: number, text: string) =>
  expect((await app.call("POST", `${kind}/${made.id}/messages`, { threadId: made.threadId, sendId: `send-lines-000${n}-${kind}`, text })).status).toBe(202);
function claudeChat(kind: "bots" | "groups") {
  const modelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
  const made = seed((store) => {
    const bot = store.createBot({ name: "Blue", modelSelection }, { seedMessages: false });
    if (kind === "bots") return { id: bot.id, bot: bot.id, threadId: bot.threadId };
    const other = store.createBot({ name: "Green", modelSelection }, { seedMessages: false });
    const group = store.createGroup("Colors", [bot.id, other.id], false, undefined, { completed: true, defaultResponder: { kind: "member", botId: bot.id } });
    return { id: group.id, bot: bot.id, threadId: group.threadId };
  });
  writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify({ instances: { claude: { driver: "claudeAgent", environment: { FAKE_CLAUDE_REPLY_FIXTURE: claudeReply, FAKE_CLAUDE_FORK_FIXTURE: claudeHelper, FAKE_CLAUDE_PROMPT_LOG: turnLog }, config: { cli: join(root, "server", "testing", "fake-claude-cli.ts"), permissionMode: "bypassPermissions" } } } }));
  return made;
}

it.each(["bots", "groups"] as const)("an answer on the screen in %s stays when Wink dies while Claude holds its end back", async (kind) => {
  const made = claudeChat(kind);
  answers(...words("Here is the list"), { wait: 5_000 });
  const first = await boot();
  expect((await first.call("POST", `${kind}/${made.id}/messages`, { threadId: made.threadId, sendId: `send-hold-0001-${kind}`, text: "Make a list" })).status).toBe(202);
  const said = async (app: typeof first) => (await app.find(made.id)).messages.find((row: any) => row.text === "Here is the list");
  await vi.waitFor(async () => expect(await said(first)).toBeDefined(), { timeout: 30_000, interval: 50 });
  // the turn is not over yet: a teammate still waits for it, and Activity shows it at work
  expect((await said(first)).turnEnd).toBeUndefined();
  await end.killed();

  const next = await boot();
  expect(await next.answers(made.id)).toBe(1);
  expect((await said(next)).turnEnd).toBe(kind === "groups" ? true : undefined);
  expect(offered(await next.record(made.id))).toBe(false);
  expect((await next.call("POST", `bots/${made.bot}/tasks/${made.threadId}/resume`, {})).status).toBe(409);
}, 240_000);

// a Stop hook runs before `result`, and can send the engine back to work
it.each((["bots", "groups"] as const).flatMap((kind) => ([
  ["a thought", 2, [...thinks, step({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Check it" } })]],
  ["an empty thought", 1, thinks],
  ["a hidden thought", 1, [{ type: "system", subtype: "thinking_tokens", estimated_tokens: 5 }]],
  ["a text", 1, [step({ type: "message_start" }), step({ type: "content_block_delta", delta: { type: "text_delta", text: "Wait" } })]],
  ["a tool", 1, calls("Bash", { command: "ls" })],
  ["ask_bot", 1, calls("mcp__agents__ask_bot", { bot_id: "green", message: "Eggs too?" })],
] as const).map(([what, at, more]) => [kind, what, at, more] as const)))("a question in %s is offered again when Wink dies after Claude goes on with %s", async (kind, what, at, more) => {
  const made = claudeChat(kind);
  answers(...words("Here is the list"), ...more, { wait: 20_000 });
  const first = await boot(`again:${at}`);
  expect((await first.call("POST", `${kind}/${made.id}/messages`, { threadId: made.threadId, sendId: `send-again-0001-${kind}-${what.replaceAll(" ", "-")}`, text: "Make a list" })).status).toBe(202);
  await waitForExit(child);

  answers(...words("Here is the right list", "m3"));
  const next = await boot();
  expect(await next.answers(made.id)).toBe(1);
  expect(offered(await next.record(made.id))).toBe(true);
  expect((await next.call("POST", `bots/${made.bot}/tasks/${made.threadId}/resume`, {})).status).toBe(202);
  await vi.waitFor(async () => expect(offered(await next.record(made.id))).toBe(false), { timeout: 30_000, interval: 100 });
  expect((await next.find(made.id)).messages.at(-1).text).toBe("Here is the right list");
}, 240_000);

// the second line is saved while the first one's answer is still on its way, so that answer stands below it
it.each([["bots", "And irises?", 3, 2], ["groups", "@Blue @Green Count the irises", 2, 3]] as const)("a second line in %s is offered again when Wink dies on it, whatever answer stands below it", async (kind, text, begun, replies) => {
  const made = claudeChat(kind);
  answers({ wait: 2_000 }, ...words("Seven roses"));
  handsOver(5_000);
  const first = await boot();
  const send = sender(first, made, kind);
  await send(1, "How many roses are there?");
  await vi.waitFor(() => expect(prompts().length).toBe(1), { timeout: 30_000, interval: 50 });
  answers(...thinks, { wait: 30_000 });
  await send(2, text);
  await vi.waitFor(async () => expect(await first.answers(made.id)).toBe(1), { timeout: 30_000, interval: 50 });
  const { messages } = await first.find(made.id);
  expect(messages.filter((row: any) => row.kind === "text").map((row: any) => row.text)).toEqual(["How many roses are there?", text, "Seven roses"]);
  await vi.waitFor(() => expect(prompts().length).toBe(begun), { timeout: 30_000, interval: 50 });
  await end.killed();

  answers(...words("Ten irises", "m3"));
  const next = await boot();
  const record = await next.record(made.id);
  expect([offered(record), record.instructionId]).toEqual([true, messages.find((row: any) => row.text === text).id]);
  expect((await next.call("POST", `bots/${record.botId ?? made.bot}/tasks/${made.threadId}/resume`, {})).status).toBe(202);
  await vi.waitFor(async () => expect(offered(await next.record(made.id))).toBe(false), { timeout: 30_000, interval: 100 });
  await settled(next, made.id);
  expect(await next.answers(made.id)).toBe(replies);
  expect((await next.find(made.id)).messages.at(-1).text).toBe("Ten irises");
}, 240_000);

it.each([["bots", "And irises?"], ["groups", "@Green Count the irises"]] as const)("an answer in %s that Claude has not called the last yet stands above a line sent now", async (kind, text) => {
  const made = claudeChat(kind);
  const reply = words("Nine tulips");
  answers(...reply.slice(0, 4), { wait: 4_000 }, ...reply.slice(4));
  // a line handed over before the first turn ends would join that turn
  handsOver(6_000);
  const log = join(NATIVE_DIR, `${made.threadId}.ndjson`);
  const app = await boot();
  const send = sender(app, made, kind);
  await send(1, "How many tulips are there?");
  await vi.waitFor(() => expect(existsSync(log) && readFileSync(log, "utf8").includes('"type":"assistant"')).toBe(true), { timeout: 30_000, interval: 50 });
  answers(...words("Ten irises", "m3"));
  await send(2, text);
  await vi.waitFor(async () => expect(await app.answers(made.id)).toBe(2), { timeout: 30_000, interval: 50 });
  await settled(app, made.id);
  expect((await app.find(made.id)).messages.filter((row: any) => row.kind === "text").map((row: any) => row.text)).toEqual(["How many tulips are there?", "Nine tulips", text, "Ten irises"]);
}, 240_000);

it("a turn stopped after its last words is offered again when Wink dies in the one that continues it", async () => {
  const { id, threadId } = claudeChat("bots");
  answers(...words("Here is the list"), { wait: 20_000 });
  const first = await boot();
  expect((await first.call("POST", `bots/${id}/messages`, { threadId, sendId: "send-stopped-0001", text: "Make a list" })).status).toBe(202);
  await vi.waitFor(async () => expect(await first.answers(id)).toBe(1), { timeout: 30_000, interval: 50 });
  expect((await first.call("POST", `bots/${id}/interrupt`, { threadId })).status).toBe(200);
  await settled(first, id);
  answers(...thinks, { wait: 20_000 });
  expect((await first.call("POST", `bots/${id}/tasks/${threadId}/resume`, {})).status).toBe(202);
  await vi.waitFor(async () => expect((await first.find(id)).busy).toBe(true), { timeout: 30_000, interval: 50 });
  await end.killed();

  expect(offered(await (await boot()).record(id))).toBe(true);
}, 240_000);

// a helper opened for an earlier question reports to the idle bot, which wakes for it by itself
const helper = (botId: string, threadId: string) => {
  const pane = randomUUID();
  createPaneOwners({ caller: () => ({ botId, threadId }), resolve: () => ({ instanceId: "claude", driverKind: "claude" }), room: (slot) => slot }).claim({ mode: "pane", botId, paneId: pane, caller: "host", opening: true });
  closeMessageDb();
  const authorization = `Bearer ${mailboxGrant(mailboxSecretFor(join(home, "user-data")), pane, botId, botId)}`;
  return async (app: Awaited<ReturnType<typeof boot>>, text: string) =>
    expect((await app.call("POST", "mailbox", { kind: "report", text }, { "x-orbit-pane": pane, "x-orbit-bot": botId, "x-orbit-teacher": botId, authorization })).status).toBe(200);
};

const alarms = join(DATA_DIR, "routines.json");
const alarm = (botId: string, sourceThreadId: string) => {
  const at = Date.now();
  writeFileSync(alarms, JSON.stringify({ version: 1, runs: [], routines: [{ id: "timer", name: "Wake", wake: true, prompt: "Count the irises", botId, runOn: "maus", sourceThreadId, durationMinutes: 30, enabled: true, schedule: { type: "once", at }, nextRunAt: at, createdAt: at - 1000, updatedAt: at - 1000 }] }));
};

it.each([
  ["bots", "closed", "a helper's report"], ["bots", "killed", "a helper's report"],
  ["groups", "closed", "a helper's report"], ["groups", "killed", "a helper's report"], ["groups", "killed", "an alarm"],
] as const)("a question in %s open since Wink was %s is still offered when Wink dies on the reply to %s", async (kind, how, waker) => {
  const { id, bot, threadId } = claudeChat(kind);
  const reports = helper(bot, threadId);
  answers(...thinks, { wait: 30_000 });
  const first = await boot();
  expect((await first.call("POST", `${kind}/${id}/messages`, { threadId, sendId: `send-report-0001-${kind}-${how}`, text: "How many roses are there?" })).status).toBe(202);
  await vi.waitFor(() => expect(prompts().length).toBe(1), { timeout: 30_000, interval: 50 });
  await end[how]();

  answers(...words("There are ten irises"), { wait: 20_000 });
  if (waker === "an alarm") alarm(bot, threadId);
  const woken = await boot();
  if (waker !== "an alarm") await reports(woken, "DONE ten irises");
  await vi.waitFor(async () => expect(await woken.answers(id)).toBe(1), { timeout: 60_000, interval: 50 });
  await end.killed();

  answers(...words("Seven roses", "m3"));
  const next = await boot();
  expect(offered(await next.record(id))).toBe(true);
  expect((await next.call("POST", `bots/${bot}/tasks/${threadId}/resume`, {})).status).toBe(202);
  await vi.waitFor(async () => expect(offered(await next.record(id))).toBe(false), { timeout: 30_000, interval: 100 });
  expect((await next.find(id)).messages.at(-1).text).toBe("Seven roses");
  rmSync(alarms, { force: true });
}, 240_000);
