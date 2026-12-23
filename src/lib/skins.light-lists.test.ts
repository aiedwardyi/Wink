import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LIGHT_SKIN_IDS } from "./skins";

const src = join(dirname(fileURLToPath(import.meta.url)), "..");
const sheets = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".css")).map((file) => file.replaceAll("\\", "/"));

describe("light theme lists", () => {
  it("names every light theme in each rule that names most of them", () => {
    // Lists split over one selector (the Shiki pair) count together.
    const named = new Map<string, Set<string>>();
    for (const file of sheets) {
      const css = readFileSync(join(src, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      for (const [, list, rest] of css.matchAll(/:is\(((?:\s*\[data-skin="[a-z-]+"\],?)+)\)([^,{]*)/g)) {
        const key = `${file} ${rest.trim()}`;
        named.set(key, new Set([...(named.get(key) ?? []), ...[...list.matchAll(/"([a-z-]+)"/g)].map(([, id]) => id)]));
      }
    }
    const meant = [...named].filter(([, ids]) => [...LIGHT_SKIN_IDS].filter((id) => ids.has(id)).length > LIGHT_SKIN_IDS.size / 2);
    expect(meant.map(([key]) => key)).toEqual(expect.arrayContaining(["components/MemoryMap.css .mm", "styles.css .turn-rail-host", "styles.css .shiki"]));
    expect(meant.flatMap(([key, ids]) => [...LIGHT_SKIN_IDS].filter((id) => !ids.has(id)).map((id) => `${key}: ${id}`))).toEqual([]);
  });
});
