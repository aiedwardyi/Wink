// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { useStore } from "@/state/store";

const store = vi.hoisted(() => ({ state: null as ReturnType<typeof useStore>["state"] | null, dispatch: null as ReturnType<typeof useStore>["dispatch"] | null }));
vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  return { ...actual, useStore: () => {
    const value = actual.useStore();
    store.state = value.state;
    store.dispatch = value.dispatch;
    return value;
  } };
});
vi.mock("../shared/live-verify", async importOriginal => ({ ...await importOriginal<typeof import("../shared/live-verify")>(), LIVE_VERIFY_V0: true }));

import App from "./App";
import { FORUM_SELECTION } from "@/lib/board";
import { closeShow } from "@/lib/show-pane";
import { closeVerifyWatch } from "@/lib/verify-watch";
import { SNAPSHOT_CACHE_KEY } from "@/state/snapshot-cache";

let host: HTMLDivElement;
let root: Root;

const forumGone = () => until(() => !document.querySelector("[data-board-view]"));
const selected = () => store.state!.selectedId;
const paneButton = () => document.querySelector<HTMLButtonElement>("button[data-show-pane-button]");
const terminalTab = () => document.querySelector('aside[data-tab="terminal"]:not([data-closing]) [data-pane-terminal]');
const pane = () => document.querySelector("aside[data-verify-watch]:not([data-closing])");
const forumButton = () => act(async () => document.querySelector<HTMLButtonElement>("[data-board-button]")!.click());
const esc = (target: EventTarget = document.body) => act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });

async function until<T>(found: () => T) {
  for (let tries = 0; tries < 100 && !found(); tries++) await act(() => new Promise<void>(done => setTimeout(done, 20)));
  return found();
}
async function openPane() {
  await act(async () => (await until(paneButton) as HTMLButtonElement).click());
  expect(await until(pane)).toBeTruthy();
}
async function openForum() {
  await forumButton();
  expect(await until(() => document.querySelector("[data-board-view]:not([data-closing])"))).toBeTruthy();
  expect(selected()).toBe(FORUM_SELECTION);
}

beforeEach(async () => {
  localStorage.setItem("omb-onboarding-done", "true");
  localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({
    bots: [
      { id: "b1", threadId: "t1", name: "Scout", messages: [], modelSelection: { instanceId: "inst", model: "m" } },
      { id: "b2", threadId: "t2", name: "Juno", messages: [], modelSelection: { instanceId: "inst", model: "m" } },
    ],
    groups: [],
    selectedId: "b2",
  }));
  vi.stubGlobal("innerWidth", 1440);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn((url: string) => String(url).includes("/api/board")
    ? Promise.resolve(new Response(JSON.stringify({ posts: [] }), { headers: { "content-type": "application/json" } }))
    : new Promise<Response>(() => {})));
  vi.stubGlobal("EventSource", class { onmessage = null; close = vi.fn(); });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(createElement(App)));
});

afterEach(async () => {
  await act(async () => root.unmount());
  closeVerifyWatch();
  closeShow();
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("leaving the Forum on desktop", () => {
  it.each(["button", "Escape"])("returns to a remaining chat on the first %s after deletion", async (way) => {
    await openForum();
    await act(async () => store.dispatch!({
      type: "hydrate", bots: store.state!.bots.filter((bot) => bot.id !== "b2"), groups: [],
      computerControl: {}, sidebarOrder: { sectionOrder: [], itemOrder: {} },
    }));
    expect(selected()).toBe(FORUM_SELECTION);
    if (way === "button") await forumButton();
    else await esc();
    expect(selected()).toBe("b1");
    await vi.waitFor(() => expect(document.querySelector("[data-board-view]")).toBeNull());
  });

  it("shows the same chat again, not a new one", async () => {
    const box = await until(() => document.querySelector<HTMLElement>("[data-orbit-composer]"));
    expect(box).toBeTruthy();
    await openForum();
    expect(box!.closest<HTMLElement>('[style*="display: none"]')).toBeTruthy();
    await esc();
    expect(selected()).toBe("b2");
    expect(document.querySelector("[data-orbit-composer]")).toBe(box);
    expect(box!.closest('[style*="display: none"]')).toBeNull();
  });

  it("answers the way out first, then wakes the chat below", async () => {
    const box = await until(() => document.querySelector<HTMLElement>("[data-orbit-composer]"));
    await openForum();
    const forumNow = () => [document.querySelector("[data-board-view]")!.hasAttribute("data-closing"), Boolean(box!.closest('[style*="display: none"]'))];
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
    document.querySelector<HTMLButtonElement>("[data-board-button]")!.click();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(forumNow()).toEqual([true, true]);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await act(async () => {});
    expect(forumNow()).toEqual([true, false]);
  });

  it("comes in beside nothing: the list and the chat keep the same neighbours", async () => {
    const shell = await until(() => document.querySelector("[data-menu-shell]"));
    await until(() => document.querySelector("[data-orbit-composer]"));
    const beside = [...shell!.children];
    await openForum();
    expect([...shell!.children]).toEqual(beside);
    expect(readFileSync("src/motion.css", "utf8")).toMatch(/@property --board-w \{[^}]*inherits: false/);
  });

  it("keeps the hidden chat's scene off the phone's menu button", async () => {
    const menu = await until(() => document.querySelector("[data-phone-menu]"));
    expect(menu!.hasAttribute("data-forum")).toBe(false);
    await openForum();
    expect(menu!.hasAttribute("data-forum")).toBe(true);
    const rules = readFileSync("src/scenes/scenes.css", "utf8").split("\n").filter((line) => line.includes("[data-side=\"right\"]") || line.startsWith("[data-phone-menu]"));
    expect(rules).toHaveLength(4);
    for (const rule of rules) expect(rule).toContain(":not([data-forum])");
  });

  it.each([["Esc, Esc", ["esc", "esc"]], ["the button, then Esc", ["button", "esc"]], ["Esc, then the button", ["esc", "button"]]] as const)("%s during the slide-out ends on the same chat with the Forum closed", async (_name, presses) => {
    await openForum();
    for (const press of presses) await (press === "esc" ? esc() : forumButton());
    expect(document.querySelector("[data-board-view]")?.hasAttribute("data-closing")).toBe(true);
    await forumGone();
    expect(selected()).toBe("b2");
    expect(document.querySelector("[data-board-view]")).toBeNull();
  });

  it.each(["Esc", "the button"])("%s brings the open side pane back", async (how) => {
    await openPane();
    await openForum();
    await (how === "Esc" ? esc() : forumButton());
    await forumGone();
    expect(selected()).toBe("b2");
    expect(await until(pane)).toBeTruthy();
  });

  it("a closed side pane stays closed", async () => {
    await openForum();
    await esc();
    await forumGone();
    expect(selected()).toBe("b2");
    expect(pane()).toBeNull();
  });

  it("the side pane follows another chat picked from the Forum", async () => {
    await openPane();
    await openForum();
    await act(async () => document.querySelector<HTMLElement>('[data-sidebar-row-id="b1"] [role=button]')!.click());
    await forumGone();
    expect(selected()).toBe("b1");
    expect(await until(pane)).toBeTruthy();
  });

  it("a pane kept for another chat does not close the Terminal tab of the chat picked from the Forum", async () => {
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { code: "Backquote", key: "`", ctrlKey: true })));
    expect(await until(terminalTab)).toBeTruthy();
    await act(async () => document.querySelector<HTMLElement>('[data-sidebar-row-id="b1"] [role=button]')!.click());
    await openPane();
    await openForum();
    await act(async () => document.querySelector<HTMLElement>('[data-sidebar-row-id="b2"] [role=button]')!.click());
    await forumGone();
    expect(selected()).toBe("b2");
    expect(await until(() => terminalTab()?.querySelector('main[aria-label="Terminal"]'))).toBeTruthy();
  });

  it("Esc with the sidebar's New or share menu open stays in the Forum", async () => {
    await openForum();
    await act(async () => document.querySelector<HTMLButtonElement>('button[title="New or share"]')!.click());
    expect(document.querySelector("[data-new-menu]")).toBeTruthy();
    await esc();
    expect(selected()).toBe(FORUM_SELECTION);
    expect(document.querySelector("[data-board-view]:not([data-closing])")).toBeTruthy();
  });

  it("Esc in the sidebar search stays in the Forum", async () => {
    await openForum();
    await esc(document.querySelector("[data-sidebar-search] input")!);
    await forumGone();
    expect(selected()).toBe(FORUM_SELECTION);
  });
});
