// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { applyLocale } from "@/lib/i18n";
import { AppErrorBanner } from "@/components/AppErrorBanner";
import { StoreProvider, useStore, type Bot, type Group } from "@/state/store";
import { takeNoteHome } from "./notes-home";

class FakeEventSource {
  static last: FakeEventSource;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close() {}
  constructor() { FakeEventSource.last = this; }
}

const bot = { id: "b1", threadId: "t-bot", name: "Atlas", busy: true, activity: "working", messages: [], modelSelection: { instanceId: "inst", model: "m" } } as unknown as Bot;
const group = { id: "g1", threadId: "t-group", name: "Design", memberIds: [bot.id], busyBotId: null, messages: [] } as unknown as Group;
let unmount: (() => Promise<void>) | undefined;

afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  savedFrom = "Design";
  localStorage.clear();
  applyLocale("en");
});

let savedFrom = "Design";

async function mount(open: boolean) {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/bots?messages=200") return Response.json({ bots: [bot], groups: [group], computerControl: {} });
    if (url === "/api/notes-home") return Response.json({ botId: bot.id, threadId: "t-notes", open, bot: "Atlas", group: savedFrom });
    if (url.startsWith("/api/bots/b1/tasks/t-notes") && init?.method === "POST") return Response.json({ error: "this bot is working - stop it before switching tasks" }, { status: 409 });
    if (url.startsWith("/api/threads/")) return Response.json({ messages: [], hasMore: false });
    return Response.json({ error: "not in this test" }, { status: 404 });
  });
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  let store!: ReturnType<typeof useStore>;
  function Probe() {
    store = useStore();
    return createElement(AppErrorBanner);
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  unmount = async () => { await act(async () => root.unmount()); host.remove(); };
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
  await act(async () => FakeEventSource.last.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c1" }), lastEventId: "" }));
  await vi.waitFor(() => expect(store.state.bots).toHaveLength(1));
  const switches = () => fetch.mock.calls.filter(([url]) => String(url).startsWith("/api/bots/b1/tasks/t-notes"));
  return { store: () => store, switches, host };
}

it.each([
  ["en", "Saved to Atlas's notes from Design"],
  ["ko", "Design에서 Atlas의 노트로 저장했어요"],
] as const)("a working bot stays put and the %s banner says where the line went", async (locale, expected) => {
  applyLocale(locale);
  const { store, switches, host } = await mount(false);
  await act(async () => takeNoteHome(store().dispatch, group.id, "m1"));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(store().state.notice?.text).toBe(expected);
  expect(store().state.error).toBeNull();
  expect(host.textContent).toBe(expected);
  expect(host.querySelector("svg.lucide-check.text-success")).not.toBeNull();
  expect(host.querySelector("svg.lucide-triangle-alert")).toBeNull();
  expect(switches()).toEqual([]);
});

it("an idle bot opens its notes chat", async () => {
  const { store, switches } = await mount(true);
  await act(async () => takeNoteHome(store().dispatch, group.id, "m1"));
  await vi.waitFor(() => expect(switches()).toHaveLength(1));
});

it("a saved line never wipes an error, and its clear never takes down a later line", async () => {
  const { store, host } = await mount(false);
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  await act(async () => store().dispatch({ type: "error", message: "Couldn't copy. Try again." }));
  await act(async () => takeNoteHome(store().dispatch, group.id, "m1"));
  expect(store().state.error).toBe("Couldn't copy. Try again.");
  expect(host.querySelector("svg.lucide-triangle-alert")).not.toBeNull();
  await act(async () => store().dispatch({ type: "error", message: null }));
  expect(host.textContent).toBe("Saved to Atlas's notes from Design");
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  savedFrom = "Launch";
  await act(async () => takeNoteHome(store().dispatch, group.id, "m2"));
  await act(async () => store().dispatch({ type: "error", message: "Couldn't copy. Try again." }));
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(store().state.error).toBe("Couldn't copy. Try again.");
  expect(store().state.notice?.text).toBe("Saved to Atlas's notes from Launch");
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(store().state.notice).toBeNull();
  expect(store().state.error).toBe("Couldn't copy. Try again.");
});
