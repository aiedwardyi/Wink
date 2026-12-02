// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { StoreProvider } from "@/state/store";

import { CommandPalette } from "./CommandPalette";

class FakeEventSource {
  static current: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();

  constructor() {
    FakeEventSource.current = this;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("CommandPalette rooms", () => {
  it("offers a normal room but not a bot-to-bot channel", async () => {
    const room = (id: string, name: string, dm?: boolean) => ({ id, threadId: `${id}-thread`, name, memberIds: [], messages: [], dm });
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) =>
        path === "/api/bots?messages=200"
          ? new Response(JSON.stringify({ bots: [], groups: [room("dm-1", "Career and Wink", true), room("room-1", "Launch room")] }))
          : new Response(JSON.stringify({ error: "not in this test" }), { status: 404 })),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(StoreProvider, null, createElement(CommandPalette, {}))));
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
        lastEventId: "",
      }));
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true }));
      });
      await vi.waitFor(() => expect(host.textContent).toContain("Launch room"));
      expect(host.textContent).not.toContain("Career and Wink");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

describe("CommandPalette message hits", () => {
  it("drops hits inside a hidden bot-to-bot channel and keeps the rest", async () => {
    const mirrored = { id: "m1", role: "bot", kind: "text", at: 1, text: "hi", from: { botId: "wink", name: "Wink", color: "blue" } };
    const sent = { id: "m2", role: "user", kind: "text", at: 2, text: "hello" };
    const group = (id: string, name: string, dm: boolean, messages: unknown[]) =>
      ({ id, threadId: `${id}-thread`, name, memberIds: [], messages, dm });
    const hit = (id: string, extra: Record<string, string>) => ({
      threadId: `${id}-thread`, messageId: id, name: id, role: "user", kind: "text", at: 1,
      snippet: `needle in ${id}`, matchStart: 0, matchLength: 6, onActivePath: true, ...extra,
    });
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        if (path === "/api/bots?messages=200") {
          return new Response(JSON.stringify({
            bots: [{ id: "bot-1", name: "Chat bot", color: "#fff", messages: [] }],
            groups: [
              group("room-1", "Launch room", false, []),
              group("dm-hidden", "Career and Wink", true, [mirrored]),
              group("dm-joined", "Joined channel", true, [mirrored, sent]),
            ],
          }));
        }
        if (path.startsWith("/api/search")) {
          return new Response(JSON.stringify({
            hits: [
              hit("hidden-hit", { groupId: "dm-hidden" }),
              hit("room-hit", { groupId: "room-1" }),
              hit("bot-hit", { botId: "bot-1" }),
              hit("joined-hit", { groupId: "dm-joined" }),
            ],
          }));
        }
        return new Response(JSON.stringify({ error: "not in this test" }), { status: 404 });
      }),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(StoreProvider, null, createElement(CommandPalette, {}))));
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
        lastEventId: "",
      }));
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true }));
      });
      const input = host.querySelector("input")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "needle");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await vi.waitFor(() => expect(host.textContent).toContain("needle in room-hit"));
      expect(host.textContent).toContain("needle in bot-hit");
      expect(host.textContent).toContain("needle in joined-hit");
      expect(host.textContent).not.toContain("needle in hidden-hit");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

describe("CommandPalette IME confirm", () => {
  it.each([
    { name: "keyCode 229", init: { keyCode: 229 } },
    { name: "isComposing", init: { isComposing: true } },
  ])("an Enter that confirms a Korean syllable ($name) opens nothing, the next Enter does", async ({ init }) => {
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) =>
        path === "/api/bots?messages=200"
          ? new Response(JSON.stringify({ bots: [{ id: "bot-1", name: "민지", color: "#fff", messages: [] }], groups: [] }))
          : path.startsWith("/api/search")
            ? new Response(JSON.stringify({ hits: [] }))
            : new Response(JSON.stringify({ error: "not in this test" }), { status: 404 })),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(StoreProvider, null, createElement(CommandPalette, {}))));
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
        lastEventId: "",
      }));
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true }));
      });
      const input = host.querySelector("input")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "민");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await vi.waitFor(() => expect(host.textContent).toContain("민지"));
      const enter = (extra: KeyboardEventInit) => act(async () => {
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...extra }));
      });
      await enter(init);
      expect(host.querySelector('[role="dialog"]')).not.toBeNull();
      await enter({ keyCode: 13 });
      expect(host.querySelector('[role="dialog"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

describe("CommandPalette offline", () => {
  it("says the message search failed instead of nothing matched, and keeps names usable", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        if (path === "/api/bots?messages=200") {
          return new Response(JSON.stringify({ bots: [{ id: "bot-1", name: "Chat bot", color: "#fff", messages: [] }], groups: [] }));
        }
        if (path.startsWith("/api/search")) throw new TypeError("Failed to fetch");
        return new Response(JSON.stringify({ error: "not in this test" }), { status: 404 });
      }),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const type = (value: string) => act(async () => {
      const input = host.querySelector("input")!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    try {
      await act(async () => root.render(createElement(StoreProvider, null, createElement(CommandPalette, {}))));
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
        lastEventId: "",
      }));
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true }));
      });
      await type("known phrase");
      await vi.waitFor(() => expect(host.textContent).toContain("Couldn't search"));
      expect(host.textContent).not.toContain("Nothing matches");
      await type("chat");
      await vi.waitFor(() => expect(host.textContent).toContain("Couldn't search"));
      expect(host.textContent).toContain("Chat bot");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

describe("CommandPalette older matches", () => {
  const openWithMore = async (run: (host: HTMLElement, seen: string[]) => Promise<void>) => {
    const hit = (n: number) => ({
      threadId: "bot-1-thread", messageId: `m${n}`, name: "Chat bot", botId: "bot-1", role: "user", kind: "text", at: n,
      snippet: `needle ${n}`, matchStart: 0, matchLength: 6, onActivePath: true,
    });
    const seen: string[] = [];
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        if (path === "/api/bots?messages=200") return new Response(JSON.stringify({ bots: [{ id: "bot-1", name: "Chat bot", color: "#fff", messages: [] }], groups: [] }));
        if (path.startsWith("/api/search")) {
          seen.push(path);
          const full = path.includes("limit=100");
          return new Response(JSON.stringify({ hits: Array.from({ length: full ? 15 : 12 }, (_, n) => hit(n)), more: !full }));
        }
        return new Response(JSON.stringify({ error: "not in this test" }), { status: 404 });
      }),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(StoreProvider, null, createElement(CommandPalette, {}))));
      await act(async () => FakeEventSource.current!.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }), lastEventId: "" }));
      await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true })); });
      const input = host.querySelector("input")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "needle");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await vi.waitFor(() => expect(host.textContent).toContain("needle 11"));
      expect(host.textContent).not.toContain("needle 14");
      await run(host, seen);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  };
  const moreButton = (host: HTMLElement) => [...host.querySelectorAll("button")].find((button) => button.textContent === "Show more messages");

  it("offers the rest of the matches when the first page is full", async () => {
    await openWithMore(async (host, seen) => {
      const more = moreButton(host)!;
      expect(more).toBeDefined();
      await act(async () => more.click());
      await vi.waitFor(() => expect(host.textContent).toContain("needle 14"));
      expect(host.textContent).not.toContain("Show more messages");
      expect(seen.at(-1)).toContain("limit=100");
    });
  });

  it("keeps the row outside the scrolling list and reaches it with the arrow keys", async () => {
    await openWithMore(async (host) => {
      const more = moreButton(host)!;
      expect(more.closest(".overflow-y-auto")).toBeNull();
      const input = host.querySelector("input")!;
      await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })); });
      expect(more.className).toContain("bg-raised");
      await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })); });
      expect(more.className).not.toContain("bg-raised");
      await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
      await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
      await vi.waitFor(() => expect(host.textContent).toContain("needle 14"));
      expect(moreButton(host)).toBeUndefined();
    });
  });
});
