// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import App from "./App";
import { PRESENCE_EXIT_MS } from "@/lib/use-presence";
import { SNAPSHOT_CACHE_KEY } from "@/state/snapshot-cache";

let host: HTMLDivElement;
let root: Root;

const cover = () => document.querySelector<HTMLElement>("[data-settings-cover]");

beforeEach(async () => {
  // a phone that skips the warm-up still has to fetch the view on the first open
  Object.defineProperty(navigator, "connection", { value: { saveData: true }, configurable: true });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
  vi.stubGlobal("EventSource", class { onmessage = null; close() {} });
  vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
    matches: query.includes("max-width"), media: query, onchange: null,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true,
  }));
  localStorage.setItem("omb-onboarding-done", "true");
  localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({
    bots: [{ id: "b1", threadId: "t1", name: "Scout", messages: [], modelSelection: { instanceId: "inst", model: "m" } }],
    groups: [], selectedId: "b1",
  }));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(createElement(App)));
});

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => root.unmount());
  host.remove();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "connection");
});

describe("Settings while its view loads", () => {
  it("covers the chat it hides, and a tap on the cover closes Settings", async () => {
    await act(async () => host.querySelector<HTMLButtonElement>('[data-sidebar-profile-row] button[aria-label="App settings"]')!.click());
    expect(document.querySelector('[aria-labelledby="app-settings-title"]')).toBeNull();
    expect(cover()?.className).toContain("fixed inset-0 z-50");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await act(async () => cover()!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    expect(cover()?.dataset.closing).toBe("true");
    await act(async () => vi.advanceTimersByTime(PRESENCE_EXIT_MS));
    expect(cover()).toBeNull();
    expect(document.querySelector('[aria-labelledby="app-settings-title"]')).toBeNull();
  });
});
