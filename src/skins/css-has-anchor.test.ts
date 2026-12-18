import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("..", import.meta.url));

function cssFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return cssFiles(path);
    return entry.name.endsWith(".css") ? [path] : [];
  });
}

function selectors(css: string): string[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  return [...text.matchAll(/([^{};]+)\{/g)].map((match) => match[1].trim()).filter((head) => !head.startsWith("@"));
}

// A compound that is only `:has(...)` matches every element, so Chrome re-checks it on each ancestor of every match.
function bareHas(selector: string): boolean {
  let depth = 0;
  for (let i = 0; i < selector.length; i += 1) {
    const char = selector[i];
    if (char === "(") depth += 1;
    else if (char === ")") depth -= 1;
    else if (depth === 0 && selector.startsWith(":has(", i) && (i === 0 || /[\s>+~,]/.test(selector[i - 1]))) return true;
  }
  return false;
}

describe("CSS :has() anchors", () => {
  it("never starts a compound selector with :has()", () => {
    const bad = cssFiles(SRC).flatMap((file) =>
      selectors(readFileSync(file, "utf8")).filter(bareHas).map((selector) => `${relative(SRC, file)}: ${selector}`),
    );
    expect(bad, "anchor :has() to an element (e.g. a data attribute set by the component) instead of matching every ancestor").toEqual([]);
  });

  it("flags a bare :has() and allows an anchored one", () => {
    expect(bareHas(":has(> [data-prompt-banner]) [data-day-separator]")).toBe(true);
    expect(bareHas("main :has(> .x)")).toBe(true);
    expect(bareHas(".a > :has(.b)")).toBe(true);
    expect(bareHas(".show-pane:has(> .frame)")).toBe(false);
    expect(bareHas(":scope:has(.model-chart)")).toBe(false);
    expect(bareHas(".a:not(:has(> details[open])) .b")).toBe(false);
  });
});
