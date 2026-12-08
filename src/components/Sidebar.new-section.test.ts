// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SIDEBAR_EXTRA_SECTIONS_KEY, SIDEBAR_ORDER_KEY } from "@/lib/sidebar-preferences";
import { StoreProvider } from "@/state/store";

import { Sidebar } from "./Sidebar";

vi.mock("@/lib/phone-swipe", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/phone-swipe")>()),
  hapticTick: vi.fn(),
  isPhone: () => true,
}));

vi.mock("@/lib/friends-chrome", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/friends-chrome")>()),
  showPhoneDrawerCollapse: vi.fn(() => true),
}));

class FakeEventSource {
  static current: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();

  constructor() {
    FakeEventSource.current = this;
  }
}

const bot = (id: string) => ({ id, threadId: `${id}-thread`, name: id, messages: [] });

// happy-dom drag events carry no dataTransfer, and the row handlers write to it.
const fire = (target: Element, type: string) => {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { getData: () => "", setData: () => {} } });
  target.dispatchEvent(event);
};

const typeInto = (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

function stubFetch(patchCalls: Array<{ path: string; body: unknown }>, bots: ReturnType<typeof bot>[]) {
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/api/bots?messages=200") {
        return new Response(JSON.stringify({ bots, groups: [] }));
      }
      if (path === "/api/bots/a" && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body));
        patchCalls.push({ path, body });
        return new Response(JSON.stringify({ bot: { id: "a", section: body.section } }));
      }
      return new Response(JSON.stringify({ error: "not in this test" }), { status: 404 });
    }),
  );
  vi.spyOn(console, "warn").mockImplementation(() => {});
}

async function renderSidebar() {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: false, onClose: () => {} }))),
    );
    await act(async () => FakeEventSource.current!.onmessage?.({
      data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
      lastEventId: "",
    }));
    await vi.waitFor(() => expect(host.querySelector('[aria-label="New or share"]')).not.toBeNull());
    return { host, root };
  } catch (error) {
    await act(async () => root.unmount());
    host.remove();
    throw error;
  }
}

// SAFETY: renderSidebar waits for the + button before each test reaches this.
const plusButton = (host: HTMLElement) => host.querySelector('[aria-label="New or share"]') as HTMLElement;
const sectionIds = (host: HTMLElement) =>
  [...host.querySelectorAll("[data-sidebar-section-id]")].map((section) => section.getAttribute("data-sidebar-section-id"));

afterEach(() => {
  vi.useRealTimers();
  window.localStorage.removeItem(SIDEBAR_EXTRA_SECTIONS_KEY);
  window.localStorage.removeItem(SIDEBAR_ORDER_KEY);
  FakeEventSource.current = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("bot list new section", () => {
  it("offers New section in the + menu and creates it empty at the top on Enter", async () => {
    stubFetch([], [bot("a")]);
    const { host, root } = await renderSidebar();
    try {
      await act(async () => plusButton(host).click());
      const menu = host.querySelector("[data-new-menu]");
      expect(menu?.textContent).toContain("New section");
      await act(async () => [...menu!.querySelectorAll("button")].find((node) => node.textContent === "New section")!.click());
      // SAFETY: the New section click swaps the row for the name box.
      const input = host.querySelector("[data-new-menu] input") as HTMLInputElement | null;
      expect(input).not.toBeNull();
      await act(async () => typeInto(input!, "Fresh"));
      await act(async () => input!.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
      await vi.waitFor(() => expect(sectionIds(host)[0]).toBe("section:Fresh"));
      const fresh = host.querySelector('[data-sidebar-section-id="section:Fresh"]')!;
      expect(fresh.querySelector("[data-sidebar-row]")).toBeNull();
      expect(JSON.parse(window.localStorage.getItem(SIDEBAR_EXTRA_SECTIONS_KEY) ?? "[]")).toEqual(["Fresh"]);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("cancels the name box on Esc without creating a section", async () => {
    stubFetch([], [bot("a")]);
    const { host, root } = await renderSidebar();
    try {
      await act(async () => plusButton(host).click());
      // SAFETY: the + menu rows are buttons by construction above.
      const rows = [...host.querySelectorAll("[data-new-menu] button")] as HTMLButtonElement[];
      await act(async () => rows.find((node) => node.textContent === "New section")!.click());
      // SAFETY: the New section click swaps the row for the name box.
      const input = host.querySelector("[data-new-menu] input") as HTMLInputElement | null;
      expect(input).not.toBeNull();
      await act(async () => {
        typeInto(input!, "Fresh");
        input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(host.querySelector("[data-new-menu] input")).toBeNull();
      expect(host.querySelector('[data-sidebar-section-id="section:Fresh"]')).toBeNull();
      expect(window.localStorage.getItem(SIDEBAR_EXTRA_SECTIONS_KEY)).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("keeps an empty created section across reloads until its header is collapsed", async () => {
    stubFetch([], [bot("a")]);
    window.localStorage.setItem(SIDEBAR_EXTRA_SECTIONS_KEY, JSON.stringify(["Fresh"]));
    const { host, root } = await renderSidebar();
    try {
      await vi.waitFor(() => expect(host.querySelector('[data-sidebar-section-id="section:Fresh"]')).not.toBeNull());
      expect(host.querySelector('[data-sidebar-section-id="section:Fresh"]')!.querySelector("[data-sidebar-row]")).toBeNull();
      await act(async () => root.unmount());
    } finally {
      host.remove();
    }
    const rerender = await renderSidebar();
    try {
      await vi.waitFor(() => expect(rerender.host.querySelector('[data-sidebar-section-id="section:Fresh"]')).not.toBeNull());
      // SAFETY: the section header always renders its toggle button when collapsible.
      const header = rerender.host.querySelector('[data-sidebar-section-id="section:Fresh"] button') as HTMLElement;
      await act(async () => header.click());
      await vi.waitFor(() => expect(rerender.host.querySelector('[data-sidebar-section-id="section:Fresh"]')).toBeNull());
      expect(JSON.parse(window.localStorage.getItem(SIDEBAR_EXTRA_SECTIONS_KEY) ?? "[]")).toEqual([]);
    } finally {
      await act(async () => rerender.root.unmount());
      rerender.host.remove();
    }
  });

  it("moves a dragged bot into the empty section", async () => {
    const patchCalls: Array<{ path: string; body: unknown }> = [];
    stubFetch(patchCalls, [bot("a")]);
    window.localStorage.setItem(SIDEBAR_EXTRA_SECTIONS_KEY, JSON.stringify(["Fresh"]));
    const { host, root } = await renderSidebar();
    try {
      await vi.waitFor(() => expect(host.querySelector('[data-sidebar-section-id="section:Fresh"]')).not.toBeNull());
      const source = host.querySelector('[data-sidebar-row-kind="bot"][data-sidebar-row-id="a"]')!;
      const zone = host.querySelector('[data-sidebar-bot-drop-zone="Fresh"]')!;
      await act(async () => fire(source, "dragstart"));
      await act(async () => fire(zone, "dragover"));
      expect(host.querySelector("[data-sidebar-bot-drop-marker]")).not.toBeNull();
      await act(async () => fire(zone, "drop"));
      await act(async () => fire(source, "dragend"));
      await vi.waitFor(() => expect(patchCalls).toContainEqual({ path: "/api/bots/a", body: { section: "Fresh" } }));
      expect(host.querySelector('[data-sidebar-section-id="section:Fresh"]')?.textContent).toContain("a");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
