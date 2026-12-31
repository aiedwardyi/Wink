// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { made } = vi.hoisted(() => ({ made: [] as HTMLCanvasElement[] }));
vi.mock("./glass", () => ({ createGlass: (canvas: HTMLCanvasElement) => {
  made.push(canvas);
  return { picture() {}, has: () => true, resize() {}, begin() {}, look() {}, ribbon() {}, dispose() {} };
} }));
vi.mock("./drawings", () => ({ drawings: () => [], pen: () => ({}) }));
vi.mock("./skin", () => ({ skinOf: () => ({ day: false }) }));
vi.mock("./films", () => ({ FILMS: new Proxy({}, { get: () => ({ needs: () => [], pictures: () => [] }) }), photo: async () => ({}), dropPhotos() {} }));

let lost = false;
const context = vi.fn(() => ({ getExtension: () => null, getParameter: () => "a real card", isContextLost: () => lost }));
const open = async () => {
  const { createStage } = await import("./stage");
  const layer = document.createElement("div");
  return { layer, stage: createStage({ layer, chat: document.createElement("main"), handheld: [], marks: [], words: {} as never, onRoom() {} }) };
};

beforeEach(() => {
  vi.resetModules();
  made.length = 0;
  lost = false;
  context.mockClear();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(context as never);
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("takes the glass that was made ready, so the page opens without one shader to build", async () => {
  const { readyGlass } = await import("./stage");
  readyGlass();
  readyGlass();
  expect(made).toHaveLength(1);
  const { layer, stage } = await open();
  expect(made).toHaveLength(1);
  expect(context).toHaveBeenCalledTimes(1);
  expect(layer.firstElementChild).toBe(made[0]);
  stage.stop();
  const next = await open();
  expect(made).toHaveLength(2);
  next.stage.stop();
});

it("makes a new one when the graphics card dropped the ready one meanwhile", async () => {
  const { readyGlass } = await import("./stage");
  readyGlass();
  lost = true;
  const { layer, stage } = await open();
  expect(made).toHaveLength(2);
  expect(layer.firstElementChild).toBe(made[1]);
  stage.stop();
});
