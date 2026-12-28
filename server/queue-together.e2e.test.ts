import { writeFileSync } from "node:fs";
import { expect, it, vi } from "vitest";

import { boot, listed, prompts, seed } from "./testing/start-recovery.ts";

const marks = (text: string): string[] => text.match(/MARK\d+/g) ?? [];

// The real server and the fake ChatGPT of steer-restart.e2e.test.ts. It refuses both lines, as the real one does while a card is open, and then its turn ends.
it.each([0, 1])("the bot reads a correction together with the line it corrects (%i lines behind the reply)", async (behind) => {
  const { id, threadId } = seed((store) => {
    const bot = store.createBot({ name: "Blue" }, { seedMessages: false });
    return { id: bot.id, threadId: bot.threadId };
  }, {
    FAKE_CODEX_MODE: "steer", FAKE_CODEX_STEERS: JSON.stringify([["reject"], ["reject", "done"]]),
    FAKE_CODEX_COMMENTARY: JSON.stringify([{ text: "Working", phase: "commentary" }]),
  });
  for (const name of ["codex", "slower"]) writeFileSync(listed(name), "");
  const app = await boot();
  const send = (text: string, n: number, extra = {}) => app.call("POST", `bots/${id}/messages`, { text, threadId, sendId: `send-together-line-${n}`, sendSeq: n + 1, ...extra });
  expect((await send("Make a list", 0)).status).toBe(202);
  await vi.waitFor(async () => expect(await app.answers(id)).toBe(1), { timeout: 30_000 });
  if (behind) expect((await send("Then send it to Kim MARK203", 1, { deliver: "after" })).body.queued).toBe(true);
  expect((await send("Make the title blue MARK201", 2)).body.queued).toBe(true);
  expect((await send("No, make it red MARK202", 3)).body.queued).toBe(true);
  const turn = () => prompts().slice(1).map(marks).find((found) => found.includes("MARK201"));
  await vi.waitFor(() => expect(turn()).toBeDefined(), { timeout: 30_000 });
  expect(turn()).toContain("MARK202");
}, 120_000);
