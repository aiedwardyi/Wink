import { expect, it } from "vitest";
import type { Message } from "./store.ts";
import { exchange, HIGH, LOW, path, pc, temp } from "./testing/thread-sync-v2-store-pcs.ts";
import type { LivePacketBatch } from "./thread-sync-v2-store.ts";

// PC A gave a job to another bot. The reply lands on A, the person types at PC B before it got there, and it arrives while B's bot answers.
const reply = { groupId: "", withBotId: "x", withName: "Mira", withColor: "", peer: "reply" as const, taskId: "job", mailKey: "job:reply:thread" };

it.each([
  ["live", LOW, HIGH], ["live", HIGH, LOW], ["folder", LOW, HIGH], ["folder", HIGH, LOW],
])("still hands another bot's reply to the bot on this PC when it came during an answer: %s %s", async (way, first, second) => {
  const folder = temp();
  const a = pc(folder, "a", true, false, false, first);
  const b = pc(folder, "b", true, false, false, second);
  const at = Date.now() - 60_000;
  await a.call("append", { text: "Ask Mira for the numbers", at });
  await a.call("append", { role: "bot", text: "I asked Mira", at: at + 1000 });
  await a.call("flush");
  await b.call("pull");
  const known = (await a.call<LivePacketBatch>("packets")).packets.at(-1)!.seq;
  const mail = await a.call<Message>("append", { role: "bot", text: "The numbers are 4 and 7", at: at + 2000, patch: { comm: reply } });
  await b.call("append", { text: "Meanwhile, what is the date?", at: at + 3000 });
  await b.call("live", { value: true });
  if (way === "live") await b.call("ingest", { batch: await a.call<LivePacketBatch>("packets", { after: known }) });
  else {
    await a.call("flush");
    await b.call("pull");
  }
  await b.call("append", { role: "bot", text: "It is Tuesday", at: at + 9000 });
  await b.call("live", { value: false });
  await b.call("settle");
  await exchange(a, b);
  const now = await b.snapshot();
  console.log(way, first, path(now).map((id) => now.rows.find((row) => row.id === id)?.text));
  expect(now.disk.map((row) => row.id)).toContain(mail.id);
  expect(path(now)).toContain(mail.id);
  expect(now.tasks.find((task) => task.threadId === "thread")?.mailUnread).toEqual([mail.id]);
});
