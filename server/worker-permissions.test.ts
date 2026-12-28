import { mkdirSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { StatementSync } from "node:sqlite";
import { Readable } from "node:stream";
import { beforeEach, expect, it, vi } from "vitest";

import * as runs from "../src/lib/worker-runs.ts";
import { listedRuns, listedSessionId, rosterChip, workerProjection, workerRuns } from "../src/lib/worker-runs.ts";
import { chatListPage, coldPageBefore } from "./cold-thread.ts";
import { DATA_DIR } from "./config.ts";
import { lateWorkerStatus } from "./late-worker-status.ts";
import { receiveMailboxPost } from "./mailbox-delivery.ts";
import { createMailboxReceipts } from "./mailbox-receipts.ts";
import { mailboxGrant, permissionGrant } from "./mailbox.ts";
import { appendMessage, applySyncedRows, closeMessageDb, messageDatabase, replaceThread, setActiveLeaf, storedHead, updateMessage, withMessageTransaction } from "./message-db.ts";
import { planPaneDelivery } from "./pane-delivery.ts";
import { createRoomThreads } from "./room-thread-sync.ts";
import { Store, type Message } from "./store.ts";
import type { SyncChange } from "./thread-sync-v2.ts";
import { countRows } from "./testing/count-rows.ts";
import { paneLaunch, supersededReport, workerPage, workerPermissions, workerPermissionsJob } from "./worker-permissions.ts";

beforeEach(() => { mkdirSync(DATA_DIR, { recursive: true }); });

const start: Message = { id: "start", role: "user", kind: "text", at: 1, parentId: null };
const ask: Message = {
  id: "ask", role: "bot", kind: "note", at: 2, parentId: start.id, workerPermission: "open",
  text: "[pane abc00001] PERMISSION: Review the request in the worker.",
};
const close: Message = {
  ...ask, id: "closed", at: 3, parentId: ask.id, quiet: true, workerPermission: "closed",
  text: "[pane abc00001] PERMISSION CLOSED: The worker has moved on.",
};
const read = (id: string) => workerPermissions(id, storedHead(id) ?? null);

/** Steps the history walk takes during `run`: each step is one page of worker steps. */
function walked<T>(run: () => T) {
  const db = messageDatabase();
  const prepare = db.prepare.bind(db);
  let steps = 0;
  const spy = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
    const statement = prepare(sql);
    if (!sql.includes(" AS parentId, ")) return statement;
    const all = statement.all.bind(statement);
    return Object.assign(statement, { all: (...args: Parameters<typeof all>) => { steps++; return all(...args); } });
  });
  try {
    return { result: run(), steps };
  } finally {
    spy.mockRestore();
  }
}

const sessionOf = (i: number) => `${i.toString(16).padStart(8, "0")}-0000-4000-a000-000000000000`;
const launched = (i: number): Message => ({ id: "launch" + i, role: "bot", kind: "launch", at: 10 + i, text: `Launched Job${i}\nSession: ${sessionOf(i)}` });
const reported = (i: number): Message => ({ id: "report" + i, role: "bot", kind: "note", at: 10 + i, workerSessionId: sessionOf(i),
  text: `[pane ${sessionOf(i).slice(0, 8)}] [Job${i}] DONE Job${i} branch=local sha=12345678 dirty=no\nPlain: Finished.` });
const requested = (i: number): Message => ({ id: "request" + i, role: "bot", kind: "note", at: 10 + i, workerSessionId: sessionOf(i), workerPermission: "open",
  text: `[pane ${sessionOf(i).slice(0, 8)}] [Job${i}] PERMISSION: Review the request in the worker.` });
const ended = (i: number): Message => ({ id: "ended" + i, role: "bot", kind: "note", at: 10 + i, workerSessionId: sessionOf(i),
  text: `[pane ${sessionOf(i).slice(0, 8)}] [Job${i}] **PASS** static review only`, queuedReport: { sentAt: 10 + i, turnEnded: true } });

/** A long chat of launches with `extra` rows placed at the given offsets, as one linear branch. */
function launchChat(threadId: string, extra: Record<number, Message> = {}) {
  const rows: Message[] = [start];
  for (let i = 0; i < 600; i++) {
    const row = extra[i] ?? (i % 3 === 1 ? launched(i) : { ...start, id: "row" + i, role: i % 3 ? "bot" : "user", at: 10 + i, text: "row " + i });
    rows.push({ ...row, at: 10 + i, parentId: rows.at(-1)!.id });
  }
  replaceThread(threadId, rows, rows.at(-1)!.id);
  closeMessageDb();
  // The whole branch, projected at once: what the walk must agree with.
  const workerRows = rows.filter(row => row.kind === "launch" || row.workerPermission || row.text?.startsWith("[pane "));
  return workerProjection(workerRows);
}

it("answers a chat of launches without reports or requests without walking it, and still walks the rest", () => {
  expect(launchChat("launches")).toEqual([]);
  expect(walked(() => read("launches"))).toEqual({ result: [], steps: 0 });
  // A report, an open request or a turn ending 300 rows back keeps the walk and its result.
  for (const [name, row] of [["report", reported(298)], ["request", requested(299)], ["turn end", ended(298)]] as const) {
    const whole = launchChat(name, { [300]: row });
    expect.soft(whole, name).not.toEqual([]);
    const { result, steps } = walked(() => read(name));
    expect.soft(result, name).toEqual(whole);
    expect.soft(steps, name).toBeGreaterThan(0);
  }
});

it("checks the worker indexes once across the chat list and sees a change to them", async () => {
  const chats = Array.from({ length: 20 }, (_, i) => `plain-${i}`);
  for (const id of chats) replaceThread(id, [start], start.id);
  const count = countRows();
  try {
    const found = await lateWorkerStatus(chats, () => start.id, 200);
    expect([...found.values()]).toEqual(chats.map(() => ({ workerPermissions: [], open: [] })));
    expect(count.rows).toBeLessThan(chats.length * 6);
    messageDatabase().exec("DROP INDEX messages_turn_end");
    const end = { ...ended(1), parentId: start.id };
    appendMessage(chats[0]!, end);
    expect(read(chats[0]!)).toEqual(workerProjection([end]));
  } finally {
    vi.restoreAllMocks();
    closeMessageDb();
  }
});

it("parses only possible launches for a pane and its queued report", () => {
  const session = sessionOf(1);
  launchChat("queued", {
    1: { ...launched(1), text: `Resumed Job1\nSession:  ${session}  \nSubmitted: 42` },
    598: { ...launched(598), text: `Resumed Job598\nSession: ${session}-other` },
  });
  const leaf = storedHead("queued")!;
  const parse = vi.spyOn(runs, "parseWorkerLaunch");
  try {
    expect(supersededReport("queued", leaf, session, 42)).toBe(false);
    expect(parse.mock.calls.length).toBeLessThanOrEqual(2);
    expect(supersededReport("queued", leaf, session, 41)).toBe(true);
    expect(paneLaunch("queued", leaf, session)?.id).toBe("launch1");
  } finally {
    parse.mockRestore();
  }
});

it("still finds a turn ending when the drive had no room left to build its index", () => {
  const whole = launchChat("no index", { [300]: ended(298) });
  messageDatabase().exec("DROP INDEX messages_turn_end");
  try {
    expect(whole).not.toEqual([]);
    expect(read("no index")).toEqual(whole);
  } finally { closeMessageDb(); }
  messageDatabase();
  expect(messageDatabase().prepare("SELECT 1 FROM sqlite_schema WHERE name = 'messages_turn_end'").get()).toBeDefined();
});

it("preserves plain Codex turn endings on a cold branch without retiring a resumed turn", () => {
  const session = "abc00001-first";
  const end: Message = { ...ask, id: "end", at: 8, workerPermission: undefined, workerSessionId: session,
    text: "[pane abc00001] [Check] **PASS** static review only", queuedReport: { sentAt: 3, turnEnded: true } };
  replaceThread("codex-end", [start, end], end.id);
  expect(workerRuns(read("codex-end"))[0]?.state).toBe("done");
  replaceThread("codex-resumed", [start, { ...resume, parentId: start.id }, { ...end, parentId: resume.id }], end.id);
  expect(read("codex-resumed")).toEqual([]);
});

const late: Message = { id: "late", role: "bot", kind: "launch", at: 3, parentId: ask.id, text: "Launched Check\nSession: abc00001-first" };
const check = { ...ask, text: "[pane abc00001] [Check] PERMISSION: Review" };
const back = { ...close, at: 4, parentId: late.id, text: "[pane abc00001] [Check] PERMISSION CLOSED: Done" };

const build = { ...check, id: "build", text: "[pane abc00001] [Build] PERMISSION: Review" };
const second = { ...late, id: "second", at: 6, text: "Launched Check\nSession: abc00001-second" };
const resume = { ...late, id: "resume", at: 7, text: "Resumed Check\nSession: abc00001-first\nSubmitted: 4" };
const again = { ...ask, id: "again", at: 5 };
const signed = { ...close, id: "signed", at: 6, workerSessionId: "abc00001-second", text: "[pane abc00001] [Build] PERMISSION CLOSED: Done" };

it.each([
  { name: "different label on the second close", tail: [ask, back, again, signed] },
  { name: "first close delayed past the reopen", tail: [ask, again, back, { ...close, at: 6 }] },
  { name: "one label across repeated opens", tail: [check, { ...again, at: 3 }, { ...close, at: 4 }, second] },
  { name: "delayed identified request", tail: [check, back, { ...again, at: 3, workerSessionId: "abc00001-first" }, late] },
  { name: "resume submitted before reuse", tail: [check, second, resume] },
  { name: "unlabelled resume before reuse", tail: [ask, resume, second] },
])("keeps a settled cycle closed across restart with $name", async ({ tail }) => {
  const rows = [start, ...tail].map((row, i, all) => ({ ...row, parentId: all[i - 1]?.id ?? null }));
  replaceThread("chat", rows, rows.at(-1)!.id);
  closeMessageDb();
  const snapshot = read("chat");
  expect.soft(snapshot).toEqual([]);
  const page = await chatListPage({ loaded: () => false }, "chat", 200);
  for (const visible of [rows, page!.messages, tail.slice(-1)]) {
    expect.soft(workerRuns(visible, snapshot).filter(run => run.permission)).toEqual([]);
  }
  const held = tail.filter(row => row.workerPermission === "open").map(row => row.id);
  for (const task of [{}, { paneNotesPendingIds: held }, { paneNotesDeliveredId: tail.at(-1)!.id }]) {
    const plan = planPaneDelivery(rows, new Set(), task, 8192);
    expect.soft([...plan.waitIds ?? []]).toEqual([]);
    expect.soft(plan.notes.join("\n")).not.toContain("PERMISSION: Review");
  }
});

it.each(["ordered", "delayed", "tied"])("keeps both waits read-only after an ambiguous close and later launches (%s)", mode => {
  const end = mode === "tied" ? { ...close, at: check.at } : close;
  const first = mode === "delayed" ? [end, check, build] : [check, build, end];
  const launches = [{ ...late, at: 5 }, { ...second, text: "Launched Build\nSession: abc00001-second" }];
  for (const after of [launches.slice(0, 1), launches]) {
    const rows = [...first, ...after].map((row, i, all) => ({ ...row, parentId: all[i - 1]?.id ?? null }));
    replaceThread("chat", rows, rows.at(-1)!.id);
    closeMessageDb();
    const snapshot = read("chat");
    expect.soft(snapshot.map(row => [row.id, row.workerSessionId])).toEqual([[check.id, null], [build.id, null]]);
    for (const runs of [workerRuns(rows), workerRuns(after, snapshot), workerRuns(rows.slice(1), snapshot)]) {
      expect.soft(runs.filter(run => run.permission).map(run => run.notes[0]!.id).sort()).toEqual([check.id, build.id]);
      const chip = rosterChip(runs, [{ sessionId: "abc00001-first" }, { sessionId: "abc00001-second" }]);
      expect.soft(chip.permissionPanes.size).toBe(0);
      const waiting = listedRuns(chip.runs, chip.livePanes).filter(row => row.state === "waiting");
      expect.soft(waiting.map(row => listedSessionId(row.run, chip.livePanes))).toEqual([null, null]);
    }
    const plan = planPaneDelivery(rows, new Set(), {}, 8192);
    expect.soft(plan.waitIds).toEqual(new Set([check.id, build.id]));
    expect.soft([...(plan.waitIds ?? [])]).toEqual([check.id, build.id]);
  }
});

it("matches delayed closes by event time and keeps only the same-name reopen", () => {
  const fresh = { ...check, id: "fresh", at: back.at };
  const old = { ...check, id: "old", at: 1 };
  const firstClose = { ...close, id: "first", at: 2 };
  for (const tail of [[old, firstClose, check, back, fresh], [old, check, back, fresh, firstClose]]) {
    const rows = tail.map((row, i) => ({ ...row, parentId: tail[i - 1]?.id ?? null }));
    replaceThread("chat", rows, rows.at(-1)!.id);
    const snapshot = read("chat");
    expect(snapshot.map(row => row.id)).toEqual([fresh.id]);
    for (const runs of [workerRuns(rows), workerRuns(rows.slice(-2), snapshot)]) {
      expect(runs.filter(run => run.permission).map(run => run.notes.findLast(n => n.note.permission === "open")?.id)).toEqual([fresh.id]);
    }
    const plan = planPaneDelivery(rows, new Set(), { paneNotesPendingIds: [old.id, check.id] }, 8192);
    expect(plan.waitIds).toEqual(new Set([fresh.id]));
    expect(plan.notes.filter(text => text.includes("PERMISSION: Review"))).toHaveLength(1);
  }
});

it("keeps a projected session scoped to its own request when both launches are off page", () => {
  const first = { ...late, at: 1 };
  const next = { ...check, id: "next", at: 7 };
  const end = { ...back, at: 8, workerSessionId: "abc00001-second" };
  const rows = [first, check, second, next, end].map((row, i, all) => ({ ...row, parentId: all[i - 1]?.id ?? null }));
  replaceThread("chat", rows, end.id);
  const snapshot = read("chat");
  expect(snapshot).toMatchObject([{ id: check.id, workerSessionId: "abc00001-first" }]);
  for (let cut = 0; cut <= rows.length; cut++) {
    const runs = workerRuns(rows.slice(cut), snapshot);
    expect.soft(runs.filter(run => run.permission).map(run => run.notes.at(-1)?.id)).toEqual([check.id]);
  }
});

it("keeps a delayed request closed at a cold page boundary and accepts a live reopen", async () => {
  const workerSessionId = "abc00001-first";
  const delayed = { ...check, id: "delayed", at: 3, workerSessionId };
  const input = [start, check, back, delayed, { ...late, at: 5 }];
  for (let i = 0; i < 198; i++) input.push({ ...start, id: "line" + i, role: "bot", at: 6 + i });
  const rows = input.map((row, i) => ({ ...row, parentId: input[i - 1]?.id ?? null }));
  replaceThread("chat", rows, rows.at(-1)!.id);
  closeMessageDb();
  const page = await chatListPage({ loaded: () => false }, "chat", 200);
  const snapshot = read("chat");
  expect(snapshot).toEqual([]);
  expect(page!.messages[0]?.id).toBe(delayed.id);
  expect(workerRuns(page!.messages, snapshot).filter(run => run.permission)).toEqual([]);
  const fresh = { ...delayed, id: "fresh", at: 210, parentId: rows.at(-1)!.id };
  const runs = workerRuns([...page!.messages, fresh], snapshot);
  expect(runs.filter(run => run.permission).map(run => run.notes.at(-1)?.id)).toEqual([fresh.id]);
});

it("does not assign two differently named requests to an unlabelled full-id close", () => {
  const rows = [check, build, { ...close, workerSessionId: "abc00001-first" }, late, second];
  const runs = workerRuns(rows);
  expect(runs.filter(run => run.permission).map(run => run.nick)).toEqual(["Check", "Build"]);
  expect(rosterChip(runs, [{ sessionId: "abc00001-first" }]).permissionPanes.size).toBe(0);
  expect(planPaneDelivery(rows, new Set(), {}, 8192).waitIds).toEqual(new Set([check.id, build.id]));
});

it.each([true, false])("keeps an unrelated close from taking the live pane's waiting row (%s)", launched => {
  const other = { ...back, text: "[pane abc00001] [Build] PERMISSION CLOSED: Done" };
  const rows = launched ? [check, late, other] : [check, other];
  const chip = rosterChip(workerRuns(rows), [{ sessionId: "abc00001-first" }]);
  const waiting = listedRuns(chip.runs, chip.livePanes).filter(row => row.state === "waiting");
  expect(waiting.map(row => row.run.nick)).toEqual(["Check"]);
  expect(chip.permissionPanes.size).toBe(launched ? 1 : 0);
});

it.each(["absent", "hidden", "reused", "same name"])("keeps a settled pair separate from a later launch (%s)", async mode => {
  const label = mode === "same name" || mode === "reused" ? "Check" : "Build";
  const other = { ...late, id: "other", text: "Launched " + label + "\nSession: abc00001-second" };
  const tail = [check, back, ...(mode === "reused" ? [late] : []), other];
  const input = [start, ...(mode === "hidden" ? [late] : []), ...tail];
  for (let i = tail.length; i < 200; i++) input.push({ ...start, id: "row" + i, role: "bot" });
  const rows = input.map((row, i) => ({ ...row, parentId: input[i - 1]?.id ?? null, at: i }));
  replaceThread("chat", rows, rows.at(-1)!.id);
  expect(workerPermissions("chat", back.id)).toEqual([]);
  closeMessageDb();
  const page = await chatListPage({ loaded: () => false }, "chat", 200);
  expect(page!.messages[0]!.id).toBe(check.id);
  const snapshot = read("chat");
  expect.soft(snapshot).toEqual([]);
  for (const runs of [workerRuns(rows), workerRuns(page!.messages, snapshot)]) {
    expect.soft(runs.filter(run => run.permission)).toEqual([]);
    expect.soft(runs.find(run => run.messageIds.includes(check.id))?.messageIds).toContain(back.id);
    expect.soft(runs.find(run => run.sessionId === "abc00001-second")?.messageIds).toEqual([other.id]);
  }
  for (const task of [{}, { paneNotesPendingIds: [check.id] }, { paneNotesDeliveredId: check.id }]) {
    const plan = planPaneDelivery(rows, new Set(), task, 8192);
    expect.soft(plan.waitIds).toEqual(new Set());
    expect.soft(plan.notes.join("\n")).not.toContain("PERMISSION: Review");
  }
});

it("settles by event time without clearing a same-time reopen or another owner", () => {
  const other = { ...late, id: "other", at: 6, text: "Launched Build\nSession: abc00001-second" };
  const member = { ...check, id: "member", from: { botId: "room", name: "Worker", color: "blue" as const } };
  const again = { ...check, id: "again", at: back.at };
  for (const tail of [[check, other, back], [back, check, other], [check, back, again, other]]) {
    const rows = [start, member, ...tail];
    const expected = tail.includes(again) ? [member.id, again.id] : [member.id];
    const runs = workerRuns(rows).filter(run => run.permission);
    expect.soft(runs.map(run => run.notes.at(-1)!.id)).toEqual(expected);
    const plan = planPaneDelivery(rows, new Set(), { paneNotesPendingIds: [check.id] }, 8192);
    expect.soft(plan.waitIds).toEqual(new Set(expected));
  }
});

it("keeps a legacy wait read-only when a typed close names just one of two late launches", () => {
  const other = { ...late, id: "other", text: "Launched Check\nSession: abc00001-second" };
  const rows = [check, late, other, { ...back, workerSessionId: "abc00001-first" }];
  const runs = workerRuns(rows);
  expect.soft(runs.filter(run => run.permission)).toMatchObject([{ ambiguous: true }]);
  expect.soft(rosterChip(runs, [{ sessionId: "abc00001-first" }]).permissionPanes.size).toBe(0);
  expect(planPaneDelivery(rows, new Set(), {}, 8192).waitIds).toEqual(new Set([check.id]));
});

it("matches a delayed request to a close with only one label before later reuse", () => {
  const other = { ...late, id: "other", at: 6, text: "Launched Build\nSession: abc00001-second" };
  for (const rows of [[close, check, other], [back, ask, other]]) {
    expect.soft(workerRuns(rows).filter(run => run.permission)).toEqual([]);
    expect.soft(planPaneDelivery(rows, new Set(), { paneNotesPendingIds: [ask.id] }, 8192).waitIds).toEqual(new Set());
  }
});

it("keeps both names read-only when a close without a label arrives out of order", () => {
  const build = { ...check, id: "build", text: "[pane abc00001] [Build] PERMISSION: Review" };
  for (const rows of [[check, build, close], [close, check, build], [check, close, build]]) {
    const runs = workerRuns(rows);
    expect.soft(runs.filter(run => run.permission).map(run => run.nick)).toEqual(["Check", "Build"]);
    expect.soft(rosterChip(runs, [{ sessionId: "abc00001-first" }]).permissionPanes.size).toBe(0);
    expect.soft(planPaneDelivery(rows, new Set(), {}, 8192).waitIds).toEqual(new Set([check.id, build.id]));
  }
});

it("keeps only the reopened request when a delayed legacy close precedes prefix reuse", () => {
  const next = { ...check, id: "again", at: 5, workerSessionId: "abc00001-second" };
  const other = { ...late, id: "other", at: 6, text: "Launched Build\nSession: abc00001-second" };
  for (const tail of [[check, back, other, next], [check, next, back, other]]) {
    const rows = [start, ...tail].map((row, i, all) => ({ ...row, parentId: all[i - 1]?.id ?? null }));
    replaceThread("chat", rows, rows.at(-1)!.id);
    expect.soft(read("chat").map(row => row.id)).toEqual([next.id]);
    const plan = planPaneDelivery(rows, new Set(), { paneNotesPendingIds: [check.id] }, 8192);
    expect.soft(plan.waitIds).toEqual(new Set([next.id]));
    expect.soft(plan.notes.filter(text => text.includes("PERMISSION: Review"))).toHaveLength(1);
  }
});

it.each([ask, check])("closes a legacy wait across a late launch and restart ($text)", async request => {
  const rows = [start, request, late, back];
  for (let i = 0; i < 225; i++) rows.push({ ...start, id: "line" + i, at: 5 + i, parentId: rows.at(-1)!.id });
  replaceThread("chat", rows, rows.at(-1)!.id);
  const before = workerPermissions("chat", late.id);
  expect(before.map(row => row.id)).toEqual([request.id]);
  closeMessageDb();
  const page = await chatListPage({ loaded: () => false }, "chat", 200);
  const after = read("chat");
  expect.soft(after).toEqual([]);
  for (const runs of [
    workerRuns(rows), workerRuns(page!.messages, after), workerRuns([request, late, back], before),
    workerRuns([late, back], before), workerRuns([back], before),
  ]) {
    expect.soft(runs.filter(run => run.permission)).toEqual([]);
  }
  for (const task of [{}, { paneNotesPendingIds: [request.id] }]) {
    const plan = planPaneDelivery(rows, new Set(), task, 8192);
    expect.soft(plan.waitIds).toEqual(new Set());
    if (task.paneNotesPendingIds) expect.soft(plan.notes.join("\n")).not.toContain("PERMISSION: Review");
    expect(planPaneDelivery(rows, new Set(), { paneNotesDeliveredId: plan.ids.at(-1) }, 8192).ids).toEqual([]);
  }
});

it("keeps a shared-prefix wait read-only when a late close cannot identify its session", () => {
  const other = { ...late, id: "other", parentId: late.id, text: "Launched Check\nSession: abc00001-second" };
  const rows = [start, check, late, other, { ...back, parentId: other.id }];
  replaceThread("chat", rows, back.id);
  const snapshot = read("chat");
  expect(snapshot).toMatchObject([{ id: check.id, workerSessionId: null }]);
  for (const runs of [workerRuns(rows), workerRuns([back], snapshot)]) {
    expect(runs.filter(run => run.permission)).toMatchObject([{ ambiguous: true }]);
    expect(rosterChip(runs, [{ sessionId: "abc00001-first" }]).permissionPanes.size).toBe(0);
  }
  expect(planPaneDelivery(rows, new Set(), {}, 8192).waitIds).toEqual(new Set([check.id]));
});

it.each([true, false])("ignores a different nickname on a quiet close with a hidden launch (%s)", launched => {
  const rows = launched ? [start, check, late] : [start, check];
  const other = { ...back, parentId: rows.at(-1)!.id, text: "[pane abc00001] [Build] PERMISSION CLOSED: Done" };
  replaceThread("chat", [...rows, other], other.id);
  const before = workerPermissions("chat", other.parentId);
  expect(workerRuns([other], before).filter(run => run.permission)).toHaveLength(1);
  expect(read("chat").map(row => row.id)).toEqual([check.id]);
  expect(planPaneDelivery([...rows, other], new Set(), {}, 8192).waitIds).toEqual(new Set([check.id]));
});

it("matches late launches by owner and nickname, keeping the other requests", () => {
  const build = { ...ask, id: "build", text: "[pane abc00001] [Build] PERMISSION: Review" };
  const member = { ...check, id: "member", from: { botId: "other", name: "Worker", color: "blue" as const } };
  const other = { ...late, id: "other", text: "Launched Build\nSession: abc00001-second" };
  for (const rows of [[build, member, check, late, other, back], [build, member, check, late, back, other]]) {
    const waits = workerRuns(rows).filter(run => run.permission);
    expect(waits.map(run => run.notes[0]!.id)).toEqual([build.id, member.id]);
    expect(waits[0]?.sessionId).toBe("abc00001-second");
    expect(planPaneDelivery(rows, new Set(), {}, 8192).waitIds).toEqual(new Set([build.id, member.id]));
  }
});

it.each([ask, check])("keeps the late pair closed when a second session reuses the prefix ($text)", request => {
  const other = { ...late, id: "other", at: 5, parentId: back.id, text: "Launched Check\nSession: abc00001-second" };
  const next = { ...request, id: "next", at: 6, parentId: other.id };
  const rows = [start, request, late, back, other, next];
  replaceThread("chat", rows, next.id);
  expect(workerPermissions("chat", other.id)).toEqual([]);
  expect(read("chat")).toMatchObject([{ id: next.id, workerSessionId: "abc00001-second" }]);
  const plan = planPaneDelivery(rows, new Set(), { paneNotesPendingIds: [request.id] }, 8192);
  expect(plan.waitIds).toEqual(new Set([next.id]));
  expect(plan.notes.filter(text => text.includes("PERMISSION: Review"))).toHaveLength(1);
});

it.each(["same time", "delayed close", "delayed open"])("delivers only the newest request after a late launch (%s)", order => {
  const again = { ...check, id: "again", at: order === "same time" ? back.at : back.at + 1 };
  const tail = order === "delayed close" ? [check, late, again, back] : order === "delayed open" ? [late, again, back, check] : [check, late, back, again];
  const rows = [start, ...tail].map((row, i, all) => ({ ...row, parentId: all[i - 1]?.id ?? null }));
  replaceThread("chat", rows, rows.at(-1)!.id);
  expect(read("chat").map(row => row.id)).toEqual([again.id]);
  const plan = planPaneDelivery(rows, new Set(), { paneNotesPendingIds: [check.id] }, 8192);
  expect(plan.waitIds).toEqual(new Set([again.id]));
  expect(plan.notes.filter(text => text.includes("PERMISSION: Review"))).toHaveLength(1);
});

it("keeps the host session on unlabelled notes when two panes share a prefix", async () => {
  const store = new Store(() => ({ instanceId: "test", model: "test" }));
  const { id, threadId } = store.createBot();
  const receipts = createMailboxReceipts(Promise.resolve([]));
  const secret = "test";
  const post = async (pane: string, permission: "open" | "closed") => {
    const messageId = crypto.randomUUID();
    const text = permission === "open" ? "PERMISSION: Review" : "PERMISSION CLOSED: Done";
    // SAFETY: The mailbox reads only the body stream and headers supplied below.
    const req = Readable.from([Buffer.from(JSON.stringify({ text, permission, messageId }))]) as IncomingMessage;
    req.headers = {
      "x-orbit-pane": pane, "x-orbit-bot": id, "x-orbit-teacher": id,
      authorization: "Bearer " + mailboxGrant(secret, pane, id, id),
      "x-orbit-permission": "Bearer " + permissionGrant(messageId, permission, text)(secret, pane, id, id),
    };
    const reply = await receiveMailboxPost(req, {
      secret, store, receipts, origin: "local", label: async () => null, auto: async () => false,
      async attention() {}, reported() {}, refresh() {}, notify() {}, arrived() {},
    });
    expect(reply.status).toBe(200);
  };
  const first = "abc00001-first", second = "abc00001-second";
  await post(first, "open");
  await post(second, "open");
  await post(first, "closed");
  const rows = store.activePath(threadId);
  const panes = [first, second].map(sessionId => ({ sessionId }));
  expect(rosterChip(workerRuns(rows), panes).permissionPanes).toEqual(new Set([second]));
  expect(read(threadId).map(row => row.id)).toEqual([rows[1]!.id]);
  expect(planPaneDelivery(rows, new Set(), {}, 8192).waitIds).toEqual(new Set([rows[1]!.id]));
});

it("keeps an ambiguous legacy request when a pair of matching panes resume", () => {
  const resume: Message = { ...start, role: "bot", kind: "launch", at: 3, text: "Resumed Check\nSession: abc00001-first" };
  const other = { ...resume, id: "other", text: "Resumed Check\nSession: abc00001-second" };
  expect(planPaneDelivery([ask, resume, other], new Set(), {}, 8192).waitIds).toEqual(new Set([ask.id]));
});

it("keeps separately labelled legacy requests after both launches", () => {
  const first: Message = { ...start, role: "bot", kind: "launch", at: 0, text: "Launched Check\nSession: abc00001-first" };
  const second = { ...first, id: "second", at: 1, text: "Launched Build\nSession: abc00001-second" };
  const check = { ...ask, text: "[pane abc00001] [Check] PERMISSION: Review" };
  const build = { ...ask, id: "other", text: "[pane abc00001] [Build] PERMISSION: Review" };
  const resume = { ...second, id: "resume", at: 8, text: "Resumed Build\nSession: abc00001-second\nSubmitted: 4" };
  const rows = [first, second, check, build, resume];
  expect(workerRuns(rows).filter(run => run.permission).map(run => run.sessionId)).toEqual(["abc00001-first"]);
  expect(planPaneDelivery(rows, new Set(), {}, 8192).waitIds).toEqual(new Set([check.id]));
});

it.each([undefined, null, "abc00001-first", "abc00001-second"])("checks both launches before a shared-prefix request (%s)", workerSessionId => {
  const first: Message = { ...start, role: "bot", kind: "launch", at: 0, text: "Launched Check\nSession: abc00001-first" };
  const second = { ...first, id: "second", at: 1, parentId: first.id, text: "Launched Build\nSession: abc00001-second" };
  const request = { ...ask, parentId: second.id, workerSessionId };
  const resume = { ...second, id: "resume", at: 8, parentId: ask.id, text: "Resumed Build\nSession: abc00001-second\nSubmitted: 4" };
  const rows = [first, second, request, resume];
  const expected = workerSessionId === "abc00001-second" ? [] : [workerSessionId ?? null];
  replaceThread("chat", rows, resume.id);
  const snapshot = read("chat");
  for (const runs of [workerRuns(rows), workerRuns([resume], snapshot), workerRuns([request, resume], snapshot)]) {
    expect.soft(runs.filter(run => run.permission).map(run => run.sessionId)).toEqual(expected);
  }
  expect(planPaneDelivery(rows, new Set(), {}, 8192).waitIds).toEqual(new Set(expected.length ? [ask.id] : []));
});

it.each(["Check", "Build"])("keeps the other session through a cold resume of %s with a shared prefix", async label => {
  const first = "abc00001-first", second = "abc00001-second";
  const panes = [first, second].map(sessionId => ({ sessionId }));
  const launch: Message = { ...start, role: "bot", kind: "launch", text: "Launched Check\nSession: " + first };
  const other = { ...launch, id: "other", at: 3, parentId: ask.id, text: `Launched ${label}\nSession: ${second}` };
  const next = { ...ask, id: "next", at: 4, parentId: other.id };
  const rows = [launch, ask, other, next];
  for (let i = 0; i < 225; i++) rows.push({ ...start, id: "line" + i, at: 5 + i, parentId: rows.at(-1)!.id });
  const resume = { ...other, id: "resume", at: 240, parentId: rows.at(-1)!.id, text: `Resumed ${label}\nSession: ${second}\nSubmitted: 235` };
  replaceThread("chat", rows, resume.parentId);
  const before = read("chat");
  appendMessage("chat", resume);
  closeMessageDb();
  const page = await chatListPage({ loaded: () => false }, "chat", 200);
  const after = read("chat");
  expect(after.map(row => row.id)).toEqual([ask.id]);
  for (const snapshot of [before, after]) {
    for (const visible of [page!.messages, [ask, resume], [...rows, resume]]) {
      const runs = workerRuns(visible, snapshot);
      expect(rosterChip(runs, panes).permissionPanes).toEqual(new Set([first]));
      expect(runs.filter(run => run.permission).map(run => run.sessionId)).toEqual([first]);
    }
  }
});

it("delivers the first request once when another session with the same prefix resumes", () => {
  const launch: Message = { ...start, role: "bot", kind: "launch", text: "Launched Check\nSession: abc00001-first" };
  const other = { ...launch, id: "other", at: 3, text: "Launched Check\nSession: abc00001-second" };
  const next = { ...ask, id: "next", at: 4 };
  const resume = { ...other, id: "resume", at: 5, text: "Resumed Check\nSession: abc00001-second\nSubmitted: 4" };
  const rows = [launch, ask, other, next, resume];
  const plan = planPaneDelivery(rows, new Set(), { paneNotesPendingIds: [ask.id] }, 8192);
  expect(plan.waitIds).toEqual(new Set([ask.id]));
  expect(plan.notes.filter(text => text.includes("PERMISSION: Review"))).toHaveLength(1);
  expect(planPaneDelivery(rows, new Set(), { paneNotesDeliveredId: plan.ids.at(-1) }, 8192).ids).toEqual([]);
});

it.each([true, false])("keeps the permission flag off page only when the resume came first (%s)", async (first) => {
  const resume: Message = {
    id: "resume", role: "bot", kind: "launch", at: ask.at, text: "Resumed abc00001\nSession: abc00001-live\nSubmitted: 2",
  };
  const rows = first ? [start, { ...resume, parentId: start.id }, { ...ask, parentId: resume.id }]
    : [start, ask, { ...resume, parentId: ask.id }];
  for (let i = 0; i < 225; i++) rows.push({ ...start, id: "row" + i, at: 3 + i, parentId: rows.at(-1)!.id });
  replaceThread("chat", rows, rows.at(-1)!.id);
  closeMessageDb();
  const page = await chatListPage({ loaded: () => false }, "chat", 200);
  const permissions = read("chat");
  expect(permissions.map(row => row.id)).toEqual(first ? [ask.id] : []);
  expect(workerRuns(page!.messages, permissions).filter(run => run.permission)).toHaveLength(first ? 1 : 0);
});

it.each([199, 200, 237])("reads one open request and its quiet close on a cold page with %i later rows", async (count) => {
  for (const closed of [false, true]) {
    const rows = closed ? [start, ask, close] : [start, ask];
    for (let i = 0; i < count; i++) rows.push({ ...start, at: 10 + i, id: "r" + i, parentId: rows.at(-1)!.id });
    replaceThread("chat", rows, rows.at(-1)!.id);
    closeMessageDb();
    const page = await chatListPage({ loaded: () => false }, "chat", 200);
    expect(page?.messages).toEqual(rows.slice(-200));
    expect(page?.hasMore).toBe(true);
    const permissions = read("chat");
    expect(permissions).toEqual(closed ? [] : [ask]);
    expect(workerRuns(page!.messages, permissions).filter((run) => run.permission)).toHaveLength(closed ? 0 : 1);
  }
});

it("skips ordinary history and follows the selected branch through edits and synced changes", () => {
  const rows = [start, ask, close];
  for (let i = 0; i < 1_000; i++) rows.push({ ...start, id: "r" + i, parentId: i ? "r" + (i - 1) : ask.id });
  replaceThread("fork", rows, close.id);
  expect(read("fork")).toEqual([]);
  setActiveLeaf("fork", "r999");
  expect(read("fork")).toEqual([ask]);
  applySyncedRows("fork", [{ ...rows[3]!, parentId: start.id }]);
  expect(read("fork")).toEqual([]);
  applySyncedRows("fork", [{ ...rows[3]!, parentId: ask.id }]);
  expect(read("fork")).toEqual([ask]);
  appendMessage("fork", { ...start, id: "edit" });
  expect(read("fork")).toEqual([]);
});

it("keeps verified waits separate by thread and room member, including a reopen at the same timestamp", () => {
  const from = { botId: "one", name: "Worker", color: "blue" };
  const other = { ...ask, id: "other", from: { ...from, botId: "two" }, parentId: ask.id };
  replaceThread("room", [start, { ...ask, from }, other, { ...close, from, parentId: other.id }], close.id);
  replaceThread("direct", [start, ask, { ...close, workerPermission: undefined }], close.id);
  expect(read("room")).toEqual([other]);
  expect(read("direct")).toEqual([ask]);
  appendMessage("room", { ...ask, id: "again", at: close.at, from, parentId: close.id });
  expect(read("room").map((row) => row.id).sort()).toEqual(["again", "other"]);
  expect(read("direct")).toEqual([ask]);
});

it("respects a real resume and does not treat report text as a host close", () => {
  const note = { ...ask, id: "done", workerPermission: undefined, text: "[pane abc00001] DONE abc00001", at: 4, parentId: ask.id };
  replaceThread("task", [start, ask, note], note.id);
  expect(read("task")).toEqual([ask]);
  appendMessage("task", { ...start, id: "resume", role: "bot", kind: "launch", at: 5, text: "Resumed abc00001\nSession: abc00001-live", parentId: note.id });
  expect(read("task")).toEqual([]);
});

it("keeps a synced branch root separate from legacy rows without parents", () => {
  const legacy: Message = { ...start, id: "legacy", parentId: undefined };
  replaceThread("sync", [start, ask, legacy], legacy.id);
  expect(read("sync")).toEqual([ask]);
  applySyncedRows("sync", [{ ...legacy, parentId: null }]);
  expect(read("sync")).toEqual([]);
});

it("reads a long linear thread by key and skips its ordinary rows and progress notes", () => {
  const rows = [start, ask];
  const progress: Message = { ...ask, workerPermission: undefined, text: "[pane abc00001] Working" };
  for (let i = 0; i < 1_000; i++) rows.push({ ...(i % 5 ? start : progress), id: "line" + i, parentId: rows.at(-1)!.id });
  replaceThread("linear", rows, rows.at(-1)!.id);
  const db = messageDatabase();
  expect(db.prepare("SELECT count(*) AS count FROM worker_steps WHERE thread_id = ?").get("linear")?.count).toBe(1);
  const prepared = vi.spyOn(db, "prepare");
  try {
    expect(read("linear")).toEqual([ask]);
    const queries = new Set(prepared.mock.calls.map(([sql]) => sql));
    for (const sql of queries) {
      const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all();
      expect(plan.map((step) => step.detail).join(" ")).not.toMatch(/SCAN (?:messages|worker_steps|worker_step_rows|m|s)\b|TEMP B-TREE/);
    }
  } finally {
    prepared.mockRestore();
  }
});

it("projects a long history a few rows per step", () => {
  const rows = [start];
  const add = (row: Message) => rows.push({ ...row, parentId: rows.at(-1)!.id, at: 10 + rows.length });
  for (let i = 0; i < 1_500; i++) {
    add(launched(i));
    if (i % 3 === 0) add(requested(i));
  }
  replaceThread("paused", rows, rows.at(-1)!.id);
  const step = workerPermissionsJob("paused", rows.at(-1)!.id);
  const { has } = Map.prototype;
  let looks = 0, most = 0;
  vi.spyOn(Map.prototype, "has").mockImplementation(function (this: Map<unknown, unknown>, key) {
    looks++;
    return has.call(this, key);
  });
  let found: ReturnType<typeof step>;
  try {
    while (!found) {
      looks = 0;
      found = step(0);
      most = Math.max(most, looks);
    }
  } finally {
    vi.restoreAllMocks();
  }
  expect(most).toBeLessThan(50);
  expect(found.snapshot).toEqual(workerProjection(rows.slice(1)));
  expect(found.snapshot).toHaveLength(500);
});

it("reads few rows for a history that jumps between two PCs' lines", () => {
  // every pair of launches is stored below the pair that follows it
  const order = Array.from({ length: 1_200 }, (_, i) => launched(i));
  const linked = order.map((row, i): Message => ({ ...row, parentId: order[i - 1]?.id ?? null }));
  const stored = Array.from({ length: 600 }, (_, pair) => linked.slice(pair * 2, pair * 2 + 2)).toReversed().flat();
  applySyncedRows("jumps", [...stored, { ...reported(1), at: 5_000, parentId: linked.at(-1)!.id }]);
  const count = countRows();
  let found: Message[];
  try {
    found = workerPermissions("jumps", "report1");
  } finally {
    vi.restoreAllMocks();
  }
  expect(found.map((row) => row.id)).toEqual(["report1"]);
  expect(count.rows).toBeLessThan(1_200 * 8);
});

it("keeps another pane's completion and resume through repeated reports", () => {
  const session = "abc00001-first";
  const done: Message = { ...ask, id: "first", workerPermission: undefined, workerSessionId: session, text: "[pane abc00001] DONE Check branch=local sha=12345678 dirty=no", at: 8 };
  const rows = [start, { ...resume, parentId: start.id }, { ...done, parentId: resume.id }];
  for (let i = 0; i < 205; i++) rows.push({ ...done, id: "other" + i, parentId: rows.at(-1)!.id, at: 10 + i,
    workerSessionId: "def00002-second", text: "[pane def00002] DONE Other branch=local sha=12345678 dirty=no" });
  const leaf = rows.at(-1)!.id;
  replaceThread("busy", rows, leaf);
  expect.soft(read("busy").map(row => row.id)).toContain(done.id);
  expect(supersededReport("busy", leaf, session, 3)).toBe(true);
});

it.each(["DONE", "FAIL", "BLOCKED"])("settles only an earlier verified wait on a current %s report", status => {
  const workerSessionId = "abc00001-first";
  const open = { ...ask, workerSessionId };
  const done = { ...open, id: "done", at: 5, workerPermission: undefined, text: `[pane abc00001] ${status} Check branch=local sha=12345678 dirty=no` };
  replaceThread("chat", [open, { ...done, parentId: open.id }], done.id);
  expect(workerPermissions("chat", done.id).map(row => row.id)).toEqual([done.id]);
  expect(workerRuns([open, done]).some(run => run.permission)).toBe(false);
  expect(workerRuns([open, done, { ...open, id: "again", at: 6 }]).some(run => run.permission)).toBe(true);
  expect(workerRuns([open, { ...done, workerSessionId: "abc00001-other" }]).some(run => run.permission)).toBe(true);
});

it("does not attach a projected request to another session's legacy close", () => {
  const projected = { ...check, workerSessionId: "abc00001-first" };
  const rows = [{ ...second, at: 3 }, { ...back, at: 4 }];
  expect(workerRuns(rows, [projected]).filter(run => run.permission).map(run => run.sessionId)).toEqual([projected.workerSessionId]);
});

it("backfills a resume on upgrade even before the first scoped report", () => {
  const leaf = { ...resume, parentId: start.id };
  replaceThread("upgrading", [start, leaf], leaf.id);
  const db = messageDatabase();
  db.prepare("DELETE FROM worker_steps WHERE thread_id = ?").run("upgrading");
  db.exec("DROP INDEX messages_worker_reports");
  closeMessageDb();
  expect(supersededReport("upgrading", leaf.id, "abc00001-first", 3)).toBe(true);
  expect(supersededReport("upgrading", leaf.id, "abc00001-first", 5)).toBe(false);
});

const session = "abc00001-first";
const wait = { ...ask, workerSessionId: session };
const completed: Message = {
  ...wait, id: "completed", at: 5, workerPermission: undefined, parentId: wait.id,
  text: "[pane abc00001] DONE Check branch=local sha=12345678 dirty=no",
};

it.each(["FAIL", "BLOCKED", "other panes"])("does not revive a completed request behind %s", status => {
  const rows = [start, wait, completed];
  for (let i = 0; i < (status === "other panes" ? 201 : 1); i++) {
    const prefix = status === "other panes" ? i.toString(16).padStart(8, "0") : "abc00001";
    rows.push({ ...completed, id: "r" + i, parentId: rows.at(-1)!.id, at: 6 + i,
      workerSessionId: status === "other panes" ? prefix + "-other" : session,
      text: completed.text!.replace("abc00001", prefix).replace("DONE", status === "other panes" ? "DONE" : status) });
  }
  replaceThread("stale", rows, rows.at(-1)!.id);
  expect.soft(read("stale").filter(row => row.workerPermission)).toEqual([]);
  expect(read("stale").length).toBe(status === "other panes" ? 200 : 1);
  rows.push({ ...wait, id: "fresh", at: 400, parentId: rows.at(-1)!.id });
  replaceThread("stale", rows, "fresh");
  expect(read("stale").filter(row => row.workerPermission).map(row => row.id)).toEqual(["fresh"]);
});

it("does not send a delayed permission after its completion crossed the receipt", () => {
  const done = { ...completed, parentId: start.id };
  const rows = [start, done, { ...wait, parentId: done.id }];
  const plan = (messages: Message[]) => planPaneDelivery(messages, new Set(), { paneNotesDeliveredId: done.id }, 8192).waitIds;
  expect.soft(plan(rows)).toEqual(new Set());
  const store = new Store(() => ({ instanceId: "codex", model: "fixture" }));
  const { threadId } = store.createBot();
  for (const row of rows) store.appendMessage(threadId, row);
  expect.soft(plan(store.activePath(threadId))).toEqual(new Set());
  expect(plan([start, done, { ...wait, at: 6 }])).toEqual(new Set([wait.id]));
  expect(plan([start, done, { ...wait, workerSessionId: "abc00001-second" }])).toEqual(new Set([wait.id]));
});

it("reads the worker history again only when a worker event could have changed it", () => {
  const id = "busy-live";
  const words = (key: string, at: number, parentId: string): Message => ({ id: key, role: "bot", kind: "text", at, parentId, text: key });
  const step = (key: string, at: number, parentId: string, ok?: boolean): Message => ({ id: key, role: "bot", kind: "activity", at, parentId, tool: { name: "Read", ok } });
  replaceThread(id, [start, ask, close], close.id);
  let walks = 0;
  const settledAt = (leaf: string) => {
    const prepared = vi.spyOn(messageDatabase(), "prepare");
    try {
      const settled = workerPage([ask], id, leaf)[0]?.workerPermissionSettled;
      walks += prepared.mock.calls.filter(([sql]) => sql.includes(" AS parentId, ")).length;
      return settled;
    } finally {
      prepared.mockRestore();
    }
  };
  expect(settledAt(close.id)).toBe(true);
  expect(walks).toBe(1);
  appendMessage(id, words("w1", 10, close.id));
  appendMessage(id, step("s1", 11, "w1"));
  expect(settledAt("s1")).toBe(true);
  applySyncedRows(id, [step("s1", 11, "w1", true)]);
  appendMessage(id, words("w2", 12, "s1"));
  expect(settledAt("w2")).toBe(true);
  expect(walks).toBe(1);

  const reask: Message = { ...ask, id: "reask", at: 13, parentId: "w2" };
  appendMessage(id, reask);
  expect(workerPermissions(id, reask.id).map((row) => row.id)).toEqual([reask.id]);
  appendMessage(id, words("w3", 14, reask.id));
  expect(workerPermissions(id, "w3").map((row) => row.id)).toEqual([reask.id]);

  // a reply on a branch from before the close sees the request open again
  appendMessage(id, words("fork", 15, ask.id));
  expect(workerPermissions(id, "fork").map((row) => row.id)).toEqual([ask.id]);
  expect(workerPermissions(id, "w3").map((row) => row.id)).toEqual([reask.id]);
  // an earlier row moved to another parent changes the branch
  applySyncedRows(id, [step("s1", 11, ask.id, true)]);
  expect(settledAt("w2")).toBeUndefined();
});

it("reads thousands of hidden worker notes once while Show earlier loads page after page of a live chat", async () => {
  const id = "busy-earlier";
  const rows: Message[] = Array.from({ length: 6000 }, (_, i): Message => {
    const base = { id: `row${i}`, role: "bot" as const, at: i + 1, parentId: i ? `row${i - 1}` : null };
    if (i % 25 === 0) return { ...base, kind: "text", text: `words ${i}` };
    const closed = i % 2 === 0;
    return { ...base, kind: "note", workerSessionId: "abc00001-first", workerPermission: closed ? "closed" : "open",
      text: `[pane abc00001] [Check] PERMISSION${closed ? " CLOSED: The worker has moved on." : ": Review the request in the worker."}` };
  });
  replaceThread(id, rows, rows.at(-1)!.id);
  const prepared = vi.spyOn(messageDatabase(), "prepare");
  try {
    let before = rows.at(-200)!.id;
    for (let press = 0; press < 5; press++) {
      const page = await coldPageBefore({ loaded: () => false }, id, before, 1000);
      expect(page?.messages).toHaveLength(1000);
      // every request but the newest is settled, so no hidden note comes back as waiting
      expect(page!.messages.filter((row) => row.workerPermission === "open" && !row.workerPermissionSettled)).toEqual([]);
      before = page!.messages[0]!.id;
      appendMessage(id, { id: `live${press}`, role: "bot", kind: "text", at: 7000 + press, parentId: storedHead(id)!, text: "still replying" });
    }
    expect(prepared.mock.calls.filter(([sql]) => sql.includes(" AS parentId, "))).toHaveLength(1);
  } finally {
    prepared.mockRestore();
  }
});

it("reads the list's worker status without a history check per quiet chat", async () => {
  const ids = Array.from({ length: 80 }, (_, i) => `quiet-${i}`);
  for (const id of ids) replaceThread(id, [start], start.id);
  replaceThread("busy", [start, ask], ask.id);
  const count = countRows();
  try {
    const found = await lateWorkerStatus([...ids, "busy"], (id) => storedHead(id) ?? null, 200);
    expect(found.get("busy")?.open).toEqual([ask.id]);
    for (const id of ids) expect(found.get(id)).toEqual({ workerPermissions: [], open: [] });
    expect(count.statements).toBeLessThan(ids.length);
  } finally {
    vi.restoreAllMocks();
  }
});

it("includes a first request that arrives while the list reads another chat", async () => {
  replaceThread("quiet", [start], start.id);
  replaceThread("working", [start, ask], ask.id);
  const status = lateWorkerStatus(["quiet", "working"], (id) => storedHead(id) ?? null, 200, 0);
  appendMessage("quiet", ask);
  expect((await status).get("quiet")?.open).toEqual([ask.id]);
});

it("reads a long chat's helper history and requests a few rows at a time", async () => {
  const id = "small-reads";
  const rows = [start, ...Array.from({ length: 300 }, (_, i) => requested(i)), ...Array.from({ length: 300 }, (_, i) => ({ ...reported(i), at: 400 + i }))];
  replaceThread(id, rows.map((row, i) => (i ? { ...row, parentId: rows[i - 1]!.id } : row)), rows.at(-1)!.id);
  // SAFETY: only the argument list all() takes is passed on.
  const all = StatementSync.prototype.all as (...args: unknown[]) => Array<Record<string, never>>;
  let most = 0;
  vi.spyOn(StatementSync.prototype, "all").mockImplementation(function (this: StatementSync, ...args: unknown[]) {
    const found = all.apply(this, args);
    most = Math.max(most, found.length);
    return found;
  });
  try {
    const found = await lateWorkerStatus([id], (threadId) => storedHead(threadId) ?? null, 200);
    expect(found.get(id)?.open).toEqual([]);
    expect(most).toBeGreaterThan(0);
    expect(most).toBeLessThanOrEqual(8);
  } finally {
    vi.restoreAllMocks();
  }
});

it("reuses the worker history for pages on the same unchanged branch", () => {
  const id = "busy-pages";
  replaceThread(id, [start, ask, close], close.id);
  const page = (head: string) => workerPage([ask], id, head)[0]?.workerPermissionSettled;
  expect(page(close.id)).toBe(true);
  const prepared = vi.spyOn(messageDatabase(), "prepare");
  try {
    expect(read(id)).toEqual([]);
    expect(page(close.id)).toBe(true);
    expect(prepared.mock.calls.some(([sql]) => sql.includes("FROM worker_steps"))).toBe(false);
  } finally {
    prepared.mockRestore();
  }
  expect(page(ask.id)).toBeUndefined();
  expect(page(close.id)).toBe(true);
  applySyncedRows(id, [{ ...close, workerPermission: undefined, text: "Still running" }]);
  expect(page(close.id)).toBeUndefined();
  const result = read(id);
  expect(result.map(m => m.id)).toEqual([ask.id]);
  result[0]!.text = "mutated by the caller";
  expect(read(id)[0]?.text).toEqual(ask.text);
  const external = new Set<string>();
  workerPermissions(id, close.id, external);
  external.add(ask.id);
  expect(page(close.id)).toBeUndefined();
  const db = messageDatabase();
  db.exec("BEGIN");
  try {
    db.prepare("UPDATE messages SET json = ? WHERE thread_id = ? AND id = ?").run(JSON.stringify(close), id, close.id);
    expect(page(close.id)).toBe(true);
  } finally {
    db.exec("ROLLBACK");
  }
  expect(page(close.id)).toBeUndefined();
  closeMessageDb();
  expect(page(close.id)).toBeUndefined();
  applySyncedRows(id, [close]);
  expect(page(close.id)).toBe(true);
});

it("finds an open request when sync delivers the missing message above it", () => {
  const id = "late-parent";
  const gap: Message = { id: "gap", role: "bot", kind: "text", at: 10, parentId: ask.id, text: "gap" };
  const leaf: Message = { ...gap, id: "leaf", at: 11, parentId: gap.id, text: "leaf" };
  replaceThread(id, [start, ask], ask.id);
  applySyncedRows(id, [leaf]);
  expect(workerPermissions(id, leaf.id)).toEqual([]);
  applySyncedRows(id, [gap]);
  expect(workerPermissions(id, leaf.id).map((row) => row.id)).toEqual([ask.id]);
});

const synced = (message: Message): SyncChange => ({ cursor: 0, kind: "row", rowId: message.id, value: message, conflict: false });
const picked = (id: string): SyncChange => ({ cursor: 0, kind: "head", rowId: "", value: id, conflict: false });

it("announces only the pick a synced page ends on, in a chat and in a group", () => {
  const store = new Store(() => ({ instanceId: "fake", model: "m" }));
  const bot = store.createBot({}, { seedMessages: false });
  const group = store.createGroup("Plans", [bot.id]);
  const rooms = createRoomThreads({ store, botMap: () => ({}), syncId: (id) => id });
  const seen: Array<[string, string | null]> = [];
  store.onChange((change) => {
    if (change.type === "thread") seen.push(["pick", change.activeLeafId]);
    else if (change.type === "message" || change.type === "message.patch") seen.push([change.type, change.message.id]);
  });
  const said = (id: string, parentId: string | null, text = id): Message => ({ id, role: "bot", kind: "text", at: 1, parentId, text });
  const page = [synced(said("a", null)), picked("a"), synced(said("b", "a")), picked("b"), synced(said("a", null, "edited")), picked("b"), synced(said("c", "b"))];
  const told = [["message", "a"], ["message", "b"], ["message.patch", "a"], ["pick", "b"], ["message", "c"]];
  store.applySyncChanges(bot.id, bot.threadId, page);
  expect(seen.splice(0)).toEqual(told);
  expect(store.activeLeaf(bot.threadId)).toBe("b");
  rooms.apply(group.id, group.threadId, page);
  // an open group is put in order at its pick, so every line comes first
  expect(seen.splice(0)).toEqual([...told.filter(([type]) => type !== "pick"), ["pick", "b"]]);
  // a chat whose pick was cleared has no branch to show
  store.applySyncChanges(bot.id, bot.threadId, [{ ...picked("b"), value: null }]);
  expect(seen).toEqual([]);
});

/** Statement runs one call needs: each is a read on the thread that serves the app. */
function reads(work: () => void): number {
  const spies = (["get", "all"] as const).map((method) => vi.spyOn(StatementSync.prototype, method));
  try {
    work();
    return spies.reduce((count, spy) => count + spy.mock.calls.length, 0);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

it("batches the first bot list and reuses its answers across more chats than fit in worker history", () => {
  const chats = Array.from({ length: 16 }, (_, i) => `list-${i}`);
  const rows: Message[] = [start, { ...resume, parentId: start.id }, { ...wait, parentId: resume.id }];
  for (let i = 0; i < 256; i++) {
    rows.push({ ...late, id: `job${i}`, parentId: rows.at(-1)!.id, text: `Launched Job\nSession: ${String(i).padStart(8, "0")}-x` });
    rows.push({ ...start, id: `words${i}`, parentId: rows.at(-1)!.id });
  }
  const other = { ...completed, id: "other", parentId: rows.at(-1)!.id, workerSessionId: "abc00002-x",
    text: "[pane abc00002] FAIL Other branch=local sha=12345678 dirty=no" };
  const pending = { ...ask, id: "pending", parentId: completed.id, at: 8, workerSessionId: "abc00003-x", text: "[pane abc00003] PERMISSION: Review" };
  rows.push(other, { ...completed, parentId: other.id }, pending);
  const fork = { ...close, id: "fork", parentId: wait.id };
  const leaf = { ...start, id: "leaf", parentId: pending.id };
  for (const id of chats) replaceThread(id, [...rows, fork, leaf], leaf.id);
  const expected = workerProjection(rows);
  expect(expected.map(row => row.id)).toEqual(["pending", "completed", "other"]);
  const list = (head = leaf.id) => {
    for (const id of chats) {
      const settled = new Set<string>();
      expect(workerPermissions(id, head, settled)).toEqual(expected);
      expect([...settled]).toEqual([wait.id]);
    }
  };
  const first = reads(list);
  const repeat = reads(list);
  expect.soft(first).toBeLessThan(chats.length * 32);
  expect.soft(repeat).toBeLessThan(chats.length * 3);
  const reply: Message = { ...start, role: "bot", id: "reply", parentId: leaf.id, text: "typing" };
  for (const id of chats) appendMessage(id, reply);
  expect(reads(() => list(reply.id))).toBeLessThan(chats.length * 6);
  for (const id of chats) updateMessage(id, { ...reply, text: "finished" });
  expect(reads(() => list(reply.id))).toBeLessThan(chats.length * 3);
});

it.each(["current", "legacy"])("opens and answers a new request without rereading %s jobs after 77 other chats", (format) => {
  const id = "long-approvals";
  const rows = [start];
  const add = (row: Message) => rows.push({ ...row, parentId: rows.at(-1)!.id, at: rows.length });
  for (let i = 0; i < 1024; i++) {
    const workerSessionId = `abc00001-${i}`;
    add({ ...late, id: `job${i}`, text: `Launched Job\nSession: ${workerSessionId}` });
    const identity = format === "legacy" && i > 0 && i <= 232 ? undefined : workerSessionId;
    add({ ...ask, id: `ask${i}`, workerSessionId: identity });
    add({ ...close, id: `close${i}`, workerSessionId: identity });
    if (format === "legacy" && i % 3 === 1) add({ ...resume, id: `resume${i}`, text: `Resumed Job\nSession: ${workerSessionId}\nSubmitted: ${rows.length}` });
  }
  add(completed);
  add(wait);
  replaceThread(id, rows, wait.id);
  const check = () => {
    const settled = new Set<string>();
    const expected = workerProjection(rows, undefined, settled);
    const actual = new Set<string>();
    const count = reads(() => expect(workerPermissions(id, rows.at(-1)!.id, actual)).toEqual(expected));
    expect([...actual]).toEqual([...settled]);
    return count;
  };
  expect(check()).toBeLessThan(64);
  for (let i = 0; i < 77; i++) {
    const chat = `away-${i}`;
    replaceThread(chat, [start, ask], ask.id);
    read(chat);
  }
  expect(check()).toBe(1);
  for (const row of [{ ...start, id: "stream" }, { ...wait, id: "new" }, { ...close, workerSessionId: session }]) {
    add(row);
    appendMessage(id, rows.at(-1)!);
    expect.soft(check()).toBeLessThan(10);
    if (row.id === "stream") {
      rows.at(-1)!.text = "typing";
      updateMessage(id, rows.at(-1)!);
      expect(check()).toBeLessThan(3);
    }
  }
  expect(workerPage([wait, rows.at(-2)!], id, close.id).every(row => row.workerPermissionSettled)).toBe(true);
  const closed = rows.pop()!;
  expect.soft(check()).toBeLessThan(10);
  const fork = { ...start, id: "fork", parentId: "gap" };
  appendMessage(id, fork);
  expect(read(id)).toEqual([]);
  const gap = { ...start, id: "gap", parentId: "new" };
  applySyncedRows(id, [gap]);
  rows.push(gap, fork);
  expect.soft(check()).toBeLessThan(10);
  gap.parentId = closed.id;
  updateMessage(id, gap);
  rows.splice(-2, 0, closed);
  expect.soft(check()).toBeLessThan(10);

  // Editing a close below the shared branch point revives its request.
  const firstClose = rows[3]!;
  rows[3] = { ...start, id: firstClose.id, parentId: firstClose.parentId };
  updateMessage(id, rows[3]);
  check();
  expect(read(id).map(row => row.id)).toContain("ask0");
});

it("projects full session IDs in event order alongside late and unscoped evidence", () => {
  const id = "approval-order";
  const rows = [start];
  replaceThread(id, rows, start.id);
  const other = "abc00001-second";
  const input = [
    late, wait, { ...wait, id: "other", workerSessionId: other },
    { ...close, workerSessionId: other }, { ...wait, id: "tied", at: close.at, workerSessionId: other },
    { ...resume, text: "Resumed Check\nSession: abc00001-first\nSubmitted: 20" },
    { ...wait, id: "delayed", at: 19 }, { ...wait, id: "now", at: 20 },
    { ...close, id: "late-close", at: 18, workerSessionId: session },
    { ...completed, at: 21 }, { ...wait, id: "after", at: 21 },
    { ...close, id: "legacy", at: 22 }, { ...wait, id: "again", at: 23 },
  ];
  for (const row of input) {
    rows.push({ ...row, parentId: rows.at(-1)!.id });
    appendMessage(id, rows.at(-1)!);
    const settled = new Set<string>(), actual = new Set<string>();
    const expected = workerProjection(rows, undefined, settled);
    expect(workerPermissions(id, row.id, actual)).toEqual(expected);
    expect([...actual]).toEqual([...settled]);
  }
});

it("evicts whole answers under aggregate size pressure without clipping a wait", () => {
  const large = { ...ask, text: ask.text + "x".repeat(900_000) };
  for (let i = 0; i < 18; i++) {
    const id = `large-${i}`;
    replaceThread(id, [start, large], large.id);
    workerPermissions(id, large.id);
  }
  const check = (id: string) => expect(workerPermissions(id, large.id)).toEqual([large]);
  expect(reads(() => check("large-9"))).toBe(1);
  expect(reads(() => check("large-0"))).toBeGreaterThan(1);
});

it("rechecks reports, parents and settled waits after the detailed history was evicted", () => {
  const id = "evicted";
  const leaf = { ...start, id: "leaf", parentId: completed.id };
  replaceThread(id, [start, wait, completed, leaf], leaf.id);
  const check = (ids: string[], settled: boolean) => {
    expect(workerPermissions(id, leaf.id).map(row => row.id)).toEqual(ids);
    expect(!!workerPage([wait], id, leaf.id)[0]?.workerPermissionSettled).toBe(settled);
  };
  let next = 0;
  const cycle = () => {
    for (let i = 0; i < 9; i++) {
      const chat = `other-${next++}`;
      applySyncedRows(chat, [start, ask], ask.id);
      read(chat);
    }
  };
  check([completed.id], true);
  cycle();
  updateMessage(id, { ...start, id: completed.id, parentId: wait.id, text: "ordinary" });
  check([wait.id], false);
  cycle();
  updateMessage(id, completed);
  check([completed.id], true);
  cycle();
  updateMessage(id, { ...leaf, parentId: "gap" });
  check([], false);
  cycle();
  const gap = { ...start, id: "gap", parentId: wait.id };
  expect(() => withMessageTransaction(() => {
    applySyncedRows(id, [gap]);
    check([wait.id], false);
    cycle();
    throw new Error("undo");
  })).toThrow("undo");
  check([], false);
  cycle();
  applySyncedRows(id, [{ ...gap, parentId: completed.id }]);
  check([completed.id], true);
  cycle();
  messageDatabase().prepare("DELETE FROM messages WHERE thread_id = ? AND id = ?").run(id, gap.id);
  check([], false);
  expect(workerPermissions(id, wait.id)).toEqual([wait]);
});

/** A chat with many helper launches, then a line of its own for each of two PCs. */
function twoLines(id: string, launches: number): Message[] {
  const rows: Message[] = [start];
  for (let i = 0; i < launches; i++) rows.push({ id: `launch${i}`, role: "bot", kind: "launch", at: 10 + i, parentId: rows.at(-1)!.id, text: `Launched Job${i}\nSession: ${String(i).padStart(8, "0")}-x` });
  const fork = rows.at(-1)!.id;
  rows.push({ ...ask, id: "here", parentId: fork, at: 9000 }, { ...late, id: "there", parentId: fork, at: 9001 });
  replaceThread(id, rows, "here");
  return rows;
}

it("spares only the costliest walk and ages it out even when bot lists reuse its answer", () => {
  for (const [id, count] of [["larger", 2500], ["smaller", 2200]] as const) {
    twoLines(id, count);
    expect(read(id).map(row => row.id)).toEqual(["here"]);
  }
  const visit = (i: number) => {
    const id = `other-list-${i}`;
    replaceThread(id, [start, ask], ask.id);
    read(id);
  };
  for (let i = 0; i < 77; i++) visit(i);
  const switchBranch = (id: string) => reads(() => expect(workerPermissions(id, "there")).toEqual([]));
  expect(switchBranch("smaller")).toBeGreaterThan(30);
  expect(switchBranch("larger")).toBeLessThan(10);
  for (let i = 77; i < 220; i++) {
    visit(i);
    if (i % 20 === 0) expect(workerPermissions("larger", "there")).toEqual([]);
  }
  expect(reads(() => expect(read("larger").map(row => row.id)).toEqual(["here"]))).toBeGreaterThan(30);
});

it("reads a chat's helpers once for a page whose pick moves with every row, though the page is still being saved", () => {
  const id = "moving-pick";
  twoLines(id, 500);
  expect(workerPermissions(id, "here").map((row) => row.id)).toEqual(["here"]);
  const moved = reads(() => withMessageTransaction(() => {
    let parentId = "there";
    for (let i = 0; i < 50; i++) {
      applySyncedRows(id, [{ id: `step${i}`, role: "bot", kind: "activity", at: 9100 + i, parentId, tool: { name: "Read" } }]);
      parentId = `step${i}`;
      expect(workerPermissions(id, parentId)).toEqual([]);
    }
  }));
  // a few key lookups for each pick, never the 500 launches above them
  expect(moved).toBeLessThan(50 * 10);
  expect(reads(() => expect(workerPermissions(id, "here").map((row) => row.id)).toEqual(["here"]))).toBeLessThan(10);
});

it("forgets what it read of a page that was undone", () => {
  const id = "undone-page";
  twoLines(id, 3);
  const opened: Message = { ...ask, id: "opened", parentId: "there", at: 9100 };
  expect(() => withMessageTransaction(() => {
    applySyncedRows(id, [opened]);
    expect(workerPermissions(id, "opened").map((row) => row.id)).toEqual(["opened"]);
    throw new Error("full disk");
  })).toThrow("full disk");
  // the undone row's place in the file goes to the next one
  applySyncedRows(id, [{ ...opened, kind: "text", workerPermission: undefined, text: "words" }]);
  expect(workerPermissions(id, "opened")).toEqual([]);
  // part of a page undone, the rest saved
  withMessageTransaction(() => {
    expect(() => withMessageTransaction(() => {
      applySyncedRows(id, [{ ...opened, id: "part" }]);
      expect(workerPermissions(id, "part").map((row) => row.id)).toEqual(["part"]);
      throw new Error("bad row");
    })).toThrow("bad row");
    applySyncedRows(id, [{ ...opened, id: "part", kind: "text", workerPermission: undefined, text: "words" }]);
    expect(workerPermissions(id, "part")).toEqual([]);
  });
});

it("drops a report it kept once sync turns that row into words", () => {
  const id = "unsaid-report";
  const report: Message = { ...ask, id: "report", at: 4, parentId: late.id, workerPermission: undefined, workerSessionId: "abc00001-first", text: "[pane abc00001] [Check] DONE CHECK branch=local" };
  const other: Message = { ...late, id: "other", at: 5, parentId: report.id, text: "Launched Other\nSession: abc00002-first" };
  const line = (key: string): Message => ({ id: key, role: "bot", kind: "text", at: 6, parentId: other.id, text: key });
  replaceThread(id, [start, { ...late, parentId: start.id }, report, other, line("here"), line("there")], "here");
  const shown = (leaf: string) => workerPermissions(id, leaf).map((row) => row.id);
  expect(shown("here")).toContain(report.id);
  applySyncedRows(id, [{ ...report, kind: "text", workerSessionId: undefined, text: "words" }]);
  expect(shown("here")).not.toContain(report.id);
  expect(shown("there")).not.toContain(report.id);
});

it("looks past a missing message again once it arrives, from a line that left it further up", () => {
  const id = "late-parent-above";
  const gap: Message = { id: "gap", role: "bot", kind: "text", at: 10, parentId: ask.id, text: "gap" };
  const below: Message = { ...gap, id: "below", at: 11, parentId: gap.id, text: "below" };
  const launch: Message = { ...late, id: "launch", at: 12, parentId: below.id, text: "Launched Other\nSession: abc00002-first" };
  const leaf: Message = { ...gap, id: "leaf", at: 13, parentId: launch.id, text: "leaf" };
  replaceThread(id, [start, ask], ask.id);
  applySyncedRows(id, [below, launch, leaf]);
  expect(workerPermissions(id, leaf.id).map((row) => row.id)).not.toContain(ask.id);
  applySyncedRows(id, [gap]);
  expect(workerPermissions(id, leaf.id).map((row) => row.id)).toContain(ask.id);
});

it("answers from what it kept exactly as from a fresh read, through any mix of branches, edits, deletes and undone pages", () => {
  for (let seed = 1; seed <= 25; seed++) {
    let state = seed;
    const random = (below: number) => {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0;
      return (state >>> 8) % below;
    };
    const id = `mixed${seed}`;
    const rows: Message[] = [];
    // parents sync has not delivered yet
    const awaited: string[] = [];
    let at = 1;
    const make = (key: string, parentId: string | null | undefined): Message => {
      const pane = `abc0000${random(3)}`;
      const session = `${pane}-s${random(2)}`;
      const base = { id: key, role: "bot" as const, at: at++, parentId };
      const kinds: Array<() => Message> = [
        () => ({ ...base, kind: "text", text: key }),
        () => ({ ...base, kind: "activity", tool: { name: "Read", ok: random(2) === 1 } }),
        () => ({ ...base, kind: "launch", text: `${random(4) ? "Launched" : "Resumed"} Check\nSession: ${session}` }),
        () => ({ ...base, kind: "note", workerPermission: "open", workerSessionId: random(2) ? session : undefined, text: `[pane ${pane}] [Check] PERMISSION: Review` }),
        () => ({ ...base, kind: "note", workerPermission: "closed", workerSessionId: random(2) ? session : undefined, text: `[pane ${pane}] [Check] PERMISSION CLOSED: Done` }),
        () => ({ ...base, kind: "note", workerSessionId: session, text: `[pane ${pane}] [Check] ${["DONE", "FAIL", "BLOCKED"][random(3)]} ${key} branch=local` }),
        () => ({ ...base, kind: "note", workerSessionId: session, text: `[pane ${pane}] still going` }),
        () => ({ ...base, kind: "note", workerSessionId: session, queuedReport: { sentAt: at - random(5), turnEnded: true }, text: `[pane ${pane}] [Check] ready` }),
      ];
      return kinds[random(kinds.length)]!();
    };
    const any = () => rows[random(rows.length)]!;
    // mostly the newest row, else any branch, one still awaited, or none as in a legacy row
    const parent = () => {
      const roll = random(16);
      if (roll === 0) awaited.push(`late${at}`);
      return roll === 0 ? awaited.at(-1) : roll === 1 ? undefined : roll < 5 ? any().id : rows.at(-1)!.id;
    };
    const step = () => {
      const roll = random(12);
      if (roll < 7) {
        const row = make(`r${at}`, parent());
        rows.push(row);
        applySyncedRows(id, [row]);
      } else if (roll < 9) {
        const index = random(rows.length);
        rows[index] = { ...make(rows[index]!.id, random(3) ? rows[index]!.parentId : parent()), at: rows[index]!.at };
        applySyncedRows(id, [rows[index]!]);
      } else if (roll === 9 && rows.length > 4) {
        const [gone] = rows.splice(1 + random(rows.length - 1), 1);
        messageDatabase().prepare("DELETE FROM messages WHERE thread_id = ? AND id = ?").run(id, gone!.id);
      } else if (awaited.length) {
        rows.push(make(awaited.splice(random(awaited.length), 1)[0]!, any().id));
        applySyncedRows(id, [rows.at(-1)!]);
      }
    };
    const agrees = () => {
      const leaf = random(2) ? rows.at(-1)!.id : any().id;
      const settled = new Set<string>(), fresh = new Set<string>();
      const kept = workerPermissions(id, leaf, settled);
      // an undone write drops everything kept
      expect(() => withMessageTransaction(() => { throw new Error("forget"); })).toThrow("forget");
      expect({ seed, leaf, rows: workerPermissions(id, leaf, fresh), settled: [...fresh] }).toEqual({ seed, leaf, rows: kept, settled: [...settled] });
    };
    rows.push({ ...start, parentId: null });
    replaceThread(id, rows, start.id);
    for (let turn = 0; turn < 60; turn++) {
      const before = [rows.slice(), awaited.slice()] as const;
      const undo = random(6) === 0;
      try {
        withMessageTransaction(() => {
          for (let i = random(4); i >= 0; i--) step();
          if (random(2)) workerPermissions(id, any().id);
          if (undo) throw new Error("undone");
        });
      } catch (error) {
        if (!undo) throw error;
        rows.splice(0, rows.length, ...before[0]);
        awaited.splice(0, awaited.length, ...before[1]);
      }
      workerPermissions(id, any().id);
      if (random(3) === 0) agrees();
    }
  }
});
