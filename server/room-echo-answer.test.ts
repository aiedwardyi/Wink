// What a bot's own chat with its person knows of the answer the bot gave in a group.
import { writeFileSync } from "node:fs";
import { expect, it, vi } from "vitest";

import { boot, listed, prompts, seed, settled } from "./testing/start-recovery.ts";

const NOTES = [
  "I am going to look at the shop's three supplier lists first, because the order you mean could be on any of them, and I want to see which one was changed last before I compare the prices.",
  "The first list is from March and names 41 articles. The green paint is on it, but without a price, so this list alone does not settle the question. I am opening the second one now.",
  "The second list is newer and has a price for the paint, but for the small can only. I note the price per litre so that I can compare it with the big can when I find that one as well.",
  "The third list came by mail and is a picture, so I am reading the numbers out of it. Two rows are hard to read and I am checking them against the sums at the bottom of the page.",
  "The sums fit now. The big can is on the third list, and its price per litre is lower than that of the small can. I still have to add what each supplier takes for the delivery.",
  "Supplier one takes a flat fee, supplier two takes nothing above fifty euros, and supplier three asks for the weight. I am working out the weight of twelve cans to fill that gap.",
  "Twelve cans weigh 74 kilos with the pallet. That puts the delivery of supplier three into the second price band, so I am adding that band to the table and sorting it once more.",
  "The table is complete. I am now checking whether the paint is in stock at each of the three, since a good price is no help when the cans arrive only after the painters are gone.",
  "Supplier two shows no stock before the middle of next month. The other two can deliver this week. I am looking at the discount rules, because one of them changes from ten cans on.",
  "The discount applies to supplier three from ten cans on, and it changes the order of the table. I am going over the whole sum a last time with the discount before I write it down.",
  "The sum is right both ways, by can and by litre. I am also checking that the colour number on the third list is the same as in your last order, so that nobody gets the wrong green.",
  "The colour number is the same. Everything is checked now and I am writing the answer.",
];
const ANSWER = "Order twelve big cans from Nordlack: 412 euros with delivery, here on Thursday.";

it("a bot's own chat is told the answer it gave in a group", async () => {
  const made = seed((store) => {
    const bot = store.createBot({ name: "Blue" }, { seedMessages: false });
    const other = store.createBot({ name: "Green" }, { seedMessages: false });
    const group = store.createGroup("Shop", [bot.id, other.id], false, undefined, { completed: true, defaultResponder: { kind: "member", botId: bot.id } });
    return { bot: bot.id, home: bot.threadId, group: group.id, room: group.threadId };
  }, { FAKE_CODEX_MESSAGES: JSON.stringify([...NOTES.map((text) => ({ text, phase: "commentary" })), { text: ANSWER, phase: "final_answer" }]) });
  for (const name of ["codex", "slower"]) writeFileSync(listed(name), "");
  const app = await boot();

  expect((await app.call("POST", `groups/${made.group}/messages`, { threadId: made.room, sendId: "send-shown-0001-group", text: "Where do we order the green paint?" })).status).toBe(202);
  await vi.waitFor(async () => expect((await app.find(made.group)).messages.some((row: any) => row.text === ANSWER)).toBe(true), { timeout: 60_000, interval: 100 });
  await settled(app, made.group);
  expect(prompts().length).toBe(1);

  expect((await app.call("POST", `bots/${made.bot}/messages`, { threadId: made.home, sendId: "send-shown-0002-home", text: "What did you tell the group?" })).status).toBe(202);
  await vi.waitFor(() => expect(prompts().length).toBe(2), { timeout: 60_000, interval: 100 });
  const told = prompts().at(-1)!;
  expect(told).toContain("You answered:");
  expect(told.slice(told.indexOf("You answered:"))).toContain(ANSWER);
  await settled(app, made.bot);
}, 240_000);
