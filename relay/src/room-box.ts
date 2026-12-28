import { createHash } from "node:crypto";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { labelForPublicKey } from "../../shared/relay-protocol.ts";
import { BOX_BYTES, validRoster, verifyBox, type BoxRequest, type BoxRoster, type BoxView } from "../../shared/room-box.ts";

const KEEP_MS = 30 * 86_400_000;
const raw = (key: string) => Buffer.from(key, "base64url");
const label = (pk: string) => labelForPublicKey(raw(pk));
const ok = { status: 200, body: {} };
const denied = { status: 403, body: {} };
const missing = { status: 404, body: {} };
const conflict = { status: 409, body: {} };
const full = { status: 507, body: {} };

type Result = { status: number; body: unknown; changed?: boolean };
type Room = { room: number; home: string; head: number; version: number };

export class RoomBoxStore {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly online: (label: string) => boolean;
  private readonly watches = new Map<string, Map<ServerResponse, string>>();

  constructor(dir: string, now: () => number, online: (label: string) => boolean) {
    this.now = now;
    this.online = online;
    this.db = new DatabaseSync(dir === ":memory:" ? dir : join(dir, "room-box.sqlite"));
    this.db.exec(`
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS rooms (
        room INTEGER PRIMARY KEY, box TEXT UNIQUE, home TEXT, head INTEGER, version INTEGER
      );
      CREATE TABLE IF NOT EXISTS taken (room INTEGER PRIMARY KEY, through INTEGER);
      CREATE TABLE IF NOT EXISTS rosters (
        room INTEGER, version INTEGER, request TEXT, PRIMARY KEY (room, version)
      );
      CREATE TABLE IF NOT EXISTS members (
        room INTEGER, pk TEXT, owner INTEGER, version INTEGER, through INTEGER, PRIMARY KEY (room, pk)
      );
      CREATE TABLE IF NOT EXISTS posts (
        room INTEGER, id BLOB, digest BLOB, seq INTEGER, at INTEGER, request TEXT, PRIMARY KEY (room, id)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS posts_live ON posts(room, seq) WHERE request IS NOT NULL;
      CREATE INDEX IF NOT EXISTS posts_expiry ON posts(at) WHERE at IS NOT NULL;
      CREATE TABLE IF NOT EXISTS claims (
        room INTEGER, token BLOB, replied INTEGER, at INTEGER, request TEXT, PRIMARY KEY (room, token)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS claims_live ON claims(room) WHERE request IS NOT NULL;
      CREATE INDEX IF NOT EXISTS claims_expiry ON claims(at) WHERE at IS NOT NULL;
    `);
    this.prune();
  }

  prune(now = this.now()): void {
    // Keep only the receipt so replay cannot revive a deleted line or win a claim again.
    this.db.prepare("UPDATE posts SET at = NULL, request = NULL WHERE at <= ?").run(now - KEEP_MS);
    this.db.prepare("UPDATE claims SET at = NULL, request = NULL WHERE at <= ?").run(now - KEEP_MS);
  }

  close(): void {
    for (const readers of this.watches.values()) for (const res of readers.keys()) res.end();
    this.watches.clear();
    this.db.close();
  }

  watch({ box, pk }: BoxRequest, res: ServerResponse): void {
    if (res.destroyed) return;
    const readers = this.watches.get(box) ?? new Map<ServerResponse, string>();
    this.watches.set(box, readers);
    readers.set(res, pk);
    res.once("close", () => {
      readers.delete(res);
      if (!readers.size) this.watches.delete(box);
    });
    res.setTimeout(0);
    res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" });
    res.write("1\n");
  }

  revoke(revoked: string): void {
    for (const readers of this.watches.values()) {
      for (const [res, pk] of readers) if (label(pk) === revoked) res.end();
    }
  }

  private notify({ box, action }: BoxRequest): void {
    const readers = this.watches.get(box);
    if (!readers) return;
    const members = action.kind === "roster" && new Set(action.devices.map((d) => d.pk));
    for (const [res, pk] of readers) {
      if (res.writableEnded || res.destroyed) continue;
      if (members && !members.has(pk)) res.end();
      else if (!res.write("1\n")) res.destroy();
    }
  }

  apply(request: BoxRequest): { status: number; body: unknown } {
    if (!verifyBox(request)) return denied;
    let result: Result;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      const now = this.now();
      this.prune(now);
      result = this.handle(request, now);
      this.db.exec("COMMIT");
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      if ((error as { errcode?: number }).errcode === 13) return full;
      throw error;
    }
    if (result.changed) this.notify(request);
    return { status: result.status, body: result.body };
  }

  private fits(room: number, text: string): boolean {
    const row = this.db.prepare(`
      SELECT (SELECT total(octet_length(request)) FROM rosters WHERE room = ?)
           + (SELECT total(octet_length(request)) FROM posts WHERE room = ? AND request IS NOT NULL)
           + (SELECT total(octet_length(request)) FROM claims WHERE room = ? AND request IS NOT NULL) AS bytes
    `).get(room, room, room)!;
    return Number(row.bytes) + Buffer.byteLength(text) <= BOX_BYTES;
  }

  private discard(room: number): void {
    this.db.prepare(`
      UPDATE posts SET at = NULL, request = NULL WHERE room = ? AND request IS NOT NULL
      AND seq <= (SELECT min(through) FROM members WHERE room = ?)
    `).run(room, room);
  }

  private roster(state: Room | undefined, request: BoxRequest<BoxRoster>): Result {
    const { box, pk, action } = request;
    if (action.version !== (state?.version ?? 0) + 1) return conflict;
    const prior = state && this.db.prepare("SELECT request FROM rosters WHERE room = ? AND version = ?").get(state.room, state.version);
    const previous: BoxRoster | undefined = prior && JSON.parse(String(prior.request)).action;
    if (!validRoster(state?.home ?? pk, request, previous)) return denied;
    const text = JSON.stringify(request);
    if (!this.fits(state?.room ?? 0, text)) {
      // A full queue must still let the owner remove a reader.
      const before = new Set(previous?.devices.map((d) => d.pk));
      if (action.devices.length >= before.size || action.devices.some((d) => !before.has(d.pk))) return full;
    }
    const room = state?.room ?? Number(this.db.prepare("INSERT INTO rooms VALUES(NULL, ?, ?, 0, 0)").run(box, pk).lastInsertRowid);
    this.db.prepare("UPDATE rooms SET version = ? WHERE room = ?").run(action.version, room);
    this.db.prepare("INSERT INTO rosters VALUES(?, ?, ?)").run(room, action.version, text);
    // New and returning PCs start at the head. Only continuous members hold up deletion.
    const add = this.db.prepare(`
      INSERT INTO members VALUES(?, ?, ?, ?, ?)
      ON CONFLICT(room, pk) DO UPDATE SET owner = excluded.owner, version = excluded.version
    `);
    for (const d of action.devices) add.run(room, d.pk, Number(d.owner), action.version, state?.head ?? 0);
    this.db.prepare("DELETE FROM members WHERE room = ? AND version <> ?").run(room, action.version);
    this.discard(room);
    return { ...ok, changed: true };
  }

  private read({ room, head }: Room, through: number, online: boolean): BoxView {
    const rosters = this.db.prepare("SELECT request FROM rosters WHERE room = ? ORDER BY version").all(room);
    const lines = this.db.prepare("SELECT seq, at, request FROM posts WHERE room = ? AND request IS NOT NULL AND seq > ? ORDER BY seq").all(room, through);
    const claims = this.db.prepare("SELECT request FROM claims WHERE room = ? AND request IS NOT NULL").all(room);
    return {
      rosters: rosters.map((r) => JSON.parse(String(r.request))),
      lines: lines.map((r) => ({ seq: Number(r.seq), at: Number(r.at), request: JSON.parse(String(r.request)) })),
      claims: claims.map((r) => JSON.parse(String(r.request))),
      head,
      online,
    };
  }

  private handle(request: BoxRequest, now: number): Result {
    const { pk, box, action } = request;
    const state = this.db.prepare("SELECT room, home, head, version FROM rooms WHERE box = ?").get(box) as Room | undefined;
    if (!state) return action.kind === "roster" ? this.roster(undefined, { ...request, action }) : missing;
    const { room, home, head, version } = state;
    const member = this.db.prepare("SELECT owner, through FROM members WHERE room = ? AND pk = ?").get(room, pk);
    if (!member) return denied;
    const online = this.online(label(home));

    switch (action.kind) {
      case "read":
        // The original PC may start work as soon as this batch arrives, before its receipt.
        if (online && pk === home) this.db.prepare("INSERT OR REPLACE INTO taken VALUES (?, ?)").run(room, head);
        return { status: 200, body: this.read(state, Number(member.through), online) };
      case "watch":
        return ok;
      case "ack":
        if (action.through > head) return conflict;
        this.db.prepare("UPDATE members SET through = max(through, ?) WHERE room = ? AND pk = ?").run(action.through, room, pk);
        this.discard(room);
        return ok;
      case "roster":
        if (!member.owner) return denied;
        if (online && pk !== home) return conflict;
        return this.roster(state, { ...request, action });
      case "claim": {
        if (!member.owner) return denied;
        if (online || version !== action.version) return conflict;
        const token = raw(action.claim);
        if (this.db.prepare("SELECT 1 FROM claims WHERE room = ? AND token = ?").get(room, token)) return conflict;
        // A later outage cannot reopen a job that the original PC already took in.
        const live = this.db.prepare(`
          SELECT 1 FROM posts WHERE room = ? AND id = ? AND request IS NOT NULL
          AND seq > (SELECT through FROM members WHERE room = ? AND pk = ?)
          AND seq > coalesce((SELECT through FROM taken WHERE room = ?), 0)
        `).get(room, raw(action.id), room, home, room);
        if (!live) return conflict;
        const text = JSON.stringify(request);
        if (!this.fits(room, text)) return full;
        this.db.prepare("INSERT INTO claims VALUES(?, ?, 0, ?, ?)").run(room, token, now, text);
        return { ...ok, changed: true };
      }
      case "post": {
        const id = raw(action.id);
        const digest = createHash("sha256").update(request.sig).digest();
        const receipt = this.db.prepare("SELECT seq, digest FROM posts WHERE room = ? AND id = ?").get(room, id);
        if (receipt) return digest.equals(receipt.digest as Uint8Array) ? { status: 200, body: { seq: receipt.seq } } : conflict;
        if (version !== action.version) return conflict;
        const token = action.claim && raw(action.claim);
        if (token) {
          if (!member.owner) return denied;
          const claim = this.db.prepare("SELECT request, replied FROM claims WHERE room = ? AND token = ?").get(room, token);
          if (!claim?.request || JSON.parse(String(claim.request)).pk !== pk) return denied;
          if (claim.replied) return conflict;
        } else if (online) return conflict;
        const text = JSON.stringify(request);
        if (!this.fits(room, text)) return full;
        const seq = head + 1;
        this.db.prepare("INSERT INTO posts VALUES(?, ?, ?, ?, ?, ?)").run(room, id, digest, seq, now, text);
        this.db.prepare("UPDATE rooms SET head = ? WHERE room = ?").run(seq, room);
        if (token) this.db.prepare("UPDATE claims SET replied = 1, at = ? WHERE room = ? AND token = ?").run(now, room, token);
        return { status: 200, body: { seq }, changed: true };
      }
    }
  }
}
