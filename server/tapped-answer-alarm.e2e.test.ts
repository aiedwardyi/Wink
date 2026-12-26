// What a bot changes about an alarm after an answer: done at once, or waiting for Confirm, on the real server with fake engines.
import { expect, it } from "vitest";
import { api, end, held, hostSays, newBot, newGroup, prompts, tool, until, type Turn } from "./testing/report-wake-host.ts";

process.env.WINK_ROUTINES_AT_ONCE = "1";

const ACTIONS = ["create", "update", "pause", "resume", "run_now", "delete"];
const AT_ONCE = ACTIONS.filter((action) => action !== "delete");

/** Which of the six things a bot can propose about an alarm are done without Confirm in this turn. */
async function doneAtOnce(turn: Turn, bot: { id: string }, threadId: string) {
  const done: string[] = [];
  for (const action of ACTIONS) {
    const routine = action === "create" ? undefined : (await api("routines", "POST", {
      name: `${turn.name} ${action}`, prompt: "Look.", botId: bot.id, runOn: "maus", enabled: action !== "resume", schedule: { type: "daily", time: "09:00", weekdays: [1] },
    })).routine;
    const proposed = await api("internal/routine-requests", "POST", {
      fromBotId: bot.id, fromThreadId: threadId, action,
      ...(routine ? { routineId: routine.id, ...(action === "update" && { changes: { name: "Morning" } }) }
        : { routine: { name: turn.name, instructions: "Look.", schedule: { type: "weekly", time: "09:00", weekdays: ["monday"] }, runOn: "maus" } }),
    }, { authorization: `Bearer ${turn.env.OMB_COMMS_TOKEN}` });
    if (proposed.applied) done.push(action);
  }
  await end(turn);
  return done;
}

/** The next turn of a 1:1: its engine, and so its grant, is the one of the turn before. */
const next = async (turn: Turn, name: string): Promise<Turn> => {
  await until(() => expect(prompts().at(-1)).toContain(`hold:${name}`));
  return { ...turn, name };
};

const ROADS: Array<[string, string, string, (options: string[]) => object, string[]]> = [
  ["a tapped time", "When should it ring?", "09:00", ([answered]) => ({ answered }), []],
  ["a tapped time in Korean", "몇 시에 울릴까요?", "오전 9시", ([answered]) => ({ answered }), []],
  ["a tapped time from a page that sends no choice apart", "When should it ring?", "09:00", () => ({}), []],
  ["an own answer", "When should it ring?", "", () => ({}), AT_ONCE],
  ["an own answer in Korean", "몇 시에 울릴까요?", "", () => ({}), AT_ONCE],
];

it.each(ROADS)("1:1: %s", async (road, question, option, answer, done) => {
  const bot = await newBot("Ada");
  const id = `one-${ROADS.findIndex(([name]) => name === road)}`;
  await api(`bots/${bot.id}/messages`, "POST", { text: `Set an alarm hold:${id}-ask` });
  const asking = await held(`${id}-ask`);
  const options = [`${option || "09:00"} hold:${id}-tap`, "10:00"];
  await tool(asking, "ask_user", { question, choices: options });
  await end(asking);
  const card = (await api(`threads/${bot.threadId}/messages`)).messages.find((row: any) => row.card?.askUser);
  await api(`bots/${bot.id}/messages`, "POST", { text: option ? options[0] : `${question.startsWith("몇") ? "아홉 시 반" : "half past nine"} hold:${id}-tap`, cardId: card.id, ...answer(options) });
  expect(await doneAtOnce(await next(asking, `${id}-tap`), bot, bot.threadId)).toEqual(done);
}, 120_000);

it.each([["a tapped time", false], ["an own answer", true]])("group: %s", async (_road, own) => {
  const bot = await newBot("Ben");
  const group = await newGroup("Alarms", false, [bot]);
  const id = own ? "group-own" : "group-tap";
  await hostSays(group, `@Ben set an alarm hold:${id}-ask`);
  const asking = await held(`${id}-ask`);
  const option = `09:00 hold:${id}-tap`;
  await tool(asking, "ask_user", { question: "When should it ring?", choices: [option, "10:00"] });
  await end(asking);
  const card = (await api(`threads/${group.threadId}/messages`)).messages.find((row: any) => row.card?.askUser);
  await api(`groups/${group.id}/messages`, "POST", own ? { text: `half past nine hold:${id}-tap`, questionId: card.id } : { text: option, cardId: card.id, answered: option });
  expect(await doneAtOnce(await held(`${id}-tap`), bot, group.threadId)).toEqual(own ? AT_ONCE : []);
}, 120_000);

it("a typed line is still the person's own", async () => {
  const bot = await newBot("Cam");
  await api(`bots/${bot.id}/messages`, "POST", { text: "Wake me at nine hold:typed" });
  expect(await doneAtOnce(await held("typed"), bot, bot.threadId)).toEqual(AT_ONCE);
}, 120_000);
