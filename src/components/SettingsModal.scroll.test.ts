// @vitest-environment happy-dom
import { act, createElement, createRef, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { StoreProvider, useStore, type Action } from "@/state/store";
import { PluginsPanel } from "./PluginsPanel";
import { SettingsModal } from "./SettingsModal";
import { TeamLibraryPanel } from "./TeamLibraryPanel";

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let phone: boolean;
let dispatch: (action: Action) => void;

function View() {
  const { state, dispatch: send } = useStore();
  useEffect(() => {
    dispatch = send;
  }, [send]);
  return state.appSettingsOpen ? createElement(SettingsModal) : null;
}

const render = (node: ReturnType<typeof createElement>) => act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, node))));
const send = (action: Action) => act(async () => dispatch(action));

beforeEach(() => {
  phone = false;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", class { close() {} });
  vi.stubGlobal("fetch", async (path: string) => path === "/api/storage"
    ? Response.json({ total: 3_000_000_000, at: 1, measuring: false, cleaning: false, cleaned: null, bots: [{ botId: "b1", bytes: 3_000_000_000, folders: 1 }] })
    : Response.json({}, { status: 404 }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
    matches: phone && query.includes("max-width"), media: query, onchange: null,
    addListener() {}, removeListener() {}, dispatchEvent: () => true, addEventListener() {}, removeEventListener() {},
  }));
  localStorage.setItem("omb-locale", "en");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Settings tabs open at the top", () => {
  // the tab's own box is the one right under the header, before any scroller inside the tab
  const pane = () => [...host.querySelectorAll<HTMLElement>('[role="dialog"] .overflow-y-auto')].find((each) => !each.closest("[data-settings-list]"))!;
  const nav = (label: string) => act(async () => host.querySelector<HTMLButtonElement>(`nav button[aria-label="${label}"]`)!.click());

  it("whichever tab was scrolled, and again on the way back", async () => {
    await render(createElement(View));
    await send({ type: "toggleAppSettings", open: true, section: "account" });
    const labels = [...host.querySelectorAll("nav button")].map((each) => each.getAttribute("aria-label")!);
    expect(labels.length).toBeGreaterThan(7);
    for (const label of [...labels, ...labels.toReversed().slice(1)]) {
      await nav(label);
      expect([label, pane().scrollTop]).toEqual([label, 0]);
      pane().scrollTop = 300;
      expect(pane().scrollTop).toBe(300);
    }
  });

  it.each([["desktop", false], ["phone", true]])("the title and close button sit outside every scroll box (%s)", async (_, narrow) => {
    phone = narrow;
    await render(createElement(View));
    await send({ type: "toggleAppSettings", open: true, section: "themes" });
    const header = pane().parentElement!.querySelector('[aria-label="Close Settings"]')!.parentElement!.parentElement!;
    expect(header.textContent).toContain("Themes");
    expect(pane().contains(header)).toBe(false);
    expect(header.closest('[class*="overflow-y-auto"], [class*="overflow-auto"], [class*="overflow-y-scroll"], [class*="overflow-scroll"]')).toBeNull();
  });

  it("a press on the tab already open keeps the place", async () => {
    await render(createElement(View));
    await send({ type: "toggleAppSettings", open: true, section: "general" });
    pane().scrollTop = 300;
    await nav("General");
    expect(pane().scrollTop).toBe(300);
  });

  it("on the phone, from the list and straight from one page to another", async () => {
    phone = true;
    await render(createElement(View));
    await send({ type: "toggleAppSettings", open: true, section: "general" });
    pane().scrollTop = 300;
    await send({ type: "toggleAppSettings", open: true });
    await nav("Themes");
    expect(host.querySelector("[data-settings-page]")?.getAttribute("data-settings-page")).toBe("themes");
    expect(pane().scrollTop).toBe(0);
    pane().scrollTop = 300;
    await send({ type: "toggleAppSettings", open: true, section: "general" });
    expect(pane().scrollTop).toBe(0);
  });

  it.each([
    ["Storage", { section: "general", storage: true }, "[data-storage-row]"],
    ["a shortcut", { section: "shortcuts", shortcut: "shortcuts.timeline" }, null],
    ["a theme", { section: "themes", skins: ["glass-waves"] }, null],
  ] as const)("a link to %s still lands on its row", async (_, link, row) => {
    const landed: Element[] = [];
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
      landed.push(this);
      const box = this.closest<HTMLElement>(".overflow-y-auto");
      if (box) box.scrollTop = 250;
    });
    await render(createElement(View));
    await send({ type: "toggleAppSettings", open: true, section: "account" });
    pane().scrollTop = 300;
    // SAFETY: each row above is a link the app itself sends.
    await send({ type: "toggleAppSettings", open: true, ...link } as Action);
    await vi.waitFor(() => expect(landed.some((each) => pane().contains(each) && (!row || each.querySelector(row)))).toBe(true));
    expect(pane().scrollTop).toBe(250);
  });
});

describe("the same slip in the other tabbed windows", () => {
  it.each([
    ["Connected apps", () => createElement(PluginsPanel), ["Connected", "Marketplace"]],
    ["the team library", () => createElement(TeamLibraryPanel, { onClose: () => {}, onImported: () => {}, returnFocusRef: createRef<HTMLButtonElement>() }), ["Import", "From a folder", "Explore"]],
  ] as const)("%s opens each tab at the top", async (_, node, tabs) => {
    await render(node());
    const pane = () => document.querySelector<HTMLElement>('[role="dialog"] .overflow-y-auto')!;
    for (const label of tabs) {
      pane().scrollTop = 300;
      const tab = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((each) => each.textContent === label)!;
      await act(async () => tab.click());
      expect([label, pane().scrollTop]).toEqual([label, 0]);
    }
  });
});
