import type { ReplayMessage } from "./turn-context.ts";

interface ReplayRoom {
  room: number;
  chars?: number;
  line: (row: ReplayMessage, body: string, at: number) => string;
  cost: (text: string) => number;
  gap: (count: number) => string;
  /** the caller cuts no line, so a report too long for the room is passed over */
  whole?: boolean;
}

interface PickedLine { at: number; text: string }

/** Two cuts, both newest first. A report can be newer than the last answer. */
export function replayExchanges(rows: readonly ReplayMessage[], { room, chars = Infinity, line, cost, gap, whole }: ReplayRoom) {
  const picks: PickedLine[] = [];
  const quotes = new Map<string, { cost: number; chars: number }>();
  let savings = 0;
  let shorter = 0;
  const charge = (text: string, sign = 1) => {
    room -= sign * cost(text);
    chars -= sign * (text.length + 1);
  };
  const read = (at: number) => {
    const row = rows[at]!;
    const text = line(row, row.withoutQuote ?? row.text, at);
    charge(text);
    // A source has to pay for the words it restores in every later reply.
    if (row.replyToId && row.withoutQuote) {
      const full = line(row, row.text, at);
      const extra = quotes.get(row.replyToId) ?? { cost: 0, chars: 0 };
      const difference = cost(full) - cost(text);
      const length = full.length - text.length;
      extra.cost += difference;
      extra.chars += length;
      savings -= Math.min(0, difference);
      shorter -= Math.min(0, length);
      quotes.set(row.replyToId, extra);
    }
    const extra = quotes.size && row.id && quotes.get(row.id);
    if (extra) {
      room -= extra.cost;
      chars -= extra.chars;
    }
    return { at, text };
  };

  // Reports newer than the last request leave its exchange the room it needs.
  const held = { room: 0, chars: 0 };
  const hold = (at: number, sign = 1) => {
    const row = rows[at]!;
    const text = `${line(row, row.withoutQuote ?? row.text, at)}\n${gap(1)}`;
    held.room += sign * cost(text);
    held.chars += sign * (text.length + 1);
  };
  const asked = whole ? rows.findLastIndex((row) => row.role === "user" && !row.helper) : -1;
  for (let at = asked; at >= 0 && at < rows.length; at++) if (!rows[at]!.helper && !rows[at]!.report) hold(at);

  const first = rows.findIndex((row) => row.role === "user" && !row.helper);
  let count = 0;
  let spare = 0;
  let free = 0;
  let next = rows.length;
  let dated = false;
  for (let at = rows.length - 1; at >= 0; at--) {
    const row = rows[at]!;
    dated ||= !!row.day;
    if (row.helper) continue;
    if (whole && row.report) {
      const text = `${line(row, row.withoutQuote ?? row.text, at)}\n${gap(1)}\n${gap(1)}`;
      if (cost(text) > room - held.room || text.length + 1 > chars - held.chars) continue;
    } else if (asked >= 0 && at >= asked) hold(at, -1);
    if (next > at + 1) {
      const marker = gap(next - at - 1);
      const only = next === at + 2 && rows[at + 1]!;
      // A folded tool run can be shorter than the line that would replace it.
      if (only && !only.replyToId && only.text.length < marker.length && cost(line(only, only.text, at + 1)) <= cost(marker)) picks.push(read(at + 1));
      else charge(marker);
    }
    picks.push(read(at));
    if (room + savings < 0 || chars + shorter < 0) break;
    next = at;
    // Never reach past a correction whose answer would be left out. An older answer may stand first, a summary may not.
    if (row.role !== "user" && (!count || at < first)) continue;
    const head = at ? gap(at) : "";
    const left = room - (head ? cost(head) : 0);
    const rest = chars - (head ? head.length + 1 : 0);
    if (left < 0 || rest < 0) continue;
    count = picks.length;
    spare = left;
    free = rest;
  }
  if (!count) return;
  const top = picks[count - 1]!.at;
  const reports: PickedLine[] = [];
  room = spare;
  chars = free;
  next = rows.length;
  for (let i = 0; i < count && room >= 0 && chars >= 0; i++) {
    const start = picks[i]!.at;
    while (--next > start) {
      charge(gap(next - start), -1);
      if (next > start + 1) charge(gap(next - start - 1));
      const report = read(next);
      if (room < 0 || chars < 0) break;
      reports.push(report);
    }
  }

  const kept: ReplayMessage[] = [];
  const seen = quotes.size ? new Set<string>() : undefined;
  next = 0;
  while (count || reports.length) {
    const chat = count && (!reports.length || picks[count - 1]!.at < reports.at(-1)!.at);
    const { at, text } = chat ? picks[--count]! : reports.pop()!;
    const row = rows[at]!;
    const body = row.replyToId && row.withoutQuote && seen?.has(row.replyToId) ? line(row, row.text, at) : text;
    let prefix = "";
    if (at > next) {
      prefix = gap(at - next) + "\n";
      if (!row.day && (dated || !next)) {
        for (let i = at - 1; i >= next; i--) {
          const day = rows[i]!.day;
          if (day) { prefix += day; break; }
        }
      }
    }
    kept.push({ role: row.role, text: prefix + body });
    if (row.id) seen?.add(row.id);
    next = at + 1;
  }
  if (next < rows.length) kept.at(-1)!.text += "\n" + gap(rows.length - next);
  return { first: top, newest: next === rows.length, kept };
}
