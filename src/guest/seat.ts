import { type VisitorFile, VISITOR_KEY_RE, VISITOR_LINK_RE, VISITOR_SHORT_RE } from "../../shared/visitors";

export type GuestLink = { id: string; secret: string } | { id: string; link: string };
/** What this browser keeps under a link's id. Without a key only the host's name is left, for the words after the end. */
export interface Seat { key?: string; host: string; group: string; me?: { id: string; name: string } }

export function readLink(hash: string): GuestLink | null {
  const link = hash.replace(/^#/, "");
  if (VISITOR_SHORT_RE.test(link)) return { id: link, link };
  const found = VISITOR_LINK_RE.exec(link);
  return found && { id: found[1]!, secret: found[2]! };
}

// Some in-app browsers block storage: the seat then lasts as long as the page.
const held = new Map<string, string>();

export function read(name: string): string | null {
  try {
    return held.get(name) ?? localStorage.getItem(name);
  } catch {
    return held.get(name) ?? null;
  }
}

export function keep(name: string, value: string | null): void {
  held.delete(name);
  try {
    if (value === null) localStorage.removeItem(name);
    else localStorage.setItem(name, value);
  } catch {
    if (value !== null) held.set(name, value);
  }
}

const seatName = (link: GuestLink) => `wink-guest:${link.id}`;
const draftName = (link: GuestLink) => `wink-guest-draft:${link.id}`;
const unsentName = (link: GuestLink) => `wink-guest-unsent:${link.id}`;

export function readSeat(link: GuestLink): Seat | null {
  try {
    const seat = JSON.parse(read(seatName(link)) ?? "null") as Seat | null;
    return seat && (seat.key === undefined || VISITOR_KEY_RE.test(seat.key)) ? seat : null;
  } catch {
    return null;
  }
}

export const keepSeat = (link: GuestLink, seat: Seat) => keep(seatName(link), JSON.stringify(seat));

export function forgetKey(link: GuestLink): void {
  const seat = readSeat(link);
  keep(draftName(link), null);
  keep(unsentName(link), null);
  if (seat) keepSeat(link, { host: seat.host, group: seat.group });
}

export const readDraft = (link: GuestLink) => read(draftName(link)) ?? "";
export const keepDraft = (link: GuestLink, text: string) => keep(draftName(link), text || null);

export function followDraft(link: GuestLink, change: (before: string, after: string) => void) {
  const key = draftName(link);
  const changed = (event: StorageEvent) => {
    if (event.key === key) change(event.oldValue ?? "", event.newValue ?? "");
  };
  window.addEventListener("storage", changed);
  return () => window.removeEventListener("storage", changed);
}

/** A sent line the door has not answered yet. An in-app browser drops the page when it likes, and with it the files that are not up: `lost` names them. */
export interface Unsent { sendId: string; text: string; at: number; files?: VisitorFile[]; lost?: string[] }
export function readUnsent(link: GuestLink): Unsent[] {
  try {
    return JSON.parse(read(unsentName(link)) ?? "[]") as Unsent[];
  } catch {
    return [];
  }
}
const keepUnsent = (link: GuestLink, lines: Unsent[]) => keep(unsentName(link), lines.length ? JSON.stringify(lines) : null);

/** What any page can send: the door writes an id once. */
export const readWaiting = (link: GuestLink) => readUnsent(link).filter((line) => !line.lost);

const lockName = (sendId: string) => `wink-guest-line:${sendId}`;

/** The browser gives the lock back when the page that holds a line's files is gone. */
function holdLine(sendId: string, ready: () => void): () => void {
  let free = () => {};
  const sent = new Promise<void>((done) => { free = done; });
  navigator.locks.request(lockName(sendId), () => {
    ready();
    return sent;
  }).catch(ready);
  return free;
}

/** Two tabs of one link share the list, so each takes out only what it held itself. */
export function unsentKeeper(link: GuestLink): (lines: Unsent[]) => void {
  const held = new Set(readWaiting(link).map((line) => line.sendId));
  const locks = new Map<string, () => void>();
  const pending = new Set<string>();
  let latest: Unsent[] = [];
  const save = () => keepUnsent(link, [...readUnsent(link).filter((line) => !held.has(line.sendId)), ...latest.filter((line) => !line.lost || !pending.has(line.sendId))]);
  return (lines) => {
    latest = lines;
    const files = new Set(lines.filter((line) => line.lost).map((line) => line.sendId));
    for (const { sendId } of lines) held.add(sendId);
    // Another tab can see a storage event before this tab has the lock.
    for (const id of files) if (navigator.locks && !locks.has(id)) {
      pending.add(id);
      locks.set(id, holdLine(id, () => {
        if (pending.delete(id)) save();
      }));
    }
    save();
    for (const [id, free] of locks) if (!files.has(id)) {
      locks.delete(id);
      pending.delete(id);
      free();
    }
  };
}

/** The words of a line go back into the box once no open page holds its files. */
export function backToBox(link: GuestLink, back: (words: string, names: string[]) => void) {
  const waiting = new Set<string>();
  const check = () => {
    for (const { sendId, lost } of readUnsent(link)) {
      if (!lost || waiting.has(sendId)) continue;
      waiting.add(sendId);
      if (navigator.locks) navigator.locks.request(lockName(sendId), () => take(sendId)).catch(() => take(sendId));
      else take(sendId);
    }
  };
  const take = (sendId: string) => {
    if (!waiting.delete(sendId)) return;
    const all = readUnsent(link);
    const line = all.find((each) => each.sendId === sendId && each.lost);
    if (!line) return;
    keepDraft(link, [line.text, readDraft(link)].filter(Boolean).join("\n"));
    keepUnsent(link, all.filter((each) => each !== line));
    back(line.text, line.lost!);
  };
  const changed = (event: StorageEvent) => {
    if (event.key === unsentName(link) && navigator.locks) check();
  };
  check();
  window.addEventListener("storage", changed);
  return () => {
    waiting.clear();
    window.removeEventListener("storage", changed);
  };
}

const THEME = "wink-guest-theme";
export type Theme = "dark" | "light";
const light = () => matchMedia("(prefers-color-scheme: light)");
const watching = new Set<() => void>();

export function readTheme(): Theme {
  const kept = read(THEME);
  if (kept === "dark" || kept === "light") return kept;
  return light().matches ? "light" : "dark";
}

export function onTheme(turned: () => void): () => void {
  watching.add(turned);
  return () => void watching.delete(turned);
}

export function pickTheme(theme: Theme): void {
  keep(THEME, theme);
  showTheme();
}

/** Until the guest picks one, the page turns with the phone, also while it is open. */
export function followTheme(): void {
  showTheme();
  light().addEventListener("change", showTheme);
}

function showTheme(): void {
  const theme = readTheme();
  document.documentElement.dataset.theme = theme;
  for (const turned of watching) turned();
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    meta.removeAttribute("media");
    meta.content = theme === "light" ? "#f8f9fb" : "#0b0e19";
  }}
