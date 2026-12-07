import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { FEATURES, SCREENS } from "../../shared/usage-stats";

const src = join(dirname(fileURLToPath(import.meta.url)), "..");
// A name counts once a file that calls a track helper spells it, in the call or in a map it passes.
const callers = readdirSync(src, { recursive: true, encoding: "utf8" })
  .filter((path) => /\.tsx?$/.test(path) && !/\.test[.-]|\.fixture\.|usage-stats\.ts$/.test(path))
  .map((path) => readFileSync(join(src, path), "utf8"))
  .filter((code) => /\btrack(?:Screen|Feature|FeatureOnce)\(/.test(code));

it("has a caller in the app for every screen and feature name", () => {
  const unused = [...SCREENS, ...Object.keys(FEATURES)].filter((name) => !callers.some((code) => code.includes(`"${name}"`)));
  expect(unused, "Call trackScreen or trackFeature where the user opens or presses it, or drop the name from shared/usage-stats.ts when the feature is gone").toEqual([]);
});
