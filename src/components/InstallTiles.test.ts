// @vitest-environment happy-dom
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

import type { InstanceInfo } from "@/state/store";
import { startIdleMotion } from "@/lib/idle-motion";
import { LATE_CLICK_MS } from "@/lib/use-hold-menu";
import { applyLocale } from "@/lib/i18n";
import { clipFacts } from "@/lib/testing/whats-new-clips";
import * as usageStats from "@/lib/usage-stats";

let observers: { see: IntersectionObserverCallback }[] = [];
vi.stubGlobal(
  "IntersectionObserver",
  class {
    constructor(public see: IntersectionObserverCallback) {
      observers.push(this);
    }
    observe() {}
    disconnect() {}
  },
);

let loadedNews = false;
vi.doMock("./WhatsNewCard", async (load) => {
  loadedNews = true;
  return load();
});

const { pointOnPreview, startEngine, startTiles } = await import("./StartCard");
const { default: InstallTiles, INSTALL_TILES, FeatureTiles } = await import("./InstallTiles");

const DIR = "src/assets/install-tiles";

it("opens start and install tiles without loading the release notes", () => {
  expect(loadedNews).toBe(false);
});

describe("install tiles", () => {
  let host: HTMLElement;
  let root: ReturnType<typeof createRoot>;
  let play: MockInstance<HTMLMediaElement["play"]>;
  let platform: MockInstance<() => string>;

  beforeEach(() => {
    applyLocale("en");
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    observers = [];
    document.documentElement.dataset.skin = "precision";
    play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    delete document.documentElement.dataset.skin;
  });

  const render = () => act(() => root.render(createElement(InstallTiles)));
  const see = () =>
    act(() => {
      for (const observer of observers) observer.see([{ isIntersecting: true } as IntersectionObserverEntry], observer as unknown as IntersectionObserver);
    });
  const shown = () => host.querySelector("[data-shown]")?.firstElementChild;
  const title = () => host.querySelector(".whats-new-tile-title")?.textContent;
  const sub = () => host.querySelector(".install-tiles-sub[data-current]")?.textContent;
  const dots = () => [...host.querySelectorAll<HTMLButtonElement>(".install-tiles-dots button")];
  const clips = () => [...host.querySelectorAll("video")].map((video) => video.getAttribute("src")?.split("/").pop());

  it("chooses all six movie and poster pairs in both languages and themes", () => {
    for (const locale of ["en", "ko"] as const) for (const light of [false, true]) {
      const tiles = startTiles(locale, light, true, false);
      expect(tiles.map((tile) => tile.id)).toEqual(["build", "point", "friend", "duo", "phone", "model"]);
      for (const tile of tiles) {
        expect(tile.clip).toBeTruthy();
        expect(tile.poster?.replace(".webp", ".mp4")).toBe(tile.clip);
      }
    }
    expect(startTiles("ko", true, false, false).map((tile) => tile.id)).toEqual(["build", "friend", "duo", "phone", "model"]);
    expect(startTiles("en", false, false, true).map((tile) => tile.id)).toEqual(["build", "friend", "duo", "model"]);
  });

  it("waits for engine checks, then follows the Main account or the local model", () => {
    const selection = { instanceId: "a", model: "m" };
    const base = { instanceId: "a", driverKind: "claudeAgent", models: {}, snapshot: { state: "available", authenticated: false } } as InstanceInfo;
    const main = { ...base, instanceId: "b", accountOf: "a", accountMain: true, snapshot: { state: "available" as const, authenticated: true } };
    expect(startEngine([], selection)).toBe("checking");
    expect(startEngine([{ ...base, snapshot: { state: "checking" } }], selection)).toBe("checking");
    expect(startEngine([base, main], selection)).toBe("ready");
    const unknown = { ...base, driverKind: "antigravityAgent", snapshot: { state: "available" as const } };
    expect(startEngine([unknown], { ...selection, mode: "pinned" })).toBe("ready");
    expect(startEngine([unknown], { ...selection, mode: "automatic" })).toBe("offline");
    expect(startEngine([{ ...base, snapshot: main.snapshot }, { ...main, snapshot: base.snapshot }], selection)).toBe("offline");
    expect(startEngine([base], { ...selection, model: "ollama::demo" })).toBe("ready");
  });

  it("keeps both stills after the browser rejects the playing clip and the next one", () => {
    const start = { onClose: vi.fn(), onSelect: vi.fn(), onStart: vi.fn(), busy: false };
    act(() => root.render(createElement(FeatureTiles, { start, tiles: startTiles("en", false, true, false) })));
    see();
    for (const video of host.querySelectorAll("video")) act(() => video.dispatchEvent(new Event("error")));
    expect(clips()).toEqual([]);
    expect(host.querySelectorAll("img")).toHaveLength(2);
  });

  it("points inside a preview scrolled behind the chat header", () => {
    host.setAttribute("data-orbit-transcript", "");
    const frame = document.createElement("div");
    host.append(frame);
    vi.spyOn(host, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 92, 620, 296));
    vi.spyOn(frame, "getBoundingClientRect").mockReturnValue(new DOMRect(40, -109, 526, 330));
    expect(pointOnPreview(frame)).toEqual({ x: 303, y: 156.5 });
  });

  it("warms only the current and next clip, and keeps its place while hidden", async () => {
    const start = { onClose: vi.fn(), onSelect: vi.fn(), onStart: vi.fn(), busy: false };
    act(() => root.render(createElement(FeatureTiles, { start, tiles: startTiles("en", false, true, false) })));
    expect(clips()).toEqual([]);
    see();
    expect(clips()).toEqual(["build.mp4", "point.mp4"]);
    const first = host.querySelector("video")!;
    Object.defineProperty(first, "duration", { value: 6.2 });
    act(() => first.dispatchEvent(new Event("playing")));
    expect(host.querySelector<HTMLElement>(".whats-new")!.style.getPropertyValue("--clip")).toBe("6.2s");
    first.currentTime = 3;
    const visible = vi.spyOn(document, "visibilityState", "get");
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const stop = startIdleMotion();
    try {
      visible.mockReturnValue("hidden");
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      expect(first.pause).toHaveBeenCalled();
      expect(host.querySelector("video")).toBe(first);
      visible.mockReturnValue("visible");
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      expect(host.querySelector("video")).toBe(first);
      expect(first.currentTime).toBe(3);
    } finally {
      stop();
    }
  });

  it("keeps playing and moves on while the mouse rests on it", () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: query === "(hover:hover) and (pointer:fine)", addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList);
    const start = { onClose: vi.fn(), onSelect: vi.fn(), onStart: vi.fn(), busy: false };
    act(() => root.render(createElement(FeatureTiles, { start, tiles: startTiles("en", false, true, false) })));
    see();
    const first = host.querySelector("video")!;
    act(() => first.dispatchEvent(new Event("playing")));
    act(() => host.querySelector(".start-card")!.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })));
    expect(first.pause).not.toHaveBeenCalled();
    expect(host.querySelector("[data-paused]")).toBeNull();
    act(() => first.dispatchEvent(new Event("ended")));
    expect(title()).toBe("Ask about anything on your screen");
  });

  describe("a press on its button", () => {
    const button = () => host.querySelector<HTMLElement>(".whats-new-done")!;
    const send = (event: Event, target: EventTarget = button()) => act(() => void target.dispatchEvent(event));
    const pointer = (type: string, pointerType = "mouse", target?: EventTarget) => send(new PointerEvent(type, { bubbles: true, pointerType, relatedTarget: type === "pointerout" ? document.body : null }), target);
    const click = (detail = 1) => send(new MouseEvent("click", { bubbles: true, detail }));
    const end = () => act(() => void shown()!.parentElement!.querySelector("video")!.dispatchEvent(new Event("ended")));
    const later = () => act(() => void vi.advanceTimersByTime(LATE_CLICK_MS));
    let start: { onClose: () => void; onSelect: () => void; onStart: MockInstance; busy: boolean };
    const started = () => start.onStart.mock.calls.map(([index]) => index);

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      start = { onClose: vi.fn(), onSelect: vi.fn(), onStart: vi.fn(), busy: false };
      act(() => root.render(createElement(FeatureTiles, { start: start as never, tiles: startTiles("en", false, true, false) })));
      see();
    });
    afterEach(() => void vi.useRealTimers());

    it("starts the card it began on, though the mouse drifts off and back or clicks twice", () => {
      const label = button().firstElementChild;
      pointer("pointerdown");
      pointer("pointerout");
      later();
      end();
      expect(button().firstElementChild).toBe(label);
      pointer("pointerup");
      click();
      end();
      pointer("pointerdown");
      later();
      end();
      pointer("pointerup");
      click();
      expect(started()).toEqual([0, 0]);
    });

    it.each([
      ["a tap", () => { pointer("pointerdown", "touch"); pointer("pointerup", "touch"); pointer("pointerout", "touch"); end(); click(); }, [0]],
      ["a click", () => { pointer("pointerdown"); pointer("pointerup"); click(); }, [0]],
      ["a mouse let go elsewhere", () => { pointer("pointerdown"); pointer("pointerout"); pointer("pointerup", "mouse", document.body); }, []],
      ["a finger that scrolls away", () => { pointer("pointerdown", "touch"); pointer("pointercancel", "touch"); }, []],
      ["another window that takes the mouse", () => { pointer("pointerdown"); send(new Event("blur"), window); }, []],
    ])("goes on to the next card after %s", (_name, touch, calls) => {
      touch();
      expect(started()).toEqual(calls);
      later();
      end();
      click(0);
      expect(started()).toEqual([...calls, 1]);
    });

    it("stays while the keyboard is on it", () => {
      act(() => button().focus());
      send(new KeyboardEvent("keydown", { bubbles: true, key: " " }));
      later();
      end();
      click(0);
      act(() => button().blur());
      end();
      click(0);
      expect(started()).toEqual([0, 1]);
    });
  });

  it("plays one tile at a time, moves on when its clip ends and loops back to the first", () => {
    render();
    see();
    expect(host.querySelectorAll("[data-shown]")).toHaveLength(1);
    expect(shown()?.getAttribute("src")).toBe(INSTALL_TILES[0].clip.en);
    expect(play.mock.contexts).toEqual([shown()]);
    expect(title()).toBe("Pick any model");
    expect(sub()).toBe("Runs on your own Claude, ChatGPT, Gemini and other AI subscriptions");
    for (const [index, next] of ["Your phone runs your PCs", "Hotkeys", "See every code change", "Pick any model"].entries()) {
      act(() => shown()!.dispatchEvent(new Event("ended")));
      expect(title()).toBe(next);
      expect(sub()).toBe(index === 3 ? "Runs on your own Claude, ChatGPT, Gemini and other AI subscriptions" : undefined);
      expect(shown()?.getAttribute("src")).toBe(INSTALL_TILES[(index + 1) % 4].clip.en);
    }
    expect(play).toHaveBeenCalledTimes(5);
    expect(dots().map((dot) => dot.getAttribute("aria-current"))).toEqual(["true", "false", "false", "false"]);
  });

  it("says the picker tile uses your own subscription, in Korean too, and keeps its row on the other tiles", () => {
    render();
    see();
    const line = () => host.querySelector(".install-tiles-sub")!;
    expect(host.querySelectorAll(".install-tiles-sub")).toHaveLength(1);
    act(() => dots()[1].click());
    expect(line().textContent).toBe("Runs on your own Claude, ChatGPT, Gemini and other AI subscriptions");
    expect(line().getAttribute("aria-hidden")).toBe("true");
    act(() => root.unmount());
    applyLocale("ko");
    root = createRoot(host);
    render();
    expect(line().textContent).toBe("이미 구독 중인 Claude, ChatGPT, Gemini 등으로 바로 사용");
  });

  it("tracks installtile.open once on mount", () => {
    const press = vi.spyOn(usageStats, "trackButton");
    const track = vi.spyOn(usageStats, "trackFeature");
    render();
    see();
    expect(track).toHaveBeenCalledExactlyOnceWith("installtile.open");
    act(() => shown()!.dispatchEvent(new Event("ended")));
    expect(press).not.toHaveBeenCalled();
    act(() => dots()[2].click());
    expect(press).toHaveBeenCalledExactlyOnceWith("install-tile", "2", "ok");
  });

  it("labels the tiles", () => {
    render();
    const section = host.querySelector("[data-install-tiles]")!;
    expect(section.querySelector("h2")?.textContent).toBe("Wink features");
    act(() => root.unmount());
    applyLocale("ko");
    root = createRoot(host);
    render();
    expect(host.querySelector("[data-install-tiles] h2")?.textContent).toBe("Wink 기능");
  });

  it.each([["en", 24], ["ko", 16]] as const)("keeps every %s caption on one line in the 390 px card", (locale, most) => {
    applyLocale(locale);
    render();
    for (const label of dots().map((dot) => dot.getAttribute("aria-label") ?? "")) expect(label.length, `"${label}" wraps in the 174 px caption box at 390 px; shorten it`).toBeLessThanOrEqual(most);
  });

  it("jumps to a tile from its dot", () => {
    render();
    see();
    act(() => dots()[3].click());
    expect(title()).toBe("See every code change");
    expect(shown()?.getAttribute("src")).toBe(INSTALL_TILES[3].clip.en);
    expect(dots().map((dot) => dot.getAttribute("aria-current"))).toEqual(["false", "false", "false", "true"]);
    expect(dots().map((dot) => dot.getAttribute("aria-label"))).toEqual(["Pick any model", "Your phone runs your PCs", "Hotkeys", "See every code change"]);
  });

  it("loads no clip until the card is on screen", () => {
    render();
    expect(host.querySelector("[data-install-tiles] video")).toBeNull();
    see();
    expect(host.querySelectorAll("video")).toHaveLength(4);
  });

  it("plays the light clips on a light skin", () => {
    document.documentElement.dataset.skin = "messenger";
    render();
    see();
    expect([...host.querySelectorAll("video")].map((video) => video.getAttribute("src"))).toEqual(INSTALL_TILES.map((tile) => tile.lightClip.en));
  });

  it.each([["precision", ""], ["messenger", "-light"]])("plays the Korean clips in Korean on the %s skin", (skin, suffix) => {
    applyLocale("ko");
    document.documentElement.dataset.skin = skin;
    render();
    see();
    expect(clips()).toEqual(["picker", "phone", "hotkeys", "code"].map((name) => `${name}-ko${suffix}.mp4`));
    expect(title()).toBe("원하는 모델 고르기");
  });

  it("restarts the shown tile with the new language's clip", () => {
    render();
    see();
    expect(clips()).toEqual(["picker.mp4", "phone.mp4", "hotkeys.mp4", "code.mp4"]);
    applyLocale("ko");
    render();
    expect(clips()).toEqual(["picker-ko.mp4", "phone-ko.mp4", "hotkeys-ko.mp4", "code-ko.mp4"]);
    expect(play).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["en", "precision", "hotkeys-mac.mp4"],
    ["en", "messenger", "hotkeys-mac-light.mp4"],
    ["ko", "precision", "hotkeys-mac-ko.mp4"],
    ["ko", "messenger", "hotkeys-mac-ko-light.mp4"],
  ] as const)("plays the hotkeys clip that says Option on a Mac (%s, %s skin)", (locale, skin, file) => {
    platform.mockReturnValue("MacIntel");
    applyLocale(locale);
    document.documentElement.dataset.skin = skin;
    render();
    see();
    expect(clips()[2]).toBe(file);
  });

  it("stops a playing tile when reduced motion is switched on", () => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    vi.spyOn(window, "matchMedia").mockReturnValue(media);
    render();
    see();
    expect(shown()?.tagName).toBe("VIDEO");
    Object.defineProperty(media, "matches", { configurable: true, value: true });
    act(() => media.dispatchEvent(new Event("change")));
    expect(shown()?.tagName).toBe("CANVAS");
  });

  it("holds a still frame for reduced motion", () => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) => ({ matches: query.includes("reduce"), media: query, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList,
    );
    render();
    see();
    expect(host.querySelector("video")).toBeNull();
    expect(host.querySelectorAll(".install-tiles-layer canvas")).toHaveLength(4);
    expect(play).not.toHaveBeenCalled();
  });

  it("ships a dark and a light clip per tile and language, 60 fps, sharp on a 2x screen and within the size budget together", () => {
    const files = readdirSync(DIR);
    const sets = INSTALL_TILES.flatMap((tile) => (tile.option ? [tile, tile.option] : [tile]));
    expect(files.sort()).toEqual(sets.flatMap((set) => [...Object.values(set.clip), ...Object.values(set.lightClip)]).map((clip) => clip.split("/").pop()).sort());
    for (const file of files) {
      const facts = clipFacts(join(DIR, file));
      expect(facts?.width ?? 0, `${file}: capture at deviceScaleFactor 2`).toBeGreaterThanOrEqual(2 * 524);
      expect(Math.max(...(facts?.durations ?? [Infinity])), `${file}: every frame 1/60 s`).toBeLessThanOrEqual(1000 / 59);
    }
    expect(files.reduce((sum, file) => sum + statSync(join(DIR, file)).size, 0), "2 MiB plus the 8 hotkey clips as measured and 10%; shrink a clip before raising this").toBeLessThan(
      2 * 1024 * 1024 + Math.ceil(1.1 * 2_410_671),
    );
  });
});
