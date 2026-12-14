import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

const scratch = resolve(import.meta.dirname, "../../../.omb-scratch");
const file = "receipts.sqlite";

function checkRoot(root) {
  if (typeof root !== "string" || !isAbsolute(root) || root.split(/[\\/]/).includes("..") ||
      (process.platform === "win32" && (!/^[a-z]:[\\/]/i.test(root) || root.slice(2).includes(":")))) {
    throw new Error("Expected an absolute local receipts directory");
  }
  root = resolve(root);
  if (!root.startsWith(scratch + sep) || realpathSync.native(root) !== root) {
    throw new Error("Expected an isolated receipts directory");
  }
  for (let path = root; path !== dirname(scratch); path = dirname(path)) {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Linked receipts directory");
  }
  const names = readdirSync(root);
  if (names.length && !names.includes(file)) throw new Error("Unexpected receipts directory contents");
  for (const name of names) {
    if (name !== file && name !== file + "-journal") throw new Error("Unexpected receipts directory contents");
    const stat = lstatSync(join(root, name), { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("Unsafe receipts file");
  }
  return join(root, file);
}

function identity(value, name) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0") || !value.isWellFormed()) {
    throw new TypeError("Invalid " + name);
  }
}

function payload({ text, engine, model, mode, effort }) {
  if (typeof text !== "string" || !text.trim()) throw new TypeError("Invalid text");
  if (engine !== "codex" && engine !== "acp") throw new TypeError("Invalid engine");
  if (mode !== "queue" && mode !== "steer") throw new TypeError("Invalid mode");
  identity(model, "model");
  if (effort !== undefined) identity(effort, "effort");
  return JSON.stringify({ text, engine, model, mode, effort });
}

export function createReceipts({ root }) {
  const path = checkRoot(root);
  const db = new DatabaseSync(path, { timeout: 5000 });
  let closed = false;
  try {
    db.exec("PRAGMA trusted_schema = OFF; PRAGMA synchronous = FULL;");
    const objects = db.prepare("SELECT type, name FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").all();
    if (objects.some(row => row.type !== "table" || row.name !== "receipts")) {
      throw new Error("Unexpected receipts database");
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS receipts (
        threadId TEXT NOT NULL,
        messageId TEXT NOT NULL,
        key TEXT NOT NULL UNIQUE,
        payload TEXT NOT NULL,
        runId TEXT,
        delivery TEXT,
        PRIMARY KEY (threadId, messageId),
        CHECK ((runId IS NULL) = (delivery IS NULL))
      ) STRICT
    `);
  } catch (error) {
    db.close();
    throw error;
  }

  function ready() {
    if (closed) throw new Error("Receipts closed");
    checkRoot(root);
  }

  // Acquire the writer lock before deciding who may dispatch.
  function update(threadId, messageId, change) {
    identity(threadId, "threadId");
    identity(messageId, "messageId");
    ready();
    db.exec("BEGIN IMMEDIATE");
    try {
      const row = db.prepare("SELECT * FROM receipts WHERE threadId = ? AND messageId = ?").get(threadId, messageId);
      const result = change(row);
      db.exec("COMMIT");
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  }

  function reserve(request) {
    const { threadId, messageId } = request;
    const data = payload(request);
    return update(threadId, messageId, row => {
      if (!row) {
        const key = randomUUID();
        db.prepare("INSERT INTO receipts (threadId, messageId, key, payload) VALUES (?, ?, ?, ?)")
          .run(threadId, messageId, key, data);
        return { key, state: "new" };
      }
      if (row.payload !== data) throw new Error("Conflicting messageId");
      const { key, runId, delivery } = row;
      if (runId === null) return { key, state: "uncertain" };
      return { key, state: "accepted", receipt: Object.freeze({ runId, delivery }) };
    });
  }

  function accept(threadId, messageId, key, { runId, delivery }) {
    identity(key, "key");
    identity(runId, "runId");
    if (!["started", "queued", "steered", "restarted"].includes(delivery)) throw new TypeError("Invalid delivery");
    return update(threadId, messageId, row => {
      if (!row || row.key !== key) throw new Error("Unmatched receipt");
      if (row.runId === null) {
        db.prepare("UPDATE receipts SET runId = ?, delivery = ? WHERE key = ?").run(runId, delivery, key);
      } else if (row.runId !== runId || row.delivery !== delivery) {
        throw new Error("Conflicting receipt");
      }
      return Object.freeze({ runId, delivery });
    });
  }

  function pending(threadId) {
    identity(threadId, "threadId");
    ready();
    const rows = db.prepare(`
      SELECT messageId, key, payload FROM receipts WHERE threadId = ? AND runId IS NULL ORDER BY rowid
    `).all(threadId);
    return rows.map(({ messageId, key, payload }) => ({ ...JSON.parse(payload), threadId, messageId, key }));
  }

  function close() {
    if (!closed) db.close();
    closed = true;
  }

  return { reserve, accept, pending, close };
}
