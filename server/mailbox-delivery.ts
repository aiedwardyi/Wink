import type { IncomingMessage } from "node:http";
import { mailboxNoteText, mailboxPostSchema, mailboxRecipient, mailboxScope, permissionGrant, readMailboxBody, splitReportPath } from "./mailbox.ts";
import { MAILBOX_RECEIPT_WINDOW_MS, type createMailboxReceipts } from "./mailbox-receipts.ts";
import { readMessage } from "./message-db.ts";
import { parsePaneNote } from "../shared/pane-note.ts";
import { supersededReport } from "./worker-permissions.ts";
import { workerUsageAccount } from "./usage-pc.ts";
import type { BotRecord, Message, Store } from "./store.ts";
import type { MailboxIdentity } from "./mailbox.ts";

type Scope = { pane: string; bot: string; teacher: string };
type Kind = "report" | "auto" | "stall" | undefined;
type Dependencies = {
  secret: string;
  store: Pick<Store, "bots" | "appendMessage" | "activeLeaf"> & Partial<Pick<Store, "holdPaneNotes">>;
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
  let accepted = false;
  const result = await deps.receipts.accept(scope, input.messageId, async key => {
    deps.refresh(input.text);
    if (kind === "auto") {
      const identity = input.messageId ? { messageId: input.messageId, sentAt: input.sentAt, queued: input.queued } : undefined;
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
    if (key) row.mailbox = { key };
    // Only a scoped, deduplicated outbox report can be older than its receipt.
    // The hint cannot grant a resume, change a permission, or date a row in the future.
    if (key && ((kind === "report" && input.queued) || input.turnEnded) && input.sentAt !== undefined) {
      const now = Date.now();
      if (input.sentAt >= now - MAILBOX_RECEIPT_WINDOW_MS && input.sentAt <= now) {
        const historical = supersededReport(source.threadId, deps.store.activeLeaf(source.threadId), scope.pane, input.sentAt);
        row.queuedReport = { sentAt: input.sentAt, historical: historical || undefined, turnEnded: input.turnEnded };
        // Deliver the receipt, but do not retire the host's current command.
        if (historical) kind = undefined;
      }
    }
    // Closing a permission wait updates the same row without a second wake or ping.
    if (input.permission) row.workerPermission = input.permission;
    if (input.permission === "closed" || (!kind && !input.permission && parsePaneNote(note).alert?.kind === "kept")) row.quiet = true;
    const message = deps.store.appendMessage(source.threadId, row);
    accepted = !row.quiet;
    if (accepted && webhook && !worker) deps.store.holdPaneNotes?.(source.id, source.threadId, [message.id]);
    return { ok: true, id: message.id };
  }, input.kind !== "auto").catch(error => {
    if (error.status === 400) return { error: "empty message" };
    throw error;
  });
  if ("error" in result) return { status: 400, body: result };
  if (accepted) {
    if (kind === "report") { await deps.attention(scope, kind, input.text); deps.reported(scope, input.text, source); }
    if (source.notifications !== false) deps.notify(source, input.text);
    if (kind !== "report") void deps.attention(scope, kind);
    deps.arrived(scope, source);
  }
  // Asked on every delivery: the first reply may have been lost, and the helper has its next task since. An older chat branch may not show that task.
  const historical = input.kind === "report" && input.queued && input.sentAt !== undefined && (
    (result.id !== undefined && readMessage(source.threadId, result.id)?.queuedReport?.historical) ||
    supersededReport(source.threadId, deps.store.activeLeaf(source.threadId), scope.pane, input.sentAt, result.id));
  return { status: 200, body: historical ? { ...result, historical } : result };
}
