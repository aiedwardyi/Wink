// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import type { StartLine } from "@/lib/start-flow";
import { StoreProvider, useStoreSelect, type Bot, type InstanceInfo } from "@/state/store";

// happy-dom's canvas has no pen.
vi.mock("@/scenes/start-page/flat", () => ({ createFlat: () => ({ begin() {}, rim() {}, load: async () => {}, room() {} }) }));
import { ChatView } from "./ChatView";
import { StartPage } from "./StartPage";
import { startWords } from "./start-words";
import { useStartGlass } from "./use-start-glass";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const claude: InstanceInfo = {
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "available", authenticated: true, authChecked: true },
  models: { default: "claude-model", options: [{ id: "claude-model", label: "Claude" }] },
};
const nova: Bot = {
  id: "nova", threadId: "thread-nova", name: "Nova", title: "", description: "", notifications: false, color: "blue",
  unread: false, busy: false, activity: "idle", modelSelection: { mode: "automatic", instanceId: "claude", model: "claude-model" }, messages: [],
};
const Chat = () => createElement(ChatView, { bot: useStoreSelect((state) => state.bots.find(({ id }) => id === nova.id)) ?? nova });

let host: HTMLElement;
let unmount: () => Promise<void>;

const box = () => host.querySelector<HTMLTextAreaElement>("textarea[data-orbit-composer]")!;
const key = (name: string) => act(async () => void document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })));
/** The line with the focus, and that the page shows it. */
const lit = () => {
  const row = document.activeElement?.closest<HTMLElement>("[data-start-line]");
  expect(row?.dataset.on).toBe(row ? "true" : undefined);
  return row?.dataset.startLine;
};

beforeEach(async () => {
  localStorage.clear();
  vi.stubGlobal("ogb", { platform: "win32" });
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.startsWith("/api/bots?")) return Response.json({ bots: [nova], groups: [], computerControl: {} });
    if (url.startsWith("/api/instances")) return Response.json({ instances: [claude] });
    if (url.startsWith("/api/about-you")) return Response.json({ sources: [], declined: true, startCard: "show" });
    return Response.json({ ok: true, threadId: nova.threadId });
  }));
  host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, createElement(Chat)))));
  unmount = () => act(async () => root.unmount());
  await act(async () => FakeEventSource.last?.onopen?.());
  await act(async () => FakeEventSource.last?.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "s:1" }), lastEventId: "s:1" }));
  await act(async () => { await vi.dynamicImportSettled(); });
});
afterEach(async () => {
  await unmount();
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("takes the arrow keys from the empty message box, and none from a line somebody writes", async () => {
  box().focus();
  await key("ArrowDown");
  expect(lit()).toBe("phone");
  await key("ArrowUp");
  await key("ArrowUp");
  expect(lit()).toBe("point");
  await act(async () => {
    box().focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(box(), "hi");
    box().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await key("ArrowDown");
  expect(document.activeElement).toBe(box());
});

it("stands still while the first words go into the chat", async () => {
  const date = () => host.querySelector(".start-page > [data-day-separator]");
  expect(date()).not.toBeNull();
  vi.stubGlobal("requestAnimationFrame", () => 1);
  await act(async () => host.querySelector<HTMLButtonElement>('[data-start-line="build"]')!.click());
  await vi.waitFor(() => expect(host.querySelector(".start-page")?.matches("[data-leaving]")).toBe(true));
  expect(date()).not.toBeNull();
});

it("asks the chat for no height while it opens, and covers it once told", async () => {
  await unmount();
  const observers: (() => void)[] = [];
  vi.stubGlobal("ResizeObserver", class {
    constructor(private hear: () => void) {}
    observe() { observers.push(this.hear); }
    unobserve() {}
    disconnect() {}
  });
  const asked: HTMLElement[] = [];
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
    asked.push(this);
    return 736;
  });
  const handheld = new Set<StartLine>();
  const Page = () => createElement(StartPage, {
    glass: useStartGlass("en", handheld), words: startWords("en"), leaving: false, handheld, covered: false, busy: false, day: null, footer: null, memory: null, importing: false,
    onShow: () => {}, onStart: () => {}, onClose: () => {},
  });
  host.innerHTML = "<main><div data-orbit-transcript></div></main>";
  const transcript = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
  const root = createRoot(transcript);
  unmount = () => act(async () => root.unmount());
  await act(async () => root.render(createElement(Page)));
  expect(asked.includes(transcript)).toBe(false);
  observers.forEach((hear) => hear());
  expect(host.querySelector<HTMLElement>(".start-page")?.style.height).toBe("736px");
});

it("comes back by keyboard to the line that was left, and closes into the message box", async () => {
  box().focus();
  await key("ArrowDown");
  await key("ArrowUp");
  await key("Enter");
  await vi.waitFor(() => expect(host.querySelector("[data-start-card]")).toBeNull());
  const six = () => host.querySelector<HTMLButtonElement>("[data-start-bar] button")!;
  await vi.waitFor(() => expect(six()).not.toBeNull());
  await act(async () => { six().focus(); six().click(); });
  expect(lit()).toBe("build");
  await act(async () => host.querySelector<HTMLButtonElement>(".start-x")!.click());
  expect(host.querySelector("[data-start-card]")).toBeNull();
  expect(document.activeElement).toBe(box());
});
