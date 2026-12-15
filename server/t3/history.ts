import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { toggledReactions } from "../../shared/reactions.ts";

type Row = { id: string; role: string; kind: string; text?: string; stopped?: boolean; parentId?: string | null; from?: object;
  replyToId?: string; reactions?: { emoji: string; by: string }[];
  at: number; card?: { requestId?: string; dismissed?: boolean; answered?: string } };
type Frame = { kind: string; message?: Row; event?: { type: string; delta?: string } };

export function history(root: string) {
  const db = new DatabaseSync(join(root, "chat.sqlite"));
  db.exec(`
    CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS state(key TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;
  `);
  const get = db.prepare("SELECT body FROM state WHERE key = ?");
  const put = db.prepare("INSERT INTO state VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET body = excluded.body");
  const save = db.prepare("INSERT INTO messages VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body");
  const lookup = db.prepare("SELECT body FROM messages WHERE id = ?");
  function message(id: string): Row | undefined {
    const row = lookup.get(id);
    return row && JSON.parse(String(row.body));
  }
  function react(row: Row, emoji: string, by: string) {
    const reactions = toggledReactions(row.reactions, emoji, by);
    record({ kind: "message.patch", message: { ...row, reactions } });
    row.reactions = reactions;
  }
  const read = (key: string) => JSON.parse(String(get.get(key)?.body ?? "null"));
  function rows(): Row[] {
    return db.prepare("SELECT body FROM messages ORDER BY rowid").all().map(row => JSON.parse(String(row.body)));
  }
  function record(frame: Frame) {
    const { event, message } = frame;
    if (message && (frame.kind === "message" || frame.kind === "message.patch")) {
      db.exec("BEGIN IMMEDIATE");
      try {
        save.run(message.id, JSON.stringify(message));
        if (frame.kind === "message" && !message.from) {
          if (message.role === "user") {
            if (read("partial") === null) put.run("partial", '""');
          } else if (message.kind === "text" || message.kind === "activity") put.run("partial", "null");
        }
        db.exec("COMMIT");
      } finally {
        if (db.isTransaction) db.exec("ROLLBACK");
      }
    } else if (event?.type === "content.delta" && event.delta) {
      put.run("partial", JSON.stringify((read("partial") ?? "") + event.delta));
    }
  }
  function recover(copiedHistory?: () => Row[]) {
    // Import the visible branch on first open. Old prompts are transcript
    // entries only. They do not belong to a live provider request here.
    if (copiedHistory && !read("imported") && !db.prepare("SELECT 1 FROM messages LIMIT 1").get()) {
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const row of copiedHistory()) {
          const item = row.card?.requestId && !row.card.answered
            ? { ...row, card: { ...row.card, dismissed: true } } : row;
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
        if (row.card?.requestId && !row.card.answered && !row.card.dismissed) {
          row.card.dismissed = true;
          save.run(row.id, JSON.stringify(row));
        }
      }
      record({ kind: "message", message: { id: randomUUID(), parentId: messages.at(-1)?.id ?? null,
        role: "bot", kind: "text", stopped: true, text: partial, at: Date.now() } });
    }
    return rows();
  }
  return { record, recover, message, react, selection: () => read("selection"),
    select: (choice: object) => put.run("selection", JSON.stringify(choice)), close: () => db.close() };
}
