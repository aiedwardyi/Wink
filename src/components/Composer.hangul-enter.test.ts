// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { StoreProvider, useStore, type Bot, type Group } from "@/state/store";

import { Composer } from "./Composer";

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const bot: Bot = {
  id: "bot-ko", threadId: "thread-ko", name: "하늘", title: "", description: "",
  notifications: false, color: "blue", unread: false, messages: [], busy: false, activity: "idle",
  modelSelection: { instanceId: "steers", model: "m" },
};

const group: Group = {
  id: "room-ko", threadId: "room-thread-ko", name: "Launch", memberIds: [bot.id], bulletin: "",
  defaultResponder: { kind: "everyone" }, unread: false, createdAt: 1, messages: [], working: false,
};

// happy-dom drops CompositionEvent's data init
const composition = (type: string, data: string) => {
  const event = new CompositionEvent(type, { bubbles: true });
  Object.defineProperty(event, "data", { value: data });
  return event;
};

let unmount: (() => Promise<void>) | null = null;

afterEach(async () => {
  await unmount?.();
  unmount = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function mount(room: boolean) {
  const posts: string[] = [];
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (path === "/api/bots?messages=200") return Response.json({ bots: [bot], groups: [group], computerControl: {} });
    if (path === "/api/instances") return Response.json({ instances: [{ instanceId: "steers", capabilities: { queueing: true }, models: { options: [] } }] });
    if (init?.method === "POST" && path.endsWith("/messages")) {
      posts.push(JSON.parse(String(init.body)).text);
      return Response.json({ ok: true, threadId: room ? group.threadId : bot.threadId }, { status: 202 });
    }
    return Response.json({ error: "not in this test" }, { status: 404 });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  let store!: ReturnType<typeof useStore>;
  function Probe() {
    store = useStore();
    return createElement(Composer, room ? { group, members: [bot] } : { bot });
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await act(async () => {
    FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c1" }), lastEventId: "" });
  });
  await vi.waitFor(() => expect(store.state.hydrated).toBe(true));
  await vi.waitFor(() => expect(store.state.instances).toHaveLength(1));
  const box = host.querySelector("textarea")!;
  const enter = (init: KeyboardEventInit) => {
    const event = new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true, ...init });
    box.dispatchEvent(event);
    return event;
  };
  // Chromium's order for an Enter that ends a composition: the IME's 229, compositionend, then the real Enter.
  const composeThenEnter = async (text: string, committed: string, repeat = false) => {
    const keys: KeyboardEvent[] = [];
    await act(async () => {
      box.dispatchEvent(composition("compositionstart", ""));
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, text);
      box.dispatchEvent(new Event("input", { bubbles: true }));
      keys.push(enter({ keyCode: 229, isComposing: true }));
      box.dispatchEvent(composition("compositionend", committed));
      keys.push(enter({ keyCode: 13, repeat }));
    });
    return keys;
  };
  return { box, posts, enter, composeThenEnter };
}

describe.each([{ room: false }, { room: true }])("Enter that ends a composition, room $room", ({ room }) => {
  it("sends the whole Hangul line once on that Enter, with no added line", async () => {
    const ui = await mount(room);
    const [confirm, real] = await ui.composeThenEnter("안녕하세요", "요");
    expect(confirm!.defaultPrevented).toBe(false);
    expect(real!.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(ui.posts).toEqual(["안녕하세요"]));
    expect(ui.box.value).toBe("");
  });

  it("sends when that real Enter counts as a held key", async () => {
    const ui = await mount(room);
    await ui.composeThenEnter("안녕하세요", "요", true);
    await vi.waitFor(() => expect(ui.posts).toEqual(["안녕하세요"]));
  });

  it("does not send on a Japanese candidate-pick Enter", async () => {
    const ui = await mount(room);
    const [, real] = await ui.composeThenEnter("日本語", "日本語");
    expect(real!.defaultPrevented).toBe(false);
    expect(ui.posts).toEqual([]);
    expect(ui.box.value).toBe("日本語");
  });

  it("keeps Shift+Enter a newline after Hangul", async () => {
    const ui = await mount(room);
    await act(async () => {
      ui.box.dispatchEvent(composition("compositionstart", ""));
      ui.box.dispatchEvent(composition("compositionend", "요"));
    });
    const shift = ui.enter({ keyCode: 13, shiftKey: true });
    expect(shift.defaultPrevented).toBe(false);
    expect(ui.posts).toEqual([]);
  });
});
