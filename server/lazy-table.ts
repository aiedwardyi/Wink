import type { DatabaseSync } from "node:sqlite";

/** A table made at its first write, so a drive with no room left still opens the file. */
export function makeTable(database: DatabaseSync, name: string, columns: string): DatabaseSync {
  database.exec(`CREATE TABLE IF NOT EXISTS ${name} (${columns})`);
  return database;
}

export function hasTable(database: DatabaseSync, name: string): boolean {
  return Boolean(database.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name));
}
