import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const rules = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].map(([, selector, body]) => ({ selector: selector.trim(), body }));
const declaring = (property: string) => rules.filter((rule) => new RegExp(`(^|;|\\s)${property}:`).test(rule.body));

describe("settled transcript rows", () => {
  it("skips settled rows outside Safari, compact tails and landing", () => {
    expect(declaring("content-visibility").map((rule) => rule.selector)).toEqual([
      "[data-orbit-transcript] [data-settled] > *",
      "@supports (hanging-punctuation: first)",
      "[data-orbit-transcript][data-compact-transcript] [data-settled] > *",
      "[data-orbit-transcript] [data-settled][data-landing] > *",
    ]);
    for (const rule of declaring("content-visibility").slice(1)) expect(rule.body).toMatch(/content-visibility:\s*visible/);
  });

  it("remembers the newest row's size before it settles", () => {
    const sized = declaring("contain-intrinsic-block-size");
    expect(sized).toHaveLength(1);
    expect(sized[0]!.body).toMatch(/contain-intrinsic-block-size:\s*auto\s/);
    for (const row of ["[data-mid]", "[data-run]", "[data-room-row]", "[data-settled]"]) expect(sized[0]!.selector).toContain(row);
  });
});
