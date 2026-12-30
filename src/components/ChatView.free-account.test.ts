// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { applyLocale } from "@/lib/i18n";
import { saveModelPickerView, type ModelPickerView } from "@/lib/model-picker-view";
import { applySkin } from "@/lib/skins";
import { StoreProvider, useStore, type Bot, type InstanceInfo } from "@/state/store";

import { useChatNoticeHistory } from "./ChatNotice";
import { ChatView } from "./ChatView";

const free: InstanceInfo = {
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude",
  snapshot: { state: "available", authenticated: true, authChecked: true, account: "me@example.test", reason: "inactive_subscription" },
  models: { default: "claude-opus-5-6", options: [{ id: "claude-opus-5-6", label: "Claude Opus 5.6" }, { id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6" }] },
  capabilities: { effortLevels: ["low", "medium", "high"] },
  install: { login: { args: ["login"] } },
  accountOf: "claude", accountMain: true, accountState: "ready",
};
const codex: InstanceInfo = {
  ...free, instanceId: "codex", accountOf: "codex", driverKind: "codex", displayName: "Codex",
  snapshot: { state: "available", authenticated: true, authChecked: true, account: "me@example.test" },
  models: { default: "gpt-6.3-astra", options: [{ id: "gpt-6.3-astra", label: "Astra" }] },
};
const bot: Bot = {
  id: "a", threadId: "thread-a", name: "Scout", title: "", description: "", color: "blue", notifications: false, unread: false, busy: false, activity: "idle", cwd: "/repo",
  modelSelection: { instanceId: "claude", model: "claude-opus-5-6", effort: "high", mode: "pinned" },
  messages: [{ id: "q", at: Date.UTC(2026, 10, 17, 7), role: "user", kind: "text", text: "Hi" }],
};

let unmount: (() => Promise<void>) | null = null;
afterEach(async () => {
  await unmount?.();
  unmount = null;
  localStorage.clear();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function show(instances: InstanceInfo[], current: Bot = bot) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  applyLocale("en");
  applySkin("precision");
  const request = vi.fn((_url: string, _init?: RequestInit) => new Promise<Response>(() => {}));
  vi.stubGlobal("fetch", request);
  let stream: { onopen?: () => void };
  vi.stubGlobal("EventSource", class { onopen?: () => void; constructor() { stream = this; } close() {} });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  let store: ReturnType<typeof useStore>;
  function Harness() {
    store = useStore();
    useChatNoticeHistory(store.state);
    return createElement(ChatView, { bot: store.state.bots.find((row) => row.id === current.id) ?? current });
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  unmount = () => act(async () => root.unmount());
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Harness))));
  await act(async () => {
    store.dispatch({ type: "instances", instances });
    stream!.onopen!();
    store.dispatch({ type: "hydrate", bots: [current], groups: [], sidebarOrder: { sectionOrder: [], itemOrder: {} } });
  });
  const posts = () => request.mock.calls.filter(([, init]) => init?.method && init.method !== "GET").map(([url, init]) => `${init!.method} ${url} ${String(init!.body ?? "").slice(0, 160)}`);
  return { host, posts };
}

async function send(host: HTMLElement) {
  const input = host.querySelector<HTMLTextAreaElement>("[data-orbit-composer]")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "Water the plants please");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
  return input;
}

it("keeps the words in the box when the only Claude has no plan", async () => {
  const { host, posts } = await show([free]);
  expect((await send(host)).value).toBe("Water the plants please");
  expect(posts().filter((row) => row.includes("/messages"))).toEqual([]);
});

it("says why again when Send is pressed after its note was closed", async () => {
  const { host, posts } = await show([free]);
  const told = () => host.textContent!.includes("paid Claude account");
  expect(told()).toBe(true);
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]')!.click());
  expect(told()).toBe(false);
  expect((await send(host)).value).toBe("Water the plants please");
  expect(told()).toBe(true);
  expect(posts().filter((row) => row.includes("/messages"))).toEqual([]);
});

it.each<[string, Bot]>([
  ["another AI can answer", bot],
  ["the bot runs on another AI", { ...bot, modelSelection: { instanceId: "codex", model: "gpt-6.3-astra", mode: "pinned" } }],
])("sends without a Claude plan when %s", async (_why, current) => {
  const { host, posts } = await show([free, codex], current);
  expect((await send(host)).value).toBe("");
  expect(posts().filter((row) => row.includes("/messages"))).toHaveLength(1);
});

const PAID = "Needs a paid Claude account.";
const places = (dialog: Element) => [...dialog.querySelectorAll("*")].filter((el) =>
  [...el.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent!.includes(PAID)) && !el.closest('.sr-only, [aria-hidden="true"], [hidden]'));

it.each(["list", "dial", "quick", "chart"] as const)("says once that Claude needs a paid account in the %s", async (view: ModelPickerView) => {
  vi.spyOn(window, "matchMedia").mockImplementation((media: string) => ({ matches: media.split(", ").some((part) => part.includes("fine") && !part.includes("max-width")), media, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }));
  const { host } = await show([free]);
  saveModelPickerView(view);
  await act(async () => {});
  const chip = [...host.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="dialog"]')].find((button) => !button.hasAttribute("data-picker-style-button") && /Opus/.test(button.textContent + (button.getAttribute("aria-label") ?? "") + (button.title ?? "")));
  await act(async () => chip!.click());
  const dialog = await vi.waitFor(() => {
    const found = document.querySelector<HTMLElement>("[data-model-picker-content], [data-quick-model-picker], [data-model-dial]");
    if (!found) throw new Error("no picker");
    return found;
  });
  await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
  expect(places(dialog).length).toBeLessThanOrEqual(1);
});
