// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { StoreProvider, useStoreSelect } from "@/state/store";

import { CommandPalette } from "./CommandPalette";
import { SearchResults } from "./SearchResults";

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
      const previous = host.appendChild(document.createElement("textarea"));
      previous.focus();
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true }));
      });
      await vi.waitFor(() => expect(host.textContent).toContain("Launch room"));
      expect(host.textContent).not.toContain("Career and Wink");
      const input = host.querySelector("input")!;
      const press = (key: string, shiftKey = false) => act(async () => {
        document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));
      });
      await press("Tab", true);
      expect(document.activeElement).toBe(host.querySelector("button"));
      await press("Tab");
      expect(document.activeElement).toBe(input);
      await press("Escape");
      expect(document.activeElement).toBe(previous);
      await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true })); });
      const outside = host.querySelector('[role="dialog"]')!.parentElement!;
      const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      await act(async () => { outside.dispatchEvent(down); });
      if (!down.defaultPrevented) (document.activeElement as HTMLElement).blur();
      expect(document.activeElement).toBe(previous);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

describe("CommandPalette message hits", () => {
  it("keeps both lists and the marked hit while bots work and matching lines change", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("EventSource", FakeEventSource);
    const groups = ["one", "two"].map((id) => ({ id, threadId: id, name: id, messages: [], memberIds: [] }));
    let hits = groups.map(({ id }) => ({
      groupId: id, threadId: id, messageId: "old", name: id, role: "user", kind: "text",
      at: 1, snippet: `needle ${id}`, matchStart: 0, matchLength: 6, onActivePath: true,
    }));
    let now = 0;
    const calls: number[] = [];
    const pending: { due: number; answer: () => void }[] = [];
    vi.stubGlobal("fetch", async (path: string) => {
      if (path === "/api/bots?messages=200") return Response.json({ bots: [], groups });
      if (!path.startsWith("/api/search?")) return Response.json({});
      calls.push(Number(new URL(path, "http://localhost").searchParams.get("limit")));
      const response = Response.json({ hits });
      return new Promise<Response>((resolve) => pending.push({ due: now + 250, answer: () => resolve(response) }));
    });
    const advance = (ms: number) => act(async () => {
      now += ms;
      while (pending.length && pending[0]!.due <= now) pending.shift()!.answer();
    });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const send = (frame: object) => act(async () => FakeEventSource.current!.onmessage?.({ data: JSON.stringify(frame), lastEventId: "" }));
    const patch = (threadId: string, text: string) => send({ kind: "message.patch", threadId, message: { id: "old", role: "user", kind: "text", text, at: 1 } });
    const lists = ['[role="dialog"]', "[data-search-results]"];
    const rows = () => lists.map((scope) => [...host.querySelectorAll<HTMLButtonElement>(scope + " button[data-list-press]")]);
    const snippets = () => rows().map((list) => list.map((row) => row.querySelector(".line-clamp-2")!.textContent));
    try {
      await act(async () => root.render(createElement(StoreProvider, null, createElement(CommandPalette, {}),
        createElement(SearchResults, { query: "needle", onLanded() {} }))));
      await send({ kind: "hello", resumed: false, cursor: "c0" });
      await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true })); });
      const input = host.querySelector("input")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "needle");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await advance(250);
      expect(snippets()).toEqual(Array(2).fill(["needle one", "needle two"]));
      expect(calls.sort()).toEqual([12, 40]);
      await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
      const marked = rows()[0]![1]!;
      calls.length = 0;
      const empty = [0, 0];
      for (let i = 0; i < 30; i++) {
        await advance(100);
        await send({ kind: i % 2 ? "message" : "message.patch", threadId: "one",
          message: { id: `other-${i}`, role: "bot", kind: "text", text: "working", at: 10 + i } });
        rows().forEach((list, n) => { if (!list.length) empty[n]++; });
      }
      expect.soft({ requests: calls.length, empty }).toEqual({ requests: 0, empty: [0, 0] });
      expect.soft(marked.isConnected && !marked.disabled && marked.classList.contains("bg-raised")).toBe(true);
      await advance(250);
      calls.length = 0;
      hits[0]!.snippet = "needle changed";
      await patch("one", "needle changed");
      expect.soft(snippets()).toEqual(Array(2).fill(["needle one", "needle two"]));
      await advance(250);
      expect(snippets()).toEqual(Array(2).fill(["needle changed", "needle two"]));
      hits = hits.slice(1);
      await send({ kind: "group.deleted", groupId: "one" });
      expect.soft(snippets()).toEqual(Array(2).fill(["needle changed", "needle two"]));
      await advance(250);
      expect(snippets()).toEqual([["needle two"], ["needle two"]]);
      expect(calls.sort()).toEqual([12, 12, 40, 40]);
      await patch("one", "same id in another chat");
      expect(pending).toHaveLength(0);
      for (const text of ["needle early", "needle middle", "needle latest"]) {
        hits[0]!.snippet = text;
        await patch("two", text);
      }
      expect(pending).toHaveLength(2);
      await advance(250);
      expect(pending).toHaveLength(2);
      await advance(250);
      expect(snippets()).toEqual([["needle latest"], ["needle latest"]]);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("follows edits and room removal in both open searches without collapsing older hits", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("EventSource", FakeEventSource);
    const group = { id: "room", threadId: "thread", name: "Calendar", memberIds: [], messages: [] };
    let text = "needle today";
    vi.stubGlobal("fetch", async (path: string) => {
      if (path === "/api/bots?messages=200") return Response.json({ bots: [], groups: [group] });
      if (!path.startsWith("/api/search?")) return Response.json({});
      const limit = Number(new URL(path, "http://localhost").searchParams.get("limit"));
      const hits = Array.from({ length: text ? Math.min(13, limit) : 0 }, (_, i) => ({
        groupId: group.id, threadId: group.threadId, messageId: String(i), name: group.name, role: "user",
        kind: "text", at: i, snippet: i ? "needle" : text, matchStart: 0, matchLength: 6, onActivePath: true,
      }));
      return Response.json({ hits, more: hits.length === 12 });
    });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const send = (frame: object) => act(async () => FakeEventSource.current!.onmessage?.({ data: JSON.stringify(frame), lastEventId: "" }));
    const rows = () => [...host.querySelectorAll("button[data-list-press]")];
    try {
      await act(async () => root.render(createElement(StoreProvider, null, createElement(CommandPalette, {}),
        createElement(SearchResults, { query: "needle", onLanded() {} }))));
      await send({ kind: "hello", resumed: false, cursor: "c0" });
      await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true })); });
      const input = host.querySelector("input")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "needle");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => host.querySelector<HTMLButtonElement>('[role="dialog"] button[type="button"]')!.click());
      expect(rows()).toHaveLength(26);
      text = "needle tomorrow";
      await send({ kind: "message.patch", threadId: group.threadId, message: { id: "0", role: "user", kind: "text", text, at: 0 } });
      expect(rows().filter((row) => row.textContent?.includes(text))).toHaveLength(2);
      expect(rows()).toHaveLength(26);
      text = "";
      await send({ kind: "group.deleted", groupId: group.id });
      expect(rows()).toHaveLength(0);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("keeps the mark on its hit while others go and come, and opens that one", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("EventSource", FakeEventSource);
    const groups = ["a", "b", "c", "d", "e"].map((id) => ({ id, threadId: id, name: id, messages: [], memberIds: [] }));
    let listed = "abcd";
    vi.stubGlobal("fetch", async (path: string) => Response.json(path === "/api/bots?messages=200" ? { bots: [], groups } : path.startsWith("/api/search?")
      ? { hits: [...listed].map((id) => ({ groupId: id, threadId: id, messageId: "old", name: id, role: "user", kind: "text", at: 1, snippet: `needle ${id}`, matchStart: 0, matchLength: 6, onActivePath: true })) } : {}));
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const send = (frame: object) => act(async () => FakeEventSource.current!.onmessage?.({ data: JSON.stringify(frame), lastEventId: "" }));
    let selected: string | null = null;
    const Selected = () => { selected = useStoreSelect((state) => state.selectedId); return null; };
    const press = (key: string) => act(async () => { host.querySelector("input")!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
    const type = (value: string) => act(async () => {
      const input = host.querySelector("input")!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const marked = () => [...host.querySelectorAll("button.bg-raised")].map((row) => row.querySelector(".line-clamp-2")?.textContent);
    const list = async (next: string) => {
      const row = listed[0]!;
      listed = next;
      await send({ kind: "message.patch", threadId: row, message: { id: "old", role: "user", kind: "text", text: "changed", at: 1 } });
      expect([...host.querySelectorAll(".line-clamp-2")].map((hit) => hit.textContent)).toEqual([...next].map((id) => `needle ${id}`));
    };
    try {
      await act(async () => root.render(createElement(StoreProvider, null, createElement(CommandPalette, {}), createElement(Selected))));
      await send({ kind: "hello", resumed: false, cursor: "c0" });
      await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true })); });
      await type("needle");
      await press("ArrowDown");
      expect(marked()).toEqual(["needle b"]);
      await list("bcd");
      expect.soft(marked()).toEqual(["needle b"]);
      await list("ebcd");
      expect.soft(marked()).toEqual(["needle b"]);
      await list("bcd");
      await list("cd");
      expect.soft(marked()).toEqual(["needle c"]);
      await list("ecd");
      expect.soft(marked()).toEqual(["needle c"]);
      await list("ed");
      expect.soft(marked()).toEqual(["needle d"]);
      await type("needle ");
      await type("needle x");
      expect(marked()).toEqual(["needle e"]);
      await press("ArrowDown");
      await list("d");
      await press("Enter");
      expect(selected).toBe("d");
      expect(host.querySelector('[role="dialog"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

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

describe("CommandPalette inspector", () => {
  afterEach(() => localStorage.clear());

  it.each([
    ["ko", "검사기", "검사기 열기"],
    ["ko", "protocol", "검사기 열기"],
    ["en", "inspector", "Open Inspector"],
  ])("finds it by the name it shows: %s, %s", async (locale, typed, label) => {
    localStorage.setItem("omb-locale", locale);
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async (path: string) => Response.json(path === "/api/bots?messages=200"
      ? { bots: [{ id: "bot-1", threadId: "bot-1-thread", name: "Scout", color: "#fff", messages: [] }], groups: [] } : { hits: [] })));
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, createElement(CommandPalette, {})))));
      await act(async () => FakeEventSource.current!.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }), lastEventId: "" }));
      await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true })); });
      await vi.waitFor(() => expect(host.textContent).toContain(label));
      const type = (value: string) => act(async () => {
        const input = host.querySelector("input")!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await type(typed);
      expect(host.textContent).toContain(label);
      await type("날씨");
      expect(host.textContent).not.toContain(label);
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
      await vi.waitFor(() => expect(host.textContent).toContain("Search didn't work this time."));
      expect(host.textContent).not.toContain("Nothing matches");
      await type("chat");
      await vi.waitFor(() => expect(host.textContent).toContain("Search didn't work this time."));
      expect(host.textContent).toContain("Chat bot");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

describe("CommandPalette older matches", () => {
  const openWithMore = async (
    run: (host: HTMLElement, seen: string[]) => Promise<void>,
    opts: { groups?: unknown[]; hidden?: boolean; full?: (path: string) => Promise<Response>; ready?: string } = {},
  ) => {
    const hit = (n: number, hidden = false) => ({
      messageId: `m${n}`, name: "Chat bot", role: "user", kind: "text", at: n,
      snippet: `needle ${n}`, matchStart: 0, matchLength: 6, onActivePath: true,
      ...(hidden ? { groupId: "dm-hidden", threadId: "dm-hidden-thread" } : { botId: "bot-1", threadId: "bot-1-thread" }),
    });
    const mirrored = { id: "m1", role: "bot", kind: "text", at: 1, text: "hi", from: { botId: "wink", name: "Wink", color: "blue" } };
    const seen: string[] = [];
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        if (path === "/api/bots?messages=200") {
          const dm = { id: "dm-hidden", threadId: "dm-hidden-thread", name: "Career and Wink", memberIds: [], messages: [mirrored], dm: true };
          return new Response(JSON.stringify({ bots: [{ id: "bot-1", name: "Chat bot", color: "#fff", messages: [] }], groups: opts.hidden ? [dm] : [] }));
        }
        if (path.startsWith("/api/search")) {
          seen.push(path);
          const full = path.includes("limit=100");
          if (full && opts.full) return opts.full(path);
          const hidden = Boolean(opts.hidden) && !full;
          return new Response(JSON.stringify({ hits: Array.from({ length: full ? 15 : 12 }, (_, n) => hit(n, hidden)), more: !full }));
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
      await vi.waitFor(() => expect(host.textContent).toContain(opts.ready ?? "needle 11"));
      expect(host.textContent).not.toContain("needle 14");
      await run(host, seen);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  };
  const moreButton = (host: HTMLElement) => [...host.querySelectorAll("button")].find((button) => button.textContent === "Show more messages");

  it("keeps the first extra match marked as earlier hits disappear", async () => {
    const hits = Array.from({ length: 15 }, (_, n) => ({
      botId: "bot-1", threadId: "current", messageId: `m${n}`, name: "Chat bot", role: "user",
      kind: "text", at: n, snippet: `needle ${n}`, matchStart: 0, matchLength: 6, onActivePath: true,
    }));
    await openWithMore(async (host) => {
      const press = (key: string) => act(async () => {
        host.querySelector("input")!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      });
      await press("ArrowUp");
      await press("Enter");
      const marked = host.querySelector("button.bg-raised")!;
      expect(marked.textContent).toContain("needle 12");
      hits.shift();
      const frame = { kind: "message.patch", threadId: "current", message: { id: "m0", kind: "text", role: "user", at: 1, text: "changed" } };
      await act(async () => FakeEventSource.current!.onmessage?.({ data: JSON.stringify(frame), lastEventId: "" }));
      expect(host.textContent).not.toContain("needle 0");
      expect(host.querySelector("button.bg-raised")).toBe(marked);
    }, { full: async () => Response.json({ hits }) });
  });

  it("refreshes the hundredth hit outside the loaded pages until its task is removed", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const hits = Array.from({ length: 100 }, (_, n) => ({
      botId: "bot-1", threadId: n === 99 ? "old" : "current", messageId: `m${n}`, name: "Chat bot", role: "user",
      kind: "text", at: n, snippet: `needle ${n}`, matchStart: 0, matchLength: 6, onActivePath: true,
    }));
    const send = (frame: object) => act(async () => FakeEventSource.current!.onmessage?.({ data: JSON.stringify(frame), lastEventId: "" }));
    const bot = { id: "bot-1", name: "Chat bot", threadId: "current", color: "blue" };
    await openWithMore(async (host, seen) => {
      await send({ kind: "bot", bot: { ...bot, tasks: [{ threadId: "current" }, { threadId: "old" }] } });
      await act(async () => moreButton(host)!.click());
      expect(host.textContent).toContain("needle 99");
      seen.length = 0;
      hits[99]!.snippet = "needle corrected";
      await send({ kind: "message.patch", threadId: "old", message: { id: "m99", kind: "text", role: "user", at: 99, text: hits[99]!.snippet } });
      expect(host.textContent).toContain("needle corrected");
      hits.pop();
      await send({ kind: "bot", bot: { ...bot, tasks: [{ threadId: "current" }] } });
      expect(host.textContent).not.toContain("needle corrected");
      expect(host.textContent).toContain("needle 98");
      await send({ kind: "bot.deleted", botId: "other" });
      hits.length = 0;
      await send({ kind: "bot.deleted", botId: bot.id });
      expect(host.textContent).not.toContain("needle 98");
      expect(seen).toEqual(Array(3).fill("/api/search?q=needle&limit=100"));
    }, { full: async () => Response.json({ hits }) });
  });

  it("keeps the service's own words under Details when the rest can't load", async () => {
    await openWithMore(async (host) => {
      await act(async () => moreButton(host)!.click());
      await vi.waitFor(() => expect(host.textContent).toContain("Search didn't work this time."));
      expect(host.querySelector("details > div")?.textContent).toBe("search index is rebuilding");
      expect(host.textContent).not.toContain("Wink couldn't finish that.");
    }, { full: async () => new Response(JSON.stringify({ error: "search index is rebuilding" }), { status: 500 }) });
  });

  it("asks on each letter with no wait", async () => {
    await openWithMore(async (host, seen) => {
      const before = seen.length;
      await type(host, "o");
      await type(host, "ot");
      expect(seen.slice(before)).toEqual(["/api/search?q=o&limit=12", "/api/search?q=ot&limit=12"]);
    });
  });

  it("offers the rest of the matches when the first page is full", async () => {
    await openWithMore(async (host, seen) => {
      const more = moreButton(host)!;
      expect(more).toBeDefined();
      more.focus();
      await act(async () => more.click());
      await vi.waitFor(() => expect(host.textContent).toContain("needle 14"));
      expect(document.activeElement).toBe(host.querySelector("input"));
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
const type = (host: HTMLElement, value: string) => act(async () => {
    const input = host.querySelector("input")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

  it("lets Enter on the focused row press it instead of opening the highlighted result", async () => {
    await openWithMore(async (host) => {
      const more = moreButton(host)!;
      const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      await act(async () => { more.dispatchEvent(enter); });
      expect(enter.defaultPrevented).toBe(false);
      expect(host.querySelector('[role="dialog"]')).not.toBeNull();
    });
  });

  it("brings the row back after the request fails, with the first matches kept", async () => {
    let fail = true;
    await openWithMore(async (host, seen) => {
      await act(async () => moreButton(host)!.click());
      await vi.waitFor(() => expect(host.textContent).toContain("Search didn't work this time."));
      expect(host.textContent).toContain("needle 11");
      expect(moreButton(host)).toBeDefined();
      fail = false;
      await act(async () => moreButton(host)!.click());
      await vi.waitFor(() => expect(host.textContent).toContain("needle 14"));
      expect(host.textContent).not.toContain("Search didn't work this time.");
      expect(seen.filter((path) => path.includes("limit=100"))).toHaveLength(2);
    }, { full: async () => (fail ? Promise.reject(new TypeError("Failed to fetch")) : new Response(JSON.stringify({ hits: Array.from({ length: 15 }, (_, n) => ({
      threadId: "bot-1-thread", messageId: `m${n}`, name: "Chat bot", botId: "bot-1", role: "user", kind: "text", at: n,
      snippet: `needle ${n}`, matchStart: 0, matchLength: 6, onActivePath: true,
    })) }))) });
  });

  it("drops a late reply for a search the person has left and come back to", async () => {
    let settle!: (response: Response) => void;
    const late = new Promise<Response>((done) => { settle = done; });
    await openWithMore(async (host) => {
      await act(async () => moreButton(host)!.click());
      await type(host, "other");
      await type(host, "needle");
      await vi.waitFor(() => expect(moreButton(host)).toBeDefined());
      await act(async () => settle(Response.error()));
      await act(async () => { await Promise.resolve(); });
      expect(host.textContent).not.toContain("Search didn't work this time.");
      expect(host.textContent).not.toContain("needle 14");
    }, { full: () => late });
  });

  it("offers the rest when every match on the first page is in a hidden channel", async () => {
    await openWithMore(async (host) => {
      expect(moreButton(host)).toBeDefined();
      await act(async () => moreButton(host)!.click());
      await vi.waitFor(() => expect(host.textContent).toContain("needle 14"));
    }, { hidden: true, ready: "Show more messages" });
  });
});

