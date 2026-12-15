// @vitest-environment happy-dom
// @vitest-environment-options {"url":"http://127.0.0.1:5173/"}
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";
import { SIDEBAR_COLLAPSED_WIDTH, SIDEBAR_DEFAULT_WIDTH, saveSidebarSide } from "@/lib/sidebar-preferences";
import { PHONE_QUERY } from "@/lib/phone-swipe";

const bot: Bot = {
  id: "bot", threadId: "thread", name: "Wink", color: "blue", title: "", description: "",
  notifications: false, unread: false, messages: [], modelSelection: { instanceId: "local", model: "test" },
};
const cursor = "trial:1";
const request = vi.fn<typeof fetch>(async path => {
  if (path === "/api/bots?messages=200") return Response.json({
    cursor, bots: [{ ...bot, trialMessage: "active" }], groups: [],
  });
  if (path === "/api/instances") return Response.json({ instances: [] });
  if (path === "/api/config") return Response.json({ analytics: false });
  if (path === "/api/routines") return Response.json({ routines: [], runs: [] });
  return Response.json({}, { status: 404 });
});

class Events {
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  close = vi.fn();
  constructor() {
    queueMicrotask(() => {
      this.onopen?.();
      this.onmessage?.({ data: JSON.stringify({ kind: "hello", cursor, resumed: false, now: Date.now() }) });
    });
  }
}

let root: Root | undefined;
beforeEach(() => {
  vi.stubGlobal("EventSource", Events);
  vi.resetModules();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", request);
  document.body.innerHTML = '<div id="root"></div>';
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  localStorage.clear();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

async function start(phone = false) {
  const media = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation(query =>
    media(query.includes("reduced-motion") || phone && query === PHONE_QUERY ? "(min-width: 1px)" : query));
  await act(async () => { root = (await import("./entry")).chatRoot; });
  expect(document.querySelector("textarea[data-orbit-composer]")).toBeTruthy();
}

const get = (selector: string) => document.querySelector<HTMLElement>(selector)!;
async function key(target: EventTarget, init: KeyboardEventInit) {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  await act(async () => { target.dispatchEvent(event); });
  return event.defaultPrevented;
}

it("keeps the original chat-only entry without a parent flag", async () => {
  history.replaceState(null, "", "/?labMode=wink");
  localStorage.setItem("__winkT3Lab", "wink");
  await start();
  expect(get("aside[data-phone-drawer], [data-phone-menu], [data-wink-shell]")).toBeNull();
  history.replaceState(null, "", "/");
});

it("refuses native or invalid modes on the Wink entry", async () => {
  const tab = window.sessionStorage;
  for (const mode of ["native", true, "live"]) {
    vi.resetModules();
    vi.stubGlobal("__winkT3Lab", mode);
    await expect(import("./entry")).rejects.toThrow();
    expect(window.sessionStorage).toBe(tab);
    expect(get("#root").childElementCount).toBe(0);
  }
  vi.resetModules();
  vi.stubGlobal("__winkT3Lab", "wink");
  vi.stubGlobal("ogb", {});
  await expect(import("./entry")).rejects.toThrow("Expected an isolated chat preview");
  expect(window.sessionStorage).toBe(tab);
  expect(request).not.toHaveBeenCalled();
});

it("wraps the Wink composer in the standard sidebar only on parent opt-in", async () => {
  vi.stubGlobal("__winkT3Lab", "wink");
  await start();
  const sidebar = get("aside[data-phone-drawer]");
  expect(sidebar?.style.width).toBe(SIDEBAR_DEFAULT_WIDTH + "px");
  expect(sidebar.querySelector('[data-sidebar-row-id="bot"] img')?.getAttribute("src"))
    .toBe("/avatars/icon-35-wink-lavender.png");
  const editor = get("[data-orbit-composer]");
  expect(get("[data-board-button]").hasAttribute("disabled")).toBe(true);
  expect(get("[data-sidebar-footer] button:enabled")).toBeNull();
  expect(get('aside button[aria-label="New or share"]:disabled')).toBeTruthy();
  expect(request.mock.calls.map(([url]) => url)).not.toContain("/api/joined/rooms");
  expect(request.mock.calls.map(([url]) => url)).not.toContain("/api/bot-trash");
  await act(async () => {
    get('[data-sidebar-row-id="bot"] [role="button"]').dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
  });
  expect(get("[data-bot-menu]")).toBeNull();
  await key(get("[data-sidebar-resize]"), { key: "Home" });
  expect(sidebar.style.width).toBe(SIDEBAR_COLLAPSED_WIDTH + "px");
  expect(await key(window, { code: "Digit1", ctrlKey: true })).toBe(true);
  expect(await key(window, { code: "Digit2", ctrlKey: true })).toBe(false);
  const skin = document.documentElement.dataset.skin;
  await key(window, { code: "KeyT", altKey: true, shiftKey: true });
  expect(document.documentElement.dataset.skin).not.toBe(skin);
  await key(window, { key: "k", ctrlKey: true });
  expect(get('[role="dialog"] input')).toBeTruthy();
  expect(get("[data-orbit-composer]")).toBe(editor);
  await window.fetch("/api/bots/bot/interrupt", { method: "POST" });
  expect(new Headers(request.mock.lastCall?.[1]?.headers).get("x-trial-message")).toBe("active");
  await window.fetch("/api/bots/other/interrupt", { method: "POST" });
  expect(new Headers(request.mock.lastCall?.[1]?.headers).has("x-trial-message")).toBe(false);
});

it("closes the phone drawer on Escape, scrim and reselection without replacing the chat", async () => {
  vi.stubGlobal("__winkT3Lab", "wink");
  await start(true);
  await act(async () => saveSidebarSide("right"));
  const menu = get("[data-phone-menu]");
  const editor = get("[data-orbit-composer]");
  expect(menu.dataset.side).toBe("right");
  const open = async () => {
    await act(async () => menu.click());
    expect(menu.getAttribute("aria-expanded")).toBe("true");
  };
  await open();
  await key(document, { key: "Escape" });
  expect(menu.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(menu);
  await open();
  await act(async () => {
    get("[data-phone-drawer-scrim]").dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  });
  expect(menu.getAttribute("aria-expanded")).toBe("false");
  await open();
  await act(async () => get('[data-sidebar-row-id="bot"] [role="button"]').click());
  expect(menu.getAttribute("aria-expanded")).toBe("false");
  expect(get("[data-orbit-composer]")).toBe(editor);
});
