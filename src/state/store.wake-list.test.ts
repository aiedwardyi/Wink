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

it("uses the new link for a list left on Wi-Fi when the phone wakes on data without going offline", async () => {
  let reads = 0;
  await mount(async (signal) => {
    if (++reads > 1) return answer();
    return new Promise<Response>((_, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason));
    });
  });
  const wifi = PhoneStream.last;
  const hello = () => act(async () => {
    PhoneStream.last.onopen?.();
    PhoneStream.last.frame("hello");
  });
  await hello();
  const show = (state: DocumentVisibilityState) => act(async () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await show("hidden");
  await advance(5_000);
  await show("visible");
  expect(wifi.close).toHaveBeenCalledOnce();
  expect(PhoneStream.last).not.toBe(wifi);
  await hello();
  await advance(2_000);
  const atTwo = latest();
  for (let i = 0; i < 6; i++) {
    await act(async () => PhoneStream.last.frame("ping"));
    await advance(10_000);
  }
  const whileStuck = { atTwo, atMinute: latest(), connected: store.state.connected, reads };
  await act(async () => {
    window.dispatchEvent(new Event("offline"));
    window.dispatchEvent(new Event("online"));
  });
  await hello();
  expect(latest()).toBe("newest");
  expect(whileStuck).toEqual({ atTwo: "newest", atMinute: "newest", connected: true, reads: 2 });
});
