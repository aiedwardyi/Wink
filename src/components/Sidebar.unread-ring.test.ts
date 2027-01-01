// @vitest-environment happy-dom
// An unread chat shows its new reply count on the avatar; rows never glow on
// arrival, only the controls that hide rows do.
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetArrivalGlow } from "@/lib/arrival-glow";
import { forgetJoinedRoom, noteJoinedRoom } from "@/lib/joined-rooms";
import { saveJoinedRoomLayout } from "@/lib/sidebar-order";
import { messageVisible } from "@/lib/room-transcript";
import { collapsedUnreadCount } from "@/lib/unread";
import type { Message } from "@/state/store";
import { I18nProvider } from "@/lib/i18n";
import { SIDEBAR_COLLAPSED_KEY, SIDEBAR_COLLAPSED_SECTIONS_KEY } from "@/lib/sidebar-preferences";
import { StoreProvider, useStore } from "@/state/store";

import App from "../App";
import { Sidebar } from "./Sidebar";

const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../styles.css"), "utf8");
// Top-level shadows of a rule's box-shadow; commas inside color-mix() don't split.
const shadows = (rule: string) => {
  const list = [""];
  let depth = 0;
  for (const char of rule.match(/box-shadow:\s*([^;]*);/)?.[1] ?? "") {
    if (char === "," && depth === 0) list.push("");
    else list[list.length - 1] += char;
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
  }
  return list.map((shadow) => shadow.trim()).filter(Boolean);
};

class FakeEventSource {
  static current: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();

  constructor() {
    FakeEventSource.current = this;
  }
}

const bot = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  threadId: `${id}-thread`,
  name: id,
  messages: [],
  ...extra,
});
const room = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  threadId: `${id}-thread`,
  name: id,
  memberIds: ["open"],
  messages: [],
  ...extra,
});
const askCard = (id: string) => ({
  id,
  role: "bot",
  kind: "options",
  at: 10,
  card: { title: "Your bot has a question", subtitle: "Prod or staging?", options: ["Prod", "Staging"], askUser: true },
});

let storeDispatch: ReturnType<typeof useStore>["dispatch"] | null = null;
function SidebarWithDispatch() {
  storeDispatch = useStore().dispatch;
  return createElement(Sidebar, { open: false, onClose: () => {} });
}

afterEach(() => {
  resetArrivalGlow();
  window.localStorage.removeItem(SIDEBAR_COLLAPSED_SECTIONS_KEY);
  window.localStorage.removeItem(SIDEBAR_COLLAPSED_KEY);
  window.localStorage.removeItem("omb-onboarding-done");
  window.localStorage.removeItem("omb-locale");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mountSidebar(payload: { bots: unknown[]; groups: unknown[] }) {
  storeDispatch = null;
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (path: string) =>
    path === "/api/bots?messages=200"
      ? new Response(JSON.stringify(payload))
      : new Response(JSON.stringify({ error: "not in this test" }), { status: 404 })));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () =>
    root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, createElement(SidebarWithDispatch)))),
  );
  await act(async () => FakeEventSource.current!.onmessage?.({
    data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
    lastEventId: "",
  }));
  return {
    host,
    dispatch: () => storeDispatch!,
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

const rowControl = (host: HTMLElement, id: string) => {
  const row = host.querySelector(`[data-sidebar-row-id="${id}"]`);
  return { row, control: row?.querySelector('[role="button"], button') ?? null };
};

const sendFrame = (frame: unknown, lastEventId = "") =>
  act(async () => FakeEventSource.current!.onmessage?.({ data: JSON.stringify(frame), lastEventId }));

const replyFrame = (threadId: string, message: unknown) => ({ kind: "message", threadId, message });
const botText = (id: string, at: number) => ({ id, role: "bot", kind: "text", text: `reply ${id}`, at });
const unreadBadge = (host: HTMLElement, id: string) =>
  host.querySelector(`[data-sidebar-row-id="${id}"] [data-sidebar-unread-count]`)?.textContent ?? null;

function groupWakeFixture() {
  const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../server/index.ts"), "utf8");
  const start = source.indexOf("function routineRunFallbackText(");
  const end = source.indexOf('startupTiming.mark("boot.routines")', start);
  const messages: Message[] = [{ ...botText("earlier", 1), role: "bot", kind: "text" }];
  const group = { ...room("marketing"), name: "Marketing", messages, unread: false, readAt: 2 };
  const speaker = { id: "open", name: "Atlas", color: "blue" };
  const store = {
    routineRunRow: (_thread: string, id: string) => messages.find(m => m.routineRun?.runId === id),
    appendMessage: (_thread: string, row: Message) => {
      const message = { ...row, id: "card", at: 3 };
      messages.push(message);
      return message;
    },
    findLast: (_thread: string, test: (message: Message) => boolean) => messages.findLast(test),
    patchRow: (_thread: string, id: string, patch: Partial<Message>) => Object.assign(messages.find(m => m.id === id)!, patch),
    patchGroup: (_id: string, patch: Partial<typeof group>) => Object.assign(group, patch),
  };
  const project = new Function("store", "routineSourceOwner", "routineRunCard", "profileSyncSettings",
    stripTypeScriptTypes(source.slice(start, end)) + "\nreturn syncRoutineRunToSource;")(
      store, () => ({ group, bot: speaker, threadId: group.threadId }),
      (run: { id: string }) => ({ ...run, runId: run.id }), { deviceId: "fixture" },
    );
  const deliver = (status: string, wake = true) => project({ id: "run", routineName: "Check in", status, wake });
  return { group, deliver };
}

describe("group wake delivery", () => {
  it.each([false, true])("keeps silent wakes quiet and badges visible replies (imported %s)", async (imported) => {
    const { group, deliver } = groupWakeFixture();
    deliver("running");
    deliver("completed");
    group.messages.push({ id: "tool", at: 4, role: "bot", kind: "activity", tool: { name: "use_tool", ok: true } });
    expect(group.messages.map(m => messageVisible(m, false))).toEqual([true, false, false]);
    expect.soft(group.unread).toBe(false);
    const snapshot = imported ? { ...group, unread: true } : group;
    const view = await mountSidebar({ bots: [bot("open")], groups: [snapshot] });
    try {
      await act(async () => view.dispatch()({ type: "select", id: "open" }));
      const row = () => rowControl(view.host, group.id).row?.textContent;
      expect.soft(row()).toContain("reply earlier");
      expect.soft(unreadBadge(view.host, group.id)).toBeNull();
      expect.soft(collapsedUnreadCount([], [snapshot], "open")).toBe(0);
      const claim = { kind: "group", group: { ...group, messages: undefined, unread: true } };
      if (imported) await sendFrame(claim);
      const reply = { ...replyFrame(group.threadId, { ...botText("visible", 5), from: { botId: "open", name: "Atlas" } }), imported };
      await sendFrame(reply);
      if (imported) await sendFrame({ ...reply, kind: "message.patch" });
      else await sendFrame(claim);
      expect(row()).toContain("reply visible");
      expect(unreadBadge(view.host, group.id)).toBe("1");
      await act(async () => (rowControl(view.host, group.id).control as HTMLElement).click());
      expect(unreadBadge(view.host, group.id)).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  it("preserves an existing unread and still marks ordinary routine cards unread", () => {
    const { group, deliver } = groupWakeFixture();
    deliver("completed");
    expect(group.unread).toBe(false);
    group.unread = true;
    deliver("failed");
    expect(group.unread).toBe(true);
    const ordinary = groupWakeFixture();
    ordinary.deliver("completed", false);
    expect(ordinary.group.unread).toBe(true);
  });
});
const endGlow = (el: Element) =>
  act(async () => {
    el.dispatchEvent(new Event("animationend", { bubbles: true }));
  });

// Drives matchMedia width queries: desktop until setPhone(true), then phone.
const stubViewportWidth = () => {
  let phone = false;
  const listeners = new Set<() => void>();
  vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
    matches: query.includes("max-width") ? phone : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: (...args: any[]) => {
      listeners.add(args[1] as () => void);
    },
    removeEventListener: (...args: any[]) => {
      listeners.delete(args[1] as () => void);
    },
    dispatchEvent: () => false,
  }));
  return {
    setPhone: async (value: boolean) => {
      phone = value;
      await act(async () => {
        listeners.forEach((notify) => notify());
      });
    },
  };
};

async function mountApp(bots: unknown[]) {
  window.localStorage.setItem("omb-onboarding-done", "true");
  const engine = {
    instanceId: "muse",
    driverKind: "museAgent",
    displayName: "Meta Muse",
    snapshot: { state: "available" },
    models: { default: "muse-spark", options: [{ id: "muse-spark", label: "Meta Muse" }] },
  };
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path === "/api/bots?messages=200") {
      return new Response(JSON.stringify({ bots, groups: [] }));
    }
    if (path === "/api/instances") return new Response(JSON.stringify({ instances: [engine] }));
    return new Response(JSON.stringify({ error: "not in this test" }), { status: 404 });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(App)));
  await act(async () => FakeEventSource.current!.onmessage?.({
    data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
    lastEventId: "",
  }));
  return {
    host,
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

it("keeps the desktop sidebar toggle before the other controls in both states", async () => {
  stubViewportWidth();
  const view = await mountSidebar({ bots: [bot("open")], groups: [] });
  try {
    const toggle = () => view.host.querySelector<HTMLButtonElement>('button[title="Collapse sidebar to avatars"], button[title="Expand sidebar"]')!;
    const board = () => view.host.querySelector("[data-board-button]")!;
    expect(toggle().compareDocumentPosition(board()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await act(async () => toggle().click());
    expect(toggle().title).toBe("Expand sidebar");
    expect(toggle().compareDocumentPosition(board()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  } finally { await view.unmount(); }
});

describe("Sidebar unread count", () => {
  it.each(["en", "ko"])("announces unread counts on icon-only controls in %s", async (locale) => {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, "1");
    window.localStorage.setItem("omb-locale", locale);
    const messages = [botText("a", 10), botText("b", 11)];
    const view = await mountSidebar({
      bots: [bot("open"), bot("closed", { unread: true, messages })],
      groups: [room("room", { unread: true, messages })],
    });
    try {
      for (const id of ["closed", "room"]) {
        expect(rowControl(view.host, id).control?.getAttribute("aria-label")).toContain(locale === "ko" ? "새 메시지 2개" : "2 new");
      }
      expect(rowControl(view.host, "open").control?.getAttribute("aria-label")).not.toContain(locale === "ko" ? "새 메시지" : "new");
    } finally {
      await view.unmount();
    }
  });

  it.each(["select", "focus"])("sends the last reply seen on %s before another reply can arrive", async (way) => {
    const view = await mountSidebar({
      bots: [bot("open"), bot("away", { unread: true, messages: [botText("first", 10)] })], groups: [],
    });
    try {
      if (way === "focus") await act(async () => view.dispatch()({ type: "setWorkspaceOpen", open: true }));
      await act(async () => view.dispatch()({ type: "select", id: "away" }));
      if (way === "focus") {
        vi.spyOn(document, "hasFocus").mockReturnValue(true);
        await act(async () => view.dispatch()({ type: "setWorkspaceOpen", open: false }));
      }
      const patch = vi.mocked(fetch).mock.calls.find(([path, init]) => path === "/api/bots/away" && init?.method === "PATCH");
      expect(JSON.parse(String(patch?.[1]?.body))).toEqual({ unread: false, readAt: 10 });
    } finally {
      await view.unmount();
    }
  });

  it.each(["bot", "group"])("keeps a newer %s badge when an old read comes back", async (kind) => {
    const chat = kind === "bot" ? bot("away") : room("away");
    const view = await mountSidebar({ bots: [bot("open"), ...(kind === "bot" ? [chat] : [])], groups: kind === "group" ? [chat] : [] });
    try {
      await act(async () => view.dispatch()({ type: "select", id: "open" }));
      await sendFrame(replyFrame(chat.threadId, botText("first", 10)));
      await sendFrame(replyFrame(chat.threadId, { ...botText("second", 20), parentId: "first" }));
      const record = { ...chat, messages: undefined, activeLeafId: "second", readAt: 10 };
      await sendFrame({ kind, [kind]: { ...record, unread: true } });
      expect(unreadBadge(view.host, chat.id)).toBe("1");
      await sendFrame({ kind, [kind]: { ...record, unread: false } });
      expect(unreadBadge(view.host, chat.id)).toBe("1");
      await sendFrame({ kind, [kind]: { ...record, unread: false, readAt: 20 } });
      expect(unreadBadge(view.host, chat.id)).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  it.each(["bot", "group"])("counts only replies unseen after leaving a running %s turn", async (kind) => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const owner = kind === "bot" ? bot("open", { readAt: 5 }) : room("room", { readAt: 5 });
    const id = owner.id;
    const threadId = owner.threadId;
    const view = await mountSidebar({ bots: [bot("other"), ...(kind === "bot" ? [owner] : [])], groups: kind === "group" ? [owner] : [] });
    try {
      await act(async () => view.dispatch()({ type: "select", id }));
      await sendFrame(replyFrame(threadId, botText("seen-a", 10)));
      await sendFrame(replyFrame(threadId, { ...botText("seen-b", 11), parentId: "seen-a" }));
      await sendFrame(replyFrame(threadId, { ...botText("empty", 40), text: "", parentId: "seen-b" }));
      expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "PATCH")).toHaveLength(0);
      await act(async () => view.dispatch()({ type: "select", id: "other" }));
      await sendFrame(replyFrame(threadId, { ...botText("unseen-a", 12), parentId: "empty" }));
      await sendFrame(replyFrame(threadId, { ...botText("unseen-b", 13), parentId: "unseen-a" }));
      await sendFrame({ kind, [kind]: { ...owner, messages: undefined, unread: true } });
      expect(unreadBadge(view.host, id)).toBe("2");
      const patch = vi.mocked(fetch).mock.calls.find(([path, init]) => path === `/api/${kind === "bot" ? "bots" : "groups"}/${id}` && init?.method === "PATCH");
      expect(JSON.parse(String(patch?.[1]?.body))).toEqual({ readAt: 11 });
      await sendFrame({ kind, [kind]: { ...owner, messages: undefined, unread: true } });
      expect(unreadBadge(view.host, id)).toBe("2");
      await sendFrame({ kind, [kind]: { ...owner, messages: undefined, unread: true, readAt: 11 } });
      expect(unreadBadge(view.host, id)).toBe("2");
    } finally {
      await view.unmount();
    }
  });

  it.each(["unfocused", "hidden", "workspace", "plugins", "settings"])("does not advance the boundary while the chat is %s", async (cover) => {
    vi.spyOn(document, "hasFocus").mockReturnValue(cover !== "unfocused");
    vi.spyOn(document, "visibilityState", "get").mockReturnValue(cover === "hidden" ? "hidden" : "visible");
    const view = await mountSidebar({ bots: [bot("open", { readAt: 5 })], groups: [] });
    try {
      if (cover === "workspace") await act(async () => view.dispatch()({ type: "setWorkspaceOpen", open: true }));
      if (cover === "plugins") await act(async () => view.dispatch()({ type: "togglePlugins", open: true }));
      if (cover === "settings") await act(async () => view.dispatch()({ type: "toggleAppSettings", open: true }));
      await sendFrame(replyFrame("open-thread", botText("unseen", 10)));
      await sendFrame({ kind: "bot", bot: bot("open", { readAt: 5 }) });
      expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "PATCH")).toHaveLength(0);
    } finally {
      await view.unmount();
    }
  });

  it("badges an unread bot row with its count and no halo", async () => {
    const { host, unmount } = await mountSidebar({ bots: [bot("open"), bot("closed", { unread: true })], groups: [] });
    try {
      await vi.waitFor(() => expect(host.querySelector('[data-sidebar-row-id="closed"]')).not.toBeNull());
      const { row, control } = rowControl(host, "closed");
      expect(row?.hasAttribute("data-sidebar-chat-unread")).toBe(true);
      expect(control?.className).not.toContain("unread-ring");
      expect(unreadBadge(host, "closed")).toBe("1");
      expect(row?.querySelector("[data-sidebar-unread-count]")?.getAttribute("aria-label")).toBe("1 new");
      expect(unreadBadge(host, "open")).toBeNull();
    } finally {
      await unmount();
    }
  });

  it("counts replies after your last message and caps at 9+", async () => {
    const replies = (n: number) => Array.from({ length: n }, (_, i) => botText(`r${n}-${i}`, 10 + i));
    const mine = { id: "me", role: "user", kind: "text", text: "go", at: 5 };
    const { host, unmount } = await mountSidebar({
      bots: [
        bot("open"),
        bot("three", { unread: true, messages: [botText("old", 1), mine, ...replies(3)] }),
        bot("twelve", { unread: true, messages: [mine, ...replies(12)] }),
        bot("read", { messages: [mine, ...replies(2)] }),
      ],
      groups: [room("room", { unread: true, messages: [mine, ...replies(2)] })],
    });
    try {
      await vi.waitFor(() => expect(host.querySelector('[data-sidebar-row-id="twelve"]')).not.toBeNull());
      expect(unreadBadge(host, "three")).toBe("3");
      expect(unreadBadge(host, "twelve")).toBe("9+");
      expect(unreadBadge(host, "read")).toBeNull();
      expect(unreadBadge(host, "room")).toBe("2");
    } finally {
      await unmount();
    }
  });

  it("counts replies since the chat was last read, then 1 after Mark as Unread, then 0 once opened", async () => {
    const mine = { id: "me", role: "user", kind: "text", text: "go", at: 5 };
    const read = [mine, botText("a", 10), botText("b", 11), botText("c", 12)];
    const { host, dispatch, unmount } = await mountSidebar({
      bots: [
        bot("open"),
        bot("later", { unread: true, readAt: 20, messages: [...read, botText("d", 30), botText("e", 31)] }),
        bot("marked", { readAt: 20, messages: read }),
      ],
      groups: [room("room", { unread: true, readAt: 20, messages: [...read, botText("f", 30)] })],
    });
    try {
      await vi.waitFor(() => expect(host.querySelector('[data-sidebar-row-id="marked"]')).not.toBeNull());
      expect(unreadBadge(host, "later")).toBe("2");
      expect(unreadBadge(host, "room")).toBe("1");
      await act(async () => dispatch()({ type: "markUnread", botId: "marked" }));
      expect(unreadBadge(host, "marked")).toBe("1");
      const patch = vi.mocked(fetch).mock.calls.find(([path, init]) => path === "/api/bots/marked" && init?.method === "PATCH");
      expect(JSON.parse(String(patch?.[1]?.body))).toEqual({ unread: true, readAt: 11, unreadFromId: "c", unreadAfterId: "c" });
      await act(async () => dispatch()({ type: "select", id: "later" }));
      expect(unreadBadge(host, "later")).toBeNull();
    } finally {
      await unmount();
    }
  });

  it("marks the last of two replies that arrived together and keeps counting", async () => {
    const { host, dispatch, unmount } = await mountSidebar({
      bots: [bot("open"), bot("marked", { messages: [botText("a", 20), { ...botText("b", 20), parentId: "a" }] })],
      groups: [],
    });
    try {
      await vi.waitFor(() => expect(host.querySelector('[data-sidebar-row-id="marked"]')).not.toBeNull());
      await act(async () => dispatch()({ type: "markUnread", botId: "marked" }));
      expect(unreadBadge(host, "marked")).toBe("1");
      await sendFrame(replyFrame("marked-thread", { ...botText("new", 25), parentId: "b" }));
      expect(unreadBadge(host, "marked")).toBe("2");
    } finally {
      await unmount();
    }
  });

  it("names the day on a bot and a group whose last line is not from today", async () => {
    const at = (days: number) => { const day = new Date(); day.setHours(9, 5, 0, 0); day.setDate(day.getDate() - days); return day.getTime(); };
    const { host, unmount } = await mountSidebar({
      bots: [bot("open"), bot("now", { messages: [botText("a", at(0))] }), bot("before", { messages: [botText("b", at(1))] }), ...[2, 6, 7, 400].map((days) => bot(`d${days}`, { messages: [botText("c", at(days))] }))],
      groups: [room("room", { messages: [botText("d", at(1))] })],
    });
    try {
      await vi.waitFor(() => expect(host.querySelector('[data-sidebar-row-id="room"]')).not.toBeNull());
      const row = (id: string) => host.querySelector(`[data-sidebar-row-id="${id}"]`)!.textContent;
      const time = new Date(at(0)).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
      expect(row("now")).toContain(time);
      for (const id of ["before", "room"]) {
        expect(row(id)).toContain("Yesterday");
        expect(row(id)).not.toContain(time);
      }
      for (const days of [2, 6]) expect(row(`d${days}`)).toContain(new Date(at(days)).toLocaleDateString("en-US", { weekday: "long" }));
      for (const days of [7, 400]) expect(row(`d${days}`)).toContain(new Date(at(days)).toLocaleDateString("en-US", { dateStyle: "short" }));
    } finally {
      await unmount();
    }
  });

  it("turns a row's time into Yesterday at midnight by itself", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"], now: new Date(2026, 11, 31, 23, 59, 30) });
    const { host, unmount } = await mountSidebar({ bots: [bot("open"), bot("late", { messages: [botText("a", new Date(2026, 11, 31, 21, 5).getTime())] })], groups: [] });
    try {
      const row = () => host.querySelector('[data-sidebar-row-id="late"]')?.textContent;
      await vi.waitFor(() => expect(row()).toContain("9:05 PM"));
      await act(async () => vi.advanceTimersByTime(60_000));
      expect(row()).toContain("Yesterday");
      expect(row()).not.toContain("9:05 PM");
    } finally {
      await unmount();
      vi.useRealTimers();
    }
  });

  it("badges normal, compact, and icon-only rows", async () => {
    const { host, unmount } = await mountSidebar({
      bots: [bot("open"), bot("pinned", { pinned: true, unread: true }), bot("plain", { unread: true })],
      groups: [],
    });
    try {
      await vi.waitFor(() => expect(host.querySelector('[data-sidebar-row-id="plain"]')).not.toBeNull());
      expect(rowControl(host, "pinned").control?.className).toContain("pr-12");
      expect(rowControl(host, "plain").control?.className).toContain("pr-10");
      expect(unreadBadge(host, "pinned")).toBe("1");
      expect(unreadBadge(host, "plain")).toBe("1");
    } finally {
      await unmount();
    }
    window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, "1");
    const icons = await mountSidebar({ bots: [bot("open"), bot("closed", { unread: true })], groups: [room("room", { unread: true })] });
    try {
      await vi.waitFor(() => expect(icons.host.querySelector('[data-sidebar-row-id="room"]')).not.toBeNull());
      expect(rowControl(icons.host, "closed").control?.className).toContain("justify-center");
      expect(unreadBadge(icons.host, "closed")).toBe("1");
      expect(unreadBadge(icons.host, "room")).toBe("1");
    } finally {
      await icons.unmount();
    }
  });

  it("keeps needs-you on an asking row, with or without unread", async () => {
    const { host, unmount } = await mountSidebar({
      bots: [
        bot("open"),
        bot("asker", { unread: true, messages: [askCard("ask-1")] }),
        bot("asker-read", { messages: [askCard("ask-2")] }),
      ],
      groups: [],
    });
    try {
      await vi.waitFor(() => expect(host.querySelector('[data-sidebar-row-id="asker"]')).not.toBeNull());
      for (const id of ["asker", "asker-read"]) {
        const { control } = rowControl(host, id);
        expect(control?.className).toContain("needs-you-glow");
        expect(control?.className).not.toContain("arrival-glow");
      }
      expect(unreadBadge(host, "asker")).toBe("1");
      expect(unreadBadge(host, "asker-read")).toBeNull();
    } finally {
      await unmount();
    }
  });

  it("gives edge rows the side halo gutter without moving the list", async () => {
    const { host, unmount } = await mountSidebar({ bots: [bot("open")], groups: [room("room")] });
    try {
      expect(host.querySelector("[data-phone-drawer] > .overflow-y-auto")).not.toBeNull();
      const gutter = css.match(/\[data-phone-drawer\] > \.overflow-y-auto \{(.*?)\}/s)?.[1] ?? "";
      const padding = Number(gutter.match(/padding-block:\s*([\d.]+)px/)?.[1] ?? 0);
      const margin = Number(gutter.match(/margin-block:\s*(-?[\d.]+)px/)?.[1] ?? 0);
      expect(padding + 2).toBeGreaterThanOrEqual(8);
      expect(padding + margin).toBe(0);
      // A partially scrolled row must not paint in the profile's focus ring.
      const profile = "+ [data-sidebar-footer] [data-sidebar-profile-row]";
      expect(host.querySelector(`[data-sidebar-list] ${profile} button`)).not.toBeNull();
      const focused = css.split(`[data-sidebar-list]:has(${profile} :focus-visible)`)[1]?.split("}")[0] ?? "";
      expect(focused).toContain("margin-block-end: -2px");
      expect(focused).toContain("padding-block-end: 2px");
    } finally {
      await unmount();
    }
  });
});

describe("Sidebar arrival glow", () => {
  it("never glows a row when a reply lands in a closed chat; its count rises", async () => {
    const { host, dispatch, unmount } = await mountSidebar({
      bots: [bot("open"), bot("closed", { unread: true })],
      groups: [room("room", { unread: true })],
    });
    try {
      await vi.waitFor(() => expect(host.querySelector('[data-sidebar-row-id="room"]')).not.toBeNull());
      await act(async () => dispatch()({ type: "select", id: "open" }));
      await sendFrame(replyFrame("closed-thread", botText("live-1", 11)));
      await sendFrame(replyFrame("closed-thread", { ...botText("live-2", 12), parentId: "live-1" }));
      await sendFrame(replyFrame("room-thread", botText("live-r1", 11)));
      expect(host.querySelector("[data-arrival-glow]")).toBeNull();
      expect(rowControl(host, "closed").control?.className).not.toContain("arrival-glow");
      expect(unreadBadge(host, "closed")).toBe("2");
      expect(unreadBadge(host, "room")).toBe("1");
    } finally {
      await unmount();
    }
  });

  it("never glows on hydration, bot switch, own send, open chat, Mark as Unread, or ask card", async () => {
    const { host, dispatch, unmount } = await mountSidebar({
      bots: [
        bot("open", { messages: [{ id: "m1", role: "bot", kind: "text", text: "hi", at: 1 }] }),
        bot("closed", { unread: true, messages: [{ id: "m2", role: "bot", kind: "text", text: "hi", at: 1 }] }),
      ],
      groups: [],
    });
    try {
      await vi.waitFor(() => expect(host.querySelector('[data-sidebar-row-id="closed"]')).not.toBeNull());
      expect(host.querySelector("[data-arrival-glow]")).toBeNull();
      await act(async () => dispatch()({ type: "select", id: "closed" }));
      await act(async () => dispatch()({ type: "select", id: "open" }));
      expect(host.querySelector("[data-arrival-glow]")).toBeNull();
      await sendFrame(replyFrame("closed-thread", { id: "own-1", role: "user", kind: "text", text: "me", at: 21 }));
      await sendFrame(replyFrame("open-thread", botText("live-open", 22)));
      expect(host.querySelector("[data-arrival-glow]")).toBeNull();
      await act(async () => dispatch()({ type: "markUnread", botId: "closed" }));
      expect(unreadBadge(host, "closed")).toBe("1");
      expect(host.querySelector("[data-arrival-glow]")).toBeNull();
      await sendFrame(replyFrame("closed-thread", askCard("ask-live")));
      const { control } = rowControl(host, "closed");
      expect(control?.className).toContain("needs-you-glow");
      expect(host.querySelector("[data-arrival-glow]")).toBeNull();
    } finally {
      await unmount();
    }
  });

  it("never glows on replayed frames, tool rows, or synced-in history", async () => {
    const { host, dispatch, unmount } = await mountSidebar({
      bots: [
        bot("open"),
        bot("closed", { unread: true, messages: [{ id: "m2", role: "bot", kind: "text", text: "hi", at: 1 }] }),
      ],
      groups: [],
    });
    try {
      await vi.waitFor(() => expect(host.querySelector('[data-sidebar-row-id="closed"]')).not.toBeNull());
      await act(async () => dispatch()({ type: "select", id: "open" }));
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: true, cursor: "s:9" }),
        lastEventId: "",
      }));
      await sendFrame(replyFrame("closed-thread", botText("replay-1", 31)), "s:5");
      await sendFrame(replyFrame("closed-thread", {
        id: "tool-1",
        role: "bot",
        kind: "activity",
        tool: { name: "Bash", ok: true },
        at: 32,
      }));
      await act(async () =>
        dispatch()({
          type: "olderMessages",
          threadId: "closed-thread",
          before: "m2",
          messages: [{ id: "m0", role: "bot", kind: "text", text: "old", at: 0 }],
          hasMore: false,
        }),
      );
      expect(host.querySelector("[data-arrival-glow]")).toBeNull();
    } finally {
      await unmount();
    }
  });

  it("glows the collapsed sidebar button once for a section-hidden chat", async () => {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, "1");
    window.localStorage.setItem(SIDEBAR_COLLAPSED_SECTIONS_KEY, JSON.stringify(["section:Ops"]));
    const { host, dispatch, unmount } = await mountSidebar({
      bots: [bot("open", { section: "Calm" }), bot("h1", { section: "Ops", unread: true }), bot("h2", { section: "Ops" })],
      groups: [],
    });
    try {
      await vi.waitFor(() => expect(host.querySelector("[data-sidebar-collapsed-unread]")).not.toBeNull());
      await act(async () => dispatch()({ type: "select", id: "open" }));
      expect(host.querySelector('[data-sidebar-row-id="h1"]')).toBeNull();
      const expand = () => host.querySelector("[data-sidebar-collapsed-unread]")?.closest("button") ?? null;
      expect(expand()?.hasAttribute("data-arrival-glow")).toBe(false);
      await sendFrame(replyFrame("h1-thread", botText("live-1", 11)));
      expect(expand()?.hasAttribute("data-arrival-glow")).toBe(true);
      expect(expand()?.className).toContain("arrival-glow");
      await endGlow(expand()!);
      expect(expand()?.hasAttribute("data-arrival-glow")).toBe(false);
      expect(host.querySelector("[data-sidebar-collapsed-unread]")?.textContent).toBe("1");
    } finally {
      await unmount();
    }
  });

  it("badges the rail icon and glows neither it nor the expand button when the icon is visible", async () => {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, "1");
    const { host, dispatch, unmount } = await mountSidebar({
      bots: [bot("open"), bot("closed", { unread: true })],
      groups: [],
    });
    try {
      await vi.waitFor(() => expect(host.querySelector('[data-sidebar-row-id="closed"]')).not.toBeNull());
      await act(async () => dispatch()({ type: "select", id: "open" }));
      const expand = () => host.querySelector("[data-sidebar-collapsed-unread]")?.closest("button") ?? null;
      await sendFrame(replyFrame("closed-thread", botText("live-1", 11)));
      expect(rowControl(host, "closed").control?.hasAttribute("data-arrival-glow")).toBe(false);
      expect(unreadBadge(host, "closed")).toBe("1");
      expect(expand()?.hasAttribute("data-arrival-glow")).toBe(false);
      expect(expand()?.className).not.toContain("arrival-glow");
    } finally {
      await unmount();
    }
  });

  it("counts the new lines of a joined room under its folded section", async () => {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_SECTIONS_KEY, JSON.stringify(["section:Ops"]));
    saveJoinedRoomLayout({ walk: { section: "Ops" } });
    const view = await mountSidebar({ bots: [bot("open")], groups: [] });
    try {
      await act(async () => noteJoinedRoom({
        roomId: "walk", status: "joined", link: "live", me: { id: "me", name: "Kim" }, unread: 2,
        state: { roomName: "Saturday walk", host: "Jun", people: [], bots: [] },
      }));
      expect(view.host.querySelector('[data-sidebar-row-id="joined:walk"]')).toBeNull();
      expect(view.host.querySelector('[data-section="Ops"] [data-sidebar-section-unread]')?.textContent).toBe("2");
    } finally {
      await view.unmount();
      forgetJoinedRoom("walk");
      saveJoinedRoomLayout({});
    }
  });

  it("glows a collapsed section header once for a hidden chat", async () => {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_SECTIONS_KEY, JSON.stringify(["section:Ops"]));
    const { host, dispatch, unmount } = await mountSidebar({
      bots: [bot("open", { section: "Calm" }), bot("h1", { section: "Ops", unread: true }), bot("h2", { section: "Ops" })],
      groups: [],
    });
    try {
      const header = () => host.querySelector('[data-section="Ops"] button');
      await vi.waitFor(() => expect(header()).not.toBeNull());
      await act(async () => dispatch()({ type: "select", id: "open" }));
      expect(host.querySelector('[data-sidebar-row-id="h1"]')).toBeNull();
      expect(header()?.hasAttribute("data-arrival-glow")).toBe(false);
      await sendFrame(replyFrame("h1-thread", botText("live-1", 11)));
      expect(header()?.hasAttribute("data-arrival-glow")).toBe(true);
      expect(header()?.className).toContain("arrival-glow");
      await endGlow(header()!);
      expect(header()?.hasAttribute("data-arrival-glow")).toBe(false);
      expect(host.querySelector('[data-section="Ops"] [data-sidebar-section-unread]')?.textContent).toBe("1");
    } finally {
      await unmount();
    }
  });

  it("glows the phone menu button once for a hidden chat while the drawer is closed", async () => {
    const width = stubViewportWidth();
    await width.setPhone(true);
    const picked = { modelSelection: { instanceId: "muse", model: "muse-spark" } };
    const { host, unmount } = await mountApp([bot("open", picked), bot("closed", { ...picked, unread: true })]);
    try {
      await vi.waitFor(() => expect(host.querySelector('[data-sidebar-row-id="closed"]')).not.toBeNull());
      expect(host.querySelector("[data-menu-unread]")?.textContent).toBe("");
      const menu = () => host.querySelector("[data-phone-menu]");
      expect(menu()?.hasAttribute("data-arrival-glow")).toBe(false);
      await sendFrame(replyFrame("closed-thread", botText("live-1", 11)));
      expect(menu()?.hasAttribute("data-arrival-glow")).toBe(true);
      expect(menu()?.className).toContain("arrival-glow");
      await endGlow(menu()!);
      expect(menu()?.hasAttribute("data-arrival-glow")).toBe(false);
      expect(host.querySelector("[data-menu-unread]")?.textContent).toBe("");
    } finally {
      await unmount();
    }
  });

  it("leaves the phone menu unflagged at desktop width and replays nothing on resize", async () => {
    const width = stubViewportWidth();
    const picked = { modelSelection: { instanceId: "muse", model: "muse-spark" } };
    const { host, unmount } = await mountApp([bot("open", picked), bot("closed", { ...picked, unread: true })]);
    try {
      await vi.waitFor(() => expect(host.querySelector('[data-sidebar-row-id="closed"]')).not.toBeNull());
      const menu = () => host.querySelector("[data-phone-menu]");
      expect(menu()?.hasAttribute("data-arrival-glow")).toBe(false);
      await sendFrame(replyFrame("closed-thread", botText("live-1", 11)));
      expect(rowControl(host, "closed").control?.hasAttribute("data-arrival-glow")).toBe(false);
      expect(menu()?.hasAttribute("data-arrival-glow")).toBe(false);
      await width.setPhone(true);
      expect(menu()?.hasAttribute("data-arrival-glow")).toBe(false);
      await width.setPhone(false);
      expect(menu()?.hasAttribute("data-arrival-glow")).toBe(false);
    } finally {
      await unmount();
    }
  });

  it("plays one 2 s ease-in-out cycle of the needs-you glow, silenced under reduced motion", () => {
    const glow = css.match(/\.arrival-glow::before \{(.*?)\}/s)?.[1] ?? "";
    expect(glow).toContain("1.5px");
    expect(glow).toContain("92%");
    expect(glow).toContain("14px");
    expect(glow).toContain("60%");
    expect(glow).toContain("arrival-glow-once 2s ease-in-out 1");
    expect(glow).not.toContain("infinite");
    const cycle = css.slice(css.indexOf("@keyframes arrival-glow-once"));
    expect(cycle).toMatch(/opacity:\s*0\b/);
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    const reduced = css.slice(css.lastIndexOf("@media (prefers-reduced-motion: reduce)"));
    expect(reduced).toContain(".arrival-glow::before");
    expect(reduced).toContain("animation: none");
  });

  it("peaks an unread row's arrival at the needs-you ring and glow", () => {
    const peak = shadows(css.match(/\.needs-you-glow::after \{(.*?)\}/s)?.[1] ?? "");
    expect(peak.length).toBe(2);
    expect(shadows(css.match(/\.arrival-glow::before \{(.*?)\}/s)?.[1] ?? "")).toEqual(peak);
    expect(css).not.toMatch(/\.unread-ring\.arrival-glow::before[^{]*\{[^}]*box-shadow/);
  });

  it("rests the arrival glow invisible outside the animation", () => {
    const glow = css.match(/\.arrival-glow::before \{(.*?)\}/s)?.[1] ?? "";
    expect(glow).toMatch(/opacity:\s*0\b/);
  });
});
