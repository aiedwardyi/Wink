import { createHash } from "node:crypto";
import { roomsDatabase } from "./db.ts";

function db() {
  const db = roomsDatabase();
  db.exec("CREATE TABLE IF NOT EXISTS helper_origins(run TEXT PRIMARY KEY, bot TEXT NOT NULL, thread TEXT NOT NULL)");
  return db;
}

export function rememberHelperOrigin(run: string, bot: string, thread: string) {
  const store = db();
  const inserted = store.prepare("INSERT INTO helper_origins(run,bot,thread) VALUES(?,?,?) ON CONFLICT(run) DO NOTHING").run(run, bot, thread);
  if (!inserted.changes && !store.prepare("SELECT 1 FROM helper_origins WHERE run=? AND bot=? AND thread=?").get(run, bot, thread)) {
    throw new Error("Conflicting helper origin");
  }
}

export function helperOrigin(run: string, bot: string, pane: string) {
  const thread = db().prepare("SELECT thread FROM helper_origins WHERE run=? AND bot=?").get(run, bot)?.thread;
  if (typeof thread === "string") return { thread, pane: createHash("sha256").update(run).update(pane).digest("hex") };
}
