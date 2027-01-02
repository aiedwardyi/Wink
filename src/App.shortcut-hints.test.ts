// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import { persistPreference } from "@/lib/i18n";
import { KEY_CHIP, shortcutCode, shortcutKeys, shortcutLabel, type ShortcutId } from "@/lib/shortcuts";
import { TOOLTIP_SHOW_MS } from "@/lib/tooltips";
import { SNAPSHOT_CACHE_KEY } from "@/state/snapshot-cache";

const mount = async (platform = "Win32") => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
  localStorage.setItem("omb-onboarding-done", "true");
  localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({
    bots: ["Scout", "Map"].map((name, index) => ({ id: `b${index + 1}`, threadId: `t${index + 1}`, name, messages: [], modelSelection: { instanceId: "inst", model: "m" } })),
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
    host,
    press: async (init: KeyboardEventInit) => {
      const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
      await act(async () => { window.dispatchEvent(event); });
      return event;
    },
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
      document.body.innerHTML = "";
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      localStorage.clear();
      persistPreference("en");
    },
  };
};

afterEach(() => persistPreference("en"));

describe("shortcut hints", () => {
  it.each([
    ["Korean", "ㅏ", "KeyK", "ㅓ", "KeyJ"],
    ["Dvorak", "k", "KeyV", "t", "KeyK"],
  ])("opens the command palette on %s Cmd+K", async (_layout, key, code, otherKey, otherCode) => {
    const f = await mount("MacIntel");
    try {
      await act(async () => vi.dynamicImportSettled());
      expect((await f.press({ key: otherKey, code: otherCode, metaKey: true })).defaultPrevented).toBe(false);
      expect((await f.press({ key, code, metaKey: true })).defaultPrevented).toBe(true);
      await vi.waitFor(() => expect(Boolean(f.host.querySelector('[role="dialog"] input'))).toBe(true));
    } finally { await f.unmount(); }
  });

  it.each<["en" | "ko", string]>([["en", "Win32"], ["ko", "Win32"], ["en", "MacIntel"]])("hovers each Settings tab with the key that opens it (%s, %s)", async (locale, platform) => {
    persistPreference(locale);
    const f = await mount(platform);
    try {
      for (const id of ["themes", "usage", "modelsIndex"] satisfies ShortcutId[]) {
        expect((await f.press({ code: shortcutCode(id), altKey: true })).defaultPrevented).toBe(true);
        const tab = await vi.waitFor(() => {
          const found = document.querySelector<HTMLElement>("nav button[aria-current=page]");
          if (!found) throw new Error("no open Settings tab");
          return found;
        });
        expect(tab.dataset.tipKey).toBe(shortcutLabel(id));
        expect(tab.title).toBe(tab.getAttribute("aria-label"));
      }
      expect(document.querySelector("nav button[aria-current=page]")?.textContent).not.toContain("Alt");
    } finally { await f.unmount(); }
  });

  it("hovers each sidebar bot with the Ctrl+number that opens it", async () => {
    const f = await mount();
    try {
      const rows = [...f.host.querySelectorAll<HTMLElement>('[data-sidebar-row-kind="bot"]')];
      expect(rows.map((row) => [row.dataset.tooltip, row.dataset.tipKey])).toEqual([["Scout", "Ctrl+1"], ["Map", "Ctrl+2"]]);
      expect((await f.press({ code: "Digit2", ctrlKey: true })).defaultPrevented).toBe(true);
      expect(f.host.querySelector('button[aria-label="Open Map\'s profile"]')).not.toBeNull();
    } finally { await f.unmount(); }
  });

  it("keeps the sidebar row and rename hint in one tooltip across pointer transitions", async () => {
    const f = await mount();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const row = f.host.querySelector<HTMLElement>('[data-sidebar-row-id="b2"]')!;
      const name = row.querySelector<HTMLElement>('[aria-label="Rename Map"]')!;
      const over = (target: Element, pointerType = "mouse") => {
        target.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType }));
        vi.advanceTimersByTime(TOOLTIP_SHOW_MS);
      };
      const tipsAt = (element: Element) => [
        ...Array.from(document.querySelectorAll('[role="tooltip"]'), (tip) => tip.textContent),
        // Browsers can also display the nearest title, which has no tooltip element in the page.
        element.closest("[title]")?.getAttribute("title"),
      ].filter(Boolean);

      over(row);
      expect(tipsAt(row)).toEqual(["MapCtrl+2"]);
      over(name, "pen");
      expect(tipsAt(name)).toEqual(["Double-click to renameCtrl+2"]);
      over(name);
      expect(tipsAt(name)).toEqual(["Double-click to renameCtrl+2"]);
      name.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse", relatedTarget: row }));
      over(row);
      expect(tipsAt(row)).toEqual(["MapCtrl+2"]);
    } finally {
      vi.useRealTimers();
      await f.unmount();
    }
  });

  it("lists each bot's Ctrl+number in the Ctrl+K list and the key in the sidebar search", async () => {
    const f = await mount();
    try {
      const search = f.host.querySelector<HTMLInputElement>("[data-sidebar-search] input")!;
      expect([...f.host.querySelectorAll("[data-sidebar-search] kbd")].map((key) => key.textContent)).toEqual(shortcutKeys("palette"));
      await f.press({ key: "k", code: "KeyK", ctrlKey: true });
      const dialog = await vi.waitFor(() => {
        const found = document.querySelector('[role="dialog"][aria-label="Switch to…"], [role="dialog"] input[placeholder]')?.closest('[role="dialog"]');
        if (!found?.querySelectorAll("button kbd").length) throw new Error("no palette keys");
        return found;
      });
      expect([...dialog.querySelectorAll("button")].filter((row) => row.querySelector("kbd")).map((row) => [row.textContent?.replace(/Ctrl\+\d$/, ""), row.querySelector("kbd")?.textContent])).toEqual([["Scout", "Ctrl+1"], ["Map", "Ctrl+2"]]);
      await f.press({ key: "Escape", code: "Escape" });
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "Sc");
        search.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(f.host.querySelector("[data-sidebar-search] kbd")).toBeNull();
    } finally { await f.unmount(); }
  });

  it("keeps the key chips from adding height to the sidebar search and the Ctrl+K rows", async () => {
    const f = await mount();
    try {
      const chip = f.host.querySelector("[data-sidebar-search-keys]")!;
      expect([...chip.classList]).toContain("absolute");
      expect([...chip.parentElement!.classList]).toContain("relative");
      await f.press({ key: "k", code: "KeyK", ctrlKey: true });
      const rowChips = await vi.waitFor(() => {
        const found = [...document.querySelectorAll('[role="dialog"] button kbd')];
        if (!found.length) throw new Error("no palette keys");
        return found;
      });
      for (const rowChip of rowChips) expect([...rowChip.classList]).toContain("-my-1");
      expect(document.querySelector('[role="dialog"] input + kbd')?.className).toBe(KEY_CHIP);
    } finally { await f.unmount(); }
  });

  it.each<["en" | "ko"]>([["en"], ["ko"]])("passes a click on the search key through to the box (%s)", async (locale) => {
    persistPreference(locale);
    const f = await mount();
    try {
      const chip = f.host.querySelector("[data-sidebar-search-keys]")!;
      expect([...chip.classList]).toContain("pointer-events-none");
      expect(chip.previousElementSibling?.tagName).toBe("INPUT");
    } finally { await f.unmount(); }
  });

  it("names the Mac keys in the sidebar search", async () => {
    const f = await mount("MacIntel");
    try {
      expect([...f.host.querySelectorAll("[data-sidebar-search] kbd")].map((key) => key.textContent)).toEqual(["Cmd", "K"]);
    } finally { await f.unmount(); }
  });
});
