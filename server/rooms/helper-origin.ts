import { createHash } from "node:crypto";
import { roomsDatabase } from "./db.ts";

function db() {
  const db = roomsDatabase();
  db.exec("CREATE TABLE IF NOT EXISTS helper_origins(run TEXT PRIMARY KEY, bot TEXT NOT NULL, thread TEXT NOT NULL)");
  return db;
}

export function rememberHelperOrigin(run: string, bot: string, thread: string) {
  db().prepare("INSERT INTO helper_origins(run,bot,thread) VALUES(?,?,?)").run(run, bot, thread);
}

export function helperOrigin(run: string, bot: string, pane: string) {
  const thread = db().prepare("SELECT thread FROM helper_origins WHERE run=? AND bot=?").get(run, bot)?.thread;
  if (typeof thread === "string") return { thread, pane: createHash("sha256").update(run).update(pane).digest("hex") };
}
