import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync } from "node:fs";
import { request as httpsPost } from "node:https";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { BOX_PATH, signBox, validRoster, verifyBox, type BoxAction, type BoxPost, type BoxRequest, type BoxRoster, type BoxView } from "../../shared/room-box.ts";
import { cleanRoomText, ROOM_TEXT_MAX } from "../../shared/room-routing.ts";
import { httpsRequest, type HttpsDeps } from "../phone-relay/https.ts";
import type { Identity } from "../phone-relay/store.ts";
import { openSeat, sealSeat, seatKey } from "./seat-key.ts";

const REFUSED = "(400, 403, 404, 409, 413, 507)";
const id = z.string().regex(/^[\w-]{1,64}$/);
const name = z.string().max(200);
const raw = z.string().regex(/^[\w-]{43}$/);
const person = z.strictObject({ id, name });
const membersSchema = z.array(person.extend({ pk: raw, seat: raw, owner: z.boolean() }));
const adminSchema = z.strictObject({
  barred: z.array(id), removed: z.array(id),
  joined: z.array(person.extend({ device: z.string(), hash: z.string() })),
  devices: z.record(id, z.string()).optional(),
  invites: z.record(id, z.string()).optional(),
  people: z.array(person).optional(),
});
const lineSchema = z.strictObject({
  sendId: z.string().regex(/^[\w-]{16,80}$/),
  text: z.string().transform(cleanRoomText).pipe(z.string().min(1).max(ROOM_TEXT_MAX).refine((text) => !/<attached-/i.test(text))),
  replyToId: id.optional(), mentionIds: z.array(id).optional(), mentionAt: z.array(z.number().int().nonnegative()).optional(),
  responderIds: z.array(id).optional(), botId: id.optional(), attempted: z.literal(true).optional(),
});

export type BoxMember = z.infer<typeof membersSchema>[number];
export type BoxAdmin = z.infer<typeof adminSchema>;
export type BoxLine = z.infer<typeof lineSchema>;
export type OpenBoxLine = { seq: number; at: number; version: number; id: string; member: BoxMember; line: BoxLine; claimed: string[] };
export type BoxTransport = {
  call(request: BoxRequest, ticket?: string): Promise<{ status: number; body: unknown }>;
  watch(request: BoxRequest, changed: () => void, signal: AbortSignal, closed?: () => void): void;
};

export function boxTransport(host: string, https: HttpsDeps = {}): BoxTransport {
  return {
    async call(request, ticket) {
      try {
        const res = await httpsRequest({
          method: "POST", url: `https://${host}${BOX_PATH}`, body: JSON.stringify({ request, ticket }),
          timeoutMs: 15_000, maxBytes: 32 * 1024 * 1024,
        }, https);
        return { status: res.status, body: res.status === 200 ? JSON.parse(res.body.toString("utf8")) : null };
      } catch {
        return { status: 503, body: null };
      }
    },
    watch(request, changed, signal, closed) {
      const body = JSON.stringify({ request });
      const client = httpsPost({
        method: "POST", hostname: host, path: BOX_PATH, agent: false, signal, ...https,
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      }, (res) => {
        res.on("error", () => {});
        if (res.statusCode !== 200) return void res.resume();
        res.on("data", (chunk: Buffer) => {
          if (!signal.aborted && chunk.includes("1")) changed();
        });
      });
      client.on("error", () => {});
      client.once("close", () => {
        if (!signal.aborted) closed?.();
      });
      client.end(body);
    },
  };
}

const hash = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("base64url");
export const boxId = (pk: string, roomId: string) => hash("room-box", pk, roomId);
export const boxLineId = (roomId: string, personId: string, sendId: string) => hash("room-line", roomId, personId, sendId);
export const boxClaim = (id: string, botId: string) => hash("room-claim", id, botId);

function encrypt(key: Buffer, context: string, value: unknown): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(context));
  return Buffer.concat([iv, cipher.update(JSON.stringify(value)), cipher.final(), cipher.getAuthTag()]).toString("base64url");
}

function decrypt(key: Buffer, context: string, data: string): unknown {
  const bytes = Buffer.from(data, "base64url");
  const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  cipher.setAAD(Buffer.from(context));
  cipher.setAuthTag(bytes.subarray(-16));
  return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString("utf8"));
}

type Revision = { request: BoxRequest<BoxRoster>; members: BoxMember[]; key?: Buffer; admin?: BoxAdmin };

function openRevision(dir: string, pk: string, home: string, box: string, request: BoxRequest<BoxRoster>, previous?: Revision): Revision | undefined {
  if (!verifyBox(request) || request.box !== box || request.action.kind !== "roster" || !validRoster(home, request, previous?.request.action)) return;
  const { devices, version, data, admin } = request.action;
  const me = devices.find((d) => d.pk === pk);
  if (!me) return { request, members: [] };
  if (me.seat !== seatKey(dir)) return;
  const context = `${box}:${version}:${previous?.request.sig ?? ""}`;
  const keys = openSeat(dir, me.seal, `${context}:${pk}`)?.split(".");
  if (!keys || keys.length !== (me.owner ? 2 : 1) || keys.some((k) => !raw.safeParse(k).success)) return;
  const key = Buffer.from(keys[0]!, "base64url");
  try {
    const people = z.array(person).parse(decrypt(key, context, data));
    if (devices.length !== people.length || new Set(people.map((p) => p.id)).size !== people.length) return;
    const members = devices.map(({ pk, seat, owner }, i) => ({ pk, seat, owner, ...people[i]! }));
    for (const member of members) {
      if ((member.id === "host") !== (member.pk === home)) return;
      const prior = previous?.members.find((m) => m.id === member.id || m.pk === member.pk || m.seat === member.seat);
      if (prior && (prior.id !== member.id || prior.pk !== member.pk || prior.seat !== member.seat)) return;
    }
    const extra = me.owner ? adminSchema.parse(decrypt(Buffer.from(keys[1]!, "base64url"), context, admin)) : undefined;
    return { request, members, key, admin: extra };
  } catch {
    return;
  }
}

export function hasRoomBox(dir: string, pk: string, roomId: string): boolean {
  const file = join(dir, `room-box-${boxId(pk, roomId)}.db`);
  if (!existsSync(file)) return false;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return !!db.prepare("SELECT 1 FROM roster LIMIT 1").get();
  } finally {
    db.close();
  }
}

function database(dir: string, box: string): DatabaseSync {
  const file = join(dir, `room-box-${box}.db`);
  closeSync(openSync(file, "a", 0o600));
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS roster (version INTEGER PRIMARY KEY, request TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS lines (id TEXT PRIMARY KEY, seq INTEGER UNIQUE, body TEXT, claim TEXT UNIQUE);
    CREATE TABLE IF NOT EXISTS claims (claim TEXT PRIMARY KEY, id TEXT NOT NULL, pk TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS claiming (claim TEXT PRIMARY KEY, id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, request TEXT NOT NULL, status INTEGER NOT NULL);
  `);
  return db;
}

export class RoomBox {
  private readonly db: DatabaseSync;
  private readonly dir: string;
  private readonly identity: Identity;
  private readonly roomId: string;
  private readonly home: string;
  private readonly box: string;
  private readonly transport: BoxTransport;
  private revisions: Revision[] = [];
  private awake = false;
  private readonly offered = new Set<string>();
  private readonly changed = new Set<string>();
  private readonly saved = new Map<string, { body: string; seq: number; data: OpenBoxLine }>();
  private dataVersion = -1;
  received = 0;

  constructor(dir: string, identity: Identity, roomId: string, homePk: string, transport: BoxTransport) {
    this.dir = dir;
    this.identity = identity;
    this.roomId = roomId;
    this.home = homePk;
    this.transport = transport;
    this.box = boxId(homePk, roomId);
    this.db = database(dir, this.box);
    try {
      // Temporary triggers see local writes. data_version below catches commits on another connection.
      this.db.function("box_changed", id => { this.changed.add(String(id)); return null; });
      for (const table of ["lines", "claims"]) this.db.exec(`
        CREATE TEMP TRIGGER ${table}_added AFTER INSERT ON ${table} BEGIN SELECT box_changed(NEW.id); END;
        CREATE TEMP TRIGGER ${table}_updated AFTER UPDATE ON ${table} BEGIN SELECT box_changed(OLD.id), box_changed(NEW.id); END;
        CREATE TEMP TRIGGER ${table}_removed AFTER DELETE ON ${table} BEGIN SELECT box_changed(OLD.id); END;
      `);
      for (const row of this.db.prepare("SELECT request FROM roster ORDER BY version").all()) {
        const revision = openRevision(dir, identity.pk, homePk, this.box, JSON.parse(String(row.request)), this.revisions.at(-1));
        if (!revision) throw new Error("invalid room box roster");
        this.revisions.push(revision);
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  get online() { return this.awake; }
  get version() { return this.revisions.length; }
  get members() { return structuredClone(this.revisions.at(-1)?.members ?? []); }
  get admin() { return structuredClone(this.revisions.at(-1)?.admin); }

  /** A later removal drops the guest from the current roster, but their arrival stays in the group. */
  arrivals(admin: BoxAdmin) {
    const pending = new Set([...admin.joined.map(person => person.id), ...admin.removed]);
    return this.revisions.flatMap(revision => (revision.admin?.joined ?? [])
      .filter(person => pending.delete(person.id))
      .map(({ id, name }) => ({ id, name, version: revision.request.action.version })));
  }

  get removed() {
    const ids = new Set(this.revisions.flatMap((rev) => rev.members.map((m) => m.id)));
    for (const member of this.members) ids.delete(member.id);
    for (const id of this.admin?.removed ?? []) ids.add(id);
    return ids;
  }

  get lines(): OpenBoxLine[] {
    const version = Number(this.db.prepare("PRAGMA data_version").get()!.data_version);
    const all = this.dataVersion !== version;
    if (all || this.changed.size) {
      const missing = new Set(all ? this.saved.keys() : this.changed);
      const rows = this.db.prepare(`
        SELECT lines.id, seq, body, group_concat(claims.claim) AS claimed FROM lines LEFT JOIN claims USING(id)
        WHERE body IS NOT NULL ${all ? "" : "AND lines.id IN (SELECT value FROM json_each(?))"} GROUP BY lines.id
      `).all(...(all ? [] : [JSON.stringify([...this.changed])]));
      for (const row of rows) {
        const id = String(row.id);
        const body = String(row.body);
        const saved = this.saved.get(id);
        const data = saved?.body === body ? saved.data : JSON.parse(body) as OpenBoxLine;
        data.claimed = row.claimed ? String(row.claimed).split(",") : [];
        this.saved.set(id, { body, seq: Number(row.seq), data });
        missing.delete(id);
      }
      for (const id of missing) this.saved.delete(id);
      this.dataVersion = version;
      this.changed.clear();
    }
    return [...this.saved.values()].sort((a, b) => a.seq - b.seq).map(({ data }) => {
      const line = { ...data.line };
      if (line.mentionIds) line.mentionIds = [...line.mentionIds];
      if (line.mentionAt) line.mentionAt = [...line.mentionAt];
      if (line.responderIds) line.responderIds = [...line.responderIds];
      return { ...data, member: { ...data.member }, line, claimed: [...data.claimed] };
    });
  }

  get pending(): BoxLine[] {
    return this.db.prepare("SELECT request FROM outbox WHERE status <> 200 ORDER BY rowid").all().flatMap((row) => {
      const opened = this.openPost(JSON.parse(String(row.request)), this.revisions);
      return opened ? [opened.line] : [];
    });
  }

  private sign<T extends BoxAction>(action: T) {
    return signBox(this.identity.privateKey, this.box, action);
  }

  private save(work: () => void): boolean {
    if (!this.db.isOpen) return false;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      work();
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      if ((error as NodeJS.ErrnoException).code === "ERR_SQLITE_ERROR") return false;
      throw error;
    }
  }

  private remember(revision: Revision) {
    this.db.prepare("INSERT INTO roster VALUES (?, ?)").run(revision.request.action.version, JSON.stringify(revision.request));
  }

  async update(members: BoxMember[], admin: BoxAdmin, ticket?: string): Promise<number> {
    const previous = this.revisions.at(-1);
    if (this.identity.pk !== this.home && !previous?.admin) return 403;
    if (!membersSchema.safeParse(members).success || !adminSchema.safeParse(admin).success) return 400;
    const version = this.version + 1;
    const key = randomBytes(32);
    const extra = randomBytes(32);
    const context = `${this.box}:${version}:${previous?.request.sig ?? ""}`;
    const data = encrypt(key, context, members.map(({ id, name }) => ({ id, name })));
    let devices: BoxRoster["devices"];
    try {
      devices = members.map(({ pk, seat, owner }) => {
        const keys = key.toString("base64url") + (owner ? `.${extra.toString("base64url")}` : "");
        return { pk, seat, owner, seal: sealSeat(seat, keys, `${context}:${pk}`) };
      });
    } catch {
      return 400;
    }
    const request = this.sign({ kind: "roster", version, devices, data, admin: encrypt(extra, context, admin) });
    const revision = openRevision(this.dir, this.identity.pk, this.home, this.box, request, previous);
    if (!revision?.admin) return 403;
    const { status } = await this.transport.call(request, version === 1 ? ticket : undefined);
    if (status !== 200) return status;
    if (this.version >= version) return this.revisions[version - 1]?.request.sig === request.sig ? 200 : 409;
    if (!this.save(() => this.remember(revision))) return 507;
    this.revisions.push(revision);
    return 200;
  }

  private ownsClaim(id: string, claim: string, pk: string) {
    return !!this.db.prepare("SELECT 1 FROM claims WHERE claim = ? AND id = ? AND pk = ?").get(claim, id, pk);
  }

  private openPost(request: BoxRequest<BoxPost>, revisions: Revision[]) {
    if (!verifyBox(request) || request.box !== this.box || request.action.kind !== "post") return;
    const { id, version, claim, data } = request.action;
    const revision = revisions[version - 1];
    const member = revision?.members.find((m) => m.pk === request.pk);
    if (!revision?.key || !member) return;
    let line: BoxLine;
    try {
      line = lineSchema.parse(decrypt(revision.key, `${this.box}:${version}:${request.pk}:${id}`, data));
    } catch {
      return;
    }
    if (boxLineId(this.roomId, member.id, line.sendId) !== id) return;
    if (line.botId) {
      if (!member.owner || !line.replyToId || boxClaim(line.replyToId, line.botId) !== claim || !this.ownsClaim(line.replyToId, claim, member.pk)) return;
    } else if (claim) return;
    return { id, member, line, version };
  }

  private receive({ claims, lines, head }: BoxView, revisions: Revision[]) {
    let received = 0;
    const claimed = this.db.prepare("INSERT OR IGNORE INTO claims VALUES (?, ?, ?)");
    for (const request of claims) {
      if (!verifyBox(request) || request.box !== this.box || request.action.kind !== "claim") continue;
      const { id, version, claim } = request.action;
      const devices = revisions[version - 1]?.request.action.devices;
      if (devices?.some((d) => d.pk === request.pk && d.owner)) claimed.run(claim, id, request.pk);
    }
    const insert = this.db.prepare("INSERT OR IGNORE INTO lines VALUES (?, ?, ?, ?)");
    const accepted = this.db.prepare("UPDATE outbox SET status = 200 WHERE id = ? AND request = ?");
    for (const item of lines) {
      if (!item || !Number.isSafeInteger(item.seq) || item.seq < 1 || item.seq > head || !Number.isSafeInteger(item.at)) continue;
      const { request, seq, at } = item;
      const opened = this.openPost(request, revisions);
      if (!opened) continue;
      received = Math.max(received, seq);
      insert.run(opened.id, seq, JSON.stringify({ seq, at, ...opened }), request.action.claim ?? null);
      if (request.pk === this.identity.pk) accepted.run(opened.id, JSON.stringify(request));
    }
    this.received = received;
  }

  async refresh(): Promise<number> {
    const { status, body } = await this.transport.call(this.sign({ kind: "read" }));
    if (status !== 200) return status;
    const view = body as BoxView;
    if (!Array.isArray(view?.rosters) || !Array.isArray(view.lines) || !Array.isArray(view.claims)
      || typeof view.online !== "boolean" || !Number.isSafeInteger(view.head) || view.head < 0) return 400;
    if (view.rosters.length < this.version) return 409;
    const revisions = this.revisions.slice();
    for (const [i, request] of view.rosters.entries()) {
      if (i < this.version) {
        if (JSON.stringify(request) !== JSON.stringify(revisions[i]!.request)) return 409;
        continue;
      }
      const revision = openRevision(this.dir, this.identity.pk, this.home, this.box, request, revisions.at(-1));
      if (!revision) return 403;
      revisions.push(revision);
    }
    if (!revisions.at(-1)?.key) return 403;
    if (!this.save(() => {
      for (const revision of revisions.slice(this.version)) this.remember(revision);
      this.receive(view, revisions);
    })) return 507;
    this.revisions = revisions;
    this.awake = view.online;
    return 200;
  }

  async post(input: BoxLine): Promise<number> {
    const parsed = lineSchema.safeParse(input);
    if (!parsed.success) return 400;
    const line = parsed.data;
    const current = this.revisions.at(-1);
    const pk = this.identity.pk;
    const member = current?.members.find((m) => m.pk === pk);
    if (!current?.key || !member) return 403;
    const claim = line.botId && line.replyToId ? boxClaim(line.replyToId, line.botId) : undefined;
    if (line.botId && (!member.owner || !line.replyToId || !claim || !this.ownsClaim(line.replyToId, claim, pk))) return 403;
    const id = boxLineId(this.roomId, member.id, line.sendId);
    if (this.db.prepare("SELECT 1 FROM lines WHERE id = ? AND body IS NULL").get(id)) return 409;
    const saved = this.db.prepare("SELECT request, status FROM outbox WHERE id = ?").get(id);
    let request: BoxRequest<BoxPost> | undefined;
    if (saved) {
      const prior = JSON.parse(String(saved.request)) as BoxRequest<BoxPost>;
      if (JSON.stringify(this.openPost(prior, this.revisions)?.line) !== JSON.stringify(line)) return 409;
      // A lost reply may have left a receipt under the old key. Only a conflict releases that envelope.
      if (saved.status !== 409 || prior.action.version === this.version) {
        if (!this.save(() => this.db.prepare("UPDATE outbox SET status = 0 WHERE id = ? AND status <> 200").run(id))) return 507;
        request = prior;
      }
    }
    if (!request) {
      const version = this.version;
      const data = encrypt(current.key, `${this.box}:${version}:${pk}:${id}`, line);
      request = this.sign({ kind: "post", version, id, data, ...(claim && { claim }) });
      const encoded = JSON.stringify(request);
      if (!this.save(() => this.db.prepare("INSERT OR REPLACE INTO outbox VALUES (?, ?, 0)").run(id, encoded))) return 507;
    }
    const { status } = await this.transport.call(request);
    if (!this.save(() => {
      this.db.prepare("UPDATE outbox SET status = ? WHERE id = ? AND request = ? AND status <> 200").run(status, id, JSON.stringify(request));
    })) return 507;
    return status;
  }

  async claim(id: string, botId: string, queued = false): Promise<boolean> {
    if (!this.revisions.at(-1)?.admin || !raw.safeParse(id).success) return false;
    const original = this.db.prepare("SELECT body FROM lines WHERE id = ?").get(id);
    if (!original?.body) return false;
    const cached = this.saved.get(id);
    if ((cached?.body === original.body ? cached.data : JSON.parse(String(original.body))).line.attempted) return false;
    const claim = boxClaim(id, botId);
    if (this.db.prepare("SELECT 1 FROM claims WHERE claim = ?").get(claim)) return false;
    const request = this.sign({ kind: "claim", version: this.version, id, claim });
    if (!this.save(() => this.db.prepare("INSERT OR IGNORE INTO claiming VALUES (?, ?)").run(claim, id))) return false;
    const { status } = await this.transport.call(request);
    if (status === 403 || status === 409 || status === 507) this.db.prepare("DELETE FROM claiming WHERE claim = ?").run(claim);
    if (status !== 200 || !this.save(() => {
      this.db.prepare("INSERT OR IGNORE INTO claims VALUES (?, ?, ?)").run(claim, id, request.pk);
    })) return false;
    return queued || this.takeClaim(id, botId);
  }

  offer(id: string, botId: string) {
    const claim = boxClaim(id, botId);
    if (this.offered.has(claim) || !this.ownsClaim(id, claim, this.identity.pk)) return;
    if (!this.db.prepare("SELECT 1 FROM claiming WHERE claim = ?").get(claim)) return;
    this.offered.add(claim);
    return () => this.takeClaim(id, botId);
  }

  private takeClaim(id: string, botId: string): boolean {
    const claim = boxClaim(id, botId);
    return this.ownsClaim(id, claim, this.identity.pk) && this.db.prepare("DELETE FROM claiming WHERE claim = ?").run(claim).changes === 1;
  }

  async ack(through: number): Promise<number> {
    if (!Number.isSafeInteger(through) || through < 0) return 400;
    return (await this.transport.call(this.sign({ kind: "ack", through }))).status;
  }

  watch(changed: () => void, signal: AbortSignal, closed?: () => void) {
    this.transport.watch(this.sign({ kind: "watch" }), changed, signal, closed);
  }

  private ownId(sendId: string) {
    const member = this.revisions.at(-1)?.members.find((m) => m.pk === this.identity.pk);
    return member && boxLineId(this.roomId, member.id, sendId);
  }

  blocked(sendId: string): boolean {
    const id = this.ownId(sendId);
    return !!id && !!this.db.prepare(`
      SELECT 1 FROM outbox WHERE id = ? AND status NOT IN ${REFUSED}
      UNION ALL SELECT 1 FROM lines WHERE id = ?
    `).get(id, id);
  }

  abandon(sendId: string) {
    const id = this.ownId(sendId);
    if (id) this.db.prepare(`DELETE FROM outbox WHERE id = ? AND status IN ${REFUSED}`).run(id);
  }

  forget(id: string) {
    // A stream echo can beat the claim receipt while the bot is still busy.
    if (this.db.prepare("SELECT 1 FROM claiming WHERE id = ?").get(id)) return;
    if (!this.save(() => {
      this.db.prepare("INSERT INTO lines (id) VALUES (?) ON CONFLICT(id) DO UPDATE SET body = NULL").run(id);
      this.db.prepare("DELETE FROM outbox WHERE id = ?").run(id);
    })) throw new Error("could not save room box receipt");
  }

  close() {
    if (this.db.isOpen) this.db.close();
  }
}
