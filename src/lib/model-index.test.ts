import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { MODEL_INDEX_AS_OF, MODEL_INDEX_ENTRIES, MODEL_INDEX_SOURCES, type ModelIndexEntry } from "../../shared/model-index-data.ts";
import { RETIRED_PICKER_MODEL_IDS } from "../../shared/model-selection.ts";
import { PICKER_MODEL_IDS } from "./cross-model-picker";
import {
  MODEL_INDEXES,
  chartProvider,
  fitLogTicks,
  formatCost,
  blendedPrice,
  formatPrice,
  indexView,
  logTicks,
  markUniverse,
  modelIndexToday,
  modelShapes,
  paretoFrontier,
  priceOn,
  pickerPrice,
  scoredIndexes,
  winkCatalog,
} from "./model-index";
import type { InstanceInfo } from "@/state/store";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const SCORES = MODEL_INDEXES.filter((index) => index !== "cost");
// Jennova runs on the reader's own PC: no list price.
const PRICED = PICKER_MODEL_IDS.filter((id) => id !== "glimmer-1.5");

function instance(driverKind: string, ids: string[]): InstanceInfo {
  return {
    instanceId: driverKind, driverKind, displayName: driverKind, snapshot: { state: "available" },
    models: { default: ids[0]!, options: ids.map((id) => ({ id, label: id })) },
  };
}

/** A PC with Jennova: `state` is what her own server gives. */
const withJennova = (state: InstanceInfo["snapshot"]["state"] = "available") => winkCatalog([{ ...instance("glimmerAgent", ["glimmer-1.5"]), snapshot: { state } }]);

function entry(model: string, index: ModelIndexEntry["index"], score: number, effort = "high"): ModelIndexEntry {
  return {
    provider: "anthropic", model, label: model, effort, index, score, source: "https://example.com", sourceLabel: "Example",
    benchmark: "aa-frontiercode", version: "1.1", kind: "independent", retrievedAt: "2026-09-30T00:00:00Z",
  };
}

describe("model index data", () => {
  it("gives every entry a source URL, a label, and a known index", () => {
    for (const e of MODEL_INDEX_ENTRIES) {
      expect(e.source, e.model).toMatch(/^https:\/\/\S+$/);
      expect(e.sourceLabel, e.model).not.toBe("");
      expect(MODEL_INDEXES).toContain(e.index);
      expect(Number.isFinite(e.score), e.model).toBe(true);
    }
  });

  it("has no duplicate model + effort + index", () => {
    const keys = MODEL_INDEX_ENTRIES.map((e) => `${e.model}|${e.effort}|${e.index}`);
    expect(keys.filter((key, i) => keys.indexOf(key) !== i)).toEqual([]);
  });

  it("charts only models from the picker", () => {
    const retired = ["gpt-5.6-terra", "grok-4.6", ...RETIRED_PICKER_MODEL_IDS];
    for (const entry of MODEL_INDEX_ENTRIES) {
      expect([...PICKER_MODEL_IDS, ...retired], entry.model).toContain(entry.model);
    }
    const outside = MODEL_INDEXES.flatMap((index) => indexView(index, []).points).filter((e) => !PICKER_MODEL_IDS.includes(e.model)).map((e) => e.model);
    expect([...new Set(outside)]).toEqual([]);
  });

  it("keeps one benchmark per tab", () => {
    for (const index of MODEL_INDEXES.filter((index) => index !== "cost")) {
      const labels = new Set(MODEL_INDEX_ENTRIES.filter((e) => e.index === index).map((e) => `${e.benchmark}:${e.version}`));
      expect([...labels], index).toHaveLength(1);
    }
  });

  it.each(["claude-opus-5-6", "claude-sonnet-5-6"])("charts every measured effort and its own cost for %s", (model) => {
    for (const index of ["intelligence", "coding", "agentic", "general"] as const) {
      const rows = MODEL_INDEX_ENTRIES.filter((entry) => entry.model === model && entry.index === index);
      expect(rows.map((row) => row.effort), index).toEqual(["low", "medium", "high", "xhigh", "max"]);
      expect(rows.every((row) => row.cost && row.cost > 0), index).toBe(true);
    }
  });

  it("charts every sourced Ember row without changing its values", () => {
    expect(PICKER_MODEL_IDS).toContain("muse-ember-1.1");
    for (const index of MODEL_INDEXES) {
      const rows = MODEL_INDEX_ENTRIES.filter((entry) => entry.model === "muse-ember-1.1" && entry.index === index);
      const points = indexView(index, []).points.filter((entry) => entry.model === "muse-ember-1.1");
      expect(points, index).toHaveLength(rows.length);
      for (const row of rows) expect(points, index).toContainEqual(expect.objectContaining(row));
    }
  });

  it("shows all five GPT-6.3 Astra efforts at their own costs and only published charts", () => {
    expect(MODEL_INDEX_ENTRIES.some((entry) => entry.model === "gpt-6.2-astra")).toBe(false);
    const astra = MODEL_INDEX_ENTRIES.filter((entry) => entry.model === "gpt-6.3-astra");
    for (const [index, scores, costs] of [
      ["intelligence", [38.6, 53.7, 57.6, 58.9, 61.5], [0.41, 1.20, 2.39, 3.38, 8.71]],
      ["coding", [23.3, 44.8, 45, 44.6, 48.4], [0.41, 1.19, 2.56, 3.75, 7.78]],
      ["agentic", [48.5, 60.6, 64.1, 66.7, 66.2], [0.55, 1.26, 2.39, 3.10, 5.67]],
    ] as const) {
      const rows = astra.filter((entry) => entry.index === index);
      expect(rows.map((entry) => entry.effort)).toEqual(["low", "medium", "high", "xhigh", "max"]);
      expect(rows.map((entry) => Number(entry.score.toFixed(1)))).toEqual(scores);
      expect(rows.map((entry) => Number(entry.cost?.toFixed(2)))).toEqual(costs);
    }
    expect(astra.find((entry) => entry.index === "design")).toMatchObject({ effort: "default", score: 79.3, cost: 0.432, version: "0.6.4" });
    expect(astra.find((entry) => entry.index === "legal")).toMatchObject({ effort: "all", score: 58.173, cost: 21.635382, version: "2" });
    expect(astra.find((entry) => entry.index === "cost")?.price).toEqual({
      input: 8, cachedInput: 0.4, output: 40, upToTokens: 272000,
      above: { input: 16, cachedInput: 0.8, output: 60 },
    });
    expect(new Set(astra.map(({ index }) => index))).toEqual(new Set(["cost", "coding", "agentic", "intelligence", "design", "legal"]));
  });

  it("charts Gemini Helium on published third-party benchmarks and Google list prices", () => {
    expect(PICKER_MODEL_IDS).toContain("gemini-helium");
    const helium = MODEL_INDEX_ENTRIES.filter((entry) => entry.model === "gemini-helium");
    for (const index of ["intelligence", "coding", "agentic"] as const) {
      const rows = helium.filter((entry) => entry.index === index);
      expect(rows.map((entry) => entry.effort), index).toEqual(["low", "medium", "high", "xhigh"]);
      expect(rows.every((entry) => entry.cost && entry.cost > 0), index).toBe(true);
    }
    expect(helium.find((entry) => entry.index === "legal")).toMatchObject({ effort: "all", kind: "independent" });
    expect(helium.find((entry) => entry.index === "cost")?.price).toMatchObject({ input: 1.5, output: 7.5 });
  });

  it("charts Jennova free where the full-size model has a score, never at the price of renting it", () => {
    const rows = MODEL_INDEX_ENTRIES.filter((e) => e.model === "glimmer-1.5");
    expect(rows.map((e) => [e.index, e.effort, Number(e.score.toFixed(1)), e.cost, e.costSource])).toEqual([
      ["coding", "xhigh", 26.2, 0, undefined], ["intelligence", "xhigh", 31, 0, undefined], ["agentic", "xhigh", 34.8, 0, undefined], ["legal", "all", 51, 0, undefined],
    ]);
    for (const e of rows) expect(e.sourceLabel, e.index).toMatch(/, full-size Muse Glimmer 1\.5$/);
    expect(indexView("intelligence", withJennova()).points.filter((e) => e.model === "glimmer-1.5").map((e) => e.label)).toEqual(["Jennova 0.1"]);
  });

  it("keeps Jennova out of every index and mark unless this PC offers it now", () => {
    const named = (catalog: ReturnType<typeof winkCatalog>) => [...MODEL_INDEXES.flatMap((index) => { const { points, missing } = indexView(index, catalog); return [...points, ...missing]; }), ...markUniverse(catalog)]
      .filter(({ model }) => model === "glimmer-1.5").length;
    expect(named(withJennova())).toBeGreaterThan(4);
    for (const catalog of [[], withJennova("checking"), withJennova("unavailable")]) expect(named(catalog)).toBe(0);
  });

  it("prices every picker model its vendor still lists, once, per 1M tokens, blended 7:2:1", () => {
    const cost = indexView("cost", []).points;
    expect(cost.map((e) => e.model).sort()).toEqual([...PRICED].sort());
    for (const e of cost) {
      expect(e.effort, e.model).toBe("all");
      expect(e.price, e.model).toBeDefined();
      expect(e.score, e.model).toBeCloseTo((7 * e.price!.cachedInput + 2 * e.price!.input + e.price!.output) / 10, 10);
    }
    expect(MODEL_INDEX_ENTRIES.filter((e) => e.index !== "cost" && e.price)).toEqual([]);
  });

  it("blends Grok 4.6 at the 1.35 Artificial Analysis shows", () => {
    const grok = MODEL_INDEX_ENTRIES.find((e) => e.index === "cost" && e.model === "grok-4.6");
    expect(grok?.score).toBeCloseTo(1.35, 10);
  });

  it("keeps every cost per task under $50, so run totals cannot slip back in", () => {
    for (const e of MODEL_INDEX_ENTRIES.filter((e) => e.cost !== undefined)) expect(e.cost, `${e.model} ${e.effort} ${e.index}`).toBeLessThan(50);
  });

  it("charts FrontierCode on coding, Rams Index on design and CyberBench on security", () => {
    const want = { coding: ["aa-frontiercode", "2.0", /FrontierCode 2.0/], design: ["rams-index", "0.6.4", /Rams Index.*CC BY 4\.0/], security: ["vals-cyberbench", "1.1", /CyberBench 1\.1/] } as const;
    for (const [index, [benchmark, version, label]] of Object.entries(want)) {
      const rows = MODEL_INDEX_ENTRIES.filter((e) => e.index === index);
      expect(rows.length, index).toBeGreaterThan(0);
      for (const e of rows) {
        expect([e.benchmark, e.version], `${index} ${e.model}`).toEqual([benchmark, version]);
        expect(e.sourceLabel, e.model).toMatch(label);
      }
    }
  });

  it("scores every benchmark, so no tab is hidden", () => {
    expect(scoredIndexes()).toEqual(MODEL_INDEXES);
  });
});

describe("sourced data", () => {
  it("matches what the build script makes from the committed snapshots", () => {
    const built = execFileSync(process.execPath, [join(ROOT, "scripts/model-index/build-data.mjs"), "--print"], { windowsHide: true, encoding: "utf8" });
    expect(readFileSync(join(ROOT, "shared/model-index-data.ts"), "utf8").replace(/\r\n/g, "\n")).toBe(built);
  });

  it("names benchmark, version, source, retrieval time and kind on every row", () => {
    for (const e of MODEL_INDEX_ENTRIES) {
      const id = `${e.model} ${e.effort} ${e.index}`;
      const source = MODEL_INDEX_SOURCES[e.benchmark];
      expect(source?.index, id).toBe(e.index);
      expect(e.version, id).toBe(source?.version);
      expect(e.source, id).toMatch(/^https:\/\/\S+$/);
      expect(e.retrievedAt, id).toMatch(ISO);
      expect(Date.parse(e.retrievedAt), id).toBeLessThanOrEqual(Date.now());
      if (e.index === "cost") expect(e.kind, id).toBe("vendor");
      else {
        expect(["independent", "vendor"], id).toContain(e.kind);
        if (e.kind === "vendor") expect(e.scoreDate, id).toBeDefined();
        expect(e.version, id).toMatch(/\S/);
      }
    }
  });

  it("has no lab-reported rows", () => {
    expect(MODEL_INDEX_ENTRIES.filter((e) => "reported" in e).map((e) => `${e.model} ${e.effort} ${e.index}`)).toEqual([]);
  });

  it("takes each point's cost from its own benchmark, never the Intelligence Index's", () => {
    const aaIndex = new Map(MODEL_INDEX_ENTRIES.filter((e) => e.index === "intelligence" && e.cost).map((e) => [`${e.model}:${e.effort}`, e.cost]));
    for (const index of SCORES) {
      for (const point of indexView(index, []).points.filter((point) => point.cost !== undefined && point.model !== "glimmer-1.5")) {
        expect(point.costBenchmark, point.key).toBe(point.benchmark);
        expect(point.costSource, point.key).toMatch(/^https:\/\/\S+$/);
        expect(point.cost, point.key).toBeGreaterThan(0);
        if (index !== "intelligence") expect(point.cost, `${index} ${point.key}`).not.toBe(aaIndex.get(point.key));
      }
    }
  });

  it("lists every core picker model under a score or as missing on each score tab", () => {
    const catalog = PICKER_MODEL_IDS.filter((id) => !id.endsWith("-contributor")).map((model) => ({ provider: "other", model, label: model }));
    for (const index of SCORES) {
      const { points, missing } = indexView(index, catalog);
      const scored = new Set(points.map((point) => point.model));
      for (const { model } of catalog) expect(scored.has(model) !== missing.some((m) => m.model === model), `${index} ${model}`).toBe(true);
    }
    expect(indexView("cost", catalog).missing).toEqual([]);
  });

  it("dates each benchmark by its source and its retrieval", () => {
    const now = Date.now();
    for (const [id, source] of Object.entries(MODEL_INDEX_SOURCES)) {
      if (source.updated !== null) {
        expect(source.updated, id).toMatch(DATE);
        expect(Date.parse(source.updated), id).toBeLessThanOrEqual(now);
      }
      expect(source.retrievedAt, id).toMatch(ISO);
    }
    const newest = Math.max(...MODEL_INDEX_ENTRIES.map((e) => Date.parse(e.retrievedAt)));
    expect(MODEL_INDEX_AS_OF).toBe(new Date(newest).toISOString().slice(0, 10));
  });

  it("charts Legal Research Bench v2 for picker models at each run's own cost", () => {
    const legal = MODEL_INDEX_ENTRIES.filter((e) => e.index === "legal");
    expect([...new Set(indexView("legal", withJennova()).points.map((e) => e.model))].sort()).toEqual(PICKER_MODEL_IDS.filter((id) => id !== "claude-fable-5-1" && id !== "grok-5").sort());
    for (const e of legal.filter((e) => e.model !== "glimmer-1.5")) {
      expect([e.benchmark, e.costBenchmark, e.costSource], e.model).toEqual(["vals-legal-research", "vals-legal-research", "https://www.vals.ai/benchmarks/legal_research"]);
      expect(e.cost, e.model).toBeGreaterThan(0);
    }
    expect(legal.filter((e) => e.model === "muse-spark-1.3").map((e) => [e.effort, e.score, e.cost])).toEqual([["max", 59.615, 0.582148]]);
  });

  it("keeps LegalBench fills in history without building them into the current chart", () => {
    const history = JSON.parse(readFileSync(join(ROOT, "shared/model-index-sources/vals-legalbench.json"), "utf8"));
    expect(history.active).toBe(false);
    expect(history.rows.find((row: { model: string }) => row.model === "gpt-6-astra")).toMatchObject({ value: 87.1, score_date: { date: "2026-11-03", kind: "checked" } });
    expect(MODEL_INDEX_ENTRIES.map((e) => e.benchmark)).not.toContain("vals-legalbench");
  });

  it("charts Design models with published page costs and confidence intervals", () => {
    const { points, missing } = indexView("design", PICKER_MODEL_IDS.map((model) => ({ provider: "other", model, label: model })));
    expect(new Set(points.map((e) => e.model)).size).toBe(11);
    expect(missing.map((e) => e.model).sort()).toEqual(["claude-opus-5-6", "claude-sonnet-5-6", "gemini-helium", "glimmer-1.5", "grok-5", "muse-ember-1.1"]);
    for (const e of points) {
      expect([e.benchmark, e.costBenchmark, e.effort]).toEqual(["rams-index", "rams-index", "default"]);
      expect(e.costSource).toBe("https://www.rams.ai/index/data/models-v0.6.4.json");
      expect(e.cost).toBeGreaterThan(0);
      expect(e.interval?.low).toBeLessThanOrEqual(e.score);
      expect(e.interval?.high).toBeGreaterThanOrEqual(e.score);
    }
    expect(points.find((e) => e.model === "grok-4.7")).toMatchObject({ score: 86.7, cost: 0.132, interval: { low: 83.7, high: 89.1 } });
  });

  it("retains the filled WebDev snapshot as inactive history", () => {
    const history = JSON.parse(readFileSync(join(ROOT, "shared/model-index-sources/lmarena-webdev.json"), "utf8"));
    expect(history.active).toBe(false);
    expect(history.rows.find((row: { model: string }) => row.model === "gpt-6.1-terra")).toMatchObject({ value: 1672.6547058209349, score_date: { date: "2026-11-03", kind: "checked" } });
    expect(MODEL_INDEX_ENTRIES.map((e) => e.benchmark)).not.toContain("lmarena-webdev");
  });

  it("keeps filled score dates separate from retrieval and model release dates", () => {
    const filled = MODEL_INDEX_ENTRIES.filter((e) => e.scoreDate);
    for (const e of filled) {
      expect(e.scoreDate!.date, e.model).toMatch(DATE);
      expect(["published", "checked"]).toContain(e.scoreDate!.kind);
      expect(Date.parse(e.scoreDate!.date), e.model).toBeLessThanOrEqual(Date.parse(e.retrievedAt));
      expect(PICKER_MODEL_IDS, e.model).toContain(e.model);
    }
  });

  it("charts Security at each config's own Vals cost per test, Muse Spark 1.3 at both efforts Vals runs", () => {
    const security = MODEL_INDEX_ENTRIES.filter((e) => e.index === "security");
    expect(security.length).toBeGreaterThan(0);
    for (const e of security) {
      expect([e.costBenchmark, e.costSource], e.model).toEqual(["vals-cyberbench", "https://www.vals.ai/benchmarks/cyber"]);
      expect(e.cost, e.model).toBeGreaterThan(0);
    }
    expect(security.filter((e) => e.effort !== "all").map((e) => `${e.model} ${e.effort}`)).toEqual(["muse-spark-1.3 xhigh", "muse-spark-1.3 max"]);
  });

  it("records the Gemini 3.8 Flash promo end and the Haiku 5.5 prompt tier", () => {
    const price = (model: string) => MODEL_INDEX_ENTRIES.find((e) => e.index === "cost" && e.model === model)?.price;
    const gemini = price("gemini-3.8-flash")!;
    expect([gemini.until, gemini.next?.from]).toEqual(["2026-12-31", "2027-01-01"]);
    expect(gemini.next?.output).toBe(gemini.output * 2);
    const haiku = price("claude-haiku-5-5")!;
    expect(haiku.upToTokens).toBe(100_000);
    expect(haiku.above?.output).toBe(haiku.output * 5);
  });

  it("uses the published Gemini Helium rate and drops retired Argon from list prices", () => {
    const helium = MODEL_INDEX_ENTRIES.find((e) => e.index === "cost" && e.model === "gemini-helium")?.price;
    expect(helium).toEqual({ input: 1.5, cachedInput: 0.075, output: 7.5 });
    expect(MODEL_INDEX_ENTRIES.find((e) => e.index === "cost" && e.model === "gemini-4-argon")).toBeUndefined();
  });

  it("charts Argon on the published AA indexes, Rams Index and the two Vals benchmarks", () => {
    const scored = MODEL_INDEX_ENTRIES.filter((e) => e.model === "gemini-4-argon" && e.index !== "cost");
    expect(scored.map((e) => [e.index, e.benchmark, e.effort, e.score, e.cost])).toEqual([
      ["coding", "aa-frontiercode", "medium", 25.0184848484849, 15.393462928408267],
      ["coding", "aa-frontiercode", "high", 25.7076262626263, 12.757017218946805],
      ["general", "aa-gdpval", "medium", 1581.79, 2.283791870228734],
      ["general", "aa-gdpval", "high", 1639.81, 2.939576259041345],
      ["agentic", "aa-terminal-bench", "medium", 56.0606060606061, 12.849845539973026],
      ["agentic", "aa-terminal-bench", "high", 58.0808080808081, 9.633698334718082],
      ["design", "rams-index", "default", 16, 0.149],
      ["security", "vals-cyberbench", "all", 77.857, 5.113798],
      ["legal", "vals-legal-research", "all", 62.981, 3.109089],
    ]);
    for (const e of scored) expect(e.kind).toBe("independent");
  });
});

describe("empty tabs", () => {
  it("hides a benchmark with no published scores", () => {
    expect(scoredIndexes([entry("claude-opus-5-6", "agentic", 66), entry("claude-opus-5-6", "cost", 900)])).toEqual(["agentic", "cost"]);
    expect(scoredIndexes([])).toEqual([]);
  });
});

describe("pareto frontier", () => {
  it("keeps each priced point no cheaper point beats", () => {
    const points = [{ score: 40, cost: 100 }, { score: 38, cost: 200 }, { score: 55, cost: 900 }, { score: 70 }];
    expect(paretoFrontier(points).map((p) => p.score)).toEqual([40, 55]);
  });
});

describe("catalog merge", () => {
  it("lists a Wink model with no data as missing", () => {
    const catalog = [
      { provider: "anthropic", model: "claude-opus-5-6", label: "Opus 5.6" },
      { provider: "openai", model: "gpt-brand-new", label: "GPT Brand New" },
    ];
    const view = indexView("coding", catalog, [{ ...entry("claude-opus-5-6", "coding", 60), cost: 900 }]);
    expect(view.missing.map((m) => m.model)).toEqual(["gpt-brand-new"]);
    expect(view.points).toMatchObject([{ model: "claude-opus-5-6", cost: 900 }]);
  });

  it("drops scored models the picker does not offer", () => {
    const entries = [entry("glm-5.3", "coding", 95), entry("kimi-k3", "coding", 90), entry("claude-opus-5-6", "coding", 60)];
    expect(indexView("coding", [], entries).points.map((p) => p.model)).toEqual(["claude-opus-5-6"]);
    expect(markUniverse([], entries).map((m) => m.model)).toEqual(["claude-opus-5-6"]);
  });

  it("plots each effort at its own cost to run, sharing one list price", () => {
    const price = { ...entry("claude-opus-5-6", "cost", 8, "all"), price: { input: 4, cachedInput: 0.2, output: 20 } };
    const entries = [
      { ...entry("claude-opus-5-6", "coding", 60, "low"), cost: 860 },
      { ...entry("claude-opus-5-6", "coding", 70, "max"), cost: 8708 },
      price,
    ];
    expect(indexView("coding", [], entries).points.map((p) => [p.effort, p.cost, p.price])).toEqual([
      ["low", 860, { input: 4, cachedInput: 0.2, output: 20 }],
      ["max", 8708, { input: 4, cachedInput: 0.2, output: 20 }],
    ]);
    expect(markUniverse([], entries).map((m) => m.key)).toEqual(["claude-opus-5-6:low", "claude-opus-5-6:max", "claude-opus-5-6:all"]);
  });

  it("never borrows another benchmark's cost for a row without its own", () => {
    const entries = [{ ...entry("gemini-4-hydrogen", "intelligence", 30), cost: 1.6 }, entry("gemini-4-hydrogen", "agentic", 20)];
    expect(indexView("agentic", [], entries).points.map((p) => p.cost)).toEqual([undefined]);
  });

  it("reads models from the picker catalog, folding Gemini effort ids", () => {
    const catalog = winkCatalog([
      instance("claudeAgent", ["claude-opus-5-6"]),
      instance("antigravityAgent", ["gemini-4-hydrogen-high", "gemini-4-hydrogen-low"]),
    ]);
    expect(catalog.map((m) => [m.provider, m.model])).toEqual([
      ["anthropic", "claude-opus-5-6"],
      ["google", "gemini-4-hydrogen"],
    ]);
  });

  it("keeps retired Muse tiers out of the index even with stale catalog and price rows", () => {
    const catalog = winkCatalog([instance("museAgent", ["muse-spark-1.3", "muse-spark-1.3-contributor", "muse-ember-1.1"])]);
    expect(catalog.map((m) => m.model)).toEqual(["muse-ember-1.1"]);
    expect(indexView("coding", catalog, []).missing.map((m) => m.model)).toEqual(["muse-ember-1.1"]);
    const costRows = [entry("muse-spark-1.3-contributor", "cost", 0.0414, "all")];
    expect(indexView("cost", catalog, costRows).points).toEqual([]);
    expect(pickerPrice("muse-spark-1.3-contributor")).toBeUndefined();
    expect(pickerPrice("muse-spark-1.3")).toBeUndefined();
    expect(PICKER_MODEL_IDS.filter((id) => id.startsWith("muse-"))).toEqual(["muse-ember-1.1"]);
  });
});

describe("model shapes", () => {
  it("gives each model in a color slot its own shape", () => {
    const shapes = modelShapes(8);
    const slots = new Map<string, Set<string>>();
    for (const e of MODEL_INDEX_ENTRIES) slots.set(chartProvider(e.provider), (slots.get(chartProvider(e.provider)) ?? new Set()).add(e.model));
    for (const models of slots.values()) {
      const used = [...models].map((model) => shapes.get(model));
      expect(new Set(used).size, [...models].join()).toBe(used.length);
    }
  });

  it("keys on the model id, not entry order", () => {
    const entries = [entry("claude-opus-5-6", "coding", 60), entry("claude-sonnet-5-6", "coding", 55), entry("claude-haiku-4-5", "coding", 40)];
    expect(modelShapes(8, [...entries].reverse())).toEqual(modelShapes(8, entries));
    expect(modelShapes(8, entries).get("claude-opus-5-6")).toBe(modelShapes(8, entries.slice(0, 1)).get("claude-opus-5-6"));
  });
});

describe("log ticks", () => {
  it("falls back to finer steps on a narrow range", () => {
    expect(logTicks(10, 1000)).toEqual([10, 20, 50, 100, 200, 500, 1000]);
    expect(logTicks(300, 900).length).toBeGreaterThanOrEqual(3);
  });

  it("spans the price axis in 1-2-5 steps", () => {
    expect(logTicks(0.2 / 1.6, 20 * 1.6)).toEqual([0.2, 0.5, 1, 2, 5, 10, 20]);
  });
});

describe("fit log ticks", () => {
  const width = (usd: number) => (usd >= 1000 ? `$${usd / 1000}k` : `$${usd}`).length * 6;

  it("keeps 1-2-5 when the labels fit", () => {
    expect(fitLogTicks(10, 1000, 400, width)).toEqual([10, 20, 50, 100, 200, 500, 1000]);
  });

  it("thins to 1-3 then to decades as the plot narrows", () => {
    expect(fitLogTicks(10, 1000, 160, width)).toEqual([10, 30, 100, 300, 1000]);
    expect(fitLogTicks(10, 1000, 100, width)).toEqual([10, 100, 1000]);
  });
});

describe("price format", () => {
  it("reads input / output per 1M tokens like a pricing page", () => {
    expect(formatPrice({ input: 4, cachedInput: 0.2, output: 20 })).toBe("$4 / $20");
    expect(formatPrice({ input: 0.1, cachedInput: 0.01, output: 0.5 })).toBe("$0.10 / $0.50");
    expect(formatPrice({ input: 1.25, cachedInput: 0.15, output: 4.25 })).toBe("$1.25 / $4.25");
  });
});

describe("picker price", () => {
  it("has none for Glimmer", () => {
    expect(PICKER_MODEL_IDS).toContain("glimmer-1.5");
    expect(pickerPrice("glimmer-1.5")).toBeUndefined();
  });

  it.each(PRICED)("looks up %s in the cost index", (model) => {
    const price = MODEL_INDEX_ENTRIES.find((entry) => entry.index === "cost" && entry.model === model)?.price;
    expect(price).toBeDefined();
    expect(pickerPrice(model, "2026-10-20")).toBe(formatPrice(priceOn(price!, "2026-10-20")));
  });

  it.each(["low", "medium", "high"])("resolves Gemini %s ids without changing other model ids", (effort) => {
    expect(pickerPrice(`gemini-4-carbon-${effort}`, "2026-12-12")).toBe("$4 / $20");
    expect(pickerPrice(`gemini-helium-${effort}`, "2026-12-19")).toBe("$1.50 / $7.50");
    expect(pickerPrice(`gemini-3.8-flash-${effort}`, "2026-12-31")).toBe("$0.75 / $3.75");
    expect(pickerPrice(`gpt-6.1-sol-${effort}`)).toBeUndefined();
  });

  it("switches promo prices on their effective dates", () => {
    expect(pickerPrice("gemini-3.8-flash-low", "2026-12-31")).toBe("$0.75 / $3.75");
    expect(pickerPrice("gemini-3.8-flash-low", "2027-01-01")).toBe("$1.50 / $7.50");
  });

  it.each(["", "unknown", "omlx::local", "grok-4.5"])("leaves %s without a price", (model) => {
    expect(pickerPrice(model)).toBeUndefined();
  });
});

describe("price in effect", () => {
  const costRow = (model: string) => MODEL_INDEX_ENTRIES.find((e) => e.index === "cost" && e.model === model)!;
  const promoEntries = (): ModelIndexEntry[] => MODEL_INDEX_ENTRIES.map((e) =>
    e.index === "cost" && e.model === "gemini-4-hydrogen"
      ? {
          ...e,
          score: blendedPrice({ input: 2, cachedInput: 0.1, output: 10 }),
          price: { input: 2, cachedInput: 0.1, output: 10, until: "2026-11-30", next: { from: "2026-12-01", input: 4, cachedInput: 0.2, output: 20 } },
          sourceLabel: "Gemini API pricing, promo price through 2026-11-30 (USD per 1M tokens)",
        }
      : e,
  );
  const view = (today: string, entries: readonly ModelIndexEntry[] = MODEL_INDEX_ENTRIES) => indexView("cost", [], entries, today).points;
  const at = (model: string, today: string, entries: readonly ModelIndexEntry[] = MODEL_INDEX_ENTRIES) => view(today, entries).find((p) => p.model === model)!;

  it("keeps the promo through the last day and switches on next.from", () => {
    const flash = costRow("gemini-3.8-flash").price!;
    expect(priceOn(flash, "2026-12-31")).toBe(flash);
    expect(formatPrice(priceOn(flash, "2026-12-31"))).toBe("$0.75 / $3.75");
    expect(priceOn(flash, "2027-01-01")).toEqual({ input: 1.5, cachedInput: 0.15, output: 7.5 });
  });

  it("charts a live promo model at the new price once it starts", () => {
    const entries = promoEntries();
    expect([at("gemini-4-hydrogen", "2026-11-30", entries).price?.output, at("gemini-4-hydrogen", "2026-11-30", entries).score]).toEqual([10, 1.47]);
    expect([at("gemini-4-hydrogen", "2026-12-01", entries).price?.output, at("gemini-4-hydrogen", "2026-12-01", entries).score]).toEqual([20, blendedPrice({ input: 4, cachedInput: 0.2, output: 20 })]);
    expect(at("gemini-4-hydrogen", "2026-12-01", entries).price?.next).toBeUndefined();
  });

  it("ranks by the price in effect and drops the promo wording", () => {
    const entries = promoEntries();
    const rank = (today: string) => view(today, entries).sort((a, b) => a.score - b.score).findIndex((p) => p.model === "gemini-4-hydrogen");
    expect(rank("2026-12-01")).toBeGreaterThan(rank("2026-11-30"));
    expect(at("gemini-4-hydrogen", "2026-11-30", entries).sourceLabel).toContain("promo price through 2026-11-30");
    expect(at("gemini-4-hydrogen", "2026-12-01", entries).sourceLabel).toBe("Gemini API pricing (USD per 1M tokens)");
  });

  it("leaves a row with no next, and its marks, unchanged", () => {
    const entries = promoEntries();
    const opus = costRow("claude-opus-5-6");
    expect(opus.price?.next).toBeUndefined();
    expect(at("claude-opus-5-6", "2030-01-01")).toMatchObject({ score: opus.score, price: opus.price, sourceLabel: opus.sourceLabel });
    expect(markUniverse([], entries, "2026-12-01").find((m) => m.model === "gemini-4-hydrogen")?.price?.output).toBe(20);
    expect(markUniverse([], entries, "2026-11-30").find((m) => m.model === "gemini-4-hydrogen")?.price?.output).toBe(10);
  });

  it("blends every committed score the way the build does", () => {
    for (const e of MODEL_INDEX_ENTRIES.filter((row) => row.index === "cost")) expect(blendedPrice(e.price!), e.model).toBe(e.score);
  });

  it("reads today as the local calendar day", () => {
    expect(modelIndexToday(new Date(2026, 11, 1, 0, 5))).toBe("2026-12-01");
    expect(modelIndexToday(new Date(2026, 10, 30, 23, 59))).toBe("2026-11-30");
  });
});

describe("cost per task format", () => {
  it("keeps two significant figures under a cent and two decimals above", () => {
    expect(formatCost(0.0045)).toBe("$0.0045");
    expect(formatCost(0.06782)).toBe("$0.07");
    expect(formatCost(1.859)).toBe("$1.86");
    expect(formatCost(8.746)).toBe("$8.75");
  });
});

describe("live picker models only in Model Index", () => {
  it("only returns models a live picker offers across every index and mark", () => {
    const live = new Set(PICKER_MODEL_IDS);
    const shown = [
      ...MODEL_INDEXES.flatMap((index) => indexView(index, []).points.map((point) => `${index}:${point.model}`)),
      ...markUniverse([]).map((mark) => `mark:${mark.model}`),
    ];
    expect(shown.length).toBeGreaterThan(0);
    const retired = [...new Set(shown.filter((entry) => !live.has(entry.split(":")[1]!)))];
    expect(retired).toEqual([]);
  });
});
