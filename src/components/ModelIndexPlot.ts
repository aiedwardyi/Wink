import type { Translate } from "@/lib/i18n";
import { runsFree, type ChartProvider, type ModelIndexPoint } from "@/lib/model-index";

export interface PhoneModel {
  model: string;
  label: string;
  provider: ChartProvider;
  rank: number;
  best: ModelIndexPoint;
  efforts: ModelIndexPoint[];
}

export type Spot = { x: number; y: number };
type Stop = Spot & { point: ModelIndexPoint; radius: number };
export type Segment = [Spot, Spot];

export function chartModels(rows: PhoneModel[]) {
  return rows.flatMap((row) => {
    const priced = row.efforts.filter((point) => point.cost !== undefined);
    if (!priced.length) return [];
    const dot = priced.reduce((top, point) => (point.score > top.score ? point : top));
    return [{ ...row, priced, dot }];
  });
}

/** Free has no place on a log scale: such a point stands at the left edge. */
export const plotCost = (point: ModelIndexPoint, [lo, hi]: [number, number]) => point.cost || 10 ** (lo + (hi - lo) * 0.03);
/** Its name says it there, since the axis cannot. */
export const freeNote = (model: string, t: Translate) => (runsFree(model) ? ` · ${t("modelIndex.free")}` : "");
/** A phone has no room for that note: its axis says Free, and the first price stays this far off. */
export const FREE_ROOM = 40;

type ChartModel = ReturnType<typeof chartModels>[number];
export type ChartSelection = {
  rows: ChartModel[];
  active?: ModelIndexPoint;
  onPick: (point: ModelIndexPoint | null) => void;
};

type Frame = { left: number; top: number; right: number; bottom: number };
export const BADGE = 8;

/** Align each connector with its badge before checking for collisions. */
export function alignLabel(at: Spot, x: number, y: number, w: number, h: number, frame: Frame) {
  const dx = Math.max(x - at.x, at.x - x - w, 0);
  const dy = Math.max(y - at.y, at.y - y - h, 0);
  if (dy > dx) {
    x = Math.min(frame.right - w, Math.max(frame.left, at.x - w + 4, Math.min(x, at.x - 4)));
  } else {
    y = Math.min(frame.bottom - h, Math.max(frame.top, at.y - h + 3, Math.min(y, at.y - 3)));
  }
  return { x, y };
}

/** Separate colliding marks by their painted sizes. Readouts always use the original measurements. */
export function dodge(spots: (Spot & { radius?: number })[], r = BADGE, frame?: Frame) {
  const out = spots.map((spot) => ({ ...spot }));
  for (let pass = 0; pass < 80; pass++) {
    let moved = false;
    for (let i = 0; i < out.length; i++) {
      for (let j = i + 1; j < out.length; j++) {
        const a = out[i]!;
        const b = out[j]!;
        const min = (a.radius ?? r) + (b.radius ?? r) + (a.radius || b.radius ? 1.5 : 4);
        if (Math.abs(b.x - a.x) >= min || Math.abs(b.y - a.y) >= min) continue;
        const gap = Math.hypot(b.x - a.x, b.y - a.y);
        if (gap >= min - 0.01) continue;
        const [ux, uy] = gap > 0.01 ? [(b.x - a.x) / gap, (b.y - a.y) / gap] : [Math.cos(j), Math.sin(j)];
        const push = (min - gap) / 2 + 0.01;
        [a.x, a.y, b.x, b.y] = [a.x - ux * push, a.y - uy * push, b.x + ux * push, b.y + uy * push];
        moved = true;
      }
    }
    if (frame) {
      for (const spot of out) {
        const radius = spot.radius ?? r;
        const x = Math.min(Math.max(spot.x, frame.left + radius), frame.right - radius);
        const y = Math.min(Math.max(spot.y, frame.top + radius), frame.bottom - radius);
        if (x !== spot.x || y !== spot.y) [spot.x, spot.y, moved] = [x, y, true];
      }
    }
    if (!moved) break;
  }
  return out;
}

export function spreadEfforts(at: Map<string, Spot>, badges: Set<string>, frame: Frame) {
  const keys = [...at.keys()];
  const positions = dodge(keys.map((key) => ({ ...at.get(key)!, radius: badges.has(key) ? undefined : 3.5 })), BADGE, frame);
  return new Map(keys.map((key, i) => [key, positions[i]!]));
}

export function effortSegments(tracks: Spot[][]): Segment[] {
  return tracks.flatMap((track) => track.slice(1).map((end, i): Segment => [track[i]!, end]));
}

/** Include half the dot stroke, excluding the selection ring and hover animation. */
export function effortRadius(badge: boolean, highlighted: boolean) {
  return badge ? BADGE + 1 : (highlighted ? 4.5 : 3.5) + 1.25 / 2;
}

/** Painted dots win, then the highlighted stroke, then other strokes. Keep the wider fallback for near misses. */
export function nearestEffort(at: Spot, tracks: Stop[][], preferred?: string, frame?: Frame): ModelIndexPoint | null {
  const inside = (p: Spot) => !frame || (p.x >= frame.left && p.x <= frame.right && p.y >= frame.top && p.y <= frame.bottom);
  if (!inside(at)) return null;
  const distance = (spot: Spot) => Math.hypot(spot.x - at.x, spot.y - at.y);
  let nearest: ModelIndexPoint | null = null;
  let reach = 22;
  let priority = 0;
  const consider = (point: ModelIndexPoint, gap: number, layer: number) => {
    if (layer > priority || (layer === priority && (gap < reach || (gap === reach && point.model === preferred)))) {
      nearest = point;
      reach = gap;
      priority = layer;
    }
  };
  for (const track of tracks) {
    for (const [i, stop] of track.entries()) {
      const gap = distance(stop);
      if (inside(stop)) consider(stop.point, gap, gap <= stop.radius ? 3 : 0);
      const start = track[i - 1];
      if (!start) continue;
      const dx = stop.x - start.x;
      const dy = stop.y - start.y;
      const length2 = dx * dx + dy * dy;
      if (!length2) continue;
      let t = ((at.x - start.x) * dx + (at.y - start.y) * dy) / length2;
      if (frame && (!inside(start) || !inside(stop))) {
        // Clip the parameter interval, keeping the original endpoints for effort selection.
        let lo = 0, hi = 1;
        for (const [origin, delta, min, max] of [[start.x, dx, frame.left, frame.right], [start.y, dy, frame.top, frame.bottom]] as const) {
          if (!delta) {
            if (origin < min || origin > max) hi = -1;
            continue;
          }
          const a = (min - origin) / delta, b = (max - origin) / delta;
          lo = Math.max(lo, Math.min(a, b));
          hi = Math.min(hi, Math.max(a, b));
        }
        if (lo >= hi) continue;
        t = Math.max(lo, Math.min(hi, t));
      }
      if (t <= 0 || t >= 1) continue;
      const lineGap = distance({ x: start.x + t * dx, y: start.y + t * dy });
      const active = stop.point.model === preferred;
      const layer = active && lineGap <= 3.5 / 2 ? 2 : lineGap <= 1 ? 1 : 0;
      consider(t < 0.5 ? start.point : stop.point, lineGap + 5, layer);
    }
  }
  return nearest;
}
