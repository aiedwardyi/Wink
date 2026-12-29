// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ModelPickerControl } from "@/components/ModelPicker";
import { TimelinePane } from "@/components/TimelinePane";
import { I18nProvider } from "@/lib/i18n";
import { StoreProvider, useStore, useStreaming, type Bot, type InstanceInfo, type Message } from "./store";

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor(readonly url: string) {
    FakeEventSource.last = this;
  }
}

const text = (id: string, i: number): Message => ({ id: `${id}-${i}`, at: i, role: "bot", kind: "text", text: `line ${i}` });
const botOf = (id: string, messages: Message[]) =>
  ({
    id,
    threadId: `t-${id}`,
    name: id,
    unread: false,
    messages,
    modelSelection: { instanceId: "inst", model: "m" },
  }) as unknown as Bot;

let store: ReturnType<typeof useStore>;
let stream: ReturnType<typeof useStreaming>;
let unmount: (() => Promise<void>) | null = null;

afterEach(async () => {
  await unmount?.();
  unmount = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function mount(snapshot: () => Promise<Response>, child?: ReactNode, fetchOther = (_url: string) => new Promise<Response>(() => {})) {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => (String(url) === "/api/bots?messages=200" ? snapshot() : fetchOther(String(url)))));
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  function Probe() {
    store = useStore();
    stream = useStreaming();
    return null;
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe), child)));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  return host;
}

async function hello(cursor = "stream00:1") {
  await act(async () => {
    FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor }), lastEventId: "" });
  });
}

async function hide() {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  await act(async () => document.dispatchEvent(new Event("visibilitychange")));
}

describe("chat catch-up on return", () => {
  it("shows the whole replay at once, and what had come when the first connection breaks halfway", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await mount(async () => Response.json({ bots: [botOf("b1", [text("b1", 0)])], groups: [], cursor: "stream00:1" }));
    await hello();
    const wake = async (shown: number) => {
      await hide();
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      await act(async () => document.dispatchEvent(new Event("visibilitychange")));
      expect(FakeEventSource.last!.url).toBe("/api/events?since=stream00%3A" + shown);
      await act(async () => FakeEventSource.last!.onmessage!({
        data: JSON.stringify({ kind: "hello", resumed: true, cursor: "stream00:4" }), lastEventId: "",
      }));
    };
    const line = (i: number) => act(async () => FakeEventSource.last!.onmessage!({
      data: JSON.stringify({ kind: "message", threadId: "t-b1", message: text("b1", i) }), lastEventId: `stream00:${i + 1}`,
    }));
    const lines = (...ids: number[]) => ids.map(i => text("b1", i));
    await wake(1);
    await line(1);
    expect(store.state.bots[0].messages).toEqual(lines(0));
    await wake(2);
    expect(store.state.bots[0].messages).toEqual(lines(0, 1));
    await line(2);
    expect(store.state.bots[0].messages).toEqual(lines(0, 1));
    await line(3);
    expect(store.state.bots[0].messages).toEqual(lines(0, 1, 2, 3));
  });

  it.each(["offline", "during hydration", "during hydration and covered by the snapshot"])(
    "refreshes an open Timeline for a pick saved %s",
    async (when) => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      const bots = [botOf("b1", [text("b1", 0)])];
      const saved: Message = { id: "save", at: 1, role: "bot", kind: "activity", tool: { name: "memory.save", ok: true, memoryBotId: "b1" } };
      let resolveSnapshot!: (response: Response) => void;
      const replacement = new Promise<Response>((resolve) => { resolveSnapshot = resolve; });
      const snapshot = vi.fn(() => replacement)
        .mockResolvedValueOnce(Response.json({ bots, cursor: "stream00:1" }));
      const entry = { id: "2026-11-18 09:00", key: "layout", picked: "Old layout", over: [], overPictures: [], files: [], tweaks: [] };
      const topic = vi.fn(() => Response.json({ entries: [entry] }));
      const host = await mount(
        snapshot,
        createElement(TimelinePane, { botId: "b1", threadId: "t-b1", maximized: false, closing: false }),
        async (url) => url.endsWith("/memory/topics/decisions.md") ? topic() : new Response(null, { status: 404 }),
      );
      await hello();
      expect(store.state.hydrated).toBe(true);
      expect(host.textContent).toContain("Old layout");
      await hide();
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      await act(async () => window.dispatchEvent(new Event("focus")));
      expect(FakeEventSource.last!.url).toBe("/api/events?since=stream00%3A1");
      await hello("stream00:600");
      expect(snapshot).toHaveBeenCalledTimes(2);
      const previousReads = topic.mock.calls.length;
      topic.mockImplementation(() => Response.json({ entries: [entry, { ...entry, id: "2026-11-18 10:00", key: "spacing", picked: "New spacing" }] }));
      if (when !== "offline") {
        await act(async () => FakeEventSource.last!.onmessage!({
          data: JSON.stringify({ kind: "message", threadId: "t-b1", message: saved }),
          lastEventId: "stream00:601",
        }));
      }
      expect(host.textContent).toContain("Old layout");
      expect(host.textContent).not.toContain("New spacing");
      const covered = when !== "during hydration";
      await act(async () => resolveSnapshot(Response.json({
        bots: covered ? [botOf("b1", [text("b1", 0), saved])] : bots,
        cursor: when === "during hydration and covered by the snapshot" ? "stream00:601" : "stream00:600",
      })));
      expect(store.state.bots[0]?.messages?.filter(({ id }) => id === saved.id)).toHaveLength(1);
      expect(topic).toHaveBeenCalledTimes(previousReads + 1);
      expect(host.textContent).toContain("New spacing");
    },
  );

  it.each(["visibilitychange", "focus", "online", "pageshow"])(
    "keeps the chat visible while replaying missing messages on %s",
    async (event) => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      const snapshot = vi.fn(async () => Response.json({
        bots: [botOf("b1", [text("b1", 0)])], groups: [], computerControl: {}, cursor: "stream00:1",
      }));
      await mount(snapshot);
      vi.mocked(fetch).mockImplementation(async (url) => String(url) === "/api/bots?messages=200"
        ? snapshot()
        : Response.json({ error: "not in this test" }, { status: 404 }));
      await hello();
      await vi.waitFor(() => expect(store.state.bots).toHaveLength(1));
      await hide();
      const oldSource = FakeEventSource.last!;
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");

      await act(async () => {
        const target = event === "visibilitychange" ? document : window;
        target.dispatchEvent(Object.assign(new Event(event), { persisted: true }));
      });
      expect(oldSource.close).toHaveBeenCalledOnce();
      expect(FakeEventSource.last!.url).toBe("/api/events?since=stream00%3A1");
      expect(store.state.bots[0].messages).toEqual([text("b1", 0)]);
      expect(store.state.hydrated).toBe(true);

      await act(async () => {
        FakeEventSource.last!.onmessage!({
          data: JSON.stringify({ kind: "hello", resumed: true, cursor: "stream00:2" }), lastEventId: "",
        });
        FakeEventSource.last!.onmessage!({
          data: JSON.stringify({ kind: "message", threadId: "t-b1", message: text("b1", 1) }), lastEventId: "stream00:2",
        });
      });
      expect(store.state.bots[0].messages).toEqual([text("b1", 0), text("b1", 1)]);
      expect(snapshot).toHaveBeenCalledOnce();
    },
  );
});

describe("text streamed while hidden", () => {
  it("is on screen when the window returns, before any animation frame", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const snapshot = async () => Response.json({ bots: [botOf("b1", [text("b1", 0)])], groups: [], computerControl: {} });
    await mount(snapshot);
    vi.mocked(fetch).mockImplementation(async (url) => String(url) === "/api/bots?messages=200"
      ? snapshot()
      : Response.json({ error: "not in this test" }, { status: 404 }));
    await hello();
    await vi.waitFor(() => expect(store.state.hydrated).toBe(true));
    await hide();
    await act(async () => {
      FakeEventSource.last!.onmessage!({
        data: JSON.stringify({ kind: "runtime", event: { type: "content.delta", threadId: "t-b1", streamKind: "assistant_text", delta: "Hello" } }),
        lastEventId: "c2",
      });
    });
    expect(stream.streaming["t-b1"]).toBeUndefined();

    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(stream.streaming["t-b1"]).toBe("Hello");
  });
});

describe("page reload after the tab was discarded", () => {
  it("shows the last chat before the stream or snapshot answers", async () => {
    const bots = [botOf("b1", [text("b1", 0)]), botOf("b2", [text("b2", 0), text("b2", 1)])];
    await mount(async () => Response.json({ bots, groups: [], computerControl: {} }));
    await hello();
    await vi.waitFor(() => expect(store.state.bots).toHaveLength(2));
    await act(async () => store.dispatch({ type: "select", id: "b2" }));
    await hide();
    await unmount!();
    unmount = null;
    vi.restoreAllMocks();

    await mount(() => new Promise<Response>(() => {}));
    expect(store.state.bots.map((b) => b.id)).toEqual(["b1", "b2"]);
    expect(store.state.selectedId).toBe("b2");
    expect(store.state.bots[1].messages.map((m) => m.text)).toEqual(["line 0", "line 1"]);
    expect(store.state.hydrated).toBe(false);
  });

  it("replaces the cached chat with the live snapshot", async () => {
    await mount(async () => Response.json({ bots: [botOf("b1", [text("b1", 0)])], groups: [], computerControl: {} }));
    await hello();
    await vi.waitFor(() => expect(store.state.bots).toHaveLength(1));
    await hide();
    await unmount!();
    unmount = null;
    vi.restoreAllMocks();

    await mount(async () => Response.json({ bots: [botOf("b1", [text("b1", 0), text("b1", 1)])], groups: [], computerControl: {} }));
    expect(store.state.bots[0].messages).toHaveLength(2);
    await hello();
    await vi.waitFor(() => expect(store.state.bots[0].messages).toHaveLength(2));
    expect(store.state.hydrated).toBe(true);
  });

  it("keeps only a recent tail without screen pixels", async () => {
    const messages = Array.from({ length: 200 }, (_, i) => text("b1", i));
    messages.push({ id: "shot", at: 200, role: "bot", kind: "screen", png: "AAAA" } as Message);
    await mount(async () => Response.json({ bots: [botOf("b1", messages)], groups: [], computerControl: {} }));
    await hello();
    await vi.waitFor(() => expect(store.state.bots).toHaveLength(1));
    await hide();
    await unmount!();
    unmount = null;
    vi.restoreAllMocks();

    await mount(() => new Promise<Response>(() => {}));
    const cached = store.state.bots[0].messages;
    expect(cached.length).toBeLessThan(200);
    expect(cached.at(-1)?.id).toBe("shot");
    expect(cached.at(-1)?.png).toBeUndefined();
  });

  it("paints the model chip's engine icon before the instances load", async () => {
    const claude = {
      instanceId: "inst",
      driverKind: "claudeAgent",
      displayName: "Claude",
      snapshot: { state: "available" },
      models: { default: "m", options: [{ id: "m", label: "Fable 5.1" }] },
    } as InstanceInfo;
    await mount(async () => Response.json({ bots: [botOf("b1", [text("b1", 0)])], groups: [], computerControl: {} }));
    await hello();
    await vi.waitFor(() => expect(store.state.bots).toHaveLength(1));
    await act(async () => store.dispatch({ type: "instances", instances: [claude] }));
    await hide();
    await unmount!();
    unmount = null;
    vi.restoreAllMocks();

    await mount(() => new Promise<Response>(() => {}));
    const chip = renderToStaticMarkup(
      createElement(I18nProvider, null, createElement(ModelPickerControl, { bot: store.state.bots[0], store })),
    );
    expect(chip).not.toContain("lucide-sparkles");
    expect(chip).toContain("Fable 5.1");
  });

  it("stays on the connecting screen on a first load with nothing cached", async () => {
    await mount(() => new Promise<Response>(() => {}));
    expect(store.state.bots).toEqual([]);
  });
});
