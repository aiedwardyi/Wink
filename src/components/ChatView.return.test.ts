// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { StoreProvider, useStore, type Bot, type Message } from "@/state/store";
import type { RoutineRun } from "@/lib/routines";
import { ChatView } from "./ChatView";

vi.mock("shiki", () => ({ codeToHtml: async (code: string) => `<pre><code>${code}</code></pre>` }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const ROW = 30;
const VIEW = 600;
const thread = (p: string, length: number) => Array.from({ length }, (_, i): Message =>
  ({ id: `${p}${i}`, parentId: i ? `${p}${i - 1}` : undefined, at: i + 1, role: i % 2 ? "bot" : "user", kind: "text", text: `${p} row ${i};` }));
const all = { "thread-a": thread("a", 1000), "thread-b": thread("b", 1000) };
const bot = (id: "a" | "b") => ({ id, threadId: `thread-${id}`, name: id, title: "", description: "", notifications: false,
  color: "iris", unread: false, modelSelection: { instanceId: "inst", model: "m" }, messages: all[`thread-${id}`].slice(-200), hasMore: true }) as unknown as Bot;
const wake = (id: string, reply: string) => ({ id, routineId: id, routineName: "Wake", botId: "a", status: "completed", wake: true, wakeChat: true,
  runOn: "local", sourceThreadId: "thread-a", replyMessageId: reply, scheduledFor: 1, startedAt: 1, finishedAt: 2 }) as unknown as RoutineRun;

let store: ReturnType<typeof useStore>;
let source: { onmessage?: (event: { data: string; lastEventId: string }) => void };
let posts: string[];
let unmount: () => Promise<void>;

async function open(routineRuns: RoutineRun[] = []) {
  posts = [];
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"] });
  vi.stubGlobal("EventSource", class { onmessage?: never; close() {} constructor() { source = this; } });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private seen: (entries: object[]) => void, private options?: IntersectionObserverInit) {}
    observe(row: Element) { if (!this.options?.rootMargin) queueMicrotask(() => { if (row.isConnected) this.seen([{ isIntersecting: true }]); }); }
    unobserve() {} disconnect() {}
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (init?.method === "POST") posts.push(path);
    const seen = routineRuns.find((run) => path === `/api/routine-runs/${run.id}/seen`);
    if (seen) return Response.json({ run: Object.assign(seen, { seenAt: 9 }) });
    if (path === "/api/bots?messages=200") return Response.json({ bots: [bot("a"), bot("b")], groups: [], computerControl: {} });
    if (path.startsWith("/api/routines")) return Response.json({ routines: [], runs: routineRuns });
    const page = path.match(/^\/api\/threads\/(thread-[ab])\/messages\?(?:around=(\w+)&limit=200|limit=200&before=(\w+).*)$/);
    if (page) {
      const rows = all[page[1] as keyof typeof all];
      const at = rows.findIndex((row) => row.id === (page[2] ?? page[3]));
      const start = Math.max(0, page[2] ? at - 99 : at - 200);
      return Response.json({ messages: rows.slice(start, page[2] ? at + 101 : at), hasMore: start > 0 });
    }
    return new Promise<Response>(() => {});
  }));
  // Every mounted message is one fixed-height line, so positions are real numbers.
  const lines = () => [...document.querySelectorAll("[data-orbit-transcript] [data-mid]")];
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return this.hasAttribute("data-orbit-transcript") ? VIEW : 0; });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) { return this.hasAttribute("data-orbit-transcript") ? lines().length * ROW : 0; });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const pane = this.closest("[data-orbit-transcript]");
    if (pane === this) return new DOMRect(0, 0, 400, VIEW);
    const line = this.closest("[data-mid]");
    return pane && line && line !== this ? new DOMRect(0, lines().indexOf(line) * ROW - pane.scrollTop, 400, ROW) : new DOMRect();
  });
  vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(function (this: HTMLElement, to?: ScrollToOptions | number) {
    if (typeof to === "object") this.scrollTop = Math.max(0, Math.min(to.top ?? 0, this.scrollHeight - this.clientHeight));
  });
  function Live() {
    store = useStore();
    const shown = store.state.bots.find((item) => item.id === store.state.selectedId) ?? store.state.bots[0];
    return shown ? createElement(ChatView, { bot: shown }) : null;
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  unmount = async () => { await act(async () => root.unmount()); host.remove(); };
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Live))));
  await snapshot();
  return host;
}
const snapshot = () => act(async () => { source.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c1" }), lastEventId: "" }); });
const select = async (id: string) => {
  await act(async () => store.dispatch({ type: "select", id, openWake: true }));
  // runs the frames and timers a switch starts, so a late jump shows before the caller looks
  await act(() => vi.advanceTimersByTimeAsync(80));
};
const visible = () => {
  const pane = document.querySelector("[data-orbit-transcript]")!;
  return [...pane.querySelectorAll("[data-mid]")].filter((row) => {
    const box = row.lastElementChild!.getBoundingClientRect();
    return box.bottom > 0 && box.top < VIEW;
  }).map((row) => row.getAttribute("data-mid"));
};

afterEach(async () => {
  await unmount();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

it.each([false, true])("opens at the newest message after leaving a chat scrolled up (connection replaced while away: %s)", async (replaced) => {
  const host = await open();
  await select("a");
  expect(visible()).toContain("a999");
  const pane = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
  await act(async () => { pane.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true })); });
  for (let i = 0; i < 4; i++) {
    const more = [...host.querySelectorAll("button")].find((item) => item.textContent?.includes("Show earlier messages"));
    await act(async () => more!.click());
  }
  await act(async () => { pane.scrollTop = 0; pane.dispatchEvent(new Event("scroll")); });
  expect(visible()).not.toContain("a999");
  await select("b");
  expect(visible()).toContain("b999");
  if (replaced) await snapshot();
  await select("a");
  expect(visible()).toContain("a999");
  expect(host.textContent).not.toContain("Jump to latest");
});

it("opens at the newest message when older self-set wakes were not seen, and marks them seen", async () => {
  await open([wake("one", "a801"), wake("two", "a901")]);
  await select("b");
  await select("a");
  expect(visible()).toContain("a999");
  await vi.waitFor(() => expect(posts.filter((path) => path.endsWith("/seen")).sort()).toEqual(["/api/routine-runs/one/seen", "/api/routine-runs/two/seen"]));
});

it("still lands on an old message the reader picked", async () => {
  await open();
  await select("b");
  await select("a");
  await act(async () => store.dispatch({ type: "focusMessage", threadId: "thread-a", messageId: "a300" }));
  await vi.waitFor(() => expect(visible()).toContain("a300"));
});
