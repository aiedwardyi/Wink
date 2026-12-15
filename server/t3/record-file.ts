import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function chatFolder(root: string, threadId: string) {
  return join(root, "chats", createHash("sha256").update(threadId).digest("hex"));
}

// A pre-cutover chat or an interrupted handoff can exist before messages.db has its first row.
export function savedChatAt(root: string, threadId: string): number | null {
  if (process.platform === "darwin" && process.arch === "x64") return null;
  const file = join(chatFolder(root, threadId), "chat.sqlite");
  if (!existsSync(file)) return null;
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const last = db.prepare("SELECT body FROM messages ORDER BY rowid DESC LIMIT 1").get();
      if (last) return Number(JSON.parse(String(last.body)).at) || 0;
      return db.prepare("SELECT 1 FROM state WHERE key='partial' AND body != 'null'").get() ? 0 : null;
    } finally { db.close(); }
  } catch {
    // An unreadable chat is never evidence that it is safe to prune.
    return 0;
  }
}
