import { join } from "node:path";
import { expect, it } from "vitest";

import { linkedRows } from "./linked-rows.ts";
import { Store } from "./store.ts";
import { botFiles, linkedFetch } from "./testing/linked-fetch.ts";

function setup() {
  const root = botFiles({ "menu.html": "<html><body>Menu</body></html>" });
  const page = join(root, "menu.html");
  const store = new Store(() => ({ instanceId: "claude", model: "opus" }));
  const bot = store.createBot({ name: "Pine" }, { seedMessages: false });
  const other = store.createBot({ name: "Birch" }, { seedMessages: false });
  const group = store.createGroup("Team", [bot.id, other.id]);
  const say = (thread: string, text: string) => store.appendMessage(thread, { role: "user", kind: "text", text });
  const work = (thread: string, name: string, ok: boolean) => store.appendMessage(thread, {
    role: "bot", kind: "activity", tool: { name, ok, writes: [page] },
  });
  const rows = linkedRows(store, () => undefined);
  const preview = async (threadId: string, phone = false) => {
    const fetch = linkedFetch(root, "", {
      threadId, messages: target => rows(threadId, target), own: threadId !== group.threadId,
      who: phone ? { from: "phone", id: "test-phone" } : { from: "app" }, phoneSession: phone,
    });
    return (await fetch("/api/threads/" + threadId + "/linked-file?path=" + encodeURIComponent(page), { redirect: "manual" })).status;
  };
  return { thread: bot.threadId, group: group.threadId, other: other.threadId, say, work, preview };
}

it.each(["Write", "Edit", "Copy"])("keeps an unlinked %s from an unrelated finished task out of a new conversation turn", async name => {
  const { thread, say, work, preview } = setup();
  say(thread, "Check the menu layout for yourself.");
  work(thread, name, true);
  say(thread, "What's on my list?");
  expect(await preview(thread)).toBe(404);
});

it("does not add a private working page to a phone's ordinary chat history", async () => {
  const { thread, say, work, preview } = setup();
  say(thread, "Draft the menu but keep it for yourself.");
  work(thread, "Write", true);
  say(thread, "Thanks.");
  expect(await preview(thread, true)).toBe(404);
});

it("does not carry a write over to the other bot", async () => {
  const { thread, other, say, work, preview } = setup();
  say(thread, "Try a menu.");
  work(thread, "Write", true);
  say(other, "Hello.");
  expect(await preview(other)).toBe(404);
});

it("leaves group tool work out of previews on both clients", async () => {
  const { group, say, work, preview } = setup();
  say(group, "Try a menu.");
  work(group, "Write", true);
  expect(await Promise.all([preview(group), preview(group, true)])).toEqual([404, 404]);
});

it("a failed write creates no preview", async () => {
  const { thread, say, work, preview } = setup();
  say(thread, "Try a menu.");
  work(thread, "Write", false);
  expect(await preview(thread)).toBe(404);
});

it.each(["teammate", "guest"])("adds no running page to a shared group's %s view", reader => {
  const store = new Store(() => ({ instanceId: "claude", model: "opus" }));
  const bot = store.createBot({ name: "Pine" }, { seedMessages: false });
  const group = store.createGroup("Camp", [bot.id]);
  const id = reader === "guest" ? "visitor-" + "g".repeat(22) : "member";
  store.appendMessage(group.threadId, { role: "user", kind: "text", text: "Hello", author: { kind: "person", name: reader, id } });
  const file = join(botFiles({ "map.html": "<p>route</p>" }), "map.html");
  const read = linkedRows(store, () => "[Route](<" + file + ">)");
  store.appendMessage(group.threadId, { role: "bot", kind: "activity", tool: { name: "Write", ok: true, writes: [file] } });
  expect([...read(group.threadId, file)]).toEqual([]);
});
