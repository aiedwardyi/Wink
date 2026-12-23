// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import eventHorizon from "./event-horizon";
import type { SceneApi } from "./scene-host";

const wake = vi.fn();
const uniforms = new Map<string, number[]>();
let now: number, reduced: boolean, frag: string;
let layer: HTMLElement;
let scene: ReturnType<typeof eventHorizon.create>;
const getContext = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, "getContext");
const gl = new Proxy({}, {
  get: (_, key) => {
    if (key === "getProgramParameter") return () => true;
    if (key === "getUniformLocation") return (_p: WebGLProgram, name: string) => name;
    if (key === "shaderSource") return (_s: WebGLShader, src: string) => { if (src.includes("gl_FragColor")) frag = src; };
    if (String(key).startsWith("uniform")) return (name: string, ...values: number[]) => uniforms.set(name, values);
    return () => null;
  },
});

const run = (ms: number) => {
  for (const end = now + ms; now < end;) if (!scene.frame((now += 20), 20)) return false;
  return true;
};

beforeEach(() => {
  now = 0;
  reduced = false;
  wake.mockClear();
  uniforms.clear();
  vi.stubGlobal("ResizeObserver", class {
    constructor(private resize: () => void) {}
    observe() { this.resize(); }
    disconnect() {}
  });
  vi.stubGlobal("ImageData", class {
    data: Uint8ClampedArray;
    constructor(w: number, h: number) { this.data = new Uint8ClampedArray(w * h * 4); }
  });
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", { configurable: true, value: () => gl });
  layer = document.createElement("div");
  Object.defineProperties(layer, { clientWidth: { value: 900 }, clientHeight: { value: 600 } });
  document.body.append(layer);
  const api: SceneApi = {
    layer, wake, time: () => now, reduced: () => reduced, skin: () => "event-horizon", dark: () => true,
    rectIn: (el) => el === layer ? { x: 150, y: 480, w: 600, h: 80, cx: 450, cy: 520 } : { x: 120, y: 320, w: 300, h: 80, cx: 270, cy: 360 },
    after: () => undefined,
  };
  scene = eventHorizon.create(api);
});

afterEach(() => {
  scene.dispose();
  layer.remove();
  if (getContext) Object.defineProperty(HTMLCanvasElement.prototype, "getContext", getContext);
  vi.unstubAllGlobals();
});

describe("Event Horizon", () => {
  it("rests until a send, then moves through the turn with nothing flying in from the composer", () => {
    expect(eventHorizon.pauseOnBlur).toBe(true);
    expect(wake).not.toHaveBeenCalled();
    scene.event({ name: "send", at: layer });
    scene.event({ name: "busy" });
    run(100);
    expect(frag).toContain("uBloom");
    expect(uniforms.has("uSpark")).toBe(false);
    expect(frag).not.toMatch(/spark/i);
    run(3000);
    scene.event({ name: "send", at: layer });
    expect(run(8000)).toBe(true);
    expect(uniforms.get("uFlow")![0]).toBeCloseTo(1);
  });

  it("centres the ripple on the visible reply and glides to rest", () => {
    scene.event({ name: "reply", at: document.body });
    expect(run(20)).toBe(true);
    expect(uniforms.get("uBloom")).toEqual([270, 360, 0.02]);
    expect(run(6000)).toBe(false);
    expect(uniforms.get("uBloom")![2]).toBeLessThan(0);
    expect(uniforms.get("uFlow")).toEqual([0]);
    expect(frag).toContain("uBloom.xy");
  });

  it("keeps a single still under reduced motion", () => {
    reduced = true;
    scene.event({ name: "send", at: layer });
    scene.event({ name: "busy" });
    scene.event({ name: "reply", at: layer });
    scene.event({ name: "motion" });
    expect(wake).not.toHaveBeenCalled();
    expect(uniforms.get("uBloom")![2]).toBeLessThan(0);
    expect(uniforms.get("uT")).toEqual([0]);
  });

  it("loops a tile through the wrap with whole turns per period", () => {
    scene.event({ name: "loop" });
    expect(run(40000)).toBe(true);
    const before = uniforms.get("uT")![0];
    expect(before).toBeGreaterThan(39);
    expect(run(1000)).toBe(true);
    expect(uniforms.get("uT")![0]).toBeCloseTo(before + 1 - 40);
    expect(frag).toContain("uT / 40.0");
    const turns = [...frag.matchAll(/(\d+\.\d+) \* phase\b/g)].map((m) => Number(m[1]));
    expect(turns.length).toBeGreaterThan(3);
    expect(turns.every(Number.isInteger)).toBe(true);
  });
});
