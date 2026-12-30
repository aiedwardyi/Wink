import { readFileSync, writeFileSync } from "node:fs";
import { expect, it, vi } from "vitest";

import { boot, listed, seed, settled, turnLog } from "./testing/start-recovery.ts";

type Turn = { text: string; opened?: boolean; history?: Array<{ role: string; content: Array<{ text: string }> }> };
const turns = (): Turn[] => readFileSync(turnLog, "utf8").trimEnd().split("\n").map((row) => JSON.parse(row));
const setup = async () => {
  for (const name of ["codex", "slower"]) writeFileSync(listed(name), "");
  return boot();
};
const words = (turn: Turn, role: string) => turn.history!.filter((item) => item.role === role).map((row) => row.content[0]!.text);
const current = "Did you get my change?";
const correction = "I changed my mind. Leave the compact navigation visible on the small screen.";
const request = (i: number) => i === 220 ? correction : `Keep review item ${i} in the work list until the release check is complete.`;
const receipt = (i: number) => `Review item ${i} is in progress.`;
const environment = { FAKE_CODEX_MODE: "bench-quiet", FAKE_CODEX_LOG_OPENED: "1" };

it.each([0, 56])("counts earlier requests by their actual role after a switch with %i worker notes", async (reports) => {
  const id = seed((store) => {
    const bot = store.createBot({ name: "Review" }, { seedMessages: false });
    const task = store.taskByThread(bot.id, bot.threadId)!;
    task.lastInstanceId = "claude";
    task.lastModel = "claude-fake";
    store.saveBots();
    const now = Date.now();
    for (let i = 0; i < 240; i++) {
      const at = now - ((240 - i) * 2 - 1) * 60_000;
      store.appendMessage(bot.threadId, { role: "user", kind: "text", text: request(i), at });
      store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: receipt(i), at: at + 1 });
      if (reports && i >= 225 && i < 239) for (let j = 0; j < 4; j++) {
        const text = `[pane release] Worker report archived-${i}-${j}. ${"Checked the mock release against the saved fixture. ".repeat(26).trimEnd()}`;
        store.appendMessage(bot.threadId, { role: "bot", kind: "note", quiet: true, text, at: at + 4 + j });
      }
    }
    return bot.id;
  }, environment);
  const app = await setup();
  expect((await app.call("POST", `bots/${id}/messages`, { text: current })).status).toBe(202);
  await settled(app, id);
  const sent = turns().find((turn) => turn.text.includes(current))!;
  expect(sent.opened).toBe(true);
  const users = words(sent, "user");
  const replies = words(sent, "assistant");
  const notes = users.filter((text) => text.includes("[pane release ") || text.includes("[Pane note from pane release,"));
  const requests = users.filter((text) => !notes.includes(text));
  console.log(JSON.stringify({ requests: requests.length, reports: notes.length, correction: requests.some((line) => line.endsWith(correction)), userLabels: users.filter((line) => line.startsWith("User: ")).length }));
  expect(notes).toHaveLength(reports);
  expect(requests).toHaveLength(240);
  expect(replies).toHaveLength(241);
  for (let i = 0; i < 240; i++) {
    expect(requests[i]!.endsWith(request(i)), `request ${i}`).toBe(true);
    expect(replies[i + 1]!.endsWith(receipt(i)), `receipt ${i}`).toBe(true);
  }
}, 60_000);

it("replays only the selected branch after editing a question and switching back", async () => {
  const { id, original } = seed((store) => {
    const bot = store.createBot({ name: "Pilot" }, { seedMessages: false });
    const add = (role: "user" | "bot", text: string) => store.appendMessage(bot.threadId, { role, kind: "text", text });
    add("user", "User: first request");
    add("bot", "Assistant: first answer");
    const original = add("user", "Book the west pier.").id;
    add("bot", "The west pier is booked.");
    return { id: bot.id, original };
  }, environment);
  const app = await setup();
  const edited = "Book the east pier.";
  expect((await app.call("POST", `bots/${id}/messages/${original}/edit`, { text: edited })).status).toBe(202);
  await vi.waitFor(async () => expect((await app.find(id)).messages.at(-1)?.text).toBe("done from fake codex"), { timeout: 25_000 });
  await settled(app, id);
  const first = turns().find((turn) => turn.text.includes(edited))!;
  expect(JSON.stringify(first)).not.toContain("west pier");
  expect((await app.call("POST", `bots/${id}/active-branch`, { messageId: original })).status).toBe(200);
  expect((await app.call("POST", `bots/${id}/messages`, { text: current })).status).toBe(202);
  await settled(app, id);
  const back = turns().find((turn) => turn.text.includes(current))!;
  expect(JSON.stringify(back)).not.toContain("east pier");
  expect(words(first, "user")).toEqual(["User: first request"]);
  expect(words(first, "assistant")).toEqual(["Assistant: first answer"]);
  expect(words(back, "user")).toEqual(["User: first request", "Book the west pier."]);
  expect(words(back, "assistant")).toEqual(["Assistant: first answer", "The west pier is booked."]);
}, 60_000);
