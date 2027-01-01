// @vitest-environment happy-dom
import { Suspense, act, createElement, startTransition, use } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { StoreProvider, formatTime, openNotificationTarget, useStore, type Bot, type Group, type Message } from "@/state/store";
import type { TurnStreamState } from "@/lib/turn-stage";
import { applyLocale } from "@/lib/i18n";
import { REVEALED_EVENT, STOP_FOLLOW_EVENT } from "@/lib/bottom-follow";
import { applySkin } from "@/lib/skins";
import { landOnSearchHit } from "@/lib/focus-message";
import { deferred, expectBehavior } from "../../server/testing/fragile.ts";

import { closeShow, useWorkersThread } from "@/lib/show-pane";
import { ChatView, clearLivePaneCache } from "./ChatView";
import { GroupView } from "./GroupView";
import { ShowPane } from "./ShowPane";

const live = vi.hoisted(() => ({ current: { streaming: {}, reasoning: {}, signal: {}, gen: {}, turn: {} } as TurnStreamState }));
vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  return { ...actual, formatTime: vi.fn(actual.formatTime), useStreamSelect: <T>(select: (stream: TurnStreamState) => T) => select(live.current) };
});
vi.mock("shiki", () => ({ codeToHtml: async (code: string) => `<pre><code>${code}</code></pre>` }));
// These scenarios page from a tail one whole window long; the short switch tail has its own suite.
vi.mock("@/lib/transcript-window", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/transcript-window")>();
  return { ...actual, TRANSCRIPT_TAIL_SIZE: actual.TRANSCRIPT_WINDOW_SIZE };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const row = (i: number): Message => ({ id: `m${i}`, at: 1, role: "user", kind: "text", text: `row ${i};` });
const rows = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => row(from + i));

const workerLaunch = (id: string, at: number, nick = "JOB", session = "aaaaaaaa-1"): Message => ({
  id, at, role: "bot", kind: "launch", from: { botId: "a", name: "A", color: "blue" },
  text: `Launched ${nick} | script\nLabel: ${nick} | script\nSession: ${session}`,
});
const workerDone = (id: string, at: number): Message => ({
  id, at, role: "bot", kind: "note", from: { botId: "a", name: "A", color: "blue" },
  text: `[pane aaaaaaaa] [JOB | script] from A (a): DONE JOB branch=x sha=y dirty=no\nUNIQUE_REPORT_${id}`,
});

const bot = (messages: Message[], hasMore: boolean) =>
  ({
    id: "a",
    threadId: "thread-a",
    name: "A",
    title: "",
    description: "",
    notifications: false,
    color: "iris",
    unread: false,
    modelSelection: { instanceId: "inst", model: "m" },
    messages,
    hasMore,
  }) as unknown as Bot;

const room = (messages: Message[], hasMore: boolean) =>
  ({
    id: "g",
    threadId: "thread-g",
    replying: [],
    replyDrafts: [],
    name: "Room",
    memberIds: [],
    defaultResponder: { kind: "everyone" },
    bulletin: "",
    unread: false,
    createdAt: 1,
    setupCompletedAt: 1,
    messages,
    hasMore,
  }) as unknown as Group;

/** Serves `thread` in pages the way the scrollback endpoint does. */
function pagedServer(threadId: string, thread: Message[], snapshot: { bots: Bot[]; groups: Group[] }) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const path = String(url);
    calls.push(path);
    if (path === "/api/bots?messages=200") return Response.json({ ...snapshot, computerControl: {}, cursor: "s:1" });
    const page = path.match(new RegExp(`^/api/threads/${threadId}/messages\\?limit=(\\d+)&before=(\\w+)(?:&pages=(\\d+))?(?:&from=\\w+)?$`));
    if (page) {
      const stop = thread.findIndex((message) => message.id === page[2]);
      const start = Math.max(0, stop - Number(page[1]) * Number(page[3] ?? 1));
      return Response.json({ messages: thread.slice(start, stop), hasMore: start > 0 });
    }
    const around = path.match(new RegExp(`^/api/threads/${threadId}/messages\\?around=(\\w+)&limit=(\\d+)$`));
    if (around) {
      const limit = Number(around[2]);
      const index = thread.findIndex((message) => message.id === around[1]);
      const start = Math.max(0, Math.min(index - Math.floor((limit - 1) / 2), thread.length - limit));
      return Response.json({ messages: thread.slice(start, start + limit), hasMore: start > 0 });
    }
    if (path.endsWith("/edit")) return Response.json({ ok: true });
    return new Promise<Response>(() => {});
  }));
  return calls;
}

const arrive = (threadId: string, message: Message) =>
  act(async () => store.dispatch({ type: "messageAdded", threadId, message }));

let unmount: (() => Promise<void>) | null = null;
let store: ReturnType<typeof useStore>;
let resizeCallbacks: (() => void)[] = [];
// a render that reads true here suspends and is thrown away, like an interrupted transition
let suspendWhen: ((state: ReturnType<typeof useStore>["state"]) => boolean) | null = null;
const never = new Promise<never>(() => {});
function Gate() {
  const { state } = useStore();
  if (suspendWhen?.(state)) use(never);
  return null;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance", "requestAnimationFrame", "cancelAnimationFrame"] });
});

afterEach(async () => {
  await unmount?.();
  unmount = null;
  clearLivePaneCache();
  resizeCallbacks = [];
  suspendWhen = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  applySkin("precision");
  applyLocale("en");
  vi.useRealTimers();
});

// `pages`: each chat mounts its own view, as phone swipe pages do
async function mount(view: "chat" | "room", pages = false) {
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) {
      resizeCallbacks.push(callback);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  function WorkersPane() {
    const thread = useWorkersThread();
    return thread ? createElement(ShowPane, { workers: true, source: { threadId: thread, messages: [] }, hidden: false }) : null;
  }
  function Live() {
    store = useStore();
    const b = store.state.bots.find((candidate) => candidate.id === store.state.selectedId) ?? store.state.bots[0];
    const g = store.state.groups[0];
    const transcript = view === "chat" ? (b ? createElement(ChatView, { key: pages ? b.id : undefined, bot: b }) : null) : g ? createElement(GroupView, { group: g }) : null;
    return createElement(Suspense, { fallback: null }, transcript, createElement(Gate), createElement(WorkersPane));
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Live))));
  await act(async () => {
    FakeEventSource.last!.onopen!();
    FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "s:1" }), lastEventId: "" });
  });
  unmount = async () => {
    await act(async () => { root.unmount(); closeShow(); });
    host.remove();
  };
  return host;
}

const lettered = (p: string, length: number) =>
  Array.from({ length }, (_, i): Message => ({ id: `${p}${i}`, at: 1, role: "user", kind: "text", text: `${p} row ${i};` }));
const touch = (el: HTMLElement, type: string, clientY: number) => {
  const event = new Event(type, { bubbles: true });
  Object.defineProperty(event, "touches", { value: [{ clientY }] });
  el.dispatchEvent(event);
};

const button = (host: HTMLElement, label: string) =>
  Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes(label));

it("sends a choice from a detached room search result and shows the accepted answer there", async () => {
  const thread = rows(0, 1000);
  const ask: Message = { id: "m5", at: 1, role: "bot", kind: "options", from: { botId: "a", name: "A", color: "blue" },
    card: { title: "Q", subtitle: "Swap?", options: ["Yes, swap", "No"], askUser: true, staysOpen: true } };
  thread[5] = ask;
  const group = { ...room(thread.slice(-200), true), memberIds: ["a"] };
  pagedServer(group.threadId, thread, { bots: [bot([], false)], groups: [group] });
  const served = fetch;
  const posts: object[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url !== "/api/groups/g/messages" || init?.method !== "POST") return served(url, init);
    const body = JSON.parse(String(init.body));
    posts.push(body);
    const message = { ...row(1000), text: body.text, answersCard: body.cardId, sendId: body.sendId };
    return Response.json({ ok: true, threadId: group.threadId, idle: true, message }, { status: 202 });
  });
  const host = await mount("room");
  await vi.waitFor(() => expect(host.textContent).toContain("row 999;"));
  await act(async () => store.dispatch({ type: "select", id: group.id }));
  await act(async () => store.dispatch({ type: "focusMessage", threadId: group.threadId, messageId: ask.id }));
  await vi.waitFor(() => expect(button(host, "Yes, swap")).toBeDefined());
  await act(async () => button(host, "Yes, swap")!.click());
  expect(posts).toEqual([expect.objectContaining({ threadId: group.threadId, cardId: ask.id, text: "Yes, swap", answered: "Yes, swap" })]);
  expect(host.querySelector('[data-ask-user-record="answered"]')).toBeTruthy();
  expect(store.state.groups[0]!.messages.some(m => m.id === ask.id)).toBe(false);
});

it("sends a choice from a detached bot search result once with cardId and shows it picked", async () => {
  const thread = rows(0, 1000);
  const ask: Message = { id: "m5", parentId: "m4", at: 5, role: "bot", kind: "options",
    card: { title: "Q", subtitle: "Swap?", options: ["Yes, swap", "No"], askUser: true, staysOpen: true } };
  thread[5] = ask;
  const chat = bot(thread.slice(-200), true);
  pagedServer(chat.threadId, thread, { bots: [chat], groups: [] });
  const served = fetch;
  const posts: object[] = [];
  const pending: Array<(response: Response) => void> = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url !== "/api/bots/a/messages" || init?.method !== "POST") return served(url, init);
    posts.push(JSON.parse(String(init.body)));
    return new Promise<Response>((resolve) => { pending.push(resolve); });
  });
  try {
    const host = await mount("chat");
    await vi.waitFor(() => expect(host.textContent).toContain("row 999;"));
    await act(async () => store.dispatch({ type: "focusMessage", threadId: chat.threadId, messageId: ask.id }));
    await vi.waitFor(() => expect(button(host, "Yes, swap")).toBeDefined());
    const yes = button(host, "Yes, swap")!;
    const no = button(host, "No")!;
    await act(async () => {
      yes.click();
      no.click();
    });
    expect(posts).toEqual([expect.objectContaining({ threadId: chat.threadId, cardId: ask.id, text: "Yes, swap", answered: "Yes, swap" })]);
    expect(host.querySelector('[data-ask-user-record="answered"]')).toBeTruthy();
    await act(async () => pending.shift()!(Response.json({ error: "server failed" }, { status: 500 })));
    await vi.waitFor(() => expect(button(host, "Yes, swap")).toBeDefined());
  } finally {
    await act(async () => { while (pending.length) pending.shift()!(Response.json({ ok: true })); });
  }
});

function editFixture() {
  const answer = (id: string): Message => ({
    id: `${id}-reply`, parentId: id, at: 2, role: "bot", kind: "text", text: "Here is the answer.",
  });
  const a = bot([{ ...row(1), id: "a1" }, answer("a1")], false);
  const b = { ...bot([{ ...row(2), id: "b1" }, answer("b1")], false), id: "b", threadId: "thread-b", name: "B" };
  const posts: string[] = [];
  const held = deferred<Response>();
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/bots?messages=200") return Response.json({ bots: [a, b], groups: [], computerControl: {} });
    if (init?.method === "POST" && url.endsWith("/edit")) {
      posts.push(url);
      return held.promise;
    }
    return Response.json({});
  }));
  return { posts, acknowledge: () => act(async () => held.resolve(Response.json({ ok: true }))) };
}

async function submitEdit(host: HTMLElement, id: string) {
  await act(async () => host.querySelector<HTMLButtonElement>(`[data-mid="${id}"] [aria-label="Edit message"]`)!.click());
  const editor = host.querySelector<HTMLTextAreaElement>(`[data-mid="${id}"] textarea`)!;
  expect(editor).not.toBeNull();
  await act(async () => editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
}

it("B1 a pending edit in one chat does not block another chat's edit", async () => {
  const fixture = editFixture();
  const host = await mount("chat");
  try {
    await submitEdit(host, "a1");
    expect(fixture.posts).toEqual(["/api/bots/a/messages/a1/edit"]);
    await act(async () => store.dispatch({ type: "select", id: "b" }));
    await submitEdit(host, "b1");
    expectBehavior("B1", fixture.posts.filter((path) => path.includes("/bots/b/")).length, 1, 0);
  } finally {
    await fixture.acknowledge();
  }
});

it("B2 rapid duplicate Regenerate clicks only post one fork", async () => {
  const fixture = editFixture();
  const host = await mount("chat");
  try {
    const regenerate = host.querySelector<HTMLButtonElement>('[aria-label="Regenerate response"]')!;
    expect(regenerate).not.toBeNull();
    await act(async () => {
      regenerate.click();
      regenerate.click();
    });
    expect(fixture.posts).toEqual(Array.from({ length: fixture.posts.length }, () => "/api/bots/a/messages/a1/edit"));
    expectBehavior("B2", fixture.posts.length, 1, 2);
  } finally {
    await fixture.acknowledge();
  }
});

describe("paged transcripts", () => {
  it.each([
    ["chat", "memory"], ["room", "memory"], ["chat", "worker"], ["room", "worker"],
  ] as const)("fills a screen in a %s when older pages mostly fold %s rows together", async (view, kind) => {
    const saves: Message[] = Array.from({ length: 600 }, (_, i) => ({
      id: `save${i}`, at: 1, role: "bot", kind: "activity", tool: { name: "memory.save", ok: true, summary: "Saved a note" },
    }));
    const folded = kind === "memory" ? saves : [workerLaunch("launch", 1), ...Array.from({ length: 600 }, (_, i) => workerDone(`note${i}`, 1))];
    const thread = [...rows(0, 40), ...folded, ...rows(40, 160)];
    const threadId = view === "chat" ? "thread-a" : "thread-g";
    const loaded = thread.slice(-200);
    const calls = pagedServer(threadId, thread, { bots: view === "chat" ? [bot(loaded, true)] : [], groups: view === "room" ? [room(loaded, true)] : [] });
    const host = await mount(view);
    const scroller = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 300 });
    Object.defineProperty(scroller, "scrollHeight", {
      configurable: true,
      get: () => host.querySelectorAll("[data-orbit-message], [data-worker-run], [data-run]").length * 30,
    });
    const height = scroller.scrollHeight;
    await act(async () => button(host, "Show earlier messages")!.click());
    await vi.waitFor(() => expect(scroller.scrollHeight - height).toBeGreaterThanOrEqual(scroller.clientHeight));
    expect(calls.filter((call) => call.includes("before="))).toHaveLength(1);
    expect(button(host, "Show earlier messages")?.textContent ?? "").not.toMatch(/\d+ more/);
  });

  /** Lays the transcript out as 30px rows in a 300px pane. */
  function measureTranscript(host: HTMLElement, measured: boolean) {
    const scroller = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
    const topRows = () => [...scroller.querySelectorAll<HTMLElement>("[data-mid], [data-run]")].filter((el) => !el.parentElement?.closest("[data-mid], [data-run]"));
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 300 });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => topRows().length * 30 });
    if (measured) {
      const originalBox = HTMLElement.prototype.getBoundingClientRect;
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        if (this === scroller) return DOMRect.fromRect({ height: 300 });
        const wrapper = this.parentElement;
        if (wrapper?.matches("[data-mid], [data-run]") && wrapper.lastElementChild === this) {
          return DOMRect.fromRect({ y: topRows().indexOf(wrapper) * 30 - scroller.scrollTop, height: 30 });
        }
        return originalBox.call(this);
      });
    }
    return { scroller, topRows };
  }

  async function chainedLoad(view: "chat" | "room", measured: boolean) {
    const saves: Message[] = Array.from({ length: 2500 }, (_, i) => ({
      id: `save${i}`, at: 1, role: "bot", kind: "activity", tool: { name: "memory.save", ok: true, summary: "Saved a note" },
    }));
    const flat = [...rows(0, 40), ...saves, ...rows(40, 160)];
    const thread = flat.map((message, i) => ({ ...message, parentId: flat[i - 1]?.id ?? null }));
    const threadId = view === "chat" ? "thread-a" : "thread-g";
    const loaded = thread.slice(-200);
    const calls = pagedServer(threadId, thread, { bots: view === "chat" ? [bot(loaded, true)] : [], groups: view === "room" ? [room(loaded, true)] : [] });
    const served = globalThis.fetch as unknown as (url: string) => Promise<Response>;
    const held: (() => Promise<void>)[] = [];
    vi.stubGlobal("fetch", vi.fn((url: string) => String(url).includes("before=")
      ? new Promise<Response>((resolve) => { held.push(async () => resolve(await served(url))); })
      : served(url)));
    const host = await mount(view);
    const { scroller, topRows } = measureTranscript(host, measured);
    scroller.scrollTop = 0;
    await act(async () => button(host, "Show earlier messages")!.click());
    const release = async (n: number) => {
      await vi.waitFor(() => expect(held.length).toBeGreaterThan(n));
      await act(async () => held[n]());
    };
    return { host, scroller, threadId, calls, held, release, topRows };
  }

  it.each(["chat", "room"] as const)("keeps the reader's place in a %s when they scroll during a chained batch", async (view) => {
    const { scroller, held, release, topRows } = await chainedLoad(view, true);
    await release(0);
    await vi.waitFor(() => expect(held.length).toBe(2));
    scroller.scrollTop = 60;
    await act(async () => { scroller.dispatchEvent(new Event("scroll")); });
    const row = topRows().find((el) => el.getBoundingClientRect().bottom > 0 || el.lastElementChild!.getBoundingClientRect().bottom > 0)!;
    const mark = (el: HTMLElement) => el.lastElementChild!.getBoundingClientRect().top;
    const id = row.getAttribute("data-mid")!;
    const top = mark(row);
    await release(1);
    const after = topRows().find((el) => el.getAttribute("data-mid") === id)!;
    expect(mark(after)).toBe(top);
  });

  it.each(["chat", "room"] as const)("keeps loading a %s when live messages arrive during a chained batch", async (view) => {
    const { host, scroller, threadId, held, release } = await chainedLoad(view, false);
    await release(0);
    await vi.waitFor(() => expect(held.length).toBe(2));
    for (let i = 0; i < 12; i++) await arrive(threadId, { id: `live${i}`, parentId: i ? `live${i - 1}` : "m159", at: 2, role: "user", kind: "text", text: `live ${i};` });
    await release(1);
    await vi.waitFor(() => expect(held.length).toBe(3));
    await release(2);
    await vi.waitFor(() => expect(scroller.scrollHeight).toBeGreaterThan(0));
    expect(host.textContent).toContain("row 0;");
  });

  it.each(["chat", "room"] as const)("keeps a %s reader on a memory fold that grows into earlier rows", async (view) => {
    const saves: Message[] = Array.from({ length: 100 }, (_, i) => ({
      id: `save${i}`, at: 1, role: "bot", kind: "activity", tool: { name: "memory.save", ok: true, summary: "Saved a note" },
    }));
    const flat = [...rows(0, 30), ...saves, ...rows(30, 60)];
    const thread = flat.map((message, i) => ({ ...message, parentId: flat[i - 1]?.id ?? null }));
    const threadId = view === "chat" ? "thread-a" : "thread-g";
    // The loaded page starts inside the run of saves.
    const loaded = thread.slice(70);
    pagedServer(threadId, thread, { bots: view === "chat" ? [bot(loaded, true)] : [], groups: view === "room" ? [room(loaded, true)] : [] });
    const host = await mount(view);
    const { scroller, topRows } = measureTranscript(host, true);
    scroller.scrollTop = 0;
    const foldTop = () => topRows().findIndex((el) => el.hasAttribute("data-run")) * 30 - scroller.scrollTop;
    expect(topRows()[0].hasAttribute("data-run")).toBe(true);
    await act(async () => button(host, "Show earlier messages")!.click());
    await vi.waitFor(() => expect(topRows()[0].hasAttribute("data-mid")).toBe(true));
    expect(foldTop()).toBe(0);
  });

  it.each(["chat", "room"] as const)("keeps the earlier rows a %s reader opened when the layout, not the reader, reaches the end", async (view) => {
    const thread = rows(0, 1000).map((message, i, all) => ({ ...message, parentId: all[i - 1]?.id ?? null }));
    const threadId = view === "chat" ? "thread-a" : "thread-g";
    const loaded = thread.slice(-200);
    pagedServer(threadId, thread, { bots: view === "chat" ? [bot(loaded, true)] : [], groups: view === "room" ? [room(loaded, true)] : [] });
    const host = await mount(view);
    const { scroller } = measureTranscript(host, true);
    const end = () => scroller.scrollHeight - scroller.clientHeight;
    const scrolled = () => act(async () => { scroller.dispatchEvent(new Event("scroll")); });
    const settled = () => act(async () => resizeCallbacks.forEach((callback) => callback()));
    for (const oldest of [840, 800, 760]) {
      await act(async () => button(host, "Show earlier messages")!.click());
      await vi.waitFor(() => expect(host.textContent).toContain(`row ${oldest};`));
    }
    scroller.scrollTop = end() - 600;
    await scrolled();
    scroller.scrollTop = end();
    await settled();
    await scrolled();
    await arrive(threadId, { ...thread.at(-1)!, id: "live-1", parentId: thread.at(-1)!.id, at: 5_000, text: "live row 1" });
    expect(host.textContent).toContain("row 770;");
    scroller.scrollTop = end() - 600;
    await scrolled();
    scroller.scrollTop = end();
    await scrolled();
    await arrive(threadId, { ...thread.at(-1)!, id: "live-2", parentId: "live-1", at: 5_001, text: "live row 2" });
    expect(host.textContent).not.toContain("row 770;");
  });

  it.each(["chat", "room"] as const)("keeps one worker row in a %s while its notes arrive", async (view) => {
    const thread = [workerLaunch("launch", 1), ...rows(0, 20)];
    const threadId = view === "chat" ? "thread-a" : "thread-g";
    pagedServer(threadId, thread, { bots: view === "chat" ? [bot(thread, false)] : [], groups: view === "room" ? [room(thread, false)] : [] });
    const host = await mount(view);
    const worker = host.querySelector("[data-worker-run]")!;
    expect(worker).not.toBeNull();
    for (const permission of ["open", "closed"] as const) {
      await arrive(threadId, { ...workerDone(`note-${permission}`, 2), workerPermission: permission, workerSessionId: "aaaaaaaa-1", text: `[pane aaaaaaaa] [JOB | script] from A (a): ${permission === "open" ? "PERMISSION: Review the request in the worker." : "PERMISSION CLOSED: The worker has moved on."}` });
      expect(host.querySelectorAll("[data-worker-run]")).toHaveLength(1);
      expect(host.querySelector("[data-worker-run]")).toBe(worker);
      expect(worker.closest("[data-mid]")?.getAttribute("data-mid")).toBe(`note-${permission}`);
    }
  });

  it.each(["chat", "room"] as const)("does not reopen scrollback in a %s when Jump to latest comes before the page lands", async (view) => {
    const { host, held, release } = await chainedLoad(view, false);
    await act(async () => resizeCallbacks.forEach((callback) => callback()));
    await act(async () => button(host, "Jump to latest")!.click());
    await release(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    expect(held).toHaveLength(1);
  });

  it.each(["chat", "room"] as const)("moves a %s worker to its newest note and keeps it there when paging", async (view) => {
    const messages = [workerLaunch("launch", 0), ...rows(0, 180), workerDone("report", 182)];
    const thread = messages.map((message, i) => ({ ...message, parentId: messages[i - 1]?.id ?? null }));
    const threadId = view === "chat" ? "thread-a" : "thread-g";
    pagedServer(threadId, thread, { bots: view === "chat" ? [bot(thread, false)] : [], groups: view === "room" ? [room(thread, false)] : [] });
    const host = await mount(view);
    await vi.waitFor(() => expect(host.querySelector("[data-worker-run]")).not.toBeNull());
    const worker = () => host.querySelector("[data-worker-run]")!;
    await act(async () => worker().querySelector("button")!.click());
    await arrive(threadId, { ...workerDone("new-report", 183), parentId: "report" });
    expect(host.querySelectorAll("[data-worker-run]")).toHaveLength(1);
    expect(worker().closest("[data-mid]")?.getAttribute("data-mid")).toBe("new-report");
    expect(worker().querySelector("button")!.getAttribute("aria-expanded")).toBe("true");
    expect(worker().textContent).toContain("UNIQUE_REPORT_new-report");
    await act(async () => button(host, "Show earlier messages")!.click());
    expect(worker().closest("[data-mid]")?.getAttribute("data-mid")).toBe("new-report");
    expect(worker().querySelector("button")!.getAttribute("aria-expanded")).toBe("true");
  });

  it.each(["chat", "room"] as const)("keeps a %s worker's anchor and open report when showing earlier messages", async (view) => {
    const thread = [workerLaunch("launch", 0), ...rows(0, 180), workerDone("report", 182)];
    const threadId = view === "chat" ? "thread-a" : "thread-g";
    pagedServer(threadId, thread, { bots: view === "chat" ? [bot(thread, false)] : [], groups: view === "room" ? [room(thread, false)] : [] });
    const host = await mount(view);
    await vi.waitFor(() => expect(host.querySelector("[data-worker-run]")).not.toBeNull());
    const worker = host.querySelector("[data-worker-run]")!;
    expect(worker.closest("[data-mid]")?.getAttribute("data-mid")).toBe("report");
    await act(async () => worker.querySelector("button")!.click());
    expect(host.textContent).toContain("UNIQUE_REPORT_report");
    await act(async () => button(host, "Show earlier messages")!.click());
    expect(host.querySelector("[data-worker-run]")).toBe(worker);
    expect(worker.closest("[data-mid]")?.getAttribute("data-mid")).toBe("report");
    expect(worker.querySelector("button")!.getAttribute("aria-expanded")).toBe("true");
    expect(host.textContent).toContain("UNIQUE_REPORT_report");
  });

  it.each(["chat", "room"] as const)("keeps current %s workers and final evidence during a detached search jump", async (view) => {
    const engine = (row: Message) => ({ ...row, text: row.text?.replaceAll("| script", "| Grok") });
    const history = [row(0), engine(workerLaunch("old-launch", 1)), { ...row(2), id: "old-hit" }];
    const current = [row(100), workerLaunch("script", 100, "CHECK", "cccccccc-1"), workerDone("final", 101), workerLaunch("current", 102, "CURRENT", "bbbbbbbb-1")].map(row => row.id === "script" ? row : engine(row));
    const threadId = view === "chat" ? "thread-a" : "thread-g";
    const chat = view === "chat";
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/bots?messages=200") return Response.json({ bots: [bot(chat ? current : [], chat)], groups: chat ? [] : [{ ...room(current, true), memberIds: ["a"] }], computerControl: {} });
      if (url.includes("around=old-hit")) return Response.json({ messages: history, hasMore: false });
      if (url.endsWith("/terminal?panes=1")) return Response.json({ panes: ["aaaaaaaa-1", "bbbbbbbb-1", "cccccccc-1"].map((sessionId) => ({ sessionId, main: false })) });
      return new Promise<Response>(() => {});
    }));
    const host = await mount(view);
    await vi.waitFor(() => expect(host.querySelectorAll("[data-worker-run]")).toHaveLength(3));
    await act(async () => store.dispatch({ type: "focusMessage", threadId, messageId: "old-hit" }));
    await vi.waitFor(() => expect(host.querySelector('[data-mid="old-hit"]')).not.toBeNull());
    expect(host.querySelector("[data-worker-run] [data-worker-state]")?.getAttribute("data-worker-state")).toBe("done");
    const strip = host.querySelector<HTMLButtonElement>("[data-show-pane-button]")!;
    expect(strip.closest("[class*='@container/chathead']")).not.toBeNull();
    if (!chat) {
      expect(strip.getAttribute("aria-label")).toBe("Side pane");
      await act(async () => store.dispatch({
        type: "setTerminalPanes", panes: {},
        threads: { [threadId]: [{ sessionId: "bbbbbbbb-1", label: "CURRENT | Grok", botId: "a" }] },
      }));
    }
    // JOB's launch is only on the jumped page. Chat still lists it: one live pane starts with its pane id. A room lists active workers under their bot in Members.
    expect(strip.getAttribute("aria-label")).toBe(chat
      ? "1 working, 0 waiting, 0 failed, 1 done. Show workers"
      : "1 working, 0 waiting, 0 failed, 0 done. Show workers");
    await act(async () => strip.click());
    if (chat) {
      await vi.waitFor(() => expect(document.querySelector("[data-side-panel] [data-worker-list] li")).not.toBeNull());
      expect(Array.from(document.querySelectorAll("[data-worker-list] li")).map((li) => li.textContent)).toEqual(["CURRENTGrokWorking", "JOBGrokDone"]);
    } else {
      await vi.waitFor(() => expect(document.querySelector("[data-side-panel] [data-people-list] [data-member-worker]")).not.toBeNull());
      const memberBot = document.querySelector('[data-side-panel] [data-people-list] li[data-room-bot="a"]')!;
      expect(memberBot.nextElementSibling?.getAttribute("data-member-worker")).toBe("bbbbbbbb-1");
      expect(Array.from(document.querySelectorAll("[data-side-panel] [data-people-list] [data-member-worker]")).map((li) => li.textContent)).toEqual(["CURRENTGrokWorking"]);
    }
    await act(async () => host.querySelector<HTMLButtonElement>("[data-worker-run] > button")!.click());
    expect(host.textContent).toContain("UNIQUE_REPORT_final");
  });

  it("does not subscribe to pane liveness for workers only in a detached jump page", async () => {
    const current = rows(100, 104);
    const history = [workerLaunch("old-launch", 1), { ...row(2), id: "old-hit" }];
    const readBot = vi.fn(async () => ({ panes: [{ sessionId: "aaaaaaaa-1", main: false }] }));
    const onExit = vi.fn(() => () => {});
    vi.stubGlobal("ogb", { platform: "win32", terminal: { readBot, onExit } });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/bots?messages=200") return Response.json({ bots: [bot(current, true)], groups: [], computerControl: {} });
      if (url.includes("around=old-hit")) return Response.json({ messages: history, hasMore: false });
      return new Promise<Response>(() => {});
    }));
    const host = await mount("chat");
    await vi.waitFor(() => expect(host.textContent).toContain("row 103;"));
    await act(async () => store.dispatch({ type: "focusMessage", threadId: "thread-a", messageId: "old-hit" }));
    await vi.waitFor(() => expect(host.querySelector('[data-mid="old-hit"]')).not.toBeNull());
    expect(readBot).not.toHaveBeenCalled();
    expect(onExit).not.toHaveBeenCalled();
    expect(host.querySelector("[data-show-pane-button]")?.getAttribute("aria-label")).toBe("Side pane");
    expect(host.querySelector("[data-worker-run]")).not.toBeNull();
  });

  it("hydrates each conversation with one bounded page", async () => {
    const thread = rows(0, 500);
    const calls = pagedServer("thread-a", thread, { bots: [bot(thread.slice(-200), true)], groups: [] });
    const host = await mount("chat");
    await vi.waitFor(() => expect(host.textContent).toContain("row 499;"));
    expect(calls).toContain("/api/bots?messages=200");
    expect(calls).not.toContain("/api/bots");
  });

  it("loads older pages on Show earlier, keeps the reader's place, and stops at the top", async () => {
    const thread = rows(0, 500);
    const calls = pagedServer("thread-a", thread, { bots: [bot(thread.slice(-100), true)], groups: [] });
    const host = await mount("chat");
    await vi.waitFor(() => expect(host.textContent).toContain("row 499;"));
    expect(host.textContent).not.toContain("row 399;");

    const scroller = host.querySelector("[data-orbit-transcript]") as HTMLElement;
    Object.defineProperty(scroller, "scrollHeight", {
      configurable: true,
      get: () => host.querySelectorAll("[data-mid]").length * 10,
    });
    scroller.scrollTop = 0;
    await act(async () => button(host, "Show earlier messages")!.click());
    await vi.waitFor(() => expect(host.textContent).toContain("row 280;"));
    expect(calls).toContain("/api/threads/thread-a/messages?limit=200&before=m400");
    expect(host.textContent).not.toContain("row 279;");
    expect(scroller.scrollTop).toBe(1200);

    await act(async () => button(host, "Show earlier messages")!.click());
    expect(host.textContent).toContain("row 200;");
    await act(async () => button(host, "Show earlier messages")!.click());
    await vi.waitFor(() => expect(store.state.bots[0]!.messages).toHaveLength(500));
    await act(async () => button(host, "Show earlier messages")!.click());
    expect(host.textContent).toContain("row 0;");
    expect(button(host, "Show earlier messages")).toBeUndefined();
    expect(calls.filter((call) => call.includes("before="))).toEqual([
      "/api/threads/thread-a/messages?limit=200&before=m400",
      "/api/threads/thread-a/messages?limit=200&before=m200",
    ]);
  });

  const topObservers = () => {
    const live: { fire: () => void; disconnected: boolean }[] = [];
    vi.stubGlobal("IntersectionObserver", class {
      disconnected = false;
      constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
      observe(target: Element) {
        if (target.closest("[data-orbit-transcript]")) live.push(this);
      }
      disconnect() {
        this.disconnected = true;
      }
      fire() {
        this.callback([{ isIntersecting: true }]);
      }
    });
    return () => act(async () => live.filter((observer) => !observer.disconnected).at(-1)?.fire());
  };
  const nearTop = (host: HTMLElement) => {
    const scroller = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => host.querySelectorAll("[data-mid]").length * 10 });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 100 });
    scroller.scrollTop = 0;
  };

  it.each(["chat", "room"] as const)("loads older %s rows when the reader nears the top, with no click", async (view) => {
    const reachTop = topObservers();
    const thread = rows(0, 500);
    const threadId = view === "chat" ? "thread-a" : "thread-g";
    const calls = pagedServer(threadId, thread, view === "chat" ? { bots: [bot(thread.slice(-100), true)], groups: [] } : { bots: [], groups: [room(thread.slice(-100), true)] });
    const host = await mount(view);
    await vi.waitFor(() => expect(host.textContent).toContain("row 499;"));
    nearTop(host);
    await reachTop();
    await vi.waitFor(() => expect(host.textContent).toContain("row 380;"));
    expect(calls.some((call) => call.includes("before=m400"))).toBe(true);
  });

  it.each(["chat", "room"] as const)("holds older %s rows while a box opening in a row scrolls into view, then loads them", async (view) => {
    const reachTop = topObservers();
    const thread = rows(0, 500);
    const threadId = view === "chat" ? "thread-a" : "thread-g";
    const calls = pagedServer(threadId, thread, view === "chat" ? { bots: [bot(thread.slice(-100), true)], groups: [] } : { bots: [], groups: [room(thread.slice(-100), true)] });
    const host = await mount(view);
    await vi.waitFor(() => expect(host.textContent).toContain("row 499;"));
    nearTop(host);
    const scroller = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
    await act(async () => { scroller.querySelector("[data-mid]")!.dispatchEvent(new Event(STOP_FOLLOW_EVENT, { bubbles: true })); });
    await reachTop();
    await act(async () => { await Promise.resolve(); });
    expect(calls.some((call) => call.includes("before="))).toBe(false);
    expect(host.textContent).not.toContain("row 380;");
    await act(async () => { scroller.dispatchEvent(new Event(REVEALED_EVENT)); });
    await reachTop();
    await vi.waitFor(() => expect(host.textContent).toContain("row 380;"));
  });

  it.each(["chat", "room"] as const)("keeps mounted %s rows under the cap while reading back to the first row", async (view) => {
    const reachTop = topObservers();
    const thread = rows(0, 1000);
    pagedServer(view === "chat" ? "thread-a" : "thread-g", thread, view === "chat" ? { bots: [bot(thread, false)], groups: [] } : { bots: [], groups: [room(thread, false)] });
    const host = await mount(view);
    await vi.waitFor(() => expect(host.textContent).toContain("row 999;"));
    nearTop(host);
    let most = 0;
    for (let i = 0; i < 12 && !host.textContent?.includes("row 0;"); i++) {
      await reachTop();
      most = Math.max(most, host.querySelectorAll("[data-mid]").length);
    }
    expect(host.textContent).toContain("row 0;");
    expect(host.textContent).not.toContain("row 999;");
    expect(most).toBeLessThanOrEqual(240);
  });

  it("says Show earlier in Korean", async () => {
    applyLocale("ko");
    const thread = rows(0, 500);
    pagedServer("thread-a", thread, { bots: [bot(thread.slice(-100), true)], groups: [] });
    const host = await mount("chat");
    await vi.waitFor(() => expect(host.textContent).toContain("row 499;"));
    expect(button(host, "이전 메시지 더 보기")).toBeDefined();
    expect(host.textContent).not.toContain("Show earlier");
    await act(async () => button(host, "이전 메시지 더 보기")!.click());
    await vi.waitFor(() => expect(host.textContent).toContain("row 280;"));
    expect(button(host, "이전 메시지 더 보기")).toBeDefined();
    expect(host.textContent).not.toContain("Show earlier");
  });

  it("pages a room back the same way", async () => {
    const thread = rows(0, 250);
    const calls = pagedServer("thread-g", thread, { bots: [], groups: [room(thread.slice(-50), true)] });
    const host = await mount("room");
    await vi.waitFor(() => expect(host.textContent).toContain("row 249;"));
    await act(async () => button(host, "Show earlier messages")!.click());
    await vi.waitFor(() => expect(store.state.groups[0]!.messages).toHaveLength(250));
    expect(store.state.groups[0]!.hasMore).toBe(false);
    expect(calls).toContain("/api/threads/thread-g/messages?limit=200&before=m200");
  });

  const asking = (id: string, subtitle: string): Message => ({
    id, at: 1, role: "bot", kind: "options", from: { botId: "a", name: "A", color: "blue" },
    card: { title: "A question", subtitle, options: ["Yes", "No"], askUser: true, staysOpen: true },
  });
  const pinCount = (host: HTMLElement) => host.querySelector("[data-pending-question]")?.textContent?.match(/(\d+)\/(\d+)/)?.[0] ?? null;
  const record = (host: HTMLElement, subtitle: string) =>
    [...host.querySelectorAll<HTMLElement>("[data-ask-user-record]")].find((el) => el.textContent?.includes(subtitle));

  it.each(["chat", "room"] as const)("keeps the %s question pin to the chat as it opened while older waiting cards page in", async (view) => {
    const old = [asking("old1", "Old question 1?"), asking("old2", "Old question 2?"), asking("old3", "Old question 3?")];
    const thread = [...old, ...rows(0, 300), asking("new1", "Newer question?"), asking("new2", "Newest question?"), ...rows(300, 398)];
    const threadId = view === "chat" ? "thread-a" : "thread-g";
    const opened = thread.slice(-100);
    pagedServer(threadId, thread, view === "chat" ? { bots: [bot(opened, true)], groups: [] } : { bots: [], groups: [room(opened, true)] });
    const host = await mount(view);
    await vi.waitFor(() => expect(host.querySelector("[data-pending-question]")?.getAttribute("data-pending-question")).toBe("new2"));
    expect(pinCount(host)).toBe("2/2");

    const loaded = () => (view === "chat" ? store.state.bots[0]! : store.state.groups[0]!).messages.length;
    for (let i = 0; i < 4 && loaded() < thread.length; i++) {
      await act(async () => button(host, "Show earlier messages")!.click());
      await act(async () => { await Promise.resolve(); });
    }
    await vi.waitFor(() => expect(loaded()).toBe(thread.length));
    await vi.waitFor(() => expect(host.textContent).toContain("Old question 1?"));
    expect(host.querySelector("[data-pending-question]")?.getAttribute("data-pending-question")).toBe("new2");
    expect(pinCount(host)).toBe("2/2");

    const oldCard = record(host, "Old question 1?")!;
    expect(oldCard.getAttribute("data-ask-user-record")).toBe("waiting");
    await act(async () => [...oldCard.querySelectorAll("button")].find((b) => b.textContent === "Yes")!.click());
    expect(record(host, "Old question 1?")!.getAttribute("data-ask-user-record")).toBe("answered");
    expect(pinCount(host)).toBe("2/2");

    await arrive(threadId, asking("late", "Asked after opening?"));
    await vi.waitFor(() => expect(pinCount(host)).toBe("3/3"));
  });

  const chained = (i: number): Message => ({ ...row(i), parentId: i ? `m${i - 1}` : null });

  it("does not render unchanged chat bubbles when a user row arrives", async () => {
    const thread = Array.from({ length: 120 }, (_, i) => ({ ...chained(i), at: i + 1 }));
    pagedServer("thread-a", thread, { bots: [bot(thread, false)], groups: [] });
    const host = await mount("chat");
    expect(host.querySelectorAll("[data-orbit-message]")).toHaveLength(120);
    vi.mocked(formatTime).mockClear();
    await arrive("thread-a", { ...chained(120), at: 121 });
    expect(host.querySelector('[data-mid="m120"]')).not.toBeNull();
    // The day separator formats the first row's timestamp on every list render.
    expect(vi.mocked(formatTime).mock.calls.filter(([at]) => at > 1 && at < 121)).toHaveLength(0);
  });

  async function scrolledBack(view: "chat" | "room") {
    const thread = Array.from({ length: 500 }, (_, i) => chained(i));
    const threadId = view === "chat" ? "thread-a" : "thread-g";
    pagedServer(threadId, thread, view === "chat" ? { bots: [bot(thread, false)], groups: [] } : { bots: [], groups: [room(thread, false)] });
    const host = await mount(view);
    await vi.waitFor(() => expect(host.textContent).toContain("row 499;"));
    const scroller = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
    const mounted = () => scroller.querySelectorAll("[data-orbit-message]").length;
    Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 400 });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => mounted() * 10 });
    await act(async () => button(host, "Show earlier messages")!.click());
    await act(async () => button(host, "Show earlier messages")!.click());
    expect(mounted()).toBe(240);
    return { host, scroller, threadId, mounted };
  }

  it.each(["chat", "room"] as const)("slides a %s window again once the reader follows the bottom after Show earlier", async (view) => {
    const { host, scroller, threadId, mounted } = await scrolledBack(view);
    for (let i = 0; i < 2; i++) {
      scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight;
      await act(async () => scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: 100, bubbles: true })));
    }
    expect(mounted()).toBe(240);
    expect(host.querySelector('[data-mid="m499"]')).not.toBeNull();
    for (let i = 500; i < 630; i++) {
      await arrive(threadId, chained(i));
      expect(mounted()).toBeLessThanOrEqual(240);
    }
    expect(host.querySelector('[data-mid="m629"]')).not.toBeNull();
    await act(async () => resizeCallbacks.forEach((callback) => callback()));
    expect(scroller.scrollTop).toBe(scroller.scrollHeight);

    const first = Number(scroller.querySelector("[data-mid]")!.getAttribute("data-mid")!.slice(1));
    const before = mounted();
    await act(async () => button(host, "Show earlier messages")!.click());
    expect(mounted()).toBe(Math.min(before + 120, 240));
    expect(host.querySelector(`[data-mid="m${first - 120}"]`)).not.toBeNull();
  });

  it.each(["chat", "room"] as const)("keeps a scrolled-back %s window while rows arrive", async (view) => {
    const { host, scroller, threadId, mounted } = await scrolledBack(view);
    scroller.scrollTop = 500;
    for (let i = 500; i < 530; i++) await arrive(threadId, chained(i));
    expect(mounted()).toBe(240);
    expect(host.querySelector('[data-mid="m140"]')).not.toBeNull();
    expect(scroller.scrollTop).toBe(500);
  });

  /** A phone chat read back until its newest rows are unmounted, each row 100px high. */
  async function readBackOnPhone(view: "chat" | "room") {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width"), media: query, addEventListener() {}, removeEventListener() {} }));
    const thread = Array.from({ length: 500 }, (_, i) => chained(i));
    const threadId = view === "chat" ? "thread-a" : "thread-g";
    pagedServer(threadId, thread, view === "chat" ? { bots: [bot(thread, false)], groups: [] } : { bots: [], groups: [room(thread, false)] });
    const host = await mount(view);
    await vi.waitFor(() => expect(host.textContent).toContain("row 499;"));
    const scroller = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
    const rowsOf = () => [...scroller.querySelectorAll("[data-mid]")];
    Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 400 });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => rowsOf().length * 100 });
    const box = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === scroller) return { top: 0, bottom: 400, height: 400 } as DOMRect;
      const index = this.parentElement?.hasAttribute("data-mid") ? rowsOf().indexOf(this.parentElement) : -1;
      if (index < 0) return box.call(this);
      const top = index * 100 - scroller.scrollTop;
      return { top, bottom: top + 100, height: 100 } as DOMRect;
    });
    const newest = () => scroller.querySelector<HTMLElement>('[data-mid="m499"]');
    for (let i = 0; i < 12 && newest(); i++) {
      scroller.scrollTop = 0;
      await act(async () => scroller.dispatchEvent(new Event("scroll")));
      await act(async () => button(host, "Show earlier messages")?.click());
    }
    expect(newest()).toBeNull();
    /** Scrolls down to this far above the last mounted row; the row mounted below it before the scroll event was over. */
    const swipeTo = async (left: number) => {
      const last = rowsOf().at(-1)!;
      let next: HTMLElement | null = null;
      await act(async () => {
        scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight - left - 1;
        scroller.dispatchEvent(new Event("scroll"));
      });
      await act(async () => {
        scroller.scrollTop++;
        scroller.dispatchEvent(new Event("scroll"));
        next = last.nextElementSibling as HTMLElement | null;
      });
      return next as HTMLElement | null;
    };
    return { scroller, swipeTo };
  }

  it.each(["chat", "room"] as const)("mounts newer %s rows screens ahead of a quick swipe down, before the swipe moves on", async (view) => {
    const { swipeTo } = await readBackOnPhone(view);
    expect((await swipeTo(2400))?.getAttribute("data-mid")).toMatch(/^m\d+$/);
  });

  it.each(["chat", "room"] as const)("brings %s rows back at the height they had, without drawing the whole list", async (view) => {
    const { scroller, swipeTo } = await readBackOnPhone(view);
    const drawnAtOnce: boolean[] = [];
    const watch = new MutationObserver(() => drawnAtOnce.push(scroller.hasAttribute("data-compact-transcript")));
    watch.observe(scroller, { attributes: true, attributeFilter: ["data-compact-transcript"] });
    const last = [...scroller.querySelectorAll("[data-mid]")].at(-1)!;
    await swipeTo(0);
    watch.disconnect();
    expect(drawnAtOnce).toEqual([]);
    const back = last.nextElementSibling!.lastElementChild as HTMLElement;
    expect(back.style.containIntrinsicBlockSize || back.style.getPropertyValue("contain-intrinsic-block-size")).toBe("auto 100px");
  });

  it.each(["chat", "room"] as const)("keeps the older %s rows while a finger comes back to the end, and lets them go with the next line", async (view) => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width"), media: query, addEventListener() {}, removeEventListener() {} }));
    const thread = Array.from({ length: 200 }, (_, i) => chained(i));
    const threadId = view === "chat" ? "thread-a" : "thread-g";
    pagedServer(threadId, thread, view === "chat" ? { bots: [bot(thread, false)], groups: [] } : { bots: [], groups: [room(thread, false)] });
    const host = await mount(view);
    await vi.waitFor(() => expect(host.textContent).toContain("row 199;"));
    const scroller = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
    const mounted = () => scroller.querySelectorAll("[data-mid]").length;
    const end = () => scroller.scrollHeight - scroller.clientHeight;
    Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 400 });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => mounted() * 100 });
    await act(async () => button(host, "Show earlier messages")!.click());
    const opened = mounted();
    expect(opened).toBeGreaterThan(20);

    const finger = (type: string, clientY: number) => act(async () => {
      scroller.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { touches: type === "touchend" ? [] : [{ clientX: 0, clientY }] }));
    });
    await finger("touchstart", 300);
    scroller.scrollTop = end() - 10;
    await finger("touchmove", 250);
    expect(mounted()).toBe(opened);
    expect(scroller.hasAttribute("data-compact-transcript")).toBe(false);
    await finger("touchend", 250);
    expect(mounted()).toBe(opened);
    expect(scroller.scrollTop).toBe(end() - 10);

    await arrive(threadId, chained(200));
    expect(mounted()).toBeLessThan(opened);
    expect(scroller.textContent).toContain("row 200;");
    expect(scroller.scrollTop).toBeGreaterThanOrEqual(end());
  });

  it("pages back to a search hit older than every loaded page", async () => {
    const thread = rows(0, 600);
    pagedServer("thread-a", thread, { bots: [bot(thread.slice(-200), true)], groups: [] });
    const host = await mount("chat");
    await vi.waitFor(() => expect(host.textContent).toContain("row 599;"));
    await act(async () => store.dispatch({ type: "focusMessage", threadId: "thread-a", messageId: "m5" }));
    await vi.waitFor(() => expect(host.querySelector('[data-mid="m5"]')).not.toBeNull());
    expect(store.state.bots[0]!.messages).toHaveLength(200);
    // the window stays bounded around the hit instead of mounting the whole thread
    expect(host.querySelectorAll("[data-mid]").length).toBeLessThan(200);
  });

  it("reloads onto the selected branch when its leaf is older than the loaded page", async () => {
    const link = (i: number, parentId: string | null): Message => ({ ...row(i), parentId });
    const thread = [
      ...Array.from({ length: 100 }, (_, i) => link(i, i ? `m${i - 1}` : null)),
      ...Array.from({ length: 400 }, (_, i) => link(i + 100, i ? `m${i + 99}` : "m49")),
    ];
    pagedServer("thread-a", thread, { bots: [{ ...bot(thread.slice(-200), true), activeLeafId: "m99" }], groups: [] });
    const host = await mount("chat");
    await vi.waitFor(() => expect(host.textContent).toContain("row 99;"));
    expect(host.textContent).not.toContain("row 499;");
  });

  it("opens at the newest row when the selected branch lands from an older page", async () => {
    const link = (i: number, parentId: string | null): Message => ({ ...row(i), parentId });
    const thread = [
      ...Array.from({ length: 300 }, (_, i) => link(i, i ? `m${i - 1}` : null)),
      ...Array.from({ length: 200 }, (_, i) => link(i + 300, i ? `m${i + 299}` : "m149")),
    ];
    pagedServer("thread-a", thread, { bots: [{ ...bot(thread.slice(-200), true), activeLeafId: "m299" }], groups: [] });
    const host = await mount("chat");
    await vi.waitFor(() => expect(host.textContent).toContain("row 299;"));
    expect(host.textContent).not.toContain("row 100;");
    expect(button(host, "Show earlier messages")).toBeDefined();
  });

  it("regenerates from a prompt older than the loaded page", async () => {
    const thread: Message[] = [
      { id: "m0", at: 1, role: "user", kind: "text", text: "the prompt;", parentId: null },
      ...Array.from({ length: 250 }, (_, i): Message => ({ id: `m${i + 1}`, at: 1, role: "bot", kind: "text", text: `step ${i + 1};`, parentId: `m${i}` })),
    ];
    const calls = pagedServer("thread-a", thread, { bots: [{ ...bot(thread.slice(-200), true), activeLeafId: "m250" }], groups: [] });
    const host = await mount("chat");
    await vi.waitFor(() => expect(store.state.bots[0]!.messages[0]!.id).toBe("m0"));
    await act(async () => (host.querySelector('[aria-label="Regenerate response"]') as HTMLElement).click());
    expect(calls).toContain("/api/bots/a/messages/m0/edit");
  });

  it("regenerates the request its answer belongs to, not a later send with no answer", async () => {
    const thread: Message[] = [
      { id: "m0", at: 1, role: "user", kind: "text", text: "use this one", parentId: null },
      { id: "m1", at: 2, role: "bot", kind: "text", text: "on it;", parentId: "m0" },
      { id: "m2", at: 3, role: "user", kind: "text", text: "and the other one", parentId: "m1" },
    ];
    const calls = pagedServer("thread-a", thread, { bots: [{ ...bot(thread, false), activeLeafId: "m2" }], groups: [] });
    const host = await mount("chat");
    await vi.waitFor(() => expect(host.querySelector('[aria-label="Regenerate response"]')).not.toBeNull());
    await act(async () => (host.querySelector('[aria-label="Regenerate response"]') as HTMLElement).click());
    expect(calls).toContain("/api/bots/a/messages/m0/edit");
    expect(calls).not.toContain("/api/bots/a/messages/m2/edit");
  });

  it("regenerates the typed request, not a line said on a call before its answer", async () => {
    const thread: Message[] = [
      { id: "m0", at: 1, role: "user", kind: "text", text: "use this one", parentId: null },
      { id: "m1", at: 2, role: "user", kind: "text", text: "said out loud", parentId: "m0", call: { id: "c-0123456789ab" } },
      { id: "m2", at: 3, role: "bot", kind: "text", text: "on it;", parentId: "m1" },
    ];
    const calls = pagedServer("thread-a", thread, { bots: [{ ...bot(thread, false), activeLeafId: "m2" }], groups: [] });
    const host = await mount("chat");
    await vi.waitFor(() => expect(host.querySelector('[aria-label="Regenerate response"]')).not.toBeNull());
    await act(async () => (host.querySelector('[aria-label="Regenerate response"]') as HTMLElement).click());
    expect(calls).toContain("/api/bots/a/messages/m0/edit");
    expect(calls).not.toContain("/api/bots/a/messages/m1/edit");
  });

  it("offers no Regenerate on an alarm's answer, which no typed request started", async () => {
    const thread: Message[] = [
      { id: "m0", at: 1, role: "user", kind: "text", text: "print a label", parentId: null },
      { id: "m1", at: 2, role: "bot", kind: "text", text: "one label printed;", parentId: "m0" },
      { id: "m2", at: 3, role: "bot", kind: "routine.run", parentId: "m1", routineRun: { runId: "run", routineId: "oven", routineName: "Oven", status: "completed", startedAt: 3 } },
      { id: "m3", at: 4, role: "bot", kind: "text", text: "the oven is at 200;", parentId: "m2" },
    ];
    pagedServer("thread-a", thread, { bots: [{ ...bot(thread, false), activeLeafId: "m3" }], groups: [] });
    const host = await mount("chat");
    await vi.waitFor(() => expect(host.textContent).toContain("the oven is at 200;"));
    expect(host.querySelector('[aria-label="Copy message"]')).not.toBeNull();
    expect(host.querySelector('[aria-label="Regenerate response"]')).toBeNull();
  });

  it("pages in the prompt its answer belongs to when a later send with no answer is already loaded", async () => {
    const thread: Message[] = [
      { id: "m0", at: 1, role: "user", kind: "text", text: "the prompt;", parentId: null },
      ...Array.from({ length: 250 }, (_, i): Message => ({ id: `m${i + 1}`, at: 1, role: "bot", kind: "text", text: `step ${i + 1};`, parentId: `m${i}` })),
      { id: "m251", at: 2, role: "user", kind: "text", text: "and the other one", parentId: "m250" },
    ];
    const calls = pagedServer("thread-a", thread, { bots: [{ ...bot(thread.slice(-200), true), activeLeafId: "m251" }], groups: [] });
    const host = await mount("chat");
    await vi.waitFor(() => expect(store.state.bots[0]!.messages[0]!.id).toBe("m0"));
    await vi.waitFor(() => expect(host.querySelector('[aria-label="Regenerate response"]')).not.toBeNull());
    await act(async () => (host.querySelector('[aria-label="Regenerate response"]') as HTMLElement).click());
    expect(calls).toContain("/api/bots/a/messages/m0/edit");
    expect(calls).not.toContain("/api/bots/a/messages/m251/edit");
  });

  it("offers no Regenerate while its answer's prompt is out of reach", async () => {
    const thread = Array.from({ length: 2000 }, (_, i): Message => ({ id: `m${i}`, at: 1, role: "bot", kind: "text", text: `step ${i};`, parentId: i ? `m${i - 1}` : null }));
    pagedServer("thread-a", thread, { bots: [{ ...bot(thread.slice(-200), true), activeLeafId: "m1999" }], groups: [] });
    const host = await mount("chat");
    await vi.waitFor(() => expect(store.state.bots[0]!.messages).toHaveLength(800));
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(host.querySelector('[aria-label="Regenerate response"]')).toBeNull();
  });

  it("jumps within one bot while another bot's older page is still loading", async () => {
    const thread = (p: string) =>
      Array.from({ length: 600 }, (_, i): Message => ({ id: `${p}${i}`, at: 1, role: "user", kind: "text", text: `${p} row ${i};` }));
    const threads: Record<string, Message[]> = { "thread-a": thread("a"), "thread-b": thread("b") };
    const b = { ...bot(threads["thread-b"]!.slice(-200), true), id: "b", threadId: "thread-b", name: "B" } as Bot;
    let releaseA = () => {};
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const path = String(url);
      calls.push(path);
      if (path === "/api/bots?messages=200") {
        return Response.json({ bots: [bot(threads["thread-a"]!.slice(-200), true), b], groups: [], computerControl: {} });
      }
      const page = path.match(/^\/api\/threads\/([\w-]+)\/messages\?limit=(\d+)&before=(\w+)(?:&from=\w+)?$/);
      if (page) {
        const all = threads[page[1]!]!;
        const stop = all.findIndex((message) => message.id === page[3]);
        const start = Math.max(0, stop - Number(page[2]));
        const body = () => Response.json({ messages: all.slice(start, stop), hasMore: start > 0 });
        if (page[1] === "thread-a") return new Promise<Response>((resolve) => (releaseA = () => resolve(body())));
        return body();
      }
      const around = path.match(/^\/api\/threads\/([\w-]+)\/messages\?around=(\w+)&limit=200$/);
      if (around) {
        const all = threads[around[1]!]!;
        const index = all.findIndex((message) => message.id === around[2]);
        const body = () => Response.json({ messages: all.slice(Math.max(0, index - 99), index + 101), hasMore: index > 99 });
        if (around[1] === "thread-a") return new Promise<Response>((resolve) => (releaseA = () => resolve(body())));
        return body();
      }
      return new Promise<Response>(() => {});
    }));
    const host = await mount("chat");
    await act(async () => store.dispatch({ type: "select", id: "a" }));
    await vi.waitFor(() => expect(host.textContent).toContain("a row 599;"));
    await act(async () => store.dispatch({ type: "focusMessage", threadId: "thread-a", messageId: "a5" }));
    await vi.waitFor(() => expect(calls).toContain("/api/threads/thread-a/messages?around=a5&limit=200"));
    await act(async () => {
      store.dispatch({ type: "select", id: "b" });
      store.dispatch({ type: "focusMessage", threadId: "thread-b", messageId: "b300" });
    });
    await vi.waitFor(() => expect(host.querySelector('[data-mid="b300"]')).not.toBeNull());
    releaseA();
  });

  it("jumps to an old message with one bounded request", async () => {
    const thread = rows(0, 5000);
    const calls = pagedServer("thread-a", thread, { bots: [bot(thread.slice(-200), true)], groups: [] });
    const host = await mount("chat");
    await vi.waitFor(() => expect(host.textContent).toContain("row 4999;"));
    await act(async () => store.dispatch({ type: "focusMessage", threadId: "thread-a", messageId: "m5" }));
    await vi.waitFor(() => expect(host.querySelector('[data-mid="m5"]')).not.toBeNull());
    expect(calls.filter((call) => call.startsWith("/api/threads/"))).toEqual(["/api/threads/thread-a/messages?around=m5&limit=200"]);
    expect(store.state.bots[0]!.messages).toHaveLength(200);
  });

  it("returns to the latest after a jump with live arrivals kept", async () => {
    const link = (i: number): Message => ({ ...row(i), parentId: i ? `m${i - 1}` : null });
    const thread = Array.from({ length: 5000 }, (_, i) => link(i));
    const calls = pagedServer("thread-a", thread, { bots: [bot(thread.slice(-200), true)], groups: [] });
    const host = await mount("chat");
    await vi.waitFor(() => expect(host.textContent).toContain("row 4999;"));
    await act(async () => store.dispatch({ type: "focusMessage", threadId: "thread-a", messageId: "m2500" }));
    await vi.waitFor(() => expect(host.querySelector('[data-mid="m2500"]')).not.toBeNull());
    await arrive("thread-a", link(5000));
    expect(store.state.bots[0]!.messages).toHaveLength(201);
    expect(host.textContent).not.toContain("row 5000;");

    for (let i = 0; i < 3 && !calls.some((call) => call.includes("before=")); i++) {
      await act(async () => button(host, "Show earlier messages")!.click());
    }
    await vi.waitFor(() => expect(host.textContent).toContain("row 2281;"));
    expect(calls).toContain("/api/threads/thread-a/messages?limit=200&before=m2401");
    expect(store.state.bots[0]!.messages).toHaveLength(201);

    const scroller = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
    Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 400 });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => scroller.querySelectorAll("[data-orbit-message]").length * 10 });
    scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight;
    await act(async () => scroller.dispatchEvent(new Event("scroll")));
    expect(button(host, "Show later messages")).toBeUndefined();
    await act(async () => button(host, "Jump to latest")!.click());
    expect(host.textContent).toContain("row 5000;");
    expect(host.textContent).toContain("row 4999;");
    expect(host.textContent).not.toContain("row 2500;");
  });

  it("shows patches and reactions on a jump window's rows", async () => {
    const thread = rows(0, 5000);
    pagedServer("thread-a", thread, { bots: [bot(thread.slice(-200), true)], groups: [] });
    const host = await mount("chat");
    await vi.waitFor(() => expect(host.textContent).toContain("row 4999;"));
    await act(async () => store.dispatch({ type: "focusMessage", threadId: "thread-a", messageId: "m2500" }));
    await vi.waitFor(() => expect(host.querySelector('[data-mid="m2500"]')).not.toBeNull());
    await act(async () => store.dispatch({ type: "messagePatched", threadId: "thread-a", message: { ...row(2500), text: "patched;" } }));
    expect(host.querySelector('[data-mid="m2500"]')!.textContent).toContain("patched;");
    await act(async () => store.dispatch({ type: "toggleReaction", threadId: "thread-a", messageId: "m2499", emoji: "🎉", message: row(2499) }));
    expect(host.querySelector('[data-mid="m2499"] [data-emoji="🎉"]')).not.toBeNull();
  });

  it("drops a jump window when switching bots and reopens at the newest message", async () => {
    const thread = (p: string) =>
      Array.from({ length: 5000 }, (_, i): Message => ({ id: `${p}${i}`, at: 1, role: "user", kind: "text", text: `${p} row ${i};` }));
    const threads: Record<string, Message[]> = { "thread-a": thread("a"), "thread-b": thread("b") };
    const b = { ...bot(threads["thread-b"]!.slice(-200), true), id: "b", threadId: "thread-b", name: "B" } as Bot;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const path = String(url);
      if (path === "/api/bots?messages=200") {
        return Response.json({ bots: [bot(threads["thread-a"]!.slice(-200), true), b], groups: [], computerControl: {} });
      }
      const around = path.match(/^\/api\/threads\/([\w-]+)\/messages\?around=(\w+)&limit=200$/);
      if (around) {
        const all = threads[around[1]!]!;
        const index = all.findIndex((message) => message.id === around[2]);
        return Response.json({ messages: all.slice(index - 99, index + 101), hasMore: true });
      }
      return new Promise<Response>(() => {});
    }));
    const host = await mount("chat");
    await act(async () => store.dispatch({ type: "select", id: "a" }));
    await vi.waitFor(() => expect(host.textContent).toContain("a row 4999;"));
    await act(async () => store.dispatch({ type: "focusMessage", threadId: "thread-a", messageId: "a2500" }));
    await vi.waitFor(() => expect(host.querySelector('[data-mid="a2500"]')).not.toBeNull());
    await act(async () => store.dispatch({ type: "select", id: "b" }));
    await vi.waitFor(() => expect(host.textContent).toContain("b row 4999;"));
    await arrive("thread-a", { id: "a5000", at: 1, role: "user", kind: "text", text: "a row 5000;" });
    await act(async () => store.dispatch({ type: "select", id: "a" }));
    expect(host.textContent).toContain("a row 5000;");
    expect(host.querySelector('[data-mid="a2500"]')).toBeNull();
  });

  it("opens at the newest message on return after leaving a jump still loading", async () => {
    const thread = (p: string) =>
      Array.from({ length: 5000 }, (_, i): Message => ({ id: `${p}${i}`, at: 1, role: "user", kind: "text", text: `${p} row ${i};` }));
    const threads: Record<string, Message[]> = { "thread-a": thread("a"), "thread-b": thread("b") };
    const b = { ...bot(threads["thread-b"]!.slice(-200), true), id: "b", threadId: "thread-b", name: "B" } as Bot;
    const held: (() => void)[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const path = String(url);
      if (path === "/api/bots?messages=200") {
        return Response.json({ bots: [bot(threads["thread-a"]!.slice(-200), true), b], groups: [], computerControl: {} });
      }
      const around = path.match(/^\/api\/threads\/([\w-]+)\/messages\?around=(\w+)&limit=200$/);
      if (around) {
        const all = threads[around[1]!]!;
        const index = all.findIndex((message) => message.id === around[2]);
        const page = Response.json({ messages: all.slice(index - 99, index + 101), hasMore: true });
        return new Promise<Response>((resolve) => held.push(() => resolve(page)));
      }
      return new Promise<Response>(() => {});
    }));
    const host = await mount("chat", true);
    await act(async () => store.dispatch({ type: "select", id: "a" }));
    await vi.waitFor(() => expect(host.textContent).toContain("a row 4999;"));
    await act(async () => store.dispatch({ type: "focusMessage", threadId: "thread-a", messageId: "a2500" }));
    await vi.waitFor(() => expect(held).toHaveLength(1));
    await act(async () => store.dispatch({ type: "select", id: "b" }));
    await vi.waitFor(() => expect(host.textContent).toContain("b row 4999;"));
    await act(async () => held.shift()!());
    await act(async () => store.dispatch({ type: "select", id: "a" }));
    await act(async () => held.shift()?.());
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(host.textContent).toContain("a row 4999;");
    expect(host.querySelector('[data-mid="a2500"]')).toBeNull();
    expect(button(host, "Jump to latest")).toBeUndefined();
  });

  it.each(["sidebar", "notification", "notification broadcast", "room task"] as const)("discards a held jump after a round trip via %s", async (route) => {
    const a = bot(lettered("a", 600).slice(-200), true);
    const b = { ...a, id: "b", threadId: "thread-b", name: "B", messages: lettered("b", 200) };
    const task = { ...a, threadId: b.threadId, messages: b.messages };
    const g = room(a.messages, true);
    const roomTask = { ...g, threadId: b.threadId, messages: b.messages };
    const isRoom = route === "room task";
    const isNotification = route === "notification" || route === "notification broadcast";
    const threadId = isRoom ? g.threadId : a.threadId;
    let release: (() => void) | undefined;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/bots?messages=200") return Response.json({ bots: isRoom ? [] : [a, b], groups: isRoom ? [g] : [], computerControl: {} });
      if (url === `/api/threads/${threadId}/messages?around=a150&limit=200`) {
        return new Promise<Response>((resolve) => { release = () => resolve(Response.json({ messages: lettered("a", 251).slice(51), hasMore: true })); });
      }
      if (isNotification && url.startsWith("/api/bots/a/tasks/")) {
        const next = url.endsWith(`/${task.threadId}`) ? task : a;
        if (route === "notification broadcast") {
          store.dispatch({ type: "botPatched", bot: next });
        }
        return Response.json({ bot: next });
      }
      if (url === `/api/groups/g/tasks/${roomTask.threadId}`) return Response.json({ group: roomTask });
      if (url === `/api/groups/g/tasks/${g.threadId}`) return Response.json({ group: g });
      return new Promise<Response>(() => {});
    }));
    if (isNotification) {
      a.tasks = [{ threadId: a.threadId }, { threadId: task.threadId }] as Bot["tasks"];
      task.tasks = a.tasks;
    }
    const host = await mount(isRoom ? "room" : "chat");
    await act(async () => store.dispatch({ type: "select", id: isRoom ? g.id : a.id }));
    await act(async () => store.dispatch({ type: "focusMessage", threadId, messageId: "a150" }));
    expect(release).toBeDefined();

    const navigate = (away: boolean) => act(async () => {
      if (route === "sidebar") store.dispatch({ type: "select", id: away ? b.id : a.id });
      else if (isNotification) openNotificationTarget(store.dispatch, { botId: a.id, threadId: away ? task.threadId : a.threadId }, store.state, true);
      else store.dispatch({ type: "switchGroupTask", groupId: g.id, threadId: away ? roomTask.threadId : g.threadId });
    });
    await navigate(true);
    expect(host.querySelector('[data-mid="b199"]')).not.toBeNull();
    await navigate(false);
    expect(host.querySelector('[data-mid="a599"]')).not.toBeNull();

    await act(async () => release!());
    expect(host.querySelector('[data-mid="a599"]')).not.toBeNull();
    expect(host.querySelector('[data-mid="a150"]')).toBeNull();
    expect(button(host, "Jump to latest")).toBeUndefined();
  });

  it.each(["swiping away and back", "opening another task by notification"] as const)("discards a held search task switch after %s", async (navigation) => {
    const a = bot(lettered("a", 200), false);
    const b = { ...a, id: "b", threadId: "thread-b", name: "B", messages: lettered("b", 200) };
    const task = { ...a, threadId: "thread-a2", messages: lettered("t", 600).slice(-200), hasMore: true };
    const next = { ...a, threadId: "thread-a3", messages: lettered("n", 200) };
    a.tasks = [task, next].map(({ threadId }) => ({ threadId, title: threadId, createdAt: 1 }));
    let release: (() => void) | undefined;
    const fetch = vi.fn(async (url: string) => {
      if (url === "/api/bots?messages=200") return Response.json({ bots: [a, b], groups: [], computerControl: {} });
      if (url === `/api/bots/a/tasks/${task.threadId}`) {
        return new Promise<Response>((resolve) => { release = () => resolve(Response.json({ bot: task })); });
      }
      if (url === `/api/bots/a/tasks/${next.threadId}`) return Response.json({ bot: next });
      if (url === `/api/threads/${task.threadId}/messages?around=t150&limit=200`) {
        return Response.json({ messages: lettered("t", 251).slice(51), hasMore: true });
      }
      return new Promise<Response>(() => {});
    });
    vi.stubGlobal("fetch", fetch);
    const host = await mount("chat", true);
    await act(async () => store.dispatch({ type: "select", id: b.id }));
    let landing: ReturnType<typeof landOnSearchHit>;
    await act(async () => {
      landing = landOnSearchHit({
        botId: a.id, name: a.name, threadId: task.threadId, messageId: "t150", role: "user", kind: "text",
        at: 1, snippet: "t row 150;", matchStart: 0, matchLength: 1, onActivePath: true,
      }, store.state, store.dispatch);
    });
    expect(release).toBeDefined();
    expect(host.querySelector('[data-mid="a199"]')).not.toBeNull();
    if (navigation === "swiping away and back") {
      await act(async () => store.dispatch({ type: "select", id: b.id }));
      expect(host.querySelector('[data-mid="b199"]')).not.toBeNull();
      await act(async () => store.dispatch({ type: "select", id: a.id }));
    } else {
      await act(async () => openNotificationTarget(store.dispatch, { botId: a.id, threadId: next.threadId }, store.state, true));
    }
    const current = navigation === "swiping away and back" ? a : next;
    const latest = `[data-mid="${current.messages.at(-1)!.id}"]`;
    expect(host.querySelector(latest)).not.toBeNull();

    await act(async () => { release!(); await landing; });
    expect(host.querySelector(latest)).not.toBeNull();
    expect(store.state.bots.find((candidate) => candidate.id === a.id)?.threadId).toBe(current.threadId);
    expect(store.state.focusMessage).toBeNull();
    expect(fetch.mock.calls.some(([url]) => url.includes("around=t150"))).toBe(false);
  });

  it("shows an edit made in a jump window on its new branch with the ancestors", async () => {
    const link = (i: number): Message => ({ ...row(i), parentId: i ? `m${i - 1}` : null });
    const thread = Array.from({ length: 1000 }, (_, i) => link(i));
    pagedServer("thread-a", thread, { bots: [{ ...bot(thread.slice(-200), true), activeLeafId: "m999" }], groups: [] });
    const host = await mount("chat");
    await vi.waitFor(() => expect(host.textContent).toContain("row 999;"));
    await act(async () => store.dispatch({ type: "focusMessage", threadId: "thread-a", messageId: "m500" }));
    await vi.waitFor(() => expect(host.querySelector('[data-mid="m500"]')).not.toBeNull());
    await act(async () => (host.querySelector('[data-mid="m500"] [aria-label="Edit message"]') as HTMLElement).click());
    await act(async () => button(host, "Send")!.click());
    await arrive("thread-a", { id: "e1", at: 2, role: "user", kind: "text", text: "edited;", parentId: "m499" });
    await vi.waitFor(() => expect(host.querySelector('[data-mid="m499"]')).not.toBeNull());
    expect(host.querySelector('[data-mid="e1"]')).not.toBeNull();
    expect(host.querySelector('[data-mid="m500"]')).toBeNull();
  });

  it("keeps the words of an edit when its jump window is left and opened again", async () => {
    const thread = rows(0, 1000);
    pagedServer("thread-a", thread, { bots: [bot(thread.slice(-200), true)], groups: [] });
    const host = await mount("chat");
    await vi.waitFor(() => expect(host.textContent).toContain("row 999;"));
    const editor = () => host.querySelector<HTMLTextAreaElement>('[data-mid="m500"] textarea');
    const jump = async () => {
      await act(async () => store.dispatch({ type: "focusMessage", threadId: "thread-a", messageId: "m500" }));
      await vi.waitFor(() => expect(host.querySelector('[data-mid="m500"]')).not.toBeNull());
    };
    await jump();
    await act(async () => (host.querySelector('[data-mid="m500"] [aria-label="Edit message"]') as HTMLElement).click());
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor()!, "rewritten;");
      editor()!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button(host, "Jump to latest")!.click());
    expect(editor()).toBeNull();
    await jump();
    expect(editor()?.value).toBe("rewritten;");
    await act(async () => button(host, "Cancel")!.click());
    expect(editor()).toBeNull();
  });

  it("keeps a failed edit open with the new words and closes it once the edit is taken", async () => {
    const thread: Message[] = [{ ...row(0), parentId: null }, { id: "a0", at: 1, role: "bot", kind: "text", text: "answer;", parentId: "m0" }];
    const edits: string[] = [];
    let accept = false;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url);
      if (path === "/api/bots?messages=200") return Response.json({ bots: [{ ...bot(thread, false), activeLeafId: "a0" }], groups: [], computerControl: {} });
      if (path.endsWith("/messages/m0/edit")) {
        edits.push(JSON.parse(String(init!.body)).text);
        return accept ? Response.json({ ok: true }) : new Response("{}", { status: 500 });
      }
      return new Promise<Response>(() => {});
    }));
    const host = await mount("chat");
    await vi.waitFor(() => expect(host.textContent).toContain("answer;"));
    await act(async () => host.querySelector<HTMLElement>('[data-mid="m0"] [aria-label="Edit message"]')!.click());
    const editor = () => host.querySelector<HTMLTextAreaElement>('[data-mid="m0"] textarea');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor()!, "rewritten;");
      editor()!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button(host, "Send")!.click());
    await vi.waitFor(() => expect(edits).toEqual(["rewritten;"]));
    await act(async () => {});
    expect(editor()?.value).toBe("rewritten;");
    accept = true;
    await act(async () => button(host, "Send")!.click());
    await vi.waitFor(() => expect(editor()).toBeNull());
    expect(edits).toEqual(["rewritten;", "rewritten;"]);
  });

  it("follows the selected branch through a fork in a jump window", async () => {
    const link = (id: string, parentId: string | null, text: string): Message => ({ id, at: 1, role: "user", kind: "text", text, parentId });
    // a newer abandoned answer forks off m300; the selected branch runs on to the loaded tail
    const thread = [
      ...Array.from({ length: 305 }, (_, i) => link(`m${i}`, i ? `m${i - 1}` : null, `row ${i};`)),
      link("b", "m300", "abandoned;"),
      ...Array.from({ length: 294 }, (_, i) => link(`m${i + 305}`, `m${i + 304}`, `row ${i + 305};`)),
    ];
    pagedServer("thread-a", thread, { bots: [{ ...bot(thread.slice(-200), true), activeLeafId: "m598" }], groups: [] });
    const host = await mount("chat");
    await vi.waitFor(() => expect(host.textContent).toContain("row 598;"));
    await act(async () => store.dispatch({ type: "focusMessage", threadId: "thread-a", messageId: "m299" }));
    await vi.waitFor(() => expect(host.querySelector('[data-mid="m299"]')).not.toBeNull());
    expect(store.state.bots[0]!.messages).toHaveLength(200);
    expect(host.querySelector('[data-mid="m301"]')).not.toBeNull();
    expect(host.querySelector('[data-mid="b"]')).toBeNull();
  });

  it("jumps a room to an old message with one bounded request", async () => {
    const thread = rows(0, 5000);
    const calls = pagedServer("thread-g", thread, { bots: [], groups: [room(thread.slice(-200), true)] });
    const host = await mount("room");
    await vi.waitFor(() => expect(host.textContent).toContain("row 4999;"));
    await act(async () => store.dispatch({ type: "focusMessage", threadId: "thread-g", messageId: "m5" }));
    await vi.waitFor(() => expect(host.querySelector('[data-mid="m5"]')).not.toBeNull());
    expect(calls.filter((call) => call.startsWith("/api/threads/"))).toEqual(["/api/threads/thread-g/messages?around=m5&limit=200"]);
    expect(store.state.groups[0]!.messages).toHaveLength(200);
  });

  it("stops looking for a bot-only branch's prompt after a few pages", async () => {
    const thread = Array.from({ length: 2000 }, (_, i): Message => ({ id: `m${i}`, at: 1, role: "bot", kind: "text", text: `step ${i};`, parentId: i ? `m${i - 1}` : null }));
    const calls = pagedServer("thread-a", thread, { bots: [{ ...bot(thread.slice(-200), true), activeLeafId: "m1999" }], groups: [] });
    await mount("chat");
    await vi.waitFor(() => expect(store.state.bots[0]!.messages).toHaveLength(800));
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(calls.filter((call) => call.includes("before="))).toHaveLength(3);
    expect(store.state.bots[0]!.messages).toHaveLength(800);
  });

  const snapshot = (bots: Bot[]) =>
    act(async () => store.dispatch({ type: "hydrate", bots, groups: [], computerControl: {}, sidebarOrder: [] } as never));

  it("keeps the reader on the same row when a snapshot drops the scrollback they were in", async () => {
    const thread = rows(0, 600);
    pagedServer("thread-a", thread, { bots: [bot(thread.slice(-200), true)], groups: [] });
    const host = await mount("chat");
    await vi.waitFor(() => expect(host.textContent).toContain("row 599;"));
    const scroller = host.querySelector("[data-orbit-transcript]") as HTMLElement;
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => host.querySelectorAll("[data-mid]").length * 10 });
    scroller.scrollTop = 0;
    await act(async () => button(host, "Show earlier messages")!.click());
    await act(async () => button(host, "Show earlier messages")!.click());
    await vi.waitFor(() => expect(store.state.bots[0]!.messages).toHaveLength(400));
    expect(host.querySelector('[data-mid="m280"]')).not.toBeNull();
    scroller.scrollTop = 0;
    await snapshot([bot(thread.slice(-200), true)]);
    await vi.waitFor(() => expect(host.querySelector('[data-mid="m280"]')).not.toBeNull());
    expect(store.state.bots[0]!.messages).toHaveLength(200);
  });

  /** Rows of 10 px in a window of 100 px, so a row has a place on screen. */
  const layOut = (host: HTMLElement) => {
    const scroller = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
    const box = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: 100, width: 100, x: 0, y: top, toJSON: () => ({}) });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => host.querySelectorAll("[data-mid]").length * 10 });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 100 });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this === scroller) return box(0, 100);
      const at = [...host.querySelectorAll("[data-mid]")].findIndex((row) => row === this);
      return at < 0 ? box(0, 0) : box(at * 10 - scroller.scrollTop, 10);
    });
    return { scroller, place: (id: string) => host.querySelector(`[data-mid="${id}"]`)?.getBoundingClientRect().top };
  };

  it.each([["opened scrollback", 2], ["a plain tail", 0]])("holds the row being read, not the first one mounted, when a snapshot drops older rows: %s", async (_, pages) => {
    const thread = rows(0, 780);
    const calls = pagedServer("thread-a", thread, { bots: [bot(thread.slice(400, 600), true)], groups: [] });
    const host = await mount("chat");
    await vi.waitFor(() => expect(host.textContent).toContain("row 599;"));
    for (let i = 0; i < pages; i++) await act(async () => button(host, "Show earlier messages")!.click());
    if (pages) await vi.waitFor(() => expect(store.state.bots[0]!.messages).toHaveLength(400));
    const { scroller, place } = layOut(host);
    await act(async () => { scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true })); });
    await act(async () => {
      scroller.scrollTop += place("m585")! + 4;
      scroller.dispatchEvent(new Event("scroll"));
    });
    expect(place("m585")).toBe(-4);
    await snapshot([bot(thread.slice(-200), true)]);
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(host.querySelector('[data-mid="m580"]')).not.toBeNull();
    expect(place("m585")).toBe(-4);
    expect(calls.filter((call) => call.includes("around="))).toEqual([]);
  });

  it.each(["chat", "room"] as const)("holds the line in a %s when a reconnect replaces the page under the reader", async (view) => {
    const thread = rows(0, 900);
    const page = (end: number) => {
      const messages = thread.slice(end - 200, end);
      return view === "chat" ? { bots: [bot(messages, true)], groups: [] } : { bots: [], groups: [room(messages, true)] };
    };
    pagedServer(view === "chat" ? "thread-a" : "thread-g", thread, page(600));
    const host = await mount(view);
    const { scroller, place } = layOut(host);
    await act(async () => { scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true })); });
    await act(async () => {
      scroller.scrollTop += place("m585")! + 4;
      scroller.dispatchEvent(new Event("scroll"));
    });
    expect(place("m585")).toBe(-4);
    const reading = host.querySelector('[data-mid="m585"]')!;
    for (const end of [605, 780, 900]) {
      await act(async () => store.dispatch({ type: "hydrate", ...page(end), computerControl: {}, sidebarOrder: [] } as never));
      await act(async () => vi.advanceTimersByTimeAsync(50));
      expect(place("m585"), `through row ${end - 1}`).toBe(-4);
      expect(reading.isConnected, `keep measured row through ${end - 1}`).toBe(true);
    }
  });

  it("refetches an open jump window after a snapshot so its reactions stay", async () => {
    const thread = rows(0, 5000);
    const calls = pagedServer("thread-a", thread, { bots: [bot(thread.slice(-200), true)], groups: [] });
    const host = await mount("chat");
    await vi.waitFor(() => expect(host.textContent).toContain("row 4999;"));
    await act(async () => store.dispatch({ type: "focusMessage", threadId: "thread-a", messageId: "m2500" }));
    await vi.waitFor(() => expect(host.querySelector('[data-mid="m2500"]')).not.toBeNull());
    await act(async () => store.dispatch({ type: "toggleReaction", threadId: "thread-a", messageId: "m2499", emoji: "🎉", message: row(2499) }));
    expect(host.querySelector('[data-mid="m2499"] [data-emoji="🎉"]')).not.toBeNull();
    thread[2499] = { ...row(2499), reactions: [{ emoji: "🎉", by: "user" }] } as Message;
    await snapshot([bot(thread.slice(-200), true)]);
    await vi.waitFor(() => expect(host.querySelector('[data-mid="m2499"] [data-emoji="🎉"]')).not.toBeNull());
    expect(calls.filter((call) => call.includes("around=m2500"))).toHaveLength(2);
  });

  it("opens a bot at the newest message when a resume snapshot lands after a touch scroll", async () => {
    const threads: Record<string, Message[]> = { "thread-a": lettered("a", 1000), "thread-b": lettered("b", 1000) };
    const a = bot(threads["thread-a"]!.slice(600, 800), true);
    const b = { ...bot(threads["thread-b"]!.slice(600, 800), true), id: "b", threadId: "thread-b", name: "B" } as Bot;
    const calls = pagedServer("thread-b", threads["thread-b"]!, { bots: [a, b], groups: [] });
    const host = await mount("chat");
    await act(async () => store.dispatch({ type: "select", id: "a" }));
    await vi.waitFor(() => expect(host.textContent).toContain("a row 799;"));
    await act(async () => store.dispatch({ type: "select", id: "b" }));
    await vi.waitFor(() => expect(host.textContent).toContain("b row 799;"));
    const scroller = host.querySelector("[data-orbit-transcript]") as HTMLElement;
    await act(async () => {
      touch(scroller, "touchstart", 100);
      touch(scroller, "touchmove", 140);
    });
    await snapshot([{ ...a, messages: threads["thread-a"]!.slice(800) }, { ...b, messages: threads["thread-b"]!.slice(800) }]);
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(host.textContent).toContain("b row 999;");
    expect(button(host, "Show later messages")).toBeUndefined();
    expect(calls.filter((call) => call.includes("around="))).toEqual([]);
  });

  it("opens a task at the newest message when a snapshot lands after the switch", async () => {
    const threads: Record<string, Message[]> = { "thread-a": lettered("a", 1000), "thread-a2": lettered("t", 1000) };
    const a = bot(threads["thread-a"]!.slice(-200), true);
    const calls = pagedServer("thread-a2", threads["thread-a2"]!, { bots: [a], groups: [] });
    const host = await mount("chat");
    await vi.waitFor(() => expect(host.textContent).toContain("a row 999;"));
    const scroller = host.querySelector("[data-orbit-transcript]") as HTMLElement;
    await act(async () => scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -10, bubbles: true })));
    const task = { ...a, threadId: "thread-a2", messages: threads["thread-a2"]!.slice(600, 800) };
    await act(async () => store.dispatch({ type: "taskSwitched", bot: task }));
    await vi.waitFor(() => expect(host.textContent).toContain("t row 799;"));
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => host.querySelectorAll("[data-mid]").length * 10 });
    scroller.scrollTop = 0;
    await arrive("thread-a2", threads["thread-a2"]![800]!);
    await act(async () => vi.advanceTimersByTimeAsync(16));
    expect(scroller.scrollTop).toBe(scroller.scrollHeight);
    await snapshot([{ ...task, messages: threads["thread-a2"]!.slice(800) }]);
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(host.textContent).toContain("t row 999;");
    expect(button(host, "Show later messages")).toBeUndefined();
    expect(calls.filter((call) => call.includes("around="))).toEqual([]);
  });

  it("pins a replacement page before it can show the old scroll position", async () => {
    const thread = Array.from({ length: 40 }, (_, i) => chained(i));
    const old = thread.slice(0, 20);
    pagedServer("thread-a", old, { bots: [bot(old, false)], groups: [] });
    const host = await mount("chat");
    await vi.waitFor(() => expect(host.textContent).toContain("row 19;"));
    const scroller = host.querySelector("[data-orbit-transcript]") as HTMLElement;
    await act(async () => vi.advanceTimersByTimeAsync(50));
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => host.querySelectorAll("[data-mid]").length * 10 });
    await snapshot([bot(thread, false)]);
    expect(scroller.scrollTop).toBe(400);
  });

  it("pins a chat to the bottom once per frame however many rows land in it", async () => {
    const thread = Array.from({ length: 20 }, (_, i) => chained(i));
    pagedServer("thread-a", thread, { bots: [bot(thread, false)], groups: [] });
    const host = await mount("chat");
    await vi.waitFor(() => expect(host.textContent).toContain("row 19;"));
    const scroller = host.querySelector("[data-orbit-transcript]") as HTMLElement;
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => host.querySelectorAll("[data-mid]").length * 10 });
    await act(async () => vi.advanceTimersByTimeAsync(50));
    const scrollTo = vi.spyOn(scroller, "scrollTo");
    for (let i = 20; i < 25; i++) await arrive("thread-a", chained(i));
    await act(async () => vi.advanceTimersByTimeAsync(16));
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(scroller.scrollTop).toBe(250);
  });

  it("follows a room's new task to the bottom after the reader scrolled up in the old one", async () => {
    const g = room(lettered("g", 200), false);
    pagedServer("thread-g", [], { bots: [], groups: [g] });
    const host = await mount("room");
    await vi.waitFor(() => expect(host.textContent).toContain("g row 199;"));
    const scroller = host.querySelector("[data-orbit-transcript]") as HTMLElement;
    await act(async () => scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -10, bubbles: true })));
    await act(async () => store.dispatch({ type: "groupPatched", group: { ...g, threadId: "thread-g2", messages: lettered("t", 200) } }));
    await vi.waitFor(() => expect(host.textContent).toContain("t row 199;"));
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => host.querySelectorAll("[data-mid]").length * 10 });
    scroller.scrollTop = 0;
    await arrive("thread-g2", { id: "t200", at: 1, role: "user", kind: "text", text: "t row 200;" });
    expect(scroller.scrollTop).toBe(scroller.scrollHeight);
  });

  it("retries a failed edit-join page instead of stranding the branch", async () => {
    const link = (i: number): Message => ({ ...row(i), parentId: i ? `m${i - 1}` : null });
    const thread = Array.from({ length: 1000 }, (_, i) => link(i));
    pagedServer("thread-a", thread, { bots: [{ ...bot(thread.slice(-200), true), activeLeafId: "m999" }], groups: [] });
    const served = globalThis.fetch as (url: string) => Promise<Response>;
    let failed = false;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (String(url).includes("before=") && !failed) {
        failed = true;
        return new Response("{}", { status: 500 });
      }
      return served(url);
    }));
    const host = await mount("chat");
    await vi.waitFor(() => expect(host.textContent).toContain("row 999;"));
    await act(async () => store.dispatch({ type: "focusMessage", threadId: "thread-a", messageId: "m500" }));
    await vi.waitFor(() => expect(host.querySelector('[data-mid="m500"]')).not.toBeNull());
    await act(async () => (host.querySelector('[data-mid="m500"] [aria-label="Edit message"]') as HTMLElement).click());
    await act(async () => button(host, "Send")!.click());
    await arrive("thread-a", { id: "e1", at: 2, role: "user", kind: "text", text: "edited;", parentId: "m499" });
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    await vi.waitFor(() => expect(host.querySelector('[data-mid="m499"]')).not.toBeNull(), { timeout: 4000 });
    expect(failed).toBe(true);
  });

  it("resumes the edit join when the reader returns from another bot", async () => {
    const link = (p: string, i: number): Message => ({ id: `${p}${i}`, at: 1, role: "user", kind: "text", text: `${p} row ${i};`, parentId: i ? `${p}${i - 1}` : null });
    const threads: Record<string, Message[]> = {
      "thread-a": Array.from({ length: 1000 }, (_, i) => link("a", i)),
      "thread-b": Array.from({ length: 300 }, (_, i) => ({ ...link("b", i), parentId: undefined })),
    };
    const a = { ...bot(threads["thread-a"]!.slice(-200), true), activeLeafId: "a999" };
    const b = { ...bot(threads["thread-b"]!.slice(-200), true), id: "b", threadId: "thread-b", name: "B" } as Bot;
    let releasePage = () => {};
    let held = false;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const path = String(url);
      if (path === "/api/bots?messages=200") return Response.json({ bots: [a, b], groups: [], computerControl: {} });
      const page = path.match(/^\/api\/threads\/([\w-]+)\/messages\?limit=(\d+)&before=(\w+)(?:&from=\w+)?$/);
      if (page) {
        const all = threads[page[1]!]!;
        const stop = all.findIndex((message) => message.id === page[3]);
        const start = Math.max(0, stop - Number(page[2]));
        const body = () => Response.json({ messages: all.slice(start, stop), hasMore: start > 0 });
        if (!held) {
          held = true;
          return new Promise<Response>((resolve) => (releasePage = () => resolve(body())));
        }
        return body();
      }
      const around = path.match(/^\/api\/threads\/([\w-]+)\/messages\?around=(\w+)&limit=200$/);
      if (around) {
        const all = threads[around[1]!]!;
        const index = all.findIndex((message) => message.id === around[2]);
        return Response.json({ messages: all.slice(Math.max(0, index - 99), index + 101), hasMore: index > 99 });
      }
      if (path.endsWith("/edit")) return Response.json({ ok: true });
      return new Promise<Response>(() => {});
    }));
    const host = await mount("chat");
    await act(async () => store.dispatch({ type: "select", id: "a" }));
    await vi.waitFor(() => expect(host.textContent).toContain("a row 999;"));
    await act(async () => store.dispatch({ type: "focusMessage", threadId: "thread-a", messageId: "a500" }));
    await vi.waitFor(() => expect(host.querySelector('[data-mid="a500"]')).not.toBeNull());
    await act(async () => (host.querySelector('[data-mid="a500"] [aria-label="Edit message"]') as HTMLElement).click());
    await act(async () => button(host, "Send")!.click());
    await arrive("thread-a", { id: "e1", at: 2, role: "user", kind: "text", text: "edited;", parentId: "a499" });
    await vi.waitFor(() => expect(held).toBe(true));
    await act(async () => store.dispatch({ type: "select", id: "b" }));
    await vi.waitFor(() => expect(host.textContent).toContain("b row 299;"));
    await act(async () => releasePage());
    await vi.waitFor(() => expect(store.state.bots.find((candidate) => candidate.id === "a")!.messages.length).toBeGreaterThanOrEqual(400));
    await act(async () => store.dispatch({ type: "select", id: "a" }));
    await vi.waitFor(() => expect(store.state.bots.find((candidate) => candidate.id === "a")!.messages.some((message) => message.id === "a499")).toBe(true));
  });

  it("stops leaf paging once a search hit opens a jump window", async () => {
    const link = (i: number): Message => ({ ...row(i), parentId: i ? `m${i - 1}` : null });
    const thread = Array.from({ length: 3000 }, (_, i) => link(i));
    const calls = pagedServer("thread-a", thread, { bots: [bot(thread.slice(-200), true)], groups: [] });
    const host = await mount("chat");
    await vi.waitFor(() => expect(host.textContent).toContain("row 2999;"));
    await act(async () => {
      store.dispatch({ type: "threadActive", threadId: "thread-a", activeLeafId: "m100" });
      store.dispatch({ type: "focusMessage", threadId: "thread-a", messageId: "m110" });
    });
    await vi.waitFor(() => expect(host.querySelector('[data-mid="m110"]')).not.toBeNull());
    await act(async () => vi.advanceTimersByTimeAsync(100));
    expect(calls.filter((call) => call.includes("before=")).length).toBeLessThanOrEqual(1);
  });
});

describe("open window and jump pill", () => {
  const tool = (id: string, parentId: string | null): Message => ({ id, parentId, at: 1, role: "bot", kind: "activity", tool: { name: "Read", ok: true } });
  const say = (id: string, parentId: string | null, role: "user" | "bot", text: string): Message => ({ id, parentId, at: 1, role, kind: "text", text });
  /** One branch of hidden tool rows with text at the given indexes. */
  const toolThread = (length: number, texts: Record<number, readonly [role: "user" | "bot", text: string]>) =>
    Array.from({ length }, (_, i) => {
      const parentId = i ? `m${i - 1}` : null;
      const text = texts[i];
      return text ? say(`m${i}`, parentId, text[0], text[1]) : tool(`m${i}`, parentId);
    });
  const resize = () => act(async () => resizeCallbacks.forEach((callback) => callback()));
  const pill = (host: HTMLElement) => button(host, "Jump to latest");

  it.each(["chat", "room"] as const)("re-tails a %s when a skin hides every mounted tool row", async (view) => {
    applySkin("terminal");
    const thread = toolThread(350, { 0: ["user", "keep this prompt;"], 99: ["bot", "keep this reply;"] }).map((message, i) => ({ ...message, at: i * 86_400_000 }));
    pagedServer(view === "chat" ? "thread-a" : "thread-g", thread,
      view === "chat" ? { bots: [bot(thread, false)], groups: [] } : { bots: [], groups: [room(thread, false)] });
    const host = await mount(view);
    await vi.waitFor(() => expect(host.querySelector(".term-search")).not.toBeNull());
    expect(host.querySelector('[data-mid="m99"]')).toBeNull();
    await act(async () => button(host, "Show earlier messages")!.click());
    expect(host.querySelector('[data-mid="m99"]')).toBeNull();
    await act(async () => applySkin("precision"));
    expect(host.textContent).toContain("keep this prompt;");
    expect(host.textContent).toContain("keep this reply;");
    await act(async () => applySkin("terminal"));
    expect(host.querySelector(".term-search")).not.toBeNull();
    expect(host.querySelector('[data-mid="m99"]')).toBeNull();
  });

  it.each(["chat", "room"] as const)("keeps a %s usable when switching skins inside a detached history window", async (view) => {
    applySkin("terminal");
    const thread = toolThread(1000, { 30: ["user", "history prompt;"], 999: ["user", "latest prompt;"] });
    const snapshot = view === "chat" ? { bots: [bot(thread.slice(-200), true)], groups: [] } : { bots: [], groups: [room(thread.slice(-200), true)] };
    const threadId = view === "chat" ? "thread-a" : "thread-g";
    pagedServer(threadId, thread, snapshot);
    const host = await mount(view);
    await vi.waitFor(() => expect(host.textContent).toContain("latest prompt;"));
    await act(async () => store.dispatch({ type: "focusMessage", threadId, messageId: "m30" }));
    await vi.waitFor(() => expect(host.textContent).toContain("history prompt;"));
    await act(async () => applySkin("precision"));
    expect(host.textContent).toContain("history prompt;");
    expect(pill(host)).toBeDefined();
    await act(async () => pill(host)!.click());
    expect(host.textContent).toContain("latest prompt;");
  });

  it.each(["chat", "room"] as const)("shows Terminal work in a %s without revealing hidden screens or changing messages", async (view) => {
    applySkin("terminal");
    const thread: Message[] = [
      say("prompt", null, "user", "fixture prompt;"),
      tool("read", "prompt"),
      { id: "hidden-screen", parentId: "read", at: 1, role: "bot", kind: "screen", hasImage: true },
      { id: "shown-screen", parentId: "hidden-screen", at: 1, role: "bot", kind: "screen", hasImage: true, shown: true },
      say("reply", "shown-screen", "bot", "fixture reply;"),
    ];
    pagedServer(view === "chat" ? "thread-a" : "thread-g", thread,
      view === "chat" ? { bots: [bot(thread, false)], groups: [] } : { bots: [], groups: [room(thread, false)] });
    const host = await mount(view);
    await vi.waitFor(() => expect(host.querySelector(".term-search")).not.toBeNull());
    expect(host.querySelector('[data-mid="hidden-screen"]')).toBeNull();
    expect(host.querySelector('[data-mid="shown-screen"]')).not.toBeNull();
    await act(async () => applySkin("precision"));
    expect(host.querySelector('[data-mid="hidden-screen"]')).toBeNull();
    const messages = view === "chat" ? store.state.bots[0]!.messages : store.state.groups[0]!.messages;
    expect(messages).toEqual(thread);
  });

  /** Older texts, then m290, then hidden tool rows with six replies, then m399 quoting `quoted`. */
  const replyThread = (quoted: string) => {
    const texts: Record<number, readonly ["user" | "bot", string]> = {};
    for (let i = 0; i < 280; i += 2) texts[i] = ["user", `older ${i};`];
    for (const i of [290, 300, 320, 340, 360, 380, 390, 399]) texts[i] = [i % 20 ? "bot" : "user", `text ${i};`];
    const thread = toolThread(400, texts);
    thread[399] = { ...thread[399]!, replyToId: quoted };
    return thread;
  };
  const serveReplyThread = (view: "chat" | "room", thread: Message[]) =>
    pagedServer(view === "chat" ? "thread-a" : "thread-g", thread,
      view === "chat" ? { bots: [bot(thread, false)], groups: [] } : { bots: [], groups: [room(thread, false)] });
  const flashed = (host: HTMLElement, id: string) => host.querySelector(`[data-mid="${id}"]`)?.lastElementChild?.classList.contains("ring-2");

  it("frames the bubble from outside on a search jump, its row unclipped until the frame clears", async () => {
    const thread = [say("m0", null, "user", "ask;"), say("b1", "m0", "bot", "bot reply;")];
    serveReplyThread("chat", thread);
    const host = await mount("chat");
    await vi.waitFor(() => expect(host.textContent).toContain("bot reply;"));
    const bubble = (id: string) => host.querySelector(`[data-mid="${id}"] [data-orbit-message-content]`)!;
    const row = (id: string) => bubble(id).closest("[data-settled] > *");
    const original = bubble("b1").className;
    for (const message of thread) {
      await act(async () => {
        await landOnSearchHit({
          botId: "a", name: "A", threadId: "thread-a", messageId: message.id, role: message.role, kind: "text",
          at: 1, snippet: message.text!, matchStart: 0, matchLength: 3, onActivePath: true,
        }, store.state, store.dispatch);
      });
      expect(flashed(host, message.id)).toBe(false);
      expect([...bubble(message.id).classList]).toEqual(expect.arrayContaining(["outline-2!", "outline-offset-2!", "outline-accent/70!"]));
      if (message.id === "m0") expect([...row("m0")!.classList]).toContain("[content-visibility:visible]!");
    }
    await act(async () => store.dispatch({ type: "focusMessage", threadId: "thread-a", messageId: "m0" }));
    expect(bubble("b1").className).toBe(original);
    expect([...row("m0")!.classList]).not.toContain("[content-visibility:visible]!");
  });

  it.each(["chat", "room"] as const)("keeps the newest %s rows when a reply jumps to a mounted message", async (view) => {
    serveReplyThread(view, replyThread("m290"));
    const host = await mount(view);
    await vi.waitFor(() => expect(host.textContent).toContain("text 399;"));
    expect(host.querySelector('[data-mid="m290"]')).not.toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-mid="m399"] button[title="Jump to original message"]')!.click());
    await vi.waitFor(() => expect(flashed(host, "m290")).toBe(true));
    expect(host.querySelector('[data-mid="m399"]')).not.toBeNull();
    expect(button(host, "Show later messages")).toBeUndefined();
  });

  it.each([["chat"], ["room"]] as const)("gives a flashed %s bot row room around its text, a user row none", async (view) => {
    const thread = [say("m0", null, "user", "ask;"), say("b1", "m0", "bot", "bot reply;"), say("m2", "b1", "user", "thanks;")];
    serveReplyThread(view, thread);
    const host = await mount(view);
    await vi.waitFor(() => expect(host.textContent).toContain("bot reply;"));
    const threadId = view === "chat" ? "thread-a" : "thread-g";
    const flashClasses = async (id: string) => {
      await act(async () => store.dispatch({ type: "focusMessage", threadId, messageId: id }));
      await vi.waitFor(() => expect(flashed(host, id)).toBe(true));
      return [...host.querySelector(`[data-mid="${id}"]`)!.lastElementChild!.classList];
    };
    expect(await flashClasses("b1")).toEqual(expect.arrayContaining(["box-content", "px-3", "-mx-3"]));
    expect(await flashClasses("m2")).not.toContain("px-3");
  });

  it.each(["chat", "room"] as const)("lands a tap on the %s question card on the bot's text after the window slid back to old history, flashing it", async (view) => {
    const tool = (i: number): Message => ({ id: `m${i}`, at: 1, role: "bot", kind: "activity", tool: { name: "Read", ok: true } });
    const thread: Message[] = [
      ...rows(0, 596),
      { id: "m596", at: 1, role: "bot", kind: "text", text: "REASON_FOR_ASKING;" },
      tool(597),
      tool(598),
      { id: "m599", at: 1, role: "bot", kind: "options", card: { title: "Question", subtitle: "Ship it?", options: ["Yes", "No"], askUser: true, replyId: "m596" } },
    ];
    const threadId = view === "chat" ? "thread-a" : "thread-g";
    const loaded = thread.slice(-200);
    pagedServer(threadId, thread, { bots: view === "chat" ? [bot(loaded, true)] : [], groups: view === "room" ? [room(loaded, true)] : [] });
    const host = await mount(view);
    await vi.waitFor(() => expect(host.querySelector("[data-question-body]")).not.toBeNull());
    await act(async () => store.dispatch({ type: "focusMessage", threadId, messageId: "m5" }));
    await vi.waitFor(() => expect(host.querySelector('[data-mid="m5"]')).not.toBeNull());
    expect(host.querySelector('[data-mid="m596"]')).toBeNull();
    await act(async () => host.querySelector<HTMLElement>("[data-question-body]")!.click());
    await vi.waitFor(() => expect(flashed(host, "m596")).toBe(true));
    expect(host.querySelector('[data-mid="m596"]')!.textContent).toContain("REASON_FOR_ASKING;");
    await act(async () => { await vi.advanceTimersByTimeAsync(1900); });
    expect(flashed(host, "m596")).toBe(false);
  });

  it.each(["chat", "room"] as const)("pages in the %s question's text from before the loaded tail, then flashes it", async (view) => {
    const thread: Message[] = [
      ...rows(0, 300),
      { id: "m300", at: 1, role: "bot", kind: "text", text: "OLD_REASON_FOR_ASKING;" },
      ...Array.from({ length: 298 }, (_, i): Message => ({ id: `m${301 + i}`, at: 1, role: "bot", kind: "activity", tool: { name: "Read", ok: true } })),
      { id: "m599", at: 1, role: "bot", kind: "options", card: { title: "Question", subtitle: "Ship it?", options: ["Yes", "No"], askUser: true, staysOpen: true, replyId: "m300" } },
    ];
    const threadId = view === "chat" ? "thread-a" : "thread-g";
    const loaded = thread.slice(-200);
    pagedServer(threadId, thread, { bots: view === "chat" ? [bot(loaded, true)] : [], groups: view === "room" ? [room(loaded, true)] : [] });
    const host = await mount(view);
    await vi.waitFor(() => expect(host.querySelector("[data-question-body]")).not.toBeNull());
    await act(async () => host.querySelector<HTMLElement>("[data-question-body]")!.click());
    await vi.waitFor(() => expect(flashed(host, "m300")).toBe(true));
    expect(host.querySelector('[data-mid="m300"]')!.textContent).toContain("OLD_REASON_FOR_ASKING;");
  });

  it.each(["chat", "room"] as const)("lands a tap on the %s question asked by a woken turn with no text on the question, never on an earlier reply", async (view) => {
    const ada = view === "room" ? { from: { botId: "ada", name: "Ada", color: "blue" as const } } : {};
    const between: Message = view === "room"
      ? { id: "wake", at: 1, role: "bot", kind: "text", text: "MAX_BRINGS_ADA_BACK;", from: { botId: "max", name: "Max", color: "blue" } }
      : { id: "wake", at: 1, role: "bot", kind: "note", text: "[pane aaaaaaaa] DONE JOB" };
    const thread: Message[] = [
      ...rows(0, 500),
      { id: "prev", at: 1, role: "bot", kind: "text", text: "EARLIER_TURN_REPLY;", ...ada },
      between,
      ...Array.from({ length: 90 }, (_, i): Message => ({ id: `t${i}`, at: 1, role: "bot", kind: "activity", tool: { name: "Read", ok: true }, ...ada })),
      { id: "ask", at: 1, role: "bot", kind: "options", card: { title: "Question", subtitle: "Revert the deploy?", options: ["Yes", "No"], askUser: true, staysOpen: true }, ...ada },
    ];
    const threadId = view === "chat" ? "thread-a" : "thread-g";
    const loaded = thread.slice(-200);
    pagedServer(threadId, thread, { bots: view === "chat" ? [bot(loaded, true)] : [], groups: view === "room" ? [room(loaded, true)] : [] });
    const host = await mount(view);
    await vi.waitFor(() => expect(host.querySelector("[data-question-body]")).not.toBeNull());
    expect(host.querySelector("[data-ask-user-record]")).toBeNull();
    await act(async () => host.querySelector<HTMLElement>("[data-question-body]")!.click());
    await vi.waitFor(() => expect(flashed(host, "ask")).toBe(true));
    expect(host.querySelector('[data-mid="ask"] [data-ask-user-record="waiting"]')!.textContent).toContain("Revert the deploy?");
    expect(flashed(host, "prev")).toBe(false);
  });

  it.each(["chat", "room"] as const)("lands a tap on the %s question card that came with no text on the question", async (view) => {
    const thread = toolThread(400, { 0: ["user", "start;"] });
    thread[399] = { ...thread[399]!, role: "bot", kind: "options", text: undefined,
      card: { title: "Question", subtitle: "Ship it?", options: ["Yes", "No"], askUser: true } };
    serveReplyThread(view, thread);
    const host = await mount(view);
    await vi.waitFor(() => expect(host.querySelector("[data-question-body]")).not.toBeNull());
    await act(async () => host.querySelector<HTMLElement>("[data-question-body]")!.click());
    await vi.waitFor(() => expect(flashed(host, thread[399]!.id)).toBe(true));
    expect(host.querySelector(`[data-mid="${thread[399]!.id}"]`)!.textContent).toContain("Ship it?");
  });

  it.each([
    ["chat", "m290"],
    ["room", "m290"],
    ["chat", "m20"],
    ["room", "m20"],
  ] as const)("scrolls a %s to %s only after the window holding it commits", async (view, target) => {
    serveReplyThread(view, replyThread(target));
    const host = await mount(view);
    await vi.waitFor(() => expect(host.textContent).toContain("text 399;"));
    const scroller = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
    const mounted = () => Array.from(scroller.querySelectorAll("[data-mid]"), (row) => row.getAttribute("data-mid")).join(",");
    const atScroll: string[] = [];
    let top = 0;
    Object.defineProperty(scroller, "scrollTop", { configurable: true, get: () => top, set: (value: number) => {
      top = value;
      atScroll.push(mounted());
    } });
    await act(async () => store.dispatch({ type: "focusMessage", threadId: view === "chat" ? "thread-a" : "thread-g", messageId: target }));
    await vi.waitFor(() => expect(flashed(host, target)).toBe(true));
    expect(atScroll.length).toBeGreaterThan(0);
    expect(atScroll.every((rows) => rows === mounted())).toBe(true);
    expect(host.querySelector('[data-mid="m399"]')).not.toBeNull();
  });

  it.each(["chat", "room"] as const)("lands a far %s jump before the browser can scroll the window it mounts", async (view) => {
    const thread = Array.from({ length: 1000 }, (_, i) => say(`m${i}`, i ? `m${i - 1}` : null, "user", `row ${i};`));
    const threadId = view === "chat" ? "thread-a" : "thread-g";
    pagedServer(threadId, thread, view === "chat" ? { bots: [bot(thread.slice(-200), true)], groups: [] } : { bots: [], groups: [room(thread.slice(-200), true)] });
    const host = await mount(view);
    await vi.waitFor(() => expect(host.textContent).toContain("row 999;"));
    const scroller = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
    const target = () => scroller.querySelector('[data-mid="m30"]');
    let landed = false;
    Object.defineProperty(scroller, "scrollTop", { configurable: true, get: () => 0, set: () => (landed ||= Boolean(target())) });
    const atMount = deferred<boolean>();
    const observer = new MutationObserver(() => {
      if (target()) atMount.resolve(landed);
    });
    observer.observe(scroller, { childList: true, subtree: true });
    // outside act, React commits and runs passive effects in separate tasks, as in a browser
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
    try {
      store.dispatch({ type: "focusMessage", threadId, messageId: "m30" });
      expect(await atMount.promise).toBe(true);
      expect(flashed(host, "m30")).toBe(true);
    } finally {
      observer.disconnect();
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    }
  });

  it("shows the active task's pinned folder in the Terminal footer", async () => {
    applySkin("terminal");
    const thread = rows(0, 2);
    const current = { ...bot(thread, false), cwd: "/new-default", tasks: [{ threadId: "thread-a", title: "", createdAt: 1, cwd: "/pinned-task" }] };
    pagedServer("thread-a", thread, { bots: [current], groups: [] });
    const host = await mount("chat");
    await vi.waitFor(() => expect(host.querySelector("[data-term-status]")).not.toBeNull());
    expect(host.querySelector("[data-term-status]")?.textContent).toContain("/pinned-task");
    expect(host.querySelector("[data-term-status]")?.textContent).not.toContain("/new-default");
  });

  it.each(["chat", "room"] as const)("keeps the working timer on every skin when a %s reply docks", async (view) => {
    applySkin("terminal");
    const threadId = view === "chat" ? "thread-a" : "thread-g";
    const thread = [{ ...say("prompt", null, "user", "fixture prompt;"), at: Date.now() - 125_000 }];
    live.current = { streaming: { [threadId]: "typing;" }, reasoning: {}, signal: {}, gen: {}, turn: { [threadId]: "0:prompt" } };
    try {
      const member = { ...bot([], false), busy: true };
      pagedServer(threadId, thread, view === "chat"
        ? { bots: [{ ...member, messages: thread }], groups: [] }
        : { bots: [member], groups: [{ ...room(thread, false), memberIds: [member.id], busyBotId: member.id }] });
      const host = await mount(view);
      await vi.waitFor(() => expect(host.querySelector("[data-turn-mascot].turn-mascot-docked")).not.toBeNull());
      expect(host.querySelector("[data-turn-mascot].turn-mascot-docked")?.textContent).toMatch(/\(2m \d+s\)/);
      await act(async () => applySkin("precision"));
      expect(host.querySelector("[data-turn-mascot].turn-mascot-docked")?.textContent).toMatch(/\(2m \d+s\)/);
    } finally {
      live.current = { streaming: {}, reasoning: {}, signal: {}, gen: {}, turn: {} };
    }
  });

  it("does not copy a room transcript to time its Terminal working line", async () => {
    applySkin("terminal");
    const thread = [say("prompt", null, "user", "fixture prompt;"), say("reply", "prompt", "bot", "fixture reply;")];
    const reversed = new WeakSet<Message[]>();
    let copiedSearches = 0;
    const reverse = Array.prototype.reverse;
    const find = Array.prototype.find;
    vi.spyOn(Array.prototype, "reverse").mockImplementation(function (this: Message[]) {
      if (this.length === thread.length && this.every((message, i) => message?.id === thread[i]!.id)) reversed.add(this);
      return reverse.call(this);
    });
    vi.spyOn(Array.prototype, "find").mockImplementation(function (this: Message[], predicate, thisArg) {
      const result = find.call(this, predicate, thisArg);
      if (reversed.has(this) && result?.role === "user") copiedSearches++;
      return result;
    });
    const member = bot([], false);
    pagedServer("thread-g", thread, { bots: [member], groups: [{ ...room(thread, false), memberIds: [member.id], busyBotId: member.id }] });
    const host = await mount("room");
    await vi.waitFor(() => expect(host.textContent).toContain("fixture reply;"));
    expect(copiedSearches).toBe(0);
  });

  /** Lays out every transcript at `rowPx` per text row in a `viewportPx` tall view. */
  function stubTranscriptLayout(viewportPx: number, rowPx: number) {
    const proto = HTMLElement.prototype;
    const saved = (["clientHeight", "scrollHeight"] as const).map((key) => [key, Object.getOwnPropertyDescriptor(proto, key)] as const);
    const transcript = (el: HTMLElement) => el.hasAttribute("data-orbit-transcript");
    Object.defineProperty(proto, "clientHeight", { configurable: true, get(this: HTMLElement) { return transcript(this) ? viewportPx : 0; } });
    Object.defineProperty(proto, "scrollHeight", {
      configurable: true,
      get(this: HTMLElement) { return transcript(this) ? this.querySelectorAll("[data-orbit-message]").length * rowPx : 0; },
    });
    return () => {
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(proto, key, descriptor);
        else Reflect.deleteProperty(proto, key);
      }
    };
  }

  function layout(scroller: HTMLElement, size: { client: number; scroll: number }) {
    Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => size.client });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => size.scroll });
  }

  it("opens a tool-heavy chat with the replies its prompt paging loaded", async () => {
    const thread = toolThread(350, { 0: ["user", "watch CI;"], 140: ["bot", "the workers run locally;"], 330: ["bot", "launched 343;"] });
    pagedServer("thread-a", thread, { bots: [{ ...bot(thread.slice(-200), true), activeLeafId: "m349" }], groups: [] });
    const host = await mount("chat");
    await vi.waitFor(() => expect(store.state.bots[0]!.messages).toHaveLength(350));
    expect(host.textContent).toContain("the workers run locally;");
    expect(host.textContent).toContain("watch CI;");
    expect(button(host, "more)")).toBeUndefined();
  });

  it.each(["chat", "room"] as const)("pages older rows into a %s too short to fill the view", async (view) => {
    const notes = Array.from({ length: 18 }, (_, k) => [20 + 45 * k, ["bot", `note ${20 + 45 * k};`]] as const);
    const thread = toolThread(1000, Object.fromEntries([[780, ["user", "start;"]] as const, [820, ["user", "keep going;"]] as const, ...notes]));
    const restore = stubTranscriptLayout(400, 100);
    try {
      const snapshot = view === "chat"
        ? { bots: [{ ...bot(thread.slice(-200), true), activeLeafId: "m999" }], groups: [] }
        : { bots: [], groups: [room(thread.slice(-200), true)] };
      const calls = pagedServer(view === "chat" ? "thread-a" : "thread-g", thread, snapshot);
      const host = await mount(view);
      await vi.waitFor(() => expect(host.textContent).toContain("note 785;"));
      await act(async () => vi.advanceTimersByTimeAsync(50));
      expect(calls.filter((call) => call.includes("before="))).toHaveLength(1);
      expect(host.textContent).toContain("note 605;");
    } finally {
      restore();
    }
  });

  it.each(["chat", "room"] as const)("shows Jump to latest in a %s only while the newest row is below the view", async (view) => {
    const thread = lettered("x", 150);
    pagedServer("thread-x", [], view === "chat" ? { bots: [bot(thread, false)], groups: [] } : { bots: [], groups: [room(thread, false)] });
    const host = await mount(view);
    await vi.waitFor(() => expect(host.textContent).toContain("x row 149;"));
    const scroller = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
    const size = { client: 400, scroll: 1000 };
    layout(scroller, size);
    scroller.scrollTop = 600;
    await act(async () => scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -10, bubbles: true })));
    scroller.scrollTop = 300;
    await act(async () => scroller.dispatchEvent(new Event("scroll")));
    expect(pill(host)).toBeDefined();
    expect(pill(host)!.className).toContain("whitespace-nowrap");

    // the keyboard closes: the view grows over the newest row with no scroll event
    size.client = 700;
    await resize();
    expect(pill(host)).toBeUndefined();

    size.scroll = 1100;
    await arrive(view === "chat" ? "thread-a" : "thread-g", { id: "x150", at: 1, role: "user", kind: "text", text: "x row 150;" });
    await resize();
    expect(scroller.scrollTop).toBe(300);
    expect(pill(host)).toBeDefined();
  });

  it.each(["chat", "room"] as const)("keeps following after an upward swipe on a %s too short to scroll", async (view) => {
    const thread = lettered("x", 3);
    pagedServer("thread-x", [], view === "chat" ? { bots: [bot(thread, false)], groups: [] } : { bots: [], groups: [room(thread, false)] });
    const host = await mount(view);
    await vi.waitFor(() => expect(host.textContent).toContain("x row 2;"));
    const scroller = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
    const size = { client: 400, scroll: 300 };
    layout(scroller, size);
    scroller.scrollTop = 0;
    await act(async () => {
      touch(scroller, "touchstart", 100);
      touch(scroller, "touchmove", 160);
      touch(scroller, "touchend", 160);
    });
    await act(async () => scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -10, bubbles: true })));
    expect(pill(host)).toBeUndefined();

    size.scroll = 1000;
    await arrive(view === "chat" ? "thread-a" : "thread-g", { id: "x3", at: 1, role: "user", kind: "text", text: "x row 3;" });
    await act(async () => vi.advanceTimersByTimeAsync(16));
    expect(scroller.scrollTop).toBe(1000);
  });

  it.each(["chat", "room"] as const)("keeps following a %s after a sideways swipe that springs back", async (view) => {
    const thread = lettered("x", 30);
    pagedServer("thread-x", [], view === "chat" ? { bots: [bot(thread, false)], groups: [] } : { bots: [], groups: [room(thread, false)] });
    const host = await mount(view);
    await vi.waitFor(() => expect(host.textContent).toContain("x row 29;"));
    const scroller = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
    const size = { client: 400, scroll: 1000 };
    layout(scroller, size);
    scroller.scrollTop = 600;
    await act(async () => {
      touch(scroller, "touchstart", 100);
      touch(scroller, "touchmove", 106);
      touch(scroller, "touchend", 106);
    });
    expect(pill(host)).toBeUndefined();

    size.scroll = 1400;
    await arrive(view === "chat" ? "thread-a" : "thread-g", { id: "x30", at: 1, role: "user", kind: "text", text: "x row 30;" });
    await act(async () => vi.advanceTimersByTimeAsync(16));
    expect(scroller.scrollTop).toBe(1400);
  });

  it.each(["chat", "room"] as const)("keeps following a %s when the reply grows during a downward touch", async (view) => {
    const thread = lettered("x", 30);
    pagedServer("thread-x", [], view === "chat" ? { bots: [bot(thread, false)], groups: [] } : { bots: [], groups: [room(thread, false)] });
    const host = await mount(view);
    await vi.waitFor(() => expect(host.textContent).toContain("x row 29;"));
    const scroller = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
    const size = { client: 400, scroll: 1000 };
    layout(scroller, size);
    scroller.scrollTop = 600;
    await act(async () => {
      touch(scroller, "touchstart", 100);
      touch(scroller, "touchmove", 106);
    });
    size.scroll = 1400;
    await act(async () => scroller.dispatchEvent(new Event("scroll")));
    await act(async () => touch(scroller, "touchend", 106));
    expect(pill(host)).toBeUndefined();

    size.scroll = 1800;
    await arrive(threadOf(view), { id: "x30", at: 1, role: "user", kind: "text", text: "x row 30;" });
    await act(async () => vi.advanceTimersByTimeAsync(16));
    expect(scroller.scrollTop).toBe(1800);
  });

  it.each(["chat", "room"] as const)("moves a streaming %s only with the finger until it lifts, then follows again", async (view) => {
    const thread = lettered("x", 30);
    pagedServer("thread-x", [], snapshotOf(view, thread, false));
    const host = await mount(view);
    await vi.waitFor(() => expect(host.textContent).toContain("x row 29;"));
    const scroller = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
    const size = { client: 400, scroll: 1000 };
    layout(scroller, size);
    scroller.scrollTop = 600;
    // a slow drag toward older rows, still short of the distance that breaks follow
    await act(async () => {
      touch(scroller, "touchstart", 100);
      touch(scroller, "touchmove", 106);
    });
    scroller.scrollTop = 594;
    await act(async () => scroller.dispatchEvent(new Event("scroll")));
    size.scroll = 1400;
    await resize();
    await arrive(threadOf(view), { id: "x30", at: 1, role: "user", kind: "text", text: "x row 30;" });
    await act(async () => vi.advanceTimersByTimeAsync(16));
    expect(scroller.scrollTop).toBe(594);
    await act(async () => touch(scroller, "touchend", 106));
    expect(scroller.scrollTop).toBe(1400);

    // a sideways swipe from a row that streams away under the finger
    const finger = scroller.appendChild(document.createElement("div"));
    await act(async () => touch(finger, "touchstart", 100));
    finger.remove();
    size.scroll = 1800;
    await resize();
    expect(scroller.scrollTop).toBe(1400);
    await act(async () => touch(finger, "touchend", 100));
    expect(scroller.scrollTop).toBe(1800);
  });

  const threadOf = (view: "chat" | "room") => (view === "chat" ? "thread-a" : "thread-g");
  const snapshotOf = (view: "chat" | "room", messages: Message[], hasMore: boolean) =>
    view === "chat" ? { bots: [bot(messages, hasMore)], groups: [] } : { bots: [], groups: [room(messages, hasMore)] };

  it.each(["chat", "room"] as const)("measures the %s composer only while Jump to latest needs its height", async (view) => {
    const box = HTMLElement.prototype.getBoundingClientRect;
    let height = 72;
    let reads = 0;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (!this.matches("[data-orbit-transcript] ~ div") || !this.querySelector("[data-orbit-composer]")) return box.call(this);
      reads++;
      return DOMRect.fromRect({ height });
    });
    pagedServer("thread-x", [], snapshotOf(view, lettered("x", 150), false));
    const host = await mount(view);
    await vi.waitFor(() => expect(host.textContent).toContain("x row 149;"));
    expect(reads).toBe(0);

    const scroller = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
    layout(scroller, { client: 400, scroll: 1000 });
    scroller.scrollTop = 600;
    await act(async () => scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -10, bubbles: true })));
    scroller.scrollTop = 300;
    await act(async () => scroller.dispatchEvent(new Event("scroll")));
    expect(pill(host)?.style.bottom).toBe("72px");
    height = 128;
    await resize();
    expect(pill(host)?.style.bottom).toBe("128px");
  });

  it.each(["chat", "room"] as const)("lets the browser anchor late layout in %s scrollback without writing scrollTop", async (view) => {
    pagedServer("thread-x", [], snapshotOf(view, lettered("x", 150), false));
    const host = await mount(view);
    await vi.waitFor(() => expect(host.textContent).toContain("x row 149;"));
    const scroller = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
    const size = { client: 400, scroll: 2000 };
    layout(scroller, size);
    scroller.scrollTop = 1600;
    await act(async () => {
      touch(scroller, "touchstart", 100);
      touch(scroller, "touchmove", 160);
    });
    scroller.scrollTop = 500;
    await act(async () => scroller.dispatchEvent(new Event("scroll")));
    await act(async () => touch(scroller, "touchend", 160));
    expect(scroller.style.overflowAnchor).toBe("auto");
    const scrollTo = vi.spyOn(scroller, "scrollTo");
    let top = scroller.scrollTop;
    const writeTop = vi.fn((value: number) => (top = value));
    Object.defineProperty(scroller, "scrollTop", { configurable: true, get: () => top, set: writeTop });
    size.scroll += 384;
    await resize();
    size.scroll -= 384;
    await resize();
    expect(scrollTo).not.toHaveBeenCalled();
    expect(writeTop).not.toHaveBeenCalled();
    expect(scroller.scrollTop).toBe(500);
    expect(pill(host)).toBeDefined();

    scroller.scrollTop = size.scroll - size.client;
    await act(async () => scroller.dispatchEvent(new Event("scroll")));
    expect(scroller.style.overflowAnchor).toBe("none");
    size.scroll += 120;
    await resize();
    expect(scrollTo).toHaveBeenCalled();
    expect(scroller.scrollTop).toBe(size.scroll);
  });

  it.each(["chat", "room"] as const)("restores Show earlier once in a %s after native anchoring already moved it", async (view) => {
    pagedServer("thread-x", [], snapshotOf(view, lettered("x", 150), false));
    const host = await mount(view);
    await vi.waitFor(() => expect(host.textContent).toContain("x row 149;"));
    const scroller = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
    const height = () => scroller.querySelectorAll("[data-orbit-message]").length * 10;
    let previousHeight = height();
    let top = 100;
    Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 400 });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: height });
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => {
        const nextHeight = height();
        top += nextHeight - previousHeight;
        previousHeight = nextHeight;
        return top;
      },
      set: (value: number) => {
        previousHeight = height();
        top = value;
      },
    });
    await act(async () => button(host, "Show earlier messages")!.click());
    expect(scroller.scrollTop).toBe(400);
  });

  /** Lays out one transcript at 10 px per text row; `top` is its scroll position. */
  function rowLayout(scroller: HTMLElement, client: number, top = { value: 0 }) {
    Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => client });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => scroller.querySelectorAll("[data-orbit-message]").length * 10 });
    Object.defineProperty(scroller, "scrollTop", { configurable: true, get: () => top.value, set: (value: number) => (top.value = value) });
    return top;
  }

  it.each(["chat", "room"] as const)("keeps a %s reader's row when a thrown-away render saw older rows land", async (view) => {
    // one branch, so each arrival extends the shown path
    const chain = (p: string, length: number, parentId: string | null) =>
      lettered(p, length).map((message, i) => ({ ...message, parentId: i ? `${p}${i - 1}` : parentId }));
    pagedServer("thread-x", [], snapshotOf(view, chain("n", 60, "o29"), false));
    const host = await mount(view);
    await vi.waitFor(() => expect(host.textContent).toContain("n row 59;"));
    const scroller = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
    const top = rowLayout(scroller, 400, { value: 100 });
    await act(async () => scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -10, bubbles: true })));
    const older = { type: "olderMessages", threadId: threadOf(view), before: "n0", messages: chain("o", 30, null), hasMore: false } as const;
    const head = (state: ReturnType<typeof useStore>["state"]) => (view === "chat" ? state.bots[0] : state.groups[0])?.messages[0]?.id;

    suspendWhen = (state) => head(state) === "o0";
    await act(async () => startTransition(() => store.dispatch(older)));
    expect(host.textContent).not.toContain("o row 0;");
    for (const message of chain("m", 20, "n59")) await arrive(threadOf(view), message);
    expect(top.value).toBe(100);

    suspendWhen = null;
    await act(async () => store.dispatch(older));
    expect(host.textContent).toContain("o row 0;");
    expect(top.value).toBe(400);
  });

  it.each(["chat", "room"] as const)("keeps following after an upward swipe on a rubber-banded %s", async (view) => {
    pagedServer("thread-x", [], snapshotOf(view, lettered("x", 3), false));
    const host = await mount(view);
    await vi.waitFor(() => expect(host.textContent).toContain("x row 2;"));
    const scroller = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
    const size = { client: 400, scroll: 300 };
    layout(scroller, size);
    let top = -5;
    Object.defineProperty(scroller, "scrollTop", { configurable: true, get: () => top, set: (value: number) => (top = value) });
    await act(async () => {
      touch(scroller, "touchstart", 100);
      touch(scroller, "touchmove", 160);
      touch(scroller, "touchend", 160);
    });
    size.scroll = 1000;
    await arrive(threadOf(view), { id: "x3", at: 1, role: "user", kind: "text", text: "x row 3;" });
    await act(async () => vi.advanceTimersByTimeAsync(16));
    expect(top).toBe(1000);
  });

  it.each(["chat", "room"] as const)("holds fill paging in a %s while a jump's lookup is pending", async (view) => {
    const thread = lettered("x", 1000);
    const calls = pagedServer(threadOf(view), thread, snapshotOf(view, thread.slice(-200), true));
    const served = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn((url: string) => (String(url).includes("around=") ? new Promise<Response>(() => {}) : served(url))));
    const host = await mount(view);
    await vi.waitFor(() => expect(host.textContent).toContain("x row 999;"));
    const scroller = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
    const size = { client: 400, scroll: 2000 };
    layout(scroller, size);
    await act(async () => store.dispatch({ type: "focusMessage", threadId: threadOf(view), messageId: "x5" }));
    size.scroll = 300;
    await resize();
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(calls.filter((call) => call.includes("before="))).toEqual([]);
  });

  it.each(["chat", "room"] as const)("keeps a %s reader's row when Show earlier joins a page already loading", async (view) => {
    const restore = stubTranscriptLayout(400, 10);
    try {
      let land: (page: { messages: Message[]; hasMore: boolean }) => void = () => {};
      pagedServer("thread-x", [], snapshotOf(view, lettered("x", 10), true));
      const served = globalThis.fetch;
      vi.stubGlobal("fetch", vi.fn((url: string) =>
        String(url).includes("before=") ? new Promise<Response>((resolve) => (land = (page) => resolve(Response.json(page)))) : served(url)));
      const host = await mount(view);
      await vi.waitFor(() => expect(host.textContent).toContain("x row 9;"));
      expect(vi.mocked(globalThis.fetch).mock.calls.filter(([url]) => String(url).includes("before="))).toHaveLength(1);
      const scroller = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
      scroller.scrollTop = 0;
      await act(async () => button(host, "Show earlier messages")!.click());
      await act(async () => land({ messages: lettered("o", 50), hasMore: false }));
      await vi.waitFor(() => expect(host.textContent).toContain("o row 0;"));
      expect(scroller.scrollTop).toBe(500);
    } finally {
      restore();
    }
  });

  it.each(["chat", "room"] as const)("hides Jump to latest in a %s while only the presence row is under the fold", async (view) => {
    pagedServer("thread-x", [], snapshotOf(view, lettered("x", 150), false));
    const host = await mount(view);
    await vi.waitFor(() => expect(host.textContent).toContain("x row 149;"));
    const scroller = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
    layout(scroller, { client: 400, scroll: 1000 });
    // the log ends 60 px below its newest row: presence row, gap and padding
    const box = (bottom: number) => DOMRect.fromRect({ y: bottom - 40, height: 40, width: 100 });
    const log = scroller.querySelector<HTMLElement>("[role=log]")!;
    Object.defineProperty(log, "getBoundingClientRect", { configurable: true, value: () => box(1000 - scroller.scrollTop) });
    const rows = log.querySelectorAll("[data-mid]");
    const newest = rows[rows.length - 1]!.firstElementChild!;
    Object.defineProperty(newest, "getBoundingClientRect", { configurable: true, value: () => box(1000 - scroller.scrollTop - 60) });

    scroller.scrollTop = 600;
    await act(async () => scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -10, bubbles: true })));
    scroller.scrollTop = 560;
    await act(async () => scroller.dispatchEvent(new Event("scroll")));
    expect(pill(host)).toBeUndefined();

    scroller.scrollTop = 300;
    await act(async () => scroller.dispatchEvent(new Event("scroll")));
    expect(pill(host)).toBeDefined();
  });

  it("fills a chat switched to while another chat's jump lookup is still pending", async () => {
    const restore = stubTranscriptLayout(400, 100);
    try {
      const a = bot(lettered("a", 200), true);
      const b = { ...bot(lettered("b", 2), true), id: "b", threadId: "thread-b", name: "B" };
      const calls = pagedServer("thread-b", lettered("b", 2), { bots: [a, b], groups: [] });
      const host = await mount("chat");
      await act(async () => store.dispatch({ type: "select", id: "a" }));
      await vi.waitFor(() => expect(host.textContent).toContain("a row 199;"));
      await act(async () => store.dispatch({ type: "focusMessage", threadId: "thread-a", messageId: "a-old" }));
      await vi.waitFor(() => expect(calls.some((call) => call.includes("around=a-old"))).toBe(true));
      await act(async () => store.dispatch({ type: "select", id: "b" }));
      await vi.waitFor(() => expect(host.textContent).toContain("b row 1;"));
      await vi.waitFor(() => expect(calls.some((call) => call.includes("/thread-b/messages?limit=200&before="))).toBe(true));
    } finally {
      restore();
    }
  });

  it.each(["chat", "room"] as const)("shows Jump to latest in a %s while a collapsed tool run is under the fold", async (view) => {
    const tools = ["t0", "t1", "t2"].map((id, i): Message => ({ id, parentId: i ? `t${i - 1}` : "x149", at: 1, role: "bot", kind: "activity", tool: { name: "Read", ok: true } }));
    const thread = [...lettered("x", 150).map((message, i) => ({ ...message, parentId: i ? `x${i - 1}` : null })), ...tools];
    pagedServer("thread-x", [], snapshotOf(view, thread, false));
    const served = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn((url: string) => (url === "/api/config" ? Promise.resolve(Response.json({ features: { showToolCalls: true } })) : served(url))));
    const host = await mount(view);
    const runHeader = () => [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("3 steps"))?.parentElement;
    await vi.waitFor(() => expect(runHeader()).toBeDefined());
    const scroller = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
    layout(scroller, { client: 400, scroll: 1000 });
    // the last text row ends 100 px above the log's end; the collapsed run below it ends 12 px above
    const box = (bottom: number) => DOMRect.fromRect({ y: bottom - 40, height: 40, width: 100 });
    const log = scroller.querySelector<HTMLElement>("[role=log]")!;
    Object.defineProperty(log, "getBoundingClientRect", { configurable: true, value: () => box(1000 - scroller.scrollTop) });
    const text = log.querySelector('[data-mid="x149"]')!.firstElementChild!;
    Object.defineProperty(text, "getBoundingClientRect", { configurable: true, value: () => box(1000 - scroller.scrollTop - 100) });
    const run = runHeader()!;
    Object.defineProperty(run, "getBoundingClientRect", { configurable: true, value: () => box(1000 - scroller.scrollTop - 12) });

    scroller.scrollTop = 600;
    await act(async () => scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -10, bubbles: true })));
    scroller.scrollTop = 560;
    await act(async () => scroller.dispatchEvent(new Event("scroll")));
    expect(pill(host)).toBeDefined();
  });

  it.each(["chat", "room"] as const)("stops following after an upward wheel at the top of a long %s", async (view) => {
    pagedServer("thread-x", [], snapshotOf(view, lettered("x", 150), false));
    const host = await mount(view);
    await vi.waitFor(() => expect(host.textContent).toContain("x row 149;"));
    const scroller = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
    const size = { client: 400, scroll: 1000 };
    layout(scroller, size);
    scroller.scrollTop = 0;
    await act(async () => scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -10, bubbles: true })));
    size.scroll = 1100;
    await arrive(threadOf(view), { id: "x150", at: 1, role: "user", kind: "text", text: "x row 150;" });
    expect(scroller.scrollTop).toBe(0);
  });
});

it.each([
  ["chat", false], ["room", false], ["chat", true], ["room", true],
] as const)("scrolls a far quote forward to the live %s tail (detached: %s)", async (view, detached) => {
  const thread = Array.from({ length: 500 }, (_, i): Message => ({ ...row(i), parentId: i ? `m${i - 1}` : null }));
  thread[499] = { ...thread[499]!, replyToId: "m20" };
  const threadId = view === "chat" ? "thread-a" : "thread-g";
  const loaded = detached ? thread.slice(-200) : thread;
  const calls = pagedServer(threadId, thread, view === "chat" ? { bots: [bot(loaded, detached)], groups: [] } : { bots: [], groups: [room(loaded, detached)] });
  const host = await mount(view);
  await vi.waitFor(() => expect(host.querySelector('[data-mid="m499"]')).not.toBeNull());
  await act(async () => host.querySelector<HTMLButtonElement>('[data-mid="m499"] button[title="Jump to original message"]')!.click());
  await vi.waitFor(() => expect(host.querySelector('[data-mid="m20"]')).not.toBeNull());
  expect(host.querySelector('[data-mid="m499"]')).toBeNull();
  const scroller = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
  Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 400 });
  Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => scroller.querySelectorAll("[data-orbit-message]").length * 10 });
  const originalBox = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this === scroller) return { top: 0, bottom: 400, height: 400 } as DOMRect;
    const wrapper = this.parentElement;
    if (wrapper?.hasAttribute("data-mid") && wrapper.lastElementChild === this) {
      const index = Array.from(scroller.querySelectorAll("[data-mid]")).indexOf(wrapper);
      const top = index * 10 - scroller.scrollTop;
      return { top, bottom: top + 10, height: 10 } as DOMRect;
    }
    return originalBox.call(this);
  });
  for (let step = 0; step < 12 && !host.querySelector('[data-mid="m499"]'); step++) {
    scroller.scrollTop = 100;
    await act(async () => scroller.dispatchEvent(new Event("scroll")));
    scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight - 100;
    const anchor = Array.from(scroller.querySelectorAll("[data-mid]")).find((row) => row.lastElementChild!.getBoundingClientRect().top >= 0)!;
    const anchorId = anchor.getAttribute("data-mid");
    const anchorTop = anchor.lastElementChild!.getBoundingClientRect().top;
    await act(async () => scroller.dispatchEvent(new Event("scroll")));
    expect(scroller.querySelector(`[data-mid="${anchorId}"]`)!.lastElementChild!.getBoundingClientRect().top).toBe(anchorTop);
    expect(scroller.querySelectorAll("[data-orbit-message]").length).toBeLessThanOrEqual(240);
    expect(button(host, "Show later messages")).toBeUndefined();
  }
  expect(host.querySelector('[data-mid="m499"]')).not.toBeNull();
  if (detached) {
    expect(calls).toContain(`/api/threads/${threadId}/messages?around=m199&limit=200`);
    expect(calls).toContain(`/api/threads/${threadId}/messages?around=m299&limit=200`);
    const held = view === "chat" ? store.state.bots[0]!.messages : store.state.groups[0]!.messages;
    expect(new Set(held.map((message) => message.id)).size).toBe(held.length);
  } else expect(calls.filter((call) => call.includes("around="))).toEqual([]);
  expect(button(host, "Jump to latest")).toBeDefined();
  scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight;
  await act(async () => scroller.dispatchEvent(new Event("scroll")));
  expect(scroller.style.overflowAnchor).toBe("none");
  await arrive(threadId, { ...row(500), parentId: "m499" });
  await act(async () => resizeCallbacks.forEach((callback) => callback()));
  expect((view === "chat" ? store.state.bots[0]!.messages : store.state.groups[0]!.messages).at(-1)?.id).toBe("m500");
  expect(host.querySelector('[data-mid="m500"]')).not.toBeNull();
  expect(scroller.scrollTop).toBe(scroller.scrollHeight);
  expect(scroller.querySelectorAll("[data-orbit-message]").length).toBeLessThanOrEqual(240);
});

it.each(["chat", "room"] as const)("retries a failed %s forward page only through Show later", async (view) => {
  const thread = Array.from({ length: 500 }, (_, i): Message => ({ ...row(i), parentId: i ? `m${i - 1}` : null }));
  thread[499] = { ...thread[499]!, replyToId: "m20" };
  const threadId = view === "chat" ? "thread-a" : "thread-g";
  const loaded = thread.slice(-200);
  pagedServer(threadId, thread, view === "chat" ? { bots: [bot(loaded, true)], groups: [] } : { bots: [], groups: [room(loaded, true)] });
  const served = fetch;
  let failed = true;
  let attempts = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (String(url).includes("around=m199")) {
      attempts++;
      if (failed) return new Response("{}", { status: 500 });
    }
    return served(url);
  }));
  const host = await mount(view);
  await vi.waitFor(() => expect(host.querySelector('[data-mid="m499"]')).not.toBeNull());
  await act(async () => host.querySelector<HTMLButtonElement>('[data-mid="m499"] button[title="Jump to original message"]')!.click());
  await vi.waitFor(() => expect(host.querySelector('[data-mid="m20"]')).not.toBeNull());
  const scroller = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
  Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 400 });
  Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => scroller.querySelectorAll("[data-orbit-message]").length * 10 });
  for (let step = 0; step < 2; step++) {
    scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight;
    await act(async () => scroller.dispatchEvent(new Event("scroll")));
  }
  await vi.waitFor(() => expect(button(host, "Show later messages")).toBeDefined());
  await act(async () => {
    scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: 100, bubbles: true }));
    scroller.scrollTop++;
    scroller.dispatchEvent(new Event("scroll"));
  });
  expect(attempts).toBe(1);
  expect(scroller.style.overflowAnchor).toBe("auto");
  failed = false;
  await act(async () => button(host, "Show later messages")!.click());
  await vi.waitFor(() => expect(host.querySelector('[data-mid="m299"]')).not.toBeNull());
  expect(attempts).toBe(2);
  expect(button(host, "Show later messages")).toBeUndefined();
});

async function forwardRace(view: "chat" | "room", target = 20) {
  const thread = Array.from({ length: 500 }, (_, i): Message => ({ ...row(i), parentId: i ? `m${i - 1}` : null }));
  const threadId = view === "chat" ? "thread-a" : "thread-g";
  const loaded = thread.slice(-100);
  const calls = pagedServer(threadId, thread, view === "chat" ? { bots: [bot(loaded, true)], groups: [] } : { bots: [], groups: [room(loaded, true)] });
  const served = fetch;
  const host = await mount(view);
  await act(async () => store.dispatch({ type: "focusMessage", threadId, messageId: `m${target}` }));
  await vi.waitFor(() => expect(host.querySelector(`[data-mid="m${target}"]`)).not.toBeNull());
  const scroller = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
  Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 400 });
  Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => scroller.querySelectorAll("[data-orbit-message]").length * 10 });
  const edge = async () => {
    scroller.scrollTop = 0;
    await act(async () => scroller.dispatchEvent(new Event("scroll")));
    scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight;
    await act(async () => scroller.dispatchEvent(new Event("scroll")));
  };
  return { host, scroller, threadId, calls, served, edge };
}

it.each([
  ["chat", false], ["room", false], ["chat", true], ["room", true],
] as const)("keeps an old %s forward request from blocking a new jump (close: %s)", async (view, close) => {
  const { host, threadId, served, edge } = await forwardRace(view);
  let release!: (response: Response) => void;
  let releaseNew!: (response: Response) => void;
  let attempts = 0;
  vi.stubGlobal("fetch", vi.fn((url: string) => {
    if (String(url).includes("around=m199")) return new Promise<Response>((resolve) => { release = resolve; });
    if (String(url).includes("around=m320")) {
      attempts++;
      return new Promise<Response>((resolve) => { releaseNew = resolve; });
    }
    return served(url);
  }));
  await edge();
  await edge();
  expect(release).toBeDefined();
  if (close) await act(async () => button(host, "Jump to latest")!.click());
  await act(async () => store.dispatch({ type: "focusMessage", threadId, messageId: "m220" }));
  await edge();
  await edge();
  expect(attempts).toBe(1);
  await act(async () => release(Response.json({ messages: rows(100, 300), hasMore: true })));
  await edge();
  expect(attempts).toBe(1);
  const next = Array.from({ length: 200 }, (_, i) => ({ ...row(221 + i), parentId: `m${220 + i}` }));
  await act(async () => releaseNew(Response.json({ messages: next, hasMore: true })));
  expect(host.querySelector('[data-mid="m400"]')).not.toBeNull();
});

it.each(["chat", "room"] as const)("times out a hung %s forward page and advances on retry", async (view) => {
  const { host, served, edge } = await forwardRace(view);
  let attempts = 0;
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
    if (String(url).includes("around=m199") && ++attempts === 1) {
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true }));
    }
    return served(url);
  }));
  vi.useFakeTimers();
  vi.spyOn(AbortSignal, "timeout").mockImplementation((delay) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), delay);
    return controller.signal;
  });
  await edge();
  await edge();
  await act(async () => vi.advanceTimersByTimeAsync(9_999));
  expect(button(host, "Show later messages")).toBeUndefined();
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(button(host, "Show later messages")).toBeDefined();
  expect(AbortSignal.timeout).toHaveBeenCalledWith(10_000);
  await act(async () => button(host, "Show later messages")!.click());
  expect(attempts).toBe(2);
  expect(host.querySelector('[data-mid="m299"]')).not.toBeNull();
  expect(button(host, "Show later messages")).toBeUndefined();
});

it.each([
  ["chat", false], ["room", false], ["chat", true], ["room", true],
] as const)("preserves a newer %s window and its anchor when a forward page lands (prepend: %s)", async (view, prepend) => {
  const { host, scroller, threadId, served, edge } = await forwardRace(view, 180);
  let release!: (response: Response) => void;
  let attempts = 0;
  vi.stubGlobal("fetch", vi.fn((url: string) => {
    if (String(url).includes("around=m280")) {
      attempts++;
      return new Promise<Response>((resolve) => { release = resolve; });
    }
    return served(url);
  }));
  await edge();
  await edge();
  expect(release).toBeDefined();
  await act(async () => button(host, "Show earlier messages")!.click());
  if (prepend && button(host, "Show earlier messages")) await act(async () => button(host, "Show earlier messages")!.click());
  const ids = () => [...scroller.querySelectorAll("[data-mid]")].map((el) => el.getAttribute("data-mid"));
  const before = ids();
  scroller.scrollTop = 100;
  const originalBox = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this === scroller) return DOMRect.fromRect({ height: 400 });
    const wrapper = this.parentElement;
    if (wrapper?.hasAttribute("data-mid") && wrapper.lastElementChild === this) {
      return DOMRect.fromRect({ y: ids().indexOf(wrapper.getAttribute("data-mid")) * 10 - scroller.scrollTop, height: 10 });
    }
    return originalBox.call(this);
  });
  const anchorId = before[10];
  const anchor = scroller.querySelector(`[data-mid="${anchorId}"]`)!.lastElementChild!;
  const top = anchor.getBoundingClientRect().top;
  await act(async () => release(await served(`/api/threads/${threadId}/messages?around=m280&limit=200`)));
  expect(ids()).toEqual(before);
  expect(scroller.querySelector(`[data-mid="${anchorId}"]`)).not.toBeNull();
  expect(anchor.getBoundingClientRect().top).toBe(top);
  await edge();
  await edge();
  expect(host.querySelector('[data-mid="m380"]')).not.toBeNull();
  expect(attempts).toBe(1);
});
