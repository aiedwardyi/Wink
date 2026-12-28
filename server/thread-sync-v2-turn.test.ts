import { expect, it } from "vitest";
import type { Message } from "./store.ts";
import { exchange, HIGH, LOW, MID, path, pc, temp } from "./testing/thread-sync-v2-store-pcs.ts";
import type { LivePacketBatch } from "./thread-sync-v2-store.ts";

it.each(["settle", "restart"])("takes a reaction on another PC's answer without moving the running turn before %s", async (end) => {
  const folder = temp();
  const a = pc(folder, "a");
  const b = pc(folder, "b");
  const ask = await a.call<Message>("append", { text: "Question" });
  const first = await a.call<LivePacketBatch>("packets");
  await b.call("ingest", { batch: first });
  await b.call("continuity");
  await b.call("live", { value: true });
  if (end === "restart") await a.call("rename", { title: "Updated on A" });
  const answer = await a.call<Message>("append", { role: "bot", text: "Finished on A" });
  const batch = await a.call<LivePacketBatch>("packets", { after: first.packets.at(-1)!.seq });
  await b.call("ingest", { batch });
  const busy = await b.snapshot();
  expect(path(busy)).toEqual([ask.id]);
  expect(busy.tasks.find(task => task.threadId === "thread")?.providerSessionBoundId).toBe(ask.id);
  expect(busy.disk.map(row => row.id)).toContain(answer.id);
  expect(busy.pending).toBe(0);
  const reactions = [{ emoji: "👍", by: "user" }];
  await b.call("patch", { id: answer.id, patch: { reactions } });
  await a.call("ingest", { batch: await b.call<LivePacketBatch>("packets") });
  expect((await a.snapshot()).rows.find(row => row.id === answer.id)?.reactions).toEqual(reactions);
  const local = await b.call<Message>("append", { role: "bot", text: "Still on B" });
  expect(local.parentId).toBe(ask.id);
  expect(path(await b.snapshot())).toEqual([ask.id, local.id]);
  await b.call("live", { value: false });
  await b.call(end);
  const reply = await b.call<Message>("append", { text: "Reply from B", patch: { replyToId: answer.id } });
  await exchange(a, b);
  for (const peer of [a, b]) {
    const { disk, pending } = await peer.snapshot();
    expect(pending).toBe(0);
    expect(disk.filter(row => row.id === answer.id)).toMatchObject([{ reactions }]);
    expect(disk.filter(row => row.id === local.id)).toHaveLength(1);
    expect(disk.filter(row => row.id === reply.id)).toMatchObject([{ replyToId: answer.id }]);
  }
});

it.each([
  ["B", "A"], ["A", "B"], ["A", "B", "A"], ["A", "B", "A", "B"], ["B", "A", "B", "A", "B"],
])("keeps every answer of a running turn while both PCs write: %s %s %s %s %s", async (...writers) => {
  const folder = temp();
  const a = pc(folder, "a", true, false, false, LOW);
  const b = pc(folder, "b", true, false, false, HIGH);
  const sent = new Map([[a, 0], [b, 0]]);
  const deliver = async (from: typeof a, to: typeof a) => {
    const batch = await from.call<LivePacketBatch>("packets", { after: sent.get(from) });
    if (!batch.packets.length) return;
    sent.set(from, batch.packets.at(-1)!.seq);
    await to.call("ingest", { batch });
  };
  const said: string[] = [];
  const write = async (on: typeof a, role: "user" | "bot", text: string) => {
    said.push((await on.call<Message>("append", { role, text })).id);
    await deliver(on, on === a ? b : a);
  };
  await write(a, "user", "Question");
  await b.call("live", { value: true });
  for (const [index, writer] of writers.filter(Boolean).entries()) {
    await write(writer === "A" ? a : b, "user", `${writer} line ${index}`);
    if (writer === "A") await write(a, "bot", `A answer ${index}`);
  }
  for (const text of ["B answer one", "B answer two"]) await write(b, "bot", text);
  await b.call("live", { value: false });
  await b.call("settle");
  await exchange(a, b);
  await exchange(b, a);
  const [onA, onB] = [await a.snapshot(), await b.snapshot()];
  for (const { disk, pending } of [onA, onB]) {
    expect(pending).toBe(0);
    expect(said.filter(id => !disk.some(row => row.id === id))).toEqual([]);
  }
  expect([...path(onB)].sort()).toEqual([...said].sort());
  expect(path(onA)).toEqual(path(onB));
});

it("shows a finished answer on a PC that reads only the folder, also after a reaction from a PC that left before its upload", async () => {
  const folder = temp();
  const a = pc(folder, "a", true, false, false, LOW);
  const b = pc(folder, "b", true, false, false, HIGH);
  for (const peer of [a, b]) await peer.call("still");
  const older = await a.call<Message>("append", { text: "Older" });
  await a.call("flush");
  await b.call("pull");
  const asked = await a.call<Message>("append", { text: "Question" });
  await a.call("live", { value: true });
  await b.call("patch", { id: older.id, patch: { reactions: [{ emoji: "👍", by: "user" }] } });
  await a.call("ingest", { batch: await b.call<LivePacketBatch>("packets") });
  await a.call("patch", { id: asked.id, patch: { reactions: [{ emoji: "🎉", by: "user" }] } });
  const answer = await a.call<Message>("append", { role: "bot", text: "Answer" });
  await a.call("live", { value: false });
  for (const method of ["settle", "flush", "poll"]) await a.call(method);
  await a.close();
  const c = pc(folder, "c", true, false, false, MID);
  await c.call("pull");
  expect(path(await c.snapshot())).toEqual([older.id, asked.id, answer.id]);
});

it("keeps the name given last when another PC renamed the chat during the same turn", async () => {
  const folder = temp();
  const a = pc(folder, "a", true, false, false, HIGH);
  const b = pc(folder, "b", true, false, false, LOW);
  await a.call("append", { text: "Question" });
  await b.call("ingest", { batch: await a.call<LivePacketBatch>("packets") });
  await a.call("live", { value: true });
  await b.call("rename", { title: "Name from B" });
  await a.call("ingest", { batch: await b.call<LivePacketBatch>("packets") });
  await a.call("rename", { title: "Final" });
  await a.call("append", { role: "bot", text: "Answer" });
  await a.call("live", { value: false });
  await a.call("settle");
  const title = async (peer: typeof a) => (await peer.snapshot()).tasks.find((task) => task.threadId === "thread")?.title;
  expect(await title(a)).toBe("Final");
  await exchange(a, b);
  await a.call("restart");
  expect([await title(a), await title(b)]).toEqual(["Final", "Final"]);
});
