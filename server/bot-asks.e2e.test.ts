// Bots that ask each other from a 1:1 chat, on the real server with fake engines.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, expect, it } from "vitest";
import { answers, api, end, held, home, idle, lead, letGo, mate, prompts, side, tool, until, type Bot, type Turn } from "./testing/report-wake-host.ts";

beforeAll(async () => {
  answers("Done.");
  await api(`bots/${mate.id}`, "PATCH", { modelSelection: { instanceId: "scripted", model: "claude-fake" } });
});

const tools = new Map<string, Turn>();
/** That bot's turn, held. An engine that stays open keeps the tools of its first turn. */
const working = async (bot: Bot, name: string): Promise<Turn> => {
  const record = join(home, "holds", name + ".argv");
  await until(() => expect(existsSync(record), "not held yet: " + name).toBe(true));
  const { argv } = JSON.parse(readFileSync(record, "utf8"));
  if (existsSync(argv[argv.indexOf("--mcp-config") + 1])) tools.set(bot.id, await held(name));
  return { ...tools.get(bot.id)!, name };
};
const says = (bot: Bot, text: string) => api(`bots/${bot.id}/messages`, "POST", { text });
const stop = (bot: Bot) => api(`bots/${bot.id}/interrupt`, "POST");
/** What the bot's own messaging tool sends from this turn. */
const send = (turn: Turn, route: "ask-bot" | "delegate-bot", message: string) =>
  api(`internal/${route}`, "POST", { toBotId: mate.id, message }, { authorization: `Bearer ${turn.env.OMB_COMMS_TOKEN}` });
const got = (text: string) => prompts().filter((prompt) => prompt.includes(text)).length;
const lines = async (bot: Bot) => (await api(`threads/${bot.threadId}/messages`)).messages.filter((row: any) => /^Bot messaging|limit|budget/i.test(row.tool?.name ?? ""));

it("goes on for 60 asks after one message", async () => {
  await says(lead, "work it out hold:asks");
  const turn = await working(lead, "asks");
  for (let index = 1; index < 60; index++) expect(await send(turn, "ask-bot", `question ${index}.`)).toMatchObject({ text: "Done.", replied: true });
  expect(await tool(turn, "ask_bot", { bot_id: mate.id, message: "question 60." })).toContain("Done.");
  await end(turn);
  for (let index = 1; index <= 60; index++) expect(got(`question ${index}.`), String(index)).toBe(1);
  expect(await lines(lead)).toEqual([]);
}, 180_000);

it("goes on for 60 turns of hand-offs and the replies that wake the bot that asked, after one message", async () => {
  await says(lead, "hand it over hold:round-0");
  for (let round = 0; round < 10; round++) {
    const turn = await working(lead, `round-${round}`);
    for (let index = 0; index < 5; index++) expect(await send(turn, "delegate-bot", `job ${round}-${index}.`)).toMatchObject({ queued: true });
    // each reply opens the next round
    answers(`Done. hold:round-${round + 1}`);
    letGo(turn);
  }
  await end(await working(lead, "round-10"));
  for (let round = 0; round < 10; round++) for (let index = 0; index < 5; index++) expect(got(`job ${round}-${index}.`), `${round}-${index}`).toBe(1);
  expect(await lines(lead)).toEqual([]);
}, 240_000);

it.each([
  ["the bot that asked", "ask-bot", () => lead],
  ["the bot that was asked", "delegate-bot", () => mate],
] as const)("ends on one Stop in the chat of %s while it works", async (_who, route, stopped) => {
  await says(lead, `start hold:${route}-lead`);
  const asking = await working(lead, `${route}-lead`);
  answers(`Done. hold:${route}-again`);
  const sent = send(asking, route, `long job hold:${route}-mate`).catch(() => undefined);
  if (route === "delegate-bot") { await sent; letGo(asking); }
  const job = await working(mate, `${route}-mate`);
  await stop(stopped());
  letGo(job);
  await sent;
  await idle();
  // a reply that comes later than any of the stopped chain wakes its own bot, so theirs would have been here
  answers(`Done. hold:${route}-side-again`);
  await says(side, `start hold:${route}-side`);
  const beside = await working(side, `${route}-side`);
  await send(beside, "delegate-bot", "short job.");
  letGo(beside);
  await end(await working(side, `${route}-side-again`));
  expect(existsSync(join(home, "holds", `${route}-again.argv`))).toBe(false);
  answers("Done.");
  await says(lead, `go on hold:${route}-person`);
  await end(await working(lead, `${route}-person`));
}, 120_000);
