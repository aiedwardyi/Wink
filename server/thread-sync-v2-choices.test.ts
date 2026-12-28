import { expect, it } from "vitest";
import type { Message } from "./store.ts";
import { exchange, HIGH, LOW, pc, temp } from "./testing/thread-sync-v2-store-pcs.ts";
import type { LivePacketBatch } from "./thread-sync-v2-store.ts";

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
