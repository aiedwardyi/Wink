import { joinsAfter, type RoomJoin, type VisitorFrame, type VisitorLine, type VisitorLineMarks, type VisitorReaction, type VisitorState } from "../../shared/visitors";
import type { Outgoing } from "./room";

/** The lines a page holds, in the host's order, each once. */
export interface Feed {
  state: VisitorState | null;
  lines: readonly VisitorLine[];
  more: boolean;
  deleted?: ReadonlySet<string>;
  marks?: ReadonlyMap<string, readonly VisitorReaction[]>;
  /** The newest line a stream brought: the next one goes on from there. The answer to a send can bring the guest's own line before older ones that were missed. */
  seen?: number;
}

export const NO_FEED: Feed = { state: null, lines: [], more: false };

function markDeleted(lines: readonly VisitorLine[], gone?: ReadonlySet<string>): readonly VisitorLine[] {
  return !gone ? lines : lines.map((line) => line.files?.some((file) => gone.has(file.id) && !file.deleted)
    ? { ...line, files: line.files.map((file) => gone.has(file.id) ? { ...file, deleted: true as const } : file) }
    : line);
}

function merged({ lines: held, deleted }: Feed, incoming: readonly VisitorLine[]): readonly VisitorLine[] {
  const fresh = markDeleted(incoming, deleted);
  if (!fresh.length) return held;
  if (!held.length || fresh[0]!.seq > held[held.length - 1]!.seq) {
    if (fresh.every((line, i) => !i || line.seq > fresh[i - 1]!.seq)) return [...held, ...fresh];
  }
  const bySeq = new Map([...held, ...fresh].map((line) => [line.seq, line]));
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

const marked = (held: Feed["marks"], fresh: readonly VisitorLineMarks[] = []) => new Map([...(held ?? []), ...fresh.map(({ id, marks }) => [id, marks] as const)]);

/** One mark put on a line or taken back. */
export function mark(feed: Feed, id: string, { emoji, by }: VisitorReaction, on: boolean): Feed {
  const others = (feed.marks?.get(id) ?? []).filter((each) => each.emoji !== emoji || each.by.id !== by.id);
  return { ...feed, marks: marked(feed.marks, [{ id, marks: on ? [...others, { emoji, by }] : others }]) };
}

const newest = (lines: readonly VisitorLine[], seen?: number) => lines.reduce((high, { seq }) => Math.max(high, seq), seen ?? 0) || undefined;

/** The guest's own line, as the answer to its send. */
export const takeOwn = (feed: Feed, line: VisitorLine): Feed => ({ ...feed, lines: merged(feed, [line]) });

export function takeFrame(feed: Feed, frame: Exclude<VisitorFrame, { kind: "ended" }>): Feed {
  // A picture update outside this page cannot become the cursor for older lines.
  const first = feed.more ? feed.lines[0]?.seq ?? 0 : 0;
  switch (frame.kind) {
    case "open":
      if (frame.reset || !feed.lines.length) return { ...feed, state: frame.state, lines: merged({ ...feed, lines: [] }, frame.lines), more: frame.more, seen: newest(frame.lines) };
      return { ...feed, state: frame.state, lines: merged(feed, frame.lines.filter((line) => line.seq >= first)), seen: newest(frame.lines, feed.seen) };
    case "line":
      if (frame.line.seq < first) return feed;
      return { ...feed, lines: merged(feed, [frame.line]), seen: newest([frame.line], feed.seen) };
    case "state":
      return { ...feed, state: frame.state };
    case "marks":
      return { ...feed, marks: marked(frame.reset ? undefined : feed.marks, frame.lines) };
    case "deleted": {
      const deleted = new Set([...(feed.deleted ?? []), ...frame.files]);
      return { ...feed, deleted, lines: markDeleted(feed.lines, deleted) };
    }
  }
}

export const takeOlder = (feed: Feed, older: { lines: VisitorLine[]; more: boolean; marks?: VisitorLineMarks[] }): Feed =>
  ({ ...feed, lines: merged(feed, older.lines), more: older.more, marks: marked(feed.marks, older.marks) });

export type Row =
  | { kind: "day"; key: string; at: number }
  | { kind: "join"; key: string; joins: RoomJoin[] }
  | { kind: "line"; key: string; line: VisitorLine; own: boolean; named: boolean; last: boolean }
  | { kind: "out"; key: string; item: Outgoing };

const dayOf = (at: number) => new Date(at).toDateString();

/** What stands under each other: a day where one begins, a name where another starts to speak, the time where they stop. */
export function rowsOf({ lines, state, more }: Feed, out: readonly Outgoing[], sentAs: ReadonlyMap<string, string>): Row[] {
  const rows: Row[] = [];
  const groups = joinsAfter(state?.joins ?? []);
  const arrivals = (id: string | null) => {
    const joins = groups.get(id);
    if (joins) rows.push({ kind: "join", key: `join-${joins[0]!.personId}`, joins });
  };
  if (!more) arrivals(null);
  for (const [i, line] of lines.entries()) {
    const before = lines[i - 1];
    const after = lines[i + 1];
    const newDay = !before || dayOf(before.at) !== dayOf(line.at);
    if (newDay) rows.push({ kind: "day", key: `day-${line.seq}`, at: line.at });
    rows.push({
      kind: "line", key: sentAs.get(line.id) ?? line.id, line,
      own: line.author.id === state?.me.id,
      named: newDay || before.author.id !== line.author.id || groups.has(before.id),
      last: !after || after.author.id !== line.author.id || dayOf(after.at) !== dayOf(line.at) || groups.has(line.id),
    });
    arrivals(line.id);
  }
  return [...rows, ...out.filter((item) => !item.here).map((item) => ({ kind: "out" as const, key: item.sendId, item }))];
}
