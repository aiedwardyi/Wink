// What a bot that asked another bot gets back.
import { expect, it } from "vitest";

import type { RuntimeEvent } from "./contracts.ts";
import { waitForPeerReply } from "./ask-bot.ts";
import { ownTurnReply } from "./turn-reply.ts";

const found = "All 214 tests pass. The setup file is D:/out/wink-1.0.360.exe.";

it.each([
  ["a long note, then a last line", [[found, true], ["Done, the temp files are gone.", false]]],
  ["a short line, a long note, then a last line", [["Checking.", false], [found, true], ["Done, the temp files are gone.", false]]],
  ["a short line, then a long note at the end", [["Checking.", false], [found, true]]],
] as const)("hands the asking bot what the long note said (%s)", async (_name, texts) => {
  let listener!: (event: RuntimeEvent) => void;
  const asked = waitForPeerReply({
    threadId: "t1", botName: "Beta", userName: () => "Sam",
    subscribe: (listen) => { listener = listen; return () => {}; },
    fold: ownTurnReply(() => false).fold,
    start: async () => {}, adopt: () => undefined, fail: () => {},
  });
  const base = { threadId: "t1", turnId: "turn-1", provider: "claude", createdAt: new Date().toISOString() };
  const feed = (event: object) => listener({ ...base, eventId: String(Math.random()), ...event } as unknown as RuntimeEvent);
  feed({ type: "turn.started" });
  for (const [text, summarized] of texts) feed({ type: "item.completed", itemType: "assistant_text", text, ...(summarized && { summarized }) });
  feed({ type: "turn.completed", ok: true });
  expect((await asked).text).toContain(found);
});
