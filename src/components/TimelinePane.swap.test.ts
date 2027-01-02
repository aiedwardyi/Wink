// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { noteMemorySnapshot } from "@/lib/memory-clean-events";

import { TimelinePane } from "./TimelinePane";

const link = vi.hoisted(() => {
  let up = true;
  const all = new Set<() => void>();
  return { get: () => up, set: (next: boolean) => { up = next; for (const each of all) each(); }, watch: (each: () => void) => { all.add(each); return () => void all.delete(each); } };
});
vi.mock("@/state/store", async (original) => ({ ...await original<object>(), useConnected: () => useSyncExternalStore(link.watch, link.get) }));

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

  it.each(["link", "window", "pane"])("asks again for picks one failed read took away once the %s is back", async (back) => {
    const render = (kept?: boolean) => act(async () => {
      root.render(createElement(I18nProvider, null, createElement(TimelinePane, { botId: `back-${back}`, threadId: "t1", maximized: false, closing: false, kept })));
    });
    const comeBack = async () => {
      if (back === "link") for (const up of [false, true]) await act(async () => link.set(up));
      else if (back === "window") await act(async () => { window.dispatchEvent(new Event("focus")); });
      else for (const kept of [true, undefined]) await render(kept);
    };
    let picked = "Amber", up = true, reads = 0;
    vi.stubGlobal("fetch", async (url: string) => {
      if (!url.includes("/memory/topics/")) return Response.json({ problems: [] });
      reads++;
      return up ? Response.json({ entries: [{ ...pick, picked }] }) : Response.json({ error: "down" }, { status: 503 });
    });
    await render();
    expect(host.textContent).toContain("Amber");
    await comeBack();
    expect(reads, "nothing failed, nothing is asked").toBe(1);
    up = false;
    await act(async () => { noteMemorySnapshot(); });
    expect(reads).toBe(2);
    expect(host.querySelector('[role="status"]')).toBeTruthy();
    up = true;
    picked = "Blue";
    await comeBack();
    expect(reads).toBe(3);
    expect(host.textContent).toContain("Blue");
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

  it.each([
    { signal: "data-skin", value: "graphite", kept: false },
    { signal: "data-shape", value: "boxy", kept: true },
    { signal: "loadingdone", value: "", kept: false },
    { signal: "loadingdone", value: "", kept: true },
  ])("redraws a changed strike on $signal (kept: $kept) at the same sheet size", async ({ signal, value, kept }) => {
    const html = document.documentElement;
    const previous = html.getAttribute(signal);
    const previousFonts = Object.getOwnPropertyDescriptor(document, "fonts");
    const fonts = new EventTarget();
    Object.defineProperty(document, "fonts", { configurable: true, value: fonts });
    const render = (kept?: boolean) => act(async () => {
      root.render(createElement(I18nProvider, null, createElement(TimelinePane, { botId: "bot-1", threadId: "t1", maximized: false, closing: false, kept })));
    });
    try {
      landed = true;
      await render();
      const sheet = host.querySelector<HTMLElement>(".timeline-sheet")!;
      const option = sheet.querySelector<HTMLElement>("[data-timeline-out] > .timeline-pic")!;
      const strike = () => sheet.querySelector("[data-ink=strike]")!.getAttribute("d");
      Object.defineProperty(sheet, "offsetWidth", { value: 685 });
      Object.defineProperty(sheet, "offsetHeight", { value: 698 });
      let height = 56;
      Object.defineProperty(option, "offsetHeight", { get: () => height });
      callbacks.at(-1)!();
      const before = strike();
      const layout = vi.spyOn(sheet, "querySelectorAll");
      if (kept) await render(true);

      height = 69;
      if (signal === "loadingdone") fonts.dispatchEvent(new Event(signal));
      else await new Promise<void>((resolve) => {
        const observer = new MutationObserver(() => { observer.disconnect(); resolve(); });
        observer.observe(html, { attributeFilter: [signal] });
        html.setAttribute(signal, value);
      });

      if (kept) {
        expect(layout).toHaveBeenCalledTimes(0);
        expect(strike()).toBe(before);
        await render();
      }
      expect(strike()).not.toBe(before);
      expect(layout).toHaveBeenCalledTimes(1);
    } finally {
      if (previous === null) html.removeAttribute(signal);
      else html.setAttribute(signal, previous);
      if (previousFonts) Object.defineProperty(document, "fonts", previousFonts);
      else Reflect.deleteProperty(document, "fonts");
    }
  });
});
