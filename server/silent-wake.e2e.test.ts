import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { loadProfileSyncSettings, saveProfileSyncSettings } from "./profile-sync.ts";
import { boot, end, home, listed, prompts, seed, settled } from "./testing/start-recovery.ts";

const NOTE = "Pane 3 finished: DONE the login button is fixed";
const REPORT = "Sam reports: the price page is ready";
const NEW = "[Now reply to the user's latest message:]";
const turn = { threadId: "codex-thread-1", turnId: "native-turn-1" };
const quiet = { id: "q1", type: "mcpToolCall", server: "agents", tool: "no_reply_needed", arguments: {} };
const calls = [
  { method: "item/started", params: { ...turn, item: { ...quiet, status: "inProgress" } } },
  { method: "item/completed", params: { ...turn, item: { ...quiet, status: "completed", result: { content: [{ type: "text", text: "ok" }] } } } },
];
/** How often the bot was woken, and how often each note came as new. */
const told = () => {
  const fresh = prompts().map((text) => text.slice(Math.max(0, text.indexOf(NEW))));
  return [fresh.length, ...[NOTE, REPORT].map((note) => fresh.filter((text) => text.includes(note)).length)];
};
/** A note still owed comes as new with the next typed line, if no wake brought it before. */
async function say(app: Awaited<ReturnType<typeof boot>>, id: string, text: string) {
  await settled(app, id);
  await app.call("POST", `bots/${id}/messages`, { text });
  await vi.waitFor(() => expect(prompts().some((prompt) => prompt.includes(text))).toBe(true), { timeout: 60_000, interval: 100 });
  await settled(app, id);
}

it.each([["after no_reply_needed", calls], ["without a word", []]] as const)("a Codex bot that ends a helper's report %s is told it once, also after a restart", async (_, frames) => {
  const tools = join(home, "frames.json").replaceAll("\\", "/");
  const made = seed((store) => {
    const { deviceId: origin } = saveProfileSyncSettings(DATA_DIR, loadProfileSyncSettings(DATA_DIR));
    const bot = store.createBot({ name: "Blue" }, { seedMessages: false });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Fix the login button with a helper" });
    const said = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "A helper is on it." });
    store.markPaneNotesDelivered(bot.id, bot.threadId, said.id);
    store.appendMessage(bot.threadId, { role: "bot", kind: "note", text: REPORT, origin, quiet: true, reportIds: ["r1"] });
    store.appendMessage(bot.threadId, { role: "bot", kind: "note", text: NOTE, origin });
    return { id: bot.id, threadId: bot.threadId };
  }, { FAKE_CODEX_MESSAGES: "[]", FAKE_CODEX_TOOL_FIXTURE: tools });
  writeFileSync(tools, JSON.stringify(frames));
  const start = async () => {
    const app = await boot();
    for (const engine of ["codex", "slower"]) writeFileSync(listed(engine), "");
    return app;
  };

  const first = await start();
  await vi.waitFor(() => expect(told()[0]).toBeGreaterThanOrEqual(2), { timeout: 60_000, interval: 100 });
  await say(first, made.id, "Anything else?");
  expect(told()).toEqual([3, 1, 1]);
  await end.closed();
  await say(await start(), made.id, "And after the restart?");
  expect(told()).toEqual([4, 1, 1]);
}, 240_000);

it("an alarm that ends without a word has told a Codex bot the helper's report it carried", async () => {
  const tools = join(home, "frames.json").replaceAll("\\", "/");
  const made = seed((store) => {
    const { deviceId: origin } = saveProfileSyncSettings(DATA_DIR, loadProfileSyncSettings(DATA_DIR));
    const bot = store.createBot({ name: "Blue" }, { seedMessages: false });
    store.appendMessage(bot.threadId, { role: "bot", kind: "note", text: NOTE, origin });
    return { id: bot.id, threadId: bot.threadId };
  }, { FAKE_CODEX_MESSAGES: "[]", FAKE_CODEX_TOOL_FIXTURE: tools });
  writeFileSync(tools, "[]");
  const now = Date.now();
  writeFileSync(join(DATA_DIR, "routines.json"), JSON.stringify({ version: 1, runs: [], routines: [{
    id: "alarm-1", name: "Wake", prompt: "Look for a parcel", botId: made.id, runOn: "maus", enabled: true, schedule: { type: "once", at: now },
    durationMinutes: 30, sourceThreadId: made.threadId, wake: true, nextRunAt: now, createdAt: now, updatedAt: now,
  }] }));
  const app = await boot();
  for (const engine of ["codex", "slower"]) writeFileSync(listed(engine), "");
  await vi.waitFor(() => expect(prompts().some((text) => text.includes("Look for a parcel"))).toBe(true), { timeout: 60_000, interval: 100 });
  await say(app, made.id, "Anything else?");
  expect(told()).toEqual([2, 1, 0]);
}, 240_000);

it("a Codex bot that did what a person asked without a word is not told of an unfinished request", async () => {
  const tools = join(home, "frames.json").replaceAll("\\", "/");
  const made = seed((store) => {
    const bot = store.createBot({ name: "Blue" }, { seedMessages: false });
    return { id: bot.id, threadId: bot.threadId };
  }, { FAKE_CODEX_MESSAGES: "[]", FAKE_CODEX_TOOL_FIXTURE: tools });
  const app = await boot();
  for (const engine of ["codex", "slower"]) writeFileSync(listed(engine), "");
  const ends = (item?: object) => writeFileSync(tools, JSON.stringify(item ? [
    { method: "item/started", params: { ...turn, item: { ...item, status: "inProgress" } } },
    { method: "item/completed", params: { ...turn, item: { ...item, status: "completed", exitCode: 0, aggregatedOutput: "ok", result: { content: [{ type: "text", text: "ok" }] } } } },
  ] : []));
  const left = () => /previous turn was interrupted|Unfinished request/.test(prompts().at(-1)!);

  ends({ id: "c1", type: "commandExecution", command: "node make-alarm.mjs", cwd: "C:/", commandActions: [] });
  await say(app, made.id, "Set an alarm for five");
  ends({ id: "a1", type: "mcpToolCall", server: "agents", tool: "ask_user", arguments: { question: "Blue or green?" } });
  await say(app, made.id, "Help me pick a colour");
  expect(left()).toBe(false);
  ends();
  await say(app, made.id, "Blue");
  expect(left()).toBe(false);
  // nothing done and nothing said: that line is still owed
  await say(app, made.id, "Are you there?");
  expect(left()).toBe(true);
}, 240_000);
