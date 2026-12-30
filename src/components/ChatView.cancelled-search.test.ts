// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { StoreProvider, useStore, type Bot, type Group, type Message } from "@/state/store";

import { ChatView } from "./ChatView";
import { GroupView } from "./GroupView";

const messages = Array.from({ length: 16 }, (_, i): Message => ({
  id: `m${i}`, parentId: i ? `m${i - 1}` : undefined, at: i + 1, role: i % 2 ? "bot" : "user", kind: "text", text: `step ${i}`,
}));
const bot: Bot = {
  id: "a", threadId: "thread-a", name: "A", title: "", description: "", notifications: false,
  color: "blue", unread: false, modelSelection: { instanceId: "inst", model: "m" }, messages, hasMore: false,
};
const group: Group = {
  id: "group", threadId: "task-a", name: "Room", memberIds: ["a"], defaultResponder: { kind: "everyone" }, bulletin: "",
  unread: false, createdAt: 1, setupCompletedAt: 1, messages,
};

class Source {
  static last: Source;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close() {}
  constructor() { Source.last = this; }
}

let root: Root;
let height: number;
const observers = new Set<() => void>();
const pane = () => document.querySelector<HTMLElement>("[data-orbit-transcript]")!;
const resize = () => act(async () => { for (const report of observers) report(); });

beforeEach(() => {
  height = 1500;
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "setTimeout", "clearTimeout"] });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", Source);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url === "/api/bots?messages=200"
    ? Response.json({ bots: [bot], groups: [group], computerControl: {} }) : new Promise<Response>(() => {})));
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("ResizeObserver", class {
    constructor(private report: () => void) {}
    observe() { observers.add(this.report); }
    unobserve() {}
    disconnect() { observers.delete(this.report); }
  });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute("data-orbit-transcript") ? 600 : 0;
  });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute("data-orbit-transcript") ? height : 0;
  });
  vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(function (this: HTMLElement, to?: ScrollToOptions | number) {
    this.scrollTop = Math.max(0, Math.min(Number(Object(to).top ?? 0), this.scrollHeight - this.clientHeight));
  });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  observers.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

let store: ReturnType<typeof useStore>;

async function mount(view: "chat" | "group") {
  function Live() {
    store = useStore();
    const { state } = store;
    if (view === "group") return state.groups[0] ? createElement(GroupView, { group: state.groups[0] }) : null;
    return state.bots[0] ? createElement(ChatView, { bot: state.bots[0] }) : null;
  }
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Live))));
  await act(async () => Source.last.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c1" }), lastEventId: "" }));
  await act(async () => store.dispatch({ type: "select", id: view === "chat" ? bot.id : group.id }));
  await act(async () => vi.advanceTimersToNextFrame());
}

it.each([
  ["chat", true, false], ["group", true, false], ["chat", false, false], ["group", false, false],
  ["chat", true, true], ["group", true, true], ["chat", false, true], ["group", false, true],
] as const)("keeps the %s position after Jump to latest and paging back, pending hit %s, phone %s", async (view, hit, phone) => {
  if (phone) vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width"), media: query, addEventListener() {}, removeEventListener() {} }));
  const older = Array.from({ length: 32 }, (_, i): Message => ({
    id: `old${i}`, parentId: i ? `old${i - 1}` : undefined, at: i + 1, role: i % 2 ? "bot" : "user", kind: "text", text: `old line ${i}`,
  }));
  const recent = Array.from({ length: 200 }, (_, i): Message => ({
    id: `m${i}`, at: 33 + i, parentId: i ? `m${i - 1}` : "old31", role: i % 2 ? "bot" : "user", kind: "text", text: `recent line ${i}`,
  }));
  const threadId = view === "group" ? group.threadId : bot.threadId;
  let answer: (() => void) | undefined;
  let earlier: (() => void) | undefined;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url === "/api/bots?messages=200") return Response.json({
      bots: [{ ...bot, hasMore: true, messages: recent }], groups: [{ ...group, hasMore: true, messages: recent }], computerControl: {},
    });
    if (url.includes("around=old10")) return new Promise<Response>(resolve => {
      answer = () => resolve(Response.json({ messages: [...older, ...recent].slice(0, 200), hasMore: false }));
    });
    if (url.includes("before=m0")) return new Promise<Response>(resolve => {
      earlier = () => resolve(Response.json({ messages: older, hasMore: false }));
    });
    return new Promise<Response>(() => {});
  }));
  await mount(view);
  const chat = pane();
  const rows = () => [...chat.querySelectorAll("[data-mid]")];
  Object.defineProperty(chat, "scrollHeight", { get: () => rows().length * 90 });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this === chat) return new DOMRect(0, 0, 400, 600);
    const row = this.closest("[data-mid]");
    return !row ? new DOMRect() : new DOMRect(0, rows().indexOf(row) * 90 - chat.scrollTop, 400, 90);
  });
  await resize();
  const touch = (type: string, clientY?: number) => {
    const event = new Event(type, { bubbles: true });
    Object.defineProperty(event, "touches", { value: clientY === undefined ? [] : [{ clientY }] });
    chat.dispatchEvent(event);
  };
  const scrollUp = () => act(async () => {
    if (phone) {
      touch("touchstart", 100);
      touch("touchmove", 520);
    } else chat.dispatchEvent(new WheelEvent("wheel", { deltaY: -chat.scrollTop, bubbles: true }));
    chat.scrollTop = 0;
    chat.dispatchEvent(new Event("scroll"));
    if (phone) touch("touchend");
  });
  await scrollUp();
  if (hit) {
    await act(async () => store.dispatch({ type: "focusMessage", threadId, messageId: "old10" }));
    expect(answer).toBeDefined();
  }
  await act(async () => chat.parentElement!.querySelector<HTMLButtonElement>("[data-jump-latest]")!.click());
  if (hit) await act(async () => answer!());
  await act(async () => vi.advanceTimersToNextFrame());
  expect(chat.scrollTop).toBe(chat.scrollHeight - 600);
  expect(chat.querySelector('[data-mid="old10"]')).toBeNull();
  const expand = () => act(async () => [...chat.querySelectorAll("button")].find(b => b.textContent === "Show earlier messages")!.click());
  while (!chat.querySelector('[data-mid="m0"]')) {
    await scrollUp();
    const first = () => Number(rows()[0]!.getAttribute("data-mid")!.slice(1));
    const before = first();
    await expand();
    expect(first()).toBeLessThan(before);
  }
  await scrollUp();
  await expand();
  expect(earlier).toBeDefined();
  await act(async () => earlier!());
  await act(async () => vi.advanceTimersToNextFrame());
  await act(async () => vi.advanceTimersToNextFrame());
  expect(chat.querySelector('[data-mid="old10"]')).not.toBeNull();
  expect(chat.querySelector('[data-mid="m0"]')!.getBoundingClientRect().top).toBe(0);
});
