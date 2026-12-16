import { afterEach, expect, it, vi } from "vitest";

import type { Message } from "./store.ts";

const QUESTION = "what port is in the server config?";
const selection = { instanceId: "claude", model: "opus", effort: "max" as const };

let close: Array<() => void> = [];
afterEach(() => {
  for (const shut of close) shut();
  close = [];
});

// One server lifetime: every module this path keeps state in is loaded anew, over the same data folder.
async function boot() {
  vi.resetModules();
  const [{ Store }, queue, { foldPeerQueuedSends }, { recoverQuickAsks }, { bootRowsNow }, { closeMessageDb }] = await Promise.all([
    import("./store.ts"),
    import("./steer-queue.ts"),
    import("./peer-user-reply.ts"),
    import("./quick-ask.ts"),
    import("./testing/boot-rows.ts"),
    import("./message-db.ts"),
  ]);
  const store = new Store(() => selection);
  queue.initializeSteerQueue(store);
  const dispatched: Array<{ threadId: string; prompt: string; id?: string; folded: string[] }> = [];
  // the bot's next queued turn starts and folds what may join it
  const drain = () => queue.drainSteeredMessages(store, (botId: string, threadId: string, prompt: string, userMessage: Message | null) => {
    const folded = foldPeerQueuedSends(store, botId, threadId, queue.queueMark(), true);
    dispatched.push({ threadId, prompt, id: userMessage?.id, folded });
    store.setActivity(botId, "working", threadId);
  });
  let open = true;
  const shut = () => {
    if (!open) return;
    open = false;
    store.flushSaves();
    closeMessageDb();
  };
  close.push(shut);
  // the process ends: every row and queued send is on disk
  async function end() {
    await new Promise((resolve) => setImmediate(resolve));
    shut();
  }
  const recover = (threadId: string) => recoverQuickAsks(store, Promise.resolve(bootRowsNow([threadId]).asks));
  return { store, drain, dispatched, end, recover };
}

it("recovers an older unanswered question once across two restarts, keeping the original row", async () => {
  const before = await boot();
  const { threadId } = before.store.createBot({}, { seedMessages: false });
  const answered = before.store.appendMessage(threadId, { role: "user", kind: "text", text: "Which branch?", quick: { state: "asked" } });
  before.store.appendMessage(threadId, { role: "bot", kind: "text", text: "main", quick: { state: "answer", askId: answered.id } });
  const pending = before.store.appendMessage(threadId, { role: "user", kind: "text", text: QUESTION, quick: { state: "asked" } });
  await before.end();

  const updated = await boot();
  await updated.recover(threadId);
  expect(updated.store.row(threadId, pending.id)?.quick?.state).toBe("handoff");
  await updated.end();

  const next = await boot();
  await next.recover(threadId);
  next.drain();
  expect(next.dispatched.filter(turn => turn.threadId === threadId)).toEqual([
    { threadId, prompt: QUESTION, id: pending.id, folded: [] },
  ]);
  expect(next.store.activePath(threadId).filter(row => row.text === QUESTION)).toHaveLength(1);
  await next.end();
});

it.each(["v1", "v2"] as const)("delivers a recovered question once across chat sync %s", async (sync) => {
  const life = await boot();
  const bot = life.store.createBot({ name: `sync-${sync}` }, { seedMessages: false });
  const threadId = bot.threadId;
  const first = life.store.appendMessage(threadId, { role: "user", kind: "text", text: "build the settings page" });
  const handed = life.store.appendMessage(threadId, { role: "user", kind: "text", text: QUESTION, quick: { state: "asked" }, takenBy: bot.id });
  await life.recover(threadId);
  const copies = life.store.messagesFor(threadId).map(({ takenBy: _takenBy, ...row }) => row);
  const liked = (row: Message): Message => ({ ...row, reactions: [...(row.reactions ?? []), { emoji: "👍", by: "user" }] });
  const likedId = sync === "v1" ? first.id : handed.id;
  if (sync === "v1") {
    const task = life.store.taskByThread(bot.id, threadId)!;
    life.store.adoptSyncedTask(bot.id, task, copies.map((row) => row.id === likedId ? liked(row) : row), life.store.activeLeaf(threadId));
  } else {
    life.store.applySyncChanges(bot.id, threadId, [{ cursor: 1, kind: "row", rowId: likedId, value: liked(copies.find((row) => row.id === likedId)!), conflict: false }]);
  }
  expect(life.store.row(threadId, likedId)?.reactions).toEqual([{ emoji: "👍", by: "user" }]);

  await life.recover(threadId);
  life.drain();
  expect(life.dispatched.filter(turn => turn.threadId === threadId)).toEqual([
    { threadId, prompt: QUESTION, id: handed.id, folded: [] },
  ]);
  await life.end();
});
