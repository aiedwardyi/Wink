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

it.each(["queued", "group", "ordinary"] as const)("keeps the animated line on screen when a %s send gets its receipt", async (view) => {
  const sendId = "send-a", text = "One more thing";
  let receipt: (() => void) | undefined;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/bots?messages=200") return Response.json({ bots: [{ ...bot, busy: view === "queued" }], groups: [group], computerControl: {} });
    if (url === "/api/bots/a/messages" && init?.method === "POST") {
      return new Promise<Response>(resolve => {
        receipt = () => resolve(Response.json({ queued: true, threadId: bot.threadId, queueId: "queue-a" }, { status: 202 }));
      });
    }
    return new Promise<Response>(() => {});
  }));
  await mount(view === "group" ? "group" : "chat");
  await act(async () => store.dispatch(view !== "group"
    ? { type: "send", botId: bot.id, text, sendId, after: view === "queued" }
    : { type: "sendGroup", groupId: group.id, text, sendId }));
  await act(async () => vi.advanceTimersToNextFrame());
  const line = () => [...pane().querySelectorAll(".animate-msg-in")].filter(node => node.textContent?.includes(text));
  expect(line()).toHaveLength(1);
  const first = line()[0]!;
  if (view === "queued") {
    expect(receipt).toBeDefined();
    await act(async () => receipt!());
    expect(pane().querySelector('[data-mid="queue-a"]')).not.toBeNull();
  } else {
    const message: Message = { id: "row-a", sendId, at: Date.now(), role: "user", kind: "text", text, parentId: "m15" };
    await act(async () => Source.last.onmessage!({ data: JSON.stringify({ kind: "message", threadId: view === "group" ? group.threadId : bot.threadId, message }), lastEventId: "" }));
    expect(pane().querySelector('[data-mid="row-a"]')).not.toBeNull();
  }
  expect(line()).toHaveLength(1);
  expect(line()[0]!.isSameNode(first)).toBe(true);
});
