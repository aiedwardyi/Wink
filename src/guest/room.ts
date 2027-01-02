import { isMedia, VISITOR_FILES_MAX, VISITOR_PAGE_LINES, VISITOR_SENDS, visitorFileMax, type VisitorEnd, type VisitorFile, type VisitorFrame, type VisitorLine, type VisitorLineMarks } from "../../shared/visitors";
import { BUSY_MS, type Door, doorCode, DoorError, newId, pause, type Wait, waitOf } from "./door";
import { type Feed, mark, NO_FEED, takeFrame, takeOlder, takeOwn } from "./feed";
import type { Unsent } from "./seat";

/** `connecting` is a gap too short to name its reason. */
export type LinkState = "live" | "connecting" | Wait;
/** Without a blob it went up before the page was closed. */
export interface OutFile { name: string; type: string; bytes: number; blob?: Blob; sent?: VisitorFile; part?: number }
/** `here`: the line the stream brought that looks like this one. */
export interface Outgoing { sendId: string; text: string; files: OutFile[]; at: number; failed?: true; busy?: true; here?: string }
export interface RoomView {
  feed: Feed;
  link: LinkState;
  out: readonly Outgoing[];
  older: boolean;
  ended?: VisitorEnd;
}

const unsent = ({ sendId, text, at, files }: Outgoing): Unsent => {
  if (!files.length) return { sendId, text, at };
  if (files.every((file) => file.sent)) return { sendId, text, at, files: files.map((file) => file.sent!) };
  return { sendId, text, at, lost: files.map((file) => file.name) };
};

const sends: readonly string[] = VISITOR_SENDS;
const BY_ENDING: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", pdf: "application/pdf" };
/** Systems name these in many ways, so the ending says it. */
const MEDIA_ENDING: Record<string, string> = { mp4: "video/mp4", "3gp": "video/mp4", mov: "video/quicktime", m4v: "video/x-m4v", webm: "video/webm", mkv: "video/webm", m4a: "audio/mp4", mp3: "audio/mpeg", wav: "audio/wav" };
export const PICKS = [...VISITOR_SENDS, ...Object.keys(MEDIA_ENDING).map((ending) => `.${ending}`)].join();
type Problem = { key: "tooBig" | "wrongType" | "tooMany"; name: string; max: number };

/** The held files with those that can go out, and what is wrong with the first that cannot. */
export function takeFiles(held: readonly OutFile[], fresh: readonly File[]): { files: OutFile[]; problem?: Problem } {
  const files = [...held];
  let problem: Problem | undefined;
  for (const file of fresh) {
    // Some phones hand a file over without its type, or call it plain bytes.
    const given = /^(?:application|binary)\/octet-stream$/.test(file.type) ? "" : file.type;
    const ending = file.name.split(".").pop()!.toLowerCase();
    const type = ((!given || isMedia(file)) && MEDIA_ENDING[ending]) || given || BY_ENDING[ending] || "";
    const max = visitorFileMax(type);
    const wrong = !sends.includes(type) ? "wrongType" : file.size > max ? "tooBig" : files.length === VISITOR_FILES_MAX ? "tooMany" : null;
    if (wrong) problem ??= { key: wrong, name: file.name, max: max / 1024 ** 2 };
    else files.push({ name: file.name, type, bytes: file.size, blob: file });
  }
  return { files, problem };
}

/** Longer than two of the door's comment lines: a stream this quiet is dead, also when nothing says so. */
export const QUIET_MS = 40_000;
const OPEN_MS = 15_000;
/** A gap this short is not worth a word. */
const GRACE_MS = 1_500;
const AWAY_MS = 12_000;
const waits = [500, 1_000, 2_000, 4_000, 8_000];
/** How far a phone's clock and the host's may stand apart. */
const SKEW_MS = 120_000;

export type GuestDoor = Pick<Door, "stream" | "older" | "send" | "react" | "upload" | "picture" | "open" | "leave">;

/** What goes out one after the other. */
interface Lane { readonly media: boolean; sending: boolean; misses: number }

export class Room {
  private readonly door: GuestDoor;
  readonly me: string;
  private readonly keep: (lines: Unsent[]) => void;
  private readonly hears = new Set<() => void>();
  private view: RoomView;
  private cut: AbortController | null = null;
  private readonly over = new AbortController();
  private lastByte = 0;
  private open = false;
  private downSince = 0;
  private tries = 0;
  private hidden = 0;
  private nap = new AbortController();
  private why: Wait | null = null;
  private readonly lanes = [{ media: false, sending: false, misses: 0 }, { media: true, sending: false, misses: 0 }];
  private olderMarks?: Map<string, VisitorLineMarks>;
  private reacting = Promise.resolve();
  /** Taps on one emoji still on their way, and what stands at the PC until then. */
  private readonly taps = new Map<string, { lineId: string; emoji: string; open: number; saved: boolean }>();
  private timer: ReturnType<typeof setInterval> | undefined;
  /** A sent line keeps the row it had while it was on its way. */
  readonly rows = new Map<string, string>();
  readonly pictures: Pictures;

  constructor(door: GuestDoor, me: string, waiting: Unsent[] = [], keep: (lines: Unsent[]) => void = () => {}) {
    this.door = door;
    this.me = me;
    this.keep = keep;
    this.view = { feed: NO_FEED, link: "live", out: waiting.map(({ files = [], ...line }) => ({ ...line, files: files.map((sent) => ({ name: sent.name, type: sent.type, bytes: sent.bytes, sent, part: 1 })) })), older: false };
    this.pictures = new Pictures((path) => door.picture(path));
  }

  readonly now = () => this.view;
  readonly hear = (listener: () => void) => {
    this.hears.add(listener);
    return () => void this.hears.delete(listener);
  };

  private set(next: Partial<RoomView>): void {
    if (next.out && next.out !== this.view.out) this.keep(next.out.map(unsent));
    this.view = { ...this.view, ...next };
    for (const listener of this.hears) listener();
  }

  start(): () => void {
    this.downSince = Date.now();
    this.timer = setInterval(() => this.check(), 1_000);
    const seen = () => {
      if (document.visibilityState === "hidden") return void (this.hidden = Date.now());
      const away = this.hidden && Date.now() - this.hidden;
      this.hidden = 0;
      if (away > 3_000) this.again();
      else this.check();
    };
    const shown = (event: PageTransitionEvent) => event.persisted && this.again();
    const online = () => this.again();
    const offline = () => this.check();
    document.addEventListener("visibilitychange", seen);
    window.addEventListener("pageshow", shown);
    window.addEventListener("online", online);
    window.addEventListener("offline", offline);
    void this.run();
    return () => {
      clearInterval(this.timer);
      document.removeEventListener("visibilitychange", seen);
      window.removeEventListener("pageshow", shown);
      window.removeEventListener("online", online);
      window.removeEventListener("offline", offline);
      this.over.abort();
      this.cut?.abort();
      this.nap.abort();
      this.pictures.drop();
    };
  }

  /** A phone that slept can hold a stream that looks open and says nothing, so coming back always opens it anew. */
  private again(): void {
    this.tries = 0;
    this.cut?.abort();
    this.nap.abort();
  }

  private check(): void {
    const now = Date.now();
    if (this.cut && now - this.lastByte > (this.open ? QUIET_MS : OPEN_MS)) this.cut.abort();
    const down = this.downSince && now - this.downSince;
    const link: LinkState = !this.downSince || down < GRACE_MS ? "live" : navigator.onLine === false ? "offline" : this.why === "busy" ? "busy" : down < AWAY_MS ? "connecting" : "away";
    if (link !== this.view.link) this.set({ link });
  }

  private async run(): Promise<void> {
    while (!this.over.signal.aborted && !this.view.ended) {
      const cut = this.cut = new AbortController();
      this.lastByte = Date.now();
      this.why = null;
      try {
        await this.door.stream(this.view.feed.seen, cut.signal, () => { this.lastByte = Date.now(); }, (frame) => cut.signal.aborted || this.take(frame), this.view.feed.lines[0]?.seq);
      } catch (error) {
        if (doorCode(error) === "ended") return this.end("link");
        this.why = waitOf(error);
      }
      this.cut = null;
      this.open = false;
      if (this.over.signal.aborted || this.view.ended) return;
      this.downSince ||= Date.now();
      // Cut on purpose: the next one opens at once.
      if (cut.signal.aborted && !this.tries) {
        this.tries = 1;
        continue;
      }
      const wait = this.why === "busy" ? BUSY_MS : waits[Math.min(this.tries++, waits.length - 1)]!;
      this.nap = new AbortController();
      await pause(wait * (0.75 + Math.random() / 2), this.nap.signal);
    }
  }

  private take(frame: VisitorFrame): void {
    if (frame.kind === "ended") return this.end(frame.why);
    if (frame.kind === "marks" && this.olderMarks) for (const line of frame.lines) this.olderMarks.set(line.id, line);
    if (frame.kind === "deleted") for (const id of frame.files) this.pictures.remove(`files/${id}`);
    if (frame.kind === "open") {
      this.open = true;
      this.tries = 0;
      this.downSince = 0;
      const { lines, seen } = this.view.feed;
      const { pictures } = frame;
      if (pictures && seen !== undefined) {
        const updates = lines.flatMap((line) => {
          if (line.author.kind !== "bot" || line.seq > seen || line.seq <= seen - VISITOR_PAGE_LINES) return [];
          const files = pictures[line.seq];
          return files || line.files ? [{ ...line, files }] : [];
        });
        frame = { ...frame, lines: [...updates, ...frame.lines] };
      }
    }
    const fresh = frame.kind === "open" ? frame.lines : frame.kind === "line" ? [frame.line] : [];
    for (const line of fresh) {
      if (line.author.kind !== "bot" || line.seq > (this.view.feed.seen ?? 0)) continue;
      const before = this.view.feed.lines.findLast((held) => held.id === line.id);
      const gone = before?.files?.filter((file) => !line.files?.some((next) => next.id === file.id));
      if (gone?.length) this.take({ kind: "deleted", files: gone.map((file) => file.id) });
    }
    const out = fresh.reduce((left, line) => this.arrived(left, line), this.view.out);
    this.set({ feed: takeFrame(this.view.feed, frame), out, link: "live" });
    if (frame.kind === "marks") {
      for (const taps of this.taps.values()) if (frame.reset || frame.lines.some(({ id }) => id === taps.lineId)) taps.saved = this.marked(taps.lineId, taps.emoji);
    }
    if (frame.kind === "open") void this.flush();
  }

  /** The stream can bring a sent line before the answer to its send does. Its words and time only make that likely, so the waiting copy leaves the screen, never the list: that takes the answer to its own id, and the door writes an id once. */
  private arrived(out: readonly Outgoing[], line: VisitorLine): readonly Outgoing[] {
    if (line.author.id !== this.me || this.rows.has(line.id)) return out;
    const files = (line.files ?? []).map((file) => file.id).join();
    const own = out.find((item) => !item.here && item.text === line.text && line.at > item.at - SKEW_MS && item.files.map((file) => file.sent?.id).join() === files);
    if (!own) return out;
    this.rows.set(line.id, own.sendId);
    return out.map((item) => (item === own ? { ...item, here: line.id } : item));
  }

  end(why: VisitorEnd): void {
    if (this.view.ended) return;
    this.set({ ended: why, link: "live" });
    this.cut?.abort();
  }

  async leave(): Promise<boolean> {
    try {
      await this.door.leave();
    } catch (error) {
      if (doorCode(error) !== "ended") return false;
    }
    this.end("left");
    return true;
  }

  async loadOlder(): Promise<void> {
    const first = this.view.feed.lines[0];
    if (this.view.older || !this.view.feed.more || !first) return;
    const updates = this.olderMarks = new Map<string, VisitorLineMarks>();
    this.set({ older: true });
    try {
      const older = await this.door.older(first.seq);
      // after a long gap the stream began anew further down
      if (this.view.feed.lines[0]?.seq !== first.seq) return;
      // A reconnect only refreshes marks on lines the page already holds.
      const live = older.lines.flatMap(({ id }) => updates.get(id) ?? []);
      this.set({ feed: takeOlder(this.view.feed, { ...older, marks: [...(older.marks ?? []), ...live] }) });
    } catch (error) {
      if (doorCode(error) === "ended") this.end("link");
    } finally {
      this.olderMarks = undefined;
      this.set({ older: false });
    }
  }

  send(text: string, files: OutFile[] = []): void {
    this.set({ out: [...this.view.out, { sendId: newId(), text, files, at: Date.now() }] });
    void this.flush();
  }

  private marked = (lineId: string, emoji: string) => Boolean(this.view.feed.marks?.get(lineId)?.some((each) => each.emoji === emoji && each.by.id === this.me));

  /** Shown at once. One after the other, or a quick second tap could land first. */
  react(lineId: string, emoji: string): void {
    const by = { kind: "visitor" as const, id: this.me, name: this.view.feed.state?.me.name ?? "" };
    const on = !this.marked(lineId, emoji);
    const show = (yes: boolean) => this.set({ feed: mark(this.view.feed, lineId, { emoji, by }, yes) });
    const key = `${lineId} ${emoji}`;
    const taps = this.taps.get(key) ?? { lineId, emoji, open: 0, saved: !on };
    this.taps.set(key, taps);
    taps.open++;
    show(on);
    this.reacting = this.reacting.then(() => this.door.react({ lineId, emoji, on })).then(() => void (taps.saved = on), (error) => {
      if (doorCode(error) === "ended") this.end("link");
      else if (taps.open === 1) show(taps.saved);
    }).then(() => void (--taps.open || this.taps.delete(key)));
  }

  retry(sendId: string): void {
    this.change(sendId, { failed: undefined });
    void this.flush();
  }

  discard(sendId: string): void {
    const item = this.view.out.find((each) => each.sendId === sendId);
    if (!item?.failed && !item?.busy) return;
    for (const file of item.files) if (file.sent) this.pictures.remove(`files/${file.sent.id}`);
    this.set({ out: this.view.out.filter((item) => item.sendId !== sendId) });
  }

  private change(sendId: string, next: Partial<Outgoing>): void {
    this.set({ out: this.view.out.map((item) => (item.sendId === sendId ? { ...item, ...next } : item)) });
  }

  /** One after the other, in the order they were written, but words do not wait for a video. What a dead line stopped goes out with the next open stream. */
  private flush = () => Promise.all(this.lanes.map((lane) => this.drain(lane)));

  private async drain(lane: Lane): Promise<void> {
    if (lane.sending) return;
    lane.sending = true;
    const next = () => this.view.out.find((item) => !item.failed && item.files.some(isMedia) === lane.media);
    try {
      for (let item = next(); item && !this.view.ended && !this.over.signal.aborted; item = next()) {
        if (item.busy) this.change(item.sendId, { busy: undefined });
        const outcome = await this.deliver(item, lane);
        if (outcome === "busy") {
          this.change(item.sendId, { busy: true });
          await pause(BUSY_MS, this.over.signal);
        }
        if (outcome !== "silent") continue;
        if (!this.open) return;
        // The stream may only look fine: a fresh one tells, and its opening sends again with the same id.
        if (++lane.misses === 1) return this.again();
        if (lane.misses > waits.length) this.fail(item.sendId, lane);
        else await pause(waits[lane.misses - 2]!, this.over.signal);
      }
    } finally {
      lane.sending = false;
    }
  }

  private fail(sendId: string, lane: Lane): void {
    lane.misses = 0;
    this.unlike(sendId);
    this.change(sendId, { failed: true, here: undefined });
  }

  private unlike(sendId: string): void {
    const here = this.view.out.find((item) => item.sendId === sendId)?.here;
    if (here) this.rows.delete(here);
  }

  private async deliver(item: Outgoing, lane: Lane): Promise<"done" | "busy" | "silent"> {
    try {
      for (const [at, file] of item.files.entries()) {
        if (file.sent) continue;
        const sent = await this.door.upload(file.blob!, file.name, (part) => this.part(item.sendId, at, { part }), this.over.signal);
        if (this.over.signal.aborted || !this.view.out.some((each) => each.sendId === item.sendId)) return "done";
        this.pictures.put(sent.id, file.blob!);
        this.part(item.sendId, at, { sent, part: 1 });
      }
      const fileIds = this.view.out.find((each) => each.sendId === item.sendId)?.files.map((file) => file.sent!.id);
      if (!fileIds) return "done";
      const line = await this.door.send({ sendId: item.sendId, text: item.text, ...(fileIds.length && { fileIds }) });
      lane.misses = 0;
      this.unlike(item.sendId);
      this.rows.set(line.id, item.sendId);
      this.set({
        feed: takeOwn(this.view.feed, line),
        out: this.view.out.filter((each) => each.sendId !== item.sendId),
      });
      return "done";
    } catch (error) {
      const why = waitOf(error);
      if (why) return why === "busy" ? "busy" : "silent";
      if (doorCode(error) === "ended") this.end("link");
      else this.fail(item.sendId, lane);
      return "done";
    }
  }

  private part(sendId: string, at: number, next: Partial<OutFile>): void {
    const item = this.view.out.find((each) => each.sendId === sendId);
    if (item) this.change(sendId, { files: item.files.map((file, i) => (i === at ? { ...file, ...next } : file)) });
  }

  openFile = (fileId: string, how?: "open" | "play") => this.door.open(fileId, how);
}

/** Pictures come with the key in the header, so an <img> gets them as a blob's address. */
export class Pictures {
  private readonly load: (path: string) => Promise<Blob>;
  private readonly kept = new Map<string, Promise<string>>();
  constructor(load: (path: string) => Promise<Blob>) {
    this.load = load;
  }

  get(path: string): Promise<string> {
    let kept = this.kept.get(path);
    if (!kept) {
      kept = this.load(path).then((blob) => {
        if (!blob.type.startsWith("image/") || blob.type.includes("svg")) throw new DoorError("type");
        return URL.createObjectURL(blob);
      });
      kept.catch(() => { if (this.kept.get(path) === kept) this.kept.delete(path); });
      this.kept.set(path, kept);
    }
    return kept;
  }

  put(fileId: string, blob: Blob): void {
    if (!blob.type.startsWith("image/")) return;
    this.remove(`files/${fileId}`);
    this.kept.set(`files/${fileId}`, Promise.resolve(URL.createObjectURL(blob)));
  }

  remove(path: string): void {
    this.kept.get(path)?.then((url) => URL.revokeObjectURL(url), () => {});
    this.kept.delete(path);
  }

  drop(): void {
    for (const path of this.kept.keys()) this.remove(path);
  }
}
