// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { StoreProvider, useStore } from "./store";

class PhoneStream {
  static last: PhoneStream;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor(readonly url: string) {
    PhoneStream.last = this;
  }
  frame(kind: string) {
    this.onmessage?.({ data: JSON.stringify({ kind, cursor: "s:7", resumed: false }), lastEventId: "" });
  }
}

const answer = () => Response.json({
  cursor: "s:7", groups: [],
  bots: [{ id: "b1", threadId: "t1", name: "Scout", color: "blue", unread: false,
    messages: [{ id: "m7", at: 7, role: "bot", kind: "text", text: "newest" }] }],
});

let store: ReturnType<typeof useStore>;
let root: ReturnType<typeof createRoot>;
const latest = () => store.state.bots[0]?.messages.at(-1)?.text;
const advance = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

async function mount(list: (signal?: AbortSignal) => Promise<Response>) {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", PhoneStream);
  window.location.href = "https://phone.example/";
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => url.startsWith("/api/bots?")
    ? list(init?.signal ?? undefined)
    : Promise.resolve(Response.json({ instances: [], routines: [], runs: [] })));
  function Probe() {
    store = useStore();
    return null;
  }
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
}

afterEach(async () => {
  await act(async () => root.unmount());
  localStorage.clear();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("shows the returned list within two seconds even when the stream has not opened", async () => {
  const list = vi.fn(async () => answer());
  await mount(list);
  expect(list).toHaveBeenCalledOnce();
  await advance(2_000);
  const atTwo = latest();
  await advance(8_000);
  expect({ atTwo, atTen: latest(), reads: list.mock.calls.length }).toEqual({ atTwo: "newest", atTen: "newest", reads: 1 });
});
