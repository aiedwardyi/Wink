// What a turn does while its chat's whole load still runs finds its rows by key or waits for that load: a whole read stalls
// the server and makes the load quit. cold-turn-hook.ts unloads the chat at each send.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";

import { api, claim, dir, end, held, idle, letGo, newBot, report, tool, until, type Bot, type Turn } from "./testing/report-wake-host.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const gates = createFixtureHome("omb-cold-tools-");
afterAll(() => removeTestData(gates));
const log = join(gates, "log.jsonl");
Object.assign(process.env, { COLD_TURN_LOG: log, COLD_TURN_GATES: gates });
const entries = (): Array<Record<string, any>> => existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];

/** A picture in the bot's own folder, the one show_image reads. */
const made = ({ id }: Bot) => {
  const path = join(dir, "workspaces", id, "made.png");
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
  return path;
};
/** What each act does, and the request that then waits for the load. */
const ACTS: Record<string, [act: (turn: Turn, bot: Bot) => Promise<unknown>, asks?: RegExp]> = {
  "end the turn": [async (turn, { threadId }) => { letGo(turn); await until(() => expect(entries()).toContainEqual({ settled: threadId })); }],
  "record a file": [(turn, bot) => tool(turn, "update_task_state", { artifacts: [{ label: "made", ref: made(bot) }] }), /task-state/],
  "show a picture": [(turn, bot) => tool(turn, "show_image", { path: made(bot) })],
  "ask for a key": [(turn) => tool(turn, "request_credential", { credential_id: "geminiApiKey", reason: "needed" }), /credential/],
  "take a second line": [(_turn, { id }) => api(`bots/${id}/messages`, "POST", { text: "and this too" }), /messages$/],
  "get a helper's report": [async (turn, bot) => { await report(await claim(turn, undefined, bot), "DONE it works", bot); }, /mailbox/],
};

it.each(Object.entries(ACTS))("can %s while the chat loads", async (name, [act, asks]) => {
  const bot = await newBot(name);
  const key = name.replaceAll(/\W/g, "-");
  await api(`bots/${bot.id}/messages`, "POST", { text: "hello hold:" + key });
  const turn = await held(key);
  const from = entries().length;
  const land = () => writeFileSync(join(gates, bot.threadId), "");
  const done = act(turn, bot);
  if (asks) {
    await until(() => expect(entries().slice(from).filter(({ asked }) => asks.test(asked))).not.toEqual([]));
    land();
  }
  await done;
  land();
  await end(turn);
  expect(entries().filter((entry) => entry.wholeRead === bot.threadId)).toEqual([]);
  await until(() => expect(entries()).toContainEqual(expect.objectContaining({ landed: bot.threadId })));
  const rows: Array<{ id: string; parentId: string | null }> = (await api(`threads/${bot.threadId}/messages`)).messages;
  expect(rows.map(({ parentId }) => parentId)).toEqual([null, ...rows.slice(0, -1).map(({ id }) => id)]);
});

it("keeps a line that waits for the load before one sent once the turn has ended", async () => {
  const { id, threadId } = await newBot("order");
  const say = (text: string) => api(`bots/${id}/messages`, "POST", { text });
  await say("hello hold:order");
  const turn = await held("order");
  const from = entries().length;
  const arrived = (lines: number) => until(() => expect(entries().slice(from).filter(({ asked }) => /messages$/.test(asked))).toHaveLength(lines));
  const waits = say("and this too");
  await arrived(1);
  letGo(turn);
  await until(() => expect(entries()).toContainEqual({ settled: threadId }));
  const next = say("and this after");
  await arrived(2);
  writeFileSync(join(gates, threadId), "");
  await Promise.all([waits, next]);
  await idle();
  const rows: Array<{ role: string; text?: string }> = (await api(`threads/${threadId}/messages`)).messages;
  expect(rows.flatMap(({ role, text }) => role === "user" ? text : [])).toEqual(["hello hold:order", "and this too", "and this after"]);
});
