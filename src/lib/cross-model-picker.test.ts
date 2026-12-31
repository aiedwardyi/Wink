import { describe, expect, it } from "vitest";

import { PICKER_MODEL_IDS, pickerModels, movePicker, pickerRows, pickerEfforts, selectPickerModel, withPickerEffort } from "./cross-model-picker";
import type { InstanceInfo } from "@/state/store";
import { STATIC_CLAUDE_MODELS } from "../../server/drivers/claude.ts";
import { STATIC_ANTIGRAVITY_MODELS } from "../../server/drivers/antigravity.ts";
import { STATIC_GROK_MODELS } from "../../server/drivers/acp/grok.ts";
import { STATIC_CODEX_MODELS } from "../../server/drivers/codex-catalog.ts";
import { CODEX_ASTRA_EFFORTS } from "../../shared/model-effort.ts";
import { catalogModelLabel } from "./model-chip";

const RETIRED_KINDS = ["grok", "geminiAgent", "kimiAgent", "droidAgent", "cursorAgent", "qwenAgent", "hermesAgent", "openai-compat", "piAgent", "minimax", "opencodeGo"];

describe("picker catalogs", () => {
  it("leaves a saved Gemini tier out when no plan offers it", () => {
    const instance: InstanceInfo = {
      instanceId: "gemini", driverKind: "antigravityAgent", displayName: "Gemini",
      snapshot: { state: "available", authenticated: true },
      pickerSnapshot: { state: "available", authenticated: true },
      models: STATIC_ANTIGRAVITY_MODELS, capabilities: {},
      pickerModels: { default: "gemini-4-neon-low", options: [{ id: "gemini-4-neon-low", label: "Neon" }] },
    };
    const selection = { instanceId: "gemini", model: "gemini-4-carbon-high" };
    const [row] = pickerRows([instance], selection);
    expect(row.cells.flatMap(cell => cell.options.map(option => option.id))).not.toContain(selection.model);
  });

  it("offers exactly five effort levels for GPT-6.3 Astra", () => {
    const instance: InstanceInfo = {
      instanceId: "codex", driverKind: "codex", displayName: "Codex",
      snapshot: { state: "available", authenticated: true },
      models: STATIC_CODEX_MODELS,
      capabilities: { effortLevels: CODEX_ASTRA_EFFORTS },
    };
    const selection = { instanceId: "codex", model: "gpt-6.3-astra" };
    const [row] = pickerRows([instance], selection);
    expect(row.cells[0].options).toEqual([{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra" }]);
    expect(pickerEfforts(row, row.cells[0]).map((option) => option.id))
      .toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(withPickerEffort(instance, selection).effort).toBe("low");
    for (const effort of ["ultra", "persistent"] as const) {
      expect(withPickerEffort(instance, { ...selection, effort }).effort).toBe("max");
    }
    expect(pickerEfforts(row, row.cells[1]).map((option) => option.id)).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(catalogModelLabel(instance, "gpt-6.2-astra")).toBe("GPT-6.2 Astra");
  });

  it("uses Main readiness while preserving the engine id and catalog", () => {
    const base: InstanceInfo = { instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude",
      snapshot: { state: "available", authenticated: false }, pickerSnapshot: { state: "available", authenticated: true },
      models: { default: "claude-opus-5-6", options: [{ id: "claude-opus-5-6", label: "Opus" }] } };
    const row = pickerRows([base], { instanceId: "claude", model: base.models.default })[0]!;
    expect(row.instance).toEqual({ ...base, snapshot: base.pickerSnapshot });
    expect(row.instance.models).toBe(base.models);
    expect(base.snapshot.authenticated).toBe(false);
    const { pickerSnapshot: _, ...single } = base;
    expect(pickerRows([single], { instanceId: "claude", model: base.models.default })[0]!.instance).toBe(single);
  });

  it("excludes managed accounts even when the saved selection names one", () => {
    const base: InstanceInfo = { instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "available" },
      models: { default: "claude-opus-5-6", options: [{ id: "claude-opus-5-6", label: "Opus" }] } };
    const managed = { ...base, instanceId: "acct_7d6e234b-8046-4a5a-9354-2cf05f27d775", accountOf: "claude" };
    for (const instanceId of [base.instanceId, managed.instanceId]) {
      const rows = pickerRows([base, managed], { instanceId, model: base.models.default });
      expect(rows.map((row) => row.instance.instanceId)).toEqual([base.instanceId]);
      expect(pickerModels(rows).map((selection) => selection.instance.instanceId)).toEqual([base.instanceId]);
    }
    expect(pickerRows([managed], { instanceId: managed.instanceId, model: base.models.default })).toEqual([]);
  });

  it("lists Glimmer after the five, and only while its row is there", () => {
    const engine = (driverKind: string, id: string): InstanceInfo => ({
      instanceId: driverKind, driverKind, displayName: driverKind, snapshot: { state: "available" },
      models: { default: id, options: [{ id, label: id }] },
    });
    const five = [engine("museAgent", "muse-ember-1.1"), engine("claudeAgent", "claude-opus-5-6"), engine("antigravityAgent", "gemini-4-neon-high"), engine("codex", "gpt-6.3-astra"), engine("grokAgent", "grok-4.7")];
    const kinds = (instances: InstanceInfo[]) => pickerRows(instances, { instanceId: "claudeAgent", model: "claude-opus-5-6" }).map((row) => row.instance.driverKind);
    const order = ["claudeAgent", "codex", "grokAgent", "antigravityAgent", "museAgent"];
    expect(kinds([engine("glimmerAgent", "glimmer-1.5"), ...five])).toEqual([...order, "glimmerAgent"]);
    expect(kinds(five)).toEqual(order);
  });

  it("offers only the declared effort levels", () => {
    const instance: InstanceInfo = {
      instanceId: "grok", driverKind: "grokAgent", displayName: "Grok", snapshot: { state: "available" },
      models: { default: "grok-4.7", options: [{ id: "grok-4.7", label: "Grok 4.7" }] },
      capabilities: { effortLevels: ["low", "medium", "high"] },
    };
    const row = pickerRows([instance], { instanceId: "grok", model: "grok-4.7" })[0]!;
    expect(pickerEfforts(row, row.cells[0]!).map((option) => option.id)).toEqual(["low", "medium", "high"]);
  });

  it.each(["claude-haiku-4-5", "retired/exact-model:pin"])("never defaults an off-list pin %s", (model) => {
    const instance: InstanceInfo = {
      instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "available" },
      models: { default: "claude-sonnet-5", options: [{ id: model, label: model }] },
      capabilities: { effortLevels: ["low", "medium", "high", "xhigh", "max"] },
    };
    const selection = { instanceId: "claude", model, mode: "pinned" as const };
    expect(withPickerEffort(instance, selection)).toBe(selection);
  });

  it.each(["antigravityAgent", "museAgent"])("never adds an effort field for %s", (driverKind) => {
    const model = driverKind === "antigravityAgent" ? "gemini-3.8-flash-low" : "muse-ember-1.1";
    const instance: InstanceInfo = {
      instanceId: "engine", driverKind, displayName: "Engine", snapshot: { state: "available" },
      models: { default: model, options: [{ id: model, label: model }] },
    };
    const selection = { instanceId: "engine", model };
    expect(withPickerEffort(instance, selection)).toBe(selection);
  });

  it.each(["opus", "sonnet"])("offers Claude %s 5.6 at all five efforts", (family) => {
    const instance: InstanceInfo = {
      instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "available" },
      models: STATIC_CLAUDE_MODELS, capabilities: { effortLevels: ["low", "medium", "high", "xhigh", "max"] },
    };
    const model = `claude-${family}-5-6`;
    const row = pickerRows([instance], { instanceId: "claude", model: "claude-fable-5-2", mode: "pinned" })[0]!;
    const cell = row.cells.find((cell) => cell.options[0]!.id === model);
    expect(cell, model).toBeDefined();
    expect(pickerEfforts(row, cell!).map((effort) => effort.id)).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  it("orders the model column frontier-first without changing the catalog default", () => {
    const instance: InstanceInfo = {
      instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "available" },
      models: { default: "claude-sonnet-5-6", options: ["claude-haiku-5-5", "claude-sonnet-5-6", "claude-opus-5-6", "claude-fable-5", "claude-fable-5-1", "claude-fable-5-2"].map((id) => ({ id, label: id })) },
    };
    const before = JSON.stringify(instance.models);
    const rows = pickerRows([instance], { instanceId: "claude", model: "claude-opus-5-6", mode: "pinned" });
    expect(rows[0]!.cells.map((cell) => cell.options[0]!.id)).toEqual(["claude-fable-5-2", "claude-fable-5-1", "claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"]);
    expect(JSON.stringify(instance.models)).toBe(before);
  });

  it.each(["opus", "sonnet"])("resolves a saved %s 5.5 pick without an off-list cell", (family) => {
    const instance: InstanceInfo = {
      instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "available" }, models: STATIC_CLAUDE_MODELS,
    };
    const saved = { instanceId: "claude", model: `claude-${family}-5-5`, mode: "pinned" as const, effort: "max" as const };
    const model = `claude-${family}-5-6`;
    expect(withPickerEffort(instance, saved)).toEqual({ ...saved, model });
    expect(catalogModelLabel(instance, saved.model)).toBe(catalogModelLabel(instance, model));
    expect(pickerRows([instance], saved)[0]!.cells.some((cell) => cell.offList)).toBe(false);
    expect(PICKER_MODEL_IDS).not.toContain(saved.model);
  });

  it("never offers Fable 5", () => {
    const instance: InstanceInfo = {
      instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "available" }, models: STATIC_CLAUDE_MODELS,
    };
    const row = pickerRows([instance], { instanceId: "claude", model: "claude-opus-5-6", mode: "pinned" })[0]!;
    expect(row.cells.flatMap((cell) => cell.options.map((option) => option.id))).not.toContain("claude-fable-5");
    expect(PICKER_MODEL_IDS).not.toContain("claude-fable-5");
  });

  it("keeps a bot saved on Fable 5 running under its own label", () => {
    const instance: InstanceInfo = {
      instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "available" }, models: STATIC_CLAUDE_MODELS,
      capabilities: { effortLevels: ["low", "medium", "high", "xhigh", "max"] },
    };
    const saved = { instanceId: "claude", model: "claude-fable-5", mode: "pinned" as const, effort: "max" as const };
    const row = pickerRows([instance], saved)[0]!;
    expect(row.cells.find((cell) => cell.offList)).toEqual({ label: "Claude Fable 5", options: [{ id: "claude-fable-5", label: "Claude Fable 5", contextWindow: 1_000_000 }], offList: true });
    expect(selectPickerModel(instance, "claude-fable-5", saved)).toBe(saved);
    expect(catalogModelLabel(instance, "claude-fable-5")).toBe("Claude Fable 5");
  });

  it("offers only Grok 4.7, even from an older catalog that still lists Grok 4.6", () => {
    expect(STATIC_GROK_MODELS).toEqual({ default: "grok-4.7", options: [{ id: "grok-4.7", label: "Grok 4.7", contextWindow: 500_000 }] });
    const older: InstanceInfo = {
      instanceId: "grok", driverKind: "grokAgent", displayName: "Grok", snapshot: { state: "available" },
      models: { default: "grok-4.6", options: [{ id: "grok-4.7", label: "Grok 4.7" }, { id: "grok-4.6", label: "Grok 4.6" }] },
    };
    for (const instance of [{ ...older, models: STATIC_GROK_MODELS }, older]) {
      const row = pickerRows([instance], { instanceId: "grok", model: "grok-4.7", mode: "pinned" })[0]!;
      expect(row.cells.flatMap((cell) => cell.options.map((option) => option.id))).toEqual(["grok-4.7"]);
    }
    expect(PICKER_MODEL_IDS).not.toContain("grok-4.6");
  });

  it("never offers Gemini 4 Argon", () => {
    const instance: InstanceInfo = {
      instanceId: "antigravity", driverKind: "antigravityAgent", displayName: "Gemini (Antigravity)", snapshot: { state: "available" }, models: STATIC_ANTIGRAVITY_MODELS,
    };
    const row = pickerRows([instance], { instanceId: "antigravity", model: "gemini-4-carbon-high", mode: "pinned" })[0]!;
    expect(row.cells.flatMap((cell) => cell.options.map((option) => option.id)).filter((id) => id.includes("argon"))).toEqual([]);
    expect(PICKER_MODEL_IDS).not.toContain("gemini-4-argon");
  });

  it("keeps a bot saved on Argon running as one off-list cell with its tiers when an older catalog still lists it", () => {
    const instance: InstanceInfo = {
      instanceId: "antigravity", driverKind: "antigravityAgent", displayName: "Gemini (Antigravity)", snapshot: { state: "available" },
      models: {
        ...STATIC_ANTIGRAVITY_MODELS,
        options: [
          ...STATIC_ANTIGRAVITY_MODELS.options,
          { id: "gemini-4-argon-high", label: "Gemini 4 Argon (High)" },
          { id: "gemini-4-argon-medium", label: "Gemini 4 Argon (Medium)" },
          { id: "gemini-4-argon-low", label: "Gemini 4 Argon (Low)" },
        ],
      },
    };
    const saved = { instanceId: "antigravity", model: "gemini-4-argon-low", mode: "pinned" as const };
    const row = pickerRows([instance], saved)[0]!;
    const offList = row.cells.filter((cell) => cell.offList);
    expect(offList.map((cell) => cell.options.map((option) => option.id))).toEqual([["gemini-4-argon-high", "gemini-4-argon-medium", "gemini-4-argon-low"]]);
    expect(selectPickerModel(instance, "gemini-4-argon-low", saved)).toBe(saved);
    expect(catalogModelLabel(instance, "gemini-4-argon-low")).toBe("Gemini 4 Argon (Low)");
  });

  it("defaults a Haiku 5.5 pick to high effort and keeps Haiku 4.5 off the grid", () => {
    const instance: InstanceInfo = {
      instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "available" },
      models: { default: "claude-sonnet-5-6", options: ["claude-haiku-5-5", "claude-haiku-4-5"].map((id) => ({ id, label: id })) },
      capabilities: { effortLevels: ["low", "medium", "high", "xhigh", "max"] },
    };
    const row = pickerRows([instance], { instanceId: "claude", model: "claude-haiku-4-5", mode: "pinned" })[0]!;
    expect(row.cells.filter((cell) => !cell.offList).map((cell) => cell.options[0]!.id)).toEqual(["claude-haiku-5-5"]);
    expect(row.cells.find((cell) => cell.offList)?.options[0]!.id).toBe("claude-haiku-4-5");
    expect(withPickerEffort(instance, { instanceId: "claude", model: "claude-haiku-5-5", mode: "pinned" }).effort).toBe("high");
  });

  it.each(["ArrowUp", "ArrowDown"])("wraps past the boundary with %s and skips empty rows", (key) => {
    const instances: InstanceInfo[] = ["empty-first", "first", "empty-middle", "last", "empty-last"].map((instanceId) => ({
      instanceId, driverKind: "codex", displayName: instanceId, snapshot: { state: "available" },
      models: { default: "gpt-6.2-sol", options: (instanceId.startsWith("empty") ? [] : ["gpt-6.2-sol", "gpt-6.1-terra"]).map((id) => ({ id, label: id })) },
    }));
    const current = { instanceId: key === "ArrowDown" ? "last" : "first", model: key === "ArrowDown" ? "gpt-6.1-terra" : "gpt-6.2-sol", mode: "pinned" as const };
    const rows = pickerRows(instances, current);
    expect(movePicker(rows, current, key)).toEqual({
      instanceId: key === "ArrowUp" ? "last" : "first",
      model: key === "ArrowUp" ? "gpt-6.1-terra" : "gpt-6.2-sol", mode: "pinned",
    });
  });

  it("handles empty rows without changing the selection or looping", () => {
    const instance: InstanceInfo = { instanceId: "empty", driverKind: "codex", displayName: "Empty", snapshot: { state: "available" }, models: { default: "", options: [] } };
    const current = { instanceId: "empty", model: "" };
    const rows = [{ instance, signIn: instance, label: "Empty", cells: [] }, { instance: { ...instance, instanceId: "also-empty" }, signIn: instance, label: "Also empty", cells: [] }];
    expect(pickerModels(rows)).toEqual([]);
    for (const key of ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]) {
      expect(movePicker(rows, current, key)).toEqual(current);
      expect(movePicker([], current, key)).toEqual(current);
    }
  });

  it("offers one Astra, GPT-6.2 only while no sign-in lists 6.3, and an older Luna only to a bot that is on it", () => {
    const cells = (ids: string[], model = ids[0]!) => {
      const models = { default: ids[0]!, options: ids.map((id) => ({ id, label: id })) };
      const instance: InstanceInfo = {
        instanceId: "codex", driverKind: "codex", displayName: "OpenAI",
        snapshot: { state: "available" }, pickerSnapshot: { state: "available" }, models, pickerModels: models,
      };
      return pickerRows([instance], { instanceId: "codex", model })[0]!.cells.map((cell) => cell.options[0]!.id + (cell.offList ? " (current)" : ""));
    };
    const today = ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"];
    const listed = ["gpt-6.3-astra", "gpt-6.2-astra", ...today.slice(1), "gpt-5.6-luna"];
    expect(cells(listed)).toEqual(today);
    expect(cells(listed, "gpt-5.6-luna")).toEqual([...today, "gpt-5.6-luna (current)"]);
    expect(cells(listed.slice(1))).toEqual(["gpt-6.2-astra", ...today.slice(1)]);
    expect(cells(["gpt-6-luna", "gpt-5.6-luna"])).toEqual(["gpt-6-luna"]);
    expect(cells(["gpt-6-luna"], "gpt-6.2-astra")).toEqual(["gpt-6-luna"]);
  });

  it("leaves the full driver catalog intact while keeping only the requested models", () => {
    const instance: InstanceInfo = {
      instanceId: "codex", driverKind: "codex", displayName: "OpenAI", snapshot: { state: "available" },
      models: { default: "other-model", options: ["other-model", "gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"].map((id) => ({ id, label: id })) },
    };
    const before = JSON.stringify(instance.models);
    const rows = pickerRows([instance], { instanceId: "codex", model: "gpt-6.3-astra" });
    expect(rows[0]!.cells.map((cell) => cell.options[0]!.id)).toEqual(["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"]);
    expect(JSON.stringify(instance.models)).toBe(before);
  });

  it("offers only Ember even when a stale catalog lists Spark", () => {
    const instance: InstanceInfo = {
      instanceId: "muse", driverKind: "museAgent", displayName: "Meta Muse", snapshot: { state: "available" },
      models: {
        default: "muse-spark-1.3",
        options: [
          { id: "muse-spark-1.3", label: "Meta Muse 1.3" },
          { id: "muse-spark-1.3-contributor", label: "Meta Muse 1.3 Contributor" },
          { id: "muse-ember-1.1", label: "Meta Muse Ember 1.1" },
          { id: "other-model", label: "Other" },
        ],
      },
    };
    const rows = pickerRows([instance], { instanceId: "muse", model: "muse-spark-1.3" });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.label).toBe("Meta Muse");
    expect(rows[0]!.cells.map((cell) => cell.options[0]!.id)).toEqual(["muse-ember-1.1"]);
    expect(rows[0]!.cells.map((cell) => cell.options[0]!.label)).toEqual(["Meta Muse Ember 1.1"]);
  });

  it("omits a missing Meta Muse id without substitution", () => {
    const instance: InstanceInfo = {
      instanceId: "muse", driverKind: "museAgent", displayName: "Meta Muse", snapshot: { state: "available" },
      models: {
        default: "muse-spark-1.3",
        options: [{ id: "muse-spark-1.3", label: "Meta Muse 1.3" }],
      },
    };
    const rows = pickerRows([instance], { instanceId: "muse", model: "muse-spark-1.3" });
    expect(rows[0]!.cells.map((cell) => cell.options[0]!.id)).toEqual([]);
  });

  it("does not restore missing Muse Contributor choices from saved or preview ids", () => {
    const instance: InstanceInfo = {
      instanceId: "muse", driverKind: "museAgent", displayName: "Meta Muse", snapshot: { state: "available" },
      models: { default: "muse-ember-1.1", options: [{ id: "muse-ember-1.1", label: "Meta Muse Ember 1.1" }] },
    };
    const rows = pickerRows([instance], { instanceId: "muse", model: "muse-spark-1.3-contributor" },
      { instanceId: "muse", model: "muse-spark-1.2-contributor" });
    expect(rows[0]!.cells.map((cell) => cell.options[0]!.id)).toEqual(["muse-ember-1.1"]);
  });

  it("does not restore a retired Meta Muse pick as an off-list cell", () => {
    const retired = "muse-spark-1.2";
    const instance: InstanceInfo = {
      instanceId: "muse", driverKind: "museAgent", displayName: "Meta Muse", snapshot: { state: "available" },
      models: {
        default: retired,
        options: [
          { id: "muse-spark-1.3", label: "Meta Muse 1.3" },
          { id: "muse-spark-1.3-contributor", label: "Meta Muse 1.3 Contributor" },
          { id: "muse-ember-1.1", label: "Meta Muse Ember 1.1" },
          { id: retired, label: retired },
        ],
      },
    };
    const rows = pickerRows([instance], { instanceId: "muse", model: retired });
    const cells = rows[0]!.cells;
    expect(cells.map((cell) => cell.options[0]!.id)).toEqual(["muse-ember-1.1"]);
    expect(cells.some((cell) => cell.offList)).toBe(false);
  });

  it.each(RETIRED_KINDS)("hides a retired %s row without changing the saved selection", (driverKind) => {
    const selection = { instanceId: "old", model: "auto", mode: "automatic" as const };
    const instance: InstanceInfo = {
      instanceId: "old", driverKind, displayName: "Old engine", snapshot: { state: "available" },
      models: {
        default: "auto",
        options: [{ id: "auto", label: "Auto (recommended)" }, { id: "old-model", label: "Old Model" }],
      },
    };
    const grok: InstanceInfo = {
      instanceId: "grok", driverKind: "grokAgent", displayName: "Grok", snapshot: { state: "available" },
      models: { default: "grok-4.6", options: [{ id: "grok-4.6", label: "Grok 4.6" }] },
    };
    const rows = pickerRows([instance, grok], selection);
    expect(rows.map((row) => row.instance.instanceId)).toEqual(["grok"]);
    expect(selectPickerModel(grok, "grok-4.6", selection)).toEqual({ instanceId: "grok", model: "grok-4.6", mode: "pinned" });
    expect(selection).toEqual({ instanceId: "old", model: "auto", mode: "automatic" });
  });

  it("keeps a foreign unknown current engine as its own row", () => {
    const instance: InstanceInfo = {
      instanceId: "future", driverKind: "futureAgent", displayName: "Future", snapshot: { state: "available" },
      models: { default: "future-1", options: [{ id: "future-1", label: "Future 1" }] },
    };
    const rows = pickerRows([instance], { instanceId: "future", model: "future-1" });
    expect(rows.map((row) => [row.instance.instanceId, row.label])).toEqual([["future", "Future"]]);
  });

  it("collapses a duplicated roster entry to one row", () => {
    const muse = (): InstanceInfo => ({
      instanceId: "muse", driverKind: "museAgent", displayName: "Meta Muse", snapshot: { state: "available" },
      models: { default: "muse-ember-1.1", options: [{ id: "muse-ember-1.1", label: "Meta Muse Ember 1.1" }] },
    });
    const rows = pickerRows([muse(), muse()], { instanceId: "muse", model: "muse-ember-1.1" });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.cells.map((cell) => cell.options[0]!.id)).toEqual(["muse-ember-1.1"]);
    expect(rows[0]!.cells.some((cell) => cell.offList)).toBe(false);
  });

  it("collapses duplicate roster options to one cell per model", () => {
    const instance: InstanceInfo = {
      instanceId: "muse", driverKind: "museAgent", displayName: "Meta Muse", snapshot: { state: "available" },
      models: {
        default: "muse-ember-1.1",
        options: [
          { id: "muse-ember-1.1", label: "Meta Muse Ember 1.1" },
          { id: "muse-ember-1.1", label: "Meta Muse Ember 1.1" },
          { id: "muse-ember-1.1", label: "Meta Muse Ember 1.1" },
          { id: "muse-spark-1.3-contributor", label: "Meta Muse 1.3 Contributor" },
          { id: "muse-spark-1.3-contributor", label: "Meta Muse 1.3 Contributor" },
        ],
      },
    };
    const rows = pickerRows([instance], { instanceId: "muse", model: "muse-ember-1.1" });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.cells.map((cell) => cell.options[0]!.id)).toEqual([
      "muse-ember-1.1",
    ]);
  });

  it("lists 4.7 above 4.6 and offers xhigh on both", () => {
    const instance: InstanceInfo = {
      instanceId: "grok", driverKind: "grokAgent", displayName: "Grok", snapshot: { state: "available" },
      models: {
        default: "grok-4.6",
        options: [{ id: "grok-4.6", label: "Grok 4.6" }, { id: "grok-4.7", label: "Grok 4.7" }],
      },
      capabilities: { effortLevels: ["low", "medium", "high", "xhigh"] },
    };
    const row = pickerRows([instance], { instanceId: "grok", model: "grok-4.6" })[0]!;
    expect(row.cells.map((cell) => cell.options[0]!.id)).toEqual(["grok-4.7", "grok-4.6"]);
    for (const cell of row.cells) {
      expect(pickerEfforts(row, cell).map((option) => option.id)).toEqual(["low", "medium", "high", "xhigh"]);
    }
  });

  it("drops xhigh when switching 4.6 to 4.5 instead of retaining it", () => {
    const instance: InstanceInfo = {
      instanceId: "grok", driverKind: "grokAgent", displayName: "Grok", snapshot: { state: "available" },
      models: {
        default: "grok-4.6",
        options: [{ id: "grok-4.6", label: "Grok 4.6" }, { id: "grok-4.5", label: "Grok 4.5" }],
      },
      capabilities: { effortLevels: ["low", "medium", "high", "xhigh"] },
    };
    // xhigh cannot survive the switch; the 4.5 default fills in behind it
    expect(selectPickerModel(instance, "grok-4.5",
      { instanceId: "grok", model: "grok-4.6", mode: "pinned" as const, effort: "xhigh" as const }).effort)
      .toBe("high");
    expect(selectPickerModel(instance, "grok-4.5",
      { instanceId: "grok", model: "grok-4.6", mode: "pinned" as const, effort: "high" as const }).effort)
      .toBe("high");
    expect(selectPickerModel(instance, "grok-4.6",
      { instanceId: "grok", model: "grok-4.5", mode: "pinned" as const, effort: "high" as const }).effort)
      .toBe("high");
  });

  it("preserves effort when jumping across engines that support it", () => {
    const grok: InstanceInfo = {
      instanceId: "grok", driverKind: "grokAgent", displayName: "Grok", snapshot: { state: "available" },
      models: { default: "grok-4.7", options: [{ id: "grok-4.7", label: "Grok 4.7" }] },
      capabilities: { effortLevels: ["low", "medium", "high"] },
    };
    const muse: InstanceInfo = {
      instanceId: "muse", driverKind: "museAgent", displayName: "Meta Muse", snapshot: { state: "available" },
      models: { default: "muse-ember-1.1", options: [{ id: "muse-ember-1.1", label: "Meta Muse Ember 1.1" }] },
      capabilities: { effortLevels: ["low", "medium", "high", "xhigh"] },
    };
    const current = { instanceId: "grok", model: "grok-4.7", mode: "pinned" as const, effort: "high" as const };
    const rows = pickerRows([grok, muse], current);
    expect(movePicker(rows, current, "ArrowDown")).toEqual({
      instanceId: "muse", model: "muse-ember-1.1", mode: "pinned" as const, effort: "high" as const,
    });
  });

  it("carries an Antigravity id-encoded tier across the jump as effort", () => {
    const grok: InstanceInfo = {
      instanceId: "grok", driverKind: "grokAgent", displayName: "Grok", snapshot: { state: "available" },
      models: { default: "grok-4.7", options: [{ id: "grok-4.7", label: "Grok 4.7" }] },
      capabilities: { effortLevels: ["low", "medium", "high"] },
    };
    const antigravity: InstanceInfo = {
      instanceId: "antigravity", driverKind: "antigravityAgent", displayName: "Gemini (Antigravity)", snapshot: { state: "available" },
      models: {
        default: "gemini-3.8-flash-high",
        options: [
          { id: "gemini-3.8-flash-high", label: "Gemini 3.8 Flash (High)" },
          { id: "gemini-3.8-flash-medium", label: "Gemini 3.8 Flash (Medium)" },
          { id: "gemini-3.8-flash-low", label: "Gemini 3.8 Flash (Low)" },
        ],
      },
      capabilities: {},
    };
    const current = { instanceId: "antigravity", model: "gemini-3.8-flash-high", mode: "pinned" as const };
    const rows = pickerRows([grok, antigravity], current);
    expect(movePicker(rows, current, "ArrowDown")).toEqual({
      instanceId: "grok", model: "grok-4.7", mode: "pinned", effort: "high" as const,
    });
  });

  it("drops an Antigravity id-encoded tier when the target has no effort levels", () => {
    const muse: InstanceInfo = {
      instanceId: "muse", driverKind: "museAgent", displayName: "Meta Muse", snapshot: { state: "available" },
      models: { default: "muse-ember-1.1", options: [{ id: "muse-ember-1.1", label: "Meta Muse Ember 1.1" }] },
      capabilities: {},
    };
    const antigravity: InstanceInfo = {
      instanceId: "antigravity", driverKind: "antigravityAgent", displayName: "Gemini (Antigravity)", snapshot: { state: "available" },
      models: {
        default: "gemini-3.8-flash-high",
        options: [
          { id: "gemini-3.8-flash-high", label: "Gemini 3.8 Flash (High)" },
          { id: "gemini-3.8-flash-medium", label: "Gemini 3.8 Flash (Medium)" },
          { id: "gemini-3.8-flash-low", label: "Gemini 3.8 Flash (Low)" },
        ],
      },
      capabilities: {},
    };
    const current = { instanceId: "antigravity", model: "gemini-3.8-flash-high", mode: "pinned" as const };
    const rows = pickerRows([muse, antigravity], current);
    expect(movePicker(rows, current, "ArrowDown")).toEqual({
      instanceId: "muse", model: "muse-ember-1.1", mode: "pinned" as const,
    });
  });

  it("clears effort when jumping to an engine that does not support it", () => {
    const grok: InstanceInfo = {
      instanceId: "grok", driverKind: "grokAgent", displayName: "Grok", snapshot: { state: "available" },
      models: { default: "grok-4.7", options: [{ id: "grok-4.7", label: "Grok 4.7" }] },
      capabilities: { effortLevels: ["low", "medium", "high"] },
    };
    const muse: InstanceInfo = {
      instanceId: "muse", driverKind: "museAgent", displayName: "Meta Muse", snapshot: { state: "available" },
      models: { default: "muse-ember-1.1", options: [{ id: "muse-ember-1.1", label: "Meta Muse Ember 1.1" }] },
      capabilities: {},
    };
    const current = { instanceId: "grok", model: "grok-4.7", mode: "pinned" as const, effort: "high" as const };
    const rows = pickerRows([grok, muse], current);
    expect(movePicker(rows, current, "ArrowDown")).toEqual({
      instanceId: "muse", model: "muse-ember-1.1", mode: "pinned",
    });
  });

  it("shows Gemini 4 Carbon, Neon, Helium and Hydrogen cells (with XHigh), never Argon or 3.8 Flash", () => {
    const instance: InstanceInfo = {
      instanceId: "antigravity", driverKind: "antigravityAgent", displayName: "Gemini (Antigravity)", snapshot: { state: "available" },
      models: {
        default: "gemini-4-carbon-high",
        options: [
          "gemini-4-carbon-high", "gemini-4-carbon-medium", "gemini-4-carbon-low",
          "gemini-4-neon-high", "gemini-4-neon-medium", "gemini-4-neon-low", "gemini-4-neon-xhigh",
          "gemini-helium-high", "gemini-helium-medium", "gemini-helium-low", "gemini-helium-xhigh",
          "gemini-4-hydrogen-high", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-low", "gemini-4-hydrogen-xhigh",
          "gemini-4-argon-high", "gemini-4-argon-medium", "gemini-4-argon-low",
          "gemini-3.8-flash-high", "gemini-3.8-flash-medium", "gemini-3.8-flash-low",
          "gemini-3.1-pro-high",
        ].map((id) => ({ id, label: id })),
      },
    };
    const row = pickerRows([instance], { instanceId: "antigravity", model: "gemini-4-carbon-low" })[0]!;
    expect(row.cells.filter((cell) => !cell.offList).map((cell) => cell.label)).toEqual([
      "Gemini 4 Carbon", "Gemini 4 Neon", "Gemini Helium", "Gemini 4 Hydrogen",
    ]);
    expect(row.cells[0]!.options.map((option) => option.id)).toEqual(["gemini-4-carbon-high", "gemini-4-carbon-medium", "gemini-4-carbon-low"]);
    expect(row.cells[1]!.options.map((option) => option.id)).toEqual(["gemini-4-neon-high", "gemini-4-neon-medium", "gemini-4-neon-low", "gemini-4-neon-xhigh"]);
    expect(pickerEfforts(row, row.cells[1]!).map((effort) => effort.model)).toEqual(["gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-neon-xhigh"]);
    expect(row.cells[2]!.options.map((option) => option.id)).toEqual(["gemini-helium-high", "gemini-helium-medium", "gemini-helium-low", "gemini-helium-xhigh"]);
    expect(pickerEfforts(row, row.cells[2]!).map((effort) => effort.model)).toEqual(["gemini-helium-low", "gemini-helium-medium", "gemini-helium-high", "gemini-helium-xhigh"]);
    expect(row.cells[3]!.options.map((option) => option.id)).toEqual(["gemini-4-hydrogen-high", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-low", "gemini-4-hydrogen-xhigh"]);
    expect(pickerEfforts(row, row.cells[3]!).map((effort) => effort.model)).toEqual(["gemini-4-hydrogen-low", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-high", "gemini-4-hydrogen-xhigh"]);
    expect(row.cells.some((cell) => cell.offList)).toBe(false);
    expect(PICKER_MODEL_IDS).toContain("gemini-4-hydrogen");
    expect(PICKER_MODEL_IDS).toContain("gemini-helium");
    expect(PICKER_MODEL_IDS).toContain("gemini-4-carbon");
    expect(PICKER_MODEL_IDS).toContain("gemini-4-neon");
    expect(PICKER_MODEL_IDS).not.toContain("gemini-3.8-flash");
  });

  it("keeps a 3.1 Pro pin working as one off-list cell with its tiers", () => {
    const instance: InstanceInfo = {
      instanceId: "antigravity", driverKind: "antigravityAgent", displayName: "Gemini (Antigravity)", snapshot: { state: "available" },
      models: {
        default: "gemini-3.1-pro-low",
        options: [
          "gemini-4-argon-high", "gemini-4-argon-medium", "gemini-4-argon-low",
          "gemini-4-hydrogen-high", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-low",
          "gemini-3.8-flash-high", "gemini-3.8-flash-medium", "gemini-3.8-flash-low",
          "gemini-3.1-pro-high", "gemini-3.1-pro-low",
        ].map((id) => ({ id, label: id })),
      },
    };
    const row = pickerRows([instance], { instanceId: "antigravity", model: "gemini-3.1-pro-low" })[0]!;
    const offList = row.cells.filter((cell) => cell.offList);
    expect(offList).toHaveLength(1);
    expect(offList[0]!.options.map((option) => option.id).sort()).toEqual([
      "gemini-3.1-pro-high", "gemini-3.1-pro-low",
    ]);
    expect(pickerEfforts(row, offList[0]!).map((option) => option.model)).toEqual([
      "gemini-3.1-pro-low", "gemini-3.1-pro-high",
    ]);
  });

  it("tiers the Hydrogen cell low to high with no effort field", () => {
    const instance: InstanceInfo = {
      instanceId: "antigravity", driverKind: "antigravityAgent", displayName: "Gemini (Antigravity)", snapshot: { state: "available" },
      models: {
        default: "gemini-4-hydrogen-high",
        options: ["gemini-4-hydrogen-high", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-low"].map((id) => ({ id, label: id })),
      },
    };
    const row = pickerRows([instance], { instanceId: "antigravity", model: "gemini-4-hydrogen-low" })[0]!;
    expect(row.cells).toHaveLength(1);
    expect(row.cells[0]).toMatchObject({ label: "Gemini 4 Hydrogen" });
    expect(row.cells[0]!.offList).toBeUndefined();
    expect(pickerEfforts(row, row.cells[0]!).map((option) => option.model)).toEqual([
      "gemini-4-hydrogen-low", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-high",
    ]);
  });

  it("offers the six CLI efforts after switching from Spark to Ember", () => {
    const instance: InstanceInfo = {
      instanceId: "muse", driverKind: "museAgent", displayName: "Meta Muse", snapshot: { state: "available" },
      models: {
        default: "muse-spark-1.3",
        options: [
          { id: "muse-spark-1.3", label: "Meta Muse 1.3" },
          { id: "muse-spark-1.3-contributor", label: "Meta Muse 1.3 Contributor" },
          { id: "muse-ember-1.1", label: "Meta Muse Ember 1.1" },
        ],
      },
      capabilities: { effortLevels: ["minimal", "low", "medium", "high", "xhigh", "max"] },
    };
    const rows = pickerRows([instance], { instanceId: "muse", model: "muse-spark-1.3" });
    const row = rows[0]!;
    for (const cell of row.cells) {
      expect(pickerEfforts(row, cell).map((option) => option.id)).toEqual(["minimal", "low", "medium", "high", "xhigh", "max"]);
    }
    for (const model of ["muse-spark-1.3", "muse-spark-1.3-contributor", "muse-ember-1.1"] as const) {
      const current = { instanceId: "muse", model, mode: "pinned" as const, effort: "xhigh" as const };
      expect(movePicker(rows, withPickerEffort(instance, current), "ArrowRight")).toEqual({ ...current, model: "muse-ember-1.1", effort: "max" });
    }
  });

  it("groups a newly offered live Gemini family from agy models into its own picker cell", () => {
    const instance: InstanceInfo = {
      instanceId: "antigravity", driverKind: "antigravityAgent", displayName: "Gemini (Antigravity)", snapshot: { state: "available" },
      models: {
        default: "gemini-4-neon-high",
        options: [
          { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
          { id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)" },
          { id: "gemini-5-spark-high", label: "Gemini 5 Spark (High)" },
          { id: "gemini-5-spark-low", label: "Gemini 5 Spark (Low)" },
        ],
      },
    };
    const row = pickerRows([instance], { instanceId: "antigravity", model: "gemini-4-neon-high" })[0]!;
    expect(row.cells.map((cell) => cell.label)).toEqual(["Gemini 4 Neon", "Gemini 5 Spark"]);
  });
});
