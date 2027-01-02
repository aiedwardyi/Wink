// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement, Profiler, useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { persistPreference } from "@/lib/i18n";
import { noteArrival, resetArrivalGlow } from "@/lib/arrival-glow";
import { useSearchFindSeed } from "@/lib/chat-find";
import { hapticTick } from "@/lib/phone-swipe";
import { EASE_STANDARD, MOTION_LARGE_MS } from "@/lib/motion";
import {
  SIDEBAR_COLLAPSED_KEY,
  SIDEBAR_COLLAPSED_SECTIONS_KEY,
  SIDEBAR_ORDER_KEY,
  SIDEBAR_SECTION_ORDER_KEY,
  SIDEBAR_SIDE_EVENT,
  SIDEBAR_SIDE_KEY,
  SIDEBAR_WIDTH_KEY,
  saveSidebarSide,
} from "@/lib/sidebar-preferences";
import { LONG_PRESS_MS, LONG_PRESS_SLOP, MENU_SLOP } from "@/lib/use-touch-drag";
import { usePhoneSwipe } from "@/lib/use-phone-swipe";
import { formatTime, StoreProvider, useStore, type Bot } from "@/state/store";
import { SNAPSHOT_CACHE_KEY } from "@/state/snapshot-cache";

import { ChatFindBar } from "./ChatFindBar";
import { ProfileFields } from "./ProfileFields";
import { compactSidebarModelLabel, Sidebar } from "./Sidebar";

vi.mock("@/lib/phone-swipe", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/phone-swipe")>()),
  hapticTick: vi.fn(),
  isPhone: () => true,
}));

vi.mock("@/lib/friends-chrome", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/friends-chrome")>()),
  showPhoneDrawerCollapse: vi.fn(() => true),
}));

class FakeEventSource {
  static current: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();

  constructor() {
    FakeEventSource.current = this;
  }
}

const bot = (id: string) => ({ id, threadId: `${id}-thread`, name: id, messages: [] });

function SeedTerminalAttention() {
  const { state, dispatch } = useStore();
  useEffect(() => {
    if (!state.bots.some((candidate) => candidate.id === "attention")) return;
    dispatch({
      type: "markTerminalAttention",
      botId: "attention",
      sessionId: "session-1",
      reason: "bell",
      receivedAt: 10,
    });
  }, [dispatch, state.bots.length]);
  return createElement(Sidebar, { open: false, onClose: () => {} });
}

function SeedTerminalPanes() {
  const { state, dispatch } = useStore();
  useEffect(() => {
    if (state.bots.length < 3) return;
    dispatch({
      type: "setTerminalPanes",
      panes: {},
      threads: {
        busy: [{ sessionId: "pane-busy", label: "AUDIT | Astra | high" }, { sessionId: "badge", label: "BADGE | Opus 5.5 | max" }, { sessionId: "blank", label: "" }],
        solo: [{ sessionId: "pane-solo", label: "SOLO | Luna | max" }], attention: [{ sessionId: "a1", label: "A1" }, { sessionId: "a2", label: "A2" }],
      },
    });
    dispatch({ type: "markTerminalAttention", botId: "attention", sessionId: "session-1", reason: "bell", receivedAt: 10 });
  }, [dispatch, state.bots.length]);
  return createElement(Sidebar, { open: false, onClose: () => {} });
}

/** Selects a bot (clearing its unread), then re-marks it unread the way an
 * incoming message would while it stays open - the badge must still skip it. */
function SelectThenMarkUnread({ id }: { id: string }) {
  const { state, dispatch } = useStore();
  const done = useRef(false);
  useEffect(() => {
    if (done.current || !state.bots.some((candidate) => candidate.id === id)) return;
    done.current = true;
    dispatch({ type: "select", id });
    dispatch({ type: "markUnread", botId: id });
  }, [dispatch, id, state.bots]);
  return createElement(Sidebar, { open: false, onClose: () => {} });
}

let storeDispatch: ReturnType<typeof useStore>["dispatch"] | null = null;
function SidebarWithDispatch() {
  storeDispatch = useStore().dispatch;
  return createElement(Sidebar, { open: false, onClose: () => {} });
}

function SidebarSettingsProbe() {
  const { state } = useStore();
  return createElement("div", null,
    createElement(Sidebar, { open: false, onClose: () => {} }),
    createElement("output", { "data-settings-section": true }, `${state.appSettingsSection}:${state.appSettingsOpen}`),
  );
}

// happy-dom drag events carry no dataTransfer, and the row handlers write to it.
const fire = (target: Element, type: string) => {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { getData: () => "", setData: () => {} } });
  target.dispatchEvent(event);
};

afterEach(() => {
  vi.useRealTimers();
  window.localStorage.removeItem(SIDEBAR_ORDER_KEY);
  window.localStorage.removeItem(SIDEBAR_SECTION_ORDER_KEY);
  window.localStorage.removeItem(SIDEBAR_COLLAPSED_SECTIONS_KEY);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Sidebar drag to reorder", () => {
  it("never revives a drag when a dragover lands after its dragend", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async (path: string) =>
      path === "/api/bots?messages=200"
        ? new Response(JSON.stringify({ bots: ["a", "b", "c"].map(bot), groups: [] }))
        : new Response(JSON.stringify({ error: "not in this test" }), { status: 404 })));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const rows = () => host.querySelectorAll('div[draggable="true"]');
    const dropLine = () => host.querySelector('[class~="h-0.5"]');
    try {
      await act(async () =>
        root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: false, onClose: () => {} }))),
      );
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
        lastEventId: "",
      }));
      await vi.waitFor(() => expect(rows()).toHaveLength(3));
      const [a, b, c] = rows();
      await act(async () => fire(a!, "dragstart"));
      await act(async () => fire(c!, "dragover"));
      expect(dropLine()).not.toBeNull();
      await act(async () => {
        fire(a!, "dragend");
        fire(b!, "dragover");
      });
      expect(dropLine()).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

describe("Sidebar bot section drag", () => {
  it("moves a bot across sections and keeps the saved section order", async () => {
    const scopedBot = (id: string, section: string) => ({ ...bot(id), section });
    const sectionGroup = {
      id: "group-a",
      threadId: "group-a-thread",
      name: "A group",
      memberIds: [],
      messages: [],
      section: "A",
    };
    const patchCalls: Array<{ path: string; body: unknown }> = [];
    window.localStorage.setItem(SIDEBAR_SECTION_ORDER_KEY, JSON.stringify(["section:B", "section:A"]));
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        if (path === "/api/bots?messages=200") {
          return new Response(JSON.stringify({
            bots: [scopedBot("a", "A"), scopedBot("b", "B")],
            groups: [sectionGroup],
          }));
        }
        if (path === "/api/bots/order") {
          const body = JSON.parse(String(init?.body)) as { botIds: string[] };
          patchCalls.push({ path, body });
          return new Response(JSON.stringify(body));
        }
        if (path === "/api/bots/a" && init?.method === "PATCH") {
          patchCalls.push({ path, body: JSON.parse(String(init.body)) });
          return new Response(JSON.stringify({ bot: { id: "a", section: "B" } }));
        }
        return new Response(JSON.stringify({ error: "not in this test" }), { status: 404 });
      }),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const botRows = () => host.querySelectorAll('[data-sidebar-row-kind="bot"][draggable="true"]');
    const sections = () => [...host.querySelectorAll("[data-sidebar-section-id]")].map((section) => section.getAttribute("data-sidebar-section-id"));
    try {
      await act(async () =>
        root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: false, onClose: () => {} }))),
      );
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
        lastEventId: "",
      }));
      await vi.waitFor(() => expect(botRows()).toHaveLength(2));
      const sectionB = host.querySelector('[data-sidebar-bot-drop-zone="B"]');
      const source = host.querySelector('[data-sidebar-row-kind="bot"][data-sidebar-row-id="a"]');
      expect(sectionB).not.toBeNull();
      expect(source).not.toBeNull();

      await act(async () => fire(source!, "dragstart"));
      await act(async () => fire(sectionB!, "dragover"));
      expect(host.querySelector("[data-sidebar-bot-drop-marker]")).not.toBeNull();
      await act(async () => fire(sectionB!, "drop"));
      await act(async () => fire(source!, "dragend"));

      expect(sections()).toEqual(["section:B", "section:A"]);
      expect(host.querySelector('[data-sidebar-section-id="section:B"]')?.textContent).toContain("a");
      await vi.waitFor(() => expect(patchCalls).toContainEqual({ path: "/api/bots/a", body: { section: "B" } }));
      expect(patchCalls.some(({ path }) => path === "/api/bots/order")).toBe(false);
      expect(JSON.parse(window.localStorage.getItem(SIDEBAR_ORDER_KEY) ?? "{}")).toMatchObject({
        sectionOrder: ["section:B", "unassigned", "section:A"],
        itemOrder: { "section:B": ["bot:b", "bot:a"] },
      });
    } finally {
      window.localStorage.removeItem(SIDEBAR_SECTION_ORDER_KEY);
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("reveals an empty Unassigned drop target while moving a row out of a section", async () => {
    const scopedBot = { ...bot("a"), section: "A" };
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        if (path === "/api/bots?messages=200") return new Response(JSON.stringify({ bots: [scopedBot], groups: [] }));
        if (path === "/api/bots/a" && init?.method === "PATCH") {
          return new Response(JSON.stringify({ bot: { ...scopedBot, section: "" } }));
        }
        return new Response(JSON.stringify({ error: "not in this test" }), { status: 404 });
      }),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: false, onClose: () => {} }))),
      );
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
        lastEventId: "",
      }));
      const source = await vi.waitFor(() => {
        const row = host.querySelector('[data-sidebar-row-kind="bot"][data-sidebar-row-id="a"]');
        expect(row).not.toBeNull();
        return row!;
      });
      expect(host.querySelector('[data-sidebar-item-drop-zone="unassigned"]')).toBeNull();
      await act(async () => fire(source, "dragstart"));
      const target = await vi.waitFor(() => {
        const section = host.querySelector('[data-sidebar-item-drop-zone="unassigned"]');
        expect(section).not.toBeNull();
        return section!;
      });
      await act(async () => fire(target, "dragover"));
      expect(host.querySelector("[data-sidebar-bot-drop-marker]")).not.toBeNull();
      await act(async () => fire(target, "drop"));
      await act(async () => fire(source, "dragend"));
      await vi.waitFor(() => expect(host.querySelector('[data-sidebar-section-id="unassigned"]')?.textContent).toContain("a"));
      await vi.waitFor(() => expect(JSON.parse(window.localStorage.getItem(SIDEBAR_ORDER_KEY) ?? "{}").itemOrder).toMatchObject({
        unassigned: ["bot:a"],
      }));
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

describe("Sidebar row time", () => {
  it("keeps hosted times visible and reveals other inactive times on hover or focus", () => {
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "SidebarConversations.tsx"), "utf8");
    const botTime = source.slice(source.indexOf("function BotListItem"), source.indexOf("function ArchivedBotsPanel"));
    const groupTime = source.slice(source.indexOf("function GroupListItem"), source.indexOf("type SidebarRowDrag"));
    for (const row of [botTime, groupTime]) {
      expect(row).not.toContain("group-hover:hidden");
      expect(row).not.toContain("group-focus-within:hidden");
      expect(row).toContain("@container/rowtext");
      expect(row).toContain("@max-[10rem]/rowtext:hidden!");
    }
    expect(botTime).toContain('!selected && "hidden group-hover:inline group-focus-within:inline"');
    expect(groupTime).toContain('!selected && !group.hosted && !joined && "hidden group-hover:inline group-focus-within:inline"');
    expect(groupTime).toContain('!group.hosted && !joined && "@max-[10rem]/rowtext:hidden!"');
    expect(botTime).toContain("min-w-0 flex-1 truncate");
    expect(botTime).toContain("overflow-hidden");
  });

  it.each(["en", "ko"] as const)("follows the %s UI language like the chat", async (locale) => {
    const at = new Date().setHours(1, 36, 0, 0);
    const a = { ...bot("a"), messages: [{ id: "m", role: "bot", kind: "text", text: "hi", at }], activeLeafId: "m" };
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async (path: string) =>
      new Response(JSON.stringify(path === "/api/bots?messages=200" ? { bots: [a], groups: [] } : {}), { status: path === "/api/bots?messages=200" ? 200 : 404 })));
    persistPreference(locale);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: false, onClose: () => {} }))));
      await act(async () => FakeEventSource.current!.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }), lastEventId: "" }));
      await vi.waitFor(() => expect(host.textContent).toContain(formatTime(at, locale)));
    } finally {
      persistPreference("en");
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

describe("Sidebar priority ordering", () => {
  it("promotes and demotes Pin and Chief without losing the saved section slot", async () => {
    const initialBots = [
      { ...bot("regular"), section: "Work", modelSelection: { instanceId: "", model: "" } },
      { ...bot("pinned"), section: "Work", pinned: true, modelSelection: { instanceId: "", model: "" } },
      { ...bot("chief"), section: "Personal", chiefOfStaff: true, modelSelection: { instanceId: "", model: "" } },
      { ...bot("both"), section: "Other", chiefOfStaff: true, pinned: true, modelSelection: { instanceId: "", model: "" } },
      { ...bot("other"), section: "Other", modelSelection: { instanceId: "", model: "" } },
    ];
    let serverBots = initialBots;
    const patches: Array<{ id: string; patch: Record<string, unknown> }> = [];
    window.localStorage.setItem(SIDEBAR_ORDER_KEY, JSON.stringify({
      sectionOrder: ["section:Work", "section:Personal", "section:Other", "unassigned"],
      itemOrder: {
        "section:Work": ["bot:regular", "bot:pinned"],
        "section:Personal": ["bot:chief"],
        "section:Other": ["bot:both", "bot:other"],
      },
    }));
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        if (path === "/api/bots?messages=200") return new Response(JSON.stringify({ bots: serverBots, groups: [] }));
        if (path.startsWith("/api/bots/") && init?.method === "PATCH") {
          const id = path.slice("/api/bots/".length);
          const patch = JSON.parse(String(init.body)) as Record<string, unknown>;
          patches.push({ id, patch });
          serverBots = serverBots.map((candidate) => candidate.id === id ? { ...candidate, ...patch } : candidate);
          return new Response(JSON.stringify({ bot: serverBots.find((candidate) => candidate.id === id) }));
        }
        return new Response(JSON.stringify({ error: "not in this test" }), { status: 404 });
      }),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const rowIds = () => [...host.querySelectorAll("[data-sidebar-row]")].map((row) => row.getAttribute("data-sidebar-row-id"));
    const menuButton = (label: string) =>
      [...document.body.querySelectorAll("[data-bot-menu] button")].find((button) => button.textContent === label);
    const choose = async (id: string, label: string) => {
      const row = host.querySelector(`[data-sidebar-row-id="${id}"]`)!;
      await act(async () => row.querySelector('[role="button"]')?.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 200, clientY: 200 }),
      ));
      const button = menuButton(label);
      expect(button).not.toBeUndefined();
      await act(async () => button?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    };
    try {
      await act(async () => root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: false, onClose: () => {} }))));
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
        lastEventId: "",
      }));
      await vi.waitFor(() => expect(rowIds()).toEqual(["chief", "both", "pinned", "regular", "other"]));
      expect(host.querySelectorAll('[data-sidebar-row-id="both"]')).toHaveLength(1);
      expect(host.querySelector('[data-sidebar-section-id="section:Other"]')?.textContent).toContain("other");
      expect(host.querySelector('[data-sidebar-section-id="section:Other"]')?.textContent).not.toContain("both");

      await choose("regular", "Pin to top");
      expect(rowIds()).toEqual(["chief", "both", "regular", "pinned", "other"]);
      expect(host.querySelector('[data-sidebar-priority-tier="pinned"]')?.textContent).toContain("regular");

      await choose("regular", "Make Chief of Staff");
      expect(rowIds()).toEqual(["regular", "chief", "both", "pinned", "other"]);
      expect(host.querySelector('[data-sidebar-priority-tier="chief"]')?.textContent).toContain("regular");

      await choose("regular", "Remove Chief of Staff");
      expect(rowIds()).toEqual(["chief", "both", "regular", "pinned", "other"]);
      await choose("regular", "Unpin");
      expect(rowIds()).toEqual(["chief", "both", "pinned", "regular", "other"]);
      expect(host.querySelector('[data-sidebar-section-id="section:Work"]')?.textContent).toContain("regular");
      await vi.waitFor(() => expect(serverBots.find((candidate) => candidate.id === "regular")).toMatchObject({
        pinned: false,
        chiefOfStaff: false,
      }));
      expect(patches.some(({ id }) => id === "regular")).toBe(true);
      expect(JSON.parse(window.localStorage.getItem(SIDEBAR_ORDER_KEY) ?? "{}").itemOrder).toMatchObject({
        "section:Work": ["bot:regular", "bot:pinned"],
      });
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("renders pinned rows full size and first, unpinned rows compact", async () => {
    const bots = ["a", "b", "c", "d", "e", "f", "g"].map((id) => ({
      ...bot(id),
      pinned: id === "c" || id === "f",
      modelSelection: { instanceId: "", model: "" },
    }));
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async (path: string) =>
      path === "/api/bots?messages=200"
        ? new Response(JSON.stringify({ bots, groups: [] }))
        : new Response(JSON.stringify({ error: "not in this test" }), { status: 404 }),
    ));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const rows = () => [...host.querySelectorAll("[data-sidebar-row]")];
    const avatarWidth = (row: Element) =>
      (row.querySelector("span.relative.shrink-0")!.firstElementChild as HTMLElement).style.width;
    try {
      await act(async () => root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: false, onClose: () => {} }))));
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
        lastEventId: "",
      }));
      await vi.waitFor(() => expect(rows()).toHaveLength(7));
      expect(rows().map((row) => row.getAttribute("data-sidebar-row-id"))).toEqual(["c", "f", "a", "b", "d", "e", "g"]);
      expect(rows().map(avatarWidth)).toEqual(["40px", "40px", "32px", "32px", "32px", "32px", "32px"]);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("keeps priority flags above regular rows during valid and invalid drags", async () => {
    const pinnedOne = { ...bot("pinned-one"), section: "Work", pinned: true, modelSelection: { instanceId: "", model: "" } };
    const regular = { ...bot("regular"), section: "Work", modelSelection: { instanceId: "", model: "" } };
    const pinnedTwo = { ...bot("pinned-two"), section: "Work", pinned: true, modelSelection: { instanceId: "", model: "" } };
    window.localStorage.setItem(SIDEBAR_ORDER_KEY, JSON.stringify({
      sectionOrder: ["section:Work", "unassigned"],
      itemOrder: { "section:Work": ["bot:pinned-one", "bot:regular", "bot:pinned-two"] },
    }));
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => path === "/api/bots?messages=200"
        ? new Response(JSON.stringify({ bots: [pinnedOne, regular, pinnedTwo], groups: [] }))
        : new Response(JSON.stringify({ error: "not in this test" }), { status: 404 })),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const rows = () => [...host.querySelectorAll("[data-sidebar-row]")];
    const rowIds = () => rows().map((row) => row.getAttribute("data-sidebar-row-id"));
    const dropMarker = () => host.querySelector("[data-sidebar-row-drop-marker]");
    try {
      await act(async () => root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: false, onClose: () => {} }))));
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
        lastEventId: "",
      }));
      await vi.waitFor(() => expect(rowIds()).toEqual(["pinned-one", "pinned-two", "regular"]));
      await act(async () => fire(rows()[2]!, "dragstart"));
      await act(async () => fire(rows()[0]!, "dragover"));
      expect(dropMarker()).toBeNull();
      await act(async () => fire(rows()[0]!, "drop"));
      await act(async () => fire(rows()[2]!, "dragend"));
      expect(rowIds()).toEqual(["pinned-one", "pinned-two", "regular"]);

      await act(async () => fire(rows()[0]!, "dragstart"));
      await act(async () => fire(rows()[1]!, "dragover"));
      expect(dropMarker()).not.toBeNull();
      await act(async () => fire(rows()[1]!, "drop"));
      await act(async () => fire(rows()[0]!, "dragend"));
      expect(rowIds()).toEqual(["pinned-two", "pinned-one", "regular"]);
      expect(JSON.parse(window.localStorage.getItem(SIDEBAR_ORDER_KEY) ?? "{}").itemOrder).toMatchObject({
        "section:Work": ["bot:pinned-two", "bot:regular", "bot:pinned-one"],
      });
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

describe("Sidebar layout controls with phone collapse restored", () => {
  it("toggles the persisted icon rail while restoring the saved labeled width", async () => {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, "0");
    window.localStorage.setItem(SIDEBAR_WIDTH_KEY, "360");
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) =>
        path === "/api/bots?messages=200"
          ? new Response(JSON.stringify({ bots: [bot("a")], groups: [] }))
          : new Response(JSON.stringify({ error: "not in this test" }), { status: 404 })),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const animate = vi.spyOn(HTMLElement.prototype, "animate").mockImplementation(() => new Animation());
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const motion = { duration: MOTION_LARGE_MS, easing: EASE_STANDARD };
    const calls = () => animate.mock.calls.map(([keyframes, options], i) => ({ el: animate.mock.contexts[i], keyframes, options }));
    try {
      await act(async () =>
        root.render(createElement(
          StoreProvider,
          null,
          createElement(Sidebar, { open: false, onClose: () => {} }),
          createElement("main"),
        )),
      );
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
        lastEventId: "",
      }));

      const toggle = () => host.querySelector('button[aria-label="Collapse sidebar to avatars"], button[aria-label="Expand sidebar"]');
      const view = host.querySelector("main")!;
      expect(toggle()).not.toBeNull();
      await act(async () => toggle()!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
      expect(window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY)).toBe("1");
      const aside = host.querySelector("aside")!;
      expect(aside.getAttribute("style")).toContain("width: 64px");
      expect(aside.className).not.toContain("transition-[width]");
      expect(calls().map(({ el }) => el)).not.toContain(aside);
      expect(calls()).toEqual([
        { el: expect.anything(), keyframes: [{ transform: "scaleX(1)" }, { transform: "scaleX(0)" }], options: { ...motion, fill: "forwards" } },
        { el: view, keyframes: [{ transform: "translateX(296px)" }, { transform: "none" }], options: motion },
      ]);

      animate.mockClear();
      await act(async () => toggle()!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
      expect(window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY)).toBe("0");
      expect(window.localStorage.getItem(SIDEBAR_WIDTH_KEY)).toBe("360");
      expect(aside.getAttribute("style")).toContain("width: 360px");
      // The view slides off the list, which is already its full width.
      expect(calls()).toEqual([
        { el: view, keyframes: [{ transform: "translateX(-296px)" }, { transform: "none" }], options: motion },
      ]);
    } finally {
      window.localStorage.removeItem(SIDEBAR_COLLAPSED_KEY);
      window.localStorage.removeItem(SIDEBAR_WIDTH_KEY);
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("reverses an interrupted toggle from the current edge and leaves overlays still", async () => {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, "0");
    window.localStorage.setItem(SIDEBAR_WIDTH_KEY, "360");
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) =>
        path === "/api/bots?messages=200"
          ? new Response(JSON.stringify({ bots: [bot("a")], groups: [] }))
          : new Response(JSON.stringify({ error: "not in this test" }), { status: 404 })),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const cancel = vi.fn();
    const halfway = () => ({ cancel, finished: new Promise<Animation>(() => {}), effect: { getComputedTiming: () => ({ progress: 0.5 }) } }) as unknown as Animation;
    const animate = vi.spyOn(HTMLElement.prototype, "animate").mockImplementation(halfway);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(createElement(
          StoreProvider,
          null,
          createElement(Sidebar, { open: false, onClose: () => {} }),
          createElement("main"),
          createElement("div", { style: { position: "fixed" } }),
        )),
      );
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
        lastEventId: "",
      }));

      const toggle = () => host.querySelector('button[aria-label="Collapse sidebar to avatars"], button[aria-label="Expand sidebar"]');
      const view = host.querySelector("main")!;
      await act(async () => toggle()!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
      expect(animate.mock.contexts.slice(1)).toEqual([view]);
      expect(animate.mock.calls[1]?.[0]).toEqual([{ transform: "translateX(296px)" }, { transform: "none" }]);

      animate.mockClear();
      await act(async () => toggle()!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
      expect(cancel).toHaveBeenCalledTimes(2);
      expect(animate.mock.contexts).toEqual([view]);
      expect(animate.mock.calls.map(([keyframes]) => keyframes)).toEqual([
        [{ transform: "translateX(-148px)" }, { transform: "none" }],
      ]);
    } finally {
      window.localStorage.removeItem(SIDEBAR_COLLAPSED_KEY);
      window.localStorage.removeItem(SIDEBAR_WIDTH_KEY);
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("slides both mobile arrows without animating layout or the chat", async () => {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, "0");
    window.localStorage.setItem(SIDEBAR_WIDTH_KEY, "360");
    vi.spyOn(window, "matchMedia").mockImplementation(() => ({ matches: false } as MediaQueryList));
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not in this test" }), { status: 404 })));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const cancel = vi.fn();
    const animate = vi.spyOn(HTMLElement.prototype, "animate").mockImplementation(() => ({
      cancel,
      effect: { getComputedTiming: () => ({ progress: 0.5 }) },
    }) as unknown as Animation);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const motion = { duration: MOTION_LARGE_MS, easing: EASE_STANDARD };
    try {
      await act(async () => root.render(createElement(
        StoreProvider,
        null,
        createElement(Sidebar, { open: true, onClose: () => {} }),
        createElement("main"),
      )));
      const aside = host.querySelector("aside")!;
      const toggle = () => host.querySelector('button[aria-label="Collapse sidebar to avatars"], button[aria-label="Expand sidebar"]')!;
      await act(async () => toggle().dispatchEvent(new MouseEvent("click", { bubbles: true })));
      expect(animate.mock.contexts).toEqual([aside]);
      expect(animate.mock.calls).toEqual([[
        [{ transform: "translateX(296px)" }, { transform: "translateX(0)" }], motion,
      ]]);
      const ghost = aside.querySelector<HTMLElement>('[aria-hidden][class*="left-full"]')!;
      expect(ghost.style.left).toBe("-296px");
      expect(ghost.style.width).toBe("296px");

      animate.mockClear();
      await act(async () => toggle().dispatchEvent(new MouseEvent("click", { bubbles: true })));
      expect(cancel).toHaveBeenCalledOnce();
      expect(animate.mock.contexts).toEqual([aside]);
      expect(animate.mock.calls).toEqual([[
        [{ transform: "translateX(-148px)" }, { transform: "translateX(0)" }], motion,
      ]]);
      expect(ghost.style.left).toBe("");
      expect(ghost.style.width).toBe("");

      animate.mockClear();
      vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
        matches: query === "(prefers-reduced-motion: reduce)",
      }) as MediaQueryList);
      await act(async () => toggle().dispatchEvent(new MouseEvent("click", { bubbles: true })));
      expect(animate).not.toHaveBeenCalled();
    } finally {
      window.localStorage.removeItem(SIDEBAR_COLLAPSED_KEY);
      window.localStorage.removeItem(SIDEBAR_WIDTH_KEY);
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("glides the chat over once when the list swaps sides, leaving the ghost on the side it left", async () => {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, "0");
    window.localStorage.setItem(SIDEBAR_WIDTH_KEY, "360");
    // SAFETY: Sidebar reads only .matches.
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: !query.includes("reduced-motion") } as MediaQueryList));
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1440);
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not in this test" }), { status: 404 })));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const animate = vi.spyOn(HTMLElement.prototype, "animate").mockImplementation(() => new Animation());
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const motion = { duration: MOTION_LARGE_MS, easing: EASE_STANDARD };
    const calls = () => animate.mock.calls.map(([keyframes, options], i) => ({ el: animate.mock.contexts[i], keyframes, options }));
    try {
      await act(async () => root.render(createElement(
        StoreProvider,
        null,
        createElement(Sidebar, { open: false, onClose: () => {} }),
        createElement("main"),
      )));
      const aside = host.querySelector("aside")!;
      const view = host.querySelector("main")!;
      const ghost = aside.querySelector<HTMLElement>('[aria-hidden][class*="left-full"]')!;
      animate.mockClear();

      await act(async () => saveSidebarSide("right"));
      expect(calls()).toEqual([
        { el: ghost, keyframes: [{ transform: "scaleX(1)" }, { transform: "scaleX(0)" }], options: { ...motion, fill: "forwards" } },
        { el: view, keyframes: [{ transform: "translateX(360px)" }, { transform: "none" }], options: motion },
      ]);
      expect([ghost.style.left, ghost.style.width, ghost.style.transformOrigin]).toEqual(["-1080px", "360px", "left"]);
      // order-last paints the list above the chat unless the chat is raised while it slides over it
      expect([view.style.zIndex, aside.style.isolation]).toEqual(["11", "isolate"]);

      animate.mockClear();
      await act(async () => saveSidebarSide("left"));
      expect(calls()).toEqual([
        { el: ghost, keyframes: [{ transform: "scaleX(1)" }, { transform: "scaleX(0)" }], options: { ...motion, fill: "forwards" } },
        { el: view, keyframes: [{ transform: "translateX(-360px)" }, { transform: "none" }], options: motion },
      ]);
      expect([ghost.style.left, ghost.style.width, ghost.style.transformOrigin]).toEqual(["1080px", "360px", "right"]);

      animate.mockClear();
      // SAFETY: Sidebar reads only .matches.
      vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: query.includes("reduced-motion") } as MediaQueryList));
      await act(async () => saveSidebarSide("right"));
      expect(animate).not.toHaveBeenCalled();
      expect([view.style.zIndex, aside.style.isolation, ghost.style.width]).toEqual(["", "", ""]);
    } finally {
      window.localStorage.removeItem(SIDEBAR_COLLAPSED_KEY);
      window.localStorage.removeItem(SIDEBAR_WIDTH_KEY);
      window.localStorage.removeItem(SIDEBAR_SIDE_KEY);
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("jumps the closed phone drawer to its new edge instead of sliding it across the chat", async () => {
    // SAFETY: Sidebar reads only .matches.
    vi.spyOn(window, "matchMedia").mockImplementation(() => ({ matches: false } as MediaQueryList));
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not in this test" }), { status: 404 })));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const slide = new Animation();
    const finish = vi.spyOn(slide, "finish").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(
        StoreProvider,
        null,
        createElement(Sidebar, { open: false, onClose: () => {} }),
        createElement("main"),
      )));
      const aside = host.querySelector("aside")!;
      vi.spyOn(aside, "getAnimations").mockReturnValue([slide]);
      await act(async () => saveSidebarSide("right"));
      expect(aside.className).toContain("max-md:translate-x-full");
      expect(finish).toHaveBeenCalledOnce();
    } finally {
      window.localStorage.removeItem(SIDEBAR_SIDE_KEY);
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("mirrors the mobile arrows on the right, leaving the ghost past the drawer's right edge", async () => {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, "0");
    window.localStorage.setItem(SIDEBAR_WIDTH_KEY, "360");
    window.localStorage.setItem(SIDEBAR_SIDE_KEY, "right");
    vi.spyOn(window, "matchMedia").mockImplementation(() => ({ matches: false } as MediaQueryList));
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not in this test" }), { status: 404 })));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const cancel = vi.fn();
    const animate = vi.spyOn(HTMLElement.prototype, "animate").mockImplementation(() => ({
      cancel,
      effect: { getComputedTiming: () => ({ progress: 0.5 }) },
    }) as unknown as Animation);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const motion = { duration: MOTION_LARGE_MS, easing: EASE_STANDARD };
    try {
      await act(async () => root.render(createElement(
        StoreProvider,
        null,
        createElement(Sidebar, { open: true, onClose: () => {} }),
        createElement("main"),
      )));
      const aside = host.querySelector("aside")!;
      const toggle = () => host.querySelector('button[aria-label="Collapse sidebar to avatars"], button[aria-label="Expand sidebar"]')!;
      await act(async () => toggle().dispatchEvent(new MouseEvent("click", { bubbles: true })));
      expect(animate.mock.contexts).toEqual([aside]);
      expect(animate.mock.calls).toEqual([[
        [{ transform: "translateX(-296px)" }, { transform: "translateX(0)" }], motion,
      ]]);
      const ghost = aside.querySelector<HTMLElement>('[aria-hidden][class*="left-full"]')!;
      expect(ghost.style.left).toBe("");
      expect(ghost.style.width).toBe("296px");

      animate.mockClear();
      await act(async () => toggle().dispatchEvent(new MouseEvent("click", { bubbles: true })));
      expect(cancel).toHaveBeenCalledOnce();
      expect(animate.mock.calls).toEqual([[
        [{ transform: "translateX(148px)" }, { transform: "translateX(0)" }], motion,
      ]]);
    } finally {
      window.localStorage.removeItem(SIDEBAR_COLLAPSED_KEY);
      window.localStorage.removeItem(SIDEBAR_WIDTH_KEY);
      window.localStorage.removeItem(SIDEBAR_SIDE_KEY);
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("never animates a drag resize or reduced motion", async () => {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, "0");
    window.localStorage.setItem(SIDEBAR_WIDTH_KEY, "360");
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not in this test" }), { status: 404 })));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const animate = vi.spyOn(HTMLElement.prototype, "animate").mockImplementation(() => new Animation());
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const aside = () => host.querySelector("aside")!;
    try {
      await act(async () =>
        root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: false, onClose: () => {} }), createElement("main"))),
      );
      const handle = host.querySelector<HTMLElement>("[data-sidebar-resize]")!;
      handle.setPointerCapture = () => {};
      handle.releasePointerCapture = () => {};
      const pointer = (type: string, clientX: number) =>
        act(async () => handle.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX, pointerId: 1 })));
      await pointer("pointerdown", 360);
      await pointer("pointermove", 300);
      await pointer("pointerup", 300);
      expect(aside().getAttribute("style")).toContain("width: 300px");
      expect(animate).not.toHaveBeenCalled();

      const matchMedia = window.matchMedia.bind(window);
      vi.spyOn(window, "matchMedia").mockImplementation((query) =>
        query === "(prefers-reduced-motion: reduce)" ? ({ matches: true } as MediaQueryList) : matchMedia(query));
      const toggle = host.querySelector('button[aria-label="Collapse sidebar to avatars"]')!;
      await act(async () => toggle.dispatchEvent(new MouseEvent("click", { bubbles: true })));
      expect(aside().getAttribute("style")).toContain("width: 64px");
      expect(animate).not.toHaveBeenCalled();
    } finally {
      window.localStorage.removeItem(SIDEBAR_COLLAPSED_KEY);
      window.localStorage.removeItem(SIDEBAR_WIDTH_KEY);
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it.each([
    ["pointerup off the handle", () => window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1 })), "300"],
    ["pointercancel off the handle", () => window.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 1 })), "360"],
    ["lost pointer capture", () => document.querySelector("[data-sidebar-resize]")!.dispatchEvent(new Event("lostpointercapture", { bubbles: true })), "300"],
    ["window blur", () => window.dispatchEvent(new Event("blur")), "300"],
    ["Escape", () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })), "360"],
  ])("ends a drag on %s and frees the cursor", async (_name, end, saved) => {
    vi.spyOn(HTMLElement.prototype, "animate").mockImplementation(() => new Animation());
    window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, "0");
    window.localStorage.setItem(SIDEBAR_WIDTH_KEY, "360");
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not in this test" }), { status: 404 })));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: false, onClose: () => {} }), createElement("main"))),
      );
      const handle = host.querySelector<HTMLElement>("[data-sidebar-resize]")!;
      handle.setPointerCapture = () => {};
      handle.releasePointerCapture = () => {};
      const pointer = (type: string, clientX: number) =>
        act(async () => handle.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX, pointerId: 1 })));
      await pointer("pointerdown", 360);
      await pointer("pointermove", 300);
      expect(document.body.style.cursor).toBe("col-resize");
      await act(async () => end());
      expect(document.body.style.cursor).toBe("");
      expect(document.body.style.userSelect).toBe("");
      expect(window.localStorage.getItem(SIDEBAR_WIDTH_KEY)).toBe(saved);
      await pointer("pointermove", 200);
      expect(host.querySelector("aside")!.getAttribute("style")).toContain(`width: ${saved}px`);
    } finally {
      window.localStorage.removeItem(SIDEBAR_COLLAPSED_KEY);
      window.localStorage.removeItem(SIDEBAR_WIDTH_KEY);
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it.each(["comfortable", "icons"])("opens Account from the %s profile row and General from the gear", async (density) => {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, density === "icons" ? "1" : "0");
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path === "/api/bots?messages=200") return Response.json({ bots: [], groups: [] });
      if (path === "/api/config") return Response.json({ composio: { configured: false }, profile: { name: "Edward" } });
      return Response.json({ error: "not in this test" }, { status: 404 });
    }));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(StoreProvider, null, createElement(SidebarSettingsProbe))));
      const row = host.querySelector("[data-sidebar-profile-row]")!;
      const profile = row.querySelector("button")!;
      if (density === "icons") {
        expect(profile.getAttribute("aria-label")).toBe("Account");
        expect(profile.getAttribute("title")).toBe("Account");
      }
      await act(async () => profile.click());
      expect(host.querySelector("output")?.textContent).toBe("account:true");
      if (density === "comfortable") {
        await act(async () => row.querySelector(".lucide-settings")!.closest("button")!.click());
        expect(host.querySelector("output")?.textContent).toBe("general:true");
      }
    } finally {
      await act(async () => root.unmount());
      host.remove();
      window.localStorage.removeItem(SIDEBAR_COLLAPSED_KEY);
    }
  });

  it("shows the profile picture in the footer and falls back to initials when it fails", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path === "/api/bots?messages=200") return Response.json({ bots: [], groups: [] });
      if (path === "/api/config") return Response.json({ composio: { configured: false }, profile: { name: "Ada Lovelace", email: "", avatarUrl: "/api/attachments/ada.png" } });
      return Response.json({ error: "not in this test" }, { status: 404 });
    }));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(StoreProvider, null, createElement(SidebarSettingsProbe))));
      await act(async () => FakeEventSource.current!.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }), lastEventId: "" }));
      const row = host.querySelector("[data-sidebar-profile-row]")!;
      await vi.waitFor(() => expect(row.querySelector("img")).not.toBeNull());
      const image = row.querySelector("img")!;
      expect(image.getAttribute("src")).toBe("/api/attachments/ada.png");
      expect(row.textContent).not.toContain("AL");
      await act(async () => image.dispatchEvent(new Event("error")));
      expect(row.querySelector("img")).toBeNull();
      expect(row.textContent).toContain("AL");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("holds a quiet placeholder in the footer, never a ? photo, until the profile loads", async () => {
    let answer!: (response: Response) => void;
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path === "/api/bots?messages=200") return Response.json({ bots: [], groups: [] });
      if (path === "/api/config") return new Promise<Response>((resolve) => { answer = resolve; });
      return Response.json({ error: "not in this test" }, { status: 404 });
    }));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(StoreProvider, null, createElement(SidebarSettingsProbe))));
      await act(async () => FakeEventSource.current!.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }), lastEventId: "" }));
      const row = host.querySelector("[data-sidebar-profile-row]")!;
      await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
      expect(row.textContent).not.toContain("?");
      expect(row.textContent).not.toContain("You");
      await act(async () => answer(Response.json({ composio: { configured: false }, profile: { name: "Ada Lovelace", email: "" } })));
      await vi.waitFor(() => expect(row.textContent).toContain("Ada Lovelace"));
      expect(row.textContent).toContain("AL");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("paints the last profile in the footer while the config is still on its way", async () => {
    window.localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({ bots: [], groups: [], selectedId: "", profile: { name: "Ada Lovelace", email: "", avatarUrl: "/api/attachments/ada.png" } }));
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(StoreProvider, null, createElement(SidebarSettingsProbe))));
      const row = host.querySelector("[data-sidebar-profile-row]")!;
      expect(row.querySelector(".animate-pulse")).toBeNull();
      expect(row.querySelector("img")?.getAttribute("src")).toBe("/api/attachments/ada.png");
      expect(row.textContent).toContain("Ada Lovelace");
    } finally {
      await act(async () => root.unmount());
      host.remove();
      window.localStorage.removeItem(SNAPSHOT_CACHE_KEY);
    }
  });

  it("keeps the loaded profile for the next launch", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path === "/api/bots?messages=200") return Response.json({ bots: [], groups: [] });
      if (path === "/api/config") return Response.json({ composio: { configured: false }, profile: { name: "Ada Lovelace", email: "", avatarUrl: "/api/attachments/ada.png" } });
      return Response.json({ error: "not in this test" }, { status: 404 });
    }));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(StoreProvider, null, createElement(SidebarSettingsProbe))));
      await act(async () => FakeEventSource.current!.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }), lastEventId: "" }));
      await vi.waitFor(() => expect(host.querySelector("[data-sidebar-profile-row] img")).not.toBeNull());
      window.dispatchEvent(new Event("pagehide"));
      expect(JSON.parse(window.localStorage.getItem(SNAPSHOT_CACHE_KEY)!).profile).toEqual({ name: "Ada Lovelace", email: "", avatarUrl: "/api/attachments/ada.png" });
    } finally {
      await act(async () => root.unmount());
      host.remove();
      window.localStorage.removeItem(SNAPSHOT_CACHE_KEY);
    }
  });

  it("falls back to initials in the footer after Remove Photo", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const profile = { name: "Ada Lovelace", email: "", avatarUrl: "/api/attachments/ada.png" };
    vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/api/bots?messages=200") return Response.json({ bots: [], groups: [] });
      if (path === "/api/config" && init?.method === "PUT") return Response.json({ composio: { configured: false }, profile: { ...profile, avatarUrl: "" } });
      if (path === "/api/config") return Response.json({ composio: { configured: false }, profile });
      return Response.json({ error: "not in this test" }, { status: 404 });
    }));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(StoreProvider, null, createElement(SidebarSettingsProbe), createElement(ProfileFields))));
      await act(async () => FakeEventSource.current!.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }), lastEventId: "" }));
      const row = host.querySelector("[data-sidebar-profile-row]")!;
      await vi.waitFor(() => expect(row.querySelector("img")).not.toBeNull());
      const remove = [...host.querySelectorAll("button")].find((button) => button.textContent === "Remove Photo")!;
      await act(async () => remove.click());
      await vi.waitFor(() => expect(row.querySelector("img")).toBeNull());
      expect(row.textContent).toContain("AL");
      expect([...host.querySelectorAll("button")].some((button) => button.textContent === "Remove Photo")).toBe(false);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("keeps the update control in the footer rail and uses the tighter labeled row geometry", () => {
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "Sidebar.tsx"), "utf8");
    const conversations = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "SidebarConversations.tsx"), "utf8");
    const footer = source.slice(source.indexOf("{/* Footer */}"), source.indexOf("{menuPresence.value &&"));
    expect(footer).toContain("data-sidebar-update");
    expect(footer).toContain("<UpdateButton />");
    const profileRow = footer.indexOf("data-sidebar-profile-row");
    const expandedUpdate = footer.lastIndexOf("data-sidebar-update");
    const profileButton = footer.indexOf('dispatch({ type: "toggleAppSettings", open: true, section: "account" })', profileRow);
    expect(profileButton).toBeGreaterThan(-1);
    expect(profileButton).toBeLessThan(expandedUpdate);
    expect(footer).toContain("overflow-x-hidden");
    expect(footer).not.toContain("border-t");
    expect(conversations).toContain("density === \"compact\" ? 32 : 40");
    expect(conversations).toContain("gap-2 px-3 py-1.5 pr-12");
    expect(source).toContain("min-w-0 flex-1 overflow-x-hidden overflow-y-auto");
  });

  it("reorders named sections with a keyboard fallback and persists the order", async () => {
    window.localStorage.removeItem(SIDEBAR_SECTION_ORDER_KEY);
    const work = { ...bot("work"), section: "Work" };
    const personal = { ...bot("personal"), section: "Personal" };
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) =>
        path === "/api/bots?messages=200"
          ? new Response(JSON.stringify({ bots: [work, personal], groups: [] }))
          : new Response(JSON.stringify({ error: "not in this test" }), { status: 404 })),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const sectionOrder = () =>
      [...host.querySelectorAll("[data-sidebar-section-id]")].map((section) => section.getAttribute("data-sidebar-section-id"));
    const sectionTransfer = {
      effectAllowed: "none",
      dropEffect: "none",
      setData: vi.fn(),
      getData: vi.fn(() => "section:Work"),
    };
    const fireWithTransfer = (target: Element, type: string, clientY = 0) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, "dataTransfer", { value: sectionTransfer });
      Object.defineProperty(event, "clientY", { value: clientY });
      target.dispatchEvent(event);
    };
    try {
      await act(async () =>
        root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: false, onClose: () => {} }))),
      );
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
        lastEventId: "",
      }));
      await vi.waitFor(() => expect(sectionOrder()).toEqual(["section:Work", "section:Personal"]));

      const workHandle = host.querySelector('[data-sidebar-section-id="section:Work"] [data-sidebar-section-handle]');
      expect(workHandle?.getAttribute("aria-keyshortcuts")).toContain("Alt+ArrowDown");
      expect(host.querySelector('[data-sidebar-section-grip]')).toBeNull();
      await act(async () => workHandle?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true })));
      expect(sectionOrder()).toEqual(["section:Personal", "section:Work"]);
      expect(window.localStorage.getItem(SIDEBAR_SECTION_ORDER_KEY)).toBe(
        JSON.stringify(["section:Personal", "section:Work"]),
      );

      const personalHeader = host.querySelector('[data-sidebar-section-id="section:Personal"] [data-sidebar-section-header]');
      const workHeader = host.querySelector('[data-sidebar-section-id="section:Work"] [data-sidebar-section-handle]');
      await act(async () => fireWithTransfer(workHeader!, "dragstart"));
      await act(async () => fireWithTransfer(personalHeader!, "dragover", -1));
      await act(async () => fireWithTransfer(personalHeader!, "drop", -1));
      expect(sectionOrder()).toEqual(["section:Work", "section:Personal"]);
    } finally {
      window.localStorage.removeItem(SIDEBAR_SECTION_ORDER_KEY);
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("mirrors the aside border, resize handle, and toggle icon to the right and reacts live to a settings change", async () => {
    window.localStorage.setItem(SIDEBAR_SIDE_KEY, "right");
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not in this test" }), { status: 404 })));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: false, onClose: () => {} }))),
      );
      const aside = host.querySelector("aside")!;
      const handle = host.querySelector<HTMLElement>("[data-sidebar-resize]")!;
      expect(aside.className).toContain("md:order-last");
      expect(aside.className).toContain("md:border-l");
      expect(handle.className).toContain("left-0");
      expect(handle.className).not.toContain("right-0");
      expect(host.querySelector('svg[class*="panel-right-close"]')).not.toBeNull();

      window.localStorage.setItem(SIDEBAR_SIDE_KEY, "left");
      await act(async () => window.dispatchEvent(new Event(SIDEBAR_SIDE_EVENT)));
      expect(aside.className).not.toContain("md:order-last");
      expect(handle.className).toContain("right-0");
      expect(host.querySelector('svg[class*="panel-left-close"]')).not.toBeNull();
    } finally {
      window.localStorage.removeItem(SIDEBAR_SIDE_KEY);
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("anchors the phone drawer to the right and slides it in from the right when the side is right", async () => {
    window.localStorage.setItem(SIDEBAR_SIDE_KEY, "right");
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not in this test" }), { status: 404 })));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: false, onClose: () => {} }))),
      );
      const aside = host.querySelector("aside")!;
      expect(aside.className).toContain("max-md:right-0");
      expect(aside.className).not.toContain("max-md:left-0");
      expect(aside.className).toContain("max-md:translate-x-full");
      expect(aside.className).not.toContain("max-md:-translate-x-full");
      expect(aside.className).toContain("max-md:border-l");
      expect(aside.className).toContain("max-md:border-r-0");
    } finally {
      window.localStorage.removeItem(SIDEBAR_SIDE_KEY);
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("leaves the phone drawer on the left, sliding from the left, when the side is left", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not in this test" }), { status: 404 })));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: false, onClose: () => {} }))),
      );
      const aside = host.querySelector("aside")!;
      expect(aside.className).toContain("max-md:left-0");
      expect(aside.className).not.toContain("max-md:right-0");
      expect(aside.className).toContain("max-md:-translate-x-full");
      expect(aside.className).not.toContain("max-md:border-l");
      expect(aside.className).not.toContain("max-md:border-r-0");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("badges the collapsed reopen button, excluding the open chat, hidden bots, and terminals", async () => {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, "1");
    const bots = [
      { ...bot("a"), unread: true },
      { ...bot("b"), unread: true },
      { ...bot("hidden"), unread: true, hidden: true },
    ];
    const groups = [{ id: "g1", threadId: "g1-thread", name: "Room", memberIds: ["a", "b"], messages: [], unread: true }];
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) =>
        path === "/api/bots?messages=200"
          ? new Response(JSON.stringify({ bots, groups }))
          : new Response(JSON.stringify({ error: "not in this test" }), { status: 404 })),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(createElement(StoreProvider, null, createElement(SelectThenMarkUnread, { id: "a" }))),
      );
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
        lastEventId: "",
      }));
      // "a" is the open chat (re-marked unread) and "hidden" is archived - only "b" and "g1" count.
      const badge = await vi.waitFor(() => {
        const el = host.querySelector("[data-sidebar-collapsed-unread]");
        expect(el).not.toBeNull();
        return el!;
      });
      expect(badge.textContent).toBe("2");
    } finally {
      window.localStorage.removeItem(SIDEBAR_COLLAPSED_KEY);
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("hides the collapsed badge at zero unread and expanded", async () => {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, "0");
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) =>
        path === "/api/bots?messages=200"
          ? new Response(JSON.stringify({ bots: [{ ...bot("a"), unread: true }], groups: [] }))
          : new Response(JSON.stringify({ error: "not in this test" }), { status: 404 })),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: false, onClose: () => {} }))),
      );
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
        lastEventId: "",
      }));
      expect(host.querySelector("[data-sidebar-collapsed-unread]")).toBeNull();
    } finally {
      window.localStorage.removeItem(SIDEBAR_COLLAPSED_KEY);
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("caps the collapsed badge at 9+", async () => {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, "1");
    const bots = Array.from({ length: 12 }, (_, i) => ({ ...bot(`b${i}`), unread: true }));
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) =>
        path === "/api/bots?messages=200"
          ? new Response(JSON.stringify({ bots, groups: [] }))
          : new Response(JSON.stringify({ error: "not in this test" }), { status: 404 })),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: false, onClose: () => {} }))),
      );
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
        lastEventId: "",
      }));
      const badge = await vi.waitFor(() => {
        const el = host.querySelector("[data-sidebar-collapsed-unread]");
        expect(el).not.toBeNull();
        return el!;
      });
      expect(badge.textContent).toBe("9+");
    } finally {
      window.localStorage.removeItem(SIDEBAR_COLLAPSED_KEY);
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

describe("Sidebar section collapse", () => {
  const scoped = (id: string, section: string, extra: object = {}) => ({ ...bot(id), section, ...extra });
  const mount = async (bots: object[], patched: Array<{ path: string; body: unknown }> = []) => {
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        if (path === "/api/bots?messages=200") return new Response(JSON.stringify({ bots, groups: [] }));
        if (init?.method === "PATCH" && path.startsWith("/api/bots/")) {
          const body = JSON.parse(String(init.body)) as object;
          patched.push({ path, body });
          return new Response(JSON.stringify({ bot: { id: path.slice("/api/bots/".length), ...body } }));
        }
        return new Response(JSON.stringify({ error: "not in this test" }), { status: 404 });
      }),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(createElement(StoreProvider, null, createElement(SidebarWithDispatch))));
    await act(async () => FakeEventSource.current!.onmessage?.({
      data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
      lastEventId: "",
    }));
    await vi.waitFor(() => expect(host.querySelectorAll('[data-sidebar-row-kind="bot"]').length).toBeGreaterThan(0));
    const unmount = async () => {
      await act(async () => root.unmount());
      host.remove();
    };
    return { host, unmount };
  };
  const shownBots = (host: HTMLElement, section: string) =>
    [...host.querySelectorAll(`[data-sidebar-section-id="${section}"] [data-sidebar-row-kind="bot"]`)]
      .map((row) => row.getAttribute("data-sidebar-row-id"));
  const header = (host: HTMLElement, section: string) =>
    host.querySelector<HTMLButtonElement>(`[data-sidebar-section-id="${section}"] [data-sidebar-section-header] button`);
  const count = (host: HTMLElement, section: string) =>
    host.querySelector(`[data-sidebar-section-id="${section}"] [data-sidebar-section-count]`)?.textContent ?? null;
  const unreadBadge = (host: HTMLElement, section: string) =>
    host.querySelector(`[data-sidebar-section-id="${section}"] [data-sidebar-section-unread]`)?.textContent ?? null;
  const select = (id: string) => act(async () => storeDispatch!({ type: "select", id }));

  it("toggles on click with a hidden count and unread badge, persisting by section id", async () => {
    const { host, unmount } = await mount([
      bot("u1"),
      scoped("w1", "Work"),
      scoped("w2", "Work", { unread: true }),
      scoped("w3", "Work"),
    ]);
    try {
      await select("u1");
      const work = header(host, "section:Work")!;
      expect(work.getAttribute("aria-expanded")).toBe("true");
      expect(count(host, "section:Work")).toBeNull();

      await act(async () => work.click());
      expect(work.getAttribute("aria-expanded")).toBe("false");
      expect(shownBots(host, "section:Work")).toEqual([]);
      expect(count(host, "section:Work")).toBe("· 3");
      expect(unreadBadge(host, "section:Work")).toBe("1");
      expect(work.getAttribute("aria-label")).toBe("Work, 3 hidden, 1 unread");
      expect(shownBots(host, "unassigned")).toEqual(["u1"]);
      expect(JSON.parse(window.localStorage.getItem(SIDEBAR_COLLAPSED_SECTIONS_KEY)!)).toEqual(["section:Work"]);

      await act(async () => work.click());
      expect(work.getAttribute("aria-expanded")).toBe("true");
      expect(shownBots(host, "section:Work")).toEqual(["w1", "w2", "w3"]);
      expect(unreadBadge(host, "section:Work")).toBeNull();
      expect(JSON.parse(window.localStorage.getItem(SIDEBAR_COLLAPSED_SECTIONS_KEY)!)).toEqual([]);
    } finally {
      await unmount();
    }
  });

  it("never toggles from a header drag", async () => {
    const { host, unmount } = await mount([bot("u1"), scoped("w1", "Work")]);
    try {
      const work = header(host, "section:Work")!;
      await act(async () => {
        fire(work, "dragstart");
        fire(work, "dragend");
        work.click();
      });
      expect(work.getAttribute("aria-expanded")).toBe("true");
      await act(async () => {
        work.dispatchEvent(new Event("pointerdown", { bubbles: true }));
        work.click();
      });
      expect(work.getAttribute("aria-expanded")).toBe("false");
    } finally {
      await unmount();
    }
  });

  it("restores saved collapse, ignores stale ids, keeps the selected bot, and shows all matches while searching", async () => {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_SECTIONS_KEY, JSON.stringify(["section:Work", "section:Gone"]));
    const { host, unmount } = await mount([bot("u1"), scoped("w1", "Work"), scoped("w2", "Work"), scoped("w3", "Work")]);
    try {
      await select("w2");
      expect(shownBots(host, "section:Work")).toEqual(["w2"]);
      expect(count(host, "section:Work")).toBe("· 2");

      const search = host.querySelector<HTMLInputElement>('input[placeholder="Search"]')!;
      const type = (value: string) => act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(search, value);
        search.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await type("w");
      expect(shownBots(host, "section:Work")).toEqual(["w1", "w2", "w3"]);
      expect(header(host, "section:Work")).toBeNull();
      await type("");
      expect(shownBots(host, "section:Work")).toEqual(["w2"]);

      await act(async () => header(host, "unassigned")!.click());
      expect(JSON.parse(window.localStorage.getItem(SIDEBAR_COLLAPSED_SECTIONS_KEY)!)).toEqual(["section:Work", "unassigned"]);
    } finally {
      await unmount();
    }
  });

  it("hides collapsed-section bots in the icon rail, keeps the selected one, and counts their unread", async () => {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_SECTIONS_KEY, JSON.stringify(["section:Work"]));
    window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, "1");
    vi.spyOn(HTMLElement.prototype, "animate").mockImplementation(() => new Animation());
    const { host, unmount } = await mount([
      bot("u1"),
      scoped("w1", "Work"),
      scoped("w2", "Work", { unread: true }),
      scoped("w3", "Work"),
    ]);
    try {
      await select("w3");
      expect(host.querySelector("[data-sidebar-section-header]")).toBeNull();
      expect(shownBots(host, "section:Work")).toEqual(["w3"]);
      expect(shownBots(host, "unassigned")).toEqual(["u1"]);
      expect(host.querySelector("[data-sidebar-collapsed-unread]")?.textContent).toBe("1");

      await select("u1");
      expect(shownBots(host, "section:Work")).toEqual([]);

      await act(async () => host.querySelector<HTMLButtonElement>('button[title="Expand sidebar"]')!.click());
      expect(header(host, "section:Work")!.getAttribute("aria-expanded")).toBe("false");
      expect(shownBots(host, "section:Work")).toEqual([]);
      expect(count(host, "section:Work")).toBe("· 3");
    } finally {
      window.localStorage.removeItem(SIDEBAR_COLLAPSED_KEY);
      await unmount();
    }
  });

  it("hides the Others header without pins, a Chief, or another section", async () => {
    const { host, unmount } = await mount([bot("u1"), bot("u2")]);
    try {
      expect(shownBots(host, "unassigned")).toEqual(["u1", "u2"]);
      expect(header(host, "unassigned")).toBeNull();
      expect(host.textContent).not.toContain("Others");
    } finally {
      await unmount();
    }
  });

  it.each(["pinned", "chiefOfStaff"] as const)("shows Others on %s and restores its saved collapse when priority returns", async (priority) => {
    const { host, unmount } = await mount([bot("u1"), bot("u2"), bot("u3")]);
    const setPriority = (value: boolean) => act(async () => {
      storeDispatch!({ type: "updateBot", botId: "u1", patch: { [priority]: value } });
    });
    try {
      await select("u1");
      expect(header(host, "unassigned")).toBeNull();
      await setPriority(true);
      expect(header(host, "unassigned")?.getAttribute("aria-label")).toBe("Others");
      expect(shownBots(host, "unassigned")).toEqual(["u2", "u3"]);
      await act(async () => header(host, "unassigned")!.click());
      expect(header(host, "unassigned")?.getAttribute("aria-label")).toBe("Others, 2 hidden");
      expect(shownBots(host, "unassigned")).toEqual([]);
      expect(JSON.parse(window.localStorage.getItem(SIDEBAR_COLLAPSED_SECTIONS_KEY)!)).toEqual(["unassigned"]);

      await setPriority(false);
      expect(header(host, "unassigned")).toBeNull();
      expect(shownBots(host, "unassigned")).toEqual(["u1", "u2", "u3"]);
      expect(JSON.parse(window.localStorage.getItem(SIDEBAR_COLLAPSED_SECTIONS_KEY)!)).toEqual(["unassigned"]);
      await setPriority(true);
      expect(header(host, "unassigned")?.getAttribute("aria-expanded")).toBe("false");
      expect(shownBots(host, "unassigned")).toEqual([]);
      await act(async () => header(host, "unassigned")!.click());
      expect(shownBots(host, "unassigned")).toEqual(["u2", "u3"]);
    } finally {
      await unmount();
    }
  });

  it("honors saved Others collapse in the icon rail with a pin and glows only the expand button", async () => {
    resetArrivalGlow();
    window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, "1");
    window.localStorage.setItem(SIDEBAR_COLLAPSED_SECTIONS_KEY, JSON.stringify(["unassigned"]));
    const { host, unmount } = await mount([{ ...bot("u1"), pinned: true }, bot("u2")]);
    try {
      await select("u1");
      expect(shownBots(host, "unassigned")).toEqual([]);
      await act(async () => { noteArrival("u2"); });
      expect(host.querySelectorAll('[data-arrival-glow="true"]')).toHaveLength(1);
      expect(host.querySelector('button[title="Expand sidebar"]')?.getAttribute("data-arrival-glow")).toBe("true");
      await act(async () => storeDispatch!({ type: "updateBot", botId: "u1", patch: { pinned: false } }));
      expect(shownBots(host, "unassigned")).toEqual(["u1", "u2"]);
    } finally {
      await unmount();
      window.localStorage.removeItem(SIDEBAR_COLLAPSED_KEY);
      resetArrivalGlow();
    }
  });

  it("labels Others and its collapsed count in Korean", async () => {
    persistPreference("ko");
    const { host, unmount } = await mount([{ ...bot("u1"), pinned: true }, bot("u2")]);
    try {
      await select("u1");
      expect(header(host, "unassigned")?.getAttribute("aria-label")).toBe("기타");
      await act(async () => header(host, "unassigned")!.click());
      expect(header(host, "unassigned")?.getAttribute("aria-label")).toBe("기타, 1개 숨김");
    } finally {
      await unmount();
      persistPreference("en");
    }
  });

  it.each(["Others", "기타"])("keeps one built-in header for saved section %s without rewriting it", async (section) => {
    const patched: Array<{ path: string; body: unknown }> = [];
    const { host, unmount } = await mount([{ ...bot("pin"), pinned: true }, scoped("career", section), bot("u1")], patched);
    try {
      expect(shownBots(host, "unassigned")).toEqual(["career", "u1"]);
      expect(host.querySelectorAll("[data-sidebar-section-header]")).toHaveLength(1);
      expect(header(host, "unassigned")?.getAttribute("aria-label")).toBe("Others");
      expect(patched).toEqual([]);
    } finally {
      await unmount();
    }
  });

  it.each(["en", "ko"] as const)("merges Move to Section's built-in name and keeps the header after dragging back in %s", async (locale) => {
    persistPreference(locale);
    const patched: Array<{ path: string; body: unknown }> = [];
    const { host, unmount } = await mount([{ ...bot("chief"), chiefOfStaff: true }, { ...bot("pin"), pinned: true }, bot("career"), bot("u1")], patched);
    const row = () => host.querySelector('[data-sidebar-row-id="career"]')!;
    const moveTo = async (name: string) => {
      await act(async () => row().querySelector('[role="button"]')!.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 200, clientY: 200 }),
      ));
      const move = [...document.querySelectorAll<HTMLButtonElement>("[data-bot-menu] button")]
        .find((button) => button.textContent === (locale === "ko" ? "분류로 이동" : "Move to section"))!;
      expect(move).toBeDefined();
      await act(async () => move.click());
      const input = document.querySelector<HTMLInputElement>("[data-section-picker] input")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, name);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => input.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    };
    try {
      await select("chief");
      await moveTo(locale === "ko" ? "기타" : "Others");
      await vi.waitFor(() => expect(patched).toContainEqual({ path: "/api/bots/career", body: { section: "" } }));
      expect(shownBots(host, "unassigned")).toEqual(["career", "u1"]);
      expect(host.querySelectorAll("[data-sidebar-section-header]")).toHaveLength(1);
      await moveTo("Work");
      expect(shownBots(host, "section:Work")).toEqual(["career"]);
      const source = row();
      await act(async () => fire(source, "dragstart"));
      const target = host.querySelector('[data-sidebar-section-id="unassigned"] [data-sidebar-section-header]')!;
      await act(async () => { fire(target, "dragover"); fire(target, "drop"); fire(source, "dragend"); });
      await vi.waitFor(() => expect(shownBots(host, "unassigned")).toContain("career"));
      expect(host.querySelectorAll("[data-sidebar-section-header]")).toHaveLength(1);
      expect(header(host, "unassigned")?.getAttribute("aria-label")).toBe(locale === "ko" ? "기타" : "Others");
    } finally {
      await unmount();
      persistPreference("en");
    }
  });

  it("glows neither the visible row nor the expand button when lone Unassigned has a saved collapse", async () => {
    resetArrivalGlow();
    window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, "true");
    window.localStorage.setItem(SIDEBAR_COLLAPSED_SECTIONS_KEY, JSON.stringify(["unassigned"]));
    const { host, unmount } = await mount([bot("u1"), bot("u2")]);
    try {
      await select("u1");
      expect(shownBots(host, "unassigned")).toEqual(["u1", "u2"]);
      await act(async () => { noteArrival("u2"); });
      expect(host.querySelector('[data-sidebar-row-id="u2"] [data-arrival-glow="true"]')).toBeNull();
      expect(host.querySelector('button[title="Expand sidebar"]')?.hasAttribute("data-arrival-glow")).toBe(false);
    } finally {
      await unmount();
      window.localStorage.removeItem(SIDEBAR_COLLAPSED_KEY);
      resetArrivalGlow();
    }
  });

  it("collapses Unassigned alone and still shows a newly created bot there", async () => {
    const { host, unmount } = await mount([bot("u1"), bot("u2"), scoped("w1", "Work")]);
    try {
      await select("u1");
      const unassigned = header(host, "unassigned")!;
      await act(async () => unassigned.click());
      expect(unassigned.getAttribute("aria-expanded")).toBe("false");
      expect(shownBots(host, "unassigned")).toEqual(["u1"]);
      expect(count(host, "unassigned")).toBe("· 1");

      await act(async () => storeDispatch!({ type: "botAdded", bot: bot("fresh") as unknown as Bot }));
      expect(shownBots(host, "unassigned")).toEqual(["fresh"]);
      expect(count(host, "unassigned")).toBe("· 2");
    } finally {
      await unmount();
    }
  });

  it("drops bots onto a collapsed header and the empty Unassigned target", async () => {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_SECTIONS_KEY, JSON.stringify(["section:B", "unassigned"]));
    const patched: Array<{ path: string; body: unknown }> = [];
    const { host, unmount } = await mount([scoped("a", "A"), scoped("b", "B"), scoped("c", "A")], patched);
    const row = (id: string) => host.querySelector(`[data-sidebar-row-kind="bot"][data-sidebar-row-id="${id}"]`)!;
    const dropOnHeader = async (id: string, section: string) => {
      const source = row(id);
      await act(async () => fire(source, "dragstart"));
      const target = await vi.waitFor(() => {
        const el = host.querySelector(`[data-sidebar-section-id="${section}"] [data-sidebar-section-header]`);
        expect(el).not.toBeNull();
        return el!;
      });
      await act(async () => fire(target, "dragover"));
      expect(host.querySelector("[data-sidebar-bot-drop-marker]")).not.toBeNull();
      await act(async () => fire(target, "drop"));
      await act(async () => fire(source, "dragend"));
    };
    try {
      await select("b");
      expect(shownBots(host, "section:B")).toEqual(["b"]);
      await dropOnHeader("a", "section:B");
      await vi.waitFor(() => expect(patched).toContainEqual({ path: "/api/bots/a", body: { section: "B" } }));
      await vi.waitFor(() => expect(count(host, "section:B")).toBe("· 1"));
      expect(shownBots(host, "section:B")).toEqual(["b"]);

      expect(host.querySelector('[data-sidebar-section-id="unassigned"]')).toBeNull();
      await dropOnHeader("c", "unassigned");
      await vi.waitFor(() => expect(patched).toContainEqual({ path: "/api/bots/c", body: { section: "" } }));
      await vi.waitFor(() => expect(count(host, "unassigned")).toBe("· 1"));
      expect(header(host, "unassigned")?.getAttribute("aria-expanded")).toBe("false");
    } finally {
      await unmount();
    }
  });
});

describe("Sidebar group drag to reorder", () => {
  it("mounts group rows on draggable divs and reorders within a section in either direction, persisting each order", async () => {
    const room = (id: string, name: string, section: string) => ({
      id,
      threadId: `${id}-thread`,
      name,
      memberIds: [],
      messages: [],
      section,
    });
    const orderPuts: string[][] = [];
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        if (path === "/api/bots?messages=200")
          return new Response(
            JSON.stringify({
              bots: [],
              groups: [
                room("g-a", "Worker & Co.", "RANDOM CHATTER"),
                room("g-b", "Chit Chat", "RANDOM CHATTER"),
              ],
            }),
          );
        if (path === "/api/groups/order") {
          // SAFETY: the stub only serves this test's reorder PUT, whose body is always { groupIds }.
          const body = JSON.parse(String(init?.body)) as { groupIds: string[] };
          orderPuts.push(body.groupIds);
          return new Response(JSON.stringify({ groupIds: body.groupIds }));
        }
        return new Response(JSON.stringify({ error: "not in this test" }), { status: 404 });
      }),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const rows = () => host.querySelectorAll('div[draggable="true"]');
    const names = () => [...rows()].map((row) => row.textContent ?? "");
    const dropLine = () => host.querySelector('[class~="h-0.5"]');
    try {
      await act(async () =>
        root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: false, onClose: () => {} }))),
      );
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
        lastEventId: "",
      }));
      await vi.waitFor(() => expect(rows()).toHaveLength(2));
      // Native drag lives on a plain div wrapper like bot rows — never on the
      // button itself — so press-then-move from anywhere initiates the row drag.
      for (const row of rows()) {
        expect(row.tagName).toBe("DIV");
        expect(row.querySelector("button")).not.toBeNull();
      }
      expect(host.querySelector('button[draggable="true"]')).toBeNull();
      expect(host.querySelector('[data-sidebar-row-grip]')).toBeNull();
      expect(names()[0]).toContain("Worker");
      expect(names()[1]).toContain("Chit Chat");

      // Drag the first group down onto the second: the rows swap.
      const [first, second] = rows();
      await act(async () => fire(first!, "dragstart"));
      await act(async () => fire(second!, "dragover"));
      expect(dropLine()).not.toBeNull();
      await act(async () => fire(second!, "drop"));
      await act(async () => fire(first!, "dragend"));
      expect(names()[0]).toContain("Chit Chat");
      expect(names()[1]).toContain("Worker");
      expect(orderPuts).toEqual([]);
      expect(JSON.parse(window.localStorage.getItem(SIDEBAR_ORDER_KEY) ?? "{}").itemOrder).toMatchObject({
        "section:RANDOM CHATTER": ["group:g-b", "group:g-a"],
      });

      // Drag back up: the rows swap again, mirroring the QA opposite-drag pair.
      const [top, bottom] = rows();
      await act(async () => fire(bottom!, "dragstart"));
      await act(async () => fire(top!, "dragover"));
      expect(dropLine()).not.toBeNull();
      await act(async () => fire(top!, "drop"));
      await act(async () => fire(bottom!, "dragend"));
      expect(names()[0]).toContain("Worker");
      expect(names()[1]).toContain("Chit Chat");
      expect(orderPuts).toEqual([]);
      expect(JSON.parse(window.localStorage.getItem(SIDEBAR_ORDER_KEY) ?? "{}").itemOrder).toMatchObject({
        "section:RANDOM CHATTER": ["group:g-a", "group:g-b"],
      });
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

describe("Sidebar bot-to-bot channels", () => {
  it("lists no dm row, no dm search hit, no dm-only section and no dm unread badge", async () => {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, "0");
    const room = (id: string, name: string, extra: { dm?: boolean; unread?: boolean; section?: string } = {}) => ({
      id,
      threadId: `${id}-thread`,
      name,
      memberIds: [],
      messages: [],
      ...extra,
    });
    const groups = [
      room("dm-1", "Career and Wink", { dm: true, unread: true, section: "BOTS ONLY" }),
      room("room-1", "Launch room", { unread: true }),
    ];
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) =>
        path === "/api/bots?messages=200"
          ? new Response(JSON.stringify({ bots: [bot("a")], groups }))
          : new Response(JSON.stringify({ error: "not in this test" }), { status: 404 })),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const groupIds = () => [...host.querySelectorAll('[data-sidebar-row-kind="group"]')].map((row) => row.getAttribute("data-sidebar-row-id"));
    try {
      await act(async () =>
        root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: false, onClose: () => {} }))),
      );
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
        lastEventId: "",
      }));
      await vi.waitFor(() => expect(groupIds()).toEqual(["room-1"]));
      expect(host.querySelector('[data-sidebar-section-id="section:BOTS ONLY"]')).toBeNull();

      const search = host.querySelector<HTMLInputElement>('input[placeholder="Search"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(search, "career");
        search.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(groupIds()).toEqual([]);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

describe("Sidebar group avatar overflow", () => {
  it("reserves the overflow badge width before the group name", async () => {
    const members = ["one", "two", "three", "four", "five"].map((id) => ({
      ...bot(id),
      color: "green" as const,
    }));
    const group = {
      id: "group-overflow",
      threadId: "group-overflow-thread",
      name: "Large group",
      memberIds: members.map((member) => member.id),
      messages: [],
    };
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) =>
        path === "/api/bots?messages=200"
          ? new Response(JSON.stringify({ bots: members, groups: [group] }))
          : new Response(JSON.stringify({ error: "not in this test" }), { status: 404 })),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: false, onClose: () => {} }))),
      );
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
        lastEventId: "",
      }));
      const slot = await vi.waitFor(() => {
        const element = host.querySelector("[data-sidebar-group-avatar-slot]");
        expect(element).not.toBeNull();
        return element!;
      });
      expect(slot.className).toContain("min-w-[84px]");
      expect(slot.querySelector("[data-sidebar-group-overflow]")?.textContent).toBe("+2");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

describe("Sidebar group avatar slot", () => {
  it.each([[2, false], [3, false], [4, false], [7, false], [2, true], [3, true], [4, true], [7, true]])("keeps the stacked avatars of a %s-member group inside the slot (narrow list: %s)", async (count, narrow) => {
    if (narrow) localStorage.setItem(SIDEBAR_COLLAPSED_KEY, "1");
    const members = Array.from({ length: count }, (_, index) => ({ ...bot(`m${index}`), color: "green" as const }));
    const group = { id: "stack", threadId: "stack-thread", name: "Stack", memberIds: members.map((member) => member.id), messages: [] };
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) =>
        path === "/api/bots?messages=200"
          ? new Response(JSON.stringify({ bots: members, groups: [group] }))
          : new Response(JSON.stringify({ error: "not in this test" }), { status: 404 })),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: false, onClose: () => {} }))),
      );
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
        lastEventId: "",
      }));
      const slot = await vi.waitFor(() => {
        const element = host.querySelector("[data-sidebar-group-avatar-slot]");
        expect(element).not.toBeNull();
        return element!;
      });
      const faces = [...slot.querySelectorAll<HTMLElement>("img")].map((face) => parseFloat(face.style.width));
      const badge = slot.querySelector("[data-sidebar-group-overflow]") ? 22 : 0;
      const overlap = 12;
      const stack = [...faces, ...(badge ? [badge] : [])];
      const used = stack.reduce((sum, width) => sum + width, 0) - overlap * (stack.length - 1);
      const shown = count === 2 || (narrow && count > 3) ? 2 : 3;
      expect(faces).toHaveLength(shown);
      expect(slot.textContent).toBe(count > shown ? `+${count - shown}` : "");
      expect(used).toBeLessThanOrEqual(!narrow && slot.className.includes("min-w-[84px]") ? 84 : 48);
      if (narrow) expect(slot.className).not.toContain("min-w-");
    } finally {
      localStorage.removeItem(SIDEBAR_COLLAPSED_KEY);
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

describe("Sidebar bot delete confirm", () => {
  it("asks before deleting: cancel keeps the bot, confirm deletes it", async () => {
    const deletes: string[] = [];
    const deletable = (id: string) => ({
      ...bot(id),
      modelSelection: { instanceId: "", model: "", mode: "automatic" as const },
    });
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        if (path === "/api/bots?messages=200")
          return new Response(JSON.stringify({ bots: ["a", "b"].map(deletable), groups: [] }));
        if (path.startsWith("/api/bots/") && init?.method === "DELETE") {
          deletes.push(path);
          return new Response(JSON.stringify({}));
        }
        return new Response(JSON.stringify({ error: "not in this test" }), { status: 404 });
      }),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const rows = () => host.querySelectorAll('div[draggable="true"]');
    const menuDelete = () =>
      [...document.body.querySelectorAll("[data-bot-menu] button")].find(
        (item) => item.textContent === "Delete",
      );
    const dialog = () => document.body.querySelector('[role="dialog"]');
    const dialogButton = (label: string) =>
      [...(dialog()?.querySelectorAll("button") ?? [])].find((item) => item.textContent === label);
    const contextmenu = (row: Element) =>
      // The menu listener sits on the inner clickable, so press there and let
      // the event bubble — dispatching on the wrapper would skip it.
      row
        .querySelector('[role="button"]')!
        .dispatchEvent(
          new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 200, clientY: 200 }),
        );
    try {
      await act(async () =>
        root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: false, onClose: () => {} }))),
      );
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
        lastEventId: "",
      }));
      await vi.waitFor(() => expect(rows()).toHaveLength(2));

      // Menu Delete opens a confirm instead of deleting immediately.
      await act(async () => contextmenu(rows()[0]!));
      expect(menuDelete()).not.toBeUndefined();
      await act(async () => fire(menuDelete()!, "click"));
      expect(dialog()?.textContent).toContain("Delete this bot?");
      expect(rows()).toHaveLength(2);
      expect(deletes).toHaveLength(0);

      // Cancel keeps the bot.
      await act(async () => fire(dialogButton("Cancel")!, "click"));
      expect(dialog()).toBeNull();
      expect(rows()).toHaveLength(2);
      expect(deletes).toHaveLength(0);

      // Confirm deletes the bot and persists the delete.
      await act(async () => contextmenu(rows()[0]!));
      await act(async () => fire(menuDelete()!, "click"));
      await act(async () => fire(dialogButton("Delete")!, "click"));
      expect(rows()).toHaveLength(1);
      expect(deletes).toEqual(["/api/bots/a"]);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

describe("Sidebar bot model line", () => {
  it("shows the bot's pinned model label from the matching instance catalog", async () => {
    const pinned = {
      ...bot("m"),
      modelSelection: { instanceId: "muse", model: "muse-spark-1.3" },
    };
    const muse = {
      instanceId: "muse",
      driverKind: "museAgent",
      displayName: "Meta Muse",
      snapshot: { state: "available" },
      models: {
        default: "muse-spark-1.3",
        options: [{ id: "muse-spark-1.3", label: "Meta Muse 1.3" }],
      },
    };
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        if (path === "/api/bots?messages=200")
          return new Response(JSON.stringify({ bots: [pinned], groups: [] }));
        if (path === "/api/instances")
          return new Response(JSON.stringify({ instances: [muse] }));
        return new Response(JSON.stringify({ error: "not in this test" }), { status: 404 });
      }),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: false, onClose: () => {} }))),
      );
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
        lastEventId: "",
      }));
      await vi.waitFor(() => expect(host.textContent).toContain("Meta Muse 1.3"), { timeout: 5000 });
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

describe("Sidebar bot second line", () => {
  const muse = {
    instanceId: "muse",
    driverKind: "museAgent",
    displayName: "Meta Muse",
    snapshot: { state: "available" },
    models: {
      default: "muse-spark-1.3",
      options: [
        { id: "muse-spark-1.3", label: "Meta Muse 1.3" },
        { id: "muse-spark-1.3-contributor", label: "Meta Muse 1.3 Contributor" },
      ],
    },
  };

  async function renderSidebar(payload: { bots: unknown[]; groups: unknown[] }) {
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        if (path === "/api/bots?messages=200") return new Response(JSON.stringify(payload));
        if (path === "/api/instances") return new Response(JSON.stringify({ instances: [muse] }));
        return new Response(JSON.stringify({ error: "not in this test" }), { status: 404 });
      }),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () =>
      root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: false, onClose: () => {} }))),
    );
    await act(async () => FakeEventSource.current!.onmessage?.({
      data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
      lastEventId: "",
    }));
    return { host, root };
  }

  it("shows dot + model on bot rows with no message preview", async () => {
    const chatter = {
      ...bot("chatter"),
      modelSelection: { instanceId: "muse", model: "muse-spark-1.3" },
      messages: [{ id: "m1", role: "bot", kind: "text", text: "Zebra preview sentence", at: 7 }],
      activeLeafId: "m1",
    };
    const { host, root } = await renderSidebar({ bots: [chatter], groups: [] });
    try {
      await vi.waitFor(() => expect(host.textContent).toContain("Meta Muse 1.3"), { timeout: 5000 });
      expect(host.textContent).not.toContain("Zebra preview sentence");
      const modelDot = host.querySelector("[data-sidebar-model-dot]");
      expect(modelDot?.className).toContain("bottom-0.5");
      expect(modelDot?.className).toContain("left-0.5");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("keeps Working beside the model line on phone without preview text", async () => {
    const worker = {
      ...bot("worker"),
      busy: true,
      modelSelection: { instanceId: "muse", model: "muse-spark-1.3" },
      messages: [{ id: "m1", role: "bot", kind: "text", text: "Giraffe preview sentence", at: 7 }],
      activeLeafId: "m1",
    };
    const { host, root } = await renderSidebar({ bots: [worker], groups: [] });
    try {
      await vi.waitFor(() => expect(host.textContent).toContain("Meta Muse 1.3"), { timeout: 5000 });
      expect(host.textContent).toContain("Working");
      const modelRow = host.querySelector("[data-sidebar-model-row]");
      expect(modelRow?.textContent).toContain("Working");
      expect(modelRow?.querySelector("[data-sidebar-model-label]")).not.toBeNull();
      expect(host.textContent).not.toContain("Giraffe preview sentence");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("puts the Chief crown beside the name above a readable compact model label", async () => {
    const chief = {
      ...bot("chief"),
      chiefOfStaff: true,
      modelSelection: { instanceId: "muse", model: "muse-spark-1.3-contributor" },
    };
    const { host, root } = await renderSidebar({ bots: [chief], groups: [] });
    try {
      await vi.waitFor(() => expect(host.querySelector("[data-sidebar-model-label]")).not.toBeNull(), { timeout: 5000 });
      const title = host.querySelector("[data-sidebar-chief-title]");
      const model = host.querySelector("[data-sidebar-model-label]");
      expect(title?.textContent).toBe("");
      expect(title?.getAttribute("aria-label")).toBe("Chief of Staff");
      expect(title?.getAttribute("title")).toBe("Chief of Staff");
      expect(title?.parentElement?.textContent).toBe("chief");
      expect(title?.parentElement?.querySelector("[data-sidebar-model-row]")).toBeNull();
      expect(model?.textContent).toBe("Meta Muse 1.3 Cont.");
      expect(host.textContent).not.toContain("Contributor");
      expect(host.querySelector("[data-sidebar-model-dot]")?.className).toContain("left-0.5");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("keeps the model dot cornered and gives the unread corner to terminal attention", async () => {
    const attentionBot = {
      ...bot("attention"),
      unread: true,
      modelSelection: { instanceId: "muse", model: "muse-spark-1.3" },
    };
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => path === "/api/bots?messages=200"
        ? new Response(JSON.stringify({ bots: [attentionBot], groups: [] }))
        : new Response(JSON.stringify({ error: "not in this test" }), { status: 404 })),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(StoreProvider, null, createElement(SeedTerminalAttention))));
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
        lastEventId: "",
      }));
      const badge = await vi.waitFor(() => {
        const element = host.querySelector("[data-sidebar-terminal-attention]");
        expect(element).not.toBeNull();
        return element!;
      });
      expect(badge.textContent).toBe(">_");
      expect(badge.getAttribute("data-terminal-session-id")).toBe("session-1");
      expect(badge.getAttribute("data-terminal-reason")).toBe("bell");
      expect(badge.getAttribute("title")).toBe("The terminal is waiting for input.");
      expect(host.querySelector("[data-sidebar-model-dot]")?.className).toContain("bottom-0.5");
      expect(host.querySelector("[data-sidebar-model-dot]")?.className).toContain("left-0.5");
      const row = host.querySelector('[data-sidebar-row-id="attention"]');
      expect(row?.hasAttribute("data-sidebar-chat-unread")).toBe(true);
      expect(row?.querySelector("[data-sidebar-unread-count]")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("says worker counts in the row and keeps terminal attention separate", async () => {
    const active = (id: string, label: string) => ({
      ...bot(id),
      messages: [{ id: `launch-${id}`, at: 1, role: "bot", kind: "launch", text: `Launched ${label}\nSession: pane-${id}` }],
    });
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => path === "/api/bots?messages=200"
        ? new Response(JSON.stringify({ bots: [active("busy", "AUDIT | Astra | high"), active("solo", "SOLO | Luna | max"), bot("attention"), bot("idle")], groups: [] }))
        : new Response(JSON.stringify({ error: "not in this test" }), { status: 404 })),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const row = (id: string) => host.querySelector(`[data-sidebar-row-kind="bot"][data-sidebar-row-id="${id}"]`);
    try {
      await act(async () => root.render(createElement(StoreProvider, null, createElement(SeedTerminalPanes))));
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
        lastEventId: "",
      }));
      await vi.waitFor(() => expect(row("busy")?.querySelector("[data-sidebar-worker-status]")?.textContent).toBe("3 workers"));
      expect(row("solo")?.querySelector("[data-sidebar-worker-status]")?.textContent).toBe("1 worker");
      expect(host.querySelector("[data-sidebar-worker-panes]")).toBeNull();
      const alert = row("attention")?.querySelector("[data-sidebar-terminal-attention]");
      expect(alert?.textContent).toBe(">_");
      expect(alert?.getAttribute("title")).toBe("The terminal is waiting for input.");
      expect(row("idle")?.querySelector("[data-sidebar-worker-status]")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("keeps terminal attention keyboard events inside the badge", () => {
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "SidebarConversations.tsx"), "utf8");
    const badge = source.slice(source.indexOf("data-sidebar-terminal-attention"), source.indexOf("className=", source.indexOf("data-sidebar-terminal-attention")));
    expect(badge).toContain("onKeyDown={(event) => event.stopPropagation()}");
  });

  it("keeps the message preview on group rows", async () => {
    const room = {
      id: "g1",
      threadId: "g1-thread",
      name: "Crew",
      memberIds: [],
      messages: [{ id: "m1", role: "bot", kind: "text", text: "Walrus group preview", at: 9 }],
      section: "RANDOM CHATTER",
    };
    const { host, root } = await renderSidebar({ bots: [], groups: [room] });
    try {
      await vi.waitFor(() => expect(host.textContent).toContain("Walrus group preview"), { timeout: 5000 });
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

describe("Sidebar bot rename", () => {
  it("shows the input on double-click and restores the row after Escape", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async (path: string) =>
      path === "/api/bots?messages=200"
        ? new Response(JSON.stringify({ bots: [bot("a")], groups: [] }))
        : new Response(JSON.stringify({ error: "not in this test" }), { status: 404 })));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const input = () => host.querySelector<HTMLInputElement>(`input[aria-label="Rename"]`);
    try {
      await act(async () =>
        root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: false, onClose: () => {} }))),
      );
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
        lastEventId: "",
      }));
      await vi.waitFor(() => expect(host.querySelector('[aria-label="Rename a"]')).not.toBeNull());
      await act(async () =>
        host.querySelector('[aria-label="Rename a"]')!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true })));
      expect(input()).not.toBeNull();
      expect(input()!.value).toBe("a");
      await act(async () =>
        input()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
      expect(input()).toBeNull();
      expect(host.querySelector('[aria-label="Rename a"]')).not.toBeNull();
      expect(host.querySelector('[data-sidebar-row-id="a"] [role="button"]')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

describe("Sidebar model labels", () => {
  it("shortens the Contributor suffix without changing other labels", () => {
    expect(compactSidebarModelLabel("Meta Muse 1.3 Contributor")).toBe("Meta Muse 1.3 Cont.");
    expect(compactSidebarModelLabel("Meta Muse 1.3")).toBe("Meta Muse 1.3");
  });
});

function SelectedProbe() {
  const { state } = useStore();
  return createElement("output", { "data-selected": state.selectedId ?? "" });
}

function SwipeStage({ onSelect }: { onSelect: (id: string) => void }) {
  const stage = usePhoneSwipe("a", true, onSelect, undefined, () => ["a", "b", "c"]);
  return createElement("div", { ref: stage }, createElement(Sidebar, { open: false, onClose: () => {} }));
}

const touch = (target: Element, type: string, x = 100, y = 100) => {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "touches", { value: type === "touchend" || type === "touchcancel" ? [] : [{ clientX: x, clientY: y }] });
  target.dispatchEvent(event);
  return event;
};

describe("Sidebar hold menu", () => {
  afterEach(() => {
    document.dispatchEvent(new Event("touchcancel"));
    document.dispatchEvent(new Event("touchstart"));
  });

  async function mount(kind: "bot" | "group") {
    const rooms = ["room-a", "room-b"].map((id) => ({ ...bot(id), memberIds: [] }));
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/api/bots?messages=200") return new Response(JSON.stringify({ bots: ["a", "b"].map(bot), groups: rooms }));
      if (init?.method === "PATCH") {
        const id = path.split("/").at(-1)!;
        const patch = JSON.parse(String(init.body));
        return new Response(JSON.stringify(path.startsWith("/api/groups/")
          ? { group: { ...rooms.find((room) => room.id === id), ...patch } }
          : { bot: { id, ...patch } }));
      }
      return new Response("{}", { status: 404 });
    }));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(hapticTick).mockClear();
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(createElement(StoreProvider, null,
      createElement(Sidebar, { open: true, onClose: () => {} }), createElement(SelectedProbe))));
    await act(async () => FakeEventSource.current!.onmessage?.({
      data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }), lastEventId: "",
    }));
    await vi.waitFor(() => expect(host.querySelectorAll("[data-sidebar-row]")).toHaveLength(4));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const row = (id = kind === "bot" ? "b" : "room-b") => host.querySelector<HTMLElement>(
      `[data-sidebar-row-id="${id}"] ${id.startsWith("room-") ? "button" : '[role="button"]'}`,
    )!;
    const menu = () => document.querySelector(`[data-${kind === "bot" ? "bot" : "room"}-menu]:not([data-closing])`);
    const selected = () => host.querySelector("output")!.getAttribute("data-selected");
    const hold = async () => {
      await act(async () => void touch(row(), "touchstart"));
      await act(async () => void vi.advanceTimersByTime(LONG_PRESS_MS));
    };
    const open = () => act(async () => row().dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, cancelable: true, clientX: 100, clientY: 100,
    })));
    const unmount = async () => {
      await act(async () => root.unmount());
      host.remove();
    };
    return { host, row, menu, selected, hold, open, unmount };
  }

  describe.each(["bot", "group"] as const)("%s menu", (kind) => {
    it("opens at 400 ms before release and keeps the menu without selecting on release", async () => {
      const view = await mount(kind);
      const selected = view.selected();
      try {
        await act(async () => void touch(view.row(), "touchstart"));
        await act(async () => void vi.advanceTimersByTime(LONG_PRESS_MS - 1));
        expect(view.menu()).toBeNull();
        await act(async () => void vi.advanceTimersByTime(1));
        expect(view.menu()).not.toBeNull();
        expect(hapticTick).toHaveBeenCalledTimes(1);
        expect(view.host.querySelector("[data-touch-lifted]")).toBeNull();
        let end: Event;
        await act(async () => { end = touch(view.row(), "touchend"); });
        expect(end!.defaultPrevented).toBe(true);
        await act(async () => view.row().click());
        expect(view.selected()).toBe(selected);
        expect(view.menu()).not.toBeNull();
        const nativeMenu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 200, clientY: 200 });
        await act(async () => view.row().dispatchEvent(nativeMenu));
        expect(nativeMenu.defaultPrevented).toBe(true);
        expect((view.menu() as HTMLElement).style.left).toBe("100px");
        const pin = view.menu()!.querySelector("button")!;
        await act(async () => {
          touch(pin, "touchstart");
          touch(pin, "touchend");
          pin.click();
        });
        expect(view.menu()).toBeNull();
      } finally {
        await view.unmount();
      }
    });

    it.each(["list", "page"])("closes when the %s scrolls", async (target) => {
      const view = await mount(kind);
      try {
        await view.open();
        expect(view.menu()).not.toBeNull();
        await act(async () => (target === "page" ? window : view.row().closest(".overflow-y-auto")!)
          .dispatchEvent(new Event("scroll")));
        expect(view.menu()).toBeNull();
      } finally {
        await view.unmount();
      }
    });

    it.each(["contextmenu", "hold"])("stays open after %s while another pane scrolls", async (method) => {
      const view = await mount(kind);
      const chat = document.body.appendChild(document.createElement("div"));
      try {
        if (method === "contextmenu") await view.open();
        else await view.hold();
        await act(async () => chat.dispatchEvent(new Event("scroll")));
        expect(view.menu()).not.toBeNull();
        await act(async () => view.row().closest("[data-sidebar-list]")!.dispatchEvent(new Event("scroll")));
        expect(view.menu()).toBeNull();
      } finally {
        chat.remove();
        await view.unmount();
      }
    });

    it.each(["list", "page"])("keeps scrolling and release guarded when the %s closes a held menu", async (target) => {
      const view = await mount(kind);
      const selected = view.selected();
      try {
        await view.hold();
        expect(view.menu()).not.toBeNull();
        await act(async () => (target === "page" ? window : view.row().closest(".overflow-y-auto")!)
          .dispatchEvent(new Event("scroll")));
        expect(view.menu()).toBeNull();
        const move = touch(view.row(), "touchmove", 100, 100 + LONG_PRESS_SLOP + 1);
        expect(move.defaultPrevented).toBe(false);
        expect(view.host.querySelector("[data-touch-lifted]")).toBeNull();
        let end: Event;
        await act(async () => { end = touch(view.row(), "touchend"); });
        expect(end!.defaultPrevented).toBe(true);
        await act(async () => view.row().click());
        expect(view.selected()).toBe(selected);
        expect(view.menu()).toBeNull();
      } finally {
        await view.unmount();
      }
    });

    it.each(["contextmenu", "hold"])("swallows the outside touch after %s, then lets the next tap select", async (method) => {
      const view = await mount(kind);
      const selected = view.selected();
      try {
        if (method === "contextmenu") await view.open();
        else {
          await view.hold();
          await act(async () => void touch(view.row(), "touchend"));
        }
        expect(view.menu()).not.toBeNull();
        const other = view.row("a");
        let outside: Event;
        await act(async () => { outside = touch(other, "touchstart"); });
        expect(outside!.defaultPrevented).toBe(true);
        expect(view.menu()).toBeNull();
        await act(async () => void vi.advanceTimersByTime(LONG_PRESS_MS * 2));
        expect(view.host.querySelector("[data-touch-lifted]")).toBeNull();
        expect(view.menu()).toBeNull();
        await act(async () => {
          touch(other, "touchend");
          other.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
          other.click();
        });
        expect(view.selected()).toBe(selected);
        await act(async () => {
          touch(other, "touchstart");
          touch(other, "touchend");
          other.click();
        });
        expect(view.selected()).toBe("a");
      } finally {
        await view.unmount();
      }
    });

    it("cancels a moving hold without preventing the scroll", async () => {
      const view = await mount(kind);
      try {
        await act(async () => void touch(view.row(), "touchstart"));
        const move = touch(view.row(), "touchmove", 100, 100 + LONG_PRESS_SLOP + 1);
        await act(async () => void vi.advanceTimersByTime(LONG_PRESS_MS * 2));
        expect(move.defaultPrevented).toBe(false);
        expect(view.menu()).toBeNull();
        expect(view.host.querySelector("[data-touch-lifted]")).toBeNull();
        expect(hapticTick).not.toHaveBeenCalled();
      } finally {
        await view.unmount();
      }
    });

    it("hands the held row to reorder after movement and buzzes only once", async () => {
      const view = await mount(kind);
      try {
        await view.hold();
        expect(view.menu()).not.toBeNull();
        await act(async () => void touch(view.row(), "touchmove", 100, 100 + MENU_SLOP));
        expect(view.menu()).not.toBeNull();
        expect(view.host.querySelector("[data-touch-lifted]")).toBeNull();
        await act(async () => void touch(view.row(), "touchmove", 100, 100 + MENU_SLOP + 1));
        expect(view.menu()).toBeNull();
        expect(view.host.querySelector("[data-touch-lifted]")?.getAttribute("data-sidebar-row-kind")).toBe(kind);
        expect(hapticTick).toHaveBeenCalledTimes(1);
        await act(async () => void touch(view.row(), "touchcancel"));
        expect(view.host.querySelector("[data-touch-lifted]")).toBeNull();
        expect(view.menu()).toBeNull();
      } finally {
        await view.unmount();
      }
    });

    it.each([[16, 0], [0, 21], [-11, 14], [40, 0]])("keeps the menu when the finger rolls %i by %i px as it lets go", async (dx, dy) => {
      const view = await mount(kind);
      const selected = view.selected();
      try {
        await view.hold();
        await act(async () => void touch(view.row(), "touchmove", 100 + dx, 100 + dy));
        await act(async () => void touch(view.row(), "touchend", 100 + dx, 100 + dy));
        expect(view.menu()).not.toBeNull();
        expect(view.host.querySelector("[data-touch-lifted]")).toBeNull();
        await act(async () => view.row().click());
        expect(view.selected()).toBe(selected);
        expect(view.menu()).not.toBeNull();
      } finally {
        await view.unmount();
      }
    });

    it("captures an outside touch pointer before a button can start an action", async () => {
      const view = await mount(kind);
      const button = view.host.appendChild(document.createElement("button"));
      const down = vi.fn();
      const click = vi.fn();
      button.addEventListener("pointerdown", down);
      button.addEventListener("click", click);
      const pointer = (type: string) => {
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, "pointerType", { value: "touch" });
        button.dispatchEvent(event);
        return event;
      };
      try {
        await view.open();
        expect(view.menu()).not.toBeNull();
        await act(async () => void pointer("pointerdown"));
        expect(down).not.toHaveBeenCalled();
        expect(view.menu()).toBeNull();
        await act(async () => void touch(button, "touchstart"));
        await act(async () => void vi.advanceTimersByTime(1500));
        await act(async () => {
          pointer("pointerup");
          touch(button, "touchend");
          button.click();
        });
        expect(click).not.toHaveBeenCalled();
        await act(async () => {
          pointer("pointerdown");
          touch(button, "touchstart");
          pointer("pointerup");
          touch(button, "touchend");
          button.click();
        });
        expect(down).toHaveBeenCalledTimes(1);
        expect(click).toHaveBeenCalledTimes(1);
      } finally {
        await view.unmount();
      }
    });

    it.each(["touch", "mouse"])("lets the next physical %s input work after unmount during outside dismissal", async (input) => {
      const view = await mount(kind);
      const button = document.body.appendChild(document.createElement("button"));
      const click = vi.fn();
      button.addEventListener("click", click);
      const pointer = (type: string, pointerType = "touch") => {
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, "pointerType", { value: pointerType });
        button.dispatchEvent(event);
      };
      let unmounted = false;
      try {
        await view.hold();
        await act(async () => void touch(view.row(), "touchend"));
        await act(async () => {
          pointer("pointerdown");
          touch(button, "touchstart");
        });
        expect(view.menu()).toBeNull();
        await view.unmount();
        unmounted = true;
        pointer("pointerup");
        touch(button, "touchend");
        button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
        button.click();
        expect(click).not.toHaveBeenCalled();
        pointer("pointerdown", input);
        if (input === "touch") {
          touch(button, "touchstart");
          touch(button, "touchend");
        } else button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
        pointer("pointerup", input);
        button.click();
        expect(click).toHaveBeenCalledTimes(1);
      } finally {
        if (!unmounted) await view.unmount();
        button.remove();
      }
    });

    it("dismisses the section picker without selecting the row under the outside touch", async () => {
      const view = await mount(kind);
      const selected = view.selected();
      try {
        await act(async () => view.row().dispatchEvent(new MouseEvent("contextmenu", {
          bubbles: true, cancelable: true, clientX: 100, clientY: 100,
        })));
        const move = [...view.menu()!.querySelectorAll("button")].find((button) => button.textContent === "Move to section")!;
        expect(move).toBeDefined();
        await act(async () => move.click());
        const picker = () => document.querySelector("[data-section-picker]:not([data-closing])");
        expect(picker()).not.toBeNull();
        await act(async () => void touch(view.row("a"), "touchstart"));
        expect(picker()).toBeNull();
        await act(async () => {
          touch(view.row("a"), "touchend");
          view.row("a").click();
        });
        expect(view.selected()).toBe(selected);
      } finally {
        await view.unmount();
      }
    });

    it("keeps desktop right-click coordinates and outside mousedown dismissal", async () => {
      const view = await mount(kind);
      try {
        await act(async () => view.row().dispatchEvent(new MouseEvent("contextmenu", {
          bubbles: true, cancelable: true, clientX: 50, clientY: 150,
        })));
        expect(view.menu()).not.toBeNull();
        expect((view.menu() as HTMLElement).style.left).toBe("50px");
        expect((view.menu() as HTMLElement).style.top).toBe("150px");
        const outside = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
        await act(async () => view.row("a").dispatchEvent(outside));
        expect(outside.defaultPrevented).toBe(false);
        expect(view.menu()).toBeNull();
        await act(async () => view.row("a").click());
        expect(view.selected()).toBe("a");
      } finally {
        await view.unmount();
      }
    });
  });
});

describe("Sidebar touch drag", () => {
  let under: Element | null = null;

  async function mount(
    bots: Array<ReturnType<typeof bot> & { section?: string }>,
    view: ReturnType<typeof createElement> = createElement(Sidebar, { open: false, onClose: () => {} }),
  ) {
    const patches: Array<{ path: string; body: unknown }> = [];
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/api/bots?messages=200") return new Response(JSON.stringify({ bots, groups: [] }));
      if (init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        patches.push({ path, body });
        return new Response(JSON.stringify({ bot: { id: path.split("/").at(-1), ...body } }));
      }
      return new Response(JSON.stringify({ error: "not in this test" }), { status: 404 });
    }));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(hapticTick).mockClear();
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => under });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const commits = { count: 0 };
    await act(async () => root.render(createElement(
      StoreProvider,
      null,
      createElement(Profiler, { id: "sidebar", onRender: () => void commits.count++ }, view),
      createElement(SelectedProbe),
    )));
    await act(async () => FakeEventSource.current!.onmessage?.({
      data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
      lastEventId: "",
    }));
    await vi.waitFor(() => expect(host.querySelectorAll("[data-sidebar-row]")).toHaveLength(bots.length));
    // jsdom has no layout: rows 50px and section headers 40px, stacked in DOM order in a 1000px list
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const own = this.closest("[data-sidebar-row], [data-sidebar-section-header]") ?? this;
      let y = 0;
      let top: number | null = null;
      let bottom = 0;
      for (const box of host.querySelectorAll("[data-sidebar-row], [data-sidebar-section-header]")) {
        const next = y + (box.matches("[data-sidebar-row]") ? 50 : 40);
        if (own.contains(box)) {
          top ??= y;
          bottom = next;
        }
        y = next;
      }
      if (own === this && top !== null && !this.matches("[data-sidebar-row], [data-sidebar-section-header], [data-sidebar-item-drop-zone]")) [top, bottom] = [0, 1000];
      return { left: 0, right: 300, top: top ?? 0, bottom, x: 0, y: top ?? 0, width: 300, height: bottom - (top ?? 0) } as DOMRect;
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const row = (id: string) => host.querySelector(`[data-sidebar-row-id="${id}"] [role="button"]`)!;
    const order = () => [...host.querySelectorAll("[data-sidebar-row]")].map((el) => el.getAttribute("data-sidebar-row-id"));
    const lifted = () => host.querySelector("[data-touch-lifted]")?.getAttribute("data-sidebar-row-id") ?? null;
    const press = async (id: string, y: number) => {
      await act(async () => void touch(row(id), "touchstart", 100, y));
      await act(async () => void vi.advanceTimersByTime(LONG_PRESS_MS));
    };
    const hold = async (id: string) => {
      const { top, bottom } = row(id).getBoundingClientRect();
      await press(id, (top + bottom) / 2);
      await act(async () => void touch(row(id), "touchmove", 100, bottom + 1));
    };
    const frame = () => act(async () => void (await new Promise((resolve) => requestAnimationFrame(resolve))));
    const middle = (target: Element | null) => {
      const rect = target?.getBoundingClientRect();
      return rect ? (rect.top + rect.bottom) / 2 : 160;
    };
    const moveOver = async (target: Element | null, source: Element, y = middle(target)) => {
      under = target;
      await act(async () => {
        touch(source, "touchmove", 100, y);
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
    };
    const marked = () => {
      const el = host.querySelector("[data-touch-drop]");
      return el && `${el.getAttribute("data-sidebar-row-id") ?? el.getAttribute("data-sidebar-item-drop-zone")}:${el.getAttribute("data-touch-drop")}`;
    };
    const unmount = async () => {
      under = null;
      await act(async () => root.unmount());
      host.remove();
    };
    return { host, patches, commits, row, order, lifted, marked, press, hold, moveOver, frame, unmount };
  }

  it("opens on hold, then closes the menu and lifts only after movement past the slop", async () => {
    const view = await mount(["a", "b", "c"].map(bot));
    try {
      const { top, bottom } = view.row("b").getBoundingClientRect();
      await act(async () => void touch(view.row("b"), "touchstart", 100, (top + bottom) / 2));
      await act(async () => void vi.advanceTimersByTime(LONG_PRESS_MS - 50));
      expect(view.lifted()).toBeNull();
      await act(async () => void vi.advanceTimersByTime(50));
      expect(document.querySelector("[data-bot-menu]:not([data-closing])")).not.toBeNull();
      expect(view.lifted()).toBeNull();
      await act(async () => void touch(view.row("b"), "touchmove", 100, bottom));
      expect(view.lifted()).toBeNull();
      await act(async () => void touch(view.row("b"), "touchmove", 100, bottom + 1));
      expect(view.lifted()).toBe("b");
      expect(document.querySelector("[data-bot-menu]:not([data-closing])")).toBeNull();
      expect(hapticTick).toHaveBeenCalledTimes(1);
      expect(view.host.querySelector<HTMLElement>("[data-touch-lifted]")?.style.getPropertyValue("pointer-events")).toBe("none");
    } finally {
      await view.unmount();
    }
  });

  it.each([["d", 45, "d:bottom", ["a", "b", "d", "c"]], ["b", 5, "b:top", ["a", "c", "b", "d"]]] as const)("moves a row held near its edge as soon as the finger is on the middle of %s", async (next, held, mark, order) => {
    const view = await mount(["a", "b", "c", "d"].map(bot));
    try {
      const { top } = view.row("c").getBoundingClientRect();
      await view.press("c", top + held);
      await view.moveOver(view.row(next), view.row("c"));
      await view.frame();
      expect(view.marked()).toBe(mark);
      await act(async () => void touch(view.row("c"), "touchend"));
      expect(view.order()).toEqual(order);
    } finally {
      await view.unmount();
    }
  });

  it("shows where a row lands when the move that lifts it is the last one", async () => {
    const view = await mount(["a", "b", "c"].map(bot));
    try {
      const { top } = view.row("b").getBoundingClientRect();
      await view.press("b", top + 25);
      await view.moveOver(view.row("c"), view.row("b"));
      expect(view.lifted()).toBe("b");
      await view.frame();
      expect(view.marked()).toBe("c:bottom");
    } finally {
      await view.unmount();
    }
  });

  it.each([[5, 45], [45, -40], [45, 21], [5, -21]])("keeps the menu when a finger %i px down its row rolls by %i px", async (held, roll) => {
    const view = await mount(["a", "b", "c"].map(bot));
    try {
      const { top } = view.row("b").getBoundingClientRect();
      await view.press("b", top + held);
      await act(async () => void touch(view.row("b"), "touchmove", 100, top + held + roll));
      await view.frame();
      expect(view.lifted()).toBeNull();
      await act(async () => void touch(view.row("b"), "touchend"));
      expect(document.querySelector("[data-bot-menu]:not([data-closing])")).not.toBeNull();
      expect(view.order()).toEqual(["a", "b", "c"]);
    } finally {
      await view.unmount();
    }
  });

  it("moves and drops through the desktop reorder path, within and across sections", async () => {
    const view = await mount([bot("a"), bot("b"), bot("c"), { ...bot("d"), section: "Work" }]);
    try {
      await view.hold("a");
      await view.moveOver(view.row("c"), view.row("a"));
      expect(view.marked()).toBe("c:bottom");
      const end = touch(view.row("a"), "touchend");
      await act(async () => {});
      expect(end.defaultPrevented).toBe(true);
      expect(view.lifted()).toBeNull();
      expect(view.order().slice(0, 3)).toEqual(["b", "c", "a"]);
      expect(JSON.parse(window.localStorage.getItem(SIDEBAR_ORDER_KEY) ?? "{}").itemOrder).toMatchObject({
        unassigned: ["bot:b", "bot:c", "bot:a"],
      });

      await view.hold("b");
      const work = view.host.querySelector('[data-sidebar-item-drop-zone="section:Work"] [data-sidebar-section-header]')!;
      await view.moveOver(work, view.row("b"));
      expect(view.marked()).toBe("section:Work:into");
      await act(async () => void touch(view.row("b"), "touchend"));
      await vi.waitFor(() => expect(view.patches).toContainEqual({ path: "/api/bots/b", body: { section: "Work" } }));
    } finally {
      await view.unmount();
    }
  });

  it("moves the drop target without re-rendering the list", async () => {
    const view = await mount([...["a", "b", "c", "d"].map(bot), { ...bot("w"), section: "Work" }]);
    try {
      await view.hold("d");
      const before = view.commits.count;
      for (const id of ["c", "c", "b", "a", "a", "b"]) {
        await view.moveOver(view.row(id), view.row("d"));
        expect(view.commits.count).toBe(before);
        expect(view.marked()).toBe(`${id}:top`);
      }
      await view.moveOver(view.host.querySelector('[data-sidebar-item-drop-zone="unassigned"] [data-sidebar-section-header]'), view.row("d"));
      expect(view.marked()).toBeNull();
      await view.moveOver(view.row("c"), view.row("d"));
      expect(view.commits.count).toBe(before);
      await act(async () => void touch(view.row("d"), "touchend"));
      expect(view.order()).toEqual(["a", "b", "d", "c", "w"]);
    } finally {
      await view.unmount();
    }
  });

  it("draws the drop target with one moving marker, never restyling the target", async () => {
    const view = await mount([...["a", "b", "c", "d"].map(bot), { ...bot("w"), section: "Work" }]);
    try {
      await view.hold("d");
      const marker = () => view.host.querySelector<HTMLElement>("[data-touch-drop-marker]");
      await view.moveOver(view.row("c"), view.row("d"));
      expect(marker()?.style.getPropertyValue("translate")).toBe("8px 140px");
      expect(marker()?.style.getPropertyValue("opacity")).toBe("1");
      const first = marker();
      await view.moveOver(view.row("b"), view.row("d"));
      expect(marker()).toBe(first);
      expect(marker()?.style.getPropertyValue("translate")).toBe("8px 90px");
      expect(view.host.querySelector('[data-sidebar-row-id="b"]')!.getAttribute("style")).toBeNull();
      await view.moveOver(view.host.querySelector('[data-sidebar-item-drop-zone="unassigned"] [data-sidebar-section-header]'), view.row("d"));
      expect(marker()?.style.getPropertyValue("opacity")).toBe("0");
      await act(async () => void touch(view.row("d"), "touchcancel"));
      expect(marker()).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  it("aims moves and the drop without a browser hit test", async () => {
    const view = await mount(["a", "b", "c", "d"].map(bot));
    try {
      await view.hold("d");
      const hitTest = vi.spyOn(document, "elementFromPoint");
      await view.moveOver(view.row("a"), view.row("d"));
      await view.moveOver(view.row("b"), view.row("d"));
      expect(view.marked()).toBe("b:top");
      await act(async () => void touch(view.row("d"), "touchend"));
      expect(hitTest).not.toHaveBeenCalled();
      expect(view.order()).toEqual(["a", "d", "b", "c"]);
    } finally {
      await view.unmount();
    }
  });

  it("re-measures drop targets when a row leaves mid-drag", async () => {
    const view = await mount(["a", "b", "c", "d"].map(bot));
    try {
      await view.hold("a");
      await view.moveOver(view.row("c"), view.row("a"));
      expect(view.marked()).toBe("c:bottom");
      const cOld = view.row("c").getBoundingClientRect();
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "bot.deleted", botId: "b" }),
        lastEventId: "c1",
      }));
      await vi.waitFor(() => expect(view.order()).toEqual(["a", "c", "d"]));
      // d now sits where c was
      await view.moveOver(view.row("d"), view.row("a"), (cOld.top + cOld.bottom) / 2);
      expect(view.marked()).toBe("d:bottom");
    } finally {
      await view.unmount();
    }
  });

  it("lets a short tap open the chat and never clicks after a drop", async () => {
    const view = await mount(["a", "b", "c"].map(bot));
    const selected = () => view.host.querySelector("output")?.getAttribute("data-selected");
    try {
      await act(async () => void touch(view.row("c"), "touchstart"));
      await act(async () => void vi.advanceTimersByTime(120));
      const tapEnd = touch(view.row("c"), "touchend");
      expect(tapEnd.defaultPrevented).toBe(false);
      await act(async () => (view.row("c") as HTMLElement).click());
      expect(selected()).toBe("c");
      expect(view.lifted()).toBeNull();

      await view.hold("a");
      expect(view.lifted()).toBe("a");
      await view.moveOver(view.row("b"), view.row("a"));
      const dropEnd = touch(view.row("a"), "touchend");
      await act(async () => {});
      expect(dropEnd.defaultPrevented).toBe(true);
      expect(selected()).toBe("c");
    } finally {
      await view.unmount();
    }
  });

  it("treats a move before the hold as a scroll, not a drag", async () => {
    const view = await mount(["a", "b", "c"].map(bot));
    try {
      await act(async () => void touch(view.row("a"), "touchstart", 100, 100));
      const scroll = touch(view.row("a"), "touchmove", 100, 120);
      await act(async () => void vi.advanceTimersByTime(LONG_PRESS_MS * 2));
      expect(scroll.defaultPrevented).toBe(false);
      expect(view.lifted()).toBeNull();
      expect(hapticTick).not.toHaveBeenCalled();
      await act(async () => void touch(view.row("a"), "touchend"));

      await view.hold("a");
      expect(view.lifted()).toBe("a");
    } finally {
      await view.unmount();
    }
  });

  it("puts the row back on touchcancel or a drop outside the list", async () => {
    const view = await mount(["a", "b", "c"].map(bot));
    try {
      await view.hold("a");
      await view.moveOver(view.row("c"), view.row("a"));
      expect(view.marked()).toBe("c:bottom");
      await act(async () => void touch(view.row("a"), "touchcancel"));
      expect(view.lifted()).toBeNull();
      expect(view.marked()).toBeNull();
      expect(view.order()).toEqual(["a", "b", "c"]);

      await view.hold("a");
      expect(view.lifted()).toBe("a");
      await view.moveOver(view.row("c"), view.row("a"));
      await view.moveOver(document.body, view.row("a"), 900);
      expect(view.marked()).toBeNull();
      await act(async () => void touch(view.row("a"), "touchend"));
      expect(view.lifted()).toBeNull();
      expect(view.order()).toEqual(["a", "b", "c"]);
      expect(window.localStorage.getItem(SIDEBAR_ORDER_KEY)).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  it("ends the press when the pressed child leaves the DOM", async () => {
    const view = await mount(["a", "b", "c"].map(bot));
    try {
      const child = view.row("a").firstElementChild!;
      await act(async () => void touch(child, "touchstart"));
      child.remove();
      await act(async () => void vi.advanceTimersByTime(LONG_PRESS_MS));
      expect(document.querySelector("[data-bot-menu]:not([data-closing])")).not.toBeNull();
      await act(async () => void touch(child, "touchend"));
      expect(view.lifted()).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  it("keeps the phone swipe from switching bots while a row is lifted", async () => {
    const onSelect = vi.fn();
    const view = await mount(["a", "b", "c"].map(bot), createElement(SwipeStage, { onSelect }));
    try {
      await view.hold("a");
      expect(view.lifted()).toBe("a");
      for (const x of [80, 40, 0]) {
        under = view.row("b");
        expect(touch(view.row("a"), "touchmove", x, 100).defaultPrevented).toBe(true);
      }
      await act(async () => void touch(view.row("a"), "touchend", 0, 100));
      expect(onSelect).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
    }
  });
});

describe("Sidebar phone drawer", () => {
  it("closes the open drawer when the bot whose chat is already open is tapped", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async (path: string) =>
      path === "/api/bots?messages=200"
        ? new Response(JSON.stringify({ bots: ["a", "b"].map(bot), groups: [] }))
        : new Response(JSON.stringify({ error: "not in this test" }), { status: 404 })));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const onClose = vi.fn();
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const row = (id: string) => host.querySelector<HTMLElement>(`[data-sidebar-row-id="${id}"] [role="button"]`)!;
    const render = (open: boolean) => root.render(createElement(StoreProvider, null, createElement(Sidebar, { open, onClose })));
    try {
      await act(async () => render(true));
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
        lastEventId: "",
      }));
      await vi.waitFor(() => expect(row("b")).not.toBeNull());
      await act(async () => row("b").click());
      expect(onClose).not.toHaveBeenCalled();
      await act(async () => row("b").click());
      expect(onClose).toHaveBeenCalledTimes(1);
      await act(async () => render(false));
      await act(async () => row("b").click());
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("closes the open drawer when the group whose chat is already open is tapped", async () => {
    const room = (id: string) => ({ id, threadId: `${id}-thread`, name: id, memberIds: [], messages: [] });
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async (path: string) =>
      path === "/api/bots?messages=200"
        ? new Response(JSON.stringify({ bots: [], groups: ["a", "b"].map(room) }))
        : new Response(JSON.stringify({ error: "not in this test" }), { status: 404 })));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const onClose = vi.fn();
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const row = () => host.querySelector<HTMLElement>('[data-sidebar-row-id="b"] button')!;
    try {
      await act(async () => root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: true, onClose }))));
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
        lastEventId: "",
      }));
      await vi.waitFor(() => expect(row()).not.toBeNull());
      await act(async () => row().click());
      expect(onClose).not.toHaveBeenCalled();
      await act(async () => row().click());
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("closes the open drawer for a find in the chat that is already open, and only then", async () => {
    let chat = "b";
    const hit = () => ({ threadId: `${chat}-thread`, messageId: "m1", botId: chat, name: chat, role: "user", kind: "text", at: 1, snippet: "needle here", matchStart: 0, matchLength: 6, onActivePath: true });
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async (path: string) =>
      path === "/api/bots?messages=200" ? new Response(JSON.stringify({ bots: ["a", "b"].map(bot), groups: [] }))
        : path.startsWith("/api/search") ? new Response(JSON.stringify({ hits: [hit()] }))
          : new Response(JSON.stringify({ error: "not in this test" }), { status: 404 })));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const onClose = vi.fn();
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const row = () => host.querySelector<HTMLElement>('[data-sidebar-row-id="b"] [role="button"]')!;
    const found = () => host.querySelector<HTMLButtonElement>("[data-search-results] button")!;
    const render = (open: boolean) => root.render(createElement(StoreProvider, null, createElement(Sidebar, { open, onClose })));
    const find = async () => {
      const search = host.querySelector<HTMLInputElement>("[data-sidebar-search] input")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "needle");
        search.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await vi.waitFor(() => expect(found()).not.toBeNull());
      await act(async () => found().click());
      expect(search.value).toBe("");
    };
    try {
      await act(async () => render(true));
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
        lastEventId: "",
      }));
      await vi.waitFor(() => expect(row()).not.toBeNull());
      await act(async () => row().click());
      await find();
      expect(onClose).toHaveBeenCalledTimes(1);
      await act(async () => render(false));
      await find();
      expect(onClose).toHaveBeenCalledTimes(1);
      // picking another chat closes the list by itself: a second close takes the cursor out of the find box
      chat = "a";
      await act(async () => render(true));
      await find();
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it.each(["unchanged", "Escape and retype", "compositionstart", "Korean composition"])("hands focus to find only for the clicked search (%s)", async (edit) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let release!: (response: Response) => void;
    const hit = { threadId: "old", messageId: "m1", botId: "b", name: "b", role: "user", kind: "text", at: 1, snippet: "needle", matchStart: 0, matchLength: 6, onActivePath: true };
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path === "/api/bots?messages=200") return Response.json({ bots: [bot("b")], groups: [] });
      if (path.startsWith("/api/search")) return Response.json({ hits: [hit] });
      if (path === "/api/bots/b/tasks/old") return new Promise<Response>((send) => { release = send; });
      return Response.json({ error: "not in this test" }, { status: 404 });
    }));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    function Find() {
      const { findSeed, closeFind } = useSearchFindSeed("old");
      return findSeed && createElement(ChatFindBar, { threadId: "old", initialQuery: findSeed.query, initialMessageId: findSeed.messageId, onClose: closeFind });
    }
    const render = (open: boolean) => act(async () => root.render(createElement(StoreProvider, null, createElement(Sidebar, { open, onClose() {} }), createElement(Find))));
    try {
      await render(true);
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }), lastEventId: "",
      }));
      const search = host.querySelector<HTMLInputElement>("[data-sidebar-search] input")!;
      const type = (value: string, isComposing = false) => act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, value);
        search.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing }));
      });
      await act(async () => search.focus());
      await type("needle");
      await act(async () => host.querySelector<HTMLButtonElement>("[data-search-results] button")!.click());
      expect(release).toBeTypeOf("function");
      const land = () => act(async () => release(Response.json({ bot: { ...bot("b"), threadId: "old" } })));
      if (edit === "unchanged") {
        await land();
        expect(search.value).toBe("");
        expect(document.activeElement).toBe(host.querySelector("[data-chat-find] input"));
        return;
      }
      await render(false);
      await render(true);
      await act(async () => search.focus());
      const composing = edit !== "Escape and retype";
      if (composing) {
        await act(async () => search.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
      } else {
        await act(async () => search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
        expect(search.value).toBe("");
      }
      const next = edit === "Korean composition" ? "needleㅎ" : "needle";
      if (edit !== "compositionstart") await type(next, composing);
      expect(search.value).toBe(next);
      await land();
      expect(search.value).toBe(next);
      expect(document.activeElement).toBe(search);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("closes the open drawer when Enter is pressed on the bot whose chat is already open", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async (path: string) =>
      path === "/api/bots?messages=200"
        ? new Response(JSON.stringify({ bots: ["a", "b"].map(bot), groups: [] }))
        : new Response(JSON.stringify({ error: "not in this test" }), { status: 404 })));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const onClose = vi.fn();
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const row = () => host.querySelector<HTMLElement>('[data-sidebar-row-id="b"] [role="button"]')!;
    const enter = () => row().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    try {
      await act(async () => root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: true, onClose }))));
      await act(async () => FakeEventSource.current!.onmessage?.({
        data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
        lastEventId: "",
      }));
      await vi.waitFor(() => expect(row()).not.toBeNull());
      await act(async () => enter());
      expect(onClose).not.toHaveBeenCalled();
      await act(async () => enter());
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

describe("phone drawer PC picker", () => {
  const devices = (count: number) => Array.from({ length: count }, (_, index) => ({
    deviceId: index === 0 ? "home" : "work",
    name: index === 0 ? "Home" : "Work",
    host: index === 0 ? "home.tail" : "work.tail",
    current: index === 0,
    offline: false,
  }));

  async function renderDrawer(count: number) {
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      const url = String(path);
      if (url.includes("/api/devices")) return new Response(JSON.stringify({ devices: devices(count) }));
      if (url.includes("/api/bots")) return new Response(JSON.stringify({ bots: [], groups: [], computerControl: {} }));
      return new Response("{}", { status: 200 });
    }));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    delete window.ogb;
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: true, onClose: () => {} }))));
    await act(async () => {
      await Promise.all(vi.mocked(fetch).mock.results.map((result) => result.value));
    });
    return {
      host,
      unmount: async () => {
        await act(async () => root.unmount());
        host.remove();
      },
    };
  }

  it("shows the PC picker on the drawer top bar with two PCs", async () => {
    const view = await renderDrawer(2);
    try {
      const drawer = view.host.querySelector("[data-phone-drawer]")!;
      const switcher = drawer.querySelector("[data-device-switcher]");
      expect(switcher?.textContent).toContain("Home");
      expect(switcher?.querySelector(".lucide-monitor")).not.toBeNull();
      expect(switcher?.parentElement?.className).toContain("min-w-0");
      expect(switcher?.parentElement?.parentElement?.className).toContain("justify-between");
      expect(switcher?.parentElement?.nextElementSibling?.querySelector("button")).not.toBeNull();
      await act(async () => switcher?.querySelector("button")?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
      const menu = document.querySelector("ul");
      expect(menu).not.toBeNull();
      expect(drawer.contains(menu)).toBe(false);
      expect(menu?.className).toContain("fixed");
    } finally {
      await view.unmount();
    }
  });

  it("shows only the centered PC icon in the icon rail", async () => {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, "1");
    const view = await renderDrawer(2);
    try {
      const switcher = view.host.querySelector("[data-phone-drawer] [data-device-switcher]")!;
      const tag = switcher.querySelector("button")!;
      expect(tag.textContent).toBe("");
      expect(tag.className).toContain("size-10");
      expect(tag.getAttribute("title")).toBe("Your PCs: Home");
      expect(switcher.parentElement?.className).toContain("justify-center");
    } finally {
      window.localStorage.removeItem(SIDEBAR_COLLAPSED_KEY);
      await view.unmount();
    }
  });

  it("hides the drawer PC picker with one PC", async () => {
    const view = await renderDrawer(1);
    try {
      expect(view.host.querySelector("[data-phone-drawer]")).not.toBeNull();
      expect(view.host.querySelector("[data-device-switcher]")).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  it("closes the picker menu when the drawer shuts", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      const url = String(path);
      if (url.includes("/api/devices")) return new Response(JSON.stringify({ devices: devices(2) }));
      if (url.includes("/api/bots")) return new Response(JSON.stringify({ bots: [], groups: [], computerControl: {} }));
      return new Response("{}", { status: 200 });
    }));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    delete window.ogb;
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const show = (open: boolean) => root.render(createElement(StoreProvider, null, createElement(Sidebar, { open, onClose: () => {} })));
    await act(async () => show(true));
    await act(async () => {
      await Promise.all(vi.mocked(fetch).mock.results.map((result) => result.value));
    });
    const liveMenu = () => {
      const list = document.querySelector("[data-device-id]")?.closest("ul");
      return list && !list.hasAttribute("inert") ? list : null;
    };
    try {
      const switcher = host.querySelector("[data-phone-drawer] [data-device-switcher]")!;
      await act(async () => switcher.querySelector("button")?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
      expect(liveMenu()).not.toBeNull();
      await act(async () => show(false));
      expect(liveMenu()).toBeNull();
      await act(async () => show(true));
      expect(liveMenu()).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
