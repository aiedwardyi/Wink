// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { isPhone } from "@/lib/phone-swipe";
import type { Bot, InstanceInfo, useStore } from "@/state/store";

const store = vi.hoisted(() => ({ dispatch: null as ReturnType<typeof useStore>["dispatch"] | null }));
vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  return { ...actual, useStore: () => {
    const value = actual.useStore();
    store.dispatch = value.dispatch;
    return value;
  } };
});

import App from "./App";

const claude = (snapshot: InstanceInfo["snapshot"]): InstanceInfo => ({
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", snapshot, models: { default: "default", options: [] },
  install: { command: { win32: "install-claude", darwin: "install-claude" }, signInCommand: "claude auth login", login: { args: ["auth", "login"] } },
});

const bot: Bot = {
  id: "sky", threadId: "thread-sky", name: "Sky", title: "", description: "", notifications: false, color: "blue",
  unread: false, busy: false, activity: "idle", messages: [], modelSelection: { instanceId: "claude", model: "default" },
};

const loaded = vi.hoisted(() => ({ terminal: vi.fn(), code: vi.fn(), folders: vi.fn() }));
vi.mock("@/components/TerminalWorkspace", () => {
  loaded.terminal();
  return { TerminalWorkspace: () => null };
});
vi.mock("@/components/CodePane", () => {
  loaded.code();
  return { CodePane: () => null };
});
vi.mock("@/components/FoldersPane", () => {
  loaded.folders();
  return { FoldersPane: () => null };
});

function idle() {
  const slots = new Map<number, IdleRequestCallback>();
  let id = 0;
  vi.stubGlobal("requestIdleCallback", (run: IdleRequestCallback) => {
    slots.set(++id, run);
    return id;
  });
  vi.stubGlobal("cancelIdleCallback", (key: number) => slots.delete(key));
  return (budget: number) => {
    const batch = Array.from(slots);
    slots.clear();
    for (const [, run] of batch) run({ didTimeout: budget === 0, timeRemaining: () => budget });
    return batch.length;
  };
}

it("prepares the terminal tab on an idle desktop", async () => {
  localStorage.setItem("omb-onboarding-done", "true");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
  vi.stubGlobal("EventSource", class { onmessage = null; close = vi.fn(); });
  Object.assign(window, { ogb: { platform: "win32", terminal: { readBot: vi.fn(async () => ({ panes: [] })), onData: () => () => {}, onExit: () => () => {} } } });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const run = idle();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(App)));
    await act(async () => {
      store.dispatch!({ type: "instances", instances: [claude({ state: "available", authenticated: true })] });
      store.dispatch!({ type: "connected", value: true });
      store.dispatch!({ type: "hydrate", bots: [bot], groups: [], computerControl: {}, sidebarOrder: { sectionOrder: [], itemOrder: {} } });
    });
    expect(document.visibilityState).toBe("visible");
    expect(isPhone()).toBe(false);
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    for (let i = 0; i < 50; i++) {
      let used = 0;
      await act(async () => {
        used = run(40);
        await vi.dynamicImportSettled();
      });
      if (!used) break;
    }
    expect(loaded.code).toHaveBeenCalled();
    expect(loaded.folders).toHaveBeenCalled();
    expect.soft(loaded.terminal).toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    delete window.ogb;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    localStorage.clear();
  }
});
