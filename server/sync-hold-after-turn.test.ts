import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { Store, type Message } from "./store.ts";
import { syncHold } from "./sync-hold.ts";
import { pc, temp } from "./testing/thread-sync-v2-store-pcs.ts";
import { createThreadSyncV2Store, type LivePacketBatch } from "./thread-sync-v2-store.ts";

// GET /api/catching-up in index.ts, the only thing the window asks: 1.0.360 also asks the hold.
const asksHold = readFileSync(new URL("./index.ts", import.meta.url), "utf8").includes("|| syncHold.until(threadId) === \"caught-up\")");

// Drive lists a new line of the other PC while a bot answers here, and the 30-second check reads it during the answer.
it("does not say 'Catching up on messages' after an answer when all lines are here", async () => {
  const folder = temp();
  const store = new Store(() => ({ instanceId: "test", model: "test" }));
  const bot = store.bots[0] ?? store.createBot({}, { seedMessages: false });
  const target = { botId: bot.id, botSyncId: "bot" };
  const { threadId } = store.createTask(bot.id, "Chat", true)!;
  let busy = false;
  const sync = createThreadSyncV2Store({
    store, dataDir: DATA_DIR, deviceId: "here", folder: () => folder, enabled: () => true,
    target: (id: string) => store.taskByThread(bot.id, id) ? target : null, bots: () => [target],
    running: (id: string) => busy && id === threadId, project: (message: Message) => message, imported: () => {}, maintenance: () => {},
  } as Parameters<typeof createThreadSyncV2Store>[0])!;
  try {
    const say = (role: "user" | "bot", text: string) => store.appendMessage(threadId, { role, kind: "text", text });
    say("user", "first question");
    say("bot", "first answer");
    await sync.flush(threadId);
    const other = pc(folder, "other");
    await other.call("ingest", { batch: sync.localPackets(threadId, 0) as LivePacketBatch });
    say("user", "asked here");
    busy = true;
    await other.call("append", { threadId, role: "user", text: "asked on the other PC" });
    await other.call("flush", { threadId });
    const dir = join(folder, "threads-v2", "bot", threadId);
    const files = new Map(readdirSync(dir).filter((writer) => writer !== sync.writerId).map((writer) => {
      const bytes = readFileSync(join(dir, writer, "head.json"));
      const at = new Date().toISOString();
      return [`threads-v2/bot/${threadId}/${writer}/head.json`, [{ id: writer, name: "head.json", md5Checksum: createHash("md5").update(bytes).digest("hex"), modifiedTime: at, createdTime: at }]] as const;
    }));
    syncHold.feed(folder, files as never, { writerId: sync.writerId, deviceId: "here" } as never);
    await sync.poll();
    say("bot", "answered here");
    busy = false;
    await sync.settle(threadId);
    const says = () => Boolean(sync.piled(threadId) || (asksHold && syncHold.until(threadId) !== undefined));
    const lines = () => store.activePath(threadId).map((row) => row.text);
    const after = { says: says(), here: lines().includes("asked on the other PC") };
    await sync.poll();
    expect({ says: says(), here: lines().includes("asked on the other PC") }).toEqual({ says: false, here: true });
    // Until that next check, up to 30 seconds later:
    expect(after.says, `lines here: ${after.here}`).toBe(false);
  } finally {
    await sync.close();
    syncHold.reset();
  }
});
