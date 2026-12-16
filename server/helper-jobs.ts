import type { DatabaseSync } from "node:sqlite";
import type { HelperStatus } from "../shared/helper-job.ts";
import { MAILBOX_RECEIPT_WINDOW_MS } from "./mailbox-receipts.ts";

/** Derived from the authenticated connection, never the request body. */
export interface RoomSeat {
  roomId: string;
  personId: string;
  botId?: string;
}

export interface JobAccess {
  member: (roomId: string, personId: string) => boolean;
  owns: (roomId: string, personId: string, botId: string) => boolean;
}

type Owner = RoomSeat & { botId: string };
export type HelperEvent = "start" | "pulse" | "exit" | "resume" | "failed" | "report";
type Job = HelperStatus & { personId: string; claimed: number };
const key = /^[a-zA-Z0-9_-]{1,128}$/;
const fields = "id, personId, botId, pc, state, at, predecessor AS afterId, claimed";

export function helperJobs(db: DatabaseSync, access: JobAccess, now = Date.now) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS helper_jobs (
      roomId TEXT NOT NULL, id TEXT NOT NULL, personId TEXT NOT NULL, botId TEXT NOT NULL,
      pc TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL, predecessor TEXT,
      claimed INTEGER NOT NULL DEFAULT 0, run TEXT UNIQUE, pane TEXT, attempt TEXT, PRIMARY KEY(roomId, id)
    );
    CREATE TABLE IF NOT EXISTS local_helper_reports (run TEXT PRIMARY KEY, state TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS helper_jobs_recent ON helper_jobs(roomId, at DESC);
    CREATE INDEX IF NOT EXISTS helper_jobs_active ON helper_jobs(roomId, at DESC) WHERE state IN ('queued','working');
  `);
  if (!db.prepare("PRAGMA table_info(helper_jobs)").all().some(column => column.name === "attempt")) {
    db.exec("ALTER TABLE helper_jobs ADD COLUMN attempt TEXT");
  }
  const find = db.prepare(`SELECT ${fields} FROM helper_jobs WHERE roomId=? AND id=?`);
  // A silent PC can return after its receipts age out. Keep its claim and accept a later pulse.
  const active = db.prepare(`SELECT ${fields} FROM helper_jobs WHERE roomId=? AND state IN ('queued','working')
    AND (claimed=0 OR at>=?) ORDER BY at DESC, id`);
  const recent = db.prepare(`SELECT ${fields} FROM helper_jobs WHERE roomId=? AND state IN ('done','failed') ORDER BY at DESC, id`);
  const insert = db.prepare(`INSERT INTO helper_jobs(roomId,id,personId,botId,pc,state,at,predecessor)
    VALUES(?,?,?,?,?,'queued',?,?) ON CONFLICT(roomId,id) DO UPDATE SET pc=excluded.pc
    WHERE personId=excluded.personId AND botId=excluded.botId AND predecessor IS excluded.predecessor
      AND state='queued' AND claimed=0 AND pane IS NULL`);
  const claim = db.prepare(`UPDATE helper_jobs SET claimed=1, run=?, attempt=? WHERE roomId=? AND id=? AND claimed=0
    AND state='queued' AND (predecessor IS NULL OR EXISTS (
      SELECT 1 FROM helper_jobs p WHERE p.roomId=helper_jobs.roomId AND p.id=helper_jobs.predecessor AND p.state='done'))`);
  const recover = db.prepare(`SELECT run FROM helper_jobs WHERE roomId=? AND id=? AND attempt=?
    AND claimed=1 AND state='queued' AND pane IS NULL`);
  const unclaim = db.prepare(`UPDATE helper_jobs SET claimed=0, run=NULL, attempt=NULL
    WHERE roomId=? AND id=? AND personId=? AND botId=? AND run=? AND claimed=1 AND state='queued' AND pane IS NULL`);
  const change = db.prepare(`UPDATE helper_jobs SET state=?, at=?
    WHERE roomId=? AND id=? AND claimed=1 AND state=?`);
  // A restart cannot confirm that an executor is still connected.
  const connected = new Map<string, number>();
  const handle = (room: string, id: string) => JSON.stringify([room, id]);
  const allowed = (seat: RoomSeat) => access.member(seat.roomId, seat.personId)
    && (seat.botId === undefined || access.owns(seat.roomId, seat.personId, seat.botId));
  function owned(seat: Owner, id: string) {
    if (!seat.botId || !allowed(seat)) return;
    const row = find.get(seat.roomId, id) as (Job & { afterId: string | null }) | undefined;
    if (row?.personId === seat.personId && row.botId === seat.botId) return row;
  }
  function reserve(seat: Owner, id: string, pc: string, after?: string) {
    // The PC is a display label. Only the room and job ID identify a reservation.
    if (!allowed(seat) || !seat.botId || !key.test(id) || pc.length > 80 || !pc.trim()) return false;
    if (after !== undefined && (after === id || !owned(seat, after))) return false;
    insert.run(seat.roomId, id, seat.personId, seat.botId, pc, now(), after ?? null);
    const row = owned(seat, id);
    return row?.pc === pc && row.afterId === (after ?? null);
  }
  function take(seat: Owner, id: string, run?: string, attempt?: string) {
    return !!owned(seat, id) && claim.run(run ?? null, attempt ?? null, seat.roomId, id).changes === 1;
  }
  function reserveRun(seat: Owner, id: string, pc: string, after?: string, attempt?: string) {
    if (!reserve(seat, id, pc, after)) return;
    const run = globalThis.crypto.randomUUID();
    if (take(seat, id, run, attempt)) return { run };
    const previous = attempt && recover.get(seat.roomId, id, attempt)?.run;
    if (previous && typeof previous === "string") return { run: previous };
    return { helpers: read(seat, id) };
  }
  function release(seat: Owner, id: string, run: string) {
    return allowed(seat) && unclaim.run(seat.roomId, id, seat.personId, seat.botId, run).changes === 1;
  }
  // Only the launch adapter calls these with the observed command's lifecycle.
  function started(seat: Owner, id: string) {
    if (!owned(seat, id) || !change.run("working", now(), seat.roomId, id, "queued").changes) return false;
    connected.set(handle(seat.roomId, id), now());
    return true;
  }
  function disconnected(seat: Owner, id: string) {
    if (owned(seat, id)) connected.delete(handle(seat.roomId, id));
  }
  function exited(seat: Owner, id: string, code: number) {
    if (!Number.isSafeInteger(code) || !owned(seat, id)) return false;
    const changed = change.run(code === 0 ? "done" : "failed", now(), seat.roomId, id, "working").changes;
    disconnected(seat, id);
    return changed === 1;
  }
  function read(seat: RoomSeat, lookup?: string): HelperStatus[] {
    if (!allowed(seat)) return [];
    const rows: HelperStatus[] = [];
    const owners = new Map<string, boolean>();
    function append(raw: unknown) {
      const { id, personId, botId, pc, state, at, afterId, claimed } = raw as Job & { afterId: string | null };
      const who = JSON.stringify([personId, botId]);
      if (!owners.has(who)) owners.set(who, access.member(seat.roomId, personId) && access.owns(seat.roomId, personId, botId));
      if (!owners.get(who)) return;
      const last = connected.get(handle(seat.roomId, id));
      const lost = (state === "working" && (last === undefined || now() - last >= 90_000)) || (state === "queued" && claimed === 1);
      rows.push({ id, botId, pc, state: lost ? "unreachable" : state, at, ...(afterId ? { after: afterId } : {}) });
    }
    if (lookup !== undefined) {
      const found = find.get(seat.roomId, lookup);
      if (found) append(found);
      return rows;
    }
    for (const row of active.iterate(seat.roomId, now() - MAILBOX_RECEIPT_WINDOW_MS)) append(row);
    const live = rows.length;
    for (const row of recent.iterate(seat.roomId)) {
      append(row);
      if (rows.length - live === 20) break;
    }
    return rows.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
  }
  // An interactive helper can report and stay open. Successors still require a confirmed exit.
  const record = db.prepare(`INSERT OR IGNORE INTO local_helper_reports(run,state,at)
    SELECT run,?,? FROM helper_jobs WHERE personId='host'
    AND botId=? AND pane=? AND state='working' AND run IS NOT NULL
    RETURNING (SELECT roomId FROM helper_jobs WHERE run=local_helper_reports.run) AS roomId`);
  const reports = db.prepare(`SELECT j.id, r.state, r.at FROM helper_jobs j JOIN local_helper_reports r ON j.run=r.run
    WHERE j.roomId=? AND j.state='working'`);
  function localReport(botId: string, pane: string, state: "done" | "failed") {
    const room = record.get(state, now(), botId, pane)?.roomId;
    return typeof room === "string" ? room : undefined;
  }
  function localView(roomId: string, rows: HelperStatus[]) {
    const byId = new Map(rows.map(row => [row.id, row]));
    for (const report of reports.iterate(roomId)) {
      const row = byId.get(String(report.id));
      if (row) {
        row.state = report.state === "done" ? "done" : "failed";
        row.at = Number(report.at);
      }
    }
    return rows;
  }
  const byRun = db.prepare("SELECT roomId, personId, botId, id, pane, state FROM helper_jobs WHERE run=?");
  const reported = db.prepare("SELECT state FROM local_helper_reports WHERE run=?");
  const report = db.prepare("INSERT OR IGNORE INTO local_helper_reports(run,state,at) VALUES(?,?,?)");
  const bind = db.prepare("UPDATE helper_jobs SET pane=? WHERE run=? AND pane IS NULL");
  const restart = db.prepare(`UPDATE helper_jobs SET pane=?, state=?, at=? WHERE run=? AND claimed=1
    AND state IN ('queued','working') AND (pane IS NULL OR pane=?)`);
  function receipt(botId: string, pane: string, run: string, event: HelperEvent, code?: number, origin?: RoomSeat, replacement?: string) {
    const row = byRun.get(run) as (Owner & { id: string; pane: string | null; state: string }) | undefined;
    if (origin ? row?.roomId !== origin.roomId || row.personId !== origin.personId : row?.personId !== "host") return;
    if (!row || row.botId !== botId || !pane || !allowed(row)) return;
    if (event === "resume" || event === "failed") {
      // A crash can lose the handoff reply after the registry has already taken the new pane.
      const current = event === "failed" && row.pane === replacement ? replacement : pane;
      const next = event === "resume" ? replacement : current;
      if (!next || (event === "resume" && next === pane) || (row.pane && row.pane !== current)) return;
      if (event === "failed" && (row.state === "failed" || row.state === "done")) return row.roomId;
      const state = event === "resume" ? "queued" : code === 0 || reported.get(run)?.state === "done" ? "done" : "failed";
      if (!restart.run(next, state, now(), run, current).changes) return;
      if (event === "resume") db.prepare("DELETE FROM local_helper_reports WHERE run=?").run(run);
      connected.delete(handle(row.roomId, row.id));
      return row.roomId;
    }
    if (row.pane && row.pane !== pane) return;
    if (!row.pane && (event !== "start" || !bind.run(pane, run).changes)) return;
    if (event === "report") {
      if (code !== 0 && code !== 1) return;
      if (row.state === "done" || row.state === "failed") return row.roomId;
      if (row.state !== "working") return;
      report.run(run, code === 0 ? "done" : "failed", now());
    } else if (event === "exit") {
      if (code === undefined || !Number.isSafeInteger(code)) return;
      if (row.state !== (code === 0 ? "done" : "failed") && !exited(row, row.id, code)) return;
    } else if (row.state === "working") {
      if (event === "pulse") {
        change.run("working", now(), row.roomId, row.id, "working");
        connected.set(handle(row.roomId, row.id), now());
      }
    } else if (event !== "start" || !started(row, row.id)) return;
    return row.roomId;
  }
  function expire() {
    const rooms = new Set<string>();
    for (const [key, at] of connected) {
      if (now() - at < 90_000) continue;
      connected.delete(key);
      rooms.add(JSON.parse(key)[0]);
    }
    return rooms;
  }
  return { reserve, reserveRun, take, release, localReport, localView, started, disconnected, exited, read, receipt, expire, active: () => connected.size };
}
