// @vitest-environment happy-dom
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { InstanceInfo, ModelSelection } from "@/state/store-types";
import { useModelDividers } from "./view";

const catalog: InstanceInfo[] = ["claudeAgent", "museAgent"].map((driverKind, i) => ({
  instanceId: String(i), driverKind, displayName: driverKind, snapshot: { state: "available" },
  models: { default: "main", options: [{ id: "main", label: i ? "Ember 1.1" : "Opus 5.5" }] },
}));

function divider(to: ModelSelection) {
  function Row() {
    const from: ModelSelection = { instanceId: "0", model: "main", effort: "low" };
    const render = useModelDividers([from, to].map((trialSelection, i) => ({
      id: String(i), role: "user", kind: "text", at: i, trialSelection,
    })), catalog[0], catalog);
    return render("1");
  }
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(<Row />);
  const row = host.querySelector('[role="separator"]')!;
  expect(row.querySelectorAll(':scope > [aria-hidden="true"]')).toHaveLength(2);
  return row;
}

test("engine change shows a context handoff with both catalog names and marks", () => {
  const row = divider({ instanceId: "1", model: "main", effort: "high" });
  expect(row.textContent).toContain("Context handoff");
  expect(row.getAttribute("aria-label")).toBe("Context handoff from Opus 5.5 to Ember 1.1");
  expect(row.querySelector('[data-handoff-provider="claudeAgent"]')?.textContent).toBe("Opus 5.5");
  expect(row.querySelector('[data-handoff-provider="museAgent"]')?.textContent).toBe("Ember 1.1");
  expect(row.querySelectorAll("svg")).toHaveLength(4);
});

test("same engine keeps a text-only model or effort change", () => {
  const row = divider({ instanceId: "0", model: "main", effort: "high" });
  expect(row.textContent).toBe("Low → High");
  expect(row.querySelector("svg")).toBeNull();
  expect(divider({ instanceId: "0", model: "other" }).textContent).toBe("Opus 5.5 → other");
});
