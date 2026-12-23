// @vitest-environment happy-dom
// Every chat scene moves to the next chat: it lets go of the old chat's size and column and draws by the new one's.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import astra from "./astra-wave";
import circuit from "./circuit";
import eventHorizon from "./event-horizon";
import glassWaves from "./glass-waves";
import lagoon from "./lagoon";
import neonGrid from "./neon-grid";
import nightRain from "./night-rain";
import samuraiInk from "./samurai-ink";
import { startScene, type SceneHost } from "./scene-host";
import skyPalace from "./sky-palace";
import snow from "./snow";
import warp from "./warp";

const SCENES = { astra, circuit, eventHorizon, glassWaves, lagoon, neonGrid, nightRain, samuraiInk, skyPalace, snow, warp };
const getContext = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, "getContext");
let lost = false;
let uploads = 0;
let watched: Set<Element>;
let sized: (() => void)[];
let frames: FrameRequestCallback[];
let host: SceneHost | undefined;

const context = (canvas: HTMLCanvasElement) => new Proxy({}, {
  get: (_, key) => {
    if (key === "canvas") return canvas;
    if (key === "isContextLost") return () => lost;
    if (key === "getProgramParameter") return () => true;
    if (key === "getUniformLocation") return () => ({});
    if (key === "texImage2D") return () => void uploads++;
    if (key === "createRadialGradient" || key === "createLinearGradient") return () => ({ addColorStop() {} });
    if (key === "getImageData") return () => ({ data: new Uint8ClampedArray(4), width: 1, height: 1 });
    return () => null;
  },
  set: () => true,
});

beforeEach(() => {
  lost = false;
  uploads = 0;
  watched = new Set();
  sized = [];
  frames = [];
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => frames.push(run));
  vi.stubGlobal("cancelAnimationFrame", () => void (frames = []));
  vi.stubGlobal("ResizeObserver", class {
    mine = new Set<Element>();
    constructor(run: () => void) { sized.push(run); }
    observe(el: Element) { this.mine.add(el); watched.add(el); }
    disconnect() { for (const el of this.mine) watched.delete(el); this.mine.clear(); }
  });
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", { configurable: true, value(this: HTMLCanvasElement) { return context(this); } });
});

afterEach(() => {
  host?.stop();
  host = undefined;
  document.body.replaceChildren();
  if (getContext) Object.defineProperty(HTMLCanvasElement.prototype, "getContext", getContext);
  vi.unstubAllGlobals();
});

const chat = () => {
  const main = document.createElement("main");
  const layer = document.createElement("div");
  layer.setAttribute("data-chat-scene", "");
  main.append(layer);
  document.body.append(main);
  return { main, layer };
};

it.each(Object.entries(SCENES))("%s moves its canvas, watches only the new chat and rests there", (_, module) => {
  const from = chat();
  const to = chat();
  host = startScene(from.layer, module);
  sized.forEach((run) => run());
  const canvas = from.layer.querySelector("canvas")!;
  host.emit({ name: "busy" });
  expect(host.running()).toBe(true);
  expect(host.leave()).toBe(true);
  expect(host.running()).toBe(false);
  expect(watched.size).toBe(0);
  from.main.remove();
  expect(host.enter(to.layer, false)).toBe(true);
  expect(to.layer.firstElementChild).toBe(canvas);
  expect([...watched]).toEqual([to.layer]);
  const column = vi.spyOn(to.main, "querySelector");
  const gone = vi.spyOn(from.main, "querySelector");
  const before = uploads;
  sized.forEach((run) => run());
  expect(uploads, "the same size uploads no picture again").toBe(before);
  expect(host.running()).toBe(false);
  host.emit({ name: "busy" });
  frames.shift()!(16);
  expect(gone).not.toHaveBeenCalled();
  // Snow has no column, and Warp draws nothing here without its picture.
  if (module !== snow && module !== warp) expect(column).toHaveBeenCalled();
});

it.each(Object.entries(SCENES).filter(([, module]) => module !== snow))("%s refuses to move without a working canvas", (_, module) => {
  const from = chat();
  host = startScene(from.layer, module);
  host.leave();
  lost = true;
  expect(host.enter(chat().layer, false)).toBe(false);
});
