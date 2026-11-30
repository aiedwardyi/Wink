import { describe, expect, it } from "vitest";
import { HUES, onFill, STATUS, withPageKit } from "./page-kit.ts";

const channel = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const full = (hex: string) => (hex.length === 4 ? `#${hex.slice(1).replace(/./g, "$&$&")}` : hex);
const luminance = (hex: string) => [1, 3, 5].reduce((sum, at, i) => sum + [0.2126, 0.7152, 0.0722][i] * channel(parseInt(full(hex).slice(at, at + 2), 16) / 255), 0);
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

describe("page kit", () => {
  it("puts text that reads at 4.5:1 on every solid fill, dark and light", () => {
    for (const hex of [...HUES.dark, ...HUES.light, ...STATUS.dark, ...STATUS.light]) expect(contrast(hex, onFill(hex)), hex).toBeGreaterThanOrEqual(4.5);
  });

  it("picks fill text for the skin's own status colors", () => {
    const page = withPageKit(Buffer.from('<html class="wink"><p>hi</p></html>'), new URLSearchParams({ good: "#0a7d32", warn: "#ffd166" }));
    expect(page?.toString()).toContain(":root{--good:#0a7d32;--on-good:#fff;--warn:#ffd166;--on-warn:#111318}");
  });

  it("spaces siblings only under plain flow parents, so grid and flex items line up", () => {
    const css = withPageKit(Buffer.from('<html class="wink"></html>'), new URLSearchParams())?.toString() ?? "";
    const spaced = css.split("}").map((rule) => rule.split("{")).filter(([selector, body]) => selector.includes(" + ") && /margin/.test(body ?? ""));
    expect(spaced.length).toBeGreaterThan(0);
    for (const [selector] of spaced) {
      const parents = /^\s*:where\((.*)\) > /.exec(selector)?.[1].split(", ") ?? [selector.trim()];
      for (const parent of parents) expect(parent, `${selector.trim()}: scope it to body, main, article or an unclassed parent`).toMatch(/^(body|main|article|.+:not\(\[class\]\))$/);
    }
  });
});
