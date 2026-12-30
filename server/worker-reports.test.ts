import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { expect, it, vi } from "vitest";

import { listedRuns, rosterChip, workerRuns } from "../src/lib/worker-runs.ts";
import { sidebarWorkerStatus } from "../src/lib/worker-status.ts";
import { chatListPage, coldPageBefore } from "./cold-thread.ts";
import { commitLaunchNote } from "./launch-note.ts";
import { receiveMailboxPost } from "./mailbox-delivery.ts";
import { createMailboxReceipts } from "./mailbox-receipts.ts";
import { mailboxGrant, permissionGrant, type MailboxIdentity } from "./mailbox.ts";
import { applySyncedRows, closeMessageDb, messageDatabase, replaceThread } from "./message-db.ts";
import { PaneDeliveries, planPaneDelivery } from "./pane-delivery.ts";
import { paneWakeChats } from "./pane-wake.ts";
import { requestCredentials } from "./phone-auth.ts";
import { Store, type Message } from "./store.ts";
import { clientUsageNote } from "./usage-pc.ts";
import { terminalResumeResponse } from "./terminal-resume.ts";
import { bootRowsNow } from "./testing/boot-rows.ts";
import { workerPermissions } from "./worker-permissions.ts";

const sessionId = "abc00001-1111-4222-8333-444455556666";
const label = "Review | Codex | high";
const select = () => ({ instanceId: "fixture", model: "fixture" });
const report = "DONE Review branch=local sha=12345678 dirty=no\nPlain: Review complete.\nPrivate detail";
const launch = "Launched " + label + "\nSession: " + sessionId;
const note = (text: string) => "[pane abc00001] [" + label + "] from Worker (fixture): " + text;

function state(rows: Message[], projected?: Message[]) {
  const chip = rosterChip(workerRuns(rows, projected), [{ sessionId, label }]);
  return listedRuns(chip.runs, chip.livePanes, chip.paneLabels)[0]?.state;
}

it.each([false, true])("recovers a first report on startup with first turn complete = %s", async complete => {
  const store = new Store(select);
  const { id: botId, threadId } = store.createBot({ name: "Pine" }, { seedMessages: false });
  store.appendMessage(threadId, { role: "user", kind: "text", text: "Check the summary" });
  const turns = new PaneDeliveries(store);
  await turns.dispatch(botId, threadId, [], async () => ({ turnId: "first" }));
  if (complete) turns.complete(threadId, "first", true);
  const secret = "fixture";
  const body = { kind: "report", messageId: crypto.randomUUID(), sentAt: Date.now(), text: "DONE W1 branch=x sha=y dirty=no\nChecked the summary" };
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as IncomingMessage;
  req.headers = { authorization: "Bearer " + mailboxGrant(secret, sessionId, botId, botId),
    "x-orbit-pane": sessionId, "x-orbit-bot": botId, "x-orbit-teacher": botId };
  const result = await receiveMailboxPost(req, {
    store, secret, origin: "here", receipts: createMailboxReceipts(Promise.resolve([])), label: async () => "W1",
    attention: async () => {}, auto: async () => false, refresh() {}, reported() {}, notify() {}, arrived() {},
  });
  expect(result.status).toBe(200);
  const reopened = new Store(select);
  expect(reopened.activePath(threadId).at(-1)).toMatchObject({ kind: "note", text: expect.stringContaining("Checked the summary") });
  const chats = paneWakeChats(reopened);
  expect(bootRowsNow([], undefined, undefined, [], { chats, deviceId: "here" }).paneWakes).toContainEqual({ botId, threadId });
});

function settled(room = false) {
  const store = new Store(select);
  const { id, threadId } = store.createBot({}, { seedMessages: false });
  const stamp = Date.now() - 30_000;
  store.appendMessage(threadId, { role: "bot", kind: "launch", text: launch, at: stamp });
  const old = store.appendMessage(threadId, { role: "bot", kind: "note", text: note(report.replace("DONE", "BLOCKED")), at: stamp + 1000 });
  const context = { store, access: { url: "http://bridge.invalid", token: "fixture" }, credentials: requestCredentials(false, false, true, undefined) };
  const rows = () => store.activePath(threadId);
  const attention = vi.fn(async () => {});
  const reported = vi.fn();
  const secret = "fixture";
  const f = { receipts: createMailboxReceipts(Promise.resolve([])) };
  const post = async (body: MailboxIdentity & { kind?: "report"; permission?: "open"; text: string }, authorized = true) => {
    // SAFETY: the mailbox reads only the headers and byte stream.
    const req = Readable.from([Buffer.from(JSON.stringify({ messageId: crypto.randomUUID(), ...body }))]) as IncomingMessage;
    req.headers = { "x-orbit-pane": sessionId, "x-orbit-bot": id, "x-orbit-teacher": id,
      authorization: authorized ? "Bearer " + mailboxGrant(secret, sessionId, id, id) : "" };
    if (body.permission && body.messageId) {
      req.headers["x-orbit-permission"] = "Bearer " + permissionGrant(body.messageId, body.permission, body.text)(secret, sessionId, id, id);
    }
    return receiveMailboxPost(req, { store, secret, receipts: f.receipts, origin: "local", label: async () => label,
      thread: () => room ? threadId : undefined, usageAccount: () => "person@example.com",
      auto: async () => false, attention, reported, refresh() {}, notify() {}, arrived() {} });
  };
  return Object.assign(f, { store, rows, post, threadId, attention, reported, sentAt: stamp + 12_000, context, id, afterMessageId: old.id });
}

it.each([
  "LIMIT: Grok hit its usage limit and started again on Grok 2 in the same pane.",
  "LIMIT: Grok hit its usage limit. Its work so far stays in /project. Next in the Usage order with room: Claude 2.",
])("names the sign-in only in private windows for %s", async text => {
  for (const room of [true, false]) {
    const f = settled(room);
    expect((await f.post({ text })).status).toBe(200);
    const row = f.rows().at(-1)!;
    expect(row.text).toContain(text);
    if (room) expect(JSON.stringify(row)).not.toContain("person@example.com");
    expect(clientUsageNote(row).text).toContain(room ? text : text.replace(/(Grok|Claude) 2/, "person@example.com"));
  }
});

it("delivers distinct reports from an older helper and remembers each across a restart", async () => {
  const f = settled();
  const send = (text: string, sentAt?: number) => f.post({ kind: "report", text, messageId: undefined, sentAt });
  const [first, repeat] = await Promise.all([send(report), send(report)]);
  expect(repeat).toEqual(first);
  expect(first.status).toBe(200);
  f.receipts = createMailboxReceipts(Promise.resolve(bootRowsNow().receipts));
  expect(await send(report)).toEqual(first);
  expect(await send(report + " Updated.")).not.toEqual(first);
  expect(await send(report, f.sentAt)).not.toEqual(first);
  expect(f.reported).toHaveBeenCalledTimes(3);
  expect(f.attention).toHaveBeenCalledTimes(3);
});

it("keeps an older helper's identical report after a resume", async () => {
  const f = settled();
  const send = () => f.post({ kind: "report", text: report, messageId: undefined });
  const first = await send();
  f.store.appendMessage(f.threadId, { role: "bot", kind: "launch", text: launch.replace("Launched", "Resumed") });
  f.receipts = createMailboxReceipts(Promise.resolve(bootRowsNow().receipts));
  const second = await send();
  expect(second).not.toEqual(first);
  expect(await send()).toEqual(second);
  expect(f.reported).toHaveBeenCalledTimes(2);
});

const snapshot = () => Response.json({ sessionId, label, panes: [{ sessionId, main: false }] });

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
          access: f.context.access, botId: f.id, threadId: f.threadId, activeLeaf: (id) => f.store.activeLeaf(id), submittedAgo,
          appendMessage: (thread, text) => f.store.appendMessage(thread, { role: "bot", kind: "launch", text }),
        }, sessionId.slice(0, 8), true, read);
        expect.soft("messageId" in result).toBe(!fresh);
      }
      const expected = fresh ? "done" : "working";
      expect.soft(state(f.rows())).toBe(expected);
      await f.post({ text: "Progress." });
      expect.soft(state(f.rows())).toBe(expected);
      expect.soft(state([], workerPermissions(f.threadId, f.rows().at(-1)!.id))).toBe(fresh ? "done" : "working");
    }
  }
});

it("recognizes a lost receipt even after the clock jumped past the receipt cache", async () => {
  const f = settled();
  const payload = { kind: "report", queued: true, sentAt: f.sentAt, text: report, messageId: crypto.randomUUID() } as const;
  const receipt = await f.post(payload);
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 8 * 86_400_000);
  try {
    f.receipts = createMailboxReceipts(Promise.resolve(bootRowsNow().receipts));
    expect(await f.post(payload)).toEqual(receipt);
    expect(f.reported).toHaveBeenCalledTimes(1);
  } finally {
    clock.mockRestore();
  }
});

it.each([-8, 8])("keeps a follow-up active when the delivery clock moves by %i days", async days => {
  const f = await resumed();
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + days * 86_400_000);
  try {
    const receipt = await f.post({ kind: "report", queued: true, sentAt: f.sentAt, text: report });
    expect(receipt).toMatchObject({ status: 200, body: { historical: true } });
    expect(f.rows().at(-1)?.queuedReport).toMatchObject({ historical: true, sentAt: f.sentAt });
    expect(f.reported).not.toHaveBeenCalled();
    expect(state(f.rows())).toBe("working");
  } finally {
    clock.mockRestore();
  }
});

it.each(["queued-prior", "queued-progress", "renamed"])("keeps the accepted follow-up active after %s", async mode => {
  const f = await resumed();
  const text = mode === "renamed" ? report.replace("DONE Review", "DONE Previous") : report;
  const pending = { kind: "report", queued: true, sentAt: f.sentAt, messageId: crypto.randomUUID(), text } as const;
  const receipt = await f.post(pending);
  expect(receipt).toMatchObject({ status: 200, body: { ok: true, historical: true } });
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
  f.receipts = createMailboxReceipts(Promise.resolve(bootRowsNow().receipts));
  expect.soft(await f.post(pending)).toEqual(receipt);
  expect((await f.post({ kind: "report", text: report })).body).toEqual({ ok: true, id: f.rows().at(-1)!.id });
  expect(state(f.rows())).toBe("done");
  expect(f.attention.mock.calls.flat()).toContain("report");
});

it.each([["the live send", undefined], ["the queue", true]] as const)("tells a repeated report from an old one when the first reply to %s was lost", async (_, queued) => {
  const f = settled();
  const told = { kind: "report", messageId: crypto.randomUUID(), sentAt: f.sentAt, text: report } as const;
  const first = await f.post({ ...told, queued });
  const { id, at } = f.rows().at(-1)!;
  expect(first).toEqual({ status: 200, body: { ok: true, id } });
  expect(await f.post({ ...told, queued: true })).toEqual(first);
  await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(at));
  expect((await terminalResumeResponse(f.context, f.id, { sessionId, submittedAgo: 0, afterMessageId: id }, async () => snapshot())).status).toBe(201);
  const old = { status: 200, body: { ok: true, id, historical: true } };
  expect.soft(await f.post({ ...told, queued: true })).toEqual(old);
  f.store.flushSaves();
  closeMessageDb();
  f.receipts = createMailboxReceipts(Promise.resolve(bootRowsNow().receipts));
  expect.soft(await f.post({ ...told, queued: true })).toEqual(old);
  expect(state(f.rows())).toBe("working");
});

it("still calls a repeated report old in a chat branch without the later task", async () => {
  const f = await resumed();
  const told = { kind: "report", queued: true, sentAt: f.sentAt, messageId: crypto.randomUUID(), text: report } as const;
  const receipt = await f.post(told);
  expect(receipt.body).toMatchObject({ historical: true });
  f.store.branchMessage(f.threadId, f.rows()[2]!.id, "Any news?");
  expect(f.rows().map(({ kind }) => kind)).toEqual(["launch", "note", "text"]);
  expect.soft(await f.post(told)).toEqual(receipt);
  f.store.flushSaves();
  closeMessageDb();
  f.receipts = createMailboxReceipts(Promise.resolve(bootRowsNow().receipts));
  expect.soft(await f.post(told)).toEqual(receipt);
});

it.each([8, -8])("orders a live report across a %i day clock jump", async days => {
  const f = settled();
  const resume = (afterMessageId: string) => terminalResumeResponse(f.context, f.id, { sessionId, afterMessageId }, async () => snapshot());
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + days * 86_400_000);
  try {
    await f.post({ kind: "report", text: report });
    expect((await resume(f.rows().at(-1)!.id)).status).toBe(201);
    expect(state(f.rows())).toBe("working");
    await f.post({ kind: "report", text: report.replace("DONE", "FAIL") });
    expect(state(f.rows())).toBe("failed");
  } finally {
    clock.mockRestore();
  }
});

it.each([[0, -8], [0, 8], [8, 0]])("orders a queued report with a %i day jump on resume and %i on send", async (resumeDays, days) => {
  const f = settled();
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + resumeDays * 86_400_000);
  try {
    expect(await terminalResumeResponse(f.context, f.id, { sessionId, submittedAgo: 1000, afterMessageId: f.afterMessageId }, async () => snapshot()))
      .toMatchObject({ status: 201, body: { resumed: true } });
  } finally {
    clock.mockRestore();
  }
  const sentAt = Date.now() + days * 86_400_000;
  const payload = { kind: "report", queued: true, sentAt, sentUptime: Math.floor(Number(process.hrtime.bigint()) / 1e6), text: report } as const;
  const receipt = await f.post(payload);
  expect(receipt.body).not.toMatchObject({ historical: true });
  expect(f.reported).toHaveBeenCalledTimes(1);
  expect(state(f.rows())).toBe("done");
});

it("keeps a follow-up running when the older report has a date in the future", async () => {
  const f = await resumed();
  const sentAt = Date.now() + 8 * 86_400_000;
  const payload = { kind: "report", queued: true, sentAt, sentUptime: Math.floor(Number(process.hrtime.bigint()) / 1e6) - 18_000, text: report } as const;
  expect((await f.post(payload)).body).toMatchObject({ historical: true });
  expect(f.reported).not.toHaveBeenCalled();
  expect(state(f.rows())).toBe("working");
});

it.each([8, -8])("resumes from a permission request after the clock moves by %i days", async days => {
  const f = await resumed();
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + days * 86_400_000);
  try {
    const messageId = crypto.randomUUID();
    expect((await f.post({ messageId, permission: "open", text: "PERMISSION: Review" })).status).toBe(200);
    expect(state(f.rows())).toBe("waiting");
    const afterMessageId = f.rows().at(-1)!.id;
    expect((await terminalResumeResponse(f.context, f.id, { sessionId, afterMessageId }, async () => snapshot())).status).toBe(201);
    expect(state(f.rows())).toBe("working");
  } finally {
    clock.mockRestore();
  }
});

it("keeps a live report after a queued one from an older sender with a fast clock", async () => {
  const f = await resumed();
  await f.post({ kind: "report", queued: true, sentAt: Date.now() + 86_400_000, text: report });
  expect(state(f.rows())).toBe("done");
  await f.post({ kind: "report", text: report.replace("DONE", "FAIL") });
  expect(state(f.rows())).toBe("failed");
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
  expect(workerPermissions(f.threadId, f.rows().at(-1)!.id).filter(row => row.kind !== "launch").map(row => row.id)).toEqual([request.id]);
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
  const page = await chatListPage({ loaded: () => false }, threadId, 200);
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
  const earlier = await coldPageBefore({ loaded: () => false }, threadId, live.id, 200);
  expect.soft(state(earlier!.messages, snapshot)).toBe("working");
  const pending = { ...delayed, at: 5, parentId: rows[offset + 2]!.parentId };
  applySyncedRows(threadId, [pending]);
  const updated = await chatListPage({ loaded: () => false }, threadId, 200);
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
  const page = await chatListPage({ loaded: () => false }, threadId, 200);
  expect(page?.hasMore).toBe(true);
  expect(page!.messages).toHaveLength(200);
  const projection = workerPermissions(threadId, leaf);
  expect(state(rows)).toBe("done");
  expect.soft(state(page!.messages, projection)).toBe("done");
  expect.soft(sidebarWorkerStatus(page!.messages, [{ sessionId, label }], () => "active", projection)).toBe("");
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
  expect(read(leaf)).toBe("working");
  expect.soft(read("done")).toBe("done");
  const fork = { ...rows[1]!, id: "fork", text: note(report.replace("DONE", "FAIL")) };
  applySyncedRows(threadId, [fork]);
  expect.soft(read(fork.id)).toBe("failed");
  expect(read(leaf)).toBe("working");
  applySyncedRows(threadId, [{ ...fork, text: note("Progress.") }]);
  expect(read(fork.id)).toBe("working");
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
      expect(plan.map(step => step.detail).join(" ")).not.toMatch(/SCAN (?:messages|worker_steps|worker_step_rows|m|s)\b|TEMP B-TREE/);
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
