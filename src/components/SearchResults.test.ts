// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { applyLocale, localeTag } from "@/lib/i18n";
import { formatTime, StoreProvider, useStore, type Bot } from "@/state/store";

import { BotAvatar } from "./Avatar";
import { DaySeparator } from "./DaySeparator";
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
  applyLocale("en");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("SearchResults", () => {
  it.each([
    { canceled: true, status: 200, clears: false, error: null },
    { canceled: false, status: 200, clears: true, error: null },
    { canceled: false, status: 200, edits: ["다음"], clears: false, error: null },
    { canceled: false, status: 200, edits: ["", "needle"], clears: false, error: null },
    { canceled: true, status: 409, clears: false, error: null },
    { canceled: false, status: 409, clears: false, error: "Wink couldn't finish that. Try again." },
  ])("handles a held landing with status $status (canceled: $canceled, edits: $edits)", async ({ canceled, status, edits = [], clears, error }) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const bot = { id: "scout", threadId: "scout-thread", name: "Scout", color: "blue", messages: [] };
    const other = { ...bot, id: "other", threadId: "other-thread", name: "Other" };
    const task = { ...bot, threadId: "scout-old" };
    let store!: ReturnType<typeof useStore>;
    let release!: (response: Response) => void;
    const onLanded = vi.fn();
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path === "/api/bots?messages=200") return Response.json({ bots: [bot, other], groups: [] });
      if (path === "/api/bots/scout/tasks/scout-old") return new Promise<Response>((resolve) => { release = resolve; });
      if (path.startsWith("/api/search")) return Response.json({ hits: [{
        threadId: task.threadId, messageId: "m1", botId: bot.id, name: bot.name, role: "user", kind: "text", at: 1,
        snippet: "needle here", matchStart: 0, matchLength: 6, onActivePath: true,
      }] });
      return Response.json({ error: "not in this test" }, { status: 404 });
    }));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    function Search({ query }: { query: string }) {
      store = useStore();
      return createElement(SearchResults, { query, onLanded });
    }
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const render = (query: string) => root.render(createElement(StoreProvider, null, createElement(Search, { query })));
    try {
      await act(async () => render("needle"));
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }), lastEventId: "",
      }));
      await vi.waitFor(() => expect(host.textContent).toContain("needle here"));
      await act(async () => host.querySelector<HTMLButtonElement>("[data-search-results] button")!.click());
      expect(release).toBeTypeOf("function");
      for (const text of edits) await act(async () => render(text));
      if (canceled) {
        await act(async () => {
          store.dispatch({ type: "select", id: other.id });
          render("another query");
        });
      }
      await act(async () => release(status === 200 ? Response.json({ bot: task }) : Response.json({ error: "Task is busy" }, { status })));
      expect(onLanded).toHaveBeenCalledTimes(Number(clears));
      expect(store.state.error).toBe(error);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it.each([
    { mascotStyle: "icon-01", avatarCrop: "mascot" },
    { avatarUrl: "/api/attachments/123e4567-e89b-12d3-a456-426614174000.webp", avatarCrop: "circle" },
    { mascotStyle: "teal", avatarCrop: "mascot" },
    {},
  ] satisfies Partial<Bot>[])("matches the bot list avatar for %j", async (picture) => {
    const bot = { id: "scout", name: "Scout", color: "blue" as const, messages: [], ...picture };
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path === "/api/bots?messages=200") return Response.json({ bots: [bot], groups: [] });
      if (path.startsWith("/api/search")) return Response.json({ hits: [{
        threadId: "scout-thread", messageId: "m1", botId: bot.id, name: bot.name, role: "bot", kind: "text", at: 1,
        snippet: "needle here", matchStart: 0, matchLength: 6, onActivePath: true,
      }] });
      return Response.json({ error: "not in this test" }, { status: 404 });
    }));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement("div", null,
        createElement("div", { "data-reference": "" }, createElement(BotAvatar, { bot, size: 26, state: "idle", animated: false })),
        createElement(StoreProvider, null, createElement(SearchResults, { query: "needle", onLanded: () => {} })),
      )));
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }), lastEventId: "",
      }));
      await vi.waitFor(() => expect(host.textContent).toContain("needle here"));
      const row = host.querySelector("[data-search-results] button")!;
      const reference = host.querySelector("[data-reference]")!;
      if (reference.querySelector("img")) {
        expect(row.querySelector("img")?.outerHTML).toBe(reference.querySelector("img")!.outerHTML);
        expect(row.querySelector(".mascot-avatar")).toBeNull();
      } else {
        expect(row.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe(bot.name);
        expect([...row.querySelectorAll("path")].map((path) => path.getAttribute("d")))
          .toEqual([...reference.querySelectorAll("path")].map((path) => path.getAttribute("d")));
        expect((row.querySelector(".mascot-avatar") as HTMLElement).style.width).toBe("26px");
      }
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it.each([
    { matches: 2, find: "needle here" },
    { matches: 0, find: undefined },
  ])("opens the find bar on a hit only when its line holds the whole search ($matches copies)", async ({ matches, find }) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const bot = { id: "scout", threadId: "scout-thread", name: "Scout", color: "blue", messages: [] };
    let store!: ReturnType<typeof useStore>;
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path === "/api/bots?messages=200") return Response.json({ bots: [bot], groups: [] });
      if (path.startsWith("/api/search")) return Response.json({ hits: [{
        threadId: bot.threadId, messageId: "m1", botId: bot.id, name: bot.name, role: "user", kind: "text", at: 1,
        snippet: "here is the needle", matchStart: 12, matchLength: 6, matches, onActivePath: true,
      }] });
      return Response.json({ error: "not in this test" }, { status: 404 });
    }));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    function Search() {
      store = useStore();
      return createElement(SearchResults, { query: "needle here", onLanded: () => {} });
    }
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(StoreProvider, null, createElement(Search))));
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }), lastEventId: "",
      }));
      await vi.waitFor(() => expect(host.textContent).toContain("here is the needle"));
      await act(async () => host.querySelector<HTMLButtonElement>("[data-search-results] button")!.click());
      await vi.waitFor(() => expect(store.state.focusMessage).toMatchObject({ messageId: "m1" }));
      expect(store.state.focusMessage!.query).toBe(find);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("ends the request of the words before when typing goes on", async () => {
    const asked: Array<{ path: string; signal?: AbortSignal | null }> = [];
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/api/bots?messages=200") return Response.json({ bots: [], groups: [] });
      if (path.startsWith("/api/search")) {
        asked.push({ path, signal: init?.signal });
        return new Promise<Response>(() => {});
      }
      return Response.json({ error: "not in this test" }, { status: 404 });
    }));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const type = (query: string) => act(async () => root.render(createElement(StoreProvider, null, createElement(SearchResults, { query, onLanded: () => {} }))));
    try {
      await type("need");
      await vi.waitFor(() => expect(asked).toHaveLength(1));
      expect(asked[0]!.signal?.aborted).toBe(false);
      await type("needle");
      expect(asked[0]!.signal?.aborted).toBe(true);
      await vi.waitFor(() => expect(asked).toHaveLength(2));
      expect(asked[1]!.signal?.aborted).toBe(false);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("asks on each letter and shows only what these words found", async () => {
    const answers = new Map<string, (response: Response) => void>();
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path === "/api/bots?messages=200") return Response.json({ bots: [], groups: [] });
      if (path.startsWith("/api/search")) return new Promise<Response>((resolve) => answers.set(new URL(path, "http://x").searchParams.get("q")!, resolve));
      return Response.json({ error: "not in this test" }, { status: 404 });
    }));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const type = (query: string) => act(async () => root.render(createElement(StoreProvider, null, createElement(SearchResults, { query, onLanded: () => {} }))));
    const answer = (query: string) => act(async () => answers.get(query)!(Response.json({ hits: [{
      threadId: "t", messageId: query, name: "Scout", role: "bot", kind: "text", at: 1, snippet: `found by ${query}`, matchStart: 0, matchLength: 1, onActivePath: true,
    }] })));
    const row = () => host.querySelector("[data-search-results] button .line-clamp-2")?.textContent;
    try {
      for (const word of ["ne", "nee", "need"]) {
        await type(word);
        expect([...answers.keys()].at(-1)).toBe(word);
      }
      await answer("ne");
      expect(row()).toBeUndefined();
      await answer("need");
      expect(row()).toBe("found by need");
      await type("needl");
      expect(row()).toBeUndefined();
      await answer("nee");
      expect(row()).toBeUndefined();
      await answer("needl");
      expect(row()).toBe("found by needl");
      await type("needle");
      await type("needl");
      expect(row()).toBeUndefined();
      await act(async () => answers.get("needl")!(Response.json({ error: "down" }, { status: 503 })));
      expect(row()).toBeUndefined();
      expect(host.querySelector(".text-danger")).not.toBeNull();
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
      await act(async () => root.render(createElement(StoreProvider, null, createElement(SearchResults, { query: "needle", onLanded: () => {} }))));
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
        lastEventId: "",
      }));
      await vi.waitFor(() => expect(host.textContent).toContain("needle in room-hit"));
      expect(host.textContent).toContain("needle in bot-hit");
      expect(host.textContent).toContain("needle in joined-hit");
      expect(host.textContent).not.toContain("needle in hidden-hit");
      expect(host.textContent).toContain("3");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

describe("SearchResults row", () => {
  it.each([
    { task: "Quarterly launch readiness and design review", capped: true },
    { task: undefined, capped: false },
  ])("caps the bot name only when a task shows (task: $task)", async ({ task, capped }) => {
    const bot = { id: "wink", name: "Wink", color: "blue" as const, messages: [] };
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path === "/api/bots?messages=200") return Response.json({ bots: [bot], groups: [] });
      if (path.startsWith("/api/search")) return Response.json({ hits: [{
        threadId: "wink-thread", messageId: "m1", botId: bot.id, name: bot.name, task, role: "bot", kind: "text", at: 1,
        snippet: "needle here", matchStart: 0, matchLength: 6, onActivePath: true,
      }] });
      return Response.json({ error: "not in this test" }, { status: 404 });
    }));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(StoreProvider, null, createElement(SearchResults, { query: "needle", onLanded: () => {} }))));
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
        lastEventId: "",
      }));
      await vi.waitFor(() => expect(host.textContent).toContain("needle here"));
      const [name, ...rest] = host.querySelectorAll("[data-search-results] button .items-baseline > span");
      expect(name!.textContent).toBe("Wink");
      expect(name!.className.split(" ")).toContain("truncate");
      expect(name!.className.split(" ").includes("shrink-0")).toBe(capped);
      expect(name!.className.split(" ").includes("max-w-[65%]")).toBe(capped);
      expect(rest.length).toBe(capped ? 2 : 1);
      if (capped) {
        expect(rest[0]!.textContent).toContain("Quarterly launch readiness");
        expect(rest[0]!.className.split(" ")).not.toContain("shrink-0");
        expect(rest[0]!.className.split(" ")).toContain("truncate");
      }
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

async function showHit(hit: object, beside?: ReactNode) {
  const bot = { id: "scout", threadId: "scout-thread", name: "Scout", color: "blue", messages: [] };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path === "/api/bots?messages=200") return Response.json({ bots: [bot], groups: [] });
    if (path.startsWith("/api/search")) return Response.json({ hits: [{
      threadId: bot.threadId, messageId: "m1", botId: bot.id, name: bot.name, role: "bot", kind: "text", at: Date.now(),
      snippet: "needle here", matchStart: 0, matchLength: 6, onActivePath: true, ...hit,
    }] });
    return Response.json({ error: "not in this test" }, { status: 404 });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, beside, createElement(SearchResults, { query: "needle", onLanded: () => {} }))));
  await act(async () => FakeEventSource.current!.onmessage?.({
    data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }), lastEventId: "",
  }));
  await vi.waitFor(() => expect(host.textContent).toContain("needle here"));
  return { host, unmount: async () => { await act(async () => root.unmount()); host.remove(); } };
}

it.each([
  ["today", 0, "en"], ["yesterday", 1, "en"], ["an older day", 9, "en"], ["yesterday in Korean", 1, "ko"], ["an older day in Korean", 9, "ko"],
] as const)("names the day of a hit from %s the way the chat does", async (_when, days, locale) => {
  applyLocale(locale);
  const day = new Date();
  day.setHours(9, 5, 0, 0);
  day.setDate(day.getDate() - days);
  const at = day.getTime();
  const { host, unmount } = await showHit({ at }, createElement(DaySeparator, { at }));
  try {
    const time = formatTime(at, localeTag(locale));
    const shown = host.querySelector("[data-search-results] button .tabular-nums")!.textContent!;
    if (days === 0) return expect(shown).toBe(time);
    expect(shown).not.toContain(time);
    expect(host.querySelector("[data-day-separator]")!.textContent).toBe(`${shown} ${time}`);
  } finally {
    await unmount();
  }
});

it.each([["", "Scout· Design"], ["Launch", "Scout· Design · Launch"]])("names the group of a bot's line, also in a task (%s)", async (task, named) => {
  const { host, unmount } = await showHit({ botId: undefined, groupId: "design", name: "Design", from: "Scout", task });
  try {
    const time = host.querySelector("[data-search-results] button .tabular-nums")!;
    expect(time.parentElement!.textContent).toBe(named + time.textContent);
  } finally {
    await unmount();
  }
});

describe("SearchResults in Korean", () => {
  async function mountSearch(search: () => Response | Promise<Response>) {
    applyLocale("ko");
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path === "/api/bots?messages=200") return new Response(JSON.stringify({ bots: [], groups: [] }));
      if (path.startsWith("/api/search")) return search();
      return new Response(JSON.stringify({ error: "not in this test" }), { status: 404 });
    }));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(createElement(StoreProvider, null, createElement(SearchResults, { query: "needle", onLanded: () => {} }))));
    await act(async () => FakeEventSource.current!.onmessage?.({
      data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
      lastEventId: "",
    }));
    return { host, unmount: async () => { await act(async () => root.unmount()); host.remove(); } };
  }

  it("says that it is searching until the answer comes", async () => {
    let answer!: (response: Response) => void;
    const { host, unmount } = await mountSearch(() => new Promise((resolve) => { answer = resolve; }));
    try {
      expect(host.textContent).toContain("검색 중…");
      await vi.waitFor(() => expect(answer).toBeDefined());
      expect(host.textContent).toContain("검색 중…");
      await act(async () => answer(Response.json({ hits: [] })));
      await vi.waitFor(() => expect(host.textContent).toContain("needle"));
      expect(host.textContent).not.toContain("검색 중…");
    } finally {
      await unmount();
    }
  });

  it("prefixes a search failure in Korean", async () => {
    const { host, unmount } = await mountSearch(() => new Response(JSON.stringify({ error: "boom" }), { status: 500 }));
    try {
      await vi.waitFor(() => expect(host.textContent).toContain("이번에는 검색이 되지 않았어요"));
      expect(host.textContent).not.toContain("Search didn't work");
    } finally {
      await unmount();
    }
  });

  it("keeps the service's own words under Details, not the calm line again", async () => {
    const { host, unmount } = await mountSearch(() => new Response(JSON.stringify({ error: "search index is rebuilding" }), { status: 500 }));
    try {
      await vi.waitFor(() => expect(host.textContent).toContain("이번에는 검색이 되지 않았어요"));
      expect(host.querySelector("details > div")?.textContent).toBe("search index is rebuilding");
      expect(host.textContent).not.toContain("Wink가 작업을 마치지 못했어요");
    } finally {
      await unmount();
    }
  });

  it("badges a hit from another version in Korean", async () => {
    const hit = {
      threadId: "t1", messageId: "m1", name: "Old", role: "user", kind: "text", at: 1,
      snippet: "needle here", matchStart: 0, matchLength: 6, onActivePath: false,
    };
    const { host, unmount } = await mountSearch(() => new Response(JSON.stringify({ hits: [hit] })));
    try {
      await vi.waitFor(() => expect(host.textContent).toContain("다른 버전"));
      expect(host.textContent).not.toContain("other version");
    } finally {
      await unmount();
    }
  });
});
