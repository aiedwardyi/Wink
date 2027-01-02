// @vitest-environment happy-dom
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { hapticTick } from "./phone-swipe";
import { useListMenuDismiss } from "./use-hold-menu";
import { LONG_PRESS_MS, MENU_SLOP, useTouchDrag, type TouchDragHandlers } from "./use-touch-drag";

vi.mock("./phone-swipe", () => ({ hapticTick: vi.fn() }));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.mocked(hapticTick).mockClear();
});

function List({ handlers }: { handlers: TouchDragHandlers }) {
  const ref = useTouchDrag("[data-row]", "[data-row]", handlers);
  return createElement("div", { ref }, createElement("div", { "data-row": true }));
}

it("keeps the browser's own drag and text selection away from a held row and the menu over it, not from a mouse", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const menu = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const holdMenu = { open: vi.fn(() => true), close: vi.fn() };
  const handlers: TouchDragHandlers = { lift: () => null, over: () => null, drop: vi.fn(), cancel: vi.fn(), holdMenu };
  try {
    await act(async () => root.render(createElement(List, { handlers })));
    const row = host.querySelector<HTMLElement>("[data-row]")!;
    const reached = vi.fn();
    row.addEventListener("dragstart", reached);
    const refused = () => [row, menu].flatMap((target) => ["dragstart", "selectstart", "contextmenu"].map((name) => {
      const event = new Event(name, { bubbles: true, cancelable: true });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    }));
    expect(refused()).toEqual(Array(6).fill(false));
    expect(reached).toHaveBeenCalledTimes(1);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const start = new Event("touchstart", { bubbles: true, cancelable: true });
    Object.defineProperty(start, "touches", { value: [{ clientX: 100, clientY: 100 }] });
    await act(async () => row.dispatchEvent(start));
    // Chromium starts its drag at the same long press, then cancels the touch, which closed the menu
    expect(refused()).toEqual(Array(6).fill(true));
    await act(async () => void vi.advanceTimersByTime(LONG_PRESS_MS));
    expect(holdMenu.open).toHaveBeenCalledTimes(1);
    expect(refused()).toEqual(Array(6).fill(true));
    expect(reached).toHaveBeenCalledTimes(1);
    expect(holdMenu.close).not.toHaveBeenCalled();
    await act(async () => row.dispatchEvent(new Event("touchend", { bubbles: true, cancelable: true })));
    await act(async () => void vi.advanceTimersByTime(1000));
    expect(refused()).toEqual(Array(6).fill(false));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    menu.remove();
  }
});

it.each(["second finger", "blur", "hidden"])("releases the held row and the rest of the page on %s", async (reason) => {
  const host = document.body.appendChild(document.createElement("div"));
  const chat = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  function Sidebar() {
    const [open, setOpen] = useState(false);
    const close = () => setOpen(false);
    useListMenuDismiss("[data-menu]", "[data-list]", !open, close);
    const ref = useTouchDrag("[data-row]", "[data-row]", {
      lift: (row) => row, over: () => null, drop: vi.fn(), cancel: vi.fn(),
      holdMenu: { open: () => { setOpen(true); return true; }, close },
    });
    return createElement("div", { ref, "data-list": true },
      createElement("div", { "data-row": true }),
      open && createElement("button", { "data-menu": true }, "Pin"));
  }
  const touch = async (target: HTMLElement, name: string, count: number) => {
    const event = new Event(name, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "touches", { value: Array.from({ length: count }, () => ({ clientX: 50, clientY: 50 })) });
    await act(async () => target.dispatchEvent(event));
  };
  try {
    await act(async () => root.render(createElement(Sidebar)));
    const list = host.querySelector<HTMLElement>("[data-list]")!;
    const row = host.querySelector<HTMLElement>("[data-row]")!;
    list.style.setProperty("user-select", "text");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await touch(row, "touchstart", 1);
    await act(async () => void vi.advanceTimersByTime(LONG_PRESS_MS));
    expect(host.querySelector("[data-menu]")).not.toBeNull();
    if (reason === "second finger") {
      await touch(chat, "touchstart", 2);
      await touch(chat, "touchend", 1);
      await touch(row, "touchend", 0);
      await act(async () => void vi.advanceTimersByTime(1000));
    } else if (reason === "blur") {
      await act(async () => window.dispatchEvent(new Event("blur")));
    } else {
      vi.spyOn(document, "hidden", "get").mockReturnValue(true);
      await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    }
    const blocked = ["selectstart", "dragstart", "contextmenu"].filter((name) =>
      !chat.dispatchEvent(new Event(name, { bubbles: true, cancelable: true })));
    expect(blocked).toEqual([]);
    expect(list.style.getPropertyValue("user-select")).toBe("text");
    expect(list.style.getPropertyValue("-webkit-user-select")).toBe("");
    expect(list.style.getPropertyValue("-webkit-touch-callout")).toBe("");
    expect(host.querySelector("[data-menu]")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    chat.remove();
  }
});

it("keeps the held menu when the browser takes the touch away", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const holdMenu = { open: vi.fn(() => true), close: vi.fn() };
  const handlers: TouchDragHandlers = { lift: (row) => row, over: () => null, drop: vi.fn(), cancel: vi.fn(), holdMenu };
  try {
    await act(async () => root.render(createElement(List, { handlers })));
    const row = host.querySelector<HTMLElement>("[data-row]")!;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const touch = async (type: string, y = 100) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, "touches", { value: type === "touchcancel" ? [] : [{ clientX: 100, clientY: y }] });
      await act(async () => row.dispatchEvent(event));
    };
    await touch("touchstart");
    await act(async () => void vi.advanceTimersByTime(LONG_PRESS_MS));
    await touch("touchcancel");
    expect(holdMenu.open).toHaveBeenCalledTimes(1);
    expect(holdMenu.close).not.toHaveBeenCalled();
    await act(async () => void vi.advanceTimersByTime(1000));
    // a row already on its way still goes back
    await touch("touchstart");
    await act(async () => void vi.advanceTimersByTime(LONG_PRESS_MS));
    await touch("touchmove", 101 + MENU_SLOP);
    expect(row.hasAttribute("data-touch-lifted")).toBe(true);
    await touch("touchcancel");
    expect(row.hasAttribute("data-touch-lifted")).toBe(false);
    expect(handlers.cancel).toHaveBeenCalledTimes(1);
    expect(handlers.drop).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("keeps lift-on-hold and release contextmenu for lists without a hold menu", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const handlers: TouchDragHandlers = { lift: (row) => row, over: () => null, drop: vi.fn(), cancel: vi.fn() };
  try {
    await act(async () => root.render(createElement(List, { handlers })));
    const row = host.querySelector<HTMLElement>("[data-row]")!;
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => row });
    const menu = vi.fn();
    row.addEventListener("contextmenu", menu);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const start = new Event("touchstart", { bubbles: true, cancelable: true });
    Object.defineProperty(start, "touches", { value: [{ clientX: 100, clientY: 100 }] });
    await act(async () => row.dispatchEvent(start));
    await act(async () => void vi.advanceTimersByTime(LONG_PRESS_MS));
    expect(row.hasAttribute("data-touch-lifted")).toBe(true);
    expect(hapticTick).toHaveBeenCalledTimes(1);
    expect(menu).not.toHaveBeenCalled();
    const end = new Event("touchend", { bubbles: true, cancelable: true });
    await act(async () => row.dispatchEvent(end));
    expect(end.defaultPrevented).toBe(true);
    expect(row.hasAttribute("data-touch-lifted")).toBe(false);
    expect(menu).toHaveBeenCalledTimes(1);
    expect(handlers.cancel).toHaveBeenCalledTimes(1);
    expect(handlers.drop).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
