import { mkdtempSync, readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";

import { groupMentionTargets } from "./group-mentions.ts";
import { createRoomFixes } from "./room-fixes.ts";
import { Store } from "./store.ts";
import { testHome } from "./testing/test-home.ts";
import { turnRegistry } from "./turn-registry.ts";

const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replaceAll("\r\n", "\n");

afterEach(() => { turnRegistry.settle("sender"); });

let rooms = 0;
function room() {
  const store = new Store(() => ({ instanceId: "stub", model: "sample" }));
  const pine = store.createBot({ name: "Pine" }), ray = store.createBot({ name: "Ray" });
  store.createBot({ name: "Ray West" });
  store.createBot({ name: "Quill" });
  const group = store.createGroup("Review " + ++rooms, [pine.id, ray.id]);
  const turn = () => {
    turnRegistry.start("sender", { botId: pine.id, threadId: pine.threadId, owner: "user", depth: 0 });
    return turnRegistry.current(pine.threadId, pine.id)!;
  };
  let source = turn();
  const fixes = createRoomFixes({ store, dataDir: mkdtempSync(join(testHome(), "mentions-")), pane: vi.fn(), git: vi.fn(), gh: vi.fn() });
  const work: string[] = [];
  const start = index.indexOf("function routeGroupPost(");
  const route = runInNewContext(stripTypeScriptTypes("(" + index.slice(start, index.indexOf("\n}", start)) + "\n})"), {
    store, groupMentionTargets, stoppedSenders: new WeakMap(), roomChain() {}, enqueueDrainedRoomTurn: (id: string) => work.push(store.bot(id)!.name),
  });
  const shown = () => store.activePath(group.threadId).filter(row => row.kind === "activity").map(row => row.tool?.name ?? "");
  return {
    work, store, group, shown,
    nextTurn() { turnRegistry.settle("sender"); source = turn(); },
    async post(text: string, live = true) {
      const reply = await fixes.postToGroup(pine.id, { group: group.name, text }, { threadId: pine.threadId, onPosted: live ? (target, words, id) => route(target, source, words, id) : undefined });
      const lines = shown();
      const messages = [JSON.stringify(reply), ...[group.threadId, pine.threadId].flatMap(id => store.activePath(id).map(row => row.text ?? ""))];
      return { messages, reply, bot: "text" in reply && !reply.text.startsWith("Posted in "), person: lines.length > 0 };
    },
  };
}

it.each(["Ray West", "Ray"])("routes the exact group mention @%s from an active bot", async tag => {
  const { work, post } = room();
  const { reply, messages } = await post("@" + tag + " please review");
  const notices = messages.filter(line => /not (?:in|a member)|unavailable|cannot reach|could not reach/i.test(line));
  expect({ work, notices: notices.length }, JSON.stringify(reply)).toEqual(tag === "Ray" ? { work: ["Ray"], notices: 0 } : { work: [], notices: 1 });
});

it("wakes Ray once for two posts of one turn, and @everyone wakes only members", async () => {
  const one = room();
  await one.post("@Ray please review");
  await one.post("@Ray are you there");
  turnRegistry.settle("sender");
  const all = room();
  const { bot, person } = await all.post("@everyone please review");
  expect({ one: one.work, all: all.work, told: { bot, person } }).toEqual({ one: ["Ray"], all: ["Ray"], told: { bot: false, person: false } });
});

it("does not wake Ray for @Ray West, and the bot hears that nobody was asked", async () => {
  const h = room();
  const told = await h.post("@Ray West please review");
  expect({ work: h.work, bot: told.bot }).toEqual({ work: [], bot: true });
});

it.each(["missing", "ended"])("shows the person a line when nobody was asked: %s", async why => {
  const h = room();
  const told = await h.post(why === "missing" ? "@Ray West please review" : "@Ray please review", why !== "ended");
  turnRegistry.settle("sender");
  expect({ work: h.work, person: told.person }).toEqual({ work: [], person: true });
});

it("shows one line for each missing name in a turn, and says it again in the next", async () => {
  const h = room();
  for (const text of ["@Ray West part one", "@Ray West part two", "@Ray West and @Quill part three"]) await h.post(text);
  const line = (name: string) => `error: ${name} wasn't asked: not in this group.`;
  expect(h.shown()).toEqual([line("Ray West"), line("Quill")]);
  h.nextTurn();
  await h.post("@Ray West once more");
  expect(h.shown()).toEqual([line("Ray West"), line("Quill"), line("Ray West")]);
});

it("says that a deleted teammate who wrote here wasn't asked, and nothing for a word that was nobody's name", async () => {
  const h = room();
  const olga = h.store.createBot({ name: "Olga" });
  h.store.patchGroup(h.group.id, { memberIds: [...h.group.memberIds, olga.id] });
  h.store.appendMessage(h.group.threadId, { role: "bot", kind: "text", text: "Hello", from: { botId: olga.id, name: "Olga", color: "blue" } });
  h.store.deleteBot(olga.id);
  await h.post("@Nobody please review");
  expect(h.shown()).toEqual([]);
  await h.post("@Olga please review");
  expect({ work: h.work, lines: h.shown() }).toEqual({ work: [], lines: ["error: Olga wasn't asked: not in this group."] });
});

it.each([["Ray", "Ray Lee"], ["비", "비 구름"]])("does not wake %s for a deleted teammate named %s", async (short, long) => {
  const h = room();
  h.store.patchBot(h.group.memberIds[1]!, { name: short });
  const gone = h.store.createBot({ name: long });
  h.store.patchGroup(h.group.id, { memberIds: [...h.group.memberIds, gone.id] });
  h.store.appendMessage(h.group.threadId, { role: "bot", kind: "text", text: "Hello", from: { botId: gone.id, name: long, color: "blue" } });
  h.store.deleteBot(gone.id);
  await h.post(`@${long} please review`);
  expect({ work: h.work, lines: h.shown() }).toEqual({ work: [], lines: [`error: ${long} wasn't asked: not in this group.`] });
});
