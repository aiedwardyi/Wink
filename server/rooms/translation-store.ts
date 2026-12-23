import type { DatabaseSync } from "node:sqlite";

/** One line's saved translation. `lang` is the key it was saved under; `shown` is null until this PC's owner saw or hid it. */
interface SavedTranslation { lang: string; text: string; shown: number | null }

const COLUMNS = `
  room_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  lang TEXT NOT NULL,
  text TEXT NOT NULL,
  at INTEGER NOT NULL,
  shown INTEGER,
  PRIMARY KEY (room_id, entry_id, lang)`;

/** `rooms` is the table whose rows own the translations, `id` its room column. */
export function createTranslationTables(db: DatabaseSync, rooms: "rooms" | "joined", id: "id" | "room_id"): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS translations (${COLUMNS});
    CREATE TABLE IF NOT EXISTS auto_translate (room_id TEXT PRIMARY KEY, since INTEGER NOT NULL);
    CREATE TRIGGER IF NOT EXISTS ${rooms === "rooms" ? "room" : "joined"}_translations_delete AFTER DELETE ON ${rooms}
    BEGIN DELETE FROM translations WHERE room_id = OLD.${id}; END;
    CREATE TRIGGER IF NOT EXISTS auto_translate_delete AFTER DELETE ON ${rooms}
    BEGIN DELETE FROM auto_translate WHERE room_id = OLD.${id}; END;
  `);
  if (!db.prepare("PRAGMA table_info(translations)").all().some((column) => column.name === "shown")) db.exec("ALTER TABLE translations ADD COLUMN shown INTEGER");
}

/** The same few reads and writes for a hosted room's file and a joined room's file. */
export function translationStore(db: () => DatabaseSync) {
  return {
    /** The one saved under `lang`, else one the owner has seen: someone joining, leaving or renamed changes the key, not the words. */
    saved(roomId: string, entryId: string, lang: string): SavedTranslation | undefined {
      const text = /:text:.*$/.exec(lang)?.[0] ?? "";
      // SAFETY: the columns read here are declared in COLUMNS above with these types.
      return db().prepare(`
        SELECT lang, text, shown FROM translations WHERE room_id = ? AND entry_id = ? AND (lang = ? OR (shown IS NOT NULL AND lang LIKE ?))
        ORDER BY lang = ? DESC, at DESC LIMIT 1
      `).get(roomId, entryId, lang, `${lang.slice(0, 2)}%${text}`, lang) as SavedTranslation | undefined;
    },
    save(roomId: string, entryId: string, lang: string, text: string, shown: boolean | null = null): void {
      db().prepare("INSERT OR REPLACE INTO translations (room_id, entry_id, lang, text, at, shown) VALUES (?, ?, ?, ?, ?, ?)")
        .run(roomId, entryId, lang, text, Date.now(), shown === null ? null : Number(shown));
    },
    show(roomId: string, entryId: string, lang: string, shown: boolean): void {
      db().prepare("UPDATE translations SET shown = ? WHERE room_id = ? AND entry_id = ? AND lang = ?").run(Number(shown), roomId, entryId, lang);
    },
    /** Lines after this time are translated by themselves; null when the switch is off. */
    autoSince(roomId: string): number | null {
      // SAFETY: `since` is declared INTEGER NOT NULL above.
      const row = db().prepare("SELECT since FROM auto_translate WHERE room_id = ?").get(roomId) as { since: number } | undefined;
      return row?.since ?? null;
    },
    setAuto(roomId: string, since: number | null): void {
      if (since === null) db().prepare("DELETE FROM auto_translate WHERE room_id = ?").run(roomId);
      else db().prepare("INSERT OR IGNORE INTO auto_translate (room_id, since) VALUES (?, ?)").run(roomId, since);
    },
  };
}
