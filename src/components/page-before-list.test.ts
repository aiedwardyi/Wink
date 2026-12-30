// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { StoreProvider, useStore, type Bot, type Group, type Message } from "@/state/store";
import { applyLocale } from "@/lib/i18n";
import { ChatView } from "./ChatView";
import { GroupView } from "./GroupView";

class Line {
  static last: Line;
  onmessage?: (event: { data: string; lastEventId: string }) => void;
  onopen?: () => void;
  constructor() { Line.last = this; }
  close() {}
  hello(seq: number) {
    this.onopen?.();
    this.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "test:" + seq }), lastEventId: "" });
  }
}

let store: ReturnType<typeof useStore>;
let root: ReturnType<typeof createRoot>;
const bot = (id: string, messages: Message[] = []): Bot => ({
  id, threadId: "t-" + id, name: id, title: "", description: "", notifications: false, color: "blue",
  unread: false, modelSelection: { instanceId: "box", model: "blue" }, messages, hasMore: messages.length === 200,
});
const group = (messages: Message[]): Group => ({
  id: "g", threadId: "t-g", name: "Posters", memberIds: ["A", "B"], defaultResponder: { kind: "everyone" },
  bulletin: "", unread: false, createdAt: 1, setupCompletedAt: 1, messages, hasMore: messages.length === 200,
} as Group);
const instance = { instanceId: "box", displayName: "Test", driverKind: "codex", snapshot: { state: "available", authenticated: true },
  models: { default: "blue", options: [{ id: "blue", label: "Blue" }] }, capabilities: {} };

async function open(view: "chat" | "room", read: (url: string) => Response | Promise<Response> | undefined) {
  applyLocale("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", Line);
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.startsWith("/api/instances")) return Response.json({ instances: [instance] });
    return read(url) ?? new Promise<Response>(() => {});
  });
  function Screen() {
    store = useStore();
    const { bots, groups } = store.state;
    if (!bots.length) return null;
    return view === "chat" ? createElement(ChatView, { bot: bots[0]! }) : createElement(GroupView, { group: groups[0]! });
  }
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Screen))));
  await act(async () => Line.last.hello(1));
  await act(async () => store.dispatch({ type: "select", id: view === "room" ? "g" : "A" }));
  return host;
}

afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(["chat", "room"] as const)("keeps the line under the reader when the page of a %s arrives before the list", async view => {
  const rows: Message[] = Array.from({ length: 900 }, (_, i) => ({
    id: "m" + i, at: i + 1, role: "user", kind: "text", text: "Line " + i, parentId: i ? "m" + (i - 1) : null,
  }));
  let wake = false;
  let openGate!: () => void;
  const gate = new Promise<void>((resolve) => { openGate = resolve; });
  const calls: string[] = [];
  const host = await open(view, async url => {
    calls.push(url);
    const { pathname, searchParams } = new URL(url, location.href);
    const end = wake ? 900 : 600;
    const page = rows.slice(end - 200, end);
    const chat = view === "chat" ? bot("A", page) : group(page);
    const cursor = wake ? "test:301" : "test:1";
    if (pathname === "/api/bots") {
      if (wake) await gate;
      return Response.json({ bots: [view === "chat" ? chat : bot("A"), bot("B")], groups: [view === "room" ? chat : group([])], computerControl: {}, cursor });
    }
    if (pathname === "/api/threads/" + chat.threadId + "/messages") {
      const around = searchParams.get("around");
      if (around) {
        const at = rows.findIndex(m => m.id === around);
        return Response.json({ messages: rows.slice(at - 99, at + 101), hasMore: true });
      }
      return Response.json({ messages: page, hasMore: true, chat, cursor });
    }
    return new Promise<Response>(() => {});
  });
  const pane = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
  const mounted = () => [...host.querySelectorAll("[data-mid]")];
  Object.defineProperty(pane, "scrollHeight", { get: () => mounted().length * 10 });
  Object.defineProperty(pane, "clientHeight", { get: () => 100 });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const at = mounted().indexOf(this);
    return new DOMRect(0, at < 0 ? 0 : at * 10 - pane.scrollTop, 100, this === pane ? 100 : at < 0 ? 0 : 10);
  });
  const place = () => host.querySelector('[data-mid="m585"]')?.getBoundingClientRect().top;
  await act(async () => { pane.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true })); });
  await act(async () => {
    pane.scrollTop += place()! + 4;
    pane.dispatchEvent(new Event("scroll"));
  });
  expect(place()).toBe(-4);
  wake = true;
  const before = store.state.snapshots;
  await act(async () => Line.last.hello(301));
  await act(async () => openGate());
  await vi.waitFor(() => expect(store.state.snapshots).toBeGreaterThan(before));
  expect(place(), calls.filter(s => s.includes("/messages")).join(", ")).toBe(-4);
  expect(calls.some(s => s.includes("around=m585"))).toBe(true);
});
