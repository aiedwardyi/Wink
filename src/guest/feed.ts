import type { VisitorFrame, VisitorLine, VisitorState } from "../../shared/visitors";
import type { Outgoing } from "./room";

/** The lines a page holds, in the host's order, each once. */
export interface Feed {
  state: VisitorState | null;
  lines: readonly VisitorLine[];
  more: boolean;
  /** The newest line a stream brought: the next one goes on from there. The answer to a send can bring the guest's own line before older ones that were missed. */
  seen?: number;
}

export const NO_FEED: Feed = { state: null, lines: [], more: false };

function merged(held: readonly VisitorLine[], fresh: readonly VisitorLine[]): readonly VisitorLine[] {
  if (!fresh.length) return held;
  if (!held.length || fresh[0]!.seq > held[held.length - 1]!.seq) {
    if (fresh.every((line, i) => !i || line.seq > fresh[i - 1]!.seq)) return [...held, ...fresh];
  }
  const bySeq = new Map([...held, ...fresh].map((line) => [line.seq, line]));
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

const newest = (lines: readonly VisitorLine[], seen?: number) => lines.reduce((high, { seq }) => Math.max(high, seq), seen ?? 0) || undefined;

/** The guest's own line, as the answer to its send. */
export const takeOwn = (feed: Feed, line: VisitorLine): Feed => ({ ...feed, lines: merged(feed.lines, [line]) });

export function takeFrame(feed: Feed, frame: Exclude<VisitorFrame, { kind: "ended" }>): Feed {
  switch (frame.kind) {
    case "open":
      if (frame.reset || !feed.lines.length) return { state: frame.state, lines: merged([], frame.lines), more: frame.more, seen: newest(frame.lines) };
      return { ...feed, state: frame.state, lines: merged(feed.lines, frame.lines), seen: newest(frame.lines, feed.seen) };
    case "line":
      return { ...feed, lines: merged(feed.lines, [frame.line]), seen: newest([frame.line], feed.seen) };
    case "state":
      return { ...feed, state: frame.state };
    case "deleted": {
      const gone = new Set(frame.files);
      return {
        ...feed,
        lines: feed.lines.map((line) => line.files?.some((file) => gone.has(file.id) && !file.deleted)
          ? { ...line, files: line.files.map((file) => (gone.has(file.id) ? { ...file, deleted: true as const } : file)) }
          : line),
      };
    }
  }
}

export const takeOlder = (feed: Feed, older: { lines: VisitorLine[]; more: boolean }): Feed =>
  ({ ...feed, lines: merged(feed.lines, older.lines), more: older.more });

export type Row =
  | { kind: "day"; key: string; at: number }
  | { kind: "line"; key: string; line: VisitorLine; own: boolean; named: boolean; last: boolean }
  | { kind: "out"; key: string; item: Outgoing };

const dayOf = (at: number) => new Date(at).toDateString();

/** What stands under each other: a day where one begins, a name where another starts to speak, the time where they stop. */
export function rowsOf({ lines, state }: Feed, out: readonly Outgoing[], sentAs: ReadonlyMap<string, string>): Row[] {
  const rows: Row[] = [];
  for (const [i, line] of lines.entries()) {
    const before = lines[i - 1];
    const after = lines[i + 1];
    const newDay = !before || dayOf(before.at) !== dayOf(line.at);
    if (newDay) rows.push({ kind: "day", key: `day-${line.seq}`, at: line.at });
    rows.push({
      kind: "line", key: sentAs.get(line.id) ?? line.id, line,
      own: line.author.id === state?.me.id,
      named: newDay || before.author.id !== line.author.id,
      last: !after || after.author.id !== line.author.id || dayOf(after.at) !== dayOf(line.at),
    });
  }
  return [...rows, ...out.filter((item) => !item.here).map((item) => ({ kind: "out" as const, key: item.sendId, item }))];
}
