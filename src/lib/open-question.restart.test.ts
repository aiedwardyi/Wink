import { expect, it } from "vitest";
import { DATA_DIR } from "../../server/config.ts";
import { Store, type Message } from "../../server/store.ts";
import { pc, temp } from "../../server/testing/thread-sync-v2-store-pcs.ts";
import { createThreadSyncV2Store, type LivePacketBatch } from "../../server/thread-sync-v2-store.ts";
import { walkVisible } from "./open-question";

// Another PC's lines come in while a bot answers here, and Wink restarts before the answer ends. The window opens, then sync goes on.
it.each([["the poll", "before the start"], ["the next line", "before the start"], ["the poll", "after the start"], ["the next line", "after the start"]])("the window gets the other PC's lines after a restart in the middle of an answer, by %s, page read %s", async (way, read) => {
  const late = read === "after the start";
  const folder = temp();
  const store = new Store(() => ({ instanceId: "test", model: "test" }));
  const bot = store.bots[0] ?? store.createBot({}, { seedMessages: false });
  const target = { botId: bot.id, botSyncId: "bot" };
  const { threadId } = store.createTask(bot.id, "Chat", true)!;
  let busy = false;
  let painted = Promise.resolve();
  const open = () => createThreadSyncV2Store({
    store, dataDir: DATA_DIR, deviceId: "here", folder: () => folder, enabled: () => true,
    target: (id: string) => store.taskByThread(bot.id, id) ? target : null, bots: () => [target],
    running: (id: string) => busy && id === threadId, project: (message: Message) => message, imported: () => {}, maintenance: () => {},
    painted: () => painted,
  } as Parameters<typeof createThreadSyncV2Store>[0])!;
  let sync = open();
  // What index.ts tells the window, and what the window keeps of it.
  let shown = new Map<string, Message>();
  let leaf: string | null = null;
  const page = () => {
    shown = new Map(store.activePath(threadId).map((row) => [row.id, structuredClone(row)]));
    leaf = store.activeLeaf(threadId);
  };
  store.onChange((change) => {
    if (!("threadId" in change) || change.threadId !== threadId) return;
    if (change.type === "message" && !(change as { beside?: boolean }).beside) {
      shown.set(change.message.id, structuredClone(change.message));
      if (!(change as { imported?: boolean }).imported) leaf = change.message.id;
    }
    if (change.type === "message.patch" && shown.has(change.message.id)) shown.set(change.message.id, structuredClone(change.message));
    if (change.type === "thread") leaf = change.activeLeafId;
  }, async () => page());
  // The window's own code draws from what it was told.
  const onScreen = () => walkVisible([...shown.values()] as Parameters<typeof walkVisible>[0], leaf!, false).map((row) => row.text);
  try {
    const say = (role: "user" | "bot", text: string) => store.appendMessage(threadId, { role, kind: "text", text });
    say("user", "first question");
    say("bot", "first answer");
    await sync.flush(threadId);
    const other = pc(folder, "other");
    await other.call("ingest", { batch: sync.localPackets(threadId, 0) as LivePacketBatch });
    say("user", "asked here");
    busy = true;
    say("bot", "half of the answer here");
    await other.call("append", { threadId, role: "user", text: "asked on the other PC" });
    await other.call("append", { threadId, role: "bot", text: "answered on the other PC" });
    await sync.ingestLivePackets(await other.call<LivePacketBatch>("packets", { threadId }));

    await sync.close();
    busy = false;
    if (!late) page();
    let paint = () => {};
    painted = new Promise((done) => { paint = done; });
    sync = open();
    if (late) {
      if (way === "the poll") {
        sync.start();
        await sync.flush(threadId);
      }
      page();
    }
    paint();
    if (way === "the poll") {
      if (!late) sync.start();
      await painted;
      await sync.poll();
      sync.stop();
    } else {
      await sync.pull(threadId);
      say("user", "typed after the restart");
      busy = true;
      say("bot", "answered after the restart");
      busy = false;
      await sync.settle(threadId);
    }
    for (let i = 0; i < 10; i++) await new Promise((done) => setImmediate(done));
    const chat = store.activePath(threadId).map((row) => row.text);
    expect(chat).toContain("answered on the other PC");
    expect(onScreen()).toEqual(chat);
  } finally {
    await sync.close();
  }
});
