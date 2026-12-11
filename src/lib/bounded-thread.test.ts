import { beforeEach, describe, expect, it } from "vitest";
import { BOUND_ROWS, threadFacts } from "../../shared/thread-facts.ts";
import { askStates } from "../../shared/open-question.ts";
import { quickAskQuotes } from "./quick-asks.ts";
import { unreadConversationCount, unreadReplyCount } from "./unread.ts";
import { workerRuns } from "./worker-runs.ts";
import { needsYou } from "./open-question.ts";
import { boundedWindow, loadBoundedThread, wireFacts } from "../../server/bounded-thread.ts";
import { DATA_DIR } from "../../server/config.ts";
import { replaceThread } from "../../server/message-db.ts";
import { Store, type Message } from "../../server/store.ts";
import { removeTestData } from "../../server/testing/test-home.ts";

const makeStore = () => new Store(() => ({ instanceId: "fixture", model: "fixture" }));
const row = (index: number, patch: Partial<Message> = {}): Message => ({
  id: `m${index}`, parentId: index ? `m${index - 1}` : null,
  at: index, role: "bot", kind: "activity", ...patch,
});
const approval = row(4, { kind: "options", card: { title: "Permission", subtitle: "Allow?", requestId: "permission", tool: "shell", options: ["Yes", "No"] } });
const question = row(3, { kind: "options", card: { title: "Question", subtitle: "Choose", askUser: true, staysOpen: true, options: ["Red", "Blue"] } });
const launch = row(1, { kind: "launch", text: "Launched Scout | script\nSession: 12345678-a" });

describe("bounded thread delivery", () => {
  beforeEach(() => removeTestData(DATA_DIR));

  it("sends the selected older leaf in the first window and scrolls its own path", async () => {
    const setup = makeStore();
    const { threadId } = setup.createBot({}, { seedMessages: false });
    const rows = Array.from({ length: 5_001 }, (_, index) => row(index));
    rows[0] = row(0, { role: "user", kind: "text", text: "Opening prompt" });
    rows[4001] = row(4001, { parentId: null, role: "user", kind: "text", text: "Another version" });
    replaceThread(threadId, rows, "m4000");
    const store = makeStore();
    const loading = loadBoundedThread(store, threadId);
    expect(store.loaded(threadId)).toBe(false);
    expect(await loading).toBe(true);
    const window = boundedWindow(store, threadId, (row) => row)!;
    expect(window.messages).toEqual(rows.slice(3801, 4001));
    expect(window.olderCursor).toBe("m3801");
    expect(boundedWindow(store, threadId, (row) => row, { before: window.olderCursor! })?.messages.at(-1)?.id).toBe("m3800");
    const opening = boundedWindow(store, threadId, (row) => row, { around: "m0" })!;
    expect(opening.messages[0]?.id).toBe("m0");
    expect(opening.versions?.m0).toEqual({ versionCount: 2, versionIndex: 0, nextVersionId: "m4001", prevVersionId: undefined });
  });

  it("keeps an old approval authoritative across an unrelated append", () => {
    const store = makeStore();
    const { threadId } = store.createBot({}, { seedMessages: false });
    const rows = Array.from({ length: BOUND_ROWS + 1 }, (_, index) => index === 4 ? approval : row(index));
    store.adopt(threadId, { messages: rows, activeLeafId: rows.at(-1)!.id, chars: 0 });
    const first = store.factsFor(threadId);
    store.appendMessage(threadId, { role: "user", kind: "text", text: "A separate message" });
    const after = store.factsFor(threadId);
    expect(after.requests).toEqual([approval]);
    expect(after.workerRows).toBe(first.workerRows);
    expect(after.hasRequest).toBe(true);
    store.patchMessage(threadId, approval.id, { card: { ...approval.card!, answered: "Yes" } });
    expect(store.factsFor(threadId).requests).toEqual([]);
  });

  it("projects worker reports in one pass over the branch", () => {
    const rows = Array.from({ length: 25_000 }, (_, index) => index % 10 ? row(index) : row(index, {
      kind: "note", text: "[pane 12345678] [Scout | script] DONE JOB branch=fixture sha=ab12 dirty=0\nFinished.",
    }));
    const facts = threadFacts(rows).snapshot();
    expect(facts.workerRows).toHaveLength(2_500);
    const [full] = workerRuns(rows);
    const [fromFacts] = workerRuns(facts.workerRows);
    expect(fromFacts?.messageIds).toEqual(full?.messageIds);
    expect(fromFacts?.state).toBe(full?.state);
  });

  it("leaves the 451-row image conversation on the legacy frame path", async () => {
    const store = makeStore();
    const { threadId } = store.createBot({}, { seedMessages: false });
    const rows = Array.from({ length: 451 }, (_, index) => index < 450 ? row(index, { kind: "screen", png: "AAAA", shown: true }) : row(index));
    replaceThread(threadId, rows, rows.at(-1)!.id);
    expect(await loadBoundedThread(store, threadId)).toBe(false);
    expect(store.loaded(threadId)).toBe(false);
    expect(JSON.stringify({ messages: store.messagesFor(threadId) })).toBe(JSON.stringify({ messages: rows }));
  });

  it("keeps other chats in the unread total when a room has no complete page", () => {
    const rows = Array.from({ length: BOUND_ROWS + 4 }, (_, index) => row(index, index === 1 || index === 50 || index === BOUND_ROWS + 3 ? { kind: "text" } : {}));
    const facts = threadFacts(rows).snapshot(0);
    const bots = [{ unread: true }, { unread: true }];
    const room = { hosted: { roomId: "room" }, unread: true, readAt: 0, unreadReplies: null };
    expect(unreadConversationCount(bots, [{ ...room, messages: rows as never }])).toBe(5);
    expect(unreadConversationCount(bots, [{ ...room, messages: [], facts: facts as never }])).toBe(5);
  });

  it("includes archive workers in an inactive room task's first frame", () => {
    const store = makeStore();
    const bot = store.createBot({}, { seedMessages: false });
    const room = store.createGroup("Room", [bot.id]);
    const task = store.createGroupTask(room.id, "Archive")!;
    const rows = Array.from({ length: BOUND_ROWS + 1 }, (_, index) => index === 1 ? launch : row(index));
    store.adopt(task.threadId, { messages: rows, activeLeafId: rows.at(-1)!.id, chars: 0 });
    const page = boundedWindow(store, task.threadId, (row) => row, { linear: true });
    expect(page?.messages.some((row) => row.id === launch.id)).toBe(false);
    expect(workerRuns(wireFacts(store, task.threadId, undefined, true, (row) => row).workerRows)[0]?.nick).toBe("Scout");
  });

  it("retains a leaf-only payload below the cutoff and supplies the leaf above it", async () => {
    const store = makeStore();
    const { threadId } = store.createBot({}, { seedMessages: false });
    expect(await loadBoundedThread(store, threadId)).toBe(false);
    const rows = Array.from({ length: BOUND_ROWS + 1 }, (_, index) => row(index));
    replaceThread(threadId, rows, "m1");
    expect(await loadBoundedThread(store, threadId)).toBe(true);
    expect(boundedWindow(store, threadId, (row) => row)?.messages.at(-1)?.id).toBe("m1");
  });

  it("matches full-transcript attention, Check, receipts, unread replies, and quick-ask quotes", () => {
    const store = makeStore();
    const { threadId } = store.createBot({}, { seedMessages: false });
    const rows = Array.from({ length: 3_500 }, (_, index) => row(index));
    rows[2] = row(2, { kind: "text", role: "user", text: "Quick ask", quick: { state: "asked" } });
    rows[3] = question;
    rows[4] = approval;
    rows[5] = row(5, { tool: { name: "memory.save", ok: true, spoken: "A saved note" } });
    rows[6] = row(6, { kind: "note", verify: { v: 1, runId: "verify", owner: "fixture", site: "index.html", offeredAt: 6, status: "preparing", mode: "auto", decisionNonce: "nonce" } });
    rows[7] = row(7, { kind: "text", at: 200 });
    rows[8] = row(8, { kind: "text", at: 8, summarized: true });
    rows[3499] = row(3499, { kind: "text", text: "Quick answer", quick: { state: "answer", askId: "m2" } });
    const otherBranch = row(3500, { role: "user", kind: "text", text: "Red", parentId: "m3" });
    const all = [...rows, otherBranch];
    store.adopt(threadId, { messages: all, activeLeafId: "m3499", chars: 0 });
    const facts = store.factsFor(threadId, 6);
    const base = needsYou({ messages: all as never });
    expect(facts.questions).toEqual(base.questions);
    expect(facts.hasRequest).toBe(base.request);
    expect(askStates(rows).get(question)?.state).toBe("waiting");
    expect(facts.questionStatuses[question.id]?.state).toBe("waiting");
    expect(facts.requests).toEqual([approval]);
    expect(facts.memoryReceipts).toEqual([rows[5]]);
    expect(facts.check).toEqual(rows[6]);
    expect(facts.unread).toBe(unreadReplyCount(true, 6, rows));
    const window = boundedWindow(store, threadId, (row) => row)!;
    expect(window.quickQuotes?.m3499).toEqual(quickAskQuotes(rows as never).get("m3499"));
  });

  it("builds the same unread count as the backward client scan for out-of-order clocks", () => {
    const rows = Array.from({ length: 3_200 }, (_, index) => row(index, {
      at: index % 97 === 0 ? index - 105 : index,
      role: index % 9 ? "bot" : "user",
      kind: index % 6 ? "text" : "activity",
      ...(index % 53 === 0 ? { summarized: true } : {}),
    }));
    const facts = threadFacts(rows);
    for (const readAt of [undefined, 0, 20, 360, 1_500, 2_109, 3_000, 3_400]) {
      expect(facts.unread(readAt)).toBe(unreadReplyCount(true, readAt, rows));
    }
  });
});
