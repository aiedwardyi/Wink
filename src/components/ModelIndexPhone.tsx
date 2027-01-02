// The phone opens on Ranked. Pinch and zoom live in the expanded chart.
import { useEffect, useId, useRef, useState, type ReactNode, type CSSProperties, type KeyboardEvent, type Touch } from "react";
import { ChevronDown, Maximize2 } from "lucide-react";
import { cn } from "@/lib/cn";
import type { Translate } from "@/lib/i18n";
import { chartProvider, effortRank, fitLogTicks, formatCost, linearTicks, logTicks, type ChartProvider, type ModelIndexPoint } from "@/lib/model-index";
import { chipEffortLabel, chipEffortShortLabel } from "@/lib/model-chip";
import { alignLabel, BADGE, effortRadius, effortSegments, FREE_ROOM, nearestEffort, plotCost, spreadEfforts, type ChartSelection, type PhoneModel, type Segment, type Spot } from "./ModelIndexPlot";
import { brandInk, ProviderMark } from "./ProviderIcons";
import { edgeFade } from "./Segmented";
import { AccountPicker } from "./UsageAccounts";

export const PROVIDER_NAME = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  xai: "xAI",
  meta: "Meta",
  glimmer: "Jennova",
} satisfies Record<Exclude<ChartProvider, "other">, string>;

const DRIVER = {
  anthropic: "claudeAgent",
  openai: "codex",
  google: "geminiAgent",
  xai: "grokAgent",
  meta: "museAgent",
  glimmer: "glimmerAgent",
} satisfies Record<Exclude<ChartProvider, "other">, string>;

// Best value looks only at the top of the list, so a cheap low scorer never takes it.
const VALUE_POOL = 9;
const CHART_HEIGHT = 350;
const PLOT = { top: 6, right: 12, bottom: 44, left: 36 };
// Two names closer than this read as one, like "Gemini 4 Carbon Opus 5.5".
const NAME_GAP = 10;

const color = (provider: string) => `var(--mi-${chartProvider(provider)})`;
export const seriesStyle = (provider: string): CSSProperties & { "--mi-series": string } => ({ "--mi-series": color(provider) });
const shortLabel = (label: string) => label.replace(/^Claude /, "");

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** One row per model at its best effort; Cost ranks cheapest first. */
export function rankModels(points: readonly ModelIndexPoint[], cheapest: boolean): PhoneModel[] {
  const groups = new Map<string, ModelIndexPoint[]>();
  for (const point of points) groups.set(point.model, [...(groups.get(point.model) ?? []), point]);
  const better = (a: number, b: number) => (cheapest ? a < b : a > b);
  return [...groups.values()]
    .map((list) => {
      const efforts = [...list].sort((a, b) => effortRank(a.effort) - effortRank(b.effort));
      const best = efforts.reduce((top, point) => (better(point.score, top.score) ? point : top));
      return { model: best.model, label: best.label, provider: chartProvider(best.provider), rank: 0, best, efforts };
    })
    .sort((a, b) => (cheapest ? a.best.score - b.best.score : b.best.score - a.best.score))
    .map((row, i) => ({ ...row, rank: i + 1 }));
}

export function bestValue(rows: readonly PhoneModel[]): string | undefined {
  const priced = rows.slice(0, VALUE_POOL).filter((row) => row.best.cost);
  if (priced.length < 2) return undefined;
  return priced.reduce((top, row) => (row.best.score / row.best.cost! > top.best.score / top.best.cost! ? row : top)).model;
}

function Avatar({ provider, size, pressed }: { provider: ChartProvider; size: number; pressed?: boolean }) {
  const radius = size > 20 ? "rounded-lg" : "rounded-[4px]";
  return provider !== "other" ? (
    <span className={cn("flex shrink-0 items-center justify-center", radius)} style={{ width: size, height: size, ...(pressed ? { "--color-ink": "var(--color-panel)" } : brandInk(DRIVER[provider])) } as CSSProperties}>
      <ProviderMark driverKind={DRIVER[provider]} size={size * 0.75} />
    </span>
  ) : (
    <span aria-hidden className={cn("block shrink-0", radius)} style={{ width: size, height: size, background: color(provider) }} />
  );
}

export function PhoneBadge({ provider, r }: { provider: ChartProvider; r: number }) {
  const size = r * 1.5;
  return provider === "other" ? (
    <circle r={r} style={{ fill: color(provider) }} />
  ) : (
    <g transform={`translate(${-size / 2} ${-size / 2})`} style={brandInk(DRIVER[provider])}>
      <ProviderMark driverKind={DRIVER[provider]} size={size} />
    </g>
  );
}

/** Index pills that scroll sideways under an edge fade; the picked one scrolls into view. */
export function PhoneTabs<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: Array<{ id: T; label: string }>; onChange: (id: T) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [mask, setMask] = useState<string | undefined>();
  useEffect(() => {
    const row = ref.current;
    if (!row) return;
    row.querySelector<HTMLElement>('[aria-checked="true"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    setMask(edgeFade(row, 44));
  }, [value]);
  return (
    <div
      ref={ref}
      role="radiogroup"
      aria-label={label}
      onScroll={(e) => setMask(edgeFade(e.currentTarget, 44))}
      className="-mx-4 flex gap-1.5 overflow-x-auto px-4 pt-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      style={{ maskImage: mask, WebkitMaskImage: mask }}
    >
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          role="radio"
          aria-checked={value === option.id}
          onClick={() => onChange(option.id)}
          className={cn(
            "flex h-[34px] shrink-0 items-center whitespace-nowrap rounded-full px-3.5 text-[14px] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus",
            value === option.id ? "bg-ink font-semibold text-panel" : "bg-inset text-ink-secondary",
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/** Ranked | Chart at full width, built on Segmented. */
export function PhoneSwitch({ children }: { children: ReactNode }) {
  return (
    <div className="[&>[role=radiogroup]]:w-full [&_[aria-checked=true]]:font-semibold [&_[role=radio]]:flex-1 [&_[role=radio]]:py-1.5 [&_[role=radio]]:text-[14px]">
      {children}
    </div>
  );
}

export function ProviderChips({ providers, value, onChange, t }: { providers: ChartProvider[]; value: ChartProvider | null; onChange: (provider: ChartProvider | null) => void; t: Translate }) {
  const chip = "flex h-7 items-center gap-1.5 rounded-full border text-[13px]";
  const on = "border-ink bg-ink font-semibold text-panel";
  return (
    <div className="flex flex-wrap gap-1.5">
      <button type="button" aria-pressed={!value} onClick={() => onChange(null)} className={cn(chip, "px-3", value ? "border-hairline text-ink" : on)}>
        {t("modelIndex.all")}
      </button>
      {providers.map((provider) => (
        <button
          key={provider}
          type="button"
          aria-pressed={value === provider}
          onClick={() => onChange(value === provider ? null : provider)}
          className={cn(chip, "pl-1.5 pr-2.5", value === provider ? on : "border-hairline text-ink")}
        >
          <Avatar provider={provider} size={16} pressed={value === provider} />
          <span aria-hidden className="size-2.5 shrink-0 rounded-full" style={{ background: color(provider) }} />
          {provider === "other" ? t("modelIndex.provider.other") : PROVIDER_NAME[provider]}
        </button>
      ))}
    </div>
  );
}

function niceTop(max: number) {
  const step = 10 ** Math.floor(Math.log10(max));
  return Math.ceil(max / step) * step;
}

export function PhoneRanked({
  rows,
  value,
  title,
  hint,
  chips,
  valueText,
  tierText,
  unit,
  t,
}: {
  rows: PhoneModel[];
  value?: string;
  title: string;
  hint: string;
  chips: ReactNode;
  valueText: (point: ModelIndexPoint) => string;
  tierText: (point: ModelIndexPoint) => string | null;
  unit: string;
  t: Translate;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const top = niceTop(Math.max(1e-9, ...rows.map((row) => row.best.score)));
  return (
    <div data-mi-ranked className="flex flex-col">
      <div className="flex items-baseline justify-between gap-3 text-[12.5px] text-ink-secondary">
        <span>
          <b className="font-semibold text-ink">{title}</b> · {hint}
        </span>
        <span className="shrink-0">{t("modelIndex.modelCount", { count: rows.length })}</span>
      </div>
      <div className="pb-1.5 pt-2.5">{chips}</div>
      <div className="-mx-4 pt-0.5">
        {rows.map((row) => {
          const expanded = open === row.model;
          return (
            <button
              key={row.model}
              type="button"
              data-mi-row={row.model}
              aria-expanded={expanded}
              onClick={() => setOpen(expanded ? null : row.model)}
              className="flex min-h-[58px] w-full flex-wrap items-center gap-x-2.5 gap-y-1 border-t border-hairline/45 px-4 py-2 text-left first:border-t-0"
            >
              <span className="w-[22px] shrink-0 text-right text-[13px] tabular-nums text-ink-secondary">{row.rank}</span>
              <Avatar provider={row.provider} size={32} />
              <span className="min-w-min flex-1">
                <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                  <span data-mi-name className="text-[15px] font-semibold leading-5 text-ink">{row.label}</span>
                  {row.best.effort !== "all" && (
                    <span className="rounded-full border border-hairline px-1.5 text-[11.5px] font-medium leading-4 text-ink-secondary">{row.best.effort}</span>
                  )}
                </span>
                <span className="mt-1.5 block h-1.5 overflow-hidden rounded-[3px] bg-inset">
                  <span data-mi-bar className="block h-full rounded-[3px]" style={{ width: `${(row.best.score / top) * 100}%`, background: color(row.provider) }} />
                </span>
                {expanded && (
                  <span className="mt-2 flex flex-wrap gap-1.5">
                    {row.efforts.map((point) => (
                      <span
                        key={point.key}
                        className={cn("rounded-full border px-2 py-0.5 text-[12.5px] tabular-nums", point === row.best ? "border-ink bg-inset text-ink" : "border-hairline text-ink-secondary")}
                      >
                        {point.effort !== "all" && `${point.effort} `}
                        <b className="font-semibold text-ink">{valueText(point)}</b>
                        {point.cost ? ` · ${formatCost(point.cost)}` : point.cost === 0 ? ` · ${t("model.free")}` : ""}
                      </span>
                    ))}
                  </span>
                )}
                {expanded && tierText(row.best) && (
                  <span data-mi-tier className="mt-1.5 block text-[12px] text-ink-secondary">{tierText(row.best)}</span>
                )}
                {expanded && row.best.index === "cost" && row.best.price && (
                  <span className="mt-1.5 block text-[12px] text-ink-secondary">{t("modelIndex.blendedLine", { value: `$${Number(row.best.score.toPrecision(3))}` })}</span>
                )}
              </span>
              <span data-mi-value className="ml-auto min-w-[76px] self-start text-right tabular-nums">
                <span className="block text-[18px] font-semibold leading-[22px] text-ink">{valueText(row.best)}</span>
                {row.best.cost ? <span className="block whitespace-nowrap text-[12px] text-ink-secondary">{t("modelIndex.perUnit", { cost: formatCost(row.best.cost), unit })}</span> : row.best.cost === 0 ? <span className="block whitespace-nowrap text-[12px] text-ink-secondary">{t("model.free")}</span> : null}
                {row.model === value && <span className="block whitespace-nowrap text-[11.5px] font-semibold lowercase text-accent-text">{t("modelIndex.bestValue")}</span>}
              </span>
            </button>
          );
        })}
      </div>
      <div className="pointer-events-none sticky bottom-0 -mx-4 flex h-16 items-end justify-center bg-gradient-to-b from-transparent to-panel to-55% pb-3 text-[12.5px] text-ink-secondary">
        {t("modelIndex.tapModel")}
      </div>
    </div>
  );
}

type Box = { x: number; y: number; w: number; h: number };
const overlaps = (a: Box, b: Box) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

/** Liang-Barsky: does segment a-b pass through the box? */
export function crosses(a: Spot, b: Spot, box: Box) {
  if (Math.max(a.x, b.x) < box.x || Math.min(a.x, b.x) > box.x + box.w || Math.max(a.y, b.y) < box.y || Math.min(a.y, b.y) > box.y + box.h) return false;
  let [t0, t1] = [0, 1];
  const [dx, dy] = [b.x - a.x, b.y - a.y];
  for (const [p, q] of [[-dx, a.x - box.x], [dx, box.x + box.w - a.x], [-dy, a.y - box.y], [dy, box.y + box.h - a.y]] as const) {
    if (p === 0) {
      if (q < 0) return false;
      continue;
    }
    const r = q / p;
    if (p < 0) t0 = Math.max(t0, r);
    else t1 = Math.min(t1, r);
    if (t0 > t1) return false;
  }
  return true;
}

/** Re-renders when a web font finishes loading, so text first measured in a fallback font is placed again. */
export function useFontLoads() {
  const [, setLoads] = useState(0);
  useEffect(() => {
    // happy-dom has no FontFaceSet.
    const fonts: FontFaceSet | undefined = document.fonts;
    if (!fonts?.addEventListener) return;
    const loaded = () => setLoads((n) => n + 1);
    fonts.addEventListener("loadingdone", loaded);
    return () => fonts.removeEventListener("loadingdone", loaded);
  }, []);
}

let canvas: CanvasRenderingContext2D | null | undefined;
// getComputedStyle forces a style pass, so read the font once per placement, not per name.
function measurer() {
  canvas ??= document.createElement("canvas").getContext("2d");
  const ctx = canvas;
  if (!ctx) return (text: string) => text.length * 7;
  ctx.font = `600 12.5px ${getComputedStyle(document.body).fontFamily}`;
  return (text: string) => ctx.measureText(text).width;
}

type Name = { x: number; y: number; anchor: "start" | "middle" | "end"; leader?: [Spot, Spot] };

/** Each name takes the first spot near its badge that clears the frame, the other names and every badge; one that fits nowhere stays unnamed. */
export function placeNames(named: Array<{ id: string; text: string; at: Spot }>, dots: Spot[], frame: { left: number; top: number; right: number; bottom: number }, taken: Box[] = [], r = BADGE, paths: Segment[] = []) {
  const placed: Box[] = [];
  const leaders: Array<[Spot, Spot]> = [];
  // The badge's halo reaches 1.5px past r.
  const pad = (dot: Spot) => ({ x: dot.x - r - 2, y: dot.y - r - 2, w: r * 2 + 4, h: r * 2 + 4 });
  const marks = [...dots.map(pad), ...taken];
  const out = new Map<string, Name>();
  const measure = measurer();
  for (const { id, text, at } of named) {
    const w = measure(text);
    // Taller than the glyphs: Korean fallback fonts set a higher ascent.
    const h = 16;
    const near = r + 6;
    const hug = [
      { dx: near, dy: 4, anchor: "start" as const },
      { dx: -near, dy: 4, anchor: "end" as const },
      { dx: 0, dy: -near, anchor: "middle" as const },
      { dx: 0, dy: near + 11, anchor: "middle" as const },
      { dx: r, dy: -r, anchor: "start" as const },
      { dx: -r, dy: -r, anchor: "end" as const },
      { dx: r, dy: r + 11, anchor: "start" as const },
      { dx: -r, dy: r + 11, anchor: "end" as const },
    ].map((side) => {
      const x = at.x + side.dx;
      const left = side.anchor === "end" ? x - w : side.anchor === "middle" ? x - w / 2 : x;
      return { x, y: at.y + side.dy, anchor: side.anchor, box: { x: left, y: at.y + side.dy - 12, w, h }, far: false };
    });
    // Rings are rarely needed, so build them only once every hug spot is taken.
    function* rings() {
      for (const reach of [24, 36, 50]) {
        for (const deg of [0, 180, -30, 30, 150, -150, -60, 60, 120, -120, -90, 90]) {
          const [cos, sin] = [Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180)];
          const cx = at.x + cos * (reach + (w / 2) * Math.abs(cos));
          const cy = at.y + sin * (reach + (h / 2) * Math.abs(sin));
          const { x, y } = alignLabel(at, cx - w / 2, cy - h / 2, w, h, frame);
          yield { x: x + w / 2, y: y + 12, anchor: "middle" as const, box: { x, y, w, h }, far: true };
        }
      }
    }
    const own = pad(at);
    const leaderOf = (box: Box): [Spot, Spot] | undefined => {
      const to = { x: Math.min(Math.max(at.x, box.x), box.x + box.w), y: Math.min(Math.max(at.y, box.y), box.y + box.h) };
      const along = Math.hypot(to.x - at.x, to.y - at.y);
      // Shorter lines vanish under the name's halo, which then cuts into the selection ring.
      const start = r + 4;
      if (along - start < 4) return undefined;
      return [{ x: at.x + ((to.x - at.x) / along) * start, y: at.y + ((to.y - at.y) / along) * start }, to];
    };
    const fits = ({ box, far }: { box: Box; far: boolean }) => {
      const line = far ? leaderOf(box) : undefined;
      if (far && !line) return false;
      return (
        box.x >= frame.left &&
        box.x + box.w <= frame.right &&
        box.y >= frame.top &&
        box.y + box.h <= frame.bottom &&
        !placed.some((other) => overlaps(box, { x: other.x - NAME_GAP, y: other.y - 2, w: other.w + NAME_GAP * 2, h: other.h + 4 })) &&
        !marks.some((mark) => overlaps(box, mark)) &&
        !leaders.some(([a, b]) => crosses(a, b, box)) &&
        !paths.some(([a, b]) => crosses(a, b, box)) &&
        !(line && [...placed, ...marks].some((other) => !overlaps(other, own) && crosses(line[0], line[1], other)))
      );
    };
    let spot = hug.find(fits);
    if (!spot) for (const ring of rings()) if (fits(ring)) { spot = ring; break; }
    if (!spot) continue;
    placed.push(spot.box);
    const leader = spot.far ? leaderOf(spot.box) : undefined;
    if (leader) leaders.push(leader);
    out.set(id, { x: spot.x, y: spot.y, anchor: spot.anchor, leader });
  }
  return out;
}

function effortLabel(point: ModelIndexPoint, t: Translate) {
  if (point.effort === "all") return "";
  if (point.effort === "default") return t("modelIndex.chart.default");
  return chipEffortLabel(point.effort, t);
}

export function ChartDetails({
  rows, active, onPick, valueText, unit, t,
}: ChartSelection & { valueText: (point: ModelIndexPoint) => string; unit: string; t: Translate }) {
  const model = rows.find((row) => row.model === active?.model);
  if (!active || !model) return null;
  const cost = (point: ModelIndexPoint) => point.cost
    ? t("modelIndex.chart.perUnit", { cost: formatCost(point.cost), unit })
    : t(point.cost === 0 ? "model.free" : "modelIndex.chart.noPrice");
  const effort = effortLabel(active, t);
  return (
    <div data-mi-details className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-hairline bg-raised p-2.5" style={seriesStyle(model.provider)}>
      <div className="flex min-w-0 flex-[1_1_232px] items-center gap-2">
        <div data-mi-model className="relative min-w-0 flex-1 rounded-md has-focus-visible:outline-2 has-focus-visible:outline-focus">
          <div className="flex min-h-11 items-center gap-2">
            <Avatar provider={model.provider} size={26} />
            <div className="min-w-0">
              <div className="flex items-center gap-1 text-[14px] font-semibold leading-5 text-ink">
                {model.label}
                <ChevronDown size={15} className="shrink-0 text-ink-secondary" />
              </div>
              <div className="text-[12.5px] leading-5 text-ink-secondary">
                {active === model.best && `#${model.rank}${effort ? " · " : ""}`}{effort}
              </div>
            </div>
          </div>
          <AccountPicker
            field="combobox"
            label={t("model.choose")}
            accounts={rows.map((row) => ({ id: row.model, name: row.label }))}
            viewedId={model.model}
            select={(id) => onPick(rows.find((row) => row.model === id)!.dot)}
            className="absolute inset-0"
            triggerClassName="h-full opacity-0 [@media(pointer:coarse)]:h-full"
          />
        </div>
        <div data-mi-callout={active.key} aria-live="polite" aria-atomic="true" className="shrink-0 text-right tabular-nums">
          <span className="sr-only">{model.label} {effort} </span>
          <div className="flex items-baseline justify-end gap-1.5">
            <span className="text-[12px] text-ink-secondary">{t("modelIndex.chart.score")}</span>
            <b className="text-[21px] font-semibold leading-6 text-ink">{valueText(active)}</b>
          </div>
          <div className="text-[13px] font-medium leading-5 text-ink">{cost(active)}</div>
        </div>
      </div>
      {model.efforts.length > 1 && (
        <div role="group" aria-label={t("model.effort")} className="flex min-w-0 flex-[1.25_1_275px] flex-wrap gap-1">
          {model.efforts.map((point) => (
            <button
              type="button"
              key={point.key}
              data-mi-choice={point.effort}
              aria-label={`${effortLabel(point, t)}, ${valueText(point)}, ${cost(point)}`}
              aria-pressed={point.key === active.key}
              className="flex min-h-12 min-w-11 flex-1 flex-col items-center justify-center rounded-lg border border-hairline/60 bg-panel text-ink hover:bg-control focus-visible:outline-2 focus-visible:outline-focus"
              onClick={() => onPick(point)}
            >
              <span className="text-[11.5px] font-medium leading-4">{chipEffortShortLabel(point.effort, t)}</span>
              <b className="text-[14px] font-semibold tabular-nums leading-5">{valueText(point)}</b>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function PhoneChart({
  rows, active, onPick, width, title, percent, tick, chips, foot, details, onFull, unit, t,
}: ChartSelection & {
  width: number;
  title: string;
  percent: boolean;
  tick: (value: number) => string;
  chips: ReactNode;
  foot: ReactNode;
  details: ReactNode;
  unit: string;
  onFull: () => void;
  t: Translate;
}) {
  useFontLoads();
  const clip = `mi-badge${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const W = width + 16;
  const H = CHART_HEIGHT;
  const [left, right, top, bottom] = [PLOT.left, W - PLOT.right, PLOT.top, H - PLOT.bottom];
  const all = rows.flatMap((row) => row.priced);
  const costs = all.flatMap((point) => point.cost || []);
  const scores = all.map((point) => point.score);
  const [x0, x1]: [number, number] = costs.length ? [Math.log10(Math.min(...costs) / 1.6), Math.log10(Math.max(...costs) * 1.6)] : [-2, 2];
  const x = (usd: number) => left + ((Math.log10(usd) - x0) / (x1 - x0 || 1)) * (right - left);
  const candidates = Math.floor(x1) - Math.ceil(x0) >= 2
    ? logTicks(10 ** x0, 10 ** x1, [1])
    : fitLogTicks(10 ** x0, 10 ** x1, right - left, (usd) => `$${usd}`.length * 7);
  const free = all.find((point) => point.cost === 0);
  const freeX = free ? x(plotCost(free, [x0, x1])) : -Infinity;
  const xTicks: number[] = [];
  for (const usd of candidates.filter((usd) => x(usd) > freeX + FREE_ROOM)) {
    const prev = xTicks.at(-1);
    if (!prev || x(usd) - x(prev) >= (`$${usd}$${prev}`.length * 7) / 2 + 8) xTicks.push(usd);
  }

  const lo = scores.length ? Math.min(...scores) : 0;
  const hi = scores.length ? Math.max(...scores) : 100;
  const pad = (hi - lo || 1) * 0.1;
  const {
    domain: [y0, y1],
    ticks: grid,
  } = linearTicks(Math.max(0, lo - pad), Math.min(percent ? 100 : Infinity, hi + pad), 7);
  const y = (score: number) => bottom - ((score - y0) / (y1 - y0 || 1)) * (bottom - top);

  const badges = new Set(rows.map((row) => row.dot.key));
  const positions = new Map(all.map((point) => [point.key, { x: x(plotCost(point, [x0, x1])), y: y(point.score) }]));
  const drawn = spreadEfforts(positions, badges, { left, top, right, bottom });
  const tracks = rows.map((row) => row.priced.map((point) => ({
    point, ...drawn.get(point.key)!, radius: effortRadius(point === row.dot, row.model === active?.model),
  })));
  const series = rows.map((row, i) => ({ ...row, at: drawn.get(row.dot.key)!, track: tracks[i]! }));
  const paid = rows.filter((row) => row.dot.cost);
  const quad = paid.length >= 3 ? { x: x(10 ** median(paid.map((row) => Math.log10(row.dot.cost!)))), y: y(median(paid.map((row) => row.dot.score))) } : undefined;
  const bestValue = t("modelIndex.bestValue");
  const names = placeNames(
    series.map((row) => ({ id: row.model, text: shortLabel(row.label), at: row.at })),
    series.map((row) => row.at),
    { left, top, right: W + 4, bottom },
    [
      ...(quad ? [{ x: left + 2, y: top + 2, w: bestValue.length * 7 + 10, h: 14 }] : []),
      ...tracks.flat().map((at) => ({ x: at.x - 6, y: at.y - 6, w: 12, h: 12 })),
    ],
    BADGE,
    effortSegments(tracks),
  );
  const selected = active && drawn.get(active.key);
  const ordered = [...series].reverse().sort((a, b) => Number(a.model === active?.model) - Number(b.model === active?.model));
  const contact = useRef<Touch | null>(null);
  const action = (point: ModelIndexPoint) => ({
    role: "button",
    tabIndex: 0,
    "aria-label": `${point.label} ${effortLabel(point, t)}, ${tick(Number(point.score.toFixed(1)))}, ${point.cost ? formatCost(point.cost) : t("model.free")}`,
    "aria-pressed": point === active,
    "data-mi-stop": point.key,
    className: "cursor-pointer outline-none focus-visible:stroke-focus focus-visible:stroke-[3px]",
    onClick: () => onPick(point),
    onKeyDown: (event: KeyboardEvent<SVGCircleElement>) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      onPick(point);
    },
  });

  return (
    <div data-mi-phone-chart className="flex flex-col">
      <div className="-mt-2 flex items-center justify-between gap-2">
        <span className="text-[13px] font-medium text-ink">↑ {title}</span>
        <button
          type="button"
          onClick={onFull}
          className="-mr-2 flex size-11 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-control"
          aria-label={t("modelIndex.fullScreen")}
        >
          <Maximize2 size={17} />
        </button>
      </div>
      <div className="-mx-2">
        <svg
          width={W} height={H} viewBox={`0 0 ${W} ${H}`} className="block overflow-visible" role="group" aria-label={title}
          onPointerDown={() => { contact.current = null; }}
          onTouchStart={(event) => { contact.current = event.touches.length === 1 ? event.touches[0]! : null; }}
          onTouchCancel={() => { contact.current = null; }}
          onClickCapture={(event) => {
            // A browser can snap both the target and the click coordinates to a nearby mark.
            // Wait for a real click so scrolling and pinch gestures never pick on touchend.
            const { clientX, clientY } = contact.current ?? event;
            contact.current = null;
            if (!event.detail || document.elementFromPoint(clientX, clientY)?.closest("[data-mi-name]")) return;
            event.stopPropagation();
            const frame = event.currentTarget.getBoundingClientRect();
            const point = nearestEffort({ x: clientX - frame.left, y: clientY - frame.top }, tracks, active?.model);
            if (point) onPick(point);
          }}
        >
          <defs>
            <linearGradient id={`${clip}-best`} x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" style={{ stopColor: "var(--color-ink)", stopOpacity: 0.085 }} />
              <stop offset="1" style={{ stopColor: "var(--color-ink)", stopOpacity: 0.02 }} />
            </linearGradient>
          </defs>
          {quad && (
            <>
              <rect data-mi-best x={left} y={top} width={Math.max(0, quad.x - left)} height={Math.max(0, quad.y - top)} fill={`url(#${clip}-best)`} pointerEvents="none" />
              <text x={left + 6} y={top + 12} pointerEvents="none" className="fill-ink-secondary text-[9.5px] font-semibold uppercase tracking-[0.08em]" style={{ opacity: 0.8 }}>
                {bestValue}
              </text>
            </>
          )}
          {grid.map((value, i) => (
            <g key={`y${value}`}>
              <line x1={left} x2={right} y1={y(value)} y2={y(value)} className="stroke-hairline" strokeOpacity={0.5} />
              {(grid.length < 7 || i % 2 === 0) && (
                <text x={left - 6} y={y(value) + 4} textAnchor="end" className="fill-ink-secondary text-[11px] tabular-nums">
                  {tick(value)}
                </text>
              )}
            </g>
          ))}
          {[...(free ? [{ at: freeX, label: t("model.free") }] : []), ...xTicks.map((usd) => ({ at: x(usd), label: `$${usd}` }))].map(({ at, label }) => (
            <g key={`x${label}`}>
              <line x1={at} x2={at} y1={top} y2={bottom} className="stroke-hairline" strokeOpacity={0.5} />
              <text x={at} y={bottom + 16} textAnchor="middle" className="fill-ink-secondary text-[11px] tabular-nums">
                {label}
              </text>
            </g>
          ))}
          <text x={right} y={H - 6} textAnchor="end" className="fill-ink-secondary text-[11px]">
            {t("modelIndex.axis.costLog", { unit })} →
          </text>
          {tracks.some((track) => track.length > 1) && (
            <g transform={`translate(${left} ${H - 10})`} className="fill-ink-secondary">
              <path d="M0 0H26" className="stroke-ink-secondary" strokeWidth={2} />
              {[0, 13, 26].map((cx) => <circle key={cx} cx={cx} r={3.5} className="stroke-panel" />)}
              <text x={34} y={4} className="text-[11.5px]">{t("modelIndex.effortLine")}</text>
            </g>
          )}
          <rect x={0} y={0} width={W} height={H} fill="transparent" />
          {ordered.map((row) => {
            const current = row.model === active?.model;
            return row.track.length > 1 && (
              <g key={row.model} data-mi-effort={row.model} data-mi-selected={current ? "" : undefined}>
                <polyline
                  fill="none"
                  pointerEvents="none"
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  strokeWidth={current ? 3.5 : 2}
                  strokeOpacity={current ? 1 : 0.7}
                  stroke={color(row.provider)}
                  points={row.track.map((at) => `${at.x.toFixed(1)},${at.y.toFixed(1)}`).join(" ")}
                />
              </g>
            );
          })}
          {series.map((row) => (
            <g key={row.model}>
              {row.track.map(({ point, x, y }) => point !== row.dot && (
                <circle key={point.key} cx={x} cy={y} r={row.model === active?.model ? 4.5 : 3.5} fill={color(row.provider)} stroke="var(--color-panel)" strokeWidth={1.25} {...action(point)} />
              ))}
              <g data-mi-dot={row.model} transform={`translate(${row.at.x.toFixed(1)} ${row.at.y.toFixed(1)})`}>
                <g pointerEvents="none">
                  <rect x={-9} y={-9} width={18} height={18} rx={9} className="fill-panel" />
                  <PhoneBadge provider={row.provider} r={BADGE + 1} />
                </g>
                <circle r={9} fill="transparent" {...action(row.dot)} />
              </g>
            </g>
          ))}
          {selected && active && (
            <circle data-mi-ring={active.key} cx={selected.x} cy={selected.y} r={badges.has(active.key) ? 11 : 7} fill="none" pointerEvents="none" strokeWidth={2} className="stroke-ink" />
          )}
          {series.map((row) => {
            const name = names.get(row.model);
            if (!name) return null;
            return (
              <g key={row.model}>
                {name.leader && (
                  <line x1={name.leader[0].x} y1={name.leader[0].y} x2={name.leader[1].x} y2={name.leader[1].y}
                    pointerEvents="none" strokeWidth={1.25} strokeDasharray="3 2" className="stroke-ink-secondary" strokeOpacity={row.model === active?.model ? 1 : 0.75} />
                )}
                <text
                  data-mi-name={row.model}
                  data-mi-current={row.model === active?.model ? "" : undefined}
                  x={name.x}
                  y={name.y}
                  textAnchor={name.anchor}
                  onClick={() => onPick(row.dot)}
                  className={cn("cursor-pointer fill-ink text-[12.5px]", row.model === active?.model || row.rank <= 3 ? "font-semibold" : "font-medium")}
                  style={{ ...seriesStyle(row.provider), paintOrder: "stroke", stroke: "var(--color-panel)", strokeWidth: 4, strokeLinejoin: "round" }}
                >
                  {shortLabel(row.label)}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
      <div className="mt-2">{details}</div>
      <div className="pt-2.5">{chips}</div>
      {foot && <div className="pt-2.5 text-[12px] text-ink-secondary">{foot}</div>}
    </div>
  );
}
