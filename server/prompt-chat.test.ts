import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";

import { WARM_ROW_CAP } from "./cold-thread.ts";
import { applySyncedRows, closeMessageDb, insertMessage, messageDatabase, onKeptPath, promptRowsFor } from "./message-db.ts";
import { promptChat, saveNextPrompt, savePromptRows } from "./prompt-chat.ts";
import { sortRows } from "../shared/path-rows.ts";
import { Store, type Message } from "./store.ts";
import { countRows } from "./testing/count-rows.ts";
import { madeUpChat } from "./testing/made-up-chats.ts";

afterEach(() => vi.restoreAllMocks());

const fresh = () => new Store(() => ({ instanceId: "claude", model: "opus" }));
const line = (id: string, parentId: string, text = id): Message => ({ id, at: Date.now(), parentId, role: "user", kind: "text", text });

/** Sixteen lines, a summary up to the line `covered`, the rows kept for the next start and a line sent after that. */
function longChat(covered = 3) {
  const store = fresh();
  const { threadId, tasks } = store.createBot({}, { seedMessages: false });
  const rows = Array.from({ length: 16 }, (_, n) => store.appendMessage(threadId, n % 2 ? { role: "bot", kind: "text", text: `answer ${n}` } : { role: "user", kind: "text", text: `ask ${n}` }));
  const summary = store.appendMessage(threadId, { role: "bot", kind: "compaction", compaction: { v: 1, summary: "They run a flower shop.", coveredThroughId: rows[covered]!.id, firstKeptId: null, contextWindow: 200_000, estimatedTokensBefore: 1_000, sourceMessageCount: covered + 1 } });
  savePromptRows(threadId, store.activePath(threadId), store.messagesFor(threadId));
  const sent = store.appendMessage(threadId, { role: "user", kind: "text", text: "now" });
  return { threadId, rows, summary, sent, turn: { sent: sent.id, skip: new Set<string>(), task: tasks![0]!, packet: null } };
}

it("skips a cold chat, a chat without summaries and a cut already kept on an earlier turn", () => {
  const store = fresh();
  const { threadId } = store.createBot({}, { seedMessages: false });
  const rows = Array.from({ length: WARM_ROW_CAP + 1 }, (_, i) => ({ ...line("m" + i, "m" + (i - 1)), parentId: i ? "m" + (i - 1) : null }));
  applySyncedRows(threadId, rows, rows.at(-1)!.id);
  const warm = fresh();
  const cold = fresh();
  saveNextPrompt(cold, threadId);
  expect(cold.loaded(threadId)).toBe(false);
  const messages = warm.messagesFor(threadId);
  sortRows(messages, 0);
  warm.activePath(threadId);
  warm.appendMessage(threadId, { role: "bot", kind: "text", text: "new" });
  const project = vi.spyOn(warm, "activePath");
  let reads = 0;
  for (const row of messages) {
    const { kind, id } = row;
    Object.defineProperties(row, { kind: { get() { reads++; return kind; } }, id: { get() { reads++; return id; } } });
  }
  saveNextPrompt(warm, threadId);
  expect.soft(reads).toBeLessThan(10);
  expect.soft(project).not.toHaveBeenCalled();
  warm.appendMessage(threadId, { role: "bot", kind: "compaction", compaction: { v: 1, summary: "Kept", coveredThroughId: "m4", firstKeptId: null, contextWindow: 200_000, estimatedTokensBefore: 1_000, sourceMessageCount: 5 } });
  saveNextPrompt(warm, threadId);
  expect(promptRowsFor(threadId)).toBe("m4");
  warm.appendMessage(threadId, { role: "bot", kind: "text", text: "done" });
  warm.activePath(threadId);
  reads = 0;
  saveNextPrompt(warm, threadId);
  expect(reads).toBeLessThan(10);
  for (const compaction of [{}, { v: 1, summary: "Lost", coveredThroughId: "other", firstKeptId: null, contextWindow: 200_000, estimatedTokensBefore: 1_000, sourceMessageCount: 5 }]) {
    warm.appendMessage(threadId, { role: "bot", kind: "compaction", compaction });
    warm.activePath(threadId);
    reads = 0;
    saveNextPrompt(warm, threadId);
    expect.soft(reads).toBeLessThan(10);
    expect(promptRowsFor(threadId)).toBe("m4");
  }
});

it.each(["sibling", "missing root"])("does not keep searching an incomplete branch (%s)", (kind) => {
  const { threadId } = fresh().createBot({}, { seedMessages: false });
  const rows = Array.from({ length: WARM_ROW_CAP + 1 }, (_, i) => ({ ...line("m" + i, "m" + (i - 1)), parentId: i ? "m" + (i - 1) : null }));
  if (kind === "missing root") rows[0]!.parentId = "not-yet";
  applySyncedRows(threadId, [...rows, line("sibling", "m4")], rows.at(-1)!.id);
  const store = fresh();
  const messages = store.messagesFor(threadId);
  sortRows(messages, 0);
  store.appendMessage(threadId, { role: "bot", kind: "compaction", compaction: { v: 1, summary: "Other", coveredThroughId: kind === "sibling" ? "sibling" : "m4", firstKeptId: null, contextWindow: 200_000, estimatedTokensBefore: 1_000, sourceMessageCount: 5 } });
  saveNextPrompt(store, threadId);
  let reads = 0;
  for (const row of messages) {
    const { kind, id } = row;
    Object.defineProperties(row, { kind: { get() { reads++; return kind; } }, id: { get() { reads++; return id; } } });
  }
  store.appendMessage(threadId, { role: "bot", kind: "text", text: "done" });
  store.activePath(threadId);
  reads = 0;
  saveNextPrompt(store, threadId);
  expect(reads).toBeLessThan(10);
});

type Change = (store: Store, chat: ReturnType<typeof longChat>) => unknown;
const KEEPS: Record<string, Change> = {
  "a line edited": (store, { threadId, rows }) => store.patchRow(threadId, rows[9]!.id, { text: "edited" }),
  "a line added": (store, { threadId }) => store.appendMessage(threadId, { role: "user", kind: "text", text: "one more" }),
  "a line taken back": (store, { threadId, sent }) => store.patchRow(threadId, sent.id, { takenBack: true }),
  "a line synced between two": (_store, { threadId, rows }) => applySyncedRows(threadId, [line("late", rows[9]!.id), { ...rows[10]!, parentId: "late" }]),
  "a turn to another branch": (_store, { threadId, summary }) => applySyncedRows(threadId, [line("other", summary.id)], "other"),
};
const VOIDS: Record<string, Change> = {
  "a line the summary covers edited": (store, { threadId, rows }) => store.patchRow(threadId, rows[2]!.id, { text: "edited" }),
  "a line the summary covers stored again": (_store, { threadId, rows }) => insertMessage(threadId, { ...rows[2]!, text: "again" }),
  "a line the summary covers removed": (_store, { threadId, rows }) => messageDatabase().prepare("DELETE FROM messages WHERE thread_id = ? AND id = ?").run(threadId, rows[0]!.id),
  "a turn to a branch without the summary": (_store, { threadId, rows }) => applySyncedRows(threadId, [line("other", rows[15]!.id)], "other"),
  "a line without its parent": (_store, { threadId }) => applySyncedRows(threadId, [line("lost", "gone")], "lost"),
  "lines in a loop": (_store, { threadId }) => applySyncedRows(threadId, [line("one", "two"), line("two", "one")], "two"),
  "more lines than a short chat has": (_store, { threadId, summary }) => applySyncedRows(threadId, Array.from({ length: WARM_ROW_CAP }, (_, n) => line(`more-${n}`, n ? `more-${n - 1}` : summary.id))),
};

it.each(["new", "from an older version"])("saves a new line without reading the kept rows, which can be megabytes, in a file %s", (file) => {
  const { threadId, rows } = longChat();
  if (file !== "new") {
    messageDatabase().exec("DROP TRIGGER prompt_rows_insert; CREATE TRIGGER prompt_rows_insert BEFORE INSERT ON messages BEGIN DELETE FROM prompt_rows WHERE thread_id = new.thread_id AND last >= (SELECT rowid FROM messages WHERE thread_id = new.thread_id AND id = new.id); END");
    closeMessageDb();
  }
  const db = messageDatabase();
  let reads = 0;
  db.function("kept_row_read", () => ++reads);
  db.exec("BEGIN; DROP TABLE prompt_rows; CREATE VIEW prompt_rows AS SELECT thread_id, kept_row_read() AS last FROM (SELECT DISTINCT thread_id FROM messages); CREATE TRIGGER kept_row_gone INSTEAD OF DELETE ON prompt_rows BEGIN SELECT 1; END");
  try {
    for (let n = 0; n < 20; n++) insertMessage(threadId, line(`next-${n}`, "sent"));
    expect(reads).toBe(0);
    insertMessage(threadId, { ...rows[2]!, text: "again" });
    expect(reads).toBeGreaterThan(0);
  } finally {
    db.exec("ROLLBACK");
  }
});

/** Runs `change` once the reader has the kept rows and before the server gets them. */
function whileRead(change: () => unknown) {
  const { emit } = Worker.prototype;
  vi.spyOn(Worker.prototype, "emit").mockImplementation(function (this: Worker, event: string | symbol, ...args: any[]) {
    if (event === "message" && args[0]?.value?.rows) change();
    return emit.call(this, event as string, ...args);
  });
}

it("tells where any row of a long chat stands from the rows kept for its next start", () => {
  let told = 0;
  for (let seed = 0; seed < 200; seed++) {
    const threadId = `places-${seed}`;
    const { rows, path } = madeUpChat(seed, "typed", 1, { instanceId: "claude", model: "opus" }, "this-pc");
    applySyncedRows(threadId, rows, path.at(-1)!.id);
    const store = fresh();
    savePromptRows(threadId, store.activePath(threadId), store.messagesFor(threadId));
    applySyncedRows(threadId, [line("late", path.at(-3)!.id), line("next", path.at(-1)!.id)], "next");
    const asked = [...rows.map(({ id }) => id), "late", "next", "gone"];
    const cut = promptRowsFor(threadId);
    const count = countRows();
    const places = fresh().onActivePath(threadId, asked);
    if (cut !== undefined && ++told) expect(count.rows).toBeLessThan(2 * rows.length);
    vi.restoreAllMocks();
    expect(places).toEqual(new Set([...path.map(({ id }) => id), "next"]));
    const above = path.slice(0, Math.max(1, path.findIndex(({ id }) => id === cut))).map(({ id }) => id);
    applySyncedRows(threadId, [line("aside", above.at(-1)!)], "aside");
    const walk = countRows();
    // the first old row tells that this branch never meets the summary
    if (cut !== undefined && cut !== above[0]) expect([onKeptPath(threadId, asked, "aside"), walk.rows]).toEqual([undefined, 3]);
    vi.restoreAllMocks();
    expect(fresh().onActivePath(threadId, [...asked, "aside"])).toEqual(new Set([...above, "aside"]));
  }
  expect(told).toBeGreaterThan(180);
});

describe("the rows a turn's start reads of a long chat", () => {
  for (const [name, change] of Object.entries({ ...KEEPS, ...VOIDS }))
    for (const moment of ["while they are read", "after that"])
      it(`are the stored ones with ${name} ${moment}`, async () => {
        const chat = longChat();
        const { threadId, rows, turn } = chat;
        const store = fresh();
        const told = vi.fn();
        const apply = vi.fn(() => change(store, chat));
        if (moment === "while they are read") whileRead(apply);
        const read = await promptChat(store, threadId, turn, told);
        if (moment === "after that") {
          expect(read.partial()).toBe(true);
          apply();
        }
        await read.recheck();
        expect(apply).toHaveBeenCalledOnce();
        expect(store.loaded(threadId)).toBe(!(name in KEEPS));
        const whole = fresh();
        const from = (path: readonly Message[]) => path.slice(path.findIndex(({ id }) => id === rows[3]!.id));
        expect(from(read.path())).toEqual(from(whole.activePath(threadId)));
        expect(told.mock.lastCall![0]).toEqual(read.path());
        const stored = new Map(whole.messagesFor(threadId).map((row) => [row.id, row]));
        expect(read.all()).toEqual(read.all().map(({ id }) => stored.get(id)));
      });

  it("are the whole chat with none kept", async () => {
    const { threadId, turn } = longChat();
    messageDatabase().prepare("DELETE FROM prompt_rows WHERE thread_id = ?").run(threadId);
    const store = fresh();
    const read = await promptChat(store, threadId, turn, () => {});
    expect(read.partial()).toBe(false);
    expect(read.path()).toEqual(fresh().activePath(threadId));
  });

  it("are the whole chat while no reader can start", async () => {
    const { threadId, turn } = longChat();
    vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker) {
      this.emit("error", new Error("the reader stopped"));
    });
    vi.spyOn(Worker.prototype, "unref").mockImplementation(function (this: Worker) {
      void this.terminate();
      throw new Error("no thread left");
    });
    // the first read ends a running reader, the second has to start one
    for (const store of [fresh(), fresh()]) {
      const read = await promptChat(store, threadId, turn, () => {});
      expect(read.path()).toEqual(fresh().activePath(threadId));
    }
  });

  // the sync note looks for the last answer, the look for rested memory for five lines
  const WAITS: Record<string, [covered: number, index: number[], Partial<Message>]> = {
    "no answer from the summary's last line on": [4, [5, 7, 9, 11, 13, 15], { role: "user" }],
    "only four lines from the summary's last one on": [12, [13], { role: "user" }],
  };
  for (const [name, [covered, index, change]] of Object.entries(WAITS))
    it(`are the whole chat with ${name}`, async () => {
      const { threadId, rows, turn } = longChat(covered);
      const store = fresh();
      for (const at of index) store.patchRow(threadId, rows[at]!.id, change);
      savePromptRows(threadId, store.activePath(threadId), store.messagesFor(threadId));
      const read = await promptChat(fresh(), threadId, turn, () => {});
      expect(read.partial()).toBe(false);
    });

  it("are the whole chat while no turn took the only line typed below the summary", async () => {
    const { threadId, rows, turn } = longChat();
    const store = fresh();
    for (const at of [4, 6, 8, 10, 12]) store.patchRow(threadId, rows[at]!.id, { from: { botId: "iris", name: "Iris", color: "blue" } });
    savePromptRows(threadId, store.activePath(threadId), store.messagesFor(threadId));
    const instructionId = rows[14]!.id;
    const partial = async (packet: { instructionId: string; settledInstructionId?: string }) => (await promptChat(fresh(), threadId, { ...turn, skip: new Set([turn.sent]), packet }, () => {})).partial();
    expect([await partial({ instructionId, settledInstructionId: instructionId }), await partial({ instructionId })]).toEqual([true, false]);
  });

  it("are the whole chat while a helper's question on the summary's last line waits for the turn", async () => {
    const { threadId, rows, turn } = longChat();
    const store = fresh();
    store.patchRow(threadId, rows[3]!.id, { kind: "note", text: "[pane abc00001] PERMISSION: Review the request.", workerPermission: "open", workerSessionId: "abc00001-first" });
    savePromptRows(threadId, store.activePath(threadId), store.messagesFor(threadId));
    const partial = async (paneNotesPendingIds: string[]) => (await promptChat(fresh(), threadId, { ...turn, task: { ...turn.task, paneNotesPendingIds } }, () => {})).partial();
    expect([await partial([]), await partial([rows[3]!.id])]).toEqual([true, false]);
  });

  it("show a reaction above a line that comes late from another PC", async () => {
    const { threadId, rows, turn } = longChat();
    const reactions = [{ emoji: "👍", by: "user" }];
    applySyncedRows(threadId, [{ ...rows[0]!, reactions }, { ...rows[2]!, parentId: "late" }]);
    const store = fresh();
    savePromptRows(threadId, store.activePath(threadId), store.messagesFor(threadId));
    applySyncedRows(threadId, [line("late", rows[1]!.id)]);
    const read = await promptChat(fresh(), threadId, turn, () => {});
    expect(read.path()).toContainEqual(expect.objectContaining({ reactions }));
  });

  it("are chosen for every kind of row the server looks up", () => {
    const server = fileURLToPath(new URL(".", import.meta.url));
    const files = [server, join(server, "../shared")].flatMap((dir) => readdirSync(dir).filter((name) => /(?<!\.test)\.ts$/.test(name)).map((name) => join(dir, name)));
    const kinds = files.flatMap((file) => [...readFileSync(file, "utf8").matchAll(/(?:const (\w+) = |^)rowKind\((\w*)/gm)].map(([, name, of]) => name ?? of));
    expect(kinds.sort(), "a new kind of row: when a turn's start looks for it above the newest summary, savePromptRows keeps it and made-up-chats.ts makes it").toEqual([
      "asksOrAnswers", "delegated", "hasSendId", "isAskUserCard", "isCompactionRow", "isContextNote", "isNoteRow", "isOptionsRow", "isQuestionCard", "isQuickRow", "isReacted", "isRoomEcho", "isRoutineRow", "isSettledTool",
      "isSummaryRow", "isTaskReply", "isTurnRow", "isTypedRow", "linkedReply", "mayKeep", "namesCard", "namesFiles", "namesRow", "outside", "passesAlarm", "repoNote", "strays", "workerEvent", "wroteFiles",
    ]);
  });
});
