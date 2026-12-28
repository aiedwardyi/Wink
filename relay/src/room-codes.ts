// Short room join codes: code to PC label and expiry, one JSON line each,
// rewritten whole on each change. Never a room's secret, which stays on the PC.
// Beside them the short guest links: name and tag to PC label, while the PC says they are open.

import { randomInt } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { isLinkName, LINK_TAG_RE, mayNameLink } from "../../shared/link-name.ts";
import { GUEST_LINKS_PER_PC, LABEL_RE, LINK_TAG_TRIES, linkTag, ROOM_CODE_ALPHABET, ROOM_CODE_LENGTH, SHORT_ROOM_CODE_LENGTH, ROOM_CODE_RE, ROOM_CODE_TTL_MS, type GuestLinkName } from "../../shared/relay-protocol.ts";
import { silentLogger, type Logger } from "./log.ts";
import { readText, writeAtomic } from "./team.ts";

const FILE = "room-codes";
export const ROOM_CODES_PER_LABEL = 64;
const ROOM_CODES_MAX = 50_000;

const heldSchema = z.strictObject({ code: z.string().regex(ROOM_CODE_RE), label: z.string().regex(LABEL_RE), exp: z.int().nonnegative() });
type Held = z.infer<typeof heldSchema>;

const newCode = (length: number) => Array.from({ length }, () => ROOM_CODE_ALPHABET[randomInt(ROOM_CODE_ALPHABET.length)]).join("");

export class RoomCodeStore {
  private readonly held = new Map<string, Held>();
  private writes: Promise<void> = Promise.resolve();
  private queued = false;
  private timer?: ReturnType<typeof setInterval>;
  private readonly file: string;
  private readonly now: () => number;
  private readonly log: Logger;

  private constructor(file: string, now: () => number, log: Logger) {
    this.file = file;
    this.now = now;
    this.log = log;
  }

  static async open(dir: string, now: () => number = Date.now, log: Logger = silentLogger): Promise<RoomCodeStore> {
    const store = new RoomCodeStore(join(dir, FILE), now, log);
    for (const line of (await readText(store.file)).split("\n")) {
      if (!line) continue;
      try {
        const parsed = heldSchema.safeParse(JSON.parse(line));
        if (parsed.success) store.held.set(parsed.data.code, parsed.data);
      } catch {}
    }
    if (store.prune()) await store.save();
    store.timer = setInterval(() => { if (store.prune()) void store.save(); }, 60_000);
    store.timer.unref();
    return store;
  }

  /** Null once the PC or the relay holds too many live codes. `long` only for a PC that asked: older ones refuse 8 characters. */
  mint(label: string, long = false): { code: string; exp: number } | null {
    this.prune();
    if (this.held.size >= ROOM_CODES_MAX) return null;
    let mine = 0;
    for (const entry of this.held.values()) if (entry.label === label) mine++;
    if (mine >= ROOM_CODES_PER_LABEL) return null;
    const length = long ? ROOM_CODE_LENGTH : SHORT_ROOM_CODE_LENGTH;
    let code = newCode(length);
    for (let tries = 1; this.held.has(code); tries++) {
      if (tries >= 20) return null;
      code = newCode(length);
    }
    const entry = { code, label, exp: this.now() + ROOM_CODE_TTL_MS };
    this.held.set(code, entry);
    void this.save();
    return { code, exp: entry.exp };
  }

  lookup(code: string): string | null {
    const entry = this.held.get(code);
    return entry && entry.exp > this.now() ? entry.label : null;
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    await this.writes;
  }

  private prune(): boolean {
    const now = this.now();
    let dropped = false;
    for (const [code, entry] of this.held) {
      if (entry.exp > now) continue;
      this.held.delete(code);
      dropped = true;
    }
    return dropped;
  }

  /** Writes the state as it stands when the previous write ends, so a burst costs one rewrite. */
  private save(): Promise<void> {
    if (this.queued) return this.writes;
    this.queued = true;
    const write = this.writes.then(() => {
      this.queued = false;
      return writeAtomic(this.file, [...this.held.values()].map((entry) => `${JSON.stringify(entry)}\n`).join(""));
    });
    this.writes = write.catch(() => this.log.log("room-codes-write-failed", {}));
    return this.writes;
  }
}

const LINKS_FILE = "guest-links";
const LINKS_MAX = 50_000;
/** Names one PC can hold for good, so no PC fills the list for the others. */
const LINKS_PER_LABEL = 500;
const linkSchema = z.strictObject({ name: z.string().refine(isLinkName), tag: z.string().regex(LINK_TAG_RE), label: z.string().regex(LABEL_RE), open: z.boolean() });
type HeldLink = z.infer<typeof linkSchema>;
const linkKey = (name: string, tag: string) => `${name} ${tag}`;

/** An address once given stays with its PC: an old printed link must never lead to a stranger's. */
export class GuestLinkStore {
  private readonly links = new Map<string, HeldLink>();
  private writes: Promise<void> = Promise.resolve();
  private readonly file: string;
  private readonly log: Logger;

  private constructor(file: string, log: Logger) {
    this.file = file;
    this.log = log;
  }

  static async open(dir: string, log: Logger = silentLogger): Promise<GuestLinkStore> {
    const store = new GuestLinkStore(join(dir, LINKS_FILE), log);
    for (const line of (await readText(store.file)).split("\n")) {
      if (!line) continue;
      try {
        const parsed = linkSchema.safeParse(JSON.parse(line));
        if (parsed.success) store.links.set(linkKey(parsed.data.name, parsed.data.tag), parsed.data);
      } catch {}
    }
    return store;
  }

  /** Every open link of this PC from now on. The ones it gets back lead to it; another PC's stay with that PC. */
  set(label: string, links: GuestLinkName[]): GuestLinkName[] {
    const mine = [...this.links.values()].filter((link) => link.label === label);
    const tags = (name: string) => Array.from({ length: LINK_TAG_TRIES }, (_, turn) => linkTag(name, label, turn));
    const open = new Set<string>();
    let changed = false;
    const taken = links.slice(0, GUEST_LINKS_PER_PC).filter(({ name, tag }) => {
      const key = linkKey(name, tag);
      const holder = this.links.get(key)?.label;
      if (holder ? holder !== label : mine.length >= LINKS_PER_LABEL || this.links.size >= LINKS_MAX || !mayNameLink(name) || !tags(name).includes(tag)) return false;
      if (!holder) {
        const link = { name, tag, label, open: false };
        this.links.set(key, link);
        mine.push(link);
      }
      open.add(key);
      return true;
    });
    for (const link of mine) {
      const now = open.has(linkKey(link.name, link.tag));
      if (link.open === now) continue;
      link.open = now;
      changed = true;
    }
    if (changed) this.save();
    return taken;
  }

  lookup(name: string, tag: string): string | null {
    const link = this.links.get(linkKey(name, tag));
    return link?.open ? link.label : null;
  }

  close(): Promise<void> {
    return this.writes;
  }

  private save(): void {
    this.writes = this.writes
      .then(() => writeAtomic(this.file, [...this.links.values()].map((link) => `${JSON.stringify(link)}\n`).join("")))
      .catch(() => this.log.log("guest-links-write-failed", {}));
  }
}
