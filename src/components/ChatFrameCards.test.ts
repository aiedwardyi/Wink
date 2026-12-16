import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

it("includes the styles of every component that can draw a conversation card", () => {
  const dir = resolve("src/components");
  const css = readFileSync(resolve(dir, "ChatFrameCards.css"), "utf8");
  const sources = new Set(Array.from(css.matchAll(/@source "(.+?)";/g), m => resolve(dir, m[1])));
  const visited = new Set<string>();
  // Follow component imports, including lazy views and shared class strings.
  function visit(file: string) {
    if (visited.has(file)) return;
    visited.add(file);
    for (const { fileName } of ts.preProcessFile(readFileSync(file, "utf8"), true, true).importedFiles) {
      if (!fileName.startsWith(".") && !fileName.startsWith("@/")) continue;
      const path = fileName.startsWith("@/") ? resolve("src", fileName.slice(2)) : resolve(dirname(file), fileName);
      const child = ts.resolveModuleName(path, file, { moduleResolution: ts.ModuleResolutionKind.Bundler }, ts.sys).resolvedModule;
      if (child && /(?:\.tsx|-style\.ts|\/components\/.+\.ts)$/.test(child.resolvedFileName)) visit(resolve(child.resolvedFileName));
    }
  }
  visit(resolve(dir, "ChatFrameCards.tsx"));
  const missing = [...visited].filter(file => !sources.has(file)).map(file => relative(dir, file));
  expect(missing, "Missing sources in ChatFrameCards.css").toEqual([]);
});
