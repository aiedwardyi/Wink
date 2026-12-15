import { lstatSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { recoverProjection } from "./resume-stream.mjs";

import { scratch } from "../runtime/release.mjs";
const registries = new WeakMap();
const schema = `CREATE TABLE threads (
  threadId TEXT PRIMARY KEY,
  projectId TEXT NOT NULL,
  t3ThreadId TEXT NOT NULL UNIQUE,
  createdAt TEXT,
  sequence INTEGER NOT NULL DEFAULT -1,
  CHECK ((createdAt IS NULL AND sequence = -1) OR (createdAt IS NOT NULL AND sequence >= 0))
) STRICT`;

function openRegistry(root, dataDir) {
  if (typeof root !== "string" || !root.startsWith(dataDir + sep) || resolve(root) !== root ||
      realpathSync.native(root) !== root || !lstatSync(root).isDirectory()) {
    throw new Error("Expected an isolated T3 workspace");
  }
  const path = join(root, "resume.sqlite");
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (file && (!file.isFile() || file.nlink !== 1 || !file.size)) throw new Error("Invalid resume database");
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    const sidecar = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (sidecar && (!sidecar.isFile() || sidecar.nlink !== 1)) throw new Error("Invalid resume journal");
  }
  const db = new DatabaseSync(path, { timeout: 3000 });
  try {
    db.exec("PRAGMA trusted_schema = OFF");
    if (!file) db.exec(schema);
    const tables = db.prepare("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL").all();
    if (tables.length !== 1 || tables[0].sql !== schema) throw new Error("Unexpected resume schema");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function id(value) {
  if (typeof value !== "string" || !value || value.trim() !== value || !value.isWellFormed() ||
      /[\x00-\x1f\x7f]/.test(value)) throw new TypeError("Invalid resume ID");
  return value;
}

export function createResume({ root, dataDir = scratch }) {
  const db = openRegistry(root, dataDir);
  const tracks = new Map();
  const get = db.prepare("SELECT * FROM threads WHERE threadId = ?");
  const insert = db.prepare(`INSERT INTO threads (threadId, projectId, t3ThreadId)
    VALUES (?, ?, ?) ON CONFLICT DO NOTHING`);
  const advance = db.prepare(`UPDATE threads SET createdAt = ?, sequence = ?
    WHERE threadId = ? AND projectId = ? AND t3ThreadId = ?
    AND (createdAt IS NULL OR createdAt = ?) AND sequence <= ?`);

  function lookup(threadId) {
    const row = get.get(id(threadId));
    if (!row) return;
    return Object.freeze({ threadId, projectId: id(row.projectId), t3ThreadId: id(row.t3ThreadId) });
  }

  function bind({ threadId, projectId, t3ThreadId }) {
    insert.run(id(threadId), id(projectId), id(t3ThreadId));
    const saved = lookup(threadId);
    if (saved?.projectId !== projectId || saved.t3ThreadId !== t3ThreadId) {
      throw new Error("Conflicting T3 thread mapping");
    }
    return saved;
  }

  function checkpoint({ threadId, projectId, t3ThreadId }, createdAt, sequence) {
    const result = advance.run(createdAt, sequence, threadId, projectId, t3ThreadId, createdAt, sequence);
    if (result.changes !== 1) throw new Error("Stale T3 thread history");
  }

  function close() {
    if (!db.isOpen) return;
    registries.delete(registry);
    tracks.clear();
    db.close();
  }

  const registry = Object.freeze({ bind, lookup, close });
  registries.set(registry, { get, tracks, checkpoint });
  return registry;
}

export async function resumeThread({ threadId, projectId, registry, streams, onChange, validate }) {
  const state = registries.get(registry);
  if (!state || typeof onChange !== "function" || typeof validate !== "function") {
    throw new TypeError("Invalid resume context");
  }
  const mapping = registry.lookup(threadId);
  if (!mapping || mapping.projectId !== id(projectId)) throw new Error("Missing or mismatched T3 mapping");
  const { tracks, get, checkpoint } = state;
  const previous = tracks.get(threadId);
  if (previous?.active) throw new Error("T3 thread already watched");
  const track = { active: true };
  tracks.set(threadId, track);
  try {
    const detail = await validate(mapping);
    const history = get.get(threadId);
    const { createdAt, latestRunId } = detail ?? {};
    if (detail?.threadId !== mapping.t3ThreadId || detail.projectId !== projectId ||
        typeof createdAt !== "string" || !Number.isFinite(Date.parse(createdAt)) ||
        (history.createdAt !== null && createdAt !== history.createdAt)) {
      throw new Error("Historical T3 thread mismatch");
    }
    if (latestRunId !== null) id(latestRunId);
    const target = { threadId: mapping.t3ThreadId, projectId, createdAt, latestRunId, runtimeMode: detail.runtimeMode, modeChange: detail.modeChange };
    const recovery = recoverProjection(target, history.sequence, previous, sequence => {
      if (tracks.get(threadId) !== track || !track.active) throw new Error("Inactive T3 watch");
      checkpoint(mapping, createdAt, sequence);
      track.sequence = sequence;
    });
    recovery.disconnected = () => { track.active = false; };
    const result = Object.freeze({ ...mapping, projection: recovery.projection });
    const projection = await streams.watch(mapping.t3ThreadId, () => {
      if (track.active && track.sequence !== undefined) onChange(result);
    }, recovery);
    if (!track.active || track.sequence === undefined || projection !== result.projection) {
      throw new Error("Incomplete T3 recovery");
    }
    track.projection = projection;
    return result;
  } catch (error) {
    if (tracks.get(threadId) === track) tracks.delete(threadId);
    throw error;
  }
}
