import "./ProfileFields.test-dom.ts";
import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { pickerEfforts, pickerModels, pickerRows, selectPickerEffort, selectPickerModel } from "@/lib/cross-model-picker";
import { I18nProvider } from "@/lib/i18n";
import type { Bot, InstanceInfo, ModelSelection } from "@/state/store";
import { ModelChart } from "./ModelChart";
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

async function mount({ view = "chart", grokSignedIn = true, slow = false, missing = false, model = "claude-opus-5-6", six = false } = {}) {
  localStorage.setItem("omb-model-picker-view", view);
  const instances = [
    engine("claude", "claudeAgent", ["claude-opus-5-6", "claude-sonnet-5-6"]),
    engine("codex", "codex", ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-luna"]),
    engine("grok", "grokAgent", ["grok-4.7"], grokSignedIn),
  ];
  if (six) instances.push(engine("antigravity", "antigravityAgent", ["gemini-4-neon-high"]), engine("muse", "museAgent", ["muse-ember-1.1"]), { ...engine("glimmer", "glimmerAgent", ["glimmer-1.5"]), capabilities: { effortLevels: ["low", "medium", "high", "xhigh"] }, models: { default: "glimmer-1.5", options: [{ id: "glimmer-1.5", label: "Jennova 0.1", builtOn: "Muse Glimmer 1.5" }] } });
  if (slow || missing) instances[2]!.snapshot = { state: "unavailable", cliMissing: missing };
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

  const phone = (selector: string) => readFileSync("src/components/ModelChart.css", "utf8").match(new RegExp(`\\.model-chart\\[data-phone\\] ${selector} \\{([^}]*)\\}`))?.[1] ?? "";

  it("gives a phone's effort button the height and width its name and price need at larger text", () => {
    expect(phone("\\.chart-eff")).toContain("min-height: 46px;");
    expect(phone("\\.chart-eff")).not.toMatch(/(?<!-)height: \d/);
    expect(phone("\\.chart-efforts")).toContain("grid-auto-columns: minmax(min-content, 1fr);");
  });

  it("moves a phone's sixth effort to a second row rather than off the screen at larger text", () => {
    expect(phone("\\.chart-efforts:has\\(> :nth-child\\(6\\)\\)")).toContain("flex-wrap: wrap;");
    // A finger's 40px or the word, whichever is wider: only a base of 40px lets the row wrap in time.
    expect(phone("\\.chart-efforts:has\\(> :nth-child\\(6\\)\\) \\.chart-eff")).toMatch(/flex: 1 0 40px; min-width: max-content;/);
  });

  it("takes room a phone is short of from below the models' rows before the text above the labs", () => {
    expect(phone("\\.chart-models")).toContain("flex: 0 999 153px; min-height: auto;");
    expect(phone("\\.chart-stage")).toContain("flex: 1 1 auto;");
    expect(phone("\\.chart-delta")).toMatch(/(?<!-)height: auto;/);
  });

  it("lets a phone scroll past a setup card to Pick, with the plot at its full height", async () => {
    vi.spyOn(window.Element.prototype, "getBoundingClientRect").mockImplementation(() => new window.DOMRect(0, 0, 390, 844));
    const sheet = document.createElement("style");
    sheet.textContent = readFileSync("src/components/ModelChart.css", "utf8");
    document.body.append(sheet);
    await mount({ missing: true });
    await key("3");
    expect(document.querySelector(".chart-setup .picker-setup")).not.toBeNull();
    const style = (part: string) => getComputedStyle(document.querySelector(part)!);
    expect([style(".model-chart").overflowY, style(".chart-stage").minHeight, style(".chart-plot").minHeight]).toEqual(["auto", "auto", "160px"]);
  });

  it.each([["en", 27, 7], ["ko", 20, 9]] as const)("keeps Now, the name, the captions and the ring apart on a phone for every pick and running model, %s", async (locale, nowWide, nowTall) => {
    localStorage.setItem("omb-locale", locale);
    document.head.innerHTML = "<style>.model-chart { font-size: 14px }</style>";
    vi.spyOn(window.Element.prototype, "getBoundingClientRect").mockImplementation(function (this: InstanceType<typeof window.Element>) {
      return this.classList.contains("chart-plot") ? new window.DOMRect(16, 48, 352, 139) : new window.DOMRect(0, 0, 384, 750);
    });
    const instances = [
      engine("claude", "claudeAgent", ["claude-opus-5-6", "claude-haiku-5-5"]), engine("codex", "codex", ["gpt-6.3-astra"]), engine("grok", "grokAgent", ["grok-4.7"]),
      engine("antigravity", "antigravityAgent", ["gemini-4-neon-xhigh"]), engine("glimmer", "glimmerAgent", ["glimmer-1.5"]),
    ];
    const first: ModelSelection = { instanceId: "claude", model: "claude-opus-5-6", mode: "pinned" };
    const picks = pickerModels(pickerRows(instances, first, first)).flatMap((item) => {
      const at = selectPickerModel(item.instance, item.cell.options[0]!.id, first);
      return pickerEfforts(item, item.cell).map((effort) => selectPickerEffort(at, effort));
    });
    const at = (element: Element) => (element.getAttribute("transform") ?? "translate(0 0)").match(/-?[\d.]+/g)!.map(Number);
    const box = (text: Element | null, wide: number, tall: number) => {
      if (!text) return undefined;
      const [dx, dy] = at(text.parentElement!);
      const x = dx! + Number(text.getAttribute("x"));
      const y = dy! + Number(text.getAttribute("y"));
      const left = x - wide * ({ end: 1, middle: 0.5 }[text.getAttribute("text-anchor") ?? ""] ?? 0);
      return { left, right: left + wide, top: y - tall, bottom: y + 1 };
    };
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const wrong: string[] = [];
    let words = 0;
    for (const draft of picks) for (const current of picks.filter((_, i) => i % 3 === 0)) {
      await act(async () => root.render(createElement(I18nProvider, null, createElement(ModelChart, { rows: pickerRows(instances, current, draft), draft, current, canCommit: () => true, onDraft: () => undefined, onSave: () => false, handle: null, stageRef: null }))));
      const ring = document.querySelector("[data-chart-reticle]");
      if (!ring) continue;
      const [x, y] = at(ring);
      const captions = Number(document.querySelector(".cap text")!.getAttribute("y")) + 1;
      const now = box(document.querySelector(".nowm text"), nowWide, nowTall);
      const label = document.querySelector(".lbl[data-sel]");
      const name = box(label, (label?.textContent?.length ?? 0) * 5.5, 8);
      const found = [
        ...[now, name].flatMap((word, i) => word ? [
          word.top < captions && `${i ? "name" : "now"} on a caption`,
          Math.hypot(Math.max(word.left - x!, 0, x! - word.right), Math.max(word.top - y!, 0, y! - word.bottom)) < 11 && `${i ? "name" : "now"} on the ring`,
          (word.left < 0 || word.right > 352 || word.bottom > 139 - 22) && `${i ? "name" : "now"} outside`,
        ] : []),
        now && name && now.left < name.right && name.left < now.right && now.top < name.bottom && name.top < now.bottom && "now on the name",
        y! - 11 < captions && "ring on a caption",
        captions - 1 < nowTall && "a caption cut off",
        now && draft.model === current.model && draft.effort === current.effort && "now twice",
      ].filter(Boolean);
      if (now) words++;
      if (found.length) wrong.push(`${draft.model} ${draft.effort} beside ${current.model} ${current.effort}: ${found.join(", ")}`);
    }
    expect(wrong).toEqual([]);
    expect(words).toBeGreaterThan(picks.length * picks.length / 3 * 0.8);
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
