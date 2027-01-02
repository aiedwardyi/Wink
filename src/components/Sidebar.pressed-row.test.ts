// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { isPhone } from "@/lib/phone-swipe";
import { StoreProvider, useStore, type Bot } from "@/state/store";

import { Sidebar } from "./Sidebar";

class Source {
  static last: Source;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close() {}
  constructor() { Source.last = this; }
}

const bots = Array.from({ length: 5 }, (_, i): Bot => ({
  id: "b" + i, threadId: "t" + i, name: "Bot " + i, title: "", description: "", notifications: false, color: "blue", unread: false,
  modelSelection: { instanceId: "inst", model: "m" }, messages: [],
}));

let root: Root;
afterEach(async () => {
  await act(async () => root.unmount());
  window.dispatchEvent(new Event("blur"));
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

it.each(["touch", "mouse"])("keeps the pressed bot in place during a list update with %s", async (pointerType) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", Source);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url === "/api/bots?messages=200"
    ? Response.json({ bots, groups: [], computerControl: {} }) : new Promise<Response>(() => {})));
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: pointerType === "touch" && query.includes("max-width"), media: query, addEventListener() {}, removeEventListener() {} }));
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const emit = (frame: object) => act(async () => {
    Source.last.onmessage!({ data: JSON.stringify(frame), lastEventId: "" });
  });
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: true, onClose: () => {} }))));
  await emit({ kind: "hello", resumed: false, cursor: "c0" });
  expect(isPhone()).toBe(pointerType === "touch");
  const ids = () => [...host.querySelectorAll<HTMLElement>("[data-sidebar-row]")].map(row => row.dataset.sidebarRowId);
  expect(ids()).toEqual(bots.map(bot => bot.id));
  const button = host.querySelector<HTMLElement>('[data-sidebar-row-id="b0"] [data-list-press]')!;
  await act(async () => {
    for (const type of ["pointerover", "pointerdown"]) button.dispatchEvent(new PointerEvent(type, {
      bubbles: true, pointerType, pointerId: 3, isPrimary: true, buttons: 1,
    }));
  });
  await emit({ kind: "bots.order", botIds: ["b4", "b0", "b1", "b2", "b3"] });
  expect(ids()[0]).toBe("b0");
});

it.each([
  ["is lifted and its tap has landed", "tap"],
  ["is lifted after it scrolled the list", "scroll"],
  ["is lifted and the phone names the text under it", "text"],
  ["is lifted after dismissing another bot's menu", "touchend"],
  ["is cancelled while dismissing another bot's menu", "touchcancel"],
  ["is lifted from a row that went away", "removed"],
  ["swipes along the row", "swipe"],
  ["is lifted and the menu it opened is closed by a tap on the same row", "hold"],
  ["is lifted, not when a second one is", "two"],
  ["is lifted after a second finger on a different row", "other"],
  ["is lifted after a second finger on the same name", "inside"],
  ["is lifted before a second one from a badge that went away", "badge"],
  ["is lifted, not when an earlier tap runs out", "again"],
])("lets the list move once a finger %s", async (_name, way) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", Source);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url === "/api/bots?messages=200"
    ? Response.json({ bots, groups: [], computerControl: {} }) : new Promise<Response>(() => {})));
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width"), media: query, addEventListener() {}, removeEventListener() {} }));
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  let selected = "";
  function Probe() { selected = useStore().state.selectedId; return null; }
  const emit = (frame: Record<string, unknown>) => act(async () => Source.last.onmessage!({ data: JSON.stringify(frame), lastEventId: "" }));
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: true, onClose: () => {} }), createElement(Probe))));
  await emit({ kind: "hello", resumed: false, cursor: "c0" });
  const first = () => host.querySelector<HTMLElement>("[data-sidebar-row]")!.dataset.sidebarRowId;
  const button = host.querySelector<HTMLElement>('[data-sidebar-row-id="b1"] [data-list-press]')!;
  const finger = (type: string, x = 0, pointerId = 3, target = button) => act(async () => {
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: "touch", pointerId, isPrimary: pointerId === 3, clientX: 100 + x, clientY: 100 }));
  });
  const touch = (type: string, left = type === "touchstart" ? 1 : 0, target: Node = button) => act(async () => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    const value = Array.from({ length: left }, () => ({ target: button, clientX: 100, clientY: 100 }));
    Object.defineProperties(event, { touches: { value }, targetTouches: { value: target === button ? value : [] } });
    target.dispatchEvent(event);
  });
  const down = async () => { await finger("pointerdown"); await touch("touchstart"); };
  const up = async (x = 0) => { for (const type of ["pointerup", "pointerout", "pointerleave"]) await finger(type, x); await touch("touchend"); };
  const dismiss = way === "touchend" || way === "touchcancel";
  if (dismiss) {
    const other = host.querySelector<HTMLElement>('[data-sidebar-row-id="b2"] [data-list-press]')!;
    await act(async () => other.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    expect(Boolean(document.querySelector("[data-bot-menu]"))).toBe(true);
  }
  await down();
  await emit({ kind: "bots.order", botIds: ["b4", "b0", "b1", "b2", "b3"] });
  expect(first()).toBe("b0");
  if (dismiss || way === "removed") {
    await finger("pointercancel");
    if (way === "removed") button.remove();
    await touch(dismiss ? way : "touchend");
    expect(selected).toBe("b0");
  } else if (way === "scroll") {
    // the browser takes the finger over for the scroll, it is still down
    for (const type of ["pointercancel", "pointerout", "pointerleave"]) await finger(type);
    expect(first()).toBe("b0");
    await touch("touchend");
  } else if (way === "text") {
    await finger("pointercancel");
    await touch("touchend", 0, document.createTreeWalker(button, NodeFilter.SHOW_TEXT).nextNode()!);
  } else if (way === "other" || way === "inside") {
    await finger("pointercancel");
    await touch("touchend", 1, way === "inside" ? button.firstElementChild! : host.querySelector<HTMLElement>('[data-sidebar-row-id="b2"] [data-list-press]')!);
    expect(first()).toBe("b0");
    await touch("touchend");
  } else if (way === "badge") {
    const badge = button.appendChild(document.createElement("span"));
    await finger("pointerdown", 0, 4, badge);
    await finger("pointercancel");
    await finger("pointercancel", 0, 4, badge);
    await touch("touchend", 1);
    expect(first()).toBe("b0");
    badge.remove();
    await touch("touchend", 0, badge);
  } else if (way === "two") {
    for (const type of ["pointercancel", "pointerout", "pointerleave"]) await finger(type);
    await finger("pointerdown", 0, 4);
    await touch("touchstart", 2);
    await finger("pointerup", 0, 4);
    await touch("touchend", 1);
    await act(async () => button.click());
    expect(first()).toBe("b0");
    await touch("touchend");
  } else if (way === "again") {
    await up();
    await act(async () => button.click());
    await act(async () => vi.advanceTimersByTimeAsync(500));
    await down();
    await emit({ kind: "bots.order", botIds: ["b0", "b4", "b1", "b2", "b3"] });
    await act(async () => vi.advanceTimersByTimeAsync(600));
  } else if (way === "swipe") await up(60);
  else if (way === "tap") {
    await up();
    expect(first()).toBe("b0");
    await act(async () => button.click());
    expect(selected).toBe("b1");
  } else {
    await act(async () => vi.advanceTimersByTimeAsync(450));
    expect(document.querySelector("[data-bot-menu]")).not.toBeNull();
    await up();
    await down();
    await up();
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(document.querySelector("[data-bot-menu]")).toBeNull();
    expect(selected).toBe("b0");
  }
  expect(first()).toBe("b4");
});
