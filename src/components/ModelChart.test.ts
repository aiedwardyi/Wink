import "./ProfileFields.test-dom.ts";
import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import type { Bot, InstanceInfo } from "@/state/store";
import { ModelPickerControl } from "./ModelPicker";

const L5 = ["low", "medium", "high", "xhigh", "max"] as const;
const dispatch = vi.fn();
let root: Root;

function engine(instanceId: string, driverKind: string, ids: string[], signedIn = true): InstanceInfo {
  return {
    instanceId, driverKind, displayName: instanceId,
    snapshot: { state: "available", authenticated: signedIn },
    models: { default: ids[0]!, options: ids.map((id) => ({ id, label: id })) },
    capabilities: { effortLevels: [...L5] },
  };
}

function media() {
  vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
    matches: query.includes("reduce") || query.split(", ").some((part) => !part.startsWith("(max-width")),
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
}

async function mount({ view = "chart", grokSignedIn = true, slow = false, model = "claude-opus-5-6", six = false } = {}) {
  localStorage.setItem("omb-model-picker-view", view);
  const instances = [
    engine("claude", "claudeAgent", ["claude-opus-5-6", "claude-sonnet-5-6"]),
    engine("codex", "codex", ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-luna"]),
    engine("grok", "grokAgent", ["grok-4.7"], grokSignedIn),
  ];
  if (six) instances.push(engine("antigravity", "antigravityAgent", ["gemini-4-neon-high"]), engine("muse", "museAgent", ["muse-ember-1.1"]), { ...engine("glimmer", "glimmerAgent", ["glimmer-1.5"]), capabilities: { effortLevels: ["low", "medium", "high", "xhigh"] }, models: { default: "glimmer-1.5", options: [{ id: "glimmer-1.5", label: "Jennova 0.1", builtOn: "Muse Glimmer 1.5" }] } });
  if (slow) instances[2]!.snapshot = { state: "unavailable", cliMissing: false };
  const bot: Bot = { id: "bot-1", threadId: "thread-1", name: "Chart", title: "", description: "", color: "green", notifications: false, unread: false, messages: [], modelSelection: { instanceId: "claude", model, effort: "high", mode: "pinned" } };
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root.render(createElement(I18nProvider, null, createElement(ModelPickerControl, {
      bot,
      store: { state: { instances, selectedId: "bot-1" }, dispatch, refreshInstances: async () => undefined },
      defaultOpen: true,
      dial: true,
    })));
  });
}

async function key(key: string) {
  await act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

const click = (selector: string) => act(async () => {
  document.querySelector(selector)!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
});
const saved = () => dispatch.mock.calls.find(([action]) => action.type === "setModel")?.[0].selection;
const model = () => document.querySelector('.model-chart [data-model-cell][aria-checked="true"]')?.getAttribute("data-model-cell");
const effort = () => document.querySelector('.model-chart [data-picker-effort][aria-checked="true"]')?.getAttribute("data-picker-effort");
const stat = (name: string) => document.querySelector(`[data-chart-stat="${name}"]`)?.textContent;

beforeEach(() => {
  vi.stubGlobal("localStorage", window.localStorage);
  localStorage.clear();
  localStorage.setItem("omb-model-picker-view", "dial");
  media();
});

afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  dispatch.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ModelChart", () => {
  it("opens as the chart with lab, model and effort rows and the current pick", async () => {
    await mount();
    expect(document.querySelector(".model-chart")).not.toBeNull();
    expect([...document.querySelectorAll("[data-chart-lab]")].map((lab) => lab.getAttribute("data-chart-lab"))).toEqual(["claude", "codex", "grok"]);
    expect(model()).toBe("claude-opus-5-6");
    expect(effort()).toBe("high");
    expect(stat("intelligence")).toBe("61.2");
    expect(stat("coding")).toBe("53.2");
    expect(stat("cost")).toBe("$2.20");
    expect(document.querySelector("[data-chart-now]")?.textContent).toBe("Nowclaude-opus-5-6 · high");
  });

  it("reaches Jennova with 6, says on hover what it is built on and shows its score at every effort, free", async () => {
    await mount({ six: true });
    expect(document.querySelector(".chart-keys")!.textContent).toContain("1-6");
    expect(stat("intelligence")).toBe("61.2");
    await key("6");
    expect(model()).toBe("glimmer-1.5");
    expect(document.querySelector('[data-chart-lab="glimmer"]')!.textContent).toBe("Jennova");
    const row = document.querySelector<HTMLElement>('.chart-mrow[data-model-cell="glimmer-1.5"]')!;
    expect([row.title, row.querySelector("span")!.innerHTML, row.querySelector(".chart-tier")!.textContent]).toEqual(["Built on Muse Glimmer 1.5, scored at full size", "Jennova 0.1", "Free"]);
    expect([".chart-rlab", ".chart-rname > span"].map((part) => document.querySelector(part)!.textContent)).toEqual(["Jennova", "0.1"]);
    for (const [level, at] of [["low", " at Extra High"], ["medium", " at Extra High"], ["high", " at Extra High"], ["xhigh", ""]]) {
      await click(`[data-picker-effort="${level}"]`);
      expect([effort(), stat("intelligence"), stat("coding"), stat("cost")]).toEqual([level, `31.0${at}`, `26.2${at}`, "$0"]);
      expect([...document.querySelectorAll("[data-picker-effort] span")].map((cost) => cost.textContent)).toEqual(["$0", "$0", "$0", "$0"]);
    }
    expect(document.querySelector(".model-chart")!.textContent).not.toContain("2.77");
    const at = (part: string, axis: string) => Number(document.querySelector(part)!.getAttribute(axis));
    expect(at(".labels [data-sel]", "x") - at(".mdl[data-sel] .dot", "cx"), "the name starts past the reticle").toBeGreaterThan(17);
  });

  it("writes Jennova once in its cell, and in full in the line under the list", async () => {
    await mount({ view: "list", six: true });
    await click('[data-model-cell="glimmer-1.5"]');
    const cell = document.querySelector<HTMLElement>('[data-model-cell="glimmer-1.5"]')!;
    expect([cell.title, ...[...cell.querySelectorAll(".model-cross-engine, .model-cross-name")].map((el) => el.textContent)]).toEqual(["Built on Muse Glimmer 1.5, scored at full size", "Jennova", "0.1"]);
    expect(document.querySelector(".model-cross-options")!.textContent).toMatch(/^(?!.*(?:Glimmer|\$)).*Jennova 0\.1.*Free/i);
  });

  it("shows the Intelligence score, FrontierCode score and Intelligence cost at each Astra stop", async () => {
    await mount();
    expect(document.querySelector(".chart-plot .cap")?.textContent).toContain("Intelligence v5.1");
    for (const [level, intelligence, coding, cost] of [
      ["low", "38.6", "23.3", "$0.41"], ["medium", "53.7", "44.8", "$1.20"], ["high", "57.6", "45.0", "$2.39"],
      ["xhigh", "58.9", "44.6", "$3.38"], ["max", "61.5", "48.4", "$8.71"],
    ]) {
      await click(`[data-stop="gpt-6.3-astra:${level}"]`);
      expect([model(), effort(), stat("intelligence"), stat("coding"), stat("cost")]).toEqual(["gpt-6.3-astra", level, intelligence, coding, cost]);
    }
  });

  it.each([
    ["claude-sonnet-5-6", "xhigh"],
    ["gpt-6.2-sol", "low"],
  ])("picks %s at %s from a chart dot the same as List", async (cell, level) => {
    await mount({ view: "list" });
    await click(`[data-model-cell="${cell}"]`);
    await click(`[data-picker-effort="${level}"]`);
    await key("Enter");
    const list = saved();
    expect(list).toMatchObject({ model: cell, effort: level });
    await act(async () => root.unmount());
    dispatch.mockReset();
    await mount();
    await click(`[data-stop="${cell}:${level}"]`);
    expect(model()).toBe(cell);
    expect(effort()).toBe(level);
    await click("[data-chart-pick]");
    expect(saved()).toEqual(list);
  });

  it("steps models with up and down, effort with left and right, labs with 1-5, and picks with Enter", async () => {
    await mount();
    await key("ArrowDown");
    expect(model()).toBe("claude-sonnet-5-6");
    await key("ArrowUp");
    await key("ArrowUp");
    expect(model()).toBe("grok-4.7");
    await key("1");
    expect(model()).toBe("claude-opus-5-6");
    for (let i = 0; i < 4; i++) await key("ArrowRight");
    expect(effort()).toBe("max");
    for (let i = 0; i < 8; i++) await key("ArrowLeft");
    expect(effort()).toBe("low");
    await key("2");
    expect(model()).toBe("gpt-6.3-astra");
    await key("ArrowRight");
    expect(effort()).toBe("medium");
    await key("Enter");
    expect(saved()).toEqual({ instanceId: "codex", model: "gpt-6.3-astra", effort: "medium", mode: "pinned" });
  });

  it("labels the nearest scores and keeps the dashed reticle on a measured stop", async () => {
    await mount();
    await key("3");
    await key("ArrowLeft");
    expect(model()).toBe("grok-4.7");
    expect(effort()).toBe("medium");
    expect(stat("intelligence")).toBe("27.9 at Low");
    expect(stat("coding")).toBe("21.8 at Low");
    expect(document.querySelector(".chart-delta")?.textContent).toContain("chart shows low");
    expect(readFileSync("src/components/ModelChart.css", "utf8"), "a long line breaks before it reaches the scores").not.toMatch(/\.chart-delta \{[^}]*nowrap/);
    expect(stat("cost")).toBe("-");
    const reticle = document.querySelector("[data-chart-reticle]");
    expect(reticle?.hasAttribute("data-ghost")).toBe(true);
    expect(document.querySelector('[data-picker-effort="medium"] span')?.textContent).toBe("-");
    await key("ArrowRight");
    expect(effort()).toBe("high");
    expect(stat("intelligence")).toBe("33.7");
    expect(document.querySelector("[data-chart-reticle]")?.hasAttribute("data-ghost")).toBe(false);
  });

  it("explains an unavailable engine without offering installation", async () => {
    await mount({ slow: true });
    await key("3");
    expect(document.querySelector('[data-chart-lab="grok"]')?.getAttribute("aria-label")).toContain("Unavailable");
    expect(document.querySelector('[role="status"]')?.textContent).toContain("Unavailable");
    expect(document.querySelector<HTMLButtonElement>("[data-chart-pick]")?.disabled).toBe(true);
  });

  it("shows a signed-out lab locked and never picks it", async () => {
    await mount({ grokSignedIn: false });
    expect(document.querySelector('[data-chart-lab="grok"]')?.hasAttribute("data-locked")).toBe(true);
    await key("3");
    expect(model()).toBe("grok-4.7");
    expect(document.querySelector<HTMLButtonElement>("[data-chart-pick]")?.disabled).toBe(true);
    await key("Enter");
    await click("[data-chart-pick]");
    expect(saved()).toBeUndefined();
  });

  it("switches to the list view from the chart and back", async () => {
    await mount();
    const shown = () => document.querySelector("[data-picker-style-button]")?.getAttribute("data-picker-view");
    const tile = (view: string) => document.querySelector<HTMLButtonElement>(`[data-picker-style="${view}"]`)!;
    expect(shown()).toBe("chart");
    await act(async () => document.querySelector<HTMLButtonElement>("[data-picker-style-button]")!.click());
    await act(async () => tile("list").click());
    expect(document.querySelector(".model-chart")).toBeNull();
    expect(document.querySelector(".model-cross-stage")).not.toBeNull();
    expect(localStorage.getItem("omb-model-picker-view")).toBe("list");
    expect(shown()).toBe("list");
    await act(async () => document.querySelector<HTMLButtonElement>("[data-picker-style-button]")!.click());
    expect(tile("list").getAttribute("aria-checked")).toBe("true");
    await act(async () => tile("chart").click());
    expect(document.querySelector(".model-chart")).not.toBeNull();
    expect(localStorage.getItem("omb-model-picker-view")).toBe("chart");
  });

  it("steps on a wheel over the plot but leaves the controls to scroll", async () => {
    await mount();
    const wheel = (selector: string) => act(async () => {
      document.querySelector(selector)!.dispatchEvent(new window.WheelEvent("wheel", { deltaY: 120, bubbles: true, cancelable: true }));
    });
    await wheel(".chart-controls");
    expect(model()).toBe("claude-opus-5-6");
    await wheel(".chart-plot");
    expect(model()).toBe("claude-sonnet-5-6");
  });
});
