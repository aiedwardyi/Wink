// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { applyLocale } from "@/lib/i18n";
import { applySkin } from "@/lib/skins";
import * as stats from "@/lib/usage-stats";
import { StoreProvider, useStore, type Bot, type InstanceInfo } from "@/state/store";

import { ChatView } from "./ChatView";

// SAFETY: React reads this flag off globalThis at act() time; the DOM lib does not declare it.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const base: InstanceInfo = {
  instanceId: "claude",
  driverKind: "claudeAgent",
  displayName: "Claude",
  snapshot: { state: "available", authenticated: false, authChecked: true },
  models: { default: "claude-opus", options: [{ id: "claude-opus", label: "Claude Opus" }] },
};

const main: InstanceInfo = {
  ...base,
  instanceId: "acct_main",
  accountOf: "claude",
  accountMain: true,
  accountState: "ready",
  snapshot: { state: "available", authenticated: true, authChecked: true, account: "me@example.com" },
};

const bot: Bot = {
  id: "a",
  threadId: "thread-a",
  name: "NBS",
  title: "",
  description: "",
  color: "blue",
  notifications: false,
  unread: false,
  busy: false,
  activity: "idle",
  cwd: "/repo",
  modelSelection: { instanceId: "claude", model: "claude-opus", effort: "high" },
  messages: [{ id: "q", at: Date.UTC(2026, 10, 17, 7) - 60_000, role: "user", kind: "text", text: "Hi" }],
};

const SIGN_IN = "NBS can answer once you're signed in.";

const agy: InstanceInfo = {
  instanceId: "antigravity",
  driverKind: "antigravityAgent",
  displayName: "Gemini",
  snapshot: { state: "available", authenticated: false, authChecked: true },
  models: { default: "gemini-4-hydrogen-medium", options: [{ id: "gemini-4-hydrogen-medium", label: "Hydrogen" }] },
};

const keyBot = (dismissed: boolean): Bot => ({
  ...bot,
  modelSelection: { instanceId: "antigravity", model: "gemini-4-hydrogen-medium", effort: "high" },
  messages: [...bot.messages, { id: "key", at: Date.UTC(2026, 10, 17, 7), role: "bot", kind: "secret", secret: {
    target: "geminiApiKey", label: "Gemini API Key", description: "", placeholder: "", helpUrl: "https://aistudio.google.com/api-keys", requestKey: "call-key-1", ...(dismissed && { dismissed }),
  } }],
});

async function renderKeyMode(dismissed: boolean) {
  const view = await render(keyBot(dismissed), [agy]);
  await act(async () => view.dispatch({ type: "configStatus", config: { gemini: { configured: false, chatAuth: "key" } } as never }));
  return view.host;
}

let unmount: (() => Promise<void>) | null = null;

afterEach(async () => {
  await unmount?.();
  unmount = null;
  applySkin("precision");
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function render(bot: Bot, instances: InstanceInfo[]) {
  applyLocale("en");
  applySkin("precision");
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
  vi.stubGlobal("EventSource", class {
    close() {}
  });
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  let store: ReturnType<typeof useStore>;
  function Harness() {
    store = useStore();
    return createElement(ChatView, { bot });
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Harness))));
  await act(async () => store.dispatch({ type: "instances", instances }));
  return { host, dispatch: store!.dispatch };
}

describe("ChatView sign-in card follows the account the bot runs on", () => {
  it.each([true, false])("keeps the cloud sign-in card off a configured provider (loopback %s)", async (loopback) => {
    const model = "llamacpp::qwen";
    const codex = { ...base, instanceId: "codex", driverKind: "codex",
      models: { default: model, options: [], providerLoopback: { llamacpp: loopback } } };
    const { host } = await render({ ...bot, messages: [], modelSelection: { mode: "automatic", instanceId: "codex", model } }, [codex]);
    expect(host.querySelector("[data-sign-in-card]")).toBeNull();
  });

  it.each([false, true])("uses Main's sign-in for a protected Codex provider (authenticated %s)", async (authenticated) => {
    const model = "llamacpp::qwen";
    const codex = { ...base, instanceId: "codex", driverKind: "codex", displayName: "Codex",
      snapshot: { ...base.snapshot, authenticated: !authenticated },
      models: { default: model, options: [], providerLoopback: { llamacpp: false } } };
    const routed = { ...codex, instanceId: "acct_main", accountOf: "codex", accountMain: true,
      snapshot: { ...base.snapshot, authenticated },
      models: { ...codex.models, openAIAuthProviders: ["llamacpp"] } };
    const { host } = await render({ ...bot, messages: [], modelSelection: { mode: "automatic", instanceId: "codex", model } }, [codex, routed]);
    expect(!!host.querySelector("[data-sign-in-card] [data-sign-in]")).toBe(!authenticated);
  });

  it("hides the card when the base profile is signed out but Main is signed in", async () => {
    const { host } = await render(bot, [base, main]);
    expect(host.textContent).not.toContain(SIGN_IN);
  });

  it("hides the card when only spare accounts are signed out", async () => {
    const spare = (instanceId: string, authenticated: boolean): InstanceInfo => ({ ...main, instanceId, accountMain: false, snapshot: { state: "available", authenticated, authChecked: true } });
    const { host } = await render(bot, [base, spare("acct_getwinkdev", true), spare("acct_spare_out", false), main]);
    expect(host.textContent).not.toContain(SIGN_IN);
  });

  it("hides the card while the bot is mid-turn", async () => {
    const { host } = await render({ ...bot, busy: true, activity: "working" }, [base]);
    expect(host.textContent).not.toContain(SIGN_IN);
  });

  it("shows the card when Main itself is signed out", async () => {
    const { host } = await render(bot, [{ ...base, snapshot: { ...main.snapshot } }, { ...main, snapshot: { state: "available", authenticated: false, authChecked: true } }]);
    expect(host.textContent).toContain(SIGN_IN);
  });

  it("shows the card for a signed-out engine with no accounts", async () => {
    const { host } = await render(bot, [base]);
    expect(host.textContent).toContain(SIGN_IN);
  });
});

describe("ChatView Gemini key card", () => {
  it("shows one key card when the chat already asks for the key", async () => {
    const host = await renderKeyMode(false);
    expect(host.querySelectorAll("[data-get-key]")).toHaveLength(1);
    expect(host.querySelector("[data-gemini-key]")).toBeNull();
  });

  it("answers a refused key with a plain line and the one key card, not a Google sign-in", async () => {
    const refused: Bot = { ...keyBot(true), messages: [...keyBot(true).messages, {
      id: "refused", at: Date.UTC(2026, 10, 17, 8), role: "bot", kind: "activity",
      tool: { name: "error: Google did not accept the saved Gemini API key.", ok: false, signIn: true },
    }] };
    const view = await render(refused, [agy]);
    await act(async () => view.dispatch({ type: "configStatus", config: { gemini: { configured: true, chatAuth: "key" } } as never }));
    expect(view.host.textContent).toContain("Google didn't accept the saved Gemini key. You can paste a new key in Settings > AI apps.");
    expect(view.host.querySelector("[data-sign-in-card]")).toBeNull();
    expect(view.host.querySelectorAll("[data-get-key]")).toHaveLength(1);
    expect(view.host.querySelector("[data-gemini-key] [data-get-key]")).not.toBeNull();
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/api/instances?refresh=1"))).toBe(true);
  });

  it("docks the key form after a restart while the chat's last line is the refused key", async () => {
    const refused: Bot = { ...keyBot(true), messages: [...keyBot(true).messages, {
      id: "refused", at: Date.UTC(2026, 10, 17, 8), role: "bot", kind: "activity",
      tool: { name: "error: Google did not accept the saved Gemini API key.", ok: false, signIn: true },
    }] };
    // a fresh instance after restart reads the saved key as signed in
    const view = await render(refused, [{ ...agy, snapshot: { state: "available", authenticated: true, authChecked: true } }]);
    await act(async () => view.dispatch({ type: "configStatus", config: { gemini: { configured: true, chatAuth: "key" } } as never }));
    expect(view.host.querySelectorAll("[data-gemini-key]")).toHaveLength(1);
    expect(view.host.querySelector("[data-sign-in-card]")).toBeNull();

    const status = { gemini: { configured: true, chatAuth: "key" } };
    const fetch = vi.fn(async (url: string, init?: RequestInit) => Response.json(url.includes("/api/credentials") ? { saved: true, config: status }
      : url.includes("/api/instances") ? { instances: [{ ...agy, snapshot: { state: "available", authenticated: true, authChecked: true } }] } : init?.method === "PUT" ? status : {}));
    vi.stubGlobal("fetch", fetch);
    const input = view.host.querySelector<HTMLInputElement>("[data-gemini-key] input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "fake-new-key");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const press = vi.spyOn(stats, "trackButton");
    await act(async () => [...view.host.querySelectorAll<HTMLButtonElement>("[data-gemini-key] button")].find((button) => /Save/.test(button.textContent!))!.click());
    expect(fetch.mock.calls.some(([url, init]) => String(url).endsWith("/api/bots/a/messages/q/edit") && init?.body === JSON.stringify({ text: "Hi" }))).toBe(true);
    // The key card's Save automatically reruns the question. Nobody clicked Retry.
    expect(press.mock.calls.map(([name]) => name)).not.toContain("retry");
  });

  it("docks the key card once the chat's own card is closed", async () => {
    const host = await renderKeyMode(true);
    expect(host.querySelectorAll("[data-get-key]")).toHaveLength(1);
    expect(host.querySelector("[data-gemini-key] [data-get-key]")).not.toBeNull();
  });

  it("docks the key card when the key was asked again and the newer box was dismissed", async () => {
    const asked = keyBot(true);
    const newer = asked.messages.at(-1)!;
    const older = { ...newer, id: "key-older", at: newer.at - 1, secret: { ...newer.secret!, dismissed: undefined, retired: true } };
    const view = await render({ ...asked, messages: [...asked.messages.slice(0, -1), older, newer] }, [agy]);
    await act(async () => view.dispatch({ type: "configStatus", config: { gemini: { configured: false, chatAuth: "key" } } as never }));
    expect(view.host.querySelectorAll("[data-get-key]")).toHaveLength(1);
    expect(view.host.querySelector("[data-gemini-key] [data-get-key]")).not.toBeNull();
  });
});
