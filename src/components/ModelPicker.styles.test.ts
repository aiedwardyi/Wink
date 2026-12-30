import "./ProfileFields.test-dom.ts";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import type { ModelPickerView } from "@/lib/model-picker-view";
import type { Bot, InstanceInfo } from "@/state/store";
import { ModelPickerControl } from "./ModelPicker";

const STAGES = { dial: ".dial-stage", list: ".model-cross-stage", chart: ".chart-plot", quick: "[data-quick-model-picker]" } satisfies Record<ModelPickerView, string>;
// SAFETY: the record above names every style once.
const VIEWS = Object.keys(STAGES) as ModelPickerView[];
const ways = VIEWS.flatMap((from) => VIEWS.filter((to) => to !== from).map((to) => [from, to] as const));
const instance: InstanceInfo = {
  instanceId: "claude", driverKind: "claudeAgent", displayName: "claude",
  snapshot: { state: "available", authenticated: true },
  models: { default: "claude-opus-5-6", options: ["claude-fable-5-1", "claude-opus-5-6", "claude-sonnet-5-6"].map((id) => ({ id, label: id })) },
  capabilities: { effortLevels: ["low", "medium", "high", "xhigh", "max"] },
};
const dispatch = vi.fn();
let root: Root;
// happy-dom rejects every animation the dial cancels.
Reflect.deleteProperty(window.Element.prototype, "animate");

async function mount(view: ModelPickerView, effort: "medium" | "max" = "medium", defaultOpen = true) {
  localStorage.setItem("omb-model-picker-view", view);
  const bot: Bot = { id: "bot-1", threadId: "thread-1", name: "Styles", title: "", description: "", color: "green", notifications: false, unread: false, messages: [], modelSelection: { instanceId: "claude", model: "claude-opus-5-6", effort, mode: "pinned" } };
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root.render(createElement(I18nProvider, null, createElement(ModelPickerControl, {
      bot,
      store: { state: { instances: [instance], selectedId: "bot-1" }, dispatch, refreshInstances: async () => undefined },
      defaultOpen,
      dial: true,
    })));
  });
}

const click = (selector: string) => act(async () => document.querySelector<HTMLElement>(selector)!.click());
async function change(view: ModelPickerView) {
  await click("[data-picker-style-button]");
  await click(`[data-picker-style="${view}"]`);
  expect(document.querySelector(STAGES[view])).not.toBeNull();
}
async function reopen(view: ModelPickerView) {
  await act(async () => { (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(document.querySelector(STAGES[view])).toBeNull();
  await click('[aria-haspopup="dialog"]');
}

const frame = () => act(async () => { await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve())); });
async function send(view: ModelPickerView, event: InstanceType<typeof window.Event>) {
  await act(async () => document.querySelector(STAGES[view])!.dispatchEvent(event));
  return event.defaultPrevented;
}
const wheel = (view: ModelPickerView, deltaY: number) => send(view, new window.WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true }));

/** A phone sends the pointer and the touch of one finger. */
async function finger(view: ModelPickerView, dx: number, dy: number) {
  let held = false;
  for (const [pointer, touch, t] of [["down", "start", 0], ["move", "move", 0.25], ["move", "move", 0.5], ["move", "move", 1], ["up", "end", 1]] as const) {
    const at = { clientX: 200 + dx * t, clientY: 400 + dy * t };
    await send(view, new window.PointerEvent(`pointer${pointer}`, { pointerId: 1, pointerType: "touch", isPrimary: true, ...at, bubbles: true, cancelable: true }));
    const event = new window.Event(`touch${touch}`, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "touches", { value: touch === "end" ? [] : [at] });
    if (await send(view, event)) held = true;
  }
  await frame();
  return held;
}

const pressed = (name: string) => document.querySelector(`[${name}]:is([aria-pressed="true"], [aria-checked="true"])`)?.getAttribute(name);
const picked = () => `${pressed("data-model-cell")} ${pressed("data-picker-effort") ?? document.querySelector(".dial-effort b")?.textContent?.toLowerCase()}`;

async function moves(view: ModelPickerView) {
  const seen: string[] = [picked()];
  for (const [dx, dy] of [[0, -80], [0, 80], [-80, 0], [80, 0]] as const) {
    await finger(view, dx, dy);
    seen.push(picked());
  }
  for (const deltaY of [120, -120]) {
    await wheel(view, deltaY);
    seen.push(picked());
  }
  return seen;
}

beforeEach(() => {
  vi.stubGlobal("localStorage", window.localStorage);
  localStorage.clear();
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
});

afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  dispatch.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ModelPicker after a change of style", () => {
  it.each(VIEWS)("returns to Pick mine after Escape closes Style and then %s", async (view) => {
    await mount(view, "medium", false);
    const pick = document.body.appendChild(document.createElement("button"));
    pick.textContent = "Pick mine";
    pick.focus();
    await act(async () => { window.dispatchEvent(new CustomEvent("orbit:open-model-picker", { detail: { view: "styles" } })); });
    const escape = () => act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    document.querySelector<HTMLElement>("[data-picker-style-strip] button")!.focus();
    await escape();
    expect(document.querySelector("[data-picker-style-strip]:not([data-closing])")).toBeNull();
    expect(document.querySelector(STAGES[view])).not.toBeNull();
    await escape();
    expect(document.querySelector("[data-model-picker-content]")).toBeNull();
    expect(document.activeElement).toBe(pick);
  });

  it.each(ways.filter(([, to]) => to !== "quick"))("moves by finger and wheel from %s to %s, also after closing", async (from, to) => {
    await mount(from);
    await change(to);
    const start = "claude-opus-5-6 medium";
    const next = "claude-sonnet-5-6 medium";
    // The dial's effort goes with the finger, the other two pull the next one in.
    const every = [start, next, start, `claude-opus-5-6 ${to === "dial" ? "low" : "high"}`, start, next, start];
    expect(await moves(to)).toEqual(every);
    await reopen(to);
    expect(await moves(to)).toEqual(every);
  });

  it.each(ways.filter(([, to]) => to === "quick"))("leaves the finger and the wheel to scroll from %s to %s", async (from, to) => {
    await mount(from);
    await change(to);
    expect([await finger(to, 0, -80), await wheel(to, 120), await wheel(to, -120)]).toEqual([false, false, false]);
    expect(document.querySelector('[data-quick-model][aria-checked="true"]')?.getAttribute("data-quick-model")).toBe("claude-opus-5-6");
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each(VIEWS.filter((view) => view !== "list"))("fits the list to its own width after %s", async (from) => {
    vi.spyOn(window.Element.prototype, "getBoundingClientRect").mockImplementation(function (this: InstanceType<typeof window.Element>) {
      return new window.DOMRect(0, 0, this.matches(".model-cross-stage") ? 360 : 328, 500);
    });
    const row = () => {
      const plane = document.querySelector<HTMLElement>(".model-cross-plane")!;
      return [plane.hasAttribute("data-narrow"), plane.style.getPropertyValue("--picker-offset")];
    };
    await mount(from, "max");
    await change("list");
    expect(row()).toEqual([true, "-53px"]);
  });
});
