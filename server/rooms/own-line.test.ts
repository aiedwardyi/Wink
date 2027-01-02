import { expect, it } from "vitest";

import { Store } from "../store.ts";
import { createOwnLines } from "./own-line.ts";
import { RoomReplies } from "./question-replies.ts";

const settled = async (promise: Promise<unknown> | undefined) => {
  let done = !promise;
  void promise?.then(() => { done = true; });
  await new Promise((resolve) => setImmediate(resolve));
  return done;
};

function setup(dm = false) {
  const store = new Store(() => ({ instanceId: "fake", model: "fake" }));
  const bots = ["Ann", "Bee", "Cee", "Dot"].map((name) => store.patchBot(store.createBot().id, { name })!);
  const group = store.createGroup("Room", bots.map((bot) => bot.id), dm);
  const replies = new RoomReplies(store, () => {});
  const speakers = new Map<string, { botId: string; name: string }>();
  const folders = new Map<string, string>();
  const lines = createOwnLines({ group: (id) => store.group(id), queues: new Map(), replies, live: () => false, speaker: (slot) => speakers.get(slot), folder: (slot) => folders.get(slot), turn: () => undefined, row: () => undefined, closed: () => {} });
  return { store, replies, group, lines, speakers, folders, bots, place: (at: number) => lines.place(group, group.threadId, bots[at]!) };
}

it("makes a turn wait for the same bot's earlier turn only", async () => {
  const { lines } = setup();
  const first = lines.take("g", "a");
  const second = lines.take("g", "a");
  expect(first.before).toBeUndefined();
  expect(lines.take("g", "b").before).toBeUndefined();
  expect(lines.take("other", "a").before).toBeUndefined();
  expect(await settled(second.before)).toBe(false);
  first.release();
  expect(await settled(second.before)).toBe(true);
  expect(lines.free("g", "a")).toBe(false);
  second.release();
  expect(lines.free("g", "a")).toBe(true);
});

it("keeps a bot to bot channel on one line", async () => {
  const { group, lines, place } = setup(true);
  let end!: () => void;
  lines.track(group.id, new Promise<void>((resolve) => { end = resolve; }));
  expect(await settled(lines.before(group.id))).toBe(false);
  expect(place(0).reply).toBeUndefined();
  expect(place(1).reply).toBeUndefined();
  end();
  expect(await settled(lines.before(group.id))).toBe(true);
});

it("gives the first turn the main chat and one beside it a slot", () => {
  const { bots, place } = setup();
  const main = place(0);
  const beside = place(1);
  expect([main.reply, beside.reply?.bot.id]).toEqual([undefined, bots[1]!.id]);
  main.leave();
  expect(place(2).reply).toBeUndefined();
  // a turn that ended already does not free the chat of the next one
  main.leave();
  expect(place(3).reply?.bot.id).toBe(bots[3]!.id);
});

it("answers the tags of a final answer in order and sets a busy bot aside without waiting for it", async () => {
  const { lines } = setup();
  lines.take("g", "a");
  const ran: string[] = [];
  const later: string[] = [];
  await lines.inOrder("g", [{ id: "a" }, { id: "b" }, { id: "c" }], async ({ id }) => { ran.push(id); return true; }, ({ id }) => later.push(id));
  expect([later, ran]).toEqual([["a"], ["b", "c"]]);
  ran.length = 0;
  await lines.inOrder("g", [{ id: "b" }, { id: "c" }], async ({ id }) => { ran.push(id); return false; }, () => {});
  expect(ran).toEqual(["b"]);
});

it("keeps a teammate's message to several bots in order, also behind a busy one", async () => {
  const { lines } = setup();
  lines.take("g", "a");
  const first = lines.round("g", "a", "m1");
  const second = lines.round("g", "b", "m1");
  expect(first.before).toBeUndefined();
  expect(lines.round("g", "c", "m2").before).toBeUndefined();
  expect(await settled(second.before)).toBe(false);
  first.done();
  expect(await settled(second.before)).toBe(true);
});

it("lets a question to several bots go on when the place it waits behind is given back without a turn", async () => {
  const { store, replies, group, lines, bots } = setup();
  const [ann, bee] = bots.map((bot) => bot.id);
  const left = new Set<string>();
  lines.keep(group.id, [ann!], left);
  const question = store.appendMessage(group.threadId, { role: "user", kind: "text", text: "Which way?" });
  const asked: string[] = [];
  let looked!: () => void;
  const waits = new Promise<void>((resolve) => { looked = resolve; });
  const run = replies.run(store.group(group.id)!, question, bots.slice(0, 2), (id) => [id], () => false, async ({ bot }) => { asked.push(bot.id); }, null, undefined, (bot) => {
    if (bot.id === ann && !lines.free(group.id, ann)) looked();
    return lines.free(group.id, bot.id);
  });
  await waits;
  expect(await settled(run)).toBe(false);
  lines.drop(left);
  expect(await settled(run)).toBe(true);
  expect(asked.sort()).toEqual([ann, bee].sort());
});

it("names the bots in the same folder, never this one or one elsewhere", () => {
  const { group: { threadId }, lines, speakers, folders, bots, place } = setup();
  const [ann, bee, cee] = bots.map((bot) => bot.id);
  place(0);
  const beside = [place(1).reply!, place(2).reply!];
  for (const run of beside) run.active = true;
  const [second, third] = beside.map((run) => run.slot);
  speakers.set(threadId, { botId: ann!, name: "Ann" }).set(second!, { botId: bee!, name: "Bee" }).set(third!, { botId: cee!, name: "Cee" });
  folders.set(threadId, "/site").set(second!, "/site").set(third!, "/elsewhere");
  expect(lines.sharing(threadId, bee!, "/site")).toEqual(["Ann"]);
  expect(lines.sharing(threadId, cee!, "/elsewhere")).toEqual([]);
  expect(lines.sharing(threadId, bee!, undefined)).toEqual([]);
  expect(lines.busy(threadId)).toBe(ann);
  speakers.delete(threadId);
  expect(lines.busy(threadId)).toBe(bee);
});

it("keeps a message's place for each of its bots, ahead of a later line", async () => {
  const { lines } = setup();
  const chain = new Set<string>();
  lines.keep("g", ["a", "b"], chain);
  const later = lines.take("g", "b");
  expect([lines.free("g", "b", chain), lines.free("g", "b"), lines.free("g", "c")]).toEqual([true, false, true]);
  const own = lines.take("g", "b", chain);
  expect([own.before, await settled(later.before)]).toEqual([undefined, false]);
  own.release();
  expect(await settled(later.before)).toBe(true);
  // the one no turn took goes back
  expect(lines.free("g", "a")).toBe(false);
  lines.drop(chain);
  expect(lines.free("g", "a")).toBe(true);
});

it("lets a message's own step follow the turn a tag started on its place, never wait behind a newer message", async () => {
  const { lines } = setup();
  const chain = new Set<string>();
  lines.keep("g", ["a", "b"], chain);
  let end!: () => void;
  const early = lines.take("g", "b", chain, new Promise<void>((resolve) => { end = resolve; }));
  const newer = lines.take("g", "b");
  early.release();
  expect([early.before, await settled(newer.before)]).toEqual([undefined, true]);
  const own = lines.take("g", "b", chain);
  expect(await settled(own.before)).toBe(false);
  end();
  expect(await settled(own.before)).toBe(true);
  own.release();
  expect(lines.free("g", "b")).toBe(false);
  newer.release();
  // the bot is free again: a tag brings it back in, and a later line sees that
  const again = lines.take("g", "b", chain);
  expect([await settled(again.before), lines.free("g", "b")]).toEqual([true, false]);
  again.release();
  expect(lines.free("g", "b")).toBe(true);
});
