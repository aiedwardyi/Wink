// @vitest-environment happy-dom
// Opening another chat replaces the whole view. The scene must be in the new chat in that same commit, or the page paints bare first.
import { createElement, type RefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applySkin, type SkinId } from "@/lib/skins";
import { setStartLight } from "@/lib/start-flow";
import wave from "@/scenes/astra-wave";
import lagoon from "@/scenes/lagoon";
import type { ChatSceneModule, SceneEvent } from "@/scenes/scene-host";
import snow from "@/scenes/snow";
import { ChatScene, readyScene, sceneOf } from "./ChatScene";

const made: { canvas: HTMLCanvasElement; alive: boolean; lost: boolean }[] = [];
const seen: { event: SceneEvent; chat: string | undefined }[] = [];
/** A scene that only draws its canvas and notes which chat each event reached. */
const create: ChatSceneModule["create"] = (api) => {
  const mine = { canvas: document.createElement("canvas"), alive: true, lost: false };
  made.push(mine);
  api.layer.append(mine.canvas);
  return {
    frame: () => true,
    event: (event) => {
      seen.push({ event, chat: api.layer.parentElement?.dataset.chat });
      if (event.name === "busy" || event.name === "reply" || event.name === "send") api.wake();
    },
    leave: () => undefined,
    enter: () => !mine.lost,
    dispose: () => {
      mine.alive = false;
      mine.canvas.remove();
    },
  };
};

let host: HTMLElement;
let root: Root;
let frames: FrameRequestCallback[];
const sendRef: RefObject<(() => void) | null> = { current: null };
type Chat = { id: string; working?: boolean; skin?: SkinId };
const view = ({ id, working = false, skin = "lagoon" }: Chat) => {
  const scene = sceneOf(skin);
  // The key replaces the view, as going from a bot to a group does.
  return createElement("main", { key: id, "data-chat": id },
    scene && createElement(ChatScene, { scene, skin, working, threadId: id, hidden: false, sendRef }),
    createElement("div", { "data-orbit-composer-frame": "" }));
};
/** What the next paint would show: one commit, nothing awaited. */
const show = (...chats: Chat[]) => flushSync(() => root.render(chats.map(view)));
const canvasOf = (id: string) => host.querySelector(`[data-chat="${id}"] [data-chat-scene] canvas`);
const alive = () => made.filter((each) => each.alive).length;
const loaded = async () => {
  await vi.dynamicImportSettled();
  for (let i = 0; i < 3; i++) frames.splice(0).forEach((run) => run(i * 16));
  await vi.dynamicImportSettled();
};

beforeEach(() => {
  frames = [];
  for (const module of [wave, lagoon, snow]) vi.spyOn(module, "create").mockImplementation(create);
  vi.stubGlobal("localStorage", window.localStorage);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => frames.push(run));
  vi.stubGlobal("cancelAnimationFrame", () => void (frames = []));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  applySkin("lagoon");
});

afterEach(() => {
  flushSync(() => root.unmount());
  applySkin("precision");
  host.remove();
  expect(alive(), "a theme without this scene keeps none of it").toBe(0);
  made.length = 0;
  seen.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("rolls on beside the start page and comes to rest however the page goes", async () => {
  applySkin("astra");
  setStartLight("nova", "0.25");
  show({ id: "nova", skin: "astra" });
  await loaded();
  const light = (to: Parameters<typeof setStartLight>[1]) => {
    seen.length = 0;
    flushSync(() => setStartLight("nova", to));
    return seen.map(({ event }) => event.name);
  };
  expect(seen.map(({ event }) => event.name)).toContain("loop");
  expect(light("0.49")).toEqual(["skin", "reply"]);
  expect(light("0.25")).toEqual(["skin", "loop"]);
  expect(light(undefined)).toEqual(["skin", "reply"]);
});

it("moves the scene made before there was a chat into the first one", async () => {
  applySkin("astra");
  const rest = await readyScene();
  rest?.();
  rest?.();
  expect(made).toHaveLength(1);
  show({ id: "first", skin: "astra" });
  await loaded();
  expect(canvasOf("first")).toBe(made[0].canvas);
  expect(made).toHaveLength(1);
});

describe("opening another chat", () => {
  it.each(["lagoon", "snow", "astra"] as const)("shows %s in the new chat before it first paints, in the canvas that was up", async (skin) => {
    applySkin(skin);
    show({ id: "bot", skin });
    await loaded();
    const canvas = canvasOf("bot");
    expect(canvas).not.toBeNull();
    show({ id: "group", skin });
    expect(canvasOf("group"), "the new chat's first paint has no scene").toBe(canvas);
  });

  it("starts one scene for 60 switches", async () => {
    show({ id: "c0" });
    await loaded();
    for (let i = 1; i <= 60; i++) {
      show({ id: `c${i}` });
      expect(canvasOf(`c${i}`)).not.toBeNull();
    }
    expect(made).toHaveLength(1);
  });

  it("rolls the working chat, rests the idle one, and sends reach the open chat", async () => {
    show({ id: "busy", working: true });
    await loaded();
    expect(frames.length).toBeGreaterThan(0);
    seen.length = 0;
    show({ id: "idle" });
    expect(seen).toEqual([]);
    expect(frames).toHaveLength(0);
    sendRef.current!();
    expect(seen.map(({ event, chat }) => [event.name, chat])).toEqual([["send", "idle"]]);
    show({ id: "busy", working: true });
    expect(seen.slice(1).map(({ event, chat }) => [event.name, chat])).toEqual([["busy", "busy"]]);
  });

  it("gives a swipe's second page its own scene at once and never holds more than two", async () => {
    show({ id: "a" });
    await loaded();
    for (const [open, next] of [["a", "b"], ["b", "c"], ["c", "d"]]) {
      show({ id: open }, { id: next });
      expect(canvasOf(open)).not.toBeNull();
      expect(canvasOf(next)).not.toBeNull();
      expect(canvasOf(next)).not.toBe(canvasOf(open));
      show({ id: next });
      expect(canvasOf(next)).not.toBeNull();
    }
    expect(made).toHaveLength(2);
  });

  it("starts a new scene when the graphics card dropped the old one", async () => {
    show({ id: "a" });
    await loaded();
    made[0].lost = true;
    show({ id: "b" });
    expect(made).toHaveLength(2);
    expect(made[0].alive).toBe(false);
    expect(canvasOf("b")).toBe(made[1].canvas);
  });

  it("stops the kept scene when another theme is picked while no chat is open", async () => {
    show({ id: "a" });
    await loaded();
    show();
    expect(alive()).toBe(1);
    applySkin("snow");
    expect(alive()).toBe(0);
  });
});
