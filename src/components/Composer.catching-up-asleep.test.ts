// @vitest-environment happy-dom
// What the chat says while the PC is asleep and nothing can arrive.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { StoreProvider, useStore, type Bot, type Message } from "@/state/store";

import { ChatView } from "./ChatView";

vi.mock("shiki", () => ({ codeToHtml: async (code: string) => `<pre><code>${code}</code></pre>` }));

let asleep = false;
class FakeEventSource {
  static last: FakeEventSource;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor(readonly url: string) {
    FakeEventSource.last = this;
    if (asleep) setTimeout(() => this.onerror?.(), 50);
  }
}

const T0 = 1_795_052_000_000;
const bot: Bot = {
  id: "b1", threadId: "t1", name: "Teacher", title: "", description: "", notifications: false,
  color: "blue", unread: false, busy: false, activity: "idle", modelSelection: { instanceId: "inst", model: "m" },
  messages: [
    { id: "q1", parentId: null, at: T0, role: "user", kind: "text", text: "Order six apricots" },
    { id: "a1", parentId: "q1", at: T0 + 500, role: "bot", kind: "text", text: "Ordered." },
  ] as Message[], activeLeafId: "a1",
} as Bot;

let host: HTMLDivElement;
let unmount: (() => Promise<void>) | undefined;

beforeEach(() => {
  asleep = false;
  vi.useFakeTimers();
  vi.setSystemTime(T0 + 1_000);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

it("does not say it is catching up while the PC is asleep", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const path = String(url);
    if (asleep) throw new TypeError("Failed to fetch");
    if (path === "/api/bots?messages=200") return Response.json({ bots: [bot], groups: [], computerControl: {}, cursor: "s:1" });
    if (path === "/api/instances") return Response.json({ instances: [{ instanceId: "inst", driverKind: "codex", displayName: "Engine", models: { default: "m", options: [] }, snapshot: { state: "available" } }] });
    if (path.startsWith("/api/catching-up/")) return Response.json({ catchingUp: false });
    return Response.json({}, { status: 404 });
  }));
  let store!: ReturnType<typeof useStore>;
  function Probe() {
    store = useStore();
    const current = store.state.bots.find((candidate) => candidate.id === "b1");
    return current ? createElement(ChatView, { bot: current }) : null;
  }
  host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, createElement(Probe)))));
  unmount = async () => { await act(async () => root.unmount()); host.remove(); };
  await act(async () => FakeEventSource.last.onopen!());
  await act(async () => FakeEventSource.last.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "s:1", now: T0 + 1_000 }), lastEventId: "" }));
  await act(async () => { store.dispatch({ type: "select", id: "b1" }); await vi.advanceTimersByTimeAsync(3_000); });
  const says = () => [...host.querySelectorAll('[role="status"]')].map((row) => row.textContent!.trim()).filter(Boolean);
  expect(host.textContent).toContain("Ordered.");
  expect(says()).toEqual([]);

  // the PC goes to sleep while the chat is open
  asleep = true;
  await act(async () => FakeEventSource.last.onerror!());
  for (let minute = 0; minute < 10; minute++) await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(says()).toEqual(["Reconnecting"]);
});
