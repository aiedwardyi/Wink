import "./ProfileFields.test-dom.ts";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { modelDialEnabled } from "@/lib/feature-flags";
import { I18nProvider, persistPreference } from "@/lib/i18n";
import { modelFamilyAccent } from "@/lib/model-chip";
import { savePickerLook } from "@/lib/picker-look";
import * as phoneSwipe from "@/lib/phone-swipe";
import { applySkin } from "@/lib/skins";
import { PRESENCE_EXIT_MS } from "@/lib/use-presence";
import { resetFirstInstalls } from "@/lib/first-install";
import { StoreProvider, type Bot, type InstanceInfo } from "@/state/store";
import { ModelPickerControl } from "./ModelPicker";

const L5 = ["low", "medium", "high", "xhigh", "max"] as const;
const dispatch = vi.fn();
const animate = vi.fn((_keyframes: Keyframe[], _options?: number | KeyframeAnimationOptions) => ({ cancel: vi.fn() } as unknown as Animation));
const originalAnimate = Element.prototype.animate;
let root: Root;

function engine(instanceId: string, driverKind: string, ids: string[], signedIn = true): InstanceInfo {
  return {
    instanceId, driverKind, displayName: instanceId,
    snapshot: { state: "available", authenticated: signedIn },
    models: { default: ids[0]!, options: ids.map((id) => ({ id, label: id })) },
    capabilities: { effortLevels: [...L5] },
  };
}

function media({ wide = true, reduced = false, phone = false } = {}) {
  vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
    matches: query.includes("reduce") ? reduced : query.split(", ").some((part) => part.startsWith("(max-width") ? phone : wide),
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
}

function mouse(width: number, height = 900) {
  const screen = { width, height, changes: new Set<(event: Event) => void>() };
  vi.spyOn(window, "innerWidth", "get").mockImplementation(() => screen.width);
  vi.spyOn(window, "innerHeight", "get").mockImplementation(() => screen.height);
  const fits = (query: string) => query.split(", ").some((part) => part.split(" and ").every((term) => {
    const [, name, value] = /\(([\w-]+): ([\w./]+)\)/.exec(term)!;
    if (name === "max-aspect-ratio") return screen.width * Number(value.split("/")[1]) <= screen.height * Number(value.split("/")[0]);
    return name === "pointer" ? value === "fine" : name === "max-width" ? screen.width <= parseFloat(value) : name === "min-width" ? screen.width >= parseFloat(value) : false;
  }));
  vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
    get matches() { return fits(query); },
    media: query,
    onchange: null,
    addEventListener: (_: string, change: (event: Event) => void) => void screen.changes.add(change),
    removeEventListener: (_: string, change: (event: Event) => void) => void screen.changes.delete(change),
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
  return (next: number) => act(async () => {
    screen.width = next;
    screen.changes.forEach((change) => change(new Event("change")));
    window.dispatchEvent(new Event("resize"));
  });
}

function control({ grokSignedIn = true, dial = true, model = "claude-opus-5-6", open = true, grokLogin = {}, claudeSnapshot, engines }: {
  grokSignedIn?: boolean; dial?: boolean; model?: string; open?: boolean;
  grokLogin?: Partial<InstanceInfo>; claudeSnapshot?: InstanceInfo["snapshot"]; engines?: InstanceInfo[];
} = {}) {
  const instances = engines ?? [
    engine("claude", "claudeAgent", ["claude-opus-5-6", "claude-sonnet-5-6"]),
    engine("codex", "codex", ["gpt-6.2-sol", "gpt-6-luna"]),
    { ...engine("grok", "grokAgent", ["grok-4.7"], grokSignedIn), ...grokLogin },
  ];
  if (claudeSnapshot) instances[0]!.snapshot = claudeSnapshot;
  const bot: Bot = { id: "bot-1", threadId: "thread-1", name: "Dial", title: "", description: "", color: "green", notifications: false, unread: false, messages: [], modelSelection: { instanceId: "claude", model, effort: "high", mode: "pinned" } };
  return createElement(ModelPickerControl, {
    bot,
    store: { state: { instances, selectedId: "bot-1" }, dispatch, refreshInstances: async () => undefined },
    defaultOpen: open,
    dial,
  });
}

async function render(...controls: ReturnType<typeof control>[]) {
  await act(async () => {
    root.render(createElement(I18nProvider, null, ...controls));
  });
}

async function mount(options: Parameters<typeof control>[0] = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await render(control(options));
}

async function key(key: string) {
  await act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
}

const wait = (ms: number) => act(async () => vi.isFakeTimers() ? vi.advanceTimersByTimeAsync(ms) : new Promise((resolve) => setTimeout(resolve, ms)));

async function settle() {
  for (let i = 0; i < 60; i++) await wait(20);
}

async function pointer(type: string, x: number, y: number, pointerType = "touch", button = 0) {
  await act(async () => {
    document.querySelector(".dial-stage")!.dispatchEvent(new window.PointerEvent(type, { pointerId: 1, pointerType, isPrimary: true, button, clientX: x, clientY: y, bubbles: true, cancelable: true }));
  });
}

async function drag(dx: number, dy: number, moves = 4, ms = 30, pointerType = "touch") {
  await pointer("pointerdown", 200, 400, pointerType);
  for (let i = 1; i <= moves; i++) {
    await wait(ms);
    await pointer("pointermove", 200 + dx * i / moves, 400 + dy * i / moves, pointerType);
  }
  await pointer("pointerup", 200 + dx, 400 + dy, pointerType);
}

async function wheel(deltaY: number, deltaMode = 0) {
  await act(async () => {
    document.querySelector(".dial-stage")!.dispatchEvent(new window.WheelEvent("wheel", { deltaY, deltaMode, bubbles: true, cancelable: true }));
  });
}

const order = ["claude-opus-5-6", "claude-sonnet-5-6", "gpt-6.2-sol", "gpt-6-luna", "grok-4.7"];
const selected = () => document.querySelector('.dial-card[aria-pressed="true"]')?.getAttribute("data-model-cell");
const effort = () => document.querySelector(".dial-effort b")?.textContent;
const saved = () => dispatch.mock.calls.find(([action]) => action.type === "setModel")?.[0].selection;
const styleButton = () => document.querySelector<HTMLButtonElement>("[data-picker-style-button]")!;
const shownView = () => document.querySelector("[data-picker-style-button]")?.getAttribute("data-picker-view");
const viewButton = (view: string) => document.querySelector<HTMLButtonElement>(`[data-picker-style="${view}"]`)!;
async function openStrip() {
  if (!document.querySelector("[data-picker-style-strip]:not([data-closing])")) await act(async () => styleButton().click());
}
async function pickView(view: string) {
  await openStrip();
  await act(async () => viewButton(view).click());
}

function spoken(node: Node): string {
  if (node instanceof Element && node.getAttribute("aria-hidden") === "true") return "";
  return node.nodeType === Node.TEXT_NODE ? node.textContent ?? "" : Array.from(node.childNodes, spoken).join("");
}

beforeEach(() => {
  Element.prototype.animate = animate;
  vi.stubGlobal("localStorage", window.localStorage);
  localStorage.clear();
  localStorage.setItem("omb-model-picker-view", "dial");
});

afterEach(async () => {
  await act(async () => root?.unmount());
  resetFirstInstalls();
  delete window.ogb;
  savePickerLook("theme");
  document.body.replaceChildren();
  dispatch.mockReset();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Element.prototype.animate = originalAnimate;
  Reflect.deleteProperty(window.navigator, "vibrate");
});

describe("ModelDial", () => {
  it("follows Astra Dark with its own face until the user picks regular Dark", async () => {
    media();
    localStorage.setItem("omb-skin", "astra-dark");
    await mount();
    const dial = document.querySelector<HTMLElement>(".model-dial")!;
    expect(dial.closest("[data-look]")?.getAttribute("data-look")).toBe("astra-dark");
    expect(dial.hasAttribute("data-light")).toBe(false);
    expect(dial.dataset.clearFace).toBe("astra-dark");
    expect(dial.querySelector("[data-dial-wave]")).not.toBeNull();
    await act(async () => savePickerLook("dark"));
    expect(dial.dataset.clearFace).toBeUndefined();
    expect(dial.querySelector("[data-dial-wave]")).toBeNull();
    expect(dial.closest("[data-look]")?.getAttribute("data-look")).toBe("dark");
  });

  it("follows live theme changes and resumes on the current face after an override", async () => {
    media();
    await mount();
    const face = () => document.querySelector<HTMLElement>(".model-dial")!.dataset.clearFace;
    try {
      await act(async () => applySkin("astra-dark"));
      expect(face()).toBe("astra-dark");
      await act(async () => applySkin("astra"));
      expect(face()).toBe("silk");
      await act(async () => savePickerLook("sage"));
      await act(async () => applySkin("atelier"));
      expect(face()).toBe("sage");
      await act(async () => savePickerLook("theme"));
      expect(face()).toBe("atelier");
      await act(async () => applySkin("precision"));
      expect(face()).toBeUndefined();
    } finally {
      delete document.documentElement.dataset.skin;
    }
  });

  it("shows the middle Muse logo in Meta blue and keeps the dial around it in the family color", async () => {
    media();
    await mount({ engines: [engine("claude", "museAgent", ["muse-ember-1.1"])], model: "muse-ember-1.1" });
    const color = (part: string) => document.querySelector<HTMLElement>(`.model-dial ${part}[data-on]`)!.style.getPropertyValue("--c");
    expect(color(".dial-logo")).toBe("#0081fb");
    for (const part of [".dial-seg .lit", ".dial-card .dial-mark", ".dial-logo .dial-mark"]) {
      expect(document.querySelector<SVGElement>(part)!.style.color).toBe("#0081fb");
    }
    expect([".dial-chamber", ".dial-wedge", ".dial-frame"].map(color)).toEqual(Array(3).fill(modelFamilyAccent("museAgent")));
  });

  it("keeps the model family colors and black Claude eyes on the light dial faces", () => {
    expect(["claudeAgent", "codex", "grokAgent", "antigravityAgent", "museAgent"].map(modelFamilyAccent))
      .toEqual(["#ed6549", "#3594ff", "#8b929c", "#aa7bfa", "#43ce8b"]);
    const sheet = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "ModelDial.css"), "utf8");
    const face = sheet.split("@scope (.model-dial[data-clear-face]) {")[1]?.split("\n}")[0];
    expect(face).toContain(".dial-mark { --claude-eye: #000; }");
  });

  it.each([
    ["precision-arcade-light", true],
    ["precision-arcade", false],
    ["atelier", false],
    ["astra", true],
    ["notebook", true],
    ["wink-day", true],
    ["snow", true],
  ] as const)("uses the Light dial whenever Auto resolves to Light on %s", async (skin, auto) => {
    media();
    localStorage.setItem("omb-skin", skin);
    await mount();
    const dial = document.querySelector<HTMLElement>(".model-dial")!;
    expect(dial.dataset.clearFace).toBe(auto ? "silk" : skin === "atelier" ? "atelier" : undefined);
    expect(dial.hasAttribute("data-light")).toBe(auto);
    expect(!!dial.querySelector("[data-dial-wave]")).toBe(auto);
    await act(async () => savePickerLook("light"));
    expect(dial.hasAttribute("data-light")).toBe(true);
    const colors = [...dial.querySelectorAll<HTMLElement>(".dial-chamber, .dial-wedge, .dial-logo, .dial-frame")].map((el) => el.style.getPropertyValue("--c"));
    expect(new Set(colors)).toEqual(new Set(["claudeAgent", "codex", "grokAgent"].map(modelFamilyAccent)));
    for (const look of ["atelier", "sage", "dark"] as const) {
      await act(async () => savePickerLook(look));
      expect(dial.hasAttribute("data-light")).toBe(false);
      expect(dial.dataset.clearFace).toBe(look === "dark" ? undefined : look);
    }
  });

  it.each([
    ["light", "claude-opus-5-6", "claudeAgent", 0],
    ["light", "gpt-6.2-sol", "codex", 2],
    ["astra-dark", "claude-opus-5-6", "claudeAgent", 0],
    ["astra-dark", "gpt-6.2-sol", "codex", 2],
  ] as const)("keeps the family accent through Max in the %s dial for %s", async (look, model, driverKind, steps) => {
    media();
    savePickerLook(look);
    await mount();
    for (let i = 0; i < steps; i++) await key("ArrowDown");
    expect(selected()).toBe(model);

    const dial = document.querySelector<HTMLElement>(".model-dial")!;
    const stage = dial.querySelector<HTMLElement>(".dial-stage")!;
    const colors = () => [
      stage.style.getPropertyValue("--accent"),
      ...[...stage.querySelectorAll<HTMLElement>(".dial-chamber[data-on], .dial-wedge[data-on], .dial-logo[data-on], .dial-frame[data-on]")]
        .map((el) => el.style.getPropertyValue("--c")),
    ];
    expect(effort()).toBe("high");
    expect(colors()).toEqual(Array(5).fill(modelFamilyAccent(driverKind)));
    await key("ArrowRight");
    await key("ArrowRight");
    expect(effort()).toBe("max");
    expect(stage.hasAttribute("data-max")).toBe(true);
    expect(dial.hasAttribute("data-light")).toBe(look === "light");
    expect(colors()).toEqual(Array(5).fill(modelFamilyAccent(driverKind)));
    await key("ArrowLeft");
    expect(effort()).toBe("Extra high");
    expect(stage.hasAttribute("data-max")).toBe(false);
    expect(colors()).toEqual(Array(5).fill(modelFamilyAccent(driverKind)));
  });

  it("labels the measured effort without implying every effort was scored", async () => {
    media();
    await mount();
    await key("ArrowUp");
    await key("ArrowLeft");
    expect(selected()).toBe("grok-4.7");
    expect(effort()).toBe("medium");
    const stats = () => [...document.querySelectorAll(".dial-stats .dial-odo .sr-only")].map((el) => el.textContent);
    expect(stats().slice(0, 2)).toEqual(["27.9", "21.8"]);
    const sources = () => [...document.querySelectorAll(".dial-stats .dial-src")].map((el) => el.textContent);
    expect(sources().slice(0, 2)).toEqual(["Intelligence Index v5.1.1 · at Low", "FrontierCode 2.0 · at Low"]);
    await key("ArrowLeft");
    expect(sources().slice(0, 2)).toEqual(["Intelligence Index v5.1.1 · low", "FrontierCode 2.0 · low"]);
  });

  it("steps models with up and down and wraps at the ends", async () => {
    media();
    await mount();
    expect(document.querySelector(".model-dial")).not.toBeNull();
    expect(selected()).toBe("claude-opus-5-6");
    await key("ArrowDown");
    expect(selected()).toBe("claude-sonnet-5-6");
    await key("ArrowUp");
    await key("ArrowUp");
    expect(selected()).toBe("grok-4.7");
  });

  it("clamps effort at both ends", async () => {
    media();
    await mount();
    expect(effort()).toBe("high");
    for (let i = 0; i < 4; i++) await key("ArrowRight");
    expect(effort()).toBe("max");
    expect(document.querySelector(".dial-stage")?.hasAttribute("data-max")).toBe(true);
    for (let i = 0; i < 8; i++) await key("ArrowLeft");
    expect(effort()).toBe("low");
  });

  it("steps effort heat up at every level to full at Max", async () => {
    media();
    await mount();
    for (let i = 0; i < 4; i++) await key("ArrowLeft");
    const heats: number[] = [];
    for (let i = 0; i < L5.length; i++) {
      if (i) await key("ArrowRight");
      heats.push(Number(document.querySelector<HTMLElement>(".dial-gauge[data-on]")!.style.getPropertyValue("--effort-heat")));
    }
    heats.forEach((heat, i) => expect(heat).toBeGreaterThan(i ? heats[i - 1]! : 0));
    expect(heats.at(-1)).toBe(1);
    const sheet = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "ModelDial.css"), "utf8");
    expect(sheet).toMatch(/\.dial-notch\[data-lit\] \.lit \{[^}]*var\(--effort-heat/);
  });

  it("squashes the logo on each effort step, not at the clamp", async () => {
    media();
    await mount();
    const q = () => document.querySelector<HTMLElement>(".dial-tile")!.dataset.q;
    const before = q();
    await key("ArrowRight");
    expect(q()).not.toBe(before);
    for (let i = 0; i < 4; i++) await key("ArrowRight");
    expect(effort()).toBe("max");
    const clamped = q();
    await key("ArrowRight");
    expect(q()).toBe(clamped);
  });

  it("saves the highlighted model when the plan stops offering the pin", async () => {
    media();
    const instance = engine("claude", "codex", ["gpt-6-luna"]);
    instance.pickerModels = instance.models;
    instance.pickerSnapshot = instance.snapshot;
    await mount({ engines: [instance], model: "gpt-6.2-sol" });
    const highlighted = selected();
    expect(highlighted).toBe("gpt-6-luna");
    await key("Enter");
    expect(saved().model).toBe(highlighted);
  });

  it("picks with Enter and closes with Esc", async () => {
    media();
    await mount();
    await key("ArrowDown");
    await key("Enter");
    expect(saved()).toEqual({ instanceId: "claude", model: "claude-sonnet-5-6", effort: "high", mode: "pinned" });
    await act(async () => root.unmount());
    dispatch.mockReset();
    await mount();
    await key("Escape");
    await act(async () => new Promise((resolve) => setTimeout(resolve, 400)));
    expect(document.querySelector("[data-model-picker-content]")).toBeNull();
    expect(saved()).toBeUndefined();
  });

  it.each([
    [true, '[aria-label="Previous model"]', "grok-4.7"],
    [true, '[aria-label="Next model"]', "claude-sonnet-5-6"],
    [true, '[data-dial-lab="codex"]', "gpt-6.2-sol"],
    [false, '[aria-label="Previous model"]', "grok-4.7"],
    [false, '[aria-label="Next model"]', "claude-sonnet-5-6"],
  ])("keeps native Enter activation on %s dial %s", async (dial, selector, model) => {
    media();
    await mount({ dial });
    const button = document.querySelector<HTMLButtonElement>(selector)!;
    button.focus();
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => (button.querySelector("svg") ?? button).dispatchEvent(event));
    expect(event.defaultPrevented).toBe(false);
    expect(saved()).toBeUndefined();
    await act(async () => button.click());
    expect(document.querySelector(`[data-model-cell="${model}"][aria-pressed="true"]`)).not.toBeNull();
    expect(saved()).toBeUndefined();
    expect(document.querySelector("[data-model-picker-content]")).not.toBeNull();
  });

  it("keeps native Enter activation on List View", async () => {
    media();
    await mount();
    await openStrip();
    const button = viewButton("list");
    button.focus();
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => button.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(false);
    expect(saved()).toBeUndefined();
    await act(async () => button.click());
    expect(document.querySelector(".model-cross-stage")).not.toBeNull();
    expect(saved()).toBeUndefined();
  });

  it.each([false, true])("commits on Enter after clicking the view toggle (back to dial %s)", async (backToDial) => {
    media();
    await mount();
    await openStrip();
    for (const view of backToDial ? ["list", "dial"] : ["list"]) {
      await openStrip();
      await act(async () => { viewButton(view).focus(); viewButton(view).click(); });
    }
    expect(localStorage.getItem("omb-model-picker-view")).toBe(backToDial ? "dial" : "list");
    await wait(400);
    expect(document.querySelector("[data-picker-style-strip]")).toBeNull();
    expect(document.querySelector("[data-model-picker-content]")).not.toBeNull();
    await key("Enter");
    expect(saved()).toEqual({ instanceId: "claude", model: "claude-opus-5-6", effort: "high", mode: "pinned" });
    await wait(200);
    expect(document.querySelector("[data-model-picker-content]")).toBeNull();
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click());
    expect(Boolean(document.querySelector(".model-dial"))).toBe(backToDial);
    expect(localStorage.getItem("omb-model-picker-view")).toBe(backToDial ? "dial" : "list");
  });

  it.each([
    ["claude-opus-5-6", ["61.2", "53.2", "2.20"]],
    ["unlisted-model", ["Unavailable", "Unavailable", "Unavailable"]],
  ])("exposes formatted stats without rolling digits for %s", async (model, values) => {
    media();
    await mount({ model });
    expect(Array.from(document.querySelectorAll(".dial-odo"), spoken)).toEqual(values);
  });

  it("turns a digit by whole lines, so larger text never shows parts of two", async () => {
    media();
    await mount();
    const sheet = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "ModelDial.css"), "utf8");
    const odometer = sheet.match(/^\.dial-odo.*/gm)!.join("\n");
    expect(odometer).toContain(`translateY(calc(var(--d, 0) * -100% / ${document.querySelector(".dial-odo .strip")!.children.length}))`);
    expect(odometer).not.toMatch(/(?<!line-)height:|line-height: [^;]*[a-z(]/);
  });

  it.each([
    ["en", "/Task"],
    ["ko", "/작업"],
  ] as const)("rolls the cost with effort in %s", async (locale, unit) => {
    persistPreference(locale);
    media();
    await mount();
    const cost = () => document.querySelector(".dial-cost");
    const shown = () => [spoken(cost()!.querySelector(".dial-odo")!), cost()!.querySelector(".unit")!.textContent];
    expect(shown()).toEqual(["2.20", unit]);
    expect(cost()!.parentElement!.querySelector(".dial-src")!.textContent).toContain("$");
    await key("ArrowLeft");
    expect(shown()).toEqual(["1.62", unit]);
    await key("ArrowLeft");
    await key("ArrowLeft");
    expect(shown()).toEqual(["1.44", unit]);
    for (let i = 0; i < 4; i++) await key("ArrowRight");
    expect(shown()).toEqual(["11.54", unit]);
  });

  it("keeps the price per 1M where an effort has no run cost", async () => {
    persistPreference("en");
    media();
    await mount({ model: "grok-4.7" });
    for (let i = 0; i < 4; i++) await key("ArrowLeft");
    await key("ArrowRight");
    expect(effort()).toBe("medium");
    expect(document.querySelector(".dial-cost .unit")!.textContent).toBe("/1M");
    expect(spoken(document.querySelector(".dial-cost .dial-odo")!)).not.toBe("0.00");
  });

  const jennova = { ...engine("glimmer", "glimmerAgent", ["glimmer-1.5"]), capabilities: { effortLevels: ["low", "medium", "high", "xhigh"] as const }, models: { default: "glimmer-1.5", options: [{ id: "glimmer-1.5", label: "Jennova 0.1", builtOn: "Muse Glimmer 1.5" }] } };

  it("shows Jennova's scores at every effort, free, with where it runs and what it is built on", async () => {
    media();
    await mount({ engines: [engine("claude", "claudeAgent", ["claude-opus-5-6"]), jennova] });
    const stats = document.querySelector(".dial-stats")!;
    const texts = (selector: string) => [...document.querySelectorAll(selector)].map((el) => el.textContent);
    expect(Boolean(stats.querySelector("[data-dial-local]"))).toBe(false);
    await key("ArrowDown");
    expect(selected()).toBe("glimmer-1.5");
    for (let i = 0; i < 4; i++) await key("ArrowLeft");
    for (const [level, at] of [["low", "at Extra High"], ["medium", "at Extra High"], ["high", "at Extra High"], ["Extra high", "Extra high"]]) {
      expect(effort()).toBe(level);
      expect([...stats.querySelectorAll(".dial-odo")].map(spoken)).toEqual(["31.0", "26.2"]);
      expect(texts(".dial-stats .word")).toEqual(["Free", "Your PC"]);
      expect(texts(".dial-stats .dial-src")).toEqual([`Intelligence Index v5.1.1 · ${at}`, `FrontierCode 2.0 · ${at}`, "Built on Muse Glimmer 1.5, scored at full size"]);
      await key("ArrowRight");
    }
    expect(texts('.dial-card[aria-pressed="true"] .dial-card-text > span')).toEqual(["Jennova 0.1"]);
    expect(texts('.dial-card[aria-pressed="true"] .dial-card-badge')).toEqual(["Free"]);
    expect(document.querySelector(".dial-footer")!.textContent).toContain("JENNOVA · 0.1 · ");
    expect(document.querySelector(".model-dial")!.textContent).not.toContain("2.77");
  });

  it("fills the three places of a phone's row and no fourth, for Jennova too", async () => {
    media({ phone: true });
    await mount({ engines: [engine("claude", "claudeAgent", ["claude-opus-5-6"]), jennova] });
    const places = () => [...document.querySelectorAll(".dial-stats > :is(.dial-stat, .dial-stat-text)")].filter((el) => !el.matches("[data-dial-free]")).map((el) => el.querySelector(".dial-label")!.textContent);
    expect(places()).toEqual(["Intelligence", "Coding", "Cost"]);
    await key("ArrowDown");
    expect(places()).toEqual(["Intelligence", "Coding", "Runs on"]);
    const sheet = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "ModelDial.css"), "utf8");
    expect(sheet).toContain("grid-template-columns: repeat(3, minmax(0, 1fr))");
    expect(sheet).toContain("@media (max-width: 839px) { .dial-stats [data-dial-free] { display: none; } }");
    expect(sheet).not.toContain(".dial-stage[data-phone] [data-dial-local] { grid-column");
  });

  it("shows no score, price or dash for an engine nobody has measured", async () => {
    media();
    await mount({ model: "new-model", engines: [engine("claude", "newAgent", ["new-model"])] });
    expect(document.querySelector(".dial-stats")!.hasAttribute("data-unrated")).toBe(true);
    expect(document.querySelector('.dial-card[aria-pressed="true"] .dial-card-badge')!.textContent).toBe("");
    const sheet = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "ModelDial.css"), "utf8");
    expect(sheet).toContain(".dial-stats[data-unrated] > :is(.dial-stat, .dial-stat-text):not([data-dial-local]) { display: none; }");
    expect(sheet).toContain(".dial-card-badge:empty { display: none; }");
  });

  it("jumps by typed name and lands with Enter", async () => {
    media();
    await mount();
    await key("s");
    await key("o");
    expect(selected()).toBe("claude-sonnet-5-6");
    await key("l");
    expect(selected()).toBe("gpt-6.2-sol");
    await key("Enter");
    expect(saved()).toEqual({ instanceId: "codex", model: "gpt-6.2-sol", effort: "high", mode: "pinned" });
  });

  it("shows a signed-out engine locked and never picks it", async () => {
    media();
    await mount({ grokSignedIn: false });
    expect(document.querySelector('[data-dial-lab="grok"]')?.hasAttribute("data-locked")).toBe(true);
    await key("ArrowUp");
    expect(selected()).toBe("grok-4.7");
    expect((document.querySelector("[data-pick]") as HTMLButtonElement).disabled).toBe(true);
    await key("Enter");
    expect(saved()).toBeUndefined();
  });

  it("explains the paid plan beside sign-in for a free account", async () => {
    media();
    const claude = engine("claude", "claudeAgent", ["claude-opus-4-6"]);
    claude.snapshot = { state: "available", authenticated: true, account: "free@example.test", reason: "inactive_subscription" };
    claude.install = { login: { args: ["auth", "login"] } };
    await mount({ model: "claude-opus-4-6", engines: [claude, engine("codex", "codex", ["gpt-5.4"])] });
    expect(document.querySelector("[data-dial-sign-in]")).toBeTruthy();
    expect(document.querySelector(".model-dial")!.textContent).toMatch(/paid/i);
  });

  it("offers sign-in in place of Pick for a signed-out engine", async () => {
    media();
    await mount({ grokSignedIn: false });
    await key("ArrowUp");
    expect(selected()).toBe("grok-4.7");
    const signIn = document.querySelector<HTMLButtonElement>(".dial-stats [data-sign-in]");
    expect(signIn?.textContent).toBe("Sign In");
    expect(signIn?.disabled).toBe(false);
    expect(document.querySelector("[data-dial-pick]")).toBeNull();
    await key("ArrowDown");
    expect(document.querySelector(".dial-stats [data-sign-in]")).toBeNull();
    expect((document.querySelector("[data-dial-pick]") as HTMLButtonElement).disabled).toBe(false);
  });

  it("offers setup in place of a disabled Pick for an engine that is not installed", async () => {
    media();
    await mount({ grokLogin: { snapshot: { state: "unavailable", cliMissing: true } } });
    await key("ArrowUp");
    expect(selected()).toBe("grok-4.7");
    expect(document.querySelector(".dial-stats [data-dial-setup]")?.textContent).toContain("grok is not ready");
    expect(document.querySelector("[data-dial-pick]")).toBeNull();
    await key("ArrowDown");
    expect(document.querySelector(".dial-stats [data-dial-setup]")).toBeNull();
  });

  it("keeps a disabled Pick, not Install, for an installed engine that did not answer", async () => {
    media();
    await mount({ grokLogin: { snapshot: { state: "unavailable", reason: "`grok` did not answer --version", cliMissing: false } } });
    await key("ArrowUp");
    expect(selected()).toBe("grok-4.7");
    expect(document.querySelector(".dial-stats [data-dial-setup]")).toBeNull();
    expect(document.querySelector(".dial-stats [data-sign-in]")).toBeNull();
    expect(document.querySelector<HTMLButtonElement>("[data-dial-pick]")?.disabled).toBe(true);
  });

  it("offers no Pick for the current model when its engine times out", async () => {
    media();
    await mount({ claudeSnapshot: { state: "unavailable", cliMissing: false } });
    expect(document.querySelector("[data-dial-pick], [data-pick]")).toBeNull();
    await key("Enter");
    expect(saved()).toBeUndefined();
  });

  it("updates the effort line when a rescan changes whether the current CLI is missing", async () => {
    media({ reduced: true });
    const slow = { state: "unavailable", cliMissing: false } as const;
    await mount({ claudeSnapshot: slow });
    const line = () => document.querySelector(".dial-bar-text")?.textContent;
    expect(line()).toContain("Unavailable");
    await render(control({ claudeSnapshot: { state: "unavailable", cliMissing: true } }));
    expect(line()).toContain("Not installed");
    await render(control({ claudeSnapshot: slow }));
    expect(line()).toContain("Unavailable");
  });

  it.each(["dial", "chart"])("draws Install and Copy in the %s as the buttons the list has, with the scores out of their way", async (view) => {
    media();
    localStorage.setItem("omb-model-picker-view", view);
    const sheet = document.head.appendChild(document.createElement("style"));
    const here = dirname(fileURLToPath(import.meta.url));
    sheet.textContent = readFileSync(join(here, view === "dial" ? "ModelDial.css" : "ModelChart.css"), "utf8");
    // happy-dom cannot match a path inside :not(), so the reset's exception is matched by itself.
    const spared = sheet.textContent.match(/:where\(button(?::not\((.+?)\))?\)/)![1] ?? "none";
    window.ogb = { platform: "win32", openInstallTerminal: vi.fn() } as never;
    try {
      const missing = { snapshot: { state: "unavailable", cliMissing: true }, install: { command: { win32: "install grok" } } } as Partial<InstanceInfo>;
      const engines = [engine("claude", "claudeAgent", ["claude-opus-5-6"]), { ...engine("grok", "grokAgent", ["grok-4.7"]), ...missing }];
      await mount({ engines });
      await key("ArrowUp");
      const setup = document.querySelector("[data-dial-setup], .chart-setup")!;
      const buttons = [...setup.querySelectorAll("button")];
      expect(buttons.map((button) => button.textContent)).toEqual(["Copy", "Open Install in Terminal"]);
      expect(buttons.map((button) => button.matches(spared))).toEqual([true, true]);
      expect(document.querySelector(".dial-seg, .chart-lab")!.matches(spared)).toBe(false);
      for (const stat of document.querySelectorAll(".dial-stats > :is(.dial-stat, .dial-stat-text)")) expect(getComputedStyle(stat).display).toBe("none");
    } finally {
      sheet.remove();
      delete window.ogb;
    }
  });

  it.each([
    ["on Windows", "win32", {}, false, ["grid"]],
    ["on Windows with nothing to install", "win32", null, false, ["grid"]],
    ["on a Mac", "darwin", {}, false, ["block"]],
    ["on a Mac with a guide link", "darwin", { docsUrl: "https://example.invalid" }, false, ["block"]],
    ["on a Mac with a Node line and a guide link", "darwin", { needsNode: true, docsUrl: "https://example.invalid" }, false, ["block"]],
    ["after a failed install on Windows", "win32", { docsUrl: "https://example.invalid" }, true, ["block", "grid"]],
    ["after a failed install on a Mac", "darwin", { needsNode: true }, true, ["block", "block"]],
  ] as const)("stands a setup part in the second column only beside a headline, %s", async (_, platform, install, fails, shown) => {
    vi.useFakeTimers();
    media();
    const installs: Record<string, unknown> = {};
    vi.stubGlobal("EventSource", class { onmessage = null; close = vi.fn(); });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => String(url).includes("install") ? Response.json({ installs }) : new Promise<Response>(() => {})));
    window.ogb = { platform, openEngineInstall: vi.fn(), openInstallTerminal: vi.fn() } as never;
    const sheet = document.createElement("style");
    sheet.textContent = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "ModelDial.css"), "utf8");
    document.body.append(sheet);
    const grok = { ...engine("grok", "grokAgent", ["grok-4.7"]), snapshot: { state: "unavailable", cliMissing: true }, install: install ? { command: { [platform]: "npm install grok" }, ...install } : undefined } as InstanceInfo;
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root.render(createElement(StoreProvider, null, createElement(I18nProvider, null, control({ engines: [engine("claude", "claudeAgent", ["claude-opus-5-6"]), grok] })))));
    await key("ArrowUp");
    const setup = document.querySelector<HTMLElement>("[data-dial-setup]")!;
    if (fails) {
      await act(async () => [...setup.querySelectorAll("button")].find((button) => button.textContent === "Install")!.click());
      installs.grokAgent = { status: "failed", reason: "space", lines: [] };
      await wait(5000);
      expect(setup.textContent).toContain("Try Again");
    }
    const cards = [...setup.querySelectorAll(".picker-setup")];
    expect(cards.map((card) => getComputedStyle(card).display)).toEqual(shown);
    expect(cards.map((card) => card.children[1] ? getComputedStyle(card.children[1]).gridArea : "").filter(Boolean)).toEqual(shown.filter((display) => display === "grid").map(() => "1 / 2 / -1"));
    expect(getComputedStyle(setup).flexBasis, "two cards share the full width").toBe(fails ? "100%" : "900px");
  });

  it("gives the setup card the phone grid's full second row, as sign-in has", () => {
    const sheet = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "ModelDial.css"), "utf8");
    expect(sheet).toMatch(/\.dial-stage\[data-phone\] :is\([^)]*\[data-dial-setup\][^)]*\) \{[^}]*grid-column: 1 \/ -1; grid-row: 2;/);
  });

  it.each([
    ["leaves the scores beside a sign-in nobody started", false, false, "flex"],
    ["puts a waiting sign-in in the scores' place on a PC, above the footer", false, true, "none"],
    ["puts a waiting sign-in in the scores' place on a phone", true, true, "none"],
  ])("%s", async (_, phone, started, scores) => {
    media({ phone });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ state: "pending", inputGeneration: 1 })));
    const sheet = document.createElement("style");
    sheet.textContent = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "ModelDial.css"), "utf8");
    document.body.append(sheet);
    await mount({ engines: [engine("claude", "claudeAgent", ["claude-opus-5-6"]), { ...engine("grok", "grokAgent", ["grok-4.7"], false), install: { login: { args: ["login"], deviceArgs: ["login", "--device"] } } }] });
    await key("ArrowDown");
    if (started) await act(async () => document.querySelector<HTMLButtonElement>("[data-dial-sign-in] button")!.click());
    expect(document.querySelectorAll("[data-dial-sign-in] input")).toHaveLength(started ? 1 : 0);
    expect(new Set([...document.querySelectorAll(".dial-stats > :is(.dial-stat, .dial-stat-text)")].map((stat) => getComputedStyle(stat).display))).toEqual(new Set([scores]));
    if (started && !phone) expect(getComputedStyle(document.querySelector(".dial-stats")!).bottom).toBe("70px");
  });

  it("leaves keys typed into the sign-in code field alone", async () => {
    media();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ state: "pending", inputGeneration: 1 })));
    await mount({ grokSignedIn: false, grokLogin: { loginState: "pending" } });
    await key("ArrowUp");
    const input = document.querySelector<HTMLInputElement>(".dial-stats input")!;
    const typed = new KeyboardEvent("keydown", { key: "c", bubbles: true, cancelable: true });
    const entered = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => {
      input.focus();
      input.dispatchEvent(typed);
      input.dispatchEvent(entered);
    });
    expect([typed.defaultPrevented, entered.defaultPrevented]).toEqual([false, false]);
    expect(selected()).toBe("grok-4.7");
  });

  it("switches between dial, list and chart from the Style strip", async () => {
    media();
    await mount();
    expect(shownView()).toBe("dial");
    await openStrip();
    expect([...document.querySelectorAll("[data-picker-style]")].map((button) => button.textContent)).toEqual(["Dial", "List", "Chart", "Quick"]);
    expect(document.querySelector("[data-picker-style-strip]")?.getAttribute("aria-label")).toBe("Style");
    await act(async () => viewButton("list").click());
    expect(document.querySelector(".model-dial")).toBeNull();
    expect(document.querySelector(".model-cross-stage")).not.toBeNull();
    expect([shownView(), localStorage.getItem("omb-model-picker-view")]).toEqual(["list", "list"]);
    await pickView("chart");
    expect(document.querySelector(".model-chart")).not.toBeNull();
    expect([shownView(), localStorage.getItem("omb-model-picker-view")]).toEqual(["chart", "chart"]);
    await pickView("dial");
    expect(document.querySelector(".model-dial")).not.toBeNull();
    expect([shownView(), localStorage.getItem("omb-model-picker-view")]).toEqual(["dial", "dial"]);
    expect(saved()).toBeUndefined();
  });

  it("remembers the view on reopen and a fresh mount", async () => {
    media();
    await mount();
    const reopen = async () => {
      await key("Escape");
      await wait(400);
      await act(async () => document.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click());
    };
    await pickView("list");
    expect(localStorage.getItem("omb-model-picker-view")).toBe("list");
    await reopen();
    expect(document.querySelector(".model-dial")).toBeNull();
    expect(shownView()).toBe("list");
    await act(async () => root.unmount());
    await mount();
    expect(document.querySelector(".model-cross-stage")).not.toBeNull();
    expect(shownView()).toBe("list");
    await pickView("dial");
    await reopen();
    expect(document.querySelector(".model-dial")).not.toBeNull();
    await act(async () => root.unmount());
    await mount();
    expect(document.querySelector(".model-dial")).not.toBeNull();
    expect(localStorage.getItem("omb-model-picker-view")).toBe("dial");
  });

  it("keeps the list picker below the desktop cutoff", async () => {
    media({ wide: false });
    await mount();
    expect(document.querySelector(".model-dial")).toBeNull();
    expect(document.querySelector(".model-dial-view")).toBeNull();
    expect(document.querySelector(".model-cross-stage")).not.toBeNull();
  });

  it("shows the rest look at once under reduced motion", async () => {
    media({ reduced: true });
    await mount();
    await key("ArrowDown");
    expect(document.querySelector(".dial-plane")?.hasAttribute("data-open")).toBe(true);
    media();
    await key("ArrowDown");
    expect(document.querySelector(".dial-plane")?.hasAttribute("data-open")).toBe(false);
  });

  describe("in a mouse window", () => {
    const vertical = () => document.querySelector(".dial-stage")?.hasAttribute("data-phone");
    const stage = () => document.querySelector<HTMLElement>(".dial-stage")!.style;
    const floor = () => parseFloat(stage().getPropertyValue("--floor")) * Number(stage().zoom);

    it("keeps the wide dial when wide or short", async () => {
      for (const [width, height] of [[1440, 900], [1024, 600]]) {
        mouse(width, height);
        await mount();
        expect(vertical()).toBe(false);
        await act(async () => root.unmount());
        vi.restoreAllMocks();
      }
    });

    it("takes the vertical dial when narrow", async () => {
      for (const [width, height] of [[800, 900], [700, 900], [480, 900], [600, 300]]) {
        mouse(width, height);
        await mount();
        expect(vertical()).toBe(true);
        expect(shownView()).toBe("dial");
        await act(async () => root.unmount());
        vi.restoreAllMocks();
      }
    });

    it("keeps the wide dial in a desktop window down to 801px", async () => {
      for (const [width, height] of [[1000, 900], [937, 904], [801, 900], [801, 600]]) {
        mouse(width, height);
        await mount();
        expect(vertical()).toBe(false);
        await act(async () => root.unmount());
        vi.restoreAllMocks();
      }
    });

    it("floors desktop text at 12px as the window shrinks", async () => {
      for (const [width, height, zoom] of [[2560, 1080, 1.2], [1440, 900, 1], [937, 904, 12 / 13.5], [801, 600, 12 / 13.5]]) {
        mouse(width, height);
        await mount();
        expect(Number(stage().zoom)).toBeCloseTo(zoom);
        expect(floor()).toBeCloseTo(12);
        await act(async () => root.unmount());
        vi.restoreAllMocks();
      }
    });

    it("scales the wide dial to fit a short window", async () => {
      for (const height of [480, 448]) {
        mouse(1024, height);
        await mount();
        const px = (name: string) => parseFloat(stage().getPropertyValue(name));
        const [cy, fs, stats] = [px("--cy"), px("--fs"), px("--stats")];
        expect(px("--ph") * Number(stage().zoom)).toBeLessThanOrEqual(height);
        expect(cy + 240 * fs).toBeLessThanOrEqual(stats);
        expect(cy + 32).toBeLessThanOrEqual(stats - 72);
        await act(async () => root.unmount());
        vi.restoreAllMocks();
      }
    });

    it("caps the vertical dial's width and floors its text", async () => {
      mouse(800, 900);
      await mount();
      expect(vertical()).toBe(true);
      expect(parseFloat(stage().getPropertyValue("--pw"))).toBeLessThanOrEqual(480);
      expect(floor()).toBeCloseTo(12);
    });

    it("runs the scene to the window's edges past the capped vertical stage", async () => {
      mouse(800, 900);
      await mount();
      expect(parseFloat(stage().getPropertyValue("--pw")) * Number(stage().zoom)).toBeLessThan(800);
      const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "ModelDial.css"), "utf8");
      expect(css).toMatch(/\.dial-stage\[data-phone\] \{[^}]*overflow: visible; clip-path: inset\(0 -100vw\)/);
      expect(css).toMatch(/\.dial-stage\[data-phone\] \.dial-scene \{[^}]*left: -100vw; right: -100vw/);
    });

    it("turns models with a mouse drag when narrow", async () => {
      Element.prototype.setPointerCapture = () => undefined;
      mouse(700);
      await mount();
      await drag(0, -60, 4, 60, "mouse");
      await settle();
      expect(selected()).toBe("claude-sonnet-5-6");
    });

    it("ignores a right-button drag", async () => {
      mouse(1440);
      await mount();
      await pointer("pointerdown", 200, 400, "mouse", 2);
      await pointer("pointermove", 200, 300, "mouse");
      await pointer("pointerup", 200, 300, "mouse");
      await settle();
      expect(selected()).toBe("claude-opus-5-6");
    });

    it("swaps layouts on resize and keeps the pick and the view", async () => {
      const resize = mouse(1440);
      await mount();
      await key("ArrowDown");
      await key("ArrowLeft");
      await resize(700);
      expect(vertical()).toBe(true);
      expect([selected(), effort()]).toEqual(["claude-sonnet-5-6", "medium"]);
      await resize(1440);
      expect(vertical()).toBe(false);
      expect([selected(), effort()]).toEqual(["claude-sonnet-5-6", "medium"]);
      await pickView("list");
      await resize(700);
      expect(document.querySelector(".model-dial")).toBeNull();
      expect(shownView()).toBe("list");
    });
  });

  describe("on a phone", () => {
    beforeEach(() => {
      Element.prototype.setPointerCapture = () => undefined;
      vi.spyOn(window, "innerWidth", "get").mockReturnValue(390);
      vi.spyOn(window, "innerHeight", "get").mockReturnValue(844);
    });

    it.each([
      ["short", 24, 4, 15, 0],
      ["ordinary", 60, 4, 30, 1],
      ["fast", 120, 4, 10, 1],
    ])("bounds %s swipes in both directions", async (_name, distance, moves, ms, steps) => {
      vi.useFakeTimers({ toFake: ["performance", "requestAnimationFrame", "cancelAnimationFrame"] });
      media({ phone: true });
      const tick = vi.spyOn(phoneSwipe, "hapticTick");
      await mount();
      const landed = [];
      for (const dir of [-1, 1]) {
        tick.mockClear();
        await drag(0, dir * distance, moves, ms);
        await settle();
        landed.push(tick.mock.calls.length);
        expect(selected()).toBe(dir < 0 ? order[steps % order.length] : order[0]);
        await settle();
        expect(tick).toHaveBeenCalledTimes(steps);
      }
      expect(landed).toEqual([steps, steps]);
      expect(selected()).toBe("claude-opus-5-6");
    });

    it.each([
      ["right", "ArrowRight", 1, "Extra high"],
      ["left", "ArrowLeft", -1, "medium"],
    ])("swipes effort %s the way %s turns it", async (_side, arrow, dir, landed) => {
      vi.useFakeTimers({ toFake: ["performance", "requestAnimationFrame", "cancelAnimationFrame"] });
      media({ phone: true });
      await mount();
      await drag(dir * 160, 0, 4, 30);
      expect(effort()).toBe(landed);
      await drag(-dir * 160, 0, 4, 30);
      expect(effort()).toBe("high");
      await key(arrow);
      expect(effort()).toBe(landed);
      expect(selected()).toBe("claude-opus-5-6");
    });

    it.each([-1, 1])("ignores incidental motion with direction %s", async (dir) => {
      vi.useFakeTimers({ toFake: ["performance", "requestAnimationFrame", "cancelAnimationFrame"] });
      media({ phone: true });
      await mount();
      await drag(dir * 8, dir * 6, 4, 10);
      await drag(dir * 39, dir * 8, 4, 10);
      await settle();
      expect(effort()).toBe("high");
      expect(selected()).toBe("claude-opus-5-6");
    });

    it.each([-1, 1])("locks the vertical axis and cancels without coasting with direction %s", async (dir) => {
      vi.useFakeTimers({ toFake: ["performance", "requestAnimationFrame", "cancelAnimationFrame"] });
      media({ phone: true });
      await mount();
      await pointer("pointerdown", 200, 400);
      for (let i = 1; i <= 4; i++) {
        await wait(10);
        await pointer("pointermove", 200 + (i === 1 ? 0 : 60), 400 + dir * 30 * i);
      }
      await pointer("pointercancel", 260, 400 + dir * 120);
      await settle();
      expect(selected()).toBe(dir < 0 ? "claude-sonnet-5-6" : "grok-4.7");
      expect(effort()).toBe("high");
      await settle();
      expect(selected()).toBe(dir < 0 ? "claude-sonnet-5-6" : "grok-4.7");
    });

    it.each([-1, 1])("keeps one effort notch through a reversal with direction %s", async (dir) => {
      vi.useFakeTimers({ toFake: ["performance", "requestAnimationFrame", "cancelAnimationFrame"] });
      media({ phone: true });
      await mount();
      await pointer("pointerdown", 200, 400);
      await pointer("pointermove", 200 + dir * 80, 400);
      await pointer("pointermove", 200 - dir * 160, 400);
      await pointer("pointerup", 200 - dir * 160, 400);
      expect(effort()).toBe(dir > 0 ? "Extra high" : "medium");
      expect(selected()).toBe("claude-opus-5-6");
    });

    it("fills the screen with no text floor", async () => {
      media({ phone: true });
      await mount();
      const style = document.querySelector<HTMLElement>(".dial-stage")!.style;
      expect([style.zoom, style.getPropertyValue("--pw"), style.getPropertyValue("--ph"), style.getPropertyValue("--floor")]).toEqual(["1", "390px", "844px", ""]);
    });

    it("turns one model per drag step", async () => {
      media({ phone: true });
      await mount();
      expect(document.querySelector(".dial-stage")?.hasAttribute("data-phone")).toBe(true);
      await drag(0, -60, 4, 60);
      await settle();
      expect(selected()).toBe("claude-sonnet-5-6");
      await drag(0, 60, 4, 60);
      await settle();
      expect(selected()).toBe("claude-opus-5-6");
    });

    it("lands one model after a quick flick, with no coast", async () => {
      vi.useFakeTimers({ toFake: ["performance", "requestAnimationFrame", "cancelAnimationFrame"] });
      media({ phone: true });
      await mount();
      await drag(0, -40, 4, 10);
      await wait(20);
      expect(selected()).toBe("claude-sonnet-5-6");
      await settle();
      expect(selected()).toBe("claude-sonnet-5-6");
      expect(document.querySelectorAll('.dial-card[aria-pressed="true"]')).toHaveLength(1);
    });

    it.each([-1, 1])("stays put when the finger rests before release with direction %s", async (dir) => {
      vi.useFakeTimers({ toFake: ["performance", "requestAnimationFrame", "cancelAnimationFrame"] });
      media({ phone: true });
      await mount();
      await pointer("pointerdown", 200, 400);
      for (let i = 1; i <= 4; i++) {
        await wait(10);
        await pointer("pointermove", 200, 400 + dir * 30 * i);
      }
      await wait(150);
      await pointer("pointerup", 200, 400 + dir * 120);
      await settle();
      expect(selected()).toBe(dir < 0 ? "claude-sonnet-5-6" : "grok-4.7");
    });

    it("moves effort one notch per horizontal swipe", async () => {
      media({ phone: true });
      await mount();
      await drag(200, 0);
      expect(effort()).toBe("Extra high");
      await drag(-200, 0);
      await drag(-200, 0);
      expect(effort()).toBe("medium");
      expect(selected()).toBe("claude-opus-5-6");
    });

    it("picks a tapped card and saves with the pick button", async () => {
      media({ phone: true });
      await mount();
      await act(async () => document.querySelector<HTMLButtonElement>('.dial-card[data-model-cell="claude-sonnet-5-6"]')!.click());
      expect(selected()).toBe("claude-sonnet-5-6");
      expect(saved()).toBeUndefined();
      await act(async () => document.querySelector<HTMLButtonElement>("[data-dial-pick]")!.click());
      expect(saved()).toEqual({ instanceId: "claude", model: "claude-sonnet-5-6", effort: "high", mode: "pinned" });
    });

    it("keeps a dial drag from the sidebar swipe", async () => {
      media({ phone: true });
      await mount();
      const swipe = vi.fn();
      document.addEventListener("touchstart", swipe);
      document.addEventListener("touchmove", swipe);
      const stage = document.querySelector(".dial-stage")!;
      await act(async () => {
        stage.dispatchEvent(new window.TouchEvent("touchstart", { bubbles: true }));
        stage.dispatchEvent(new window.TouchEvent("touchmove", { bubbles: true, cancelable: true }));
      });
      await drag(0, -60, 4, 60);
      await settle();
      expect(selected()).toBe("claude-sonnet-5-6");
      expect(swipe).not.toHaveBeenCalled();
      document.removeEventListener("touchstart", swipe);
      document.removeEventListener("touchmove", swipe);
    });

    it("cancels touch moves so a flick leaves no fling to eat the next tap", async () => {
      media({ phone: true });
      await mount();
      const move = new window.TouchEvent("touchmove", { bubbles: true, cancelable: true });
      document.querySelector("[data-dial-pick]")!.dispatchEvent(move);
      expect(move.defaultPrevented).toBe(true);
    });

    it("ticks once per model or effort step, never on open or a clamped step", async () => {
      const vibrate = vi.fn((_pattern: VibratePattern) => true);
      Object.defineProperty(window.navigator, "vibrate", { configurable: true, value: vibrate });
      media({ phone: true });
      await mount();
      await settle();
      expect(vibrate).not.toHaveBeenCalled();
      await act(async () => document.querySelector<HTMLButtonElement>('.dial-card[data-model-cell="claude-sonnet-5-6"]')!.click());
      expect(vibrate).toHaveBeenCalledTimes(1);
      await drag(0, 60, 4, 60);
      await settle();
      expect(selected()).toBe("claude-opus-5-6");
      expect(vibrate).toHaveBeenCalledTimes(2);
      await drag(200, 0);
      await drag(200, 0);
      expect(effort()).toBe("max");
      expect(vibrate.mock.calls.map(([pattern]) => pattern)).toEqual([10, 10, 10, [10, 40, 30]]);
      await drag(200, 0);
      expect(vibrate).toHaveBeenCalledTimes(4);
    });

    it("stays still under reduced motion and where vibrate is missing", async () => {
      const vibrate = vi.fn(() => true);
      Object.defineProperty(window.navigator, "vibrate", { configurable: true, value: vibrate });
      media({ phone: true, reduced: true });
      await mount();
      await drag(200, 0);
      expect(effort()).toBe("Extra high");
      expect(vibrate).not.toHaveBeenCalled();
      Reflect.deleteProperty(window.navigator, "vibrate");
      await act(async () => root.unmount());
      media({ phone: true });
      await mount();
      await drag(200, 0);
      expect(effort()).toBe("Extra high");
    });

    it.each([-1, 1])("snaps without coasting under reduced motion with direction %s", async (dir) => {
      vi.useFakeTimers({ toFake: ["performance", "requestAnimationFrame", "cancelAnimationFrame"] });
      media({ phone: true, reduced: true });
      await mount();
      await drag(0, dir * 120, 4, 10);
      await settle();
      expect(selected()).toBe(dir < 0 ? "claude-sonnet-5-6" : "grok-4.7");
    });
  });

  describe.each([
    { where: "on a phone", kind: "touch", setup: () => {
      media({ phone: true });
      vi.spyOn(window, "innerWidth", "get").mockReturnValue(390);
      vi.spyOn(window, "innerHeight", "get").mockReturnValue(844);
    } },
    { where: "with a mouse on the wide dial", kind: "mouse", setup: () => void mouse(1440) },
  ])("one model per swipe $where", ({ kind, setup }) => {
    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ["performance", "requestAnimationFrame", "cancelAnimationFrame"] });
      Element.prototype.setPointerCapture = () => undefined;
      setup();
      await mount();
    });

    const path = async (ys: number[], end = "pointerup") => {
      await pointer("pointerdown", 200, 400, kind);
      for (const y of ys) {
        await wait(16);
        await pointer("pointermove", 200, y, kind);
      }
      await pointer(end, 200, ys.at(-1)!, kind);
    };

    it.each([["slow", 60, 130], ["normal", 120, 30], ["fast", 400, 4]])("turns one model per %s swipe in both directions", async (_speed, distance, ms) => {
      for (const [dy, model] of [[-distance, "claude-sonnet-5-6"], [distance, "claude-opus-5-6"], [distance, "grok-4.7"]] as const) {
        await drag(0, dy, 4, ms, kind);
        await settle();
        expect(selected()).toBe(model);
      }
    });

    it("keeps motion under the threshold still, held or not", async () => {
      await drag(0, -39, 4, 10, kind);
      await drag(0, 39, 4, 10, kind);
      await drag(5, -39, 4, 200, kind);
      await settle();
      expect(selected()).toBe("claude-opus-5-6");
    });

    it("turns once for each swipe in a quick run", async () => {
      for (let i = 0; i < 3; i++) await drag(0, -120, 2, 4, kind);
      await settle();
      expect(selected()).toBe("gpt-6-luna");
      for (let i = 0; i < 2; i++) await drag(0, 120, 2, 4, kind);
      await settle();
      expect(selected()).toBe("claude-sonnet-5-6");
    });

    it("adds nothing for a reversal inside a swipe", async () => {
      await path([340, 400, 480, 360]);
      await settle();
      expect(selected()).toBe("claude-sonnet-5-6");
    });

    it("keeps the model a cancelled swipe already turned", async () => {
      await path([380, 340], "pointercancel");
      await settle();
      expect(selected()).toBe("claude-sonnet-5-6");
      await path([420, 430], "pointercancel");
      await settle();
      expect(selected()).toBe("claude-sonnet-5-6");
    });

    it("turns one more model per pitch only once held", async () => {
      await pointer("pointerdown", 200, 400, kind);
      await wait(700);
      for (const y of [390, 360, 330, 294, 260, 228]) {
        await pointer("pointermove", 200, y, kind);
        await wait(16);
      }
      await settle();
      expect(selected()).toBe("gpt-6-luna");
      for (const y of [250, 294]) {
        await pointer("pointermove", 200, y, kind);
        await wait(16);
      }
      await pointer("pointerup", 200, 294, kind);
      await settle();
      expect(selected()).toBe("gpt-6.2-sol");
    });

    it("stays one model when a fast swipe rests past the hold", async () => {
      await pointer("pointerdown", 200, 400, kind);
      await wait(4);
      await pointer("pointermove", 200, 250, kind);
      await wait(4);
      await pointer("pointermove", 200, 100, kind);
      await wait(700);
      await pointer("pointermove", 200, 102, kind);
      await pointer("pointermove", 200, 96, kind);
      await pointer("pointerup", 200, 96, kind);
      await settle();
      expect(selected()).toBe("claude-sonnet-5-6");
    });
  });

  describe.each([1440, 700])("wheel at %ipx", (width) => {
    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ["performance", "requestAnimationFrame", "cancelAnimationFrame"] });
      mouse(width);
      await mount();
    });

    const burst = async (deltas: number[], mode = 0) => {
      for (const delta of deltas) {
        await wheel(delta, mode);
        await wait(16);
      }
    };

    it.each([
      [0, [2, 6, 18, 42, 60, 34, 20, 11, 6, 3, 2, 1]],
      [1, [1, 3, 2, 1, 1]],
      [2, [1, 1]],
    ])("turns one model per burst and its momentum tail in delta mode %i", async (mode, deltas) => {
      for (const [dir, model] of [[1, "claude-sonnet-5-6"], [1, "gpt-6.2-sol"], [-1, "claude-sonnet-5-6"]] as const) {
        await burst(deltas.map((delta) => dir * delta), mode);
        expect(selected()).toBe(model);
        await wait(250);
      }
    });

    it("turns once per notch when the notches come apart", async () => {
      for (let i = 0; i < 3; i++) {
        await wheel(100);
        await wait(300);
      }
      expect(selected()).toBe("gpt-6-luna");
    });

    it("steps a rolled mouse wheel every 130 ms, not once per roll", async () => {
      for (let i = 0; i < 10; i++) {
        await wheel(100);
        await wait(60);
      }
      expect(selected()).toBe("grok-4.7");
    });

    it("steps a rolled line-mode wheel on the same gap", async () => {
      for (let i = 0; i < 10; i++) {
        await wheel(3, 1);
        await wait(60);
      }
      expect(selected()).toBe("grok-4.7");
    });

    it.each([[0, 100], [1, 3]])("repeats a mouse notch at 130 ms, not 129, in delta mode %i", async (mode, delta) => {
      await wheel(delta, mode);
      expect(selected()).toBe("claude-sonnet-5-6");
      await wait(129);
      await wheel(delta, mode);
      expect(selected()).toBe("claude-sonnet-5-6");
      await wait(1);
      await wheel(delta, mode);
      expect(selected()).toBe("gpt-6.2-sol");
    });

    it("keeps a trackpad flick starting on a big delta to one step", async () => {
      await burst([60, 34, 20, 11, 6, 3, 2, 1].map((delta) => delta * 1.5));
      expect(selected()).toBe("claude-sonnet-5-6");
    });

    it("turns back at once when a burst reverses", async () => {
      await burst([20, 40, 20]);
      expect(selected()).toBe("claude-sonnet-5-6");
      await burst([-20, -40, -20]);
      expect(selected()).toBe("claude-opus-5-6");
    });

    it("ignores a brush under 16px", async () => {
      await burst([5, 5, 5]);
      await wait(250);
      await burst([-4, -4]);
      expect(selected()).toBe("claude-opus-5-6");
    });

    it("keeps one step per wheel event in List View", async () => {
      await pickView("list");
      await act(async () => {
        for (let i = 0; i < 3; i++) document.querySelector(".model-cross-stage")!.dispatchEvent(new window.WheelEvent("wheel", { deltaY: 4, bubbles: true, cancelable: true }));
      });
      expect(document.querySelector('[data-model-cell][aria-pressed="true"]')?.getAttribute("data-model-cell")).toBe("gpt-6-luna");
    });
  });
});

describe("ModelDial confirm", () => {
  const saves = () => dispatch.mock.calls.filter(([action]) => action.type === "setModel");
  const fills = (button: Element) => animate.mock.calls.filter(([frames], k) => animate.mock.contexts[k] === button && frames[0]?.backgroundColor === "var(--accent)");
  const rings = () => animate.mock.calls.filter(([, options]) => typeof options === "object" && options.pseudoElement === "::after");
  const click = (selector: string) => act(async () => document.querySelector<HTMLButtonElement>(selector)!.click());

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // The dialog and dial schedule through the window timer.
    vi.spyOn(window, "setTimeout").mockImplementation((fn, ms) => setTimeout(fn as () => void, ms));
  });

  it.each([
    [false, "[data-dial-pick]"],
    [false, "[data-pick]"],
    [false, "Enter"],
    [false, '.dial-card[aria-pressed="true"]'],
    [true, "[data-dial-pick]"],
    [true, '.dial-card[aria-pressed="true"]'],
  ])("saves once before confirming and closing on phone=%s via %s", async (phone, path) => {
    media({ phone });
    await mount();
    await key("ArrowDown");
    const button = document.querySelector(path === "[data-pick]" ? path : "[data-dial-pick]")!;
    animate.mockClear();
    if (path === "Enter") await key("Enter");
    else await click(path);
    expect(saved()?.model).toBe("claude-sonnet-5-6");
    expect(saves()).toHaveLength(1);
    expect(fills(button)).toHaveLength(1);
    expect(rings()).toHaveLength(1);
    expect(dispatch.mock.invocationCallOrder.at(-1)).toBeLessThan(animate.mock.invocationCallOrder[0]!);
    if (path === "Enter") {
      expect(document.querySelector("[data-model-picker-content]")).toBeNull();
      return;
    }
    await click("[data-dial-pick]");
    await click('.dial-card[aria-pressed="true"]');
    await key("Enter");
    expect(saves()).toHaveLength(1);
    expect(fills(button)).toHaveLength(1);
    await wait(139);
    expect(document.querySelector("[data-model-picker-content]")).not.toBeNull();
    await wait(1);
    expect(document.querySelector("[data-model-picker-content]")).toBeNull();
  });

  it("keeps the same wave canvas until the closing dial leaves the screen", async () => {
    media();
    savePickerLook("astra-dark");
    await mount();
    const frame = () => act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    await frame();
    await frame();
    await act(async () => vi.dynamicImportSettled());
    const wave = document.querySelector("[data-dial-wave] canvas");
    expect(wave).not.toBeNull();
    await click('.dial-card[aria-pressed="true"]');
    await wait(140);
    expect(document.querySelector("[data-closing] [data-dial-wave] canvas")).toBe(wave);
    await wait(PRESENCE_EXIT_MS);
    expect(wave!.isConnected).toBe(false);
  });

  it("closes at once on Enter so the next keys reach the composer", async () => {
    mouse(1200);
    const composer = document.createElement("textarea");
    composer.setAttribute("data-orbit-composer", "");
    document.body.append(composer);
    await mount();
    await key("ArrowDown");
    await key("Enter");
    expect(document.querySelector("[data-model-picker-content]")).toBeNull();
    const letter = new KeyboardEvent("keydown", { key: "g", bubbles: true, cancelable: true });
    await act(async () => (document.activeElement ?? document.body).dispatchEvent(letter));
    await act(async () => new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve())));
    expect(letter.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(composer);
  });

  it("does nothing for a disabled selection through every commit path", async () => {
    const vibrate = vi.fn(() => true);
    Object.defineProperty(window.navigator, "vibrate", { configurable: true, value: vibrate });
    media({ phone: true });
    await mount({ grokSignedIn: false });
    await key("ArrowUp");
    const button = document.querySelector("[data-pick]")!;
    vibrate.mockClear();
    animate.mockClear();
    await click("[data-pick]");
    await click('.dial-card[aria-pressed="true"]');
    await key("Enter");
    await wait(180);
    expect(saves()).toHaveLength(0);
    expect(fills(button)).toHaveLength(0);
    expect(rings()).toHaveLength(0);
    expect(vibrate).not.toHaveBeenCalled();
    expect(document.querySelector("[data-model-picker-content]")).not.toBeNull();
  });

  it("keeps the accent fill and close delay without a ring under reduced motion", async () => {
    media({ reduced: true });
    await mount();
    const button = document.querySelector("[data-dial-pick]")!;
    animate.mockClear();
    await click("[data-dial-pick]");
    expect(saves()).toHaveLength(1);
    expect(fills(button)).toHaveLength(1);
    expect(rings()).toHaveLength(0);
    await wait(139);
    expect(document.querySelector("[data-model-picker-content]")).not.toBeNull();
    await wait(1);
    expect(document.querySelector("[data-model-picker-content]")).toBeNull();
  });

  it.each([
    [true, true, false, 1],
    [true, false, false, 0],
    [false, true, false, 0],
    [true, true, true, 0],
  ])("gates the haptic on phone=%s vibration=%s reduced=%s", async (phone, vibration, reduced, ticks) => {
    const vibrate = vi.fn(() => true);
    Object.defineProperty(window.navigator, "vibrate", { configurable: true, value: vibrate });
    localStorage.setItem(phoneSwipe.VIBRATION_KEY, vibration ? "on" : "off");
    media({ phone, reduced });
    await mount();
    await click("[data-dial-pick]");
    await key("Enter");
    expect(vibrate).toHaveBeenCalledTimes(ticks);
    if (ticks) expect(vibrate).toHaveBeenCalledWith(10);
  });

  it("stays silent in a narrow mouse window", async () => {
    const vibrate = vi.fn(() => true);
    Object.defineProperty(window.navigator, "vibrate", { configurable: true, value: vibrate });
    mouse(700);
    await mount();
    await click("[data-dial-pick]");
    expect(saves()).toHaveLength(1);
    expect(vibrate).not.toHaveBeenCalled();
  });

  it("cancels the pending close on dismiss and confirms again after reopening", async () => {
    media();
    await mount();
    await key("Enter");
    await key("Escape");
    await wait(50);
    await click('[aria-haspopup="dialog"]');
    await wait(90);
    expect(document.querySelector("[data-model-picker-content]")).not.toBeNull();
    await key("Enter");
    expect(saves()).toHaveLength(2);
    await wait(140);
    expect(document.querySelector("[data-model-picker-content]")).toBeNull();
  });
});

describe("ModelDial ring", () => {
  let reads = 0;
  const cap = () => document.querySelectorAll(".dial-ring .cap")[1];
  const turns = (el: Element | undefined) => animate.mock.calls.filter((_, k) => animate.mock.contexts[k] === el).map(([keyframes]) => keyframes.map((frame) => Number(String(frame.transform).slice(7, -4))));

  beforeEach(() => {
    reads = 0;
    const real = globalThis.getComputedStyle;
    vi.spyOn(globalThis, "getComputedStyle").mockImplementation((el, pseudo) => {
      if (!el.classList.contains("dial-stage")) return real(el, pseudo);
      reads++;
      // SAFETY: the dial reads only getPropertyValue off the stage style.
      return { getPropertyValue: (name: string) => name === "--spring" ? "0, .8, 1" : "" } as CSSStyleDeclaration;
    });
  });

  it("places the ring without reading the spring curve", async () => {
    media();
    await mount();
    await wait(50);
    expect(reads).toBe(0);
    expect(turns(cap()).at(-1)?.at(-1)).toBe(61.2017898455013 * 3.6);
  });

  it("jumps the ring under reduced motion without reading the spring curve", async () => {
    media({ reduced: true });
    await mount();
    await wait(50);
    const before = turns(cap()).length;
    await key("ArrowDown");
    expect(turns(cap())).toHaveLength(before + 1);
    expect(turns(cap()).at(-1)).toHaveLength(1);
    expect(reads).toBe(0);
  });

  it("eases a timed sweep with one spring read and resumes an interrupted one in place", async () => {
    vi.useFakeTimers({ toFake: ["performance", "requestAnimationFrame", "cancelAnimationFrame"] });
    media();
    await mount();
    await wait(50);
    const from = 61.2017898455013 * 3.6;
    await key("ArrowDown");
    expect(reads).toBe(1);
    const first = turns(cap()).at(-1)!;
    const to = first.at(-1)!;
    expect(first).toHaveLength(25);
    expect(first[0]).toBe(from);
    expect(first[12]).toBe(from + (to - from) * 0.8);
    await wait(85);
    await key("ArrowDown");
    expect(reads).toBe(2);
    expect(turns(cap()).at(-1)![0]).toBe(from + (to - from) * 0.8);
  });
});

describe("ModelDial font warm", () => {
  let load: ReturnType<typeof vi.fn<(font: string) => Promise<FontFace[]>>>;
  const trigger = (k = 0) => document.querySelectorAll<HTMLButtonElement>('[aria-haspopup="dialog"]')[k]!;
  const loaded = () => load.mock.calls.map(([font]) => font);
  const WEIGHTS = ['400 11px "JetBrains Mono"', '500 11px "JetBrains Mono"', '600 11px "JetBrains Mono"'];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // SAFETY: the picker only schedules function callbacks.
    vi.spyOn(window, "setTimeout").mockImplementation((fn, ms) => setTimeout(fn as () => void, ms));
    load = vi.fn(async () => []);
    Object.defineProperty(document, "fonts", { configurable: true, value: { load } });
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    Reflect.deleteProperty(document, "fonts");
    Reflect.deleteProperty(window, "requestIdleCallback");
    Reflect.deleteProperty(window, "cancelIdleCallback");
  });

  it("loads the font once for every closed desktop picker", async () => {
    media();
    await render(control({ open: false }), control({ open: false }));
    await wait(1999);
    expect(load).not.toHaveBeenCalled();
    await wait(1);
    expect(loaded()).toEqual(WEIGHTS);
    await wait(10000);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("waits for an idle moment when the browser has one", async () => {
    const idle: Array<() => void> = [];
    const request = vi.fn((callback: () => void, _options?: IdleRequestOptions) => idle.push(callback));
    Object.defineProperty(window, "requestIdleCallback", { configurable: true, value: request });
    Object.defineProperty(window, "cancelIdleCallback", { configurable: true, value: vi.fn() });
    media();
    await render(control({ open: false }));
    await wait(2000);
    expect(request).toHaveBeenCalledWith(expect.any(Function), { timeout: 3000 });
    expect(load).not.toHaveBeenCalled();
    idle.forEach((callback) => callback());
    expect(loaded()).toEqual(WEIGHTS);
  });

  it("skips the load once a picker opens first", async () => {
    media();
    await render(control({ open: false }), control({ open: false }));
    await wait(1000);
    await act(async () => trigger(1).click());
    expect(document.querySelector(".model-dial")).not.toBeNull();
    await wait(5000);
    await key("Escape");
    await wait(10000);
    expect(document.querySelector("[data-model-picker-content]")).toBeNull();
    expect(load).not.toHaveBeenCalled();
  });

  it("cancels on unmount and lets the next picker take over", async () => {
    media();
    await render(control({ open: false }));
    await wait(1000);
    await render();
    await wait(10000);
    expect(load).not.toHaveBeenCalled();
    await render(control({ open: false }));
    await wait(2000);
    expect(loaded()).toEqual(WEIGHTS);
  });

  it("cancels when the flag turns off", async () => {
    media();
    await render(control({ open: false }));
    await wait(1000);
    await render(control({ open: false, dial: false }));
    await wait(10000);
    expect(load).not.toHaveBeenCalled();
  });

  it.each([
    ["the flag is off", false, {}],
    ["config has not loaded", modelDialEnabled(null), {}],
    ["the desktop is too narrow", true, { wide: false }],
  ])("never loads when %s", async (_, dial, screen) => {
    media(screen);
    await render(control({ open: false, dial }));
    await wait(10000);
    expect(load).not.toHaveBeenCalled();
  });

  it("leaves the phone dial to load its font on open", async () => {
    media({ wide: false, phone: true });
    await render(control({ open: false }));
    await wait(10000);
    expect(load).not.toHaveBeenCalled();
    await act(async () => trigger().click());
    expect(document.querySelector(".dial-stage")?.hasAttribute("data-phone")).toBe(true);
  });

  it("does nothing without a font API", async () => {
    Reflect.deleteProperty(document, "fonts");
    media();
    await render(control({ open: false }));
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => trigger().click());
    expect(document.querySelector(".model-dial")).not.toBeNull();
  });

  it("swallows a rejected load without retrying", async () => {
    load.mockRejectedValue(new Error("offline"));
    media();
    await render(control({ open: false }));
    await wait(2000);
    await wait(10000);
    expect(load).toHaveBeenCalledTimes(3);
  });
});
