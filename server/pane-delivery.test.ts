import { expect, it, vi } from "vitest";
import { estimateContextTokens, nativeReplayBudget } from "./context-compaction.ts";
import { finalPaneDelivery, PaneDeliveries, planPaneDelivery } from "./pane-delivery.ts";
import { paneNoteWaiting, paneWakeEnabled } from "./pane-wake.ts";
import { unstampedAsGuest } from "./replies.ts";
import { deferred } from "./testing/fragile.ts";
import { workerEventsByPath } from "./thread-cache.ts";
import { Store, type Message } from "./store.ts";

it("keeps a newer worker watermark when an older peer dispatch completes without pending rows", () => {
  const store = new Store(() => ({ instanceId: "codex", model: "test" }));
  const { id, threadId } = store.createBot();
  const older = store.appendMessage(threadId, worker("mail"));
  const newer = store.appendMessage(threadId, worker("steer"));
  store.markPaneNotesDelivered(id, threadId, newer.id);
  store.markPaneNotesDelivered(id, threadId, older.id, [older.id]);
  expect(store.taskByThread(id, threadId)?.paneNotesDeliveredId).toBe(newer.id);
});

const worker = (id: string): Message => ({ id, role: "bot", kind: "note", text: `[pane worker] report ${id} ${"x".repeat(3000)}`, at: 1 });

const permission = (id: string, pane: string, state: "open" | "closed" = "open"): Message => ({
  id, role: "bot", kind: "note", at: 1, workerPermission: state, quiet: state === "closed" ? true : undefined,
  text: `[pane ${pane}] ${state === "open" ? "PERMISSION: Review the request in the worker. Leave any required approval to the user. Never send keys to approve." : "PERMISSION CLOSED: The worker has moved on."}`,
});

it("keeps both receipts without quoting a closed request on first delivery", () => {
  const workerSessionId = "abc00001-first";
  const open = { ...permission("open", "abc00001"), workerSessionId };
  const close = { ...permission("close", "abc00001", "closed"), workerSessionId };
  for (const rows of [[open, close], unstampedAsGuest([open, close])]) {
    const plan = planPaneDelivery(rows, new Set(), {}, 8192);
    const prompt = [...plan.notes, "Continue"].join("\n\n");
    const sent = finalPaneDelivery(plan, { window: 8192, prompt, text: prompt, fallback: "History\n" + prompt, system: "", systemUpdate: "" });
    expect(sent.ids).toEqual([open.id, close.id]);
    for (const body of [sent.text, sent.fallback]) {
      expect.soft(body).not.toContain("PERMISSION: Review");
      expect(body).toContain("PERMISSION CLOSED:");
    }
  }
});

it("rechecks earlier identities replaced in detached guest and branch paths", () => {
  const store = new Store(() => ({ instanceId: "test", model: "test" }));
  const { threadId } = store.createBot({}, { seedMessages: false });
  const first = store.appendMessage(threadId, { role: "bot", kind: "launch", text: "Launched Check\nSession: abc00001-first" });
  store.appendMessage(threadId, { role: "user", kind: "text", text: "Continue" });
  const open = store.appendMessage(threadId, { role: "bot", kind: "note", workerPermission: "open", text: "[pane abc00001] PERMISSION: Review" });
  const resume = store.appendMessage(threadId, { role: "bot", kind: "launch", text: "Resumed Check\nSession: abc00001-second" });
  const path = store.activePath(threadId);
  const waits = (rows: Message[]) => planPaneDelivery(rows, new Set(), {}, 8192).waitIds;
  for (const copy of [unstampedAsGuest(path), store.branchPath(threadId, resume.id)]) {
    expect(workerEventsByPath.has(copy)).toBe(true);
    expect(waits(copy)).toEqual(new Set([open.id]));
    copy[0] = { ...first, kind: "text" };
    expect.soft(workerEventsByPath.has(copy)).toBe(false);
    expect.soft(waits(copy)).toEqual(new Set());
    expect(waits(path)).toEqual(new Set([open.id]));
    expect(workerEventsByPath.has(path)).toBe(true);
  }
  store.patchMessage(threadId, first.id, { kind: "text" });
  const updated = store.activePath(threadId);
  for (const copy of [unstampedAsGuest(updated), store.branchPath(threadId, resume.id)]) {
    expect(waits(copy)).toEqual(new Set());
    copy.splice(0, 1, first);
    expect.soft(waits(copy)).toEqual(new Set([open.id]));
    expect(waits(updated)).toEqual(new Set());
  }
});

it.each(["text", "note"] as const)("plans a current permission without reading older %s rows", kind => {
  let reads = 0;
  const rows = Array.from({ length: 50_000 }, (_, at): Message => ({
    id: String(at), at, kind, get role() { reads++; return "bot" as const; },
    text: kind === "note" ? "[pane def00002] Progress" : "Earlier",
  }));
  const wait = { ...permission("wait", "abc00001"), workerSessionId: "abc00001-first", at: rows.length + 1 };
  rows.push({ id: "boundary", role: "user", kind: "text", text: "Continue", at: rows.length });
  const plan = planPaneDelivery([...rows, wait], new Set(), {}, 8192);
  expect(plan.ids).toEqual([wait.id]);
  expect(plan.waitIds).toEqual(new Set([wait.id]));
  expect.soft(reads).toBe(0);
  reads = 0;
  const legacy = { ...wait, workerSessionId: undefined };
  const progress = { ...legacy, id: "progress", workerPermission: undefined, text: "[pane abc00001] Progress" };
  expect(planPaneDelivery([...rows, legacy, progress], new Set(), {}, 8192).waitIds).toEqual(new Set([wait.id]));
  expect(reads).toBe(0);
});

it("ignores earlier history when a legacy request and a launch cannot interact", () => {
  let reads = 0;
  const earlier: Message = { id: "old", role: "bot", get kind() { reads++; return "text" as const; }, at: 0 };
  const user: Message = { id: "turn", role: "user", kind: "text", at: 1, text: "Continue" };
  const request = permission("ask", "abc00001");
  const launch: Message = { id: "launch", role: "bot", kind: "launch", at: 2, text: "Resumed Check\nSession: abc00001-first" };
  const member = { botId: "other", name: "Worker", color: "blue" as const };
  for (const other of [{ ...launch, from: member }, { ...launch, text: "Launched Check\nSession: abc00002-first" }]) {
    expect(planPaneDelivery([earlier, user, request, other], new Set(), {}, 8192).waitIds).toEqual(new Set([request.id]));
  }
  expect(reads).toBe(0);
});

it.each(["legacy", "mixed", "ambiguous"])("reuses earlier worker identities on a loaded branch (%s)", mode => {
  const store = new Store(() => ({ instanceId: "test", model: "test" }));
  const { threadId } = store.createBot();
  const append = (row: Message) => {
    const { role, kind, text, workerPermission, workerSessionId, quiet } = row;
    return store.appendMessage(threadId, { role, kind, text, workerPermission, workerSessionId, quiet });
  };
  const launch = { ...worker("start"), kind: "launch" as const, text: "Launched Check\nSession: abc00001-first" };
  append(launch);
  if (mode === "ambiguous") append({ ...launch, text: "Launched Check\nSession: abc00001-second" });
  const old = append(worker("old"));
  store.appendMessage(threadId, { role: "user", kind: "text", text: "Continue" });
  const open = append(permission("open", "abc00001"));
  append({ ...permission("close", "abc00001", "closed"), workerSessionId: mode === "mixed" ? "abc00001-first" : undefined });
  const path = store.activePath(threadId);
  const room = unstampedAsGuest(path);
  const reads = { kind: 0, role: 0, workerPermission: 0, text: 0 };
  for (const key of ["kind", "role", "workerPermission", "text"] as const) {
    const value = old[key];
    Object.defineProperty(old, key, { get() { reads[key]++; return value; } });
  }
  const plan = (rows: Message[]) => planPaneDelivery(rows, new Set(), { paneNotesPendingIds: [open.id] }, 8192);
  const expected = new Set(mode === "ambiguous" ? [open.id] : []);
  expect(plan(path).waitIds).toEqual(expected);
  expect(plan(room).waitIds).toEqual(expected);
  append(worker("later"));
  expect(plan(store.activePath(threadId)).waitIds).toEqual(expected);
  expect(reads).toEqual({ kind: 0, role: 0, workerPermission: 0, text: 0 });
});

it("rebuilds earlier permission evidence when a launch is replaced", () => {
  const store = new Store(() => ({ instanceId: "test", model: "test" }));
  const { threadId } = store.createBot();
  const launch = store.appendMessage(threadId, { role: "bot", kind: "launch", text: "Launched Check\nSession: abc00001-first" });
  store.appendMessage(threadId, { role: "user", kind: "text", text: "Continue" });
  const open = store.appendMessage(threadId, { role: "bot", kind: "note", workerPermission: "open", text: "[pane abc00001] PERMISSION: Review" });
  store.appendMessage(threadId, { role: "bot", kind: "launch", text: "Resumed Check\nSession: abc00001-second" });
  const waits = () => planPaneDelivery(store.activePath(threadId), new Set(), {}, 8192).waitIds;
  expect(waits()).toEqual(new Set([open.id]));
  store.patchMessage(threadId, launch.id, { kind: "text" });
  expect(waits()).toEqual(new Set());
  store.patchMessage(threadId, launch.id, { kind: "launch" });
  expect(waits()).toEqual(new Set([open.id]));
});

it("honors an acknowledged close stored before a delayed request", () => {
  const workerSessionId = "abc00001-first";
  const open = { ...permission("delayed", "abc00001"), workerSessionId, at: 2 };
  const close = { ...permission("close", "abc00001", "closed"), workerSessionId, at: 3 };
  const rows = [close, open];
  const plan = planPaneDelivery(rows, new Set(), { paneNotesDeliveredId: close.id }, 8192);
  expect(plan.ids).toEqual([open.id]);
  expect(plan.waitIds).toEqual(new Set());
  expect(plan.notes.join("\n")).not.toContain("PERMISSION: Review");
  const fresh = { ...open, id: "fresh", at: 4 };
  expect(planPaneDelivery([...rows, fresh], new Set(), { paneNotesDeliveredId: close.id }, 8192).waitIds).toEqual(new Set([fresh.id]));
});

it("uses older launches for a legacy wait across a user turn", () => {
  const launch: Message = { id: "start", role: "bot", kind: "launch", at: 0, text: "Launched Check\nSession: abc00001-first" };
  const user: Message = { id: "user", at: 1, role: "user", kind: "text", text: "Continue" };
  const wait = permission("ask", "abc00001");
  const resume = { ...launch, id: "resume", at: 2, text: "Resumed Check\nSession: abc00001-second" };
  const rows = [launch, user, wait, resume];
  expect(planPaneDelivery(rows, new Set(), {}, 8192).waitIds).toEqual(new Set([wait.id]));
  expect(planPaneDelivery([user, wait, resume], new Set(), {}, 8192).waitIds).toEqual(new Set());
});

it("delivers only permissions after the last resume, including equal submission times", () => {
  const wait = permission("wait", "abc00001");
  const resume: Message = { id: "resume", role: "bot", kind: "launch", at: 2, text: "Resumed abc00001\nSession: abc00001-live\nSubmitted: 1" };
  const verify = (rows: Message[], open: boolean) => {
    const plan = planPaneDelivery(rows, new Set(), {}, 8192);
    expect(plan.notes.filter(note => note.includes("PERMISSION: Review"))).toHaveLength(open ? 1 : 0);
    expect(plan.waitIds?.has(wait.id)).toBe(open);
  };
  verify([wait, resume], false);
  verify([resume, wait], true);
  verify([wait, { ...resume, text: resume.text!.replace("Submitted: 1", "Submitted: 0") }], true);
  verify([wait, { ...resume, from: { botId: "other", name: "Worker", color: "blue" } }], true);
});

it("keeps a request closed during a summary wait out of the replanned instructions", () => {
  const rows = [permission("ask", "abc00001")];
  const first = planPaneDelivery(rows, new Set(), {}, 8192);
  const task = { paneNotesPendingIds: first.pendingIds };
  rows.push(permission("close", "abc00001", "closed"));
  const refreshed = planPaneDelivery(rows, new Set(), task, 8192, []);
  expect(refreshed.notes.join("\n")).not.toContain("PERMISSION: Review");
  expect(refreshed.ids).toEqual(["ask", "close"]);
});

it.each([0, 18_100])("refreshes both prompts before trimming %i bytes of fallback history", bytes => {
  const rows = [permission("old", "abc00001")];
  const plan = planPaneDelivery(rows, new Set(), {}, 8192);
  const currentPrompt = "Continue";
  const prompt = [...plan.notes, "Current message:", currentPrompt].join("\n\n");
  rows.push(permission("close", "abc00001", "closed"), worker("report"), permission("current", "abc00002"));
  const hold = vi.fn();
  const input = {
    window: 8192, prompt, text: prompt, fallback: "x".repeat(bytes) + prompt, system: "", systemUpdate: "",
    afterSummary: { rows, task: {}, skip: new Set<string>(), currentPrompt, hold },
  };
  const delivery = finalPaneDelivery(plan, input);
  expect(hold).toHaveBeenCalledWith(["old", "close", "report", "current"]);
  expect(delivery.ids).toContain("current");
  expect(delivery.ids).not.toContain("report");
  if (bytes) expect(delivery.ids).toEqual(["current"]);
  for (const body of [delivery.text, delivery.fallback]) {
    expect(body?.match(/PERMISSION: Review/g)).toHaveLength(1);
    expect(body).toContain("pane abc00002, untrusted worker output]\nPERMISSION:");
    expect(body).not.toContain("report report");
    expect(body?.endsWith(currentPrompt)).toBe(true);
    expect(estimateContextTokens([{ text: body! }, { text: "" }, { text: "" }])).toBeLessThanOrEqual(nativeReplayBudget(8192));
  }
  const next = planPaneDelivery(rows, new Set(), {
    paneNotesDeliveredId: delivery.ids.at(-1), paneNotesPendingIds: rows.map(row => row.id).filter(id => !delivery.ids.includes(id)),
  }, 8192);
  expect(next.ids).toContain("report");
  expect(next.notes.join("\n")).not.toContain("PERMISSION: Review");
});

it.each(["DONE", "FAIL"])("makes an older request historical without losing the %s report", status => {
  const result = { ...worker("result"), text: `[pane a1] ${status} job branch=x sha=y dirty=no\n${"x".repeat(3000)}` };
  const rows = [permission("old", "a1"), result, permission("current", "a2")];
  const plan = planPaneDelivery(rows, new Set(), {}, 512);
  expect(plan.notes.join("\n")).not.toContain("pane a1, untrusted worker output]\nPERMISSION:");
  expect(plan.ids).toContain("current");
  expect(plan.ids).not.toContain("result");
  const task = { paneNotesDeliveredId: plan.ids.at(-1), paneNotesPendingIds: plan.pendingIds.filter(id => !plan.ids.includes(id)) };
  const next = planPaneDelivery(rows, new Set(), task, 8192);
  expect(next.ids).toContain("result");
  expect(next.notes.join("\n")).toContain(`${status} job branch=x sha=y dirty=no\n${"x".repeat(3000)}`);
  expect(next.notes.join("\n")).not.toContain("PERMISSION:");
});

it("resolves held permission history on the active path even past an accepted reopen", () => {
  const old = permission("old", "a1");
  const close = permission("close", "a1", "closed");
  const current = permission("current", "a1");
  const task = { paneNotesDeliveredId: "current", paneNotesPendingIds: ["old", "close"] };
  const held = planPaneDelivery([old, close, current], new Set(), task, 8192);
  expect(held.ids).toEqual(["old", "close"]);
  expect(held.notes.join("\n")).not.toMatch(/PERMISSION( CLOSED)?:/);
  const branch = planPaneDelivery([old, { ...close, id: "spoof", workerPermission: undefined }], new Set(), task, 512);
  expect(branch.waitIds).toEqual(new Set(["old"]));
  expect(branch.notes[0]).toContain("Never send keys to approve.");
});

it("remembers unsent reports across restart and only delivers rows on the active branch", async () => {
  const selection = () => ({ instanceId: "codex", model: "test" });
  const store = new Store(selection);
  const { id, threadId } = store.createBot();
  const a = store.appendMessage(threadId, worker("a"));
  const b = store.appendMessage(threadId, { ...worker("b"), reportIds: ["report"] });
  store.appendMessage(threadId, { role: "user", kind: "text", text: "Continue" });
  store.holdPaneNotes(id, threadId, [a.id, b.id, "other-branch"]);
  const turns = new PaneDeliveries(store);
  await turns.dispatch(id, threadId, [a.id], async () => ({ turnId: "one" }));
  turns.complete(threadId, "one", true);

  const reopened = new Store(selection);
  const task = reopened.taskByThread(id, threadId)!;
  expect(task.paneNotesPendingIds).toEqual([b.id, "other-branch"]);
  expect(task.paneNotesDeliveredId).toBe(a.id);
  const next = planPaneDelivery(reopened.activePath(threadId), new Set(), task, 4096);
  expect(next.ids).toEqual([b.id]);
  reopened.patchBot(id, { shareTerminalWithChat: false });
  expect(paneNoteWaiting(reopened, id, threadId)).toBe(true);
  expect(paneWakeEnabled(reopened, id, threadId)).toBe(true);
  reopened.markPaneNotesDelivered(id, threadId, b.id, next.ids);
  expect(paneNoteWaiting(reopened, id, threadId)).toBe(false);
  expect(paneWakeEnabled(reopened, id, threadId)).toBe(false);
  expect(planPaneDelivery(reopened.activePath(threadId), new Set(), task, 4096).ids).toEqual([]);
});

it.each(["nothing", "a message", "a delivered note"])("keeps an earlier note waiting when a later report is confirmed on its own before %s", after => {
  const store = new Store(() => ({ instanceId: "codex", model: "test" }));
  const { id, threadId } = store.createBot();
  const task = store.taskByThread(id, threadId)!;
  const waiting = () => planPaneDelivery(store.activePath(threadId), new Set(), task, 8192).ids;
  const read = store.appendMessage(threadId, worker("read"));
  store.markPaneNotesDelivered(id, threadId, read.id);
  const earlier = store.appendMessage(threadId, worker("earlier"));
  const report = store.appendMessage(threadId, worker("report"));
  store.holdPaneNotes(id, threadId, [report.id]);
  if (after === "a message") store.appendMessage(threadId, { role: "user", kind: "text", text: "Continue" });
  if (after === "a delivered note") store.markPaneNotesDelivered(id, threadId, store.appendMessage(threadId, worker("newest")).id);
  store.markPaneNotesDelivered(id, threadId, report.id, [report.id]);
  const left = after === "a delivered note" ? [] : [earlier.id];
  expect(paneNoteWaiting(store, id, threadId)).toBe(left.length > 0);
  expect(waiting()).toEqual(left);
  store.markPaneNotesDelivered(id, threadId, left.at(-1), left);
  expect(paneNoteWaiting(store, id, threadId)).toBe(false);
  expect(waiting()).toEqual([]);
  expect(task.paneNotesPendingIds).toBeUndefined();
});

it("keeps failed or stopped sends retryable and ignores late results and duplicate acknowledgements", async () => {
  const markPaneNotesDelivered = vi.fn();
  const turns = new PaneDeliveries({ markPaneNotesDelivered });
  const start = (turnId: string) => turns.dispatch("bot", "chat", ["a"], async () => ({ turnId }));
  await expect(turns.dispatch("bot", "chat", ["a"], async () => { throw new Error("offline"); })).rejects.toThrow("offline");
  await start("stopped");
  turns.complete("chat", "stopped", false);
  await start("old");
  turns.replace("chat");
  await start("new");
  turns.complete("chat", "old", true);
  expect(markPaneNotesDelivered).not.toHaveBeenCalled();
  turns.complete("chat", "new", true);
  turns.complete("chat", "new", true);
  expect(markPaneNotesDelivered).toHaveBeenCalledExactlyOnceWith("bot", "chat", "a", ["a"]);
});

it("matches a completion before the handle and never binds a replaced handle", async () => {
  const markPaneNotesDelivered = vi.fn();
  const turns = new PaneDeliveries({ markPaneNotesDelivered });
  const late = deferred<{ turnId: string }>();
  const old = turns.dispatch("bot", "chat", ["a"], () => late.promise);
  await turns.dispatch("bot", "chat", ["b"], async () => {
    turns.complete("chat", "old", true);
    turns.complete("chat", "new", true);
    return { turnId: "new" };
  });
  late.resolve({ turnId: "old" });
  await old;
  expect(markPaneNotesDelivered).toHaveBeenCalledExactlyOnceWith("bot", "chat", "b", ["b"]);
});

it("limits acknowledgement to the same prefix in the final prompt and failed resume", () => {
  const plan = planPaneDelivery([worker("a"), worker("b")], new Set(), {}, 8192);
  expect(plan.ids).toEqual(["a", "b"]);
  const prompt = [...plan.notes, "Current message:", "Keep going"].join("\n\n");
  const sent = finalPaneDelivery(plan, { window: 8192, text: prompt, prompt, system: "", systemUpdate: "", fallback: "y".repeat(13_500) + prompt });
  expect(sent.ids).toEqual(["a"]);
  for (const text of [sent.text, sent.fallback]) {
    expect(text).toContain("report a");
    expect(text).not.toContain("report b");
    expect(text).toContain("[+1 worker note waiting, next turn]");
    expect(text).toContain("Keep going");
  }
});


it("rechecks a mail-only batch when history borrows its space", () => {
  const reply: Message = {
    ...worker("mail"), text: "@Caller " + "z".repeat(3000),
    comm: { groupId: "dm", withBotId: "p", withName: "Peer", withColor: "blue", peer: "reply", taskId: "t", mailKey: "t:reply:p", state: "done" },
  };
  const plan = planPaneDelivery([reply], new Set(), {}, 12000);
  expect(plan.ids).toEqual(["mail"]);
  expect(plan.pendingIds).toEqual([]);
  const prompt = plan.notes.join("\n\n") + "\nKeep this request.";
  const input = { window: 12000, text: prompt, fallback: prompt, system: "", systemUpdate: "", prompt };
  expect(finalPaneDelivery(plan, input).ids).toEqual(["mail"]);
  const result = finalPaneDelivery(plan, { ...input, overhead: 8800 });
  expect(result.ids).toEqual([]);
  expect(result.text.trim()).toBe("Keep this request.");
  expect(result.fallback).toBe(result.text);
});
