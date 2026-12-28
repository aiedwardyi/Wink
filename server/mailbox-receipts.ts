import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { messageDatabase } from "./message-db.ts";

export const MAILBOX_RECEIPT_LIMIT = 10_000;
export const MAILBOX_RECEIPT_WINDOW_MS = 7 * 86_400_000;
type Scope = { pane: string; bot: string; teacher: string };
type Accepted = { ok: true; id?: string; deferred?: boolean };
export type ReceiptRow = { key: string; id: string; at: number };

export function mailboxReceiptsOn(db: DatabaseSync, now: number) {
  // SAFETY: messages_note_at covers only keyed notes, with a text key, message id and timestamp.
  return db.prepare("SELECT json_extract(json, '$.mailbox.key') AS key, id, at FROM messages WHERE kind = 'note' AND at >= ? AND json_type(json, '$.mailbox.key') = 'text' ORDER BY at DESC")
    .all(now - MAILBOX_RECEIPT_WINDOW_MS) as ReceiptRow[];
}

export function createMailboxReceipts(rows: Promise<ReceiptRow[] | null>, now = Date.now) {
  const seen = new Map<string, { result: Accepted; at: number }>();
  const pending = new Map<string, Promise<Accepted>>();
  let loaded = false;
  const prune = (cutoff: number) => {
    for (const [key, value] of seen) {
      if (value.at >= cutoff) break;
      seen.delete(key);
    }
  };
  const accept = async (scope: Scope, messageId: string, write: (key: string) => Promise<Accepted>, finishDeferred = false): Promise<Accepted> => {
    const found = await rows;
    if (!loaded) {
      // If the boot worker never ran, only an actual delivery needs the index.
      const stored = found ?? mailboxReceiptsOn(messageDatabase(), now());
      for (const row of stored.toReversed()) seen.set(row.key, { result: { ok: true, id: row.id }, at: row.at });
      loaded = true;
    }
    const cutoff = now() - MAILBOX_RECEIPT_WINDOW_MS;
    if (seen.size >= MAILBOX_RECEIPT_LIMIT) prune(cutoff);
    const key = createHash("sha256").update(`${scope.pane}:${scope.bot}:${scope.teacher}:${messageId}`).digest("hex");
    const inflight = pending.get(key);
    if (inflight) {
      const result = await inflight;
      return finishDeferred && result.deferred ? accept(scope, messageId, write, true) : result;
    }
    const existing = seen.get(key);
    if (existing && existing.at >= cutoff && !(finishDeferred && existing.result.deferred)) return existing.result;
    const accepting = (async () => {
      try {
        const result = await write(key);
        seen.delete(key);
        seen.set(key, { result, at: now() });
        return result;
      } finally { pending.delete(key); }
    })();
    pending.set(key, accepting);
    return accepting;
  };
  return { accept };
}
