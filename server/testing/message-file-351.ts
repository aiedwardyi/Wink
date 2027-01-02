import { DatabaseSync } from "node:sqlite";

import type { Message } from "../store.ts";

// messages.db exactly as 1.0.351 left it. Never add to it: what a later version wants on an old file, that version has to bring.
const SCHEMA = `
  CREATE TABLE messages (
      thread_id TEXT NOT NULL,
      id TEXT NOT NULL,
      at INTEGER NOT NULL,
      role TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT,
      json TEXT NOT NULL,
      PRIMARY KEY (thread_id, id)
    );
  CREATE INDEX messages_thread ON messages(thread_id);
  CREATE INDEX messages_thread_at ON messages(thread_id, at);
  CREATE INDEX messages_options ON messages(thread_id) WHERE kind = 'options';
  CREATE INDEX messages_secret ON messages(thread_id) WHERE kind = 'secret';
  CREATE INDEX messages_handed ON messages(thread_id) WHERE json_extract(json, '$.comm.read.state') = 'handed';
  CREATE INDEX messages_parent ON messages(thread_id, json_extract(json, '$.parentId'));
  CREATE INDEX messages_bot_text_at ON messages(at) WHERE role = 'bot' AND kind = 'text';
  CREATE INDEX messages_bot_engine ON messages(thread_id, json_extract(json, '$.from.botId'), json_extract(json, '$.engine')) WHERE role = 'bot' AND kind = 'text';
  CREATE INDEX messages_routine_run ON messages(thread_id, json_extract(json, '$.routineRun.runId')) WHERE kind = 'routine.run';
  CREATE INDEX messages_wait ON messages(thread_id) WHERE kind = 'note' AND json_extract(json, '$.workerPermission') = 'open';
  CREATE TABLE worker_steps(thread_id TEXT,position INT);
  CREATE UNIQUE INDEX worker_steps_position ON worker_steps(thread_id, position);
  CREATE TRIGGER worker_step_insert AFTER INSERT ON messages
      WHEN new.kind = 'launch' OR (new.kind = 'note' AND json_extract(new.json, '$.workerPermission') IS NOT NULL) OR
        (json_type(new.json, '$.parentId') IS NOT NULL AND json_extract(new.json, '$.parentId') IS NOT
          (SELECT id FROM messages WHERE thread_id = new.thread_id AND rowid < new.rowid ORDER BY rowid DESC LIMIT 1))
      BEGIN
        INSERT INTO worker_steps VALUES (new.thread_id, new.rowid) ON CONFLICT DO NOTHING;
      END;
  CREATE TRIGGER worker_step_update AFTER UPDATE ON messages
      WHEN new.kind = 'launch' OR (new.kind = 'note' AND json_extract(new.json, '$.workerPermission') IS NOT NULL)
        OR (old.json -> '$.parentId') IS NOT (new.json -> '$.parentId')
      BEGIN
        INSERT INTO worker_steps VALUES (new.thread_id, new.rowid) ON CONFLICT DO NOTHING;
      END;
  CREATE TRIGGER worker_turn_end_insert AFTER INSERT ON messages
      WHEN new.kind = 'note' AND json_extract(new.json, '$.queuedReport.turnEnded') = 1
      BEGIN
        INSERT INTO worker_steps VALUES (new.thread_id, new.rowid) ON CONFLICT DO NOTHING;
      END;
  CREATE TRIGGER worker_turn_end_update AFTER UPDATE ON messages
      WHEN new.kind = 'note' AND json_extract(new.json, '$.queuedReport.turnEnded') = 1
      BEGIN
        INSERT INTO worker_steps VALUES (new.thread_id, new.rowid) ON CONFLICT DO NOTHING;
      END;
  CREATE TRIGGER worker_step_delete AFTER DELETE ON messages BEGIN
      DELETE FROM worker_steps WHERE thread_id = old.thread_id AND position = old.rowid;
    END;
  CREATE TABLE thread_state (
      thread_id TEXT PRIMARY KEY,
      active_leaf_id TEXT
    );
  CREATE TABLE pending_sync_tasks (
      id INTEGER PRIMARY KEY, bot TEXT NOT NULL, thread TEXT NOT NULL, update_json TEXT NOT NULL
    );
  CREATE INDEX messages_worker_reports ON messages(thread_id) WHERE role = 'bot' AND kind = 'note' AND text GLOB '[[]pane *' AND (instr(text, 'DONE ') OR instr(text, 'FAIL ') OR instr(text, 'BLOCKED ')) AND json_extract(json, '$.workerSessionId') IS NOT NULL;
  CREATE INDEX messages_note ON messages(thread_id) WHERE kind = 'note';
  CREATE INDEX messages_note_at ON messages(at) WHERE kind = 'note' AND json_type(json, '$.mailbox.key') = 'text';
  CREATE INDEX messages_quick_ask ON messages(thread_id) WHERE role = 'user' AND kind = 'text' AND json_extract(json, '$.quick.state') = 'asked';
  CREATE INDEX messages_quick_answer ON messages(thread_id, json_extract(json, '$.quick.askId')) WHERE role = 'bot' AND kind = 'text' AND json_extract(json, '$.quick.askId') IS NOT NULL;
  CREATE INDEX messages_wake_reply ON messages(thread_id) WHERE kind = 'activity' AND text IS NOT NULL AND json_extract(json, '$.comm.peer') = 'reply' AND json_extract(json, '$.comm.wake') = 1;
`;

/** A message file of 1.0.351 with these chats, one linear branch each. */
export function writeMessageFile351(file: string, chats: Record<string, Array<Partial<Message> & Pick<Message, "id" | "role" | "kind">>>): void {
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec(SCHEMA);
    const insert = db.prepare("INSERT INTO messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, ?, ?, ?, ?)");
    db.exec("BEGIN");
    for (const [threadId, rows] of Object.entries(chats)) {
      let parentId: string | null = null;
      for (const [index, message] of rows.entries()) {
        const row: typeof message & { at: number } = { at: 1_000 + index, parentId, ...message };
        insert.run(threadId, row.id, row.at, row.role, row.kind, row.text ?? null, JSON.stringify(row));
        parentId = row.id;
      }
      db.prepare("INSERT INTO thread_state VALUES (?, ?)").run(threadId, parentId);
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}
