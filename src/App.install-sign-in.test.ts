// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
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

// Install Claude from the first screen; on a Mac its window installs, then goes on to sign in.
async function installThenSignInPending(bots: Bot[], platform = "darwin") {
  localStorage.setItem("omb-onboarding-done", "true");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const fetchMock = vi.fn((url: string, _init?: RequestInit) => url.includes("/sign-in") ? Promise.resolve(Response.json({})) : new Promise<Response>(() => {}));
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("EventSource", class { onmessage = null; close = vi.fn(); });
  Object.assign(window, { ogb: { platform, openEngineInstall: vi.fn(async () => "running") } });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(App)));
  await act(async () => {
    store.dispatch!({ type: "instances", instances: [claude({ state: "unavailable" })] });
    store.dispatch!({ type: "connected", value: true });
    store.dispatch!({ type: "hydrate", bots, groups: [], computerControl: {}, sidebarOrder: { sectionOrder: [], itemOrder: {} } });
  });
  const install = await vi.waitFor(() => {
    const button = host.querySelector<HTMLButtonElement>('[data-engine-connect="claude"] button:not(:disabled)');
    expect(button).not.toBeNull();
    return button!;
  });
  await act(async () => install.click());
  expect(window.ogb!.openEngineInstall).toHaveBeenCalledWith("claude");
  await act(async () => store.dispatch!({ type: "instances", instances: [claude({ state: "available", authenticated: false })] }));
  const cleanup = async () => {
    // The pending window sign-in is module state; finishing it keeps it out of the next test.
    await act(async () => store.dispatch!({ type: "instances", instances: [claude({ state: "available", authenticated: true })] }));
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    Object.assign(window, { ogb: undefined });
    store.dispatch = null;
  };
  return { host, fetchMock, cleanup };
}

describe("a sign-in the install window already opened", () => {
  it("holds Name your bot until it finishes, and Esc closes the sheet meanwhile", async () => {
    const { host, cleanup } = await installThenSignInPending([]);
    try {
      expect(host.textContent).not.toContain("Name your bot");
      expect(host.textContent).toContain("Connect an AI");
      await act(async () => store.dispatch!({ type: "newBot" }));
      const dialog = await vi.waitFor(() => {
        const sheet = host.querySelector<HTMLElement>('[aria-labelledby="create-bot-title"]');
        expect(sheet).not.toBeNull();
        return sheet!;
      });
      await act(async () => { dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
      await vi.waitFor(() => expect(host.querySelector('[role="dialog"][aria-labelledby="create-bot-title"]')).toBeNull());
      await act(async () => store.dispatch!({ type: "instances", instances: [claude({ state: "available", authenticated: true })] }));
      await vi.waitFor(() => expect(host.textContent).toContain("Name your bot"));
    } finally {
      await cleanup();
    }
  });

  it("points the chat's sign-in at that window instead of starting a second one", async () => {
    const { host, fetchMock, cleanup } = await installThenSignInPending([bot]);
    try {
      const card = await vi.waitFor(() => {
        const found = host.querySelector("[data-sign-in-card]");
        expect(found).not.toBeNull();
        return found!;
      });
      expect(card.textContent).toContain("Finish in the window that opened.");
      expect(card.querySelector("[data-sign-in]")).toBeNull();
      expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/sign-in"))).toEqual([]);
    } finally {
      await cleanup();
    }
  });

  it("on Windows leaves the sign-in to the chat's one-click button", async () => {
    const { host, cleanup } = await installThenSignInPending([bot], "win32");
    try {
      const card = await vi.waitFor(() => {
        const found = host.querySelector("[data-sign-in-card]");
        expect(found).not.toBeNull();
        return found!;
      });
      expect(card.textContent).not.toContain("Finish in the window that opened.");
      expect(card.querySelector("[data-sign-in]")).not.toBeNull();
    } finally {
      await cleanup();
    }
  });

  it("on Windows keeps the first bot's installed engine on Connect until sign-in is verified", async () => {
    const { host, cleanup } = await installThenSignInPending([], "win32");
    try {
      expect(host.textContent).not.toContain("Name your bot");
      expect(host.querySelector('[data-engine-connect="claude"] [data-sign-in]')).not.toBeNull();
      await act(async () => store.dispatch!({ type: "instances", instances: [claude({ state: "available", authenticated: true })] }));
      await vi.waitFor(() => expect(host.textContent).toContain("Name your bot"));
    } finally {
      await cleanup();
    }
  });

  it("lets a first Windows bot use an explicitly selected local model", async () => {
    const { host, fetchMock, cleanup } = await installThenSignInPending([], "win32");
    try {
      const available = claude({ state: "available", authenticated: false });
      available.models.options = [{ id: "local-model", label: "Local Model", custom: true }];
      await act(async () => store.dispatch!({ type: "instances", instances: [available] }));
      const local = [...host.querySelectorAll("button")].find((button) => button.textContent === "Use a local model (1 available)")!;
      await act(async () => local.click());
      const select = await vi.waitFor(() => {
        const field = host.querySelector<HTMLSelectElement>("#create-bot-local-model");
        expect(field).not.toBeNull();
        return field!;
      });
      const submit = host.querySelector<HTMLButtonElement>('[aria-labelledby="create-bot-title"] button[type="submit"]')!;
      expect(submit.disabled).toBe(true);
      await act(async () => {
        select.value = select.options[1]!.value;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await act(async () => submit.click());
      const request = fetchMock.mock.calls.find(([path, init]) => path === "/api/bots" && init?.method === "POST");
      expect(JSON.parse(String(request?.[1]?.body)).modelSelection).toEqual({ mode: "pinned", instanceId: "claude", model: "local-model" });
    } finally {
      await cleanup();
    }
  });
});
