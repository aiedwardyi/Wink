// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import nightRain from "./night-rain";
import source from "./night-rain.ts?raw";
import type { SceneApi } from "./scene-host";

// GLSL ES 1.00 reserves these; a shader naming one fails to compile and flow quietly falls back to a flat gradient.
const RESERVED = /\b(asm|class|union|enum|typedef|template|this|packed|goto|switch|default|inline|noinline|volatile|public|static|extern|external|interface|flat|long|short|double|half|fixed|unsigned|superp|input|output|[hdf]vec[234]|sampler(1D|3D|1DShadow|2DShadow|2DRect|3DRect|2DRectShadow)|sizeof|cast|namespace|using)\b/g;

const draw = vi.fn();
const wake = vi.fn();
const looked = new Set<string>();
const uniforms = new Map<string, number[]>();
const getContext = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, "getContext");
let layer: HTMLElement;
let scene: ReturnType<typeof nightRain.create>;
let now: number, reduced: boolean, frag: string;
let resize: () => void;

const gl = new Proxy({}, {
  get: (_, key) => {
    if (key === "getProgramParameter") return () => true;
    if (key === "getUniformLocation") return (_p: WebGLProgram, name: string) => { looked.add(name); return name; };
    if (key === "shaderSource") return (_s: WebGLShader, src: string) => {
      if (src.includes("gl_FragColor")) frag = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    };
    if (/^uniform\w+v$/.test(String(key))) return (name: string, values: ArrayLike<number>) => uniforms.set(name, Array.from(values));
    if (String(key).startsWith("uniform")) return (name: string, ...values: number[]) => uniforms.set(name, values);
    return () => null;
  },
});

const start = (rain: typeof nightRain) => {
  const api: SceneApi = {
    layer, wake, time: () => now, reduced: () => reduced, skin: () => "night-rain", dark: () => true,
    rectIn: () => ({ x: 100, y: 320, w: 260, h: 60, cx: 230, cy: 350 }), after: () => undefined,
  };
  return rain.create(api);
};

const run = (ms: number) => {
  for (const end = now + ms; now < end;) if (!scene.frame((now += 20), 20)) return false;
  return true;
};

beforeEach(() => {
  now = 0;
  reduced = false;
  wake.mockClear();
  draw.mockClear();
  uniforms.clear();
  looked.clear();
  vi.stubGlobal("devicePixelRatio", 2);
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resize = callback; }
    observe() { resize(); }
    disconnect() {}
  });
  const g = new Proxy({}, {
    get: (_, key) => {
      if (key === "getImageData") return () => ({ data: new Uint8ClampedArray(4) });
      if (key === "drawImage") return draw;
      if (key === "createRadialGradient") return () => ({ addColorStop() {} });
      return () => null;
    },
  });
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", { configurable: true, value: (kind: string) => kind === "webgl" ? gl : g });
  layer = document.createElement("div");
  Object.defineProperties(layer, { clientWidth: { value: 1440, configurable: true }, clientHeight: { value: 900, configurable: true } });
  document.body.append(layer);
  scene = start(nightRain);
});

afterEach(() => {
  scene.dispose();
  layer.remove();
  if (getContext) Object.defineProperty(HTMLCanvasElement.prototype, "getContext", getContext);
  vi.unstubAllGlobals();
});

describe("night rain", () => {
  it("fetches only the street for how the screen is held, and the other one once it is turned", async () => {
    scene.dispose();
    vi.resetModules();
    vi.stubGlobal("WebGLRenderingContext", class {});
    const load = vi.fn(async (url: string) => new Response(url));
    vi.stubGlobal("fetch", load);
    vi.stubGlobal("createImageBitmap", async (blob: Blob) => ({ url: await blob.text() }));
    scene = start((await import("./night-rain")).default);
    layer.setAttribute("data-chat-scene", "");
    const street = () => draw.mock.calls.at(-1)![0].url;
    expect(load).toHaveBeenCalledOnce();
    expect(street()).toMatch(/night-rain-street-wide\.webp/);
    Object.defineProperty(layer, "clientWidth", { value: 392 });
    resize();
    expect(street(), "the street it has stands in").toMatch(/night-rain-street-wide\.webp/);
    await vi.waitFor(() => expect(layer.style.padding, "a changed content box makes the flow paint again").toBe("1px"));
    resize();
    expect(street()).toMatch(/night-rain-street-tall\.webp/);
    Object.defineProperty(layer, "clientWidth", { value: 1440 });
    resize();
    expect(street()).toMatch(/night-rain-street-wide\.webp/);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("asks again for a street that did not arrive", async () => {
    scene.dispose();
    vi.resetModules();
    vi.stubGlobal("WebGLRenderingContext", class {});
    const load = vi.fn(async (url: string) => new Response(url));
    load.mockRejectedValueOnce(new Error("offline"));
    vi.stubGlobal("fetch", load);
    vi.stubGlobal("createImageBitmap", async (blob: Blob) => ({ url: await blob.text() }));
    scene = start((await import("./night-rain")).default);
    expect(draw).not.toHaveBeenCalled();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("fetches the street a turn without a network missed once the network is back, and paints chat and picker with it", async () => {
    scene.dispose();
    vi.resetModules();
    vi.stubGlobal("WebGLRenderingContext", class {});
    const load = vi.fn(async (url: string) => new Response(url));
    vi.stubGlobal("fetch", load);
    vi.stubGlobal("createImageBitmap", async (blob: Blob) => ({ url: await blob.text() }));
    const tile = document.body.appendChild(document.createElement("div"));
    tile.setAttribute("data-mini-scene", "");
    layer.setAttribute("data-chat-scene", "");
    scene = start((await import("./night-rain")).default);
    try {
      await vi.waitFor(() => expect(tile.style.padding).toBe("1px"));
      load.mockRejectedValueOnce(new Error("offline"));
      Object.defineProperty(layer, "clientWidth", { value: 392 });
      resize();
      await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
      await Promise.resolve();
      window.dispatchEvent(new Event("online"));
      await vi.waitFor(() => expect([tile.style.padding, layer.style.padding]).toEqual(["", ""]));
      expect(load).toHaveBeenCalledTimes(3);
      draw.mockClear();
      resize();
      expect(draw.mock.calls.at(-1)![0].url).toMatch(/night-rain-street-tall\.webp/);
      window.dispatchEvent(new Event("online"));
      expect(load).toHaveBeenCalledTimes(3);
    } finally {
      tile.remove();
    }
  });

  it("lets each neon sign stutter on its own, now and then", () => {
    scene.event({ name: "loop" });
    const dark = [0, 0, 0, 0];
    let together = 0;
    for (let frames = 0; frames < 3000; frames++) {
      run(20);
      const out = uniforms.get("uOut")!;
      out.forEach((lost, i) => { if (lost > 0.5) dark[i]++; });
      if (out.filter((lost) => lost > 0).length > 1) together++;
    }
    expect(together).toBe(0);
    for (const frames of dark) {
      expect(frames).toBeGreaterThan(10);
      expect(frames).toBeLessThan(90);
    }
  });

  it("keeps a tile moving across the clock wrap with whole cycles of light and rain", () => {
    scene.event({ name: "loop" });
    expect(run(60_000)).toBe(true);
    const before = uniforms.get("uT")![0];
    expect(before).toBeGreaterThan(59);
    expect(run(500)).toBe(true);
    expect(uniforms.get("uT")![0]).toBeCloseTo(before + 0.5 - 60);
    const turns = [...frag.matchAll(/\bphase\(([\d.]+)\)/g)].map((m) => Number(m[1]));
    const drops = [...frag.matchAll(/\brain\(r, [\d.]+, [\d.]+, ([\d.]+)/g)].map((m) => Number(m[1]));
    expect(turns.length).toBeGreaterThanOrEqual(3);
    expect(drops.length).toBeGreaterThanOrEqual(3);
    expect([...turns, ...drops].every(Number.isInteger)).toBe(true);
  });

  it("starts on send, keeps raining while busy and blooms at the reply before settling", () => {
    expect(wake).not.toHaveBeenCalled();
    scene.event({ name: "send", at: layer });
    expect(wake).toHaveBeenCalledOnce();
    expect(run(100)).toBe(true);
    scene.event({ name: "busy" });
    expect(run(8000)).toBe(true);
    expect(uniforms.get("uFlow")![0]).toBeCloseTo(1);
    scene.event({ name: "reply", at: layer });
    expect(run(20)).toBe(true);
    expect(uniforms.get("uBloom")).toEqual([230, 350, 0.02]);
    expect(frag).toContain("uBloom.xy");
    expect(run(6000)).toBe(false);
    expect(uniforms.get("uFlow")).toEqual([0]);
    expect(uniforms.get("uBloom")![2]).toBeLessThan(0);
  });

  it("keeps the painted still for the whole turn under reduced motion", () => {
    reduced = true;
    scene.event({ name: "send", at: layer });
    scene.event({ name: "busy" });
    scene.event({ name: "reply", at: layer });
    expect(wake).not.toHaveBeenCalled();
    expect(uniforms.get("uT")).toEqual([0]);
    expect(uniforms.get("uFlow")).toEqual([0]);
  });

  it("names nothing GLSL ES reserves", () => {
    expect(frag.match(RESERVED) ?? [], "rename it: GLSL ES 1.00 reserves these words").toEqual([]);
  });

  it("declares only uniforms the flow sets", () => {
    const declared = [...frag.matchAll(/\buniform\s+\w+\s+([^;]+);/g)].flatMap((m) => m[1].split(",").map((n) => n.trim().replace(/\[\d+\]$/, "")));
    expect(declared.filter((n) => !looked.has(n)), "an unset uniform reads 0: add it to colors or drop it").toEqual([]);
  });

  it("declares no structs", () => {
    expect(frag.match(/\bstruct\b/g) ?? [], "WebGL 1 refuses ternaries and == on structs: pass vectors").toEqual([]);
  });

  it("never copies the backdrop's live transform", () => {
    expect(source.match(/getTransform\(\)/g) ?? [], "paint resets it while compositing, so a copy taken later is 1:1 and halves everything on hi-dpi: use g.canvas.width / w").toEqual([]);
  });

  it("draws no lettering over the plates", () => {
    expect(source.match(/\b(fillText|strokeText)\(/g) ?? [], "the signs are painted into the plates: words drawn on top read as pasted on").toEqual([]);
  });
});
