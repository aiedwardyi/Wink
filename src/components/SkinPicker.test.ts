import "./ProfileFields.test-dom.ts";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, persistPreference } from "@/lib/i18n";
import { en, ko } from "@/lib/i18n-catalog";
import * as usageStats from "@/lib/usage-stats";
import { LIGHT_SKIN_IDS, OFFERED_SKINS, SKINS, applySkin, nextSkin, readSkin, readTriedSkins, type SkinId } from "@/lib/skins";
import { PRESENCE_EXIT_MS } from "@/lib/use-presence";
import type { SceneModule } from "@/scenes/scene-host";
import { sceneOf } from "./ChatScene";
import { spyReveal } from "./Fold.test-land";

type Running = { skin: string; events: string[]; frames: number; stopped: boolean };
const { running, broken, chunks, fakeScene } = vi.hoisted(() => {
  const running: Running[] = [];
  const broken = { on: false };
  const chunks: { load?: (scene: string) => Promise<SceneModule> } = {};
  const fakeScene: SceneModule = {
    pauseOnBlur: false,
    create: (api) => {
      const run: Running = { skin: api.skin(), events: [], frames: 0, stopped: false };
      running.push(run);
      return {
        frame: () => ((run.frames += 1), true),
        event: (event) => {
          if (broken.on) throw new Error("no canvas");
          run.events.push(event.name);
          if (event.name === "loop") api.wake();
        },
        dispose: () => void (run.stopped = true),
      };
    },
  };
  return { running, broken, chunks, fakeScene };
});
vi.mock("./ChatScene", async (original) => ({ ...(await original<typeof import("./ChatScene")>()), loadScene: async (scene: string) => chunks.load?.(scene) ?? fakeScene }));

const { SkinPicker } = await import("./SkinPicker");

let root: Root;
const featured = ["Glass Waves", "Samurai Ink", "Warp", "Snow Night", "Astra Dark", "Astra", "Precision Arcade", "GitHub Dimmed", "Terminal", "Precision Arcade Light", "Atelier", "Ledger"];
const lightStart = featured.indexOf("Precision Arcade Light");
const koName: Record<string, string> = { "Glass Waves": "글라스 웨이브", "Lagoon Night": "라군 나이트", "Snow Night": "스노우 나이트", "Neon Grid": "네온 그리드", "Samurai Ink": "사무라이 잉크", "Night Rain": "나이트 레인", Warp: "워프", Lagoon: "라군", Snow: "스노우", "Precision Arcade": "프리시전 아케이드", "Precision Arcade Light": "프리시전 아케이드 라이트" };
const scene = ["Lagoon Night", "Snow Night", "Neon Grid", "Samurai Ink", "Night Rain", "Warp", "Glass Waves", "Event Horizon", en["settings.skin.skyPalace"], "Lagoon", "Snow"];
const allAnimated = ["astra", "astra-dark", "event-horizon", "glass-waves", "lagoon", "lagoon-night", "neon-grid", "night-rain", "samurai-ink", "sky-palace", "snow", "snow-night", "warp"];
const movingOrder = ["glass-waves", "samurai-ink", "warp", "snow-night", "astra-dark", "astra"];
const animated = [...movingOrder].sort();
/** Move by the light behind the chat, not by a scene: under Animated too. */
const twins: SkinId[] = ["precision-arcade", "precision-arcade-light"];
const taggedOld = () => tagged().filter((name) => !scene.includes(name!));
const sections = () => [...document.querySelectorAll(".grid")].map((grid) => ({
  title: grid.parentElement!.previousElementSibling!.textContent,
  // SAFETY: every tile stamps data-skin-tile from its SkinId.
  skins: [...grid.querySelectorAll<HTMLElement>("[data-skin-tile]")].map((tile) => tile.dataset.skinTile as SkinId),
}));
const kept = ["Wink Black", "Pewter", "Precision Dimmed"];
// Every theme once, as the keyboard meets them.
const tiles = () => [...document.querySelectorAll<HTMLButtonElement>('button[aria-pressed]:not([tabindex="-1"])')];
const reveal = (skins: SkinId[] | null) => act(async () => root.render(createElement(I18nProvider, null, createElement(SkinPicker, { reveal: skins }))));
const names = () => tiles().map((button) => button.querySelector(".font-medium")?.textContent);
const tagged = () => tiles().filter((button) => button.querySelector("[data-skin-new]")).map((button) => button.querySelector(".font-medium")?.textContent);
// the extra themes fold away on the shared motion before they unmount
const folded = () => act(async () => { await new Promise((done) => setTimeout(done, PRESENCE_EXIT_MS + 40)); });

async function mount(skin: SkinId = "precision", locale: "en" | "ko" = "en") {
  vi.stubGlobal("localStorage", window.localStorage);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  localStorage.removeItem("omb-skins-tried");
  persistPreference(locale);
  applySkin(skin);
  await render();
}

async function render() {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(SkinPicker))));
}

afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  applySkin("precision");
  persistPreference("en");
  running.length = 0;
  broken.on = false;
  chunks.load = undefined;
  document.documentElement.removeAttribute("data-orbit-idle");
  vi.unstubAllGlobals();
});

describe("featured themes", () => {
  it.each(["dim-sand", "wink-violet", "wink", "wink-cyber"] as const)("keeps a saved %s without offering it again", async (id) => {
    await mount(id);
    await act(async () => document.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    expect(readSkin()).toBe(id);
    expect(readTriedSkins()).toContain(id);
    expect(document.documentElement.dataset.skin).toBe(id);
    expect(tiles().some((tile) => tile.dataset.skinTile === id)).toBe(false);
    expect(tiles().some((tile) => tile.dataset.skinTile === nextSkin(id))).toBe(true);
    for (const skin of SKINS) expect(nextSkin(skin.id)).not.toBe(id);
  });

  it("features Astra Dark with a live wave", async () => {
    await mount("precision-arcade");
    expect(sections().find((section) => section.title === "Animated")?.skins[4]).toBe("astra-dark");
    const tile = tiles().find((button) => button.dataset.skinTile === "astra-dark")!;
    expect(tile.querySelector('[data-mini-scene="astra"]')).not.toBeNull();
    await act(async () => tile.click());
    expect(readSkin()).toBe("astra-dark");
    expect(tile.getAttribute("aria-pressed")).toBe("true");
  });

  it.each([["tokyo-night", 8], ["terminal-dracula", 8], ["terminal-ice", 8], ["terminal-gray", 8], ["snow", 5]] as const)("keeps %s under More and pins it when saved", async (skin, slot) => {
    await mount("precision-arcade");
    expect(tiles().some((tile) => tile.dataset.skinTile === skin)).toBe(false);
    const more = document.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    await act(async () => more.click());
    const tile = tiles().find((button) => button.dataset.skinTile === skin)!;
    expect(tile).toBeDefined();
    await act(async () => tile.click());
    expect(readSkin()).toBe(skin);
    await act(async () => root.unmount());
    await render();
    expect(tiles()[slot]?.dataset.skinTile).toBe(skin);
    expect(tiles()[slot]?.getAttribute("aria-pressed")).toBe("true");
  });

  it("switches between Astra and Messenger as separate Light themes", async () => {
    await mount("precision-arcade");
    await act(async () => document.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    expect(sections().find((section) => section.title === "Animated")?.skins).toContain("astra");
    for (const id of ["astra", "messenger", "astra"]) {
      const tile = tiles().find((button) => button.dataset.skinTile === id)!;
      expect(!!tile.querySelector("[data-mini-scene]")).toBe(id === "astra");
      await act(async () => tile.click());
      expect(tile.getAttribute("aria-pressed")).toBe("true");
      expect(document.documentElement.dataset.skin).toBe(id);
      expect(localStorage.getItem("omb-skin")).toBe(id);
    }
  });

  it.each(["en", "ko"] as const)("starts folded with the featured themes in %s and reveals every offered theme", async (locale) => {
    await mount("precision-arcade", locale);
    const shown = locale === "en" ? featured : featured.map((name) => koName[name] ?? name);
    expect(names()).toEqual(shown);
    const more = document.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    expect(more).not.toBeNull();
    expect(more.textContent).toContain(locale === "en" ? "More themes" : "더 많은 테마");
    expect(more.textContent).toContain(String(OFFERED_SKINS.length - featured.length));
    expect(more.getAttribute("aria-expanded")).toBe("false");
    await act(async () => more.click());
    expect(more.getAttribute("aria-expanded")).toBe("true");
    expect(names()).toHaveLength(OFFERED_SKINS.length);
    expect(new Set(names()).size).toBe(OFFERED_SKINS.length);
    expect(names()).not.toContain("Dim Sand");
    expect(names()).not.toContain("Wink Violet");
    for (const name of kept) expect(names()).toContain(name);
    await act(async () => more.click());
    expect(more.getAttribute("aria-expanded")).toBe("false");
    await folded();
    expect(names()).toEqual(shown);
  });

  it("counts the More themes screen on expand, not on collapse", async () => {
    const track = vi.spyOn(usageStats, "trackScreen").mockImplementation(() => {});
    try {
      await mount("precision-arcade");
      const more = document.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
      await act(async () => more.click());
      expect(track.mock.calls).toEqual([["settings-more-themes"]]);
      await act(async () => more.click());
      expect(track).toHaveBeenCalledTimes(1);
    } finally {
      track.mockRestore();
    }
  });

  it("opens with every new theme ahead of every older one in each section", async () => {
    await mount("precision-arcade");
    const sections = [...document.querySelectorAll(".grid")].map((grid) => [...grid.querySelectorAll("button[aria-pressed]")].map((button) => !!button.querySelector("[data-skin-new]")));
    expect(sections).toHaveLength(3);
    for (const isNew of sections) expect(isNew).toEqual([...isNew].sort((a, b) => Number(b) - Number(a)));
    expect(names()[0]).toBe("Glass Waves");
  });

  it("keeps an extra active theme up front, follows external changes and resets the fold on remount", async () => {
    await mount("pewter-night");
    expect(names()).toContain("Pewter Night");
    expect(names()).toHaveLength(featured.length);
    expect(document.querySelector('[aria-pressed="true"]')?.textContent).toBe("Pewter Night");
    await act(async () => applySkin("blueprint-gray"));
    expect(names()).toContain("Blueprint Gray");
    expect(names()).not.toContain("Pewter Night");
    const more = document.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    expect(more.textContent).toContain(String(OFFERED_SKINS.length - featured.length));
    await act(async () => more.click());
    const servo = [...document.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")].find((button) => button.textContent === "Servo Gray")!;
    expect(servo).toBeTruthy();
    await act(async () => servo.click());
    expect(document.documentElement.dataset.skin).toBe("servo-gray");
    await act(async () => root.unmount());
    await mount("servo-gray");
    expect(names()).toContain("Servo Gray");
    expect(document.querySelector("button[aria-expanded]")?.getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps focus on a theme picked from the open fold and promotes it once folded", async () => {
    await mount("precision-arcade");
    const more = document.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    await act(async () => more.click());
    const servo = [...document.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")].find((button) => button.textContent === "Servo Gray")!;
    servo.focus();
    await act(async () => servo.click());
    expect(servo.isConnected).toBe(true);
    expect(document.activeElement).toBe(servo);
    expect(servo.getAttribute("aria-pressed")).toBe("true");
    await act(async () => more.click());
    await folded();
    expect(names()).toEqual([...featured.slice(0, lightStart - 1), "Servo Gray", ...featured.slice(lightStart)]);
  });

  it("keeps Precision Dimmed under More themes and gives an active extra theme the current-theme slot", async () => {
    await mount("precision-arcade");
    expect(names()).not.toContain("Precision Dimmed");
    await act(async () => root.unmount());
    await mount("precision-dimmed");
    expect(names()).toEqual([...featured.slice(0, lightStart - 1), "Precision Dimmed", ...featured.slice(lightStart)]);
    await act(async () => root.unmount());
    await mount("kanagawa");
    expect(names()).toEqual([...featured.slice(0, lightStart - 1), "Kanagawa", ...featured.slice(lightStart)]);
    await act(async () => applySkin("precision"));
    expect(names()).not.toContain("Kanagawa");
    expect(names()).not.toContain("Wink");
  });

  it("shows the chosen theme only once as More folds away", async () => {
    await mount("precision-arcade");
    const more = document.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    await act(async () => more.click());
    await act(async () => tiles().find((tile) => tile.dataset.skinTile === "lagoon")!.click());
    await act(async () => more.click());
    expect(document.querySelector("[data-fold=closing]")).not.toBeNull();
    expect(new Set(names()).size).toBe(OFFERED_SKINS.length);
    expect(tiles().filter((tile) => tile.getAttribute("aria-pressed") === "true")).toHaveLength(1);
  });

  it.each(["wink-black", "pewter"] as const)("applies %s and shows it up front while on", async (id) => {
    await mount(id);
    expect(document.documentElement.dataset.skin).toBe(id);
    const name = SKINS.find((skin) => skin.id === id)!.name;
    expect(names()).toEqual([...featured.slice(0, lightStart - 1), name, ...featured.slice(lightStart)]);
    expect(document.querySelector('[aria-pressed="true"]')?.querySelector(".font-medium")?.textContent).toBe(name);
  });

  it("cycles all themes in dark then light order including Servo Gray", () => {
    const order = [...OFFERED_SKINS.filter((skin) => !LIGHT_SKIN_IDS.has(skin.id)), ...OFFERED_SKINS.filter((skin) => LIGHT_SKIN_IDS.has(skin.id))];
    expect(order.map((skin) => skin.id)).toContain("servo-gray");
    for (let i = 0; i < order.length; i++) expect(nextSkin(order[i].id)).toBe(order[(i + 1) % order.length].id);
  });
});

describe("Sections", () => {
  it("flags exactly the skins with a motion layer as animated", () => {
    for (const skin of SKINS) expect([skin.id, !!skin.animated]).toEqual([skin.id, !!sceneOf(skin.id)]);
  });

  it.each([
    ["en", ["Animated", "Dark", "Light"]],
    ["ko", ["움직이는 테마", "다크", "라이트"]],
  ] as const)("groups the moving themes under Animated ahead of the still Dark and Light in %s", async (locale, titles) => {
    await mount("precision-arcade", locale);
    expect(sections().map((section) => section.title)).toEqual(titles);
    const [moving, dark, light] = sections().map((section) => section.skins);
    expect(moving).toEqual([...movingOrder, ...twins]);
    for (const id of [...dark, ...light]) expect(sceneOf(id)).toBeUndefined();
    expect(light.every((id) => LIGHT_SKIN_IDS.has(id))).toBe(true);
    expect(dark.some((id) => LIGHT_SKIN_IDS.has(id))).toBe(false);
    await act(async () => document.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    expect(sections().slice(3).map((section) => section.title)).toEqual(titles);
    expect([...sections()[0].skins, ...sections()[3].skins].sort()).toEqual([...allAnimated, ...twins].sort());
  });

  it.each(twins)("lists %s under Animated too, chosen in both places and counted once", async (id) => {
    await mount(id);
    const both = () => [...document.querySelectorAll<HTMLButtonElement>(`[data-skin-tile="${id}"]`)];
    const chosen = () => both().map((tile) => tile.getAttribute("aria-pressed"));
    expect(sections().filter((section) => section.skins.includes(id)).map((section) => section.title)).toEqual(["Animated", LIGHT_SKIN_IDS.has(id) ? "Light" : "Dark"]);
    expect(chosen()).toEqual(["true", "true"]);
    expect(both().map((tile) => tile.querySelectorAll(".lucide-check").length)).toEqual([1, 1]);
    expect(both().map((tile) => tile.tabIndex)).toEqual([-1, 0]);
    expect(document.querySelector("button[aria-expanded]")!.textContent).toBe(`More themes (${OFFERED_SKINS.length - featured.length})`);
    await act(async () => applySkin("terminal"));
    expect(chosen()).toEqual(["false", "false"]);
    await act(async () => both()[0]!.click());
    expect(readSkin()).toBe(id);
    expect(chosen()).toEqual(["true", "true"]);
  });
});

describe("Reveal", () => {
  it("scrolls to the first of the asked themes in the grid, once per request", async () => {
    await mount();
    const scrolled = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {});
    await reveal(["night-rain", "warp", "samurai-ink"]);
    expect(scrolled).toHaveBeenCalledTimes(1);
    expect(scrolled.mock.contexts[0]).toBe(tiles().find((tile) => tile.dataset.skinTile === "samurai-ink"));
    await reveal(null);
    expect(scrolled).toHaveBeenCalledTimes(1);
    scrolled.mockRestore();
  });
});

describe("More themes", () => {
  const more = () => document.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
  const landed = () => act(async () => {
    const end = new Event("animationend", { bubbles: true });
    Object.defineProperty(end, "animationName", { value: "fold-open" });
    document.querySelector("[data-fold]")!.dispatchEvent(end);
  });

  afterEach(() => vi.restoreAllMocks());

  it("waits for More to open and scrolls to Event Horizon once, including a request during opening", async () => {
    await mount("precision-arcade");
    const scrolled = spyReveal();
    await reveal(["event-horizon"]);
    expect(more().getAttribute("aria-expanded")).toBe("true");
    expect(sections()[0].skins).toEqual([...movingOrder, ...twins]);
    const tile = document.querySelector('[data-fold] [data-skin-tile="event-horizon"]');
    expect(tile?.getAttribute("aria-pressed")).toBe("false");
    expect(tile).not.toBe(tiles()[featured.length]);
    const request: SkinId[] = ["event-horizon"];
    await reveal(request);
    expect(scrolled).not.toHaveBeenCalled();
    await landed();
    expect(scrolled).toHaveBeenCalledTimes(1);
    expect(scrolled.mock.contexts[0]).toBe(tile);
    expect(scrolled).toHaveBeenCalledWith({ block: "start", behavior: "smooth" });
    await reveal(request);
    expect(scrolled).toHaveBeenCalledTimes(1);
    await reveal(["event-horizon"]);
    expect(scrolled).toHaveBeenCalledTimes(2);
    expect(scrolled.mock.contexts[1]).toBe(tile);
    expect(readSkin()).toBe("precision-arcade");
    expect(readTriedSkins()).not.toContain("event-horizon");
  });

  it("uses the requested tile instead of the first row when More is already opening by hand", async () => {
    await mount();
    const scrolled = spyReveal();
    await act(async () => more().click());
    await reveal(["event-horizon"]);
    expect(scrolled).not.toHaveBeenCalled();
    await landed();
    expect(scrolled).toHaveBeenCalledTimes(1);
    expect(scrolled.mock.contexts[0]).toBe(document.querySelector('[data-skin-tile="event-horizon"]'));
  });

  it("respects manual collapse and a later manual open, then accepts a new request while closing", async () => {
    await mount();
    const scrolled = spyReveal();
    const request: SkinId[] = ["event-horizon"];
    await reveal(request);
    expect(more().getAttribute("aria-expanded")).toBe("true");
    await landed();
    await act(async () => more().click());
    await reveal(request);
    expect(more().getAttribute("aria-expanded")).toBe("false");
    await act(async () => more().click());
    await landed();
    expect(scrolled.mock.contexts[1]).toBe(tiles()[featured.length]);
    expect(scrolled).toHaveBeenLastCalledWith({ block: "nearest", behavior: "smooth" });
    await act(async () => more().click());
    await reveal(["event-horizon"]);
    expect(more().getAttribute("aria-expanded")).toBe("true");
    expect(scrolled).toHaveBeenCalledTimes(2);
    await landed();
    expect(scrolled).toHaveBeenCalledTimes(3);
    expect(scrolled.mock.contexts[2]).toBe(document.querySelector('[data-skin-tile="event-horizon"]'));
  });

  it("opens More and scrolls straight to Event Horizon under reduced motion", async () => {
    await mount("precision-arcade-light", "ko");
    const media = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query) => Object.defineProperty(media(query), "matches", { value: query.includes("reduce") }));
    const scrolled = spyReveal();
    await reveal(["event-horizon"]);
    expect(more().getAttribute("aria-expanded")).toBe("true");
    expect(scrolled).toHaveBeenCalledTimes(1);
    expect(scrolled.mock.contexts[0]).toBe(document.querySelector('[data-fold="open"] [data-skin-tile="event-horizon"]'));
    expect(scrolled).toHaveBeenCalledWith({ block: "start", behavior: "instant" });
    expect(readSkin()).toBe("precision-arcade-light");
  });

  it.each(["event-horizon", "glass-waves"] as const)("leaves More closed when %s is already up front", async (id) => {
    await mount("event-horizon");
    const scrolled = spyReveal();
    await reveal([id]);
    expect(more().getAttribute("aria-expanded")).toBe("false");
    expect(scrolled).toHaveBeenCalledTimes(1);
    expect(scrolled.mock.contexts[0]).toBe(tiles().find((tile) => tile.dataset.skinTile === id));
    expect(readSkin()).toBe("event-horizon");
  });

  it("brings its first new row into view once it has opened, never while closing", async () => {
    await mount();
    const scrolled = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {});
    await act(async () => more().click());
    expect(scrolled).not.toHaveBeenCalled();
    await landed();
    expect(scrolled).toHaveBeenCalledTimes(1);
    expect(scrolled.mock.contexts[0]).toBe(document.querySelector("[data-fold] [data-skin-tile]"));
    expect(scrolled.mock.contexts[0]).toBe(tiles()[featured.length]);
    expect(scrolled).toHaveBeenCalledWith({ block: "nearest", behavior: "smooth" });
    await act(async () => more().click());
    await folded();
    expect(scrolled).toHaveBeenCalledTimes(1);
    scrolled.mockRestore();
  });

  it("scrolls at once under reduced motion", async () => {
    await mount();
    const media = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query) => Object.defineProperty(media(query), "matches", { value: query.includes("reduce") }));
    const scrolled = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {});
    await act(async () => more().click());
    expect(scrolled).toHaveBeenCalledTimes(1);
    expect(scrolled).toHaveBeenCalledWith({ block: "nearest", behavior: "instant" });
    vi.restoreAllMocks();
  });
});

describe("New tag", () => {
  const expand = async () => {
    const more = document.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    if (more.getAttribute("aria-expanded") === "false") await act(async () => more.click());
  };
  it.each(["en", "ko"] as const)("marks the new themes until tried in %s", async (locale) => {
    await mount("precision-arcade", "en");
    expect(tagged()).toEqual(["Glass Waves", "Samurai Ink", "Warp", "Snow Night"]);
    await act(async () => root.unmount());
    await mount("precision-arcade", locale);
    expect(document.querySelector("[data-skin-new]")?.textContent).toBe(locale === "en" ? "New" : "신규");
    await act(async () => document.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    const still = ["Precision Dimmed", "Bronze", "Terminal Gray"];
    expect(tagged()).toHaveLength(scene.length + still.length);
    for (const name of still) expect(tagged()).toContain(name);
  });

  it("drops the tag for good after a picker click", async () => {
    await mount("precision-arcade");
    await act(async () => document.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    const bronze = tiles().find((button) => button.querySelector(".font-medium")?.textContent === "Bronze")!;
    await act(async () => bronze.click());
    await act(async () => applySkin("precision"));
    await expand();
    expect(taggedOld()).toContain("Precision Dimmed");
    expect(taggedOld()).not.toContain("Bronze");
    await act(async () => root.unmount());
    await render();
    await expand();
    expect(taggedOld()).toContain("Precision Dimmed");
    expect(taggedOld()).not.toContain("Bronze");
  });

  it("drops the tag after the theme hotkey applies it", async () => {
    await mount("precision-arcade");
    await act(async () => applySkin(nextSkin("precision-dimmed")));
    await act(async () => applySkin("precision"));
    await expand();
    expect(taggedOld()).toContain("Precision Dimmed");
    expect(taggedOld()).not.toContain("Bronze");
  });

  it("drops the tag for a theme started on", async () => {
    await mount("precision-dimmed");
    await act(async () => applySkin("precision"));
    await act(async () => document.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    expect(taggedOld()).toContain("Bronze");
    expect(taggedOld()).not.toContain("Precision Dimmed");
  });
});

describe("New tag placement", () => {
  it.each(["en", "ko"] as const)("keeps the tag on the name's line and lets a long name wrap inside its own box in %s", async (locale) => {
    await mount("precision-arcade", locale);
    const tags = [...document.querySelectorAll<HTMLElement>("[data-skin-new]")];
    expect(tags.length).toBeGreaterThan(0);
    for (const tag of tags) {
      const row = tag.parentElement!;
      expect(row.className.split(" ")).not.toContain("flex-wrap");
      expect(tag.className.split(" ")).toContain("shrink-0");
      expect(row.firstElementChild!.className.split(" ")).toEqual(expect.arrayContaining(["min-w-0", "flex-1", "break-words"]));
    }
  });
});

describe("Moving tiles", () => {
  let frames: FrameRequestCallback[] = [];
  const flush = (n = 1) => {
    for (let i = 0; i < n; i++) {
      const due = frames;
      frames = [];
      for (const run of due) run(performance.now());
    }
  };
  const open = async (reduce = false) => {
    frames = [];
    vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => frames.push(run));
    vi.stubGlobal("cancelAnimationFrame", () => (frames = []));
    const media = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query) => Object.defineProperty(media(query), "matches", { value: query.includes("reduce") && reduce }));
    await mount("precision-arcade");
  };
  // One frame, then the tasks behind it: without idle moments each tile takes one.
  const painted = async () => {
    flush();
    await act(async () => {
      for (let task = 0; task <= animated.length; task++) {
        if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(1);
        else await new Promise((done) => setTimeout(done, 0));
      }
    });
  };
  const tile = (skin: string) => document.querySelector(`button [data-skin="${skin}"]`)!.closest("button")!;
  const point = (skin: string, type: "pointerover" | "pointerout", pointerType: string) =>
    act(async () => void tile(skin).dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, relatedTarget: document.body }), { pointerType })));
  const live = () => running.filter((run) => !run.stopped);
  afterEach(() => {
    for (const name of ["requestIdleCallback", "onscrollend"]) Reflect.deleteProperty(window, name);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("starts the tiles only after the picker has painted", async () => {
    await open();
    expect(running).toHaveLength(0);
    await painted();
    expect(running).toHaveLength(animated.length);
  });

  it("starts a tile once its own scene chunk has arrived, whatever the others do", async () => {
    const arrive = new Map<string, () => void>();
    chunks.load = (scene) => new Promise((done) => arrive.set(scene, () => done(fakeScene)));
    await open();
    await painted();
    const scenes = [...arrive.keys()];
    expect(scenes).toHaveLength(new Set(animated.map((skin) => sceneOf(skin as SkinId))).size);
    for (const [i, scene] of scenes.entries()) {
      arrive.get(scene)!();
      await painted();
      const here = scenes.slice(0, i + 1);
      expect(running.map((run) => run.skin).sort()).toEqual(animated.filter((skin) => here.includes(sceneOf(skin as SkinId)!)));
      for (const run of running) expect(run.events).toEqual(["loop"]);
    }
  });

  it("starts the other tiles when one scene chunk fails to load", async () => {
    chunks.load = async (scene) => {
      if (scene === "snow") throw new Error("stale chunk");
      return fakeScene;
    };
    await open();
    await painted();
    const lost = animated.filter((skin) => sceneOf(skin as SkinId) === "snow").length;
    expect(running).toHaveLength(animated.length - lost);
    expect(document.querySelectorAll("[data-mini-scene][data-live]")).toHaveLength(animated.length - lost);
  });

  it("starts nothing when the picker closes before its first paint", async () => {
    await open();
    await act(async () => root.unmount());
    await painted();
    expect(running).toHaveLength(0);
  });

  const observed = () => {
    const notify = new Map<Element, (visible: boolean) => void>();
    vi.stubGlobal("IntersectionObserver", class {
      constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
      observe(target: Element) {
        notify.set(target, (isIntersecting) => this.callback([{ isIntersecting }]));
      }
      disconnect() {}
    });
    return notify;
  };

  it("keeps the names and space for offscreen themes without building every miniature on open", async () => {
    const notify = observed();
    await open();
    const last = document.querySelector<HTMLButtonElement>('[data-skin-tile="ledger"]')!;
    expect(last.textContent).toContain("Ledger");
    expect(last.querySelector("[data-mini-thread]")).toBeNull();
    const place = [...notify.keys()].find((node) => last.contains(node))!;
    await act(async () => notify.get(place)!(true));
    expect(last.querySelector("[data-mini-thread]")).not.toBeNull();
    expect(document.querySelector('[data-skin-tile="ledger"]')).toBe(last);
  });

  it("builds a tile once and rests it out of sight without ending it", async () => {
    const notify = observed();
    await open();
    await painted();
    const run = running.find((run) => run.skin === "glass-waves")!;
    const layer = tile("glass-waves").querySelector("[data-mini-scene]")!;
    for (const visible of [true, false, true]) {
      await act(async () => notify.get(layer)!(visible));
      const before = run.frames;
      flush(3);
      expect(run.frames > before).toBe(visible);
      expect(layer.hasAttribute("data-live")).toBe(true);
    }
    expect(running).toHaveLength(animated.length);
    expect(live()).toHaveLength(animated.length);
  });

  const idling = (comes = (_limit?: number) => true) => {
    let idle: (() => void)[] = [];
    Object.assign(window, { requestIdleCallback: (run: () => void, options?: IdleRequestOptions) => comes(options?.timeout) && idle.push(run), onscrollend: null });
    // The frame an idle moment follows, then the moment.
    return Object.assign(() => act(async () => {
      flush();
      const due = idle;
      idle = [];
      for (const run of due) run();
    }), { waiting: () => idle.length });
  };

  it("builds one tile in an idle moment and plays it at once", async () => {
    const idle = idling();
    await open();
    await painted();
    for (let built = 0; built < animated.length; built++) {
      expect(running).toHaveLength(built);
      for (const run of running) expect(run.events).toEqual(["loop"]);
      await idle();
    }
    expect(running).toHaveLength(animated.length);
  });

  it("builds nothing while the page scrolls, and goes on once it rests", async () => {
    const idle = idling();
    await open();
    await painted();
    await idle();
    window.dispatchEvent(new Event("scroll"));
    for (let i = 0; i < 5; i++) await idle();
    expect(running).toHaveLength(1);
    expect(running[0]!.events).toContain("loop");
    await act(async () => void window.dispatchEvent(new Event("scrollend")));
    for (let i = 0; i < animated.length; i++) await idle();
    expect(running).toHaveLength(animated.length);
  });

  it("builds on while the page never comes to rest, what is in sight first", async () => {
    const idle = idling((limit) => limit !== undefined);
    await open();
    vi.spyOn(tile("snow-night").querySelector("[data-mini-scene]")!, "getBoundingClientRect").mockReturnValue(new window.DOMRect(0, 10, 100, 100) as never);
    await painted();
    expect(running.map((run) => run.skin)).toEqual(["snow-night"]);
    for (let i = 1; i < animated.length; i++) await idle();
    expect(running).toHaveLength(animated.length);
  });

  it.each(["scrolls", "rests"])("leaves nothing behind when the picker closes while the page %s", async (page) => {
    const held = new Set<unknown>();
    const listen = window.addEventListener.bind(window);
    vi.spyOn(window, "addEventListener").mockImplementation((...[type, run, options]: Parameters<typeof listen>) => {
      listen(type, run, options);
      if (!String(type).startsWith("scroll") || typeof options !== "object") return;
      held.add(run);
      options.signal?.addEventListener("abort", () => held.delete(run));
    });
    const idle = idling();
    await open();
    await painted();
    await idle();
    if (page === "scrolls") window.dispatchEvent(new Event("scroll"));
    await idle();
    expect(held.size).toBeGreaterThan(0);
    await act(async () => root.unmount());
    expect(held.size).toBe(0);
    await idle();
    expect(frames).toHaveLength(0);
    expect(idle.waiting()).toBe(0);
  });

  const inSight = () => vi.spyOn(window.HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new window.DOMRect(0, 10, 100, 100) as never);

  it("builds and plays what is in sight in one task when Themes opens, with no idle moment", async () => {
    const idle = idling(() => false);
    inSight();
    await open();
    await painted();
    expect(running).toHaveLength(animated.length);
    for (const run of running) expect(run.events).toContain("loop");
    expect(idle.waiting()).toBe(0);
  });

  it("builds nothing on opening while a scroll that began during the download goes on", async () => {
    let arrive = () => {};
    const landed = new Promise<void>((done) => (arrive = done));
    chunks.load = () => landed.then(() => fakeScene);
    const idle = idling();
    inSight();
    await open();
    await painted();
    window.dispatchEvent(new Event("scroll"));
    arrive();
    for (let i = 0; i < 5; i++) await idle();
    expect(running).toHaveLength(0);
    await act(async () => void window.dispatchEvent(new Event("scrollend")));
    for (let i = 0; i < animated.length; i++) await idle();
    expect(running).toHaveLength(animated.length);
  });

  it("builds More themes one by one, also in sight, so the page above keeps moving", async () => {
    const idle = idling();
    inSight();
    await open();
    await painted();
    const before = running.length;
    await act(async () => document.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    await painted();
    expect(running).toHaveLength(before);
    await idle();
    expect(running).toHaveLength(before + 1);
  });

  it("gives the page a task between two tiles where the browser has no idle moments", async () => {
    await open();
    flush();
    const built: number[] = [];
    await act(async () => {
      for (let task = 0; task <= animated.length; task++) {
        await new Promise((done) => setTimeout(done, 0));
        built.push(running.length);
      }
    });
    expect(built).toEqual([0, ...animated.map((_, i) => i + 1)]);
  });

  it("prepares nothing on a canvas of its own where the browser has no idle moments", async () => {
    chunks.load = async () => ({ ...fakeScene, shaders: ["", ""] });
    const getContext = vi.spyOn(window.HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    await open();
    await painted();
    expect(getContext).not.toHaveBeenCalledWith("webgl", expect.anything());
    expect(running).toHaveLength(animated.length);
  });

  it("compiles nothing again when Themes opens a second time", async () => {
    idling();
    inSight();
    const compileShader = vi.fn();
    const shaders = ["vertex", "fragment"];
    chunks.load = async () => ({ ...fakeScene, shaders });
    const gl = { compileShader, createProgram() {}, createShader() {}, shaderSource() {}, attachShader() {}, linkProgram() {}, isContextLost: () => true, getExtension: () => ({ loseContext() {} }) };
    vi.spyOn(window.HTMLCanvasElement.prototype, "getContext").mockReturnValue(gl as never);
    await open();
    await painted();
    const first = compileShader.mock.calls.length;
    expect(first).toBeGreaterThan(0);
    await act(async () => root.unmount());
    await render();
    await painted();
    expect(live()).toHaveLength(animated.length);
    expect(compileShader).toHaveBeenCalledTimes(first);
  });

  it("prepares no program for a scene without shaders", async () => {
    idling();
    inSight();
    const createProgram = vi.fn();
    chunks.load = async (scene) => scene.startsWith("snow") ? fakeScene : { ...fakeScene, shaders: [] };
    const gl = { createProgram, linkProgram() {}, isContextLost: () => true, getExtension: () => ({ loseContext() {} }) };
    vi.spyOn(window.HTMLCanvasElement.prototype, "getContext").mockReturnValue(gl as never);
    await open();
    await painted();
    expect(createProgram).toHaveBeenCalledTimes(new Set(movingOrder.map((skin) => sceneOf(skin as SkinId))).size - 1);
  });

  it("ends the graphics context it prepares shaders in", async () => {
    idling();
    inSight();
    const loseContext = vi.fn();
    chunks.load = async () => ({ ...fakeScene, shaders: ["", ""] });
    vi.spyOn(window.HTMLCanvasElement.prototype, "getContext").mockReturnValue({ getExtension: (name: string) => name === "WEBGL_lose_context" ? { loseContext } : null } as never);
    await open();
    await painted();
    expect(loseContext).toHaveBeenCalledOnce();
    expect(running).toHaveLength(animated.length);
  });

  it("falls back to the still when selecting Glass Waves evicts its preview context", async () => {
    await open();
    await painted();
    const button = tile("glass-waves");
    const layer = button.querySelector("[data-mini-scene]")!;
    const canvas = document.createElement("canvas");
    layer.append(canvas);
    await act(async () => button.click());
    expect(layer.hasAttribute("data-live")).toBe(true);
    canvas.dispatchEvent(new Event("webglcontextlost"));
    expect(layer.hasAttribute("data-live")).toBe(false);
    expect(live().map((run) => run.skin)).toEqual(movingOrder.slice(1));
    expect(button.getAttribute("aria-pressed")).toBe("true");
  });

  it("builds a preview that lost its context again once it comes back into sight, not while it stays there", async () => {
    const notify = observed();
    await open();
    await painted();
    const layer = tile("glass-waves").querySelector("[data-mini-scene]")!;
    layer.dispatchEvent(new Event("webglcontextlost"));
    for (const [visible, live] of [[true, false], [false, false], [true, true]] as const) {
      await act(async () => notify.get(layer)!(visible));
      await painted();
      expect(layer.hasAttribute("data-live")).toBe(live);
    }
    expect(running).toHaveLength(animated.length + 1);
  });

  it("leaves the still tile when a scene cannot start", async () => {
    broken.on = true;
    await open();
    await painted();
    expect(running).toHaveLength(animated.length);
    expect(running.every((run) => run.stopped)).toBe(true);
    expect(document.querySelectorAll("[data-mini-scene][data-live]")).toHaveLength(0);
  });

  it("plays every animated tile when Themes opens, each in its own skin, and stops them when it closes", async () => {
    await open();
    await painted();
    expect(running.map((run) => run.skin).sort()).toEqual(animated);
    expect(document.querySelectorAll("[data-mini-scene]")).toHaveLength(animated.length);
    for (const run of running) expect(run.events).toEqual(["loop"]);
    flush(5);
    for (const run of running) expect(run.frames).toBe(5);
    await act(async () => root.unmount());
    expect(running.every((run) => run.stopped)).toBe(true);
    flush(5);
    for (const run of running) expect(run.frames).toBe(5);
  });

  it.each(["hidden", "blur"])("rests every tile while the window is idle (%s)", async (idle) => {
    await open();
    await painted();
    expect(running).toHaveLength(animated.length);
    flush(2);
    document.documentElement.setAttribute("data-orbit-idle", idle);
    await Promise.resolve();
    flush(5);
    for (const run of running) expect(run.frames).toBe(2);
    document.documentElement.removeAttribute("data-orbit-idle");
    await Promise.resolve();
    flush(1);
    for (const run of running) expect(run.frames).toBe(3);
  });

  it("keeps every tile looping while Themes stays open", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await open();
    await painted();
    await act(async () => void vi.advanceTimersByTime(60_000));
    flush(5);
    expect(live()).toHaveLength(animated.length);
    for (const run of live()) expect(run.frames).toBe(5);
    expect(document.querySelectorAll("[data-mini-scene]")).toHaveLength(animated.length);
  });

  it.each(["mouse", "touch"])("leaves every tile looping, none restarted, while a %s pointer comes and goes", async (pointerType) => {
    await open();
    await painted();
    flush(2);
    for (const skin of ["warp", "precision-arcade", "warp"]) {
      await point(skin, "pointerover", pointerType);
      await painted();
      await point(skin, "pointerout", pointerType);
      await painted();
    }
    flush(3);
    expect(running).toHaveLength(animated.length);
    for (const run of running) expect([run.stopped, run.frames]).toEqual([false, 11]);
  });

  it("leaves the still tiles alone under reduced motion", async () => {
    await open(true);
    await painted();
    expect(running).toHaveLength(0);
    flush(3);
    expect(frames).toHaveLength(0);
  });

  it("keeps the Animated section with still tiles under reduced motion", async () => {
    await open(true);
    await painted();
    expect(sections()[0]).toEqual({ title: "Animated", skins: [...movingOrder, ...twins] });
    expect(running).toHaveLength(0);
  });

  it.each([false, true])("moves each Arcade by its own light under Animated only, for as long as Themes stays open (reduced motion: %s)", async (reduce) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const animate = vi.spyOn(Element.prototype, "animate");
    await open(reduce);
    const art = [...document.querySelectorAll<HTMLElement>("[data-prompt-banner]")];
    expect(art.map((each) => each.closest<HTMLElement>("[data-skin-tile]")?.dataset.skinTile)).toEqual(twins);
    expect(art.map((each) => each.closest<HTMLElement>("[data-skin-tile]")?.tabIndex)).toEqual([-1, -1]);
    expect(art.map((each) => each.hasAttribute("data-prompt-banner-light"))).toEqual([false, true]);
    for (let second = 0; second < 60; second++) {
      flush();
      await act(async () => void vi.advanceTimersByTime(1000));
    }
    const lights = art.map((each) => animate.mock.contexts.filter((strip) => strip === each.querySelector("[data-prompt-light] > svg")).length);
    expect(lights.map((count) => count > 20)).toEqual([!reduce, !reduce]);
  });

  it("draws an Arcade's light once its tile is on screen, so the picker opens without it", async () => {
    const notify = observed();
    await open();
    const drawn = () => [...document.querySelectorAll("[data-prompt-banner]")].map((each) => each.closest<HTMLElement>("[data-skin-tile]")?.dataset.skinTile);
    expect(drawn()).toEqual([]);
    for (const skin of twins) await act(async () => notify.get(document.querySelector(`[data-skin-tile="${skin}"][tabindex="-1"] [data-mini-thread]`)!)?.(true));
    expect(drawn()).toEqual(twins);
  });

  it("starts every animated tile on its scene's first frame at every phone width", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
    const fix = "rerun scripts/measure-tile-stills.mjs, with --capture first if a scene's first frame changed";
    // SAFETY: scripts/measure-tile-stills.mjs writes this shape.
    const { stills, widths } = JSON.parse(readFileSync(join(root, "scripts/tile-stills.json"), "utf8")) as { stills: Record<string, string>; widths: Record<string, Record<string, number>> };
    expect(Object.keys(widths), fix).toEqual(["360", "375", "390", "393", "412", "430", "900x1000"]);
    const over: string[] = [];
    for (const skin of allAnimated) {
      const file = skin.startsWith("astra") ? join(root, "src/assets", `${skin}-tall.webp`) : ["jpg", "png"].map((ext) => join(root, "src/scenes/tiles", `${skin}-tall.${ext}`)).find((path) => existsSync(path));
      expect(file, `${skin} has no still: ${fix}`).toBeDefined();
      expect(createHash("sha256").update(readFileSync(file!)).digest("hex").slice(0, 16), `${skin}'s still changed: ${fix}`).toBe(stills[skin]);
      for (const [width, jump] of Object.entries(widths)) if (!(jump[skin]! <= 0.1)) over.push(`${skin} at ${width}: ${jump[skin]}`);
    }
    expect(over, `tiles that jump from their still: ${fix}`).toEqual([]);
  });
});

describe("Scene themes", () => {
  it.each([["en", en], ["ko", ko]] as const)("offers sky-palace as a new light animation under More themes in %s", async (locale, catalog) => {
    await mount("precision-arcade", locale);
    const id = "sky-palace";
    expect(document.querySelector('[data-skin-tile="sky-palace"]')).toBeNull();
    await act(async () => document.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    const tile = tiles().find((button) => button.dataset.skinTile === id);
    expect(tile?.querySelector("[data-mini-scene]")?.getAttribute("data-mini-scene")).toBe(id);
    expect(tagged()).toContain(catalog["settings.skin.skyPalace"]);
    expect(LIGHT_SKIN_IDS.has(id)).toBe(true);
    await act(async () => tile!.click());
    expect(readSkin()).toBe(id);
    expect(tile!.querySelector("[data-skin-new]")).toBeNull();
  });

  it.each([
    ["en", ["Lagoon Night", "Snow Night"], ["Lagoon", "Snow"]],
    ["ko", ["라군 나이트", "스노우 나이트"], ["라군", "스노우"]],
  ] as const)("keeps Snow Night up front and offers all four day and night tiles with the New tag in %s", async (locale, night, day) => {
    await mount("precision-arcade", locale);
    expect(names()).toContain(night[1]);
    expect(names()).not.toContain(day[1]);
    await act(async () => document.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    const shown = names();
    for (const name of [...night, ...day]) {
      expect(shown).toContain(name);
      expect(tagged()).toContain(name);
    }
    const snowNight = tiles().find((button) => button.querySelector(".font-medium")?.textContent === night[1])!;
    await act(async () => snowNight.click());
    expect(document.documentElement.dataset.skin).toBe("snow-night");
    expect(snowNight.getAttribute("aria-pressed")).toBe("true");
  });

  it.each([
    ["en", "neon-grid", "Neon Grid"], ["ko", "neon-grid", "네온 그리드"],
    ["en", "samurai-ink", "Samurai Ink"], ["ko", "samurai-ink", "사무라이 잉크"],
    ["en", "night-rain", "Night Rain"], ["ko", "night-rain", "나이트 레인"],
    ["en", "warp", "Warp"], ["ko", "warp", "워프"],
    ["en", "glass-waves", "Glass Waves"], ["ko", "glass-waves", "글라스 웨이브"],
    ["en", "event-horizon", "Event Horizon"], ["ko", "event-horizon", "사건의 지평선"],
  ] as const)("keeps all the animated scenes selectable with the New tag in %s (%s)", async (locale, id, name) => {
    await mount("precision-arcade", locale);
    if (!movingOrder.includes(id)) await act(async () => document.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    expect(names()).toContain(name);
    expect(tagged()).toContain(name);
    const tile = tiles().find((button) => button.querySelector(".font-medium")?.textContent === name)!;
    expect(tile.querySelector(`[data-mini-scene="${id}"]`)).not.toBeNull();
    await act(async () => tile.click());
    expect(document.documentElement.dataset.skin).toBe(id);
    expect(LIGHT_SKIN_IDS.has(id)).toBe(false);
  });
});
