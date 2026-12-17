// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { faceWarms } from "./warm-faces";

afterEach(() => vi.restoreAllMocks());

it("measures the first-session faces one at a time without changing or laying out the page", async () => {
  const measured: [string, string][] = [];
  const context = {
    font: "",
    measureText(text: string) { measured.push([this.font, text]); },
  };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
  const append = vi.spyOn(document.body, "append");
  const layout = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get");
  document.body.style.cssText = "font-family: system-ui; --font-mono: TestMono, monospace";
  try {
    for (const [i, warm] of faceWarms.entries()) {
      await warm();
      expect(layout).not.toHaveBeenCalled();
      expect(append).not.toHaveBeenCalled();
      expect(measured).toHaveLength(i + 1);
    }
    expect(measured).toEqual([
      ["11px TestMono, monospace", "ABCD"],
      ["16px system-ui", "↵"],
      ["500 12.5px system-ui", "한국어"],
    ]);
  } finally {
    document.body.removeAttribute("style");
  }
});

it("skips the optional measurement if the canvas is unavailable", async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  for (const warm of faceWarms) await warm();
});
