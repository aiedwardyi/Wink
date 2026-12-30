// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { StoreProvider, useStore } from "@/state/store";
import { GroupView } from "./GroupView";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

it.each([19, 11])("keeps a pull to older group messages from %i px above the top", async (start) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let stream: { onmessage?: (event: { data: string; lastEventId: string }) => void };
  vi.stubGlobal("EventSource", class {
    onmessage?: never;
    constructor() { stream = this; }
    close() {}
  });
  const messages = Array.from({ length: 116 }, (_, i) => ({
    id: "m" + i, parentId: i ? "m" + (i - 1) : null, role: i % 2 ? "bot" : "user", kind: "text", at: i + 1, text: "Line " + i,
  }));
  const group = { id: "g", threadId: "t", name: "Cedar Camp", memberIds: ["a"], defaultResponder: { kind: "everyone" },
    bulletin: "", unread: false, createdAt: 1, setupCompletedAt: 1, messages };
  vi.stubGlobal("fetch", async (url: string) => String(url).startsWith("/api/bots?")
    ? Response.json({ groups: [group], bots: [], computerControl: {} }) : new Promise<Response>(() => {}));
  const match = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation((query) => Object.defineProperty(match(query), "matches", { value: query.includes("max-width") }));
  for (const key of ["clientHeight", "scrollHeight"] as const) {
    vi.spyOn(HTMLElement.prototype, key, "get").mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute("data-orbit-transcript") ? (key === "clientHeight" ? 690 : 709) : 0;
    });
  }
  vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(function (this: HTMLElement, to?: number | ScrollToOptions) {
    this.scrollTop = Math.min(this.scrollHeight - this.clientHeight, Number(Object(to).top ?? 0));
  });
  function Room() {
    const { state } = useStore();
    return state.groups[0] ? createElement(GroupView, { group: state.groups[0] }) : null;
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(StoreProvider, null, createElement(Room))));
    await act(async () => stream.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "s:0" }), lastEventId: "" }));
    const chat = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
    const contact = chat.querySelector("[data-mid]") ?? chat;
    const touch = (type: string, y: number) => act(async () => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [{ clientX: 170, clientY: y }] });
      contact.dispatchEvent(event);
    });
    // Clearing the draft can leave the reader eight pixels above the bottom.
    chat.scrollTop = start;
    await touch("touchstart", 210);
    await touch("touchmove", 530);
    await act(async () => {
      chat.scrollTop = 0;
      chat.dispatchEvent(new Event("scroll"));
    });
    await touch("touchend", 530);
    expect(chat.scrollTop).toBe(0);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
