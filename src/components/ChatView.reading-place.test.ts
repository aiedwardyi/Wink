// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { roomAuthorIsMine } from "../../shared/room-routing";
import { I18nProvider } from "@/lib/i18n";
import type { RoomLine } from "@/lib/team-rooms";
import { StoreProvider, useStore, type Bot, type Group, type Message } from "@/state/store";

import { ChatView } from "./ChatView";
import { GroupView } from "./GroupView";
import { TeamRoomTranscript } from "./TeamRoomRow";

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

async function readUp(wheel: boolean) {
  await resize();
  const chat = pane();
  expect(chat.scrollTop).toBe(900);
  await act(async () => {
    if (wheel) chat.dispatchEvent(new WheelEvent("wheel", { deltaY: -360, bubbles: true }));
    chat.scrollTop -= 360;
    chat.dispatchEvent(new Event("scroll"));
  });
  expect(chat.scrollTop).toBe(540);
}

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

it.each([["chat", false], ["group", false], ["chat", true], ["group", true]] as const)("keeps the reading position as the %s grows, wheel %s", async (view, wheel) => {
  await mount(view);
  expect(pane().hasAttribute("data-rail-bar")).toBe(false);
  await readUp(wheel);
  height += 120;
  await resize();
  expect(pane().scrollTop).toBe(540);
});

it("keeps a joined room's reading position when the same member sends from another window", async () => {
  const me = { id: "reader" };
  const lines: RoomLine[] = messages.map(({ id, at, text }) => ({ id, at, text: text!, author: { kind: "host", id: "host", name: "Sam" }, files: [] }));
  const render = () => act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, createElement(TeamRoomTranscript, {
    lines: lines.slice(), mine: (line) => roomAuthorIsMine(line.author, me), base: "/api/joined/rooms/r", label: "Room", onReply: () => {},
  })))));
  await render();
  await readUp(true);
  expect(document.querySelector("[data-jump-latest]")).not.toBeNull();
  lines.push({ id: "other", at: 17, text: "Hi", author: { kind: "bot", id: "b", name: "B" }, files: [] });
  height += 60;
  await render();
  await resize();
  expect(pane().scrollTop).toBe(540);
  lines.push({ id: "mine", at: 18, text: "Hello", author: { kind: "person", id: me.id, name: "Lee" }, files: [] });
  height += 60;
  await render();
  await resize();
  expect(pane().scrollTop).toBe(540);
});
