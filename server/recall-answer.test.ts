// What a bot finds when it looks up an earlier question in its own chats.
import { writeFileSync } from "node:fs";
import { expect, it, vi } from "vitest";

import { searchOwnerChats } from "./one-mind.ts";
import { Store } from "./store.ts";
import { boot, end, listed, on, seed, settled } from "./testing/start-recovery.ts";

const NOTES = [
  "I am going to look at the shop's three supplier lists first, because the order you mean could be on any of them.",
  "The first list has no price for the paint, so I am opening the second and the third one now.",
];
const ANSWER = "Order twelve big cans from Nordlack: 412 euros, here on Thursday.";

it("a bot that looks up an earlier question finds the answer it gave", async () => {
  const made = seed((store) => {
    const bot = store.createBot({ name: "Blue" }, { seedMessages: false });
    return { bot: bot.id, home: bot.threadId };
  }, { FAKE_CODEX_MESSAGES: JSON.stringify([...NOTES.map((text) => ({ text, phase: "commentary" })), { text: ANSWER, phase: "final_answer" }]) });
  for (const name of ["codex", "slower"]) writeFileSync(listed(name), "");
  const app = await boot();
  expect((await app.call("POST", `bots/${made.bot}/messages`, { threadId: made.home, sendId: "send-shown-0004-recall", text: "Where do we order the green paint?" })).status).toBe(202);
  await vi.waitFor(async () => expect((await app.find(made.bot)).messages.some((row: any) => row.text === ANSWER)).toBe(true), { timeout: 60_000, interval: 100 });
  await settled(app, made.bot);
  await end.closed();

  // search_my_chats, as the bot calls it in a later chat.
  const found = await searchOwnerChats(new Store(() => on("codex")), [made.home], "green paint", "Edward");
  expect(found).toContain("Edward: Where do we order the green paint?");
  expect(found).toContain(`You replied: ${ANSWER}`);
}, 240_000);
