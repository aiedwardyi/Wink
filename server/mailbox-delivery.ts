import type { IncomingMessage } from "node:http";
import { mailboxMessageId, mailboxNoteText, mailboxPostSchema, mailboxRecipient, mailboxScope, permissionGrant, readMailboxBody, splitReportPath } from "./mailbox.ts";
import type { createMailboxReceipts } from "./mailbox-receipts.ts";
import { messageDatabase, readMessage } from "./message-db.ts";
import { parsePaneNote } from "../shared/pane-note.ts";
import { steadyNow } from "../shared/steady-time.ts";
import { newestLaunch, paneLaunch, supersededReport } from "./worker-permissions.ts";
import { workerUsageAccount } from "./usage-pc.ts";
import type { BotRecord, Message, Store } from "./store.ts";
import type { MailboxIdentity } from "./mailbox.ts";

type Scope = { pane: string; bot: string; teacher: string };
type Kind = "report" | "auto" | "stall" | undefined;
type Dependencies = {
  secret: string;
  store: Pick<Store, "bots" | "appendMessage" | "activeLeaf" | "markPaneNotesDelivered" | "flushSaves"> & Partial<Pick<Store, "holdPaneNotes">>;
  receipts: ReturnType<typeof createMailboxReceipts>;
  origin: string;
  thread?: (scope: Scope) => string | undefined;
  webhook?: (scope: Scope) => boolean;
  roomWorker?: (scope: Scope, threadId: string) => Message["roomWorker"];
  usageAccount?: (engine: string, label: string) => string | undefined;
  label: (scope: Scope) => Promise<string | null>;
  auto: (scope: Scope, text: string, identity?: MailboxIdentity) => Promise<boolean>;
  attention: (scope: Scope, kind: Kind, text?: string) => Promise<void>;
  reported: (scope: Scope, text: string, source: BotRecord) => void;
  refresh: (text: string) => void;
  notify: (source: BotRecord, text: string) => void;
  arrived: (scope: Scope, source: BotRecord) => void;
};

export async function receiveMailboxPost(req: IncomingMessage, deps: Dependencies) {
  const scope = mailboxScope(req.headers, deps.secret);
  if (!scope.ok) return { status: 401, body: { error: scope.error } };
  const body = await readMailboxBody(req);
  if (!body.ok) return { status: body.status, body: { error: body.error } };
  const parsed = mailboxPostSchema.safeParse(body.value);
  if (!parsed.success) return { status: 400, body: { error: "invalid mailbox message" } };
  const recipient = mailboxRecipient(deps.store.bots, scope);
  if (!recipient) return { status: 404, body: { error: "no such bot" } };
  const room = deps.thread?.(scope);
  const source = { ...recipient, threadId: room ?? recipient.threadId };
  const input = parsed.data;
  if (input.turnEnded) {
    const proof = req.headers["x-orbit-permission"];
    const headers = { ...req.headers, authorization: Array.isArray(proof) ? undefined : proof };
    if (!input.messageId || input.sentAt === undefined || input.permission || input.kind ||
      !mailboxScope(headers, deps.secret, permissionGrant(input.messageId, `turn-end:${input.sentAt}`, input.text)).ok) {
      // A previous host may supply only the pane grant. Its output is
      // still a note, without the ability to settle a permission request.
      input.turnEnded = undefined;
    }
  }
  if (input.permission) {
    const proof = req.headers["x-orbit-permission"];
    const headers = { ...req.headers, authorization: Array.isArray(proof) ? undefined : proof };
    if (!input.messageId || input.kind || input.queued || !mailboxScope(headers, deps.secret, permissionGrant(input.messageId, input.permission, input.text)).ok) {
      return { status: 403, body: { error: "invalid host event" } };
    }
  } else if (/^\s*PERMISSION(?: CLOSED)?:/i.test(input.text)) {
    return { status: 400, body: { error: "reserved host note" } };
  }
  let kind = input.kind;
  // The sender and Node read the same system counter. Older senders have only the date.
  const elapsed = input.sentUptime === undefined ? -1 : Math.floor(Number(process.hrtime.bigint()) / 1e6) - input.sentUptime;
  let sentAt = input.sentAt;
  if (input.queued && !input.turnEnded) {
    if (elapsed >= 0) sentAt = steadyNow() - elapsed;
    else if (sentAt !== undefined && kind === "report") sentAt = Math.min(sentAt, steadyNow());
  }
  let accepted = false;
  let hold = false;
  const launch = !input.messageId && input.sentAt === undefined
    ? newestLaunch(source.threadId, scope.pane) ?? paneLaunch(source.threadId, deps.store.activeLeaf(source.threadId), scope.pane)
    : undefined;
  const messageId = mailboxMessageId(input, launch?.id);
  const result = await deps.receipts.accept(scope, messageId, async key => {
    // An outbox can outlive the receipt cache, also when a clock jump aged the cache overnight.
    if (input.queued || input.turnEnded) {
      const saved = messageDatabase().prepare("SELECT id FROM messages WHERE kind = 'note' AND json_type(json, '$.mailbox.key') = 'text' AND json_extract(json, '$.mailbox.key') = ? ORDER BY at DESC LIMIT 1").get(key);
      if (saved) return { ok: true, id: String(saved.id) };
    }
    deps.refresh(input.text);
    if (kind === "auto") {
      const identity = input.messageId ? { messageId, sentAt, queued: input.queued } : { messageId };
      if (await deps.auto(scope, input.text, identity)) return { ok: true, deferred: true };
      kind = undefined;
    }
    const label = await deps.label(scope);
    let note = mailboxNoteText(scope.pane, source.name || source.id, source.id, input.text, label);
    if (!note) throw Object.assign(new Error("empty message"), { status: 400 });
    if (input.queued && input.sentAt !== undefined) {
      const sent = new Date(input.sentAt);
      const time = `${String(sent.getHours()).padStart(2, "0")}:${String(sent.getMinutes()).padStart(2, "0")}`;
      const linked = splitReportPath(note);
      note = `${linked.text}\n(sent ${time} while Wink was closed)${linked.path ? `\n[truncated]\nFull report: ${linked.path}` : ""}`;
    }
    const webhook = deps.webhook?.(scope);
    const row: Omit<Message, "id" | "at"> = { role: "bot", kind: "note", text: note, origin: deps.origin, workerSessionId: scope.pane, ...(webhook && { webhook: true }) };
    const worker = deps.roomWorker?.(scope, source.threadId);
    if (worker) row.roomWorker = worker;
    else if (!room && deps.usageAccount && input.text.startsWith("LIMIT: ")) {
      const workerUsage = workerUsageAccount(input.text, deps.usageAccount);
      if (workerUsage) Object.assign(row, { workerUsage });
    }
    row.mailbox = { key };
    // Compare the report with its follow-up, independent of the PC's time at delivery.
    if (input.messageId && ((kind === "report" && input.queued) || input.turnEnded) && sentAt !== undefined) {
      const historical = supersededReport(source.threadId, deps.store.activeLeaf(source.threadId), scope.pane, sentAt, source.id);
      row.queuedReport = { sentAt, historical: historical || undefined, turnEnded: input.turnEnded };
      if (historical) kind = undefined;
    }
    // Closing a permission wait updates the same row without a second wake or ping.
    if (input.permission) row.workerPermission = input.permission;
    if (input.permission === "closed" || (!kind && !input.permission && parsePaneNote(note).alert?.kind === "kept")) row.quiet = true;
    // Boot only checks chats with a delivery cursor, even before the first turn settles.
    if (kind === "report" && !row.quiet && (!webhook || worker)) {
      const task = source.tasks?.find(task => task.threadId === source.threadId);
      if (task && task.paneNotesDeliveredId === undefined && !task.paneNotesSkippedId) {
        deps.store.markPaneNotesDelivered(source.id, source.threadId, undefined);
        deps.store.flushSaves();
      }
    }
    // Live reports and permissions must use the same clock as the next submission.
    const live = input.permission || (kind === "report" && !input.queued);
    const message = deps.store.appendMessage(source.threadId, live ? { ...row, at: steadyNow() } : row);
    accepted = !row.quiet;
    hold = !!webhook && !worker;
    return { ok: true, id: message.id };
  }, input.kind !== "auto").catch(error => {
    if (error.status === 400) return { error: "empty message" };
    throw error;
  });
  if ("error" in result) return { status: 400, body: result };
  if (accepted) {
    if (hold && result.id) deps.store.holdPaneNotes?.(source.id, source.threadId, [result.id]);
    if (kind === "report") { await deps.attention(scope, kind, input.text); deps.reported(scope, input.text, source); }
    if (source.notifications !== false) deps.notify(source, input.text);
    if (kind !== "report") void deps.attention(scope, kind);
    deps.arrived(scope, source);
  }
  // Asked on every delivery: the first reply may have been lost, and the helper has its next task since. An older chat branch may not show that task.
  const historical = input.kind === "report" && input.queued && sentAt !== undefined && (
    (result.id !== undefined && readMessage(source.threadId, result.id)?.queuedReport?.historical) ||
    supersededReport(source.threadId, deps.store.activeLeaf(source.threadId), scope.pane, sentAt, source.id, result.id));
  return { status: 200, body: historical ? { ...result, historical } : result };
}
