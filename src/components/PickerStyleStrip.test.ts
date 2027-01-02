import "./ProfileFields.test-dom.ts";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { savePickerLook } from "@/lib/picker-look";
import { PRESENCE_EXIT_MS } from "@/lib/use-presence";
import type { Bot, InstanceInfo } from "@/state/store";
import { ModelPickerControl } from "./ModelPicker";
import { TileRow } from "./PickerStyleStrip";

const L5 = ["low", "medium", "high", "xhigh", "max"] as const;
const dispatch = vi.fn();
let root: Root;

function engine(instanceId: string, driverKind: string, ids: string[], local: string[] = []): InstanceInfo {
  return {
    instanceId, driverKind, displayName: instanceId,
    snapshot: { state: "available", authenticated: true },
    models: { default: ids[0]!, options: [...ids.map((id) => ({ id, label: id })), ...local.map((id) => ({ id, label: id, custom: true }))] },
    capabilities: { effortLevels: [...L5] },
  };
}

function media() {
  vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
    matches: query.includes("reduce") ? false : query.split(", ").some((part) => !part.startsWith("(max-width")),
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
}

async function mount(view = "dial", dial = true) {
  localStorage.setItem("omb-model-picker-view", view);
  const instances = [
    engine("claude", "claudeAgent", ["claude-opus-5-6", "claude-sonnet-5-6"], ["local-llama"]),
    engine("codex", "codex", ["gpt-6.1-sol", "gpt-6-luna"]),
  ];
  const bot: Bot = { id: "bot-1", threadId: "thread-1", name: "Style", title: "", description: "", color: "green", notifications: false, unread: false, messages: [], modelSelection: { instanceId: "claude", model: "claude-opus-5-6", effort: "high", mode: "pinned" } };
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root.render(createElement(I18nProvider, null, createElement(ModelPickerControl, {
      bot,
      store: { state: { instances, selectedId: "bot-1" }, dispatch, refreshInstances: async () => undefined },
      defaultOpen: true,
      dial,
    })));
  });
}

async function press(key: string, init: KeyboardEventInit = {}, target: Element | null = document.activeElement) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  await act(async () => { (target ?? document.body).dispatchEvent(event); });
  return event;
}

const altKey = (code: "KeyS" | "KeyT", shiftKey = false, target?: Element | null) => press(code === "KeyS" ? "s" : "t", { code, altKey: true, shiftKey }, target);
const altT = (target?: Element | null) => altKey("KeyT", false, target);
const wait = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
const strip = () => document.querySelector("[data-picker-style-strip]");
const shown = () => document.querySelector("[data-picker-style-button]")?.getAttribute("data-picker-view");
const picker = () => document.querySelector("[data-model-picker-content]");
const looks = () => [...document.querySelectorAll("[data-picker-look]")].map((tile) => `${tile.textContent}${tile.getAttribute("aria-checked") === "true" ? "*" : ""}`);
const tap = (selector: string) => act(async () => { document.querySelector<HTMLElement>(selector)!.click(); });
const backdrop = () => document.querySelector(".model-cross-backdrop")!;

async function closesWithFade() {
  expect(strip()?.hasAttribute("data-closing")).toBe(true);
  expect(strip()?.classList.contains("animate-pop-in")).toBe(true);
  await wait(PRESENCE_EXIT_MS + 40);
  expect(strip()).toBeNull();
  expect(picker()).not.toBeNull();
}

beforeEach(() => {
  vi.stubGlobal("localStorage", window.localStorage);
  localStorage.clear();
  localStorage.setItem("omb-model-picker-view", "dial");
  // A saved dark skin, so Auto reads the same on a light or a dark PC.
  localStorage.setItem("omb-skin", "precision");
  media();
});

afterEach(async () => {
  await act(async () => root?.unmount());
  savePickerLook("theme");
  document.body.replaceChildren();
  dispatch.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Picker style strip", () => {
  it.each(["dial", "list", "chart", "quick"])("Back closes only Style over %s", async (view) => {
    await mount(view);
    const layers = new Map<string, () => void>();
    const layer = ({ detail: { key, close } }: WindowEventMap["orbit:back-layer"]) => {
      if (close) layers.set(key, close);
      else layers.delete(key);
    };
    window.addEventListener("orbit:back-layer", layer);
    try {
      await tap("[data-picker-style-button]");
      expect(layers.size).toBe(1);
      await act(async () => [...layers.values()][0]!());
      expect(strip()?.hasAttribute("data-closing")).toBe(true);
      expect(picker()?.hasAttribute("data-closing")).toBe(false);
    } finally {
      window.removeEventListener("orbit:back-layer", layer);
    }
  });

  it("opens with Alt+T and closes with Alt+T, Esc, an outside click or its button, fading like a popover", async () => {
    await mount();
    for (const close of [() => altT(), () => press("Escape"), () => act(async () => { backdrop().dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); }), () => tap("[data-picker-style-button]")]) {
      expect((await altT()).defaultPrevented).toBe(true);
      expect(strip()?.classList.contains("animate-pop-in")).toBe(true);
      expect(strip()?.hasAttribute("data-closing")).toBe(false);
      await close();
      await closesWithFade();
    }
    await press("Escape");
    expect(picker()).toBeNull();
  });

  it.each(["dial", "list", "chart", "quick"])("%s hides in place under the open strip, all but its frame and Style button", async (view) => {
    await mount(view);
    for (let i = 0; i < 50 && !document.querySelector(".model-dial, .model-chart, .model-cross-stage, [data-quick-model]"); i++) await wait(5);
    const content = picker()!;
    const live = () => [...content.querySelectorAll("*")]
      .filter((el) => (el.matches("button, input, [tabindex]") || (el.children.length === 0 && el.textContent!.trim())) && !el.closest("[inert], [data-picker-style-strip], [data-picker-style-button], .sr-only"));
    expect(live().length).toBeGreaterThan(3);
    await altT();
    expect(live()).toEqual([]);
    // Dimmed and blurred in view, never blanked: in Chart and Dial a hidden picker left an empty screen behind the strip.
    expect(content.querySelector(".invisible")).toBeNull();
    expect([...content.querySelectorAll("[inert]")].every((el) => el.classList.contains("picker-under-strip"))).toBe(true);
    expect(document.querySelector("[data-picker-style-button]")?.closest("[inert]")).toBeNull();
    await press("Escape");
    await wait(PRESENCE_EXIT_MS + 40);
    expect(live().length).toBeGreaterThan(3);
    expect(content.querySelector("[inert], .invisible, .picker-under-strip")).toBeNull();
  });

  it.each(["list", "quick"])("%s comes back as it was when the strip closes without a pick", async (view) => {
    await mount(view);
    const cell = () => document.querySelector<HTMLElement>(view === "list" ? '[data-model-cell][aria-pressed="true"]' : "[data-quick-model][aria-checked='true']")!;
    const state = () => [...document.querySelectorAll("[aria-pressed='true'], [aria-checked='true']")].filter((el) => !el.closest("[data-picker-style-strip]")).map((el) => el.textContent).join("|");
    const before = state();
    for (const close of [() => altT(), () => press("Escape"), () => act(async () => { (view === "list" ? backdrop() : document.body).dispatchEvent(new MouseEvent(view === "list" ? "mousedown" : "pointerdown", { bubbles: true })); }), () => tap("[data-picker-style-button]")]) {
      cell().focus();
      const focused = document.activeElement;
      expect(focused).toBe(cell());
      await altT();
      expect(strip()).not.toBeNull();
      await close();
      await wait(PRESENCE_EXIT_MS + 40);
      expect([strip(), picker()?.querySelector("[inert]") ?? null, document.activeElement === focused, state()]).toEqual([null, null, true, before]);
    }
  });

  it.each(["dial", "list", "chart"])("%s keeps its model while the strip is open, whatever key lands behind it", async (view) => {
    for (const keysWhileOpen of [true, false]) {
      await mount(view);
      for (let i = 0; i < 50 && !document.querySelector(".model-dial, .model-chart, .model-cross-stage"); i++) await wait(5);
      await altT();
      expect(strip()).not.toBeNull();
      if (keysWhileOpen) {
        // Shift+Tab out of the strip lands on the Style button; the dialog itself can hold focus too.
        await press("Tab", { shiftKey: true });
        for (const target of [document.querySelector("[data-picker-style-button]"), picker()]) {
          for (const key of ["ArrowDown", "ArrowRight", "Tab", " ", "s", "3", "Enter"]) await press(key, {}, target);
          await press("Tab", { shiftKey: true }, target);
        }
        expect(dispatch.mock.calls.map(([action]) => `${action.selection.model}/${action.selection.effort}`)).toEqual([]);
        expect([strip()?.hasAttribute("data-closing"), picker() !== null]).toEqual([false, true]);
      }
      await press("Escape");
      await wait(PRESENCE_EXIT_MS + 40);
      expect(strip()).toBeNull();
      // Picker keys work again once the strip is closed.
      if (!keysWhileOpen) await press("ArrowDown", {}, picker());
      await press("Enter", {}, picker());
      const selection = dispatch.mock.calls.at(-1)?.[0]?.selection;
      expect(selection?.model === "claude-opus-5-6" && selection?.effort === "high").toBe(keysWhileOpen);
      await act(async () => root.unmount());
      document.body.replaceChildren();
      dispatch.mockReset();
    }
  });

  it.each(["dial", "list", "chart"])("%s keeps Tab and Shift+Tab inside the open strip, whichever look is on", async (view) => {
    for (const look of ["theme", "light", "atelier", "sage", "astra-dark"] as const) {
      savePickerLook(look);
      await mount(view);
      for (let i = 0; i < 50 && !document.querySelector(".model-dial, .model-chart, .model-cross-stage"); i++) await wait(5);
      await altT();
      // More looks is the last stop and the Style button the first; the inert view and unchecked tiles are no stops at all.
      const first = document.querySelector("[data-picker-style-button]");
      const stop = document.querySelector<HTMLElement>('[data-picker-look][tabindex="0"]')!;
      expect(stop.dataset.pickerLook).toBe(look === "atelier" || look === "sage" ? "theme" : look);
      const last = document.querySelector('[data-picker-more="look"]')!;
      stop.focus();
      expect([(await press("Tab")).defaultPrevented, document.activeElement === last]).toEqual([true, true]);
      expect([(await press("Tab")).defaultPrevented, document.activeElement === first]).toEqual([true, true]);
      expect([(await press("Tab", { shiftKey: true })).defaultPrevented, document.activeElement === last]).toEqual([true, true]);
      await press("Escape");
      expect([strip()?.hasAttribute("data-closing"), picker() !== null]).toEqual([true, true]);
      await act(async () => root.unmount());
      document.body.replaceChildren();
    }
  });

  it.each(["dial", "list", "chart"])("%s keeps Tab and Shift+Tab inside the open strip after arrows leave its stops", async (view) => {
    for (const shiftKey of [false, true]) {
      await mount(view);
      for (let i = 0; i < 50 && !document.querySelector(".model-dial, .model-chart, .model-cross-stage"); i++) await wait(5);
      await altT();
      // Auto is on: Down lands on its tile, Left wraps to Astra Dark, a tile at tabindex -1 the trap has no stop for.
      await press("ArrowDown");
      await press("ArrowLeft");
      expect(document.activeElement?.getAttribute("data-picker-look")).toBe("astra-dark");
      expect((await press("Tab", { shiftKey })).defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(document.querySelector(shiftKey ? '[data-picker-look="theme"]' : '[data-picker-more="look"]'));
      await act(async () => root.unmount());
      document.body.replaceChildren();
    }
  });

  it.each(["dial", "list", "chart"])("%s leaves Tab between its stops to the browser with the strip closed", async (view) => {
    await mount(view);
    for (let i = 0; i < 50 && !document.querySelector(".model-dial, .model-chart, .model-cross-stage"); i++) await wait(5);
    const stops = [...picker()!.querySelectorAll<HTMLElement>('button:not(:disabled), input, [tabindex="0"]')];
    expect(stops.length).toBeGreaterThan(2);
    const middle = stops.find((el, i) => i > 0 && i < stops.length - 1 && el.tabIndex >= 0)!;
    for (const shiftKey of [false, true]) {
      middle.focus();
      expect([(await press("Tab", { shiftKey })).defaultPrevented, document.activeElement === middle]).toEqual([false, true]);
    }
    stops.at(-1)!.focus();
    expect([(await press("Tab")).defaultPrevented, document.activeElement === stops[0]]).toEqual([true, true]);
    expect([(await press("Tab", { shiftKey: true })).defaultPrevented, document.activeElement === stops.at(-1)]).toEqual([true, true]);
  });

  it("opens the strip with Alt+T from the local-model search box", async () => {
    await mount("list");
    await tap('button[aria-expanded="false"]:not([data-picker-style-button])');
    const search = document.querySelector<HTMLInputElement>(".model-cross-custom input")!;
    expect(search).not.toBeNull();
    expect((await altT(search)).defaultPrevented).toBe(true);
    expect(strip()).not.toBeNull();
  });

  it("ignores Alt+S and Alt+Shift+S in the picker", async () => {
    await mount();
    for (const shift of [false, true]) expect((await altKey("KeyS", shift)).defaultPrevented).toBe(false);
    expect([shown(), strip(), localStorage.getItem("omb-model-picker-view")]).toEqual(["dial", null, "dial"]);
    await altT();
    await altKey("KeyS");
    expect(strip()?.hasAttribute("data-closing")).toBe(false);
  });

  it.each([["dial", ".dial-keys"], ["list", ".model-cross-footer"], ["chart", ".chart-keys"]])("%s key row names Alt+T Style and no rotation", async (view, row) => {
    await mount(view);
    for (let i = 0; i < 50 && !document.querySelector(row); i++) await wait(5);
    const text = document.querySelector(row)!.textContent!.replace(/[\s+]/g, "");
    expect(text).toContain("AltTStyle");
    expect(text).not.toMatch(/AltS|Shift|Next/);
  });

  it.each([
    ["astra", "light"],
    ["precision", "dark"],
    ["atelier", "atelier"],
    ["astra-dark", "astra-dark"],
  ])("shows the resolved %s look in the Auto preview", async (skin, look) => {
    localStorage.setItem("omb-skin", skin);
    await mount();
    await altT();
    const preview = document.querySelector('[data-picker-style="dial"] .pss-mini')!;
    expect(preview.getAttribute("data-look")).toBe(look);
    const half = document.querySelector(`[data-picker-look="theme"] .pss-mini[data-look="${look}"]`);
    expect(half?.getAttribute("data-skin")).toBe(preview.getAttribute("data-skin"));
  });

  it("puts Auto first and on, and keeps a picked look until Auto is picked again", async () => {
    await mount();
    await altT();
    expect(looks()).toEqual(["Auto*", "Dark", "Light", "Astra Dark"]);
    expect(backdrop().hasAttribute("data-light")).toBe(false);
    await tap('[data-picker-look="light"]');
    await altT();
    expect(looks()).toEqual(["Auto", "Dark", "Light*", "Astra Dark"]);
    expect([backdrop().hasAttribute("data-light"), localStorage.getItem("omb-model-picker-look")]).toEqual([true, "light"]);
    await act(async () => root.unmount());
    await mount();
    expect(backdrop().hasAttribute("data-light")).toBe(true);
    await altT();
    await tap('[data-picker-look="theme"]');
    await altT();
    expect(looks()).toEqual(["Auto*", "Dark", "Light", "Astra Dark"]);
    expect([backdrop().hasAttribute("data-light"), localStorage.getItem("omb-model-picker-look")]).toEqual([false, null]);
  });

  it.each([["style", '[data-picker-style="list"]'], ["look", '[data-picker-look="light"]']])("closes after a %s tile pick, with the pick applied and focus back on the picker", async (_kind, tile) => {
    await mount();
    await altT();
    await tap(tile);
    expect([shown(), localStorage.getItem("omb-model-picker-view"), localStorage.getItem("omb-model-picker-look")].join()).toBe(tile.includes("list") ? "list,list," : "dial,dial,light");
    if (tile.includes("list")) await closesWithFade();
    expect(strip()).toBeNull();
    expect(document.activeElement?.closest("[data-model-picker-content]")).not.toBeNull();
    expect(picker()!.querySelector("[inert]")).toBeNull();
  });

  it.each(["dial", "quick", "list", "chart"])("shows saved Atelier and Sage under More looks without displacing Astra Dark in %s", async (view) => {
    await mount(view);
    for (const name of ["Sage", "Atelier"]) {
      await altT();
      const more = document.querySelector<HTMLButtonElement>('[data-picker-more="look"]')!;
      expect(more.getAttribute("aria-expanded")).toBe("false");
      await act(async () => more.click());
      expect(more.getAttribute("aria-expanded")).toBe("true");
      expect(looks().slice(4).map((label) => label.replace("*", ""))).toEqual(["Atelier", "Sage"]);
      const id = name.toLowerCase();
      await tap(`[data-picker-look="${id}"]`);
      expect(localStorage.getItem("omb-model-picker-look")).toBe(id);
      expect(document.querySelector(`[data-look="${id}"][data-skin="atelier"]`)).not.toBeNull();
      await altT();
      expect(looks()).toEqual(["Auto", "Dark", "Light", "Astra Dark"]);
      const disclosure = document.querySelector<HTMLButtonElement>('[data-picker-more="look"]')!;
      expect(disclosure.textContent).toContain(name);
      expect(disclosure.textContent).toContain("2");
      await press("ArrowDown");
      expect(document.activeElement?.getAttribute("data-picker-look")).toBe("theme");
      await act(async () => disclosure.click());
      expect(looks().filter((label) => label.endsWith("*"))).toEqual([`${name}*`]);
      await act(async () => disclosure.click());
      expect(localStorage.getItem("omb-model-picker-look")).toBe(id);
      await tap('[data-picker-look="theme"]');
    }
  });

  it.each(["dial", "quick", "list", "chart"])("applies Astra Dark directly from the first row in %s", async (view) => {
    localStorage.setItem("omb-skin", "astra");
    await mount(view);
    await altT();
    expect(looks()).toEqual(["Auto*", "Dark", "Light", "Astra Dark"]);
    await tap('[data-picker-look="astra-dark"]');
    const picker = document.querySelector(view === "quick" ? "[data-quick-model-picker]" : ".model-cross-backdrop")!;
    expect(picker.getAttribute("data-look")).toBe("astra-dark");
    expect(picker.getAttribute("data-skin")).toBe("astra-dark");
    expect(picker.hasAttribute("data-light")).toBe(false);
    expect(localStorage.getItem("omb-skin")).toBe("astra");
    await altT();
    expect(looks()).toEqual(["Auto", "Dark", "Light", "Astra Dark*"]);
    await tap('[data-picker-look="theme"]');
    expect(picker.getAttribute("data-look")).toBe("light");
  });

  it("leaves Enter and Space native on a focused tile, and its click closes the strip", async () => {
    await mount();
    await altT();
    await tap('[data-picker-more="look"]');
    const tile = document.querySelector<HTMLElement>('[data-picker-look="atelier"]')!;
    tile.focus();
    // jsdom does not turn Enter or Space into a click; a browser does, so the strip must not swallow them.
    for (const key of ["Enter", " "]) expect((await press(key, {}, tile)).defaultPrevented).toBe(false);
    await act(async () => tile.click());
    expect(localStorage.getItem("omb-model-picker-look")).toBe("atelier");
    expect(strip()).toBeNull();
  });

  it.each(["dial", "quick"])("%s takes a look pick at once, never fading the strip out in the new look", async (view) => {
    savePickerLook("dark");
    await mount(view);
    await altT();
    expect(picker()!.closest("[data-light]")).toBeNull();
    await tap('[data-picker-look="light"]');
    expect([strip(), picker()!.closest("[data-light]") !== null]).toEqual([null, true]);
    await altT();
    await tap('[data-picker-look="light"]');
    await closesWithFade();
  });

  it("quick picks nothing with the tap that closes the strip over its card", async () => {
    await mount("quick");
    const tapAt = (selector: string) => act(async () => {
      picker()!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      document.querySelector(selector)!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    });
    const saves = () => dispatch.mock.calls.filter(([action]) => action.type === "setModel").map(([action]) => action.selection.effort);
    await altT();
    await tapAt('[data-quick-effort="low"]');
    expect([strip() !== null && !strip()!.hasAttribute("data-closing"), saves()]).toEqual([false, []]);
    await tapAt('[data-quick-effort="medium"]');
    expect(saves()).toEqual(["medium"]);
  });

  it("quick keys move nothing under the open strip", async () => {
    await mount("quick");
    await altT();
    const button = document.querySelector("[data-picker-style-button]")!;
    for (const key of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]) await press(key, {}, button);
    expect(dispatch.mock.calls.filter(([action]) => action.type === "setModel")).toEqual([]);
    await press("Escape", {}, button);
    await press("ArrowRight", {}, picker());
    expect(dispatch.mock.calls.filter(([action]) => action.type === "setModel")).toHaveLength(1);
  });

  it("offers no Machine style, and a saved Machine opens on the dial", async () => {
    await mount("machine");
    expect([shown(), document.querySelector(".model-dial") !== null, document.querySelector(".model-machine")]).toEqual(["dial", true, null]);
    await altT();
    expect([...document.querySelectorAll("[data-picker-style]")].map((tile) => tile.getAttribute("data-picker-style"))).toEqual(["dial", "list", "chart", "quick"]);
  });

  it("opens a saved Machine on the list where the dial does not fit", async () => {
    await mount("machine", false);
    expect((await altT()).defaultPrevented).toBe(true);
    expect([document.querySelector(".model-machine"), document.querySelector("[data-picker-style-button]")]).toEqual([null, null]);
    expect([...document.querySelectorAll("[data-picker-style]")].map((tile) => tile.getAttribute("data-picker-style"))).toEqual(["list"]);
    await altT();
    await closesWithFade();
  });

  it("keeps a picked style up front when folding extra styles", async () => {
    const kind = "style";
    const tiles = Array.from({ length: 8 }, (_, i) => ({ id: `t${i + 1}`, label: `T${i + 1}`, mini: null }));
    const onPick = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root.render(createElement(TileRow, { kind, title: kind, more: "More", tiles, selected: "t7", onPick }));
    });
    const names = () => [...host.querySelectorAll(`[data-picker-${kind}]`)].map((tile) => tile.textContent);
    expect(names()).toEqual(["T1", "T2", "T3", "T7"]);
    expect(host.querySelector(".pss-count")?.textContent).toBe("4");
    await tap(`[data-picker-more="${kind}"]`);
    expect(names()).toEqual(["T1", "T2", "T3", "T7", "T4", "T5", "T6", "T8"]);
    expect(onPick).not.toHaveBeenCalled();
  });
});
