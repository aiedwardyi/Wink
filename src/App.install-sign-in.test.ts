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
  expect(window.ogb!.openEngineInstall).toHaveBeenCalledWith("claude", undefined, expect.stringMatching(/^[0-9a-f]{32}$/));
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

async function chooseProviderModel(host: HTMLElement, label = "Use a local model (1 available)") {
  const action = [...host.querySelectorAll("button")].find((button) => button.textContent === label);
  expect(action).toBeDefined();
  await act(async () => action!.click());
  const select = await vi.waitFor(() => {
    const field = host.querySelector<HTMLButtonElement>('[aria-labelledby="create-bot-title"] button[aria-haspopup="menu"]');
    expect(field).not.toBeNull();
    expect(field?.getAttribute("aria-label")).toBe(label);
    return field!;
  });
  const submit = host.querySelector<HTMLButtonElement>('[aria-labelledby="create-bot-title"] button[type="submit"]')!;
  expect(submit.disabled).toBe(true);
  await act(async () => select.click());
  const menu = document.getElementById(select.getAttribute("aria-controls")!)!;
  const options = menu.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]');
  expect(options[0]?.getAttribute("aria-checked")).toBe("true");
  await act(async () => options[1]!.click());
  return submit;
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

  it("keeps the Windows sign-in action and explains a free Claude plan", async () => {
    const { host, cleanup } = await installThenSignInPending([], "win32");
    try {
      await act(async () => store.dispatch!({ type: "instances", instances: [
        claude({ state: "available", authenticated: true, reason: "inactive_subscription" }),
      ] }));
      const row = host.querySelector('[data-engine-connect="claude"]');
      expect(row?.textContent ?? "").toContain("This Claude account needs a paid plan.");
      expect(row?.querySelector("[data-sign-in]")).toBeTruthy();
      expect(host.textContent).not.toContain("Name your bot");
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

  it("offers sign-in in a second bot's empty automatic chat until an engine is confirmed", async () => {
    const { host, fetchMock, cleanup } = await installThenSignInPending([bot], "win32");
    try {
      const second: Bot = {
        ...bot, id: "second", threadId: "thread-second", name: "Second",
        modelSelection: { mode: "automatic", instanceId: "", model: "" },
      };
      fetchMock.mockImplementation((url, init) => url === "/api/bots" && init?.method === "POST"
        ? Promise.resolve(Response.json({ bot: second })) : new Promise<Response>(() => {}));
      await act(async () => store.dispatch!({ type: "newBot" }));
      const submit = await vi.waitFor(() => {
        const button = host.querySelector<HTMLButtonElement>('[aria-labelledby="create-bot-title"] button[type="submit"]');
        expect(button).not.toBeNull();
        return button!;
      });
      await act(async () => submit.click());
      await vi.waitFor(() => expect(host.querySelector("[data-sign-in-card]")?.textContent).toContain("Second"));
      expect(host.querySelectorAll("[data-sign-in-card] [data-sign-in]")).toHaveLength(1);
      await act(async () => store.dispatch!({ type: "instances", instances: [claude({ state: "available", authenticated: true })] }));
      await vi.waitFor(() => expect(host.querySelector("[data-sign-in-card]")).toBeNull());
    } finally {
      await cleanup();
    }
  });

  it("offers inline verification for a saved automatic bot with unknown subscription status", async () => {
    const saved: Bot = { ...bot, modelSelection: { mode: "automatic", instanceId: "claude", model: "claude-sonnet-5-5" } };
    const { host, fetchMock, cleanup } = await installThenSignInPending([saved], "win32");
    try {
      const unknown = claude({ state: "available", authChecked: true });
      await act(async () => store.dispatch!({ type: "instances", instances: [unknown] }));
      const action = await vi.waitFor(() => {
        const button = host.querySelector<HTMLButtonElement>("[data-sign-in-card] [data-sign-in]");
        expect(button).not.toBeNull();
        return button!;
      });
      await act(async () => action.click());
      expect(fetchMock.mock.calls.some(([url, init]) => url === "/api/instances/claude/sign-in" && init?.method === "POST")).toBe(true);
      await act(async () => store.dispatch!({ type: "instances", instances: [claude({ state: "available", authenticated: true })] }));
      await vi.waitFor(() => expect(host.querySelector("[data-sign-in-card]")).toBeNull());
    } finally {
      await cleanup();
    }
  });

  it("routes sidebar New Bot to Connect when no local model is available", async () => {
    const { host, cleanup } = await installThenSignInPending([], "win32");
    try {
      await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="New or share"]')!.click());
      await act(async () => host.querySelector<HTMLButtonElement>("[data-new-menu] button")!.click());
      const signIn = host.querySelector('[data-engine-connect="claude"] [data-sign-in]');
      expect(signIn).not.toBeNull();
      expect(document.activeElement === signIn).toBe(true);
      expect(host.querySelector("#create-bot-title")).toBeNull();
      await act(async () => store.dispatch!({ type: "instances", instances: [claude({ state: "available", authenticated: true })] }));
      await vi.waitFor(() => expect(host.textContent).toContain("Name your bot"));
    } finally {
      await cleanup();
    }
  });

  it.each([true, false, undefined])("offers only the built-in default when Claude runs locally (loopback %s)", async (baseUrlLoopback) => {
    const { host, fetchMock, cleanup } = await installThenSignInPending([], "win32");
    try {
      const available = claude({ state: "available", authenticated: false });
      const model = "claude-sonnet-5-5";
      available.models = { default: model, baseUrlLoopback, options: [
        { id: "claude-opus-5-5", label: "Opus" }, { id: model, label: "Sonnet" },
      ] };
      await act(async () => store.dispatch!({ type: "instances", instances: [available] }));
      if (!baseUrlLoopback) {
        expect(host.textContent).not.toContain("Use a local model");
        expect(host.querySelector('[data-engine-connect="claude"] [data-sign-in]')).not.toBeNull();
        return;
      }
      const submit = await chooseProviderModel(host);
      await act(async () => submit.click());
      const request = fetchMock.mock.calls.find(([path, init]) => path === "/api/bots" && init?.method === "POST");
      expect(JSON.parse(String(request?.[1]?.body))).toMatchObject({
        modelSelection: { mode: "pinned", instanceId: "claude", model }, requireAvailableModel: true,
      });
    } finally {
      await cleanup();
    }
  });

  it("does not offer a remote Codex custom model as local on Connect", async () => {
    const { host, cleanup } = await installThenSignInPending([], "win32");
    try {
      const remote = {
        ...claude({ state: "available", authenticated: false }), instanceId: "codex", driverKind: "codex", displayName: "Codex",
        models: { default: "openai::test-remote", options: [{ id: "openai::test-remote", label: "Remote", custom: true }] },
      };
      await act(async () => store.dispatch!({ type: "instances", instances: [remote] }));
      expect(host.textContent).not.toContain("Use a local model");
      expect(host.textContent).not.toContain("Use a configured Codex provider");
      expect(host.querySelector('[data-engine-connect="codex"] [data-sign-in]')).not.toBeNull();
    } finally {
      await cleanup();
    }
  });

  it.each([
    ["first", "local"], ["second", "local"], ["first", "LAN"], ["second", "LAN"],
  ])("uses the %s Windows bot's configured %s Codex model", async (position, destination) => {
    const first = position === "first";
    const lan = destination === "LAN";
    const provider = first || lan ? "llamacpp" : "ollama";
    const model = `${provider}::qwen`;
    const saved: Bot = { ...bot, modelSelection: { mode: "pinned", instanceId: "codex", model } };
    const { host, fetchMock, cleanup } = await installThenSignInPending(first ? [] : [saved], "win32");
    try {
      const codex = {
        ...claude({ state: "available", authenticated: false }), instanceId: "codex", driverKind: "codex", displayName: "Codex",
        models: { default: model, options: [{ id: model, label: "qwen (Local Llama)", custom: true }], providerLoopback: { [provider]: !lan } },
      };
      await act(async () => store.dispatch!({ type: "instances", instances: [codex] }));
      if (first && lan) {
        expect(host.textContent).not.toContain("Use a local model");
        await chooseProviderModel(host, "Use a configured Codex provider");
        expect(host.querySelector('[aria-labelledby="create-bot-title"] button[aria-haspopup="menu"]')?.textContent).toContain("llamacpp");
      } else if (first) await chooseProviderModel(host);
      else await act(async () => store.dispatch!({ type: "newBot" }));
      const submit = await vi.waitFor(() => {
        const button = host.querySelector<HTMLButtonElement>('[aria-labelledby="create-bot-title"] button[type="submit"]');
        expect(button).not.toBeNull();
        return button!;
      });
      await act(async () => submit.click());
      const request = fetchMock.mock.calls.find(([path, init]) => path === "/api/bots" && init?.method === "POST");
      expect(JSON.parse(String(request?.[1]?.body)).modelSelection).toEqual({ mode: first ? "pinned" : "automatic", instanceId: "codex", model });
    } finally {
      await cleanup();
    }
  });

  it.each(["unchanged", "signed in elsewhere", "model removed", "loopback URL"])("keeps a first Windows bot's local choice with the fleet %s", async (change) => {
    const { host, fetchMock, cleanup } = await installThenSignInPending([], "win32");
    try {
      const available = claude({ state: "available", authenticated: false });
      const model = change === "loopback URL" ? "qwen" : "ollama::qwen";
      if (change === "loopback URL") available.models.baseUrlLoopback = true;
      available.models.options = [{ id: model, label: "Local Model", custom: true }];
      await act(async () => store.dispatch!({ type: "instances", instances: [available] }));
      const submit = await chooseProviderModel(host);
      if (change === "signed in elsewhere" || change === "model removed") {
        const codex = {
          ...claude({ state: "available", authenticated: true }), instanceId: "codex", driverKind: "codex", displayName: "Codex",
          models: { default: "gpt-fake-default", options: [] },
        };
        const instances = change === "model removed" ? [codex] : [available, codex];
        await act(async () => store.dispatch!({ type: "instances", instances }));
        if (change === "model removed") {
          expect(submit.disabled).toBe(true);
          await act(async () => { submit.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
          expect(fetchMock.mock.calls.some(([path]) => path === "/api/bots")).toBe(false);
          await act(async () => store.dispatch!({ type: "instances", instances: [available, codex] }));
          expect(host.querySelector('[aria-labelledby="create-bot-title"] button[aria-haspopup="menu"]')?.textContent).toBe("Choose model");
          expect(submit.disabled).toBe(true);
          return;
        }
      }
      await act(async () => submit.click());
      const request = fetchMock.mock.calls.find(([path, init]) => path === "/api/bots" && init?.method === "POST");
      expect(JSON.parse(String(request?.[1]?.body)).modelSelection).toEqual({ mode: "pinned", instanceId: "claude", model });
    } finally {
      await cleanup();
    }
  });
});
