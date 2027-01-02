// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LazyView } from "@/components/LazyView";
import { missingStaticResponse } from "../../server/static-fallback";
import { lazyView, useStaleBuildReload } from "./stale-build";

const entry = (name: string) => `<script type="text/plain" src="/assets/${name}"></script>`;

let reload: ReturnType<typeof vi.fn<() => void>>;
let fetchMock: ReturnType<typeof vi.fn>;
let unmount: (() => Promise<void>) | null = null;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.head.innerHTML = entry("index-AAAA1111.js");
  fetchMock = vi.fn(async () => new Response(entry("index-AAAA1111.js")));
  vi.stubGlobal("fetch", fetchMock);
  reload = vi.fn<() => void>();
  vi.spyOn(location, "reload").mockImplementation(reload);
});

afterEach(async () => {
  await unmount?.();
  unmount = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  sessionStorage.clear();
  document.body.innerHTML = "";
});

describe("FL-010: lazy views recover after PC sleep and missing scripts answer 404", () => {
  it("opens Settings by itself once the PC returns from sleep without poisoning the browser module map or reloading", async () => {
    // Models Chromium's ES Module Map: once a module URL fails, every later call rejects forever.
    let pcAwake = false;
    let poisoned = false;
    const load = vi.fn(async () => {
      if (poisoned || !pcAwake) {
        poisoned = true;
        throw new TypeError("Failed to fetch dynamically imported module");
      }
      return { default: () => createElement("section", { "data-settings": "open" }, "Settings") };
    });
    const Settings = lazyView(load);

    function Phone({ connected, open }: { connected: boolean; open: boolean }) {
      useStaleBuildReload(connected, open);
      return open ? createElement(LazyView, { fallback: "loading", children: createElement(Settings) }) : null;
    }

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    unmount = async () => {
      await act(async () => root.unmount());
      host.remove();
    };

    // The PC falls asleep behind an open page, which then preloads and opens Settings.
    await act(async () => root.render(createElement(Phone, { connected: true, open: false })));
    await act(async () => root.render(createElement(Phone, { connected: false, open: true })));
    await Settings.preload();
    expect(load).not.toHaveBeenCalled();
    expect(poisoned).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).toBe("loading");

    // PC wakes on the same version: Settings opens on its own with zero reloads.
    pcAwake = true;
    await act(async () => root.render(createElement(Phone, { connected: true, open: true })));
    await vi.waitFor(() => expect(host.querySelector('[data-settings="open"]')?.textContent).toBe("Settings"));
    expect(reload).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("opens Settings before the page's first connection", async () => {
    const Settings = lazyView(async () => ({ default: () => createElement("section", { "data-settings": "open" }, "Settings") }));
    function Phone() {
      useStaleBuildReload(false, true);
      return createElement(LazyView, { fallback: "loading", children: createElement(Settings) });
    }
    const host = document.createElement("div");
    const root = createRoot(host);
    unmount = async () => act(async () => root.unmount());
    await act(async () => root.render(createElement(Phone)));
    expect(host.querySelector('[data-settings="open"]')?.textContent).toBe("Settings");
  });

  it("recovers when a chunk fetch races with PC sleep (502/offline) and PC returns on the same build", async () => {
    let pcAwake = false;
    fetchMock.mockImplementation(async () => {
      if (!pcAwake) return new Response("Bad Gateway", { status: 502 });
      return new Response(entry("index-AAAA1111.js"));
    });
    const load = vi.fn(async () => {
      if (!pcAwake) throw new TypeError("Failed to fetch dynamically imported module");
      return { default: () => createElement("section", { "data-settings": "open" }, "Settings") };
    });
    const Settings = lazyView(load);

    function Phone({ connected, open }: { connected: boolean; open: boolean }) {
      useStaleBuildReload(connected, open);
      return open ? createElement(LazyView, { fallback: "loading", children: createElement(Settings) }) : null;
    }

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    unmount = async () => {
      await act(async () => root.unmount());
      host.remove();
    };

    // Race: connected is still true for a moment while the PC is already answering 502.
    await act(async () => root.render(createElement(Phone, { connected: true, open: true })));
    await act(async () => {});
    expect(reload).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).toBe("loading");

    // SSE notices disconnect, then PC wakes up on the same build.
    await act(async () => root.render(createElement(Phone, { connected: false, open: true })));
    pcAwake = true;
    await act(async () => root.render(createElement(Phone, { connected: true, open: true })));
    await vi.waitFor(() => expect(host.querySelector('[data-settings="open"]')?.textContent).toBe("Settings"));
    expect(reload).not.toHaveBeenCalled();
  });

  it("answers 404 with no-store for a missing script asset, never a 200 stand-in module", () => {
    const res = missingStaticResponse("/assets/SettingsModal-OLDHASH0.js");
    expect(res).toEqual({
      status: 404,
      headers: { "content-type": "text/plain", "cache-control": "no-store" },
      body: "not found",
    });
  });
});
