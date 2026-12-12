import { expect, it, vi } from "vitest";
import { finalPaneDelivery, PaneDeliveries, planPaneDelivery } from "./pane-delivery.ts";
import { paneNoteWaiting, paneWakeEnabled } from "./pane-wake.ts";
import { deferred } from "./testing/fragile.ts";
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
