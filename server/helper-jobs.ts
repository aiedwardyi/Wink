import type { DatabaseSync } from "node:sqlite";
import type { HelperActivity, HelperStatus } from "../shared/helper-job.ts";
import { steadyNow } from "../shared/steady-time.ts";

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
type Job = HelperStatus & { personId: string; claimed: number };
const key = /^[a-zA-Z0-9_-]{1,128}$/;
const fields = "id, personId, botId, pc, state, at, predecessor AS afterId, claimed, pane, nick";

export function helperJobs(db: DatabaseSync, access: JobAccess, now = steadyNow, onExit?: (bot: string, pane: string, activity: HelperActivity) => void) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS helper_jobs (
      roomId TEXT NOT NULL, id TEXT NOT NULL, personId TEXT NOT NULL, botId TEXT NOT NULL,
      pc TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL, predecessor TEXT,
      claimed INTEGER NOT NULL DEFAULT 0, run TEXT UNIQUE, pane TEXT, PRIMARY KEY(roomId, id)
    );
    CREATE INDEX IF NOT EXISTS helper_jobs_recent ON helper_jobs(roomId, at DESC);
    CREATE INDEX IF NOT EXISTS helper_jobs_active ON helper_jobs(roomId, at DESC) WHERE state IN ('queued','working');
  `);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('helper_jobs') WHERE name='nick'").get()) db.exec("ALTER TABLE helper_jobs ADD COLUMN nick TEXT");
  const find = db.prepare(`SELECT ${fields} FROM helper_jobs WHERE roomId=? AND id=?`);
  const active = db.prepare(`SELECT ${fields} FROM helper_jobs WHERE roomId=? AND state IN ('queued','working') ORDER BY at DESC, id`);
  const recent = db.prepare(`SELECT ${fields} FROM helper_jobs WHERE roomId=? AND (state IN ('done','failed') OR (state='cancelled' AND at >= ?)) ORDER BY at DESC, id`);
  const stopPane = db.prepare("UPDATE helper_jobs SET state='cancelled', at=? WHERE roomId=? AND botId=? AND pane=? AND state IN ('queued','working') RETURNING id");
  const insert = db.prepare(`INSERT INTO helper_jobs(roomId,id,personId,botId,pc,state,at,predecessor,nick)
    VALUES(?,?,?,?,?,'queued',?,?,?) ON CONFLICT(roomId,id) DO NOTHING`);
  const claim = db.prepare(`UPDATE helper_jobs SET claimed=1, run=? WHERE roomId=? AND id=? AND claimed=0
    AND state='queued' AND (predecessor IS NULL OR EXISTS (
      SELECT 1 FROM helper_jobs p WHERE p.roomId=helper_jobs.roomId AND p.id=helper_jobs.predecessor AND p.state='done'))`);
  const unclaim = db.prepare(`UPDATE helper_jobs SET claimed=0, run=NULL
    WHERE roomId=? AND id=? AND personId=? AND botId=? AND run=? AND claimed=1 AND state='queued' AND pane IS NULL`);
  const change = db.prepare(`UPDATE helper_jobs SET state=?, at=?
    WHERE roomId=? AND id=? AND claimed=1 AND state=?`);
  // A job silent for an hour leaves the room. One waiting on a live job counts from that job's last contact.
  const stale = db.prepare(`UPDATE helper_jobs SET state='cancelled'
    WHERE roomId=? AND state IN ('queued','working') AND at < ? AND NOT EXISTS (
      SELECT 1 FROM helper_jobs p WHERE p.roomId=helper_jobs.roomId AND p.id=helper_jobs.predecessor
        AND (p.state IN ('queued','working') OR p.at >= ?))`);
  const prune = db.prepare("DELETE FROM helper_jobs WHERE roomId=? AND state='cancelled' AND at < ?");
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
  function reserve(seat: Owner, id: string, pc: string, after?: string, nick?: string) {
    // The PC is a display label. Only the room and job ID identify a reservation.
    if (!allowed(seat) || !seat.botId || !key.test(id) || pc.length > 80 || !pc.trim()) return false;
    if (after !== undefined && (after === id || !owned(seat, after))) return false;
    insert.run(seat.roomId, id, seat.personId, seat.botId, pc, now(), after ?? null, nick ?? null);
    const row = owned(seat, id);
    return row?.pc === pc && row.afterId === (after ?? null);
  }
  function take(seat: Owner, id: string, run?: string) {
    return !!owned(seat, id) && claim.run(run ?? null, seat.roomId, id).changes === 1;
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
  function read(seat: RoomSeat, lookup?: string, local = false): HelperStatus[] {
    if (!allowed(seat)) return [];
    const quiet = now() - 3_600_000;
    while (stale.run(seat.roomId, quiet, quiet).changes);
    prune.run(seat.roomId, now() - 30 * 86_400_000);
    const rows: HelperStatus[] = [];
    const owners = new Map<string, boolean>();
    function append(raw: unknown) {
      const { id, personId, botId, pc, state, at, afterId, claimed, nick, pane } = raw as Job & { afterId: string | null; pane: string | null };
      const who = JSON.stringify([personId, botId]);
      if (!owners.has(who)) owners.set(who, access.member(seat.roomId, personId) && access.owns(seat.roomId, personId, botId));
      if (!owners.get(who)) return;
      const last = connected.get(handle(seat.roomId, id));
      const lost = (state === "working" && (last === undefined || now() - last >= 90_000)) || (state === "queued" && claimed === 1);
      rows.push({ id, botId, pc, ...(nick && { nick }), ...(local && personId === "host" && pane && { sessionId: pane }), state: lost ? "unreachable" : state, at, ...(afterId ? { after: afterId } : {}) });
    }
    if (lookup !== undefined) {
      const found = find.get(seat.roomId, lookup);
      if (found) append(found);
      return rows;
    }
    for (const row of active.iterate(seat.roomId)) append(row);
    const live = rows.length;
    for (const row of recent.iterate(seat.roomId, quiet)) {
      append(row);
      if (rows.length - live === 20) break;
    }
    return rows.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
  }
  const byRun = db.prepare("SELECT roomId, personId, botId, id, pane, state FROM helper_jobs WHERE run=?");
  const bind = db.prepare("UPDATE helper_jobs SET pane=? WHERE run=? AND pane IS NULL");
  function receipt(botId: string, pane: string, run: string, event: "start" | "pulse" | "exit", code?: number, origin?: RoomSeat) {
    const row = byRun.get(run) as (Owner & { id: string; pane: string | null; state: string }) | undefined;
    if (origin ? row?.roomId !== origin.roomId || row.personId !== origin.personId : row?.personId !== "host") return;
    if (!row || row.state === "cancelled" || row.botId !== botId || !pane || (row.pane && row.pane !== pane) || !allowed(row)) return;
    if (!row.pane && (event !== "start" || !bind.run(pane, run).changes)) return;
    if (event === "exit") {
      if (code === undefined || !Number.isSafeInteger(code)) return;
      const state = code === 0 ? "done" : "failed";
      if (row.state !== state) {
        if (!exited(row, row.id, code)) return;
        if (!origin) onExit?.(botId, pane, { state, at: now() });
      }
    } else if (row.state === "working") {
      // A runner whose start reply was lost keeps sending start, so a repeat counts as a pulse.
      if (event === "pulse" || event === "start") {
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
  function cancel(roomId: string, botId: string, pane: string) {
    const rows = stopPane.all(now(), roomId, botId, pane) as Array<{ id: string }>;
    for (const { id } of rows) connected.delete(handle(roomId, id));
    return rows.length > 0;
  }
  return { reserve, take, release, started, disconnected, exited, read, receipt, expire, cancel, active: () => connected.size };
}

/** Ends active helper_jobs rows for stopped panes in a hosted room. */
export function cancelHelperPanes(db: DatabaseSync, roomId: string, panes: ReadonlyArray<{ bot: string; pane: string }>, at = steadyNow()) {
  if (!panes.length || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='helper_jobs'").get()) return false;
  const stop = db.prepare("UPDATE helper_jobs SET state='cancelled', at=? WHERE roomId=? AND botId=? AND pane=? AND state IN ('queued','working')");
  let changed = false;
  for (const { bot, pane } of panes) if (stop.run(at, roomId, bot, pane).changes) changed = true;
  return changed;
}
