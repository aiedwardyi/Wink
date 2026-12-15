import { createHash } from "node:crypto";
import { withSystemChanges } from "../turn-context.ts";

const digest = text => createHash("sha256").update(text).digest("hex");
const override = "[Wink instructions update - your system prompt is current. It wins over every earlier update in this chat.]";

export function toldInstructions(db) {
  db.exec("CREATE TABLE IF NOT EXISTS told (conversation TEXT PRIMARY KEY, hash TEXT NOT NULL) STRICT");
  const read = db.prepare("SELECT hash FROM told WHERE conversation = ?");
  const record = db.prepare("INSERT OR REPLACE INTO told VALUES (?, ?)");
  const drop = db.prepare("DELETE FROM told WHERE conversation = ?");
  const held = new Map();
  const turns = new Map();

  function keep(id, entry) {
    held.delete(id);
    held.set(id, entry);
    if (held.size > 100) held.delete(held.keys().next().value);
  }

  function begin(id, base, started, replaces) {
    const prior = held.get(id);
    if (started) {
      drop.run(id);
      keep(id, { base, text: base, fresh: true });
    } else if (replaces) {
      const changed = prior ? prior.stale || prior.text !== base : read.get(id)?.hash !== digest(base);
      keep(id, { base, text: base, stale: changed, fresh: prior?.fresh ?? !read.get(id) });
    } else {
      // A resumed thread keeps its old instructions until the next compaction.
      keep(id, { ...prior, base });
    }
  }

  function next(id, now, chat, turnKey) {
    if (!id) return { text: now, fresh: false };
    // A new pickup can beat the previous turn's final event. Its changes aren't confirmed yet.
    const pending = turns.get(id);
    if (pending && turnKey && pending.turnKey !== turnKey) {
      turns.delete(id);
      drop.run(id);
      keep(id, { base: held.get(id)?.base });
    }
    const entry = held.get(id) ?? {};
    const prior = entry.text ?? (read.get(id)?.hash === digest(now) ? now : undefined);
    const fresh = entry.fresh ?? (prior === undefined);
    const changes = prior === undefined ? null : withSystemChanges("", prior, now, Infinity);
    let text = changes !== null && changes.length < now.length ? changes : now;
    if (entry.stale && text !== now) text = override + (text ? "\n" + text : "");
    // Steers share a turn. Roll all of them back to the original entry on failure.
    if (!turns.has(id)) turns.set(id, { chat, entry, turnKey });
    keep(id, { base: entry.base, text: now, fresh: false });
    return { text, fresh };
  }

  function ended(chat, ok, turnKey) {
    for (const [id, turn] of turns) {
      if (turn.chat !== chat || (turnKey && turn.turnKey && turnKey !== turn.turnKey)) continue;
      turns.delete(id);
      const current = held.get(id);
      if (!ok) keep(id, turn.entry);
      else if (current?.text !== undefined) record.run(id, digest(current.text));
    }
  }

  function moved(from, to) {
    if (!held.has(from) || from === to) return;
    keep(to, held.get(from));
    held.delete(from);
    if (turns.has(from)) {
      turns.set(to, turns.get(from));
      turns.delete(from);
    }
  }

  function compacted(id) {
    const base = held.get(id)?.base;
    turns.delete(id);
    drop.run(id);
    keep(id, { base, text: base, fresh: true });
  }
  return { begin, next, ended, moved, compacted, current: id => held.get(id) };
}
