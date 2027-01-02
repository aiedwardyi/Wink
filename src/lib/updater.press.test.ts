// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { UpdaterState } from "@/lib/updater";

// A press lives in module state, so every test loads its own.
let I18nProvider: typeof import("@/lib/i18n").I18nProvider;
let UpdatesRow: typeof import("../components/SettingsModal").UpdatesRow;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

class FakeEventSource {
  static all: FakeEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.all.push(this);
  }
  emit(frame: Record<string, unknown>, id = "") {
    this.onmessage?.({ data: JSON.stringify(frame), lastEventId: id });
  }
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

let host: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  vi.resetModules();
  const i18n = await import("@/lib/i18n");
  i18n.applyLocale("en");
  ({ I18nProvider } = i18n);
  ({ UpdatesRow } = await import("../components/SettingsModal"));
  FakeEventSource.all = [];
  Reflect.deleteProperty(window, "ogb");
  vi.stubGlobal("EventSource", FakeEventSource);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mountRow(state: UpdaterState, onAction: (action: string) => Promise<Response>) {
  const posts: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/devices") return Response.json({ devices: [] });
    if (url === "/api/update/now") return Response.json({ now: Date.now() });
    if (url === "/api/update/state") return Response.json(state);
    const m = String(url).match(/^\/api\/update\/(check|download|install)$/);
    if (m && init?.method === "POST") {
      posts.push(m[1]!);
      return onAction(m[1]!);
    }
    return Response.json({});
  }));
  const render = async () => {
    await act(async () => root.render(createElement(I18nProvider, null, createElement(UpdatesRow))));
    await act(async () => FakeEventSource.all.at(-1)?.emit({ kind: "hello", resumed: false, cursor: "c:1" }, "c:1"));
    await vi.waitFor(() => expect(host.querySelector("button")).not.toBeNull());
  };
  await render();
  const reopen = async () => {
    await act(async () => root.unmount());
    root = createRoot(host);
    await render();
  };
  return {
    posts,
    reopen,
    button: () => host.querySelector<HTMLButtonElement>("button")!,
    text: () => host.textContent ?? "",
    push: (next: UpdaterState) => act(async () => FakeEventSource.all.at(-1)?.emit({ kind: "update.state", state: next }, "c:2")),
    reconnect: () => act(async () => FakeEventSource.all.at(-1)?.emit({ kind: "hello", resumed: false, cursor: "c:3" }, "c:3")),
  };
}

describe("Settings UpdatesRow remote presses", () => {
  it("sends one request when pressed twice or when Settings closes and reopens mid-press", async () => {
    const pending = deferred<Response>();
    const row = await mountRow({ status: "downloaded", version: "1.0.373", appVersion: "1.0.372", checked: true }, () => pending.promise);
    const btn = row.button();
    await act(async () => {
      btn.click();
      btn.click();
    });
    await vi.waitFor(() => expect(row.posts).toHaveLength(1));
    expect(row.button().disabled).toBe(true);

    await row.reopen();
    expect(row.button().disabled).toBe(true);
    await act(async () => row.button().click());
    expect(row.posts).toEqual(["install"]);

    await act(async () => pending.resolve(Response.json({ status: "downloaded", version: "1.0.373" })));
    // Same-status reconnect snapshot while PC is quitting must keep Restart disabled
    await row.reconnect();
    expect(row.button().disabled).toBe(true);
    expect(row.text()).toContain("Restarting");
    // Once PC moves on to a new status, clear the press
    await row.push({ status: "idle", appVersion: "1.0.373", checked: true });
    expect(row.button().disabled).toBe(false);
  });

  it("shows failure and re-enables Check when SSE pushes checking before Check POST fails with 502", async () => {
    const pending = deferred<Response>();
    const row = await mountRow({ status: "idle", appVersion: "1.0.372", checked: true }, () => pending.promise);
    await act(async () => row.button().click());
    await vi.waitFor(() => expect(row.posts).toEqual(["check"]));
    await row.push({ status: "checking", appVersion: "1.0.372" });
    await act(async () => pending.resolve(Response.json({ error: "update bridge: HTTP 502" }, { status: 502 })));
    await vi.waitFor(() => expect(row.button().disabled).toBe(false));
    expect(row.text()).not.toContain("Checking");
    expect(row.text()).toMatch(/Can't reach|Couldn't/i);
  });

  it("says the download stopped when Download returns { status: 'error' }, never stuck on Downloading 0%", async () => {
    const row = await mountRow(
      { status: "available", version: "1.0.373", appVersion: "1.0.372", checked: true },
      async () => Response.json({ status: "error", message: "sha512 mismatch", failed: "download", version: "1.0.373", appVersion: "1.0.372" }),
    );
    await act(async () => row.button().click());
    await vi.waitFor(() => expect(row.text()).toContain("The download stopped before it finished."));
    expect(row.text()).not.toMatch(/Downloading 0%|Couldn't check/);
    expect(row.button().disabled).toBe(false);
  });

  it("does not say Can't reach Wink when Check fails with HTTP 500 server error", async () => {
    const row = await mountRow(
      { status: "idle", appVersion: "1.0.372", checked: true },
      async () => Response.json({ code: "INTERNAL_ERROR", error: "Wink couldn't finish that. Try again." }, { status: 500 }),
    );
    await act(async () => row.button().click());
    await vi.waitFor(() => expect(row.button().disabled).toBe(false));
    expect(row.text()).toContain("Couldn't check for updates");
    expect(row.text()).not.toContain("Can't reach");
  });

  it("keeps showing Restarting when the line drops as the PC quits, then shows the new version once it returns", async () => {
    vi.useFakeTimers();
    let state: UpdaterState | null = { status: "downloaded", version: "1.0.373", appVersion: "1.0.372", checked: true };
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/devices") return Response.json({ devices: [] });
      if (url === "/api/update/now") return Response.json({ now: Date.now() });
      if (url === "/api/update/state") {
        if (!state) throw new TypeError("Failed to fetch");
        return Response.json(state);
      }
      if (url === "/api/update/install" && init?.method === "POST") {
        state = null;
        throw new TypeError("Failed to fetch");
      }
      return Response.json({});
    }));
    await act(async () => root.render(createElement(I18nProvider, null, createElement(UpdatesRow))));
    await act(async () => FakeEventSource.all.at(-1)?.emit({ kind: "hello", resumed: false, cursor: "c:1" }, "c:1"));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const btn = host.querySelector<HTMLButtonElement>("button")!;
    await act(async () => btn.click());
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(host.textContent).toContain("Restarting");
    expect(host.textContent).not.toMatch(/Can't reach|Ready to install/i);
    expect(host.querySelector<HTMLButtonElement>("button")!.disabled).toBe(true);

    state = { status: "idle", appVersion: "1.0.373", checked: true };
    await act(async () => { FakeEventSource.all.at(-1)?.onerror?.(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    await act(async () => FakeEventSource.all.at(-1)?.emit({ kind: "hello", resumed: false, cursor: "d:1" }, "d:1"));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(host.textContent).toContain("v1.0.373");
    expect(host.textContent).not.toMatch(/Restarting|Can't reach/i);
    expect(host.querySelector<HTMLButtonElement>("button")!.disabled).toBe(false);
    vi.useRealTimers();
  });

  it("finds out fast when the first install POST is silently dropped on the way instead of waiting 35 s", async () => {
    vi.useFakeTimers();
    let posts = 0;
    const state: UpdaterState = { status: "downloaded", version: "1.0.373", appVersion: "1.0.372", checked: true };
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/devices") return Promise.resolve(Response.json({ devices: [] }));
      if (url === "/api/update/now") return Promise.resolve(Response.json({ now: Date.now() }));
      if (url === "/api/update/state") return Promise.resolve(Response.json(state));
      if (url === "/api/update/install" && init?.method === "POST") {
        posts += 1;
        if (posts === 1) {
          return new Promise<Response>((_, reject) => {
            init.signal?.addEventListener("abort", () => reject(init.signal!.reason));
          });
        }
        return Promise.resolve(Response.json({ status: "installing", appVersion: "1.0.372" }));
      }
      return Promise.resolve(Response.json({}));
    }));
    await act(async () => root.render(createElement(I18nProvider, null, createElement(UpdatesRow))));
    await act(async () => FakeEventSource.all.at(-1)?.emit({ kind: "hello", resumed: false, cursor: "c:1" }, "c:1"));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
    await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
    expect(host.querySelector<HTMLButtonElement>("button")!.disabled).toBe(false);
    expect(host.textContent).toMatch(/Can't reach/i);
    expect(posts).toBe(1);

    await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(posts).toBe(2);
    expect(host.textContent).toContain("Restarting");
    await act(async () => FakeEventSource.all.at(-1)?.emit({ kind: "update.state", state: { status: "idle", appVersion: "1.0.373", checked: true } }, "c:2"));
    vi.useRealTimers();
  });

  it("recovers from Restarting to an honest error if a dropped install never ran and the PC reconnects still on the old version", async () => {
    vi.useFakeTimers();
    let reachable = true;
    const old: UpdaterState = { status: "downloaded", version: "1.0.373", appVersion: "1.0.372", checked: true };
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/devices") return Response.json({ devices: [] });
      if (url === "/api/update/now") return Response.json({ now: Date.now() });
      if (url === "/api/update/state") {
        if (!reachable) throw new TypeError("Failed to fetch");
        return Response.json(old);
      }
      if (url === "/api/update/install" && init?.method === "POST") {
        reachable = false;
        throw new TypeError("Failed to fetch");
      }
      return Response.json({});
    }));
    await act(async () => root.render(createElement(I18nProvider, null, createElement(UpdatesRow))));
    await act(async () => FakeEventSource.all.at(-1)?.emit({ kind: "hello", resumed: false, cursor: "c:1" }, "c:1"));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(host.textContent).toContain("Restarting");
    expect(host.textContent).not.toMatch(/Can't reach/i);

    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(host.textContent).toContain("Restarting");
    reachable = true;
    await act(async () => { FakeEventSource.all.at(-1)?.onerror?.(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    await act(async () => FakeEventSource.all.at(-1)?.emit({ kind: "hello", resumed: false, cursor: "d:1" }, "d:1"));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(host.textContent).toMatch(/Can't reach/i);
    expect(host.querySelector<HTMLButtonElement>("button")!.disabled).toBe(false);
    vi.useRealTimers();
  });

  const ready: UpdaterState = { status: "downloaded", version: "1.0.373", appVersion: "1.0.372", checked: true };
  const offered: UpdaterState = { ...ready, status: "available" };

  it.each([
    ["Restart", ready, "installing", "is ready", "before"],
    ["Restart", ready, "installing", "is ready", "after"],
    ["Download", offered, "downloading", "available", "before"],
    ["Download", offered, "downloading", "available", "after"],
  ] as const)("ends %s when the PC goes back to where it was (%#)", async (_, from, pressed, words, back) => {
    const pending = deferred<Response>();
    const row = await mountRow(from, () => pending.promise);
    await act(async () => row.button().click());
    await vi.waitFor(() => expect(row.posts).toHaveLength(1));
    await row.push({ ...from, status: pressed });
    if (back === "before") await row.push({ ...from });
    await act(async () => pending.resolve(Response.json({ ...from, status: pressed })));
    if (back === "after") {
      expect(row.button().disabled).toBe(true);
      await row.push({ ...from });
    }
    await vi.waitFor(() => expect(row.button().disabled).toBe(false));
    expect(row.text()).toContain(words);
    await act(async () => row.button().click());
    await vi.waitFor(() => expect(row.posts).toHaveLength(2));
    await row.push({ status: "idle", appVersion: "1.0.373", checked: true });
  });

  it("is ready again when the PC quits and comes back on the same version", async () => {
    const row = await mountRow(ready, async () => Response.json({ ...ready, status: "installing" }));
    await act(async () => row.button().click());
    await vi.waitFor(() => expect(row.text()).toContain("Restarting"));
    await row.reconnect();
    await vi.waitFor(() => expect(row.button().disabled).toBe(false));
    expect(row.text()).toContain("is ready");
  });

  describe("when the PC is gone", () => {
    const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    let there: UpdaterState | null;
    let onInstall: () => Response;
    const open = async () => {
      await act(async () => root.render(createElement(I18nProvider, null, createElement(UpdatesRow))));
      await act(async () => FakeEventSource.all.at(-1)?.emit({ kind: "hello", resumed: false, cursor: "c:1" }, "c:1"));
      await pass(0);
    };
    const button = () => host.querySelector<HTMLButtonElement>("button")!;
    const push = (state: UpdaterState) => act(async () => FakeEventSource.all.at(-1)?.emit({ kind: "update.state", state }, "c:2"));

    beforeEach(async () => {
      vi.useFakeTimers();
      there = ready;
      vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
        if (!there) throw new TypeError("Failed to fetch");
        if (url === "/api/devices") return Response.json({ devices: [] });
        if (url === "/api/update/now") return Response.json({ now: Date.now() });
        if (url === "/api/update/state") return Response.json(there);
        if (url === "/api/update/install" && init?.method === "POST") return onInstall();
        return Response.json({});
      }));
    });

    it.each([
      ["the answer came", () => { there = null; return Response.json({ ...ready, status: "installing" }); }],
      ["the line broke", () => { there = null; throw new TypeError("Failed to fetch"); }],
    ])("keeps Restarting through the longest update, then says so and follows the PC once it is back (%s)", async (_, how) => {
      onInstall = how;
      await open();
      await act(async () => button().click());
      await pass(150_000);
      expect(host.textContent).toContain("Restarting");
      await act(async () => root.unmount());
      root = createRoot(host);
      await open();
      expect(host.textContent).toContain("Restarting");
      await pass(170_000);
      expect(host.textContent).toContain("Can't reach Wink");
      expect(button().disabled).toBe(false);
      await act(async () => root.unmount());
      root = createRoot(host);
      await open();
      expect(host.textContent).toContain("Can't reach Wink");
      there = { status: "idle", appVersion: "1.0.373", checked: true };
      await pass(60_000);
      await act(async () => FakeEventSource.all.at(-1)?.emit({ kind: "hello", resumed: false, cursor: "d:1" }, "d:1"));
      await pass(0);
      expect(host.textContent).toContain("v1.0.373");
      expect(host.textContent).not.toMatch(/Restarting|Can't reach/);
    });

    it("also ends a restart somebody pressed on the PC itself", async () => {
      await open();
      await push({ ...ready, status: "installing" });
      there = null;
      await pass(320_000);
      expect(host.textContent).toContain("Can't reach Wink");
      expect(button().disabled).toBe(false);
      await push({ status: "idle", appVersion: "1.0.373", checked: true });
      expect(host.textContent).toContain("v1.0.373");
    });

    it("keeps Restarting while the PC still answers that it is at it", async () => {
      onInstall = () => { there = { ...ready, status: "installing" }; return Response.json(there); };
      await open();
      await act(async () => button().click());
      await pass(400_000);
      expect(host.textContent).toContain("Restarting");
      await push(ready);
      expect(button().disabled).toBe(false);
    });

    it("says so soon after a silent hole when the PC never got the press", async () => {
      let silent = false;
      const answer = globalThis.fetch;
      vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
        if (url === "/api/update/install") silent = true;
        return silent
          ? new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))
          : answer(url, init);
      }));
      await open();
      await act(async () => button().click());
      await pass(14_000);
      expect(host.textContent).toContain("Restarting");
      silent = false;
      await pass(8_000);
      expect(host.textContent).toContain("Can't reach Wink");
      expect(button().disabled).toBe(false);
    });
  });
});
