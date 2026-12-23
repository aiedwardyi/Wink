// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SceneApi, SceneModule } from "./scene-host";

const wake = vi.fn();
const drawImage = vi.fn();
const uniforms = new Map<string, number[]>();
let now: number, reduced: boolean, frag: string;
let layer: HTMLElement, module: SceneModule, scene: ReturnType<SceneModule["create"]>;
const context = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, "getContext");
const gl = new Proxy({}, {
  get: (_, key) => {
    if (key === "getProgramParameter") return () => true;
    if (key === "getUniformLocation") return (_p: WebGLProgram, name: string) => name;
    if (key === "shaderSource") return (_s: WebGLShader, src: string) => { if (src.includes("gl_FragColor")) frag = src; };
    if (String(key).startsWith("uniform")) return (name: string, ...values: number[]) => uniforms.set(name, values);
    if (key === "drawImage") return drawImage;
    if (key === "createRadialGradient") return () => ({ addColorStop() {} });
    if (key === "getImageData") return (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) });
    return () => null;
  },
});

function mount(w = 900, h = 600) {
  Object.defineProperties(layer, { clientWidth: { value: w }, clientHeight: { value: h } });
  const api: SceneApi = {
    layer, wake, time: () => now, reduced: () => reduced, skin: () => "sky-palace", dark: () => false,
    rectIn: () => ({ x: 120, y: 320, w: 300, h: 80, cx: 270, cy: 360 }),
    after: () => undefined,
  };
  scene = module.create(api);
}

function run(ms: number) {
  for (const end = now + ms; now < end;) if (!scene.frame((now += 20), 20)) return false;
  return true;
}

beforeEach(async () => {
  now = 0;
  reduced = false;
  uniforms.clear();
  wake.mockClear();
  drawImage.mockClear();
  layer = document.createElement("div");
  document.body.append(layer);
  vi.stubGlobal("WebGLRenderingContext", class {});
  vi.stubGlobal("fetch", vi.fn(async (url: string) => ({ blob: async () => url })));
  vi.stubGlobal("createImageBitmap", vi.fn(async (url: string) => ({ url })));
  vi.stubGlobal("ResizeObserver", class {
    constructor(private resize: () => void) {}
    observe() { this.resize(); }
    disconnect() {}
  });
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", { configurable: true, value: () => gl });
  module = (await import("./sky-palace")).default;
});

afterEach(() => {
  scene?.dispose();
  layer.remove();
  if (context) Object.defineProperty(HTMLCanvasElement.prototype, "getContext", context);
  vi.unstubAllGlobals();
});

describe("sky-palace", () => {
  it.each([[1440, 900, "wide"], [392, 850, "tall"]] as const)("paints the %ix%i plate once and keeps it through the turn", (w, h, orientation) => {
    mount(w, h);
    expect(drawImage.mock.calls[0][0].url).toContain(`sky-palace-${orientation}.webp`);
    scene.event({ name: "busy" });
    run(500);
    expect(drawImage).toHaveBeenCalledTimes(1);
  });

  it("wakes on send, rolls while busy and settles after blooming at the reply", () => {
    mount();
    expect(module.pauseOnBlur).toBe(true);
    expect(wake).not.toHaveBeenCalled();
    scene.event({ name: "send", at: layer });
    expect(wake).toHaveBeenCalledOnce();
    expect(run(100)).toBe(true);
    scene.event({ name: "busy" });
    expect(run(4500)).toBe(true);
    expect(uniforms.get("uFlow")![0]).toBeCloseTo(1);
    scene.event({ name: "reply", at: document.body });
    expect(run(20)).toBe(true);
    expect(uniforms.get("uBloom")).toEqual([270, 360, 0.02]);
    expect(frag).toContain("uBloom.xy");
    expect(run(6000)).toBe(false);
    expect(uniforms.get("uBloom")![2]).toBeLessThan(0);
    expect(uniforms.get("uFlow")).toEqual([0]);
  });

  it("leaves the painting still under reduced motion", () => {
    reduced = true;
    mount();
    scene.event({ name: "send", at: layer });
    scene.event({ name: "busy" });
    scene.event({ name: "reply", at: layer });
    expect(wake).not.toHaveBeenCalled();
    expect(uniforms.get("uT")).toEqual([0]);
    expect(uniforms.get("uFlow")).toEqual([0]);
  });

  it("loops the tile with whole turns across the clock wrap", () => {
    mount();
    scene.event({ name: "loop" });
    expect(run(48000)).toBe(true);
    const before = uniforms.get("uT")![0];
    expect(before).toBeGreaterThan(47);
    expect(run(1000)).toBe(true);
    expect(uniforms.get("uT")![0]).toBeCloseTo(before + 1 - 48);
    expect(frag).toContain("uT / 48.0");
    const turns = [...frag.matchAll(/(\d+\.\d+) \* phase\b/g)].map((m) => Number(m[1]));
    expect(turns.length).toBeGreaterThan(6);
    expect(turns.every(Number.isInteger)).toBe(true);
  });
});
