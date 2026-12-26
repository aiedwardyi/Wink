// A bot's open question in one chat, or one version of it, settled in another, on the real server with fake engines.
import { expect, it } from "vitest";
import { api, end, held, hostSays, idle, newBot, newGroup, promptOf, prompts, teammate, tool, until } from "./testing/report-wake-host.ts";

const cardIn = async (threadId: string, question: string) =>
  (await api(`threads/${threadId}/messages`)).messages.find((row: any) => row.card?.subtitle === question)?.card;

it("shows the 1:1 a group's open question and closes it from there", async () => {
  const ada = await newBot("Ada");
  const group = await newGroup("Opening day", false, [ada]);
  await hostSays(group, "@Ada plan the doors hold:doors");
  const asking = await held("doors");
  await tool(asking, "ask_user", { question: "Which door opens first?" });
  await end(asking);
  expect(await cardIn(group.threadId, "Which door opens first?")).toMatchObject({ staysOpen: true });
  await api(`bots/${ada.id}/messages`, "POST", { text: "The doors are settled, garden first hold:settled" });
  const settling = await held("settled");
  expect(promptOf(settling)).toContain('"Which door opens first?" (group Opening day)');
  expect(await tool(settling, "ask_user", { question: "Which door opens first?", close: true, answer: "garden first" })).toBe("Closed as answered in chat.");
  await end(settling);
  expect(await cardIn(group.threadId, "Which door opens first?")).toMatchObject({ answered: "Answered in chat" });
}, 120_000);

it("never names a 1:1 question in a group, and lets only the owner's turn close it", async () => {
  const ben = await newBot("Ben");
  const group = await newGroup("Crew", true, [ben]);
  await api(`bots/${ben.id}/messages`, "POST", { text: "Look at the pay hold:pay" });
  const asking = await held("pay");
  await tool(asking, "ask_user", { question: "Raise the pay in May?" });
  await end(asking);
  const close = { question: "Raise the pay in May?", close: true, answer: "leave it" };

  await teammate(group)("@Ben anything open? leave it hold:petra");
  const theirs = await held("petra");
  expect(promptOf(theirs)).not.toContain("Raise the pay");
  expect(await tool(theirs, "ask_user", close)).toBe("No matching open question.");
  await end(theirs);
  expect(await cardIn(ben.threadId, close.question)).not.toHaveProperty("answered");

  await hostSays(group, "@Ben leave it hold:host");
  const own = await held("host");
  expect(promptOf(own)).not.toContain("Raise the pay");
  expect(await tool(own, "ask_user", close)).toBe("Closed as answered in chat.");
  await end(own);
  expect(await cardIn(ben.threadId, close.question)).toMatchObject({ answered: "Answered in chat" });
}, 120_000);

it("tells the bot which question a tap answers when the chat shows another version by then", async () => {
  const cam = await newBot("Cam");
  const chat = `bots/${cam.id}/messages`;
  const newest = async (match: (row: any) => boolean) => (await api(`threads/${cam.threadId}/messages`)).messages.findLast(match);
  const edit = async (row: { id: string }, text: string) => api(`${chat}/${row.id}/edit`, "POST", { text });
  const asks = async (name: string, question: string) => {
    const turn = await held(name);
    await tool(turn, "ask_user", { question, choices: ["Yes", "No"] });
    await end(turn);
  };
  const reads = async (words: RegExp) => {
    await until(() => expect(prompts().at(-1)).toMatch(words));
    await idle();
  };

  await api(chat, "POST", { text: "Plan the day hold:lunch" });
  await asks("lunch", "Book lunch?");
  const lunch = await newest((row) => row.card?.subtitle === "Book lunch?");
  await edit(await newest((row) => row.role === "user"), "Plan the evening hold:dinner");
  await asks("dinner", "Book dinner?");

  await api(chat, "POST", { text: "Yes", cardId: lunch.id, answered: "Yes" });
  await reads(/Re: “Book lunch\?”\nYes/);
  await edit(await newest((row) => row.answersCard === lunch.id), "No");
  await reads(/Re: “Book lunch\?”\nNo/);
  await api(chat, "POST", { text: "What did I say?" });
  await reads(/What did I say\?/);
  await edit(await newest((row) => row.role === "user"), "What was my answer?");
  await reads(/Re: “Book lunch\?”\nNo[\s\S]*What was my answer\?/);
}, 120_000);
