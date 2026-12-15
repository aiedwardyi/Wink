import { createHash, randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { scratch } from "../runtime/release.mjs";

function databasePath(root, parent) {
  if (typeof root !== "string" || resolve(root) !== root || dirname(root) !== parent ||
      realpathSync.native(root) !== root || !lstatSync(root).isDirectory()) {
    throw new Error("Expected a private draft workspace under .omb-scratch");
  }
  const file = join(root, "drafts.sqlite");
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    const stat = lstatSync(file + suffix, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("Linked draft file");
  }
  return file;
}

function id(value) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_.-]{1,128}$/.test(value)) throw new Error("Invalid draft ID");
  return value;
}

function owner({ sessionId, clientId, threadId }) {
  return [id(sessionId), id(clientId), id(threadId)];
}

export function createDrafts({ root, parent = scratch }) {
  const db = new DatabaseSync(databasePath(root, parent), { timeout: 3000 });
  try {
    db.exec(`
      PRAGMA synchronous = FULL;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS drafts (
        position INTEGER PRIMARY KEY,
        sessionId TEXT NOT NULL, clientId TEXT NOT NULL, threadId TEXT NOT NULL,
        sendId TEXT NOT NULL, runId TEXT NOT NULL, digest TEXT NOT NULL,
        body TEXT, recoveryId TEXT UNIQUE,
        UNIQUE (threadId, sendId), UNIQUE (threadId, runId)
      ) STRICT;
    `);
    const owned = "sessionId = ? AND clientId = ? AND threadId = ?";
    const matches = owned + " AND sendId = ? AND runId = ?";
    const insert = db.prepare(`
      INSERT INTO drafts (sessionId, clientId, threadId, sendId, runId, digest, body)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
    `);
    const replay = db.prepare(`SELECT 1 FROM drafts WHERE ${matches} AND digest = ?`);
    const delivered = db.prepare(`UPDATE drafts SET body = NULL, recoveryId = NULL WHERE ${matches}`);
    const confirm = db.prepare(`
      UPDATE drafts SET recoveryId = ?
      WHERE ${matches} AND body IS NOT NULL AND recoveryId IS NULL
    `);
    const ready = db.prepare(`
      SELECT recoveryId AS id, sendId, runId, body FROM drafts
      WHERE ${owned} AND recoveryId IS NOT NULL ORDER BY position
    `);
    const consume = db.prepare(`UPDATE drafts SET body = NULL, recoveryId = NULL WHERE ${owned} AND recoveryId = ?`);

    function write(change) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const value = change();
        db.exec("COMMIT");
        return value;
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
    }

    function register(scope, { sendId, runId, text, replyToId, delivery }) {
      const key = [...owner(scope), id(sendId), id(runId)];
      if (typeof text !== "string" || !text.trim() || !["queued", "delivered"].includes(delivery)) {
        throw new Error("Invalid queued draft");
      }
      const body = JSON.stringify(replyToId ? { text, replyToId: id(replyToId) } : text);
      const digest = createHash("sha256").update(body).digest("hex");
      write(() => {
        // Keep the identity after pickup or acknowledgment so late queue receipts cannot revive it.
        if (!insert.run(...key, digest, delivery === "queued" ? body : null).changes && !replay.get(...key, digest)) {
          throw new Error("Conflicting draft registration");
        }
        if (delivery === "delivered") delivered.run(...key);
      });
    }

    function confirmCancelled(scope, confirmedIds) {
      const key = owner(scope);
      if (!Array.isArray(confirmedIds)) throw new Error("Expected confirmed cancellations");
      write(() => {
        for (const pair of confirmedIds) {
          if (!pair || !Object.hasOwn(pair, "sendId") || !Object.hasOwn(pair, "runId") || Object.keys(pair).length !== 2) {
            throw new Error("Expected a confirmed send and run pair");
          }
          confirm.run(randomUUID(), ...key, id(pair.sendId), id(pair.runId));
        }
      });
    }

    function recover(scope) {
      return ready.all(...owner(scope)).map(({ id, sendId, runId, body }) => {
        const draft = JSON.parse(body);
        return { id, sendId, runId, ...(typeof draft === "string" ? { text: draft } : draft) };
      });
    }

    function acknowledge(scope, ids) {
      const key = owner(scope);
      if (!Array.isArray(ids)) throw new Error("Expected recovery IDs");
      return write(() => ids.filter(value => consume.run(...key, id(value)).changes));
    }

    function close() {
      if (db.isOpen) db.close();
    }

    return { register, confirmCancelled, recover, acknowledge, close };
  } catch (error) {
    db.close();
    throw error;
  }
}
