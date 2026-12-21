// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { StoreProvider } from "@/state/store";
import { Sidebar } from "./Sidebar";

class FakeEventSource {
  static current: FakeEventSource;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() { FakeEventSource.current = this; }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

async function mount() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const bots = Array.from({ length: 12 }, (_, i) => ({ id: String(i), name: String(i), threadId: `thread-${i}`, messages: [] }));
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", async (path: string) => path.startsWith("/api/bots?")
    ? Response.json({ bots, groups: [] }) : Response.json({}, { status: 404 }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: false, onClose: vi.fn() }))));
  await act(async () => FakeEventSource.current.onmessage?.({
    data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }), lastEventId: "",
  }));
  const rows = () => [...host.querySelectorAll<HTMLElement>("[data-sidebar-row]")];
  await vi.waitFor(() => expect(rows()).toHaveLength(bots.length));
  const list = host.querySelector<HTMLElement>("[data-sidebar-list]")!;
  vi.spyOn(list, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 80, 240, 200));
  Object.defineProperties(list, { clientHeight: { value: 200 }, scrollHeight: { value: 600 } });
  vi.spyOn(document, "elementFromPoint").mockImplementation((_, y) => rows()[Math.floor((list.scrollTop + y - 80) / 50)]!);
  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  let time = 0;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    frames.set(++id, cb);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (key: number) => frames.delete(key));
  const advance = (count: number, ms = 16) => act(() => {
    for (let i = 0; i < count; i++) {
      time += ms;
      const pending = [...frames.values()];
      frames.clear();
      for (const cb of pending) cb(time);
    }
  });
  const dataTransfer = new DataTransfer();
  const fire = (target: Element, type: string, clientY = 270, relatedTarget: Element | null = null) => act(() => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 200, clientY, relatedTarget });
    Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
    target.dispatchEvent(event);
  });
  const unmount = () => {
    act(() => root.unmount());
    host.remove();
  };
  return { list, rows, frames, advance, fire, dataTransfer, unmount };
}

it.each(["top", "bottom"])("keeps a visible drop target still 31px from the %s", async (edge) => {
  const { list, rows, frames, advance, fire, unmount } = await mount();
  try {
    list.scrollTop = 200;
    const { top, bottom } = list.getBoundingClientRect();
    const y = edge === "top" ? top + 31 : bottom - 31;
    const source = rows()[5]!;
    const index = edge === "top" ? 4 : 7;
    const target = rows()[index]!;
    fire(source, "dragstart");
    fire(target, "dragover", y);
    advance(10, 15);
    expect(list.scrollTop).toBe(200);
    expect(frames.size).toBe(0);
    fire(target, "drop", y);
    expect(rows()[index]).toBe(source);
  } finally {
    unmount();
  }
});

it("scrolls a held bot 25px from either edge and drops on the row now under the pointer", async () => {
  const { list, rows, frames, advance, fire, dataTransfer, unmount } = await mount();
  try {
    const first = rows()[0]!;
    const fourth = rows()[3]!;
    const { top, bottom } = list.getBoundingClientRect();
    list.style.overflowAnchor = "auto";
    fire(first, "dragstart");
    fire(fourth, "dragover", bottom - 25);
    advance(5);
    expect(list.scrollTop).toBeGreaterThan(0);
    const before = list.scrollTop;
    advance(5);
    expect(list.scrollTop).toBeGreaterThan(before);
    advance(100);
    expect(list.scrollTop).toBe(400);
    expect(frames.size).toBe(0);
    expect(list.style.overflowAnchor).toBe("none");
    expect(rows().at(-1)!.querySelector("[data-sidebar-row-drop-marker]")).not.toBeNull();
    fire(fourth, "drop", bottom - 25);
    expect(list.style.overflowAnchor).toBe("auto");
    expect(rows().at(-1)).toBe(first);
    dataTransfer.clearData();
    fire(first, "dragstart");
    fire(rows()[8]!, "dragover", top + 25);
    advance(110);
    expect(list.scrollTop).toBe(0);
    expect(frames.size).toBe(0);
    fire(rows()[0]!, "drop", top + 25);
    expect(rows()[0]).toBe(first);
  } finally {
    unmount();
  }
});

it("ignores unrelated drags, tracks one frame at the edge and stops on leaving it", async () => {
  const { list, rows, frames, advance, fire, dataTransfer, unmount } = await mount();
  const first = rows()[0]!;
  const fourth = rows()[3]!;
  try {
    dataTransfer.items.add(new File(["file"], "example.txt"));
    fire(fourth, "dragover");
    dataTransfer.items.clear();
    dataTransfer.setData("text/plain", "selection");
    fire(first, "dragstart");
    fire(fourth, "dragover");
    dataTransfer.clearData();
    fire(first.querySelector('[role="button"]')!, "dragstart");
    fire(fourth, "dragover");
    expect(frames.size).toBe(0);
    expect(list.querySelector("[data-sidebar-row-drop-marker]")).toBeNull();
    fire(first, "dragstart");
    fire(fourth, "dragenter");
    fire(fourth, "dragover");
    fire(first, "dragleave", 270, fourth);
    expect(frames.size).toBe(1);
    advance(2, 10);
    const step = list.scrollTop;
    expect(step).toBeGreaterThan(0);
    advance(1, 20);
    expect(list.scrollTop).toBeCloseTo(3 * step);
    fire(fourth, "dragover", 180);
    expect(frames.size).toBe(0);
    advance(10);
    expect(list.scrollTop).toBeCloseTo(3 * step);
    fire(fourth, "dragover");
    fire(fourth, "dragleave");
    expect(frames.size).toBe(0);
    fire(fourth, "dragover");
    expect(frames.size).toBe(1);
  } finally {
    unmount();
  }
  expect(frames.size).toBe(0);
});

it.each(["drop", "dragend", "Escape", "blur"])("cancels the pending scroll on %s", async (end) => {
  const { list, rows, frames, advance, fire, unmount } = await mount();
  try {
    const first = rows()[0]!;
    const fourth = rows()[3]!;
    fire(first, "dragstart");
    fire(fourth, "dragover");
    advance(3);
    expect(frames.size).toBe(1);
    if (end === "Escape") act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { key: end })));
    else if (end === "blur") act(() => void window.dispatchEvent(new Event("blur")));
    else fire(end === "drop" ? fourth : first, end);
    const stopped = list.scrollTop;
    fire(fourth, "dragover");
    expect(frames.size).toBe(0);
    advance(5);
    expect(list.scrollTop).toBe(stopped);
  } finally {
    unmount();
  }
});
