// A spoken request through the real server and a stand-in Claude: what the call hears about it.
import type { ChildProcess } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import type { JsonValue } from "./schema.ts";
import { signTicket } from "../shared/relay-protocol.ts";
import { loadOrCreateIdentity, writeTicket } from "./phone-relay/store.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { harnessFetch, spawnHarness, stopHarness } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const OWNER = createHash("sha256").update("placeholder").digest("hex");
const CALL = "c-0123456789ab";
const LEAD = "Let me look.";
const ANSWER = "Seventeen are open.";
let home = "";
let origin = "";
let child: ChildProcess | undefined;
let sse: SseRecorder;

const botSchema = z.looseObject({ id: z.string(), threadId: z.string(), busy: z.boolean().optional() });
const replySchema = z.looseObject({ bot: botSchema.optional(), bots: z.array(botSchema).optional(), queued: z.unknown().optional(), steered: z.boolean().optional() });
const api = async (method: string, path: string, body?: JsonValue, headers: Record<string, string> = {}) => {
  const res = await harnessFetch(origin + path, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: replySchema.parse(await res.json()) };
};
const text = (value: string) => ({ type: "assistant", message: { content: [{ type: "text", text: value }] } });
const reply = (...lines: object[]) => writeFileSync(join(home, "reply.json"), JSON.stringify(lines));
const done = (result: string, is_error = false) => ({ type: "result", subtype: "success", is_error, result, stop_reason: "end_turn", terminal_reason: "completed", total_cost_usd: 0 });
const answers = () => reply(
  text(LEAD), { type: "assistant", message: { content: [{ type: "tool_use", id: "tu-1", name: "Read", input: { file_path: "notes.txt" } }] } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-1", content: "ok" }] } }, text(ANSWER), done(ANSWER),
);

beforeAll(async () => {
  home = createFixtureHome("voice-outcome-");
  const dir = join(home, ".orbit");
  mkdirSync(join(dir, "team-report-drafts"), { recursive: true });
  const id = loadOrCreateIdentity(dir);
  const now = Math.floor(Date.now() / 1000);
  writeTicket(dir, signTicket({ label: id.label, pk: id.pk, iat: now, exp: now + 7200 }, generateKeyPairSync("ed25519").privateKey));
  writeFileSync(join(dir, "team-report-drafts", "membership.json"), JSON.stringify({ owner: OWNER }));
  writeFileSync(join(dir, "config.json"), JSON.stringify({
    imageGen: { key: "fixture" }, features: { memoryNotes: false }, phoneRelay: { base: "wink-check.invalid", enabled: true },
    instances: { claude: { driver: "claudeAgent", config: { cli: fileURLToPath(new URL("./testing/fake-claude-cli.ts", import.meta.url)) },
      environment: { FAKE_CLAUDE_REPLY_FIXTURE: join(home, "reply.json"), FAKE_CLAUDE_HOLD_DIR: home } },
      late: { driver: "claudeAgent", config: { cli: fileURLToPath(new URL("./testing/fake-claude-cli.ts", import.meta.url)) }, environment: { FAKE_CLAUDE_MODE: "late-steer" } } },
  }));
  const port = await freePortBlock([0, 1]);
  origin = "http://127.0.0.1:" + port;
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1), WINK_TEAM_OWNER: OWNER, WINK_STATS_URL: "http://127.0.0.1:1" };
  delete env.WINK_OPENAI_LIVE;
  child = spawnHarness(process.execPath, [fileURLToPath(new URL("./index.ts", import.meta.url))], { env, windowsHide: true });
  await vi.waitFor(async () => expect((await harnessFetch(origin + "/api/health")).ok).toBe(true), { timeout: 30_000, interval: 100 });
  sse = await openSse(origin + "/api/events");
}, 60_000);

afterAll(async () => {
  sse?.close();
  if (child?.connected) child.send("shutdown");
  await waitForExit(child);
  removeTestData(home);
});

let count = 0;
async function bot(instanceId = "claude") {
  const { data } = await api("POST", "/api/bots", { name: "Sample " + ++count });
  const made = data.bot ?? botSchema.parse(data);
  await api("PATCH", "/api/bots/" + made.id, { modelSelection: { instanceId, model: "claude-sonnet-5" } });
  return { id: made.id, threadId: made.threadId };
}
async function speak(to: { id: string; threadId: string }, words: string, how: { deliver?: "after" } = {}) {
  const sendId = "openai-" + crypto.randomUUID();
  const { status, data } = await api("POST", `/api/bots/${to.id}/messages`, { threadId: to.threadId, sendId, text: words, call: { id: CALL, order: true }, ...how });
  expect(status).toBe(202);
  return { sendId, queued: Boolean(data.queued), steered: data.steered === true };
}
const voiceFrames = (sendId: string) => sse.frames.filter(frame => frame.kind.startsWith("voice.") && frame.sendId === sendId);
const settled = (sendId: string) => sse.until(frame => frame.sendId === sendId && (frame.kind === "voice.answer" || (frame.kind === "voice.outcome" && frame.outcome !== "moving")), 20_000);
const idle = (id: string) => expect.poll(async () => (await api("GET", "/api/bots?messages=0")).data.bots?.find(b => b.id === id)?.busy ?? false, { timeout: 15_000 }).toBe(false);
const held = (name: string) => expect.poll(() => { try { return readFileSync(join(home, name + ".argv"), "utf8").length > 0; } catch { return false; } }, { timeout: 15_000 }).toBe(true);
const release = (name: string) => writeFileSync(join(home, name), "");
const outcomes = (sendId: string) => voiceFrames(sendId).map(frame => frame.kind === "voice.answer" ? "answer" : frame.outcome);

it("proves the final text of a Claude turn, not its lead-in, and tells nothing else", async () => {
  answers();
  const to = await bot();
  const { sendId } = await speak(to, "How many are open?");
  const frame = await settled(sendId);
  expect(frame).toMatchObject({ kind: "voice.answer", botId: to.id, threadId: to.threadId, callId: CALL, byTurn: true,
    answerHash: createHash("sha256").update(JSON.stringify([sendId, ANSWER])).digest("hex") });
  await idle(to.id);
  expect(outcomes(sendId)).toEqual(["answer"]);
  expect(JSON.stringify(frame)).not.toContain(ANSWER);
}, 60_000);

it("proves the answer although the call's own lines are saved while the bot works", async () => {
  answers();
  const to = await bot();
  const { sendId } = await speak(to, "Check hold:queue-lines");
  await held("queue-lines");
  const saved = await api("POST", `/api/bots/${to.id}/call/lines`, { threadId: to.threadId, callId: CALL, recordOnly: true,
    lines: [{ who: "user", text: "How many are open?", at: Date.now() - 2_000 }, { who: "voice", text: "On it.", at: Date.now() - 1_000 }] });
  expect(saved.status).toBe(200);
  release("queue-lines");
  await settled(sendId);
  await idle(to.id);
  expect(outcomes(sendId)).toEqual(["answer"]);
}, 60_000);

it("reads out the first text begun after a request joined, never the one the bot was writing", async () => {
  const to = await bot("late");
  await api("POST", `/api/bots/${to.id}/messages`, { threadId: to.threadId, text: "Check everything" });
  // The bot is in the middle of a text by now.
  await sse.until(frame => JSON.stringify(frame).includes(to.threadId) && JSON.stringify(frame).includes('"reply"'), 20_000);
  const { sendId, steered } = await speak(to, "How is it going?");
  expect(steered).toBe(true);
  const frame = await settled(sendId);
  await idle(to.id);
  const texts = sse.frames.filter(shown => shown.kind === "message" && shown.threadId === to.threadId && shown.message.role === "bot" && shown.message.kind === "text").map(shown => shown.message);
  expect(texts.map(({ text }) => text)).toEqual(["hello from fake claude", "reply to: Check everything", "hello from fake claude", expect.stringContaining("How is it going?")]);
  expect(frame).toMatchObject({ kind: "voice.answer", joined: true, answerIds: [texts[3].id] });
  expect(outcomes(sendId)).toEqual(["answer"]);
}, 60_000);

it("answers a request that waited behind another one", async () => {
  answers();
  const to = await bot();
  const first = await speak(to, "Check hold:queue-a");
  await held("queue-a");
  const second = await speak(to, "How many are open?", { deliver: "after" });
  expect(second.queued).toBe(true);
  expect(outcomes(second.sendId)).toEqual([]);
  release("queue-a");
  await settled(first.sendId);
  await settled(second.sendId);
  await idle(to.id);
  expect([outcomes(first.sendId), outcomes(second.sendId)]).toEqual([["answer"], ["answer"]]);
}, 60_000);

it("says a failed turn did not work, without the error", async () => {
  reply(text("Something private broke."), done("Something private broke.", true));
  const to = await bot();
  const { sendId } = await speak(to, "Do the thing");
  const frame = await settled(sendId);
  await idle(to.id);
  expect(outcomes(sendId)).toEqual(["failed"]);
  expect(JSON.stringify(frame)).not.toContain("private");
}, 60_000);

it("says a used-up plan is a limit", async () => {
  const resetsAt = Math.ceil(Date.now() / 1000) + 3600;
  const line = "You've hit your limit. Send Continue after it resets.";
  reply({ type: "rate_limit_event", rate_limit_info: { status: "rejected", unifiedWindows: { five_hour: { utilization: 1, resetsAt } } } },
    { type: "assistant", error: "rate_limit", message: { content: [{ type: "text", text: line }] } }, { type: "result", is_error: true, errors: [line], total_cost_usd: 0 });
  const to = await bot();
  const { sendId } = await speak(to, "Do the thing");
  await settled(sendId);
  await idle(to.id);
  expect(outcomes(sendId).filter(outcome => outcome !== "moving")).toEqual(["limit"]);
}, 60_000);

it("says a stopped turn was stopped", async () => {
  answers();
  const to = await bot();
  const { sendId } = await speak(to, "Check hold:stop-a");
  await held("stop-a");
  expect((await api("POST", `/api/bots/${to.id}/interrupt`)).status).toBe(200);
  await settled(sendId);
  await idle(to.id);
  expect(outcomes(sendId)).toEqual(["stopped"]);
}, 60_000);

it("says a question is on the screen instead of reading the text before it", async () => {
  answers();
  const to = await bot();
  const { sendId } = await speak(to, "Check hold:ask-a");
  await held("ask-a");
  const { argv } = JSON.parse(readFileSync(join(home, "ask-a.argv"), "utf8"));
  const { mcpServers } = JSON.parse(readFileSync(argv[argv.indexOf("--mcp-config") + 1], "utf8"));
  const caller = mcpServers.agents.env;
  expect(caller).toMatchObject({ OMB_BOT_ID: to.id, OMB_THREAD_ID: to.threadId });
  expect((await api("POST", "/api/internal/ask-user", { fromBotId: to.id, fromThreadId: to.threadId, question: "Private question?", choices: ["A", "B"] },
    { authorization: "Bearer " + caller.OMB_COMMS_TOKEN })).status).toBe(202);
  release("ask-a");
  const frame = await settled(sendId);
  await idle(to.id);
  expect(outcomes(sendId).filter(outcome => outcome !== "moving")).toEqual(["question"]);
  expect(JSON.stringify(frame)).not.toContain("Private");
}, 60_000);

it("keeps one outcome when a typed message joins the turn", async () => {
  answers();
  const to = await bot();
  const { sendId } = await speak(to, "Check hold:join-a");
  await held("join-a");
  await api("POST", `/api/bots/${to.id}/messages`, { threadId: to.threadId, text: "also this" });
  release("join-a");
  await settled(sendId);
  await idle(to.id);
  expect(outcomes(sendId)).toEqual(["chat"]);
}, 60_000);

it("gives a window that lost its connection the outcomes it missed", async () => {
  answers();
  const to = await bot();
  const { sendId } = await speak(to, "How many are open?");
  await settled(sendId);
  const back = await openSse(origin + "/api/events");
  expect(await back.until(frame => frame.sendId === sendId, 5_000)).toMatchObject({ kind: "voice.answer" });
  back.close();
}, 60_000);

it("counts a request that waited as spoken, like one that started at once", async () => {
  answers();
  const stats = (enabled: boolean) => api("PUT", "/api/analytics", { enabled });
  await stats(true);
  await expect.poll(() => existsSync(join(home, ".orbit", "stats-active")), { timeout: 20_000 }).toBe(true);
  // turned on while it runs, it can write its rows at a quit within the first minute
  for (const on of [false, true]) await stats(on);
  const to = await bot();
  const first = await speak(to, "Check hold:count-a");
  await held("count-a");
  const second = await speak(to, "How many are open?", { deliver: "after" });
  expect(second.queued).toBe(true);
  release("count-a");
  await settled(first.sendId);
  await settled(second.sendId);
  await idle(to.id);
  await stopHarness(child);
  const turns = readFileSync(join(home, ".orbit", "stats-queue.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(row => row.e === "turn");
  expect(turns.map(row => row.c)).toEqual(["voice", "voice"]);
}, 90_000);
