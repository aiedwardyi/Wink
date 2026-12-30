import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import type { HostedGroup } from "./rooms/asks.ts";
import { closeRoomsDb, createRoom } from "./rooms/db.ts";
import { writeRoomEntry } from "./rooms/mirror.ts";
import { shareHostLinks } from "./rooms/shared-links.ts";
import { stageLinks } from "./shared-files.ts";
import { Store } from "./store.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

let root: string;
beforeEach(() => { root = createFixtureHome("links-"); });
afterEach(() => { closeRoomsDb(); removeTestData(root); });

it("a section anchor stays a section in a shared group", async () => {
  const store = new Store(() => ({ instanceId: "fake", model: "m" }));
  const bot = store.createBot();
  const group = store.createGroup("Team", [bot.id], false, undefined, undefined, { roomId: createRoom("Team").id }) as HostedGroup;
  writeFileSync(join(root, "#notes.md"), "Draft");
  writeFileSync(join(root, "plan.md"), "Agenda");
  const text = "[Section](#notes.md) [Agenda](./plan.md)";
  const { entry, message } = writeRoomEntry(store, group, { author: { kind: "bot", id: bot.id, name: "Robin" }, text });
  await shareHostLinks(store, group, entry.id, stageLinks(entry.text, { botId: bot.id, roots: [root] }));
  expect(Object.values(store.row(group.threadId, message.id)!.roomLinks!).map((file) => file.name)).toEqual(["plan.md"]);
});
