import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

import { isShownMessage } from "../src/lib/shown-message.ts";
import { DATA_DIR, ensureDirs } from "./config.ts";
import { CodexDriver } from "./drivers/codex.ts";
import { takePeerReplyStamp } from "./peer-takeover.ts";
import { persistPeerUserReply } from "./peer-user-reply.ts";
import { Store, type Message } from "./store.ts";
import { recordEvents } from "./testing/events.ts";
import { evalSlice, sliceBetween } from "./testing/source-slice.ts";
import { turnSummaries } from "./turn-reply.ts";
import { voiceTurn } from "./voice-answer.ts";

const fresh = () => new Store(() => ({ instanceId: "stand-in", model: "mock" }));
const cli = join(import.meta.dirname, "testing", "fake-codex-app-server.ts");
const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
const item = sliceBetween(source, "if (persistPeerUserReply(store, event, lastReply)) break;", '} else if (event.itemType === "tool" && event.itemId)', "index.ts");
const lunch = "Lunch is at noon.";
const long = "Lunch begins beside the garden fountain near the south gate after morning practice.";

it.each([
  [lunch, lunch],
  ["점심은 정오예요.", "점심은 정오예요."],
  [long, long],
  ["Checking the menu.", lunch],
])("shows a settled answer once after reopening: %s then %s", async (note, answer) => {
  ensureDirs();
  const store = fresh();
  const { threadId } = store.createBot({}, { seedMessages: false });
  const summary = turnSummaries((id, rows) => {
    for (const row of rows) store.patchRow(id, row, { summarized: true, restated: true });
  });
  const text = "What time is lunch?";
  store.appendMessage(threadId, { role: "user", kind: "text", text });
  const instance = await CodexDriver.create({
    instanceId: "stand-in", displayName: "Fern", enabled: true, config: { cli, fullAuto: false },
    environment: { CODEX_HOME: DATA_DIR, FAKE_CODEX_MODE: "bench-quiet",
      FAKE_CODEX_MESSAGES: JSON.stringify([{ text: note, phase: "commentary" }, { text: answer, phase: "final_answer" }]) },
  });
  const recorder = recordEvents(instance.adapter);
  try {
    await instance.adapter.sendTurn({ threadId, text, model: "fake", cwd: process.cwd() });
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
  } finally {
    recorder.stop();
    await instance.dispose();
  }
  const deps = {
    store, voiceTurn, origin: undefined, turnOwnerId: undefined, turnSummary: summary, roomThreadId: threadId,
    persistPeerUserReply, takePeerReplyStamp, peerReplyComm: new Map(), lastReply: new Map(), markChatLatency: () => {},
    pushMessage: (row: Omit<Message, "id" | "at">) => store.appendMessage(threadId, row),
  };
  for (const event of recorder.events) {
    if (event.type === "item.completed" && event.itemType === "assistant_text") {
      evalSlice({ ...deps, event }, `switch (event.type) { case "item.completed": ${item} }`, "text turn");
    }
    if (event.type === "turn.completed") summary.settle(threadId, event.turnId);
  }
  expect(store.messagesFor(threadId).filter((row) => row.role === "bot").map((row) => row.replySource)).toEqual(["commentary", "final_answer"]);
  const rows = fresh().activePath(threadId).filter((row) => row.role === "bot" && isShownMessage(row));
  expect(rows.map((row) => row.text)).toEqual(note === answer ? [answer] : [note, answer]);
});
