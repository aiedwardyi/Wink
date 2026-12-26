import { type VisitorFile, VISITOR_KEY_RE, VISITOR_LINK_RE } from "../../shared/visitors";

export interface GuestLink { id: string; secret: string }
/** What this browser keeps under a link's id. Without a key only the host's name is left, for the words after the end. */
export interface Seat { key?: string; host: string; group: string; me?: { id: string; name: string } }

export function readLink(hash: string): GuestLink | null {
  const found = VISITOR_LINK_RE.exec(hash.replace(/^#/, ""));
  return found && { id: found[1]!, secret: found[2]! };
}

// Some in-app browsers block storage: the seat then lasts as long as the page.
const held = new Map<string, string>();

function read(name: string): string | null {
  try {
    return localStorage.getItem(name) ?? held.get(name) ?? null;
  } catch {
    return held.get(name) ?? null;
  }
}

function keep(name: string, value: string | null): void {
  if (value === null) held.delete(name);
  else held.set(name, value);
  try {
    if (value === null) localStorage.removeItem(name);
    else localStorage.setItem(name, value);
  } catch {}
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
function holdLine(sendId: string): () => void {
  let free = () => {};
  const sent = new Promise<void>((done) => { free = done; });
  navigator.locks?.request(lockName(sendId), () => sent).catch(() => {});
  return free;
}

/** Two tabs of one link share the list, so each takes out only what it held itself. */
export function unsentKeeper(link: GuestLink): (lines: Unsent[]) => void {
  const held = new Set(readWaiting(link).map((line) => line.sendId));
  const locks = new Map<string, () => void>();
  return (lines) => {
    const files = new Set(lines.filter((line) => line.lost).map((line) => line.sendId));
    for (const id of files) if (!locks.has(id)) locks.set(id, holdLine(id));
    for (const { sendId } of lines) held.add(sendId);
    keepUnsent(link, [...readUnsent(link).filter((line) => !held.has(line.sendId)), ...lines]);
    for (const [id, free] of locks) if (!files.has(id)) {
      locks.delete(id);
      free();
    }
  };
}

/** The words of a line go back into the box once no open page holds its files. */
export function backToBox(link: GuestLink, back: (words: string, names: string[]) => void): void {
  for (const { sendId, lost } of readUnsent(link)) {
    if (!lost) continue;
    const take = () => {
      const all = readUnsent(link);
      const line = all.find((each) => each.sendId === sendId && each.lost);
      if (!line) return;
      keepDraft(link, [line.text, readDraft(link)].filter(Boolean).join("\n"));
      keepUnsent(link, all.filter((each) => each !== line));
      back(line.text, line.lost!);
    };
    if (navigator.locks) navigator.locks.request(lockName(sendId), take).catch(take);
    else take();
  }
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
  }
}
