import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import { expect, it } from "vitest";
import { readBody } from "./http-helpers.ts";
import { senderMatches } from "./tool-access.ts";

it("keeps the requesting bot and chat separate from its target", () => {
  const source = { botId: "bot", threadId: "room" };
  const handoff = { fromBotId: "bot", fromThreadId: "room", toBotId: "peer", toThreadId: "home" };
  expect(senderMatches(source, handoff)).toBe(true);
  expect(senderMatches(source, { ...source, self: "bot" })).toBe(true);
  expect(senderMatches(source, { self: "peer" })).toBe(false);
  expect(senderMatches(source, { threadId: "home" })).toBe(false);
});

it.each([{ fromBotId: "another" }, { fromThreadId: "elsewhere" }])("checks the sender on internal writes %j", async (fields) => {
  const req = Object.assign(new EventEmitter(), { toolCaller: { botId: "bot", threadId: "room" } }) as unknown as IncomingMessage;
  const body = readBody(req);
  req.emit("data", JSON.stringify({ fromBotId: "bot", fromThreadId: "room", ...fields }));
  req.emit("end");
  await expect(body).rejects.toMatchObject({ status: 403 });
});
