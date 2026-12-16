import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { expect, it, vi } from "vitest";

import { listedRuns, rosterChip, workerRuns } from "../src/lib/worker-runs.ts";
import { sidebarWorkerStatus } from "../src/lib/worker-status.ts";
import { chatListPage, coldPageBefore } from "./cold-thread.ts";
import { commitLaunchNote } from "./launch-note.ts";
import { receiveMailboxPost } from "./mailbox-delivery.ts";
import { createMailboxReceipts } from "./mailbox-receipts.ts";
import { mailboxGrant, type MailboxIdentity } from "./mailbox.ts";
import { applySyncedRows, chainLegacyRows, closeMessageDb, messageDatabase, replaceThread } from "./message-db.ts";
import { planPaneDelivery } from "./pane-delivery.ts";
import { bootPaneWakes, paneWakeChats } from "./pane-wake.ts";
import { requestCredentials } from "./phone-auth.ts";
import { Store, type Message } from "./store.ts";
import { terminalResumeResponse } from "./terminal-resume.ts";
import { workerPermissions } from "./worker-permissions.ts";

const sessionId = "abc00001-1111-4222-8333-444455556666";
const label = "Review | Codex | high";
const select = () => ({ instanceId: "fixture", model: "fixture" });
const unloaded: Pick<Store, "loaded" | "chainPage"> = { loaded: () => false, chainPage: (_threadId, page, limit) => chainLegacyRows(page.messages, page.messages.length > limit ? undefined : null) };
const report = "DONE Review branch=local sha=12345678 dirty=no\nPlain: Review complete.\nPrivate detail";
const launch = "Launched " + label + "\nSession: " + sessionId;
const note = (text: string) => "[pane abc00001] [" + label + "] from Worker (fixture): " + text;

function state(rows: Message[], projected?: Message[]) {
  const chip = rosterChip(workerRuns(rows, projected), [{ sessionId, label }]);
  return listedRuns(chip.runs, chip.livePanes, chip.paneLabels)[0]?.state;
}

function settled(coalesceSaves = false) {
  const store = new Store(select, { coalesceSaves });
  const { id, threadId } = store.createBot({}, { seedMessages: false });
  const stamp = Date.now() - 30_000;
  store.appendMessage(threadId, { role: "bot", kind: "launch", text: launch, at: stamp });
  const old = store.appendMessage(threadId, { role: "bot", kind: "note", text: note(report.replace("DONE", "BLOCKED")), at: stamp + 1000 });
  const context = { store, access: { url: "http://bridge.invalid", token: "fixture" }, credentials: requestCredentials(false, false, true, undefined) };
  const rows = () => store.activePath(threadId);
  const attention = vi.fn(async () => {});
  const reported = vi.fn();
  const secret = "fixture";
  const receipts = createMailboxReceipts(Promise.resolve([]));
  const post = async (body: MailboxIdentity & { kind?: "report"; text: string }, authorized = true) => {
    // SAFETY: the mailbox reads only the headers and byte stream.
    const req = Readable.from([Buffer.from(JSON.stringify({ messageId: crypto.randomUUID(), ...body }))]) as IncomingMessage;
    req.headers = { "x-orbit-pane": sessionId, "x-orbit-bot": id, "x-orbit-teacher": id,
      authorization: authorized ? "Bearer " + mailboxGrant(secret, sessionId, id, id) : "" };
    return receiveMailboxPost(req, { store, secret, receipts, origin: "local", label: async () => label,
      auto: async () => false, attention, reported, refresh() {}, notify() {}, arrived() {} });
  };
  return { store, rows, post, threadId, attention, reported, sentAt: stamp + 12_000, context, id, afterMessageId: old.id };
}

const snapshot = () => Response.json({ sessionId, label, panes: [{ sessionId, main: false }] });

it("recovers a chat's first report when the app ends right after storing it", async () => {
  const { store, id, threadId, post } = settled(true);
  const append = store.appendMessage.bind(store);
  let wakes: ReturnType<typeof bootPaneWakes> = [];
  vi.spyOn(store, "appendMessage").mockImplementation((key, row) => {
    const stored = append(key, row);
    // What the next start would find on disk at this moment.
    const reopened = new Store(select);
    wakes = bootPaneWakes(paneWakeChats(reopened).filter(chat => chat.threadId === threadId), chat => reopened.activePath(chat).toReversed(), "local");
    return stored;
  });
  expect((await post({ kind: "report", text: report })).status).toBe(200);
  expect(wakes).toEqual([{ botId: id, threadId }]);
});

it("recovers a report received before the first turn settles", async () => {
  const { id, threadId, post } = settled();
  expect((await post({ kind: "report", text: report })).status).toBe(200);
  const reopened = new Store(select);
  const chats = paneWakeChats(reopened).filter(chat => chat.botId === id);
  expect(bootPaneWakes(chats, key => reopened.activePath(key).toReversed(), "local")).toEqual([{ botId: id, threadId }]);
});

async function resumed() {
  const f = settled();
  const result = await terminalResumeResponse(f.context, f.id, { sessionId, submittedAgo: 1000, afterMessageId: f.afterMessageId }, async () => snapshot());
  expect(result).toMatchObject({ status: 201, body: { resumed: true } });
  expect(state(f.rows())).toBe("working");
  return f;
}

it.each(["before", "during"] as const)("orders queued reports by send time when delivered %s the bridge read", async when => {
  for (const route of ["terminal", "launch"]) {
    for (const fresh of [false, true]) {
      const f = settled();
      const deliver = async () => {
        const text = report.replace("DONE Review", "DONE Delivery");
        expect((await f.post({ kind: "report", queued: true, sentAt: fresh ? Date.now() : f.sentAt, text })).status).toBe(200);
      };
      if (when === "before") await deliver();
      const read = async () => {
        if (when === "during") await deliver();
        return snapshot();
      };
      const submittedAgo = 5_000;
      if (route === "terminal") {
        const result = await terminalResumeResponse(f.context, f.id, { sessionId, submittedAgo, afterMessageId: f.afterMessageId }, read);
        expect.soft(result.body).toMatchObject({ resumed: !fresh });
      } else {
        const result = await commitLaunchNote({
          access: f.context.access, botId: f.id, threadId: f.threadId, activePath: f.rows, submittedAgo,
          appendMessage: (thread, text) => f.store.appendMessage(thread, { role: "bot", kind: "launch", text }),
        }, sessionId.slice(0, 8), true, read);
        expect.soft("messageId" in result).toBe(!fresh);
      }
      const expected = fresh ? "done" : "working";
      expect.soft(state(f.rows())).toBe(expected);
      await f.post({ text: "Progress." });
      expect.soft(state(f.rows())).toBe(expected);
      expect.soft(state([], workerPermissions(f.threadId, f.rows().at(-1)!.id))).toBe(fresh ? "done" : "unknown");
    }
  }
});

it.each(["queued-prior", "queued-progress", "renamed"])("keeps the accepted follow-up active after %s", async mode => {
  const f = await resumed();
  const text = mode === "renamed" ? report.replace("DONE Review", "DONE Previous") : report;
  const pending = { kind: "report", queued: true, sentAt: f.sentAt, messageId: crypto.randomUUID(), text } as const;
  const receipt = await f.post(pending);
  expect(receipt.status).toBe(200);
  const row = f.rows().at(-1)!;
  expect(row.at).toBeGreaterThan(f.sentAt);
  expect.soft(row).toMatchObject({ queuedReport: { sentAt: f.sentAt, historical: true } });
  expect(row.text).toContain("while Wink was closed");
  expect(await f.post(pending)).toEqual(receipt);
  expect(f.rows()).toHaveLength(4);
  if (mode !== "queued-prior") await f.post({ text: "Checking the follow-up." });
  expect.soft(state(f.rows())).toBe("working");
  expect.soft(f.attention.mock.calls.flat()).not.toContain("report");
  expect.soft(f.reported).not.toHaveBeenCalled();
  f.store.flushSaves();
  closeMessageDb();
  const restored = new Store(select).activePath(f.threadId);
  expect.soft(state(restored)).toBe("working");
  expect((await f.post({ kind: "report", text: report })).status).toBe(200);
  expect(state(f.rows())).toBe("done");
  expect(f.attention.mock.calls.flat()).toContain("report");
});

it("accepts a new queued completion but never reorders a live report using its body or sentAt", async () => {
  const f = await resumed();
  expect((await f.post({ kind: "report", text: report, queued: true, sentAt: f.sentAt }, false)).status).toBe(401);
  expect(f.rows()).toHaveLength(3);
  await f.post({ kind: "report", queued: true, sentAt: Date.now(), text: report });
  expect(state(f.rows())).toBe("done");
  await f.post({ kind: "report", text: report.replace("DONE", "FAIL") + "\n(sent 00:00 while Wink was closed)", sentAt: f.sentAt });
  expect(state(f.rows())).toBe("failed");
  await f.post({ kind: "report", text: report, queued: true, sentAt: f.sentAt });
  expect(state(f.rows())).toBe("failed");
});

it("keeps a newer host request actionable in the prompt and roster across a delayed report", async () => {
  const f = await resumed();
  const sentAt = Date.now() - 100;
  const request = f.store.appendMessage(f.threadId, {
    role: "bot", kind: "note", text: note("PERMISSION: Review"), workerSessionId: sessionId, workerPermission: "open",
  });
  await f.post({ kind: "report", text: report, queued: true, sentAt });
  const plan = planPaneDelivery(f.rows(), new Set(), {}, 8192);
  expect.soft(plan.waitIds).toEqual(new Set([request.id]));
  expect.soft(plan.notes.join(" ")).toContain("PERMISSION: Review");
  expect(state(f.rows())).toBe("waiting");
  expect(workerPermissions(f.threadId, f.rows().at(-1)!.id).map(row => row.id)).toEqual([request.id]);
});

it.each([0, 1, 5, 199])("matches an off-page close at offset %i without hiding a live open", async offset => {
  const { threadId } = new Store(select).createBot();
  const open: Message = { id: "first", role: "bot", kind: "note", at: 2, workerPermission: "open", workerSessionId: sessionId, text: note("PERMISSION: Review") };
  const closed: Message = { ...open, id: "close", at: 4, workerPermission: "closed", quiet: true, text: note("PERMISSION CLOSED: Done") };
  const pageRows = history(199, false).slice(3);
  const delayed = { ...open, id: "delayed", at: 3 };
  pageRows.splice(offset, 0, { ...delayed, parentId: closed.id });
  const rows = [open, closed, ...pageRows].map((row, i, all) => ({ ...row, parentId: all[i - 1]?.id ?? null }));
  const leaf = rows.at(-1)!.id;
  replaceThread(threadId, rows, leaf);
  closeMessageDb();
  const page = await chatListPage(unloaded, threadId, 200);
  const snapshot = workerPermissions(threadId, leaf);
  expect(page?.messages[offset]?.id).toBe(delayed.id);
  expect(snapshot).toEqual([]);
  expect(state(rows)).toBe("working");
  const plan = planPaneDelivery(rows, new Set(), {}, 8192);
  expect([...(plan.waitIds ?? [])]).toEqual([]);
  expect(plan.notes.join(" ")).not.toContain("PERMISSION: Review");
  const visible = structuredClone(page!.messages);
  const chip = rosterChip(workerRuns(visible, snapshot), [{ sessionId, label }]);
  expect.soft(state(visible, snapshot)).toBe("working");
  expect.soft(chip.permissionPanes.size).toBe(0);
  const live = { ...delayed, id: "live", at: 300, parentId: leaf };
  expect(state([...visible, live], snapshot)).toBe("waiting");
  expect(rosterChip(workerRuns([...visible, live], snapshot), [{ sessionId, label }]).permissionPanes).toEqual(new Set([sessionId]));
  applySyncedRows(threadId, [live]);
  const earlier = await coldPageBefore(unloaded, threadId, live.id, 200);
  expect.soft(state(earlier!.messages, snapshot)).toBe("working");
  const pending = { ...delayed, at: 5, parentId: rows[offset + 2]!.parentId };
  applySyncedRows(threadId, [pending]);
  const updated = await chatListPage(unloaded, threadId, 200);
  expect(state(updated!.messages, workerPermissions(threadId, leaf))).toBe("waiting");
});

it("keeps plain progress attached to the resumed run after an older differently named report", () => {
  const prior: Message = { id: "prior", role: "bot", kind: "note", at: 4, workerSessionId: sessionId, text: note(report.replace("DONE Review", "DONE Previous")) };
  const rows: Message[] = [
    { ...prior, id: "launch", at: 1, kind: "launch", text: launch },
    { ...prior, id: "old", at: 2, text: note(report.replace("DONE", "BLOCKED")) },
    { ...prior, id: "resume", at: 6, kind: "launch", text: launch.replace("Launched", "Resumed") + "\nSubmitted: 5" },
    prior,
  ];
  expect(state(rows)).toBe("working");
  rows.push({ ...prior, id: "more", at: 7, text: note("Progress.") });
  expect(state(rows)).toBe("working");
  expect(workerRuns(rows).find(run => run.nick === "Review")?.messageIds).toContain("more");
  expect(state([...rows, { ...prior, id: "new", at: 8 }])).toBe("done");
});

function history(count: number, tail: boolean, resumed = false) {
  const rows: Message[] = [
    { id: "start", at: 1, role: "bot", kind: "launch", text: launch },
    { id: "done", at: 2, role: "bot", kind: "note", workerSessionId: sessionId, text: note(report) },
  ];
  const summary: Message = { id: "summary", at: 3, role: "bot", kind: "note", workerSessionId: sessionId, text: note("Result saved.") };
  if (!tail) rows.push(summary);
  if (resumed) rows.push({ ...rows[0]!, id: "resume", text: launch.replace("Launched", "Resumed") + "\nSubmitted: 4", at: 5 });
  for (let i = 0; i < count; i++) rows.push({ id: "t" + i, at: i + 10, role: "bot", kind: "text", text: "Update" });
  if (tail) rows.push({ ...summary, at: count + 11 });
  return rows.map((row, i) => ({ ...row, parentId: rows[i - 1]?.id ?? null }));
}

it.each([
  ["cold-cut", 199, false], ["cold-end", 201, true], ["off-page", 205, false], ["near", 198, false],
] as const)("retains completion on %s and accepts a later live resume", async (threadId, count, tail) => {
  new Store(select).createBot();
  const rows = history(count, tail);
  const leaf = rows.at(-1)!.id;
  replaceThread(threadId, rows, leaf);
  closeMessageDb();
  const page = await chatListPage(unloaded, threadId, 200);
  expect(page?.hasMore).toBe(true);
  expect(page!.messages).toHaveLength(200);
  const projection = workerPermissions(threadId, leaf);
  expect(state(rows)).toBe("done");
  expect.soft(state(page!.messages, projection)).toBe("done");
  expect.soft(sidebarWorkerStatus(page!.messages, [label], () => "active", projection)).toBe("");
  expect(JSON.stringify(projection)).not.toContain("Private detail");
  const resume = { ...rows[0]!, id: "live", parentId: leaf, text: launch.replace("Launched", "Resumed") + "\nSubmitted: 310", at: 320 };
  expect(state([...page!.messages, resume], projection)).toBe("working");
  expect(state(rows, projection)).toBe("done");
});

it("does not resurrect a report across a hidden resume, a branch switch or a synced replacement", () => {
  const { threadId } = new Store(select).createBot();
  const rows = history(200, true, true);
  const leaf = rows.at(-1)!.id;
  replaceThread(threadId, rows, leaf);
  const read = (id: string) => state([], workerPermissions(threadId, id));
  expect(read(leaf)).toBe("unknown");
  expect.soft(read("done")).toBe("done");
  const fork = { ...rows[1]!, id: "fork", text: note(report.replace("DONE", "FAIL")) };
  applySyncedRows(threadId, [fork]);
  expect.soft(read(fork.id)).toBe("failed");
  expect(read(leaf)).toBe("unknown");
  applySyncedRows(threadId, [{ ...fork, text: note("Progress.") }]);
  expect(read(fork.id)).toBe("unknown");
  applySyncedRows(threadId, [fork]);
  expect.soft(read(fork.id)).toBe("failed");
});

it("bounds report decoding and statement preparation independently of history size", () => {
  const { threadId } = new Store(select).createBot();
  const rows = Array.from({ length: 450 }, (_, i): Message => ({
    id: "report-" + i, parentId: i ? "report-" + (i - 1) : null, kind: "note",
    role: "bot", text: note(report), workerSessionId: sessionId, at: i + 1,
  }));
  replaceThread(threadId, rows, rows.at(-1)!.id);
  const prepared = vi.spyOn(messageDatabase(), "prepare");
  const parsed = vi.spyOn(JSON, "parse");
  try {
    const result = workerPermissions(threadId, rows.at(-1)!.id);
    const decoded = parsed.mock.calls.filter(([json]) => json.includes('"id":"report-')).length;
    expect(result.map(m => m.id)).toEqual(["report-449"]);
    expect(decoded).toBeGreaterThan(0);
    expect(decoded).toBeLessThanOrEqual(200);
    expect(prepared.mock.calls.length).toBeLessThan(10);
  } finally {
    parsed.mockRestore();
    prepared.mockRestore();
  }
});

it("uses indexed lookups across ordinary and progress rows", () => {
  const { threadId } = new Store(select).createBot();
  const rows = history(1000, false);
  for (let i = 5; i < rows.length; i += 5) Object.assign(rows[i]!, { kind: "note", text: note("Progress.") });
  const leaf = rows.at(-1)!.id;
  replaceThread(threadId, rows, leaf);
  const db = messageDatabase();
  const prepared = vi.spyOn(db, "prepare");
  try {
    expect.soft(state([], workerPermissions(threadId, leaf))).toBe("done");
    const queries = new Set(prepared.mock.calls.map(([sql]) => sql));
    for (const sql of queries) {
      const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all();
      expect(plan.map(step => step.detail).join(" ")).not.toMatch(/SCAN (?:messages|worker_steps|m|s)\b|TEMP B-TREE/);
    }
    expect(db.prepare("SELECT count(*) AS n FROM worker_steps WHERE thread_id = ?").get(threadId)?.n).toBeLessThanOrEqual(3);
  } finally { prepared.mockRestore(); }
});

it("ranks an old job's late resume by submission time", () => {
  const rows: Message[] = [
    { ...history(0, true)[0]!, text: "Launched Old\nSession: " + sessionId },
    { ...history(0, true)[1]!, at: 8 },
    { id: "delay", role: "bot", kind: "launch", at: 10, text: "Resumed Old\nSession: " + sessionId + "\nSubmitted: 4" },
  ];
  expect(state(rows)).toBe("done");
});
