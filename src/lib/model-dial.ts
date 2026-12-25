import type { ModelSelection } from "@/state/store";
import { MODEL_INDEX_ENTRIES, MODEL_INDEX_SOURCES } from "../../shared/model-index-data.ts";
import { movePicker, pickerEfforts, pickerModels, selectPickerEffort, type PickerRow } from "./cross-model-picker";
import type { Translate } from "./i18n";
import { chipEffortLabel } from "./model-chip";
import { blendedPrice, effortRank, modelIndexToday, priceOn } from "./model-index";

export type DialStat = "intelligence" | "coding";

const tierOf = (model: string) => model.match(/^gemini-.+-(xhigh|high|medium|low)$/)?.[1];
const indexId = (model: string) => model.replace(/^(gemini-.+)-(xhigh|high|medium|low)$/, "$1");

const dialEntry = (model: string, effort: string | undefined, index: DialStat) => {
  const id = indexId(model);
  const level = tierOf(model) ?? effort;
  return MODEL_INDEX_ENTRIES.find((entry) => entry.index === index && entry.model === id && (entry.effort === "all" || entry.effort === level));
};

/** Only measured values belong on a plot or in a comparison across efforts. */
export const measuredScore = (model: string, effort: string | undefined, index: DialStat) => dialEntry(model, effort, index)?.score;

type DialScore = { score: number; at?: string };

/** A single readout can cite a nearby run. Prefer the lower effort on a tie. */
export function dialScore(model: string, effort: string | undefined, index: DialStat): DialScore | undefined {
  const exact = measuredScore(model, effort, index);
  if (exact != null) return { score: exact };
  const id = indexId(model);
  const rank = effortRank(tierOf(model) ?? effort ?? "default");
  const nearest = MODEL_INDEX_ENTRIES
    .filter((entry) => entry.index === index && entry.model === id)
    .sort((a, b) => {
      const left = effortRank(a.effort);
      const right = effortRank(b.effort);
      return Math.abs(left - rank) - Math.abs(right - rank) || left - right;
    })[0];
  return nearest && { score: nearest.score, at: nearest.effort };
}

export const dialScoreNote = (reading: DialScore | undefined, t: Translate) =>
  reading?.at ? t("model.scoreAt", { effort: chipEffortLabel(reading.at, t) }) : "";

/** USD per task from the Intelligence Index run at this effort. */
export function dialRunCost(model: string, effort: string | undefined): number | undefined {
  const cost = dialEntry(model, effort, "intelligence")?.cost;
  return cost !== undefined && cost >= 0.005 ? cost : undefined;
}

export function dialPrice(model: string, today = modelIndexToday()) {
  const price = MODEL_INDEX_ENTRIES.find((entry) => entry.index === "cost" && entry.model === indexId(model))?.price;
  if (!price) return undefined;
  const now = priceOn(price, today);
  return { input: now.input, output: now.output, blend: blendedPrice(now) };
}

/** False for an engine nobody has measured: it shows no score or price, and no dash in their place. */
export const dialRated = (row: PickerRow) => row.cells.some((cell) => cell.options.some(({ id }) => dialPrice(id) || dialScore(id, undefined, "intelligence")));

export const dialTier = (blend: number) => blend < 0.1 ? "$" : blend < 1 ? "$$" : blend < 5 ? "$$$" : "$$$$";

export const dialSource = (index: DialStat) => Object.values(MODEL_INDEX_SOURCES)
  .find((source) => source.index === index)!.label.replace(/^Artificial Analysis /, "").replace(/\s*\(.*\)$/, "");

const intDigits = (values: number[]) => Math.max(1, ...values.map((value) => String(Math.floor(value)).length));
export const DIAL_DIGITS: Record<DialStat | "cost", number> = {
  intelligence: intDigits(MODEL_INDEX_ENTRIES.filter((entry) => entry.index === "intelligence").map((entry) => entry.score)),
  coding: intDigits(MODEL_INDEX_ENTRIES.filter((entry) => entry.index === "coding").map((entry) => entry.score)),
  cost: intDigits(MODEL_INDEX_ENTRIES.flatMap((entry) => entry.index === "cost" ? [entry.score] : entry.index === "intelligence" && entry.cost ? [entry.cost] : [])),
};

export function dialStep(rows: PickerRow[], current: ModelSelection, dir: number): ModelSelection {
  return movePicker(rows, current, dir < 0 ? "ArrowUp" : "ArrowDown");
}

const WHEEL_PX = 16;
const WHEEL_IDLE_MS = 200;
const WHEEL_NOTCH_MS = 130;
const WHEEL_NOTCH_PX = 50;

type WheelBurst = { at: number; dir: number; sum: number; step?: number; fine?: boolean; delta?: number };

// Mouse notches are line/page deltas or whole device pixels of 50 or more (Chrome sends 100, divided by the page zoom); trackpads send small or fractional pixels.
const isNotch = (event: WheelEvent) => {
  const px = Math.abs(event.deltaY) * (window.devicePixelRatio || 1);
  return event.deltaMode > 0 || (px >= WHEEL_NOTCH_PX && Math.abs(px - Math.round(px)) < 0.01);
};

/** True once per trackpad burst, momentum tail included, and once per mouse notch at most every 130 ms; a 200 ms pause or a reversal starts the next. */
export function dialWheel(burst: WheelBurst, event: WheelEvent): boolean {
  const now = performance.now();
  const dir = Math.sign(event.deltaY);
  const live = now - burst.at < WHEEL_IDLE_MS && dir === burst.dir;
  const before = live ? burst.sum : 0;
  // A notch repeats the same delta; a trackpad flick decays, even in whole pixels.
  const fine = (live && (burst.fine || Math.abs(event.deltaY) !== burst.delta)) || !isNotch(event);
  const due = !live || now - (burst.step ?? -Infinity) >= WHEEL_NOTCH_MS;
  Object.assign(burst, { at: now, dir, sum: before + Math.abs(event.deltaY) * [1, 16, window.innerHeight][event.deltaMode]!, fine, delta: Math.abs(event.deltaY) });
  if (fine) return before < WHEEL_PX && burst.sum >= WHEEL_PX;
  if (due) burst.step = now;
  return due;
}

/** Effort stops at either end; the list picker wraps. */
export function dialShift(rows: PickerRow[], current: ModelSelection, dir: number): ModelSelection {
  const item = pickerModels(rows).find((model) => model.instance.instanceId === current.instanceId && model.cell.options.some((option) => option.id === current.model));
  if (!item) return current;
  const options = pickerEfforts(item, item.cell);
  const selected = options.findIndex((option) => option.model ? option.model === current.model : option.effort === current.effort);
  const target = options[selected < 0 ? (dir > 0 ? 0 : -1) : selected + dir];
  return target ? selectPickerEffort(current, target) : current;
}

/** First model with a word starting with the typed text, in picker order. */
export function dialFind(names: readonly string[], text: string): number {
  return names.findIndex((name) => name.toLowerCase().split(/[\s-]+/).some((word) => word.startsWith(text)));
}
