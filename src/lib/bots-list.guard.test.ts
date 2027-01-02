import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// Creating a bot posts to the same path.
const WHOLE_LIST = /(["'`])\/api\/bots(?:\?(?!messages=)[^"'`]*)?\1(?!\s*,\s*\{\s*method: "POST")/g;

it("reads the bot list only with a number of messages", () => {
  expect('api("/api/bots", { signal })').toMatch(WHOLE_LIST);
  const src = join(dirname(fileURLToPath(import.meta.url)), "..");
  const found = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name))
    .flatMap((name) => {
      const text = readFileSync(join(src, name), "utf8");
      return [...text.matchAll(WHOLE_LIST)].map((match) => `${name.replaceAll("\\", "/")}:${text.slice(0, match.index).split("\n").length}`);
    });
  expect(found, "add ?messages=0, or the page size: without it the server reads every message of every chat").toEqual([]);
});
