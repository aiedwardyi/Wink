// Worker steps have a small table of their own; it must say exactly what the message rows say.
import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import {
  applySyncedRows, closeMessageDb, deleteThread, fillWorkerSteps, insertMessage, messageDatabase, messageDbFile, replaceThread, updateMessage, withMessageTransaction,
} from "./message-db.ts";
import type { Message } from "./store.ts";
import { writeMessageFile351 } from "./testing/message-file-351.ts";
import { removeTestData } from "./testing/test-home.ts";
import { paneLaunch, supersededReport, workerPage, workerPermissions } from "./worker-permissions.ts";

beforeEach(() => {
  closeMessageDb();
  removeTestData(DATA_DIR);
  mkdirSync(DATA_DIR, { recursive: true });
});

function randomFrom(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return (state >>> 8) % below;
  };
}

let clock = 1;
/** One made-up row of any kind the walk meets. */
function made(random: (below: number) => number, id: string, parentId: string | null | undefined): Message {
  const at = clock++;
  const pane = `abc0000${random(3)}`;
  const session = `${pane}-s${random(2)}`;
  const base = { id, role: "bot" as const, at, parentId, ...(random(12) ? {} : { verify: true }), ...(random(12) ? {} : { from: { botId: "finch", name: "Finch", color: "white" } }) };
  const kinds: Array<() => object> = [
    () => ({ ...base, kind: "text", text: id }),
    () => ({ ...base, role: "user", kind: "text", text: `[pane ${pane}] [Check] DONE ${id}` }),
    () => ({ ...base, kind: "activity", tool: { name: "Read", ok: random(2) === 1 } }),
    () => ({ ...base, kind: "launch", text: `${random(4) ? "Launched" : "Resumed"} Check\nSession: ${session}${random(2) ? "" : `\nSubmitted: ${at - random(6)}`}` }),
    () => ({ ...base, kind: "note", workerPermission: "open", workerSessionId: random(2) ? session : undefined, text: `[pane ${pane}] [Check] PERMISSION: Review` }),
    () => ({ ...base, kind: "note", workerPermission: "closed", workerSessionId: random(2) ? session : undefined, text: `[pane ${pane}] [Check] PERMISSION CLOSED: Done` }),
    () => ({ ...base, kind: "note", workerSessionId: session, text: `[pane ${pane}] [Check] ${["DONE", "FAIL", "BLOCKED"][random(3)]} ${id} branch=local` }),
    () => ({ ...base, kind: "note", workerSessionId: session, text: `[pane ${pane}] still going` }),
    () => ({ ...base, kind: "note", workerSessionId: session, queuedReport: { sentAt: at - random(5), turnEnded: true }, text: `[pane ${pane}] [Check] ready` }),
  ];
  // SAFETY: every kind above names a role and a kind of the Message union.
  return kinds[random(kinds.length)]!() as Message;
}

/** Drops what the walk keeps in memory, as an undone page does. */
const forget = () => expect(() => withMessageTransaction(() => { throw new Error("forget"); })).toThrow("forget");

/** Everything that is told from the steps of one branch. */
function told(threadId: string, leaf: string, rows: Message[]) {
  forget();
  const settled = new Set<string>();
  const permissions = workerPermissions(threadId, leaf, settled);
  const sessions = ["abc00000-s0", "abc00001-s1", "abc00002-s0"];
  return {
    permissions, settled: [...settled], page: workerPage(rows, threadId, leaf),
    launches: sessions.map((session) => paneLaunch(threadId, leaf, session)),
    superseded: sessions.map((session) => supersededReport(threadId, leaf, session, rows[rows.length >> 1]?.at ?? 0)),
  };
}

/** The same answers read out of the message rows, as a chat is read until its steps are copied. */
function toldByMessages(threadId: string, leaf: string, rows: Message[]) {
  const db = messageDatabase();
  db.prepare("INSERT INTO worker_steps_unfilled VALUES (?)").run(threadId);
  try {
    return told(threadId, leaf, rows);
  } finally {
    db.prepare("DELETE FROM worker_steps_unfilled WHERE thread_id = ?").run(threadId);
  }
}

/** The table against the message rows it stands for: no step missing, none left over, each value the same. */
function expectSameSteps(db: DatabaseSync = messageDatabase()) {
  const copied = db.prepare("SELECT thread_id, position, id, parent, parent_position, json FROM worker_step_rows ORDER BY thread_id, position").all();
  // SAFETY: the projection names each column.
  const stored = db.prepare("SELECT s.thread_id, s.position, m.id, p.rowid AS parent_position, m.kind, m.json FROM worker_steps s JOIN messages m ON m.rowid = s.position AND m.thread_id = s.thread_id LEFT JOIN messages p ON p.thread_id = m.thread_id AND p.id = json_extract(m.json, '$.parentId') ORDER BY s.thread_id, s.position")
    .all() as Array<{ thread_id: string; position: number; id: string; parent_position: number | null; kind: string; json: string }>;
  expect(copied).toEqual(stored.map(({ kind, json, ...step }) => {
    const row: Message = JSON.parse(json);
    return { ...step, parent: row.parentId === undefined ? null : row.parentId ?? "", json: kind === "launch" || kind === "note" || row.workerPermission ? json : null };
  }));
  return copied.length;
}

/** Writes random turns to a chat, each through a road the app has, and returns the rows that are left. */
function live(random: (below: number) => number, id: string, turns: number, withSteps: boolean): Message[] {
  let rows: Message[] = [{ id: "start", role: "user", kind: "text", at: clock++, parentId: null, text: "start" }];
  const awaited: string[] = [];
  let count = 0;
  const any = () => rows[random(rows.length)]!;
  const make = (key: string, parentId: string | null | undefined): Message =>
    withSteps ? made(random, key, parentId) : { id: key, role: "bot", kind: "text", at: clock++, parentId: rows.at(-1)!.id, text: key };
  const parent = () => {
    const roll = random(16);
    if (!withSteps) return rows.at(-1)!.id;
    if (roll === 0) awaited.push(`late${count}`);
    return roll === 0 ? awaited.at(-1) : roll === 1 ? undefined : roll === 2 ? null : roll < 6 ? any().id : rows.at(-1)!.id;
  };
  replaceThread(id, rows, "start");
  const step = () => {
    const roll = random(13);
    const index = random(rows.length);
    if (roll < 7) {
      const row = make(`r${count++}`, parent());
      rows.push(row);
      if (random(2)) insertMessage(id, row);
      else applySyncedRows(id, [row]);
    } else if (roll < 9) {
      rows[index] = { ...make(rows[index]!.id, random(3) ? rows[index]!.parentId : parent()), at: rows[index]!.at };
      if (random(2)) updateMessage(id, rows[index]!);
      else applySyncedRows(id, [rows[index]!]);
    } else if (roll === 9) {
      // saved again whole: the row moves to the end of the file
      const [row] = rows.splice(index, 1);
      rows.push(row!);
      insertMessage(id, row!);
    } else if (roll < 12 && rows.length > 2) {
      // the newest row leaves its place in the file to the next one
      const [gone] = rows.splice(random(2) ? rows.length - 1 : index, 1);
      messageDatabase().prepare("DELETE FROM messages WHERE thread_id = ? AND id = ?").run(id, gone!.id);
    } else if (roll === 12 && awaited.length) {
      rows.push(make(awaited.splice(random(awaited.length), 1)[0]!, any().id));
      applySyncedRows(id, [rows.at(-1)!]);
    }
  };
  for (let turn = 0; turn < turns; turn++) {
    if (random(12) === 0) replaceThread(id, rows, rows.at(-1)!.id);
    const before = [rows.slice(), awaited.slice()] as const;
    const undo = random(8) === 0;
    try {
      withMessageTransaction(() => {
        for (let i = random(3); i >= 0; i--) step();
        if (undo) throw new Error("undone");
      });
    } catch (error) {
      if (!undo) throw error;
      rows = before[0];
      awaited.splice(0, awaited.length, ...before[1]);
    }
  }
  return rows;
}

it("tells from the step table exactly what the message rows tell, in 400 mixed histories", () => {
  messageDatabase().exec("PRAGMA synchronous = OFF");
  let answered = 0;
  for (let seed = 1; seed <= 400; seed++) {
    const random = randomFrom(seed);
    const id = `mixed${seed}`;
    const rows = live(random, id, 24, seed % 10 !== 0);
    for (const leaf of [rows.at(-1)!.id, rows[random(rows.length)]!.id]) {
      const now = told(id, leaf, rows);
      expect({ seed, leaf, ...now }).toEqual({ seed, leaf, ...toldByMessages(id, leaf, rows) });
      if (now.permissions.length || now.launches.some(Boolean)) answered++;
    }
  }
  expect(expectSameSteps()).toBeGreaterThan(1_000);
  expect(answered).toBeGreaterThan(300);
}, 60_000);

it("copies an old chat's steps once, reads it from its messages until then, and picks up where a quit left it", async () => {
  const chats: Record<string, Message[]> = {};
  for (let seed = 1; seed <= 6; seed++) {
    const random = randomFrom(seed);
    const rows: Message[] = [];
    for (let i = 0; i < 300; i++) rows.push(made(random, `old${i}`, i ? rows[random(5) ? i - 1 : random(i)]!.id : null));
    chats[`old${seed}`] = rows;
  }
  // a file past the size that is copied while it opens
  const pictures = Array.from({ length: 20 }, (_, i): Message => ({ id: `picture${i}`, role: "user", kind: "text", at: 1, parentId: null, text: "x".repeat(1_000_000) }));
  writeMessageFile351(messageDbFile(), { ...chats, pictures });
  const answers = () => Object.entries(chats).map(([id, rows]) => told(id, rows.at(-1)!.id, rows));
  const waiting = () => messageDatabase().prepare("SELECT thread_id FROM worker_steps_unfilled").all().length;
  const copied = () => Number(messageDatabase().prepare("SELECT count(*) AS n FROM worker_step_rows").get()!.n);
  const before = answers();
  expect([waiting(), copied()]).toEqual([7, 0]);

  const filling = fillWorkerSteps();
  // a message written and one removed while the copy runs
  await new Promise((resolve) => setImmediate(resolve));
  expect(copied()).toBeGreaterThan(0);
  const first = chats.old1!;
  updateMessage("old1", first[0] = { ...first[0]!, kind: "launch", text: "Launched Other\nSession: abc00001-s1" });
  messageDatabase().prepare("DELETE FROM messages WHERE thread_id = 'old1' AND id = ?").run(first.pop()!.id);
  closeMessageDb();
  await filling;
  expect(waiting()).toBeGreaterThan(0);

  await fillWorkerSteps();
  expect(waiting()).toBe(0);
  expectSameSteps();
  expect(answers().slice(1)).toEqual(before.slice(1));
  expect(told("old1", first.at(-1)!.id, first)).toEqual(toldByMessages("old1", first.at(-1)!.id, first));
});

it("drops a step's text from the table in the save that drops it from the message", () => {
  const key = "sk-made-up-key-0001";
  const holds = () => Number(messageDatabase().prepare("SELECT count(*) AS n FROM worker_step_rows WHERE instr(json, ?)").get(key)!.n);
  const launch = (id: string): Message => ({ id, role: "bot", kind: "launch", at: 1, parentId: null, text: `Launched Check\nSession: abc00001-s1\n${key}` });
  replaceThread("keys", ["cleaned", "synced", "again", "words", "gone"].map(launch), "cleaned");
  replaceThread("other", [launch("whole")], "whole");
  expect(holds()).toBe(6);
  const clean = { text: "Launched Check\nSession: abc00001-s1" };
  updateMessage("keys", { ...launch("cleaned"), ...clean });
  expect(holds()).toBe(5);
  applySyncedRows("keys", [{ ...launch("synced"), ...clean }]);
  expect(holds()).toBe(4);
  insertMessage("keys", { ...launch("again"), ...clean });
  expect(holds()).toBe(3);
  insertMessage("keys", { ...launch("words"), kind: "text", text: "words" });
  expect(holds()).toBe(2);
  messageDatabase().prepare("DELETE FROM messages WHERE thread_id = 'keys' AND id = 'gone'").run();
  expect(holds()).toBe(1);
  deleteThread("other");
  expect(holds()).toBe(0);
  expectSameSteps();
});

it("keeps the table whole while 1.0.352 writes the same file", () => {
  for (let seed = 1; seed <= 20; seed++) live(randomFrom(seed), `shared${seed}`, 12, true);
  closeMessageDb();
  // 1.0.352 knows nothing of the table; these are its writes
  const old = new DatabaseSync(messageDbFile());
  const random = randomFrom(352);
  const values = (id: string, row: Message) => [id, row.id, row.at, row.role, row.kind, row.text ?? null, JSON.stringify(row)] as const;
  const columns = "INTO messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, ?, ?, ?, ?)";
  for (let i = 0; i < 300; i++) {
    const id = `shared${1 + random(25)}`;
    // SAFETY: the projection selects the message id.
    const ids = (old.prepare("SELECT id FROM messages WHERE thread_id = ? ORDER BY rowid").all(id) as Array<{ id: string }>).map((row) => row.id);
    const known = ids[random(ids.length || 1)] ?? "start";
    const roll = random(5);
    if (roll < 2) old.prepare(`INSERT OR REPLACE ${columns}`).run(...values(id, made(random, random(3) ? `back${i}` : known, ids.at(-1) ?? null)));
    else if (roll === 2) old.prepare(`INSERT ${columns} ON CONFLICT(thread_id, id) DO UPDATE SET at = excluded.at, role = excluded.role, kind = excluded.kind, text = excluded.text, json = excluded.json WHERE messages.json != excluded.json`)
      .run(...values(id, made(random, known, random(2) ? null : undefined)));
    else if (roll === 3) old.prepare("DELETE FROM messages WHERE thread_id = ? AND id = ?").run(id, random(2) ? known : ids.at(-1) ?? known);
    else {
      const [, , ...row] = values(id, made(random, known, ids[0]));
      old.prepare("UPDATE messages SET at = ?, role = ?, kind = ?, text = ?, json = ? WHERE thread_id = ? AND id = ?").run(...row, id, known);
    }
  }
  old.close();
  expect(messageDatabase().prepare("SELECT count(*) AS n FROM worker_steps_unfilled").get()!.n).toBe(0);
  expect(expectSameSteps()).toBeGreaterThan(100);
});
