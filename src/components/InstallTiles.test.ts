// @vitest-environment happy-dom
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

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

const { default: InstallTiles, INSTALL_TILES } = await import("./InstallTiles");

const DIR = "src/assets/install-tiles";

describe("install tiles", () => {
  let host: HTMLElement;
  let root: ReturnType<typeof createRoot>;
  let play: MockInstance<HTMLMediaElement["play"]>;

  beforeEach(() => {
    applyLocale("en");
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    observers = [];
    document.documentElement.dataset.skin = "precision";
    play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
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

  it("plays one tile at a time, moves on when its clip ends and loops back to the first", () => {
    render();
    see();
    expect(host.querySelectorAll("[data-shown]")).toHaveLength(1);
    expect(shown()?.getAttribute("src")).toBe(INSTALL_TILES[0].clip.en);
    expect(play.mock.contexts).toEqual([shown()]);
    expect(title()).toBe("Pick any model");
    expect(sub()).toBe("Runs on your own Claude, ChatGPT, Gemini and other AI subscriptions");
    for (const [index, next] of ["Bots talk to each other", "See every code change", "Pick any model"].entries()) {
      act(() => shown()!.dispatchEvent(new Event("ended")));
      expect(title()).toBe(next);
      expect(sub()).toBe(index === 2 ? "Runs on your own Claude, ChatGPT, Gemini and other AI subscriptions" : undefined);
      expect(shown()?.getAttribute("src")).toBe(INSTALL_TILES[(index + 1) % 3].clip.en);
    }
    expect(play).toHaveBeenCalledTimes(4);
    expect(dots().map((dot) => dot.getAttribute("aria-current"))).toEqual(["true", "false", "false"]);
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
    const track = vi.spyOn(usageStats, "trackFeature");
    render();
    see();
    expect(track).toHaveBeenCalledExactlyOnceWith("installtile.open");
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

  it("jumps to a tile from its dot", () => {
    render();
    see();
    act(() => dots()[2].click());
    expect(title()).toBe("See every code change");
    expect(shown()?.getAttribute("src")).toBe(INSTALL_TILES[2].clip.en);
    expect(dots().map((dot) => dot.getAttribute("aria-current"))).toEqual(["false", "false", "true"]);
    expect(dots().map((dot) => dot.getAttribute("aria-label"))).toEqual(["Pick any model", "Bots talk to each other", "See every code change"]);
  });

  it("loads no clip until the card is on screen", () => {
    render();
    expect(host.querySelector("[data-install-tiles] video")).toBeNull();
    see();
    expect(host.querySelectorAll("video")).toHaveLength(3);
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
    expect(clips()).toEqual(["picker", "bots", "code"].map((name) => `${name}-ko${suffix}.mp4`));
  });

  it("restarts the shown tile with the new language's clip", () => {
    render();
    see();
    expect(clips()).toEqual(["picker.mp4", "bots.mp4", "code.mp4"]);
    applyLocale("ko");
    render();
    expect(clips()).toEqual(["picker-ko.mp4", "bots-ko.mp4", "code-ko.mp4"]);
    expect(play).toHaveBeenCalledTimes(2);
  });

  it("holds a still frame for reduced motion", () => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) => ({ matches: query.includes("reduce"), media: query, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList,
    );
    render();
    see();
    expect(host.querySelector("video")).toBeNull();
    expect(host.querySelectorAll(".install-tiles-layer canvas")).toHaveLength(3);
    expect(play).not.toHaveBeenCalled();
  });

  it("ships a dark and a light clip per tile and language, 60 fps, sharp on a 2x screen and under 2 MiB together", () => {
    const files = readdirSync(DIR);
    expect(files.sort()).toEqual(INSTALL_TILES.flatMap((tile) => [...Object.values(tile.clip), ...Object.values(tile.lightClip)]).map((clip) => clip.split("/").pop()).sort());
    for (const file of files) {
      const facts = clipFacts(join(DIR, file));
      expect(facts?.width ?? 0, `${file}: capture at deviceScaleFactor 2`).toBeGreaterThanOrEqual(2 * 524);
      expect(Math.max(...(facts?.durations ?? [Infinity])), `${file}: every frame 1/60 s`).toBeLessThanOrEqual(1000 / 59);
    }
    expect(files.reduce((sum, file) => sum + statSync(join(DIR, file)).size, 0)).toBeLessThan(2 * 1024 * 1024);
  });
});
