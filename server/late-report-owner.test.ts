import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { expect, it, vi } from "vitest";

import { steadyNow } from "../shared/steady-time.ts";
import { commitLaunchNote } from "./launch-note.ts";
import { receiveMailboxPost } from "./mailbox-delivery.ts";
import { createMailboxReceipts } from "./mailbox-receipts.ts";
import { mailboxGrant } from "./mailbox.ts";
import { Store } from "./store.ts";
import { supersededReport } from "./worker-permissions.ts";

it("a queued report for a previous job cannot mark a group's new job reported", async () => {
  const store = new Store(() => ({ instanceId: "fixture", model: "m" }));
  const bot = store.createBot({ name: "Ada" });
  const group = store.createGroup("Crew", [bot.id, store.createBot().id]);
  const secret = "a".repeat(64);
  for (const grouped of [false, true]) {
    const pane = randomUUID();
    const label = "Check | Astra | high";
    const threadId = grouped ? group.threadId : bot.threadId;
    const submittedAt = steadyNow() - 500;
    store.appendMessage(threadId, { role: "bot", kind: "launch", at: submittedAt - 1000,
      text: `Launched ${label}\nLabel: ${label}\nSession: ${pane}`,
      ...(grouped && { from: { botId: bot.id, name: bot.name, color: bot.color } }) });
    const note = await commitLaunchNote({
      access: { url: "http://fixture.invalid", token: "test" }, botId: bot.id, threadId, member: grouped ? bot : undefined, submittedAt,
      activeLeaf: id => store.activeLeaf(id),
      appendMessage: (id, text, workerActivity, fields) => store.appendMessage(id, { role: "bot", kind: "launch", text, workerActivity, ...fields }),
    }, pane, true, async () => Response.json({ sessionId: pane, label, panes: [{ sessionId: pane }] }));
    expect(note).toHaveProperty("messageId");
    const payload = { kind: "report", messageId: randomUUID(), sentAt: submittedAt - 500, queued: true, text: "DONE Check branch=x sha=y dirty=no" };
    const headers = { authorization: `Bearer ${mailboxGrant(secret, pane, bot.id, bot.id)}`, "x-orbit-pane": pane, "x-orbit-bot": bot.id, "x-orbit-teacher": bot.id };
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(payload))]), { headers }) as unknown as IncomingMessage;
    const marked = vi.fn();
    const result = await receiveMailboxPost(req, {
      store, secret, origin: "here", receipts: createMailboxReceipts(Promise.resolve([])),
      thread: () => grouped ? threadId : undefined, roomWorker: () => grouped ? { botId: bot.id } : undefined,
      label: async () => label, auto: async () => false, attention: async (_scope, kind) => { if (kind === "report") marked(); },
      refresh() {}, reported() {}, notify() {}, arrived() {},
    });
    expect(result.status).toBe(200);
    expect(store.activePath(threadId).at(-1)?.text).toContain("DONE Check");
    expect({ grouped, marked: marked.mock.calls.length, historical: "historical" in result.body && result.body.historical })
      .toEqual({ grouped, marked: 0, historical: true });
  }
});

it("a follow-up another member gave its own helper leaves this helper's report current", () => {
  const store = new Store(() => ({ instanceId: "fixture", model: "m" }));
  const [ada, ben] = [store.createBot({ name: "Ada" }), store.createBot({ name: "Ben" })];
  const { threadId } = store.createGroup("Crew", [ada.id, ben.id]);
  const pane = randomUUID();
  store.appendMessage(threadId, { role: "bot", kind: "launch", text: `Resumed Check\nSession: ${pane}\nSubmitted: 42`, from: { botId: ben.id, name: ben.name, color: ben.color } });
  expect(supersededReport(threadId, store.activeLeaf(threadId), pane, 41, ada.id)).toBe(false);
  expect(supersededReport(threadId, store.activeLeaf(threadId), pane, 41, ben.id)).toBe(true);
});
