import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import type { RuntimeEvent, SendTurnInput } from "./contracts.ts";
import { Store, type Message, type RowMark } from "./store.ts";
import { evalSlice, sliceBetween } from "./testing/source-slice.ts";
import { pc, temp } from "./testing/thread-sync-v2-store-pcs.ts";
import { createThreadSyncV2Store, type LivePacketBatch } from "./thread-sync-v2-store.ts";
import { turnLeftovers } from "./turn-leftovers.ts";
import { bindVoiceTurn, voiceAnswer, voiceTurn } from "./voice-answer.ts";

const rowsOfTurn = (store: Store, sync: NonNullable<ReturnType<typeof createThreadSyncV2Store>>, roomThreadId: string, start: RowMark) => evalSlice<readonly Message[]>({
  store, roomThreadId, start, member: undefined, threadSyncGate: { enabled: true },
  otherWriter: (threadId: string, id: string) => { const writer = sync.messageWriter(threadId)(id); return writer === "here" ? null : writer; },
}, "return " + sliceBetween(readFileSync(new URL("./index.ts", import.meta.url), "utf8"), "store.rowsSince(roomThreadId, start)", ").filter(row => !paneNoteTurnThreads", "server/index.ts"), "rowsOfTurn");

// A call on this PC asks the bot. While the bot works, the other PC writes one row in the same chat.
it.each(["nothing", "a helper's note", "a typed line", "another bot's reply", "the bot's own answer"])("the call reads out the answer when the other PC adds %s meanwhile", async (what) => {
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
    store.appendMessage(threadId, { role: "user", kind: "text", text: "first question" });
    store.appendMessage(threadId, { role: "bot", kind: "text", text: "first answer" });
    await sync.flush(threadId);
    const other = pc(folder, "other");
    await other.call("ingest", { batch: sync.localPackets(threadId, 0) as LivePacketBatch });

    const text = "How many are open?";
    const ask = store.appendMessage(threadId, { role: "user", kind: "text", text, sendId: "openai-1234567890", call: { id: "c-0123456789ab", order: true } });
    const input = { threadId, text, model: "test" } as SendTurnInput;
    bindVoiceTurn(input, bot.id, ask, text, () => true);
    const order = input[voiceTurn]!;
    const mark = store.rowMark(threadId);
    busy = true;
    const rows: Record<string, { role: "user" | "bot"; text: string; patch?: Partial<Message> } | undefined> = {
      "a helper's note": { role: "bot", text: "Helper done", patch: { kind: "note" } },
      "a typed line": { role: "user", text: "typed on the other PC" },
      "another bot's reply": { role: "bot", text: "Mira: 4 and 7", patch: { comm: { groupId: "", withBotId: "x", withName: "Mira", withColor: "", peer: "reply", taskId: "job", mailKey: "job:reply:thread" } } },
      "the bot's own answer": { role: "bot", text: "answered on the other PC" },
    };
    if (rows[what]) {
      await other.call("append", { threadId, ...rows[what] });
      await sync.ingestLivePackets(await other.call<LivePacketBatch>("packets", { threadId }));
    }
    const answer = store.appendMessage(threadId, { role: "bot", kind: "text", text: "Seventeen are open.", replyTurnId: "turn", replySource: "final_answer" } as Omit<Message, "id" | "at">);
    order.items.add("item");
    order.finals.set(answer.id, "Seventeen are open.");
    const event = { type: "turn.completed", ok: true, provider: "codex", threadId, turnId: "turn", [voiceTurn]: order } as unknown as Extract<RuntimeEvent, { type: "turn.completed" }>;
    // index.ts, turn.completed: the rows of this turn, then voiceAnswer(store, event, turnRows)
    expect(voiceAnswer(store, event, rowsOfTurn(store, sync, threadId, mark))?.answerIds).toEqual([answer.id]);
  } finally {
    await sync.close();
  }
});

// Both bots answer in one chat at the same time, each on its own PC. The other one promises something.
it("does not file the other PC's promise as something this PC's bot still owes", async () => {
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
    store.appendMessage(threadId, { role: "user", kind: "text", text: "first question" });
    store.appendMessage(threadId, { role: "bot", kind: "text", text: "first answer" });
    await sync.flush(threadId);
    const other = pc(folder, "other");
    await other.call("ingest", { batch: sync.localPackets(threadId, 0) as LivePacketBatch });
    await other.call("append", { threadId, role: "user", text: "How is the build?" });
    const before = (await other.call<LivePacketBatch>("packets", { threadId })).packets.at(-1)!.seq;
    await sync.ingestLivePackets(await other.call<LivePacketBatch>("packets", { threadId }));

    const ask = store.appendMessage(threadId, { role: "user", kind: "text", text: "What is the date?" });
    const mark = store.rowMark(threadId);
    busy = true;
    await other.call("append", { threadId, role: "bot", text: "I'll run the whole build again and send you the numbers." });
    await sync.ingestLivePackets(await other.call<LivePacketBatch>("packets", { threadId, after: before }));
    store.appendMessage(threadId, { role: "bot", kind: "text", text: "It is Tuesday." });
    // index.ts, fileTurnLeftovers at the end of a turn
    expect(turnLeftovers([ask, ...rowsOfTurn(store, sync, threadId, mark)]).filter((left) => left.promise).map((left) => left.ask)).toEqual([]);
  } finally {
    await sync.close();
  }
});
