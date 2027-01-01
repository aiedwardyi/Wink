import { expect, it } from "vitest";

import type { InstanceInfo } from "@/state/store";
import { pickerEfforts, pickerRows, selectPickerModel } from "./cross-model-picker";
import { measuredScore } from "./model-dial";
import { wizardModelOptions } from "./group-wizard";
import { indexView, pickerPrice, winkCatalog } from "./model-index";

const current = { instanceId: "grok", model: "grok-4.7", effort: "high" } as const;

it.each(["grok-5", "grok-5-beta"])("picks %s by its listed id with Medium and four measured efforts", model => {
  const instance: InstanceInfo = {
    instanceId: "grok", driverKind: "grokAgent", displayName: "Grok", snapshot: { state: "available", authenticated: true },
    capabilities: { effortLevels: ["low", "medium", "high", "xhigh"] },
    models: { default: current.model, options: [{ id: current.model, label: "Grok 4.7" }, { id: model, label: "Grok 5" }] },
  };
  const [row] = pickerRows([instance], current);
  expect(row.cells.map(cell => cell.label)).toEqual(["Grok 4.7", "Grok 5"]);
  expect(selectPickerModel(instance, model, current)).toMatchObject({ model, effort: "medium" });
  const efforts = pickerEfforts(row, row.cells[1]);
  expect(efforts.map(option => option.label)).toEqual(["low", "medium", "high", "max"]);
  for (const { effort } of efforts) {
    for (const index of ["intelligence", "coding"] as const) {
      expect(measuredScore(model, effort, index)).toBeGreaterThan(0);
    }
  }
  expect(pickerPrice(model)).toBe("$2 / $6");
  expect(winkCatalog([instance]).at(-1)?.model).toBe("grok-5");
  expect(wizardModelOptions(instance).at(-1)).toMatchObject({ id: model, label: "Grok 5" });
  instance.models.options[1].effortLevels = ["low", "high"];
  expect(pickerEfforts(row, row.cells[1]).map(option => option.label)).toEqual(["low", "high"]);
  expect(selectPickerModel(instance, model, current).effort).not.toBe("medium");
  instance.models.options.pop();
  expect(pickerRows([instance], { ...current, model })[0].cells.map(cell => cell.label)).toEqual(["Grok 4.7"]);
});

it("shows every sourced Grok 5 row even with no Grok login", () => {
  for (const index of ["intelligence", "coding", "agentic", "cost"] as const) {
    const points = indexView(index, []).points.filter(point => point.model === "grok-5");
    expect(points.map(point => point.effort)).toEqual(index === "cost" ? ["all"] : ["low", "medium", "high", "max"]);
    for (const point of points) expect(point.source).toMatch(/^https:\/\//);
  }
});
