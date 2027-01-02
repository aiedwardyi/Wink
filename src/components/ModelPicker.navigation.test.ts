import { setTestViewport } from "./ProfileFields.test-dom.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { I18nProvider, persistPreference } from "@/lib/i18n";
import { formatCost } from "@/lib/model-index";
import { applySkin } from "@/lib/skins";
import * as stats from "@/lib/usage-stats";
import * as usage from "@/lib/usage-board-client";
import { usageBoardFixture } from "@/lib/usage-board.fixture";
import type { Bot, InstanceInfo, ModelSelection } from "@/state/store";
import { MODEL_INDEX_ENTRIES } from "../../shared/model-index-data.ts";

const RETIRED_KINDS = ["grok", "geminiAgent", "kimiAgent", "droidAgent", "cursorAgent", "qwenAgent", "hermesAgent", "openai-compat", "piAgent", "minimax", "opencodeGo"];
const instances: InstanceInfo[] = [];
const mock = {
  instances,
  dispatch: vi.fn(),
  refreshInstances: vi.fn(async () => undefined),
};

import { ModelPickerControl } from "./ModelPicker";

let root: Root;

function engine(instanceId: string, driverKind: string, ids: string[], effortLevels?: NonNullable<InstanceInfo["capabilities"]>["effortLevels"]): InstanceInfo {
  return {
    instanceId, driverKind, displayName: instanceId,
    snapshot: { state: "available", authenticated: true },
    models: { default: ids[0]!, options: ids.map((id) => ({ id, label: id })) },
    capabilities: effortLevels ? { effortLevels } : {},
  };
}

async function mount(selection: ModelSelection, defaultOpen = true, contained = false, selectedId = "bot-1", pending?: ModelSelection, dial = false) {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    const bot: Bot = { id: "bot-1", threadId: "thread-1", name: "Picker", title: "", description: "", color: "green", notifications: false, unread: false, messages: [], modelSelection: selection, pendingModelSelection: pending };
    root.render(createElement(I18nProvider, null, createElement(ModelPickerControl, {
      bot,
      store: { state: { instances: mock.instances, selectedId }, dispatch: mock.dispatch, refreshInstances: mock.refreshInstances },
      defaultOpen,
      contained,
      dial,
    })));
  });
}

async function key(key: string) {
  await act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
}

async function touch(type: string, x = 0, y = 0) {
  const event = new window.Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [{ clientX: x, clientY: y }] });
  await act(async () => document.querySelector(".model-cross-stage")!.dispatchEvent(event));
}

async function swipe(dx: number, dy: number) {
  await touch("touchstart", 200, 300);
  for (const t of [0.25, 0.5, 0.75, 1]) await touch("touchmove", 200 + dx * t, 300 + dy * t);
  await touch("touchend");
}

async function nextFrame() {
  await act(async () => {
    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
  });
}

afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  mock.dispatch.mockReset();
});

describe("ModelPicker cross navigation", () => {
  it.each([false, true])("saves the highlighted model after Sol leaves the plan, with Claude %s", async withClaude => {
    const codex = engine("codex", "codex", ["gpt-6-luna"]);
    codex.pickerModels = codex.models;
    codex.pickerSnapshot = codex.snapshot;
    mock.instances = [codex];
    if (withClaude) mock.instances.push(engine("claude", "claudeAgent", ["claude-opus-5-6"]));
    await mount({ instanceId: "codex", model: "gpt-6.2-sol", mode: "pinned" });
    const highlighted = () => document.querySelector<HTMLElement>('[data-model-cell][aria-pressed="true"]')!.dataset.modelCell;
    const before = highlighted();
    if (withClaude) {
      await key("ArrowDown");
      expect(highlighted()).not.toBe(before);
    }
    const model = highlighted();
    await key("Enter");
    expect(mock.dispatch.mock.calls[0]?.[0].selection.model).toBe(model);
  });

  it("offers the same Plus link as Usage and lets the person try again", async () => {
    const model = "gpt-6.2-sol";
    mock.instances = [engine("codex", "codex", [model])];
    const board = structuredClone(usageBoardFixture);
    const account = board.engines.find(row => row.base === "codex")!.accounts[0]!;
    account.signIn = "payment-due";
    account.paymentUrl = "https://chatgpt.com/explore/plus";
    const snapshot = vi.spyOn(usage, "usageBoardState").mockReturnValue({ ...usage.usageBoardState(), board, status: "ready" });
    try {
      await mount({ instanceId: "codex", model, mode: "pinned" });
      const pane = document.querySelector(".model-cross-options")!;
      expect(pane.textContent).not.toContain("Ready");
      expect(pane.querySelector("a")?.href).toBe(account.paymentUrl);
      await key("Enter");
      expect(mock.dispatch.mock.calls[0]?.[0].selection.model).toBe(model);
    } finally {
      snapshot.mockRestore();
    }
  });

  it.each(["loading", "error"] as const)("keeps Gemini Ready after a v1 cache upgrade while the board is %s", async (status) => {
    const model = "gemini-4-hydrogen-low";
    const gemini = engine("antigravity", "antigravityAgent", [model]);
    const now = Date.now();
    const week = { id: "seven_day", usedPercent: 100, resetsAt: now + 86_400_000, windowMinutes: 10080 };
    gemini.rateLimits = { observedAt: new Date(now).toISOString(), windows: [{ ...week, otherPoolLeft: true }] };
    mock.instances = [gemini];
    // The old board saved the same report without the pool flag.
    const board = structuredClone(usageBoardFixture);
    const row = board.engines.find((engine) => engine.engine === "gemini")!;
    row.base = row.mainId = row.accounts[0]!.id = gemini.instanceId;
    row.accounts[0]!.observedAt = now;
    row.accounts[0]!.windows = [{ ...week, kind: "week" }];
    vi.stubGlobal("localStorage", window.localStorage);
    localStorage.setItem("omb-usage-board-v1", JSON.stringify(board));
    vi.resetModules();
    const client = await import("@/lib/usage-board-client");
    const snapshot = vi.spyOn(usage, "usageBoardState").mockImplementation(client.usageBoardState);
    let fail!: () => void;
    client.connectUsageBoard(() => new Promise((_, reject) => { fail = () => reject(new Error("offline")); }));
    const stop = client.subscribeUsageBoard(() => {});
    try {
      if (status === "error") await act(async () => fail());
      expect(client.usageBoardState().status).toBe(status);
      await mount({ instanceId: gemini.instanceId, model });
      expect(document.querySelector(".model-cross-options .rounded-full")?.textContent).toBe("Ready");
    } finally {
      fail();
      stop();
      snapshot.mockRestore();
      localStorage.removeItem("omb-usage-board-v1");
      vi.unstubAllGlobals();
    }
  });

  it.each(["board", "instance"])("keeps Gemini Ready when only the other pool is spent on the %s", async (source) => {
    const model = "gemini-4-hydrogen-low";
    const gemini = engine("gemini", "antigravityAgent", [model]);
    const week = { id: "seven_day", usedPercent: 100, resetsAt: Date.now() + 86_400_000, windowMinutes: 10080, otherPoolLeft: true };
    const board = structuredClone(usageBoardFixture);
    board.engines.find((row) => row.base === "gemini")!.accounts[0]!.windows = [{ ...week, kind: "week" }];
    const snapshot = vi.spyOn(usage, "usageBoardState").mockReturnValue({ ...usage.usageBoardState(), board: source === "board" ? board : null });
    try {
      if (source === "instance") gemini.rateLimits = { observedAt: new Date().toISOString(), windows: [week] };
      mock.instances = [gemini];
      await mount({ instanceId: "gemini", model });
      expect(document.querySelector(".model-cross-options .rounded-full")?.textContent).toBe("Ready");
    } finally {
      snapshot.mockRestore();
    }
  });

  it.each(["board", "instance"])("checks the selected Claude model's own pool on the %s", async source => {
    const model = "claude-sonnet-4";
    const gemini = engine("gemini", "antigravityAgent", [model]);
    const board = structuredClone(usageBoardFixture);
    const account = board.engines.find((row) => row.base === "gemini")!.accounts[0]!;
    const week = { id: "seven_day", kind: "week" as const, usedPercent: 100, resetsAt: Date.now() + 86_400_000, windowMinutes: 10080 };
    account.windows = [week];
    const poolWindows = [{ ...week, id: "gemini:seven_day" }, { ...week, id: "3p:seven_day", usedPercent: 20 }];
    if (source === "instance") {
      gemini.rateLimits = { observedAt: new Date().toISOString(), windows: [week], poolWindows };
      board.engines = [];
    } else account.poolWindows = poolWindows;
    const snapshot = vi.spyOn(usage, "usageBoardState").mockReturnValue({ ...usage.usageBoardState(), board, status: "ready" });
    try {
      mock.instances = [gemini];
      await mount({ instanceId: "gemini", model });
      expect(document.querySelector(".model-cross-options .rounded-full")?.textContent).toBe("Ready");
    } finally {
      snapshot.mockRestore();
    }
  });

  it("keeps Astra Ready when only the Spark bucket is spent before the board arrives", async () => {
    const codex = engine("codex", "codex", ["gpt-6.3-astra"]);
    const resetsAt = Date.now() + 86_400_000;
    codex.rateLimits = { observedAt: new Date().toISOString(), windows: [
      { id: "five_hour", usedPercent: 12, resetsAt }, { id: "seven_day", usedPercent: 30, resetsAt },
      { id: "spark:five_hour", usedPercent: 100, resetsAt },
    ] };
    mock.instances = [codex];
    await mount({ instanceId: "codex", model: codex.models.default });
    expect(document.querySelector(".model-cross-options .rounded-full")?.textContent).toBe("Ready");
  });

  it.each([25, undefined])("ignores a cached former Main while the current Main reports %s", async (usedPercent) => {
    const board = structuredClone(usageBoardFixture);
    const claude = board.engines.find((row) => row.base === "claude")!;
    const resetsAt = Date.now() + 86_400_000;
    claude.accounts[0]!.windows = [{ id: "seven_day", kind: "week", usedPercent: 100, resetsAt, windowMinutes: 10080 }];
    const base = engine("claude", "claudeAgent", ["claude-opus-5-6"]);
    mock.instances = [base, { ...base, instanceId: claude.accounts[1]!.id, accountOf: "claude", accountMain: true,
      rateLimits: usedPercent === undefined ? undefined : { observedAt: new Date().toISOString(), windows: [{ id: "seven_day", usedPercent, resetsAt }] } }];
    const snapshot = vi.spyOn(usage, "usageBoardState").mockReturnValue({ ...usage.usageBoardState(), board, status: "loading" });
    try {
      await mount({ instanceId: "claude", model: base.models.default });
      expect(document.querySelector(".model-cross-options .rounded-full")?.textContent).toBe("Ready");
    } finally {
      snapshot.mockRestore();
    }
  });

  it.each(["en", "ko"] as const)("shows the highlighted engine's Main limit in %s until reset", async (locale) => {
    vi.stubGlobal("localStorage", window.localStorage);
    persistPreference(locale);
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 12) });
    const board = structuredClone(usageBoardFixture);
    const claude = board.engines.find((row) => row.base === "claude")!;
    const spent = claude.accounts[1]!;
    claude.mainId = spent.id;
    spent.windows[0]!.resetsAt = Date.now() + 60_000;
    const snapshot = vi.spyOn(usage, "usageBoardState").mockReturnValue({ ...usage.usageBoardState(), board, status: "ready" });
    mock.instances = [engine("claude", "claudeAgent", ["claude-opus-5-6"]), engine("codex", "codex", ["gpt-6.3-astra"])];
    const status = () => document.querySelector(".model-cross-options .rounded-full");
    const ready = locale === "en" ? "Ready" : "준비됨";
    try {
      await mount({ instanceId: "codex", model: "gpt-6.3-astra" });
      expect(status()?.textContent).toBe(ready);
      await key("ArrowUp");
      expect(status()?.textContent).toBe(locale === "en" ? "Limit reached" : "한도 도달");
      expect(status()?.classList.contains("text-danger")).toBe(true);
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(status()?.textContent).toBe(ready);
    } finally {
      snapshot.mockRestore();
      vi.useRealTimers();
      persistPreference("en");
      vi.unstubAllGlobals();
    }
  });

  it("checks only the highlighted model's limits on the Main instance before the board arrives", async () => {
    const base = engine("claude", "claudeAgent", ["claude-opus-5-6", "claude-sonnet-5-6"]);
    mock.instances = [base, { ...base, instanceId: "second", accountOf: "claude", accountMain: true,
      rateLimits: { observedAt: new Date().toISOString(), windows: [
        { id: "seven_day", usedPercent: 99.9, resetsAt: null },
        { id: "seven_day_opus", usedPercent: 100, resetsAt: null },
      ] } }];
    await mount({ instanceId: "claude", model: "claude-opus-5-6" });
    expect(document.querySelector(".model-cross-options .text-danger")?.textContent).toBe("Limit reached");
    await key("ArrowDown");
    expect(document.querySelector(".model-cross-options .text-success")?.textContent).toBe("Ready");
  });

  it.each([["mono-hud", false], ["mono-hud", true], ["servo-gray", false], ["servo-gray", true]] as const)("keeps %s's open selector in Precision (contained %s)", async (skin, contained) => {
    mock.instances = [engine("claude", "claudeAgent", ["claude-opus-5-6"])];
    try {
      applySkin(skin);
      await mount({ instanceId: "claude", model: "claude-opus-5-6" }, true, contained);
      expect(document.querySelector(".model-cross-backdrop")?.getAttribute("data-skin")).toBe("precision");
      expect(document.querySelector('[aria-haspopup="dialog"]')?.hasAttribute("data-skin")).toBe(false);
      expect(document.documentElement.dataset.skin).toBe(skin);
      await act(async () => applySkin("precision"));
      expect(document.querySelector(".model-cross-backdrop")?.hasAttribute("data-skin")).toBe(false);
      await act(async () => applySkin(skin));
      expect(document.querySelector(".model-cross-backdrop")?.getAttribute("data-skin")).toBe("precision");
      await act(async () => applySkin("wink"));
      expect(document.querySelector(".model-cross-backdrop")?.hasAttribute("data-skin")).toBe(false);
    } finally {
      await act(async () => applySkin("precision"));
    }
  });

  it.each(["en", "ko"] as const)("updates the status price with the highlighted model in %s", async (locale) => {
    vi.stubGlobal("localStorage", window.localStorage);
    persistPreference(locale);
    mock.instances = [engine("grok", "grokAgent", ["grok-4.7", "grok-4.5"])];
    try {
      await mount({ instanceId: "grok", model: "grok-4.5", mode: "pinned" });
      expect(document.querySelector("[data-model-price]")).toBeNull();
      await key("ArrowUp");
      const price = document.querySelector('[aria-live="polite"] [data-model-price]');
      expect(price?.textContent).toBe(locale === "en" ? "$2 / $6 per 1M" : "$2 / $6 100만 토큰당");
      expect(price?.getAttribute("title")).toBe(locale === "en" ? "Input / output per 1M tokens (USD)" : "100만 토큰당 입력 / 출력 가격이에요 (USD)");
      expect(document.querySelector('[data-model-cell] [data-model-price]')).toBeNull();
      expect(document.querySelector('[aria-haspopup="dialog"]')?.textContent).not.toContain("$");
      await key("ArrowDown");
      expect(document.querySelector('[data-model-cell="grok-4.5"][aria-pressed="true"]')).not.toBeNull();
      expect(document.querySelector("[data-model-price]")).toBeNull();
      await key("ArrowUp");
      expect(document.querySelector('[aria-live="polite"] [data-model-price]')?.textContent).toBe(price?.textContent);
    } finally {
      persistPreference("en");
      vi.unstubAllGlobals();
    }
  });

  it.each([["en", "Task"], ["ko", "작업"]] as const)("shows the run cost at the picked effort in %s", async (locale, unit) => {
    const at = (effort: string) => `${formatCost(MODEL_INDEX_ENTRIES.find((row) => row.index === "intelligence" && row.model === "claude-fable-5-2" && row.effort === effort)!.cost!)}/${unit}`;
    vi.stubGlobal("localStorage", window.localStorage);
    persistPreference(locale);
    mock.instances = [engine("claude", "claudeAgent", ["claude-fable-5-2"], ["low", "medium", "high", "xhigh", "max"])];
    const runCost = () => document.querySelector('[aria-live="polite"] [data-model-run-cost]')?.textContent;
    try {
      await mount({ instanceId: "claude", model: "claude-fable-5-2", mode: "pinned", effort: "high" });
      expect(runCost()).toBe(at("high"));
      await key("ArrowRight");
      await key("ArrowRight");
      expect(runCost()).toBe(at("max"));
      expect(document.querySelector("[data-model-price]")).not.toBeNull();
    } finally {
      persistPreference("en");
      vi.unstubAllGlobals();
    }
  });

  it("shows only the per-1M price when the effort has no run cost", async () => {
    mock.instances = [engine("grok", "grokAgent", ["grok-4.7"], ["low", "medium", "high", "xhigh"])];
    await mount({ instanceId: "grok", model: "grok-4.7", mode: "pinned", effort: "medium" });
    expect(document.querySelector('[aria-live="polite"] [data-model-price]')?.textContent).toBe("$2 / $6 per 1M");
    expect(document.querySelector("[data-model-run-cost]")).toBeNull();
  });

  it.each([".model-cross-options", ".model-cross-custom"])("preserves native wheel scrolling over %s", async (selector) => {
    const instance = engine("grok", "grokAgent", ["grok-4.7", "grok-4.6"]);
    instance.models.options.push({ id: "provider::custom-model", label: "Custom model", custom: true });
    mock.instances = [instance];
    await mount({ instanceId: "grok", model: "grok-4.7", mode: "pinned" });
    await act(async () => Array.from(document.querySelectorAll("button")).find((button) => button.textContent?.includes("Use a local model"))!.click());
    const event = new window.WheelEvent("wheel", { deltaY: 120, bubbles: true, cancelable: true });
    await act(async () => document.querySelector(selector)!.firstElementChild!.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(false);
    expect(document.querySelector('[data-model-cell="grok-4.7"][aria-pressed="true"]')).not.toBeNull();
    expect(document.querySelector(".model-cross-custom")).not.toBeNull();
    expect(mock.dispatch).not.toHaveBeenCalled();
  });

  it.each(["retired/exact-model:pin", "unmapped-model"])("selects the first effort with Right from an unset effort for %s", async (model) => {
    mock.instances = [engine("grok", "grokAgent", ["grok-4.7", "unmapped-model"], ["low", "medium", "high"])];
    await mount({ instanceId: "grok", model, mode: "pinned" });
    expect(document.querySelector('[data-picker-effort][aria-pressed="true"]')).toBeNull();
    await key("ArrowRight");
    expect(document.querySelector('[data-picker-effort="low"][aria-pressed="true"]')).not.toBeNull();
    await key("Enter");
    expect(mock.dispatch.mock.calls[0]?.[0].selection).toEqual({ instanceId: "grok", model, mode: "pinned", effort: "low" });
  });

  it.each([120, -120])("moves one model per wheel notch %s and keeps effort", async (deltaY) => {
    mock.instances = [engine("claude", "claudeAgent", ["claude-fable-5-2", "claude-fable-5-1", "claude-opus-5-6"], ["low", "medium", "high", "xhigh", "max"])];
    await mount({ instanceId: "claude", model: "claude-fable-5-1", mode: "pinned", effort: "medium" });
    const event = new window.WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true });
    await act(async () => document.querySelector(".model-cross-stage")!.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
    await key("Enter");
    expect(mock.dispatch.mock.calls[0]?.[0].selection).toEqual({
      instanceId: "claude", model: deltaY > 0 ? "claude-opus-5-6" : "claude-fable-5-2", mode: "pinned", effort: "medium",
    });
  });

  it.each([[-80, "claude-opus-5-6"], [80, "claude-fable-5-2"]])("moves one model per vertical flick %s", async (dy, model) => {
    mock.instances = [engine("claude", "claudeAgent", ["claude-fable-5-2", "claude-fable-5-1", "claude-opus-5-6"], ["low", "medium", "high"])];
    await mount({ instanceId: "claude", model: "claude-fable-5-1", mode: "pinned", effort: "medium" });
    await swipe(0, dy);
    await key("Enter");
    expect(mock.dispatch.mock.calls[0]?.[0].selection).toEqual({ instanceId: "claude", model, mode: "pinned", effort: "medium" });
  });

  it.each([[-80, "high"], [80, "low"]])("moves one effort per horizontal flick %s", async (dx, effort) => {
    mock.instances = [engine("claude", "claudeAgent", ["claude-fable-5-2", "claude-fable-5-1"], ["low", "medium", "high"])];
    await mount({ instanceId: "claude", model: "claude-fable-5-1", mode: "pinned", effort: "medium" });
    await swipe(dx, 20);
    await key("Enter");
    expect(mock.dispatch.mock.calls[0]?.[0].selection).toEqual({ instanceId: "claude", model: "claude-fable-5-1", mode: "pinned", effort });
  });

  it.each([320, 360, 384, 412])("keeps the chosen model and the picked effort on a %ipx screen at every effort", async (width) => {
    const efforts = ["low", "medium", "high", "xhigh", "max"] as const;
    mock.instances = [engine("codex", "codex", ["gpt-6.3-astra"], efforts)];
    const stage = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new window.DOMRect(0, 0, width, 640));
    try {
      await mount({ instanceId: "codex", model: "gpt-6.3-astra", effort: "low" });
      for (const effort of efforts) {
        const picked = document.querySelector<HTMLElement>('.model-cross-effort[aria-pressed="true"]')!;
        expect(picked.dataset.pickerEffort).toBe(effort);
        const model = width / 2 + parseFloat(document.querySelector<HTMLElement>(".model-cross-plane")!.style.getPropertyValue("--picker-offset"));
        const beside = model + 130 * parseInt(picked.style.transform.split("calc(")[1]!);
        for (const [center, half] of [[model, 62], [beside, 55]] as const) {
          expect(center - half, `${effort}, left`).toBeGreaterThanOrEqual(0);
          expect(center + half, `${effort}, right`).toBeLessThanOrEqual(width);
        }
        await key("ArrowRight");
      }
    } finally {
      stage.mockRestore();
    }
  });

  it("asks again for an AI that failed when the list opens", async () => {
    mock.refreshInstances.mockClear();
    mock.instances = [engine("codex", "codex", ["gpt-6.2-astra"])];
    await mount({ instanceId: "codex", model: "gpt-6.2-astra" }, false);
    expect(mock.refreshInstances).not.toHaveBeenCalled();
    await act(async () => document.querySelector("button")!.click());
    expect(mock.refreshInstances.mock.calls).toEqual([["failed"]]);
  });

  it("keeps the model in the middle of its efforts where all of them fit", async () => {
    mock.instances = [engine("codex", "codex", ["gpt-6.3-astra"], ["low", "medium", "high", "xhigh", "max"])];
    const stage = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new window.DOMRect(0, 0, 600, 640));
    try {
      await mount({ instanceId: "codex", model: "gpt-6.3-astra", effort: "low" });
      const places = [...document.querySelectorAll<HTMLElement>(".model-cross-effort")].map((card) => parseInt(card.style.transform.split("calc(")[1]!));
      expect(places).toEqual([-3, -2, -1, 1, 2]);
    } finally {
      stage.mockRestore();
    }
  });

  it("lets Tab stop at the chosen effort alone, and at the first one while none is chosen", async () => {
    mock.instances = [engine("codex", "codex", ["gpt-6.3-astra", "gpt-6-unlisted"], ["low", "medium", "high", "xhigh", "max"])];
    const stops = () => [...document.querySelectorAll<HTMLElement>("[data-picker-effort]")].filter((cell) => cell.tabIndex === 0).map((cell) => cell.dataset.pickerEffort);
    await mount({ instanceId: "codex", model: "gpt-6.3-astra", effort: "medium" });
    expect(stops()).toEqual(["medium"]);
    await key("ArrowRight");
    expect(stops()).toEqual(["high"]);
    await act(async () => root.unmount());
    await mount({ instanceId: "codex", model: "gpt-6-unlisted" });
    expect(document.querySelector('[data-picker-effort][aria-pressed="true"]')).toBeNull();
    expect(stops()).toEqual(["low"]);
  });

  it("steps once for a long vertical drag", async () => {
    mock.instances = [engine("claude", "claudeAgent", ["claude-fable-5-2", "claude-fable-5-1", "claude-opus-5-6", "claude-sonnet-5"], ["low", "medium", "high"])];
    await mount({ instanceId: "claude", model: "claude-fable-5-2", mode: "pinned", effort: "medium" });
    await swipe(0, -400);
    await swipe(10, -30);
    await key("Enter");
    expect(mock.dispatch.mock.calls[0]?.[0].selection).toEqual({ instanceId: "claude", model: "claude-fable-5-1", mode: "pinned", effort: "medium" });
  });

  it("labels Alt+M Open/Close and cancels the draft", async () => {
    mock.instances = [engine("grok", "grokAgent", ["grok-4.7", "grok-4.6"])];
    await mount({ instanceId: "grok", model: "grok-4.7", mode: "pinned" });
    expect(document.querySelector(".model-cross-binding")?.textContent).toBe("AltMOpen/Close");
    await key("ArrowDown");
    await act(async () => document.querySelector('[role="dialog"]')!.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyM", altKey: true, bubbles: true })));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(mock.dispatch).not.toHaveBeenCalled();
  });

  it.each([true, false])("shows no PC keys and no arrow over a card on a phone, with the other styles on offer: %s", async (dial) => {
    vi.stubGlobal("localStorage", window.localStorage);
    localStorage.setItem("omb-model-picker-view", "list");
    const style = document.head.appendChild(document.createElement("style"));
    style.textContent = readFileSync(join(import.meta.dirname, "ModelPicker.css"), "utf8");
    const touchscreen = vi.spyOn(window.navigator, "maxTouchPoints", "get").mockReturnValue(5);
    setTestViewport(390, 844);
    try {
      mock.instances = [engine("claude", "claudeAgent", ["claude-fable-5-2", "claude-opus-5-6"], ["low", "medium", "high"])];
      await mount({ instanceId: "claude", model: "claude-fable-5-2", mode: "pinned", effort: "medium" }, true, false, "bot-1", undefined, dial);
      const hidden = (el: Element | null): boolean => !!el && (getComputedStyle(el).display === "none" || hidden(el.parentElement));
      const shown = (selector: string) => [...document.querySelectorAll(selector)].filter((el) => !hidden(el)).map((el) => el.textContent || el.className);
      expect(shown(".model-cross-cell").length).toBeGreaterThan(0);
      expect(shown(".model-cross-footer kbd")).toEqual([]);
      expect(shown(".model-cross-left, .model-cross-right")).toEqual([]);
    } finally {
      touchscreen.mockRestore();
      setTestViewport(1024, 768);
      style.remove();
      localStorage.clear();
      vi.unstubAllGlobals();
    }
  });

  it("reopens on Alt+M pressed while focus is still in the fading dialog", async () => {
    mock.instances = [engine("grok", "grokAgent", ["grok-4.7", "grok-4.6"])];
    await mount({ instanceId: "grok", model: "grok-4.7", mode: "pinned" });
    const altM = () => new KeyboardEvent("keydown", { code: "KeyM", altKey: true, bubbles: true });
    const dialog = document.querySelector(".model-cross-dialog")!;
    await act(async () => dialog.dispatchEvent(altM()));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => dialog.dispatchEvent(altM()));
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.activeElement).toBe(document.querySelector('[role="dialog"]'));
  });

  it("counts wheel notches delivered before the next render", async () => {
    mock.instances = [engine("claude", "claudeAgent", ["claude-fable-5-2", "claude-fable-5-1", "claude-opus-5-6"], ["low", "medium", "high"])];
    await mount({ instanceId: "claude", model: "claude-fable-5-2", mode: "pinned", effort: "medium" });
    await act(async () => {
      for (let notch = 0; notch < 2; notch++) {
        document.querySelector(".model-cross-stage")!.dispatchEvent(new window.WheelEvent("wheel", { deltaY: 120, bubbles: true, cancelable: true }));
      }
    });
    await key("Enter");
    expect(mock.dispatch.mock.calls[0]?.[0].selection).toEqual({ instanceId: "claude", model: "claude-opus-5-6", mode: "pinned", effort: "medium" });
  });

  it.each([
    ["claudeAgent", "claude-fable-5-2", "high"],
    ["claudeAgent", "claude-fable-5-1", "high"],
    ["codex", "gpt-6.3-astra", "low"],
    ["codex", "gpt-6.2-sol", "low"],
    ["codex", "gpt-6.1-terra", "medium"],
    ["codex", "gpt-6-luna", "medium"],
    ["grokAgent", "grok-4.7", "high"],
  ])("opens and saves %s %s with its real default %s", async (driverKind, model, effort) => {
    mock.instances = [engine("engine", driverKind, [model], ["low", "medium", "high", "xhigh", "max"])];
    await mount({ instanceId: "engine", model, mode: "pinned" });
    expect(document.querySelector('[data-picker-effort="default"]')).toBeNull();
    expect(document.querySelector('[data-picker-effort][aria-pressed="true"]')?.getAttribute("data-picker-effort")).toBe(effort);
    await key("Enter");
    expect(mock.dispatch.mock.calls[0]?.[0].selection).toEqual({ instanceId: "engine", model, mode: "pinned", effort });
  });

  it.each([
    ["grokAgent", "console-sol-2", "grok"],
    ["grokAgent", "nebula-opus", "grok"],
    ["grokAgent", "gpt-6.2-sol", "grok"],
    ["museAgent", "claude-opus-5-6", "metamuse"],
    ["museAgent", "gpt-6.2-sol", "metamuse"],
    ["geminiAgent", "gemini-3.8-pro", "gemini"],
    ["antigravityAgent", "gemini-3.8-flash-low", "gemini"],
    ["codex", "nebula-opus", "gpt"],
    ["claudeAgent", "console-sol-2", "claude"],
    ["unknown", "claude-opus-5-6", "grok"],
  ])("uses the %s engine family for %s", async (driverKind, model, family) => {
    mock.instances = [engine("engine", driverKind, [model])];
    await mount({ instanceId: "engine", model, mode: "pinned" });
    expect(document.querySelector("[data-picker-family]")?.getAttribute("data-picker-family")).toBe(family);
  });

  it("cancels when clicking the empty backdrop around the cross", async () => {
    mock.instances = [engine("grok", "grokAgent", ["grok-4.7"])];
    await mount({ instanceId: "grok", model: "grok-4.7", mode: "pinned" });
    await act(async () => document.querySelector(".model-cross-plane")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    expect(document.querySelector('[data-model-picker-content]')).toBeNull();
    expect(mock.dispatch).not.toHaveBeenCalled();
  });

  it("moves horizontally through Antigravity model ids without sending effort", async () => {
    mock.instances = [engine("antigravity", "antigravityAgent", ["gemini-3.8-flash-high", "gemini-3.8-flash-medium", "gemini-3.8-flash-low"])];
    await mount({ instanceId: "antigravity", model: "gemini-3.8-flash-low", mode: "pinned" });
    await key("ArrowRight");
    await key("Enter");
    expect(mock.dispatch).toHaveBeenCalledExactlyOnceWith({
      type: "setModel", botId: "bot-1",
      selection: { instanceId: "antigravity", model: "gemini-3.8-flash-medium", mode: "pinned" },
    });
    expect(mock.dispatch.mock.calls[0]?.[0].selection).not.toHaveProperty("effort");
  });

  it("tiers the on-list Hydrogen cell horizontally without sending effort", async () => {
    mock.instances = [engine("antigravity", "antigravityAgent", ["gemini-4-hydrogen-high", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-low"])];
    await mount({ instanceId: "antigravity", model: "gemini-4-hydrogen-low", mode: "pinned" });
    expect(document.body.textContent).not.toContain("Current (not in list)");
    expect(document.querySelector('[data-model-cell="gemini-4-hydrogen-high"][aria-pressed="true"]')).not.toBeNull();
    await key("ArrowRight");
    await key("Enter");
    expect(mock.dispatch).toHaveBeenCalledExactlyOnceWith({
      type: "setModel", botId: "bot-1",
      selection: { instanceId: "antigravity", model: "gemini-4-hydrogen-medium", mode: "pinned" },
    });
    expect(mock.dispatch.mock.calls[0]?.[0].selection).not.toHaveProperty("effort");
  });

  it.each([
    ["grok", "grokAgent", "grok-4.6"],
    ["claude", "claudeAgent", "claude-sonnet-5"],
  ])("moves horizontally through %s effort without changing the model id", async (instanceId, driverKind, model) => {
    mock.instances = [engine(instanceId, driverKind, [model], ["low", "medium", "high"])];
    await mount({ instanceId, model, mode: "pinned", effort: "low" });
    await key("ArrowRight");
    await key("Enter");
    expect(mock.dispatch).toHaveBeenCalledExactlyOnceWith({
      type: "setModel", botId: "bot-1", selection: { instanceId, model, mode: "pinned", effort: "medium" },
    });
  });

  it("keeps an off-list id verbatim when changing effort on the horizontal axis", async () => {
    mock.instances = [engine("grok", "grokAgent", ["grok-4.7"], ["low", "medium", "high"])];
    await mount({ instanceId: "grok", model: "retired/exact-model:pin", mode: "pinned", effort: "low" });
    await key("ArrowRight");
    await key("Enter");
    expect(mock.dispatch.mock.calls[0]?.[0].selection).toEqual({ instanceId: "grok", model: "retired/exact-model:pin", mode: "pinned", effort: "medium" });
  });

  it("announces horizontal effort changes while focus stays on the dialog", async () => {
    mock.instances = [engine("grok", "grokAgent", ["grok-4.7"], ["low", "medium", "high"])];
    await mount({ instanceId: "grok", model: "grok-4.7", mode: "pinned", effort: "low" });
    expect(document.querySelector('[aria-live="polite"]')?.textContent).toContain("Effort: low");
    await key("ArrowRight");
    expect(document.activeElement).toBe(document.querySelector('[role="dialog"]'));
    expect(document.querySelector('[aria-live="polite"]')?.textContent).toContain("Effort: medium");
  });

  it.each([
    ["en", ["none", "low", "medium", "high", "Extra high", "max"], "Effort: high"],
    ["ko", ["없음", "낮음", "보통", "높음", "매우 높음", "최대"], "추론 강도: 높음"],
  ] as const)("labels every effort level in %s", async (locale, labels, status) => {
    vi.stubGlobal("localStorage", window.localStorage);
    try {
      persistPreference(locale);
      mock.instances = [engine("claude", "claudeAgent", ["claude-opus-5-6"], ["none", "low", "medium", "high", "xhigh", "max"])];
      await mount({ instanceId: "claude", model: "claude-opus-5-6", mode: "pinned", effort: "high" });
      expect(Array.from(document.querySelectorAll("[data-effort-axis] button"), (button) => button.textContent)).toEqual(labels);
      expect(document.querySelector('[aria-live="polite"]')?.textContent).toContain(status);
    } finally {
      persistPreference("en");
      vi.unstubAllGlobals();
    }
  });

  it("moves vertically through every model before crossing engine boundaries", async () => {
    mock.instances = [
      engine("codex", "codex", ["gpt-6.3-astra", "gpt-6.2-sol"]),
      engine("grok", "grokAgent", ["grok-4.7"]),
    ];
    await mount({ instanceId: "codex", model: "gpt-6.3-astra", mode: "pinned" });
    await key("ArrowDown");
    await key("Enter");
    expect(mock.dispatch.mock.calls[0]?.[0].selection).toEqual({ instanceId: "codex", model: "gpt-6.2-sol", mode: "pinned" });
  });

  it.each([
    [false, "bot-1", true],
    [true, "bot-1", false],
    [false, "another-bot", false],
  ] as const)("advertises Alt+M only when live (contained=%s, selected=%s)", async (contained, selectedId, enabled) => {
    mock.instances = [engine("grok", "grokAgent", ["grok-4.7"])];
    await mount({ instanceId: "grok", model: "grok-4.7", mode: "pinned" }, false, contained, selectedId);
    const trigger = document.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!;
    expect(trigger.dataset.tipKey).toBe(enabled ? "Alt+M" : undefined);
    expect(trigger.title).not.toContain("Alt");
    expect(trigger.getAttribute("aria-keyshortcuts")).toBe(enabled ? "Alt+M" : null);
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyM", altKey: true, bubbles: true })));
    expect(document.querySelector('[role="dialog"]') !== null).toBe(enabled);
  });

  it.each([
    [false, "bot-1", true],
    [true, "bot-1", false],
    [false, "another-bot", false],
  ] as const)("opens from What's New only where Alt+M would (contained=%s, selected=%s)", async (contained, selectedId, enabled) => {
    mock.instances = [engine("grok", "grokAgent", ["grok-4.7"])];
    await mount({ instanceId: "grok", model: "grok-4.7", mode: "pinned" }, false, contained, selectedId);
    await act(async () => window.dispatchEvent(new Event("orbit:open-model-picker")));
    expect(document.querySelector('[role="dialog"]') !== null).toBe(enabled);
  });

  it("round-trips an effort-only change through Enter", async () => {
    mock.instances = [engine("grok", "grokAgent", ["grok-4.7"], ["low", "medium", "high"])];
    const selection: ModelSelection = { instanceId: "grok", model: "grok-4.7", mode: "pinned", effort: "high" };
    await mount(selection);
    await act(async () => Array.from(document.querySelectorAll<HTMLButtonElement>("[data-effort-axis] button")).find((button) => button.textContent === "low")!.click());
    await key("Enter");
    expect(mock.dispatch).toHaveBeenCalledExactlyOnceWith({ type: "setModel", botId: "bot-1", selection: { ...selection, effort: "low" } });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("shows a model picked mid-reply as the chosen one", async () => {
    mock.instances = [engine("grok", "grokAgent", ["grok-4.7", "grok-4.6"])];
    await mount({ instanceId: "grok", model: "grok-4.7", mode: "pinned" }, false, false, "bot-1", { instanceId: "grok", model: "grok-4.6", mode: "pinned" });
    const trigger = document.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!;
    expect(trigger.textContent).toContain("4.6");
    expect(trigger.textContent).not.toContain("4.7");
    const press = vi.spyOn(stats, "trackButton");
    await act(async () => trigger.click());
    expect(press).toHaveBeenCalledExactlyOnceWith("model-picker-open", "bot-1", "ok");
    press.mockRestore();
    expect(document.querySelector('[data-model-cell="grok-4.6"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelector('[data-model-cell="grok-4.7"]')?.getAttribute("aria-pressed")).toBe("false");
  });

  it("focuses the composer after a pointer model commit", async () => {
    mock.instances = [engine("claude", "claudeAgent", ["claude-opus-5-6", "claude-sonnet-5-6"])];
    const composer = document.createElement("textarea");
    composer.setAttribute("data-orbit-composer", "");
    document.body.append(composer);
    await mount({ instanceId: "claude", model: "claude-opus-5-6", mode: "pinned" }, false);
    await act(async () => {
      const trigger = document.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!;
      trigger.focus();
      trigger.click();
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-model-cell="claude-sonnet-5-6"]')!.click();
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-model-cell="claude-sonnet-5-6"]')!.click();
    });
    await nextFrame();
    expect(document.activeElement).toBe(composer);
  });

  it("gives focus back to the opener when Settings blocks the composer", async () => {
    mock.instances = [engine("claude", "claudeAgent", ["claude-opus-5-6", "claude-sonnet-5-6"])];
    const composer = document.createElement("textarea");
    composer.setAttribute("data-orbit-composer", "");
    const settings = document.createElement("div");
    settings.setAttribute("data-settings-panel", "");
    const opener = document.createElement("button");
    document.body.append(composer, settings, opener);
    await mount({ instanceId: "claude", model: "claude-opus-5-6", mode: "pinned" }, false);
    await act(async () => {
      opener.focus();
      document.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click();
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-model-cell="claude-sonnet-5-6"]')!.click();
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-model-cell="claude-sonnet-5-6"]')!.click();
    });
    await nextFrame();
    expect(document.activeElement).toBe(opener);
  });

  it("focuses the composer after a mouse-opened picker commits with Enter", async () => {
    mock.instances = [engine("grok", "grokAgent", ["grok-4.7", "grok-4.6"])];
    const composer = document.createElement("textarea");
    composer.setAttribute("data-orbit-composer", "");
    document.body.append(composer);
    await mount({ instanceId: "grok", model: "grok-4.7", mode: "pinned" }, false);
    const trigger = document.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!;
    await act(async () => { trigger.focus(); trigger.click(); });
    await key("ArrowDown");
    await key("Enter");
    await nextFrame();
    expect(mock.dispatch).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(composer);
  });

  it("opens with Alt+M even when a foreign dialog (Settings) is open", async () => {
    mock.instances = [engine("grok", "grokAgent", ["grok-4.7"])];
    await mount({ instanceId: "grok", model: "grok-4.7", mode: "pinned" }, false, false, "bot-1");
    expect(document.querySelector('[data-model-picker-content]')).toBeNull();
    const foreign = document.createElement("div");
    foreign.setAttribute("role", "dialog");
    foreign.textContent = "Settings";
    document.body.append(foreign);
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyM", altKey: true, bubbles: true })));
    expect(document.querySelector('[data-model-picker-content]')).not.toBeNull();
  });

  it("stays shut with Alt+M over the Team Library trap", async () => {
    mock.instances = [engine("grok", "grokAgent", ["grok-4.7"])];
    await mount({ instanceId: "grok", model: "grok-4.7", mode: "pinned" }, false, false, "bot-1");
    expect(document.querySelector('[data-model-picker-content]')).toBeNull();
    const library = document.createElement("div");
    library.setAttribute("role", "dialog");
    library.setAttribute("aria-labelledby", "team-library-title");
    library.textContent = "Team Library";
    document.body.append(library);
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyM", altKey: true, bubbles: true })));
    expect(document.querySelector('[data-model-picker-content]')).toBeNull();
  });

  it("still does not open a second picker over its own dialog", async () => {
    mock.instances = [engine("grok", "grokAgent", ["grok-4.7"])];
    await mount({ instanceId: "grok", model: "grok-4.7", mode: "pinned" }, false, false, "bot-1");
    const existing = document.createElement("div");
    existing.setAttribute("role", "dialog");
    existing.setAttribute("data-model-picker-content", "");
    document.body.append(existing);
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyM", altKey: true, bubbles: true })));
    expect(document.querySelectorAll('[data-model-picker-content]')).toHaveLength(1);
  });

  it.each([
    ["tier", "low"],
    ["effort", "high"],
  ] as const)("commits the draft on Enter from a focused %s button", async (control, label) => {
    const instance = control === "tier"
      ? engine("antigravity", "antigravityAgent", ["gemini-3.8-flash-high", "gemini-3.8-flash-low"])
      : engine("codex", "codex", ["gpt-6.2-sol"], ["low", "high"]);
    instance.models.options.push({ id: "provider::custom-model", label: "Custom model", custom: true });
    mock.instances = [instance];
    await mount({ instanceId: instance.instanceId, model: instance.models.default, mode: "pinned" });
    // Focus rests on a cell that is NOT the draft: Enter must commit the
    // draft anyway, and suppress the browser's native re-click of the button.
    const button = Array.from(document.querySelectorAll("button")).find((button) => button.textContent === label)!;
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => { button.focus(); button.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
    const expected: ModelSelection = {
      instanceId: instance.instanceId,
      model: control === "tier" ? "gemini-3.8-flash-high" : "gpt-6.2-sol",
      mode: "pinned",
    };
    if (control !== "tier") expected.effort = "low";
    expect(mock.dispatch).toHaveBeenCalledExactlyOnceWith({ type: "setModel", botId: "bot-1", selection: expected });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("commits the focused custom option on Enter when it is not the draft", async () => {
    // Custom options sit outside the arrow-key grid, so Tab+Enter is their
    // only keyboard path: one Enter must commit the focused option itself,
    // not the previous draft. (.focus() stands in for keyboard focus.)
    const instance = engine("codex", "codex", ["gpt-6.2-sol"], ["low", "high"]);
    instance.models.options.push({ id: "provider::custom-model", label: "Custom model", custom: true });
    mock.instances = [instance];
    await mount({ instanceId: "codex", model: "gpt-6.2-sol", mode: "pinned" });
    await act(async () => Array.from(document.querySelectorAll("button")).find((button) => button.textContent?.includes("Use a local model"))!.click());
    const button = Array.from(document.querySelectorAll("button")).find((button) => button.textContent === "Custom model")!;
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => button.focus());
    expect(document.activeElement).toBe(button);
    await act(async () => button.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
    expect(mock.dispatch).toHaveBeenCalledExactlyOnceWith({
      type: "setModel", botId: "bot-1",
      selection: { instanceId: "codex", model: "provider::custom-model", mode: "pinned", effort: "low" },
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it.each(["ArrowUp", "ArrowDown"])("skips an empty engine row with %s", async (direction) => {
    mock.instances = [
      engine("claude", "claudeAgent", ["claude-sonnet-5-6"]),
      engine("codex", "codex", []),
      engine("grok", "grokAgent", ["grok-4.7", "grok-4.6"]),
    ];
    const down = direction === "ArrowDown";
    await mount({ instanceId: down ? "claude" : "grok", model: down ? "claude-sonnet-5-6" : "grok-4.7", mode: "pinned" });
    await key(direction);
    await key("Enter");
    expect(mock.dispatch.mock.calls[0]?.[0].selection).toEqual({
      instanceId: down ? "grok" : "claude", model: down ? "grok-4.7" : "claude-sonnet-5-6", mode: "pinned",
    });
  });

  it("sends an off-list pinned model unchanged after an Enter round trip", async () => {
    mock.instances = [engine("claude", "claudeAgent", ["claude-sonnet-5", "claude-haiku-4-5"], ["low", "high"])];
    const selection: ModelSelection = { instanceId: "claude", model: "claude-haiku-4-5", mode: "pinned", effort: "high" };
    await mount(selection);
    expect(document.body.textContent).toContain("Current (not in list)");
    expect(document.body.textContent).toContain("claude-haiku-4-5");
    await key("Enter");
    expect(mock.dispatch).toHaveBeenCalledExactlyOnceWith({ type: "setModel", botId: "bot-1", selection });
  });

  it.each(["available", "unavailable"] as const)("keeps a saved retired Gemini API selection hidden when %s", async (state) => {
    const selection: ModelSelection = { instanceId: "gemini", model: "auto", mode: "automatic" };
    const retired = engine("gemini", "geminiAgent", ["auto"]);
    if (state === "unavailable") retired.snapshot = { state, cliMissing: false };
    mock.instances = [
      retired,
      engine("antigravity", "antigravityAgent", ["gemini-3.8-flash-high", "gemini-3.8-flash-low"]),
    ];
    retired.models.options[0]!.label = "Auto (recommended)";
    await mount(selection);
    const list = document.querySelector('[data-model-picker-content]')!;
    expect(list.querySelector('[data-model-row="gemini"]')).toBeNull();
    expect(list.textContent).not.toContain("Auto (recommended)");
    expect(list.textContent).toContain("Current (not in list)");
    await key("Enter");
    if (state === "available") expect(mock.dispatch).toHaveBeenCalledExactlyOnceWith({ type: "setModel", botId: "bot-1", selection });
    else expect(mock.dispatch).not.toHaveBeenCalled();
  });

  it("closes and focuses the composer on Enter for an unchanged offline selection outside the list", async () => {
    const retired = engine("gemini", "geminiAgent", ["auto"]);
    retired.snapshot = { state: "unavailable", cliMissing: false };
    mock.instances = [retired, engine("grok", "grokAgent", ["grok-4.7"])];
    const composer = document.createElement("textarea");
    composer.setAttribute("data-orbit-composer", "");
    document.body.append(composer);
    await mount({ instanceId: "gemini", model: "auto", mode: "automatic" });
    const changed = vi.fn();
    window.addEventListener("orbit:model-picker", changed);
    try {
      await key("Enter");
      await nextFrame();
      expect(mock.dispatch).not.toHaveBeenCalled();
      expect(changed).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.objectContaining({ open: false }) }));
      expect(document.activeElement).toBe(composer);
    } finally {
      window.removeEventListener("orbit:model-picker", changed);
    }
  });

  it.each(RETIRED_KINDS)("opens a bot pinned to retired %s unchanged and switches it to a kept engine", async (driverKind) => {
    const selection: ModelSelection = { instanceId: "old", model: "auto", mode: "automatic" };
    mock.instances = [
      engine("old", driverKind, ["auto"]),
      engine("antigravity", "antigravityAgent", ["gemini-4-hydrogen-high", "gemini-4-hydrogen-low"]),
    ];
    await mount(selection);
    const list = document.querySelector('[data-model-picker-content]')!;
    expect(list.querySelector('[data-model-row="old"]')).toBeNull();
    expect(list.textContent).toContain("Current (not in list)");
    expect(mock.dispatch).not.toHaveBeenCalled();
    await act(async () => document.querySelector<HTMLButtonElement>('[data-model-cell="gemini-4-hydrogen-high"]')!.click());
    await key("Enter");
    expect(mock.dispatch).toHaveBeenCalledExactlyOnceWith({
      type: "setModel", botId: "bot-1", selection: { instanceId: "antigravity", model: "gemini-4-hydrogen-high", mode: "pinned" },
    });
  });

  it("selects an existing Antigravity tier id and sends no effort value", async () => {
    const ids = ["gemini-3.8-flash-high", "gemini-3.8-flash-medium", "gemini-3.8-flash-low", "gemini-3.1-pro-high", "gemini-3.1-pro-low"];
    mock.instances = [engine("antigravity", "antigravityAgent", ids)];
    await mount({ instanceId: "antigravity", model: ids[0]!, mode: "pinned" });
    const tier = document.querySelector<HTMLButtonElement>('button[data-model-tier="gemini-3.8-flash-medium"]');
    expect(tier).not.toBeNull();
    await act(async () => tier!.click());
    await key("Enter");
    const selection = mock.dispatch.mock.calls[0]?.[0].selection;
    expect(selection).toEqual({ instanceId: "antigravity", model: ids[1], mode: "pinned" });
    expect(ids).toContain(selection.model);
    expect(selection).not.toHaveProperty("effort");
    expect(document.querySelector('[data-effort-strip]')).toBeNull();
  });

  it("round-trips a bare Codex id without encoding or replacing it", async () => {
    mock.instances = [engine("codex", "codex", ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"])];
    const selection: ModelSelection = { instanceId: "codex", model: "gpt-6.1-terra", mode: "pinned" };
    await mount(selection);
    await key("Enter");
    expect(mock.dispatch).toHaveBeenCalledExactlyOnceWith({ type: "setModel", botId: "bot-1", selection });
  });

  it("crosses from the final model into the next engine and clears unsupported effort", async () => {
    mock.instances = [
      engine("codex", "codex", ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"]),
      engine("grok", "grokAgent", ["grok-4.7", "grok-4.6"], ["low", "medium", "high"]),
    ];
    await mount({ instanceId: "codex", model: "gpt-6.1-terra", mode: "pinned", effort: "xhigh" });
    await key("ArrowDown");
    await key("ArrowDown");
    await key("Enter");
    expect(mock.dispatch).toHaveBeenCalledExactlyOnceWith({
      type: "setModel", botId: "bot-1",
      selection: { instanceId: "grok", model: "grok-4.7", mode: "pinned", effort: "high" },
    });
  });

  it("preserves a pin missing from the entire catalog", async () => {
    mock.instances = [engine("claude", "claudeAgent", ["claude-sonnet-5"])];
    const selection: ModelSelection = { instanceId: "claude", model: "retired-model-exact-id", mode: "pinned" };
    await mount(selection);
    expect(document.body.textContent).toContain("Current (not in list)");
    await key("Enter");
    expect(mock.dispatch).toHaveBeenCalledExactlyOnceWith({ type: "setModel", botId: "bot-1", selection });
  });

  it("offers only high and low for an off-list Antigravity Pro pin", async () => {
    mock.instances = [engine("antigravity", "antigravityAgent", ["gemini-3.1-pro-high", "gemini-3.1-pro-low"])];
    await mount({ instanceId: "antigravity", model: "gemini-3.1-pro-high", mode: "pinned" });
    expect(document.querySelectorAll("[data-model-tier]")).toHaveLength(2);
    expect(document.querySelector("[data-effort-strip]")).toBeNull();
    expect(document.body.textContent).not.toContain("medium");
    await act(async () => document.querySelector<HTMLButtonElement>('[data-model-tier="gemini-3.1-pro-low"]')!.click());
    await key("Enter");
    expect(mock.dispatch.mock.calls[0]?.[0].selection).toEqual({ instanceId: "antigravity", model: "gemini-3.1-pro-low", mode: "pinned" });
  });

  it("keeps a custom encoded selection intact after choosing its row", async () => {
    const codex = engine("codex", "codex", ["gpt-6.2-sol"]);
    codex.models.options.push({ id: "provider::custom-model", label: "Custom model", custom: true });
    mock.instances = [codex];
    await mount({ instanceId: "codex", model: "gpt-6.2-sol", mode: "pinned" });
    await act(async () => Array.from(document.querySelectorAll("button")).find((button) => button.textContent?.includes("Use a local model"))!.click());
    await act(async () => Array.from(document.querySelectorAll("button")).find((button) => button.textContent === "Custom model")!.click());
    expect(document.querySelector('[data-model-cell="provider::custom-model"][aria-pressed="true"]')).not.toBeNull();
    expect(mock.dispatch).not.toHaveBeenCalled();
    await key("Enter");
    expect(mock.dispatch.mock.calls[0]?.[0].selection.model).toBe("provider::custom-model");
  });

  it("cancels navigation and restores focus without dispatching", async () => {
    mock.instances = [engine("claude", "claudeAgent", ["claude-opus-5-6", "claude-sonnet-5-6"])];
    await mount({ instanceId: "claude", model: "claude-opus-5-6", mode: "pinned" }, false);
    const trigger = document.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!;
    await act(async () => { trigger.focus(); trigger.click(); });
    await key("ArrowDown");
    expect(document.querySelector('[data-model-cell="claude-sonnet-5-6"][aria-pressed="true"]')).not.toBeNull();
    await key("Escape");
    expect(mock.dispatch).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    await act(async () => trigger.click());
    expect(document.querySelector('[data-model-cell="claude-opus-5-6"][aria-pressed="true"]')).not.toBeNull();
  });

  it("opens with Alt+M and ignores Ctrl+Alt+M", async () => {
    mock.instances = [engine("grok", "grokAgent", ["grok-4.7", "grok-4.6"])];
    await mount({ instanceId: "grok", model: "grok-4.7", mode: "pinned" }, false);
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyM", altKey: true, ctrlKey: true, bubbles: true })));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyM", altKey: true, bubbles: true })));
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    await key("Escape");
    expect(mock.dispatch).not.toHaveBeenCalled();
  });

  it("ignores repeated, composing, shifted, and prevented Alt+M events", async () => {
    mock.instances = [engine("grok", "grokAgent", ["grok-4.7", "grok-4.6"])];
    await mount({ instanceId: "grok", model: "grok-4.7", mode: "pinned" }, false);
    for (const init of [
      { repeat: true },
      { isComposing: true },
      { shiftKey: true },
      { metaKey: true },
    ]) {
      const event = new KeyboardEvent("keydown", { code: "KeyM", altKey: true, bubbles: true, cancelable: true, ...init });
      await act(async () => window.dispatchEvent(event));
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    }
    const prevented = new KeyboardEvent("keydown", { code: "KeyM", altKey: true, bubbles: true, cancelable: true });
    prevented.preventDefault();
    await act(async () => window.dispatchEvent(prevented));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("opens on Option+M in a text box on a Mac, unless this keyboard types something else there", async () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    mock.instances = [engine("grok", "grokAgent", ["grok-4.7", "grok-4.6"])];
    const box = document.body.appendChild(document.createElement("textarea"));
    try {
      await mount({ instanceId: "grok", model: "grok-4.7", mode: "pinned" }, false);
      const option = (code: string, key: string) => new KeyboardEvent("keydown", { code, key, altKey: true, bubbles: true, cancelable: true });
      box.focus();
      const typed = option("KeyM", "’");
      await act(async () => box.dispatchEvent(typed));
      expect(typed.defaultPrevented).toBe(false);
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      await act(async () => box.dispatchEvent(option("KeyM", "µ")));
      const dialog = document.querySelector('[role="dialog"]')!;
      expect(dialog).not.toBeNull();
      const search = dialog.appendChild(document.createElement("input"));
      search.focus();
      for (const event of [option("KeyM", "’"), option("KeyT", "™")]) {
        await act(async () => search.dispatchEvent(event));
        expect(event.defaultPrevented).toBe(false);
      }
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
      const pressed = option("KeyM", "µ");
      await act(async () => search.dispatchEvent(pressed));
      expect(pressed.defaultPrevented).toBe(true);
      search.remove();
    } finally {
      box.remove();
      platform.mockRestore();
    }
  });

  it("focuses the visible composer after Alt+M and Enter without changing its draft or caret", async () => {
    mock.instances = [engine("grok", "grokAgent", ["grok-4.7", "grok-4.6"])];
    const composer = document.createElement("textarea");
    composer.setAttribute("data-orbit-composer", "");
    composer.value = "draft text";
    document.body.append(composer);
    composer.focus();
    composer.setSelectionRange(5, 5);
    await mount({ instanceId: "grok", model: "grok-4.7", mode: "pinned" }, false);
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyM", altKey: true, bubbles: true })));
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    await key("Enter");
    await nextFrame();
    expect(mock.dispatch).toHaveBeenCalledExactlyOnceWith({
      type: "setModel", botId: "bot-1",
      selection: { instanceId: "grok", model: "grok-4.7", mode: "pinned" },
    });
    expect(document.activeElement).toBe(composer);
    expect(composer.value).toBe("draft text");
    expect(composer.selectionStart).toBe(5);
    expect(composer.selectionEnd).toBe(5);
  });

  it("keeps a contained picker commit in the details surface", async () => {
    mock.instances = [engine("grok", "grokAgent", ["grok-4.7", "grok-4.6"])];
    const composer = document.createElement("textarea");
    composer.setAttribute("data-orbit-composer", "");
    document.body.append(composer);
    await mount({ instanceId: "grok", model: "grok-4.7", mode: "pinned" }, false, true);
    const trigger = document.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!;
    await act(async () => { trigger.focus(); trigger.click(); });
    await key("Enter");
    expect(document.activeElement).toBe(trigger);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});

describe("ModelPicker on a saved Grok 4.6", () => {
  const efforts = ["low", "medium", "high", "xhigh"] as const;
  const pressed = (selector: string) => [...document.querySelectorAll(`[role="dialog"] ${selector}[aria-pressed="true"]`)];
  const cells = (selector: string) => pressed(selector).map((item) => item.getAttribute("data-model-cell"));
  const selection: ModelSelection = { instanceId: "grok", model: "grok-4.6", mode: "pinned", effort: "high" };

  async function show(view: string, defaultOpen = true) {
    await act(async () => root?.unmount());
    document.body.replaceChildren();
    localStorage.setItem("omb-model-picker-view", view);
    await mount(selection, defaultOpen, false, "bot-1", undefined, true);
  }

  async function deliver(instances: InstanceInfo[]) {
    const bot: Bot = { id: "bot-1", threadId: "thread-1", name: "Picker", title: "", description: "", color: "green", notifications: false, unread: false, messages: [], modelSelection: selection };
    await act(async () => {
      root.render(createElement(I18nProvider, null, createElement(ModelPickerControl, {
        bot,
        store: { state: { instances, selectedId: "bot-1" }, dispatch: mock.dispatch, refreshInstances: mock.refreshInstances },
        dial: true,
      })));
    });
    await nextFrame();
    await nextFrame();
  }

  async function wide(run: () => Promise<void>) {
    vi.stubGlobal("localStorage", window.localStorage);
    const media = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      matches: !query.includes("reduce") && query.split(", ").some((part) => !part.startsWith("(max-width")),
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    }));
    try {
      await run();
    } finally {
      media.mockRestore();
      localStorage.clear();
      vi.unstubAllGlobals();
    }
  }

  const catalog = () => [engine("claude", "claudeAgent", ["claude-opus-5-6"], [...efforts, "max"]), engine("grok", "grokAgent", ["grok-4.7"], [...efforts])];

  async function expectGrokSelected(view: string, later: boolean) {
    if (later) {
      mock.instances = [];
      await show(view, false);
      await act(async () => document.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click());
      await deliver(catalog());
    } else {
      mock.instances = catalog();
      await show(view);
    }
    if (view === "dial") {
      expect(cells(".dial-card")).toEqual(["grok-4.6"]);
      return;
    }
    expect(cells("[data-model-cell]")).toEqual(["grok-4.6"]);
    expect(document.querySelector('[data-model-cell="grok-4.7"]')).not.toBeNull();
    await key("ArrowRight");
    expect(pressed("[data-picker-effort]").map((effort) => effort.getAttribute("data-picker-effort"))).toEqual(["xhigh"]);
    await key("ArrowUp");
    expect(cells("[data-model-cell]")).not.toEqual(["grok-4.6"]);
    expect(cells("[data-model-cell]")).toHaveLength(1);
  }

  it.each([
    ["dial", false], ["list", false], ["dial", true], ["list", true],
  ] as const)("keeps the saved Grok cell selected in %s (engines arrive after open: %s)", (view, later) => wide(() => expectGrokSelected(view, later)));
});

describe("ModelPicker commit and selection", () => {
  it.each(["claude", "grok"])("commits a Main-backed engine model from %s", async (from) => {
    const claude = engine("claude", "claudeAgent", ["claude-opus-5-6", "claude-sonnet-5-6"]);
    claude.snapshot.authenticated = false;
    claude.pickerSnapshot = { state: "available", authenticated: true };
    mock.instances = [claude, engine("grok", "grokAgent", ["grok-4.7"])];
    await mount({ instanceId: from, model: from === "claude" ? "claude-opus-5-6" : "grok-4.7", mode: "pinned" });
    const cell = document.querySelector<HTMLButtonElement>('[data-model-cell="claude-sonnet-5-6"]')!;
    await act(async () => cell.click());
    await key("Enter");
    expect(mock.dispatch).toHaveBeenCalledExactlyOnceWith({ type: "setModel", botId: "bot-1",
      selection: { instanceId: "claude", model: "claude-sonnet-5-6", mode: "pinned" } });
  });

  it("commits an effort-only change with Enter when the effort cell has focus", async () => {
    mock.instances = [engine("claude", "claudeAgent", ["claude-fable-5-1"], ["low", "medium", "high", "xhigh", "max"])];
    await mount({ instanceId: "claude", model: "claude-fable-5-1", mode: "pinned" });
    const medium = document.querySelector<HTMLButtonElement>('[data-picker-effort="medium"]')!;
    // A real click also moves focus onto the cell; happy-dom needs the nudge.
    await act(async () => { medium.click(); medium.focus(); });
    expect(document.querySelector('[data-picker-effort="medium"][aria-pressed="true"]')).not.toBeNull();
    await key("Enter");
    expect(mock.dispatch).toHaveBeenCalledExactlyOnceWith({
      type: "setModel", botId: "bot-1",
      selection: { instanceId: "claude", model: "claude-fable-5-1", mode: "pinned", effort: "medium" },
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("commits the keyboard selection on Enter when focus rests on another effort cell", async () => {
    mock.instances = [engine("claude", "claudeAgent", ["claude-fable-5-1"], ["low", "medium", "high", "xhigh", "max"])];
    await mount({ instanceId: "claude", model: "claude-fable-5-1", mode: "pinned" });
    const extraHigh = document.querySelector<HTMLButtonElement>('[data-picker-effort="xhigh"]')!;
    await act(async () => { extraHigh.click(); extraHigh.focus(); });
    expect(document.querySelector('[data-picker-effort="xhigh"][aria-pressed="true"]')).not.toBeNull();
    await key("ArrowLeft");
    await key("ArrowLeft");
    expect(document.querySelector('[data-picker-effort="medium"][aria-pressed="true"]')).not.toBeNull();
    expect(document.activeElement).toBe(extraHigh);
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => document.activeElement!.dispatchEvent(enter));
    expect(enter.defaultPrevented).toBe(true);
    expect(mock.dispatch).toHaveBeenCalledExactlyOnceWith({
      type: "setModel", botId: "bot-1",
      selection: { instanceId: "claude", model: "claude-fable-5-1", mode: "pinned", effort: "medium" },
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("closes on Escape even when an effort cell has focus", async () => {
    mock.instances = [engine("claude", "claudeAgent", ["claude-fable-5-1"], ["low", "medium", "high", "xhigh", "max"])];
    await mount({ instanceId: "claude", model: "claude-fable-5-1", mode: "pinned" });
    await act(async () => document.querySelector<HTMLButtonElement>('[data-picker-effort="xhigh"]')!.focus());
    await key("Escape");
    expect(mock.dispatch).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("selects on first click and commits on a second click of the model cell", async () => {
    mock.instances = [engine("claude", "claudeAgent", ["claude-opus-5-6", "claude-sonnet-5-6"])];
    await mount({ instanceId: "claude", model: "claude-opus-5-6", mode: "pinned" });
    const cell = document.querySelector<HTMLButtonElement>('[data-model-cell="claude-sonnet-5-6"]')!;
    await act(async () => cell.click());
    expect(document.querySelector('[data-model-cell="claude-sonnet-5-6"][aria-pressed="true"]')).not.toBeNull();
    expect(mock.dispatch).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () => cell.click());
    expect(mock.dispatch).toHaveBeenCalledExactlyOnceWith({
      type: "setModel", botId: "bot-1",
      selection: { instanceId: "claude", model: "claude-sonnet-5-6", mode: "pinned" },
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("selects on first click and commits on a second click of the effort cell", async () => {
    mock.instances = [engine("claude", "claudeAgent", ["claude-fable-5-1"], ["low", "medium", "high", "xhigh", "max"])];
    await mount({ instanceId: "claude", model: "claude-fable-5-1", mode: "pinned" });
    const cell = document.querySelector<HTMLButtonElement>('[data-picker-effort="medium"]')!;
    await act(async () => cell.click());
    expect(document.querySelector('[data-picker-effort="medium"][aria-pressed="true"]')).not.toBeNull();
    expect(mock.dispatch).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () => cell.click());
    expect(mock.dispatch).toHaveBeenCalledExactlyOnceWith({
      type: "setModel", botId: "bot-1",
      selection: { instanceId: "claude", model: "claude-fable-5-1", mode: "pinned", effort: "medium" },
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("labels the toggle hint in ko", async () => {
    vi.stubGlobal("localStorage", window.localStorage);
    try {
      persistPreference("ko");
      mock.instances = [engine("grok", "grokAgent", ["grok-4.7"])];
      await mount({ instanceId: "grok", model: "grok-4.7", mode: "pinned" });
      expect(document.querySelector(".model-cross-binding")?.textContent).toContain("열기/닫기");
    } finally {
      persistPreference("en");
      vi.unstubAllGlobals();
    }
  });
});
