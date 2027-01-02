// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeAll, describe, expect, it, vi } from "vitest";
import App from "./App";
import {
  DRAWER_BADGE,
  DRAWER_BUTTON_LEFT,
  DRAWER_BUTTON_RIGHT,
  DRAWER_HEADER_LEFT,
  DRAWER_HEADER_MIDDLE_LEFT,
  DRAWER_HEADER_MIDDLE_RIGHT,
  DRAWER_HEADER_RIGHT,
  DRAWER_PANEL_HEADER,
} from "@/lib/drawer-button";
import { PANE_FLOOR, PANE_MIN, paneRoom } from "@/lib/pane-width";
import { PHONE_HEADER_MENU_GAP, PHONE_MENU_BUTTON_PX } from "@/lib/phone-header";
import { closeShow } from "@/lib/show-pane";
import { CHAT_MIN_WIDTH } from "@/lib/sidebar-preferences";
import { LIGHT_SKIN_IDS, OFFERED_SKINS, nextSkin, type SkinId } from "@/lib/skins";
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
/** What every platform but the Mac app sees. */
const elsewhere = (classes: string) => classes.split(" ").filter((name) => !name.startsWith("mac:")).join(" ");
/** The classes a narrow Mac window adds, without their prefixes. */
const narrowMac = (classes: string) => classes.split(" ").filter((name) => name.startsWith("mac:")).join(" ").replaceAll("mac:", "");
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
    expect(elsewhere(DRAWER_BUTTON_LEFT)).toBe(DRAWER_BUTTON_RIGHT.replace("right-3.5", "left-3.5"));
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
    expect(elsewhere(DRAWER_HEADER_LEFT)).toBe(elsewhere(DRAWER_HEADER_RIGHT).replace("pr-", "pl-"));
    // 30px button centered on the row: 15 + 15 + 30 = 60.
    expect(DRAWER_HEADER_LEFT).toContain("max-md:min-h-[60px]");
    for (const header of HEADERS) {
      const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "components", header), "utf8");
      expect(source, header).toContain("sidebarOnRight ? DRAWER_HEADER_RIGHT : DRAWER_HEADER_LEFT");
    }
  });

  it("clears the three Mac window buttons, and the headers clear both", () => {
    // 16px in, three 14px buttons with 6px between them.
    const macButtonsEnd = 16 + 3 * 14 + 2 * 6;
    const menu = spacing(narrowMac(DRAWER_BUTTON_LEFT), "left");
    expect(menu).toBeGreaterThan(macButtonsEnd);
    expect(narrowMac(DRAWER_BUTTON_RIGHT)).toBe("");
    const menuReach = menu + 30 - spacing(DRAWER_BADGE, "right");
    expect(spacing(narrowMac(DRAWER_HEADER_LEFT), "pl")).toBeGreaterThanOrEqual(menuReach + PHONE_HEADER_MENU_GAP);
    expect(spacing(narrowMac(DRAWER_HEADER_RIGHT), "pl")).toBeGreaterThan(macButtonsEnd);
    // At every width: a bot list on the right leaves the corner to the page.
    expect(DRAWER_HEADER_RIGHT).toMatch(/(?:^|\s)mac:pl-/);
    for (const middle of [DRAWER_HEADER_MIDDLE_LEFT, DRAWER_HEADER_MIDDLE_RIGHT]) {
      expect(spacing(elsewhere(middle), "pl")).toBe(spacing(elsewhere(middle), "pr"));
      expect(spacing(narrowMac(middle), "pl")).toBe(spacing(narrowMac(middle), "pr"));
    }
  });

  it("clears the three Mac window buttons at the head of a side panel that fills the window", () => {
    expect(spacing(narrowMac(DRAWER_PANEL_HEADER), "pl")).toBe(spacing(narrowMac(DRAWER_HEADER_RIGHT), "pl"));
    const dir = dirname(fileURLToPath(import.meta.url));
    for (const panel of ["SettingsPanel.tsx", "RoomDetailsPanel.tsx"]) {
      expect(readFileSync(join(dir, "components", panel), "utf8"), panel).toContain("max-md:pr-0\", DRAWER_PANEL_HEADER)");
    }
    expect(readFileSync(join(dir, "components", "ShowPane.tsx"), "utf8")).toContain('className="show-pane-head orbit-page-header"');
    expect(readFileSync(join(dir, "styles.css"), "utf8")).toMatch(/"darwin"\] \.show-pane-head \{\s+padding-left: 80px;/);
  });

  it("lets a narrow Mac window be moved by the header, with its buttons and what covers it left alone", () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const css = readFileSync(join(dir, "styles.css"), "utf8").replaceAll("\r\n", "\n");
    const rules = css.slice(css.indexOf("@media (width < 48rem) {\n  html[data-orbit-caption=\"darwin\"]"), css.indexOf(".orbit-mark-rings {"));
    expect(rules).toContain("-webkit-app-region: drag;");
    for (const header of [DRAWER_HEADER_LEFT, DRAWER_HEADER_RIGHT]) expect(header.split(" ")).toContain("orbit-page-header");
    expect(rules).toContain(".orbit-page-header :is(a, button, input, [role], [tabindex])");
    expect(rules).toContain(':not(:has([aria-modal="true"], [data-phone-menu][aria-expanded="true"]))');
    // the button's own spot is cut out of the drag strip by the box that holds it
    expect(rules).toContain("[data-menu-shell]:has(> [data-phone-menu])::after");
    expect(app).toMatch(/data-menu-shell="">\s+\{phoneMenu\(\)\}/);
    for (const [, selector] of rules.matchAll(/^ {2}(html.*) \{$/gm)) expect(selector).toContain('[data-orbit-caption="darwin"]');
    expect(readFileSync(join(dir, "main.tsx"), "utf8")).toContain('platform === "win32" || platform === "darwin"');
    for (const call of ["CallView.tsx", "GroupCallView.tsx"]) {
      expect(readFileSync(join(dir, "components", call), "utf8"), call).toContain('<div data-call-cover="" className="absolute inset-0');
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
    expect(app).toContain("collapsedUnreadCount(store.bots, store.groups, store.selectedId, joinedRooms)");
  });

  it("glows while another chat has a question or an open approval", () => {
    expect(menuButtonSource()).toContain('${menuAsking ? " needs-you-glow" : ""}');
    expect(app).toContain("anyChatNeedsYou(chats, exceptId, store.routines)");
    expect(app).toContain("anyRoutineRinging(store.routineRuns, chats, exceptId)");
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
    expect(app).toContain('e.code === shortcutCode("themes")');
    expect(app).toContain('e.code === shortcutCode("usage")');
    expect(app).toContain('section: "themes"');
    expect(app).toContain('section: "usage"');
    expect(app).toContain("toggleAppSettings");
  });

  it("opens Model index with Alt+I only", () => {
    expect(app).toContain('e.altKey && !mod && !e.shiftKey && e.code === shortcutCode("modelsIndex")');
    expect(app).not.toContain('e.code === "KeyM"');
    expect(app).toContain('section: "models-index"');
    const block = app.slice(app.indexOf('e.code === shortcutCode("modelsIndex")'), app.indexOf('section: "models-index"'));
    expect(block).toContain("e.stopPropagation()");
  });

  it("does not bind those jumps to Ctrl/Cmd", () => {
    const handler = app.slice(app.indexOf("const onKey = (e: KeyboardEvent)"), app.indexOf("window.addEventListener(\"keydown\", onKey)"));
    expect(handler).toMatch(/e\.code === shortcutCode\("themes"\)/);
    expect(handler).toMatch(/e\.altKey && !mod/);
    expect(handler).not.toMatch(/mod && e\.key === "t"/);
  });
});

describe("worker list shortcut", () => {
  // The side pane loads on its first opening, which took most of the second paneList waits.
  beforeAll(() => import("./components/ShowPane"));
  // A tab behind the open one stays mounted with data-kept.
  const openLists = () => [...document.body.querySelectorAll("[data-worker-list]:not([data-closing], [data-kept]), [data-people-list]:not([data-closing], [data-kept])")].filter((list) => !list.closest("[data-side-panel][data-closing]"));
  const panel = () => document.body.querySelector<HTMLElement>("aside[data-verify-watch]:not([data-closing])");
  const terminalTab = () => document.body.querySelector<HTMLElement>('aside[data-tab="terminal"]:not([data-closing]) [data-pane-terminal]');
  const paneList = (group = false) => vi.waitFor(() => {
    const list = document.body.querySelector<HTMLElement>(`[data-side-panel]:not([data-closing]) ${group ? "[data-people-list]" : "[data-worker-list]"}`);
    if (!list) throw new Error(`no ${group ? "members" : "workers"} list in the side pane`);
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
      const list = await paneList(group);
      if (group) {
        expect(list.textContent).toContain("Team");
        expect(list.querySelector("[data-member-worker]")?.textContent).toContain("WORK");
      } else expect(list.textContent).toContain("Scout's workers");
      expect(document.body.querySelector('[data-side-panel] [role="tab"][aria-selected="true"]')?.textContent).toBe(group ? "Members" : "Workers");
      await press();
      expect((openLists()[0] ?? null)).toBeNull();
    } finally {
      await unmount();
    }
  });

  it.each([false, true])("opens the list at 0 workers, with no terminal row, phone=%s", async (phone) => {
    const { host, press, unmount } = await mount(false, phone, false);
    try {
      expect(host.querySelector("[data-show-pane-button]")?.getAttribute("aria-label")).toBe("0 working, 0 waiting, 0 failed, 0 done. Show workers");
      expect((await press()).defaultPrevented).toBe(true);
      const list = await paneList();
      expect(list.querySelectorAll("li")).toHaveLength(0);
      expect(list.querySelector("[data-worker-terminal]")).toBeNull();
    } finally {
      await unmount();
    }
  });

  it("prevents the Window mnemonic in a group with no workers", async () => {
    const { host, press, unmount } = await mount(true, false, false);
    try {
      expect(host.querySelector("[data-show-pane-button]")?.getAttribute("aria-label")).toBe("Side pane");
      expect((await press()).defaultPrevented).toBe(true);
      const list = await paneList(true);
      expect(list.textContent).toContain("Team");
      expect(list.querySelectorAll("[data-member-worker]")).toHaveLength(0);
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
      expect(panel()?.dataset.tab).toBe("terminal");
      expect(host.querySelector('.orbit-terminal-overlay[data-open="true"]')).toBeNull();
      expect(openLists()).toHaveLength(0);
    } finally {
      await unmount();
    }
  });

  it("hands the side pane to Workers when Alt+W follows Ctrl+`", async () => {
    const { press, unmount } = await mount();
    try {
      await press({ code: "Backquote", key: "`", ctrlKey: true, altKey: false });
      const aside = panel();
      expect(aside?.dataset.tab).toBe("terminal");
      expect((await press()).defaultPrevented).toBe(true);
      expect((await paneList()).textContent).toContain("Scout's workers");
      expect(panel()).toBe(aside);
      expect(terminalTab()).toBeNull();
    } finally {
      await unmount();
    }
  });

  it("resizes the Terminal tab from the pane's one edge and keeps that width on the other tabs", async () => {
    localStorage.setItem("omb-pane-width", "800");
    const { press, unmount } = await mount();
    try {
      await press({ code: "Backquote", key: "`", ctrlKey: true, altKey: false });
      const aside = await vi.waitFor(() => {
        const found = panel();
        if (found?.dataset.tab !== "terminal") throw new Error("no Terminal tab");
        return found;
      });
      const width = () => aside.style.getPropertyValue("--pane-width");
      vi.spyOn(aside, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, parseFloat(width()), 900));
      Object.defineProperty(aside.closest(".verify-watch-dock")!, "clientWidth", { configurable: true, value: 1400 });
      expect(document.body.querySelectorAll("[data-pane-edge]")).toHaveLength(1);
      expect(width()).toBe("800px");
      const grip = aside.querySelector<HTMLElement>("[data-pane-edge] [role=separator]")!;
      await act(async () => { grip.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true })); });
      expect([width(), localStorage.getItem("omb-pane-width")]).toEqual(["824px", "824"]);
      await press();
      await paneList();
      expect(panel()).toBe(aside);
      expect(width()).toBe("824px");
    } finally {
      await unmount();
    }
  });

  const rule = (file: string, selector: string) => { const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), file), "utf8"); return css.slice(css.indexOf(`${selector} {`)).match(/--dock: (clamp\(.*?\));/)?.[1] ?? ""; };
  const dock = (expr: string, box: number, saved?: number) => {
    const css = expr.replace(/var\(--pane-width, ([^()]+|\w+\([^()]*\))\)/, saved === undefined ? "$1" : `${saved}px`).replace(/(\d+)(px|%|cqi)/g, (_, n: string, unit: string) => unit === "px" ? n : String((Number(n) * box) / 100));
    const snap = (_: string, px: number, step: number) => Math.floor(px / step) * step;
    return Math.round(new Function("clamp", "max", "min", "round", "down", `return ${css}`)((lo: number, px: number, hi: number) => Math.max(lo, Math.min(px, hi)), Math.max, Math.min, snap, "down"));
  };

  it("keeps the side pane's dock max on the chat's minimum, as its edge does", () => {
    const pane = rule("components/VerifyWatch.css", ".verify-watch[data-wide]");
    for (const box of [983, 1636]) expect([dock(pane, box, 4000), paneRoom(box)]).toEqual([box - CHAT_MIN_WIDTH, box - CHAT_MIN_WIDTH]);
  });

  it("keeps the pane's dragged width when the Terminal tab opens, down to the 500 px floor, on every tab", async () => {
    const { press, unmount } = await mount();
    try {
      await press({ code: "Backquote", key: "`", ctrlKey: true, altKey: false });
      await vi.waitFor(() => expect(panel()?.matches(".verify-watch[data-wide]") && panel()!.querySelector(":scope > [data-pane-terminal]")).toBeTruthy());
    } finally {
      await unmount();
    }
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "components/VerifyWatch.css"), "utf8");
    const docks = [...css.matchAll(/\.verify-watch\[data-wide\][^{]*\{ --dock: (clamp\(.*?\));/g)].map(([, expr]) => expr);
    expect(docks.length).toBeGreaterThan(0);
    for (const expr of docks) {
      expect([dock(expr, 983, PANE_MIN), dock(expr, 983), dock(expr, 1636, 700), dock(expr, 983, 4000)]).toEqual([PANE_FLOOR, PANE_FLOOR, 700, 983 - CHAT_MIN_WIDTH]);
      // A dock too narrow for the floor plus the chat's minimum keeps the chat's minimum, never overlapping it
      expect([dock(expr, 800, PANE_MIN), dock(expr, 900, PANE_MIN)]).toEqual([PANE_MIN, 900 - CHAT_MIN_WIDTH]);
    }
  });

  it("keeps the narrowest side pane wide enough for 58 terminal columns, where PowerShell ls still prints file names", () => {
    // Measured in the Terminal tab at 13 px: columns = floor((pane px - 59) / 7.6)
    expect(Math.floor((PANE_FLOOR - 59) / 7.6)).toBeGreaterThanOrEqual(58);
  });

  it("opens the phone's terminal with Ctrl+` after the window narrows with it closed", async () => {
    const { host, press, unmount } = await mount();
    try {
      const media = vi.mocked(window.matchMedia);
      const flips = media.mock.results.flatMap((result) => vi.mocked(result.value.addEventListener).mock.calls).filter(([type]) => type === "change").map(([, flip]) => flip as () => void);
      media.mockImplementation((query) => ({ matches: query.includes("max-width"), media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }) as unknown as MediaQueryList);
      await act(async () => { for (const flip of flips) flip(); });
      await press({ code: "Backquote", key: "`", ctrlKey: true, altKey: false });
      expect(host.querySelector('.orbit-terminal-overlay[data-open="true"]')).not.toBeNull();
      expect(terminalTab()).toBeNull();
    } finally {
      await unmount();
    }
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

  it("shuts the terminal's own list when the Terminal tab closes", async () => {
    const { press, unmount } = await mount();
    const backquote = () => press({ code: "Backquote", key: "`", ctrlKey: true, altKey: false });
    try {
      await backquote();
      const chip = await vi.waitFor(() => {
        const found = terminalTab()?.querySelector<HTMLButtonElement>("[data-worker-strip]");
        if (!found) throw new Error("no worker strip in the terminal");
        return found;
      }, { timeout: 5000 });
      await act(async () => chip.click());
      expect(terminalTab()!.querySelector("[data-worker-list]")).not.toBeNull();
      await backquote();
      expect(terminalTab()).toBeNull();
      await backquote();
      expect(terminalTab()).not.toBeNull();
      expect(terminalTab()!.querySelector("[data-worker-list]")).toBeNull();
    } finally {
      await unmount();
    }
  });

  it.each([false, true])("opens Find on Korean Cmd+F with group=%s", async (group) => {
    const { host, press, unmount } = await mount(group);
    try {
      const key = await press({ code: "KeyF", key: "ㄹ", metaKey: true, altKey: false });
      expect(key.defaultPrevented).toBe(true);
      expect(Boolean(host.querySelector("[data-chat-find]"))).toBe(true);
    } finally {
      await unmount();
    }
  });

  it.each([false, true])("leaves a Find key with Alt in it to the typed character with group=%s", async (group) => {
    const { host, press, unmount } = await mount(group);
    try {
      for (const init of [{ key: "[", ctrlKey: true }, { key: "ƒ", metaKey: true }, { key: "φ", ctrlKey: true }, { key: "f", ctrlKey: true }]) {
        expect((await press({ code: "KeyF", ...init, altKey: true })).defaultPrevented, init.key).toBe(false);
        expect(Boolean(host.querySelector("[data-chat-find]")), init.key).toBe(false);
      }
    } finally {
      await unmount();
    }
  });

  it.each([false, true])("opens chat search on Ctrl+F from the terminal only beside the chat with phone=%s", async (phone) => {
    const { host, press, unmount } = await mount(false, phone);
    try {
      await press({ code: "Backquote", key: "`", ctrlKey: true, altKey: false });
      const terminal = await vi.waitFor(() => {
        const found = phone ? host.querySelector('.orbit-terminal-overlay[data-open="true"]') : terminalTab();
        if (!found) throw new Error("no terminal");
        return found;
      });
      const key = new KeyboardEvent("keydown", { code: "KeyF", key: "f", ctrlKey: true, bubbles: true, cancelable: true });
      await act(async () => terminal.dispatchEvent(key));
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

  const dark = OFFERED_SKINS.filter((s) => !LIGHT_SKIN_IDS.has(s.id)).map((s) => s.id);
  const light = OFFERED_SKINS.filter((s) => LIGHT_SKIN_IDS.has(s.id)).map((s) => s.id);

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
    expect(nextSkin("gone" as SkinId)).toBe(order[0]);
  });

  it("binds Alt+Shift+T to cycling the skin and ignores repeat or IME composition", () => {
    expect(handler()).toContain('e.altKey && !mod && e.shiftKey && e.code === shortcutCode("themeCycle")');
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
    expect(handler()).toContain("sidebarBotIds()[n - 1]");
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
          const input = document.querySelector<HTMLTextAreaElement>('aside[data-tab="terminal"]:not([data-closing]) [data-pane-terminal] textarea');
          input?.focus();
          (input ?? window).dispatchEvent(event);
        });
        return event;
      },
      terminal: () => document.querySelector('aside[data-tab="terminal"]:not([data-closing]) [data-pane-terminal]'),
      unmount: async () => {
        await act(async () => { root.unmount(); closeShow(); });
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
    expect(app).toContain("terminalAttentionForBot(readStore().terminalAttention, target.botId)");
    expect(app).toContain("openNotificationTarget(dispatch, target, current, false, uncoveredThread.current)");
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
    const pane = handler().slice(handler().indexOf("if (n !== null && e.altKey)"), handler().indexOf("sidebarBotIds()"));
    expect(pane).toContain("e.preventDefault()");
    expect(pane).toContain("e.stopPropagation()");
    expect(pane).toContain("workerPaneOrder(snapshot?.panes ?? [], workerRuns(visibleMessages(bot), bot.workerPermissions))[n - 1]");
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

describe("Option characters on a Mac", () => {
  const mount = async (platform: string) => {
    localStorage.setItem("omb-onboarding-done", "true");
    localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({
      bots: [{ id: "b1", threadId: "t1", name: "Scout", messages: [], modelSelection: { instanceId: "inst", model: "m" } }],
      groups: [],
      selectedId: "b1",
    }));
    vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    vi.stubGlobal("EventSource", class { onmessage = null; close = vi.fn(); });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(createElement(App)));
    const terminal = document.body.appendChild(document.createElement("div"));
    terminal.className = "xterm";
    const boxes = {
      chat: document.body.appendChild(document.createElement("textarea")),
      search: document.body.appendChild(document.createElement("input")),
      terminal: terminal.appendChild(document.createElement("textarea")),
      menu: document.body.appendChild(document.createElement("button")),
    };
    return {
      /** Whether the focused box still gets the key. */
      types: async (box: keyof typeof boxes, code: string, key: string, init: KeyboardEventInit = {}) => {
        const event = new KeyboardEvent("keydown", { code, key, altKey: true, bubbles: true, cancelable: true, ...init });
        let reached = false;
        const onKey = () => { reached = true; };
        boxes[box].addEventListener("keydown", onKey);
        await act(async () => { boxes[box].focus(); boxes[box].dispatchEvent(event); });
        boxes[box].removeEventListener("keydown", onKey);
        return reached && !event.defaultPrevented;
      },
      unmount: async () => {
        await act(async () => { root.unmount(); closeShow(); });
        host.remove();
        terminal.remove();
        for (const box of Object.values(boxes)) box.remove();
        document.documentElement.removeAttribute("data-skin");
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        localStorage.clear();
      },
    };
  };
  const KEYS: [layout: string, code: string, key: string, init?: KeyboardEventInit][] = [
    ["German", "KeyL", "@"], ["German", "Digit5", "["], ["German", "Digit6", "]"], ["German", "Digit7", "|"], ["German", "Digit8", "{"], ["German", "Digit9", "}"],
    ["Swiss", "KeyG", "@"], ["Swiss", "Digit3", "#"], ["Swiss", "Digit5", "["], ["Swiss", "Digit7", "|"],
    ["Spanish", "Digit1", "|"], ["Spanish", "Digit2", "@"], ["Spanish", "Digit3", "#"],
    ["Nordic", "Digit2", "@"], ["Nordic", "Digit8", "["], ["Nordic", "Digit9", "]"],
    ["UK", "Digit3", "#"],
    ["Polish", "KeyC", "ć"], ["Polish", "KeyL", "ł"], ["UK", "KeyT", "Ê", { shiftKey: true }],
  ];

  it.each(["chat", "search", "terminal"] as const)("reach the %s box on every layout", async (box) => {
    const f = await mount("MacIntel");
    try {
      const swallowed: string[] = [];
      for (const [layout, code, key, init] of KEYS) if (!await f.types(box, code, key, init)) swallowed.push(`${layout} ${key}`);
      expect(swallowed).toEqual([]);
    } finally { await f.unmount(); }
  });

  it.each([
    ["US", "chat", ["™", "ç", "Dead", "†"]], ["US", "search", ["™", "ç", "Dead", "†"]], ["Korean", "chat", ["2", "c", "u", "t"]],
  ] as const)("stay shortcuts on a %s keyboard in the %s box", async (_layout, box, keys) => {
    const f = await mount("MacIntel");
    try {
      for (const [i, code] of ["Digit2", "KeyC", "KeyU", "KeyT"].entries()) expect(await f.types(box, code, keys[i]!), code).toBe(false);
    } finally { await f.unmount(); }
  });

  it("stay shortcuts outside a text box, and Control+number works in one", async () => {
    const f = await mount("MacIntel");
    try {
      for (const [code, key] of [["Digit2", "@"], ["KeyC", "ç"], ["KeyU", "Dead"], ["KeyT", "†"]] as const) expect(await f.types("menu", code, key), code).toBe(false);
      expect(await f.types("chat", "Digit1", "1", { altKey: false, ctrlKey: true })).toBe(false);
    } finally { await f.unmount(); }
  });

  it("leave Alt shortcuts and AltGr as they are on Windows", async () => {
    const f = await mount("Win32");
    try {
      for (const [code, key] of [["KeyC", "c"], ["KeyT", "t"]] as const) expect(await f.types("chat", code, key), code).toBe(false);
      for (const [code, key] of [["Digit2", "@"], ["KeyT", "ŧ"], ["Digit8", "["]] as const) expect(await f.types("chat", code, key, { ctrlKey: true }), key).toBe(true);
    } finally { await f.unmount(); }
  });
});
