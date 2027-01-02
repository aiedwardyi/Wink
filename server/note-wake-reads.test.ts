import { readFileSync } from "node:fs";
import { StatementSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";

import { hasUnreadReplyWake, unreadMail } from "./mail.ts";
import { activePathBack, applySyncedRows, ASK_BATCH, fillRowLists, firstSecretOnPath, insertMessage, lastStoredCompaction, listRowsOn, messageDatabase, onStoredPath, replaceThread, setActiveLeaf, stretchesUp, withMessageTransaction } from "./message-db.ts";
import { heldPaneNoteWaiting, isWakeNote, owedNotes, paneNoteWaiting, paneWakeEnabled, paneWakeStart, reportWake, wakeNoteWaiting } from "./pane-wake.ts";
import { Store, type Message } from "./store.ts";
import { countRows } from "./testing/count-rows.ts";
import { webhookWake } from "./webhook-work.ts";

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

it("checks an old held report without reading the parents of every line", () => {
  const { store, bot, threadId, task } = longChat([
    { id: "left", text: "Wrong branch" },
    { id: "end", parentId: "m5999", kind: "text", text: "Done" },
  ]);
  applySyncedRows(threadId, [{ ...store.row(threadId, "m101")!, kind: "note", text: "Report", reportIds: ["r1"] }]);
  task.paneNotesPendingIds = ["left", "m101"];
  const count = countRows();
  expect(heldPaneNoteWaiting(store, bot.id, threadId, () => true)).toBe(true);
  expect(store.onActivePath(threadId, ["end", "left", "m101", "gone"])).toEqual(new Set(["end", "m101"]));
  expect(count.rows).toBeLessThan(100);
  expect(store.loaded(threadId)).toBe(false);
});

const steps = () => Array.from({ length: 1_000 }, (_, i) => ({ id: `step${i}`, kind: "activity" as const, tool: { name: "Read", detail: { output: ["x".repeat(4_000)] } } }));

it("checks for a helper report across long steps without reading their output", () => {
  const { store, bot, threadId } = longChat([
    { id: "report", text: "Finished", reportIds: ["r1"] },
    ...steps(),
  ]);
  const count = countRows();
  expect(wakeNoteWaiting(store, bot.id, threadId)).toBe(true);
  expect(reportWake(store, bot.id, threadId)).toBe(true);
  expect(paneNoteWaiting(store, bot.id, threadId)).toBe(true);
  expect(count.rows).toBeLessThan(100);
  expect(store.loaded(threadId)).toBe(false);
});

it("looks only in the unfinished batch for lines missing from the note list", () => {
  const { store, bot, threadId } = longChat([{ id: "report", text: "Done" }, ...steps()]);
  const db = messageDatabase();
  const prepare = db.prepare.bind(db);
  const visited = new Set<number>();
  db.function("visit", (at) => { visited.add(Number(at)); return 1; });
  // Count the index entries SQLite visits, including the ones it never returns.
  vi.spyOn(db, "prepare").mockImplementation((sql) => prepare(sql.includes("FROM wake_rows")
    ? sql.replaceAll("SELECT rowid FROM messages WHERE ", "SELECT rowid FROM messages WHERE visit(rowid) AND ") : sql));
  expect(wakeNoteWaiting(store, bot.id, threadId)).toBe(true);
  expect(visited.size).toBeLessThan(ASK_BATCH);
});

it("forgets the old places of moved notes when a restored chat reuses them", () => {
  const notes = Array.from({ length: 2 * ASK_BATCH }, (_, i): Message => ({ id: `n${i}`, at: i, role: "bot", kind: "note", text: "Run" }));
  applySyncedRows("restored", notes);
  for (const note of notes) insertMessage("restored", note);
  const rows = notes.map((row, i): Message => ({ ...row, id: `step${i}`, kind: "activity" }));
  replaceThread("restored", rows, rows.at(-1)!.id);
  expect([...activePathBack("restored", undefined, {})!].map(row => row.id)).toEqual([]);
  expect(messageDatabase().prepare("SELECT 1 FROM wake_rows WHERE thread_id = 'restored'").get()).toBeUndefined();
});

it.each(["edited", "moved"])("leaves the old place of a note %s during the first fill out of the list", async (change) => {
  const db = messageDatabase();
  const note: Message = { id: change, role: "bot", kind: "note", text: "Report", at: 1 };
  applySyncedRows(change, [note]);
  const place = db.prepare("SELECT rowid FROM messages WHERE thread_id = ?").get(change)!.rowid;
  db.exec("DELETE FROM wake_rows; INSERT INTO wake_rows_unfilled SELECT MAX(rowid) FROM messages");
  await fillRowLists(async (step) => {
    const saved = listRowsOn(db, step);
    if (step.fill === "wake_rows") {
      if (change === "edited") applySyncedRows(change, [{ ...note, kind: "activity" }]);
      else insertMessage(change, note);
    }
    return saved;
  });
  expect(db.prepare("SELECT 1 FROM wake_rows WHERE thread_id = ? AND position = ?").get(change, place)).toBeUndefined();
});

it("checks a fresh report before the old lines while the lists fill", () => {
  const rows = Array.from({ length: 256 }, (_, i): Message => ({ id: `s${i}`, at: i, role: "bot", kind: "activity" }));
  applySyncedRows("old", rows);
  const db = messageDatabase();
  db.exec("INSERT INTO wake_rows_unfilled SELECT MAX(rowid) FROM messages");
  applySyncedRows("old", [{ id: "fresh", parentId: "s255", at: 256, role: "bot", kind: "note", text: "Finished" }], "fresh");
  const prepare = db.prepare.bind(db);
  const visited = new Set<string>();
  db.function("inspect_row", (json) => { visited.add(String(json)); return json; });
  vi.spyOn(db, "prepare").mockImplementation((sql) => prepare(sql
    .replaceAll("json_extract(json, '$.comm.peer')", "json_extract(inspect_row(json), '$.comm.peer')")
    .replaceAll("json_type(m.json, '$.parentId')", "json_type(inspect_row(m.json), '$.parentId')")));
  try {
    const first = () => activePathBack("old", undefined, {})![Symbol.iterator]().next().value;
    expect(first()?.id).toBe("fresh");
    expect(visited.size).toBeLessThan(ASK_BATCH);
    db.exec("INSERT INTO jumps_unread VALUES ('old')");
    applySyncedRows("old", [{ id: "after", parentId: "fresh", at: 257, role: "bot", kind: "activity" }], "after");
    expect(first()?.id).toBe("fresh");
    expect(onStoredPath("old", ["fresh"])).toEqual(new Set(["fresh"]));
    expect(visited.size).toBeLessThan(ASK_BATCH);
  } finally {
    db.exec("DELETE FROM wake_rows_unfilled; DELETE FROM jumps_unread WHERE thread_id = 'old'");
  }
});

it("does not search from the beginning for each parent stored after its child", () => {
  const rows = Array.from({ length: 256 }, (_, i): Message => ({ id: `s${i}`, parentId: i ? `s${i - 1}` : null, at: i, role: "bot", kind: i ? "activity" : "note" }));
  applySyncedRows("reverse", rows.reverse(), "s255");
  const db = messageDatabase();
  const prepare = db.prepare.bind(db);
  let visits = 0;
  const inspected = new Set<string>();
  db.function("inspect_step", (json) => { inspected.add(String(json)); return json; });
  vi.spyOn(db, "prepare").mockImplementation((sql) => {
    const statement = prepare(sql.replaceAll("json_extract(json, '$.comm.peer')", "json_extract(inspect_step(json), '$.comm.peer')"));
    if (!sql.includes("parent_position AS parent")) return statement;
    const all = statement.all.bind(statement);
    return Object.assign(statement, { all: (...args: Parameters<typeof all>) => new Proxy(all(...args), {
      get(target, key) {
        if (typeof key === "string" && /^\d+$/.test(key)) visits++;
        return Reflect.get(target, key);
      },
    }) });
  });
  expect(onStoredPath("reverse", ["s0"])).toEqual(new Set(["s0"]));
  expect(visits).toBeLessThan(rows.length * 16);
  expect([...activePathBack("reverse", undefined, {})!].map((row) => row.id)).toEqual(["s0"]);
  expect(inspected.size).toBeLessThan(ASK_BATCH);
});

it.each(["while older chats are rechecked", "once they are"])("finds a note 100 lines up a chat stored parent after child without reading every branch point, %s", (state) => {
  const rows = Array.from({ length: 2_000 }, (_, i): Message => ({ id: `r${i}`, parentId: i ? `r${i - 1}` : null, at: i, role: "bot", kind: "activity" }));
  rows[1_899] = { ...rows[1_899]!, kind: "note", text: "Finished" };
  const threadId = `reverse-${state.length}`;
  applySyncedRows(threadId, rows.toReversed(), "r1999");
  const db = messageDatabase();
  if (state.startsWith("while")) db.prepare("INSERT INTO jumps_unread VALUES (?)").run(threadId);
  try {
    const count = countRows();
    expect(activePathBack(threadId, undefined, {})![Symbol.iterator]().next().value?.id).toBe("r1899");
    expect(count.rows).toBeLessThan(600);
  } finally {
    db.prepare("DELETE FROM jumps_unread WHERE thread_id = ?").run(threadId);
  }
});

it.each([false, true])("asks for the next branch point by its place, with no sort and no whole scan (list unfinished: %s)", (unfilled) => {
  applySyncedRows("plans", [{ id: "p0", parentId: null, at: 0, role: "bot", kind: "text" }, { id: "p1", parentId: "p0", at: 1, role: "bot", kind: "text" }], "p1");
  const db = messageDatabase();
  const prepare = db.prepare.bind(db);
  const plans: string[] = [];
  vi.spyOn(db, "prepare").mockImplementation((sql) => {
    if (sql.includes("position") && sql.includes("parent")) for (const row of prepare(`EXPLAIN QUERY PLAN ${sql}`).iterate()) plans.push(String(row.detail));
    return prepare(sql);
  });
  const all = vi.spyOn(StatementSync.prototype, "all");
  expect([...stretchesUp("plans", "p1", 0, unfilled)]).not.toEqual([]);
  expect(all).not.toHaveBeenCalled();
  expect(plans.length).toBeGreaterThan(0);
  expect(plans.filter((plan) => /TEMP B-TREE|SCAN (?!CONSTANT)|messages_parent \(thread_id=\?\)/.test(plan))).toEqual([]);
});

it.each(["in order", "parent after child", "mixed"])("walks a long chat stored %s the same with and without its list of steps", (order) => {
  let seed = 7;
  const random = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
  const line = (i: number): Message => ({ id: `x${i}`, parentId: i ? `x${i - (i > 9 && !random(40) ? 1 + random(8) : 1)}` : null, at: i, role: "bot", kind: random(9) ? "text" : "launch", text: "x" });
  const rows = Array.from({ length: 6_000 }, (_, i) => line(i));
  const parents = new Map(rows.map((row) => [row.id, row.parentId]));
  const stored = order === "in order" ? rows : order === "mixed" ? rows.map((row) => [random(1e9), row] as const).sort((a, b) => a[0] - b[0]).map(([, row]) => row) : rows.toReversed();
  const threadId = `walk ${order}`;
  // another chat's lines stand in between
  for (let i = 0; i < stored.length; i += 500) {
    applySyncedRows(threadId, stored.slice(i, i + 500));
    applySyncedRows("between", [{ id: `${order}${i}`, parentId: null, at: i, role: "bot", kind: "text" }]);
  }
  const ids = messageDatabase().prepare("SELECT id FROM messages WHERE thread_id = ? AND rowid BETWEEN ? AND ? ORDER BY rowid DESC");
  const path: string[] = [];
  for (let id: string | null | undefined = "x5999"; id; id = parents.get(id)) path.push(id);
  for (const unfilled of [false, true]) {
    const walked = [...stretchesUp(threadId, "x5999", 0, unfilled)].flatMap(({ top, bottom }) => ids.all(threadId, bottom, top).map((row) => String(row.id)));
    expect(walked).toEqual(path);
  }
});

it("starts and skips a helper turn without rereading the steps above it", async () => {
  const { store, bot, threadId, task } = longChat([
    { id: "report", text: "Finished", reportIds: ["r1"], knownReport: true },
    ...steps(),
  ]);
  const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  const start = source.indexOf("skipped: (botId, threadId, refused)");
  const handlers = source.slice(start, source.indexOf("  admit:", start));
  const startTurn = vi.fn().mockResolvedValue({});
  const scope = { store, startTurn, isWakeNote, paneWakeStart, reportWake, webhookWake, joinedRoomThreads: new Set(), PANE_WAKE_PROMPT: "wake" };
  const scheduler = new Function("scope", `with (scope) { return ({ ${handlers} }); }`)(scope);
  const count = countRows();
  await scheduler.wake(bot.id, threadId, { rootId: null });
  expect(startTurn).toHaveBeenCalledWith(bot.id, "wake", expect.objectContaining({ webhook: false, rootStart: { kind: "scheduled", fireKey: "pane:report" } }));
  scheduler.skipped(bot.id, threadId);
  expect(task.paneNotesSkippedId).toBe("report");
  expect(count.rows).toBeLessThan(100);
});

it.each(["notes", "branches"])("syncs an older report without opening each step while %s are being indexed", (list) => {
  const { store, bot, threadId, task } = longChat([
    { id: "owed", text: "Still waiting", origin: "home" },
    ...steps(),
  ]);
  const db = messageDatabase();
  const prepare = db.prepare.bind(db);
  const visited = new Set<string>();
  db.function("inspect_output", (json) => { visited.add(String(json)); return json; });
  db.exec("DELETE FROM wake_rows; INSERT INTO wake_rows_unfilled SELECT MAX(rowid) FROM messages");
  if (list === "branches") db.prepare("INSERT INTO jumps_unread VALUES (?)").run(threadId);
  vi.spyOn(db, "prepare").mockImplementation((sql) => prepare(sql
    .replaceAll("json_extract(json, '$.comm.peer')", "json_extract(inspect_output(json), '$.comm.peer')")
    .replaceAll("json_type(m.json, '$.parentId')", "json_type(inspect_output(m.json), '$.parentId')")));
  try {
    expect(owedNotes(store, bot.id, threadId, "home")).toEqual(["owed"]);
    task.paneNotesDeliveredId = "step499";
    expect(owedNotes(store, bot.id, threadId, "home")).toEqual([]);
    expect(visited.size).toBeLessThan(100);
  } finally {
    db.exec("DELETE FROM wake_rows_unfilled");
    db.prepare("DELETE FROM jumps_unread WHERE thread_id = ?").run(threadId);
  }
});

it("holds only this PC's notes on the current branch before a sync", () => {
  const { store, bot, threadId, task } = longChat([
    { id: "old", text: "Already delivered", origin: "home" },
    { id: "mark", kind: "text", text: "Delivered" },
    { id: "owed", text: "Still waiting", origin: "home" },
    { id: "left", text: "Other branch", origin: "home" },
    { id: "peer", parentId: "owed", text: "Other PC", origin: "work" },
    ...steps(),
  ]);
  task.paneNotesDeliveredId = "mark";
  const count = countRows();
  expect(owedNotes(store, bot.id, threadId, "home")).toEqual(["owed"]);
  task.paneNotesSkippedId = "peer";
  expect(owedNotes(store, bot.id, threadId, "home")).toEqual([]);
  expect(count.rows).toBeLessThan(100);
  expect(store.loaded(threadId)).toBe(false);
});

it("follows a note replaced after its child, and stops at a missing parent", () => {
  const { store, bot, threadId } = longChat([
    { id: "older", text: "Earlier", origin: "home" },
    { id: "report", text: "First", origin: "home" },
    { id: "end", kind: "text", text: "Done" },
  ]);
  insertMessage(threadId, { ...store.row(threadId, "report")!, text: "Revised" });
  expect(owedNotes(store, bot.id, threadId, "home")).toEqual(["report", "older"]);
  messageDatabase().prepare("DELETE FROM messages WHERE thread_id = ? AND id = 'report'").run(threadId);
  expect(owedNotes(store, bot.id, threadId, "home")).toEqual([]);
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

it("asks for branch points in small pieces while a chat is rechecked, however many lines of other chats lie between", () => {
  const db = messageDatabase();
  const line = (id: string, parentId: string | null): Message => ({ id, at: 1, role: "bot", kind: "activity", parentId });
  const rows = Array.from({ length: 6_000 }, (_, i) => line(`s${i}`, i ? `s${i - 1}` : null));
  rows[5_849] = { ...rows[5_849]!, kind: "note", text: "Finished" };
  withMessageTransaction((transaction) => {
    const busy = transaction.prepare("INSERT INTO messages (thread_id, id, at, role, kind, json) SELECT 'busy', value ->> 'id', 1, 'bot', 'activity', value FROM json_each(?)");
    applySyncedRows("sparse", rows.slice(0, 5_800), undefined, transaction);
    for (let i = 5_800; i < 6_000; i++) {
      busy.run(JSON.stringify(Array.from({ length: 100 }, (_, n) => line(`b${i}-${n}`, null))));
      applySyncedRows("sparse", [rows[i]!], i === 5_999 ? "s5999" : undefined, transaction);
    }
  });
  db.prepare("INSERT INTO jumps_unread VALUES (?)").run("sparse");
  const prepare = vi.spyOn(db, "prepare");
  try {
    expect(activePathBack("sparse", undefined, {})![Symbol.iterator]().next().value?.id).toBe("s5849");
    // the read of every branch point of the chat
    expect(prepare.mock.calls.filter(([sql]) => sql.includes("LEFT JOIN messages p"))).toEqual([]);
  } finally {
    db.prepare("DELETE FROM jumps_unread WHERE thread_id = ?").run("sparse");
  }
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

it("finds the newest summary and the first secret card of a branch without reading the chat's parents", () => {
  const row = (id: string, parentId: string | null, kind: Message["kind"] = "text"): Message => ({ id, role: "bot", kind, at: 1, text: id, parentId });
  const rows = [row("r0", null), row("early", "r0", "secret"), row("summary", "early", "compaction"), row("late", "summary", "secret"), row("r1", "late")];
  for (let i = 2; i < 2_000; i++) rows.push(row(`r${i}`, `r${i - 1}`));
  rows.push(row("side", "r1", "compaction"), row("side-card", "side", "secret"), row("end", "r1999"));
  applySyncedRows("finds", rows, "end");
  const read = countRows();
  expect(lastStoredCompaction("finds")?.id).toBe("summary");
  expect(firstSecretOnPath("finds", "end", () => true)?.id).toBe("early");
  expect(firstSecretOnPath("finds", "end", (card) => card.id === "side-card")).toBeUndefined();
  expect(read.rows).toBeLessThan(60);
  vi.restoreAllMocks();
  setActiveLeaf("finds", "side-card");
  expect(lastStoredCompaction("finds")?.id).toBe("side");
  expect(firstSecretOnPath("finds", "side-card", () => true)?.id).toBe("early");
});
