import { expect, it } from "vitest";

import { mainSpeakerId } from "./group-speakers";

it("keeps the main bot's own work in view while it also answers a question in short", () => {
  const slot = { id: "a", since: 1, slot: "s" };
  expect(mainSpeakerId({ busyBotId: "a", replying: [{ ...slot, short: true }] })).toBe("a");
  expect(mainSpeakerId({ busyBotId: "a", replying: [slot] })).toBeUndefined();
});
