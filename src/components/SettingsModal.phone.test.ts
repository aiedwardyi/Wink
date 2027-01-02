// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import App from "@/App";
import { SNAPSHOT_CACHE_KEY } from "@/state/snapshot-cache";
import { PRESENCE_EXIT_MS } from "@/lib/use-presence";
import { SWIPE_MOTION_MS } from "@/lib/phone-swipe";
import { applyTerminalMatch, readTerminalMatch } from "@/lib/terminal-appearance";
import { saveTerminalPopups, terminalPopupsEnabled } from "@/lib/terminal-popups";
import * as usageStats from "@/lib/usage-stats";
import { landFold, spyReveal } from "./Fold.test-land";

let host: HTMLDivElement;
let root: Root;
let phone: boolean;
const changes = new Set<() => void>();
const dialog = () => document.querySelector('[aria-labelledby="app-settings-title"]');
const button = (label: string) => dialog()?.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const wait = (ms = 20) => act(() => new Promise<void>((done) => setTimeout(done, ms)));

async function until(found: () => unknown) {
  for (let tries = 0; tries < 100 && !found(); tries++) await wait();
  expect(found()).toBeTruthy();
}

async function open(locale = "en") {
  localStorage.setItem("omb-locale", locale);
  await act(async () => root.render(createElement(App)));
  const label = locale === "ko" ? "앱 설정" : "App settings";
  await act(async () => host.querySelector<HTMLButtonElement>(`[data-sidebar-profile-row] button[aria-label="${label}"]`)!.click());
  await until(dialog);
}

async function tap(label: string) {
  const row = [...dialog()!.querySelectorAll("button")].find((node) => node.textContent === label)!;
  expect(row).toBeDefined();
  await act(async () => row.click());
}

async function escape() {
  await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
}

async function swipe() {
  const target = dialog()!.querySelector("[data-settings-page]") ?? dialog()!;
  await act(async () => {
    for (const [type, x] of [["touchstart", 30], ["touchmove", 600], ["touchend", 600]] as const) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [{ clientX: x, clientY: 200 }] });
      target.dispatchEvent(event);
    }
  });
  await wait(SWIPE_MOTION_MS + 40);
}

beforeEach(() => {
  phone = true;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
  vi.stubGlobal("EventSource", class { onmessage = null; close() {} });
  vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
    matches: phone && query.includes("max-width"), media: query, onchange: null,
    addListener() {}, removeListener() {}, dispatchEvent: () => true,
    addEventListener: (_: string, flip: EventListenerOrEventListenerObject) => { changes.add(flip as () => void); },
    removeEventListener: (_: string, flip: EventListenerOrEventListenerObject) => { changes.delete(flip as () => void); },
  }));
  localStorage.setItem("omb-onboarding-done", "true");
  localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({
    bots: [{ id: "b1", threadId: "t1", name: "Scout", messages: [], modelSelection: { instanceId: "inst", model: "m" } }],
    groups: [], selectedId: "b1",
  }));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  // an App that mounts on a leftover entry waits for its rewind and pushes none of its own
  window.history.replaceState(null, "");
  host.remove();
  localStorage.clear();
  changes.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("phone Settings navigation", () => {
  it("counts the Advanced screen once on open, not on close", async () => {
    const track = vi.spyOn(usageStats, "trackScreen").mockImplementation(() => {});
    await open();
    await tap("General");
    const advanced = () => [...dialog()!.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")].find((node) => node.textContent === "Advanced")!;
    await act(async () => advanced().click());
    const advancedCalls = () => track.mock.calls.filter(([name]) => name === "settings-advanced");
    expect(advancedCalls()).toHaveLength(1);
    await act(async () => advanced().click());
    expect(advancedCalls()).toHaveLength(1);
  });

  it.each([
    ["en", ["Account", "Import Memory", "General", "Connections", "Usage", "Devices", "Themes", "Model Index"]],
    ["ko", ["계정", "메모리 가져오기", "일반", "연결", "사용량", "기기", "테마", "모델 지표"]],
  ])("opens the labeled list in %s without mounting a page or Shortcuts", async (locale, labels) => {
    await open(locale);
    const rows = [...dialog()!.querySelectorAll("nav button")].filter((node) => node.querySelector(".lucide-chevron-right"));
    expect(rows.map((node) => node.textContent)).toEqual(labels);
    expect(rows.every((node) => node.querySelector(".lucide-chevron-right"))).toBe(true);
    expect(dialog()!.querySelector('[role="radiogroup"]')).toBeNull();
  });

  it("shows only the Profile photo header on phone Account", async () => {
    await open();
    await tap("Account");
    const pane = dialog()!.querySelector("[data-settings-page] .overflow-y-auto")!;
    expect(pane.querySelector("#settings-profile-name")).not.toBeNull();
    expect(pane.querySelector<HTMLElement>('[style*="width: 56px"]')).not.toBeNull();
    // the Activity card holds its place while its numbers load
    expect([...pane.children].map((child) => child.textContent?.startsWith("Activity"))).toEqual([false, true]);
    expect(pane.textContent).not.toContain("Sync");
  });

  it("lets no page end a text on a line with one word, and leaves typed text alone", async () => {
    await open();
    expect([...dialog()!.classList], "The Settings box needs NO_LONE_WORD (SettingsPrimitives): every page inherits its line breaks")
      .toEqual(expect.arrayContaining(["max-md:text-pretty", "max-md:[&_textarea:not(:placeholder-shown)]:text-wrap"]));
  });

  it("keeps one size on the list and every page, and scrolls inside it", async () => {
    await open();
    const size = () => [dialog()!.className, dialog()!.getAttribute("style"), dialog()!.parentElement!.className];
    const list = size();
    expect(dialog()!.classList.contains("max-md:h-[640px]")).toBe(true);
    expect(dialog()!.classList.contains("max-h-full")).toBe(true);
    const names = [...dialog()!.querySelectorAll("nav button")].filter((node) => node.querySelector(".lucide-chevron-right")).map((node) => node.textContent!);
    expect(names).toEqual(expect.arrayContaining(["Account", "Devices", "Model Index"]));
    for (const name of names) {
      await tap(name);
      expect(size(), name).toEqual(list);
      expect(dialog()!.querySelector("[data-settings-page] > .overflow-y-auto"), name).not.toBeNull();
      await act(async () => button("Back")!.click());
      expect(size(), `${name} to the list`).toEqual(list);
    }
  });

  // A phone keeps the last tapped row in hover; a swipe or its own back button never moves it off.
  it.each([
    ["swipe", swipe],
    ["the phone's back button", () => act(async () => { window.dispatchEvent(new PopStateEvent("popstate", { state: { depth: window.history.state.depth - 1 } })); })],
  ])("leaves no row lit after going back by %s", async (_, goBack) => {
    await open();
    await tap("Usage");
    await goBack();
    expect(button("Back")).toBeNull();
    const row = button("Usage")!;
    // hover: is for a mouse only, see src/sticky-hover.test.ts
    expect(row.className).not.toMatch(/(?<!hover:)\bbg-control/);
  });

  it("gives the list and page X a 44px touch area without growing it", async () => {
    await open();
    const touchArea = (x: HTMLButtonElement) => {
      expect(x.className).toContain("relative");
      expect(x.className).toContain("p-1 ");
      expect(x.className).toContain("pointer-coarse:after:absolute pointer-coarse:after:-inset-[9px]");
    };
    touchArea(button("Close Settings")!);
    await tap("General");
    touchArea(dialog()!.querySelector<HTMLButtonElement>('[data-settings-page] button[aria-label="Close Settings"]')!);
  });

  it("keeps Vibration in one row without its help text", async () => {
    Object.defineProperty(navigator, "vibrate", { value: vi.fn(), configurable: true });
    await open();
    await tap("General");
    const toggle = button("Vibration")!;
    expect(toggle).toBeDefined();
    expect(toggle.parentElement?.textContent).toBe("Vibration");
    expect(dialog()!.textContent).not.toContain("A short buzz on phones.");
    const enabled = toggle.getAttribute("aria-checked") === "true";
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-checked")).toBe(String(!enabled));
    await act(async () => toggle.click());
    Reflect.deleteProperty(navigator, "vibrate");
  });

  it("brings the first Advanced row into view once it has opened, never while closing", async () => {
    await open();
    await tap("General");
    const scrolled = spyReveal();
    try {
      await tap("Advanced");
      expect(scrolled).not.toHaveBeenCalled();
      await landFold(dialog()!.querySelector("[data-settings-preferences]")!);
      expect(scrolled).toHaveBeenCalledTimes(1);
      expect(scrolled.mock.contexts[0]).toBe(dialog()!.querySelector("[data-settings-preferences] .divide-y > *"));
      expect(scrolled).toHaveBeenCalledWith({ block: "nearest", behavior: "smooth" });
      await tap("Advanced");
      await wait(PRESENCE_EXIT_MS + 40);
      expect(scrolled).toHaveBeenCalledTimes(1);
    } finally {
      scrolled.mockRestore();
    }
  });

  it("keeps saved terminal preferences while their controls stay hidden", async () => {
    saveTerminalPopups(true);
    applyTerminalMatch(true);
    await open();
    await tap("General");
    await tap("Advanced");
    expect(button("Terminal Alerts")).toBeNull();
    expect(dialog()!.textContent).not.toContain("Terminal Colors");
    expect(terminalPopupsEnabled()).toBe(true);
    expect(readTerminalMatch()).toBe(true);
    saveTerminalPopups(false);
    applyTerminalMatch(false);
  });

  it.each([false, true])("places Reading voice last in Advanced and opens its license dialog (phone=%s)", async (isPhone) => {
    phone = isPhone;
    await open();
    if (isPhone) await tap("General");
    expect(dialog()!.textContent).not.toContain("Reading voice");
    expect(dialog()!.textContent).not.toContain("This is an AI voice.");
    await tap("Advanced");
    const rows = [...dialog()!.querySelectorAll<HTMLElement>("[data-settings-preferences] .divide-y > *")];
    const last = rows.at(-1)!;
    expect(last.textContent).toContain("Reading voice");
    expect(last.textContent).toContain("This is an AI voice.");
    expect(last.className).not.toContain("bg-card");
    const licenseButton = [...last.querySelectorAll("button")].find((node) => node.textContent === "License")!;
    expect(licenseButton).toBeDefined();
    const licenseDialog = last.querySelector<HTMLDialogElement>("dialog")!;
    expect(licenseDialog).not.toBeNull();
    expect(licenseDialog.open).toBe(false);
    await act(async () => licenseButton.click());
    expect(licenseDialog.open).toBe(true);
    expect(licenseDialog.textContent).toContain("BigScience Open RAIL-M License");
    const closeButton = [...licenseDialog.querySelectorAll("button")].find((node) => node.textContent === "Close")!;
    expect(closeButton).toBeDefined();
    await act(async () => closeButton.click());
    expect(licenseDialog.open).toBe(false);
  });

  it("pushes a page and pops with the button before Escape closes Settings", async () => {
    await open();
    await tap("General");
    expect(dialog()!.querySelector('[aria-label="Language"]')).not.toBeNull();
    expect(button("Back")?.textContent).toBe("Settings");
    await act(async () => button("Back")!.click());
    expect(button("Back")).toBeNull();
    expect(dialog()!.querySelector("nav")?.textContent).toContain("Connections");
    await escape();
    expect(dialog()?.parentElement?.hasAttribute("data-closing")).toBe(true);
  });

  it("keeps the shared back look on a phone page: box on hover, regular weight", async () => {
    await open();
    await tap("General");
    expect(button("Back")!.className).toBe("flex min-h-11 items-center gap-0.5 rounded-md px-1.5 text-[15px] text-accent hover:bg-control");
  });

  it("stands a page's title beside the way back, so larger text never lays one over the other", async () => {
    await open();
    await tap("Import Memory");
    const title = dialog()!.querySelector("#app-settings-title")!;
    expect(title.textContent).toBe("Import Memory");
    expect(title.previousElementSibling).toBe(button("Back"));
    expect(title.className).not.toContain("absolute");
    expect(title.className, "a word wider than its cell breaks in it").toContain("[overflow-wrap:anywhere]");
  });

  it("pops the page on Escape and closes on the next Escape", async () => {
    await open();
    await tap("General");
    await escape();
    expect(dialog()?.parentElement?.hasAttribute("data-closing")).toBe(false);
    expect(button("Back")).toBeNull();
    await escape();
    await wait(PRESENCE_EXIT_MS + 40);
    expect(dialog()).toBeNull();
  });

  it.each([
    ["en", "Account", "account", "Close Settings"],
    ["en", "General", "general", "Close Settings"],
    ["en", "Connections", "connections", "Close Settings"],
    ["en", "Usage", "usage", "Close Settings"],
    ["en", "Devices", "companion", "Close Settings"],
    ["en", "Themes", "themes", "Close Settings"],
    ["en", "Model Index", "models-index", "Close Settings"],
    ["ko", "사용량", "usage", "설정 닫기"],
  ])("keeps %s %s painted while X closes Settings", async (locale, row, page, close) => {
    await open(locale);
    await tap(row);
    await act(async () => button(close)!.click());
    expect(dialog()?.parentElement?.hasAttribute("data-closing")).toBe(true);
    expect(dialog()!.querySelector("[data-settings-page]")?.getAttribute("data-settings-page")).toBe(page);
    expect(dialog()!.querySelector("[data-settings-list]")?.hasAttribute("inert")).toBe(true);
    await wait(PRESENCE_EXIT_MS + 40);
    expect(dialog()).toBeNull();
  });

  it("swipes a section back to the list, then swipes Settings closed", async () => {
    await open();
    await tap("Usage");
    expect(dialog()!.querySelector("[data-settings-list]")?.hasAttribute("inert")).toBe(true);
    await swipe();
    expect(button("Back")).toBeNull();
    expect(dialog()!.querySelector("[data-settings-list]")?.hasAttribute("inert")).toBe(false);
    await swipe();
    expect(dialog()?.parentElement?.hasAttribute("data-closing")).toBe(true);
    expect((dialog() as HTMLElement).style.transform).toContain("translate3d(");
    await wait(PRESENCE_EXIT_MS + 40);
    expect(dialog()).toBeNull();
  });

  it("keeps focus out of the Settings list underneath a section", async () => {
    await open();
    await tap("General");
    await act(async () => button("Back")!.focus());
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true })));
    expect(document.activeElement?.closest("[inert]")).toBeNull();
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })));
    expect(document.activeElement).toBe(button("Back"));
    await escape();
    await escape();
    await wait(PRESENCE_EXIT_MS + 40);
  });

  it("pops the page on phone Back and closes on the next Back", async () => {
    await open();
    await tap("General");
    const depth = window.history.state.depth;
    await act(async () => window.dispatchEvent(new PopStateEvent("popstate", { state: { depth: depth - 1 } })));
    expect(button("Back")).toBeNull();
    expect(dialog()?.parentElement?.hasAttribute("data-closing")).toBe(false);
    await act(async () => window.dispatchEvent(new PopStateEvent("popstate", { state: { depth: depth - 2 } })));
    expect(dialog()?.parentElement?.hasAttribute("data-closing")).toBe(true);
  });

  it("opens a Usage deep link directly and returns to the list", async () => {
    await act(async () => root.render(createElement(App)));
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "u", code: "KeyU", altKey: true })));
    await until(() => button("Back"));
    expect(dialog()!.querySelector("#app-settings-title")?.textContent).toBe("Usage");
    await act(async () => button("Back")!.click());
    expect(dialog()!.querySelector("nav")?.textContent).toContain("Account");
  });

  it("uses the existing Korean Back label", async () => {
    await open("ko");
    await tap("일반");
    expect(button("뒤로")?.textContent).toBe("설정");
    await act(async () => button("뒤로")!.click());
    expect(dialog()!.querySelector("nav")?.textContent).toContain("계정");
  });

  it("keeps desktop navigation and opens General from the gear", async () => {
    phone = false;
    await open();
    expect([...dialog()!.querySelectorAll("nav button")].map((node) => node.getAttribute("aria-label"))).toEqual([
      "Account", "Import Memory", "General", "Connections", "Usage", "Devices", "Themes", "Model Index", "Shortcuts",
    ]);
    expect(button("General")?.getAttribute("aria-current")).toBe("page");
    expect(button("Back")).toBeNull();
    expect(dialog()!.querySelector('[aria-label="Language"]')).not.toBeNull();
    await escape();
    expect(dialog()?.parentElement?.hasAttribute("data-closing")).toBe(true);
  });

  it("keeps Devices in a narrow desktop window", async () => {
    vi.stubGlobal("ogb", {});
    await open();
    const rows = [...dialog()!.querySelectorAll("nav button")].map((node) => node.textContent);
    expect(rows).toContain("Devices");
  });

  it("shows the list when desktop Shortcuts narrows to phone", async () => {
    phone = false;
    await open();
    await act(async () => button("Shortcuts")!.click());
    phone = true;
    await act(async () => changes.forEach((flip) => flip()));
    expect(button("Back")).toBeNull();
    expect(dialog()!.querySelector("nav")?.textContent).toContain("Account");
  });
});
