// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { I18nProvider, persistPreference } from "@/lib/i18n";
import { applySkin, readSkin, type SkinId } from "@/lib/skins";
import { ChatScene, sceneOf } from "./ChatScene";
import { SkinPicker } from "./SkinPicker";

const MAX_WEBGL_CONTEXTS = 16;
const FEATURED_ANIMATED: readonly SkinId[] = [
  "glass-waves",
  "samurai-ink",
  "warp",
  "snow-night",
  "astra-dark",
  "astra",
];
const EXTRA_ANIMATED: readonly SkinId[] = [
  "sky-palace",
  "event-horizon",
  "night-rain",
  "neon-grid",
  "lagoon-night",
  "lagoon",
  "snow",
];
const ALL_ANIMATED: readonly SkinId[] = [...FEATURED_ANIMATED, ...EXTRA_ANIMATED];

type ContextKind = "webgl" | "webgl2" | "2d" | "bitmaprenderer";

type DrawRecord = {
  at: number;
  ctxId: number;
  kind: ContextKind;
  skin: SkinId | null;
  sceneHint: string | null;
  inChat: boolean;
  connected: boolean;
  stillOnly: boolean;
  clock: number | null;
  ySample: number | null;
};

type ContextRecord = {
  id: number;
  kind: ContextKind;
  canvas: HTMLCanvasElement;
  createdAt: number;
  lost: boolean;
  evicted: boolean;
  draws: number;
  uniforms: Map<string, number>;
  context: unknown;
};

type FakeShader = { type: number; src: string };
type FakeProgram = { shaders: FakeShader[]; uniforms: Map<string, number> };
type FakeUniformLoc = { prog: FakeProgram; name: string };

const origCreateElement = document.createElement.bind(document);
const origGetContextDesc = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, "getContext");
const origClientWidthDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
const origClientHeightDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
const origDecodeDesc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "decode");
const origNaturalWidthDesc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "naturalWidth");
const origNaturalHeightDesc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "naturalHeight");
const origWebGLGlobal = Object.getOwnPropertyDescriptor(globalThis, "WebGLRenderingContext");

type ObserverEntry = {
  callback: IntersectionObserverCallback;
  targets: Set<Element>;
  active: boolean;
};

let nowMs = 1000;
let reduceMotion = false;
let portraitMode = false;
let mediaListeners: Array<() => void> = [];
let rafNextId = 1;
let rafQueue = new Map<number, FrameRequestCallback>();
let createdCanvases = 0;
let nextCtxId = 1;
let contexts: ContextRecord[] = [];
let activeWebGL: ContextRecord[] = [];
let peakWebGL = 0;
let canvasToRecord = new WeakMap<HTMLCanvasElement, ContextRecord>();
let drawLog: DrawRecord[] = [];
let observers = new Set<ObserverEntry>();
let tileVisibility = new Map<string, boolean>();
let defaultTileVisible = true;
let decodeGate: (() => void) | null = null;
let decodePromise: Promise<void> | null = null;
let host: HTMLDivElement | null = null;
let root: Root | null = null;

function identifySceneFromShader(src: string): string | null {
  if (!src) return null;
  if (src.includes("vec3 sheet(") && src.includes("uBloom")) return "glass-waves";
  if (src.includes("uniform float phase, dark, shine, dial")) return "astra";
  if (src.includes("uniform sampler2D uPlate")) return "warp";
  if (src.includes("uniform float uOff")) return "neon-grid";
  if (src.includes("uniform vec4 uR[4]")) return "lagoon";
  if (src.includes("uniform vec3 uCool, uWarm")) return "samurai-ink";
  if (src.includes("uniform vec3 uRain, uHaze")) return "night-rain";
  if (src.includes("uniform vec3 uBloom, uSun")) return "sky-palace";
  if (src.includes("rayColumn")) return "event-horizon";
  return null;
}

function skinOfCanvas(canvas: HTMLCanvasElement): SkinId | null {
  const tile = canvas.closest<HTMLElement>("[data-skin-tile]");
  return (tile?.dataset.skinTile as SkinId | undefined) ?? null;
}

function removeActiveWebGL(rec: ContextRecord) {
  const idx = activeWebGL.indexOf(rec);
  if (idx >= 0) activeWebGL.splice(idx, 1);
}

function makeFakeWebGL(rec: ContextRecord) {
  let currentProg: FakeProgram | null = null;
  const loseExt = {
    loseContext() {
      if (rec.lost) return;
      rec.lost = true;
      removeActiveWebGL(rec);
    },
  };

  const constants: Record<string, number> = {
    VERTEX_SHADER: 35633,
    FRAGMENT_SHADER: 35632,
    LINK_STATUS: 35714,
    ARRAY_BUFFER: 34962,
    STATIC_DRAW: 35044,
    FLOAT: 5126,
    TRIANGLES: 4,
    TEXTURE_2D: 3553,
    TEXTURE0: 33984,
    TEXTURE1: 33985,
    TEXTURE_MIN_FILTER: 10241,
    TEXTURE_MAG_FILTER: 10240,
    TEXTURE_WRAP_S: 10242,
    TEXTURE_WRAP_T: 10243,
    LINEAR: 9729,
    CLAMP_TO_EDGE: 33071,
    RGBA: 6408,
    RGB: 6407,
    UNSIGNED_BYTE: 5121,
  };

  const recordDraw = () => {
    if (rec.lost) return;
    rec.draws++;
    const progSrc = currentProg?.shaders.map((s) => s.src).join("\n") ?? "";
    const clock =
      currentProg?.uniforms.get("uT") ??
      currentProg?.uniforms.get("phase") ??
      currentProg?.uniforms.get("uOff") ??
      rec.uniforms.get("uT") ??
      rec.uniforms.get("phase") ??
      rec.uniforms.get("uOff") ??
      null;
    drawLog.push({
      at: nowMs,
      ctxId: rec.id,
      kind: rec.kind,
      skin: skinOfCanvas(rec.canvas),
      sceneHint: identifySceneFromShader(progSrc),
      inChat: Boolean(rec.canvas.closest("[data-chat-scene]")),
      connected: rec.canvas.isConnected,
      stillOnly: false,
      clock,
      ySample: null,
    });
  };

  return new Proxy(
    {},
    {
      get(_, key) {
        if (key === "canvas") return rec.canvas;
        if (typeof key === "string" && key in constants) return constants[key];
        if (key === "isContextLost") return () => rec.lost;
        if (key === "getExtension") return (name: string) => (name === "WEBGL_lose_context" ? loseExt : null);
        if (key === "createShader") return (type: number): FakeShader => ({ type, src: "" });
        if (key === "shaderSource") return (shader: FakeShader, src: string) => { shader.src = src; };
        if (key === "createProgram") return (): FakeProgram => ({ shaders: [], uniforms: new Map() });
        if (key === "attachShader") return (prog: FakeProgram, shader: FakeShader) => { prog.shaders.push(shader); };
        if (key === "getProgramParameter") return () => true;
        if (key === "useProgram") return (prog: FakeProgram | null) => { currentProg = prog; };
        if (key === "getAttribLocation") return () => 0;
        if (key === "getUniformLocation") {
          return (prog: FakeProgram, name: string): FakeUniformLoc => ({ prog, name });
        }
        if (key === "uniform1f") {
          return (loc: FakeUniformLoc | null, value: number) => {
            if (!loc) return;
            rec.uniforms.set(loc.name, value);
            loc.prog?.uniforms?.set(loc.name, value);
          };
        }
        if (key === "drawArrays" || key === "drawElements") return recordDraw;
        return () => null;
      },
    },
  );
}

function makeFake2D(rec: ContextRecord) {
  let txY = 0;
  const gradient = () => ({ addColorStop() {} });
  const recordDraw = (dy: number | null) => {
    rec.draws++;
    const layer = rec.canvas.closest<HTMLElement>("[data-mini-scene]");
    const stillOnly = Boolean(layer && layer.hasAttribute("data-still") && !layer.hasAttribute("data-live"));
    drawLog.push({
      at: nowMs,
      ctxId: rec.id,
      kind: "2d",
      skin: skinOfCanvas(rec.canvas),
      sceneHint: null,
      inChat: Boolean(rec.canvas.closest("[data-chat-scene]")),
      connected: rec.canvas.isConnected,
      stillOnly,
      clock: null,
      ySample: dy,
    });
  };
  return {
    canvas: rec.canvas,
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    lineCap: "butt",
    globalAlpha: 1,
    globalCompositeOperation: "source-over",
    imageSmoothingQuality: "high",
    filter: "none",
    shadowColor: "",
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    createRadialGradient: gradient,
    createLinearGradient: gradient,
    fillRect() {},
    clearRect() {},
    scale() {},
    translate(_x: number, y: number) { txY += y; },
    setTransform(_a: number, _b: number, _c: number, _d: number, _e: number, f: number) { txY = f; },
    save() {},
    restore() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    closePath() {},
    arc() {},
    ellipse() {},
    fill() {},
    stroke() {},
    getImageData(_x: number, _y: number, w: number, h: number) {
      return new ImageData(Math.max(1, w), Math.max(1, h));
    },
    putImageData() {
      if (rec.canvas.isConnected) recordDraw(null);
    },
    drawImage(_img: unknown, _dx?: number, dy?: number) {
      if (!rec.canvas.isConnected) {
        // Count offscreen/pre-attach draws (e.g. portrait still canvas painted before el.prepend(still))
        // without polluting connected live drawLog.
        rec.draws++;
        return;
      }
      const y = typeof dy === "number" ? (txY !== 0 ? txY : dy) : null;
      recordDraw(y);
    },
  };
}

function makeFakeBitmapRenderer(rec: ContextRecord) {
  return {
    canvas: rec.canvas,
    transferFromImageBitmap() {
      rec.draws++;
      drawLog.push({
        at: nowMs,
        ctxId: rec.id,
        kind: "bitmaprenderer",
        skin: skinOfCanvas(rec.canvas),
        sceneHint: null,
        inChat: Boolean(rec.canvas.closest("[data-chat-scene]")),
        connected: rec.canvas.isConnected,
        stillOnly: false,
        clock: null,
        ySample: null,
      });
    },
  };
}

function installBrowserStubs() {
  nowMs = 1000;
  reduceMotion = false;
  portraitMode = false;
  mediaListeners = [];
  rafNextId = 1;
  rafQueue = new Map();
  createdCanvases = 0;
  nextCtxId = 1;
  contexts = [];
  activeWebGL = [];
  peakWebGL = 0;
  canvasToRecord = new WeakMap();
  drawLog = [];
  observers = new Set();
  tileVisibility = new Map();
  defaultTileVisible = true;
  decodeGate = null;
  decodePromise = null;

  vi.spyOn(performance, "now").mockImplementation(() => nowMs);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("localStorage", window.localStorage);
  vi.stubGlobal("fetch", () => Promise.reject(new Error("offline test")));

  // Keep WebGLRenderingContext absent during module top-level awaits unless already loaded,
  // while our canvas getContext stub still returns full WebGL contexts for every scene.
  if (!origWebGLGlobal) {
    Object.defineProperty(globalThis, "WebGLRenderingContext", {
      configurable: true,
      writable: true,
      value: undefined,
    });
  }

  vi.spyOn(document, "createElement").mockImplementation(((tag: string, options?: ElementCreationOptions) => {
    const el = origCreateElement(tag, options);
    if (String(tag).toLowerCase() === "canvas") createdCanvases++;
    return el;
  }) as typeof document.createElement);

  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value(this: HTMLCanvasElement, rawType: string) {
      const existing = canvasToRecord.get(this);
      if (existing) return existing.context;
      const lower = String(rawType).toLowerCase();
      const kind: ContextKind =
        lower === "webgl" || lower === "experimental-webgl"
          ? "webgl"
          : lower === "webgl2"
            ? "webgl2"
            : lower === "bitmaprenderer"
              ? "bitmaprenderer"
              : "2d";

      const rec: ContextRecord = {
        id: nextCtxId++,
        kind,
        canvas: this,
        createdAt: nowMs,
        lost: false,
        evicted: false,
        draws: 0,
        uniforms: new Map(),
        context: null,
      };

      if (kind === "webgl" || kind === "webgl2") {
        rec.context = makeFakeWebGL(rec);
        activeWebGL.push(rec);
        if (activeWebGL.length > peakWebGL) peakWebGL = activeWebGL.length;
        // Enforce Chromium's real 16 active WebGL context cap by evicting the oldest context.
        while (activeWebGL.length > MAX_WEBGL_CONTEXTS) {
          const oldest = activeWebGL.shift()!;
          oldest.lost = true;
          oldest.evicted = true;
          oldest.canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
        }
      } else if (kind === "bitmaprenderer") {
        rec.context = makeFakeBitmapRenderer(rec);
      } else {
        rec.context = makeFake2D(rec);
      }

      canvasToRecord.set(this, rec);
      contexts.push(rec);
      return rec.context;
    },
  });

  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get(this: HTMLElement) {
      if (this.hasAttribute("data-chat-scene")) return 1200;
      if (this.hasAttribute("data-mini-scene")) return 356;
      if (this.hasAttribute("data-mini-thread")) return 160;
      return origClientWidthDesc?.get ? origClientWidthDesc.get.call(this) : 160;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get(this: HTMLElement) {
      if (this.hasAttribute("data-chat-scene")) return 800;
      if (this.hasAttribute("data-mini-scene")) return 173;
      if (this.hasAttribute("data-mini-thread")) return 78;
      return origClientHeightDesc?.get ? origClientHeightDesc.get.call(this) : 78;
    },
  });

  Object.defineProperty(HTMLImageElement.prototype, "naturalWidth", {
    configurable: true,
    get: () => 300,
  });
  Object.defineProperty(HTMLImageElement.prototype, "naturalHeight", {
    configurable: true,
    get: () => 340,
  });
  Object.defineProperty(HTMLImageElement.prototype, "decode", {
    configurable: true,
    value: () => (decodePromise ? decodePromise : Promise.resolve()),
  });

  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    const id = rafNextId++;
    rafQueue.set(id, cb);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    rafQueue.delete(id);
  });

  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) {
      const entry = {
        target,
        borderBoxSize: [{ inlineSize: 160, blockSize: 78 }],
        contentBoxSize: [{ inlineSize: 160, blockSize: 78 }],
        contentRect: { width: 160, height: 78, x: 0, y: 0, top: 0, left: 0, bottom: 78, right: 160 },
      } as unknown as ResizeObserverEntry;
      this.callback([entry], this as unknown as ResizeObserver);
    }
    unobserve() {}
    disconnect() {}
  });

  vi.stubGlobal("IntersectionObserver", class {
    private entry: ObserverEntry;
    constructor(callback: IntersectionObserverCallback) {
      this.entry = { callback, targets: new Set(), active: true };
      observers.add(this.entry);
    }
    observe(target: Element) {
      this.entry.targets.add(target);
      queueMicrotask(() => {
        if (!this.entry.active || !this.entry.targets.has(target)) return;
        const tile = target.closest<HTMLElement>("[data-skin-tile]");
        const skin = tile?.dataset.skinTile;
        const isIntersecting = skin ? (tileVisibility.get(skin) ?? defaultTileVisible) : true;
        this.entry.callback(
          [{ target, isIntersecting, intersectionRatio: isIntersecting ? 1 : 0 } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        );
      });
    }
    unobserve(target: Element) {
      this.entry.targets.delete(target);
    }
    disconnect() {
      this.entry.active = false;
      this.entry.targets.clear();
      observers.delete(this.entry);
    }
  });

  vi.spyOn(window, "matchMedia").mockImplementation((query: string) => {
    const matches = () =>
      (query.includes("prefers-reduced-motion: reduce") && reduceMotion) ||
      (query.includes("orientation: portrait") && portraitMode);
    return {
      get matches() { return matches(); },
      media: query,
      onchange: null,
      addListener() {},
      removeListener() {},
      dispatchEvent: () => true,
      addEventListener(_type: string, fn: EventListenerOrEventListenerObject) {
        if (typeof fn === "function") mediaListeners.push(() => fn(new Event("change")));
      },
      removeEventListener() {},
    } as unknown as MediaQueryList;
  });
}

function flushFrames(count = 1, stepMs = 16) {
  for (let i = 0; i < count; i++) {
    nowMs += stepMs;
    const due = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of due) cb(nowMs);
  }
}

async function settleTick(frames = 2) {
  await act(async () => {
    flushFrames(1);
    await new Promise<void>((done) => setTimeout(done, 0));
    await vi.dynamicImportSettled();
  });
  await act(async () => {
    flushFrames(frames);
  });
}

async function setTilesVisible(skins: readonly SkinId[], visible: boolean) {
  const skinSet = new Set<string>(skins);
  for (const skin of skins) tileVisibility.set(skin, visible);
  await act(async () => {
    for (const obs of [...observers]) {
      if (!obs.active) continue;
      const matching: IntersectionObserverEntry[] = [];
      for (const target of obs.targets) {
        const skin = target.closest<HTMLElement>("[data-skin-tile]")?.dataset.skinTile;
        if (skin && skinSet.has(skin)) {
          matching.push({
            target,
            isIntersecting: visible,
            intersectionRatio: visible ? 1 : 0,
          } as IntersectionObserverEntry);
        }
      }
      if (matching.length) obs.callback(matching, {} as IntersectionObserver);
    }
  });
}

function drawsForSkin(skin: SkinId, sinceIndex = 0): DrawRecord[] {
  const expectedScene = sceneOf(skin);
  return drawLog.slice(sinceIndex).filter((d) => {
    if (d.inChat || d.stillOnly) return false;
    if (d.skin === skin) return true;
    // Also support a shared offscreen WebGL canvas architecture via shader source matching.
    if (d.skin === null && expectedScene && d.sceneHint === expectedScene) return true;
    return false;
  });
}

function previewWebGLContexts(): ContextRecord[] {
  return activeWebGL.filter((c) => !c.canvas.closest("[data-chat-scene]"));
}

async function mountPicker(skin: SkinId = "precision-arcade") {
  localStorage.clear();
  persistPreference("en");
  applySkin(skin);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(I18nProvider, null, createElement(SkinPicker)));
  });
}

async function mountChatAndPicker(chatSkin: SkinId = "glass-waves") {
  localStorage.clear();
  persistPreference("en");
  applySkin(chatSkin);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const sendRef = { current: null as (() => void) | null };
  const renderBoth = (pickerOpen: boolean, activeSkin: SkinId) =>
    createElement(
      I18nProvider,
      null,
      createElement(
        "div",
        null,
        createElement(
          "main",
          { "data-scene": sceneOf(activeSkin) },
          sceneOf(activeSkin)
            ? createElement(ChatScene, {
                scene: sceneOf(activeSkin)!,
                skin: activeSkin,
                working: false,
                threadId: "t-look",
                hidden: false,
                sendRef,
              })
            : null,
        ),
        pickerOpen ? createElement(SkinPicker) : null,
      ),
    );

  await act(async () => {
    root!.render(renderBoth(true, chatSkin));
    await vi.dynamicImportSettled();
  });
  return {
    rerender: async (pickerOpen: boolean, activeSkin: SkinId = chatSkin) => {
      await act(async () => {
        root!.render(renderBoth(pickerOpen, activeSkin));
        await vi.dynamicImportSettled();
      });
    },
  };
}

async function waitForSkinsDrawing(skins: readonly SkinId[]) {
  await vi.waitFor(async () => {
    await settleTick(2);
    const missing = skins.filter((skin) => drawsForSkin(skin).length === 0);
    expect(missing).toEqual([]);
  }, { timeout: 10_000 });
}

beforeEach(() => {
  installBrowserStubs();
});

afterEach(async () => {
  // Release any resting ChatScene before unmount so module-level caches stay clean.
  act(() => applySkin("precision"));
  if (root) {
    await act(async () => root!.unmount());
    root = null;
  }
  host?.remove();
  host = null;
  document.body.replaceChildren();
  document.documentElement.removeAttribute("data-orbit-idle");
  localStorage.clear();
  if (origGetContextDesc) Object.defineProperty(HTMLCanvasElement.prototype, "getContext", origGetContextDesc);
  if (origClientWidthDesc) Object.defineProperty(HTMLElement.prototype, "clientWidth", origClientWidthDesc);
  if (origClientHeightDesc) Object.defineProperty(HTMLElement.prototype, "clientHeight", origClientHeightDesc);
  if (origDecodeDesc) Object.defineProperty(HTMLImageElement.prototype, "decode", origDecodeDesc);
  if (origNaturalWidthDesc) Object.defineProperty(HTMLImageElement.prototype, "naturalWidth", origNaturalWidthDesc);
  if (origNaturalHeightDesc) Object.defineProperty(HTMLImageElement.prototype, "naturalHeight", origNaturalHeightDesc);
  if (origWebGLGlobal) Object.defineProperty(globalThis, "WebGLRenderingContext", origWebGLGlobal);
  else delete (globalThis as Record<string, unknown>).WebGLRenderingContext;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Settings > Themes smooth scrolling (goal checks)", () => {
  it("scroll away and back does not build a preview anew (collapsed)", async () => {
    await mountPicker("precision-arcade");
    await waitForSkinsDrawing(FEATURED_ANIMATED);

    const canvasesBefore = createdCanvases;
    const webglBefore = contexts.filter((c) => c.kind === "webgl" || c.kind === "webgl2").length;
    const ctx2dBefore = contexts.filter((c) => c.kind === "2d").length;
    const tileCanvasBefore = new Map<SkinId, HTMLCanvasElement | null>(
      FEATURED_ANIMATED.map((skin) => [
        skin,
        document.querySelector<HTMLCanvasElement>(`[data-skin-tile="${skin}"] canvas`),
      ]),
    );

    const topRow: readonly SkinId[] = ["glass-waves", "samurai-ink", "warp", "snow-night"];
    for (let pass = 0; pass < 3; pass++) {
      await setTilesVisible(topRow, false);
      await settleTick(3);
      await setTilesVisible(topRow, true);
      await settleTick(3);
    }

    const mark = drawLog.length;
    await act(async () => flushFrames(3));

    // Previews must keep moving on return without rebuilding canvases or contexts.
    for (const skin of topRow) {
      expect(drawsForSkin(skin, mark).length).toBeGreaterThan(0);
    }
    expect(createdCanvases - canvasesBefore).toBe(0);
    expect(contexts.filter((c) => c.kind === "webgl" || c.kind === "webgl2").length - webglBefore).toBe(0);
    expect(contexts.filter((c) => c.kind === "2d").length - ctx2dBefore).toBe(0);
    for (const skin of topRow) {
      const beforeCanvas = tileCanvasBefore.get(skin);
      if (beforeCanvas) {
        const afterCanvas = document.querySelector<HTMLCanvasElement>(`[data-skin-tile="${skin}"] canvas`);
        expect(afterCanvas === beforeCanvas).toBe(true);
      }
    }
  });

  it("scroll away and back with More themes open does not build previews anew", async () => {
    await mountPicker("precision-arcade");
    await waitForSkinsDrawing(FEATURED_ANIMATED);

    const moreBtn = document.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    expect(moreBtn !== null).toBe(true);
    await act(async () => moreBtn.click());
    await waitForSkinsDrawing(EXTRA_ANIMATED);

    const canvasesBefore = createdCanvases;
    const webglBefore = contexts.filter((c) => c.kind === "webgl" || c.kind === "webgl2").length;

    for (let pass = 0; pass < 2; pass++) {
      await setTilesVisible(FEATURED_ANIMATED, false);
      await setTilesVisible(EXTRA_ANIMATED, true);
      await settleTick(3);
      await setTilesVisible(EXTRA_ANIMATED, false);
      await setTilesVisible(FEATURED_ANIMATED, true);
      await settleTick(3);
    }

    const mark = drawLog.length;
    await act(async () => flushFrames(3));
    for (const skin of FEATURED_ANIMATED) {
      expect(drawsForSkin(skin, mark).length).toBeGreaterThan(0);
    }
    expect(createdCanvases - canvasesBefore).toBe(0);
    expect(contexts.filter((c) => c.kind === "webgl" || c.kind === "webgl2").length - webglBefore).toBe(0);
  });

  it("a preview is already moving on return without going blank or showing a still first", async () => {
    await mountPicker("precision-arcade");
    await waitForSkinsDrawing(["glass-waves", "samurai-ink", "warp", "snow-night"]);

    const scrolled: readonly SkinId[] = ["glass-waves", "samurai-ink", "warp", "snow-night"];
    await setTilesVisible(scrolled, false);
    await settleTick(3);

    const returnMark = drawLog.length;
    await setTilesVisible(scrolled, true);
    // On the very first frames back in view, previews must already be live and drawing (no blank/still flash or async rebuild).
    for (const skin of scrolled) {
      const layer = document.querySelector<HTMLElement>(`[data-skin-tile="${skin}"] [data-mini-scene]`);
      expect(Boolean(layer && layer.hasAttribute("data-still"))).toBe(false);
    }
    await act(async () => flushFrames(2, 16));
    for (const skin of scrolled) {
      expect(drawsForSkin(skin, returnMark).length).toBeGreaterThan(0);
    }
  });

  it("a preview goes on from where it was instead of jumping back to its start", async () => {
    await mountPicker("precision-arcade");
    await waitForSkinsDrawing(["glass-waves", "astra-dark", "warp", "snow-night"]);

    // Advance 30 frames (~480ms) so every preview's animation clock moves well past 0.
    await act(async () => flushFrames(30, 16));

    const lastClock = (skin: SkinId, since = 0) => {
      const clocks = drawsForSkin(skin, since).map((d) => d.clock).filter((v): v is number => v !== null);
      return clocks.at(-1) ?? -1;
    };
    const firstClock = (skin: SkinId, since: number) => {
      const clocks = drawsForSkin(skin, since).map((d) => d.clock).filter((v): v is number => v !== null);
      return clocks[0] ?? -1;
    };
    const avgY = (skin: SkinId, since: number) => {
      const ys = drawsForSkin(skin, since).map((d) => d.ySample).filter((v): v is number => v !== null);
      if (!ys.length) return Number.NaN;
      return ys.reduce((a, b) => a + b, 0) / ys.length;
    };

    const snowInitialY = avgY("snow-night", 0);
    const beforeAdvanceMark = drawLog.length;
    await act(async () => flushFrames(5, 16));
    const snowMovedY = avgY("snow-night", beforeAdvanceMark);

    const glassBefore = lastClock("glass-waves");
    const astraBefore = lastClock("astra-dark");
    const warpBefore = lastClock("warp");
    expect(glassBefore).toBeGreaterThan(0.1);
    expect(astraBefore).toBeGreaterThan(0.1);
    expect(warpBefore).toBeGreaterThan(0.1);

    const scrolled: readonly SkinId[] = ["glass-waves", "astra-dark", "warp", "snow-night"];
    await setTilesVisible(scrolled, false);
    await settleTick(5);

    const returnMark = drawLog.length;
    await setTilesVisible(scrolled, true);
    // Allow even a rebuilding implementation to finish restarting so we directly assert continuity vs reset-to-zero.
    await vi.waitFor(async () => {
      await settleTick(2);
      for (const skin of scrolled) {
        expect(drawsForSkin(skin, returnMark).length).toBeGreaterThan(0);
      }
    }, { timeout: 5_000 });

    const glassAfter = firstClock("glass-waves", returnMark);
    const astraAfter = firstClock("astra-dark", returnMark);
    const warpAfter = firstClock("warp", returnMark);

    expect(glassAfter).toBeGreaterThanOrEqual(glassBefore);
    expect(astraAfter).toBeGreaterThanOrEqual(astraBefore);
    expect(warpAfter).toBeGreaterThanOrEqual(warpBefore);

    const snowReturnY = avgY("snow-night", returnMark);
    expect(Number.isFinite(snowReturnY)).toBe(true);
    if (Math.abs(snowMovedY - snowInitialY) > 1) {
      expect(Math.abs(snowReturnY - snowMovedY)).toBeLessThan(Math.abs(snowReturnY - snowInitialY));
    }
  });

  it("what is out of sight does not draw while visible previews keep moving, and idle halts all", async () => {
    await mountPicker("precision-arcade");
    await waitForSkinsDrawing(FEATURED_ANIMATED);

    const topRow: readonly SkinId[] = ["glass-waves", "samurai-ink", "warp", "snow-night"];
    const secondRow: readonly SkinId[] = ["astra-dark", "astra"];

    await setTilesVisible(topRow, false);
    const mark1 = drawLog.length;
    await act(async () => flushFrames(8, 16));

    for (const skin of topRow) {
      expect(drawsForSkin(skin, mark1).length).toBe(0);
    }
    for (const skin of secondRow) {
      expect(drawsForSkin(skin, mark1).length).toBeGreaterThan(0);
    }

    // All animated previews out of sight -> zero draws.
    await setTilesVisible(secondRow, false);
    const mark2 = drawLog.length;
    await act(async () => flushFrames(8, 16));
    for (const skin of FEATURED_ANIMATED) {
      expect(drawsForSkin(skin, mark2).length).toBe(0);
    }

    // Bring secondRow back, then mark window hidden -> zero draws; restore -> draws resume.
    await setTilesVisible(secondRow, true);
    await settleTick(2);
    document.documentElement.setAttribute("data-orbit-idle", "hidden");
    await act(async () => { await Promise.resolve(); });
    const markHidden = drawLog.length;
    await act(async () => flushFrames(5, 16));
    for (const skin of secondRow) {
      expect(drawsForSkin(skin, markHidden).length).toBe(0);
    }

    document.documentElement.removeAttribute("data-orbit-idle");
    await act(async () => { await Promise.resolve(); });
    const markShown = drawLog.length;
    await act(async () => flushFrames(3, 16));
    for (const skin of secondRow) {
      expect(drawsForSkin(skin, markShown).length).toBeGreaterThan(0);
    }
  });
});

describe("WebGL 16-context budget and teardown", () => {
  it("the chat's own scene keeps its graphics context with More themes open (16-context limit)", async () => {
    await mountChatAndPicker("glass-waves");

    // ChatScene's context is created first (oldest on the page) and would be the first evicted above 16.
    await vi.waitFor(() => {
      expect(contexts.some((c) => (c.kind === "webgl" || c.kind === "webgl2") && Boolean(c.canvas.closest("[data-chat-scene]")))).toBe(true);
    }, { timeout: 10_000 });
    const chatCtx = contexts.find((c) => (c.kind === "webgl" || c.kind === "webgl2") && Boolean(c.canvas.closest("[data-chat-scene]")))!;

    await waitForSkinsDrawing(FEATURED_ANIMATED);

    // Open More themes so all 13 animated themes enter view alongside the chat scene.
    const moreBtn = document.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    await act(async () => moreBtn.click());
    await waitForSkinsDrawing(EXTRA_ANIMATED);

    // Scroll through featured and extra previews, then toggle More closed and open again.
    await setTilesVisible(FEATURED_ANIMATED, false);
    await setTilesVisible(EXTRA_ANIMATED, true);
    await act(async () => flushFrames(5));
    await setTilesVisible(FEATURED_ANIMATED, true);
    await act(async () => flushFrames(5));

    // Close and re-open More themes to catch any leaked WebGL contexts pushing past 16.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await act(async () => moreBtn.click());
    await act(async () => void vi.advanceTimersByTime(500));
    expect(document.querySelector('[data-skin-tile="event-horizon"]') === null).toBe(true);
    vi.useRealTimers();
    await act(async () => moreBtn.click());
    await waitForSkinsDrawing(EXTRA_ANIMATED);

    expect(peakWebGL).toBeLessThanOrEqual(MAX_WEBGL_CONTEXTS);
    expect(chatCtx.evicted).toBe(false);
    expect(chatCtx.lost).toBe(false);
    expect(document.querySelector("[data-chat-scene] canvas") !== null).toBe(true);
    expect(document.querySelector<HTMLCanvasElement>("[data-chat-scene] canvas")?.style.visibility ?? "").toBe("");
  });

  it("closing Settings ends everything (all preview contexts, loops, and draws)", async () => {
    const { rerender } = await mountChatAndPicker("glass-waves");
    await waitForSkinsDrawing(FEATURED_ANIMATED);

    const moreBtn = document.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    await act(async () => moreBtn.click());
    await waitForSkinsDrawing(ALL_ANIMATED);
    expect(previewWebGLContexts().length).toBeGreaterThan(0);

    // Close Settings (unmount SkinPicker while ChatScene stays mounted).
    await rerender(false, "glass-waves");

    expect(previewWebGLContexts().length).toBe(0);
    expect(document.querySelectorAll("[data-mini-scene]").length).toBe(0);

    const mark = drawLog.length;
    await act(async () => flushFrames(10, 16));
    const postClosePreviewDraws = drawLog.slice(mark).filter((d) => !d.inChat);
    expect(postClosePreviewDraws.length).toBe(0);

    // Also verify standalone unmount leaves zero active WebGL contexts and zero rAF callbacks.
    act(() => applySkin("precision"));
    await act(async () => root!.unmount());
    root = null;
    expect(activeWebGL.length).toBe(0);
    expect(rafQueue.size).toBe(0);
  });
});

describe("Existing behaviors that must hold as today", () => {
  it("picking a theme selects it, drops New, and keeps other animated previews moving", async () => {
    await mountPicker("precision-arcade");
    await waitForSkinsDrawing(FEATURED_ANIMATED);

    const glassTile = document.querySelector<HTMLButtonElement>('[data-skin-tile="glass-waves"]')!;
    expect(glassTile.querySelector("[data-skin-new]") !== null).toBe(true);
    await act(async () => glassTile.click());

    expect(readSkin()).toBe("glass-waves");
    expect(document.documentElement.dataset.skin).toBe("glass-waves");
    expect(glassTile.getAttribute("aria-pressed")).toBe("true");
    expect(glassTile.querySelector("[data-skin-new]") === null).toBe(true);

    const mark = drawLog.length;
    await act(async () => flushFrames(4, 16));
    for (const skin of ["samurai-ink", "warp", "astra-dark", "astra"] as const) {
      expect(drawsForSkin(skin, mark).length).toBeGreaterThan(0);
    }

    // Picking an animated theme under More themes also works as today.
    const moreBtn = document.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    await act(async () => moreBtn.click());
    const skyTile = document.querySelector<HTMLButtonElement>('[data-skin-tile="sky-palace"]')!;
    expect(skyTile !== null).toBe(true);
    await act(async () => skyTile.click());
    expect(readSkin()).toBe("sky-palace");
    expect(skyTile.getAttribute("aria-pressed")).toBe("true");
    expect(skyTile.querySelector("[data-skin-new]") === null).toBe(true);
  });

  it("reduced motion keeps the Animated section as stills with zero preview motion", async () => {
    reduceMotion = true;
    await mountPicker("precision-arcade");
    await settleTick(5);

    const moreBtn = document.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    await act(async () => moreBtn.click());
    await settleTick(5);

    expect(document.querySelector('[data-skin-tile="glass-waves"]') !== null).toBe(true);
    expect(document.querySelector('[data-skin-tile="sky-palace"]') !== null).toBe(true);
    expect(previewWebGLContexts().length).toBe(0);
    expect(document.querySelectorAll("[data-mini-scene][data-live]").length).toBe(0);
    expect(drawLog.filter((d) => !d.stillOnly).length).toBe(0);
    expect(rafQueue.size).toBe(0);
  });

  it("a lost graphics context falls back to the still tile while other previews keep moving", async () => {
    await mountPicker("precision-arcade");
    await waitForSkinsDrawing(FEATURED_ANIMATED);

    const glassTile = document.querySelector<HTMLButtonElement>('[data-skin-tile="glass-waves"]')!;
    const glassLayer = glassTile.querySelector<HTMLElement>("[data-mini-scene]")!;
    const glassCanvas = glassTile.querySelector<HTMLCanvasElement>("canvas");
    expect(glassCanvas !== null).toBe(true);

    await act(async () => glassTile.click());
    expect(glassTile.getAttribute("aria-pressed")).toBe("true");

    await act(async () => {
      glassCanvas!.dispatchEvent(new Event("webglcontextlost"));
    });

    expect(glassLayer.hasAttribute("data-live")).toBe(false);
    expect(glassTile.getAttribute("aria-pressed")).toBe("true");

    const mark = drawLog.length;
    await act(async () => flushFrames(4, 16));
    expect(drawsForSkin("glass-waves", mark).length).toBe(0);
    for (const skin of ["samurai-ink", "warp", "astra-dark", "astra"] as const) {
      expect(drawsForSkin(skin, mark).length).toBeGreaterThan(0);
    }
  });

  it("a phone's portrait still picture renders before live and remains under reduced motion", async () => {
    portraitMode = true;
    reduceMotion = true;
    await mountPicker("precision-arcade");
    await vi.waitFor(() => {
      const layer = document.querySelector<HTMLElement>('[data-skin-tile="glass-waves"] [data-mini-scene]');
      expect(Boolean(layer && layer.hasAttribute("data-still"))).toBe(true);
    }, { timeout: 5_000 });
    const glassLayerReduced = document.querySelector<HTMLElement>('[data-skin-tile="glass-waves"] [data-mini-scene]')!;
    expect(glassLayerReduced.hasAttribute("data-live")).toBe(false);
    const stillCanvas = glassLayerReduced.querySelector<HTMLCanvasElement>("canvas");
    expect(stillCanvas !== null).toBe(true);
    expect((stillCanvas ? canvasToRecord.get(stillCanvas)?.draws : 0) ?? 0).toBeGreaterThan(0);

    // Clean remount in portrait normal motion: still clears once live scene takes over.
    await act(async () => root!.unmount());
    root = null;
    host?.remove();
    host = null;
    installBrowserStubs();
    portraitMode = true;
    decodePromise = new Promise<void>((resolve) => { decodeGate = resolve; });

    await mountPicker("precision-arcade");
    // Let IntersectionObserver deliver initial visibility, then resolve image decode before first live frame.
    await act(async () => { await Promise.resolve(); });
    await act(async () => {
      decodeGate?.();
      await decodePromise;
    });
    const glassLayer = document.querySelector<HTMLElement>('[data-skin-tile="glass-waves"] [data-mini-scene]')!;
    expect(glassLayer.hasAttribute("data-still")).toBe(true);

    await waitForSkinsDrawing(["glass-waves"]);
    expect(glassLayer.hasAttribute("data-live")).toBe(true);
    expect(glassLayer.hasAttribute("data-still")).toBe(false);
  });

  it("Glass Waves keeps moving under an open model picker while Astra pauses and resumes on close", async () => {
    await mountPicker("precision-arcade");
    await waitForSkinsDrawing(["glass-waves", "astra-dark", "astra"]);

    // Open the model picker overlay.
    const picker = document.createElement("div");
    picker.setAttribute("data-model-picker-content", "");
    document.body.append(picker);
    await act(async () => {
      window.dispatchEvent(new Event("orbit:model-picker"));
    });

    const markCovered = drawLog.length;
    await act(async () => flushFrames(5, 16));
    expect(drawsForSkin("glass-waves", markCovered).length).toBeGreaterThan(0);
    expect(drawsForSkin("astra-dark", markCovered).length).toBe(0);
    expect(drawsForSkin("astra", markCovered).length).toBe(0);

    // Close the model picker overlay -> Astra resumes and Glass Waves never stopped.
    picker.remove();
    await act(async () => {
      window.dispatchEvent(new Event("orbit:model-picker"));
    });
    await vi.waitFor(async () => {
      const markResume = drawLog.length;
      await settleTick(2);
      expect(drawsForSkin("glass-waves", markResume).length).toBeGreaterThan(0);
      expect(drawsForSkin("astra-dark", markResume).length).toBeGreaterThan(0);
      expect(drawsForSkin("astra", markResume).length).toBeGreaterThan(0);
    }, { timeout: 10_000 });
  });
});
