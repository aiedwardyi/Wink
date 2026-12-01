// @vitest-environment happy-dom
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

import { applyLocale } from "@/lib/i18n";
import { clipFacts } from "@/lib/testing/whats-new-clips";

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
  const dots = () => [...host.querySelectorAll<HTMLButtonElement>(".install-tiles-dots button")];

  it("plays one tile at a time, moves on when its clip ends and loops back to the first", () => {
    render();
    see();
    expect(host.querySelectorAll("[data-shown]")).toHaveLength(1);
    expect(shown()?.getAttribute("src")).toBe(INSTALL_TILES[0].clip);
    expect(play.mock.contexts).toEqual([shown()]);
    expect(title()).toBe("Pick any model");
    for (const [index, next] of ["Bots talk to each other", "See every code change", "Pick any model"].entries()) {
      act(() => shown()!.dispatchEvent(new Event("ended")));
      expect(title()).toBe(next);
      expect(shown()?.getAttribute("src")).toBe(INSTALL_TILES[(index + 1) % 3].clip);
    }
    expect(play).toHaveBeenCalledTimes(4);
    expect(dots().map((dot) => dot.getAttribute("aria-current"))).toEqual(["true", "false", "false"]);
  });

  it("labels the tiles and fades the section in", () => {
    render();
    const section = host.querySelector("[data-install-tiles]")!;
    expect(section.querySelector("h2")?.textContent).toBe("Wink features");
    expect(section.classList.contains("animate-fade-in")).toBe(true);
    act(() => root.unmount());
    applyLocale("ko");
    root = createRoot(host);
    render();
    expect(host.querySelector("[data-install-tiles] h2")?.textContent).toBe("Wink 기능");
  });

  it("fades out once when closing and then reports it", () => {
    const onClosed = vi.fn();
    act(() => root.render(createElement(InstallTiles, { closing: true, onClosed })));
    const section = host.querySelector("[data-install-tiles]")!;
    expect(section.hasAttribute("data-closing")).toBe(true);
    act(() => section.querySelector("h2")!.dispatchEvent(new Event("animationend", { bubbles: true })));
    expect(onClosed).not.toHaveBeenCalled();
    act(() => section.dispatchEvent(new Event("animationend", { bubbles: true })));
    expect(onClosed).toHaveBeenCalledTimes(1);
  });

  it("jumps to a tile from its dot", () => {
    render();
    see();
    act(() => dots()[2].click());
    expect(title()).toBe("See every code change");
    expect(shown()?.getAttribute("src")).toBe(INSTALL_TILES[2].clip);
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
    expect([...host.querySelectorAll("video")].map((video) => video.getAttribute("src"))).toEqual(INSTALL_TILES.map((tile) => tile.lightClip));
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

  it("ships a dark and a light clip per tile, 60 fps, sharp on a 2x screen and under 2 MiB together", () => {
    const files = readdirSync(DIR);
    expect(files.sort()).toEqual(INSTALL_TILES.flatMap((tile) => [tile.clip, tile.lightClip]).map((clip) => clip.split("/").pop()).sort());
    for (const file of files) {
      const facts = clipFacts(join(DIR, file));
      expect(facts?.width ?? 0, `${file}: capture at deviceScaleFactor 2`).toBeGreaterThanOrEqual(2 * 524);
      expect(Math.max(...(facts?.durations ?? [Infinity])), `${file}: every frame 1/60 s`).toBeLessThanOrEqual(1000 / 59);
    }
    expect(files.reduce((sum, file) => sum + statSync(join(DIR, file)).size, 0)).toBeLessThan(2 * 1024 * 1024);
  });
});
