import { expect, it } from "vitest";

import type { BotRecord, Message, TaskRecord } from "./store.ts";
import { HIGH, LOW, pc, temp } from "./testing/thread-sync-v2-store-pcs.ts";
import type { LivePacketBatch } from "./thread-sync-v2-store.ts";

it.each(["folder", "live"])("keeps an older chat open when only a mark arrives over %s sync", async (way) => {
  const folder = temp();
  const a = pc(folder, "a"), b = pc(folder, "b");
  const first = await a.call<Message>("append", { text: "First", at: 100 });
  const receive = async () => {
    if (way === "live") await b.call("ingest", { batch: await a.call<LivePacketBatch>("packets") });
    else {
      await a.call("flush");
      await b.call("pull");
    }
  };
  await receive();
  const { threadId } = await b.call<TaskRecord>("create");
  await b.call("append", { threadId, text: "Newer", at: 200 });
  await b.call("open");
  const current = async () => (await b.call<BotRecord>("bot")).threadId;
  expect(await current()).toBe("thread");
  await a.call("patch", { id: first.id, patch: { summarized: true } });
  await receive();
  expect((await b.snapshot()).rows[0]?.summarized).toBe(true);
  expect(await current()).toBe("thread");
});

it.each(["allow", "deny"])("keeps the writer's %s when an older PC could not deliver its tap", async answered => {
  const folder = temp();
  const a = pc(folder, "a", true, false, false, LOW), b = pc(folder, "b", true, false, false, HIGH);
  const card = { requestId: "pending", tool: "shell", title: "Approval needed", subtitle: "check", options: ["Allow", "Deny"] };
  const { id } = await a.call<Message>("append", { role: "bot", patch: { kind: "options", card } });
  await b.call("ingest", { batch: await a.call<LivePacketBatch>("packets") });
  await a.call("live", { value: true });
  await b.call("patch", { id, patch: { card: { ...card, answered: "unavailable", dismissed: true } } });
  await a.call("ingest", { batch: await b.call<LivePacketBatch>("packets") });
  expect((await a.snapshot()).rows[0]?.card?.answered).toBeUndefined();
  await a.call("patch", { id, patch: { card: { ...card, answered, dismissed: false } } });
  await a.call("live", { value: false });
  await a.call("settle");
  expect((await a.snapshot()).rows[0]?.card?.answered).toBe(answered);
  await b.call("ingest", { batch: await a.call<LivePacketBatch>("packets") });
  expect((await b.snapshot()).rows[0]?.card?.answered).toBe(answered);
});
