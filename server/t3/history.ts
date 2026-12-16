import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { setImmediate as yieldToServer } from "node:timers/promises";
import { toggledReactions } from "../../shared/reactions.ts";
import { serviceRequest } from "../../shared/chat-cards.ts";

import type { ModelSelection } from "../contracts.ts";
import { redactBotAuthored, type Message as Row } from "../store.ts";
import { redactSecretsInText } from "../redact.ts";
import { chatRecord, localIds, transcriptRow, type ChatRecord, type Destination } from "./record.ts";
import { chatFolder } from "./record-file.ts";

export { chatFolder };
type Frame = { kind: string; message?: Row; event?: { type: string; streamKind?: string; delta?: string } };

// The screen folds reports into the launch row. Keep their original rows on the reply's branch.
function linkWorkerNotes({ store, threadId }: Destination, row: Row) {
  const head = store.activeLeaf(threadId);
  if (!head || head === row.parentId || head === row.id) return;
  let noted = false;
  for (const { kind, parentId } of store.activePathBack(threadId)) {
    // An edited message starts another branch.
    if (kind === "text") return;
    noted ||= kind === "note";
    if (parentId !== row.parentId) continue;
    if (noted) row.parentId = head;
    return;
  }
}

export async function recoverChatRecords(root: string, record: ChatRecord) {
  if (!existsSync(join(root, "chats"))) return;
  for (const bot of record.store.bots) {
    for (const { threadId } of record.store.tasks(bot.id)) {
      const folder = chatFolder(root, threadId);
      if (!existsSync(join(folder, "chat.sqlite")) || record.store.groupByThread(threadId)) continue;
      const chat = history(folder, { ...record, threadId });
      try { await chat.repair(); } finally { chat.close(); }
      await yieldToServer();
    }
  }
}

// A phone refresh must not boot the engine or open a session for every bot.
export function savedPage(root: string, threadId: string, limit?: number) {
  const file = join(chatFolder(root, threadId), "chat.sqlite");
  if (!existsSync(file)) return;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare("SELECT id, body FROM messages ORDER BY rowid DESC LIMIT ?").all(limit === undefined ? -1 : limit + 1);
    if (!rows.length) return;
    const activeLeafId = String(rows[0].id);
    const hasMore = limit !== undefined && rows.length > limit;
    if (hasMore) rows.pop();
    return { activeLeafId, hasMore, messages: rows.reverse().map(row => JSON.parse(String(row.body))) };
  } finally {
    db.close();
  }
}

type Session = ReturnType<typeof createHistory>;
export function history(root: string): Omit<Session, "recover"> & { recover(copiedHistory?: () => Row[]): Row[] };
export function history(root: string, destination: Destination): Session;
export function history(root: string, destination?: Destination) {
  return createHistory(root, destination);
}

function createHistory(root: string, destination?: Destination) {
  const db = new DatabaseSync(join(root, "chat.sqlite"), { timeout: 3000 });
  db.exec(`
    CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS state(key TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;
  `);
  const copy = destination && chatRecord(db, destination);
  const get = db.prepare("SELECT body FROM state WHERE key = ?");
  const put = db.prepare("INSERT INTO state VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET body = excluded.body");
  const save = db.prepare("INSERT INTO messages VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body");
  const lookup = db.prepare("SELECT body FROM messages WHERE id = ?");
  function message(id: string): Row | undefined {
    if (destination) {
      const item = destination.store.row(destination.threadId, id);
      if (item) return (destination.clientMessage ?? redactBotAuthored)(item);
    }
    const row = lookup.get(id);
    return row && JSON.parse(String(row.body));
  }
  function react(row: Row, emoji: string, by: string) {
    copy?.drain();
    const current = destination ? destination.store.row(destination.threadId, row.id) : row;
    if (!current) return false;
    const shown = (destination?.clientMessage ?? redactBotAuthored)(current);
    const reactions = toggledReactions(current.reactions, emoji, by);
    record({ kind: "message.patch", message: { ...shown, reactions } });
    Object.assign(row, shown, { reactions });
    return true;
  }
  const read = (key: string) => JSON.parse(String(get.get(key)?.body ?? "null"));
  function rows(): Row[] {
    return db.prepare("SELECT body FROM messages ORDER BY rowid").all().map(row => JSON.parse(String(row.body)));
  }
  function record(frame: Frame) {
    const { event, kind } = frame;
    if (frame.message && ["message", "message.patch", "message.deleted"].includes(kind)) {
      copy?.drain();
      if (destination && kind === "message") linkWorkerNotes(destination, frame.message);
      if (copy && kind === "message" && frame.message.role === "user") {
        // A legacy queue can have recorded this line already. Its attachment,
        // timestamp and receipt belong in the native snapshot as well.
        const accepted = message(frame.message.id);
        if (accepted) Object.assign(frame.message, accepted);
      }
      const previous = kind === "message.patch" ? message(frame.message.id) : undefined;
      const saved: Row = kind === "message.deleted"
        ? { id: frame.message.id, at: frame.message.at, parentId: frame.message.parentId, role: "bot", kind: "text", summarized: true }
        : redactBotAuthored(previous ? { ...previous, ...frame.message } : frame.message);
      if (kind === "message" && saved.role === "bot" && saved.kind === "text" && !saved.pictures && destination?.pictures) {
        const pictures = destination.pictures(destination.threadId, saved);
        if (pictures) saved.pictures = pictures;
      }
      frame.message = saved;
      db.exec("BEGIN IMMEDIATE");
      try {
        // A patch to shared history doesn't put that row in the local session.
        if (!copy || kind === "message" || lookup.get(saved.id)) save.run(saved.id, JSON.stringify(saved));
        if (copy) put.run("pending", JSON.stringify({ key: randomUUID(), kind, message: saved }));
        if (frame.kind === "message" && !saved.from) {
          if (saved.role === "user") {
            if (!copy && read("partial") === null) put.run("partial", '""');
          } else if (saved.kind === "text" || saved.kind === "activity") put.run("partial", "null");
        }
        db.exec("COMMIT");
      } finally {
        if (db.isTransaction) db.exec("ROLLBACK");
      }
      copy?.drain(true);
    } else if (event?.type === "turn.started" && read("partial") === null) {
      put.run("partial", '""');
    } else if (event?.type === "content.delta" && event.delta && (!event.streamKind || event.streamKind === "assistant_text")) {
      put.run("partial", JSON.stringify(redactSecretsInText((read("partial") ?? "") + event.delta)));
    }
  }
  async function recoverShared(visible?: (row: Row) => boolean) {
    await copy!.repair();
    const partial = read("partial");
    const rows = await copy!.readPath(destination!.omit, undefined, partial === null && !destination!.omit ? visible : undefined);
    if (partial !== null) {
      const stopped: Row = { id: randomUUID(), parentId: rows.at(-1)?.id ?? null,
        role: "bot", kind: "text", stopped: true, text: redactSecretsInText(partial), at: Date.now() };
      record({ kind: "message", message: stopped });
      rows.push(stopped);
    }
    return rows;
  }
  function recover(copiedHistory?: () => Row[], visible?: (row: Row) => boolean) {
    if (copy) return recoverShared(visible);
    // Import the visible branch on first open. Old prompts are transcript
    // entries only. They do not belong to a live provider request here.
    if (copiedHistory && !read("imported") && !db.prepare("SELECT 1 FROM messages LIMIT 1").get()) {
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const row of copiedHistory()) {
          const item = transcriptRow(row);
          save.run(item.id, JSON.stringify(item));
        }
        put.run("imported", "true");
        db.exec("COMMIT");
      } finally {
        if (db.isTransaction) db.exec("ROLLBACK");
      }
    }
    const partial = read("partial");
    if (partial !== null) {
      const messages = rows();
      for (const row of messages) {
        if (row.card?.requestId && !serviceRequest(row.card) && !row.card.answered && !row.card.dismissed) {
          row.card.dismissed = true;
          save.run(row.id, JSON.stringify(row));
        }
      }
      record({ kind: "message", message: { id: randomUUID(), parentId: messages.at(-1)?.id ?? null,
        role: "bot", kind: "text", stopped: true, text: partial, at: Date.now() } });
    }
    return rows();
  }
  function local(row: Row) {
    const item = lookup.get(row.id);
    if (!item) return false;
    const prior: Row = JSON.parse(String(item.body));
    return prior.text === row.text && prior.role === row.role && prior.parentId === row.parentId;
  }
  function earlier(messages: Row[]) {
    // A long chat holds few rows of its own. Look up only those.
    const own = localIds(db);
    return own.size ? messages.filter(row => !own.has(row.id) || !local(row)) : messages;
  }
  function offBranch(rows: Row[]) {
    const own = localIds(db);
    for (let i = rows.length - 1; i >= 0 && own.size; i--) {
      const row = rows[i];
      if (own.delete(row.id) && row.kind === "text" && !local(row)) return true;
    }
    for (const id of own) {
      const row: Row = JSON.parse(String(lookup.get(id)!.body));
      if (row.kind === "text" && !row.summarized) return true;
    }
    return false;
  }
  const keep = (id: string, tag = "") => { put.run("file:" + id, JSON.stringify(tag)); };
  const known = (id: string) => read("file:" + id) !== null;
  return { record, recover, repair: async () => copy?.repair(), refresh: copy?.refresh, local, earlier, offBranch,
    older: copy?.older, versions: copy?.versions, paged: copy?.paged, readPath: copy?.readPath,
    message, react, selection: () => read("selection"),
    binding: () => read("binding"),
    preview: copy?.preview,
    bind(value: { name?: string; cwd: string; branch?: boolean }, edit?: { id: string; source: string }) {
      const saved = read("binding");
      const before = saved?.name !== value.name
        ? db.prepare("SELECT max(rowid) AS last FROM messages").get()?.last ?? undefined : saved?.before;
      const branch = value.branch || (saved?.branch ? true : undefined);
      // Keep the intent across onProject, which rebinds this same engine before dispatch.
      const rewind = edit ? { ...edit, previous: saved } : saved?.name === value.name ? saved?.rewind : undefined;
      put.run("binding", JSON.stringify({ ...value, before, branch, rewind }));
      // Restore the exact earlier cutoff and branch flag, which a normal rebind would change.
      return () => { put.run("binding", JSON.stringify(saved)); };
    },
    finishEdit(binding = read("binding")) {
      put.run("binding", JSON.stringify(binding && { ...binding, rewind: undefined }));
    },
    recoverNative(id: string) { put.run("native:" + id, '{"recovered":true}'); },
    recovered: (id: string) => read("native:" + id)?.recovered,
    meter: () => read("meter"), used: (account: string, model: ModelSelection) => put.run("meter", JSON.stringify({ account, model })),
    trackNative(id: string, files?: { id: string }[]) {
      if (!files && read("native:" + id)) return;
      put.run("native:" + id, JSON.stringify(files?.map(file => read("file:" + file.id) ?? "") ?? true));
    },
    isNative: (id: string) => Boolean(read("native:" + id)),
    // Only the command and message IDs survive a missed Stop receipt.
    stopped: {
      add(key: string) { put.run("stopped:" + key, "true"); },
      has: (key: string) => read("stopped:" + key) === true,
      delete(key: string) { db.prepare("DELETE FROM state WHERE key = ?").run("stopped:" + key); },
    },
    attached(id: string) {
      const saved = read("native:" + id);
      return Array.isArray(saved) ? saved.filter(Boolean).join("\n") : typeof saved === "string" ? saved : "";
    },
    uploads: { keep, known,
      tag: (id: string) => read("file:" + id),
      /** The engine gives each file of an accepted message a new id and keeps their order. */
      sent(messageId: string, files: { id: string }[]) {
        const tags = read("native:" + messageId);
        if (!Array.isArray(tags) || tags.length !== files.length) return;
        for (const [at, file] of files.entries()) if (!known(file.id)) keep(file.id, tags[at]);
      },
    },
    select: (choice: ModelSelection | null) => put.run("selection", JSON.stringify(choice)), close: () => { copy?.close(); db.close(); } };
}
