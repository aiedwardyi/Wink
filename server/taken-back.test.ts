import { DatabaseSync } from "node:sqlite";

import { expect, it } from "vitest";

import { laterUserAnswer, pickedList } from "../shared/chat-options.ts";
import { answersQuestion } from "../shared/open-question.ts";
import { closedAskNotes } from "./ask-user.ts";
import { callLinesSinceLastUserTurn } from "./live-call.ts";
import { importMemoryTool } from "./memory-import-offer.ts";
import { eligibleRow } from "./memory-pass.ts";
import { chatRows } from "./note-use.ts";
import { wakeNoteWaiting } from "./pane-wake.ts";
import { userProjectTexts } from "./project-folder.ts";
import { userInTurn } from "./quiet-turn.ts";
import { undelivered } from "./replies.ts";
import { chatLines } from "./rest-back.ts";
import type { Message } from "./store.ts";
import { lastUserInstruction } from "./task-recovery-flush.ts";
import { turnLeftovers } from "./turn-leftovers.ts";
import { typedValueLines } from "./typed-values.ts";

const row = (extra: object = {}): Message => ({ id: "said", role: "user", kind: "text", at: 10, text: "Use C:/work/other and pay 4200 dollars?", ...extra }) as Message;
const list = row({ id: "list", role: "bot", at: 1, text: "Which color?\n\nA) Red\nB) Blue" });
const reply = row({ id: "reply", role: "bot", at: 20, text: "Done." });
const spoken = row({ id: "spoken", at: 1, text: "Paint it blue", call: { id: "c-000000000001", voice: true } });
const note = row({ id: "note", role: "bot", kind: "note", at: 1, text: "The helper finished" });
const card = row({ id: "ask", role: "bot", kind: "options", at: 1, text: undefined, card: { askUser: true, subtitle: "Which color?", options: ["Red"] } });
const waits = (rows: Message[]) => wakeNoteWaiting({ taskByThread: () => null, activePathBack: () => rows.toReversed(), onActivePath: () => new Set() } as never, "b1", "t1");

const stored = (said: Message) => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE messages (thread_id TEXT, at INTEGER, role TEXT, kind TEXT, text TEXT, json TEXT)");
  db.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?)").run("t1", said.at, said.role, said.kind, said.text!, JSON.stringify(said));
  return db;
};

const places: Record<string, (said: Message) => boolean> = {
  "the open list": (said) => turnLeftovers([said, row({ id: "next", text: "Handle it" }), reply]).length > 0,
  "answers to a question": (said) => answersQuestion(said),
  "the note on a closed question": (said) => closedAskNotes([card, said, row({ id: "next" })], "Later", "next").length === 0,
  "Auto Notes and Timeline picks": (said) => eligibleRow(said),
  "what the model reads": (said) => !undelivered(said),
  "the last instruction": (said) => lastUserInstruction([said]) !== null,
  "the project folder": (said) => userProjectTexts([said]).length > 0,
  "kept values": (said) => typedValueLines([said]).length > 0,
  "the rows notes are read back with": (said) => chatLines([said]).length > 0,
  "the rows a note's use is read from": (said) => chatRows(stored(said), ["t1"], 0, 50).length > 0,
  "a new chat's first messages": (said) => importMemoryTool([said]),
  "a turn that must answer": (said) => userInTurn([said], 5),
  "the first words after a list": (said) => laterUserAnswer([list, said], "list") !== null,
  "a list left behind": (said) => pickedList([list, said], "Red", false) === undefined,
  "spoken lines a turn carried": (said) => callLinesSinceLastUserTurn([spoken, said], new Set()).length === 0,
  "notes a turn carried": (said) => !waits([note, said]),
};

it.each(Object.entries(places))("%s: a line taken back was never said", (_place, counts) => {
  expect(counts(row())).toBe(true);
  expect(counts(row({ takenBack: true }))).toBe(false);
});
