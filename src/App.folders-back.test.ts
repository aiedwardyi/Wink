// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { useStore } from "@/state/store";

const store = vi.hoisted(() => ({ state: null as ReturnType<typeof useStore>["state"] | null }));
vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  return { ...actual, useStore: () => {
    const value = actual.useStore();
    store.state = value.state;
    return value;
  } };
});

import App from "./App";
import { closeShow, showFolders } from "@/lib/show-pane";
import { SNAPSHOT_CACHE_KEY } from "@/state/snapshot-cache";

const listing: Record<string, object[]> = {
  "": [{ name: "Letters", dir: true, modified: 1 }, { name: "plan.txt", dir: false, size: 12, modified: 1 }],
  Letters: [{ name: "Old", dir: true, modified: 1 }],
  "Letters/Old": [{ name: "first.txt", dir: false, size: 12, modified: 1 }],
};

describe("Back in the Files pane on a phone", () => {
  it.each(["an open folder", "a file's menu"])("closes only %s, not the whole pane", async (what) => {
    localStorage.setItem("omb-onboarding-done", "true");
    localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({
      bots: [{ id: "b1", threadId: "t1", name: "b1", messages: [], modelSelection: { instanceId: "inst", model: "m" } }], groups: [], selectedId: "b1",
    }));
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: query.includes("max-width") || query.includes("reduce"), media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }) as unknown as MediaQueryList);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("EventSource", class { onmessage = null; close = vi.fn(); });
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      const path = /\/folders\/list\?path=([^&]*)/.exec(String(url));
      return path ? Promise.resolve(Response.json({ entries: listing[decodeURIComponent(path[1])] ?? [], more: false, pin: null, bin: 0 })) : new Promise<Response>(() => {});
    }));
    const entries: unknown[] = [];
    vi.spyOn(window.history, "pushState").mockImplementation((state) => { entries.push(state); });
    const back = () => act(async () => {
      entries.pop();
      window.dispatchEvent(new PopStateEvent("popstate", { state: entries.at(-1) ?? null }));
    });
    const pane = () => document.querySelector("aside.show-pane:not([data-closing])");
    const names = () => [...document.querySelectorAll<HTMLElement>(".folders-entry")].map((row) => row.dataset.path);
    const menu = () => document.querySelector(".folders-menu");
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(App)));
      await act(async () => showFolders("t1"));
      await vi.waitFor(() => expect(names()).toEqual(["Letters", "plan.txt"]));
      if (what === "an open folder") {
        await act(async () => document.querySelector<HTMLButtonElement>('[data-path="Letters"] .folders-name')!.click());
        await vi.waitFor(() => expect(names()).toEqual(["Letters/Old"]));
        await act(async () => document.querySelector<HTMLButtonElement>('[data-path="Letters/Old"] .folders-name')!.click());
        await vi.waitFor(() => expect(names()).toEqual(["Letters/Old/first.txt"]));
        await back();
        expect(pane(), "Back closed the whole pane").not.toBeNull();
        expect(names()).toEqual(["Letters/Old"]);
      } else {
        await act(async () => document.querySelector<HTMLButtonElement>('[data-path="plan.txt"] .folders-more')!.click());
        expect(menu()).not.toBeNull();
      }
      await back();
      expect(menu()).toBeNull();
      expect(pane(), "Back closed the whole pane").not.toBeNull();
      expect(names()).toEqual(["Letters", "plan.txt"]);
      await back();
      expect(pane()).toBeNull();
      expect(store.state!.selectedId).toBe("b1");
    } finally {
      await act(async () => root.unmount());
      closeShow();
      host.remove();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      localStorage.clear();
    }
  });
});
