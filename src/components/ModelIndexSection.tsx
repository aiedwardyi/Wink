// App settings → Model index (experimental): published benchmark scores
// against cost, per model and effort, so picking a model never needs a web
// search. Numbers come only from shared/model-index-data.ts; nothing is fetched.
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";
import { useStore } from "@/state/store";
import { localeTag, useI18n } from "@/lib/i18n";
import type { MessageKey } from "@/lib/i18n-catalog";
import { isPhone } from "@/lib/phone-swipe";
import { optionTypes } from "@/lib/shortcuts";
import { useBackLayer } from "@/lib/use-back-layer";
import { inZoom, zoomRange } from "@/lib/chart-zoom";
import { cornerPath, linePath, shift } from "@/lib/chart-glide";
import { useChartZoom } from "@/lib/use-chart-zoom";
import {
  CHART_PROVIDERS,
  chartProvider,
  formatCost,
  formatPrice,
  formatUsd,
  indexView,
  linearTicks,
  fitLogTicks,
  markUniverse,
  modelIndexToday,
  modelShapes,
  paretoFrontier,
  runsFree,
  scoredIndexes,
  winkCatalog,
  type ChartProvider,
  type ModelIndexPoint,
} from "@/lib/model-index";
import { MODEL_INDEX_SOURCES, type ModelIndexKey, type ModelPrice } from "../../shared/model-index-data.ts";
import "./ModelIndexSection.css";
import { alignLabel, BADGE, chartModels, effortRadius, effortSegments, FREE_ROOM, freeNote, nearestEffort, plotCost, spreadEfforts, type ChartSelection, type Segment, type Spot } from "./ModelIndexPlot";
import { ChartDetails, PhoneBadge, PROVIDER_NAME, PhoneChart, crosses, useFontLoads, PhoneRanked, PhoneSwitch, PhoneTabs, ProviderChips, bestValue, rankModels, seriesStyle } from "./ModelIndexPhone";
import { Segmented } from "./Segmented";

type View = "scatter" | "bars";
type Tab = Exclude<ModelIndexKey, "agentic">;
type Coding = "agentic" | "coding";
type Mark = ReturnType<typeof markUniverse>[number];
type Box = { x: number; y: number; w: number; h: number };
type Avoid = { dots: Spot[]; line: Spot[] };
type Hover = { key: string; box: Box; avoid?: Avoid };
type OnHover = (key: string | null, el?: Element, avoid?: Avoid) => void;
type Translate = ReturnType<typeof useI18n>["t"];

const INDEXES = scoredIndexes();
// Coding opens on Terminal-Bench and also offers FrontierCode.
const TABS = [...new Set(INDEXES.map((index): Tab => (index === "agentic" ? "coding" : index)))];
const CODING = (["agentic", "coding"] as const).filter((index) => INDEXES.includes(index));
const STALE_DAYS = 14;
const DAY_MS = 86_400_000;

const INDEX_KEY: Record<ModelIndexKey, MessageKey> = {
  intelligence: "modelIndex.index.intelligence",
  coding: "modelIndex.index.coding",
  agentic: "modelIndex.index.agentic",
  design: "modelIndex.index.design",
  security: "modelIndex.index.security",
  general: "modelIndex.index.general",
  legal: "modelIndex.index.legal",
  cost: "modelIndex.index.cost",
};

const AXIS_KEY: Record<ModelIndexKey, MessageKey> = {
  intelligence: "modelIndex.axis.intelligence",
  coding: "modelIndex.axis.coding",
  agentic: "modelIndex.axis.agentic",
  design: "modelIndex.axis.design",
  security: "modelIndex.axis.security",
  general: "modelIndex.axis.general",
  legal: "modelIndex.axis.legal",
  cost: "modelIndex.cost.hint",
};

// Each score's own run cost; Cost has none.
const COST_KEY = new Map<ModelIndexKey, MessageKey>([
  ["intelligence", "modelIndex.axis.cost"],
  ["coding", "modelIndex.axis.costCoding"],
  ["agentic", "modelIndex.axis.costAgentic"],
  ["design", "modelIndex.axis.costDesign"],
  ["security", "modelIndex.axis.costSecurity"],
  ["general", "modelIndex.axis.costGeneral"],
  ["legal", "modelIndex.axis.costLegal"],
]);

// The run-cost unit each benchmark prices in; the rest are per task.
const COST_UNIT_KEY: Partial<Record<ModelIndexKey, MessageKey>> = { design: "modelIndex.unit.page", security: "modelIndex.unit.test", legal: "modelIndex.unit.test" };

const BENCH_KEY = {
  agentic: "modelIndex.bench.terminalBench",
  coding: "modelIndex.bench.frontierCode",
} satisfies Record<Coding, MessageKey>;

const benchmarkVersion = (index: ModelIndexKey) => ({
  version: Object.values(MODEL_INDEX_SOURCES).find((source) => source.index === index)?.version ?? "",
});

const PERCENT = new Set<ModelIndexKey>(["coding", "agentic", "security", "legal"]);
const RATING = new Set<ModelIndexKey>(["general"]);

// Color names the lab; shape names the model within it.
const SHAPES = [
  "M-3 0a3 3 0 1 0 6 0a3 3 0 1 0-6 0z",
  "M-2.7-2.7h5.4v5.4h-5.4z",
  "M0-3.7L3.7 0L0 3.7L-3.7 0z",
  "M0-3.8L3.6 2.6H-3.6z",
  "M0 3.8L3.6-2.6H-3.6z",
  "M0-4.3L1.03-1.42L4.09-1.33L1.66 0.54L2.53 3.48L0 1.75L-2.53 3.48L-1.66 0.54L-4.09-1.33L-1.03-1.42z",
  "M-1.2-3.5h2.4v2.3h2.3v2.4h-2.3v2.3h-2.4v-2.3h-2.3v-2.4h2.3z",
  "M1.63-3.32L3.32-1.63L1.7 0L3.32 1.63L1.63 3.32L0 1.7L-1.63 3.32L-3.32 1.63L-1.7 0L-3.32-1.63L-1.63-3.32L0-1.7z",
];
const MODEL_SHAPE = modelShapes(SHAPES.length);
const shapeOf = (model: string) => SHAPES[MODEL_SHAPE.get(model) ?? 0]!;

const ROW = 26;
const CAPTION_LINE = 13;
const MARGIN = { top: 30, right: 16, bottom: 46, left: 44 };
// Every line keeps a fixed point count so CSS can morph its `d` between tabs.
const LINE_SLOTS = 6;
const FRONTIER_SLOTS = 16;
// Outlasts --mi-ease, so a leaving tick finishes its fade before it unmounts.
const LEAVE_MS = 600;

const color = (provider: string) => `var(--mi-${chartProvider(provider)})`;
const shortLabel = (label: string) => label.replace(/^Claude /, "");
const formatCostTick = (usd: number) => `$${usd}`;
const formatValue = (index: ModelIndexKey, point: ModelIndexPoint, priceText: (price?: ModelPrice) => string) =>
  index === "cost"
    ? priceText(point.price)
    : RATING.has(index)
      ? Math.round(point.score).toLocaleString("en-US")
      : `${point.score.toFixed(1)}${PERCENT.has(index) ? "%" : ""}`;
const formatInterval = (index: ModelIndexKey, { low, high }: { low: number; high: number }) =>
  `${low.toFixed(1)}-${high.toFixed(1)}${PERCENT.has(index) ? "%" : ""}`;
const unitOf = (index: ModelIndexKey) => (PERCENT.has(index) ? "%" : RATING.has(index) ? "elo" : "pts");
const formatTick = (unit: string, value: number) =>
  unit === "elo" ? value.toLocaleString("en-US") : `${value}${unit === "%" ? "%" : ""}`;
const overlaps = (a: Box, b: Box) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

const pad = <T,>(items: T[], slots: number) => Array.from({ length: Math.max(slots, items.length) }, (_, i) => items[Math.min(i, items.length - 1)]!);

let canvas: CanvasRenderingContext2D | null | undefined;
/** Label width in the live font; server rendering falls back to an estimate. */
function measurer(size = 10.5): (text: string) => number {
  canvas ??=
    typeof document !== "undefined" && typeof document.createElement === "function"
      ? document.createElement("canvas").getContext("2d")
      : null;
  const ctx = canvas;
  if (!ctx) return (text) => text.length * (size > 11 ? 7 : 6);
  // Skins set the app font on body; html keeps the browser default.
  ctx.font = `600 ${size}px ${getComputedStyle(document.body).fontFamily}`;
  return (text) => ctx.measureText(text).width;
}

function wrapLines(text: string, max: number, measure: (text: string) => number) {
  // A parenthesised group wraps as one word, so "(USD, log scale)" never splits.
  const words: string[] = [];
  for (const word of text.split(" ")) {
    const last = words[words.length - 1];
    if (last?.includes("(") && !last.includes(")")) words[words.length - 1] = `${last} ${word}`;
    else words.push(word);
  }
  const lines: string[] = [];
  for (const word of words) {
    const last = lines[lines.length - 1];
    if (last !== undefined && measure(`${last} ${word}`) <= max) lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  return lines;
}

function useSize(key?: string) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  const [height, setHeight] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      setWidth(Math.max(160, Math.round(entry.contentRect.width)));
      setHeight(Math.round(entry.contentRect.height));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [key]);
  return [ref, width, height] as const;
}

/** Items that just left, held at their last spot until their fade-out ends; ones a zoom moved off just go. */
function useLeaving<T extends { key: string }>(items: T[], zoom = ""): T[] {
  const last = useRef(items);
  const keys = items.map((item) => item.key).join("|");
  const [shown, setShown] = useState({ keys, zoom });
  const [leaving, setLeaving] = useState<T[]>([]);
  if (keys !== shown.keys || zoom !== shown.zoom) {
    const live = new Set(items.map((item) => item.key));
    setShown({ keys, zoom });
    setLeaving([...leaving, ...(zoom === shown.zoom ? last.current : [])].filter((item, i, all) => !live.has(item.key) && all.findIndex((other) => other.key === item.key) === i));
  }
  useLayoutEffect(() => {
    last.current = items;
  });
  useEffect(() => {
    if (!leaving.length) return;
    const timer = window.setTimeout(() => setLeaving([]), LEAVE_MS);
    return () => window.clearTimeout(timer);
  }, [leaving]);
  return leaving;
}

/** Live and leaving marks in one steady order: a mark React moves in the page loses its fade and blinks. */
function inOrder<T extends { key: string; whole: number }>(live: T[], leaving: T[]) {
  return [...live.map((item) => [item, true] as const), ...leaving.map((item) => [item, false] as const)]
    .sort(([a], [b]) => a.whole - b.whole || a.key.localeCompare(b.key));
}

function Shape({ model, provider }: { model?: string; provider?: string }) {
  const paint = provider ? color(provider) : "currentColor";
  return (
    <svg width="10" height="10" viewBox="-5 -5 10 10" aria-hidden className="shrink-0">
      <path d={model ? shapeOf(model) : SHAPES[0]} style={{ fill: paint }} />
    </svg>
  );
}

function Swatch({ provider }: { provider: string }) {
  return <span aria-hidden className="h-[3px] w-3 shrink-0 rounded-full" style={{ background: color(provider) }} />;
}


/**
 * Greedy, in priority order: eight spots hugging each anchor, then rings farther out
 * on a leader line; a label that fits nowhere is skipped. Names already on the chart go first and keep
 * their spot beside their mark (`kept`, offsets from it) while it still fits, so zooming does not reshuffle them.
 */
type Kept = Spot & { led: boolean };
function placeLabels(
  items: Array<{ id: string; text: string; anchors: Spot[] }>,
  taken: Box[],
  bounds: { left: number; top: number; right: number; bottom: number },
  measure: (text: string) => number,
  r = 3,
  paths: Segment[] = [],
  kept?: Map<string, Kept>,
) {
  const placed = [...taken];
  const leaders: Array<[Spot, Spot]> = [];
  const out = new Map<string, Spot & { anchor: Spot; leader?: [Spot, Spot] }>();
  const place = (item: (typeof items)[number], stay: boolean) => {
    const w = measure(item.text) + 2;
    const h = 15;
    const hug = () => item.anchors.flatMap((anchor) => {
      const { x, y } = anchor;
      const [side, corner] = [r + 6, r + 4];
      return [
        { x: x + side, y: y - h / 2 },
        { x: x - side - w, y: y - h / 2 },
        { x: x - w / 2, y: y - side - 1 - h },
        { x: x - w / 2, y: y + side + 1 },
        { x: x + corner, y: y - corner - h },
        { x: x - corner - w, y: y - corner - h },
        { x: x + corner, y: y + corner },
        { x: x - corner - w, y: y + corner },
      ].map((spot) => ({ ...spot, anchor }));
    });
    const end = item.anchors[0]!;
    const rings = () => [r + 14, r + 26, r + 40, r + 56].flatMap((reach) =>
      [0, -30, 30, -60, 60, -90, 90, -120, 120, -150, 150, 180].map((deg) => {
        const [cos, sin] = [Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180)];
        const x = end.x + cos * (reach + (w / 2) * Math.abs(cos)) - w / 2;
        const y = end.y + sin * (reach + (h / 2) * Math.abs(sin)) - h / 2;
        return { ...alignLabel(end, x, y, w, h, bounds), anchor: end, from: end };
      }),
    );
    const leaderOf = (c: Spot): [Spot, Spot] | undefined => {
      const to = { x: Math.min(Math.max(end.x, c.x), c.x + w), y: Math.min(Math.max(end.y, c.y), c.y + h) };
      const along = Math.hypot(to.x - end.x, to.y - end.y);
      const start = r + 4;
      if (along - start < 4) return undefined;
      return [{ x: end.x + ((to.x - end.x) / along) * start, y: end.y + ((to.y - end.y) / along) * start }, to];
    };
    const own = (box: Box) => box.x < end.x && box.x + box.w > end.x && box.y < end.y && box.y + box.h > end.y;
    const was = kept?.get(item.id);
    const same = was ? [{ x: end.x + was.x, y: end.y + was.y, anchor: end, ...(was.led && { from: end }) }] : [];
    const inside = (c: Spot) => c.x >= bounds.left && c.x + w <= bounds.right && c.y >= bounds.top && c.y + h <= bounds.bottom;
    const clear = (c: Spot) => inside(c) && !placed.some((other) => overlaps({ x: c.x, y: c.y, w, h }, other));
    const fits = (c: Spot & { from?: Spot }) => {
      const box = { x: c.x, y: c.y, w, h };
      const line = c.from ? leaderOf(c) : undefined;
      if (c.from && !line) return false;
      return (
        clear(c) &&
        !items.some((other) => other !== item && other.anchors.some((a) => overlaps(box, { x: a.x - 18, y: a.y - 18, w: 36, h: 36 }))) &&
        !leaders.some(([a, b]) => crosses(a, b, box)) &&
        !paths.some(([a, b]) => crosses(a, b, box)) &&
        !(line && placed.some((other) => !own(other) && crosses(line[0], line[1], other)))
      );
    };
    // A name already showing would rather sit on an effort line than vanish and return a step later.
    const spot = stay ? same.find(fits) : hug().find(fits) ?? rings().find(fits) ?? same.find(clear) ?? (was && [...hug(), ...rings()].find(clear));
    if (!spot) return false;
    placed.push({ x: spot.x - 10, y: spot.y - 3, w: w + 20, h: h + 6 });
    const leader = "from" in spot ? leaderOf(spot) : undefined;
    if (leader) leaders.push(leader);
    out.set(item.id, { x: spot.x, y: spot.y + 10, anchor: spot.anchor, leader });
    return true;
  };
  const moving = items.filter((item) => !kept?.has(item.id) || !place(item, true));
  for (const item of moving.toSorted((a, b) => Number(kept?.has(b.id) ?? false) - Number(kept?.has(a.id) ?? false))) place(item, false);
  return out;
}

/** Beside the hovered mark, clear of its own effort line, hiding as few neighbors as it can. */
function placeTooltip(anchor: Box, tip: { w: number; h: number }, frame: { w: number; h: number }, view: View, avoid?: Avoid) {
  const cx = anchor.x + anchor.w / 2;
  const cy = anchor.y + anchor.h / 2;
  if (view === "bars") {
    return { left: Math.max(0, frame.w - tip.w), top: cy < frame.h / 2 ? anchor.y + anchor.h + 4 : anchor.y - 4 - tip.h };
  }
  const gap = 16;
  const cost = ({ left, top }: { left: number; top: number }) => {
    const box = { x: left - 6, y: top - 6, w: tip.w + 12, h: tip.h + 12 };
    const covers = (dot: Spot) => dot.x > box.x && dot.x < box.x + box.w && dot.y > box.y && dot.y < box.y + box.h;
    const line = avoid?.line ?? [];
    const own = line.slice(1).filter((spot, i) => crosses(line[i]!, spot, box)).length + line.filter(covers).length;
    const far = Math.hypot(left + tip.w / 2 - cx, top + tip.h / 2 - cy);
    return (covers({ x: cx, y: cy }) ? 1000 : 0) + own * 100 + (avoid?.dots ?? []).filter(covers).length * 2 + far / 100;
  };
  // Sweep each side of the mark; the tooltip may spill past the plot onto the card's controls or legend.
  const spots = Array.from({ length: 9 }, (_, i) => i / 8).flatMap((step) => {
    const top = cy - tip.h - gap + step * (tip.h + 2 * gap);
    const left = cx - tip.w - gap + step * (tip.w + 2 * gap);
    return [
      { left: cx + gap, top },
      { left: cx - gap - tip.w, top },
      { left, top: cy + gap },
      { left, top: cy - gap - tip.h },
    ];
  });
  return spots
    .map(({ left, top }) => ({
      left: Math.min(Math.max(0, frame.w - tip.w), Math.max(0, left)),
      top: Math.min(frame.h - tip.h + 64, Math.max(-96, top)),
    }))
    .reduce((best, spot) => (cost(spot) < cost(best) ? spot : best));
}

function Scatter({
  index,
  marks,
  rows,
  active,
  focused,
  onPick,
  width,
  fitHeight,
  full = false,
  onSwipe,
  phone,
  hover,
  onHover,
  t,
}: ChartSelection & {
  focused: boolean;
  index: ModelIndexKey;
  marks: Mark[];
  width: number;
  /** Full screen hands the chart its height instead of deriving one from the width. */
  fitHeight?: number;
  full?: boolean;
  onSwipe: (step: -1 | 1) => boolean;
  phone: boolean;
  hover: string | null;
  onHover: OnHover;
  t: Translate;
}) {
  useFontLoads();
  const plotted = rows.flatMap((row) => row.priced);
  const left = MARGIN.left;
  const right = width - MARGIN.right;
  const top = MARGIN.top;
  const measure = measurer();
  const caption = wrapLines(`${t(COST_KEY.get(index) ?? "modelIndex.axis.cost", benchmarkVersion(index))}\u00a0→`, right - left, (text) => (measure(text) * 11) / 10.5);
  const height =
    fitHeight ??
    Math.round(Math.min(380, Math.max(285, width * 0.51))) + (caption.length - 1) * CAPTION_LINE;
  const bottom = height - (caption.length - 1) * CAPTION_LINE - MARGIN.bottom;
  const svgRef = useRef<SVGSVGElement>(null);
  const input = full ? "touch" : phone ? undefined : "mouse";
  const zoomable = Boolean(input);
  const { zoom, css, suppress } = useChartZoom(svgRef, input, index, { left, right, top, bottom }, onSwipe, () => onHover(null));

  const costs = plotted.flatMap((point) => point.cost || []);
  const xBase: [number, number] = [Math.log10(costs.length ? Math.min(...costs) / 1.6 : 1), Math.log10(costs.length ? Math.max(...costs) * 1.6 : 1000)];
  const [xLo, xHi] = zoomRange(xBase, zoom.x, zoom.scale);
  const [xMin, xMax] = [10 ** xLo, 10 ** xHi];
  const x = (usd: number) =>
    left + ((Math.log10(usd) - xLo) / (xHi - xLo)) * (right - left);
  const xTicks = fitLogTicks(xMin, xMax, right - left, (usd) => measure(formatCostTick(usd)));

  const scores = plotted.map((point) => point.score);
  const lo = scores.length ? Math.min(...scores) : 0;
  const hi = scores.length ? Math.max(...scores) : 100;
  const room = (hi - lo) * 0.1 || 1;
  const baseY = linearTicks(Math.max(0, lo - room), Math.min(PERCENT.has(index) ? 100 : Infinity, hi + room), 5);
  // Screen-top zoom offsets start at the high end of the score domain.
  const [y0, y1] = zoomRange(baseY.domain, 1 - zoom.y - 1 / zoom.scale, zoom.scale);
  const yTicks = zoom.scale === 1 ? baseY.ticks : linearTicks(y0, y1, 5).ticks.filter((tick) => tick >= y0 && tick <= y1);
  const y = (score: number) => bottom - ((score - y0) / (y1 - y0)) * (bottom - top);

  const unit = unitOf(index);
  const title = t(AXIS_KEY[index], benchmarkVersion(index));
  const dots = useRef(new Map<string, Element>());
  const gradient = `mi-best${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  // Where a spot sits on the whole chart, 0 to 1 on each axis, whatever the zoom.
  const wholeX = (px: number) => zoom.x + (px - left) / (right - left) / zoom.scale;
  const wholeY = (py: number) => zoom.y + (py - top) / (bottom - top) / zoom.scale;
  const yItems = yTicks.map((tick) => ({ key: `${unit}:${tick}`, label: formatTick(unit, tick), at: y(tick), whole: wholeY(y(tick)), index }));
  const free = full && plotted.find((point) => point.cost === 0);
  const freeX = free ? x(plotCost(free, xBase)) : -Infinity;
  const xItems = [
    ...(freeX >= left && freeX <= right ? [{ key: "free", label: t("model.free"), at: freeX, whole: wholeX(freeX), index }] : []),
    ...xTicks.filter((tick) => x(tick) > freeX + FREE_ROOM).map((tick) => ({ key: String(tick), label: formatCostTick(tick), at: x(tick), whole: wholeX(x(tick)), index })),
  ];
  // The mouse zoom carries an outgoing mark along with the picture while it fades; touch drops it.
  const zoomKey = input === "mouse" ? "" : `${zoom.scale},${zoom.x},${zoom.y}`;
  const yLeaving = useLeaving(yItems, zoomKey).map((item) => (item.index === index ? { ...item, at: top + (item.whole - zoom.y) * zoom.scale * (bottom - top) } : item));
  const xLeaving = useLeaving(xItems, zoomKey).map((item) => (item.index === index ? { ...item, at: left + (item.whole - zoom.x) * zoom.scale * (right - left) } : item));
  const titleLeaving = useLeaving([{ key: title }]);

  const visible = plotted.filter((point) => inZoom(zoom, { x: (Math.log10(plotCost(point, xBase)) - xBase[0]) / (xBase[1] - xBase[0]), y: 1 - (point.score - baseY.domain[0]) / (baseY.domain[1] - baseY.domain[0]) }));
  const at = new Map(visible.map((point) => [point.key, { x: x(plotCost(point, xBase)), y: y(point.score) }]));
  const allAt = new Map(plotted.map((point) => [point.key, { x: x(plotCost(point, xBase)), y: y(point.score) }]));
  const models = [...new Map(marks.map((mark) => [mark.model, mark])).values()];
  const byModel = new Map(rows.map((row) => [row.model, row.priced]));
  const tops = rows.map((row) => row.dot);
  const badges = new Set(tops.map((point) => point.key));
  const rest = (): Spot => ({ x: left, y: bottom });
  const focus = focused ? active?.model : hover ? marks.find((mark) => mark.key === hover)?.model : undefined;
  const dim = (model: string) => (focus && focus !== model ? "dim" : "");
  const badgeAt = tops.filter((point) => at.has(point.key));
  const nudged = spreadEfforts(at, badges, { left, top, right, bottom });
  const drawn = (key: string) => nudged.get(key) ?? allAt.get(key)!;
  const tracks = rows.map((row) => row.priced.map((point) => ({
    point, ...drawn(point.key), radius: effortRadius(point === row.dot, point === active),
  })));
  const hitFrame = zoom.scale > 1 ? { left, top, right, bottom } : undefined;
  const avoidFor = (key: string): Avoid => {
    const model = plotted.find((point) => point.key === key)?.model;
    return { dots: [...at.keys()].map(drawn), line: (byModel.get(model ?? "") ?? []).map((point) => drawn(point.key)) };
  };
  const nearestDot = (pointer: Spot) => nearestEffort(pointer, tracks, active?.model, hitFrame);

  const paid = tops.filter((point) => point.cost);
  const quad = paid.length >= 3 ? { x: x(10 ** median(paid.map((point) => Math.log10(point.cost!)))), y: y(median(paid.map((point) => point.score))) } : undefined;
  const bestValue = t("modelIndex.bestValue");
  const best = paretoFrontier(tops).map((point) => point.key);
  const frontier = best.map(drawn);
  // Spots on a line for the mouse zoom: the measured place, then how far the drawn mark is nudged from it.
  const track = (keys: string[], slots: number) =>
    input === "mouse" && keys.length
      ? pad(keys.map((key) => {
          const [real, shown] = [allAt.get(key)!, drawn(key)];
          return `${wholeX(real.x).toFixed(6)} ${wholeY(real.y).toFixed(6)} ${(shown.x - real.x).toFixed(2)} ${(shown.y - real.y).toFixed(2)}`;
        }), slots).join(" ")
      : undefined;
  const placing = useRef<{ zoom: typeof zoom; index: ModelIndexKey; before?: Map<string, Kept>; now: Map<string, Kept> }>(undefined);
  // One set of spots to keep per zoom step, so a re-render at the same zoom places the same names.
  const last = placing.current?.index === index ? placing.current : undefined;
  const kept = input === "mouse" && zoom.scale > 1 ? (last?.zoom === zoom ? last.before : last?.now) : undefined;
  const labels = placeLabels(
    [...badgeAt]
      .sort((a, b) => b.score - a.score)
      .map((point) => ({ id: point.model, text: shortLabel(point.label) + (full ? "" : freeNote(point.model, t)), anchors: [drawn(point.key)] })),
    [
      ...visible.map((point) => {
        const spot = drawn(point.key);
        const r = badges.has(point.key) ? BADGE + 4 : 6;
        return { x: spot.x - r, y: spot.y - r, w: r * 2, h: r * 2 };
      }),
      ...(quad ? [{ x: left + 2, y: top + 2, w: bestValue.length * 7 + 10, h: 14 }] : []),
    ],
    { left, top, right, bottom },
    measurer(11.5),
    BADGE,
    effortSegments(tracks),
    kept,
  );
  useLayoutEffect(() => {
    placing.current = {
      zoom, index, before: kept,
      now: new Map([...labels].map(([model, label]) => [model, { x: label.x - label.anchor.x, y: label.y - 10 - label.anchor.y, led: Boolean(label.leader) }])),
    };
  });

  return (
    <svg
      ref={svgRef}
      width={width}
      height={height}
      data-mi-zoom={zoomable ? zoom.scale : undefined}
      className="block overflow-visible"
      style={{ touchAction: full ? "none" : undefined }}
      role="img"
      aria-label={title}
    >
      {zoomable && <style>{css}</style>}
      <defs>
        <clipPath id={`${gradient}-clip`}><rect x={left} y={top} width={right - left} height={bottom - top} /></clipPath>
        <linearGradient id={gradient} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" style={{ stopColor: "var(--color-ink)", stopOpacity: 0.085 }} />
          <stop offset="1" style={{ stopColor: "var(--color-ink)", stopOpacity: 0.02 }} />
        </linearGradient>
      </defs>
      <g clipPath={zoomable ? `url(#${gradient}-clip)` : undefined}>
        <g data-mi-live-lines={zoomable ? "" : undefined}>
          <path
            data-mi-line
            data-mi-corner={input === "mouse" && quad ? `${wholeX(quad.x)} ${wholeY(quad.y)}` : undefined}
            fill={`url(#${gradient})`}
            style={{ d: cornerPath({ x: left, y: top }, quad ?? { x: left, y: top }), opacity: quad ? 1 : 0 } as React.CSSProperties}
          />
        </g>
      </g>
      {inOrder(yItems, full ? [] : yLeaving).map(([item, live]) => (
        <g
          key={`y${item.key}`}
          data-mi-move
          data-mi-axis="y"
          data-mi-tick={input === "mouse" && item.index === index ? item.whole : undefined}
          data-mi-enter
          data-mi-leave={live ? undefined : ""}
          style={{ transform: shift(0, item.at), opacity: live ? 1 : 0 }}
        >
          <line x1={left} x2={right} className="stroke-hairline" strokeWidth={1} style={{ opacity: 0.7 }} />
          <text x={left - 8} dy="0.32em" textAnchor="end" className="fill-ink-secondary text-[10.5px] tabular-nums">
            {item.label}
          </text>
        </g>
      ))}
      {inOrder(xItems, full ? [] : xLeaving).map(([item, live]) => (
        <g
          key={`x${item.key}`}
          data-mi-move
          data-mi-axis="x"
          data-mi-tick={input === "mouse" && item.index === index ? item.whole : undefined}
          data-mi-enter
          data-mi-leave={live ? undefined : ""}
          style={{ transform: shift(item.at, 0), opacity: live ? 1 : 0 }}
        >
          <line y1={top} y2={bottom} className="stroke-hairline" strokeWidth={1} style={{ opacity: 0.35 }} />
          <text y={bottom + 16} textAnchor="middle" className="fill-ink-secondary text-[10.5px] tabular-nums">
            {item.label}
          </text>
        </g>
      ))}
      <line x1={left} x2={right} y1={bottom} y2={bottom} className="stroke-hairline" strokeWidth={1} />
      {[[title, true] as const, ...titleLeaving.map((item) => [item.key, false] as const)].map(([text, live]) => (
        <text
          key={text}
          data-mi-move
          data-mi-rise={live ? "" : undefined}
          data-mi-leave={live ? undefined : ""}
          y={12}
          className="fill-ink-secondary text-[11px] font-medium"
          style={{ opacity: live ? 1 : 0, transform: live ? undefined : "translateY(-6px)" }}
        >
          ↑ {text}
        </text>
      ))}
      <text x={(left + right) / 2} y={height - 8 - (caption.length - 1) * CAPTION_LINE} textAnchor="middle" className="fill-ink-secondary text-[11px]">
        {caption.length > 1
          ? caption.map((line, i) => (
              <tspan key={i} x={(left + right) / 2} dy={i ? CAPTION_LINE : 0}>
                {line}
              </tspan>
            ))
          : caption[0]}
      </text>
      <text
        data-mi-move
        x={left + 8}
        y={top + 13}
        className="pointer-events-none fill-ink-secondary text-[9.5px] font-semibold uppercase tracking-[0.08em]"
        style={{ opacity: quad ? 0.8 : 0 }}
      >
        {bestValue}
      </text>
      <g clipPath={zoomable ? `url(#${gradient}-clip)` : undefined}>
        <g data-mi-live-lines={zoomable ? "" : undefined}>
          <path
            data-mi-line
            data-mi-track={track(best, FRONTIER_SLOTS)}
            fill="none"
            strokeWidth={9}
            strokeLinecap="round"
            strokeLinejoin="round"
            className="stroke-ink"
            style={{ d: linePath(pad(frontier.length ? frontier : [{ x: left, y: bottom }], FRONTIER_SLOTS)), opacity: frontier.length > 1 ? 0.08 : 0 } as React.CSSProperties}
          />
          {models.toSorted((a, b) => Number(a.model === active?.model) - Number(b.model === active?.model)).map((mark) => {
            const list = byModel.get(mark.model) ?? [];
            const primary = mark.model === active?.model;
            return (
              <g key={`line-${mark.model}`} data-mi-focus={dim(mark.model)}>
                <path
                  data-mi-line
                  data-mi-track={track(list.map((point) => point.key), LINE_SLOTS)}
                  fill="none"
                  data-mi-effort={list.length > 1 ? mark.model : undefined}
                  data-mi-selected={primary && list.length > 1 ? "" : undefined}
                  strokeWidth={primary ? 3.5 : 2}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  style={{
                    stroke: color(mark.provider),
                    opacity: list.length > 1 ? (primary ? 1 : 0.75) : 0,
                    d: linePath(pad(list.length ? list.map((point) => drawn(point.key)) : [rest()], LINE_SLOTS)),
                  } as React.CSSProperties}
                />
              </g>
            );
          })}
        </g>
        {marks.map((mark) => {
          const spot = at.get(mark.key);
          const selected = active?.key === mark.key;
          const actual = allAt.get(mark.key);
          const moved = nudged.get(mark.key);
          const nudge = moved && spot && { x: moved.x - spot.x, y: moved.y - spot.y };
          const { x: px, y: py } = actual ?? rest();
          return (
            <g key={mark.key} data-mi-focus={dim(mark.model)}>
              <g
                data-mi-move
                data-mi-point={zoomable && actual ? "" : undefined}
                data-mi-x={actual ? zoom.x + (actual.x - left) / (right - left) / zoom.scale : undefined}
                data-mi-y={actual ? zoom.y + (actual.y - top) / (bottom - top) / zoom.scale : undefined}
                style={{
                  transform: shift(px, py),
                  opacity: spot ? 1 : 0,
                  pointerEvents: spot ? undefined : "none",
                }}
              >
                <g data-mi-nudge={input === "mouse" && actual ? (nudge ? `${nudge.x.toFixed(2)} ${nudge.y.toFixed(2)}` : "0 0") : undefined} transform={nudge ? `translate(${nudge.x.toFixed(1)} ${nudge.y.toFixed(1)})` : undefined}>
                  <g data-mi-pop style={{ transform: `scale(${hover === mark.key ? (badges.has(mark.key) ? 1.2 : 1.6) : 1})` }}>
                    <circle
                      data-mi-paint
                      r={selected ? 4.5 : 3.5}
                      strokeWidth={1.25}
                      style={{ fill: color(mark.provider), stroke: "var(--color-card)", opacity: badges.has(mark.key) ? 0 : 1 }}
                    />
                    <g data-mi-paint data-mi-badge={badges.has(mark.key) ? "" : undefined} style={{ opacity: badges.has(mark.key) ? 1 : 0 }}>
                      <rect x={-9} y={-9} width={18} height={18} rx={9} className={full ? "fill-panel" : "fill-card"} />
                      <PhoneBadge provider={chartProvider(mark.provider)} r={BADGE + 1} />
                    </g>
                  </g>
                  <circle
                    ref={(el) => {
                      if (el) dots.current.set(mark.key, el);
                      else dots.current.delete(mark.key);
                    }}
                    r={badges.has(mark.key) ? 11 : 7}
                    fill="transparent"
                    role="button"
                    aria-pressed={selected}
                    data-mi-stop={spot ? mark.key : undefined}
                    stroke={selected ? "var(--color-ink)" : "none"}
                    strokeWidth={2}
                    tabIndex={spot ? 0 : -1}
                    aria-label={`${mark.label} ${mark.effort}`}
                    className="pointer-events-none outline-none focus-visible:stroke-focus"
                    onKeyDown={(event) => {
                      if (event.key !== "Enter" && event.key !== " ") return;
                      event.preventDefault();
                      onPick(plotted.find((point) => point.key === mark.key) ?? null);
                    }}
                    onFocus={(e) => onHover(mark.key, e.currentTarget, avoidFor(mark.key))}
                    onBlur={() => onHover(null)}
                  />
                </g>
              </g>
            </g>
          );
        })}
      </g>
      <rect
        x={left - 14}
        y={top - 14}
        width={right - left + 28}
        height={bottom - top + 28}
        fill="transparent"
        style={{ cursor: input === "mouse" && zoom.scale > 1 ? "grab" : undefined }}
        onClick={(e) => {
          if (suppress.current || !(full || input === "mouse")) return;
          const frame = svgRef.current!.getBoundingClientRect();
          const nearest = nearestDot({ x: e.clientX - frame.left, y: e.clientY - frame.top });
          onPick(nearest);
          if (full && nearest) onHover(nearest.key, dots.current.get(nearest.key), avoidFor(nearest.key));
        }}
        onMouseMove={(e) => {
          if (suppress.current) return;
          const frame = e.currentTarget.getBoundingClientRect();
          const pointer = { x: e.clientX - frame.left + left - 14, y: e.clientY - frame.top + top - 14 };
          const nearest = nearestDot(pointer)?.key ?? null;
          if (nearest !== hover) onHover(nearest, nearest ? dots.current.get(nearest) : undefined, nearest ? avoidFor(nearest) : undefined);
        }}
        onMouseLeave={() => onHover(null)}
      />
      <g clipPath={zoomable ? `url(#${gradient}-clip)` : undefined}>
        {models.map((mark) => {
          const list = byModel.get(mark.model);
          const label = labels.get(mark.model);
          const current = active?.model === mark.model;
          const { x: lx, y: ly } = label ?? (list ? drawn(list[list.length - 1]!.key) : rest());
          const [from, to] = label?.leader ?? [];
          // The mouse zoom keeps a name and its leader at their distance from the mark they belong to.
          const mine = input === "mouse" && list ? allAt.get(tops.find((point) => point.model === mark.model)!.key)! : undefined;
          const anchor = mine && { "data-mi-ax": mine.x, "data-mi-ay": mine.y };
          return (
            <g key={`label-${mark.model}`} data-mi-focus={dim(mark.model)}>
              <path
                {...anchor}
                data-mi-line
                data-mi-leader={mine && from && to ? `${from.x} ${from.y} ${to.x} ${to.y}` : undefined}
                data-mi-live-lines={zoomable ? "" : undefined}
                vectorEffect={zoomable ? "non-scaling-stroke" : undefined}
                fill="none"
                strokeWidth={1.25}
                strokeDasharray="3 2"
                pointerEvents="none"
                className="stroke-ink-secondary"
                style={{
                  d: from && to ? `path("M${from.x.toFixed(1)} ${from.y.toFixed(1)}L${to.x.toFixed(1)} ${to.y.toFixed(1)}")` : "none",
                  opacity: label?.leader ? (current ? 1 : 0.65) : 0,
                } as React.CSSProperties}
              />
              <text
                {...anchor}
                data-mi-move
                data-mi-label={zoomable && label ? mark.model : undefined}
                data-mi-current={current && label ? "" : undefined}
                data-mi-x={lx}
                data-mi-y={ly}
                className="cursor-pointer fill-ink text-[11.5px] font-medium"
                onClick={() => {
                  if (!suppress.current && label) onPick(tops.find((point) => point.model === mark.model) ?? null);
                }}
                style={{
                  ...seriesStyle(mark.provider),
                  pointerEvents: label ? "auto" : "none",
                  stroke: full ? "var(--color-panel)" : "var(--color-card)",
                  strokeWidth: 3,
                  strokeLinejoin: "round",
                  paintOrder: "stroke",
                  transform: shift(lx, ly),
                  opacity: label ? 1 : 0,
                }}
              >
                {shortLabel(mark.label)}
                {!full && runsFree(mark.model) && <tspan className="fill-ink-secondary">{freeNote(mark.model, t)}</tspan>}
              </text>
            </g>
          );
        })}
      </g>
    </svg>
  );
}

function Bars({
  marks,
  points,
  index,
  priceText,
  onHover,
}: {
  marks: Mark[];
  points: ModelIndexPoint[];
  index: ModelIndexKey;
  priceText: (price?: ModelPrice) => string;
  onHover: OnHover;
}) {
  // Cost ranks cheapest blended price first; every score ranks best first.
  const ranked = [...points].sort((a, b) => (index === "cost" ? a.score - b.score : b.score - a.score));
  const rank = new Map(ranked.map((point, i) => [point.key, i]));
  const byKey = new Map(points.map((point) => [point.key, point]));
  const max = linearTicks(0, Math.max(1, ...points.map((point) => point.score))).domain[1];
  return (
    <div data-mi-size className="relative" style={{ height: ranked.length * ROW }}>
      <div aria-hidden className="absolute inset-y-0 w-px bg-hairline/70" style={{ left: "calc(40% + 0.625rem)" }} />
      {marks.map((mark) => {
        const point = byKey.get(mark.key);
        return (
          <div
            key={mark.key}
            data-mi-move
            tabIndex={point ? 0 : -1}
            onMouseEnter={(e) => onHover(mark.key, e.currentTarget)}
            onMouseLeave={() => onHover(null)}
            onFocus={(e) => onHover(mark.key, e.currentTarget)}
            onBlur={() => onHover(null)}
            className="absolute inset-x-0 top-0 flex items-center gap-2.5 rounded-md outline-none hover:bg-control focus-visible:bg-control"
            style={{
              height: ROW,
              transform: `translateY(${(rank.get(mark.key) ?? ranked.length) * ROW}px)`,
              opacity: point ? 1 : 0,
              pointerEvents: point ? undefined : "none",
            }}
          >
            <div className="flex w-[40%] min-w-0 shrink-0 items-center justify-end gap-1.5 text-[12px]">
              <span className="truncate font-medium text-ink">{mark.label}</span>
              {mark.effort !== "all" && <span className="shrink-0 text-[11px] text-ink-secondary">{mark.effort}</span>}
              <Shape provider={mark.provider} model={mark.model} />
            </div>
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <div
                data-mi-bar
                className="h-3.5 shrink-0 rounded-r-[4px]"
                style={{
                  width: `calc((100% - ${index === "cost" ? 5.5 : 4}rem) * ${point ? point.score / max : 0})`,
                  backgroundColor: color(mark.provider),
                }}
              />
              <span className="min-w-0 break-keep text-[12px] leading-[13px] tabular-nums text-ink">{point ? formatValue(index, point, priceText) : ""}</span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function ModelIndexSection() {
  const { t, locale } = useI18n();
  const { state } = useStore();
  const catalog = useMemo(() => winkCatalog(state.instances ?? []), [state.instances]);
  const marks = useMemo(() => markUniverse(catalog), [catalog]);
  const [tab, setTab] = useState<Tab>(TABS[0] ?? "intelligence");
  const [coding, setCoding] = useState<Coding>(CODING[0] ?? "agentic");
  const index: ModelIndexKey = tab === "coding" ? coding : tab;
  // Phones open on the ranked list; the chart is one tab away.
  const [view, setView] = useState<View>(() => (isPhone() ? "bars" : "scatter"));
  const [only, setOnly] = useState<ChartProvider | null>(null);
  const [picked, setPicked] = useState<ModelIndexPoint | null>(null);
  const [hover, setHover] = useState<Hover | null>(null);
  const [place, setPlace] = useState<{ key: string; left: number; top: number } | null>(null);
  const [full, setFull] = useState(false);
  useBackLayer(full, () => setFull(false));
  const [wrapRef, width, height] = useSize();
  const tipRef = useRef<HTMLDivElement>(null);
  const phone = isPhone();
  useBackLayer(Boolean(hover) && phone, () => setHover(null));

  const today = modelIndexToday();
  const { points, missing } = useMemo(() => indexView(index, catalog, undefined, today), [index, catalog, today]);
  const priced = points.some((point) => point.cost);
  const shown = priced ? view : "bars";
  const [chartRef, chartWidth, chartHeight] = useSize(shown);
  const noCost = shown === "scatter" ? points.filter((point) => point.cost === undefined).length : 0;
  const providers = CHART_PROVIDERS.filter((provider) => points.some((point) => chartProvider(point.provider) === provider));
  const sources = [...new Map(points.filter((point) => point.source).map((point) => [point.source, point])).values()];
  const hovered = hover ? points.find((point) => point.key === hover.key) : undefined;
  const frontier = shown === "scatter" && paretoFrontier(points).length > 1;
  const source = Object.values(MODEL_INDEX_SOURCES).find((entry) => entry.index === index);
  // Date-only, read as UTC so no time zone shifts the day; kept on one line.
  const day = (iso: string) =>
    new Date(iso.slice(0, 10))
      .toLocaleDateString(localeTag(locale), { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" })
      .replace(/ /g, "\u00a0");
  // A promo price shows the coming one with its start date; each part stays on one line.
  const basePriceText = (price?: ModelPrice) =>
    !price ? t("modelIndex.free") : price.next
      ? t("modelIndex.price.next", {
          now: formatPrice(price).replace(/ /g, "\u00a0"),
          next: formatPrice(price.next).replace(/ /g, "\u00a0"),
          date: new Date(price.next.from)
            .toLocaleDateString(localeTag(locale), { month: "short", day: "numeric", timeZone: "UTC" })
            .replace(/ /g, "\u00a0"),
        })
      : formatPrice(price);
  const tierText = (price: ModelPrice) =>
    price.above && price.upToTokens
      ? t("modelIndex.price.tier", {
          now: formatPrice(price).replace(/ /g, "\u00a0"),
          above: formatPrice(price.above).replace(/ /g, "\u00a0"),
          limit: price.upToTokens % 1000 ? price.upToTokens.toLocaleString(localeTag(locale)) : `${price.upToTokens / 1000}k`,
        })
      : null;
  const priceText = (price?: ModelPrice) => (price && tierText(price)) ?? basePriceText(price);
  const ranked = rankModels(points, index === "cost");
  // A filter left over from another benchmark that lacks the lab shows everyone.
  const lab = only && providers.includes(only) ? only : null;
  const filteredRows = lab ? ranked.filter((row) => row.provider === lab) : ranked;
  const chips = <ProviderChips providers={providers} value={lab} onChange={setOnly} t={t} />;
  const valueText = (point: ModelIndexPoint) => formatValue(index, point, priceText);
  // The phone value column is narrow: the tier line moves into the opened row.
  const phoneValueText = (point: ModelIndexPoint) => formatValue(index, point, basePriceText);
  const phoneTierText = (point: ModelIndexPoint) => (index === "cost" && point.price ? tierText(point.price) : null);
  const costUnit = t(COST_UNIT_KEY[index] ?? "modelIndex.unit.task");
  const rows = chartModels(filteredRows);
  const active = picked?.index === index ? rows.find((row) => row.model === picked.model)?.efforts.find((point) => point.key === picked.key) : undefined;
  const selection = {
    rows,
    active: active ?? rows[0]?.dot,
    onPick: (point: ModelIndexPoint | null) => {
      setPicked(point);
      setHover(null);
    },
  };
  const details = <ChartDetails {...selection} valueText={valueText} unit={costUnit} t={t} />;
  const stale = (date: string) => {
    const now = new Date();
    return Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) - Date.parse(date.slice(0, 10)) > STALE_DAYS * DAY_MS;
  };

  useEffect(() => {
    // Capture phase, so a focused terminal never sees the keystroke.
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey || e.code !== "KeyI" || optionTypes(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat || e.isComposing) return;
      setHover(null);
      setTab((current) => TABS[(TABS.indexOf(current) + 1) % TABS.length]!);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  useEffect(() => {
    const wrap = wrapRef.current;
    if (!full || !wrap) return;
    // Best effort: real full screen, turned sideways, where the browser allows it; the fixed overlay covers the rest.
    const turn: { lock?: (to: "landscape") => Promise<void>; unlock?: () => void } | undefined = window.screen?.orientation;
    let live = true;
    let entered = false;
    let shown = false;
    void wrap
      .requestFullscreen?.()
      ?.then(async () => {
        if (!live) return document.exitFullscreen();
        entered = true;
        await turn?.lock?.("landscape");
      })
      .catch(() => undefined);
    // Back on Android leaves real full screen first, even before the request settles; follow it out
    const onExit = () => {
      if (document.fullscreenElement) shown = true;
      else if (shown) setFull(false);
    };
    document.addEventListener("fullscreenchange", onExit);
    return () => {
      live = false;
      document.removeEventListener("fullscreenchange", onExit);
      if (entered) turn?.unlock?.();
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    };
  }, [full, wrapRef]);

  const onHover: OnHover = (key, el, avoid) => {
    const wrap = wrapRef.current;
    if (!key || !el || !wrap) return setHover(null);
    const box = el.getBoundingClientRect();
    const frame = wrap.getBoundingClientRect();
    setHover({ key, box: { x: box.left - frame.left, y: box.top - frame.top, w: box.width, h: box.height }, avoid });
  };

  useLayoutEffect(() => {
    const tip = tipRef.current;
    const wrap = wrapRef.current;
    if (!hover || !tip || !wrap) return;
    const frame = { w: wrap.offsetWidth, h: wrap.offsetHeight };
    setPlace({ key: hover.key, ...placeTooltip(hover.box, { w: tip.offsetWidth, h: tip.offsetHeight }, frame, shown, hover.avoid) });
  }, [hover, shown, wrapRef]);

  return (
    <div className="model-index flex flex-col gap-4">
      <div className="rounded-xl border border-hairline/40 bg-card shadow-sm max-md:rounded-none max-md:border-0 max-md:bg-transparent max-md:shadow-none">
        <div className="flex flex-col gap-2.5 p-4 pb-3 max-md:px-0 max-md:pt-0">
          {phone ? (
            <PhoneTabs
              label={t("modelIndex.indexLabel")}
              value={tab}
              options={TABS.map((id) => ({ id, label: t(INDEX_KEY[id]) }))}
              onChange={(id) => {
                setHover(null);
                setTab(id);
              }}
            />
          ) : (
            <div className="flex min-w-0 items-center gap-3">
              <Segmented
                label={t("modelIndex.indexLabel")}
                peek
                value={tab}
                options={TABS.map((id) => ({ id, label: t(INDEX_KEY[id]) }))}
                onChange={(id) => {
                  setHover(null);
                  setTab(id);
                }}
              />

            </div>
          )}
          {tab === "coding" && (
            <Segmented<Coding>
              label={t("modelIndex.codingLabel")}
              value={coding}
              options={CODING.map((id) => ({ id, label: t(BENCH_KEY[id], benchmarkVersion(id)) }))}
              onChange={(id) => {
                setHover(null);
                setCoding(id);
              }}
            />
          )}
          {phone ? (
            <PhoneSwitch>
              <Segmented<View>
                label={t("modelIndex.viewLabel")}
                value={shown}
                options={[
                  { id: "bars", label: t("modelIndex.view.bars") },
                  { id: "scatter", label: t("modelIndex.view.chart") },
                ]}
                onChange={(id) => {
                  setHover(null);
                  setView(id);
                }}
                disabled={(id) => id === "scatter" && !priced}
              />
            </PhoneSwitch>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Segmented<View>
                label={t("modelIndex.viewLabel")}
                value={shown}
                options={[
                  { id: "scatter", label: t("modelIndex.view.scatter") },
                  { id: "bars", label: t("modelIndex.view.bars") },
                ]}
                onChange={(id) => {
                  setHover(null);
                  setView(id);
                }}
                disabled={(id) => id === "scatter" && !priced}
              />
            </div>
          )}
        </div>

        <div className="px-4 pb-4 max-md:px-0 max-md:pb-2">
          {shown === "bars" && !phone && points.length > 0 && (
            <div className="mb-2 text-[11.5px] font-medium text-ink-secondary">{t(AXIS_KEY[index], benchmarkVersion(index))}</div>
          )}
          <div ref={wrapRef} data-mi-full={full ? "" : undefined} className={full ? "fixed inset-0 z-[60] flex flex-col gap-2 overflow-hidden bg-panel px-3 pb-3 pt-2" : "relative min-w-0"}>
            {full && (
              <div className="flex shrink-0 items-start gap-2">
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <Segmented
                    label={t("modelIndex.indexLabel")}
                    peek
                    value={tab}
                    options={TABS.map((id) => ({ id, label: t(INDEX_KEY[id]) }))}
                    onChange={(id) => {
                      setHover(null);
                      setTab(id);
                    }}
                  />
                  {tab === "coding" && (
                    <Segmented<Coding>
                      label={t("modelIndex.codingLabel")}
                      value={coding}
                      options={CODING.map((id) => ({ id, label: t(BENCH_KEY[id], benchmarkVersion(id)) }))}
                      onChange={(id) => {
                        setHover(null);
                        setCoding(id);
                      }}
                    />
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setHover(null);
                    setFull(false);
                  }}
                  className="flex size-9 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-control"
                  aria-label={t("modelIndex.exitFullScreen")}
                >
                  <X size={19} />
                </button>
              </div>
            )}
            {points.length === 0 ? (
              <p className="py-10 text-center text-[13px] text-ink-secondary">{t("modelIndex.empty")}</p>
            ) : (
              <div key={shown} ref={chartRef} data-mi-view className={full ? "min-h-0 flex-1 overflow-y-auto" : undefined}>
                {shown === "scatter" && phone && !full ? (
                  <PhoneChart
                    {...selection}
                    width={width}
                    title={t(AXIS_KEY[index], benchmarkVersion(index))}
                    percent={PERCENT.has(index)}
                    tick={(value) => formatTick(unitOf(index), value)}
                    chips={chips}
                    foot={noCost > 0 && t("modelIndex.noCost", { count: noCost })}
                    details={details}
                    unit={costUnit}
                    onFull={() => {
                      setHover(null);
                      setFull(true);
                    }}
                    t={t}
                  />
                ) : shown === "scatter" ? (
                  <Scatter
                    {...selection}
                    focused={!!active}
                    index={index}
                    marks={marks}
                    width={full ? chartWidth : width}
                    fitHeight={full ? chartHeight || height : undefined}
                    full={full}
                    onSwipe={(step) => {
                      const next = TABS[TABS.indexOf(tab) + step];
                      if (!next) return false;
                      setHover(null);
                      setTab(next);
                      return true;
                    }}
                    phone={phone}
                    hover={hover?.key ?? null}
                    onHover={onHover}
                    t={t}
                  />
                ) : phone ? (
                  <PhoneRanked
                    rows={filteredRows}
                    value={index === "cost" ? undefined : bestValue(ranked)}
                    title={t(index === "cost" ? "modelIndex.tooltip.cost" : AXIS_KEY[index], benchmarkVersion(index))}
                    hint={t(index === "cost" ? "modelIndex.cheapestFirst" : "modelIndex.higherBetter")}
                    chips={chips}
                    valueText={phoneValueText}
                    tierText={phoneTierText}
                    unit={costUnit}
                    t={t}
                  />
                ) : (
                  <Bars marks={marks} points={points} index={index} priceText={priceText} onHover={onHover} />
                )}
              </div>
            )}
            {shown === "scatter" && (!phone || full) && details}
            {hovered && hover && (
              <div
                ref={tipRef}
                role="tooltip"
                className="pointer-events-none absolute z-10 w-[224px] rounded-lg border border-hairline/40 bg-panel px-3 py-2 text-[12px] shadow-lg animate-tip-in motion-reduce:animate-none"
                style={{ left: place?.left ?? 0, top: place?.top ?? 0, visibility: place?.key === hover.key ? undefined : "hidden" }}
              >
                <div className="flex items-center gap-1.5 text-ink">
                  <Shape provider={hovered.provider} model={hovered.model} />
                  <span className="truncate font-medium">{hovered.label}</span>
                  {hovered.effort !== "all" && (
                    <span className="shrink-0 rounded bg-inset px-1.5 text-[11px] text-ink-secondary">{hovered.effort}</span>
                  )}
                </div>
                <div className="mt-1 flex flex-wrap items-baseline gap-x-2">
                  <span className="break-keep text-[17px] font-semibold leading-tight text-ink">{formatValue(index, hovered, priceText)}</span>
                  <span className="break-keep text-ink-secondary">
                    {t(index === "cost" ? "modelIndex.tooltip.cost" : index === "agentic" || index === "coding" ? BENCH_KEY[index] : INDEX_KEY[index], benchmarkVersion(index))}
                    {hovered.scoreDate && (
                      <>, <span className="whitespace-nowrap">{hovered.scoreDate.kind === "checked"
                        ? t("modelIndex.tooltip.asOf", { date: new Date(hovered.scoreDate.date).toLocaleDateString(localeTag(locale), { year: "numeric", month: "short", timeZone: "UTC" }) })
                        : new Date(hovered.scoreDate.date).toLocaleDateString(localeTag(locale), { year: "numeric", month: "short", timeZone: "UTC" })}</span></>
                    )}
                  </span>
                </div>
                {hovered.interval && (
                  <div className="text-[11px] tabular-nums text-ink-secondary">
                    {t("modelIndex.tooltip.interval", { range: formatInterval(index, hovered.interval) })}
                  </div>
                )}
                <div className="mt-1 flex justify-between gap-3 tabular-nums">
                  <span className="text-ink-secondary">{t(index === "cost" ? "modelIndex.tooltip.blended" : "modelIndex.tooltip.runCost", { unit: costUnit })}</span>
                  <span className="text-ink">{index === "cost" ? (hovered.score ? formatUsd(hovered.score) : t("model.free")) : hovered.cost ? formatCost(hovered.cost) : hovered.cost === 0 ? t("modelIndex.free") : "-"}</span>
                </div>
                {index !== "cost" && (
                  <>
                    <div className="flex justify-between gap-3 tabular-nums">
                      <span className="break-keep text-ink-secondary">{t("modelIndex.tooltip.cost")}</span>
                      <span className="min-w-0 break-keep text-right text-ink">{hovered.price ? priceText(hovered.price) : hovered.cost === 0 ? t("model.free") : "-"}</span>
                    </div>
                    <p className="text-[11px] leading-snug text-ink-secondary">{t("modelIndex.tooltip.sameEffort")}</p>
                  </>
                )}
                {hovered.harness && (
                  <div className="flex justify-between gap-3">
                    <span className="text-ink-secondary">{t("modelIndex.tooltip.harness")}</span>
                    <span className="truncate text-ink">{hovered.harness}</span>
                  </div>
                )}
                {hovered.source && <p className="mt-1.5 border-t border-hairline/40 pt-1.5 text-[11px] leading-snug text-ink-secondary">
                  {t("modelIndex.tooltip.source")}: {hovered.sourceLabel} · {hovered.retrievedAt.slice(0, 10)}
                </p>}
              </div>
            )}
          </div>
        </div>

        {providers.length > 0 && !phone && (
          <div className="flex flex-col gap-1.5 border-t border-hairline/30 px-4 py-3 text-[12px] text-ink-secondary max-md:px-0">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              {providers.map((provider) => (
                <span key={provider} className="flex items-center gap-1.5">
                  <Swatch provider={provider} />
                  {provider === "other" ? t("modelIndex.provider.other") : PROVIDER_NAME[provider]}
                </span>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-ink-secondary/80">
              {shown === "scatter" && rows.some((row) => row.priced.length > 1) && (
                <span className="flex items-center gap-1.5">
                  <svg width="20" height="12" viewBox="0 0 20 12" aria-hidden>
                    <path d="M3 9.5L17 2.5" className="stroke-ink-secondary" strokeWidth={1.25} strokeLinecap="round" />
                    <circle cx={3} cy={9.5} r={2.5} className="fill-ink-secondary" />
                    <circle cx={10} cy={6} r={2.5} className="fill-ink-secondary" />
                    <circle cx={17} cy={2.5} r={2.5} className="fill-ink-secondary" />
                  </svg>
                  {t("modelIndex.effortLine")}
                </span>
              )}
              {frontier && (
                <span className="flex items-center gap-1.5">
                  <svg width="16" height="8" aria-hidden>
                    <path d="M3 4H13" className="stroke-ink-secondary" strokeWidth={6} strokeLinecap="round" style={{ opacity: 0.35 }} />
                  </svg>
                  {t("modelIndex.frontier")}
                </span>
              )}
            </div>
            {noCost > 0 && <p>{t("modelIndex.noCost", { count: noCost })}</p>}
          </div>
        )}
      </div>

      {missing.length > 0 && (
        <div className="rounded-xl border border-hairline/40 bg-card px-4 py-3">
          <div className="text-[13px] font-medium text-ink">{t("modelIndex.noData")}</div>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {missing.map((model) => (
              <span key={model.model} className="flex items-center gap-1.5 rounded-md bg-inset px-2 py-1 text-[12px] text-ink-secondary">
                <Swatch provider={model.provider} />
                {model.label}
              </span>
            ))}
          </div>
        </div>
      )}

      <div className="text-[12px] leading-relaxed text-ink-secondary max-md:pb-5">
        {source && (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span>
              {source.updated
                ? t("modelIndex.updated", { updated: day(source.updated), checked: day(source.retrievedAt) })
                : t("modelIndex.checked", { date: day(source.retrievedAt) })}
            </span>
            {stale(source.updated ?? source.retrievedAt) && (
              <span className="rounded-md border border-warning/30 bg-warning/10 px-1.5 text-[11px] font-medium text-warning">
                {t(source.updated ? "modelIndex.stale" : "modelIndex.staleChecked", { date: day(source.updated ?? source.retrievedAt) })}
              </span>
            )}
          </div>
        )}
        {sources.length > 0 && (
          <details className="mt-1">
            <summary className="cursor-pointer select-none">
              {t("modelIndex.sources")} {[...new Set(sources.map((point) => point.sourceLabel))].join(" · ")}
            </summary>
            <ul className="mt-1 flex flex-col gap-0.5">
              {sources.map((point) => (
                <li key={point.source} className="truncate">
                  <a href={point.source} target="_blank" rel="noreferrer" className="text-accent-text underline-offset-2 hover:underline">
                    {point.source.replace(/^https:\/\//, "")}
                  </a>
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
    </div>
  );
}
