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

it.each(["chat", "group", "joined"] as const)("keeps the first whole %s row through a turn and back during a reply", async (view) => {
  if (view === "joined") {
    const lines: RoomLine[] = messages.map(({ id, at, text }) => ({ id, at, text: text!, author: { kind: "host", id: "host", name: "Sam" }, files: [] }));
    await act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, createElement(TeamRoomTranscript, {
      lines, mine: () => false, base: "/api/joined/rooms/r", label: "Room", onReply: () => {},
    })))));
  } else await mount(view);
  const chat = pane();
  let width = 390;
  let top = 652;
  chat.getBoundingClientRect = () => new DOMRect(0, 60, width, 600);
  const [cut, whole] = chat.querySelectorAll<HTMLElement>("[data-mid]");
  cut.getBoundingClientRect = () => new DOMRect(0, top - 90 - chat.scrollTop, width, 150);
  whole.getBoundingClientRect = () => new DOMRect(0, 60 + top - chat.scrollTop, width, 140);
  await resize();
  width = 844;
  height = 1200;
  await resize();
  expect(chat.scrollTop).toBe(600);
  width = 390;
  height = 1500;
  await readUp(true);
  for (const [size, start] of [[844, 497], [390, 652]]) {
    width = size;
    top = start;
    height += 80;
    await resize();
    expect(Math.abs(whole.getBoundingClientRect().top - chat.getBoundingClientRect().top - 112)).toBeLessThanOrEqual(8);
  }
});

it.each(["chat", "group"] as const)("opens the last long %s message in place, and follows again once it is folded", async (view) => {
  const long = messages.with(-2, { ...messages[14], text: "line\n".repeat(60) });
  vi.mocked(fetch).mockImplementation(async (url) => String(url).startsWith("/api/bots")
    ? Response.json({ bots: [{ ...bot, messages: long }], groups: [{ ...group, messages: long }], computerControl: {} }) : new Promise<Response>(() => {}));
  await mount(view);
  await resize();
  expect(pane().scrollTop).toBe(900);
  const press = async (by: number) => {
    const toggle = pane().querySelector<HTMLButtonElement>("[data-fold-toggle]")!;
    const label = toggle.textContent;
    await act(async () => {
      // the row's new height is there as soon as it is redrawn
      vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
        return this.hasAttribute("data-orbit-transcript") ? height + (toggle.textContent === label ? 0 : by) : 0;
      });
      toggle.click();
    });
    height += by;
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute("data-orbit-transcript") ? height : 0;
    });
    await resize();
  };
  await press(1200);
  expect(pane().scrollTop).toBe(900);
  await press(-1200);
  height += 120;
  await resize();
  expect(pane().scrollTop).toBe(1020);
});

it.each(["save only", "save first", "cancel first"])("keeps a stopped reply in place and follows the next one, %s", async (order) => {
  if (order !== "save only") localStorage.setItem("omb-reply-style", "live");
  vi.mocked(fetch).mockImplementation(async (url) => String(url).startsWith("/api/bots")
    ? Response.json({ bots: [{ ...bot, busy: true, activity: "working" }], groups: [], computerControl: {} }) : new Promise<Response>(() => {}));
  const tell = (frame: unknown) => act(async () => Source.last.onmessage!({ data: JSON.stringify(frame), lastEventId: "" }));
  const event = { threadId: bot.threadId, turnId: "t", createdAt: 1 };
  await mount("chat");
  await tell({ kind: "runtime", event: { ...event, type: "turn.started" } });
  await tell({ kind: "runtime", event: { ...event, type: "content.delta", streamKind: "assistant_text", delta: "half a reply" } });
  await act(async () => vi.advanceTimersByTime(1000));
  await resize();
  await act(async () => store.dispatch({ type: "interrupt", botId: bot.id }));
  if (order !== "save only") vi.spyOn(pane(), "clientHeight", "get").mockReturnValue(536);
  await resize();
  expect.soft(pane().scrollTop).toBe(900);
  const cancel = () => tell({ kind: "runtime", event: { ...event, type: "turn.completed", ok: false, stopReason: "cancelled" } });
  if (order === "cancel first") await cancel();
  await act(async () => vi.advanceTimersToNextFrame());
  expect(pane().textContent).toContain("half a reply");
  height += 22;
  await tell({ kind: "message", threadId: bot.threadId, message: { id: "half", parentId: "m15", role: "bot", kind: "text", at: 20, text: "half a reply", stopped: true } });
  if (order === "save first") await cancel();
  await act(async () => vi.advanceTimersToNextFrame());
  await resize();
  expect(pane().textContent!.split("half a reply")).toHaveLength(2);
  expect(pane().scrollTop).toBe(900);
  vi.spyOn(pane(), "clientHeight", "get").mockReturnValue(600);
  height += 100;
  await tell({ kind: "message", threadId: bot.threadId, message: { id: "next", parentId: "half", role: "bot", kind: "text", at: 21, text: "news" } });
  await act(async () => vi.advanceTimersToNextFrame());
  await resize();
  expect(pane().scrollTop).toBe(1022);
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
