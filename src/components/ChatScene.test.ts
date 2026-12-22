// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applySkin, type SkinId } from "@/lib/skins";
import type { SceneEvent, SceneModule } from "@/scenes/scene-host";

const { seen, fake } = vi.hoisted(() => {
  const seen: SceneEvent[] = [];
  const fake: SceneModule = {
    pauseOnBlur: false,
    create: (api) => ({
      frame: () => false,
      event: (event) => {
        seen.push(event);
        if (event.name !== "skin" && event.name !== "motion") api.wake();
      },
      dispose: () => undefined,
    }),
  };
  return { seen, fake };
});
vi.mock("@/scenes/lagoon", () => ({ default: fake }));
vi.mock("@/scenes/snow", () => ({ default: fake }));
vi.mock("@/scenes/neon-grid", () => ({ default: fake }));
vi.mock("@/scenes/samurai-ink", () => ({ default: fake }));
vi.mock("@/scenes/night-rain", () => ({ default: fake }));
vi.mock("@/scenes/warp", () => ({ default: fake }));
vi.mock("@/scenes/circuit", () => ({ default: fake }));
vi.mock("@/scenes/glass-waves", () => ({ default: fake }));

const { ChatScene, sceneOf } = await import("./ChatScene");

let host: HTMLElement;
let root: Root;
const sendRef: { current: (() => void) | null } = { current: null };
const names = () => seen.map((event) => event.name);
const at = (event: SceneEvent) => ("at" in event ? event.at : undefined);

type Chat = { skin: SkinId; hidden?: boolean; working?: boolean; empty?: boolean };
const chat = ({ skin, hidden = false, working = false, empty = false }: Chat) => {
  const scene = sceneOf(skin);
  return createElement(
    "main",
    null,
    scene && createElement(ChatScene, { scene, skin, working, threadId: "t1", hidden, sendRef }),
    !empty && createElement("div", { "data-orbit-message": "bot" }, createElement("div", { "data-orbit-message-content": "", id: "bubble" })),
    createElement("div", { "data-orbit-composer-frame": "", id: "frame" }),
  );
};
const render = (props: Chat) =>
  act(async () => {
    root.render(chat(props));
    await vi.dynamicImportSettled();
  });
const pick = (skin: SkinId, props: Omit<Chat, "skin"> = {}) => {
  act(() => applySkin(skin));
  return render({ skin, ...props });
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("localStorage", window.localStorage);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  act(() => applySkin("precision"));
  seen.length = 0;
  vi.unstubAllGlobals();
});

// Before any other apply: the page has no skin yet, as at startup.
it("chat scene stays still for the theme the app starts on", async () => {
  expect(document.documentElement.dataset.skin).toBeUndefined();
  await pick("snow-night");
  expect(names()).toEqual([]);
});

describe("chat scene on a theme pick", () => {
  beforeEach(() => act(() => applySkin("precision")));

  it("plays Neon Grid's reply burst once; a turn rolls it as busy", async () => {
    expect(sceneOf("neon-grid")).toBe("neon-grid");
    await pick("neon-grid");
    expect(names()).toEqual(["reply"]);
    await render({ skin: "neon-grid", working: true });
    expect(names()).toEqual(["reply", "busy"]);
    await render({ skin: "neon-grid" });
    expect(names()).toEqual(["reply", "busy", "reply"]);
  });

  it.each(["samurai-ink", "night-rain", "warp", "circuit", "glass-waves"] as const)("plays %s's reply burst once; a turn rolls it as busy", async (skin) => {
    expect(sceneOf(skin)).toBe(skin);
    await pick(skin);
    expect(names()).toEqual(["reply"]);
    await render({ skin, working: true });
    expect(names()).toEqual(["reply", "busy"]);
    await render({ skin });
    expect(names()).toEqual(["reply", "busy", "reply"]);
  });

  it.each(["event-horizon", "sky-palace"] as const)("mounts %s on selection and releases its canvas on a still theme", async (skin) => {
    expect(sceneOf(skin)).toBe(skin);
    await pick(skin);
    await act(async () => vi.dynamicImportSettled());
    expect(host.querySelector("[data-chat-scene] canvas")).not.toBeNull();
    await pick("precision");
    expect(host.querySelector("canvas")).toBeNull();
  });

  it("plays the reply burst once from the last reply", async () => {
    await pick("lagoon");
    expect(names()).toEqual(["reply"]);
    expect(at(seen[0])).toBe(document.getElementById("bubble"));
    await render({ skin: "lagoon", hidden: true });
    await render({ skin: "lagoon" });
    expect(names()).toEqual(["reply"]);
  });

  it("waits for the chat to be visible", async () => {
    await pick("snow", { hidden: true });
    expect(names()).toEqual([]);
    await render({ skin: "snow" });
    expect(names()).toEqual(["reply"]);
  });

  it("shares one wave and leaves its still in place through the opening paint", async () => {
    expect(sceneOf("astra")).toBe("astra");
    expect(sceneOf("astra-dark")).toBe("astra");
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => frames.push(run));
    await pick("astra");
    await act(() => frames.shift()!(0));
    expect(host.querySelector("canvas")).toBeNull();
    await act(async () => { frames.shift()!(16); });
    await act(async () => vi.dynamicImportSettled());
    const canvas = host.querySelector("canvas");
    expect(canvas).not.toBeNull();
    await pick("astra-dark");
    expect(host.querySelector("canvas")).toBe(canvas);
  });

  it("plays again when the other tile of the same scene is picked", async () => {
    await pick("lagoon");
    seen.length = 0;
    await pick("lagoon-night");
    expect(names()).toEqual(["skin", "reply"]);
  });

  it("plays from the chat box in an empty chat, and as a send while the bot works", async () => {
    await pick("lagoon", { empty: true });
    expect(names()).toEqual(["reply"]);
    expect(at(seen[0])).toBe(document.getElementById("frame"));
    act(() => applySkin("precision"));
    await render({ skin: "precision" });
    seen.length = 0;
    await pick("snow", { working: true });
    expect(names()).toEqual(["busy", "send", "busy"]);
    expect(at(seen[1])).toBe(document.getElementById("frame"));
  });

  it("wakes a scene that went still mid-turn when its other tile is picked", async () => {
    await pick("snow", { working: true });
    seen.length = 0;
    await pick("snow-night", { working: true });
    expect(names()).toEqual(["skin", "send", "busy"]);
  });
});
