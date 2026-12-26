// Which of a bot's notes ride in its prompt: MEMORY.md, past the load budget its top and its last lines, then for the owner's own
// turns the newest of the notes that are left, also those kept beside it. It only reads: a note left out stays in its file, where recall finds it.

const DAY_MS = 86_400_000;
/** Notes stamped in the 30 days up to the newest stamp load on top of the budget, the newest first, up to this many bytes. */
const RECENT_DAYS = 30;
export const RECENT_MAX_BYTES = 12_000;
/** This last share of the budget goes to the file's last lines: notes are added at the bottom. */
const NEWEST_SHARE = 0.25;

const DATED = /\b(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b|\b(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/g;
const STAMP = /\(noted (\d{4}-\d{2}-\d{2})\)[\s|]*$/;
const FIRST_WORD = /(?<![\p{L}\p{N}])[-+]\p{N}[\p{L}\p{N}']*|[\p{L}\p{N}']+/u;
// what joins two words stays, so "red-blue" and "red/blue" are two folders
const NOTE_WORDS = new RegExp(`(?:${FIRST_WORD.source})(?:[^\\s\\p{L}\\p{N}']+[\\p{L}\\p{N}']+)*`, "gu");
const HEADING = /^ {0,3}(#{1,6})(?:\s|$)/;
const ITEM = /^\s*(?:[-*+]|(\d{1,9})[.)])\s/;
const ROW = /^ {0,3}\|/;
const ROW_RULE = /^ {0,3}\|[\s|:-]+$/;

export const localDay = (at: number) => new Date(at).toLocaleDateString("sv-SE");

/** Every date a note names, as YYYY-MM-DD; a month and day alone is the latest such day up to `today`. */
export function datesIn(text: string, today: string): string[] {
  return [...text.matchAll(DATED)].map((match) => {
    if (match[1]) return `${match[1]}-${match[2]}-${match[3]}`;
    const date = `${today.slice(0, 4)}-${match[4]}-${match[5]}`;
    return date > today ? `${Number(today.slice(0, 4)) - 1}${date.slice(4)}` : date;
  });
}

/** A note is the same fact only in the same words, whenever it was noted. */
export const noteKey = (line: string) => (line.replace(STAMP, "").toLowerCase().match(NOTE_WORDS) ?? []).join(" ");

/** Tells for a line whether it says one of these facts, by its first word before the rest: keys for every line of a long file would hold the server up. */
function saysOneOf(keys: ReadonlySet<string>): (line: string) => boolean {
  const first = (text: string) => FIRST_WORD.exec(text)?.[0] ?? "";
  const firsts = new Set([...keys].map(first));
  return (line) => firsts.has(first(line.toLowerCase())) && keys.has(noteKey(line));
}

export const newestOf = (dates: string[]) => dates.reduce((newest, date) => (date > newest ? date : newest), "");
const span = (at: number, end: number) => Array.from({ length: end - at }, (_, index) => at + index);

/** at..end: the note's own lines; needs: the heading and lead-in lines above that it is read under. */
export type DeskNote = { at: number; end: number; needs: number[] };

// past the last line of a fence or comment opening at `at`; one that never closes is an ordinary line
function closedAt(lines: string[], at: number): number | undefined {
  // an info string with a backtick is inline code, not a fence
  const fence = /^\s*(`{3,}(?!.*`)|~{3,})/.exec(lines[at]!)?.[1];
  if (!fence && !/^\s*<!--/.test(lines[at]!)) return undefined;
  const close = fence ? new RegExp(`^\\s*${fence[0]}{${fence.length},}\\s*$`) : /-->/;
  for (let end = fence ? at + 1 : at; end < lines.length; end++) if (close.test(lines[end]!)) return end + 1;
  return undefined;
}

/** The file as notes: a bullet, a numbered list, a paragraph, a table row or a heading, each with every line that belongs to it. */
export function deskNotes(lines: string[]): DeskNote[] {
  const notes: DeskNote[] = [];
  let under: Array<{ level: number; at: number }> = [];
  // what a list or table is read under: the paragraph right above it, and a table's header
  let lead: number[] = [];
  let open: { note: DeskNote; kind: "item" | "text" | "row"; indent: number; numbered: boolean } | undefined;
  let gap = false;
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at]!;
    if (!line.trim()) {
      gap = true;
      continue;
    }
    const heading = HEADING.exec(line)?.[1];
    const indent = line.length - line.trimStart().length;
    const item = ITEM.exec(line);
    const kind = item ? "item" : ROW.test(line) ? "row" : "text";
    // a numbered list is one note: a step alone can mislead
    const inside = open?.kind === "item" && (indent > open.indent || (open.numbered && indent === open.indent && Boolean(item?.[1])));
    const closed = heading ? undefined : closedAt(lines, at);
    // A paragraph between lists can introduce the second without a blank line after the first.
    if (open?.kind === "item" && !inside && !closed && kind === "text" && !gap) {
      let next = at + 1;
      while (lines[next]?.trim() && !ITEM.test(lines[next]!) && !ROW.test(lines[next]!) && !HEADING.test(lines[next]!)) next++;
      if (ITEM.test(lines[next] ?? "") || ROW.test(lines[next] ?? "") || /[:：]\s*$/.test(line)) open = undefined;
    }
    if (heading) {
      under = under.filter(({ level }) => level < heading.length);
      notes.push({ at, end: at + 1, needs: under.map((above) => above.at) });
      under.push({ level: heading.length, at });
      open = undefined;
    } else if (open && (closed || inside || (kind === "text" && open.kind !== "row" && !gap))) {
      open.note.end = closed ?? at + 1;
    } else {
      const more = open?.kind === kind && (kind === "item" || !gap);
      if (!more) lead = open?.kind === "text" && kind !== "text" ? span(open.note.at, open.note.end) : [];
      const table = kind === "row" && !more && ROW_RULE.test(lines[at + 1] ?? "");
      const note = { at, end: closed ?? at + (table ? 2 : 1), needs: [...under.map((above) => above.at), ...lead] };
      if (table) lead = [...lead, at, at + 1];
      notes.push(note);
      open = { note, kind, indent, numbered: Boolean(item?.[1]) };
    }
    if (open) at = Math.max(at, open.note.end - 1);
    gap = false;
  }
  return notes;
}

/** The newest day a note is stamped with, "" without one. A day that does not exist or is still to come (a wrong clock, a typo) is none. */
function dayOf(lines: string[], at: number, end: number, today: string): string {
  let newest = "";
  for (let index = at; index < end; index++) {
    const day = STAMP.exec(lines[index]!)?.[1];
    if (day && day > newest && day <= today && isDay(day)) newest = day;
  }
  return newest;
}

// a long file names few days many times
const realDays = new Map<string, boolean>();
function isDay(day: string): boolean {
  let real = realDays.get(day);
  if (real === undefined) {
    const at = new Date(`${day}T00:00:00Z`);
    real = !Number.isNaN(at.getTime()) && at.toISOString().startsWith(day);
    realDays.set(day, real);
  }
  return real;
}

/** The first whole lines of `raw` within the budget; only a lone line over it is cut inside. */
function headOf(raw: string, maxLines: number, maxBytes: number) {
  let truncated = false;
  let text = raw;
  const lines = text.split("\n");
  if (lines.length > maxLines) {
    text = lines.slice(0, maxLines).join("\n");
    truncated = true;
  }
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    text = Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8");
    // a multi-byte character sliced in half decodes as U+FFFD — drop it
    text = text.replace(/\uFFFD+$/, "");
    // end on the last whole line; only a lone line over budget stays cut mid-line
    const lastBreak = text.lastIndexOf("\n");
    if (lastBreak > 0) text = text.slice(0, lastBreak).trimEnd();
    truncated = true;
  }
  return { text, truncated };
}

/** `text` is the head; past the budget, `newest` holds the last lines and `cut` counts the older lines between them that do not load. */
export type BudgetWindow = { text: string; truncated: boolean; newest?: string; cut?: number };

/** Where the last lines start that load whatever the length. */
function newestFrom(all: string[], maxLines: number, maxBytes: number): number {
  const end = all.at(-1) === "" ? all.length - 1 : all.length;
  const size = (line: string) => Buffer.byteLength(line, "utf8") + 1;
  let from = end;
  let newestBytes = 0;
  while (from > 0 && end - from < maxLines * NEWEST_SHARE && newestBytes + size(all[from - 1]!) <= maxBytes * NEWEST_SHARE) newestBytes += size(all[--from]!);
  return from;
}

/** What a prompt can hold past the budget. */
type Load = { lines: number; bytes: number };

/** The top of MEMORY.md and its last lines, as every version since 1.0.350 loads them, then with `load` the lines right above the last ones while they fit. */
export function windowOf(raw: string, maxLines: number, maxBytes: number, load?: Load): BudgetWindow {
  const whole = headOf(load ? raw.replace(/\n$/, "") : raw, load?.lines ?? maxLines, load?.bytes ?? maxBytes);
  if (!whole.truncated) return { text: raw, truncated: false };
  const all = raw.split("\n");
  const end = all.at(-1) === "" ? all.length - 1 : all.length;
  const size = (line: string) => Buffer.byteLength(line, "utf8") + 1;
  let from = newestFrom(all, maxLines, maxBytes);
  const newestBytes = all.slice(from, end).reduce((sum, line) => sum + size(line), 0);
  const { text } = headOf(all.slice(0, from).join("\n"), maxLines - (end - from), maxBytes - newestBytes);
  const top = text.split("\n").length;
  // nothing between them: a full file whose last line ends in a break loses nothing
  if (from === end || from <= top) return whole;
  if (load) for (let room = load.bytes - size(text) - newestBytes; from > top + 1 && top + end - from < load.lines && (room -= size(all[from - 1]!)) >= 0;) from--;
  return { text, truncated: true, newest: all.slice(from, end).join("\n"), cut: from - top };
}

export type Desk = { text: string; at: ReadonlySet<number>; hidden: number; cut: boolean };

/** What the owner's own turns load of MEMORY.md and of `side`, the rows beside it under their heading: the text, the lines on it and how many notes are not.
 * A line of the window never makes room for another. `cut`: a lone line over the budget, loaded in part. `load` as in windowOf. */
export function deskOf(main: string, maxLines: number, maxBytes: number, now: number, side = "", recentBytes = RECENT_MAX_BYTES, heldSide?: ReadonlySet<string>, load?: Load): Desk {
  const window = windowOf(main, maxLines, maxBytes, load);
  const own = main.split("\n").length;
  if (!window.truncated && !side) return { text: main, at: new Set(span(0, own)), hidden: 0, cut: false };
  // below MEMORY.md, under the heading they start with
  const gap = main.endsWith("\n") ? "\n" : "\n\n";
  const lines = (side ? `${main}${gap}${side}` : main).split("\n");
  const beside = own + gap.length - 1;
  const end = lines[own - 1] === "" ? own - 1 : own;
  const placed = ({ text, newest }: BudgetWindow) => {
    const head = text.split("\n");
    const at = head.length - 1;
    const cut = head[at]!.trimEnd() === lines[at]!.trimEnd() ? undefined : { at, text: head[at]! };
    const on = new Set([...span(0, head.length), ...(newest === undefined ? [] : span(end - newest.split("\n").length, end))]);
    if (cut) on.delete(cut.at);
    return { on, cut };
  };
  const { on: wide, cut } = placed(window);
  // the dated notes are picked beside the budget's own window: room the wider one saves could go to a long note and cost a short one its place
  const { on, cut: short } = load && recentBytes > 0 ? placed(windowOf(main, maxLines, maxBytes)) : { on: wide, cut };
  const notes = deskNotes(lines);
  const missing = ({ at, end }: DeskNote) => {
    for (let index = at; index < end; index++) if (!on.has(index) && lines[index]!.trim()) return true;
    return false;
  };
  // never more than its bytes, and far cheaper to add up for a long file
  const letters = ({ at, end }: DeskNote) => {
    let sum = 0;
    for (let index = at; index < end; index++) if (!on.has(index)) sum += lines[index]!.length + 1;
    return sum;
  };
  if (recentBytes > 0) {
    const today = localDay(now);
    let room = recentBytes;
    // the lines it is read under come with it, each with the blank line above it
    const add = (note: DeskNote) => {
      if (letters(note) > room) return;
      const { at, end, needs } = note;
      const more = new Set([...needs, ...span(at, end)].flatMap((index) => (index && !lines[index - 1]!.trim() ? [index - 1, index] : [index])).filter((index) => !on.has(index)));
      const total = [...more].reduce((sum, index) => sum + Buffer.byteLength(lines[index]!, "utf8") + 1, 0);
      if (total > room) return;
      for (const index of more) on.add(index);
      room -= total;
    };
    const underHeadings = () => {
      for (const note of notes) {
        if (!note.needs.some((index) => !on.has(index))) continue;
        if (on.has(note.at)) add({ ...note, end: note.at });
        else if (on.has(note.end - 1)) add(note);
        else continue;
        if (note.needs.some((index) => !on.has(index))) for (let i = note.at; i < note.end; i++) on.delete(i);
      }
    };
    underHeadings();
    const dated = notes.flatMap((note) => {
      const day = dayOf(lines, note.at, note.end, today);
      return day ? [{ note, day }] : [];
    });
    const newest = newestOf(dated.map(({ day }) => day));
    const monthTo = (day: string) => new Date(Date.parse(day) - RECENT_DAYS * DAY_MS).toISOString().slice(0, 10);
    const since = newest && monthTo(newest);
    // Midnight ages a row out of fresh starts, but the open chat still holds it.
    const sideSince = monthTo(today);
    const recent = dated.filter(({ note, day }) => {
      if (note.at === short?.at || !missing(note)) return false;
      return note.at > beside ? day >= sideSince || heldSide?.has(lines[note.at]!) : day >= since;
    }).flatMap(({ note, day }) => {
      if (note.end === note.at + 1) return [{ note, day }];
      const all = span(note.at, note.end);
      if (all.reduce((sum, index) => sum + Buffer.byteLength(lines[index]!, "utf8") + 1, 0) <= recentBytes) return [{ note, day }];
      // one too long for the room goes line by line, each read under its first
      return all.filter((index) => lines[index]!.trim()).map((at) => ({ note: { at, end: at + 1, needs: at === note.at ? note.needs : [...note.needs, note.at] }, day: dayOf(lines, at, at + 1, today) || day }));
    });
    for (const { note } of recent.sort((a, b) => (a.day === b.day ? b.note.at - a.note.at : a.day < b.day ? 1 : -1))) add(note);
    if (load) {
      for (const index of wide) on.add(index);
      underHeadings();
    }
  }
  const shown = [...on, ...(cut ? [cut.at] : [])].sort((a, b) => a - b).map((index) => (index === cut?.at ? cut.text : lines[index]!)).join("\n");
  const text = cut ? shown : (main.trim() ? shown : shown.trimStart()).trimEnd();
  const left = notes.filter((note) => note.at !== beside && missing(note));
  // a lone line cut inside is told as a cut, not as a note that is missing
  const hidden = left.length === 1 && left[0]!.at === cut?.at ? 0 : left.length;
  return { text, at: on, hidden, cut: Boolean(cut) };
}

/** Auto Notes rows, each with the lines under it, whose words `raw` does not hold. */
export function notedRows(text: string, raw: string): string[] {
  const lines = text.split("\n");
  const stamped = deskNotes(lines).filter(({ at }) => STAMP.test(lines[at]!));
  if (!stamped.length) return [];
  const has = new Set(raw.split("\n").filter(saysOneOf(new Set(stamped.map(({ at }) => noteKey(lines[at]!))))).map(noteKey));
  const shown = new Set<number>();
  return stamped.filter(({ at }) => !has.has(noteKey(lines[at]!))).flatMap(({ at, end, needs }) => {
    const above = needs.filter((index) => !shown.has(index));
    for (const index of above) shown.add(index);
    return [...above.map((index) => lines[index]!), lines.slice(at, end).join("\n").trimEnd()];
  });
}
