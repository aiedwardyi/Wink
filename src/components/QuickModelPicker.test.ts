import { setTestViewport } from "./ProfileFields.test-dom.ts";
import { act, createElement, createRef, useState, type Ref } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { PICKER_MODEL_IDS } from "@/lib/cross-model-picker";
import { isDialogActive } from "@/lib/focus-composer";
import { I18nProvider } from "@/lib/i18n";
import { modelFamilyAccent } from "@/lib/model-chip";
import { dialScore } from "@/lib/model-dial";
import { saveModelPickerView, type ModelPickerView } from "@/lib/model-picker-view";
import { contrast } from "@/lib/terminal-appearance";
import type { Action, Bot, InstanceInfo, ModelSelection } from "@/state/store";
import { ModelPicker, ModelPickerControl } from "./ModelPicker";
import { effortFlowTier } from "./QuickModelPicker";
import { CODEX_ASTRA_EFFORTS } from "../../shared/model-effort.ts";

const here = dirname(fileURLToPath(import.meta.url));
let root: Root;

function makeInstance(
  instanceId: string,
  driverKind: string,
  options: InstanceInfo["models"]["options"],
  effortLevels?: NonNullable<InstanceInfo["capabilities"]>["effortLevels"],
): InstanceInfo {
  return {
    instanceId,
    driverKind,
    displayName: instanceId,
    snapshot: { state: "available", authenticated: true },
    models: { default: options[0]!.id, options },
    capabilities: effortLevels ? { effortLevels } : {},
  };
}

function mockMedia({ reduced = false, phone = false } = {}) {
  vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
    matches: query.includes("reduce") ? reduced : query.split(", ").some((part) => phone || !part.startsWith("(max-width")),
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
}

function makeBot(selection: ModelSelection): Bot {
  return {
    id: "bot-1",
    threadId: "thread-1",
    name: "Atlas",
    title: "",
    description: "",
    color: "green",
    notifications: false,
    unread: false,
    messages: [],
    modelSelection: selection,
  };
}

function StatefulPicker({ initial, instances, control, refresh = async () => undefined }: { initial: ModelSelection; instances: InstanceInfo[]; control?: Ref<(() => void) | null>; refresh?: (mode?: "failed") => Promise<unknown> }) {
  const [selection, setSelection] = useState(initial);
  return createElement(I18nProvider, null, createElement(ModelPickerControl, {
    bot: makeBot(selection),
    dial: true,
    switchControl: control,
    store: {
      state: { instances, selectedId: "bot-1" },
      dispatch: (action: Action) => {
        if (action.type === "setModel") setSelection(action.selection);
      },
      refreshInstances: refresh,
    },
  }));
}

async function mountPicker(initial: ModelSelection, instances: InstanceInfo[], view: ModelPickerView = "quick", control?: Ref<(() => void) | null>) {
  saveModelPickerView(view);
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root.render(createElement(StatefulPicker, { initial, instances, control }));
  });
}

/** The inside of every gradient in a stylesheet. */
function gradientBodies(sheet: string): string[] {
  const bodies: string[] = [];
  for (const match of sheet.matchAll(/(?:linear|radial|conic)-gradient\(/g)) {
    let depth = 0;
    let end = match.index;
    for (; end < sheet.length; end++) {
      if (sheet[end] === "(") depth++;
      else if (sheet[end] === ")" && --depth === 0) break;
    }
    bodies.push(sheet.slice(match.index + match[0].length, end));
  }
  return bodies;
}

const isGray = (hex: string) => {
  const digits = hex.slice(1);
  const [r, g, b] = digits.length <= 4 ? digits.slice(0, 3).split("").map((d) => d + d) : [digits.slice(0, 2), digits.slice(2, 4), digits.slice(4, 6)];
  return r === g && g === b;
};

const claude = makeInstance("claude", "claudeAgent", [{ id: "claude-opus-5-6", label: "Claude Opus 5.6" }], ["low", "medium", "high", "xhigh", "max"]);
const codex = makeInstance("codex", "codex", [{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra" }, { id: "gpt-6.2-mini", label: "GPT-6.2 Mini" }], CODEX_ASTRA_EFFORTS);
const atHigh: ModelSelection = { instanceId: "claude", model: "claude-opus-5-6", effort: "high", mode: "pinned" };

vi.mock("@/state/store", async (original) => ({
  ...(await original<object>()),
  useStore: () => ({
    state: { instances: [claude], selectedId: "bot-1", acceptedSends: {}, config: null },
    dispatch: vi.fn(), refreshInstances: vi.fn(async () => undefined),
  }),
}));

const triggerBtn = () => document.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]:not([data-picker-style-button])')!;
const quickCard = () => document.querySelector<HTMLElement>("[data-quick-model-picker]");
const fullDialog = () => document.querySelector<HTMLElement>(".model-cross-dialog[data-model-picker-content]");
const click = (selector: string) => act(async () => document.querySelector<HTMLButtonElement>(selector)!.click());
const altKey = (target: Element, code: "KeyM" | "KeyT") => act(async () => {
  target.dispatchEvent(new KeyboardEvent("keydown", { key: code.slice(3).toLowerCase(), code, altKey: true, bubbles: true, cancelable: true }));
});

beforeEach(() => {
  vi.stubGlobal("localStorage", window.localStorage);
  localStorage.clear();
  localStorage.setItem("omb-model-picker-view", "dial");
  mockMedia();
});

afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Quick picker style", () => {
  it.each(["install", "sign in"])("puts %s before the models that need it", async (step) => {
    const options = PICKER_MODEL_IDS.filter((id) => id.startsWith("claude-")).map((id) => ({ id, label: id }));
    const locked = makeInstance("claude", "claudeAgent", options);
    locked.snapshot = step === "install" ? { state: "unavailable", cliMissing: true } : { state: "available", authenticated: false };
    locked.install = { command: { win32: "install-claude", linux: "install-claude" }, login: { args: ["login"] } };
    await mountPicker({ instanceId: "codex", model: "gpt-6.3-astra" }, [codex, locked]);
    await act(async () => triggerBtn().click());
    expect(quickCard()!.querySelector(".quick-setup-wrap")).toBeNull();
    await click('[data-quick-lab="claude"]');
    const setup = quickCard()!.querySelector(".quick-setup-wrap")!;
    const models = quickCard()!.querySelector(".quick-models")!;
    expect(setup).not.toBeNull();
    expect(models.querySelectorAll("[data-quick-model]:disabled")).toHaveLength(options.length);
    expect(Boolean(setup.compareDocumentPosition(models) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  });

  it.each(["quick", "chart", "dial", "list"] as const)("signs in the signed-out Main account from the %s view", async (view) => {
    const login = { login: { args: ["login"] } };
    const base = { ...claude, install: login, accountOf: "claude", accountState: "ready" as const, pickerSnapshot: { state: "unavailable" as const } };
    const main = { ...claude, install: login, instanceId: "acct_main", accountOf: "claude", accountMain: true, accountState: "stopped" as const, snapshot: { state: "available" as const, authenticated: false } };
    const fetchMock = vi.fn(async (_path: string, _init?: RequestInit) => Response.json({}));
    vi.stubGlobal("fetch", fetchMock);
    await mountPicker(atHigh, [base, main, codex], view);
    await act(async () => triggerBtn().click());
    const button = document.querySelector<HTMLButtonElement>('[role="dialog"] [data-sign-in]');
    expect(button?.textContent).toBe("Sign In");
    await act(async () => button!.click());
    expect(fetchMock).toHaveBeenCalledWith("/api/instances/acct_main/sign-in", expect.objectContaining({ method: "POST" }));
  });

  it("explains an unavailable tab without offering installation", async () => {
    await mountPicker(atHigh, [claude, { ...codex, snapshot: { state: "unavailable", cliMissing: false } }]);
    await act(async () => triggerBtn().click());
    await click('[data-quick-lab="codex"]');
    expect(quickCard()!.querySelector('[data-quick-lab="codex"]')?.getAttribute("title")).toContain("Unavailable");
    expect(quickCard()!.querySelector(".quick-setup-wrap")?.textContent).toBe("Unavailable");
  });

  it("asks again for an AI that failed when it opens", async () => {
    const refresh = vi.fn(async (_mode?: "failed") => undefined);
    saveModelPickerView("quick");
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root.render(createElement(StatefulPicker, { initial: atHigh, instances: [claude], refresh })));
    expect(refresh).not.toHaveBeenCalled();
    await act(async () => triggerBtn().click());
    await vi.waitFor(() => expect(refresh.mock.calls).toEqual([["failed"]]));
  });

  it("opens Quick without showing List before config loads on a fresh install", async () => {
    localStorage.removeItem("omb-model-picker-view");
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root.render(createElement(I18nProvider, null, createElement(ModelPicker, { bot: makeBot(atHigh) }))));
    await act(async () => triggerBtn().click());
    expect(quickCard()).not.toBeNull();
    expect(fullDialog()).toBeNull();
  });

  it.each([
    ["atelier", "#1a1a18", "#004db2", "#b1ceef", "#96c1ee"],
    ["astra-dark", "#f4f6ff", "#6eb2ff", "#355a8a", "#385d8d"],
  ])("keeps both %s effort labels readable at peak glow", async (look, ink, accentInk, noteBg, readoutBg) => {
    await mountPicker({ instanceId: "codex", model: "gpt-6.3-astra", effort: "max" }, [codex]);
    await act(async () => triggerBtn().click());
    const style = document.createElement("style");
    style.textContent = readFileSync(join(here, "QuickModelPicker.css"), "utf8");
    document.body.append(style);
    const card = quickCard()!;
    card.dataset.look = look;
    card.toggleAttribute("data-light", look === "atelier");
    card.style.setProperty("--color-ink", ink);
    card.style.setProperty("--quick-accent-ink", accentInk);
    // Blue Max backgrounds sampled under the note and readout at their respective peaks.
    for (const [label, background] of [["note", noteBg], ["readout", readoutBg]]) {
      const text = card.querySelector(`[data-quick-effort-${label}]`)!;
      const color = getComputedStyle(text).color;
      expect.soft(contrast(color, background), label).toBeGreaterThanOrEqual(4.5);
      expect.soft(color, label).toBe(ink);
    }
  });

  it("shows exactly five Astra efforts and opens a saved Persistent pick on Max", async () => {
    await mountPicker({ instanceId: "codex", model: "gpt-6.3-astra", effort: "persistent" }, [codex]);
    await act(async () => triggerBtn().click());
    expect([...quickCard()!.querySelectorAll("[data-quick-effort]")].map((el) => el.getAttribute("data-quick-effort")))
      .toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(quickCard()!.querySelector('[data-quick-effort="max"]')?.getAttribute("aria-checked")).toBe("true");
  });

  it("opens under the top-right button, owns Alt+T like the full picker, and switches with the other styles", async () => {
    await mountPicker(atHigh, [claude, codex]);
    expect(triggerBtn().querySelector("[data-model-label]")?.textContent).toContain("Claude Opus 5.6");
    expect(quickCard()).toBeNull();

    await act(async () => triggerBtn().click());
    expect(quickCard()).not.toBeNull();
    expect(fullDialog()).toBeNull();
    // App's Alt+T (Themes) and Inspector's Escape yield to this marker.
    expect(quickCard()!.hasAttribute("data-model-picker-content")).toBe(true);
    expect(triggerBtn().getAttribute("aria-controls")).toBe(quickCard()!.id);

    await altKey(quickCard()!, "KeyT");
    expect([...document.querySelectorAll("[data-picker-style]")].map((el) => el.getAttribute("data-picker-style")))
      .toEqual(["dial", "list", "chart", "quick"]);
    await click('[data-picker-style="dial"]');
    expect(quickCard()).toBeNull();
    expect(fullDialog()).not.toBeNull();
    expect(localStorage.getItem("omb-model-picker-view")).toBe("dial");

    await click("[data-picker-style-button]");
    await click('[data-picker-style="quick"]');
    expect(quickCard()).not.toBeNull();
    expect(fullDialog()).toBeNull();

    await altKey(quickCard()!, "KeyM");
    expect(quickCard()?.hasAttribute("data-closing")).toBe(true);
    expect(quickCard()?.hasAttribute("data-model-picker-content")).toBe(false);
  });

  it("says a pick saves at once, so Esc cannot undo it", async () => {
    await mountPicker(atHigh, [claude, codex]);
    await act(async () => triggerBtn().click());
    expect(quickCard()!.querySelector("[data-quick-saves]")?.textContent).toBe("Saves as you pick");
  });

  it("keeps model rows free of lab icons and every gradient in the model's own color", async () => {
    await mountPicker(atHigh, [claude, codex]);
    await act(async () => triggerBtn().click());
    for (const lab of ["claude", "codex"]) {
      await click(`[data-quick-lab="${lab}"]`);
      const rows = [...quickCard()!.querySelectorAll("[data-quick-model]")];
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        expect([...row.querySelectorAll("svg")].filter((svg) => !svg.closest(".quick-model-check"))).toHaveLength(0);
        expect(row.querySelector("img, [data-brand-mark]")).toBeNull();
      }
    }
    for (const el of [quickCard()!, ...quickCard()!.querySelectorAll<HTMLElement>("[style]")]) {
      expect(el.getAttribute("style") ?? "").not.toMatch(/gradient|hue-rotate/);
    }

    const sheet = readFileSync(join(here, "QuickModelPicker.css"), "utf8");
    expect(sheet).not.toMatch(/hue-rotate/);
    const allowed = new Set(["from", "to", "at", "in", "srgb", "circle", "closest-side", "top", "white", "black", "transparent", "color-mix"]);
    for (const body of gradientBodies(sheet)) {
      const rest = body.replace(/var\(--quick-(?:view-)?accent\)/g, " ");
      expect(rest).not.toMatch(/var\(/);
      for (const hex of rest.match(/#[0-9a-f]{3,8}\b/gi) ?? []) expect(isGray(hex)).toBe(true);
      const words = rest.replace(/#[0-9a-f]{3,8}\b/gi, " ").replace(/-?[\d.]+(?:deg|turn|px|%)?/g, " ").match(/[a-z][a-z-]*/gi) ?? [];
      for (const word of words) expect(allowed).toContain(word);
    }
  });

  it("flows from Extra High up in the model's color, with Gemini's top Extra High flowing like Max", async () => {
    expect(effortFlowTier("low", 0, 5)).toBe("none");
    expect(effortFlowTier("high", 2, 5)).toBe("none");
    expect(effortFlowTier("xhigh", 3, 5)).toBe("xhigh");
    expect(effortFlowTier("max", 4, 5)).toBe("max");
    expect(effortFlowTier("xhigh", 3, 4)).toBe("max");

    const gemini = makeInstance("antigravity", "antigravityAgent", [
      { id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)" },
      { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)" },
      { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
      { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (Extra High)" },
    ]);
    await mountPicker(atHigh, [claude, codex, gemini]);
    await act(async () => triggerBtn().click());

    expect(quickCard()?.getAttribute("data-flow")).toBeNull();
    expect(quickCard()?.querySelector(".quick-thumb-neon")).toBeNull();

    await click('[data-quick-effort="xhigh"]');
    expect(quickCard()?.getAttribute("data-flow")).toBe("xhigh");
    expect(quickCard()?.querySelector(".quick-thumb-neon")).toBeNull();
    expect(quickCard()?.style.getPropertyValue("--quick-accent")).toBe(modelFamilyAccent("claudeAgent"));

    await click('[data-quick-effort="max"]');
    expect(quickCard()?.getAttribute("data-flow")).toBe("max");
    expect(quickCard()?.querySelector(".quick-thumb-neon")).not.toBeNull();

    await click('[data-quick-lab="codex"]');
    await click('[data-quick-model="gpt-6.3-astra"]');
    expect(quickCard()?.getAttribute("data-flow")).toBe("max");
    expect(quickCard()?.style.getPropertyValue("--quick-accent")).toBe(modelFamilyAccent("codex"));

    await click('[data-quick-lab="antigravity"]');
    await click('[data-quick-model^="gemini-4-neon"]');
    expect(quickCard()?.getAttribute("data-flow")).toBe("max");
    expect(quickCard()?.style.getPropertyValue("--quick-accent")).toBe(modelFamilyAccent("antigravityAgent"));
    expect(quickCard()?.querySelector("[data-quick-effort-readout]")?.textContent).toBe("Extra High");
  });

  it("keeps the turning light over the whole top button at every angle, however many efforts a model has", () => {
    const sheet = readFileSync(join(here, "QuickModelPicker.css"), "utf8");
    const side = Number(sheet.match(/\.quick-thumb-neon \{[^}]*?\bwidth: ([\d.]+)%; aspect-ratio: 1;/)?.[1]) / 100;
    for (const width of [45, 60, 80, 100, 130]) expect(side * width, `${width} px wide`).toBeGreaterThan(Math.hypot(width, 30));
  });

  it("plays one flourish on the closed button after Max is picked, then rests as a still glow", async () => {
    await mountPicker(atHigh, [claude]);
    expect(triggerBtn().classList.contains("quick-header-max")).toBe(false);

    await act(async () => triggerBtn().click());
    await click('[data-quick-effort="max"]');
    await act(async () => triggerBtn().click());
    expect(triggerBtn().classList.contains("quick-header-max")).toBe(true);
    expect(triggerBtn().style.getPropertyValue("--quick-accent")).toBe(modelFamilyAccent("claudeAgent"));
    expect(triggerBtn().querySelector("[data-quick-flourish]")).not.toBeNull();

    // Reopening and closing without a new pick keeps the glow but plays nothing.
    await act(async () => triggerBtn().click());
    await act(async () => triggerBtn().click());
    expect(triggerBtn().classList.contains("quick-header-max")).toBe(true);
    expect(triggerBtn().querySelector("[data-quick-flourish]")).toBeNull();
  });

  it("plays the flourish when a no-reply switch picks Max", async () => {
    const control = createRef<() => void>();
    await mountPicker(atHigh, [claude], "quick", control);
    await act(async () => control.current?.());
    await click('[data-quick-effort="max"]');
    expect(triggerBtn().classList.contains("quick-header-max")).toBe(true);
    expect(triggerBtn().querySelector("[data-quick-flourish]")).not.toBeNull();
  });

  it("skips the flourish under reduced motion and keeps the still glow", async () => {
    mockMedia({ reduced: true });
    await mountPicker(atHigh, [claude]);
    await act(async () => triggerBtn().click());
    await click('[data-quick-effort="max"]');
    await act(async () => triggerBtn().click());
    expect(triggerBtn().classList.contains("quick-header-max")).toBe(true);
    expect(triggerBtn().querySelector("[data-quick-flourish]")).toBeNull();

    const sheet = readFileSync(join(here, "QuickModelPicker.css"), "utf8");
    expect(sheet).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  });

  it("picks the focused row on Enter, leaves other controls their Enter, and drops the dialog role while closing", async () => {
    await mountPicker(atHigh, [claude, codex]);
    await act(async () => triggerBtn().click());
    const press = async (target: Element, key: string) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      await act(async () => { target.dispatchEvent(event); });
      return event;
    };
    const lab = quickCard()!.querySelector('[data-quick-lab="codex"]')!;
    expect((await press(lab, "Enter")).defaultPrevented).toBe(false);
    expect(quickCard()?.getAttribute("role")).toBe("dialog");

    await click('[data-quick-lab="codex"]');
    await press(quickCard()!.querySelector('[data-quick-model="gpt-6.3-astra"]')!, "Enter");
    expect(triggerBtn().querySelector("[data-model-label]")?.textContent).toContain("GPT-6.3 Astra");
    expect(quickCard()?.hasAttribute("data-closing")).toBe(true);
    expect(isDialogActive(document)).toBe(false);
  });

  it("leaves arrow keys in the Gemini sign-in code field", async () => {
    const gemini = makeInstance("antigravity", "antigravityAgent", [{ id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" }]);
    gemini.snapshot = { state: "available", authenticated: false };
    gemini.install = { signInCommand: "agy" };
    gemini.loginState = "pending";
    vi.stubGlobal("fetch", async () => Response.json({ inputGeneration: 1 }));
    await mountPicker(atHigh, [claude, codex, gemini]);
    await act(async () => triggerBtn().click());
    await click('[data-quick-lab="antigravity"]');
    const input = quickCard()!.querySelector<HTMLInputElement>('input[type="password"]')!;
    input.focus();
    for (const key of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]) {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      await act(async () => { input.dispatchEvent(event); });
      expect(event.defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(input);
    }
  });

  it("keeps arrows on effort and model after a click on a lab, row or effort step", async () => {
    await mountPicker(atHigh, [claude, codex]);
    await act(async () => triggerBtn().click());
    const effort = () => quickCard()?.querySelector('[data-quick-effort][aria-checked="true"]')?.getAttribute("data-quick-effort");
    const model = () => quickCard()?.querySelector('[data-quick-model][aria-checked="true"]')?.getAttribute("data-quick-model");
    const clickThenPress = async (selector: string, key: string) => {
      const el = quickCard()!.querySelector<HTMLButtonElement>(selector)!;
      await act(async () => { el.focus(); el.click(); });
      await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
    };

    await clickThenPress('[data-quick-lab="codex"]', "ArrowRight");
    expect(effort()).toBe("xhigh");
    await clickThenPress('[data-quick-lab="codex"]', "ArrowLeft");
    expect(effort()).toBe("high");
    await clickThenPress('[data-quick-lab="claude"]', "ArrowDown");
    expect(model()).toBe("gpt-6.3-astra");

    await clickThenPress('[data-quick-model="gpt-6.3-astra"]', "ArrowRight");
    expect(effort()).toBe("xhigh");
    await clickThenPress('[data-quick-model="gpt-6.3-astra"]', "ArrowUp");
    expect(model()).toBe("claude-opus-5-6");

    await clickThenPress('[data-quick-effort="low"]', "ArrowRight");
    expect(effort()).toBe("medium");
  });

  it("labels the lower of two equally near scores in the row and preview", async () => {
    const grok = makeInstance("grok", "grokAgent", [{ id: "grok-4.7", label: "Grok 4.7" }], ["low", "medium", "high", "xhigh"]);
    await mountPicker({ instanceId: "grok", model: "grok-4.7", effort: "high", mode: "pinned" }, [grok]);
    await act(async () => triggerBtn().click());
    const score = () => quickCard()?.querySelector(".quick-model-row .quick-model-score")?.textContent;
    const high = dialScore("grok-4.7", "high", "intelligence")?.score.toFixed(1);
    expect(score()).toBe(high);
    await click('[data-quick-effort="medium"]');
    expect(score()).toBe("27.9 at Low");
    const preview = quickCard()?.querySelector(".quick-head-stat");
    expect(preview?.textContent).toContain("27.9 at Low");
    expect(preview?.textContent).not.toContain(high);
    expect(preview?.getAttribute("title")).toContain("27.9 at Low");
    await click('[data-quick-effort="low"]');
    expect(score()).toBe(dialScore("grok-4.7", "low", "intelligence")?.score.toFixed(1));
  });

  it("previews the same encoded effort that clicking a model selects", async () => {
    const gemini = makeInstance("antigravity", "antigravityAgent", [
      { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
      { id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)" },
    ]);
    await mountPicker({ ...atHigh, effort: "low" }, [claude, gemini]);
    await act(async () => triggerBtn().click());
    await click('[data-quick-lab="antigravity"]');
    const row = '[data-quick-model^="gemini-4-neon"]';
    const score = () => quickCard()?.querySelector(row + " .quick-model-score")?.textContent;
    const low = dialScore("gemini-4-neon-low", undefined, "intelligence")?.score.toFixed(1);
    expect(score()).toBe(low);
    await act(async () => quickCard()?.querySelector<HTMLButtonElement>(row)?.focus());
    expect(quickCard()?.querySelector(".quick-head-stat")?.textContent).toContain(low);
    await click(row);
    expect(score()).toBe(low);
  });

  it("fits Jennova as a sixth lab, says on hover what it is built on and shows its score at every effort, free", async () => {
    const glimmer = makeInstance("glimmer", "glimmerAgent", [{ id: "glimmer-1.5", label: "Jennova 0.1", builtOn: "Muse Glimmer 1.5" }], ["low", "medium", "high", "xhigh"]);
    const three = [["grok", "grokAgent", "grok-4.7"], ["antigravity", "antigravityAgent", "gemini-4-neon-high"], ["muse", "museAgent", "muse-ember-1.1"]]
      .map(([id, kind, model]) => makeInstance(id!, kind!, [{ id: model!, label: model! }]));
    await mountPicker(atHigh, [glimmer, claude, codex, ...three]);
    await act(async () => triggerBtn().click());
    expect([...quickCard()!.querySelectorAll("[data-quick-lab]")].map((lab) => lab.getAttribute("data-quick-lab"))).toEqual(["claude", "codex", "grok", "antigravity", "muse", "glimmer"]);
    expect(quickCard()!.querySelector(".quick-labs")!.hasAttribute("data-tight")).toBe(true);
    expect(quickCard()!.querySelector("[data-quick-score-head]")).not.toBeNull();
    expect(quickCard()!.querySelector('[data-quick-lab="glimmer"]')!.textContent).toBe("Jennova");
    await click('[data-quick-lab="glimmer"]');
    const row = quickCard()!.querySelector<HTMLElement>('[data-quick-model="glimmer-1.5"]')!;
    expect([row.title, row.querySelector(".quick-model-name")!.innerHTML]).toEqual(["Built on Muse Glimmer 1.5, scored at full size", "Jennova 0.1"]);
    await click('[data-quick-model="glimmer-1.5"]');
    const levels = [...quickCard()!.querySelectorAll("[data-quick-effort]")].map((level) => level.getAttribute("data-quick-effort"));
    expect(levels).toEqual(["low", "medium", "high", "xhigh"]);
    for (const level of levels) {
      await click(`[data-quick-effort="${level}"]`);
      const parts = [".quick-model-score", ".quick-model-tier"].map((part) => quickCard()!.querySelector(`[data-quick-model="glimmer-1.5"] ${part}`)!.textContent);
      expect(parts, level!).toEqual([level === "xhigh" ? "31.0" : "31.0 at Extra High", "Free"]);
      expect(quickCard()!.textContent).not.toContain("2.77");
    }
    expect([...quickCard()!.querySelectorAll("*")].filter((el) => !el.children.length && el.textContent?.trim() === "-")).toEqual([]);
  });

  it.each([[360, 4, false], [360, 5, true], [360, 6, true], [412, 5, false], [1440, 6, false], [1440, 7, true], [1440, 8, true]])("at %i px keeps %i names beside their icons only while they fit", async (width, count, icons) => {
    const kinds = ["codex", "grokAgent", "antigravityAgent", "museAgent", "glimmerAgent", "claudeAgent", "codex"];
    setTestViewport(width, 780);
    try {
      await mountPicker(atHigh, [claude, ...kinds.slice(0, count - 1).map((kind, i) => makeInstance(`lab-${i}`, kind, [{ id: `model-${i}`, label: `Model ${i}` }]))]);
      await act(async () => triggerBtn().click());
      const labs = [...quickCard()!.querySelectorAll<HTMLElement>("[data-quick-lab]")];
      expect(quickCard()!.querySelector(".quick-labs")!.hasAttribute("data-icons")).toBe(icons);
      expect(labs.map((lab) => lab.textContent)).not.toContain("");
      await act(async () => labs[2]!.click());
      expect(labs.map((lab) => lab.style.getPropertyValue("--lab-past"))).toEqual(labs.map((_, at) => at > 2 ? "1" : "0"));
    } finally {
      setTestViewport(1024, 768);
    }
  });

  it("keeps the card inside 390 px at 150 percent", async () => {
    setTestViewport(260, 563);
    try {
      await mountPicker(atHigh, [claude, codex]);
      await act(async () => triggerBtn().click());
      const { width, right } = document.querySelector<HTMLElement>("[data-quick-model-picker]")!.style;
      expect(parseFloat(width) + parseFloat(right)).toBeLessThanOrEqual(260);
    } finally {
      setTestViewport(1024, 768);
    }
  });

  it("keeps six names whole by moving a lock out of their line", async () => {
    const labs = [["grok", "grokAgent"], ["antigravity", "antigravityAgent"], ["muse", "museAgent"], ["glimmer", "glimmerAgent"]]
      .map(([id, kind]) => ({ ...makeInstance(id!, kind!, [{ id: id!, label: id! }]), snapshot: { state: "unavailable" as const } }));
    await mountPicker(atHigh, [claude, codex, ...labs]);
    await act(async () => triggerBtn().click());
    const style = document.createElement("style");
    style.textContent = readFileSync(join(here, "QuickModelPicker.css"), "utf8");
    document.body.append(style);
    const locks = [...quickCard()!.querySelectorAll("[data-quick-lab] .lucide-lock")];
    expect(locks.map((lock) => getComputedStyle(lock).position)).toEqual(["absolute", "absolute", "absolute", "absolute"]);
  });

  it("names the score column and its source on hover and on a long press", async () => {
    await mountPicker(atHigh, [claude, codex]);
    await act(async () => triggerBtn().click());
    const head = quickCard()!.querySelector<HTMLElement>("[data-quick-score-head]")!;
    expect(head.textContent).toBe("Intelligence");
    expect(head.title).toBe("Artificial Analysis Intelligence Index v5.1.1");
    expect(head.matches("button, [tabindex]")).toBe(true);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await act(async () => { head.dispatchEvent(new window.PointerEvent("pointerdown", { pointerType: "touch", bubbles: true })); });
    await act(async () => { vi.advanceTimersByTime(300); });
    expect(quickCard()!.querySelector("[data-quick-score-tip]")).toBeNull();
    await act(async () => { vi.advanceTimersByTime(150); });
    expect(quickCard()!.querySelector("[data-quick-score-tip]")?.textContent).toBe("Artificial Analysis Intelligence Index v5.1.1");
    await act(async () => { vi.advanceTimersByTime(2400); });
    expect(quickCard()!.querySelector("[data-quick-score-tip]")).toBeNull();
    vi.useRealTimers();
  });

  it("lays the score header on the rows' own columns so it ends where the scores end", async () => {
    await mountPicker(atHigh, [claude, codex]);
    await act(async () => triggerBtn().click());
    const head = quickCard()!.querySelector(".quick-models-head")!;
    const row = quickCard()!.querySelector(".quick-model-row")!;
    const cells = (el: Element) => [...el.children].filter((child) => child.getAttribute("role") !== "tooltip");
    const metaCells = (el: Element) => [...el.querySelector(".quick-model-meta")!.children].map((child) => child.classList[0]);
    expect(cells(head)).toHaveLength(cells(row).length);
    expect(cells(head).slice(1).map((child) => child.className)).toEqual(cells(row).slice(1).map((child) => child.className));
    expect(metaCells(head)).toEqual(metaCells(row));
    expect(head.querySelector(".quick-model-meta > .quick-model-score")?.hasAttribute("data-quick-score-head")).toBe(true);
    const sheet = readFileSync(join(here, "QuickModelPicker.css"), "utf8");
    const shared = sheet.match(/^\.quick-models-head, \.quick-model-row \{([^}]*)\}/m)?.[1] ?? "";
    for (const prop of ["display: grid", "grid-template-columns", "gap", "padding", "border"]) expect(shared).toContain(prop);
    for (const rule of sheet.matchAll(/^(\.quick-models-head|\.quick-model-row) \{([^}]*)\}/gm)) {
      expect(rule[2]).not.toMatch(/\b(display|grid-template-columns|gap|padding|border):/);
    }
  });

  it.each([
    ["claude", ["low", "medium", "high", "xhigh", "max"]],
    ["muse", ["minimal", "low", "medium", "high", "xhigh", "max"]],
    ["grok", ["low", "medium", "high"]],
  ] as const)("steps effort heat up at every %s level to full at the top", async (id, levels) => {
    const engine = makeInstance(id, `${id}Agent`, [{ id: `${id}-1`, label: id }], [...levels]);
    await mountPicker({ instanceId: id, model: `${id}-1`, effort: levels[0], mode: "pinned" }, [engine]);
    await act(async () => triggerBtn().click());
    expect([...quickCard()!.querySelectorAll("[data-quick-effort]")].map((el) => el.getAttribute("data-quick-effort"))).toEqual(levels);
    const heats: number[] = [];
    for (const level of levels) {
      await click(`[data-quick-effort="${level}"]`);
      heats.push(Number(quickCard()!.style.getPropertyValue("--effort-heat")));
      expect(quickCard()!.querySelector(".quick-card-neon")).not.toBeNull();
      expect(quickCard()!.querySelector(".quick-deck-aurora")).not.toBeNull();
    }
    heats.forEach((heat, i) => expect(heat).toBeGreaterThan(i ? heats[i - 1]! : 0));
    expect(heats.at(-1)).toBe(1);
    const sheet = readFileSync(join(here, "QuickModelPicker.css"), "utf8");
    for (const layer of ["quick-card", "quick-head-glow", "quick-card-neon", "quick-deck-aurora", "quick-effort-deck", "quick-effort-track", "quick-thumb-body"]) {
      expect(sheet).toMatch(new RegExp(`\\.${layer} \\{[^}]*var\\(--effort-heat`));
    }
    for (const box of ["quick-card", "quick-effort-deck"]) {
      expect(sheet, `.${box}: its glow layers overflow it; clip keeps a focus or click from scrolling it`).toMatch(new RegExp(`\\.${box} \\{[^}]*overflow: clip`));
    }
    expect(sheet, "Extra High must not jump: drive the layer from --effort-heat instead of a data-flow=\"xhigh\" rule").not.toMatch(/data-flow="xhigh"/);
  });

  it.each(["dial", "list", "chart", "quick"] as const)("glows only on the closed %s header at Max", async (view) => {
    vi.spyOn(window.Animation.prototype, "cancel").mockImplementation(() => {});
    await mountPicker({ instanceId: "codex", model: "gpt-6.3-astra", effort: "xhigh" }, [codex], view);
    expect(triggerBtn().classList.contains("quick-header-max")).toBe(false);
    await act(async () => triggerBtn().click());
    if (view === "quick") {
      await click('[data-quick-effort="max"]');
      await act(async () => triggerBtn().click());
    } else {
      for (const key of ["ArrowRight", "Enter"]) {
        await act(async () => {
          fullDialog()!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
        });
      }
    }
    expect(triggerBtn().getAttribute("aria-expanded")).toBe("false");
    expect(triggerBtn().querySelector("[data-model-effort]")?.textContent).toContain("Max");
    expect(triggerBtn().classList.contains("quick-header-max")).toBe(true);
    expect(triggerBtn().style.getPropertyValue("--quick-accent")).toBe(modelFamilyAccent("codex"));
    expect(triggerBtn().querySelector("[data-quick-flourish]")).not.toBeNull();

    await act(async () => triggerBtn().click());
    expect(triggerBtn().classList.contains("quick-header-max")).toBe(false);
    expect(triggerBtn().querySelector("[data-quick-flourish]")).toBeNull();
  });
});

describe("Quick on a phone", () => {
  const touch = (target: Element, type: string, x: number, y: number, timeStamp: number) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperties(event, {
      touches: { value: type === "touchend" ? [] : [{ clientX: x, clientY: y }] },
      timeStamp: { value: timeStamp },
    });
    target.dispatchEvent(event);
  };
  // a finger moved through the points, lifting where it stopped unless it holds on
  const drag = (target: Element, points: [number, number][], ms = 16, hold = false) => act(async () => {
    points.forEach(([x, y], index) => touch(target, index ? "touchmove" : "touchstart", x, y, index * ms));
    if (!hold) touch(target, "touchend", 0, 0, points.length * ms);
  });
  const open = async (phone: boolean) => {
    mockMedia({ phone });
    await mountPicker(atHigh, [claude, codex]);
    await act(async () => triggerBtn().click());
    Object.defineProperty(quickCard()!, "offsetHeight", { configurable: true, value: 400 });
    return quickCard()!.querySelector(".quick-head")!;
  };

  it("rides the finger up and springs back from a short slow drag", async () => {
    const head = await open(true);
    await drag(head, [[100, 500], [100, 485], [100, 470]], 100, true);
    expect(quickCard()!.style.translate).toBe("0 -30px");
    await act(async () => touch(head, "touchend", 0, 0, 300));
    expect(quickCard()!.style.translate).toBe("0 0");
    expect(quickCard()!.hasAttribute("data-closing")).toBe(false);
  });

  it("closes on a swipe up", async () => {
    const head = await open(true);
    await drag(head, [[100, 500], [100, 490], [100, 420], [100, 340]]);
    await vi.waitFor(() => expect(quickCard()?.hasAttribute("data-closing") ?? true).toBe(true));
    expect(triggerBtn().getAttribute("aria-expanded")).toBe("false");
  });

  it("leaves a sideways drag on the effort steps to the steps", async () => {
    const head = await open(true);
    const deck = quickCard()!.querySelector("[data-quick-effort-deck]")!;
    await drag(deck, [[100, 500], [140, 498], [220, 496]]);
    expect(quickCard()!.style.translate).toBe("");
    expect(quickCard()!.hasAttribute("data-closing")).toBe(false);
    expect(head.isConnected).toBe(true);
  });

  it("stays put on a desktop drag", async () => {
    const head = await open(false);
    await drag(head, [[100, 500], [100, 490], [100, 420], [100, 340]]);
    expect(quickCard()!.style.translate).toBe("");
    expect(quickCard()!.hasAttribute("data-closing")).toBe(false);
  });
});

describe("Quick on a landscape phone", () => {
  // A coarse pointer wider than the phone cutoff, where the dial does not fit.
  const landscape = () => vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
    matches: query.split(", ").some((part) => part.split(" and ").every((rule) => {
      const width = rule.match(/^\(max-width: ([\d.]+)px\)$/);
      return width ? 844 <= Number(width[1]) : rule === "(pointer: coarse)";
    })),
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
  const open = async (stored: string | null) => {
    vi.restoreAllMocks();
    landscape();
    if (stored === null) localStorage.removeItem("omb-model-picker-view");
    else localStorage.setItem("omb-model-picker-view", stored);
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root.render(createElement(StatefulPicker, { initial: atHigh, instances: [claude, codex] })));
    await act(async () => triggerBtn().click());
  };
  const drawn = () => quickCard() ? "quick" : document.querySelector(".model-dial") ? "dial" : document.querySelector(".model-chart") ? "chart" : fullDialog() ? "list" : null;

  it.each([null, "", "unknown", "quick"])("opens Quick for a stored %j and offers it in the style strip", async (stored) => {
    await open(stored);
    expect(drawn()).toBe("quick");
    expect(localStorage.getItem("omb-model-picker-view")).toBe(stored);
    await altKey(quickCard()!, "KeyT");
    expect([...document.querySelectorAll("[data-picker-style]")].map((tile) => tile.getAttribute("data-picker-style"))).toEqual(["list", "quick"]);
  });

  it.each(["dial", "chart", "machine", "list"])("opens a stored %s on the list", async (stored) => {
    await open(stored);
    expect(drawn()).toBe("list");
    expect(localStorage.getItem("omb-model-picker-view")).toBe(stored);
  });
});

describe("Quick from What's New", () => {
  it("opens Quick for that open and keeps the saved style for the next one", async () => {
    await mountPicker(atHigh, [claude, codex], "dial");
    await act(async () => window.dispatchEvent(new CustomEvent("orbit:open-model-picker", { detail: { view: "quick" } })));
    expect(quickCard()).not.toBeNull();
    expect(fullDialog()).toBeNull();
    expect(localStorage.getItem("omb-model-picker-view")).toBe("dial");

    await click('[data-quick-lab="codex"]');
    await click('[data-quick-model="gpt-6.3-astra"]');
    expect(triggerBtn().querySelector("[data-model-label]")?.textContent).toContain("GPT-6.3 Astra");

    await altKey(quickCard()!, "KeyM");
    await act(async () => triggerBtn().click());
    expect(fullDialog()).not.toBeNull();
    expect(quickCard()).toBeNull();
    expect(localStorage.getItem("omb-model-picker-view")).toBe("dial");
  });

  it("opens the saved style from a plain What's New open", async () => {
    await mountPicker(atHigh, [claude, codex], "dial");
    await act(async () => window.dispatchEvent(new Event("orbit:open-model-picker")));
    expect(fullDialog()).not.toBeNull();
    expect(quickCard()).toBeNull();
  });
});
