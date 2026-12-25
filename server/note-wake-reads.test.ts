import { afterEach, expect, it, vi } from "vitest";

import { hasUnreadReplyWake, unreadMail } from "./mail.ts";
import { applySyncedRows } from "./message-db.ts";
import { heldPaneNoteWaiting, paneNoteWaiting, paneWakeEnabled, reportWake } from "./pane-wake.ts";
import { Store, type Message } from "./store.ts";
import { countRows } from "./testing/count-rows.ts";

afterEach(() => vi.restoreAllMocks());

const fresh = () => new Store(() => ({ instanceId: "claude", model: "opus" }));

function longChat(tail: Array<Partial<Message> & { id: string }>) {
  const setup = fresh();
  const bot = setup.createBot({}, { seedMessages: false });
  setup.patchBot(bot.id, { shareTerminalWithChat: false });
  const rows = Array.from({ length: 6_000 }, (_, i): Message => ({ id: `m${i}`, at: i, role: i % 6 ? "bot" : "user", kind: "text", text: `line ${i}`, parentId: i ? `m${i - 1}` : null }));
  for (const row of tail) rows.push({ at: rows.length, role: "bot", kind: "note", parentId: rows.at(-1)!.id, ...row });
  applySyncedRows(bot.threadId, rows);
  const store = fresh();
  store.setActiveLeaf(bot.threadId, tail.at(-1)!.id);
  const reopened = fresh();
  return { store: reopened, bot: reopened.bot(bot.id)!, threadId: bot.threadId, task: reopened.taskByThread(bot.id, bot.threadId)! };
}

it("reads a long chat's tail, not the chat, to wake for a helper's note", () => {
  const { store, bot, threadId, task } = longChat([
    { id: "held", text: "Held report", reportIds: ["r0"] },
    { id: "delivered", text: "Delivered note" },
    { id: "report", text: "Fresh report", reportIds: ["r1"] },
  ]);
  task.paneNotesDeliveredId = "delivered";
  task.paneNotesPendingIds = ["held"];
  const count = countRows();
  expect(paneNoteWaiting(store, bot.id, threadId)).toBe(true);
  expect(paneWakeEnabled(store, bot.id, threadId)).toBe(true);
  expect(reportWake(store, bot.id, threadId)).toBe(true);
  expect(heldPaneNoteWaiting(store, bot.id, threadId, (row) => row.id === "held")).toBe(true);
  expect(count.rows).toBeLessThan(200);
  expect(store.loaded(threadId)).toBe(false);
});

it("does not read the chat for a held note that left its path", () => {
  const { store, bot, threadId, task } = longChat([
    { id: "left", text: "Report on the old version", reportIds: ["r0"] },
    { id: "kept", parentId: "m5999", role: "user", kind: "text", text: "Another way" },
    { id: "report", text: "Fresh report", reportIds: ["r1"] },
  ]);
  task.paneNotesPendingIds = ["left"];
  const count = countRows();
  expect(reportWake(store, bot.id, threadId)).toBe(true);
  expect(heldPaneNoteWaiting(store, bot.id, threadId, () => true)).toBe(false);
  expect(count.rows).toBeLessThan(200);
  expect(store.loaded(threadId)).toBe(false);
});

it("walks a long path back a run of rows at a time, past flat rows and side branches", () => {
  const bot = fresh().createBot({}, { seedMessages: false });
  const line = (id: string, parentId?: string | null): Message => ({ id, at: 1, role: "bot", kind: "text", text: id, ...(parentId !== undefined && { parentId }) });
  const flat = Array.from({ length: 1_000 }, (_, i) => line(`f${i}`));
  const linked = Array.from({ length: 1_000 }, (_, i) => line(`l${i}`, i ? `l${i - 1}` : "f999"));
  // every fifth line is on a version the chat left, and one block was stored after the lines below it
  const side = linked.flatMap((row, i) => (i % 5 ? [row] : [row, line(`s${i}`, row.id)]));
  applySyncedRows(bot.threadId, [...flat, ...side.slice(600), ...side.slice(0, 600)]);
  fresh().setActiveLeaf(bot.threadId, "l999");
  const store = fresh();
  const count = countRows();
  const back = [...store.activePathBack(bot.threadId)].map((row) => row.id);
  expect(count.statements).toBeLessThan(40);
  expect(store.loaded(bot.threadId)).toBe(false);
  expect(back).toEqual([...flat, ...linked].map((row) => row.id).reverse());
});

it("sees a row changed while a long path is walked", () => {
  const { store, threadId } = longChat([{ id: "end", text: "Noted" }]);
  const back = store.activePathBack(threadId)[Symbol.iterator]();
  for (let i = 0; i < 100; i++) back.next();
  const next = fresh().row(threadId, "m5900")!;
  applySyncedRows(threadId, [{ ...next, text: "edited" }]);
  expect(back.next().value).toMatchObject({ id: "m5900", text: "edited" });
});

it("reads unread replies by key", () => {
  const reply = (id: string, state?: "read"): Partial<Message> & { id: string } => ({ id, kind: "activity", text: "Audit done", comm: { peer: "reply", mailKey: id, taskId: id, groupId: "g", withBotId: "b", withName: "Rook", withColor: "#888888", wake: true, ...(state && { read: { state, via: "tool", turnId: "t", at: 1 } }) } });
  const { store, threadId, task } = longChat([reply("read", "read"), reply("left"), { ...reply("mail"), parentId: "read" }, { id: "end", kind: "text", text: "Noted" }]);
  task.mailUnread = ["read", "left", "mail", "gone"];
  const count = countRows();
  expect(unreadMail(store, threadId).map((row) => row.id)).toEqual(["mail"]);
  expect(hasUnreadReplyWake(store, threadId)).toBe(true);
  expect(count.rows).toBeLessThan(200);
  expect(store.loaded(threadId)).toBe(false);
});
