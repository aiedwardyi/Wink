import { expect, it } from "vitest";
import type { Message } from "./store.ts";
import { exchange, HIGH, LOW, pc, temp } from "./testing/thread-sync-v2-store-pcs.ts";
import type { LivePacketBatch } from "./thread-sync-v2-store.ts";

it.each([true, false])("keeps a correction when B reacts during a turn (already shown: %s)", async shown => {
  const folder = temp();
  const a = pc(folder, "a");
  const b = pc(folder, "b");
  await a.call("append", { text: "Question" });
  const question = await a.call<LivePacketBatch>("packets");
  const { id } = await a.call<Message>("append", { role: "bot", text: "Original" });
  await b.call("ingest", { batch: shown ? await a.call<LivePacketBatch>("packets") : question });
  await b.call("live", { value: true });
  if (!shown) await b.call("ingest", { batch: await a.call<LivePacketBatch>("packets") });
  await a.call("patch", { id, patch: { text: "Corrected" } });
  await b.call("ingest", { batch: await a.call<LivePacketBatch>("packets") });
  const reactions = [{ emoji: "👍", by: "user" }];
  await b.call("patch", { id, patch: { reactions } });
  await a.call("ingest", { batch: await b.call<LivePacketBatch>("packets") });
  expect.soft((await a.snapshot()).rows.find(row => row.id === id)).toMatchObject({ text: "Corrected", reactions });
  await b.call("live", { value: false });
  await b.call("settle");
  await exchange(a, b);
  for (const peer of [a, b]) {
    expect((await peer.snapshot()).disk.filter(row => row.id === id)).toMatchObject([{ text: "Corrected", reactions }]);
  }
});

it.each([3, 4])("keeps an answer and a removed reaction when a turn interrupts delivery at step %i", async count => {
  const folder = temp();
  const a = pc(folder, "a", true, false, false, LOW);
  const b = pc(folder, "b", true, false, false, HIGH);
  const card = { title: "Q", subtitle: "Open?", options: ["Yes", "No"], askUser: true as const };
  const like = { emoji: "👍", by: "user" };
  const wave = { emoji: "👋", by: "user" };
  const { id } = await a.call<Message>("append", { role: "bot", text: "Open?", patch: { kind: "options", card, reactions: [like] } });
  await a.call("flush");
  await b.call("pull");
  await a.call("patch", { id, patch: { card: { ...card, answered: "Yes" }, reactions: undefined } });
  const batch = await a.call<LivePacketBatch>("packets");
  await b.call("race", { count });
  await b.call("ingest", { batch });
  const current = (await b.snapshot()).rows.find(row => row.id === id)!;
  await b.call("patch", { id, patch: { reactions: [...current.reactions ?? [], wave] } });
  await b.call("live", { value: false });
  await b.call("settle");
  await exchange(a, b);
  for (const peer of [a, b]) {
    const row = (await peer.snapshot()).rows.find(row => row.id === id)!;
    expect.soft(row.card?.answered).toBe("Yes");
    expect.soft(row.reactions).toEqual([wave]);
  }
});
