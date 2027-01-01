// @vitest-environment happy-dom
import { act, createElement, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PHONE_QUERY } from "@/lib/phone-swipe";
import { SNAPSHOT_CACHE_KEY } from "@/state/snapshot-cache";

// oxlint-disable-next-line anti-slop/no-module-mocking -- The PDF worker needs a real browser.
vi.mock("pdfjs-dist", () => ({ GlobalWorkerOptions: {}, getDocument: () => ({ promise: new Promise(() => {}), destroy() {} }) }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- The PDF worker needs a real browser.
vi.mock("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.min.mjs" }));

type Fiber = { tag: number; flags: number; type: unknown; child: Fiber | null; sibling: Fiber | null; alternate: Fiber | null };
type Named = { name?: string; displayName?: string; render?: { name?: string }; type?: { name?: string } } | null;

const BOTS = 40;
const LINES = 300;
const LIST = ["Sidebar", "BotListItem", "SidebarBotListItem", "GroupListItem"];
let App: typeof import("./App").default;
let host: HTMLDivElement;
let root: Root;
let phone: MediaQueryList;
let drawn = new Map<Fiber, Fiber>();
let again = new Map<string, number>();

/** Counts the function components React ran in this commit; new ones are the action's own. */
function count() {
  const key = Object.keys(host).find((each) => each.startsWith("__reactContainer$"))!;
  const next = new Map<Fiber, Fiber>();
  // SAFETY: React keeps its root fiber under this key of the container.
  const stack = [(host as unknown as Record<string, { stateNode: { current: Fiber } }>)[key].stateNode.current];
  for (let fiber = stack.pop(); fiber; fiber = stack.pop()) {
    if (fiber.sibling) stack.push(fiber.sibling);
    if (fiber.child) stack.push(fiber.child);
    if (fiber.tag !== 0 && fiber.tag !== 11 && fiber.tag !== 15) continue;
    next.set(fiber, fiber);
    const held = drawn.has(fiber) ? fiber : fiber.alternate && drawn.has(fiber.alternate) ? fiber.alternate : null;
    if (!held || held === fiber || !(fiber.flags & 1)) continue;
    const type = fiber.type as Named;
    const name = (type?.displayName || type?.name || type?.render?.name || type?.type?.name || "unnamed").replace(/\d+$/, "");
    again.set(name, (again.get(name) ?? 0) + 1);
  }
  drawn = next;
}

async function draws(what: string, ceiling: number, run: () => Promise<unknown>, never: string[], once: string[] = []) {
  again = new Map();
  await run();
  const total = [...again.values()].reduce((sum, each) => sum + each, 0);
  const most = [...again].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([name, times]) => `${name} x${times}`).join(", ");
  const why = `${what} drew ${total} parts again (${most}). Usual cause: a row, a list or a view reads the whole store with useStore(). Name the fields, useStore(["config"]), pick them with useStoreSelect, or read them at the click with useStoreRead.`;
  expect(total, why).toBeLessThanOrEqual(ceiling);
  expect([...never.filter((name) => again.has(name)), ...once.filter((name) => (again.get(name) ?? 0) > 1)], why).toEqual([]);
}

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() { FakeEventSource.last = this; }
}
const chain = (prefix: string, length: number) => Array.from({ length }, (_, i) => ({
  id: `${prefix}-${i}`, parentId: i ? `${prefix}-${i - 1}` : undefined, at: 1_700_000_000_000 + i * 60_000, role: i % 2 ? "bot" : "user", kind: "text",
  ...(prefix === "m2" && (i === 265 || i === 297) && { kind: "screen", hasImage: true, shown: true }),
  text: i % 2 ? `Answer ${i} with **bold** words\n\n- one\n- two` : `Question ${i}`,
}));
const bots = Array.from({ length: BOTS }, (_, i) => ({
  id: `b${i}`, threadId: `t${i}`, name: `Bot ${i}`, title: "", description: "", notifications: false, color: "blue", unread: false,
  busy: false, activity: "idle", modelSelection: { instanceId: "inst", model: "m" }, messages: chain(`m${i}`, i < 3 ? LINES : 6), hasMore: false,
  activeLeafId: `m${i}-${(i < 3 ? LINES : 6) - 1}`,
}));
const instances = [{ instanceId: "inst", driverKind: "codex", displayName: "Engine", models: { default: "m", options: [{ id: "m", label: "M" }] }, snapshot: { state: "available" }, capabilities: { queueing: true } }];

const $ = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const emit = (frame: unknown) => act(async () => FakeEventSource.last!.onmessage?.({ data: JSON.stringify(frame), lastEventId: "" }));
const runtime = (threadId: string, event: object) => emit({ kind: "runtime", event: { threadId, turnId: `turn-${threadId}`, ...event } });
const word = (threadId: string) => runtime(threadId, { type: "content.delta", streamKind: "assistant_text", delta: "streamed " });
const shown = (found: () => unknown) => vi.waitFor(async () => {
  await act(async () => {});
  expect(found(), String(found)).toBeTruthy();
}, { timeout: 5000 });
const click = (selector: string) => act(async () => $(selector)!.click());
const type = (value: string) => act(async () => {
  const box = $("textarea")!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, value);
  box.dispatchEvent(new Event("input", { bubbles: true }));
});

beforeEach(async () => {
  localStorage.setItem("omb-onboarding-done", "true");
  localStorage.setItem("omb-reply-style", "live");
  localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({ bots, groups: [], selectedId: "b0" }));
  vi.stubGlobal("innerWidth", 1440);
  const matchMedia = window.matchMedia.bind(window);
  phone = matchMedia(PHONE_QUERY);
  vi.spyOn(window, "matchMedia").mockImplementation((query) => {
    if (query === PHONE_QUERY) return phone;
    return query === "(prefers-reduced-motion: reduce)" ? { matches: true } as MediaQueryList : matchMedia(query);
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.startsWith("/api/bots")) return url.endsWith("/messages") ? new Promise<Response>(() => {}) : Response.json({ bots, groups: [], computerControl: {} });
    return url.startsWith("/api/instances") ? Response.json({ instances }) : Response.json({}, { status: 404 });
  }));
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.resetModules();
  ({ default: App } = await import("./App"));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(createElement(Profiler, { id: "app", onRender: count }, createElement(App))));
  await shown(() => FakeEventSource.last);
  await emit({ kind: "hello", resumed: false, cursor: "s:0" });
  await shown(() => vi.mocked(fetch).mock.calls.some(([url]) => String(url).startsWith("/api/instances")) && $("textarea") && $('[data-sidebar-row-id="b39"]') && $('[data-mid="m0-299"]'));
  await act(async () => vi.dynamicImportSettled());
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  drawn = new Map();
});

it("opens the phone list and closes it on the current bot without redrawing every chat", async () => {
  const preview = vi.spyOn(await import("@/lib/conversation-preview"), "roomConversationPreview");
  await emit({ kind: "group", group: {
    id: "g", threadId: "room", name: "Room", memberIds: ["b1"], defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 1, messages: chain("room", 4),
  } });
  vi.stubGlobal("innerWidth", 390);
  Object.defineProperty(phone, "matches", { value: true });
  await act(async () => phone.dispatchEvent(new Event("change")));
  await shown(() => $("[data-phone-menu]") && $('[data-sidebar-row-id="g"]'));

  expect(preview).toHaveBeenCalled();
  preview.mockClear();
  again = new Map();
  await click("[data-phone-menu]");
  expect($("[data-phone-menu]")!.getAttribute("aria-expanded")).toBe("true");
  expect.soft(again.get("SidebarBotListItem") ?? 0).toBeLessThanOrEqual(1);
  expect.soft(again.get("SidebarGroupListItem") ?? 0).toBe(0);
  await click('[data-sidebar-row-id="b0"] [role=button]');
  expect($("[data-phone-menu]")!.getAttribute("aria-expanded")).toBe("false");
  expect.soft(again.get("BotListItem") ?? 0).toBeLessThanOrEqual(2);
  expect.soft(again.get("GroupListItem") ?? 0).toBe(0);
  expect(preview).toHaveBeenCalledTimes(0);
});

it("draws only what an action changes, with 40 bots and a chat of 300 lines", async () => {
  await type("h");
  await draws("A key in the message box", 12, () => type("he"), ["MessagesList", "Bubble", ...LIST]);
  const row = $('[data-sidebar-row-id="b5"]')!;
  const quiet = row.textContent;
  await draws("A line in another chat", 12, () => emit({ kind: "message", threadId: "t5", message: { id: "new-5", parentId: "m5-5", at: Date.now(), role: "bot", kind: "text", text: "Done elsewhere." } }), ["ChatView", "MessagesList", "Bubble", "Sidebar"]);
  expect(row.textContent, "its row shows the news at once").not.toBe(quiet);
  await draws("Another bot starting", 12, () => runtime("t7", { type: "turn.started" }), ["ChatView", "MessagesList", "Bubble", "Sidebar"]);
  await draws("A word in another chat", 3, () => word("t7"), ["ChatView", "MessagesList", "Bubble", ...LIST]);

  await draws("Send", 150, async () => {
    await act(async () => { $("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true })); });
    await shown(() => $<HTMLTextAreaElement>("textarea")!.value === "");
  }, ["Sidebar"], ["Bubble", "ChatMarkdownComponent"]);

  const sendId = JSON.parse(String(vi.mocked(fetch).mock.calls.find(([url, init]) => String(url).endsWith("/b0/messages") && init?.method === "POST")![1]!.body)).sendId;
  await emit({ kind: "message", threadId: "t0", message: { id: "sent", sendId, parentId: "m0-299", at: Date.now(), role: "user", kind: "text", text: "he" } });
  const { messages: _messages, ...open } = bots[0];
  await emit({ kind: "bot", bot: { ...open, busy: true, activity: "working", activeLeafId: "sent" } });
  await runtime("t0", { type: "turn.started" });
  await word("t0");
  const words = () => host.querySelector("main")!.textContent!.split("streamed").length;
  await shown(() => words() > 1);
  await draws("A word of the open answer", 20, async () => {
    const before = words();
    await word("t0");
    await shown(() => words() > before);
  }, ["ChatView", "MessagesList", "DaySeparator", ...LIST]);

  await draws("Opening Settings", 110, async () => {
    await click('[data-sidebar-profile-row] button[aria-label="App settings"]');
    await shown(() => $('[aria-labelledby="app-settings-title"]'));
  }, ["Bubble", ...LIST]);
  await click('button[aria-label="Close Settings"]');
  await shown(() => !$('[aria-labelledby="app-settings-title"]'));
  await draws("Opening the model picker", 60, async () => {
    await click('button[aria-haspopup="dialog"]');
    await shown(() => $("[data-model-picker-content]"));
  }, ["MessagesList", "Bubble", ...LIST]);

  await draws("Switching to another bot", 230, async () => {
    await click('[data-sidebar-row-id="b1"] [role=button]');
    await shown(() => $('[data-mid="m1-299"]'));
  }, ["Bubble", "Sidebar"]);
}, 60_000);

it.each([["bot", "m1", '[data-sidebar-row-id="b1"] [role=button]'], ["group", "room", '[data-sidebar-row-id="g"] [data-list-press]']])("answers a switch to a %s with the newest rows, then mounts the rest above them", async (kind, lines, row) => {
  if (kind === "group") await emit({ kind, group: {
    id: "g", threadId: "room", name: "Room", memberIds: ["b1"], defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 1, messages: chain("room", LINES),
  } });
  const rows = () => document.querySelectorAll(`[data-mid^="${lines}-"]`).length;
  const press = async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
    $(row)!.click();
    // a click's own draw lands in microtasks, the rest of the tail in a later task
    for (let i = 0; i < 5; i++) await Promise.resolve();
    const first = rows();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    return first;
  };
  expect(await press()).toBe(10);
  expect($(`[data-mid="${lines}-299"]`)).toBeTruthy();
  await shown(() => rows() === 40);

  await click('[data-sidebar-row-id="b0"] [role=button]');
  await shown(() => !rows());
  // ten one-line rows leave a tall view half empty, so the whole tail comes with the first paint
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(900);
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(600);
  expect(await press()).toBe(40);
}, 60_000);

it("asks for the pictures in view before the side calls of a switch", async () => {
  const asked: string[] = [];
  const reply = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((url, init) => {
    asked.push(String(url));
    return reply(url, init);
  });
  const append = document.head.appendChild.bind(document.head);
  vi.spyOn(document.head, "appendChild").mockImplementation((node) => {
    if (node instanceof HTMLLinkElement && node.rel === "preload") asked.push(node.getAttribute("href")!);
    return append(node);
  });
  await click('[data-sidebar-row-id="b2"] [role=button]');
  await shown(() => document.querySelectorAll('[data-mid^="m2-"]').length === 40);
  expect(asked[0]).toBe("/api/threads/t2/messages/m2-297/image");
  expect(asked.filter((url) => url.endsWith("/messages?limit=0"))).toEqual(["/api/threads/t2/messages?limit=0"]);
  expect(asked.length, "the side calls still go out").toBeGreaterThan(1);
  expect(asked.filter((url) => url.endsWith("/image"))).toHaveLength(1);
}, 60_000);

it("keeps every row of the chat a search lands in", async () => {
  const reply = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (url, init) => String(url).startsWith("/api/search")
    ? Response.json({ hits: [{ botId: "b1", name: "Bot 1", threadId: "t1", messageId: "m1-275", role: "bot", kind: "text", at: 1, snippet: "Answer 275", matchStart: 0, matchLength: 10, onActivePath: true }] })
    : reply(url, init));
  const search = $<HTMLInputElement>("[data-sidebar-search] input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "Answer 275");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await shown(() => $("[data-search-results] button"));
  const taken: string[] = [];
  const watch = new MutationObserver((changes) => {
    for (const { removedNodes } of changes) for (const node of removedNodes) {
      if (node instanceof HTMLElement && node.dataset.mid?.startsWith("m1-")) taken.push(node.dataset.mid);
    }
  });
  watch.observe(document.body, { childList: true, subtree: true });
  await click("[data-search-results] button");
  await shown(() => $('[data-mid="m1-275"]') && $('[data-mid="m1-299"]'));
  await act(async () => {});
  watch.disconnect();
  expect(taken).toEqual([]);
}, 60_000);
