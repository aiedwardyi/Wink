// @vitest-environment happy-dom
// A picture the page unpacks itself holds up the letters somebody types: each one comes unpacked already.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { lookAt } from "./maths";

const unpacked = vi.fn(async (_file: Blob) => ({ width: 962, height: 692, close() {} }));
const laid: unknown[] = [];
const g = new Proxy({} as Record<string, unknown>, {
  get: (own, key: string) => own[key] ?? (key === "drawImage" ? (what: unknown) => laid.push(what) : () => ({ addColorStop() {} })),
  set: (own, key: string, value) => { own[key] = value; return true; },
});

beforeEach(() => {
  vi.resetModules();
  unpacked.mockClear();
  laid.length = 0;
  vi.stubGlobal("Image", class extends Image { decode = async () => undefined; });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(new Blob(["webp"]))));
  vi.stubGlobal("createImageBitmap", unpacked);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(g as never);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(["none", "hue-rotate(40deg)"])("draws a room from pictures unpacked beside the page, tint %s", async (tint) => {
  const { createFlat } = await import("./flat");
  const ready = vi.fn();
  const flat = createFlat(document.createElement("canvas"), ready);
  const picture = () => {
    flat.begin({ day: false, tint } as never, null);
    flat.room("dark-make", lookAt([0, 0, 9], [0, 0, 0], [0, 1, 0]), 1, 9, [0, 0]);
  };
  picture();
  await vi.waitFor(() => expect(ready).toHaveBeenCalled());
  picture();
  expect(laid.length).toBeGreaterThan(0);
  expect(laid.some((what) => what instanceof HTMLImageElement)).toBe(false);
  expect(unpacked).toHaveBeenCalledTimes(1);
});
