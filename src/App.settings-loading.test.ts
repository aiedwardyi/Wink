// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import App from "./App";
import type { Action } from "@/state/store-types";
import { PRESENCE_EXIT_MS } from "@/lib/use-presence";
import { SNAPSHOT_CACHE_KEY } from "@/state/snapshot-cache";

let host: HTMLDivElement;
let root: Root;
let dispatch: (action: Action) => void;

vi.mock("@/state/store", async (original) => {
  const store = await original<typeof import("@/state/store")>();
  return { ...store, useStore: () => { const value = store.useStore(); dispatch = value.dispatch; return value; } };
});

const cover = () => document.querySelector<HTMLElement>("[data-overlay-cover]");

beforeEach(async () => {
  // a phone that skips the warm-up still has to fetch the view on the first open
  Object.defineProperty(navigator, "connection", { value: Object.assign(new EventTarget(), { saveData: true }), configurable: true });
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

describe.each([
  { name: "bot Settings", open: { type: "toggleSettings", open: true }, z: "z-30", by: "tap", view: () => import("@/components/SettingsPanel") },
  { name: "Room details", open: { type: "toggleSettings", open: true }, z: "z-30", by: "Escape", view: () => import("@/components/RoomDetailsPanel"), room: true },
  { name: "Inspector", open: { type: "toggleInspector", open: true }, z: "z-30", by: "tap", view: () => import("@/components/InspectorPanel") },
  { name: "Connected apps", open: { type: "togglePlugins", open: true }, z: "z-50", by: "Escape", view: () => import("@/components/PluginsPanel") },
  // hydrate warms the other views, so this case has to stay last
  { name: "New bot sheet", open: { type: "newBot" }, z: "z-40", by: "Escape", view: () => import("@/components/CreateBotSheet"), hydrated: true },
] as const)("$name while its view loads", ({ open, z, view, by, ...rest }) => {
  it(`covers the chat it hides, and ${by === "tap" ? "a tap on the cover" : "Escape"} closes it`, async () => {
    if ("room" in rest) {
      await act(async () => root.unmount());
      sessionStorage.clear();
      localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({
        ...JSON.parse(localStorage.getItem(SNAPSHOT_CACHE_KEY)!),
        groups: [{ id: "g1", threadId: "gt1", name: "Crew", memberIds: ["b1"], defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 1, messages: [] }],
        selectedId: "g1",
      }));
      root = createRoot(host);
      await act(async () => root.render(createElement(App)));
    }
    if ("hydrated" in rest) {
      const { bots } = JSON.parse(localStorage.getItem(SNAPSHOT_CACHE_KEY)!);
      await act(async () => {
        dispatch({ type: "connected", value: true });
        dispatch({ type: "hydrate", bots, groups: [], sidebarOrder: { sectionOrder: [], itemOrder: {} } });
      });
    }
    // Stay in one turn so even a cached import cannot replace the cover before its exit.
    act(() => dispatch(open));
    expect(cover()?.className).toContain(`fixed inset-0 ${z}`);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    act(() => {
      if (by === "tap") cover()!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      else window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(cover()?.dataset.closing).toBe("true");
    act(() => { vi.advanceTimersByTime(PRESENCE_EXIT_MS); });
    expect(cover()).toBeNull();

    vi.useRealTimers();
    await view();
    await act(async () => dispatch(open));
    expect(cover()).toBeNull();
  });
});

describe("New bot while reconnecting", () => {
  it.each([false, true])("keeps the name and folder in the same form with first bot=%s", async (first) => {
    const { bots } = JSON.parse(localStorage.getItem(SNAPSHOT_CACHE_KEY)!);
    const connect = (value: boolean) => act(async () => dispatch({ type: "connected", value }));
    const field = (id: string) => host.querySelector<HTMLInputElement>(`[role="dialog"] #create-bot-${id}`);
    const type = (id: string, value: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(id), value);
      field(id)!.dispatchEvent(new Event("input", { bubbles: true }));
    };
    await connect(true);
    await act(async () => {
      dispatch({ type: "instances", instances: [{ instanceId: "inst", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "available", authenticated: true }, models: { default: "m", options: [{ id: "m", label: "M" }] } }] });
      dispatch({ type: "hydrate", bots: first ? [] : bots, groups: [], sidebarOrder: { sectionOrder: [], itemOrder: {} } });
      if (!first) dispatch({ type: "newBot" });
    });
    await vi.waitFor(() => expect(Boolean(field("name"))).toBe(true));
    const name = field("name");
    await act(async () => {
      type("name", "Moon");
      type("folder", "C:/work/drafts");
    });
    await connect(false);
    expect(field("name") === name).toBe(true);
    await connect(true);
    expect(field("name")?.value).toBe("Moon");
    expect(field("folder")?.value).toBe("C:/work/drafts");
    if (first) await act(async () => dispatch({ type: "botAdded", bot: bots[0] }));
    else await act(async () => field("name")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    await vi.waitFor(() => expect(Boolean(host.querySelector("#create-bot-name"))).toBe(false));
    await act(async () => dispatch({ type: "newBot" }));
    expect(field("name")?.value).toBe("");
    expect(field("folder")?.value).toBe("");
  });
});
