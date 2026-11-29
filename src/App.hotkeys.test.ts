// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import App from "./App";
import {
  DRAWER_BADGE,
  DRAWER_BUTTON_LEFT,
  DRAWER_BUTTON_RIGHT,
  DRAWER_HEADER_LEFT,
  DRAWER_HEADER_RIGHT,
} from "@/lib/drawer-button";
import { paneRoom } from "@/lib/pane-width";
import { PHONE_HEADER_MENU_GAP, PHONE_MENU_BUTTON_PX } from "@/lib/phone-header";
import { closeShow } from "@/lib/show-pane";
import { CHAT_MIN_WIDTH } from "@/lib/sidebar-preferences";
import { LIGHT_SKIN_IDS, SKINS, SKIN_IDS, nextSkin, type SkinId } from "@/lib/skins";
import { lastViewedPanes } from "@/lib/terminal-panes";
import { SNAPSHOT_CACHE_KEY } from "@/state/snapshot-cache";

const app = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "App.tsx"), "utf8");
/** Every page whose header keeps the drawer button's corner clear. */
const HEADERS = [
  "BoardView.tsx",
  "ChatView.tsx",
  "GroupView.tsx",
  "JoinedRoomView.tsx",
  "RemoteTerminalView.tsx",
  "TeamRoomView.tsx",
  "TerminalWorkspace.tsx",
];
/** A Tailwind spacing class in px (one step is 4px), e.g. "max-md:pl-13" is 52 and "-right-1" is -4. */
const spacing = (classes: string, name: string) => {
  const match = new RegExp(String.raw`(?:^|\s)(-?)(?:max-md:)?${name}-(\d+(?:\.\d+)?)(?:\s|$)`).exec(classes);
  if (!match) throw new Error(`no ${name}- in "${classes}"`);
  return (match[1] ? -1 : 1) * Number(match[2]) * 4;
};

const MENU_LABEL = 'aria-label={menuQuestion ? t("ask.openBotList") : menuRoutine ? t("routine.openBotList") : t("chrome.openBotList")}';
const menuButtonSource = () => app.slice(app.indexOf(MENU_LABEL), app.indexOf("</button>", app.indexOf(MENU_LABEL)));

describe("phone drawer menu button", () => {
  it("sits top-right when the sidebar side is right, top-left otherwise", () => {
    const button = menuButtonSource();
    expect(button).toContain("sidebarOnRight ? DRAWER_BUTTON_RIGHT : DRAWER_BUTTON_LEFT");
    expect(button).toContain("md:hidden");
    expect(button).toContain("data-phone-menu");
    // The scene CSS picks the line color by this side.
    expect(button).toContain('data-side={sidebarOnRight ? "right" : "left"}');
    // Both sides share one inset and one top, so neither can drift from the header row.
    expect(DRAWER_BUTTON_LEFT).toBe(DRAWER_BUTTON_RIGHT.replace("right-3.5", "left-3.5"));
    expect(DRAWER_BUTTON_LEFT).toContain("top-[15px]");
  });

  it("has no box behind it, hovered or over a scene", () => {
    expect(menuButtonSource().split("<Menu")[0]).not.toMatch(/(?:^|[\s"`:])(?:hover:)?bg-/);
    const scenes = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "scenes", "scenes.css"), "utf8");
    const backed = [...scenes.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, selector, body]) => selector.includes("[data-phone-menu]") && /background/.test(body));
    expect(backed.map(([, selector]) => selector.trim())).toEqual([]);
  });

  it("keeps the unread dot visible, and tells the scene rules when the terminal covers the menu", () => {
    const button = menuButtonSource();
    const dot = button.match(/<span data-menu-unread[^>]*className=\{`([^`]*)`\}/)?.[1] ?? "";
    expect(dot).toContain("absolute ${DRAWER_BADGE}");
    expect(dot.split(/\s+/)).toEqual(expect.arrayContaining(["h-2", "w-2", "rounded-full", "bg-accent"]));
    expect(dot).not.toMatch(/opacity|invisible|hidden|sr-only/);
    expect(button).toContain("data-terminal-covers={terminalCovers || undefined}");
  });

  it("leaves the side pane toggle a bare icon on the phone", () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const scenes = readFileSync(join(dir, "scenes", "scenes.css"), "utf8");
    const backed = scenes.split("\n").filter((line) => line.includes("[data-show-pane-button]") && /background/.test(line));
    expect(backed.length).toBeGreaterThan(0);
    for (const line of backed) expect(line.trimStart()).toMatch(/^@media \(min-width: 768px\)/);
    const toggle = readFileSync(join(dir, "components", "ShowPaneButton.tsx"), "utf8");
    expect(toggle).not.toMatch(/(?:^|[\s"`])hover:bg-/);
  });

  it("centers on the same leading row every page header reserves", () => {
    expect(DRAWER_HEADER_LEFT).toBe(DRAWER_HEADER_RIGHT.replace("pr-", "pl-"));
    // 30px button centered on the row: 15 + 15 + 30 = 60.
    expect(DRAWER_HEADER_LEFT).toContain("max-md:min-h-[60px]");
    for (const header of HEADERS) {
      const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "components", header), "utf8");
      expect(source, header).toContain("sidebarOnRight ? DRAWER_HEADER_RIGHT : DRAWER_HEADER_LEFT");
    }
  });

  it("keeps the unread badge clear of every page title", () => {
    const badgeReach = PHONE_MENU_BUTTON_PX - spacing(DRAWER_BADGE, "right");
    expect(badgeReach).toBe(48);
    expect(spacing(DRAWER_HEADER_LEFT, "pl")).toBeGreaterThanOrEqual(badgeReach + PHONE_HEADER_MENU_GAP);
    expect(spacing(DRAWER_HEADER_RIGHT, "pr")).toBeGreaterThanOrEqual(badgeReach + PHONE_HEADER_MENU_GAP);
    expect(menuButtonSource()).toContain("absolute ${DRAWER_BADGE}");
  });

  it("badges other unread chats, excluding the open one", () => {
    const button = menuButtonSource();
    expect(button).toContain("data-menu-unread");
    expect(button).not.toMatch(/\{menuUnread\w*\}/);
    expect(app).toContain("collapsedUnreadCount(state.bots, state.groups, state.selectedId, joinedRooms)");
  });

  it("glows while another chat has a question or an open approval", () => {
    expect(menuButtonSource()).toContain('${menuAsking ? " needs-you-glow" : ""}');
    expect(app).toContain("anyChatNeedsYou(menuChats, menuExceptId)");
    expect(app).toContain("anyRoutineRinging(state.routineRuns, menuChats, menuExceptId)");
  });

  it("closes when App settings opens from the drawer and stays closed after", async () => {
    localStorage.setItem("omb-onboarding-done", "true");
    localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({
      bots: [{ id: "b1", threadId: "t1", name: "Scout", messages: [], modelSelection: { instanceId: "inst", model: "m" } }],
      groups: [],
      selectedId: "b1",
    }));
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: query.includes("max-width"), media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }) as unknown as MediaQueryList);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    vi.stubGlobal("EventSource", class { onmessage = null; close = vi.fn(); });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(App)));
      const menu = host.querySelector<HTMLButtonElement>('button[aria-label="Open bot list"]')!;
      const appSettings = host.querySelector<HTMLButtonElement>('[data-sidebar-profile-row] button[aria-label="App settings"]')!;
      await act(async () => menu.click());
      expect(menu.getAttribute("aria-expanded")).toBe("true");
      await act(async () => appSettings.click());
      expect(menu.getAttribute("aria-expanded")).toBe("false");
      await act(async () => appSettings.click());
      expect(menu.getAttribute("aria-expanded")).toBe("false");
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      localStorage.clear();
    }
  });
});

describe("settings section shortcuts", () => {
  it("opens Themes and Usage with Alt+T and Alt+U by physical key", () => {
    expect(app).toContain("e.altKey && !mod && !e.shiftKey");
    expect(app).toContain('e.code === "KeyT"');
    expect(app).toContain('e.code === "KeyU"');
    expect(app).toContain('section: "themes"');
    expect(app).toContain('section: "usage"');
    expect(app).toContain("toggleAppSettings");
  });

  it("opens Model index with Alt+I only", () => {
    expect(app).toContain('e.altKey && !mod && !e.shiftKey && e.code === "KeyI"');
    expect(app).not.toContain('e.code === "KeyM"');
    expect(app).toContain('section: "models-index"');
    const block = app.slice(app.indexOf('e.code === "KeyI"'), app.indexOf('section: "models-index"'));
    expect(block).toContain("e.stopPropagation()");
  });

  it("does not bind those jumps to Ctrl/Cmd", () => {
    const handler = app.slice(app.indexOf("const onKey = (e: KeyboardEvent)"), app.indexOf("window.addEventListener(\"keydown\", onKey)"));
    expect(handler).toMatch(/e\.code === "KeyT"/);
    expect(handler).toMatch(/e\.altKey && !mod/);
    expect(handler).not.toMatch(/mod && e\.key === "t"/);
  });
});

describe("worker list shortcut", () => {
  const openLists = () => [...document.body.querySelectorAll("[data-worker-list]:not([data-closing])")].filter((list) => !list.closest("[data-side-panel][data-closing]"));
  const paneList = () => vi.waitFor(() => {
    const list = document.body.querySelector<HTMLElement>("[data-side-panel]:not([data-closing]) [data-worker-list]");
    if (!list) throw new Error("no workers list in the side pane");
    return list;
  });
  const mount = async (group = false, phone = false, workers = true) => {
    localStorage.setItem("omb-onboarding-done", "true");
    const messages = workers ? [{ id: "l1", at: 1, role: "bot", kind: "launch", text: "Launched WORK\nLabel: WORK | Opus 5.5 | high\nWorking folder: C:\\repo\nSession: aaaaaaaa-1" }] : [];
    localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({
      bots: [{ id: "b1", threadId: "t1", name: "Scout", messages, modelSelection: { instanceId: "inst", model: "m" } }],
      groups: group ? [{ id: "g1", threadId: "tg1", name: "Team", memberIds: ["b1"], defaultResponder: { kind: "everyone" }, bulletin: "", messages }] : [],
      selectedId: group ? "g1" : "b1",
    }));
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    vi.stubGlobal("EventSource", class { onmessage = null; close = vi.fn(); });
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: phone && query.includes("max-width"), media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }) as unknown as MediaQueryList);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(createElement(App)));
    return {
      host,
      press: async (init: KeyboardEventInit = {}) => {
        const event = new KeyboardEvent("keydown", { code: "KeyW", key: "ㅈ", altKey: true, bubbles: true, cancelable: true, ...init });
        await act(async () => { window.dispatchEvent(event); });
        return event;
      },
      unmount: async () => {
        await act(async () => { root.unmount(); closeShow(); });
        host.remove();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        localStorage.clear();
      },
    };
  };

  it.each([[false, false], [true, false], [false, true], [true, true]])("toggles the active conversation with group=%s phone=%s", async (group, phone) => {
    const { host, press, unmount } = await mount(group, phone);
    try {
      const button = host.querySelector("[data-show-pane-button]")!;
      expect(host.querySelector("[data-worker-strip]")).toBeNull();
      expect(button.getAttribute("aria-pressed")).toBe("false");
      expect((await press()).defaultPrevented).toBe(true);
      expect(button.getAttribute("aria-pressed")).toBe("true");
      const list = await paneList();
      expect(list.textContent).toContain(group ? "Team's workers" : "Scout's workers");
      expect(document.body.querySelector('[data-side-panel] [role="tab"][aria-selected="true"]')?.textContent).toBe("Workers");
      await press();
      expect((openLists()[0] ?? null)).toBeNull();
    } finally {
      await unmount();
    }
  });

  it.each([false, true])("opens the list to its terminal row at 0 workers with phone=%s", async (phone) => {
    const { host, press, unmount } = await mount(false, phone, false);
    try {
      expect(host.querySelector("[data-show-pane-button]")?.getAttribute("aria-label")).toBe("0 working, 0 waiting, 0 failed, 0 done. Show workers");
      expect((await press()).defaultPrevented).toBe(true);
      const list = await paneList();
      expect(list.querySelectorAll("li")).toHaveLength(0);
      expect(list.lastElementChild?.hasAttribute("data-worker-terminal")).toBe(true);
    } finally {
      await unmount();
    }
  });

  it("prevents the Window mnemonic in a group with no workers", async () => {
    const { host, press, unmount } = await mount(true, false, false);
    try {
      expect(host.querySelector("[data-show-pane-button]")?.getAttribute("aria-label")).toBe("Show and media");
      expect((await press()).defaultPrevented).toBe(true);
      expect((openLists()[0] ?? null)).toBeNull();
    } finally {
      await unmount();
    }
  });

  it("ignores extra modifiers, repeats and composition", async () => {
    const { press, unmount } = await mount();
    try {
      expect((await press()).defaultPrevented).toBe(true);
      await press();
      for (const init of [{ shiftKey: true }, { ctrlKey: true }, { metaKey: true }, { repeat: true }, { isComposing: true }, { altKey: false }]) {
        expect((await press(init)).defaultPrevented).toBe(false);
        expect((openLists()[0] ?? null)).toBeNull();
      }
    } finally {
      await unmount();
    }
  });

  it("hands the side pane to the terminal when Ctrl+` follows Alt+W", async () => {
    const { host, press, unmount } = await mount();
    try {
      await press();
      await paneList();
      await press({ code: "Backquote", key: "`", ctrlKey: true, altKey: false });
      expect(host.querySelector('.orbit-terminal-overlay[data-open="true"]')?.hasAttribute("data-side")).toBe(true);
      expect(openLists()).toHaveLength(0);
    } finally {
      await unmount();
    }
  });

  it("hands the side pane to Workers when Alt+W follows Ctrl+`", async () => {
    const { host, press, unmount } = await mount();
    try {
      await press({ code: "Backquote", key: "`", ctrlKey: true, altKey: false });
      expect(host.querySelector('.orbit-terminal-overlay[data-open="true"]')?.hasAttribute("data-side")).toBe(true);
      expect((await press()).defaultPrevented).toBe(true);
      expect((await paneList()).textContent).toContain("Scout's workers");
      expect(host.querySelector('.orbit-terminal-overlay[data-open="true"]')).toBeNull();
    } finally {
      await unmount();
    }
  });

  it("holds the last committed desktop dock width through close", async () => {
    const { host, press, unmount } = await mount();
    const backquote = () => press({ code: "Backquote", key: "`", ctrlKey: true, altKey: false });
    const measure = Element.prototype.getBoundingClientRect;
    const widths: number[] = [];
    let width = 715;
    let onResize: (() => void) | undefined;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (!this.matches(".orbit-terminal-overlay")) return measure.call(this);
      widths.push(width);
      return new DOMRect(0, 0, width, 900);
    });
    vi.stubGlobal("ResizeObserver", class {
      constructor(private readonly callback: () => void) {}
      observe(target: Element) {
        if (target.matches(".orbit-terminal-overlay")) onResize = this.callback;
      }
      disconnect() {}
    });
    try {
      await backquote();
      const overlay = host.querySelector<HTMLElement>('.orbit-terminal-overlay[data-open="true"]')!;
      width = 632;
      await act(async () => onResize?.());
      width = 582;
      await backquote();
      expect(overlay.hasAttribute("data-closing")).toBe(true);
      expect(widths).toEqual([715, 632]);
      expect(overlay.style.getPropertyValue("--dock-exit-width")).toBe("632px");
    } finally {
      await unmount();
    }
  });

  it("resizes the docked terminal from the side pane's edge and keeps the shared width", async () => {
    localStorage.setItem("omb-pane-width", "800");
    const { host, press, unmount } = await mount();
    let width = 800;
    const measure = Element.prototype.getBoundingClientRect;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return this.matches(".orbit-terminal-overlay") ? new DOMRect(0, 0, width, 900) : measure.call(this);
    });
    const grow = async (overlay: HTMLElement) => {
      const grip = overlay.querySelector<HTMLElement>("[data-pane-edge] [role=separator]")!;
      await act(async () => { grip.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true })); });
    };
    try {
      await press({ code: "Backquote", key: "`", ctrlKey: true, altKey: false });
      const overlay = host.querySelector<HTMLElement>('.orbit-terminal-overlay[data-open="true"]')!;
      expect(overlay.querySelectorAll("[data-pane-edge]")).toHaveLength(1);
      expect(overlay.style.getPropertyValue("--pane-width")).toBe("800px");
      Object.defineProperty(overlay.parentElement!, "clientWidth", { configurable: true, value: 1400 });
      await grow(overlay);
      expect([overlay.style.getPropertyValue("--pane-width"), localStorage.getItem("omb-pane-width")]).toEqual(["824px", "824"]);
      // A narrow window still lets the terminal keep its own default width instead of snapping to the chat's minimum.
      Object.defineProperty(overlay.parentElement!, "clientWidth", { configurable: true, value: 800 });
      width = 440;
      await grow(overlay);
      expect(localStorage.getItem("omb-pane-width")).toBe("440");
    } finally {
      await unmount();
    }
  });

  it("widens the docked terminal in a 1046 px window as far as the chat's minimum and never below its default", async () => {
    localStorage.setItem("omb-pane-width", "422");
    const { host, press, unmount } = await mount();
    let width = 511;
    const measure = Element.prototype.getBoundingClientRect;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return this.matches(".orbit-terminal-overlay") ? new DOMRect(0, 0, width, 900) : measure.call(this);
    });
    const step = async (overlay: HTMLElement, key: string) => {
      const grip = overlay.querySelector<HTMLElement>("[data-pane-edge] [role=separator]")!;
      await act(async () => { grip.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
      width = Number(localStorage.getItem("omb-pane-width"));
    };
    try {
      await press({ code: "Backquote", key: "`", ctrlKey: true, altKey: false });
      const overlay = host.querySelector<HTMLElement>('.orbit-terminal-overlay[data-open="true"]')!;
      Object.defineProperty(overlay.parentElement!, "clientWidth", { configurable: true, value: 983 });
      await step(overlay, "ArrowRight");
      expect(width).toBe(511);
      for (let i = 0; i < 3; i++) await step(overlay, "ArrowLeft");
      expect(width).toBe(983 - CHAT_MIN_WIDTH);
    } finally {
      await unmount();
    }
  });

  it("keeps the terminal and side pane docks on one max and the terminal at least its default", () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const rule = (file: string, selector: string) => { const css = readFileSync(join(dir, file), "utf8"); return css.slice(css.indexOf(`${selector} {`)).match(/--dock: (clamp\(.*?\));/)![1]; };
    const dock = (expr: string, box: number, saved?: number) => {
      const css = expr.replace(/var\(--pane-width, ([^()]+|\w+\([^()]*\))\)/, saved === undefined ? "$1" : `${saved}px`).replace(/(\d+)(px|%|cqi)/g, (_, n: string, unit: string) => unit === "px" ? n : String((Number(n) * box) / 100));
      return Math.round(new Function("clamp", "max", "min", `return ${css}`)((lo: number, px: number, hi: number) => Math.max(lo, Math.min(px, hi)), Math.max, Math.min));
    };
    const terminal = rule("styles.css", ".orbit-terminal-overlay[data-side]");
    const pane = rule("components/VerifyWatch.css", ".verify-watch[data-wide]");
    for (const box of [983, 1636]) {
      expect([dock(terminal, box, 4000), dock(pane, box, 4000), paneRoom(box)]).toEqual([box - CHAT_MIN_WIDTH, box - CHAT_MIN_WIDTH, box - CHAT_MIN_WIDTH]);
      expect(dock(terminal, box, 380)).toBe(dock(terminal, box));
    }
    expect([dock(terminal, 983), dock(terminal, 1636)]).toEqual([511, 851]);
  });

  it("leaves the phone terminal without a resize edge", async () => {
    const { host, press, unmount } = await mount(false, true);
    try {
      await press({ code: "Backquote", key: "`", ctrlKey: true, altKey: false });
      expect(host.querySelector('.orbit-terminal-overlay[data-open="true"]')).not.toBeNull();
      expect(host.querySelector(".orbit-terminal-overlay [data-pane-edge]")).toBeNull();
    } finally {
      await unmount();
    }
  });

  it("shuts the terminal's own list when the docked terminal closes", async () => {
    const { host, press, unmount } = await mount();
    const backquote = () => press({ code: "Backquote", key: "`", ctrlKey: true, altKey: false });
    try {
      await backquote();
      const overlay = host.querySelector('.orbit-terminal-overlay[data-open="true"]')!;
      const chip = await vi.waitFor(() => {
        const found = overlay.querySelector<HTMLButtonElement>("[data-worker-strip]");
        if (!found) throw new Error("no worker strip in the terminal");
        return found;
      }, { timeout: 5000 });
      await act(async () => chip.click());
      expect(overlay.querySelector("[data-worker-list]")).not.toBeNull();
      await backquote();
      await backquote();
      expect(overlay.getAttribute("data-open")).toBe("true");
      expect(overlay.querySelector("[data-worker-list]")).toBeNull();
    } finally {
      await unmount();
    }
  });

  it.each([false, true])("opens chat search on Ctrl+F from the terminal only beside the chat with phone=%s", async (phone) => {
    const { host, press, unmount } = await mount(false, phone);
    try {
      await press({ code: "Backquote", key: "`", ctrlKey: true, altKey: false });
      const overlay = host.querySelector('.orbit-terminal-overlay[data-open="true"]')!;
      const key = new KeyboardEvent("keydown", { code: "KeyF", key: "f", ctrlKey: true, bubbles: true, cancelable: true });
      await act(async () => overlay.dispatchEvent(key));
      expect(key.defaultPrevented).toBe(!phone);
      expect(host.querySelector("[data-chat-find]") !== null).toBe(!phone);
    } finally {
      await unmount();
    }
  });

  it("leaves the worker list shut under App Settings", async () => {
    const { press, unmount } = await mount();
    try {
      await press({ code: "KeyT", key: "t" });
      expect((await press()).defaultPrevented).toBe(false);
      expect((openLists()[0] ?? null)).toBeNull();
    } finally {
      await unmount();
    }
  });

  it("hands focus back to the pane button when Alt+W closes the list", async () => {
    const { host, press, unmount } = await mount();
    try {
      await press();
      const inside = await paneList();
      inside.tabIndex = -1;
      inside.focus();
      expect(document.activeElement).toBe(inside);
      await press();
      expect((openLists()[0] ?? null)).toBeNull();
      expect(document.activeElement).toBe(host.querySelector("[data-show-pane-button]"));
    } finally {
      await unmount();
    }
  });
});

describe("theme cycle shortcut", () => {
  const handler = () =>
    app.slice(app.indexOf("const onKey = (e: KeyboardEvent)"), app.indexOf("window.addEventListener(\"keydown\", onKey)"));

  const dark = SKINS.filter((s) => !LIGHT_SKIN_IDS.has(s.id)).map((s) => s.id);
  const light = SKINS.filter((s) => LIGHT_SKIN_IDS.has(s.id)).map((s) => s.id);

  const order = [...dark, ...light];

  it("steps through the picker's dark-then-light order", () => {
    expect(nextSkin(dark[0])).toBe(dark[1]);
    expect(nextSkin(light[0])).toBe(light[1]);
  });

  it("crosses from last dark to first light", () => {
    expect(nextSkin(dark[dark.length - 1])).toBe(light[0]);
  });

  it("wraps from last light to first dark", () => {
    expect(nextSkin(light[light.length - 1])).toBe(dark[0]);
  });

  it("visits every skin once per lap", () => {
    const seen = [order[0]];
    for (let id = nextSkin(order[0]); id !== order[0]; id = nextSkin(id)) seen.push(id);
    expect(seen).toEqual(order);
  });

  it("falls back to the first skin for an unknown id", () => {
    expect(nextSkin("gone" as SkinId)).toBe(SKIN_IDS[0]);
  });

  it("binds Alt+Shift+T to cycling the skin and ignores repeat or IME composition", () => {
    expect(handler()).toContain('e.altKey && !mod && e.shiftKey && e.code === "KeyT"');
    expect(handler()).toContain("if (e.repeat || e.isComposing) return;");
    expect(handler()).toContain("nextSkin(current)");
    expect(handler()).toContain('applySkin(next, "hotkey")');
    expect(handler()).toContain("setThemeToast(");
  });

  it("shows the theme toast above an open model picker", () => {
    const picker = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "components", "ModelPicker.css"), "utf8");
    const backdrop = Number(picker.match(/\.model-cross-backdrop \{[^}]*z-index: (\d+)/)?.[1]);
    const toast = Number(app.match(/\{themeToast && \([\s\S]*?z-\[(\d+)\]/)?.[1]);
    expect(backdrop).toBeGreaterThan(0);
    expect(toast).toBeGreaterThan(backdrop);
  });

  it("keeps the shortcut comment in App-wide shortcuts up to date", () => {
    expect(app).toContain("Alt+Shift+T Cycle theme");
  });
});

describe("bot switch shortcuts", () => {
  it("keeps bracket navigation out of the app-wide shortcut handler", () => {
    const handler = app.slice(app.indexOf("const onKey = (e: KeyboardEvent)"), app.indexOf("window.addEventListener(\"keydown\", onKey)"));
    expect(handler).not.toContain('type: "newBot"');
    expect(handler).not.toContain("BracketLeft");
    expect(handler).not.toContain("BracketRight");
  });
});

describe("bot number shortcuts", () => {
  const handler = () =>
    app.slice(app.indexOf("const onKey = (e: KeyboardEvent)"), app.indexOf("window.addEventListener(\"keydown\", onKey)"));

  it("jumps to the Nth visible bot with Ctrl+1..Ctrl+9 in sidebar display order", () => {
    expect(handler()).toContain('e.altKey && !mod && !e.shiftKey');
    expect(handler()).toContain('data-sidebar-row-kind');
    expect(handler()).toContain('data-sidebar-row-id');
    expect(handler()).toContain('type: "select"');
    expect(handler()).toContain("Digit1");
    expect(handler()).toContain("Digit9");
  });

  it("jumps with Ctrl+1..Ctrl+9, never with Shift or Ctrl+Alt", () => {
    expect(handler()).toContain("e.ctrlKey && !e.metaKey && !e.altKey");
    expect(handler()).toContain("!e.shiftKey && (");
  });

  it("leaves Ctrl+0 zoom reset and the other Ctrl shortcuts alone", () => {
    const start = app.indexOf("const onKey = (e: KeyboardEvent)");
    const tight = app.slice(start, app.indexOf('window.addEventListener("keydown", onKey, true)', start));
    for (const code of ["Digit0", "Numpad0", "Backquote", "KeyK", "KeyF", "KeyZ"]) {
      expect(tight).not.toContain(code);
    }
  });

  it("uses capture so a focused terminal does not swallow Alt+digit", () => {
    expect(app).toContain('window.addEventListener("keydown", onKey, true)');
    expect(handler()).toContain("preventDefault");
    expect(handler()).toContain("stopPropagation");
  });

  it("no-ops past the end with no last-item magic for Ctrl+9", () => {
    expect(handler()).toMatch(/\[n - 1\]|\[digit - 1\]/);
    expect(handler()).toMatch(/if \(!id\) return/);
    expect(handler()).not.toContain("length - 1");
  });
});

describe("split number shortcuts", () => {
  const mount = async (workers = 2) => {
    localStorage.setItem("omb-onboarding-done", "true");
    localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({
      bots: ["Scout", "Map"].map((name, index) => ({ id: `b${index + 1}`, threadId: `t${index + 1}`, name, messages: [], modelSelection: { instanceId: "inst", model: "m" } })),
      groups: [],
      selectedId: "b1",
    }));
    const panes = [
      { sessionId: "main", main: true },
      ...Array.from({ length: workers }, (_, index) => ({ sessionId: `worker-${index + 1}`, label: `WORK-${index + 1}`, main: false })),
    ];
    const roster = vi.fn(async (path: string) => {
      const sessionId = new URL(path, "http://localhost").searchParams.get("sessionId") ?? "main";
      return new Response(JSON.stringify({ sessionId, generation: 1, screenText: sessionId, panes }));
    });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", vi.fn((input: string) => {
      const path = String(input);
      if (path.includes("/terminal") && !path.includes("pane-counts")) {
        return roster(path);
      }
      return new Promise<Response>(() => {});
    }));
    vi.stubGlobal("EventSource", class { onmessage = null; close = vi.fn(); });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(createElement(App)));
    return {
      host,
      roster,
      panes,
      press: async (code: string, init: KeyboardEventInit = {}) => {
        const event = new KeyboardEvent("keydown", { code, bubbles: true, cancelable: true, ...init });
        await act(async () => {
          const input = host.querySelector<HTMLTextAreaElement>(".orbit-terminal-overlay[data-open=true] textarea");
          input?.focus();
          (input ?? window).dispatchEvent(event);
        });
        return event;
      },
      terminal: () => host.querySelector('.orbit-terminal-overlay[data-open="true"]'),
      unmount: async () => {
        await act(async () => root.unmount());
        host.remove();
        lastViewedPanes.clear();
        vi.unstubAllGlobals();
        localStorage.clear();
      },
    };
  };

  it("switches bots with Ctrl+number from a focused terminal", async () => {
    const f = await mount();
    try {
      await f.press("Backquote", { ctrlKey: true });
      await vi.waitFor(() => expect(f.terminal()?.querySelector("textarea")).toBeTruthy());
      expect((await f.press("Digit2", { ctrlKey: true })).defaultPrevented).toBe(true);
      expect(f.host.querySelector('button[aria-label="Open Map\'s profile"]')).not.toBeNull();
      expect(f.terminal()).toBeNull();
    } finally { await f.unmount(); }
  });

  it("opens worker 2 of the current bot from chat with Alt+2", async () => {
    const f = await mount();
    try {
      await f.press("Digit2", { altKey: true });
      await vi.waitFor(() => expect(f.terminal()?.querySelector("pre")?.textContent).toBe("worker-2"));
      expect(f.host.querySelector('button[aria-label="Open Scout\'s profile"]')).not.toBeNull();
    } finally { await f.unmount(); }
  });

  it("selects worker 1 instead of Main with Alt+1", async () => {
    const f = await mount();
    try {
      await f.press("Backquote", { ctrlKey: true });
      await vi.waitFor(() => expect(f.terminal()?.querySelector("pre")?.textContent).toBe("main"));
      await f.press("Digit1", { altKey: true });
      await vi.waitFor(() => expect(f.terminal()?.querySelector("pre")?.textContent).toBe("worker-1"));
    } finally { await f.unmount(); }
  });

  it.each([0, 1])("leaves chat and the bot unchanged when worker 2 is missing (%s workers)", async (workers) => {
    const f = await mount(workers);
    try {
      await f.press("Digit2", { altKey: true });
      expect(f.terminal()).toBeNull();
      expect(f.host.querySelector('button[aria-label="Open Scout\'s profile"]')).not.toBeNull();
    } finally { await f.unmount(); }
  });

  it("opens a worker with the numpad and ignores extra modifiers", async () => {
    const f = await mount();
    try {
      for (const init of [{ shiftKey: true }, { ctrlKey: true }, { metaKey: true }]) {
        expect((await f.press("Digit2", { altKey: true, ...init })).defaultPrevented).toBe(false);
        expect(f.terminal()).toBeNull();
      }
      await f.press("Numpad2", { altKey: true });
      await vi.waitFor(() => expect(f.terminal()?.querySelector("pre")?.textContent).toBe("worker-2"));
      await f.press("Digit9", { altKey: true });
      expect(f.terminal()?.querySelector("pre")?.textContent).toBe("worker-2");
    } finally { await f.unmount(); }
  });

  it("ignores a roster that arrives after switching bots", async () => {
    const f = await mount();
    try {
      let resolve!: (response: Response) => void;
      f.roster.mockImplementationOnce(() => new Promise<Response>((done) => { resolve = done; }));
      await f.press("Digit1", { altKey: true });
      await f.press("Digit2", { ctrlKey: true });
      await act(async () => { resolve(new Response(JSON.stringify({ panes: f.panes }))); });
      expect(f.terminal()).toBeNull();
      expect(f.host.querySelector('button[aria-label="Open Map\'s profile"]')).not.toBeNull();
    } finally { await f.unmount(); }
  });

  it("keeps the latest worker shortcut when roster replies arrive out of order", async () => {
    const f = await mount();
    try {
      let resolve!: (response: Response) => void;
      f.roster.mockImplementationOnce(() => new Promise<Response>((done) => { resolve = done; }));
      await f.press("Digit2", { altKey: true });
      await f.press("Digit1", { altKey: true });
      await vi.waitFor(() => expect(f.terminal()?.querySelector("pre")?.textContent).toBe("worker-1"));
      await act(async () => { resolve(new Response(JSON.stringify({ panes: f.panes }))); });
      expect(f.terminal()?.querySelector("pre")?.textContent).toBe("worker-1");
    } finally { await f.unmount(); }
  });
});

describe("terminal attention routing", () => {
  it("includes terminal attention in the taskbar count", () => {
    expect(app).toContain("unreadConversationCount(state.bots, state.groups, joinedRooms) + terminalAttentionCount(state.terminalAttention)");
  });

  it("keys each attention event by PTY session without marking chat unread", () => {
    const start = app.indexOf("const offAttention");
    const end = app.indexOf("}, [dispatch, terminalOpen]);", start);
    const handler = app.slice(start, end);

    expect(handler).toContain("id: sessionId");
    expect(handler).toContain("terminalAttentionKey(botId, sessionId)");
    expect(handler).toContain('type: "markTerminalAttention"');
    expect(handler.indexOf('type: "markTerminalAttention"')).toBeLessThan(handler.indexOf("buildTerminalNotification"));
    expect(handler).not.toContain('type: "markUnread"');
  });

  it("marks attention but skips the popup while terminal popups are off", () => {
    const start = app.indexOf("const offAttention");
    const end = app.indexOf("}, [dispatch, terminalOpen]);", start);
    const handler = app.slice(start, end);

    expect(handler).toContain("if (!terminalPopupsEnabled()) return;");
    expect(handler.indexOf('type: "markTerminalAttention"')).toBeLessThan(handler.indexOf("if (!terminalPopupsEnabled())"));
    expect(handler.indexOf("if (!terminalPopupsEnabled())")).toBeLessThan(handler.indexOf("buildTerminalNotification"));
  });

  it("carries the exact terminal session through notification clicks", () => {
    expect(app).toContain("buildTerminalNotification(bot, reason, sessionId)");
    expect(app).toContain("terminalAttentionForBot(latestState.current.terminalAttention, target.botId)");
    expect(app).toContain("openNotificationTarget(dispatch, target, current)");
    expect(app).toContain("if (!terminalOpen || !bot || !document.hasFocus()) return;");
    expect(app).toContain('window.addEventListener("focus", acknowledgeVisible)');
    expect(app).toContain('type: "ackTerminalAttention"');
    expect(app).toContain("const acknowledge = window.ogb?.terminal?.acknowledge");
    expect(app).toContain("acknowledge(attention.sessionId)");
  });

  it("keeps targeted acknowledgements scoped by bot while a notification click settles", () => {
    expect(app).toContain("useRef(new Map<string, Set<string>>())");
    expect(app).toContain("const targeted = pendingTerminalAcknowledgements.current.get(bot.id)");
    expect(app).toContain("if (targeted.size === 0) pendingTerminalAcknowledgements.current.delete(bot.id)");
  });
});

describe("terminal close routing", () => {
  it("subscribes to onClosed once and clears attention without re-acknowledging the pane", () => {
    const start = app.indexOf("const offClosed");
    const end = app.indexOf("}, [dispatch]);", start);
    const handler = app.slice(start, end);

    expect(handler).toContain("window.ogb?.terminal?.onClosed?.(({ id: sessionId, botId })");
    expect(handler).toContain("terminalAttentionKey(botId, sessionId)");
    expect(handler).toContain("clearTerminalAttention({ botId, sessionId })");
    expect(handler).not.toContain("window.ogb?.terminal?.acknowledge");
  });

  it("shares the ackTerminalAttention dispatch and ref cleanup with the acknowledge path", () => {
    const start = app.indexOf("const clearTerminalAttention");
    const end = app.indexOf("const acknowledgeTerminalAttention");
    const handler = app.slice(start, end);

    expect(handler).toContain("handledTerminalAttention.current.delete(key)");
    expect(handler).toContain('type: "ackTerminalAttention"');
  });
});

describe("terminal pane shortcuts", () => {
  const handler = () =>
    app.slice(app.indexOf("const onKey = (e: KeyboardEvent)"), app.indexOf("window.addEventListener(\"keydown\", onKey)"));

  it("routes Alt+digit to a worker roster lookup before bot selection", () => {
    const pane = handler().slice(handler().indexOf("if (n !== null && e.altKey)"), handler().indexOf('data-sidebar-row-kind'));
    expect(pane).toContain("e.preventDefault()");
    expect(pane).toContain("e.stopPropagation()");
    expect(pane).toContain("workerPaneOrder(snapshot?.panes ?? [], workerRuns(visibleMessages(bot)))[n - 1]");
    expect(pane).toContain("return;");
    expect(app).toContain("paneFocus={botPaneFocus}");
    expect(pane).toContain("openTerminalPane(sessionId)");
  });

  it("focuses the notifying pane from both toast clicks and the in-app attention", () => {
    const notification = app.slice(app.indexOf("const openTerminalNotification"), app.indexOf("const openTerminalAttention"));
    const attention = app.slice(app.indexOf("const openTerminalAttention"), app.indexOf("useEffect(() => {\n    const acknowledgeVisible"));
    const click = app.slice(app.indexOf("window.ogb?.onNotificationClick"), app.indexOf("// A tapped push notification"));
    expect(notification).toContain("setPaneFocus({ sessionId: target.terminalSessionId })");
    expect(attention).toContain("setPaneFocus({ sessionId: attention.sessionId })");
    expect(click).toContain("setPaneFocus({ sessionId: target.terminalSessionId })");
    expect(app).toContain("paneFocus={botPaneFocus}");
  });

  it("keeps Alt+digit on workers and Ctrl+digit on bots everywhere", () => {
    const h = handler();
    expect(h.indexOf("n !== null && e.altKey")).toBeLessThan(h.indexOf('type: "select"'));
    expect(h).not.toMatch(/e\.ctrlKey && terminalOpen/);
    expect(h).toContain("e.ctrlKey && !e.metaKey && !e.altKey");
    expect(h).toContain('type: "select", id');
  });
});

describe("conversation layout", () => {
  it("clips the hidden terminal overlay instead of making the chat scrollable", () => {
    // overflow-hidden is still programmatically scrollable: a terminal tab scrollIntoView shifted the chat under the sidebar.
    expect(app).toMatch(/ref=\{conversationRef\} className=\{[^}]*\boverflow-clip md:flex-row /);
  });
});

describe("model picker owns Alt+T", () => {
  const mount = async () => {
    localStorage.setItem("omb-onboarding-done", "true");
    localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({
      bots: [{ id: "b1", threadId: "t1", name: "Scout", messages: [], modelSelection: { instanceId: "inst", model: "m" } }],
      groups: [],
      selectedId: "b1",
    }));
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    vi.stubGlobal("EventSource", class { onmessage = null; close = vi.fn(); });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(createElement(App)));
    return {
      press: async (shiftKey: boolean) => {
        const event = new KeyboardEvent("keydown", { code: "KeyT", key: "t", altKey: true, shiftKey, bubbles: true, cancelable: true });
        await act(async () => { window.dispatchEvent(event); });
        return event;
      },
      unmount: async () => {
        await act(async () => root.unmount());
        host.remove();
        document.querySelector("[data-model-picker-content]")?.remove();
        document.documentElement.removeAttribute("data-skin");
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        localStorage.clear();
      },
    };
  };

  it("leaves the theme and Settings alone while the picker is open", async () => {
    const { press, unmount } = await mount();
    try {
      const picker = document.body.appendChild(document.createElement("div"));
      picker.setAttribute("data-model-picker-content", "");
      const before = document.documentElement.dataset.skin;
      expect((await press(true)).defaultPrevented).toBe(false);
      expect((await press(false)).defaultPrevented).toBe(false);
      expect(document.documentElement.dataset.skin).toBe(before);
    } finally {
      await unmount();
    }
  });

  it("still cycles the theme and opens Themes with no picker open", async () => {
    const { press, unmount } = await mount();
    try {
      const before = document.documentElement.dataset.skin;
      expect((await press(true)).defaultPrevented).toBe(true);
      expect(document.documentElement.dataset.skin).not.toBe(before);
      expect((await press(false)).defaultPrevented).toBe(true);
    } finally {
      await unmount();
    }
  });
});
