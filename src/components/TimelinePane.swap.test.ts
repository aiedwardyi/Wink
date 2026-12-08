// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { noteMemorySnapshot } from "@/lib/memory-clean-events";

import { TimelinePane } from "./TimelinePane";

let landed = false;
const pick = { id: "2026-11-19 10:00", key: "name", picked: "Wink", over: ["Nova"], overPictures: [], files: [], tweaks: [] };

describe("TimelinePane demo to first pick", () => {
  const callbacks: (() => void)[] = [];
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    landed = false;
    callbacks.length = 0;
    vi.stubGlobal("fetch", async () => landed ? new Response(JSON.stringify({ entries: [pick] })) : new Response("{}", { status: 404 }));
    // A browser may deliver a queued resize after React detached the old sheet, so the stub keeps every callback.
    vi.stubGlobal("ResizeObserver", class { constructor(cb: () => void) { callbacks.push(cb); } observe() {} disconnect() {} });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    root.unmount();
    host.remove();
    vi.unstubAllGlobals();
  });

  it("a resize that lands after the demo unmounts does not throw", async () => {
    await act(async () => {
      root.render(createElement(I18nProvider, null, createElement(TimelinePane, { botId: "bot-1", threadId: "t1", maximized: false, closing: false })));
    });
    expect(host.querySelector(".timeline-sample")).toBeTruthy();
    const demo = callbacks.length;
    expect(demo).toBeGreaterThan(0);

    landed = true;
    await act(async () => { noteMemorySnapshot(); });
    expect(host.querySelector(".timeline-sample")).toBeNull();
    expect(host.querySelector("[data-timeline-pick]")).toBeTruthy();

    expect(() => callbacks.slice(0, demo).forEach((cb) => cb())).not.toThrow();
  });

  it("skips ink layout while kept and draws changed picks when shown", async () => {
    const render = (kept: boolean, closing = false) => act(async () => {
      root.render(createElement(I18nProvider, null, createElement(TimelinePane, { botId: "bot-1", threadId: "t1", maximized: false, closing, kept: kept || undefined })));
    });
    landed = true;
    await render(false);
    const sheet = host.querySelector<HTMLElement>(".timeline-sheet")!;
    const ink = sheet.querySelector(".timeline-ink")!;
    const original = ink.innerHTML;
    const layout = vi.spyOn(sheet, "querySelectorAll");
    const resize = callbacks.at(-1)!;

    resize();
    await render(true);
    await render(true, true);
    resize();
    const next = { ...pick, id: "2026-11-19 11:00" };
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ entries: [pick, next] })));
    await act(async () => { noteMemorySnapshot(); });

    expect(layout).toHaveBeenCalledTimes(0);
    expect(ink.innerHTML).toBe(original);
    await render(false);
    expect(layout).toHaveBeenCalledTimes(1);
    expect(ink.innerHTML).not.toBe(original);
    resize();
    await render(true);
    await render(false);
    expect(layout).toHaveBeenCalledTimes(1);

    Object.defineProperty(sheet, "offsetHeight", { value: 200 });
    resize();
    expect(layout).toHaveBeenCalledTimes(2);
    expect(ink.getAttribute("height")).toBe("200");
  });
});
