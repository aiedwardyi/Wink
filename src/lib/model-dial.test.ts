import { afterEach, describe, expect, it, vi } from "vitest";

import type { InstanceInfo } from "@/state/store";
import type { EffortLevel } from "../../server/contracts.ts";
import { STATIC_GROK_MODELS } from "../../server/drivers/acp/grok.ts";
import { STATIC_ANTIGRAVITY_MODELS } from "../../server/drivers/antigravity.ts";
import { STATIC_CLAUDE_MODELS } from "../../server/drivers/claude.ts";
import { STATIC_CODEX_MODELS } from "../../server/drivers/codex-catalog.ts";
import { GLIMMER_MODELS } from "../../server/drivers/glimmer.ts";
import { MSP_MUSE_EFFORT_LEVELS, MSP_MUSE_MODELS } from "../../server/drivers/msp/muse.ts";
import { CODEX_ASTRA_EFFORTS } from "../../shared/model-effort.ts";
import { MODEL_INDEX_ENTRIES } from "../../shared/model-index-data.ts";
import { pickerEfforts, pickerModels, pickerRows, PICKER_MODEL_IDS } from "./cross-model-picker";
import { translate } from "./i18n";
import { dialRated, dialRunCost, dialScore, dialScoreNote, dialWheel, measuredScore } from "./model-dial";

describe("picker scores stay in sync with the Model Index", () => {
  const engine = (driverKind: string, models: InstanceInfo["models"], effortLevels: readonly EffortLevel[] = []): InstanceInfo => ({
    instanceId: driverKind, driverKind, displayName: driverKind, models, capabilities: { effortLevels },
    snapshot: { state: "available", authenticated: true },
  });
  const rows = pickerRows([
    engine("claudeAgent", STATIC_CLAUDE_MODELS, ["low", "medium", "high", "xhigh", "max"]),
    engine("codex", STATIC_CODEX_MODELS, CODEX_ASTRA_EFFORTS),
    engine("grokAgent", { ...STATIC_GROK_MODELS, options: [...STATIC_GROK_MODELS.options, { id: "grok-5", label: "Grok 5" }] }, ["low", "medium", "high", "xhigh"]),
    engine("antigravityAgent", STATIC_ANTIGRAVITY_MODELS),
    engine("museAgent", MSP_MUSE_MODELS, MSP_MUSE_EFFORT_LEVELS),
    engine("glimmerAgent", GLIMMER_MODELS, ["low", "medium", "high", "xhigh"]),
  ], { instanceId: "", model: "" });
  const picks = pickerModels(rows).flatMap((row) => {
    const options = pickerEfforts(row, row.cell);
    return (options.length ? options : [undefined]).map((option) => ({
      model: option?.model ?? row.cell.options[0]!.id, effort: option?.effort, level: option?.label ?? "default",
    }));
  });
  const noIndex = ["muse-spark-1.3-contributor"];
  const noIntelligence = ["claude-fable-5-1", "muse-spark-1.3"];

  it("covers all picker models and encoded Gemini tiers", () => {
    const ids = new Set(picks.map(({ model }) => model.replace(/^(gemini-.+)-(xhigh|high|medium|low)$/, "$1")));
    expect(ids).toEqual(new Set(PICKER_MODEL_IDS));
    expect(picks.some(({ model }) => model === "gemini-helium-xhigh")).toBe(true);
    for (const model of noIndex) expect(MODEL_INDEX_ENTRIES.some((entry) => entry.model === model)).toBe(false);
  });

  it("rates every engine of the picker and none that nobody has measured", () => {
    expect(rows.filter((row) => !dialRated(row)).map((row) => row.instance.driverKind)).toEqual([]);
    expect(dialRated({ ...rows[0]!, cells: [{ label: "New", options: [{ id: "new-model", label: "New" }] }] })).toBe(false);
  });

  it.each(picks)("$model at $level has every published score", ({ model, effort, level }) => {
    for (const stat of ["intelligence", "coding"] as const) {
      const score = dialScore(model, effort, stat);
      if (noIndex.includes(model) || (stat === "intelligence" && noIntelligence.includes(model))) {
        expect(MODEL_INDEX_ENTRIES.some((entry) => entry.model === model && entry.index === stat)).toBe(false);
        expect(score).toBeUndefined();
      } else {
        expect.soft(score?.score, `${model} at ${level} missing ${stat} — add this model's scores to the Model Index`).toBeTypeOf("number");
        const id = model.replace(/^(gemini-.+)-(xhigh|high|medium|low)$/, "$1");
        const entries = MODEL_INDEX_ENTRIES.filter((entry) => entry.model === id && entry.index === stat);
        const exact = entries.find((entry) => entry.effort === level || entry.effort === "all");
        expect(measuredScore(model, effort, stat)).toBe(exact?.score);
        if (exact) expect(score).toEqual({ score: exact.score });
        else expect(entries).toContainEqual(expect.objectContaining({ effort: score?.at, score: score?.score }));
      }
    }
  });

  it.each([
    ["muse-ember-1.1", "low", "high", "at High", "높음 기준"],
    ["grok-4.7", "medium", "low", "at Low", "낮음 기준"],
    ["glimmer-1.5", "low", "xhigh", "at Extra High", "매우 높음 기준"],
    ["glimmer-1.5", "high", "xhigh", "at Extra High", "매우 높음 기준"],
  ])("cites the measured effort for %s at %s in both languages", (model, effort, at, en, ko) => {
    for (const stat of ["intelligence", "coding"] as const) {
      const reading = dialScore(model, effort, stat);
      expect(reading).toEqual({ score: measuredScore(model, at, stat), at });
      expect(dialScoreNote(reading, (key, vars) => translate("en", key, vars))).toBe(en);
      expect(dialScoreNote(reading, (key, vars) => translate("ko", key, vars))).toBe(ko);
    }
    expect(dialRunCost(model, effort)).toBeUndefined();
  });
});

describe("dialRunCost", () => {
  it.each([["low", 1.44], ["medium", 1.62], ["high", 2.20], ["xhigh", 3.48], ["max", 11.54]])("reads the Intelligence Index run cost at %s", (effort, cost) => {
    expect(dialRunCost("claude-opus-5-6", effort)).toBeCloseTo(cost, 2);
  });

  it.each([
    ["gemini-3.8-flash-low", undefined],
    ["claude-opus-5-6", "none"],
    ["unlisted-model", "high"],
    ["grok-4.7", "medium"],
  ])("has no run cost for %s at %s", (model, effort) => {
    expect(dialRunCost(model, effort)).toBeUndefined();
  });

  it("takes a Gemini tier from the model id, not the effort", () => {
    expect(dialRunCost("gemini-helium-high", "low")).toBeCloseTo(2.25, 2);
    expect(dialRunCost("gemini-helium-medium", undefined)).toBeCloseTo(0.91, 2);
  });
});

describe("dialWheel", () => {
  afterEach(() => vi.unstubAllGlobals());

  const steps = (zoom: number, deltas: number[], gap: number) => {
    let now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.stubGlobal("window", { innerHeight: 800, devicePixelRatio: zoom });
    const burst = { at: 0, dir: 0, sum: 0 };
    return deltas.filter((delta) => {
      const stepped = dialWheel(burst, { deltaY: delta, deltaMode: 0 } as WheelEvent);
      now += gap;
      return stepped;
    }).length;
  };

  it.each([1, 1.2, 1.25, 1.5, 2])("steps a rolled mouse wheel every 130 ms at zoom %f", (zoom) => {
    const notch = Math.fround(100 / zoom);
    expect(steps(zoom, Array(10).fill(notch), 60)).toBe(4);
  });

  it("keeps a trackpad flick of whole-pixel deltas over 50 to one step", () => {
    expect(steps(1, [90, 86, 82, 78, 74, 70, 66, 62, 58, 54, 52, 50], 16)).toBe(1);
  });
});
