// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import App from "./App";
// The app warms the pane's chunk after hydration; a cold one would move the terminal after it took the cursor.
import "@/components/ShowPane";
import { closeShow } from "@/lib/show-pane";
import { SNAPSHOT_CACHE_KEY } from "@/state/snapshot-cache";

const frame = () => act(async () => { await new Promise((done) => requestAnimationFrame(() => done(null))); });

const mount = async (phone = false) => {
  localStorage.setItem("omb-onboarding-done", "true");
  localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({
    bots: ["Scout", "Map"].map((name, index) => ({ id: `b${index + 1}`, threadId: `t${index + 1}`, name, messages: [], modelSelection: { instanceId: "inst", model: "m" } })),
    groups: [], selectedId: "b1",
  }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn((input: string) => String(input).includes("/terminal") && !String(input).includes("pane-counts")
    ? Promise.resolve(new Response(JSON.stringify({ sessionId: "main", generation: 1, screenText: "PS>", panes: [{ sessionId: "main", main: true }] })))
    : new Promise<Response>(() => {})));
  vi.stubGlobal("EventSource", class { onmessage = null; close = vi.fn(); });
  if (phone) vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: query.includes("max-width") || query.includes("coarse"), media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }) as unknown as MediaQueryList);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(App)));
  await frame();
  return {
    host,
    row: (id: string) => host.querySelector<HTMLElement>(`[data-sidebar-row-kind="bot"][data-sidebar-row-id="${id}"] [role="button"]`)!,
    composer: () => host.querySelector<HTMLTextAreaElement>("[data-orbit-composer]")!,
    backquote: () => act(async () => { (document.activeElement ?? window).dispatchEvent(new KeyboardEvent("keydown", { code: "Backquote", key: "`", ctrlKey: true, bubbles: true, cancelable: true })); }),
    unmount: async () => {
      await act(async () => root.unmount());
      closeShow();
      host.remove();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      localStorage.clear();
    },
  };
};

it("puts the cursor in the chat box of a bot chat picked from the sidebar with Space", async () => {
  const f = await mount();
  try {
    f.row("b2").focus();
    await act(async () => { f.row("b2").dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true })); });
    await frame();
    expect(f.composer().getAttribute("aria-label")).toBe("Message Map");
    expect(document.activeElement).toBe(f.composer());
  } finally { await f.unmount(); }
});

it("never focuses the chat box on a phone switch, so the keyboard stays down", async () => {
  const f = await mount(true);
  try {
    await act(async () => f.row("b2").click());
    await frame();
    expect(f.composer().getAttribute("aria-label")).toBe("Message Map");
    expect(document.activeElement).not.toBe(f.composer());
  } finally { await f.unmount(); }
});

it("hands the cursor back to the chat box when Ctrl+` closes the terminal, and leaves it there on a switch", async () => {
  const f = await mount();
  try {
    f.composer().focus();
    await f.backquote();
    await vi.waitFor(() => expect(document.querySelector('aside[data-tab="terminal"] [data-pane-terminal] pre')).toBeTruthy());
    await vi.waitFor(() => expect(document.activeElement?.closest("[data-pane-terminal]")).toBeTruthy());
    await f.backquote();
    await frame();
    expect(document.querySelector("aside[data-verify-watch]:not([data-closing])")).toBeNull();
    expect(document.activeElement).toBe(f.composer());
    await act(async () => f.row("b2").click());
    await frame();
    expect(document.activeElement).toBe(f.composer());
    expect(f.composer().getAttribute("aria-label")).toBe("Message Map");
  } finally { await f.unmount(); }
});
