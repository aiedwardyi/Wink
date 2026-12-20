import "./ProfileFields.test-dom.ts";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import type { Bot, InstanceInfo, ModelSelection } from "@/state/store";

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

async function wide(run: () => Promise<void>) {
  vi.stubGlobal("localStorage", window.localStorage);
  const media = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
    matches: query.split(", ").includes("(pointer: fine)"),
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

it.each([
  ["list", "claude-sonnet-5-5"],
  ["dial", "claude-sonnet-5-5"],
  ["list", "claude-fable-5"],
  ["dial", "claude-fable-5"],
])("dismisses an unchanged offline pick in %s for %s", async (view, model) => {
  await wide(async () => {
    localStorage.setItem("omb-model-picker-view", view);
    const claude = engine("claude", "claudeAgent", ["claude-sonnet-5-5", "claude-fable-5"], ["low", "medium", "high"]);
    claude.snapshot = { state: "unavailable", cliMissing: false };
    mock.instances = [claude, engine("grok", "grokAgent", ["grok-4.7"])];
    const composer = document.createElement("textarea");
    composer.setAttribute("data-orbit-composer", "");
    document.body.append(composer);
    const selection: ModelSelection = { instanceId: "claude", model, mode: "pinned" };
    if (model === "claude-sonnet-5-5") selection.effort = "high";
    await mount(selection, true, false, "bot-1", undefined, true);
    expect(Boolean(document.querySelector(".dial-stage"))).toBe(view === "dial");
    expect(document.activeElement?.getAttribute("role")).toBe("dialog");
    if (view === "list" && model === "claude-fable-5") expect(document.body.textContent).toContain("Current (not in list)");
    const changed = vi.fn();
    window.addEventListener("orbit:model-picker", changed);
    try {
      await key("Enter");
      await nextFrame();
      expect(mock.dispatch).not.toHaveBeenCalled();
      expect.soft(changed).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.objectContaining({ open: false }) }));
      expect(document.activeElement === composer).toBe(true);
    } finally {
      window.removeEventListener("orbit:model-picker", changed);
    }
  });
});
