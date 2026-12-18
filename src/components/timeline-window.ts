// Viewport windowing helpers for large Timelines so only the visible slice plus overscan mounts.

export const INLINE_MAX = 48;
export const WINDOW_EDGE_MIN = 3;
const OVERSCAN_VIEWPORTS = 1.25;
const TRIGGER_MARGIN_VIEWPORTS = 0.35;
const EDGE_HYSTERESIS = 4;

export interface WindowRange {
  start: number;
  end: number;
}

export interface PickSlot<R> {
  day: string;
  row: R;
  dayStart: boolean;
  index: number;
}

interface DaySection<R> {
  day: string;
  showHeading: boolean;
  slots: PickSlot<R>[];
}

interface PickRow {
  id: string;
  key: string;
  picked: string;
  picture?: unknown;
  over: readonly string[];
  said?: string;
  files: readonly string[];
  tweaks: readonly { said: string }[];
  older: readonly { id: string; said?: string }[];
}

interface DayBucket<R, P> {
  day: string;
  rows: readonly R[];
  problems?: readonly P[];
}

export function flattenPickSlots<R>(days: readonly { day: string; rows: readonly R[] }[]): PickSlot<R>[] {
  const out: PickSlot<R>[] = [];
  for (const day of days) {
    for (let i = 0; i < day.rows.length; i += 1) {
      out.push({ day: day.day, row: day.rows[i]!, dayStart: i === 0, index: out.length });
    }
  }
  return out;
}

export function slicePickSections<R>(slots: readonly PickSlot<R>[], start: number, end: number): DaySection<R>[] {
  const sections: DaySection<R>[] = [];
  const from = Math.max(0, start);
  const to = Math.min(slots.length, end);
  for (let i = from; i < to; i += 1) {
    const slot = slots[i]!;
    const last = sections.at(-1);
    if (last && last.day === slot.day) last.slots.push(slot);
    else sections.push({ day: slot.day, showHeading: slot.dayStart, slots: [slot] });
  }
  return sections;
}

export function estimatePickHeight(row: PickRow, dayStart: boolean, open: ReadonlySet<string>, compact = false): number {
  const left = compact ? (row.picture ? 220 : 145) : (row.picture ? 300 : 185);
  let notes = compact ? 0 : 112;
  if (row.said !== undefined) notes += Math.min(240, 44 + Math.ceil(row.said.length / 26) * 19);
  if (row.tweaks.length) notes += 38 + row.tweaks.length * 42;
  if (row.files.length) notes += 148;
  const gap = compact ? 18 : 56;
  let height = (compact ? left + notes : Math.max(left, notes)) + gap;
  if (dayStart) height += 38;
  for (const old of row.older) if (open.has(old.id)) height += compact ? 170 : 220;
  return height;
}

export function estimateDayHeight<R extends PickRow, P extends { steps: readonly unknown[] }>(
  day: DayBucket<R, P>,
  open: ReadonlySet<string>,
  phone: boolean,
): number {
  const picksH = day.rows.reduce((sum, row) => sum + estimatePickHeight(row, false, open, true), 0);
  const triesH = (day.problems ?? []).reduce((sum, each) => sum + (each.steps.length > 1 ? 52 + each.steps.length * 24 : 78) + 8, 0);
  const body = phone ? picksH + triesH + (picksH && triesH ? 32 : 0) : Math.max(picksH, triesH);
  return 44 + body;
}

export function sumRange(heights: readonly number[], from: number, to: number): number {
  let sum = 0;
  const end = Math.min(heights.length, to);
  for (let i = Math.max(0, from); i < end; i += 1) sum += heights[i]!;
  return sum;
}

/** First index whose bottom reaches `offset`, or `heights.length`. */
function indexAtOffset(heights: readonly number[], offset: number): number {
  if (offset <= 0) return 0;
  let acc = 0;
  for (let i = 0; i < heights.length; i += 1) {
    acc += heights[i]!;
    if (acc > offset) return i;
  }
  return heights.length;
}

export function computeWindow(
  heights: readonly number[],
  viewTop: number,
  viewBottom: number,
  padTop = 0,
  minEdge = WINDOW_EDGE_MIN,
  hysteresis = EDGE_HYSTERESIS,
): WindowRange {
  const n = heights.length;
  if (n === 0) return { start: 0, end: 0 };
  const span = Math.max(400, viewBottom - viewTop);
  const over = span * OVERSCAN_VIEWPORTS;
  const lo = Math.max(0, viewTop - padTop - over);
  const hi = Math.max(0, viewBottom - padTop + over);
  const visStart = Math.min(n - 1, indexAtOffset(heights, Math.max(0, viewTop - padTop)));
  const visEnd = Math.min(n, indexAtOffset(heights, Math.max(0, viewBottom - padTop)) + 1);
  const padEdge = minEdge + hysteresis;
  const start = Math.max(0, Math.min(indexAtOffset(heights, lo), visStart - padEdge));
  const end = Math.min(n, Math.max(indexAtOffset(heights, hi) + 1, visEnd + padEdge));
  return { start, end: Math.max(start + 1, end) };
}

export function windowCoversViewport(
  heights: readonly number[],
  current: WindowRange,
  viewTop: number,
  viewBottom: number,
  padTop = 0,
  minEdge = WINDOW_EDGE_MIN,
): boolean {
  const n = heights.length;
  if (current.start <= 0 && current.end >= n) return true;
  const span = Math.max(400, viewBottom - viewTop);
  const margin = span * TRIGGER_MARGIN_VIEWPORTS;
  const visStart = Math.min(n - 1, indexAtOffset(heights, Math.max(0, viewTop - padTop)));
  const visEnd = Math.min(n, indexAtOffset(heights, Math.max(0, viewBottom - padTop)) + 1);
  if (current.start > 0) {
    if (visStart - current.start < minEdge) return false;
    const mountedTop = padTop + sumRange(heights, 0, current.start);
    if (viewTop - mountedTop < margin) return false;
  }
  if (current.end < n) {
    if (current.end - visEnd < minEdge) return false;
    const mountedBottom = padTop + sumRange(heights, 0, current.end);
    if (mountedBottom - viewBottom < margin) return false;
  }
  return true;
}

/** Extend a desktop Tries day window to neighboring pick days so cross-day ink links stay joined across tries-only days. */
export function includePickNeighbors<R, P>(days: readonly DayBucket<R, P>[], range: WindowRange): WindowRange {
  let { start, end } = range;
  const n = days.length;
  if (n === 0 || start >= end) return range;
  let hasPick = false;
  for (let i = start; i < end; i += 1) {
    if (days[i]!.rows.length > 0) {
      hasPick = true;
      break;
    }
  }
  let prev = -1;
  if (start > 0 && days[start]!.rows.length === 0) {
    for (let i = start - 1; i >= 0; i -= 1) {
      if (days[i]!.rows.length > 0) { prev = i; break; }
    }
  }
  let next = -1;
  if (end < n && days[end - 1]!.rows.length === 0) {
    for (let i = end; i < n; i += 1) {
      if (days[i]!.rows.length > 0) { next = i; break; }
    }
  }
  if (hasPick) {
    if (prev >= 0) start = prev;
    if (next >= 0) end = next + 1;
  } else if (prev >= 0 && next >= 0) {
    start = prev;
    end = next + 1;
  }
  return { start, end };
}
