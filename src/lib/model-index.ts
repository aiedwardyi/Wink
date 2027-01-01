import type { InstanceInfo } from "@/state/store";
import { MODEL_INDEX_ENTRIES, type ModelIndexEntry, type ModelIndexKey, type ModelPrice, type ModelRates } from "../../shared/model-index-data.ts";
import { GLIMMER_NAME } from "../../shared/local-models.ts";
import { isGrok5 } from "../../shared/model-effort.ts";
import { isHandPickedEngineKind } from "../../shared/model-selection.ts";
import { PICKER_MODEL_IDS, pickerModels, pickerRows } from "./cross-model-picker";

export const MODEL_INDEXES: readonly ModelIndexKey[] = ["intelligence", "coding", "agentic", "design", "security", "general", "legal", "cost"];

// One hue per lab. Google and OpenAI, and on light Anthropic and Glimmer, sit below the all-pairs
// colorblind floor; every other lab folds into the gray "other" slot and leans on its label.
export const CHART_PROVIDERS = ["anthropic", "openai", "google", "xai", "meta", "glimmer", "other"] as const;
export type ChartProvider = (typeof CHART_PROVIDERS)[number];

const DRIVER_PROVIDER: Record<string, string> = {
  claudeAgent: "anthropic",
  codex: "openai",
  antigravityAgent: "google",
  grokAgent: "xai",
  museAgent: "meta",
  glimmerAgent: "glimmer",
};

const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max", "default"];

export interface CatalogModel {
  provider: string;
  model: string;
  label: string;
}

export interface ModelIndexPoint extends ModelIndexEntry {
  key: string;
  /** List price; every effort of a model shares it. */
  price?: ModelPrice;
}

const PICKER = new Set(PICKER_MODEL_IDS);

/** It runs on the person's own PC: no bill comes, whatever renting it costs. */
export const runsFree = (model: string) => MODEL_INDEX_ENTRIES.some((entry) => entry.model === model && entry.cost === 0);

export const formatUsd = (value: number) => `$${Number.isInteger(value) ? value : value.toFixed(2)}`;

/** Cost per task like AA's page: 2 significant figures under a cent, 2 decimals above. */
export const formatCost = (usd: number) => (usd < 0.01 ? `$${Number(usd.toPrecision(2))}` : `$${usd.toFixed(2)}`);

/** Input / output USD per 1M tokens, e.g. "$4 / $20". */
export const formatPrice = ({ input, output }: ModelPrice) => `${formatUsd(input)} / ${formatUsd(output)}`;

/** The one clock the index reads: today as a local YYYY-MM-DD. */
export function modelIndexToday(now = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

/** The 7:2:1 blend (cache hit / input / output) behind a cost score. */
export const blendedPrice = ({ input, cachedInput, output }: ModelRates) => (7 * cachedInput + 2 * input + output) / 10;

/** A promo price keeps its `next` until that date arrives, then the `next` rates replace it. */
export function priceOn(price: ModelPrice, today: string): ModelPrice {
  const { next } = price;
  if (!next || today < next.from) return price;
  const { input, cachedInput, output } = next;
  const { until: _until, next: _next, ...rest } = price;
  return { ...rest, input, cachedInput, output };
}

export const indexId = (model: string) => isGrok5(model) ? "grok-5" : model.replace(/^(gemini-.+)-(xhigh|high|medium|low)$/, "$1");

export function pickerPrice(model: string, today = modelIndexToday()): string | undefined {
  const id = indexId(model);
  const price = MODEL_INDEX_ENTRIES.find((entry) => entry.index === "cost" && entry.model === id)?.price;
  return price ? formatPrice(priceOn(price, today)) : undefined;
}

/** A cost row at the price in effect on `today`; its score follows. Rows with no `next` come back as is. */
function entryOn(entry: ModelIndexEntry, today: string): ModelIndexEntry {
  if (!entry.price?.next || today < entry.price.next.from) return entry;
  const price = priceOn(entry.price, today);
  return { ...entry, price, score: blendedPrice(price), sourceLabel: entry.sourceLabel.replace(/, promo price through \d{4}-\d{2}-\d{2}/, "") };
}

export function chartProvider(provider: string): ChartProvider {
  return (CHART_PROVIDERS as readonly string[]).includes(provider) ? (provider as ChartProvider) : "other";
}

export function effortRank(effort: string): number {
  const rank = EFFORT_ORDER.indexOf(effort);
  return rank < 0 ? EFFORT_ORDER.length : rank;
}

/** The models Wink's picker offers, so a newly added model shows up with no data edits. */
export function winkCatalog(instances: InstanceInfo[]): CatalogModel[] {
  const seen = new Set<string>();
  const offered = instances.filter((instance) => !isHandPickedEngineKind(instance.driverKind) || instance.snapshot.state === "available");
  return pickerModels(pickerRows(offered, { instanceId: "", model: "" })).flatMap(({ instance, cell }) => {
    const option = cell.options[0];
    // Contributor shares its base model's scores; only its price differs.
    if (!option || option.id.endsWith("-contributor")) return [];
    const model = indexId(option.id);
    if (seen.has(model)) return [];
    seen.add(model);
    return [{ provider: DRIVER_PROVIDER[instance.driverKind] ?? "other", model, label: cell.label }];
  });
}

/** Benchmarks with at least one published score; an empty one gets no tab. */
export function scoredIndexes(entries: readonly ModelIndexEntry[] = MODEL_INDEX_ENTRIES): ModelIndexKey[] {
  const visible = ours(entries, []);
  return MODEL_INDEXES.filter((index) => visible.some((entry) => entry.index === index));
}

/** Points no cheaper point beats, cheapest first. */
export function paretoFrontier<T extends Pick<ModelIndexPoint, "cost" | "score">>(points: readonly T[]): T[] {
  const frontier: T[] = [];
  const priced = points.filter((point) => point.cost).sort((a, b) => a.cost! - b.cost! || b.score - a.score);
  for (const point of priced) if (!frontier.length || point.score > frontier[frontier.length - 1]!.score) frontier.push(point);
  return frontier;
}

/**
 * Shape slot per model, unique within its color slot. Hashed from the id, so a
 * new model never reshuffles the others unless it collides.
 */
export function modelShapes(slots: number, entries: readonly ModelIndexEntry[] = MODEL_INDEX_ENTRIES): Map<string, number> {
  const groups = new Map<ChartProvider, Set<string>>();
  for (const { provider, model } of entries) {
    const slot = chartProvider(provider);
    groups.set(slot, (groups.get(slot) ?? new Set()).add(model));
  }
  const out = new Map<string, number>();
  for (const models of groups.values()) {
    let taken = new Set<number>();
    for (const model of [...models].sort()) {
      if (taken.size >= slots) taken = new Set();
      let shape = ([...model].reduce((hash, ch) => Math.imul(hash ^ ch.charCodeAt(0), 16777619), 2166136261) >>> 0) % slots;
      while (taken.has(shape)) shape = (shape + 1) % slots;
      taken.add(shape);
      out.set(model, shape);
    }
  }
  return out;
}

/** Picker models only, and Jennova only where this PC offers it: anything else in the data never reaches the chart. */
const ours = (entries: readonly ModelIndexEntry[], catalog: readonly CatalogModel[]) => entries
  .filter((entry) => PICKER.has(entry.model) && (entry.provider !== "glimmer" || catalog.some(({ model }) => model === entry.model)))
  .map((entry) => (entry.provider === "glimmer" ? { ...entry, label: GLIMMER_NAME } : entry));

function priceByModel(entries: readonly ModelIndexEntry[], today: string): Map<string, ModelPrice | undefined> {
  return new Map(entries.filter((entry) => entry.index === "cost").map((entry) => [entry.model, entryOn(entry, today).price]));
}

export function indexView(
  index: ModelIndexKey,
  catalog: CatalogModel[],
  entries: readonly ModelIndexEntry[] = MODEL_INDEX_ENTRIES,
  today = modelIndexToday(),
): { points: ModelIndexPoint[]; missing: CatalogModel[] } {
  const own = ours(entries, catalog);
  const prices = priceByModel(own, today);
  const points = own
    .filter((entry) => entry.index === index)
    .map((entry) => (index === "cost" ? entryOn(entry, today) : entry))
    .map((entry) => ({ ...entry, key: `${entry.model}:${entry.effort}`, price: prices.get(entry.model) }));
  // A model on the reader's own PC has no list price and no price list to credit.
  const free = index === "cost" && own.find(({ cost }) => cost === 0);
  if (free) points.push({ ...free, index, effort: "all", key: `${free.model}:all`, score: 0, cost: undefined, source: "", sourceLabel: "", price: undefined });
  const scored = new Set(points.map((point) => point.model));
  return { points, missing: catalog.filter(({ model }) => !scored.has(model)) };
}

type Mark = Pick<ModelIndexPoint, "key" | "provider" | "model" | "label" | "effort" | "price">;

/** Every model + effort in the data, so marks stay mounted and glide between indexes. */
export function markUniverse(catalog: readonly CatalogModel[], entries: readonly ModelIndexEntry[] = MODEL_INDEX_ENTRIES, today = modelIndexToday()): Mark[] {
  const own = ours(entries, catalog);
  const prices = priceByModel(own, today);
  const marks = new Map<string, Mark>();
  for (const { provider, model, label, effort } of own) {
    const key = `${model}:${effort}`;
    if (!marks.has(key)) marks.set(key, { key, provider, model, label, effort, price: prices.get(model) });
  }
  return [...marks.values()];
}

/** Round linear domain and its ticks, roughly `count` of them. */
export function linearTicks(min: number, max: number, count = 5): { domain: [number, number]; ticks: number[] } {
  if (max <= min) max = min + 1;
  const raw = (max - min) / count;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * magnitude).find((s) => s >= raw) ?? raw;
  const lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  const ticks: number[] = [];
  for (let value = lo; value <= hi + step / 2; value += step) ticks.push(Number(value.toFixed(6)));
  return { domain: [lo, hi], ticks };
}

/** 1-2-5 ticks inside a log domain. */
export function logTicks(min: number, max: number, steps: readonly number[] = [1, 2, 5]): number[] {
  const ticks: number[] = [];
  for (let exp = Math.floor(Math.log10(min)); exp <= Math.ceil(Math.log10(max)); exp++) {
    for (const m of steps) {
      const value = m * 10 ** exp;
      if (value >= min && value <= max) ticks.push(Number(value.toPrecision(6)));
    }
  }
  return ticks.length < 3 && steps.length < 9 ? logTicks(min, max, [1, 2, 3, 4, 5, 6, 7, 8, 9]) : ticks;
}

/** Thins log ticks (1-2-5, then 1-3, then decades) until neighbouring labels clear each other. */
export function fitLogTicks(min: number, max: number, plot: number, labelWidth: (usd: number) => number, gap = 8): number[] {
  const span = Math.log10(max / min);
  const fits = (ticks: number[]) =>
    ticks.every((tick, i) => {
      const prev = ticks[i - 1];
      return prev === undefined || (Math.log10(tick / prev) / span) * plot >= (labelWidth(prev) + labelWidth(tick)) / 2 + gap;
    });
  let ticks: number[] = [];
  for (const steps of [[1, 2, 5], [1, 3], [1]]) {
    ticks = logTicks(min, max, steps);
    if (fits(ticks)) break;
  }
  return ticks;
}
