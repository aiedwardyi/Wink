import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { expect, it, vi } from "vitest";

import { duoLine } from "../shared/start-cards.ts";
import { roomResponders } from "../shared/room-routing.ts";
import { createGroupRoutes, duoNote } from "./group-routes.ts";
import { Store, type GroupRecord } from "./store.ts";

const selection = { instanceId: "test", model: "small", effort: "high" as const };
const startIn = async (store: Store, botId: string, locale: "en" | "ko") => {
  const routes = createGroupRoutes({
    store, checkedMemberIds: () => ({ ok: true, memberIds: [botId] }),
    publicGroupState: (group: GroupRecord) => group,
    groupWithThread: async (group: GroupRecord) => group,
    checkedGroupResponder: () => ({ kind: "everyone" }),
  } as unknown as Parameters<typeof createGroupRoutes>[0]);
  const data = { name: "Bot duo", memberIds: [botId], duo: true, locale, setup: { bulletin: "", defaultResponder: { kind: "everyone" } } };
  const res = { writeHead: vi.fn(), end: vi.fn() };
  await routes.create(Readable.from([JSON.stringify(data)]) as unknown as IncomingMessage, res as unknown as ServerResponse);
  return JSON.parse(res.end.mock.calls[0][0]);
};

it.each([["en", "Lyra"], ["ko", "라이라"]] as const)("brings in the bot the start page names, %s", async (locale, name) => {
  const store = new Store(() => selection);
  const bot = store.createBot({ name: "Milo", modelSelection: selection });
  const { group, scout } = await startIn(store, bot.id, locale);
  expect(scout).toBe(name);
  expect(duoNote(group, group.threadId, duoLine(locale, bot.name, scout), store)).toContain(`${name} goes first.`);
  expect(duoNote(group, group.threadId, duoLine(locale, bot.name, scout), store)).not.toContain("Scout");
});

it("creates one player and one group across overlapping requests, renames and a restart", async () => {
  let store = new Store(() => selection);
  const bot = store.createBot({ name: "Milo", modelSelection: selection });
  store.createBot({ name: "라이라" });
  store.createBot({ name: "라이라 2" });
  const bots = store.bots.length;
  const start = () => startIn(store, bot.id, "ko");
  const pair = await Promise.all([start(), start()]);
  expect(pair[1].scout).toBe(pair[0].scout);
  expect(pair[1].game).toBe(pair[0].game);
  expect(pair[1].sendId).toBe(pair[0].group.id);
  expect(pair[0].sendId).toBe(pair[1].sendId);
  const first = pair.find((result) => result.scout);
  const group = first.group;
  const scout = store.bot(group.memberIds[1])!;
  expect(scout.name).toBe("라이라 3");
  expect(scout.modelSelection).toEqual(selection);
  expect(group.memberIds).toEqual([bot.id, scout.id]);
  expect(group.setupCompletedAt).toBeTruthy();
  expect(group.cwd).toBeTruthy();
  expect(first.game).toBe(join(group.cwd, "star-hop.html"));
  expect(readFileSync(first.game, "utf8")).toContain("<title>Star Hop</title>");
  expect(readFileSync(first.game, "utf8")).not.toContain("navigator.language");
  for (const locale of ["en", "ko"] as const) {
    const firstLine = duoLine(locale, bot.name, scout.name);
    expect(roomResponders(firstLine, [bot, scout], group.defaultResponder, null, group.memberIds)).toEqual([scout, bot]);
    expect(duoNote(group, group.threadId, firstLine, store)).toContain("star-hop-next.html");
    expect(duoNote(group, group.threadId, firstLine, store)).toContain("Keep their shapes separate.");
    expect(duoNote(group, "later", firstLine, store)).toBeUndefined();
    expect(duoNote(group, group.threadId, "Another game - chess", store)).toBeUndefined();
  }
  store.appendMessage(group.threadId, { role: "user", kind: "text", text: duoLine("ko", bot.name, scout.name), sendId: first.sendId });
  writeFileSync(first.game, "improved");
  expect(store.pinGroupCwd(group.id, group.threadId)).toBe(group.cwd);
  expect(pair.map((result) => result.group.id)).toEqual([group.id, group.id]);
  store.patchBot(scout.id, { name: "Lookout" });
  store.patchGroup(group.id, { name: "Play" });
  store = new Store(() => selection);
  const again = await start();
  expect(again.group.id).toBe(group.id);
  expect(again.scout).toBeUndefined();
  expect(again.sendId).toBeUndefined();
  expect(readFileSync(first.game, "utf8")).toBe("improved");
  expect(store.groups.filter((each) => each.duo?.lead === bot.id)).toHaveLength(1);
  expect(store.bots).toHaveLength(bots + 1);
});
