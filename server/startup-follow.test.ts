import { readFileSync } from "node:fs";
import ts from "typescript";
import { beforeEach, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { applySyncedRows } from "./message-db.ts";
import { notesThreadIds } from "./notes-thread.ts";
import { saveOnStartup } from "./save-defer.ts";
import { Store, type BotRecord, type Message, type StoreChange } from "./store.ts";
import { removeTestData } from "./testing/test-home.ts";

beforeEach(() => removeTestData(DATA_DIR));

const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const between = (from: string, to: string) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));
const open = () => new Store(() => ({ instanceId: "claude", model: "opus" }), { coalesceSaves: true });

// Run the startup loop and its bot listener without starting the server.
function boot(store: Store, { active = new Set<string>(), skipped = [], connected = false }: {
  active?: Set<string>; skipped?: string[]; connected?: boolean;
} = {}) {
  const sideThreadIds = vi.fn(() => new Set([...skipped, ...notesThreadIds(store.bots)]));
  const broadcast = vi.fn();
  const wireBot = ({ id, threadId }: BotRecord) => ({ id, threadId });
  const publicBot = vi.fn(async (bot: BotRecord) => ({
    ...wireBot(bot), activeLeafId: store.activeLeaf(bot.threadId), messages: store.messagesFor(bot.threadId).slice(-200),
  }));
  const deps = {
    store, sideThreadIds, broadcast, wireBot, publicBot, saveOnStartup, sseClients: new Set(connected ? ["client"] : []),
    startupTiming: { mark: vi.fn() }, paneWake: { reconcile: vi.fn() },
    botHasActiveTurn: (id: string) => active.has(id),
  };
  const code = [
    between("let followingAtStartup", "store.onChange((change) => {"),
    "store.onChange((change) => { switch (change.type) {",
    between('    case "bot": {\n      const bot = store.bot(change.botId);', '    case "bot.deleted":'),
    "} });",
    between('startupTiming.mark("boot.newestChat")', 'startupTiming.mark("boot.routinesStart")'),
  ].join("\n");
  const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
  new Function(...Object.keys(deps), js)(...Object.values(deps));
  return { sideThreadIds, broadcast, publicBot };
}

it("skips side chat discovery on a fresh start", () => {
  const store = open();
  const { sideThreadIds, broadcast } = boot(store);
  expect(sideThreadIds).not.toHaveBeenCalled();
  expect(broadcast).not.toHaveBeenCalled();
});

it("leaves a single chat and a bot starting a turn alone without building the skip list", () => {
  const seed = open();
  const single = seed.createBot({}, { seedMessages: false });
  const active = seed.createBot({}, { seedMessages: false });
  const other = seed.createTask(active.id, "Other", false)!;
  seed.appendMessage(other.threadId, { role: "user", kind: "text", text: "later" });
  const store = open();
  const { sideThreadIds, broadcast } = boot(store, { active: new Set([active.id]) });
  expect(sideThreadIds).not.toHaveBeenCalled();
  expect(broadcast).not.toHaveBeenCalled();
  expect(store.bot(active.id)?.threadId).toBe(active.threadId);
  expect(store.loaded(single.threadId)).toBe(false);
  expect(store.loaded(other.threadId)).toBe(false);
});

it("sends the opening page to a connected client after dropping an empty chat", async () => {
  const store = open();
  const { id, threadId } = store.createBot({}, { seedMessages: false });
  const newer = store.createTask(id, "Newer", false)!.threadId;
  const line = store.appendMessage(newer, { role: "user", kind: "text", text: "hello" });
  const events: StoreChange[] = [];
  store.onChange(change => events.push(change));
  const { broadcast } = boot(store, { connected: true });
  expect(events).toEqual([{ type: "thread.deleted", threadId }, { type: "bot", botId: id, switched: true }]);
  await Promise.resolve();
  expect(broadcast).toHaveBeenCalledExactlyOnceWith({ kind: "bot", bot: { id, threadId: newer, activeLeafId: line.id, messages: [line] } });
});

it("switches a chat at the start without reading it, and projects the newest page at a live switch", async () => {
  const seed = open();
  const { id, threadId } = seed.createBot({}, { seedMessages: false });
  seed.appendMessage(threadId, { role: "user", kind: "text", text: "older", at: 1 });
  const newer = seed.createTask(id, "Newer", false)!.threadId;
  const rows = Array.from({ length: 6000 }, (_, i): Message => ({
    id: String(i), parentId: i ? String(i - 1) : null, role: "user", kind: "text", text: "line", at: 10 + i,
  }));
  const card = { title: "Approval", subtitle: "Continue?", requestId: "pending", options: ["Yes"] };
  rows[2] = { ...rows[2]!, role: "bot", kind: "options", card };
  applySyncedRows(newer, rows, "5998");
  seed.setResumeCursor(id, "claude", "saved", newer);
  const notes = seed.createTask(id, "Notes", false, { id: "group", name: "Group" })!;
  const room = seed.createTask(id, "Room", false)!;
  const routine = seed.createTask(id, "Run", false)!;
  for (const task of [notes, room, routine]) seed.appendMessage(task.threadId, { role: "user", kind: "text", text: "last", at: 9000 });
  const store = open();
  const events: StoreChange[] = [];
  store.onChange(change => events.push(change));
  const skipped = [room.threadId, routine.threadId];
  const { sideThreadIds, broadcast, publicBot } = boot(store, { skipped });
  expect(sideThreadIds).toHaveBeenCalledTimes(1);
  expect(events).toEqual([{ type: "bot", botId: id, switched: true }]);
  expect(publicBot).not.toHaveBeenCalled();
  expect(broadcast).toHaveBeenCalledExactlyOnceWith({ kind: "bot", bot: { id, threadId: newer } });
  expect(store.loaded(newer)).toBe(false);
  expect(store.activeLeaf(newer)).toBe("5998");
  expect(store.row(newer, "2")?.card).toEqual(card);
  for (const other of [threadId, ...skipped, notes.threadId]) expect(store.loaded(other)).toBe(false);

  const restarted = open();
  expect(restarted.bot(id)).toMatchObject({ threadId: newer, resumeCursors: { claude: "saved" } });
  expect(restarted.tasks(id)).toHaveLength(5);
  expect(boot(restarted, { skipped }).broadcast).not.toHaveBeenCalled();
  expect(restarted.loaded(newer)).toBe(false);

  store.emit({ type: "bot", botId: id, switched: true });
  await Promise.resolve();
  expect(publicBot).toHaveBeenCalledTimes(1);
  expect(broadcast).toHaveBeenLastCalledWith({ kind: "bot", bot: expect.objectContaining({ activeLeafId: "5998", messages: rows.slice(-200) }) });
});
