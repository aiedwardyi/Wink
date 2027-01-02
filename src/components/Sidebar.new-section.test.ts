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

const classNumber = (node: Element, prefix: string) => {
  const name = [...node.classList].find((candidate) => candidate.startsWith(prefix));
  return name === undefined ? undefined : Number.parseFloat(name.slice(prefix.length));
};

// Phones keep fields at 16 px so iOS doesn't zoom the page, and may scale one down to look smaller.
const drawnTextPx = (field: Element, phone: boolean) =>
  phone
    ? (classNumber(field, "max-md:text-[") ?? classNumber(field, "text-[")!) * (classNumber(field, "max-md:scale-[") ?? 1)
    : classNumber(field, "text-[");

function stubFetch(patchCalls: Array<{ path: string; body: unknown }>, bots: ReturnType<typeof bot>[], syncedSections?: string[]) {
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/api/bots?messages=200") {
        return new Response(JSON.stringify({ bots, groups: [], createdSections: syncedSections }));
      }
      if (path === "/api/bots/sections" && init?.method === "POST" && syncedSections) {
        const { names } = JSON.parse(String(init.body));
        syncedSections.splice(0, syncedSections.length, ...new Set<string>([...names, ...syncedSections]));
        return new Response(JSON.stringify({ createdSections: syncedSections }));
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

async function createSection(host: HTMLElement, name: string) {
  await act(async () => plusButton(host).click());
  const item = [...host.querySelectorAll<HTMLButtonElement>("[data-new-menu] button")].find((node) => node.textContent === "New section")!;
  await act(async () => item.click());
  const input = host.querySelector<HTMLInputElement>("[data-new-menu] input")!;
  await act(async () => typeInto(input, name));
  await act(async () => input.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
}

afterEach(() => {
  vi.useRealTimers();
  window.localStorage.removeItem(SIDEBAR_EXTRA_SECTIONS_KEY);
  window.localStorage.removeItem(SIDEBAR_ORDER_KEY);
  FakeEventSource.current = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("bot list new section", () => {
  it("closes New or share on Escape and gives focus back to the +", async () => {
    stubFetch([], [bot("a")]);
    const { host, root } = await renderSidebar();
    try {
      const plus = plusButton(host);
      await act(async () => plus.click());
      const first = host.querySelector<HTMLButtonElement>("[data-new-menu] button")!;
      first.focus();
      const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      await act(async () => first.dispatchEvent(escape));
      await vi.waitFor(() => expect(Boolean(host.querySelector("[data-new-menu]"))).toBe(false));
      expect(escape.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(plus);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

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
      expect(Boolean(host.querySelector("[data-new-menu]:not([data-closing])"))).toBe(true);
      expect(host.querySelector('[data-sidebar-section-id="section:Fresh"]')).toBeNull();
      expect(window.localStorage.getItem(SIDEBAR_EXTRA_SECTIONS_KEY)).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("opens the name box in place of the New section row, at the menu's text size on phone and desktop", async () => {
    stubFetch([], [bot("a")]);
    const { host, root } = await renderSidebar();
    try {
      await act(async () => plusButton(host).click());
      const item = [...host.querySelectorAll<HTMLButtonElement>("[data-new-menu] button")].find((node) => node.textContent === "New section")!;
      const rowClass = item.className;
      const icon = item.querySelector("svg")!.outerHTML;
      const rowPx = classNumber(item, "text-[");
      await act(async () => item.click());
      const input = host.querySelector<HTMLInputElement>("[data-new-menu] input")!;
      expect(drawnTextPx(input, true)).toBe(rowPx);
      expect(drawnTextPx(input, false)).toBe(rowPx);
      expect(classNumber(input, "max-md:text-[")).toBe(16);
      const row = input.closest("form")!;
      expect(row.firstElementChild!.outerHTML).toBe(icon);
      expect(row.className).toBe(rowClass);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("keeps an empty created section across reloads and toggles its collapse state", async () => {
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
      expect(sectionIds(rerender.host)).toContain("section:Fresh");
      expect(header.getAttribute("aria-expanded")).toBe("false");
      expect(JSON.parse(window.localStorage.getItem(SIDEBAR_EXTRA_SECTIONS_KEY) ?? "[]")).toEqual(["Fresh"]);
      await act(async () => header.click());
      expect(header.getAttribute("aria-expanded")).toBe("true");
    } finally {
      await act(async () => rerender.root.unmount());
      rerender.host.remove();
    }
  });

  it("shows a created section on a fresh client and applies live section updates", async () => {
    const syncedSections: string[] = [];
    stubFetch([], [bot("a")], syncedSections);
    const first = await renderSidebar();
    try {
      await createSection(first.host, "Fresh");
    } finally {
      await act(async () => first.root.unmount());
      first.host.remove();
    }
    window.localStorage.removeItem(SIDEBAR_EXTRA_SECTIONS_KEY);
    window.localStorage.removeItem(SIDEBAR_ORDER_KEY);
    const second = await renderSidebar();
    try {
      expect(sectionIds(second.host)).toContain("section:Fresh");
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "bots.sections", createdSections: ["Other PC", "Fresh"] }),
        lastEventId: "",
      }));
      expect(sectionIds(second.host)).toContain("section:Other PC");
    } finally {
      await act(async () => second.root.unmount());
      second.host.remove();
    }
  });

  it("offers empty created sections in the phone's Move to section picker", async () => {
    const patches: Array<{ path: string; body: unknown }> = [];
    stubFetch(patches, [bot("a")]);
    window.localStorage.setItem(SIDEBAR_EXTRA_SECTIONS_KEY, JSON.stringify(["Fresh"]));
    const { host, root } = await renderSidebar();
    try {
      const row = host.querySelector('[data-sidebar-row-id="a"] [role="button"]')!;
      await act(async () => row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
      const move = [...document.querySelectorAll<HTMLButtonElement>("[data-bot-menu] button")]
        .find((button) => button.textContent === "Move to section")!;
      await act(async () => move.click());
      const fresh = [...document.querySelectorAll<HTMLButtonElement>("[data-section-picker] button")]
        .find((button) => button.textContent === "Fresh");
      expect(fresh).toBeDefined();
      await act(async () => fresh!.click());
      await vi.waitFor(() => expect(patches).toContainEqual({ path: "/api/bots/a", body: { section: "Fresh" } }));
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("keeps the newest section across reloads at the 100-name limit", async () => {
    stubFetch([], [bot("a")]);
    window.localStorage.setItem(SIDEBAR_EXTRA_SECTIONS_KEY, JSON.stringify(Array.from({ length: 100 }, (_, i) => `Saved ${i}`)));
    const first = await renderSidebar();
    try {
      await createSection(first.host, "Newest");
      expect(sectionIds(first.host)[0]).toBe("section:Newest");
    } finally {
      await act(async () => first.root.unmount());
      first.host.remove();
    }
    const second = await renderSidebar();
    try {
      expect(sectionIds(second.host)[0]).toBe("section:Newest");
      expect(sectionIds(second.host)).not.toContain("section:Saved 99");
    } finally {
      await act(async () => second.root.unmount());
      second.host.remove();
    }
  });

  it("hides a created section when search finds no rows inside it", async () => {
    const bots = [bot("target"), { ...bot("other"), section: "Fresh" }];
    stubFetch([], bots);
    window.localStorage.setItem(SIDEBAR_EXTRA_SECTIONS_KEY, JSON.stringify(["Fresh"]));
    const { host, root } = await renderSidebar();
    try {
      expect(sectionIds(host)).toContain("section:Fresh");
      const search = host.querySelector<HTMLInputElement>('input[placeholder="Search"]')!;
      await act(async () => typeInto(search, "target"));
      expect(host.querySelector('[data-sidebar-row-id="target"]')).not.toBeNull();
      expect(sectionIds(host)).not.toContain("section:Fresh");
    } finally {
      await act(async () => root.unmount());
      host.remove();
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
