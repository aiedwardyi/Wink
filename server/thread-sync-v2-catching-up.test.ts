import { expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import { Store } from "./store.ts";
import { temp } from "./testing/thread-sync-v2-store-pcs.ts";
import { createThreadSyncV2Store } from "./thread-sync-v2-store.ts";

it("an answer that takes longer than one 30-second poll ends without 'Catching up on messages' when no other PC wrote", async () => {
  const folder = temp();
  const store = new Store(() => ({ instanceId: "test", model: "test" }));
  const bot = store.createBot({}, { seedMessages: false });
  const target = { botId: bot.id, botSyncId: "bot" };
  const chat = bot.threadId;
  let busy = false;
  const notices: string[] = [];
  const sync = createThreadSyncV2Store({
    store, dataDir: DATA_DIR, deviceId: "here", folder: () => folder, enabled: () => true,
    target: id => store.taskByThread(bot.id, id) ? target : null, bots: () => [target],
    running: () => busy, project: message => message, maintenance: () => {}, imported: () => {},
    catchingUp: id => { notices.push(id); },
  })!;
  try {
    store.appendMessage(chat, { role: "user", kind: "text", text: "first question" });
    store.appendMessage(chat, { role: "bot", kind: "text", text: "first answer" });
    await sync.flush(chat);
    // the second question: its answer is still being written when the poll comes round
    store.appendMessage(chat, { role: "user", kind: "text", text: "second question" });
    busy = true;
    await sync.poll();
    store.appendMessage(chat, { role: "bot", kind: "text", text: "second answer" });
    busy = false;
    await sync.settle(chat);
    expect(notices).toEqual([]);
  } finally {
    await sync.close();
  }
});
