import { expect, it, vi } from "vitest";

import { boot, listed, on, seed, settled } from "./testing/start-recovery.ts";
import { writeFileSync } from "node:fs";

it("keeps the answer to each of two questions when both are the same short word", async () => {
  const bot = seed(store => store.createBot({ name: "Gate", modelSelection: on("codex") }, { seedMessages: false }), {
    FAKE_CODEX_MODE: "steer",
    FAKE_CODEX_COMMENTARY: JSON.stringify([{ text: "Yes.", phase: "final_answer" }]),
    FAKE_CODEX_MESSAGES: JSON.stringify([{ text: "Yes.", phase: "final_answer" }]),
  });
  writeFileSync(listed("codex"), "");
  writeFileSync(listed("slower"), "");
  const app = await boot();
  const rows = async () => (await app.find(bot.id)).messages.filter((row: any) => row.kind === "text" && row.text && !row.summarized).map((row: any) => row.role + ": " + row.text);
  const send = (text: string) => app.call("POST", "bots/" + bot.id + "/messages", { threadId: bot.threadId, text });
  expect((await send("Is the gate painted?")).status).toBe(202);
  await vi.waitFor(async () => expect(await rows()).toEqual(["user: Is the gate painted?", "bot: Yes."]), { timeout: 40_000, interval: 100 });
  expect((await send("Is the fence painted?")).body.steered).toBe(true);
  await vi.waitFor(async () => expect((await app.find(bot.id)).messages.filter((row: any) => row.role === "bot" && row.text === "Yes.")).toHaveLength(2), { timeout: 40_000, interval: 100 });
  await settled(app, bot.id);
  expect(await rows()).toEqual(["user: Is the gate painted?", "bot: Yes.", "user: Is the fence painted?", "bot: Yes."]);
}, 150_000);

it.each([
  ["one after the other", ["accept", "read:0", "say:Yes.", "read:1", "done"], ["Yes."]],
  ["both at once", ["accept", "read:0", "read:1", "done"], ["Yes.", "Yes."]],
])("keeps the same short answer to two questions sent before the first answer, read %s", async (_label, second, said) => {
  const bot = seed(store => store.createBot({ name: "Gate", modelSelection: on("codex") }, { seedMessages: false }), {
    FAKE_CODEX_MODE: "steer",
    FAKE_CODEX_COMMENTARY: JSON.stringify([{ text: "Walking round the yard.", phase: "commentary" }]),
    FAKE_CODEX_STEERS: JSON.stringify([["accept"], second]),
    FAKE_CODEX_MESSAGES: JSON.stringify(said.map((text) => ({ text, phase: "final_answer" }))),
  });
  writeFileSync(listed("codex"), "");
  writeFileSync(listed("slower"), "");
  const app = await boot();
  const send = (text: string) => app.call("POST", "bots/" + bot.id + "/messages", { threadId: bot.threadId, text });
  expect((await send("Look at the yard.")).status).toBe(202);
  await vi.waitFor(async () => expect(await app.answers(bot.id)).toBe(1), { timeout: 40_000, interval: 100 });
  expect((await send("Is the gate painted?")).body.steered).toBe(true);
  expect((await send("Is the fence painted?")).body.steered).toBe(true);
  await vi.waitFor(async () => expect((await app.find(bot.id)).messages.filter((row: any) => row.role === "bot" && row.text === "Yes.")).toHaveLength(2), { timeout: 40_000, interval: 100 });
  await settled(app, bot.id);
  expect((await app.find(bot.id)).messages.filter((row: any) => row.text === "Yes." && !row.summarized)).toHaveLength(2);
}, 150_000);
