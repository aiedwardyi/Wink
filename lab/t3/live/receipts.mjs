import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { scratch } from "../runtime/release.mjs";
const file = "receipts.sqlite";

function checkRoot(root, dataDir) {
  if (typeof root !== "string" || !isAbsolute(root) || root.split(/[\\/]/).includes("..") ||
      (process.platform === "win32" && (!/^[a-z]:[\\/]/i.test(root) || root.slice(2).includes(":")))) {
    throw new Error("Expected an absolute local receipts directory");
  }
  root = resolve(root);
  if (!root.startsWith(dataDir + sep) || realpathSync.native(root) !== root) {
    throw new Error("Expected an isolated receipts directory");
  }
  for (let path = root; path !== dirname(dataDir); path = dirname(path)) {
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

function payload({ internal, text, engine, model, mode, effort }, select) {
  if (typeof text !== "string" || !text.trim()) throw new TypeError("Invalid text");
  identity(engine, "engine");
  if (select !== undefined) {
    const choice = select({ instanceId: engine, model, effort });
    if (choice?.instanceId !== engine || choice.model !== model) throw new TypeError("Invalid receipt selection");
  } else if (engine !== "codex" && engine !== "acp") throw new TypeError("Invalid engine");
  if (mode !== "queue" && mode !== "steer") throw new TypeError("Invalid mode");
  identity(model, "model");
  if (effort !== undefined) identity(effort, "effort");
  // Only typed drafts need recoverable text. Service prompts need equality on replay.
  const body = internal ? { privateHash: createHash("sha256").update(JSON.stringify(text)).digest("hex") } : { text };
  return JSON.stringify({ ...body, engine, model, mode, effort });
}

export function createReceipts({ root, select, dataDir = scratch }) {
  const path = checkRoot(root, dataDir);
  const db = new DatabaseSync(path, { timeout: 5000 });
  let closed = false;
  try {
    db.exec("PRAGMA trusted_schema = OFF; PRAGMA synchronous = FULL; BEGIN IMMEDIATE");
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
        binding TEXT,
        PRIMARY KEY (threadId, messageId),
        CHECK ((runId IS NULL) = (delivery IS NULL))
      ) STRICT
    `);
    if (!db.prepare("PRAGMA table_info(receipts)").all().some(row => row.name === "binding")) {
      db.exec("ALTER TABLE receipts ADD COLUMN binding TEXT");
    }
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    db.close();
    throw error;
  }

  function ready() {
    if (closed) throw new Error("Receipts closed");
    checkRoot(root, dataDir);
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
    const data = payload(request, select);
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

  function accept(threadId, messageId, key, { runId, delivery }, scope) {
    identity(key, "key");
    identity(runId, "runId");
    if (!["started", "queued", "steered", "restarted"].includes(delivery)) throw new TypeError("Invalid delivery");
    let binding = null;
    if (scope) {
      const { projectId, t3ThreadId, t3MessageId } = scope;
      if (scope.threadId !== threadId) throw new Error("Unmatched receipt scope");
      for (const value of [projectId, t3ThreadId, t3MessageId]) identity(value, "receipt scope");
      binding = JSON.stringify({ projectId, t3ThreadId, t3MessageId });
    }
    return update(threadId, messageId, row => {
      if (!row || row.key !== key) throw new Error("Unmatched receipt");
      if (row.runId === null) {
        db.prepare("UPDATE receipts SET runId = ?, delivery = ?, binding = ? WHERE key = ?")
          .run(runId, delivery, binding, key);
      } else if (row.runId !== runId || row.delivery !== delivery || (binding && row.binding !== binding)) {
        throw new Error("Conflicting receipt");
      }
      return Object.freeze({ runId, delivery });
    });
  }

  // Only for a message the engine refused. An unknown delivery keeps its reservation for good.
  function release(threadId, messageId, key) {
    identity(key, "key");
    update(threadId, messageId, () => {
      db.prepare("DELETE FROM receipts WHERE threadId = ? AND messageId = ? AND key = ? AND runId IS NULL")
        .run(threadId, messageId, key);
    });
  }

  function hasBinding(threadId) {
    identity(threadId, "threadId");
    ready();
    return !!db.prepare("SELECT 1 FROM receipts WHERE threadId = ? AND binding IS NOT NULL LIMIT 1").get(threadId);
  }

  function accepted({ threadId, projectId, t3ThreadId }) {
    identity(threadId, "threadId");
    ready();
    const rows = db.prepare(`SELECT runId, delivery, messageId, binding FROM receipts
      WHERE threadId = ? AND runId IS NOT NULL ORDER BY rowid`).all(threadId);
    const latest = new Map();
    for (const { runId, delivery, messageId, binding } of rows) {
      if (binding === null) {
        latest.delete(runId);
        continue;
      }
      const saved = JSON.parse(binding);
      if (saved.projectId !== projectId || saved.t3ThreadId !== t3ThreadId) throw new Error("Unmatched receipt scope");
      identity(saved.t3MessageId, "native message");
      latest.set(runId, { runId, delivery, winkId: messageId, messageId: saved.t3MessageId, threadId: t3ThreadId });
    }
    return latest;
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

  function editReceipt(threadId, messageId) {
    ready();
    const row = db.prepare("SELECT payload, binding FROM receipts WHERE threadId = ? AND messageId = ?").get(threadId, messageId);
    return row && { text: JSON.parse(row.payload).text, native: JSON.parse(row.binding)?.t3MessageId };
  }
  return { reserve, accept, release, accepted, hasBinding, pending, editReceipt, close };
}
