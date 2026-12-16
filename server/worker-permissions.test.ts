import { mkdirSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { StatementSync } from "node:sqlite";
import { beforeEach, expect, it, vi } from "vitest";

import { listedRuns, listedSessionId, rosterChip, workerRuns } from "../src/lib/worker-runs.ts";
import { chatListPage, coldPageBefore } from "./cold-thread.ts";
import { DATA_DIR } from "./config.ts";
import { receiveMailboxPost } from "./mailbox-delivery.ts";
import { createMailboxReceipts } from "./mailbox-receipts.ts";
import { mailboxGrant, permissionGrant } from "./mailbox.ts";
import { appendMessage, applySyncedRows, chainLegacyRows, closeMessageDb, messageDatabase, replaceThread, setActiveLeaf, storedHead } from "./message-db.ts";
import { planPaneDelivery } from "./pane-delivery.ts";
import { Store, type Message } from "./store.ts";
import { supersededReport, workerPage, workerPermissions } from "./worker-permissions.ts";

beforeEach(() => { mkdirSync(DATA_DIR, { recursive: true }); });

const unloaded: Pick<Store, "loaded" | "chainPage"> = { loaded: () => false, chainPage: (_threadId, page, limit) => chainLegacyRows(page.messages, page.messages.length > limit ? undefined : null) };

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
  const page = await chatListPage(unloaded, "chat", 200);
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
  const page = await chatListPage(unloaded, "chat", 200);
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
  const page = await chatListPage(unloaded, "chat", 200);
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
  const page = await chatListPage(unloaded, "chat", 200);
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
  const page = await chatListPage(unloaded, "chat", 200);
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
  const page = await chatListPage(unloaded, "chat", 200);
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
    const page = await chatListPage(unloaded, "chat", 200);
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

it("follows adjacent worker events without looking up every parent by id", () => {
  const rows = [start, ask];
  for (let i = 0; i < 100; i++) rows.push({ ...close, id: "close-" + i, parentId: rows.at(-1)!.id });
  replaceThread("adjacent", rows, rows.at(-1)!.id);
  const get = vi.spyOn(StatementSync.prototype, "get");
  try {
    expect(read("adjacent")).toEqual([]);
    const lookups = get.mock.contexts.filter((query) => query instanceof StatementSync && query.sourceSQL.includes("SELECT rowid AS cursor"));
    expect(lookups.length).toBeLessThan(5);
  } finally {
    get.mockRestore();
  }
  appendMessage("adjacent", { ...close, id: "new-root", parentId: null });
  appendMessage("adjacent", { ...start, id: "fork", parentId: ask.id });
  expect(read("adjacent")).toEqual([ask]);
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
      expect(plan.map((step) => step.detail).join(" ")).not.toMatch(/SCAN (?:messages|worker_steps|m|s)\b|TEMP B-TREE/);
    }
  } finally {
    prepared.mockRestore();
  }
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
      walks += prepared.mock.calls.filter(([sql]) => sql.includes("CROSS JOIN messages")).length;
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
      const page = await coldPageBefore(unloaded, id, before, 1000);
      expect(page?.messages).toHaveLength(1000);
      // every request but the newest is settled, so no hidden note comes back as waiting
      expect(page!.messages.filter((row) => row.workerPermission === "open" && !row.workerPermissionSettled)).toEqual([]);
      before = page!.messages[0]!.id;
      appendMessage(id, { id: `live${press}`, role: "bot", kind: "text", at: 7000 + press, parentId: storedHead(id)!, text: "still replying" });
    }
    expect(prepared.mock.calls.filter(([sql]) => sql.includes("CROSS JOIN messages"))).toHaveLength(1);
  } finally {
    prepared.mockRestore();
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
