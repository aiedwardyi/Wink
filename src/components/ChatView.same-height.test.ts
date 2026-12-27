// @vitest-environment happy-dom
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ChatPreviewContext } from "@/lib/chat-preview";
import { StoreProvider, useStore, type Bot, type Group, type Message } from "@/state/store";

import { ChatView } from "./ChatView";
import { GroupView } from "./GroupView";

const VIEW = 600;
/** styles.css: a row that was not drawn yet counts as 80px. */
const GUESS = 80;
const ROW = { a: 130, b: 130, c: 140 };
type Id = keyof typeof ROW;

const messages = (id: Id) => Array.from({ length: 60 }, (_, i): Message => ({
  id: `${id}${i}`, parentId: i ? `${id}${i - 1}` : undefined, at: i + 1, role: i ? "bot" : "user", kind: "text", text: `${id} step ${i};`,
}));
const bot = (id: Id): Bot => ({
  id, threadId: `thread-${id}`, name: id, title: "", description: "", notifications: false,
  color: "blue", unread: false, modelSelection: { instanceId: "inst", model: "m" }, messages: messages(id), hasMore: false,
});
const task = (id: Id): Group => ({
  id: "group", threadId: `task-${id}`, name: "Room", memberIds: ["a"], defaultResponder: { kind: "everyone" }, bulletin: "",
  unread: false, createdAt: 1, setupCompletedAt: 1, messages: messages(id),
});

let store: ReturnType<typeof useStore>;
let land: () => void;
let unmount: () => Promise<void>;
let drawn = new Set<string>();
const observers = new Set<Observer>();
const rows = () => [...document.querySelectorAll("[data-orbit-transcript] [data-mid]")].map((row) => row.getAttribute("data-mid")!);
const height = (box: Element) => (box.getAttribute("role") === "log"
  ? rows().reduce((sum, id) => sum + (!drawn.has(id) ? GUESS : id.startsWith("c") ? ROW.c : ROW.a), 0)
  : VIEW);

/** As in the browser: a first look at each box, then only when its size is not the one last reported. */
class Observer {
  sizes = new Map<Element, number>();
  constructor(private report: () => void) { observers.add(this); }
  observe(box: Element) { this.sizes.set(box, -1); }
  unobserve(box: Element) { this.sizes.delete(box); }
  disconnect() { observers.delete(this); }
  look() {
    let changed = false;
    for (const [box, last] of this.sizes) {
      const size = height(box);
      if (size !== last) { this.sizes.set(box, size); changed = true; }
    }
    if (changed) this.report();
  }
}

/** One frame: the page's own callbacks on guessed heights, then the rows are drawn, then the observers look. */
const frame = () => act(async () => {
  await vi.advanceTimersByTimeAsync(17);
  drawn = new Set(rows());
  for (const observer of observers) observer.look();
});

class Source {
  static last: Source;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close() {}
  constructor() { Source.last = this; }
}

async function mount(view: "chat" | "group", peeked = false) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"] });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", Source);
  vi.stubGlobal("ResizeObserver", Observer);
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async (url: string) => (String(url) === "/api/bots?messages=200"
    ? Response.json({ bots: [bot("a"), bot("b"), bot("c")], groups: [peeked ? { ...task("a"), messages: [] } : task("a")], computerControl: {} })
    : new Promise<Response>(() => {}))));
  const transcript = (box: Element) => box.hasAttribute("data-orbit-transcript");
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return transcript(this) ? VIEW : 0; });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
    const log = transcript(this) && this.querySelector('[role="log"]');
    return log ? height(log) : 0;
  });
  vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(function (this: HTMLElement, to?: ScrollToOptions | number) {
    this.scrollTop = Math.max(0, Math.min(Number(Object(to).top ?? 0), this.scrollHeight - this.clientHeight));
  });
  function Live() {
    store = useStore();
    const [preview, setPreview] = useState(peeked);
    land = () => setPreview(false);
    const group = store.state.groups[0], shown = store.state.bots.find((item) => item.id === store.state.selectedId) ?? store.state.bots[0];
    if (view === "group") return group ? createElement(ChatPreviewContext.Provider, { value: preview }, createElement(GroupView, { group })) : null;
    return shown ? createElement(ChatView, { bot: shown }) : null;
  }
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  unmount = async () => { await act(async () => root.unmount()); host.remove(); };
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Live))));
  await act(async () => Source.last.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c1" }), lastEventId: "" }));

  /** How far below the window the newest message lies once the chat has settled. */
  return async (id: Id) => {
    await act(async () => store.dispatch(view === "group" ? { type: "groupPatched", group: task(id) } : { type: "select", id }));
    for (let i = 0; i < 5; i++) await frame();
    expect(rows().at(-1)).toBe(`${id}59`);
    const box = document.querySelector<HTMLElement>("[data-orbit-transcript]")!;
    return box.scrollHeight - box.scrollTop - box.clientHeight;
  };
}

afterEach(async () => {
  await unmount();
  observers.clear();
  drawn.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe.each(["chat", "group"] as const)("a %s opens at its newest message", (view) => {
  it.each([["exactly as tall", "b"], ["of another height", "c"]] as const)("when the one left is %s", async (_, other) => {
    const open = await mount(view);
    await open("a");
    expect(await open(other)).toBe(0);
    expect(await open("a")).toBe(0);
  });
});

it("a group swiped to before its first message stays at its newest one", async () => {
  const open = await mount("group", true);
  await act(async () => land());
  expect(await open("a")).toBe(0);
});
