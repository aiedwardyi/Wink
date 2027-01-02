// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PRESENCE_EXIT_MS } from "@/lib/use-presence";
import { SIDEBAR_COLLAPSED_KEY } from "@/lib/sidebar-preferences";
import { SNAPSHOT_CACHE_KEY } from "@/state/snapshot-cache";

let App: typeof import("./App").default;
let host: HTMLDivElement;
let root: Root;

const wait = (ms: number) => act(() => new Promise<void>((done) => setTimeout(done, ms)));
// the surfaces are lazy chunks
async function until(found: () => Element | null) {
  for (let tries = 0; tries < 100 && !found(); tries++) await wait(20);
  return found();
}
const button = (label: string) => host.ownerDocument.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const settingsDialog = () => document.querySelector('[aria-labelledby="app-settings-title"]');
const detailsPanel = () => document.querySelector("[data-settings-panel]");

beforeEach(async () => {
  // Each new window starts with an empty lazy view cache.
  vi.resetModules();
  App = (await import("./App")).default;
  localStorage.setItem("omb-onboarding-done", "true");
  localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({
    bots: [{ id: "b1", threadId: "t1", name: "Scout", messages: [], modelSelection: { instanceId: "inst", model: "m" } }],
    groups: [],
    selectedId: "b1",
  }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
  vi.stubGlobal("EventSource", class { onmessage = null; close = vi.fn(); });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "connection");
  localStorage.clear();
});

it.each([
  { bridge: "ogb", saveData: false },
  { bridge: "pointDevice", saveData: false },
  { bridge: "pointDevice", saveData: true },
])("first Settings click while boot requests are pending ($bridge, Save-Data $saveData)", async ({ bridge, saveData }) => {
  vi.stubGlobal(bridge, { platform: "win32", pointTarget: vi.fn(), deviceWindow: {} });
  Object.defineProperty(navigator, "connection", { value: Object.assign(new EventTarget(), { saveData }), configurable: true });
  await act(async () => root.render(createElement(App)));
  await act(async () => vi.dynamicImportSettled());

  act(() => button("App settings")!.click());
  expect(Boolean(settingsDialog())).toBe(!saveData);
  expect(Boolean(document.querySelector("[data-overlay-cover]"))).toBe(saveData);
  await act(async () => vi.dynamicImportSettled());
  expect(settingsDialog()?.getAttribute("role")).toBe("dialog");
});

describe("Settings fade", () => {
  beforeEach(async () => { await act(async () => root.render(createElement(App))); });

  it("keeps app Settings mounted and inert while it fades out, then unmounts", async () => {
    const opener = host.querySelector<HTMLButtonElement>('[data-sidebar-profile-row] button[aria-label="App settings"]')!;
    opener.focus();
    await act(async () => opener.click());
    expect((await until(settingsDialog))?.getAttribute("role")).toBe("dialog");

    await act(async () => button("Close Settings")!.click());
    const backdrop = settingsDialog()?.parentElement;
    expect(backdrop?.hasAttribute("data-closing")).toBe(true);
    expect(backdrop?.hasAttribute("inert")).toBe(true);
    expect(settingsDialog()?.hasAttribute("role")).toBe(false);
    expect(document.activeElement).toBe(opener);

    await wait(PRESENCE_EXIT_MS + 40);
    expect(settingsDialog()).toBeNull();
  });

  it("keeps phone bot details mounted and inert while it fades out, then unmounts", async () => {
    // a collapsed list has no fold to animate, and happy-dom reports a canceled one as unhandled
    localStorage.setItem(SIDEBAR_COLLAPSED_KEY, "1");
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(createElement(App)));
    vi.stubGlobal("innerWidth", 390);
    await act(async () => window.dispatchEvent(new Event("resize")));
    await act(async () => button("Open Scout's profile")!.click());
    expect((await until(detailsPanel))?.hasAttribute("data-closing")).toBe(false);

    await act(async () => button("Close Bot Details")!.click());
    expect(detailsPanel()?.hasAttribute("data-closing")).toBe(true);
    expect(detailsPanel()?.hasAttribute("inert")).toBe(true);

    await wait(PRESENCE_EXIT_MS + 40);
    expect(detailsPanel()).toBeNull();
  });
});
