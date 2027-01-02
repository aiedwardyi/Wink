// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { Action, Bot, useStore } from "@/state/store";

const store = vi.hoisted(() => ({ dispatch: null as ReturnType<typeof useStore>["dispatch"] | null, state: null as ReturnType<typeof useStore>["state"] | null, actions: [] as Action[] }));
vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  const { useMemo } = await import("react");
  return { ...actual, useStore: () => {
    const value = actual.useStore();
    const dispatch = useMemo(() => (action: Action) => {
      store.actions.push(action);
      value.dispatch(action);
    }, [value.dispatch]);
    store.dispatch = dispatch;
    store.state = value.state;
    return { ...value, dispatch };
  } };
});

import App from "./App";
import * as calls from "@/lib/live-call/active";
import { closeShow, showItem } from "@/lib/show-pane";
import { hasLanded, landStart } from "@/lib/start-flow";
import { SNAPSHOT_CACHE_KEY } from "@/state/snapshot-cache";
import { CHAT_SWITCH_PATH } from "@/lib/chat-switch-diag";

describe("desktop notification routing", () => {
  it.each(["bot", "room"])("selects a %s and switches its task once per click", async (kind) => {
    localStorage.setItem("omb-onboarding-done", "true");
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    vi.stubGlobal("EventSource", class { onmessage = null; close = vi.fn(); });
    type Target = { botId: string; threadId: string };
    const listeners = new Set<(target: Target) => void>();
    window.ogb = { onNotificationClick: (callback) => {
      listeners.add(callback);
      return () => { listeners.delete(callback); };
    } } as NonNullable<Window["ogb"]>;
    const focus = vi.spyOn(window, "focus").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(App)));
      await act(async () => store.dispatch!({
        type: "hydrate",
        bots: [{ id: "b1", name: "Scout", title: "", description: "", notifications: true, color: "blue", unread: false, threadId: "t-current", modelSelection: { instanceId: "inst", model: "m" }, messages: [], tasks: [{ threadId: "t-background", title: "Background", createdAt: 1 }] }],
        groups: [{ id: "g1", name: "Crew", threadId: "g-current", memberIds: ["b1"], bulletin: "", defaultResponder: { kind: "mentions" }, createdAt: 1, unread: false, messages: [], tasks: [{ threadId: "g-background", title: "Background", createdAt: 1 }] }],
        computerControl: {},
        sidebarOrder: { sectionOrder: [], itemOrder: {} },
      }));
      store.actions.length = 0;
      vi.mocked(fetch).mockClear();
      focus.mockClear();
      const target = { botId: "b1", threadId: kind === "bot" ? "t-background" : "g-background" };
      await act(async () => { for (const listener of listeners) listener(target); });
      const posts = vi.mocked(fetch).mock.calls.filter(([path, init]) => init?.method === "POST" && path !== CHAT_SWITCH_PATH);
      expect(posts.map(([path]) => path)).toEqual([kind === "bot" ? "/api/bots/b1/tasks/t-background" : "/api/groups/g1/tasks/g-background"]);
      expect(store.actions.filter((action) => action.type === "select")).toEqual([{ type: "select", id: kind === "bot" ? "b1" : "g1", reveal: true }]);
      expect(listeners.size).toBe(1);
      expect(focus).toHaveBeenCalledOnce();
    } finally {
      await act(async () => root.unmount());
      expect(listeners.size).toBe(0);
      host.remove();
      delete window.ogb;
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      localStorage.clear();
      store.dispatch = null;
      store.actions.length = 0;
    }
  });
});

describe("a tapped phone notification", () => {
  it.each(["link", "paired link", "creation"])("keeps the later chat and its draft after a slow %s", async (way) => {
    const bots: Bot[] = ["a", "b", "c"].map((id) => ({
      id, threadId: "t" + id, name: id, title: "", description: "", notifications: true, color: "blue", unread: false,
      modelSelection: { instanceId: "inst", model: "m" }, messages: [],
    }));
    const creating = way === "creation";
    const worker = new EventTarget();
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: worker });
    let made!: (answer: Response) => void;
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("EventSource", class { close = vi.fn(); });
    vi.stubGlobal("fetch", (path: string, init?: RequestInit) => new Promise<Response>((done) => {
      if (path === "/api/bots" && init?.method === "POST") made = done;
    }));
    history.replaceState(null, "", creating ? "/" : "/?bot=b&thread=" + (way === "link" ? "tb" : "b"));
    localStorage.setItem("omb-onboarding-done", "true");
    localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({ bots, groups: [], selectedId: "a" }));
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const load = () => act(async () => store.dispatch!({ type: "hydrate", bots, groups: [], computerControl: {}, sidebarOrder: { sectionOrder: [], itemOrder: {} } }));
    const box = () => host.querySelector<HTMLTextAreaElement>("[data-orbit-composer]")!;
    try {
      await act(async () => root.render(createElement(App)));
      if (creating) {
        await load();
        await act(async () => {
          store.dispatch!({ type: "connected", value: true });
          store.dispatch!({ type: "newBot" });
        });
        const submit = () => host.querySelector<HTMLButtonElement>('[aria-labelledby="create-bot-title"] [type="submit"]');
        await vi.waitFor(() => expect(submit()).toBeTruthy());
        await act(async () => submit()!.click());
        await act(async () => worker.dispatchEvent(new MessageEvent("message", { data: { type: "orbit-open", url: "/?bot=c&thread=tc" } })));
      } else {
        await act(async () => host.querySelector<HTMLElement>('[data-sidebar-row-id="c"] [role=button]')!.click());
      }
      expect(store.state!.selectedId).toBe("c");
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), "for c");
        box().dispatchEvent(new Event("input", { bubbles: true }));
      });
      if (creating) {
        await act(async () => made(Response.json({ bot: { ...bots[0], id: "new", threadId: "new" } })));
        expect(store.state!.bots.some((bot) => bot.id === "new")).toBe(true);
      } else await load();
      expect([store.state!.selectedId, box().value, location.search]).toEqual(["c", "for c", ""]);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      delete (navigator as { serviceWorker?: unknown }).serviceWorker;
      history.replaceState(null, "", "/");
      vi.unstubAllGlobals();
      localStorage.clear();
      sessionStorage.clear();
      store.actions.length = 0;
    }
  });

  it.each(["", "&call=Hello", "browser", "frozen"])("keeps the open conversation in place for a tap %s", async (call) => {
    localStorage.setItem("omb-onboarding-done", "true");
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const bots = [{ id: "b1", name: "Scout", title: "", description: "", notifications: true, color: "blue", unread: false, threadId: "t1", modelSelection: { instanceId: "inst", model: "m" }, messages: [{ id: "last", at: 1, role: "bot", kind: "text", text: "Here" }], hasMore: true }];
    vi.stubGlobal("fetch", vi.fn((url: string) => url.startsWith("/api/bots?")
      ? Promise.resolve(Response.json({ bots, groups: [], cursor: "s:1" }))
      : new Promise<Response>(() => {})));
    let stream: { onmessage: ((event: MessageEvent) => void) | null };
    vi.stubGlobal("EventSource", class {
      onmessage = null;
      close = vi.fn();
      constructor() { stream = this; }
    });
    const worker = new EventTarget();
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: worker });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(App)));
      await act(async () => stream.onmessage!(new MessageEvent("message", { data: JSON.stringify({ kind: "hello", resumed: false, cursor: "s:1" }) })));
      expect(store.state!.selectedId).toBe("b1");
      const before = store.state!.bots[0];
      const revealed = store.state!.revealed;
      store.actions.length = 0;
      vi.mocked(fetch).mockClear();
      const answer = vi.spyOn(calls, "answerFromStore").mockReturnValue(null);
      if (call === "frozen") {
        await act(async () => window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true })));
        await act(async () => worker.dispatchEvent(new MessageEvent("message", { data: { type: "orbit-open", url: "/?bot=b1&thread=t1&call=Hello" } })));
        const rings = () => answer.mock.calls.filter(([, next]) => next?.opener);
        expect.soft(rings()).toHaveLength(0);
        const moved = { ...bots[0], threadId: "t2", tasks: [{ threadId: "t1", title: "Scout", createdAt: 1 }] };
        await act(async () => stream.onmessage!(new MessageEvent("message", { data: JSON.stringify({ kind: "hello", resumed: true, cursor: "s:2" }) })));
        await act(async () => stream.onmessage!(new MessageEvent("message", { data: JSON.stringify({ kind: "bot", seq: 2, bot: moved }), lastEventId: "s:2" })));
        expect(vi.mocked(fetch).mock.calls.filter(([path]) => String(path).includes("/tasks/")).map(([path]) => path)).toEqual(["/api/bots/b1/tasks/t1"]);
        expect(rings()).toHaveLength(1);
        expect(rings()[0]![0].bots[0]!.threadId).toBe("t2");
        return;
      }
      if (call === "browser") {
        let click: (() => void) | undefined;
        vi.spyOn(document, "hasFocus").mockReturnValue(false);
        vi.stubGlobal("Notification", class {
          static permission = "granted";
          set onclick(open: () => void) { click = open; }
        });
        const notification = { title: "Ready", kind: "reply", botId: "b1", threadId: "t1" };
        await act(async () => stream.onmessage!(new MessageEvent("message", { data: JSON.stringify({ kind: "notify", notification }) })));
        expect(click).toBeDefined();
        await act(async () => click!());
      } else {
        await act(async () => worker.dispatchEvent(new MessageEvent("message", { data: { type: "orbit-open", url: `/?bot=b1&thread=t1${call}` } })));
      }
      expect(vi.mocked(fetch).mock.calls.filter(([path]) => String(path).includes("/tasks/"))).toEqual([]);
      expect(store.actions.filter(({ type }) => type === "select" || type === "switchTask")).toEqual([]);
      if (call === "&call=Hello") expect(answer.mock.calls.some(([, next]) => next?.opener === "Hello")).toBe(true);
      expect(store.state!.revealed).toBe(revealed);
      expect(store.state!.bots[0]).toBe(before);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      delete (navigator as { serviceWorker?: unknown }).serviceWorker;
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      localStorage.clear();
      store.dispatch = null;
      store.state = null;
      store.actions.length = 0;
    }
  });

  it.each(["menu", "bot details", "pane", "settings", "new bot", "new group", "palette"])("lands on its chat with the %s open over it", async (cover) => {
    localStorage.setItem("omb-onboarding-done", "true");
    localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({
      bots: ["b1", "b2"].map((id, at) => ({ id, threadId: `t${at + 1}`, name: id, messages: [], modelSelection: { instanceId: "inst", model: "m" } })),
      groups: [],
      selectedId: "b1",
    }));
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: query.includes("max-width") || query.includes("reduce"), media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }) as unknown as MediaQueryList);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    vi.stubGlobal("EventSource", class { onmessage = null; close = vi.fn(); });
    const worker = new EventTarget();
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: worker });
    const menu = () => document.querySelector("[data-phone-menu]")!.getAttribute("aria-expanded");
    const covers = () => ({
      menu: menu() === "true",
      details: Boolean(document.querySelector("[data-settings-panel]:not([data-closing])")),
      pane: Boolean(document.querySelector("aside.show-pane:not([data-closing])")),
      settings: store.state!.appSettingsOpen,
      newBot: store.state!.createBotOpen,
      newGroup: Boolean(document.querySelector("[role=dialog][aria-labelledby=group-wizard-title]")),
      palette: Boolean(document.querySelector('[role=dialog][aria-label="Command palette"]')),
    });
    const closed = new Set<string>();
    const closing = (event: Event) => closed.add(event.type);
    for (const type of ["orbit:close-model-picker", "orbit:close-message-menu"]) window.addEventListener(type, closing);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(App)));
      if (cover === "pane") await import("@/components/ShowPane");
      await act(async () => {
        if (cover === "menu") document.querySelector<HTMLElement>("[data-phone-menu]")!.click();
        else if (cover === "bot details") store.dispatch!({ type: "toggleSettings", open: true });
        else if (cover === "pane") showItem({ threadId: "t1", path: "C:\w\a.png", kind: "image" });
        else if (cover === "settings") store.dispatch!({ type: "toggleAppSettings", open: true });
        else if (cover === "new bot") store.dispatch!({ type: "newBot" });
        else if (cover === "palette") window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true }));
      });
      if (cover === "new group") {
        await act(async () => document.querySelector<HTMLElement>('button[aria-label="New or share"]')!.click());
        await act(async () => [...document.querySelectorAll<HTMLElement>("button")].find((each) => each.textContent === "New group")!.click());
        expect(covers().newGroup).toBe(true);
      }
      await vi.waitFor(() => expect(Object.values(covers())).toContain(true));
      closed.clear();
      await act(async () => worker.dispatchEvent(new MessageEvent("message", { data: { type: "orbit-open", url: "/?bot=b1&thread=t1" } })));
      await vi.waitFor(() => expect(covers()).toEqual({ menu: false, details: false, pane: false, settings: false, newBot: false, newGroup: false, palette: false }));
      expect(store.state!.selectedId).toBe("b1");
      expect([...closed].sort()).toEqual(["orbit:close-message-menu", "orbit:close-model-picker"]);
    } finally {
      for (const type of ["orbit:close-model-picker", "orbit:close-message-menu"]) window.removeEventListener(type, closing);
      await act(async () => root.unmount());
      closeShow();
      host.remove();
      delete (navigator as { serviceWorker?: unknown }).serviceWorker;
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      localStorage.clear();
      store.dispatch = null;
      store.state = null;
      store.actions.length = 0;
    }
  });

  it.each([["/?bot=b1&thread=b1", true], ["/?room=iris", false], ["/?bot=b2&thread=t2", false]])("keeps the question after the scan open when %s opened Wink", async (url, scan) => {
    localStorage.setItem("omb-onboarding-done", "true");
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const bots = ["b1", "b2"].map((id, at) => ({ id, threadId: `t${at + 1}`, name: id, messages: [], modelSelection: { instanceId: "inst", model: "m" } }));
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("iPhone");
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path.startsWith("/api/bots?")) return Response.json({ bots, groups: [], cursor: "s:1" });
      if (path.startsWith("/api/about-you?")) return Response.json({ startCard: "show" });
      return new Promise<Response>(() => {});
    }));
    let stream: { onmessage: ((event: MessageEvent) => void) | null };
    vi.stubGlobal("EventSource", class {
      onmessage = null;
      close = vi.fn();
      constructor() { stream = this; }
    });
    if (!scan) landStart("t1", "asked");
    window.history.replaceState({}, "", url);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(App)));
      await act(async () => stream.onmessage!(new MessageEvent("message", { data: JSON.stringify({ kind: "hello", resumed: false, cursor: "s:1" }) })));
      await vi.waitFor(() => expect(window.location.search).toBe(""));
      expect(hasLanded("t1")).toBe(true);
      if (url === "/?room=iris") {
        expect(store.state!.selectedId).toBe("joined:iris");
        await act(async () => store.dispatch!({ type: "select", id: "b1" }));
        await vi.waitFor(() => expect(host.querySelector("[data-start-row]")?.textContent).toContain("May I look at the file names?"));
      }
    } finally {
      await act(async () => root.unmount());
      host.remove();
      window.history.replaceState({}, "", "/");
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      localStorage.clear();
      store.dispatch = null;
      store.state = null;
      store.actions.length = 0;
    }
  });
});
